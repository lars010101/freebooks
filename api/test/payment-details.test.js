'use strict';
/**
 * freeBooks — supplier payment details and OCR (2026-12-02).
 *
 * Check digits (bankgiro, plusgiro, OCR: mod 10; IBAN: mod 97), vendor
 * payment fields (stored normalised, invalid refused, partial updates keep
 * them), bill payment_reference and invoice pay_to (warnings: wrong OCR,
 * pay_to differing from the vendor's stored details), and OCR-first bank
 * matching.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const pd = require('../src/paydetails');
const TD = testDates();

// Append a mod-10 check digit to a digit string.
function withCheck(body) {
  for (let c = 0; c <= 9; c++) if (pd.luhnOk(body + c)) return body + c;
  throw new Error('no check digit');
}

test('check digits: bankgiro, plusgiro, OCR, IBAN, BIC', () => {
  const bg = withCheck('505010'); // 7 digits
  assert.equal(pd.checkBankgiro(bg.slice(0, 3) + '-' + bg.slice(3)).value, bg);
  assert.equal(pd.checkBankgiro(bg.slice(0, -1) + ((Number(bg.slice(-1)) + 1) % 10)).ok, false);
  assert.equal(pd.checkBankgiro('123').ok, false);
  const pg = withCheck('47741');
  assert.equal(pd.checkPlusgiro(pg.slice(0, -1) + '-' + pg.slice(-1)).value, pg);
  assert.equal(pd.checkIban('GB82 WEST 1234 5698 7654 32').value, 'GB82WEST12345698765432');
  assert.equal(pd.checkIban('GB82 WEST 1234 5698 7654 33').ok, false);
  assert.equal(pd.checkBic('essesess').value, 'ESSESESS');
  assert.equal(pd.checkBic('ESSE').ok, false);
  const ocr = withCheck('123456789');
  assert.deepEqual(pd.checkPaymentReference(ocr), { ok: true, value: ocr, kind: 'ocr' });
  assert.equal(pd.checkPaymentReference('1234567890').ok, false);
  assert.equal(pd.checkPaymentReference('Faktura 12 jan').kind, 'message');
  assert.equal(pd.checkPaymentReference('').value, null);
});

let srv;
let baseUrl;
const CO = 'PD';
const OWNER = 'owner@pd';
const BG = withCheck('505010');
const BG_OTHER = withCheck('505011');

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'PD Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
let vendorId;

test('vendor payment details: stored normalised, invalid refused, partial updates keep them', async () => {
  const bad = await call('partner.upsert', { partner: { name: 'Acme AB', bankgiro: '505-0106' } });
  assert.ok(bad.status >= 400, JSON.stringify(bad.body));
  assert.match(bad.body.error.message, /Bankgiro .* check digit/);
  const ok = await call('partner.upsert', { partner: { name: 'Acme AB', bankgiro: BG.slice(0, 3) + '-' + BG.slice(3), iban: 'gb82 west 1234 5698 7654 32', bic: 'esse sess' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  vendorId = ok.body.data.partnerId;
  const list = (await call('partner.list', { partner_type: 'vendor' })).body.data;
  const v = list.find((p) => p.partner_id === vendorId);
  assert.equal(v.bankgiro, BG);
  assert.equal(v.iban, 'GB82WEST12345698765432');
  assert.equal(v.bic, 'ESSESESS');
  // A partial update (as the ~ toggle-active key sends) keeps them.
  const tog = await call('partner.upsert', { partner: { partner_id: vendorId, name: 'Acme AB', is_active: false } });
  assert.equal(tog.status, 200, JSON.stringify(tog.body));
  const v2 = (await call('partner.list', { partner_type: 'vendor' })).body.data.find((p) => p.partner_id === vendorId);
  assert.equal(v2.bankgiro, BG, 'bankgiro kept');
  assert.equal(v2.is_active, false);
  await call('partner.upsert', { partner: { partner_id: vendorId, name: 'Acme AB', is_active: true } });
});

const bill = (ref, extra = {}) => ({ partner_id: vendorId, partner_name: 'Acme AB', vendor_ref: ref, date: TD.day20, due_date: TD.day25,
  currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '4010', amount: 100 }], ...extra });

test('bills: OCR stored; a wrong OCR check digit or a different pay-to warns', async () => {
  const ocr = withCheck('99887766');
  const good = await call('bill.create', { bill: bill('PD-1', { payment_reference: ocr }) });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(good.body.data.warnings.length, 0, JSON.stringify(good.body.data.warnings));
  assert.equal((await call('bill.get', { billId: good.body.data.billId })).body.data.payment_reference, ocr);
  const badOcr = await call('bill.create', { bill: bill('PD-2', { payment_reference: '1234567890' }) });
  assert.equal(badOcr.status, 200, 'saved anyway');
  assert.ok(badOcr.body.data.warnings.some((w) => /OCR .* check digit/.test(w)), JSON.stringify(badOcr.body.data.warnings));
  // Agent draft whose invoice asks for payment to another bankgiro.
  const d = await call('bill.draft.save', { bill: bill('PD-3', { pay_to: { bankgiro: BG_OTHER } }) });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.ok(d.body.data.warnings.some((w) => /asks for payment to bankgiro/.test(w)), JSON.stringify(d.body.data.warnings));
  const pv = await call('bill.draft.preview', { billId: d.body.data.billId });
  assert.ok(pv.body.data.warnings.some((w) => /Confirm with the supplier/.test(w)), 'preview (Inbox) shows it: ' + JSON.stringify(pv.body.data.warnings));
  const same = await call('bill.draft.save', { bill: bill('PD-4', { pay_to: { bankgiro: BG } }) });
  assert.equal(same.body.data.warnings.length, 0, 'same bankgiro: no warning');
});

test('bill.update edits the payment reference on a posted bill', async () => {
  const b = await call('bill.create', { bill: bill('PD-5') });
  const ocr = withCheck('5551234');
  const u = await call('bill.update', { billId: b.body.data.billId, payment_reference: ocr });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.equal(u.body.data.warning, null);
  assert.equal((await call('bill.get', { billId: b.body.data.billId })).body.data.payment_reference, ocr);
});

test('bank matching picks the bill whose OCR is in the bank line, over amount alone', () => {
  const { _matchOpenItem } = require('../src/bank');
  const ocr = withCheck('70011223');
  const bills = [
    { bill_id: 'A', partner_name: 'Acme AB', vendor_ref: 'X1', amount: 100, amount_home: 100, amount_paid: 0, outstanding: 100, currency: 'SEK', payment_reference: null },
    { bill_id: 'B', partner_name: 'Other AB', vendor_ref: 'X2', amount: 100, amount_home: 100, amount_paid: 0, outstanding: 100, currency: 'SEK', payment_reference: ocr },
  ];
  // Same amount on both: amount alone would pick the first (A); the OCR picks B.
  const m = _matchOpenItem(bills, -100, 'BG BETALNING ' + ocr.slice(0, 4) + ' ' + ocr.slice(4), 'SEK', TD.day21, null, null);
  assert.equal(m.bill.bill_id, 'B');
  assert.equal(m.matched_by, 'ocr');
  assert.equal(m.confidence, 1.0);
  // No OCR in the text: unchanged behaviour.
  const m2 = _matchOpenItem(bills, -100, 'BG BETALNING', 'SEK', TD.day21, null, null);
  assert.notEqual(m2.matched_by, 'ocr');
});

test('bank matching prefers the bill the text names over an amount-only partial payment', () => {
  const { _matchOpenItem } = require('../src/bank');
  const big = { bill_id: 'BIG', partner_name: 'Acme AB', vendor_ref: 'A-500', amount: 5000, amount_home: 5000, amount_paid: 0, outstanding: 5000, currency: 'SEK' };
  const usd = { bill_id: 'USD', partner_name: 'Globex Inc', vendor_ref: 'G-77', amount: 100, amount_home: 1000, amount_paid: 0, outstanding: 1000, currency: 'USD', fx_rate: 10 };
  const small = { bill_id: 'SM', partner_name: 'Initech AB', vendor_ref: 'I-9001', amount: 300, amount_home: 300, amount_paid: 0, outstanding: 300, currency: 'SEK' };
  // The text names the foreign bill: it wins, not a partial payment of BIG.
  const m = _matchOpenItem([big, usd], -1050, 'BG GLOBEX INC G-77', 'SEK', TD.day21, 0.15, null);
  assert.equal(m.bill.bill_id, 'USD');
  assert.equal(m.matched_by, 'ref');
  // Named by number, amount is a partial payment of that bill.
  const p = _matchOpenItem([big, small], -100, 'BETALNING I-9001', 'SEK', TD.day21, 0.15, null);
  assert.equal(p.bill.bill_id, 'SM');
  assert.equal(p.discrepancy_type, 'partial_payment');
  // The text names another vendor, but none of its bills fit: no guess at BIG.
  assert.equal(_matchOpenItem([big, small], -1000, 'INITECH AB', 'SEK', TD.day21, 0.15, null), null);
  // Text names nothing: an amount-only partial payment is still proposed.
  const q = _matchOpenItem([big], -1000, 'BG BETALNING', 'SEK', TD.day21, 0.15, null);
  assert.equal(q.bill.bill_id, 'BIG');
  assert.equal(q.discrepancy_type, 'partial_payment');
});
