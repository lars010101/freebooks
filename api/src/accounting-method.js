'use strict';
/**
 * freeBooks — the company's accounting method (docs/cash-method-spec.md).
 *
 * 'accrual' = invoice method (faktureringsmetoden), the default;
 * 'cash'    = cash method (kontantmetoden / bokslutsmetoden): a bill's cost
 *             is booked when paid, open bills at fiscal-year end.
 *
 * Read from v_companies_latest: companies is append-versioned (a settings
 * edit inserts a new row), so the raw table can return a stale row.
 */
const { query } = require('./db');

async function getAccountingMethod(companyId, q) {
  const rows = await (q || query)(
    `SELECT accounting_method FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  return rows[0] && rows[0].accounting_method === 'cash' ? 'cash' : 'accrual';
}

async function isCashMethod(companyId, q) {
  return (await getAccountingMethod(companyId, q)) === 'cash';
}

module.exports = { getAccountingMethod, isCashMethod };
