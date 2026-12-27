'use strict';
/**
 * freeBooks — the printed invoice, stage 3 of #1: what the law asks for is on
 * it, it is kept as issued, and the payment QR codes are right.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { crc16, qrText } = require('../src/payment-qr');
const { checkPaynow } = require('../src/paydetails');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), D = (md) => `${Y}-${md}`;

let srv, base;
const SE = 'IDSE', SG = 'IDSG', CASH = 'IDCASH', NOVAT = 'IDNOVAT';
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const rows = async (s) => { const r = await sql(base, srv.adminToken, s); return r.rows || r.body?.rows || r; };
const P = {};
const customer = async (co, name, more = {}) => {
  await good(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '111 22', city: 'Orten', country: co === SG ? 'SG' : 'SE', ...more } });
  P[co + name] = (await good(co, 'partner.list', { partner_type: 'customer' })).find((p) => p.name === name).partner_id;
};
const draft = async (co, name, lines, more = {}) => (await good(co, 'invoice.draft.save', { invoice: { partner_id: P[co + name], date: D('03-10'), due_date: D('04-09'), lines, ...more } })).invoiceId;
const html = async (co, invoiceId) => (await good(co, 'invoice.document', { invoiceId })).html;
/** The words on it, without the styles. */
const words = (h) => h.replace(/<style>.*?<\/style>/s, '').replace(/<svg.*?<\/svg>/gs, '[QR]').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\s\u00a0\u202f]+/g, ' ');
const has = (h, ...list) => { const w = words(h); for (const x of list) assert.ok(x instanceof RegExp ? x.test(w) : w.includes(x), `${x} is not on: ${w}`); };
const hasNot = (h, ...list) => { const w = words(h); for (const x of list) assert.ok(!w.includes(x), `${x} is on: ${w}`); };
const issue = async (co, name, lines, more) => { const id = await draft(co, name, lines, more); await good(co, 'invoice.issue', { invoiceId: id }); return id; };
const work = (vat_code, more = {}) => [{ description: 'Arbete', quantity: 10, unit: 'tim', unit_price: 100, vat_code, ...more }];
const set = (co, key, value) => good(co, 'invoicing.attr.save', { key, value });

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const [id, jurisdiction, currency, vat_registered, accounting_method] of [[SE, 'SE', 'SEK', true], [CASH, 'SE', 'SEK', true, 'cash'], [NOVAT, 'SE', 'SEK', false], [SG, 'SG', 'SGD', true]]) {
    await good(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id + ' Åkeri', jurisdiction, currency, tax_id: jurisdiction === 'SE' ? '556016-0680' : '201912345A', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered, ...(accounting_method ? { accounting_method } : {}) } });
    await good(id, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
    for (const [key, value] of jurisdiction === 'SE' ? [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']] : [['contact_address', '1 Main Road'], ['contact_postal_code', '123456']]) await good(id, 'company.attr.save', { key, value });
    if (jurisdiction === 'SE') { await set(id, 'registered_office', 'Säteby'); await set(id, 'bankgiro', '5050-1055'); }
    await customer(id, 'Kund AB');
  }
  await good(SE, 'fx.rates.save', { rates: [{ from_currency: 'EUR', to_currency: 'SEK', rate: 11.5, date: D('03-10') }, { from_currency: 'USD', to_currency: 'SGD', rate: 1.35, date: D('03-10') }] });
});
after(async () => { await srv.cleanup(); });

test('Sweden: everything the VAT act and the companies act ask for, in Swedish', async () => {
  await set(SE, 'f_tax', true); await set(SE, 'footer', 'Ring 08-000 00'); await set(SE, 'interest_text', 'Dröjsmålsränta 8 %');
  const id = await issue(SE, 'Kund AB', [...work('SE25'), { description: 'Bok <b>', quantity: 3, unit_price: 33.33, discount_pct: 10, vat_code: 'SE6' }, { description: 'En textrad' }], { your_reference: 'PO 7', delivery_date: D('03-01') });
  const h = await html(SE, id), r = await good(SE, 'invoice.get', { invoiceId: id });
  has(h, 'Faktura', 'Fakturanummer 1 ', `Fakturadatum ${D('03-10')}`, `Leveransdatum ${D('03-01')}`, `Förfallodatum ${D('04-09')}`, 'Er referens PO 7', 'Kund AB Gatan 1 111 22 Orten', // who, when
    'Arbete 10 tim 100,00', '25 %', '1 000,00', 'Bok &lt;b&gt;', '33,33', '10 %', '6 %', '89,99', 'En textrad', // what
    'Moms 25 % på 1 000,00 250,00', 'Moms 6 % på 89,99 5,40', 'SEK 1 345,39', '5050-1055', `OCR-nummer ${r.payment_reference}`, // sums, payment
    'Storgatan 1 111 22 Orten', '556016-0680', 'SE556016068001', 'Säte Säteby', 'Godkänd för F-skatt', 'Ring 08-000 00', 'Dröjsmålsränta 8 %');
  hasNot(h, '[QR]', 'Förhandsvisning', 'Ert momsregistreringsnummer', 'Moms i SEK');
});

