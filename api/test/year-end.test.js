'use strict';
/**
 * The year-end steps (Calendar → Close Checklist), in order: revaluation, older
 * losses, tax, close, lock, next year, and last year's result in the new year;
 * and the due dates of the tax returns.
 */
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert');
const { startTestServer, api, sql } = require('../test-utils/helpers');
const { dueDate } = require('../src/due-dates');
const { nextPeriodAfter } = require('../src/year-end');

const Y = new Date().getUTCFullYear() - 1, NY = Y + 1;
const CO = 'YEAR_AB', S = `${Y}-01-01`, E = `${Y}-12-31`, P = `FY${Y}`, NP = `FY${NY}`;
let srv;
const act = async (action, body = {}) => { const r = await api(srv.baseUrl, action, { companyId: CO, ...body }); return r.status === 200 ? r.body.data : { failed: r.body.error.message, code: r.body.error.code }; };
const ok = async (action, body) => { const r = await act(action, body); assert.ok(!r.failed, `${action}: ${r.failed}`); return r; };
const steps = async (periodId) => Object.fromEntries((await ok('period.close_check', { periodId })).items.map((i) => [i.id, i]));
const post = (date, ...lines) => ok('journal.post', { lines: lines.map(([account_code, amount]) => ({ date, account_code, debit: Math.max(amount, 0), credit: Math.max(-amount, 0) })) });
const balance = async (acct, date) => Number((await sql(srv.baseUrl, srv.adminToken,
  `SELECT COALESCE(SUM(credit_home - debit_home), 0) AS n FROM journal_entries WHERE company_id = '${CO}' AND account_code = '${acct}' AND date <= '${date}'`))[0].n);
const lock = (locked) => ok('period.upsert', { period: { period_id: P, start_date: S, end_date: E, locked } });

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await ok('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempelbolaget AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: S, fy_end: E } });
  await ok('fx.rates.save', { rates: [{ date: `${Y}-11-01`, from_currency: 'USD', to_currency: 'SEK', rate: 10 }, { date: E, from_currency: 'USD', to_currency: 'SEK', rate: 11 }] });
  await post(`${Y}-02-01`, ['1930', 100000], ['3040', -100000]);
  await ok('bill.create', { bill: { partner_name: 'Lev Inc', vendor_ref: 'U1', date: `${Y}-11-01`, due_date: `${Y}-11-30`, currency: 'USD', ap_account: '2440', lines: [{ expense_account: '6540', amount: 100 }] } });
});
after(async () => { await srv.cleanup(); });

test('the steps come in the order they are done, and each can be done', async () => {
  const items = (await ok('period.close_check', { periodId: P })).items.map((i) => i.id);
  const order = ['inbox_empty', 'fx_revalued', 'integrity_ok', 'loss_cf_set', 'tax_booked', 'year_closed', 'year_locked', 'next_year', 'vat_return_done', 'contact_attrs_complete', 'arsstamma_held'];
  assert.deepEqual(items, order);

  let st = await steps(P);
  assert.equal(st.fx_revalued.action.key, 'revalue');
  await ok('fx.revaluation_post', { revalDate: E });
  assert.equal(await balance('2440', E), 1100, 'the bill at the closing rate');

  await ok('period.upsert', { period: { period_id: P, start_date: S, end_date: E, tax_attrs: { loss_cf: 8905 } } });
  st = await steps(P);
  assert.ok(st.fx_revalued.pass && st.loss_cf_set.pass);
  // 100,000 − 1,000 − 100 loss on the rate − 8,905 = 89,995 → 89,990 × 20.6 % = 18,537.94
  assert.equal(st.tax_booked.action.suggested, 18537);
  assert.equal((await act('period.book_tax', { periodId: P, amount: -5 })).code, 'INVALID_INPUT');
  await ok('period.book_tax', { periodId: P, amount: 18537 });
  assert.equal(await balance('2510', E), 18537);
  st = await steps(P);
  assert.ok(st.tax_booked.pass, 'the tax itself does not change the suggestion: ' + st.tax_booked.detail);
  await ok('period.book_tax', { periodId: P, amount: 18000 });
  assert.equal(await balance('2510', E), 18000, 'the amount is for the whole year, not added again');
  await ok('period.book_tax', { periodId: P, amount: 18537 });
  assert.equal((await ok('period.book_tax', { periodId: P, amount: 18537 })).posted, false);

  assert.equal(st.year_locked.action, null, 'not offered with steps left');
  await ok('period.close', { periodId: P });
  st = await steps(P);
  assert.ok(st.year_closed.pass);
  assert.equal(st.year_locked.action.key, 'lock_year');
});

