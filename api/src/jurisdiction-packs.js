'use strict';
/**
 * freeBooks — jurisdiction pack loader.
 *
 * Reads `db/jurisdictions/<code>/jurisdiction.json` (path relative to the
 * repository root — resolved from this module's `__dirname/../..`) and caches
 * the parsed descriptor in a Map keyed by jurisdiction code. Returns `null`
 * when the pack file is missing or unparseable so callers can treat an
 * unknown jurisdiction as "no pack" without a thrown exception.
 *
 * Generic by design: a sibling workstream reuses this loader for non-contact
 * pack fields (tax attributes, reporting standards, …), so it exposes the
 * whole pack object plus the thin `contactAttributesFor(code)` helper used by
 * the Company settings registry and the SRU generator.
 */

const path = require('path');
const fs = require('fs');

// FREEBOOKS_PACKS_DIR: another folder of packs, for developing and testing one.
// A pack may contain code (emitters/), which runs with full access to the
// books: only use packs you trust.
const PACKS_DIR = process.env.FREEBOOKS_PACKS_DIR
  ? path.resolve(process.env.FREEBOOKS_PACKS_DIR) : path.resolve(__dirname, '../../db/jurisdictions');
const SAFE_NAME = /^[A-Za-z0-9-][A-Za-z0-9_-]*$/;

/** A file of a pack, or null when there is no such pack or file. */
function packFile(code, ...parts) {
  if (!SAFE_NAME.test(String(code || ''))) return null;
  const file = path.join(PACKS_DIR, String(code), ...parts);
  return fs.existsSync(file) ? file : null;
}
function readPackJson(code, ...parts) {
  const file = packFile(code, ...parts);
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}
/** The pack's own code that writes one file format: <CC>/emitters/<name>.js, or null. */
function packEmitter(code, name) {
  const file = SAFE_NAME.test(String(name || '')) ? packFile(code, 'emitters', name + '.js') : null;
  return file ? require(file) : null;
}
/** The pack's filings (filings/*.json); a file that doesn't parse is left out,
 *  the pack linter (tests/jurisdiction-packs.mjs) reports it. */
function packFilings(code) {
  const dir = packFile(code, 'filings');
  if (!dir) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().flatMap((f) => {
    try { return [readPackJson(code, 'filings', f)]; } catch (e) { return []; }
  });
}
/** How amounts are written in the company's country; en-SG (1,234.50) unless the pack says otherwise. */
function numberLocaleFor(code) {
  const pack = getJurisdictionPack(code);
  return (pack && pack.numberLocale) || 'en-SG';
}
/** What VAT is called in English ('VAT', 'GST'); language packs translate it. */
function taxLabelFor(code) {
  const m = packManifest(code);
  return m.vat_label || m.vat_name || 'VAT';
}
function packManifest(code) {
  try { return readPackJson(code, 'manifest.json') || {}; } catch (e) { return {}; }
}
/** Is the company's tax ID missing or mistyped? Only for packs with a taxIdCheck
 *  ({ digits, luhn }: that many digits, the last one a Luhn check digit). */
function taxIdProblem(code, taxId) {
  const check = (getJurisdictionPack(code) || {}).taxIdCheck;
  if (!check) return false;
  const digits = String(taxId || '').replace(/\D+/g, '');
  if (digits.length !== check.digits) return true;
  return !!check.luhn && [...digits].reverse().reduce((t, c, i) => { const n = Number(c) * (i % 2 ? 2 : 1); return t + (n > 9 ? n - 9 : n); }, 0) % 10 !== 0;
}

const cache = new Map();

/**
 * Load (and cache) the jurisdiction pack descriptor for `code`.
 * @param {string} code Jurisdiction code, e.g. 'SE' / 'SG'.
 * @returns {object|null} The parsed pack, or null when the file is missing or
 *   fails to parse.
 */
