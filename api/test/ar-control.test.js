'use strict';
/**
 * Receivables → Aging and Control, stage 6 of #1: what each customer owes on a
 * day and how late it is, that it adds up to the receivables account on any
 * day, and what Integrity and the Close Checklist say when it doesn't.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql } = require('../test-utils/helpers');
const Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`, BANK = '1930';
const SE = 'ARSE', CASH = 'ARCASH', SIE = 'ARSIE', NONE = 'ARNONE';
let srv, base;
const act = async (co, action, body = {}) => { const r = await api(base, action, { companyId: co, ...body }); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const rows = (q) => sql(base, srv.adminToken, q);
const control = async (co, day) => (await rows(`SELECT * FROM ar_control('${co}', '${day}')`)).map((r) => ({ account: r.ar_account, gl: Number(r.gl_balance), open: Number(r.subledger_balance), diff: Math.round(Number(r.difference) * 100) / 100, other: Number(r.without_invoice), status: r.status, n: Number(r.invoice_count), waiting: [Number(r.unbooked_count), Number(r.unbooked_total)] }));
const integrity = async (co) => (await rows(`SELECT status, detail FROM integrity_extended('${co}', '${D('01-01')}', '${D('12-31')}', '8999') WHERE check_name = 'AR Subledger vs GL'`))[0];
const aging = async (co, day) => (await act(co, 'invoice.aging', { asOfDate: day })).map((r) => [r.partner_name, r.doc_type, r.bucket, Number(r.balance_due), Number(r.balance_due_home)]);
const P = {};
const customer = async (co, name) => {
  await act(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1\n111 22 Orten' } });
  P[co + name] = (await act(co, 'partner.list', { partner_type: 'customer' })).find((p) => p.name === name).partner_id;
};
const issue = async (co, unit_price, date, due_date, more = {}) => (await act(co, 'invoice.issue', { invoiceId: (await act(co, 'invoice.draft.save', { invoice: { partner_id: P[co + 'Kund AB'], date, due_date, lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }], ...more } })).invoiceId })).invoiceId;
const pay = (co, body) => act(co, 'payment.record', { bankAccount: BANK, ...body });
const invoicing = async (co) => {
  await act(co, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await act(co, 'company.attr.save', { key, value });
  await act(co, 'invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
  await customer(co, 'Kund AB'); await customer(co, 'Annan AB');
};

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const co of [SE, CASH, SIE, NONE]) {
    await act(co, 'setup.add_company', { firstPeriod: true, company: { company_id: co, company_name: co, jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31'), ...(co === CASH ? { accounting_method: 'cash' } : {}) } });
    if (co !== NONE) await invoicing(co);
  }
});
after(async () => { await srv.cleanup(); });

test('by how late it is on that day, whatever happened since', async () => {
  const a = await issue(SE, 800, D('02-01'), D('03-01'));
  await issue(SE, 80, D('02-01'), D('05-15'), { partner_id: P[SE + 'Annan AB'] });
  await pay(SE, { invoiceId: a, amount: 400, date: D('04-10') });
  assert.deepEqual(await aging(SE, D('03-01')), [['Annan AB', 'invoice', 'current', 100, 100], ['Kund AB', 'invoice', 'current', 1000, 1000]]);
  for (const [day, bucket, open] of [['03-31', '1_30', 1000], ['04-01', '31_60', 1000], ['04-30', '31_60', 600], ['05-01', '61_90', 600], ['05-30', '61_90', 600], ['05-31', '90plus', 600]])
    assert.deepEqual((await aging(SE, D(day))).find((r) => r[0] === 'Kund AB'), ['Kund AB', 'invoice', bucket, open, open], day);
  assert.deepEqual(await aging(SE, D('01-31')), []);
});

test('credit, too much paid and foreign currency: Aging, Control and the ledger agree every day', async () => {
  const rate = (date, rate) => act(SE, 'fx.rates.save', { rates: [{ from_currency: 'EUR', to_currency: 'SEK', date, rate }] });
  await rate(D('06-01'), 11); await rate(D('06-30'), 11.5); await rate(D('07-10'), 12);
  const eur = await issue(SE, 80, D('06-01'), D('06-20'), { currency: 'EUR' });
  await act(SE, 'fx.revaluation_post', { revalDate: D('06-30') });
  const b = await issue(SE, 400, D('06-05'), D('07-05'));
  await pay(SE, { invoiceId: b, amount: 500, date: D('06-20') });
  await act(SE, 'invoice.issue', { invoiceId: (await act(SE, 'invoice.draft.save', { invoice: { doc_type: 'credit_note', credits_invoice_id: b, date: D('06-25'), lines: [{ description: 'Arbete', quantity: 1, unit_price: 100, vat_code: 'SE25' }] } })).invoiceId });
  const c = await issue(SE, 40, D('06-05'), D('07-05')); await pay(SE, { invoiceId: c, amount: 80, date: D('07-01'), keepExcess: true });
  await pay(SE, { invoiceId: eur, amount: 40, date: D('07-10') });
  const at = await aging(SE, D('07-05'));
  assert.deepEqual(at.find((r) => r[3] === 100 && r[4] === 1150), ['Kund AB', 'invoice', '1_30', 100, 1150], 'a revalued invoice counts with its new value');
  assert.deepEqual(at.filter((r) => r[1] !== 'invoice').map((r) => r.slice(1)).sort(), [['credit_note', 'current', -125, -125], ['overpayment', 'current', -30, -30]]);
  for (const day of ['02-01', '04-10', '06-01', '06-20', '06-25', '06-30', '07-01', '07-10', '12-31']) {
    const [r] = await control(SE, D(day)), sum = (await aging(SE, D(day))).reduce((x, l) => x + l[4], 0);
    assert.deepEqual([r.account, r.diff, r.other, r.status], ['1510', 0, 0, 'OK'], day);
    assert.ok(Math.abs(sum - r.gl) < 0.01, `${day}: aging ${sum}, ledger ${r.gl}`);
  }
  assert.equal((await integrity(SE)).status, 'OK');
});

test('a payment entered as a voucher: Control, Integrity and the checklist say so, until it is undone', async () => {
  const [was] = await control(SE, D('12-31'));
  const v = await act(SE, 'journal.post', { lines: [{ date: D('08-01'), account_code: BANK, debit: 70, credit: 0 }, { date: D('08-01'), account_code: '1510', debit: 0, credit: 70 }] });
  const [r] = await control(SE, D('12-31'));
  assert.deepEqual([r.diff, r.other, r.status, r.open], [70, -70, 'FAIL', was.open]);
  assert.equal((await control(SE, D('07-31')))[0].status, 'OK');
  const i = await integrity(SE); assert.equal(i.status, 'FAIL'); assert.match(i.detail, /Booked without an invoice: -70/);
  const step = async () => (await act(SE, 'period.close_check', { periodId: (await rows(`SELECT period_name FROM periods WHERE company_id = '${SE}'`))[0].period_name })).items.find((x) => x.id === 'integrity_ok');
  const s = await step(); assert.equal(s.pass, false); assert.match(s.detail, /AR Subledger vs GL/); assert.match(s.action.href, /receivables\?tab=control$/);
  const html = await (await fetch(`${base}/api/${SE}/report?type=ar-control&end=${D('12-31')}`)).text();
  assert.match(html, /Something is booked on the account without an invoice/);
  await act(SE, 'journal.reverse', { batchId: v.batch_id || v.batchId, reversalDate: D('08-02') });
  assert.equal((await control(SE, D('12-31')))[0].status, 'OK'); assert.equal((await step()).pass, true);
});

test('balances brought in with a SIE file: a warning, not a fault, and gone when they are paid', async () => {
  const day = (md) => D(md).replace(/-/g, '');
  await act(SIE, 'sie.import', { dryRun: false, content: `#FLAGGA 0\n#SIETYP 4\n#FNAMN "Import AB"\n#RAR 0 ${day('01-01')} ${day('12-31')}\n#KONTO 1510 "Kundfordringar"\n#KONTO 1930 "Bank"\n#KONTO 2091 "Balanserat resultat"\n#IB 0 1510 5000\n#IB 0 2091 -5000\n#VER A 1 ${day('01-15')} "Inbetalning"\n{\n#TRANS 1930 {} 1000\n#TRANS 1510 {} -1000\n}\n` });
  assert.deepEqual(await control(SIE, D('12-31')), [], 'nothing to compare before the first invoice');
  await issue(SIE, 800, D('02-01'), D('03-01'));
  const [r] = await control(SIE, D('12-31'));
  assert.deepEqual([r.gl, r.open, r.other, r.status], [5000, 1000, 4000, 'WARN']);
  assert.equal((await integrity(SIE)).status, 'WARN');
  await act(SIE, 'journal.post', { lines: [{ date: D('03-01'), account_code: BANK, debit: 4000, credit: 0 }, { date: D('03-01'), account_code: '1510', debit: 0, credit: 4000 }] });
  assert.equal((await control(SIE, D('12-31')))[0].status, 'OK');
});

test('cash method: not booked yet is shown beside, and compared once it is booked', async () => {
  const id = await issue(CASH, 800, D('11-01'), D('12-01')); await pay(CASH, { invoiceId: id, amount: 250, date: D('11-10') });
  const [r] = await control(CASH, D('11-30'));
  assert.deepEqual([r.gl, r.open, r.status, r.n, r.waiting], [0, 0, 'OK', 0, [1, 750]]);
  assert.deepEqual(await aging(CASH, D('12-31')), [['Kund AB', 'invoice', '1_30', 750, 750]]);
  await act(CASH, 'invoice.book_open', { asOf: D('12-31') });
  const [after] = await control(CASH, D('12-31'));
  assert.deepEqual([after.gl, after.open, after.status, after.n, after.waiting], [750, 750, 'OK', 1, [0, 0]]);
  assert.deepEqual((await control(CASH, D('11-30')))[0].waiting, [1, 750]);
});

test('without customer invoices nothing is said about them', async () => {
  assert.equal(await integrity(NONE), undefined);
  assert.notEqual((await api(base, 'invoice.aging', { companyId: NONE })).status, 200);
});
