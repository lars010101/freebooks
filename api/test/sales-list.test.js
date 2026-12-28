'use strict';
/** The EU sales list (periodisk sammanställning): when one is due, what is in it, the file, what stops it. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql } = require('../test-utils/helpers');
const { emitSalesList, contactProblem } = require('../../db/jurisdictions/SE/emitters/salesList');

const Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`, yy = String(Y).slice(2), P = {};
let srv;
const act = async (co, action, body) => { const r = await api(srv.baseUrl, action, { companyId: co, ...body }); assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = (co, from, to, more = '&check=1') => fetch(`${srv.baseUrl}/api/${co}/sales-list/file?start=${from}&end=${to}${more}`, { headers: { Authorization: 'Bearer ' + srv.adminToken } });
const check = async (...a) => (await get(...a)).json();
const invoice = async (co, who, date, lines, more = {}) => (await act(co, 'invoice.issue', { invoiceId: (await act(co, 'invoice.draft.save', { invoice: { partner_id: P[co + who], date, ...(more.credits_invoice_id ? {} : { due_date: date }), lines: lines.map(([unit_price, vat_code]) => ({ description: 'X', quantity: 1, unit_price, vat_code })), ...more } })).invoiceId })).invoiceId;
const lists = async (co) => (await act(co, 'reminder.list')).reminders.filter((r) => /^eu-sales-list@/.test(r.reminder_id));

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  for (const [co, more] of [['EUA', {}], ['EUC', { accounting_method: 'cash' }]]) {
    await act(co, 'setup.add_company', { firstPeriod: true, company: { company_id: co, company_name: 'Exempelbolaget AB', tax_id: '556016-0680', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31'), ...more } });
    await act(co, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
    for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await act(co, 'company.attr.save', { key, value });
    await act(co, 'invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
    for (const [name, country, tax_id] of [['Kunde GmbH', 'DE', 'DE 123456789'], ['Pelatis AE', 'GR', 'GR123456789'], ['Fel SARL', 'FR', 'CHE12345678']]) await act(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '1', city: 'Byn', country, tax_id } });
    for (const p of await act(co, 'partner.list', { partner_type: 'customer' })) P[co + p.name] = p.partner_id;
  }
});
after(async () => { await srv.cleanup(); });

test('laid out like Skatteverket’s own example', () => {
  const row = (vatNumber, goods, triangular, services) => ({ vatNumber, goods, triangular, services });
  const f = (period) => emitSalesList({ orgNumber: '556000-0167', period, contact: { name: 'Per Persson', phone: '0123-45690', email: 'post@filmkopia.se' }, rows: [row('FI01409351', 16400, null, null), row('DK31283522', 21700, 13600, null), row('ESA28480514', 3200, null, 15300)] });
  assert.equal(f({ end: '2020-01-31', quarter: null }), ['SKV574008;', '556000016701;2001;Per Persson;0123-45690;post@filmkopia.se', 'FI01409351;16400;;;', 'DK31283522;21700;13600;;', 'ESA28480514;3200;;15300;', ''].join('\r\n'));
  assert.match(f({ end: '2022-12-31', quarter: 4 }), /;22-4;/);
  assert.deepEqual([contactProblem({ name: 'Åsa', phone: '070 123 45 67' }), contactProblem({ name: '', phone: '070-1234567' }), contactProblem({ name: 'Åsa', phone: '' }), contactProblem({ name: 'Åsa', phone: '+46 70 123 45 67' })], [null, 'name', 'phone', null]);
});

test('services only: quarters, from the reminders, per customer, less credit notes, in whole kronor', async () => {
  assert.deepEqual(await lists('EUA'), [], 'no such sales, no list');
  const first = await invoice('EUA', 'Kunde GmbH', D('10-05'), [[1000.9, 'SEEUS']]);
  await invoice('EUA', 'Kunde GmbH', D('11-05'), [[500, 'SEEUS'], [99, 'SE25']]);
  await invoice('EUA', 'Pelatis AE', D('11-06'), [[300, 'SEEUS']]);
  await invoice('EUA', 'Kunde GmbH', D('11-20'), [[200, 'SEEUS']], { doc_type: 'credit_note', credits_invoice_id: first });
  const [r, ...more] = await lists('EUA');
  assert.deepEqual([r.reminder_id, more.length, r.due_date, r.artifacts[0].href], [`eu-sales-list@${Y}-Q4`, 0, `${Y + 1}-01-25`, `/api/EUA/sales-list/file?start=${D('10-01')}&end=${D('12-31')}`]);
  assert.match(JSON.stringify(await check('EUA', D('10-01'), D('12-31'))), /name of a contact/);
  await act('EUA', 'company.attr.save', { key: 'contact_contact_name', value: 'Åsa Öberg' });
  assert.match(JSON.stringify(await check('EUA', D('10-01'), D('12-31'))), /phone number/);
  await act('EUA', 'company.attr.save', { key: 'contact_contact_phone', value: '070 123 45 67' });
  const c = await check('EUA', D('10-01'), D('12-31'));
  assert.deepEqual(c.rows.map((x) => [x.vatNumber, x.goods, x.services]), [['DE123456789', null, 1300], ['EL123456789', null, 300]]);
  assert.deepEqual(c.warnings, []);
  const f = await get('EUA', D('10-01'), D('12-31'), '');
  assert.match(f.headers.get('content-disposition'), new RegExp(`periodisksammanstallning${Y}Q4\\.txt`));
  assert.equal(await f.text(), ['SKV574008;', `556016068001;${yy}-4;Asa Oberg;070-1234567;`, 'DE123456789;;;1300;', 'EL123456789;;;300;', ''].join('\r\n'));
  assert.equal((await check('EUA', D('11-01'), D('11-30'))).errorInfo?.code ?? 'NO_SALES', 'NO_SALES');
});

test('goods make it monthly from the quarter’s first month, and for four quarters after', async () => {
  await invoice('EUA', 'Kunde GmbH', D('03-15'), [[700, 'SEEUG']]); await invoice('EUA', 'Kunde GmbH', D('02-15'), [[50, 'SEEUS']]);
  assert.deepEqual((await lists('EUA')).map((r) => r.reminder_id.split('@')[1]).filter((k) => k >= D('10')).sort(), [D('10'), D('11')]);
  const c = await check('EUA', D('03-01'), D('03-31')); assert.deepEqual(c.rows.map((x) => [x.goods, x.services]), [[700, null]]);
  assert.equal((await check('EUA', D('02-01'), new Date(Date.UTC(Y, 2, 0)).toISOString().slice(0, 10))).rows.length, 1);
});

test('sales it can’t place are named: wrong VAT number, booked without an invoice', async () => {
  await act('EUA', 'journal.post', { lines: [{ date: D('03-20'), account_code: '1930', debit: 80, credit: 0 }, { date: D('03-20'), account_code: '3040', debit: 0, credit: 80, vat_code: 'SEEUS' }] });
  const c = await check('EUA', D('03-01'), D('03-31'));
  assert.equal(c.warnings.length, 1); assert.match(c.warnings[0], /80\.00 is booked without an invoice/);
  await act('EUA', 'journal.post', { lines: [{ date: D('05-20'), account_code: '1930', debit: 80, credit: 0 }, { date: D('05-20'), account_code: '3040', debit: 0, credit: 80, vat_code: 'SEEUS' }] });
  assert.match(JSON.stringify(await check('EUA', D('05-01'), D('05-31'))), /Fill in the list yourself/);
  const r = await api(srv.baseUrl, 'invoice.draft.save', { companyId: 'EUA', invoice: { partner_id: P['EUAFel SARL'], date: D('06-01'), due_date: D('06-01'), lines: [{ description: 'X', quantity: 1, unit_price: 10, vat_code: 'SEEUS' }] } });
  await act('EUA', 'invoice.issue', { invoiceId: r.body.data.invoiceId });
  assert.match(JSON.stringify(await check('EUA', D('06-01'), D('06-30'))), /Not a VAT number.*Fel SARL \(CHE12345678\)/);
  await act('EUA', 'partner.upsert', { partner: { partner_id: P['EUAFel SARL'], name: 'Fel SARL', is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '1', city: 'Byn', country: 'FR', tax_id: 'FR12345678901' } });
  assert.deepEqual((await check('EUA', D('06-01'), D('06-30'))).rows.map((x) => x.vatNumber), ['FR12345678901'], 'corrected on the card');
});

test('cash method: by invoice date, though the sale is not booked until it is paid', async () => {
  for (const [key, value] of [['contact_contact_name', 'Bo'], ['contact_contact_phone', '08-123456']]) await act('EUC', 'company.attr.save', { key, value });
  await invoice('EUC', 'Kunde GmbH', D('11-05'), [[500, 'SEEUS']]);
  assert.deepEqual((await check('EUC', D('10-01'), D('12-31'))).rows.map((x) => x.services), [500]);
});