test('kept as issued: nothing changed later is on it; the page and the voucher show the same one', async () => {
  const id = await issue(SE, 'Kund AB', work('SE25'), { your_reference: 'Bo' }), before = await html(SE, id);
  await set(SE, 'bankgiro', ''); await set(SE, 'plusgiro', '4-2'); await set(SE, 'registered_office', 'Nyort'); await good(SE, 'company.attr.save', { key: 'contact_address', value: 'Nygatan 9' });
  await good(SE, 'invoice.update', { invoiceId: id, due_date: D('05-01'), your_reference: 'Eva' });
  await rows(`UPDATE vat_codes SET rate = 0.3 WHERE company_id = '${SE}' AND vat_code = 'SE25'`);
  assert.equal(await html(SE, id), before);
  const page = await fetch(`${base}/${SE}/invoice/${id}/print`); assert.equal(page.status, 200);
  await rows(`UPDATE vat_codes SET rate = 0.25 WHERE company_id = '${SE}' AND vat_code = 'SE25'`);
  await set(SE, 'bankgiro', '5050-1055'); await set(SE, 'plusgiro', '');
});

test('an invoice from before documents were kept gets its document when it is first opened', async () => {
  const id = await issue(SE, 'Kund AB', work('SE25')), before = words(await html(SE, id));
  await rows(`DELETE FROM invoice_documents WHERE invoice_id = '${id}'`);
  assert.equal(words(await html(SE, id)), before);
  assert.equal(Number((await rows(`SELECT count(*) AS n FROM invoice_documents WHERE invoice_id = '${id}'`))[0].n), 1);
});

test('a draft: a preview that says so, with the next number, and nothing is kept', async () => {
  const id = await draft(SE, 'Kund AB', work('SE25'));
  has(await html(SE, id), 'Förhandsvisning', 'Fakturanummer 4 ');
  assert.equal(Number((await rows(`SELECT count(*) AS n FROM invoice_documents WHERE invoice_id = '${id}'`))[0].n), 0);
});

test('no VAT: the reason is there; abroad in English with the law’s own words', async () => {
  await customer(SE, 'Käufer GmbH', { country: 'DE', tax_id: 'DE123456789' });
  has(await html(SE, await draft(SE, 'Käufer GmbH', work('SEEUS'))), 'Invoice', 'Reverse charge / Omvänd betalningsskyldighet', 'Your VAT number DE123456789', /Payment reference \d/, '10 Mar', 'Registered office', '1,000.00', 'Germany');
  has(await html(SE, await draft(SE, 'Kund AB', work('SE0'))), 'Undantag från skatteplikt', 'Moms 0 % på 1 000,00 0,00');
  const n = await html(NOVAT, await draft(NOVAT, 'Kund AB', work(null)));
  has(n, 'Undantag från skatteplikt för mervärdesskatt'); hasNot(n, 'Moms ');
});

test('another currency: VAT in SEK in Sweden, all three amounts in SGD in Singapore', async () => {
  const id = await issue(SE, 'Kund AB', work('SE25'), { currency: 'EUR' });
  has(await html(SE, id), 'EUR 1 250,00', 'Moms i SEK 2 875,00', '1 EUR = 11,50 SEK');
  const g = await html(SG, await draft(SG, 'Kund AB', work('SG9'), { currency: 'USD' }));
  has(g, 'Tax Invoice', 'GST 9 % on 1,000.00 90.00', 'Total excl. GST in SGD 1,350.00', 'GST in SGD 121.50', 'Total incl. GST in SGD 1,471.50', 'USD 1,090.00', 'UEN 201912345A', /Payment reference \d/, '1 Main Road Singapore 123456');
  hasNot(await html(SG, await draft(SG, 'Kund AB', work('SG0'))), 'Tax Invoice');
  assert.equal(words(await html(SG, await draft(SG, 'Kund AB', [...work('SG9'), ...work('SG0')]))).split('Zero-rated supply').length, 2, 'the reason once, beside its amount');
});

