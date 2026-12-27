'use strict';
/**
 * freeBooks — cash method (kontantmetoden), phase 1 (docs/cash-method-spec.md).
 *
 * Approving a bill books nothing; each payment books its share of the cost
 * and VAT in the payment's period (the shares add up to the bill exactly);
 * a foreign bill is booked at the payment rate with no FX difference;
 * voiding a payment un-books its share; bank matching proposes the cost
 * lines and approval settles the bill; year-end booking books the open
 * remainder as payables and the next payment settles them; AP Control stays
 * OK throughout; period.close waits for year-end booking; the method can't
 * be switched mid-year.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates, previewThenPost } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'CASH';
const OWNER = 'owner@cash';
const AP = '2440';
const EXP = '4010';
const BANK = '1930';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'Cash AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true, accounting_method: 'cash' },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.nextMonthId, start_date: TD.nextMonthStart, end_date: TD.nextMonthEnd } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET cf_category='Cash' WHERE company_id='${CO}' AND account_code='${BANK}'`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const getBill = async (id) => (await call('bill.get', { billId: id })).body.data;
const lines = async (where) => sql(baseUrl, srv.adminToken, `SELECT * FROM journal_entries WHERE company_id='${CO}' AND ${where}`);
const vat = async () => {
  const r = await sql(baseUrl, srv.adminToken,
    `SELECT COALESCE(SUM(net_amount_home),0) AS net, COALESCE(SUM(vat_amount_home),0) AS vat FROM journal_entries WHERE company_id='${CO}' AND vat_code='SE25'`);
  return { net: Number(r[0].net), vat: Number(r[0].vat) };
};
const apControl = async () => (await sql(baseUrl, srv.adminToken, `SELECT * FROM ap_control('${CO}', '${TD.nextMonthEnd}')`)).find((x) => x.ap_account === AP)
  || { status: 'OK', unbooked_count: 0, gl_balance: 0, subledger_balance: 0 };
async function approve(ref, amount, extra = {}) {
  const r = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: ref, date: TD.day20, due_date: TD.day25,
    currency: 'SEK', ap_account: AP, lines: [{ expense_account: EXP, amount, vat_code: 'SE25' }], ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}
const pay = (billId, amount, extra = {}) => call('payment.record', { billId, date: TD.day22, bankAccount: BANK, amount, reference: 'P', ...extra });

test('approving a bill books nothing; it is listed as unbooked', async () => {
  const v0 = await vat();
  const b = await approve('C-1', 1000);           // 1250 gross
  assert.equal(b.booked, false);
  assert.equal((await lines(`bill_id='${b.billId}'`)).length, 0, 'no journal lines');
  const row = await getBill(b.billId);
  assert.equal(row.booked_at, null);
  assert.ok(row.cash_lines);
  assert.deepEqual(await vat(), v0, 'VAT return unchanged');
  const ap = await apControl();
  assert.equal(ap.status, 'OK');
  assert.ok(Number(ap.unbooked_count) >= 1);
});

test('payments book their share of cost and VAT; the shares add up to the bill exactly', async () => {
  const b = await approve('C-2', 1000);           // 1250 gross: 1000 + 250 VAT
  const v0 = await vat();
  const p1 = await pay(b.billId, 333.33);
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  const v1 = await vat();
  // 333.33 / 1250 of 1000 net and 250 VAT
  assert.equal(Math.round((v1.vat - v0.vat) * 100) / 100, 66.67);
  assert.equal(Math.round((v1.net - v0.net) * 100) / 100, 266.66);
  const p2 = await pay(b.billId, 916.67);
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const v2 = await vat();
  assert.equal(Math.round((v2.vat - v0.vat) * 100) / 100, 250, 'VAT adds up to the bill');
  assert.equal(Math.round((v2.net - v0.net) * 100) / 100, 1000, 'net adds up to the bill');
  const exp = await sql(baseUrl, srv.adminToken, `SELECT SUM(debit_home - credit_home) AS s FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.billId}' AND account_code='${EXP}'`);
  assert.equal(Number(exp[0].s), 1000, 'expense booked exactly 1000');
  const apLines = await lines(`bill_id='${b.billId}' AND account_code='${AP}'`);
  assert.equal(apLines.length, 0, 'no payables lines under the cash method');
  assert.equal((await getBill(b.billId)).status, 'paid');
  assert.equal((await apControl()).status, 'OK');
});

test('voiding a payment un-books its share', async () => {
  const b = await approve('C-3', 400);            // 500 gross
  const v0 = await vat();
  await pay(b.billId, 200);
  const p = await sql(baseUrl, srv.adminToken, `SELECT payment_id FROM payments WHERE company_id='${CO}' AND bill_id='${b.billId}' AND voided_at IS NULL`);
  const v = await call('payment.void', { paymentId: p[0].payment_id });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.deepEqual(await vat(), v0);
  assert.equal(Number((await getBill(b.billId)).amount_paid), 0);
});

test('a foreign bill is booked at the payment rate, with no FX difference', async () => {
  const b = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: 'C-USD', date: TD.day20, due_date: TD.day25,
    currency: 'USD', fx_rate: 10, ap_account: AP, lines: [{ expense_account: EXP, amount: 100 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const p = await pay(b.body.data.billId, 100, { fxRate: 11 });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const exp = await sql(baseUrl, srv.adminToken, `SELECT SUM(debit_home) AS s FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.body.data.billId}' AND account_code='${EXP}'`);
  assert.equal(Number(exp[0].s), 1100, 'cost = what was paid (100 USD at 11)');
  const fx = await sql(baseUrl, srv.adminToken, `SELECT COUNT(*) AS n FROM journal_entries je JOIN accounts a ON a.company_id=je.company_id AND a.account_code=je.account_code WHERE je.company_id='${CO}' AND je.bill_id='${b.body.data.billId}' AND a.default_role='FX Gain/Loss'`);
  assert.equal(Number(fx[0].n), 0);
});

test('bank matching proposes the cost lines; approving settles the bill', async () => {
  const b = await approve('C-BANK', 800);         // 1000 gross
  const m = await call('bank.match', { line: { date: TD.day23, amount: -1000, description: 'BG Acme AB C-BANK' }, bankAccount: BANK });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const res = m.body.data;
  const t2 = res.tier === 2 ? res : (Array.isArray(res.results) ? res.results.find((x) => x.tier === 2) : null) || res;
  assert.equal(t2.tier, 2, JSON.stringify(res).slice(0, 400));
  assert.ok(!t2.lines.some((l) => l.account_code === AP), 'no AP line');
  const prop = await call('journal.propose', { lines: t2.lines, description: 'cash match' });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const appr = await call('journal.approve', { proposalId: prop.body.data.proposalId });
  assert.equal(appr.status, 200, JSON.stringify(appr.body));
  const row = await getBill(b.billId);
  assert.equal(row.status, 'paid');
  assert.equal(Number(row.amount_paid), 1000);
  const v = await sql(baseUrl, srv.adminToken, `SELECT SUM(vat_amount_home) AS v, SUM(net_amount_home) AS n FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.billId}' AND vat_code='SE25'`);
  assert.equal(Number(v[0].v), 200, 'VAT booked once, not recomputed');
  assert.equal(Number(v[0].n), 800);
});

test('year-end: closing waits; booking puts the open remainder in payables; the next payment settles them', async () => {
  const b = await approve('C-YE', 160);           // 200 gross
  await pay(b.billId, 50);                        // 40 net + 10 VAT booked
  const close = await call('period.close', { periodId: TD.periodId });
  assert.ok(close.status >= 400, 'close refused while bills are unbooked: ' + JSON.stringify(close.body));
  assert.match(close.body.error.message, /not booked yet/);
  const dry = await call('bill.book_open', { asOf: TD.endDate, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.ok(dry.body.data.bills.some((x) => x.billId === b.billId && x.remaining === 150));
  assert.equal((await lines(`bill_id='${b.billId}' AND source='bill.book_open'`)).length, 0, 'dry run writes nothing');
  const billVat = async () => Number((await sql(baseUrl, srv.adminToken, `SELECT COALESCE(SUM(vat_amount_home),0) AS v FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.billId}' AND vat_code='SE25'`))[0].v);
  const v0 = await billVat();
  const run = { status: 200, body: { data: await previewThenPost(baseUrl, srv.adminToken, CO, 'bill.book_open', { asOf: TD.endDate }) } };
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const ap = await lines(`bill_id='${b.billId}' AND account_code='${AP}' AND source='bill.book_open'`);
  assert.equal(ap.length, 1);
  assert.equal(Number(ap[0].credit_home), 150, 'remaining gross in payables');
  assert.equal(String(ap[0].date).slice(0, 10), TD.endDate);
  const v1 = await billVat();
  assert.equal(Math.round((v1 - v0) * 100) / 100, 30, 'remaining VAT in the year-end period');
  assert.ok(run.body.data.booked.length >= 1);
  assert.equal(String((await getBill(b.billId)).booked_at).slice(0, 10), TD.endDate);
  assert.equal((await apControl()).status, 'OK');
  const p = await pay(b.billId, 150);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const apDebit = await lines(`bill_id='${b.billId}' AND account_code='${AP}' AND debit > 0`);
  assert.equal(apDebit.length, 1, 'next payment settles payables');
  assert.equal(Number(apDebit[0].debit_home), 150);
  assert.equal((await getBill(b.billId)).status, 'paid');
  assert.equal((await apControl()).status, 'OK');
  // Undoing: the payment that settled payables, yes (also dated before the year
  // end); the one before, whose share was booked as paid, no longer.
  const paid = await sql(baseUrl, srv.adminToken, `SELECT payment_id, amount FROM payments WHERE company_id='${CO}' AND bill_id='${b.billId}'`), id = (n) => paid.find((x) => Number(x.amount) === n).payment_id;
  const late = await call('payment.void', { paymentId: id(150) });
  assert.equal(late.status, 200, JSON.stringify(late.body));
  const early = await call('payment.void', { paymentId: id(50) });
  assert.ok(early.status >= 400, 'refused'); assert.match(early.body.error.message, /booked as open at the year end/);
  assert.equal((await pay(b.billId, 150)).status, 200);
  assert.equal((await apControl()).status, 'OK');
});

test('the method cannot be switched mid-year', async () => {
  const r = await call('company.attr.save', { key: 'accounting_method', value: 'accrual' });
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.match(r.body.error.message, /start of a fiscal year/);
});

// ── Phase 2: credit notes under the cash method (spec §7) ──────────────────

const cnCreate = async (ref, amount, extra = {}) => {
  const r = await call('bill.create', { bill: { doc_type: 'credit_note', partner_name: 'Acme AB', vendor_ref: ref, date: TD.day21,
    currency: 'SEK', ap_account: AP, lines: [{ expense_account: EXP, amount, vat_code: 'SE25' }], ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};
const sumFor = async (billId, where) => Number((await sql(baseUrl, srv.adminToken,
  `SELECT COALESCE(SUM(${where}),0) AS s FROM journal_entries WHERE company_id='${CO}' AND bill_id='${billId}'`))[0].s);

test('a credit note books nothing on approval; applying it to an unbooked bill books both shares (VAT nets)', async () => {
  const b = await approve('C-CN-B', 800);         // 1000 gross
  const cn = await cnCreate('C-CN-1', 200, { credits_bill_id: b.billId }); // 250 gross, auto-applied
  assert.equal(cn.booked, false);
  assert.ok(cn.applied && cn.applied.applied === 250, JSON.stringify(cn));
  // Bill share for 250 (200 net + 50 VAT) and credit-note share for 250 (−200, −50): VAT nets to 0.
  assert.equal(await sumFor(b.billId, "CASE WHEN vat_code='SE25' THEN vat_amount_home ELSE 0 END"), 50);
  assert.equal(await sumFor(cn.billId, "CASE WHEN vat_code='SE25' THEN vat_amount_home ELSE 0 END"), -50);
  assert.equal((await lines(`(bill_id='${b.billId}' OR bill_id='${cn.billId}') AND account_code='${AP}'`)).length, 0, 'no payables lines');
  // Paying the rest books the remaining share; the bill's cost totals 800, the credit's −200.
  const p = await pay(b.billId, 750);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(await sumFor(b.billId, `CASE WHEN account_code='${EXP}' THEN debit_home - credit_home ELSE 0 END`), 800);
  assert.equal(await sumFor(cn.billId, `CASE WHEN account_code='${EXP}' THEN debit_home - credit_home ELSE 0 END`), -200);
  assert.equal((await getBill(b.billId)).status, 'paid');
  assert.equal((await getBill(cn.billId)).status, 'paid');
  assert.equal((await apControl()).status, 'OK');
});

test('refunding an unbooked credit note books its share against the bank', async () => {
  const cn = await cnCreate('C-CN-RF', 80);      // 100 gross
  const r = await call('bill.credit.refund', { creditNoteId: cn.billId, date: TD.day22, bankAccount: BANK, amount: 100 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await sumFor(cn.billId, `CASE WHEN account_code='${BANK}' THEN debit_home ELSE 0 END`), 100);
  assert.equal(await sumFor(cn.billId, `CASE WHEN account_code='${EXP}' THEN credit_home ELSE 0 END`), 80);
  assert.equal(await sumFor(cn.billId, "CASE WHEN vat_code='SE25' THEN vat_amount_home ELSE 0 END"), -20);
  assert.equal((await lines(`bill_id='${cn.billId}' AND account_code='${AP}'`)).length, 0);
  assert.equal((await getBill(cn.billId)).status, 'paid');
});

test('one bank line paying two unbooked bills books both cost shares', async () => {
  const b1 = await approve('C-N1', 40);           // 50 gross
  const b2 = await approve('C-N2', 60);           // 75 gross
  const m = await call('bank.match', { line: { date: TD.day23, amount: -125, description: 'BG Acme AB' }, bankAccount: BANK });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const t2 = m.body.data;
  assert.equal(t2.tier, 2, '1:N should match: ' + JSON.stringify(t2).slice(0, 300));
  assert.ok(!t2.lines.some((l) => l.account_code === AP), JSON.stringify(t2.lines));
  const prop = await call('journal.propose', { lines: t2.lines, description: '1:N cash' });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const appr = await call('journal.approve', { proposalId: prop.body.data.proposalId });
  assert.equal(appr.status, 200, JSON.stringify(appr.body));
  assert.equal((await getBill(b1.billId)).status, 'paid');
  assert.equal((await getBill(b2.billId)).status, 'paid');
});

test('year end books an open credit note mirrored (DR payables); applying it later settles the AP side', async () => {
  const cn = await cnCreate('C-CN-YE', 40);       // 50 gross open credit
  const run = { status: 200, body: { data: await previewThenPost(baseUrl, srv.adminToken, CO, 'bill.book_open', { asOf: TD.endDate }) } };
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const ap = await lines(`bill_id='${cn.billId}' AND account_code='${AP}' AND source='bill.book_open'`);
  assert.equal(ap.length, 1);
  assert.equal(Number(ap[0].debit_home), 50, 'open credit is a debit on payables');
  assert.equal(await sumFor(cn.billId, "CASE WHEN vat_code='SE25' THEN vat_amount_home ELSE 0 END"), -10);
  assert.equal((await apControl()).status, 'OK');
  // A new unbooked bill; applying the booked credit: bill share vs CR payables (credit note side).
  const b = await approve('C-CN-YE-B', 80);       // 100 gross
  const r = await call('bill.credit.apply', { creditNoteId: cn.billId, allocations: [{ billId: b.billId, amount: 50 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cnAp = await lines(`bill_id='${cn.billId}' AND account_code='${AP}' AND source='bill.credit.apply'`);
  assert.equal(cnAp.length, 1); assert.equal(Number(cnAp[0].credit_home), 50);
  assert.equal(await sumFor(b.billId, `CASE WHEN account_code='${EXP}' THEN debit_home ELSE 0 END`), 40, 'bill share booked');
  assert.equal((await apControl()).status, 'OK');
});

test('bank matching a foreign unbooked bill: full balance settled in its own currency, cost at the payment rate', async () => {
  const b = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: 'C-USD-BM', date: TD.day20, due_date: TD.day25,
    currency: 'USD', fx_rate: 10, ap_account: AP, lines: [{ expense_account: EXP, amount: 100 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  // A bigger home bill is open too; the bill number in the text decides.
  const m = await call('bank.match', { line: { date: TD.day23, amount: -1050, description: 'BG Acme AB C-USD-BM' }, bankAccount: BANK });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const t2 = m.body.data;
  assert.equal(t2.tier, 2, JSON.stringify(t2).slice(0, 300));
  assert.ok(t2.lines.some((l) => l.cash_settled_foreign === 100), JSON.stringify(t2.lines));
  const prop = await call('journal.propose', { lines: t2.lines, description: 'foreign cash' });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const appr = await call('journal.approve', { proposalId: prop.body.data.proposalId });
  assert.equal(appr.status, 200, JSON.stringify(appr.body));
  const row = await getBill(b.body.data.billId);
  assert.equal(Number(row.amount_paid), 100, 'settled in USD');
  assert.equal(row.status, 'paid');
  assert.equal(await sumFor(b.body.data.billId, `CASE WHEN account_code='${EXP}' THEN debit_home ELSE 0 END`), 1050, 'cost = what was paid');
});

test('close checklist: year-end steps appear for a finished fiscal year and run in order', async () => {
  const y = String(Number(TD.year) - 2);
  const up = await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + y, start_date: `${y}-01-01`, end_date: `${y}-12-31` } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const b = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: 'C-OLD', date: `${y}-06-15`, due_date: `${y}-07-15`,
    currency: 'SEK', ap_account: AP, lines: [{ expense_account: EXP, amount: 100, vat_code: 'SE25' }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const check = async () => (await call('period.close_check', { periodId: 'FY' + y })).body.data.items;
  let items = await check();
  const booked = items.find((i) => i.id === 'cash_open_booked');
  assert.ok(booked && !booked.pass && booked.action && booked.action.key === 'book_open', JSON.stringify(items));
  assert.equal(booked.action.asOf, `${y}-12-31`);
  assert.match(booked.detail, /125,00 SEK/, 'the amount names its currency');
  const r = await call('bill.book_open', { asOf: booked.action.asOf });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  items = await check();
  assert.equal(items.find((i) => i.id === 'cash_open_booked').pass, true);
  const closeItem = items.find((i) => i.id === 'year_closed');
  assert.ok(closeItem && !closeItem.pass && closeItem.action && closeItem.action.key === 'close_year', JSON.stringify(items));
  const c = await call('period.close', { periodId: 'FY' + y });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  items = await check();
  assert.equal(items.find((i) => i.id === 'year_closed').pass, true);
  // The running year offers no actions yet.
  const cur = (await call('period.close_check', { periodId: TD.periodId })).body.data.items;
  assert.ok(!cur.some((i) => i.action), 'a month gets no year-end steps');
});
