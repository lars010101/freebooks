'use strict';
/**
 * freeBooks — what a year-end step is about to book, for its dialog
 * (Calendar → Close Checklist). The step builds its journal lines as always;
 * with dryRun it hands them here instead of writing them, so what is shown is
 * what gets booked. Amounts in the company's currency.
 */
const { query } = require('./db');

/** Journal lines → [{ date, journal, description, lines: [{ account_code, account_name, debit, credit }] }], one per voucher. */
async function previewVouchers(companyId, lines, more = {}) { // more: names of accounts that will be added
  const names = new Map((await query(`SELECT account_code, ANY_VALUE(account_name) AS name FROM accounts WHERE company_id = @companyId GROUP BY account_code`, { companyId })).map((a) => [a.account_code, a.name]));
  const journals = new Map((await query(`SELECT journal_id, code FROM journals WHERE company_id = @companyId`, { companyId })).map((j) => [j.journal_id, j.code]));
  const out = new Map();
  for (const l of lines) {
    // Without a journal the ledger guard (db.js) numbers it in MISC.
    if (!out.has(l.batch_id)) out.set(l.batch_id, { date: String(l.date).slice(0, 10), journal: journals.get(l.journal_id) || 'MISC', description: l.voucher_text || l.description || '', lines: [] });
    out.get(l.batch_id).lines.push({ account_code: l.account_code, account_name: names.get(l.account_code) || more[l.account_code] || '', debit: Number(l.debit_home) || 0, credit: Number(l.credit_home) || 0 });
  }
  return [...out.values()];
}

module.exports = { previewVouchers };
