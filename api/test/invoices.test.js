'use strict';
/**
 * freeBooks — customer invoices, stage 2 of #1: drafts, issuing (number, OCR,
 * voucher, lock), what stops it, currency, the cash method and the country's
 * level of support.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { ocrFor } = require('../src/invoices');
const { luhnOk } = require('../src/paydetails');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), D = (md) => `${Y}-${md}`;

let srv, base;
const SE = 'IVSE', SG = 'IVSG', CASH = 'IVCASH', NOVAT = 'IVNOVAT';
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const bad = async (co, action, body, re) => { const r = await call(co, action, body); assert.notEqual(r.status, 200, `${action} ${JSON.stringify(body)} was accepted`); assert.match(JSON.stringify(r.body), re); };
const rows = async (s) => { const r = await sql(base, srv.adminToken, s); return r.rows || r.body?.rows || r; };
const voucher = (co, batch) => rows(`SELECT account_code, debit, credit, debit_home, credit_home, vat_code, vat_amount, net_amount, cost_center, source, journal_id, reference FROM journal_entries WHERE company_id = '${co}' AND batch_id = '${batch}' ORDER BY line_no`);
const P = {}; // customers by name
const customer = async (co, name, more = {}) => {
  await good(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1\n111 22 Orten', payment_terms_days: 20, ...more } });
  P[co + name] = (await good(co, 'partner.list', { partner_type: 'customer' })).find((p) => p.name === name).partner_id;
};
const inv = (co, name, more = {}) => ({ partner_id: P[co + name], date: D('03-10'), due_date: D('04-09'), lines: [{ description: 'Arbete', quantity: 10, unit: 'tim', unit_price: 100, vat_code: 'SE25' }], ...more });
const draft = async (co, i) => (await good(co, 'invoice.draft.save', { invoice: i })).invoiceId;
const issued = async (co, i) => good(co, 'invoice.issue', { invoiceId: await draft(co, i) });
const lastNumber = async (co) => Number(((await rows(`SELECT last_number FROM invoice_sequences WHERE company_id = '${co}'`))[0] || { last_number: 0 }).last_number);

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const [id, jurisdiction, currency, vat_registered, accounting_method] of [[SE, 'SE', 'SEK', true], [CASH, 'SE', 'SEK', true, 'cash'], [NOVAT, 'SE', 'SEK', false], [SG, 'SG', 'SGD', true]]) {
    await good(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id + ' Test', jurisdiction, currency, tax_id: '556016-0680', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered, ...(accounting_method ? { accounting_method } : {}) } });
    await good(id, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
    await customer(id, 'Kund AB');
    if (id !== SG) await good(id, 'invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
  }
  for (const id of [CASH, NOVAT]) for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await good(id, 'company.attr.save', { key, value });
});
after(async () => { await srv.cleanup(); });

test('OCR: the number, its length and a check digit', () => {
  for (const n of [1, 42, 1001, 99999999]) { const o = ocrFor(n); assert.ok(luhnOk(o), o); assert.ok(o.startsWith(String(n))); assert.equal(Number(o[o.length - 2]), o.length % 10); }
});

test('refused, naming everything the law asks for that is missing; no number is lost', async () => {
  await customer(SE, 'Utan adress', { address: '' });
  const id = await draft(SE, inv(SE, 'Utan adress', { due_date: null, lines: [{ description: '', unit_price: 5 }] }));
  const p = await good(SE, 'invoice.preview', { invoiceId: id });
  assert.deepEqual(p.missing.map((m) => m.field), ['due_date', 'lines.0.description', 'lines.0.vat_code', null, 'partner']);
  await bad(SE, 'invoice.issue', { invoiceId: id }, /Due date.*Description on line 1.*VAT code on line 1.*your address.*the customer’s address/);
  assert.equal(await lastNumber(SE), 0);
  assert.equal((await good(SE, 'invoice.get', { invoiceId: id })).status, 'draft');
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await good(SE, 'company.attr.save', { key, value });
});

test('issued: number, OCR, voucher in AR, lines and VAT; then locked', async () => {
  const i = inv(SE, 'Kund AB', { your_reference: 'PO 7', lines: [
    { description: 'Arbete', quantity: 10, unit: 'tim', unit_price: 100, vat_code: 'SE25' }, { description: 'Bok', quantity: 3, unit_price: 33.33, discount_pct: 10, vat_code: 'SE6' },
    { description: 'En textrad' }, { description: 'Avdrag', quantity: 1, unit_price: -50, vat_code: 'SE25' }] });
  const id = await draft(SE, i), p = await good(SE, 'invoice.preview', { invoiceId: id });
  assert.equal(p.refusal, null); assert.equal(p.invoice_number, 1); assert.equal(await lastNumber(SE), 0, 'a preview takes no number');
  const r = await good(SE, 'invoice.issue', { invoiceId: id });
  // 1000 − 50 at 25 % = 237.50; 89.99 at 6 % = 5.40
  assert.deepEqual([r.invoice_number, r.payment_reference, r.amount, r.reference], [1, ocrFor(1), 1282.89, '00001']);
  const v = await voucher(SE, r.batchId), sum = (k) => Math.round(v.reduce((s, l) => s + Number(l[k]), 0) * 100) / 100;
  assert.equal(sum('debit'), sum('credit'));
  assert.deepEqual(v.map((l) => [l.account_code, Number(l.debit), Number(l.credit), l.vat_code, Number(l.vat_amount)]),
    [['1510', 1282.89, 0, null, 0], ['3040', 0, 1000, null, 0], ['3040', 0, 89.99, null, 0], ['3040', 50, 0, null, 0], ['2611', 0, 237.5, 'SE25', 237.5], ['2613', 0, 5.4, 'SE6', 5.4]]);
  assert.ok(v.every((l) => l.source === 'invoice' && l.journal_id === `${SE}_ar`));
  const g = await good(SE, 'invoice.get', { invoiceId: id });
  assert.equal(g.status, 'issued'); assert.equal(g.voucher_reference, '00001'); assert.equal(g.lines.length, 4); assert.deepEqual(g.vat.map((x) => [x.vat_code, x.amount]), [['SE25', 237.5], ['SE6', 5.4]]);
  assert.equal(g.partner_address, 'Gatan 1\n111 22 Orten');
  await bad(SE, 'invoice.issue', { invoiceId: id }, /Invoice 1 is issued/);
  await bad(SE, 'invoice.draft.save', { invoice: { ...i, invoice_id: id } }, /Invoice 1 is issued/);
  await bad(SE, 'invoice.draft.delete', { invoiceId: id }, /Invoice 1 is issued/);
  await bad(SE, 'journal.reverse', { batchId: r.batchId }, /belongs to invoice 1/);
  await good(SE, 'invoice.update', { invoiceId: id, due_date: D('05-01'), memo: 'ringde' });
  await bad(SE, 'invoice.update', { invoiceId: id, due_date: D('01-01') }, /before the invoice date/);
  await bad(SE, 'invoice.update', { invoiceId: id, amount: 5 }, /Nothing to change/);
  // The customer's card changes; the invoice doesn't.
  await good(SE, 'partner.upsert', { partner: { partner_id: P[SE + 'Kund AB'], name: 'Kund Nya AB', address: 'Annan gata 2', postal_code: '333 44', city: 'Staden', country: 'SE' } });
  assert.equal((await good(SE, 'invoice.get', { invoiceId: id })).partner_name, 'Kund AB');
});

test('ten at once: every number used once, none skipped', async () => {
  const from = await lastNumber(SE), ids = [];
  for (let n = 0; n < 10; n++) ids.push(await draft(SE, inv(SE, 'Kund AB', { date: D('03-11'), lines: [{ description: 'x', unit_price: n + 1, vat_code: 'SE25' }] })));
  const twice = [...ids, ids[0]]; // and one of them twice
  const res = await Promise.all(twice.map((invoiceId) => call(SE, 'invoice.issue', { invoiceId })));
  assert.equal(res.filter((r) => r.status === 200).length, 10);
  assert.deepEqual(res.filter((r) => r.status === 200).map((r) => r.body.data.invoice_number).sort((a, b) => a - b), Array.from({ length: 10 }, (_, i) => from + i + 1));
});

test('a locked or undefined period stops it and takes no number', async () => {
  const from = await lastNumber(SE), id = await draft(SE, inv(SE, 'Kund AB', { date: D('02-01'), due_date: D('03-01') }));
  await sql(base, srv.adminToken, `UPDATE periods SET locked = true WHERE company_id = '${SE}'`);
  await bad(SE, 'invoice.issue', { invoiceId: id }, /locked period/);
  await sql(base, srv.adminToken, `UPDATE periods SET locked = false WHERE company_id = '${SE}'`);
  await bad(SE, 'invoice.issue', { invoiceId: await draft(SE, inv(SE, 'Kund AB', { date: '1999-01-01', due_date: '1999-02-01' })) }, /any defined period/);
  assert.equal(await lastNumber(SE), from);
  assert.equal((await good(SE, 'invoice.issue', { invoiceId: id })).invoice_number, from + 1);
});

test('EU sales need the customer’s VAT number, carry their code to the VAT return, and have no VAT', async () => {
  await customer(SE, 'Kunde GmbH', { default_sales_vat_code: 'SEEUS' });
  const i = inv(SE, 'Kunde GmbH', { lines: [{ description: 'Rat', unit_price: 500, vat_code: 'SEEUS' }] });
  await bad(SE, 'invoice.issue', { invoiceId: await draft(SE, i) }, /VAT number, with its country code first/);
  await good(SE, 'partner.upsert', { partner: { partner_id: P[SE + 'Kunde GmbH'], name: 'Kunde GmbH', tax_id: 'DE 123456789' } });
  const r = await issued(SE, i), v = await voucher(SE, r.batchId);
  assert.deepEqual(v.map((l) => [l.account_code, l.vat_code, Number(l.net_amount)]), [['1510', null, 0], ['3040', 'SEEUS', 500]]);
  const csv = await (await fetch(`${base}/api/${SE}/report?type=vat-return&start=${TD.fyStart}&end=${TD.fyEnd}&format=csv`)).text();
  assert.match(csv, /39[^\n]*500/, csv);
});

test('foreign currency: the rate of the day, whole öre, balanced', async () => {
  const id = await draft(SE, inv(SE, 'Kund AB', { currency: 'EUR', lines: [{ description: 'x', quantity: 3, unit_price: 66.67, vat_code: 'SE25' }] }));
  await bad(SE, 'invoice.issue', { invoiceId: id }, /No exchange rate for EUR/);
  await good(SE, 'fx.rates.save', { rates: [{ date: D('03-10'), from_currency: 'EUR', to_currency: 'SEK', rate: 11.2345 }] });
  const r = await good(SE, 'invoice.issue', { invoiceId: id }), v = await voucher(SE, r.batchId);
  assert.equal(Math.round(v.reduce((s, l) => s + Number(l.debit_home) - Number(l.credit_home), 0) * 100) + 0, 0);
  assert.ok(v.every((l) => Number.isInteger(Math.round(Number(l.debit_home) * 1e4) / 100) && Number.isInteger(Math.round(Number(l.credit_home) * 1e4) / 100)));
  assert.equal(Number((await good(SE, 'invoice.get', { invoiceId: id })).amount_home), Number(v[0].debit_home));
});

test('wrong entries are refused in words', async () => {
  const no = (more, re) => bad(SE, 'invoice.draft.save', { invoice: inv(SE, 'Kund AB', more) }, re);
  await no({ partner_id: 'X' }, /Choose a customer/); await no({ date: '2026-02-31' }, /Not a date/); await no({ currency: 'KRONA' }, /Unknown currency/);
  await no({ lines: [{ description: 'x', quantity: 'abc' }] }, /Not a number/); await no({ lines: [{ description: 'x', unit_price: 1, discount_pct: 101 }] }, /from 0 to 100/);
  const stop = async (more, re) => bad(SE, 'invoice.issue', { invoiceId: await draft(SE, inv(SE, 'Kund AB', more)) }, re);
  await stop({ lines: [{ description: 'x', unit_price: -5, vat_code: 'SE25' }] }, /above zero/); await stop({ lines: [] }, /at least one line/);
  await stop({ lines: [{ description: 'x', unit_price: 5, vat_code: 'SERC' }] }, /is for purchases/); await stop({ due_date: D('01-01') }, /before the invoice date/);
  await stop({ lines: [{ description: 'x', unit_price: 5, vat_code: 'SE25', revenue_account: '9998' }] }, /does not exist/);
  await stop({ lines: [{ description: 'x', unit_price: 5, vat_code: 'SE25', revenue_account: '1510' }] }, /customers’ debts/);
});

test('a draft: changed, listed without a number, deleted', async () => {
  const id = await draft(SE, inv(SE, 'Kund AB'));
  await good(SE, 'invoice.draft.save', { invoice: inv(SE, 'Kund AB', { invoice_id: id, lines: [{ description: 'A', unit_price: 1, vat_code: 'SE25' }, { description: 'B', unit_price: 2, vat_code: 'SE25' }] }) });
  assert.deepEqual((await good(SE, 'invoice.get', { invoiceId: id })).lines.map((l) => l.description), ['A', 'B']);
  const list = await good(SE, 'invoice.list', { threshold: 1000 }), all = list.data || list;
  assert.equal(all.find((x) => x.invoice_id === id).invoice_number, null);
  await good(SE, 'invoice.draft.delete', { invoiceId: id });
  await bad(SE, 'invoice.get', { invoiceId: id }, /not found/i);
  assert.equal((await rows(`SELECT COUNT(*) AS n FROM invoice_lines WHERE company_id = '${SE}' AND invoice_id = '${id}'`))[0].n, 0);
});

test('worth a second look, but not stopped: same amount, earlier date, nowhere to pay', async () => {
  const p = await good(SE, 'invoice.preview', { invoice: inv(SE, 'Kund AB', { date: D('02-02'), due_date: D('03-01') }) });
  assert.equal(p.refusal, null); assert.match(p.warnings.join('|'), /No payment details.*later date.*the same amount/);
});

test('cash method: issued with a number, nothing booked', async () => {
  const r = await issued(CASH, inv(CASH, 'Kund AB'));
  assert.deepEqual([r.booked, r.batchId, r.invoice_number], [false, null, 1]);
  assert.equal(Number((await rows(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = '${CASH}'`))[0].n), 0);
  const [x] = await rows(`SELECT cash_lines, booked_at FROM invoices WHERE company_id = '${CASH}' AND invoice_id = '${r.invoiceId}'`);
  assert.equal(x.booked_at, null); assert.deepEqual(JSON.parse(x.cash_lines).map((l) => [l.account_code, l.is_ar]), [['1510', true], ['3040', false], ['2611', false]]);
  assert.equal((await good(CASH, 'invoice.get', { invoiceId: r.invoiceId })).vat[0].amount, 250);
});

test('not registered for VAT: no VAT and no code asked for', async () => {
  const r = await issued(NOVAT, inv(NOVAT, 'Kund AB'));
  assert.equal(r.amount, 1000); assert.equal((await voucher(NOVAT, r.batchId)).length, 2);
});

test('country levels: checked, not checked, not possible', async () => {
  const rule = async (co) => (await good(co, 'invoicing.attr.list')).find((a) => a.key === 'country_rules');
  const se = await rule(SE), sg = await rule(SG);
  assert.equal(se.value, 'Checked'); assert.match(se.hint, /public sector.*ROT/); assert.equal(sg.value, 'Not checked'); assert.match(sg.hint, /Check yourself/); assert.ok(se.readonly);
  await good(SG, 'invoicing.attr.save', { key: 'vat_number', value: 'M12345678X' }); await good(SG, 'company.attr.save', { key: 'contact_address', value: '1 Road' });
  const r = await issued(SG, inv(SG, 'Kund AB', { lines: [{ description: 'Work', unit_price: 100, vat_code: 'SG9' }] }));
  assert.deepEqual([r.amount, r.payment_reference], [109, '1']);
  const { assertCountryAllows, countrySupport, packInvoicing } = require('../src/invoicing');
  assert.equal(countrySupport(packInvoicing('XX')).level, 'unchecked');
  assert.throws(() => assertCountryAllows({ support: { level: 'blocked', note: 'Approved software only.' } }), /can’t be made.*Approved software only/);
});

test('an agent can’t reach any of it; accounts and codes in use are kept', async () => {
  const cat = require('../src/action-catalog'), all = cat.ACTIONS || cat.CATALOG || cat;
  for (const k of Object.keys(all).filter((x) => x.startsWith('invoice.'))) assert.ok(!all[k].agentWritable, k);
  await bad(SE, 'journals.delete', { journalId: `${SE}_ar` }, /numbers the system/);
  await bad(SE, 'company.attr.save', { key: 'accounting_method', value: 'cash' }, /already has bills, invoices or payments/);
});

test('off: every invoice action says so', async () => {
  await good(SG, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: false });
  await bad(SG, 'invoice.list', { threshold: 10 }, /turned off/);
});

test('the address in parts: refused naming the part, then written the country’s way', async () => {
  await customer(SE, 'US Inc', { address: '1 Main St', city: 'Austin', postal_code: '78701', country: 'us' });
  const id = P[SE + 'US Inc'];
  const partner = (more) => good(SE, 'partner.upsert', { partner: { partner_id: id, name: 'US Inc', is_customer: true, is_vendor: false, ...more } });
  const inv = { partner_id: id, date: TD.fyStart, due_date: TD.fyEnd, currency: 'SEK', lines: [{ description: 'x', unit_price: 1, vat_code: 'SE25' }] };
  const v = await good(SE, 'invoice.preview', { invoice: inv });
  assert.match(JSON.stringify(v.missing), /the customer’s state \/ province/);
  await partner({ state: 'TX' });
  const [c] = (await good(SE, 'partner.list', { partner_type: 'customer' })).filter((x) => x.partner_id === id);
  assert.equal(c.postal_address, '1 Main St\nAustin, TX 78701\nUnited States');
  assert.deepEqual(c.address_missing, []);
  assert.doesNotMatch(JSON.stringify((await good(SE, 'invoice.preview', { invoice: inv })).missing), /customer/);
  const bad = await api(srv.baseUrl, 'partner.upsert', { companyId: SE, partner: { name: 'Y', country: 'XX' } });
  assert.match(JSON.stringify(bad.body), /Unknown country/);
});
