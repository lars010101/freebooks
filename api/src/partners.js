'use strict';
/**
 * freeBooks — Partner Master (partner-proposal-spec)
 *
 * Unified AP/AR partner table (renamed from vendors). CRUD for the partners
 * table + partner proposal flow: agent proposes a partner, human approves
 * (inserts into partners) or rejects (terminal). Follows the exact pattern of
 * mapping.suggest / mapping.suggestion.approve / .reject in index.js.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { centersEnabled, checkChosenCenters } = require('./centers');
const { randomUUID: uuid } = require('crypto');
const { query, exec, bulkInsert } = require('./db');
const { emitEvent } = require('./events');
const { normalizeDescription, findFuzzyMatch } = require('./mapping-utils');

async function handlePartners(ctx, action) {
  switch (action) {
    case 'partner.list':              return listPartners(ctx);
    case 'partner.save':              return savePartners(ctx);
    case 'partner.delete':            return deletePartner(ctx);
    case 'partner.upsert':            return upsertPartner(ctx);
    case 'partner.get':               return getPartner(ctx);
    case 'partner.propose':           return proposePartner(ctx);
    case 'partner.proposal.approve':  return approvePartnerProposal(ctx);
    case 'partner.proposal.reject':   return rejectPartnerProposal(ctx);
    case 'partner.proposal.alias':    return aliasPartnerProposal(ctx);
    case 'partner.proposal.list':     return listPartnerProposals(ctx);
    case 'partner.proposal.get':      return getPartnerProposal(ctx);
    default:
      throw Object.assign(te('Unknown partner action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

// ── CRUD (renamed from vendor.* → partner.*) ──────────────────────────────

async function listPartners(ctx) {
  const { companyId, body } = ctx;
  const partnerType = body && body.partner_type;

  // Filter by partner_type: 'vendor' → is_vendor=TRUE, 'customer' → is_customer=TRUE
  if (partnerType === 'vendor') {
    return query(
      `SELECT partner_id, name, default_currency, payment_terms_days, tax_id, notes, address, email,
              default_expense_account, default_ap_account, default_cost_center, default_revenue_account,
              default_ar_account, default_sales_vat_code, is_vendor, is_customer, is_active,
              bankgiro, plusgiro, iban, bic
       FROM partners
       WHERE company_id = @companyId AND is_vendor = TRUE
       ORDER BY name`,
      { companyId }
    );
  }
  if (partnerType === 'customer') {
    return query(
      `SELECT partner_id, name, default_currency, payment_terms_days, tax_id, notes, address, email,
              default_expense_account, default_ap_account, default_cost_center, default_revenue_account,
              default_ar_account, default_sales_vat_code, is_vendor, is_customer, is_active,
              bankgiro, plusgiro, iban, bic
       FROM partners
       WHERE company_id = @companyId AND is_customer = TRUE
       ORDER BY name`,
      { companyId }
    );
  }

  return query(
    `SELECT partner_id, name, default_currency, payment_terms_days, tax_id, notes, address, email,
            default_expense_account, default_ap_account, default_cost_center, default_revenue_account,
            default_ar_account, default_sales_vat_code, is_vendor, is_customer, is_active,
              bankgiro, plusgiro, iban, bic
     FROM partners
     WHERE company_id = @companyId
     ORDER BY name`,
    { companyId }
  );
}

// Payment details (2026-12-02): bankgiro, plusgiro, IBAN, BIC, checked by
// their check digits and stored normalised. An invalid one is refused — a
// bank would reject the payment anyway.
function payDetails(p) {
  const { checkBankgiro, checkPlusgiro, checkIban, checkBic } = require('./paydetails');
  const out = {};
  const errs = [];
  for (const [k, fn] of [['bankgiro', checkBankgiro], ['plusgiro', checkPlusgiro], ['iban', checkIban], ['bic', checkBic]]) {
    const r = fn(p && p[k]);
    if (!r.ok) errs.push(r.error);
    out[k] = r.value;
  }
  if (errs.length) throw Object.assign(new Error(errs.join('; ')), { code: 'VALIDATION' });
  return out;
}

async function savePartners(ctx) {
  const { companyId, body } = ctx;
  const { partners } = body;
  if (!Array.isArray(partners)) throw Object.assign(new Error('partners array required'), { code: 'INVALID_INPUT' });

  // Validate default account codes before saving
  const accountCodes = new Set();
  for (const p of partners) {
    if (p.default_expense_account) accountCodes.add(p.default_expense_account);
    if (p.default_ap_account) accountCodes.add(p.default_ap_account);
  }

  if (accountCodes.size > 0) {
    const placeholders = Array.from(accountCodes).map((_, i) => `@acct${i}`).join(',');
    const params = { companyId };
    Array.from(accountCodes).forEach((code, i) => {
      params[`acct${i}`] = code;
    });

    const validAccounts = await query(
      `SELECT account_code FROM accounts WHERE company_id = @companyId AND account_code IN (${placeholders}) AND is_active = true`,
      params
    );

    const validCodes = new Set(validAccounts.map(a => a.account_code));
    const invalidCodes = Array.from(accountCodes).filter(code => !validCodes.has(code));

    if (invalidCodes.length > 0) {
      throw Object.assign(
        te('Invalid or inactive account codes: {invalidCodes}', { invalidCodes: invalidCodes.join(', ') }),
        { code: 'INVALID_ACCOUNT' }
      );
    }
  }

  // Replace all for the company (simple replace pattern like periods or mappings)
  await exec(`DELETE FROM partners WHERE company_id = @companyId`, { companyId });

  if (partners.length === 0) return { saved: true, count: 0 };

  const rows = partners.map(p => ({
    ...payDetails(p),
    partner_id: p.partner_id || uuid(),
    company_id: companyId,
    name: p.name,
    default_currency: p.default_currency || null,
    payment_terms_days: p.payment_terms_days || 30,
    tax_id: p.tax_id || null,
    notes: p.notes || null,
    default_expense_account: p.default_expense_account || null,
    default_ap_account: p.default_ap_account || null,
    default_cost_center: p.default_cost_center || null,
    is_vendor: p.is_vendor !== false,
    is_customer: p.is_customer === true,
    is_active: p.is_active !== false
  }));

  await bulkInsert('partners', rows);
  return { saved: true, count: rows.length };
}

async function deletePartner(ctx) {
  const { companyId, body } = ctx;
  const { partnerId } = body;
  if (!partnerId) throw Object.assign(new Error('partnerId required'), { code: 'INVALID_INPUT' });

  // A partner with bills is kept (its bills point to it); deactivate it
  // instead (partner form page, 2026-12-08).
  const used = await query(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND partner_id = @partnerId`, { companyId, partnerId });
  if (Number(used[0].n) > 0) {
    throw Object.assign(te('This partner has {value} bill(s) — deactivate it instead', { value: used[0].n }), { code: 'REFERENTIAL_INTEGRITY' });
  }

  const inv = await query(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND partner_id = @partnerId`, { companyId, partnerId });
  if (Number(inv[0].n) > 0) {
    throw Object.assign(te('This partner has {value} invoice(s) — deactivate it instead', { value: inv[0].n }), { code: 'REFERENTIAL_INTEGRITY' });
  }

  await exec(
    `DELETE FROM partners WHERE company_id = @companyId AND partner_id = @partnerId`,
    { companyId, partnerId }
  );
  return { deleted: true, partnerId };
}

async function getPartner(ctx) {
  const { companyId, body } = ctx;
  const partnerId = body && body.partnerId;
  if (!partnerId) throw Object.assign(new Error('partnerId required'), { code: 'INVALID_INPUT' });
  const rows = await query(`SELECT * FROM partners WHERE company_id = @companyId AND partner_id = @partnerId LIMIT 1`, { companyId, partnerId });
  if (!rows.length) throw Object.assign(new Error('Partner not found'), { code: 'NOT_FOUND' });
  const usage = await query(
    `SELECT COUNT(*) AS bills, COALESCE(SUM(CASE WHEN status = 'posted' THEN 1 ELSE 0 END), 0) AS open_bills
     FROM bills WHERE company_id = @companyId AND partner_id = @partnerId`, { companyId, partnerId });
  const inv = await query(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND partner_id = @partnerId`, { companyId, partnerId });
  return { ...rows[0], bill_count: Number(usage[0].bills), open_bill_count: Number(usage[0].open_bills), invoice_count: Number(inv[0].n) };
}

// Optional fields: written only when the request carries them, so a partial
// update (the Vendors list's active toggle) can't wipe them.
const OPTIONAL_TEXT = ['tax_id', 'notes', 'address', 'email', 'default_revenue_account', 'default_ar_account', 'default_sales_vat_code', 'default_cost_center'];

async function upsertPartner(ctx) {
  const { companyId, body } = ctx;
  const { partner } = body;
  if (!partner || !partner.name || !String(partner.name).trim()) throw Object.assign(new Error('partner.name required'), { code: 'INVALID_INPUT' });
  partner.name = String(partner.name).trim();

  // Checks (partner form page, 2026-12-08): the defaults must be real
  // accounts, the currency a known code, terms whole days, the email an
  // address — else bills and invoices fail later, far from the cause.
  const invalid = (m) => Object.assign(new Error(m), { code: 'INVALID_INPUT' });
  for (const k of ['default_expense_account', 'default_ap_account', 'default_revenue_account', 'default_ar_account']) {
    const code = partner[k];
    if (!code) continue;
    const a = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @code LIMIT 1`, { companyId, code });
    if (!a.length) throw invalid(`Account ${code} does not exist`);
  }
  if (partner.default_sales_vat_code) {
    const code = String(partner.default_sales_vat_code).trim();
    const [v] = await query(`SELECT is_reverse_charge FROM vat_codes WHERE company_id = @companyId AND vat_code = @code LIMIT 1`, { companyId, code });
    if (!v) throw invalid(te('Unknown VAT code: {code}', { code }).message);
    if (v.is_reverse_charge) throw invalid(te('{code} is a VAT code for purchases', { code }).message);
  }
  if (partner.default_currency) {
    partner.default_currency = String(partner.default_currency).trim().toUpperCase();
    const known = require('path').join(__dirname, '..', '..', 'db', 'currencies.json');
    let codes = null;
    try { codes = new Set(JSON.parse(require('fs').readFileSync(known, 'utf8')).map((c) => String(c.code).toUpperCase())); } catch (e) { codes = null; }
    if (!/^[A-Z]{3}$/.test(partner.default_currency) || (codes && !codes.has(partner.default_currency))) {
      throw invalid(`Unknown currency: ${partner.default_currency}`);
    }
  }
  if (partner.payment_terms_days != null && partner.payment_terms_days !== '') {
    const t = Number(partner.payment_terms_days);
    if (!Number.isInteger(t) || t < 0 || t > 365) throw invalid('Payment terms must be whole days from 0 to 365');
  }
  if (partner.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(partner.email).trim())) throw invalid(`Not an email address: ${partner.email}`);

  const partnerId = partner.partner_id || uuid();
  const pay = payDetails(partner);

  const existing = await query(
    `SELECT partner_id, default_cost_center FROM partners WHERE company_id = @companyId AND partner_id = @partnerId`,
    { companyId, partnerId }
  );

  // Usual cost center: not touched while centers are turned off in Settings.
  if (Object.prototype.hasOwnProperty.call(partner, 'default_cost_center')) {
    if (!(await centersEnabled(companyId))) delete partner.default_cost_center;
    else {
      partner.default_cost_center = String(partner.default_cost_center || '').trim() || null;
      await checkChosenCenters(companyId, { cost_center: partner.default_cost_center },
        { cost_center: existing[0] && existing[0].default_cost_center });
    }
  }

  // Possible duplicates: warn, never block (standing preference). Same org
  // number, or a name that is nearly the same.
  const warnings = [];
  const others = await query(`SELECT partner_id, name, tax_id FROM partners WHERE company_id = @companyId AND partner_id <> @partnerId`, { companyId, partnerId });
  const digits = (v) => String(v || '').replace(/\D/g, '');
  if (partner.tax_id && digits(partner.tax_id).length >= 6) {
    const same = others.find((o) => digits(o.tax_id) === digits(partner.tax_id));
    if (same) warnings.push(`${same.name} has the same org/VAT number`);
  }
  const near = findFuzzyMatch(partner.name, others, 0.6);
  if (near && !warnings.some((w) => w.startsWith(near.candidate.name + ' '))) warnings.push(`${near.candidate.name} has a similar name`);

  const opt = {};
  for (const k of OPTIONAL_TEXT) {
    if (Object.prototype.hasOwnProperty.call(partner, k)) opt[k] = (partner[k] == null || String(partner[k]).trim() === '') ? null : String(partner[k]).trim();
  }

  if (existing.length > 0) {
    // Payment details change only when the request carries them, so a
    // partial update (e.g. toggling Active) can't wipe them. Same for the
    // vendor/customer flags: keep the stored value when not sent.
    const payKeys = ['bankgiro', 'plusgiro', 'iban', 'bic'].filter((k) => Object.prototype.hasOwnProperty.call(partner, k));
    const paySet = payKeys.map((k) => `, ${k}=@${k}`).join('');
    const payParams = {};
    for (const k of payKeys) payParams[k] = pay[k];
    const optSet = Object.keys(opt).map((k) => `, ${k}=@opt_${k}`).join('');
    const optParams = {};
    for (const k of Object.keys(opt)) optParams['opt_' + k] = opt[k];
    const flagSet = (Object.prototype.hasOwnProperty.call(partner, 'is_vendor') ? ', is_vendor=@isVendor' : '')
      + (Object.prototype.hasOwnProperty.call(partner, 'is_customer') ? ', is_customer=@isCustomer' : '');
    await exec(
      `UPDATE partners SET name=@name, default_currency=@currency, payment_terms_days=@terms,
       default_expense_account=@expAcct, default_ap_account=@apAcct,
       is_active=@active${flagSet}${paySet}${optSet}
       WHERE company_id=@companyId AND partner_id=@partnerId`,
      { companyId, partnerId, name: partner.name, ...payParams, ...optParams,
        currency: partner.default_currency || null,
        terms: partner.payment_terms_days != null && partner.payment_terms_days !== '' ? Number(partner.payment_terms_days) : 30,
        expAcct: partner.default_expense_account || null,
        apAcct: partner.default_ap_account || null,
        isVendor: partner.is_vendor !== false,
        isCustomer: partner.is_customer === true,
        active: partner.is_active !== false }
    );
  } else {
    await bulkInsert('partners', [{
      partner_id: partnerId,
      company_id: companyId,
      name: partner.name,
      default_currency: partner.default_currency || null,
      payment_terms_days: partner.payment_terms_days != null && partner.payment_terms_days !== '' ? Number(partner.payment_terms_days) : 30,
      tax_id: opt.tax_id || null,
      notes: opt.notes || null,
      address: opt.address || null,
      email: opt.email || null,
      default_expense_account: partner.default_expense_account || null,
      default_ap_account: partner.default_ap_account || null,
      default_cost_center: opt.default_cost_center || null,
      default_revenue_account: opt.default_revenue_account || null,
      default_ar_account: opt.default_ar_account || null,
      default_sales_vat_code: opt.default_sales_vat_code || null,
      is_vendor: partner.is_vendor !== false,
      is_customer: partner.is_customer === true,
      is_active: partner.is_active !== false,
      ...pay,
    }]);
  }
  return { saved: true, partnerId, warnings };
}

// ── Partner proposal flow (partner-proposal-spec §2, §4) ───────────────────

/**
 * partner.propose — agent proposes a new partner. Writes to partner_proposals,
 * never to partners. Runs duplicate detection (existing partner, pending
 * proposal): an exact case-insensitive name match still blocks (CONFLICT); a
 * fuzzy trigram match (issue #226) does not — it is carried as
 * duplicate_warning for the human reviewer instead. Idempotent upsert via
 * proposalId (same-caller only). Emits partner.proposed.
 */
