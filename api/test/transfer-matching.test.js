'use strict';
/**
 * freeBooks — transfer matching (2026-12-08).
 *
 * A payment from the bank (1930) to the tax account (1630) is on both
 * statements. Once it is booked from one side, the other statement's line
 * is matched to that entry instead of being proposed again:
 *   - a posted entry with the same amount on the account, same side, within
 *     a few days, not yet confirmed by a statement → 'already_booked', the
 *     entry is cleared on that account, the line remembered;
 *   - the same line again → duplicate; a second, separate payment of the
 *     same amount isn't matched to the already-claimed entry;
 *   - two equally close candidates → no guess;
 *   - a pending proposal from the other account's statement →
 *     'already_proposed'; approving it clears it on both accounts.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'TRM';
const OWNER = 'owner@trm';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'TRM Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const transfer = async (date, amount, text) => {
  const p = await call('journal.post', { lines: [
    { date, account_code: '1630', debit: amount, credit: 0, description: text },
    { date, account_code: '1930', debit: 0, credit: amount, description: text },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  return p.body.data.batchId;
};
const match = async (account, date, amount, description) => {
  const r = await call('bank.match', { bankAccount: account, line: { date, amount, description } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};
const cleared = async (batchId) => (await sql(baseUrl, srv.adminToken,
  `SELECT account_code FROM reconciliations WHERE company_id = '${CO}' AND batch_id = '${batchId}' ORDER BY 1`)).map((r) => r.account_code);

test('a line already booked from the other side is matched, not proposed again', async () => {
  const batch = await transfer(TD.day20, 500, 'TRM pay tax account');

  const m = await match('1630', TD.day21, 500, 'Inbetalning bokförd');
  assert.equal(m.reason, 'already_booked', JSON.stringify(m));
  assert.equal(m.existing_batch_id, batch);
  assert.deepEqual(await cleared(batch), ['1630'], 'confirmed on the tax account');

  const again = await match('1630', TD.day21, 500, 'Inbetalning bokförd');
  assert.equal(again.reason, 'duplicate', 'the same line again');

  const second = await match('1630', TD.day22, 500, 'Inbetalning bokförd (another)');
  assert.notEqual(second.reason, 'already_booked', 'a separate payment is not matched to the claimed entry');

  // The bank statement's side of the same transfer: −500 on 1930.
  const bankSide = await match('1930', TD.day20, -500, 'SKATTEVERKET');
  assert.equal(bankSide.reason, 'already_booked', JSON.stringify(bankSide));
  assert.deepEqual(await cleared(batch), ['1630', '1930']);
});

test('two equally close candidates: no guess', async () => {
  await transfer(TD.day21, 777, 'TRM a');
  await transfer(TD.day21, 777, 'TRM b');
  const m = await match('1630', TD.day21, 777, 'Inbetalning');
  assert.notEqual(m.reason, 'already_booked', JSON.stringify(m));
});

test('a pending proposal from the other statement is linked; approving it clears both accounts', async () => {
  const prop = await call('journal.propose', { description: 'SKATTEVERKET', source_transaction_id: 'trm-bank-1',
    _match_meta: { statement_account: '1930', tier: 1 },
    lines: [
      { date: TD.day22, account_code: '1630', debit: 300, credit: 0, description: 'SKATTEVERKET' },
      { date: TD.day22, account_code: '1930', debit: 0, credit: 300, description: 'SKATTEVERKET' },
    ] });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const proposalId = prop.body.data.proposal_id || prop.body.data.proposalId;

  const m = await match('1630', TD.day23, 300, 'Inbetalning bokförd');
  assert.equal(m.reason, 'already_proposed', JSON.stringify(m));
  assert.equal(m.existing_proposal_id, proposalId);

  const a = await call('journal.approve', { proposalId });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const batch = await sql(baseUrl, srv.adminToken, `SELECT batch_id FROM journal_proposals WHERE company_id = '${CO}' AND proposal_id = '${proposalId}'`);
  assert.deepEqual(await cleared(batch[0].batch_id), ['1630', '1930']);
});
