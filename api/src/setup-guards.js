'use strict';
/**
 * freeBooks — where an account, VAT code, WHT code or center is used
 * (accounting setup review, 2026-12-07).
 *
 * Deleting something still referenced broke history (a deleted VAT code's
 * lines vanished from every VAT return) or left dangling references (bills,
 * bank rules, other centers, settings). Each function returns plain-language
 * uses, empty when nothing refers to it; callers refuse a delete — or a
 * history-rewriting edit — while the list isn't empty.
 */
const { query } = require('./db');

async function count(sql, params) {
  const r = await query(sql, params);
  return Number((r[0] && r[0].n) || 0);
}

function uses(list) {
  return list.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
}

async function accountUses(companyId, code) {
  const p = { companyId, code };
  return uses([
    [await count(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND account_code = @code`, p), 'journal line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM vat_codes WHERE company_id = @companyId AND (vat_account_input = @code OR vat_account_output = @code)`, p), 'VAT code(s)'],
    [await count(`SELECT COUNT(*) AS n FROM wht_codes WHERE company_id = @companyId AND wht_account = @code`, p), 'WHT code(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bank_mappings WHERE company_id = @companyId AND (debit_account = @code OR credit_account = @code)`, p), 'bank rule(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND (ap_account = @code OR expense_account = @code)`, p)
      + await count(`SELECT COUNT(*) AS n FROM bill_lines WHERE company_id = @companyId AND expense_account = @code`, p), 'bill(s) or bill line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND ar_account = @code`, p)
      + await count(`SELECT COUNT(*) AS n FROM invoice_lines WHERE company_id = @companyId AND revenue_account = @code`, p), 'invoice(s) or invoice line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM partners WHERE company_id = @companyId AND (default_expense_account = @code OR default_ap_account = @code OR default_revenue_account = @code OR default_ar_account = @code)`, p).catch(() => 0), 'partner default(s)'],
    [await count(`SELECT COUNT(*) AS n FROM settings WHERE company_id = @companyId AND value = @code AND key LIKE '%account%'`, p), 'setting(s)'],
  ]);
}

/** Posted uses only: what makes a VAT code's history depend on it. */
async function vatPostedUses(companyId, code) {
  return uses([
    [await count(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND vat_code = @code`, { companyId, code }), 'journal line(s)'],
  ]);
}

async function vatUses(companyId, code) {
  const p = { companyId, code };
  return (await vatPostedUses(companyId, code)).concat(uses([
    [await count(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND vat_code = @code`, p)
      + await count(`SELECT COUNT(*) AS n FROM bill_lines WHERE company_id = @companyId AND vat_code = @code`, p), 'bill(s) or bill line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM invoice_lines WHERE company_id = @companyId AND vat_code = @code`, p), 'invoice line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM partners WHERE company_id = @companyId AND default_sales_vat_code = @code`, p), 'partner default(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bank_mappings WHERE company_id = @companyId AND vat_code = @code`, p), 'bank rule(s)'],
  ]));
}

async function whtUses(companyId, code) {
  const p = { companyId, code };
  return uses([
    [await count(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND wht_code = @code`, p).catch(() => 0), 'journal line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND wht_code = @code`, p)
      + await count(`SELECT COUNT(*) AS n FROM bill_lines WHERE company_id = @companyId AND wht_code = @code`, p), 'bill(s) or bill line(s)'],
  ]);
}

async function centerUses(companyId, id) {
  const p = { companyId, id };
  return uses([
    [await count(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND (cost_center = @id OR profit_center = @id)`, p), 'journal line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND (cost_center = @id OR profit_center = @id)`, p)
      + await count(`SELECT COUNT(*) AS n FROM bill_lines WHERE company_id = @companyId AND (cost_center = @id OR profit_center = @id)`, p), 'bill(s) or bill line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM invoice_lines WHERE company_id = @companyId AND (cost_center = @id OR profit_center = @id)`, p), 'invoice line(s)'],
    [await count(`SELECT COUNT(*) AS n FROM bank_mappings WHERE company_id = @companyId AND (cost_center = @id OR profit_center = @id)`, p), 'bank rule(s)'],
    [await count(`SELECT COUNT(*) AS n FROM partners WHERE company_id = @companyId AND default_cost_center = @id`, p), 'partner default(s)'],
    [await count(`SELECT COUNT(*) AS n FROM centers WHERE company_id = @companyId AND profit_center_id = @id AND center_id <> @id`, p), 'cost center(s) under it'],
  ]);
}

function inUseError(what, list, hint) {
  return Object.assign(new Error(`${what} is in use (${list.join(', ')})${hint ? ' — ' + hint : ''}`), { code: 'REFERENTIAL_INTEGRITY', details: { uses: list } });
}

module.exports = { accountUses, vatUses, vatPostedUses, whtUses, centerUses, inUseError };
