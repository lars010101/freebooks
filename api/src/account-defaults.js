'use strict';
/**
 * freeBooks — the subtype and cash flow category an account has by its number,
 * from the country pack (account-defaults.json, docs/jurisdiction-pack.md §4c).
 *
 * The pack's own chart carries both; accounts that come from a SIE file or are
 * added by hand get them here. Only blanks are filled: what someone has chosen
 * is never changed. No file in the pack, or no range for the number: blank.
 */
const { query, withTransaction } = require('./db');
const { readPackJson } = require('./jurisdiction-packs');
const { inRanges } = require('../../reports/statement-layout');

const BALANCE = new Set(['Asset', 'Liability', 'Equity']);

/** The first entry whose ranges hold the number decides. */
function accountDefaults(jurisdiction, code, type) {
  let d = null;
  try { d = readPackJson(jurisdiction, 'account-defaults.json'); } catch (e) { /* the pack linter reports it */ }
  if (!d) return { account_subtype: null, cf_category: null };
  const sub = (d.subtype || []).find((x) => x.type === type && inRanges(code, x.ranges));
  // Income and costs reach the cash flow through the result, not by category.
  const cf = BALANCE.has(type) && (d.cashFlow || []).find((x) => inRanges(code, x.ranges));
  return { account_subtype: sub ? sub.subtype : null, cf_category: cf ? cf.category : null };
}

const jurisdictionOf = async (companyId, q = query) => ((await q(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0] || {}).jurisdiction;

/** Blanks the pack can fill: [{ account_code, account_name, account_subtype?, cf_category? }] with only what is missing. */
async function missingDefaults(companyId, q = query) {
  const jurisdiction = await jurisdictionOf(companyId, q);
  const rows = await q(`SELECT account_code, account_name, account_type, account_subtype, cf_category FROM accounts
    WHERE company_id = @companyId AND (COALESCE(account_subtype, '') = '' OR COALESCE(cf_category, '') = '') ORDER BY account_code`, { companyId });
  return rows.flatMap((a) => {
    const d = accountDefaults(jurisdiction, a.account_code, a.account_type), out = { account_code: a.account_code, account_name: a.account_name };
    if (!a.account_subtype && d.account_subtype) out.account_subtype = d.account_subtype;
    if (!a.cf_category && d.cf_category) out.cf_category = d.cf_category;
    return out.account_subtype || out.cf_category ? [out] : [];
  });
}

/** coa.defaults.missing / coa.defaults.fill */
async function handleAccountDefaults(ctx, action) {
  const { companyId } = ctx;
  if (action === 'coa.defaults.missing') return { accounts: await missingDefaults(companyId) };
  return withTransaction(async (db) => {
    const accounts = await missingDefaults(companyId, db.query);
    for (const a of accounts) {
      await db.exec(`UPDATE accounts SET account_subtype = COALESCE(NULLIF(account_subtype, ''), @sub), cf_category = COALESCE(NULLIF(cf_category, ''), @cf)
        WHERE company_id = @companyId AND account_code = @code`, { companyId, code: a.account_code, sub: a.account_subtype || null, cf: a.cf_category || null });
    }
    return { accounts };
  });
}

module.exports = { accountDefaults, jurisdictionOf, missingDefaults, handleAccountDefaults };