function getJurisdictionPack(code) {
  if (!code) return null;
  const key = String(code);
  if (cache.has(key)) return cache.get(key);
  let pack = null;
  try {
    pack = readPackJson(key, 'jurisdiction.json');
  } catch (e) {
    pack = null;
  }
  cache.set(key, pack);
  return pack;
}

/**
 * Contact attributes declared by the pack (adresses/postnr/postort/contact_*
 * for SE). Returns `[]` when the pack is missing or declares none.
 * @param {string} code Jurisdiction code.
 * @returns {Array<{key:string,label:string,format?:string,required?:boolean}>}
 */
function contactAttributesFor(code) {
  const pack = getJurisdictionPack(code);
  return (pack && Array.isArray(pack.contactAttributes)) ? pack.contactAttributes : [];
}

/**
 * Integration declared by the pack (`integrations.<name>`), e.g.
 * `packIntegration('SE', 'sie')` → `{ export: true, import: true }`.
 * Returns `null` when the pack is missing or declares no such integration —
 * callers treat null as "not available for this jurisdiction".
 * @param {string} code Jurisdiction code.
 * @param {string} name Integration name (e.g. 'sie').
 * @returns {object|null}
 */
function packIntegration(code, name) {
  const pack = getJurisdictionPack(code);
  const integ = pack && pack.integrations && pack.integrations[name];
  return integ || null;
}

/**
 * Closing configuration declared by the pack (`closing.required`,
 * `closing.retainedEarningsAccount`, `closing.closingAccount`).
 * Returns `null` when the pack is missing or declares no closing block.
 * @param {string} code Jurisdiction code.
 * @returns {{required:boolean, retainedEarningsAccount:string, closingAccount:string}|null}
 */
function closingConfigFor(code) {
  const pack = getJurisdictionPack(code);
  if (!pack || !pack.closing) return null;
  return pack.closing;
}

/**
 * FX revaluation configuration declared by the pack (`fxRevaluation.monetaryTypes`,
 * `fxRevaluation.gainLossAccount`). Returns `null` when the pack is missing or
 * declares no fxRevaluation block — callers fall back to a safe default
 * (['Asset', 'Liability'] — no Equity, per IAS 21).
 * @param {string} code Jurisdiction code.
 * @returns {{monetaryTypes:string[], gainLossAccount:string}|null}
 */
function fxRevaluationConfigFor(code) {
  const pack = getJurisdictionPack(code);
  if (!pack || !pack.fxRevaluation) return null;
  return pack.fxRevaluation;
}

/**
 * Bank-statement wording declared by the pack (#324): `headerAliases`
 * ({ date|amount|description|counterparty|transaction_id: [header, …] }) and
 * `balanceRowWords` (words marking a dateless balance row). Returns `{}` when
 * the pack declares none — the generic English defaults in agent-loop.js
 * apply alone.
 * @param {string} code Jurisdiction code.
 * @returns {{headerAliases?:Object<string,string[]>, balanceRowWords?:string[]}}
 */
function bankStatementConfigFor(code) {
  const pack = getJurisdictionPack(code);
  return (pack && pack.bankStatement) || {};
}

/**
 * Starter bank rules the pack declares for a statement account (#326):
 * { label, rules: [{ pattern, accounts: [code|'@bank', …], amount_sign }] },
 * or null.
 */
function bankRuleTemplatesFor(code, statementAccount) {
  const pack = getJurisdictionPack(code);
  const t = pack && pack.bankRuleTemplates && pack.bankRuleTemplates[String(statementAccount)];
  return t && Array.isArray(t.rules) ? t : null;
}

/**
 * How a company moves its books in from another program (#327): the pack's
 * bookImport block ({ integration, action, formatName, programs,
 * whereToFind, accept }), only when its integration allows import; else null.
 */