async function proposePartner(ctx) {
  const { companyId, body, userEmail } = ctx;
  const {
    proposalId, name, tax_id, default_currency, payment_terms_days,
    default_expense_account, default_ap_account, suggested_vat_code,
    is_vendor, is_customer, evidence,
    source_proposal_id, source_bill_id, source_description,
  } = body;

  if (!name || typeof name !== 'string') {
    throw Object.assign(new Error('name required'), { code: 'INVALID_INPUT' });
  }
  if (!evidence) {
    throw Object.assign(new Error('evidence required'), { code: 'INVALID_INPUT' });
  }

  // ── §2.4: Duplicate detection (server-side, same as mapping.suggest) ──────
  // Two-phase: (1) fast SQL exact case-insensitive match — still a hard
  // block, unambiguous — then (2) trigram fuzzy match against all in-scope
  // rows (issue #130) to catch near-duplicates like "Netflix Inc" vs
  // "Netflix International BV" that differ by more than formatting.
  //
  // issue #226: the fuzzy match no longer blocks proposal creation. An agent
  // proposing a partner has no one to answer a blocking confirmation, so a
  // false positive here used to silently kill a legitimate proposal with no
  // human ever seeing it (agent-loop.js caught the CONFLICT and moved on).
  // Warn-not-block (R7): the best fuzzy candidate is carried on the proposal
  // as `duplicate_warning` for the human reviewer to see in the Inbox
  // (partner_proposal item) and decide — approve or reject — same as the
  // existing no-underlag warning pattern.

  // 1. Check for existing partner by name (case-insensitive, exact fast path).
  // Not scoped to is_vendor=TRUE: a real-world counterparty can be proposed
  // as a vendor when a same-named partner already exists as customer-only
  // (or vice versa, once an AR/customer-creation flow exists) — that's the
  // same entity needing an extra role, not grounds for a second, separate
  // partner row. Catching it here means the reviewer goes and adds the
  // missing role to the existing partner (partner.save) instead of the
  // agent silently creating a role-mismatched duplicate.
  const existingPartner = await query(
    `SELECT partner_id FROM partners
     WHERE company_id = @companyId AND LOWER(name) = LOWER(@name)
     LIMIT 1`,
    { companyId, name }
  );
  if (existingPartner.length > 0) {
    throw Object.assign(
      te('A partner with name \'{name}\' already exists', { name }),
      { code: 'CONFLICT' }
    );
  }
  // 1b. Fuzzy match against ALL existing partners, any role (issue #130,
  // tuned #226) — same reasoning as 1. above: a fuzzy hit against a
  // customer-only partner is just as much a duplicate-entity signal as one
  // against a vendor.
  const allExistingPartners = await query(
    `SELECT partner_id, name FROM partners
     WHERE company_id = @companyId`,
    { companyId }
  );
  const fuzzyPartner = findFuzzyMatch(name, allExistingPartners);

  // 2. Check for pending proposal by name (case-insensitive, exact fast path)
  const existingProposal = await query(
    `SELECT proposal_id FROM partner_proposals
     WHERE company_id = @companyId AND LOWER(name) = LOWER(@name)
       AND status = 'proposed'
     LIMIT 1`,
    { companyId, name }
  );
  if (existingProposal.length > 0) {
    throw Object.assign(
      te('A pending partner proposal for \'{name}\' already exists', { name }),
      { code: 'CONFLICT' }
    );
  }
  // 2b. Fuzzy match against pending proposals (issue #130, tuned #226)
  const allPendingProposals = await query(
    `SELECT name FROM partner_proposals
     WHERE company_id = @companyId AND status = 'proposed'`,
    { companyId }
  );
  const fuzzyProposal = findFuzzyMatch(name, allPendingProposals);

  // Carry the stronger of the two fuzzy hits (if any) as a non-blocking
  // warning on the proposal row.
  let duplicateWarning = null;
  if (fuzzyPartner || fuzzyProposal) {
    const best = (fuzzyPartner && fuzzyProposal)
      ? (fuzzyPartner.similarity >= fuzzyProposal.similarity ? fuzzyPartner : fuzzyProposal)
      : (fuzzyPartner || fuzzyProposal);
    const kind = best === fuzzyPartner ? 'partner' : 'proposal';
    duplicateWarning = { name: best.candidate.name, similarity: Math.round(best.similarity * 100) / 100, kind };
    // partnerId lets the reviewer resolve this as "the same partner" via
    // partner.proposal.alias without a fragile name-based re-lookup later.
    // Only meaningful for kind='partner' — a fuzzy hit against another
    // pending proposal has no partner_id yet (neither side is a real
    // partner until one of them is approved).
    if (kind === 'partner') duplicateWarning.partnerId = best.candidate.partner_id;
  }
  const duplicateWarningJson = duplicateWarning ? JSON.stringify(duplicateWarning) : null;

  const now = new Date().toISOString();
  const evidenceJson = evidence != null ? JSON.stringify(evidence) : null;

  // Validate account codes if provided
  const accountCodes = new Set();
  if (default_expense_account) accountCodes.add(default_expense_account);
  if (default_ap_account) accountCodes.add(default_ap_account);
  if (accountCodes.size > 0) {
    const placeholders = Array.from(accountCodes).map((_, i) => `@acct${i}`).join(',');
    const params = { companyId };
    Array.from(accountCodes).forEach((code, i) => { params[`acct${i}`] = code; });
    const validAccounts = await query(
      `SELECT account_code FROM accounts WHERE company_id = @companyId AND account_code IN (${placeholders}) AND is_active = true`,
      params
    );
    const validCodes = new Set(validAccounts.map(a => a.account_code));
    const invalidCodes = Array.from(accountCodes).filter(code => !validCodes.has(code));
    if (invalidCodes.length > 0) {
      throw Object.assign(
        te('Invalid or inactive account codes: {invalidCodes}', { invalidCodes: invalidCodes.join(', ') }),
        { code: 'INVALID_ACCOUNT' }
      );
    }
  }

  // Upsert: if proposalId is provided AND a matching proposed row owned by this
  // caller exists, UPDATE it (same pattern as journal.propose / mapping.suggest).
  if (proposalId) {
    const existing = await query(
      `SELECT proposal_id, status, created_by FROM partner_proposals
       WHERE company_id = @companyId AND proposal_id = @proposalId`,
      { companyId, proposalId }
    );
    if (existing.length > 0) {
      const row = existing[0];
      if (String(row.status) !== 'proposed') {
        throw Object.assign(te('Cannot upsert a proposal in status \'{status}\' (only \'proposed\' is editable)', { status: row.status }), { code: 'INVALID_STATUS' });
      }
      if (String(row.created_by) !== String(userEmail)) {
        throw Object.assign(new Error('Cannot upsert a proposal owned by another actor'), { code: 'FORBIDDEN' });
      }
      await exec(
        `UPDATE partner_proposals
           SET name = @name, tax_id = @tax_id, default_currency = @default_currency,
               payment_terms_days = @payment_terms_days,
               default_expense_account = @default_expense_account,
               default_ap_account = @default_ap_account,
               suggested_vat_code = @suggested_vat_code,
               is_vendor = @is_vendor, is_customer = @is_customer,
               evidence = @evidence,
               source_proposal_id = @source_proposal_id,
               source_bill_id = @source_bill_id,
               source_description = @source_description,
               duplicate_warning = @duplicate_warning
         WHERE company_id = @companyId AND proposal_id = @proposalId`,
        { companyId, proposalId, name, tax_id: tax_id || null,
          default_currency: default_currency || null,
          payment_terms_days: payment_terms_days || 30,
          default_expense_account: default_expense_account || null,
          default_ap_account: default_ap_account || null,
          suggested_vat_code: suggested_vat_code || null,
          is_vendor: is_vendor !== false,
          is_customer: is_customer === true,
          evidence: evidenceJson,
          source_proposal_id: source_proposal_id || null,
          source_bill_id: source_bill_id || null,
          source_description: source_description || null,
          duplicate_warning: duplicateWarningJson }
      );
      await emitEvent(ctx, 'partner.proposed', 'partner_proposal', proposalId,
        { name, source_proposal_id: source_proposal_id || null });
      return { proposal_id: proposalId, status: 'proposed', duplicate_warning: duplicateWarning };
    }
    // proposalId supplied but no existing row → first creation with caller-chosen id
  }

  const newId = proposalId || uuid();
  await bulkInsert('partner_proposals', [{
    company_id: companyId,
    proposal_id: newId,
    name,
    tax_id: tax_id || null,
    default_currency: default_currency || null,
    payment_terms_days: payment_terms_days || 30,
    default_expense_account: default_expense_account || null,
    default_ap_account: default_ap_account || null,
    suggested_vat_code: suggested_vat_code || null,
    is_vendor: is_vendor !== false,
    is_customer: is_customer === true,
    evidence: evidenceJson,
    source_proposal_id: source_proposal_id || null,
    source_bill_id: source_bill_id || null,
    source_description: source_description || null,
    duplicate_warning: duplicateWarningJson,
    status: 'proposed',
    created_by: userEmail,
    reviewed_by: null,
    reviewed_at: null,
    created_at: now,
  }]);
  await emitEvent(ctx, 'partner.proposed', 'partner_proposal', newId,
    { name, source_proposal_id: source_proposal_id || null });
  return { proposal_id: newId, status: 'proposed', duplicate_warning: duplicateWarning };
}

