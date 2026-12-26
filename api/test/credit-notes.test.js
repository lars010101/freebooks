'use strict';
/**
 * freeBooks — supplier credit notes, phase 1 (docs/ap-credit-notes-spec.md).
 *
 * Posting mirrors a bill (VAT and net reduce the VAT return), a credit note
 * that names its bill is applied on post, partial credit stays open, credit
 * can be applied by hand, AP Control stays OK, voiding an application
 * restores both documents, and the guard rails hold.
 *
 * Black-box over the action API on a throwaway server + DuckDB.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'CN';
const OWNER = 'owner@cn';
const AP = '2440';
const EXP = '4010';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'CN Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.nextMonthId, start_date: TD.nextMonthStart, end_date: TD.nextMonthEnd } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });

async function postBill(ref, amount, extra = {}) {
  const r = await call('bill.create', { bill: {
    partner_name: 'Acme AB', vendor_ref: ref, date: TD.day20, due_date: TD.day25, currency: 'SEK',
    ap_account: AP, lines: [{ expense_account: EXP, amount, vat_code: 'SE25' }], ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}
async function postCredit(ref, amount, extra = {}) {
  const r = await call('bill.create', { bill: {
    doc_type: 'credit_note', partner_name: 'Acme AB', vendor_ref: ref, date: TD.day21, currency: 'SEK',
    ap_account: AP, lines: [{ expense_account: EXP, amount, vat_code: 'SE25' }], ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}
const getBill = async (id) => (await call('bill.get', { billId: id })).body.data;
const vat = async () => {
  const r = await sql(baseUrl, srv.adminToken,
    `SELECT COALESCE(SUM(net_amount_home),0) AS net, COALESCE(SUM(vat_amount_home),0) AS vat
     FROM journal_entries WHERE company_id='${CO}' AND vat_code='SE25'`);
  return { net: Number(r[0].net), vat: Number(r[0].vat) };
};
const apControl = async () => {
  const r = await sql(baseUrl, srv.adminToken, `SELECT * FROM ap_control('${CO}', '${TD.nextMonthEnd}')`);
  return r.find((x) => x.ap_account === AP);
};

test('a credit note posts the mirror of a bill and reduces the VAT return', async () => {
  const v0 = await vat();
  const cn = await postCredit('CN-STANDALONE', 200);
  assert.equal(cn.docType, 'credit_note');
  const lines = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, debit, credit, vat_code, vat_amount, net_amount FROM journal_entries WHERE company_id='${CO}' AND batch_id='${cn.batchId}'`);
  const ap = lines.find((l) => l.account_code === AP);
  assert.equal(Number(ap.debit), 250, 'AP debited with the gross');
  const exp = lines.find((l) => l.account_code === EXP);
  assert.equal(Number(exp.credit), 200, 'expense credited with the net');
  const vl = lines.find((l) => l.vat_code === 'SE25');
  assert.equal(Number(vl.credit), 50, 'input VAT credited');
  assert.equal(Number(vl.vat_amount), -50, 'VAT amount negative');
  assert.equal(Number(vl.net_amount), -200, 'net negative');
  const v1 = await vat();
  assert.deepEqual({ net: v1.net - v0.net, vat: v1.vat - v0.vat }, { net: -200, vat: -50 });
  const row = await getBill(cn.billId);
  assert.equal(row.doc_type, 'credit_note');
  assert.equal(Number(row.amount), 250, 'amount stored positive');
});

test('a credit note naming its bill is applied on post; the bill closes', async () => {
  const b = await postBill('INV-FULL', 400);            // 500 gross
  const cn = await postCredit('CN-FULL', 400, { credits_bill_id: b.billId });
  assert.ok(cn.applied, 'auto-applied: ' + JSON.stringify(cn));
  assert.equal(cn.applied.applied, 500);
  const bill = await getBill(b.billId);
  assert.equal(Number(bill.amount_paid), 500);
  assert.equal(bill.status, 'paid');
  const credit = await getBill(cn.billId);
  assert.equal(Number(credit.amount_paid), 500);
  assert.equal(credit.status, 'paid');
  assert.equal((await apControl()).status, 'OK');
});

test('a partial credit leaves the bill part-open; extra credit stays open on the note', async () => {
  const b = await postBill('INV-PART', 800);            // 1000 gross
  const cn = await postCredit('CN-PART', 200, { credits_bill_id: b.billId }); // 250 gross
  assert.equal(cn.applied.applied, 250);
  const bill = await getBill(b.billId);
  assert.equal(Number(bill.amount_paid), 250);
  assert.equal(bill.status, 'posted', 'still open');
  // A credit bigger than the remaining bill: apply up to the bill, rest open.
  const small = await postBill('INV-SMALL', 80);        // 100 gross
  const big = await postCredit('CN-BIG', 240, { credits_bill_id: small.billId }); // 300 gross
  assert.equal(big.applied.applied, 100);
  assert.equal(big.applied.openCredit, 200);
  const bigRow = await getBill(big.billId);
  assert.equal(bigRow.status, 'posted', 'open credit keeps the note posted');
  // Aging shows the open credit as negative.
  const aging = (await call('bill.aging', { asOfDate: TD.nextMonthEnd })).body.data;
  const ag = aging.find((r) => r.bill_id === big.billId);
  assert.equal(Number(ag.balance_due), -200);
  assert.equal((await apControl()).status, 'OK');
});

test('open credit can be applied by hand, and the application can be voided', async () => {
  const cnOpen = await postCredit('CN-MANUAL', 160);    // 200 gross, no bill named
  const b = await postBill('INV-MANUAL', 400);          // 500 gross
  const r = await call('bill.credit.apply', { creditNoteId: cnOpen.billId, allocations: [{ billId: b.billId, amount: 200 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Number((await getBill(b.billId)).amount_paid), 200);
  assert.equal((await getBill(cnOpen.billId)).status, 'paid');
  assert.equal((await apControl()).status, 'OK');
  // Void via the existing payment void: both documents are restored.
  const pay = await sql(baseUrl, srv.adminToken,
    `SELECT payment_id FROM payments WHERE company_id='${CO}' AND bill_id='${b.billId}' AND method='credit_note' AND voided_at IS NULL`);
  const v = await call('payment.void', { paymentId: pay[0].payment_id });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(Number((await getBill(b.billId)).amount_paid), 0);
  const cnAfter = await getBill(cnOpen.billId);
  assert.equal(Number(cnAfter.amount_paid), 0);
  assert.equal(cnAfter.status, 'posted');
  assert.equal((await apControl()).status, 'OK');
});

test('guard rails: other vendor, over-apply, credit-to-credit, negative lines, write-off, void with live credit', async () => {
  const cn = await postCredit('CN-GUARD', 80);          // 100 gross
  const other = await postBill('INV-OTHER', 400, { partner_name: 'Other AB' });
  let r = await call('bill.credit.apply', { creditNoteId: cn.billId, allocations: [{ billId: other.billId, amount: 50 }] });
  assert.equal(r.status, 400); assert.match(r.body.error.message, /different vendor/);
  const b = await postBill('INV-GUARD', 400);
  r = await call('bill.credit.apply', { creditNoteId: cn.billId, allocations: [{ billId: b.billId, amount: 150 }] });
  assert.equal(r.status, 400); assert.match(r.body.error.message, /open credit/);
  const cn2 = await postCredit('CN-GUARD-2', 40);
  r = await call('bill.credit.apply', { creditNoteId: cn.billId, allocations: [{ billId: cn2.billId, amount: 10 }] });
  assert.equal(r.status, 400); assert.match(r.body.error.message, /only be applied to a bill/);
  r = await call('bill.create', { bill: { doc_type: 'credit_note', partner_name: 'Acme AB', vendor_ref: 'NEG', date: TD.day21, currency: 'SEK', ap_account: AP, lines: [{ expense_account: EXP, amount: -100 }] } });
  assert.equal(r.status, 400); assert.match(JSON.stringify(r.body), /Line amounts must be positive/);
  r = await call('bill.write_off', { billId: cn.billId });
  assert.equal(r.status, 409); assert.match(r.body.error.message, /credit note cannot be written off/);
  r = await call('bill.credit.apply', { creditNoteId: cn.billId, allocations: [{ billId: b.billId, amount: 100 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('bill.void', { billId: cn.billId });
  assert.ok(r.status >= 400, 'a credit note with live credit applied cannot be voided: ' + r.status);
});

test('an unapplied credit note can be voided; the VAT return nets back', async () => {
  const v0 = await vat();
  const cn = await postCredit('CN-VOID', 120);
  const v = await call('bill.void', { billId: cn.billId });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.deepEqual(await vat(), v0);
});

test('a draft credit note posts through bill.draft.post and auto-applies', async () => {
  const b = await postBill('INV-DRAFT', 400);
  const d = await call('bill.draft.save', { bill: { doc_type: 'credit_note', credits_bill_id: b.billId, partner_name: 'Acme AB', vendor_ref: 'CN-DRAFT', date: TD.day21, due_date: TD.day21, currency: 'SEK', ap_account: AP, lines: [{ expense_account: EXP, amount: 400, vat_code: 'SE25' }] } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const pv = await call('bill.draft.preview', { billId: d.body.data.billId });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.ok(pv.body.data.lines.some((l) => l.account_code === AP && Number(l.debit) === 500), 'preview mirrors: AP debit');
  const p = await call('bill.draft.post', { billId: d.body.data.billId });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.data.docType, 'credit_note');
  assert.equal((await getBill(b.billId)).status, 'paid');
});

test('foreign currency: different booking rates post an FX difference on application; AP Control OK', async () => {
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET default_role='FX Gain/Loss' WHERE company_id='${CO}' AND account_code='7960'`);
  const fxAcct = await sql(baseUrl, srv.adminToken, `SELECT account_code FROM accounts WHERE company_id='${CO}' AND default_role='FX Gain/Loss'`);
  assert.equal(fxAcct.length, 1, 'FX account configured (7960)');
  const b = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: 'INV-USD', date: TD.day20, due_date: TD.day25,
    currency: 'USD', fx_rate: 10, ap_account: AP, lines: [{ expense_account: EXP, amount: 100 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const cn = await call('bill.create', { bill: { doc_type: 'credit_note', credits_bill_id: b.body.data.billId, partner_name: 'Acme AB', vendor_ref: 'CN-USD',
    date: TD.day21, currency: 'USD', fx_rate: 11, ap_account: AP, lines: [{ expense_account: EXP, amount: 40 }] } });
  assert.equal(cn.status, 200, JSON.stringify(cn.body));
  assert.equal(cn.body.data.applied.applied, 40);
  const fx = await sql(baseUrl, srv.adminToken,
    `SELECT debit_home, credit_home FROM journal_entries WHERE company_id='${CO}' AND batch_id='${cn.body.data.applied.batchId}' AND account_code='7960'`);
  assert.equal(fx.length, 1, 'one FX line');
  // 40 USD credited at 11 (440) against a bill booked at 10 (400): 40 SEK difference.
  assert.equal(Number(fx[0].debit_home) + Number(fx[0].credit_home), 40);
  const bill = await getBill(b.body.data.billId);
  assert.equal(Number(bill.amount_paid), 40, 'amount_paid in bill currency');
  assert.equal((await apControl()).status, 'OK');
});

test('a credit note cannot be paid like a bill', async () => {
  const cn = await postCredit('CN-NOPAY', 80);
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET cf_category='Cash' WHERE company_id='${CO}' AND account_code='1930'`);
  const r = await call('payment.record', { billId: cn.billId, date: TD.day22, bankAccount: '1930', amount: 50, reference: 'X' });
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.match(r.body.error.message, /credit note is not paid/);
});

// ── Phase 2: refunds of open credit (spec §6) ──────────────────────────────

test('a supplier refund settles open credit; over-refund is refused; voiding restores it', async () => {
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET cf_category='Cash' WHERE company_id='${CO}' AND account_code='1930'`);
  const cn = await postCredit('CN-REFUND', 160);       // 200 gross open credit
  let r = await call('bill.credit.refund', { creditNoteId: cn.billId, date: TD.day22, bankAccount: '1930', amount: 250 });
  assert.equal(r.status, 400); assert.match(r.body.error.message, /open credit/);
  r = await call('bill.credit.refund', { creditNoteId: cn.billId, date: TD.day22, bankAccount: '1930', amount: 120 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.openCredit, 80);
  const bank = await sql(baseUrl, srv.adminToken, `SELECT debit_home FROM journal_entries WHERE company_id='${CO}' AND batch_id='${r.body.data.batchId}' AND account_code='1930'`);
  assert.equal(Number(bank[0].debit_home), 120, 'bank debited');
  const pay = await sql(baseUrl, srv.adminToken, `SELECT direction, method FROM payments WHERE company_id='${CO}' AND payment_id='${r.body.data.paymentId}'`);
  assert.equal(pay[0].direction, 'in'); assert.equal(pay[0].method, 'refund');
  assert.equal((await apControl()).status, 'OK');
  const rest = await call('bill.credit.refund', { creditNoteId: cn.billId, date: TD.day22, bankAccount: '1930', amount: 80 });
  assert.equal(rest.status, 200);
  assert.equal((await getBill(cn.billId)).status, 'paid', 'fully refunded');
  const v = await call('payment.void', { paymentId: rest.body.data.paymentId });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const after = await getBill(cn.billId);
  assert.equal(Number(after.amount_paid), 120);
  assert.equal(after.status, 'posted');
  assert.equal((await apControl()).status, 'OK');
});

test('a foreign refund at a different rate books the FX difference', async () => {
  const cn = await call('bill.create', { bill: { doc_type: 'credit_note', partner_name: 'Acme AB', vendor_ref: 'CN-USD-RF', date: TD.day21,
    currency: 'USD', fx_rate: 10, ap_account: AP, lines: [{ expense_account: EXP, amount: 50 }] } });
  assert.equal(cn.status, 200, JSON.stringify(cn.body));
  const r = await call('bill.credit.refund', { creditNoteId: cn.body.data.billId, date: TD.day22, bankAccount: '1930', amount: 50, fxRate: 10.5 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fx = await sql(baseUrl, srv.adminToken, `SELECT debit_home, credit_home FROM journal_entries WHERE company_id='${CO}' AND batch_id='${r.body.data.batchId}' AND account_code='7960'`);
  assert.equal(fx.length, 1);
  assert.equal(Number(fx[0].credit_home), 25, '50 USD received at 10.5 vs booked at 10: 25 SEK gain');
  assert.equal((await apControl()).status, 'OK');
});

test('an incoming bank line matching open credit is proposed as the refund; approving settles it', async () => {
  const cn = await postCredit('CN-BANKRF', 72);        // 90 gross
  const m = await call('bank.match', { line: { date: TD.day23, amount: 90, description: 'ACME AB CN-BANKRF ÅTERBETALNING' }, bankAccount: '1930' });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const t2 = m.body.data;
  assert.equal(t2.tier, 2, JSON.stringify(t2).slice(0, 300));
  const apL = t2.lines.find((l) => l.account_code === AP);
  assert.ok(apL && Number(apL.credit) === 90 && apL.bill_id === cn.billId, JSON.stringify(t2.lines));
  const prop = await call('journal.propose', { lines: t2.lines, description: 'refund' });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const appr = await call('journal.approve', { proposalId: prop.body.data.proposalId });
  assert.equal(appr.status, 200, JSON.stringify(appr.body));
  const row = await getBill(cn.billId);
  assert.equal(Number(row.amount_paid), 90);
  assert.equal(row.status, 'paid');
  const pay = await sql(baseUrl, srv.adminToken, `SELECT direction FROM payments WHERE company_id='${CO}' AND bill_id='${cn.billId}' AND voided_at IS NULL`);
  assert.equal(pay[0].direction, 'in');
  assert.equal((await apControl()).status, 'OK');
});
