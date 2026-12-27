'use strict';
/**
 * freeBooks — period.close handler (P2-1).
 * Posts a summary year-end closing entry: P&L net → closing account → RE account.
 * Jurisdiction-pack driven (closingConfigFor). Not a line-by-line zeroing.
 */
const { te } = require('./i18n');   // #333: messages in the reader's language
const { query, bulkInsert } = require('./db');
const { auditLog } = require('./audit');
const { emitEvent } = require('./events');
const { closingConfigFor } = require('./jurisdiction-packs');
const { randomUUID: uuid } = require('crypto');

async function handleClose(ctx) {
  const { companyId, userEmail, body } = ctx;
  if (!body.periodId) throw Object.assign(new Error('periodId required'), { code: 'INVALID_INPUT' });

  // 1. Load company to get jurisdiction
  const coRows = await query(
    `SELECT jurisdiction FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`,
    { companyId }
  );
  if (!coRows.length) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const jurisdiction = coRows[0].jurisdiction;

  // 2. Load closing config from pack
  const closing = closingConfigFor(jurisdiction);
  if (!closing || closing.required !== true) {
    return { closed: false, reason: 'Closing not required for jurisdiction ' + jurisdiction };
  }
  const closingAccount = closing.closingAccount;
  const reAccount = closing.retainedEarningsAccount;
  if (!closingAccount || !reAccount) {
    throw Object.assign(new Error('Pack closing config missing account codes'), { code: 'INVALID_INPUT' });
  }

  // 3. Resolve period (latest version, same pattern as period.close_check)
  const periodRows = await query(
    `SELECT period_name, start_date, end_date FROM (
       SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
       FROM periods WHERE company_id = @companyId AND period_name = @pid
     ) WHERE rn = 1`,
    { companyId, pid: body.periodId }
  );
  if (!periodRows.length) throw Object.assign(te('Period \'{periodId}\' not found', { periodId: body.periodId }), { code: 'NOT_FOUND' });
  const period = periodRows[0];
  const s = String(period.start_date).slice(0, 10);
  const e = String(period.end_date).slice(0, 10);

  // 3b. Cash method (cash-method spec §6): open bills must be booked at year
  // end before the year can close.
  const { isCashMethod } = require('./accounting-method');
  if (await isCashMethod(companyId)) {
    const open = await query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount - amount_paid), 0) AS total FROM bills
       WHERE company_id = @companyId AND status = 'posted' AND booked_at IS NULL AND cash_lines IS NOT NULL
         AND CAST(date AS DATE) <= CAST(@e AS DATE) AND amount - amount_paid > 0.005`,
      { companyId, e });
    const invoices = (await require('./receipts').openToBook(companyId, e)).length;
    if (invoices) throw Object.assign(te('Cash method: {value} open customer invoice(s) are not booked yet. Run "Book open invoices" for {e} before closing the year.', { value: invoices, e }), { code: 'VALIDATION', details: { unbookedInvoices: invoices } });
    if (Number(open[0].n) > 0) {
      throw Object.assign(te('Cash method: {value} open bill(s) are not booked yet. Run "Book open invoices" for {e} before closing the year.', { value: open[0].n, e }), { code: 'VALIDATION', details: { unbookedBills: Number(open[0].n) } });
    }
  }

  // 4–6. What is left to close: the period's P&L plus what closing entries
  // have already moved through the closing account (credit-positive, like
  // the P&L). 0 = closed. Entries added to a closed year leave a remainder,
  // which a second close posts as a closing adjustment (calendar review,
  // 2026-12-07; before, a closed year stayed "closed" whatever changed).
  const plRows = await query(
    `SELECT
       COALESCE(SUM(CASE WHEN a.account_type = 'Revenue' THEN je.credit_home - je.debit_home ELSE 0 END), 0) AS income,
       COALESCE(SUM(CASE WHEN a.account_type IN ('Expense', 'Cost of Sales') THEN je.debit_home - je.credit_home ELSE 0 END), 0) AS costs
     FROM journal_entries je
     JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
     WHERE je.company_id = @companyId
       AND je.date BETWEEN @start AND @end
       AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales')`,
    { companyId, start: s, end: e }
  );
  const closedRows = await query(
    `SELECT COALESCE(SUM(credit_home - debit_home), 0) AS moved, COUNT(*) AS n FROM journal_entries
     WHERE company_id = @companyId AND date BETWEEN @start AND @end AND account_code = @closingAcct`,
    { companyId, start: s, end: e, closingAcct: closingAccount }
  );
  const income = Number(plRows[0].income || 0), costs = Number(plRows[0].costs || 0), moved = Number(closedRows[0].moved || 0);
  const plNet = Math.round((income - costs + moved) * 100) / 100;
  const isAdjustment = Number(closedRows[0].n) > 0;

  if (Math.abs(plNet) < 0.005) {
    if (body.dryRun) return { dryRun: true, net: 0, income, costs, moved, vouchers: [] };
    if (isAdjustment) {
      const last = await query(
        `SELECT batch_id FROM journal_entries WHERE company_id = @companyId AND date BETWEEN @start AND @end
           AND account_code = @closingAcct AND reversed_by IS NULL ORDER BY created_at DESC LIMIT 1`,
        { companyId, start: s, end: e, closingAcct: closingAccount });
      return { closed: true, already: true, batchId: last.length ? last[0].batch_id : null };
    }
    await auditLog(companyId, 'period', body.periodId, 'period.close', userEmail, null);
    return { closed: true, periodId: body.periodId, net: 0, message: 'P&L is zero, no closing entry needed' };
  }

  // 7. Post balanced journal batch
  const batchId = uuid();
  const now = new Date().toISOString();
  const isProfit = plNet > 0;
  const amount = Math.abs(plNet);
  const baseLine = {
    company_id: companyId, batch_id: batchId, date: e, currency: '',
    fx_rate: 1.0, vat_code: null, vat_amount: 0, vat_amount_home: 0,
    net_amount: 0, net_amount_home: 0, source: 'period_close',
    cost_center: null, profit_center: null, reverses: null, reversed_by: null,
    bill_id: null, created_by: userEmail, created_at: now
  };

  // For profit: D closingAccount (zero the closing acct), C reAccount (result to RE)
  // For loss: C closingAccount, D reAccount
  const lines = [
    { ...baseLine, entry_id: uuid(), account_code: closingAccount,
      debit: isProfit ? amount : 0, credit: isProfit ? 0 : amount,
      debit_home: isProfit ? amount : 0, credit_home: isProfit ? 0 : amount,
      description: `Year-end close ${body.periodId}${isAdjustment ? ' (adjustment)' : ''}: P&L net to closing`, reference: null },
    { ...baseLine, entry_id: uuid(), account_code: reAccount,
      debit: isProfit ? 0 : amount, credit: isProfit ? amount : 0,
      debit_home: isProfit ? 0 : amount, credit_home: isProfit ? amount : 0,
      description: `Year-end close ${body.periodId}${isAdjustment ? ' (adjustment)' : ''}: result to retained earnings`, reference: null },
  ];

  // Set currency from company
  const coCur = await query(`SELECT currency FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
  if (coCur.length) lines.forEach(l => l.currency = coCur[0].currency);

  if (body.dryRun) return { dryRun: true, net: plNet, income, costs, moved, vouchers: await require('./voucher-preview').previewVouchers(companyId, lines) };

  // reference null: the ledger guard (db.js) numbers the voucher in MISC and
  // refuses a locked or undefined period (it was "CLOSE/<period>", outside
  // any journal's running numbers, with no lock check).
  await bulkInsert('journal_entries', lines);

  // 8. Audit + event
  await auditLog(companyId, 'period', body.periodId, 'period.close', userEmail, null);
  await emitEvent(ctx, 'period.closed', 'period', body.periodId, { periodId: body.periodId, net: plNet, batchId, closedAt: now });

  return { closed: true, periodId: body.periodId, net: plNet, batchId };
}

module.exports = { handleClose };
