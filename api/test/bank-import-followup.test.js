'use strict';
/**
 * After the import (2026-12-25): a bill paid short or with the bank's fee on
 * top, the bank's own balance under Reconciliation, lines that fail twice, and
 * an agent that is on but has nobody to work as.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();
let srv;
const mk = (CO) => {
  const raw = (action, body = {}) => api(srv.baseUrl, action, { companyId: CO, ...body });
  const call = async (action, body = {}) => { const r = await raw(action, body); assert.equal(r.status, 200, action + ': ' + JSON.stringify(r.body)); return r.body.data; };
  const bill = async (partner, ref, amount) => (await call('bill.create', { bill: { partner_name: partner, vendor_ref: ref, date: TD.day20, due_date: TD.day25, currency: 'SEK', ap_account: '2440',
    lines: [{ description: 'Varor', expense_account: '4010', amount }] } })).billId;
  return { CO, raw, call, bill,
    company: async (extra = {}) => {
      await call('setup.add_company', { company: { company_id: CO, company_name: 'Exempelbolaget AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true, ...extra } });
      await call('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
    },
    match: (description, amount) => call('bank.match', { line: { date: TD.day21, description, amount } }),
    approve: async (m) => {
      const { proposalId } = await call('journal.propose', { userEmail: 'agent@x', lines: m.lines, _match_meta: { statement_account: '1930', evidence: m.evidence, settlement: m.settlement } });
      return { proposalId, res: await raw('journal.approve', { proposalId }) };
    },
    state: async (ref) => (await db(`SELECT status, amount_paid FROM bills WHERE company_id = '${CO}' AND vendor_ref = '${ref}'`))[0],
    agent: () => db(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent@x', '${CO}', 'agent', now(), 'test')`) };
};
const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
const sides = (m) => m.lines.map((l) => `${l.account_code} ${l.debit}/${l.credit}`);
before(async () => { srv = await startTestServer({ withAdminToken: true }); });
after(async () => { await srv.cleanup(); });

test('Discount received: in the Swedish chart; an older chart is told which account to add, and Full then works', async () => {
  const c = mk('FOLA'); await c.company(); await c.agent();
  await c.bill('Zeta Tryck AB', 'Z-9', 2500);
  const m = await c.match('ZETA TRYCK Z-9', '-2475,00');
  assert.deepEqual(sides(m), ['2440 2500/0', '4731 0/25', '1930 0/2475']);
  assert.equal((await c.approve(m)).res.status, 200);
  assert.equal((await c.state('Z-9')).status, 'paid');

  await db(`UPDATE accounts SET default_role = NULL WHERE company_id = 'FOLA' AND account_code = '4731'`);
  await c.bill('Zeta Tryck AB', 'Z-10', 2500);
  assert.equal((await c.match('ZETA TRYCK Z-10', -2475)).settlement.blocked, false, 'the account is there, only its Default is not set');

  await db(`UPDATE accounts SET is_active = false WHERE company_id = 'FOLA' AND account_code = '4731'`);
  const blocked = await c.match('ZETA TRYCK Z-10', -2475);
  assert.match(blocked.settlement.blockedReason, /Add 4731 Erhållna kassarabatter/);
  const { proposalId, res } = await c.approve(blocked);
  assert.equal(res.status, 400);
  const billId = blocked.settlement.billId;
  const toggle = async () => (await c.call('bank.match.toggleSettlement', { proposalId, billId })).mode;
  await db(`UPDATE accounts SET is_active = true WHERE company_id = 'FOLA' AND account_code = '4731'`);
  assert.equal(await toggle(), 'full', 'unblocked, not switched to partial');
  assert.equal(await toggle(), 'partial');
  assert.equal(await toggle(), 'full');
  await c.call('journal.approve', { proposalId });
  assert.equal((await c.state('Z-10')).status, 'paid');
});

test('paid with the bank’s fee on top: the bill in full, the rest to bank charges; only when the text names it', async () => {
  const c = mk('FOLB'); await c.company(); await c.agent();
  await c.bill('Alfa Kontor AB', 'A-1', 1000);
  await c.bill('Alfa Kontor AB', 'A-9', 9000);
  assert.equal((await c.match('BG 1234', -1050)).matched, false);
  assert.notEqual((await c.match('ALFA KONTOR A-1 X', -1051)).evidence?.[0]?.discrepancy_type, 'bank_fee_added', 'more than 50 is no fee');
  const m = await c.match('ALFA KONTOR', '-1 050,00');
  assert.deepEqual(sides(m), ['2440 1000/0', '6570 50/0', '1930 0/1050'], 'not a part payment of the bigger bill');
  assert.equal(m.settlement, null);
  assert.equal((await c.approve(m)).res.status, 200);
  const s = await c.state('A-1');
  assert.deepEqual([s.status, Number(s.amount_paid)], ['paid', 1000]);
});

test('the fee on top with the cash method: the cost, and the fee beside it', async () => {
  const c = mk('FOLC'); await c.company({ accounting_method: 'cash' }); await c.agent();
  await c.bill('Beta El AB', 'B-1', 1000);
  const m = await c.match('BETA EL B-1', -1030);
  assert.deepEqual(sides(m), ['4010 1000/0', '6570 30/0', '1930 0/1030']);
  assert.equal((await c.approve(m)).res.status, 200);
  const s = await c.state('B-1');
  assert.deepEqual([s.status, Number(s.amount_paid)], ['paid', 1000]);
});

test('the bank’s balance is kept per account and day', async () => {
  const c = mk('FOLA');
  const said = async (dateTo) => (await c.call('bank.reconcile.list', { accountCode: '1930', dateFrom: TD.startDate, dateTo })).statementBalance;
  assert.equal(await said(TD.endDate), null);
  await c.call('bank.reconcile.balance', { accountCode: '1930', date: TD.endDate, balance: '12\u00a0345,60' });
  assert.equal(await said(TD.endDate), 12345.6);
  await c.call('bank.reconcile.balance', { accountCode: '1930', date: TD.endDate, balance: '\u2212100,00' });
  assert.equal(await said(TD.endDate), -100, 'replaced, not added');
  assert.equal(await said(TD.day20), null);
  assert.equal((await c.raw('bank.reconcile.balance', { accountCode: '1930', date: TD.endDate, balance: 'abc' })).status, 400);
  assert.equal((await c.raw('bank.reconcile.balance', { accountCode: '9999', date: TD.endDate, balance: '1' })).status, 404);
  assert.equal(await said(TD.endDate), -100);
  await c.call('bank.reconcile.balance', { accountCode: '1930', date: TD.endDate, balance: '' });
  assert.equal(await said(TD.endDate), null);
});

test('Failed Input: a line failing again replaces its earlier report; equal lines in one file both stay', async () => {
  const c = mk('FOLA');
  const file = async (text) => (await c.call('attachment.upload', { entityType: 'bank_statement', entityId: crypto.randomUUID(), filename: 's.csv', contentType: 'text/csv', contentBase64: Buffer.from(text).toString('base64') })).attachment_id;
  const fail = (id, lines) => c.call('input_rejection.create', { userEmail: 'agent@x', statement_id: id, statement_date: TD.day21, rejected_lines: lines });
  const open = async () => (await c.call('inbox.list', { status: 'rejections' })).items.map((i) => i.rejected_lines.map((l) => l.raw || l.reason));
  const L = (n, raw) => ({ line: n, raw, reason: 'no_ai_service: x' });
  const a = await file('one'), a2 = await file('one'), b = await file('two');
  assert.ok(a && a2 && a !== a2, 'two uploads of one file');
  await fail(a, [L(1, 'ICA'), L(2, 'ICA'), L(3, 'SHELL')]);
  assert.deepEqual(await open(), [['ICA', 'ICA', 'SHELL']]);
  await fail(a2, [L(1, 'ICA'), L(2, 'ICA'), L(3, 'SHELL')]);
  assert.deepEqual(await open(), [['ICA', 'ICA', 'SHELL']], 'the same file: once');
  await fail(b, [L(1, 'SHELL'), L(2, 'COOP')]);
  assert.deepEqual(await open(), [['SHELL', 'COOP'], ['ICA', 'ICA']], 'an overlapping file takes over the line they share');
  const whole = [{ reason: 'no_lines_found: x', raw: '{}' }];
  await fail(a, whole); await fail(b, whole);
  assert.equal((await open()).length, 4, 'two different files refused as a whole stay two');
  await fail(a2, whole);
  assert.equal((await open()).length, 4, 'the same file refused again does not');
});

test('without an AI service the reason says so', async () => {
  const loop = require('../src/agent-loop');
  let sent = null;
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'text/csv', filename: 'a.csv', text: `Datum;Beskrivning;Belopp\n${TD.day21};ICA;-10,00\n` }),
    dispatchAction: async (action, params) => { if (action === 'input_rejection.create') sent = params; return action === 'bank.match' ? { matched: false } : []; },
  });
  try { await loop.processBankStatement({ entity_id: 'x', payload: JSON.stringify({ statementAccount: '1930' }) }, 'NOCO', 'agent@x', {}); }
  finally { loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null }); }
  assert.match(sent.rejected_lines[0].reason, /^no_ai_service: /);
});

test('agent.status tells an agent that is off, one without a user, and a choice not made', async () => {
  const c = mk('FOLD'); await c.company();
  const status = async () => { const s = await c.call('agent.status'); return [s.enabled, s.account]; };
  assert.deepEqual(await status(), [false, 'ok']);
  await c.call('ai.attr.save', { key: 'agent_enabled', value: true });
  assert.deepEqual(await status(), [true, 'none']);
  await c.agent();
  assert.deepEqual(await status(), [true, 'ok']);
  await db(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent2@x', 'FOLD', 'agent', now(), 'test')`);
  assert.deepEqual(await status(), [true, 'choose']);
});
