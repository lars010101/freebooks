'use strict';
/**
 * freeBooks — bank and payment integrity (bank review, 2026-12-07).
 *
 *   - a foreign bill paid at a different rate with no FX gain/loss account is
 *     refused, single and multi-bill, with nothing written and no voucher
 *     number used up;
 *   - with an FX account, the payment posts and is numbered in BANK;
 *   - approving a bank-match proposal whose bill was paid in the meantime is
 *     refused, and the bill is left as it was;
 *   - identical lines in one bank statement are separate transactions; the
 *     same file processed again is all duplicates.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'BIT';
const OWNER = 'owner@bit';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'BIT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
  // No account has the FX Gain/Loss role yet.
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET default_role = NULL WHERE company_id = '${CO}' AND default_role = 'FX Gain/Loss'`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const usdBill = async (ref, rate) => {
  const b = await call('bill.create', { bill: { partner_name: 'BIT Supplier Inc', vendor_ref: ref, date: TD.day20, due_date: TD.day25,
    currency: 'USD', fx_rate: rate, ap_account: '2440', lines: [{ expense_account: '5010', amount: 100 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  return b.body.data.billId;
};
const bankSeq = async () => {
  const r = await sql(baseUrl, srv.adminToken,
    `SELECT COALESCE(MAX(s.last_seq), 0) AS n FROM journal_sequences s JOIN journals j ON j.journal_id = s.journal_id WHERE s.company_id = '${CO}' AND j.code = 'BANK'`);
  return Number(r[0].n);
};

test('a foreign payment with an FX difference and no FX account is refused, single and multi', async () => {
  const b1 = await usdBill('BIT-1', 10);
  const b2 = await usdBill('BIT-2', 10);
  const seq0 = await bankSeq();

  const single = await call('payment.record', { billId: b1, date: TD.day21, bankAccount: '1930', amount: 100, fxRate: 10.5 });
  assert.equal(single.status, 400, JSON.stringify(single.body));
  assert.match(single.body.error.message, /exchange differences.*Chart of Accounts/);

  const multi = await call('payment.record', { date: TD.day21, bankAccount: '1930', fxRate: 10.5,
    allocations: [{ billId: b1, amount: 100 }, { billId: b2, amount: 100 }] });
  assert.equal(multi.status, 400, JSON.stringify(multi.body));

  const written = await sql(baseUrl, srv.adminToken,
    `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = '${CO}' AND source = 'manual_payment'`);
  assert.equal(Number(written[0].n), 0, 'nothing posted');
  const paid = await sql(baseUrl, srv.adminToken, `SELECT amount_paid FROM bills WHERE company_id = '${CO}' AND bill_id IN ('${b1}', '${b2}')`);
  assert.ok(paid.every((r) => Number(r.amount_paid) === 0), 'bills untouched');
  assert.equal(await bankSeq(), seq0, 'no voucher number used up');

  // At the booked rate there is no difference: it posts.
  const same = await call('payment.record', { billId: b2, date: TD.day21, bankAccount: '1930', amount: 100, fxRate: 10 });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(await bankSeq(), seq0 + 1, 'the next BANK number, no gap');

  // With an FX account, the different rate posts and balances.
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET default_role = 'FX Gain/Loss' WHERE company_id = '${CO}' AND account_code = '7960'`);
  const ok = await call('payment.record', { billId: b1, date: TD.day21, bankAccount: '1930', amount: 100, fxRate: 10.5 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const lines = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, debit_home, credit_home, journal_id FROM journal_entries WHERE company_id = '${CO}' AND batch_id = '${ok.body.data.batchId}'`);
  const sum = lines.reduce((t, l) => t + Number(l.debit_home) - Number(l.credit_home), 0);
  assert.ok(Math.abs(sum) < 0.005, 'balanced: ' + JSON.stringify(lines));
  assert.equal(Number(lines.find((l) => l.account_code === '2440').debit_home), 1000, 'payables cleared at the booked rate');
  assert.equal(Number(lines.find((l) => l.account_code === '7960').debit_home), 50, 'FX loss');
  assert.ok(lines.every((l) => l.journal_id), 'numbered in a journal');
});

test('approving a bank match whose bill was paid since is refused', async () => {
  const b = await call('bill.create', { bill: { partner_name: 'BIT Home AB', vendor_ref: 'BIT-H1', date: TD.day20, due_date: TD.day25,
    currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '5010', amount: 500 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const billId = b.body.data.billId;
  const prop = await call('journal.propose', { description: 'BIT match', source_transaction_id: 'bit-stale-1', lines: [
    { date: TD.day22, account_code: '2440', debit: 500, credit: 0, bill_id: billId, description: 'BIT match' },
    { date: TD.day22, account_code: '1930', debit: 0, credit: 500, description: 'BIT match' },
  ] });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const proposalId = prop.body.data.proposal_id || prop.body.data.proposalId;

  const pay = await call('payment.record', { billId, date: TD.day21, bankAccount: '1930', amount: 500 });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));

  const appr = await call('journal.approve', { proposalId });
  assert.equal(appr.status, 409, JSON.stringify(appr.body));
  assert.match(appr.body.error.message, /already paid/);
  const bill = await sql(baseUrl, srv.adminToken, `SELECT amount_paid, status FROM bills WHERE company_id = '${CO}' AND bill_id = '${billId}'`);
  assert.equal(Number(bill[0].amount_paid), 500, 'paid once');
  const st = await sql(baseUrl, srv.adminToken, `SELECT status FROM journal_proposals WHERE company_id = '${CO}' AND proposal_id = '${proposalId}'`);
  assert.equal(st[0].status, 'proposed', 'proposal left to reject');
});

test('identical lines in one statement are separate transactions; the same file again is all duplicates', async () => {
  const loop = require('../src/agent-loop');
  const csv = [
    'date,amount,description',
    `${TD.day21},-45.00,COFFEE SHOP`,
    `${TD.day21},-45.00,COFFEE SHOP`,
    `${TD.day21},-45.00,COFFEE SHOP`,
    `${TD.day22},-12.00,PARKING`,
  ].join('\n');
  const proposed = new Set();
  const matchIds = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ text: csv }),
    dispatchAction: async (action, params) => {
      if (action === 'bank.match') {
        const id = params.line.source_tx_id;
        matchIds.push(id);
        if (proposed.has(id)) return { matched: false, reason: 'duplicate', existing_proposal_id: 'x' };
        return { matched: true, tier: 1, lines: [], confidence: 1 };
      }
      if (action === 'journal.propose') { proposed.add(params.source_transaction_id); return { proposal_id: 'p' + proposed.size }; }
      return {};
    },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-1' }, CO, 'agent@bit', { default_bank_account: '1930' });
    assert.equal(proposed.size, 4, 'three coffees and the parking: ' + [...proposed].join(' | '));
    assert.ok([...proposed].some((id) => id.endsWith('#3')));
    matchIds.length = 0;
    await loop.processBankStatement({ entity_id: 'att-1' }, CO, 'agent@bit', { default_bank_account: '1930' });
    assert.equal(proposed.size, 4, 'nothing new the second time');
    assert.equal(matchIds.length, 4);
  } finally {
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
});
