'use strict';
/**
 * Year-end revaluation of foreign-currency balances, and what happens to it
 * afterwards; VAT on credited sales and purchases entered as vouchers.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql } = require('../test-utils/helpers');

const TODAY = new Date().toLocaleDateString('sv-SE'); // a cancelled bill is open until the day it is cancelled
let srv, baseUrl;
const CO = 'FXR', Y = new Date().getUTCFullYear() - 2, N = Y + 1;
const call = async (action, body = {}) => {
  const r = await api(baseUrl, action, { companyId: CO, ...body });
  assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`);
  return r.body.data;
};
const balance = async (account, to = '9999-12-31') => Number((await sql(baseUrl, srv.adminToken,
  `SELECT COALESCE(SUM(debit_home - credit_home), 0) AS v FROM journal_entries WHERE company_id='${CO}' AND account_code='${account}' AND date <= '${to}'`))[0].v);
const lines = async (batch) => Object.fromEntries((await sql(baseUrl, srv.adminToken,
  `SELECT account_code, SUM(debit_home - credit_home) AS v FROM journal_entries WHERE company_id='${CO}' AND batch_id='${batch}' GROUP BY 1 ORDER BY 1`)).map((r) => [r.account_code, Number(r.v)]));
const bill = (ref, date, amount, extra = {}) => call('bill.create', { bill: { partner_name: 'Cloud Inc', vendor_ref: ref, date, due_date: date, currency: 'USD', ap_account: '2440',
  lines: [{ expense_account: extra.account || '6540', amount, vat_code: extra.vat }], ...(extra.bill || {}) } });
const revalue = (date) => call('fx.revaluation_post', { revalDate: date });
const control = async (to) => (await sql(baseUrl, srv.adminToken, `SELECT status, difference FROM ap_control('${CO}', '${to}')`)).map((r) => [r.status, Number(r.difference)]);

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); baseUrl = srv.baseUrl;
  await api(baseUrl, 'setup.add_company', { company: { company_id: CO, company_name: 'FXR AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  for (const y of [Y, N, N + 1]) await call('period.upsert', { period: { period_id: `FY${y}`, start_date: `${y}-01-01`, end_date: `${y}-12-31` } });
  await call('fx.rates.save', { rates: [[`${Y}-06-01`, 10], [`${Y}-12-31`, 11], [`${N}-12-31`, 12], [TODAY, 12]].map(([date, rate]) => ({ date, from_currency: 'USD', to_currency: 'SEK', rate })) });
});
after(async () => { await srv.cleanup(); });

const b = {};
test('only what is open on the day is revalued: not VAT, equipment or paid bills', async () => {
  b.part = await bill('PART', `${Y}-06-01`, 100);
  b.cancel = await bill('CANCEL', `${Y}-06-01`, 200);
  b.one = await bill('ONE', `${Y}-06-01`, 300);
  b.two = await bill('TWO', `${Y}-06-01`, 400);
  b.credit = await bill('CREDIT', `${Y}-06-01`, 50, { bill: { doc_type: 'credit_note' } });
  b.paid = await bill('PAID', `${Y}-06-01`, 1000, { vat: 'SERCX' });
  b.computer = await bill('PC', `${Y}-06-01`, 500, { account: '1250' });
  for (const x of [b.paid, b.computer]) await call('payment.record', { billId: x.billId, amount: x === b.paid ? 1000 : 500, date: `${Y}-06-10`, bankAccount: '1930', fxRate: 10 });
  await call('journal.post', { lines: [{ date: `${Y}-06-01`, account_code: '1940', debit: 70, credit: 0, currency: 'USD', fx_rate: 10 }, { date: `${Y}-06-01`, account_code: '2081', debit: 0, credit: 700 }] });

  const p = await call('fx.revaluation_preview', { revalDate: `${Y}-12-31` });
  assert.deepEqual(p.adjustments.map((a) => [a.accountCode, a.foreignBalance, a.fxGainLoss]), [['1940', 70, 70], ['2440', -950, -950]]);
  await revalue(`${Y}-12-31`);
  assert.equal(await balance('2440'), -10450);
  assert.equal(await balance('1940'), 770);
  assert.deepEqual(await control(`${Y}-12-31`), [['OK', 0]]);
  assert.equal((await call('fx.revaluation_preview', { revalDate: `${Y}-12-31` })).adjustments.length, 0, 'nothing more to book');
});

test('a part payment takes its part of the revaluation back; undoing it restores it', async () => {
  const p = await call('payment.record', { billId: b.part.billId, amount: 40, date: `${N}-02-01`, bankAccount: '1930', fxRate: 11 });
  assert.deepEqual(await lines(p.batchId), { 1930: -440, 2440: 440, 7960: 0 }, 'paid at the revalued rate: no new difference');
  await call('payment.void', { paymentId: p.paymentId });
  assert.equal(await balance('2440'), -10450);
  await call('payment.record', { billId: b.part.billId, amount: 100, date: `${N}-02-02`, bankAccount: '1930', fxRate: 11 });
  assert.equal(await balance('2440'), -9350);
});

test('cancelling a bill, paying two at once and a refund all leave nothing behind', async () => {
  await call('bill.void', { billId: b.cancel.billId });
  assert.equal(await balance('2440'), -7150);
  const p = await call('payment.record', { date: `${N}-03-01`, bankAccount: '1930', fxRate: 11.5, allocations: [{ billId: b.one.billId, amount: 300 }, { billId: b.two.billId, amount: 400 }] });
  assert.deepEqual(await lines(p.batchId), { 1930: -8050, 2440: 7700, 7960: 350 });
  await call('bill.credit.refund', { creditNoteId: b.credit.billId, date: `${N}-03-02`, bankAccount: '1930', amount: 50, fxRate: 11 });
  assert.equal(await balance('2440'), 0);
  assert.deepEqual((await call('fx.revaluation_preview', { revalDate: TODAY })).adjustments.map((a) => [a.accountCode, a.fxGainLoss]), [['1940', 70]]);
  const refs = await sql(baseUrl, srv.adminToken, `SELECT batch_id FROM journal_entries WHERE company_id='${CO}' GROUP BY 1 HAVING COUNT(DISTINCT reference) > 1 OR ABS(SUM(debit_home - credit_home)) > 0.001`);
  assert.deepEqual(refs, [], 'one number per voucher, all balanced');
});

test('a revaluation voucher can be reversed, and is then no longer counted', async () => {
  const open = await bill('LATE', `${N}-06-01`, 10, { bill: { fx_rate: 11 } });
  const r = await revalue(TODAY);
  await call('journal.reverse', { batchId: r.batchId, reversalDate: TODAY });
  const again = await call('fx.revaluation_preview', { revalDate: TODAY });
  assert.deepEqual(again.adjustments.map((a) => [a.accountCode, a.fxGainLoss]), [['1940', 70], ['2440', -(120 - Number((await call('bill.get', { billId: open.billId })).amount_home))]]);
});

test('credited sales and purchases reduce the right VAT account and box', async () => {
  const day = `${N}-05-05`;
  const post = (rows) => call('journal.post', { lines: rows.map(([account_code, amt, vat_code]) => ({ date: day, account_code, debit: Math.max(amt, 0), credit: Math.max(-amt, 0), vat_code })) });
  // A sale, a purchase, and a credit of each, all with one code in one voucher.
  let v = await post([['3040', -1000, 'SE25'], ['5460', 400, 'SE25'], ['3040', 200, 'SE25'], ['5460', -100, 'SE25'], ['1930', 625]]);
  assert.deepEqual(await lines(v.batchId), { 1930: 625, 2611: -200, 2641: 75, 3040: -800, 5460: 300 });
  v = await post([['6540', -100, 'SERC'], ['1930', 100]]);
  assert.deepEqual(await lines(v.batchId), { 1930: 100, 2614: 25, 2645: -25, 6540: -100 });
  await post([['3010', 300, 'SEEXP'], ['1930', -300]]);
  const csv = await (await fetch(`${baseUrl}/api/${CO}/report?type=vat-return&start=${day}&end=${day}&format=csv`)).text();
  const boxes = {};
  for (const l of csv.trim().split('\n').slice(1)) { const c = l.split(','); boxes['b' + c[0]] = (boxes['b' + c[0]] || 0) + Number(c[c.length - 1]); }
  assert.deepEqual(boxes, { b05: 800, b10: 200, b21: -100, b30: -25, b36: -300, b48: 50 });
});
