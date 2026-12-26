'use strict';
/**
 * freeBooks — Setup service
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 *
 * setup.init validates the schema and lists available jurisdictions.
 * setup.add_company creates a new company, loading COA + VAT codes
 * from db/jurisdictions/<jurisdiction>/ if coaTemplate is not supplied.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { query, withTransaction } = require('./db');

const { listPacks, readPackJson, packManifest } = require('./jurisdiction-packs');

async function handleSetup(ctx, action) {
  switch (action) {
    case 'setup.init':        return initSchema(ctx);
    case 'setup.add_company': return addCompany(ctx);
    default:
      throw Object.assign(te('Unknown setup action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

/**
 * Verify schema and list available jurisdictions.
 */
async function initSchema(ctx) {
  const tables = await query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'main'`
  );
  const names = tables.map((t) => t.table_name);
  const expected = ['companies','accounts','journal_entries','vat_codes','wht_codes','bank_mappings','settings','periods','user_permissions','bills','payments','fx_rates','centers','audit_log'];
  const present = expected.filter((t) => names.includes(t));
  const missing = expected.filter((t) => !names.includes(t));

  // List available jurisdictions
  const jurisdictions = listPacks().map((p) => ({ code: p.code, ...packManifest(p.code) }));

  return {
    tablesPresent: present,
    tablesMissing: missing,
    ready: missing.length === 0,
    note: missing.length > 0 ? 'Run `node db/init.js` to create missing tables' : 'Schema OK',
    jurisdictions,
  };
}

/** The jurisdiction pack's VAT codes ([] when it has none). */
function packVatCodes(jurisdiction) {
  return readPackJson(jurisdiction, 'vat_codes.json') || [];
}

async function insertVatCodes(db, companyId, codes, effectiveFrom) {
  const rows = codes.map((vc) => ({
    company_id: companyId,
    vat_code: vc.vat_code,
    description: vc.description,
    rate: vc.rate,
    vat_account_input: vc.vat_account_input || null,
    vat_account_output: vc.vat_account_output || null,
    report_box: vc.report_box || null,
    is_reverse_charge: vc.is_reverse_charge || false,
    is_active: true,
    effective_from: effectiveFrom,
    effective_to: null,
  }));
  await db.bulkInsert('vat_codes', rows);
  return rows.length;
}

/**
 * VAT registration turned on after the company was created: give it the
 * pack's VAT codes, as a company registered from the start gets. Only when it
 * has none — a company's own codes are never added to or changed.
 */
async function ensureVatCodes(companyId, jurisdiction, effectiveFrom) {
  return withTransaction(async (db) => {
    const have = await db.query(`SELECT COUNT(*) AS n FROM vat_codes WHERE company_id = @companyId`, { companyId });
    if (Number(have[0].n) > 0) return 0;
    return insertVatCodes(db, companyId, packVatCodes(jurisdiction), effectiveFrom);
  });
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

/** The last day a fiscal year starting on `start` may end, `months` long. */
function lastDayOfYear(start, months) {
  const [y, m, d] = start.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  const next = new Date(Date.UTC(y, m - 1 + months, Math.min(d, daysInMonth)));
  // From the 31st into a shorter month: the year may run through that month's end.
  if (d <= daysInMonth) next.setUTCDate(next.getUTCDate() - 1);
  return next.toISOString().slice(0, 10);
}

/** The first fiscal year as a period row: FY2026, or FY2026/27 across years. */
function firstPeriodOf(company) {
  const s = company.fy_start, e = company.fy_end;
  if (!isDate(s) || !isDate(e) || e < s) {
    throw Object.assign(te('Check the first fiscal year: it must end after it starts.'), { code: 'INVALID_INPUT' });
  }
  const pack = listPacks().find((p) => p.code === company.jurisdiction);
  const months = pack && pack.maxFiscalYearMonths;
  if (months && e > lastDayOfYear(s, months)) {
    throw Object.assign(te('A fiscal year can be at most {months} months long.', { months }), { code: 'INVALID_INPUT' });
  }
  const y1 = s.slice(0, 4), y2 = e.slice(0, 4);
  return { period_name: 'FY' + (y1 === y2 ? y1 : `${y1}/${y2.slice(2)}`), start_date: s, end_date: e };
}

/**
 * Create a company with everything it starts with, all or nothing: a failure
 * on the way leaves no half-made company behind. With firstPeriod: true the
 * fiscal year fy_start–fy_end is checked and created as its first period.
 */
async function addCompany(ctx) {
  return withTransaction((db) => createCompany(ctx, db));
}

async function createCompany(ctx, { query, bulkInsert }) {
  const { userEmail, body } = ctx;
  const { company, coaTemplate, vatCodesTemplate } = body;

  if (!company || !company.company_id || !company.company_name) {
    throw Object.assign(new Error('company object with company_id and company_name required'), { code: 'INVALID_INPUT' });
  }

  if (require('./html').BAD_COMPANY_ID.test(company.company_id)) {
    throw Object.assign(te('A company ID can’t contain quotes, slashes or angle brackets.'), { code: 'INVALID_INPUT' });
  }

  // The country decides the chart, the tax codes and the returns: never guessed.
  const packs = listPacks();
  const pack = packs.find((p) => p.code === company.jurisdiction);
  if (!pack) throw Object.assign(te('Choose the company’s country. Available: {list}', { list: packs.map((p) => `${p.code} (${p.name})`).join(', ') }), { code: 'INVALID_INPUT' });

  const firstPeriod = body.firstPeriod === true ? firstPeriodOf(company) : null;

  const existing = await query(
    `SELECT company_id FROM companies WHERE company_id = @companyId LIMIT 1`,
    { companyId: company.company_id }
  );
  if (existing.length > 0) {
    throw Object.assign(te('Company {company_id} already exists', { company_id: company.company_id }), { code: 'DUPLICATE' });
  }

  const now = new Date().toISOString();

  await bulkInsert('companies', [{
    company_id: company.company_id,
    company_name: company.company_name,
    jurisdiction: pack.code,
    currency: company.currency || pack.currency,
    reporting_standard: company.reporting_standard || pack.defaultReportingStandard,
    accounting_method: company.accounting_method || pack.defaultAccountingMethod,
    vat_registered: company.vat_registered || false,
    tax_id: company.tax_id || null,
    fy_start: company.fy_start,
    fy_end: company.fy_end,
    created_at: now,
  }]);

  // The creator owns it — a person; with sign-in off ("local:<name>", #325)
  // everyone on this computer already is, so no Access row is made for it.
  if (userEmail && !require('./auth').isLocalIdentity(userEmail)) {
    await bulkInsert('user_permissions', [{
      email: userEmail,
      company_id: company.company_id,
      role: 'owner',
      granted_at: now,
      granted_by: userEmail,
    }]);
  }

  // Load COA from jurisdiction files if not supplied directly
  let resolvedCoa = coaTemplate;
  let resolvedVatCodes = vatCodesTemplate;
  if (!resolvedCoa) resolvedCoa = readPackJson(pack.code, 'coa.json');
  if (!resolvedVatCodes) resolvedVatCodes = packVatCodes(pack.code);

  let accountsInserted = 0;
  if (resolvedCoa && Array.isArray(resolvedCoa) && resolvedCoa.length > 0) {
    const accounts = resolvedCoa.map((a) => ({
      company_id: company.company_id,
      account_code: a.account_code,
      account_name: a.account_name,
      account_type: a.account_type,
      account_subtype: a.account_subtype || a.bs_category || a.pl_category || null,
      cf_category: a.cf_category || null,
      default_role: a.default_role || null,   // the pack's usual payables, bank… account
      is_active: true,
      effective_from: company.fy_start,
      effective_to: null,
      created_at: now,
    }));
    await bulkInsert('accounts', accounts);
    accountsInserted = accounts.length;
  }

  let vatCodesInserted = 0;
  if (company.vat_registered && resolvedVatCodes && Array.isArray(resolvedVatCodes)) {
    vatCodesInserted = await insertVatCodes({ bulkInsert }, company.company_id, resolvedVatCodes, company.fy_start);
  }

  const resolvedWhtCodes = readPackJson(pack.code, 'wht_codes.json');
  let whtCodesInserted = 0;
  if (resolvedWhtCodes && Array.isArray(resolvedWhtCodes) && resolvedWhtCodes.length > 0) {
    const whtCodes = resolvedWhtCodes.map((w) => ({
      company_id: company.company_id,
      wht_code: w.wht_code,
      description: w.description,
      rate: w.rate,
      wht_account: w.wht_account || null,
      report_box: w.report_box || null,
      is_active: true,
      effective_from: company.fy_start,
      effective_to: null,
    }));
    await bulkInsert('wht_codes', whtCodes);
    whtCodesInserted = whtCodes.length;
  }

  await bulkInsert('settings', [
    // How often VAT is filed (#328, the wizard's question): annual |
    // quarterly | monthly — drives the VAT-return deadlines (Calendar).
    ...(company.vat_registered && ['annual', 'quarterly', 'monthly'].includes(company.vat_frequency)
      ? [{ company_id: company.company_id, key: 'vat_frequency', value: company.vat_frequency, updated_at: now }] : []),
    { company_id: company.company_id, key: 'fx_auto_fetch', value: 'false', updated_at: now },
    // fx-automation-spec §1: per-company FX relevance flag — 'true' (default)
    // tracks FX rates; 'false' = domestic-only company (simplified UI, no scanning).
    { company_id: company.company_id, key: 'fx_tracking', value: 'true', updated_at: now },
    { company_id: company.company_id, key: 'wht_tracking', value: 'false', updated_at: now },
    // fx-automation-spec rev. 3: provider is per-company; 'manual' (default) =
    // no automatic download until the company explicitly chooses a provider.
    { company_id: company.company_id, key: 'fx_provider', value: 'manual', updated_at: now },
    { company_id: company.company_id, key: 'backup_destination', value: 'none', updated_at: now },
    // VAT tolerance for supplier-stated VAT amount override:
    // override accepted when |stated - computed| <= max(flat, pct * computed).
    { company_id: company.company_id, key: 'vat_tolerance', value: '0.50', updated_at: now },
    { company_id: company.company_id, key: 'vat_tolerance_pct', value: '0.01', updated_at: now },
    // Bill extraction tolerance: max |stated - computed| total before flagging
    // total_mismatch. Default 0.50 mirrors VAT tolerance shape (spec §7).
    { company_id: company.company_id, key: 'bill_extraction_tolerance', value: '0.50', updated_at: now },
    // FX bank-match band (bank-matching-spec.md §4.4): how far a bank
    // amount may drift from a foreign bill's booked rate before Tier 2
    // still considers it. Default 15%.
    { company_id: company.company_id, key: 'fx_match_band_pct', value: '0.15', updated_at: now },
    // Home-currency bank-match tolerance (bank-matching-spec.md §4.1, issue
    // #133): upper bound of the early_payment_discount band (lower bound
    // stays a fixed 1%, the commercial-terms anchor). Default 2%.
    { company_id: company.company_id, key: 'bill_match_tolerance_pct', value: '0.02', updated_at: now },
    // Cost and profit centers (centers.js): off until turned on in Settings.
    { company_id: company.company_id, key: 'centers_enabled', value: 'false', updated_at: now },
    // Customer invoices (invoicing.js): off until turned on in Settings.
    { company_id: company.company_id, key: 'invoicing_enabled', value: 'false', updated_at: now },
    // Write-off materiality gate (2026-09-15): a bill's outstanding balance
    // may only be written off (closed with no real payment) up to
    // max(flat, pct * bill.amount) — same max(flat, %) shape as VAT
    // Tolerance above, so a small rounding/FX residue can be closed in one
    // click while a real, material amount still requires a proper journal
    // entry (or a real payment) instead.
    { company_id: company.company_id, key: 'write_off_threshold', value: '1.00', updated_at: now },
    { company_id: company.company_id, key: 'write_off_threshold_pct', value: '0.01', updated_at: now },
  ]);

  // Seed default journals
  const DEFAULT_JOURNALS = [
    { code: 'MISC', name: 'Miscellaneous' },
    { code: 'BANK', name: 'Bank' },
    { code: 'ADJ',  name: 'Adjustments' },
    { code: 'AP',   name: 'Accounts Payable' },
  ];
  await bulkInsert('journals', DEFAULT_JOURNALS.map(j => ({
    journal_id: `${company.company_id}_${j.code.toLowerCase()}`,
    company_id: company.company_id,
    code: j.code,
    name: j.name,
    active: true,
  })));

  if (firstPeriod) {
    await bulkInsert('periods', [{ company_id: company.company_id, ...firstPeriod, locked: false, created_at: now, updated_at: now }]);
  }

  return { created: true, companyId: company.company_id, period: firstPeriod ? firstPeriod.period_name : null, accountsInserted, vatCodesInserted, whtCodesInserted, journalsInserted: DEFAULT_JOURNALS.length };
}

module.exports = { handleSetup, ensureVatCodes, lastDayOfYear };