/**
 * partner.proposal.approve — proposed → approved. Validates account codes,
 * inserts into partners (human-attributed, is_active=TRUE), runs auto-learning
 * (mapping.suggest if source_proposal_id + description pattern exist).
 * Emits partner.proposal.approved.
 */
async function approvePartnerProposal(ctx) {
  const { companyId, body, userEmail } = ctx;
  const { proposalId, isVendor, isCustomer, defaultExpenseAccount, defaultApAccount, suggestedVatCode } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT * FROM partner_proposals
     WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Partner proposal not found'), { code: 'NOT_FOUND' });
  const prop = rows[0];
  if (String(prop.status) !== 'proposed') {
    throw Object.assign(te('Cannot approve a proposal in status \'{status}\' (only \'proposed\' can be approved)', { status: prop.status }), { code: 'INVALID_STATUS' });
  }

  // Reviewer overrides (Inbox Partners tab inline-edit, 2026-09-09) — every
  // field is optional and `undefined` means "not edited, use what the agent
  // proposed", so an existing caller that never sends these (any script,
  // MCP tool, or the API directly) is completely unaffected. Applied
  // wherever prop.* would otherwise have been used below — both the
  // partners insert and the auto-learn mapping-suggestion step, so an
  // edited value teaches the same thing it creates.
  const finalIsVendor = isVendor !== undefined ? !!isVendor : prop.is_vendor !== false;
  const finalIsCustomer = isCustomer !== undefined ? !!isCustomer : prop.is_customer === true;
  const finalExpenseAccount = defaultExpenseAccount !== undefined ? (defaultExpenseAccount || null) : (prop.default_expense_account || null);
  const finalApAccount = defaultApAccount !== undefined ? (defaultApAccount || null) : (prop.default_ap_account || null);
  const finalVatCode = suggestedVatCode !== undefined ? (suggestedVatCode || null) : (prop.suggested_vat_code || null);

  // Validate account codes exist in COA
  const accountCodes = new Set();
  if (finalExpenseAccount) accountCodes.add(finalExpenseAccount);
  if (finalApAccount) accountCodes.add(finalApAccount);
  if (accountCodes.size > 0) {
    const placeholders = Array.from(accountCodes).map((_, i) => `@acct${i}`).join(',');
    const params = { companyId };
    Array.from(accountCodes).forEach((code, i) => { params[`acct${i}`] = code; });
    const validAccounts = await query(
      `SELECT account_code FROM accounts WHERE company_id = @companyId AND account_code IN (${placeholders}) AND is_active = true`,
      params
    );
    const validCodes = new Set(validAccounts.map(a => a.account_code));
    const invalidCodes = Array.from(accountCodes).filter(code => !validCodes.has(code));
    if (invalidCodes.length > 0) {
      throw Object.assign(
        te('Invalid or inactive account codes: {invalidCodes}', { invalidCodes: invalidCodes.join(', ') }),
        { code: 'INVALID_ACCOUNT' }
      );
    }
  }

  // Insert into partners (human-attributed, is_active=TRUE)
  const partnerId = uuid();
  await bulkInsert('partners', [{
    partner_id: partnerId,
    company_id: companyId,
    name: prop.name,
    default_currency: prop.default_currency || null,
    payment_terms_days: prop.payment_terms_days || 30,
    tax_id: prop.tax_id || null,
    notes: null,
    default_expense_account: finalExpenseAccount,
    default_ap_account: finalApAccount,
    is_vendor: finalIsVendor,
    is_customer: finalIsCustomer,
    is_active: true,
  }]);

  // Update proposal status. Same 'anonymous' fallback doctrine as journal.js's
  // journal.approve (D3) — the browser's review UI never sends userEmail
  // (install-level trust, no login), and binding a raw JS `undefined` to
  // @duckdb/node-api throws "Cannot create values of type ANY" (unlike
  // bulkInsert, exec's bindParams does not coalesce undefined to null).
  const reviewer = userEmail || 'anonymous';
  const now = new Date().toISOString();
  await exec(
    `UPDATE partner_proposals
        SET status = 'approved', reviewed_by = @reviewed_by, reviewed_at = @reviewed_at
      WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { reviewed_by: reviewer, reviewed_at: now, companyId, proposalId }
  );

  await emitEvent(ctx, 'partner.proposal.approved', 'partner_proposal', proposalId,
    { partner_id: partnerId, name: prop.name });

  // ── §2.5: Auto-learning — create mapping suggestion if source data exists ──
  if (prop.source_proposal_id) {
    try {
      // Fetch the originating journal proposal's description
      const jpRows = await query(
        `SELECT description FROM journal_proposals
         WHERE company_id = @companyId AND proposal_id = @proposalId
         LIMIT 1`,
        { companyId, proposalId: prop.source_proposal_id }
      );
      const rawDesc = (jpRows.length > 0 && jpRows[0].description) || prop.source_description || null;
      if (rawDesc) {
        const pattern = normalizeDescription(rawDesc);
        if (pattern) {
          // Check for existing active mapping rule
          const existingRule = await query(
            `SELECT mapping_id FROM bank_mappings
             WHERE company_id = @companyId AND is_active = true
               AND UPPER(pattern) = UPPER(@pattern)`,
            { companyId, pattern }
          );
          // Check for pending mapping suggestion
          const existingSuggestion = await query(
            `SELECT suggestion_id FROM mapping_suggestions
             WHERE company_id = @companyId AND status = 'proposed'
               AND UPPER(description_pattern) = UPPER(@pattern)`,
            { companyId, pattern }
          );
          // If neither exists, create a mapping suggestion (auto-learning)
          if (existingRule.length === 0 && existingSuggestion.length === 0) {
            const suggestionId = uuid();
            const learningEvidence = [{
              type: 'partner_approval_auto_learn',
              description: `Auto-created from partner proposal approval for '${prop.name}'`,
              partner_proposal_id: proposalId,
              source_proposal_id: prop.source_proposal_id,
            }];
            await bulkInsert('mapping_suggestions', [{
              company_id: companyId,
              suggestion_id: suggestionId,
              bank_account: null,
              description_pattern: pattern,
              suggested_account: finalExpenseAccount,
              suggested_vat_code: finalVatCode,
              suggested_dimensions: null,
              suggested_amount_sign: 'any',
              suggested_match_type: 'contains',
              evidence: JSON.stringify(learningEvidence),
              source_proposal_id: prop.source_proposal_id || null,
              status: 'proposed',
              created_by: userEmail,
              reviewed_by: null,
              reviewed_at: null,
              created_at: now,
            }]);
            await emitEvent(ctx, 'mapping.suggested', 'mapping_suggestion', suggestionId,
              { description_pattern: pattern, suggested_account: finalExpenseAccount,
                source_proposal_id: prop.source_proposal_id || null });
          }
        }
      }
    } catch (learnErr) {
      // Auto-learning failure is non-fatal — the partner was still created.
      console.warn(`partner.proposal.approve: auto-learning failed: ${learnErr.message}`);
    }
  }

  return { approved: true, partner_id: partnerId, proposal_id: proposalId };
}

/**
 * partner.proposal.reject — proposed → rejected (terminal). No note required.
 * Emits partner.proposal.rejected.
 */
async function rejectPartnerProposal(ctx) {
  const { companyId, body, userEmail } = ctx;
  const { proposalId } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT proposal_id, status FROM partner_proposals
     WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Partner proposal not found'), { code: 'NOT_FOUND' });
  const prop = rows[0];
  if (String(prop.status) !== 'proposed') {
    throw Object.assign(te('Cannot reject a proposal in status \'{status}\' (only \'proposed\' can be rejected)', { status: prop.status }), { code: 'INVALID_STATUS' });
  }

  // Same 'anonymous' fallback as approvePartnerProposal above — userEmail is
  // routinely undefined from the browser's review UI, and exec's bindParams
  // does not coalesce undefined to null the way bulkInsert does.
  const reviewer = userEmail || 'anonymous';
  const now = new Date().toISOString();
  await exec(
    `UPDATE partner_proposals
        SET status = 'rejected', reviewed_by = @reviewed_by, reviewed_at = @reviewed_at
      WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { reviewed_by: reviewer, reviewed_at: now, companyId, proposalId }
  );

  await emitEvent(ctx, 'partner.proposal.rejected', 'partner_proposal', proposalId, {});
  return { rejected: true };
}

