'use strict';
/**
 * The year-end steps (Calendar → Close Checklist), in order: revaluation, older
 * losses, tax, close, lock, next year, and last year's result in the new year;
 * and the due dates of the tax returns.
 */
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert');
const { startTestServer, api, sql, previewThenPost } = require('../test-utils/helpers');
const { dueDate } = require('../src/due-dates');
const { nextPeriodAfter } = require('../src/year-end');

const Y = new Date().getUTCFullYear() - 1, NY = Y + 1;
const CO = 'YEAR_AB', S = `${Y}-01-01`, E = `${Y}-12-31`, P = `FY${Y}`, NP = `FY${NY}`;
let srv;
const both = (action, body) => previewThenPost(srv.baseUrl, srv.adminToken, CO, action, body); // shown, then booked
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
  const order = ['inbox_empty', 'fx_revalued', 'integrity_ok', 'loss_cf_set', 'tax_booked', 'vat_moved', 'year_closed', 'year_locked', 'next_year', 'vat_return_done', 'contact_attrs_complete', 'arsstamma_held'];
  assert.deepEqual(items, order);

  let st = await steps(P);
  assert.equal(st.fx_revalued.action.key, 'revalue');
  await both('fx.revaluation_post', { revalDate: E });
  assert.equal(await balance('2440', E), 1100, 'the bill at the closing rate');

  await ok('period.upsert', { period: { period_id: P, start_date: S, end_date: E, tax_attrs: { loss_cf: 8905 } } });
  st = await steps(P);
  assert.ok(st.fx_revalued.pass && st.loss_cf_set.pass);
  // 100,000 − 1,000 − 100 loss on the rate − 8,905 = 89,995 → 89,990 × 20.6 % = 18,537.94
  assert.equal(st.tax_booked.action.suggested, 18537);
  assert.equal((await act('period.book_tax', { periodId: P, amount: -5 })).code, 'INVALID_INPUT');
  await both('period.book_tax', { periodId: P, amount: 18537 });
  assert.equal(await balance('2510', E), 18537);
  st = await steps(P);
  assert.ok(st.tax_booked.pass, 'the tax itself does not change the suggestion: ' + st.tax_booked.detail);
  await both('period.book_tax', { periodId: P, amount: 18000 });
  assert.equal(await balance('2510', E), 18000, 'the amount is for the whole year, not added again');
  await ok('period.book_tax', { periodId: P, amount: 18537 });
  assert.equal((await ok('period.book_tax', { periodId: P, amount: 18537 })).posted, false);

  assert.equal(st.year_locked.action, null, 'not offered with steps left');
  await both('period.close', { periodId: P });
  st = await steps(P);
  assert.ok(st.year_closed.pass);
  assert.match(st.year_closed.action.href, /voucher\?batch=/); assert.match(st.tax_booked.action.href, /voucher\?batch=/);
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
  await both('period.move_result', { periodId: NP });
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