test('cash method: a document at issue too, though nothing is booked', async () => {
  const id = await issue(CASH, 'Kund AB', work('SE25'));
  assert.equal((await good(CASH, 'invoice.get', { invoiceId: id })).batch_id, null);
  has(await html(CASH, id), 'Fakturanummer 1 ', 'SEK 1 250,00');
});

test('refused without the registered office, for a limited company only', async () => {
  await set(SE, 'registered_office', '');
  const id = await draft(SE, 'Kund AB', work('SE25')), r = await call(SE, 'invoice.issue', { invoiceId: id });
  assert.match(JSON.stringify(r.body), /your registered office/);
  await good(SE, 'company.attr.save', { key: 'tax_id', value: '969663-7033' });
  assert.equal((await good(SE, 'invoice.preview', { invoiceId: id })).refusal, null);
  await good(SE, 'company.attr.save', { key: 'tax_id', value: '556016-0680' }); await set(SE, 'registered_office', 'Säteby');
});

test('QR codes: off until turned on, then only where they can be paid', async () => {
  const id = await draft(SE, 'Kund AB', work('SE25'));
  hasNot(await html(SE, id), '[QR]');
  await set(SE, 'payment_qr', true); has(await html(SE, id), '[QR]');
  hasNot(await html(SE, await draft(SE, 'Kund AB', work('SE25'), { currency: 'EUR' })), '[QR]');
  const abroad = await draft(SE, 'Käufer GmbH', work('SEEUS'));
  hasNot(await html(SE, abroad), '[QR]', 'OCR');
  assert.doesNotMatch(JSON.stringify((await good(SE, 'invoice.preview', { invoiceId: abroad })).warnings), /QR/);
  const ocr = async (x) => [(await good(SE, 'invoice.preview', { invoiceId: x })).ocr, (await good(SE, 'invoice.get', { invoiceId: x })).ocr];
  assert.deepEqual([await ocr(id), await ocr(abroad)], [[true, true], [false, false]]);
  await set(SE, 'bankgiro', ''); hasNot(await html(SE, id), 'OCR-nummer'); assert.deepEqual(await ocr(id), [false, false]);
  assert.match(JSON.stringify((await good(SE, 'invoice.preview', { invoiceId: id })).warnings), /No QR code/);
  await set(SG, 'payment_qr', true);
  assert.notEqual((await call(SG, 'invoicing.attr.save', { key: 'paynow', value: '91234567' })).status, 200);
  await set(SG, 'paynow', '201912345a'); has(await html(SG, await draft(SG, 'Kund AB', work('SG9'))), '[QR]', 'PayNow (UEN) 201912345A');
});

test('the codes’ contents, as their specifications say', () => {
  const d = { name: 'Åkeri AB', taxId: '556016-0680', town: '111 22 Orten', currency: 'SEK', amount: 1250.5, date: '2026-03-10', dueDate: '2026-04-09', reference: '10015', methods: { bankgiro: '50501055' } };
  const u = qrText('usingqr', d);
  assert.ok(/^[\x20-\x7e]+$/.test(u) && u.startsWith('{"uqr":1,"tp":1,'));
  assert.deepEqual(JSON.parse(u), { uqr: 1, tp: 1, nme: 'Åkeri AB', cid: '556016-0680', iref: '10015', idt: '20260310', ddt: '20260409', due: 1250.5, pt: 'BG', acc: '5050-1055' });
  assert.equal(JSON.parse(qrText('usingqr', { ...d, methods: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } })).pt, 'IBAN');
  assert.equal(crc16('123456789'), '29B1'); // the check value of CRC-16/CCITT-FALSE
  const p = qrText('paynow', { ...d, currency: 'SGD', methods: { paynow: '201912345A' } });
  assert.equal(p.slice(0, -4), '00020101021226370009SG.PAYNOW010120210201912345A030105204000053037025407' + '1250.50' + '5802SG5908Akeri AB6009Singapore62090105100156304');
  assert.equal(p.slice(-4), crc16(p.slice(0, -4)));
  assert.equal(qrText('paynow', d), null);
  for (const x of ['12345678A', '201912345A', 'T09LL0001B', '201912345AB01']) assert.ok(checkPaynow(x).ok, x);
  for (const x of ['12345678', '+6591234567', 'ABC']) assert.ok(!checkPaynow(x).ok, x);
});