test('a locked year offers to be unlocked, not steps that would be refused', async () => {
  await post(`${Y}-12-30`, ['6570', 150], ['1930', -150]);
  await lock(true);
  let st = await steps(P);
  assert.equal(st.year_closed.pass, false);
  assert.equal(st.year_closed.action.key, 'unlock_year');
  assert.equal((await act('period.book_tax', { periodId: P, amount: 1 })).code, 'PERIOD_LOCKED');
  await lock(false);
  await ok('period.close', { periodId: P });
  await lock(true);
  st = await steps(P);
  assert.ok(st.year_closed.pass && st.year_locked.pass);
});

test('the next year is suggested, and last year\'s result moves once', async () => {
  const a = (await steps(P)).next_year.action;
  assert.deepEqual([a.period_name, a.start_date, a.end_date], [NP, `${NY}-01-01`, `${NY}-12-31`]);
  await ok('period.upsert', { period: { period_id: a.period_name, start_date: a.start_date, end_date: a.end_date } });
  assert.ok((await steps(P)).next_year.pass);

  const result = 100000 - 1000 - 100 - 18537 - 150;
  let st = await steps(NP);
  assert.equal(st.result_moved.action.amount, result);
  assert.ok(!st.year_closed && !st.tax_booked, 'the running year has no closing steps yet');
  await ok('period.move_result', { periodId: NP });
  assert.equal(await balance('2099', `${NY}-12-31`), 0);
  assert.equal(await balance('2091', `${NY}-12-31`), result);
  assert.equal(await balance('2099', E), result, 'last year is untouched');
  assert.equal((await ok('period.move_result', { periodId: NP })).posted, false);
  // Something closed later in last year: the rest is offered.
  await lock(false);
  await post(`${Y}-12-29`, ['6570', 50], ['1930', -50]);
  await ok('period.close', { periodId: P });
  st = await steps(NP);
  assert.equal(st.result_moved.action.amount, -50);
  await ok('period.move_result', { periodId: NP });
  assert.equal(await balance('2091', `${NY}-12-31`), result - 50);
});

test('VAT returns are counted once, however many screens ask at the same time', async () => {
  await sql(srv.baseUrl, srv.adminToken, `DELETE FROM reminders WHERE company_id = '${CO}'`);
  await Promise.all([1, 2, 3, 4].map((n) => (n % 2 ? act('period.close_check', { periodId: P }) : act('reminder.list'))));
  const n = await sql(srv.baseUrl, srv.adminToken, `SELECT COUNT(*) AS n, COUNT(DISTINCT reminder_id) AS d FROM reminders WHERE company_id = '${CO}'`);
  assert.equal(Number(n[0].n), Number(n[0].d));
});

test('a due date the pack gave before is brought up to date; one the user set stays', async () => {
  const id = `vat-return@${S}`;
  const due = async () => String((await ok('reminder.list')).reminders.find((r) => r.reminder_id === id).due_date).slice(0, 10);
  const now = dueDate(require('../../db/jurisdictions/SE/filings/vat-return.json').due, E, { frequency: 'annual' });
  assert.equal(await due(), now);
  await ok('reminder.set_due', { reminderId: id, dueDate: `${NY}-01-12` });   // what the old rule gave
  assert.equal(await due(), now);
  await ok('reminder.set_due', { reminderId: id, dueDate: `${NY}-05-05` });
  assert.equal(await due(), `${NY}-05-05`);
  // Trade with another EU country: the earlier date.
  await ok('reminder.set_due', { reminderId: id, dueDate: now });
  await lock(false);
  await ok('bill.create', { bill: { partner_name: 'EU Ltd', vendor_ref: 'E1', date: `${Y}-06-01`, due_date: `${Y}-06-30`, currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '6540', amount: 100, vat_code: 'SERC' }] } });
  assert.equal(await due(), dueDate(require('../../db/jurisdictions/SE/filings/vat-return.json').due, E, { frequency: 'annual', euTrade: true }));
});