function bookImportFor(code) {
  const pack = getJurisdictionPack(code);
  const bi = pack && pack.bookImport;
  if (!bi || !bi.action) return null;
  const integ = bi.integration ? packIntegration(code, bi.integration) : null;
  if (bi.integration && !(integ && integ.import)) return null;
  return bi;
}

/**
 * Ledger exports the pack offers (top-bar download menu): [{ type, label,
 * title }], each only when its integration allows export. [] when none.
 */
function ledgerExportsFor(code) {
  const pack = getJurisdictionPack(code);
  return ((pack && pack.ledgerExports) || []).filter((x) => {
    if (!x || !x.type) return false;
    if (!x.integration) return true;
    const integ = packIntegration(code, x.integration);
    return !!(integ && integ.export);
  }).map((x) => ({ type: x.type, label: x.label || x.type, title: x.title || '' }));
}

/**
 * Every installed pack, for the new-company wizard (#328): what it asks and
 * offers, from the pack's manifest.json and jurisdiction.json — nothing about
 * a jurisdiction is written into the wizard itself.
 */
function listPacks() {
  let dirs = [];
  try { dirs = fs.readdirSync(PACKS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name); } catch (e) { return []; }
  const out = [];
  for (const code of dirs.sort()) {
    const j = getJurisdictionPack(code);
    if (!j) continue;
    const m = packManifest(code);
    out.push({
      code,
      name: j.name || m.country_name || code,
      currency: j.currency || m.currency || '',
      reportingStandards: j.reportingStandards || m.reporting_standards || [],
      defaultReportingStandard: j.defaultReportingStandard || m.default_standard || '',
      taxIdFormat: j.taxIdFormat || '',
      taxIdExample: m.tax_id_example || '',
      taxIdLabel: m.tax_id_label || 'Tax ID',
      // Optional tidy-up of a typed number into the usual form (SE: a dash
      // after the sixth of ten digits): { from: regex, to: replacement }.
      taxIdRewrite: m.tax_id_rewrite || null,
      vatName: m.vat_name || 'VAT',
      // What VAT is called in a sentence in English ('VAT', 'GST'); language
      // packs translate it.
      vatLabel: m.vat_label || m.vat_name || 'VAT',
      vatPeriods: m.vat_periods || ['annual'],
      accountingMethods: m.accounting_methods || ['accrual'],
      defaultAccountingMethod: m.default_accounting_method || 'accrual',
      preview: m.status === 'preview',
      // One plain line per reporting standard: { K2: 'Simplified rules…' }.
      reportingStandardNotes: m.reporting_standard_notes || {},
      reportingStandardNames: m.reporting_standard_names || {},
      // The country's own words for the two methods, and its rule for choosing.
      accountingMethodNames: m.accounting_method_names || {},
      accountingMethodNote: m.accounting_method_note || '',
      maxFiscalYearMonths: m.max_fiscal_year_months || null,
      coaName: m.coa_standard || '',
      bookImport: ((bi) => (bi ? { formatName: bi.formatName || '', programs: bi.programs || '' } : null))(bookImportFor(code)),
    });
  }
  return out;
}

/** The jurisdiction's display name ('Sweden'), or null. */
function jurisdictionNameFor(code) {
  const pack = getJurisdictionPack(code);
  return (pack && pack.name) || null;
}

/** The pack chart's account for a Default (e.g. 'Discount received'): { account_code, account_name } or null. */
function packAccountForRole(code, role) {
  try {
    return (readPackJson(code, 'coa.json') || []).find((a) => a.default_role === role) || null;
  } catch (e) { return null; }
}

module.exports = { PACKS_DIR, packFile, readPackJson, packEmitter, packFilings, packManifest, numberLocaleFor, taxLabelFor, taxIdProblem, packAccountForRole, getJurisdictionPack, contactAttributesFor, packIntegration, closingConfigFor, fxRevaluationConfigFor, bankStatementConfigFor, jurisdictionNameFor, bankRuleTemplatesFor, bookImportFor, ledgerExportsFor, listPacks };
