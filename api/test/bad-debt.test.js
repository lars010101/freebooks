'use strict';
/**
 * freeBooks — an invoice the customer never pays: the loss, the VAT taken
 * back, money after all, undoing, the cash method and other countries (#1).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), D = (md) => `${Y}-${md}`;

let srv, base;
const P = {}, WHY = { reason: 'Konkurs' };
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const bad = async (co, action, body, re) => { const r = await call(co, action, body); assert.notEqual(r.status, 200, `${action} ${JSON.stringify(body)} was accepted`); assert.match(JSON.stringify(r.body), re); };
const rows = async (s) => { const r = await sql(base, srv.adminToken, s); return r.rows || r.body?.rows || r; };
const booked = async (co, batch) => (await rows(`SELECT account_code AS a, SUM(debit_home - credit_home) AS n FROM journal_entries WHERE company_id = '${co}' AND batch_id = '${batch}' GROUP BY 1 HAVING ABS(SUM(debit_home - credit_home)) > 0.001 ORDER BY 1`)).map((r) => `${r.a} ${Number(r.n)}`);
const boxes = async (co, from, to) => { const out = {}; for (const l of (await (await fetch(`${base}/api/${co}/report?type=vat-return&start=${from}&end=${to}&format=csv`, { headers: { Authorization: 'Bearer ' + srv.adminToken } })).text()).trim().split('\n').slice(1)) { const c = l.split(','); const n = Number(c[c.length - 1]); if (n) out[c[0]] = Math.round(((out[c[0]] || 0) + n) * 100) / 100; } return out; };
const get = (co, id) => good(co, 'invoice.get', { invoiceId: id });
const issue = async (co, lines, more = {}) => (await good(co, 'invoice.issue', { invoiceId: (await good(co, 'invoice.draft.save', { invoice: { partner_id: P[co], date: D('02-10'), due_date: D('03-10'), lines: lines.map(([unit_price, vat_code]) => ({ description: 'Arbete', quantity: 1, unit_price, vat_code })), ...more } })).invoiceId })).invoiceId;
const pay = (co, body) => good(co, 'payment.record', { date: D('03-01'), bankAccount: co === 'BDSG' ? '1020' : '1930', ...body });
const openAt = async (co) => (await good(co, 'invoice.aging', { asOfDate: '2999-12-31' })).reduce((s, r) => s + Number(r.balance_due_home), 0);

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const [id, cc, more] of [['BDSE', 'SE', {}], ['BDCASH', 'SE', { accounting_method: 'cash' }], ['BDSG', 'SG', { currency: 'SGD', tax_id: '201912345K' }]]) {
    await good(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id + ' Test', jurisdiction: cc, currency: 'SEK', tax_id: '556016-0680', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true, ...more } });
    await good(id, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
    for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await call(id, 'company.attr.save', { key, value });
    for (const [key, value] of [['registered_office', 'Orten'], ['vat_number', cc === 'SG' ? '201912345K' : 'SE556016068001']]) await call(id, 'invoicing.attr.save', { key, value });
    await good(id, 'partner.upsert', { partner: { name: 'Kund AB', is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country: cc } });
    P[id] = (await good(id, 'partner.list', { partner_type: 'customer' }))[0].partner_id;
  }
});
after(async () => { await srv.cleanup(); });

test('the unpaid part is a loss, its VAT is taken back at each rate, and it can be undone', async () => {
  const id = await issue('BDSE', [[8000, 'SE25'], [1000, 'SE12'], [500, 'SEEXS']]); // 10 000 + 1 120 + 500 = 11 620
  await pay('BDSE', { invoiceId: id, amount: 5810 });
  await rows(`DELETE FROM accounts WHERE company_id = 'BDSE' AND account_code = '6351'`); // a company from before the account was in the pack
  const plan = await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), dryRun: true });
  assert.deepEqual([plan.vat, plan.loss, plan.small, plan.vouchers.length, /confirmed/.test(plan.conditions)], [1060, 4750, false, 1, true]);
  assert.match(plan.vouchers[0].lines.find((l) => l.account_code === '6351').account_name, /kundf/);
  assert.equal((await get('BDSE', id)).status, 'issued', 'a preview changes nothing');
  assert.equal((await rows(`SELECT 1 FROM accounts WHERE company_id = 'BDSE' AND account_code = '6351'`)).length, 0);
  await bad('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-10') }, /what shows/);
  await bad('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('01-10'), ...WHY }, /before the invoice/);
  const r = await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), ...WHY });
  assert.deepEqual(await booked('BDSE', r.batchId), ['1510 -5810', '2611 1000', '2612 60', '6351 4750']);
  assert.deepEqual(await boxes('BDSE', D('05-01'), D('05-31')), { '05': -4500, 10: -1000, 11: -60 });
  const inv = await get('BDSE', id);
  assert.deepEqual([inv.status, inv.bad_debt, inv.bad_debt_left, inv.left_to_credit], ['paid', 5810, 5810, 5810]);
  assert.equal((await good('BDSE', 'invoice.list', { threshold: 100 })).data.find((x) => x.invoice_id === id).bad_debt, 5810);
  assert.equal(await openAt('BDSE'), 0);
  await good('BDSE', 'payment.void', { paymentId: r.paymentId });
  assert.deepEqual([(await get('BDSE', id)).status, await openAt('BDSE')], ['issued', 5810]);
  await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), ...WHY });
});

test('money after all is income with VAT; it leaves the invoice settled and stops the loss being undone', async () => {
  const id = await issue('BDSE', [[8000, 'SE25']]), lost = await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('06-10'), ...WHY });
  await bad('BDSE', 'invoice.bad_debt.recover', { invoiceId: id, amount: 10001, date: D('07-10'), bankAccount: '1930' }, /more than/);
  await bad('BDSE', 'invoice.bad_debt.recover', { invoiceId: id, amount: 100, date: D('06-09'), bankAccount: '1930' }, /before the invoice was written off/);
  const a = await good('BDSE', 'invoice.bad_debt.recover', { invoiceId: id, amount: 2500, date: D('07-10'), bankAccount: '1930' });
  assert.deepEqual(await booked('BDSE', a.batchId), ['1930 2500', '2611 -500', '3950 -2000']);
  assert.deepEqual(await boxes('BDSE', D('07-01'), D('07-31')), { '05': 2000, 10: 500 });
  const inv = await get('BDSE', id);
  assert.deepEqual([inv.status, Number(inv.amount_paid), inv.bad_debt_left], ['paid', 10000, 7500]);
  assert.equal(await openAt('BDSE'), 0, 'not counted twice against the invoice');
  await bad('BDSE', 'payment.void', { paymentId: lost.paymentId }, /undo that payment first/);
  await good('BDSE', 'payment.void', { paymentId: a.paymentId });
  assert.deepEqual([Number((await get('BDSE', id)).amount_paid), (await get('BDSE', id)).bad_debt_left], [10000, 10000]);
  await good('BDSE', 'payment.void', { paymentId: lost.paymentId });
  assert.equal((await get('BDSE', id)).status, 'issued');
});

test('with a credit note: only the VAT that is left, and what is written off can’t be credited too', async () => {
  const id = await issue('BDSE', [[1000, 'SE25']]);
  const note = (unit_price) => good('BDSE', 'invoice.draft.save', { invoice: { doc_type: 'credit_note', credits_invoice_id: id, date: D('02-20'), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }] } });
  await good('BDSE', 'invoice.issue', { invoiceId: (await note(400)).invoiceId });
  const later = await note(600), r = await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-20'), ...WHY });
  assert.deepEqual(await booked('BDSE', r.batchId), ['1510 -750', '2611 150', '6351 600']);
  await bad('BDSE', 'invoice.issue', { invoiceId: later.invoiceId }, /written off as a bad debt/);
  await bad('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('05-20'), ...WHY }, /nothing open/);
});

test('a foreign invoice leaves at the rate it was booked at', async () => {
  await good('BDSE', 'fx.rates.save', { rates: [{ date: D('02-10'), from_currency: 'EUR', to_currency: 'SEK', rate: 11 }] });
  const id = await issue('BDSE', [[100, 'SE25']], { currency: 'EUR' }), r = await good('BDSE', 'invoice.bad_debt', { invoiceId: id, date: D('08-20'), ...WHY });
  assert.deepEqual(await booked('BDSE', r.batchId), ['1510 -1375', '2611 275', '6351 1100']);
  const a = await good('BDSE', 'invoice.bad_debt.recover', { invoiceId: id, amount: 125, date: D('09-20'), bankAccount: '1930', fxRate: 12 });
  assert.deepEqual(await booked('BDSE', a.batchId), ['1930 1500', '2611 -275', '3950 -1225']);
});

test('cash method: closed with nothing booked; paid after all, it is an ordinary sale', async () => {
  const id = await issue('BDCASH', [[1000, 'SE25']]), n = async () => Number((await rows(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = 'BDCASH'`))[0].n);
  const r = await good('BDCASH', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), ...WHY });
  assert.deepEqual([r.neverBooked, r.vat, r.loss, await n(), (await get('BDCASH', id)).status], [true, 0, 0, 0, 'paid']);
  const a = await good('BDCASH', 'invoice.bad_debt.recover', { invoiceId: id, amount: 1250, date: D('07-10'), bankAccount: '1930' });
  const sales = (await booked('BDCASH', a.batchId)); assert.deepEqual(sales.map((x) => x.split(' ')[1]).sort(), ['-1000', '-250', '1250']);
  assert.deepEqual(await boxes('BDCASH', D('07-01'), D('07-31')), { '05': 1000, 10: 250 });
  await good('BDCASH', 'payment.void', { paymentId: a.paymentId }); await good('BDCASH', 'payment.void', { paymentId: r.paymentId });
  assert.equal((await get('BDCASH', id)).status, 'issued');
});

test('Singapore: the whole amount is a loss and GST is left alone, which the dialog says', async () => {
  const code = (await rows(`SELECT vat_code FROM vat_codes WHERE company_id = 'BDSG' AND rate > 0.08 AND rate < 0.1 ORDER BY 1`)).map((r) => r.vat_code);
  const id = await issue('BDSG', [[1000, code.find((c) => /^SR/.test(c)) || code[0]]]);
  const plan = await good('BDSG', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), dryRun: true });
  assert.match(plan.conditions, /GST is not changed/);
  const r = await good('BDSG', 'invoice.bad_debt', { invoiceId: id, date: D('05-10'), ...WHY });
  assert.deepEqual(await booked('BDSG', r.batchId), ['1100 -1090', '7910 1090']);
});