test('due dates as Skatteverket publishes them', () => {
  const vat = require('../../db/jurisdictions/SE/filings/vat-return.json').due, ink2 = require('../../db/jurisdictions/SE/filings/ink2.json').due;
  const q = (end) => dueDate(vat, end, { frequency: 'quarterly' });
  assert.deepEqual(['2025-12-31', '2026-03-31', '2026-06-30', '2026-09-30'].map(q), ['2026-02-12', '2026-05-12', '2026-08-17', '2026-11-12']);
  assert.equal(dueDate(vat, '2025-12-31', { frequency: 'annual' }), '2026-08-17');
  assert.equal(dueDate(vat, '2025-12-31', { frequency: 'annual', euTrade: true }), '2026-02-26');
  assert.equal(dueDate(vat, '2025-11-30', { frequency: 'monthly' }), '2026-01-19', '17 January 2026 is a Saturday');
  assert.equal(dueDate(vat, '2026-11-30', { frequency: 'monthly', turnover: 5e7 }), '2026-12-28', '27 December 2026 is a Sunday');
  assert.deepEqual(['2026-04-30', '2026-06-30', '2026-08-31', '2026-12-31'].map((e) => dueDate(ink2, e)), ['2026-12-01', '2027-01-15', '2027-04-01', '2027-08-02']);
});

test('the period after the last one', () => {
  const p = (period_name, start_date, end_date) => nextPeriodAfter([{ period_name, start_date, end_date }]);
  assert.deepEqual(p('FY2025', '2025-01-01', '2025-12-31'), { period_name: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' });
  assert.deepEqual(p('2025/2026', '2025-07-01', '2026-06-30'), { period_name: '2026/2027', start_date: '2026-07-01', end_date: '2027-06-30' });
  assert.deepEqual(p('FY2025', '2025-10-15', '2025-12-31'), { period_name: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' }, 'after a short first year');
  assert.deepEqual(p('2025-01', '2025-01-01', '2025-01-31'), { period_name: '', start_date: '2025-02-01', end_date: '2025-02-28' });
  assert.equal(nextPeriodAfter([]), null);
});

test('a mistyped organisation number is called that, not missing; Settings says so too', async () => {
  const detail = async (value) => { await ok('company.attr.save', { key: 'tax_id', value }); return (await steps(P)).contact_attrs_complete.detail; };
  const problem = async () => (await ok('company.attr.list')).find((a) => a.key === 'tax_id').mistyped;
  assert.match(await detail('556677-8890'), /Organisation number 556677-8890 is not a valid number/);
  assert.equal(await problem(), true);
  assert.match(await detail(''), /Missing: Organisation number/);
  assert.doesNotMatch(await detail('556677-8899'), /Organisation number/);
  assert.equal(await problem(), false);
});

test('the unused loss follows from the year before, also when the year is not the calendar year', async () => {
  const id = 'BRUTET', call = async (action, body) => { const r = await api(srv.baseUrl, action, { companyId: id, ...body }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.data; };
  const [A, B, C] = [Y - 2, Y - 1, Y].map((y) => ({ period_id: `FY${y - 1}/${String(y).slice(2)}`, start_date: `${y - 1}-09-01`, end_date: `${y}-08-31` }));
  await call('setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: 'Brutet AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: A.start_date, fy_end: A.end_date } });
  for (const p of [A, B, C]) await call('period.upsert', { period: p });
  await call('coa.upsert', { account: { account_code: '6072', account_name: 'Representation, ej avdragsgill', account_type: 'Expense' } });
  const book = (date, account_code, amount) => call('journal.post', { lines: [{ date, account_code: '1930', debit: Math.max(amount, 0), credit: Math.max(-amount, 0) }, { date, account_code, debit: Math.max(-amount, 0), credit: Math.max(amount, 0) }] });
  await book(`${A.end_date.slice(0, 4)}-02-01`, '3040', 30000); await book(`${A.end_date.slice(0, 4)}-02-01`, '6072', -5000); // 25 000 in the books, 30 000 to tax
  await book(`${B.end_date.slice(0, 4)}-02-01`, '6570', -4000); await book(`${C.end_date.slice(0, 4)}-02-01`, '3040', 100000);
  const step = async (p, k) => (await call('period.close_check', { periodId: p.period_id })).items.find((i) => i.id === (k || 'loss_cf_set'));
  assert.equal((await step(C)).pass, false, 'nothing to start from: asked for');
  await call('period.upsert', { period: { ...A, tax_attrs: { loss_cf: 50000 } } });
  assert.deepEqual([(await step(B)).pass, (await step(B)).action.value], [true, 20000], 'less the taxable profit');
  assert.deepEqual([(await step(C)).pass, (await step(C)).action.value], [true, 24000], 'plus the loss of the year between');
  assert.equal((await step(C, 'tax_booked')).action.suggested, Math.floor(76000 * 0.206), 'and the tax uses it');
  await call('period.upsert', { period: { ...C, tax_attrs: { loss_cf: 10000 } } });
  const own = await step(C); assert.equal(own.action.value, 10000); assert.match(own.detail, new RegExp(`${B.period_id} gives`));
});