/**
 * partner.proposal.alias — proposed → aliased (terminal), a third resolution
 * alongside approve/reject: the reviewer has recognized this proposal as the
 * SAME real-world partner as an existing one, not a genuinely new partner.
 * No row is inserted into partners; the proposal is marked resolved and, if
 * it originated from a drafted bill (source_bill_id), that bill is relinked
 * to the existing partner — otherwise resolving the duplicate would just
 * suppress the warning with no lasting effect. Still crystallizes a mapping
 * suggestion (§2.5, same as approve) when source data exists, using the
 * EXISTING partner's own known-good account rather than the now-discarded
 * proposal's guess — the reviewer just confirmed which account is correct.
 */
async function aliasPartnerProposal(ctx) {
  const { companyId, body, userEmail } = ctx;
  const { proposalId, partnerId } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });
  if (!partnerId) throw Object.assign(new Error('partnerId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT * FROM partner_proposals
     WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Partner proposal not found'), { code: 'NOT_FOUND' });
  const prop = rows[0];
  if (String(prop.status) !== 'proposed') {
    throw Object.assign(te('Cannot alias a proposal in status \'{status}\' (only \'proposed\' can be aliased)', { status: prop.status }), { code: 'INVALID_STATUS' });
  }

  const targetRows = await query(
    `SELECT partner_id, name, default_expense_account FROM partners
     WHERE company_id = @companyId AND partner_id = @partnerId`,
    { companyId, partnerId }
  );
  if (targetRows.length === 0) {
    throw Object.assign(te('Partner \'{partnerId}\' not found', { partnerId }), { code: 'NOT_FOUND' });
  }
  const target = targetRows[0];

  // Same 'anonymous' fallback as approve/reject above.
  const reviewer = userEmail || 'anonymous';
  const now = new Date().toISOString();
  await exec(
    `UPDATE partner_proposals
        SET status = 'aliased', reviewed_by = @reviewed_by, reviewed_at = @reviewed_at,
            aliased_to_partner_id = @partnerId
      WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { reviewed_by: reviewer, reviewed_at: now, companyId, proposalId, partnerId }
  );

  if (prop.source_bill_id) {
    await exec(
      `UPDATE bills SET partner_id = @partnerId, partner_name = @partnerName
        WHERE company_id = @companyId AND bill_id = @billId`,
      { partnerId, partnerName: target.name, companyId, billId: prop.source_bill_id }
    );
  }

  await emitEvent(ctx, 'partner.proposal.aliased', 'partner_proposal', proposalId,
    { partner_id: partnerId, name: prop.name, aliased_to: target.name });

  // ── §2.5-style auto-learning, same shape as approve — see that function's
  // matching block for the query/insert this mirrors.
  if (prop.source_proposal_id) {
    try {
      const jpRows = await query(
        `SELECT description FROM journal_proposals
         WHERE company_id = @companyId AND proposal_id = @proposalId
         LIMIT 1`,
        { companyId, proposalId: prop.source_proposal_id }
      );
      const rawDesc = (jpRows.length > 0 && jpRows[0].description) || prop.source_description || null;
      if (rawDesc) {
        const pattern = normalizeDescription(rawDesc);
        if (pattern) {
          const existingRule = await query(
            `SELECT mapping_id FROM bank_mappings
             WHERE company_id = @companyId AND is_active = true
               AND UPPER(pattern) = UPPER(@pattern)`,
            { companyId, pattern }
          );
          const existingSuggestion = await query(
            `SELECT suggestion_id FROM mapping_suggestions
             WHERE company_id = @companyId AND status = 'proposed'
               AND UPPER(description_pattern) = UPPER(@pattern)`,
            { companyId, pattern }
          );
          if (existingRule.length === 0 && existingSuggestion.length === 0) {
            const suggestionId = uuid();
            const learningEvidence = [{
              type: 'partner_alias_auto_learn',
              description: `Auto-created from partner proposal '${prop.name}' aliased to existing partner '${target.name}'`,
              partner_proposal_id: proposalId,
              source_proposal_id: prop.source_proposal_id,
              aliased_to_partner_id: partnerId,
            }];
            await bulkInsert('mapping_suggestions', [{
              company_id: companyId,
              suggestion_id: suggestionId,
              bank_account: null,
              description_pattern: pattern,
              suggested_account: target.default_expense_account || null,
              suggested_vat_code: prop.suggested_vat_code || null,
              suggested_dimensions: null,
              suggested_amount_sign: 'any',
              suggested_match_type: 'contains',
              evidence: JSON.stringify(learningEvidence),
              source_proposal_id: prop.source_proposal_id || null,
              status: 'proposed',
              created_by: userEmail,
              reviewed_by: null,
              reviewed_at: null,
              created_at: now,
            }]);
            await emitEvent(ctx, 'mapping.suggested', 'mapping_suggestion', suggestionId,
              { description_pattern: pattern, suggested_account: target.default_expense_account || null,
                source_proposal_id: prop.source_proposal_id || null });
          }
        }
      }
    } catch (learnErr) {
      // Auto-learning failure is non-fatal — the alias itself already succeeded.
      console.warn(`partner.proposal.alias: auto-learning failed: ${learnErr.message}`);
    }
  }

  return { aliased: true, partner_id: partnerId, proposal_id: proposalId };
}

/**
 * partner.proposal.list — list proposals, filter by status.
 */
async function listPartnerProposals(ctx) {
  const { companyId, body } = ctx;
  const status = body && body.status && String(body.status).trim() !== '' ? String(body.status).trim() : null;
  const rawLimit = Number(body && body.limit);
  const limit = (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.min(Math.floor(rawLimit), 1000) : 100;

  if (status) {
    return query(
      `SELECT * FROM partner_proposals
       WHERE company_id = @companyId AND status = @status
       ORDER BY created_at DESC
       LIMIT @lim`,
      { companyId, status, lim: limit }
    );
  }
  return query(
    `SELECT * FROM partner_proposals
     WHERE company_id = @companyId
     ORDER BY created_at DESC
     LIMIT @lim`,
    { companyId, lim: limit }
  );
}

/**
 * partner.proposal.get — get one proposal by id.
 */
async function getPartnerProposal(ctx) {
  const { companyId, body } = ctx;
  const { proposalId } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });
  const rows = await query(
    `SELECT * FROM partner_proposals
     WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Partner proposal not found'), { code: 'NOT_FOUND' });
  return rows[0];
}

module.exports = { handlePartners, listPartners };