test('the INK2 file for a fiscal year that is not the calendar year', async () => {
  const { formOf, loadDescriptor } = require('../src/filings'), d = loadDescriptor('SE');
  const form = (end_date) => { const f = formOf(d, { end_date }); return f.code + ':' + f.edition; };
  // Skatteverket: Jan–Apr P1, May–Jun P2, Jul–Aug P3, Sep–Dec P4; a new edition with P4.
  assert.deepEqual(['2027-01-31', '2025-04-30', '2025-05-31', '2025-06-30', '2025-07-31', '2025-08-31', '2025-09-30', '2025-12-31'].map(form),
    ['2027P1:2026', '2025P1:2024', '2025P2:2024', '2025P2:2024', '2025P3:2024', '2025P3:2024', '2025P4:2025', '2025P4:2025']);

  const id = 'AUGUSTI', call = async (action, body) => { const r = await api(srv.baseUrl, action, { companyId: id, ...body }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.data; };
  await call('setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: 'Augusti AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2024-09-01', fy_end: '2025-08-31' } });
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await call('company.attr.save', { key, value });
  await call('coa.upsert', { account: { account_code: '6072', account_name: 'Representation, ej avdragsgill', account_type: 'Expense' } });
  // One amount in each calendar year, and one after the year's end.
  for (const [date, acct, amount] of [['2024-10-01', '3040', 30000], ['2025-03-01', '6072', -4000], ['2025-03-01', '6570', -1000]]) await call('journal.post', { lines: [{ date, account_code: '1930', debit: Math.max(amount, 0), credit: Math.max(-amount, 0) }, { date, account_code: acct, debit: Math.max(-amount, 0), credit: Math.max(amount, 0) }] });
  const P1 = (await call('period.list'))[0].period_id, url = (file, q = '') => fetch(`${srv.baseUrl}/api/${id}/sru/${file}?period=${encodeURIComponent(P1)}${q}`, { headers: { Authorization: 'Bearer ' + srv.adminToken } });
  assert.equal((await url('ink2')).status, 409, 'not before it is locked');
  await call('period.upsert', { period: { period_id: P1, start_date: '2024-09-01', end_date: '2025-08-31', locked: true, tax_attrs: { loss_cf: 9000 } } });
  const text = await (await url('ink2')).text(), f = Object.fromEntries([...text.matchAll(/^#UPPGIFT (\d+) (.*)$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual([...text.matchAll(/^#BLANKETT (.*)$/gm)].map((m) => m[1]), ['INK2-2025P3', 'INK2R-2025P3', 'INK2S-2025P3']);
  assert.deepEqual([f[7011], f[7012], f[7650], f[7653], f[7763], f[7670]], ['20240901', '20250831', '25000', '4000', '9000', '20000']);
  assert.match(await (await url('info')).text(), /#ORGNR 165566778899/);
  // The links in Reminders are for this year, and due 1 April.
  const r = (await call('reminder.list')).reminders.find((x) => x.reminder_id.startsWith('ink2@'));
  assert.equal(String(r.due_date).slice(0, 10), '2026-04-01');
  const links = r.artifacts.map((a) => a.href);
  assert.ok(links.includes(`/api/${id}/sru/ink2?period=${encodeURIComponent(P1)}`), links.join());
  assert.equal((await fetch(srv.baseUrl + links.find((h) => /info/.test(h)), { headers: { Authorization: 'Bearer ' + srv.adminToken } })).status, 200);
});

test('the VAT accounts are emptied into one: receivable or debt, and the difference after a correction', async () => {
  const C = 'VAT_AB', VS = `${Y}-01-01`, body = { periodId: P };
  const run = (action, b = {}) => api(srv.baseUrl, action, { companyId: C, ...b }).then((r) => { assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`); return r.body.data; });
  const book = (...lines) => run('journal.post', { lines: lines.map(([account_code, amount, vat_code]) => ({ date: `${Y}-06-01`, account_code, ...(vat_code ? { vat_code } : {}), debit: Math.max(amount, 0), credit: Math.max(-amount, 0) })) });
  const move = () => previewThenPost(srv.baseUrl, srv.adminToken, C, 'period.move_vat', body);
  const step = async () => (await run('period.close_check', body)).items.find((i) => i.id === 'vat_moved');
  const at = async (...accts) => Promise.all(accts.map(async (a) => Number((await sql(srv.baseUrl, srv.adminToken, `SELECT COALESCE(SUM(debit_home - credit_home), 0) AS n FROM journal_entries WHERE company_id = '${C}' AND account_code = '${a}' AND date <= '${E}'`))[0].n)));
  await run('setup.add_company', { firstPeriod: true, company: { company_id: C, company_name: 'Moms AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, vat_frequency: 'annual', fy_start: VS, fy_end: E } });
  assert.ok((await step()).pass, 'nothing on the accounts');
  await book(['6540', 1000], ['2641', 250.4], ['1930', -1250.4]); await book(['1930', 125], ['3040', -100], ['2611', -25, 'SE25']);
  let st = await step(); assert.ok(!st.pass && st.action.key === 'move_vat'); assert.match(st.detail, /get back.*1650/);
  await move(); assert.deepEqual(await at('2641', '2611', '1650', '2650'), [0, 0, 225.4, 0]);
  st = await step(); assert.ok(st.pass); assert.match(st.action.href, /voucher\?batch=/);
  assert.equal((await run('period.move_vat', body)).posted, false, 'not twice');
  // More to get back; then a sale turns it into a debt, and back again.
  await book(['6540', 100], ['2641', 25], ['1930', -125]); await move(); assert.deepEqual(await at('2641', '1650', '2650'), [0, 250.4, 0]);
  await book(['1930', 2500], ['3040', -2000], ['2611', -500, 'SE25']); assert.match((await step()).detail, /to pay.*2650/);
  await move(); assert.deepEqual(await at('2611', '1650', '2650'), [0, 0, -249.6]);
  await book(['6540', 1200], ['2641', 300], ['1930', -1500]); await move(); assert.deepEqual(await at('2641', '1650', '2650'), [0, 50.4, 0]);
  // Not in the VAT return, and a locked year is not reopened by it.
  await book(['6540', 40], ['2641', 10], ['1930', -50]);
  await run('period.upsert', { period: { period_id: P, start_date: VS, end_date: E, locked: true } });
  st = await step(); assert.ok(st.pass && /locked/.test(st.detail), st.detail);
  await run('period.upsert', { period: { period_id: P, start_date: VS, end_date: E, locked: false } }); assert.ok(!(await step()).pass);
  // Settled when the return was filed, in the next year.
  await run('period.upsert', { period: { period_id: NP, start_date: `${NY}-01-01`, end_date: `${NY}-12-31` } });
  await run('journal.post', { lines: [{ date: `${NY}-02-01`, account_code: '1650', debit: 10, credit: 0 }, { date: `${NY}-02-01`, account_code: '2641', debit: 0, credit: 10 }] });
  st = await step(); assert.ok(st.pass && /later/.test(st.detail), st.detail);
});
