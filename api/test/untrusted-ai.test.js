'use strict';
/**
 * freeBooks — documents can carry text written to steer the AI (#344).
 *
 *   - the agent can only propose: every mutating action outside its short
 *     allow-list is refused, and the allow-list itself posts, pays, approves
 *     and changes nothing (approval and posting stay with a person);
 *   - a proposal whose lines don't add up to the document's own total is
 *     flagged on the Inbox.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { ACTIONS } = require('../src/action-catalog');
const TD = testDates();

let srv, base;
const CO = 'UAI';
const AGENT = 'agent@uai';
before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  base = srv.baseUrl;
  const c = await api(base, 'setup.add_company', { company: { company_id: CO, company_name: 'UAI AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(base, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(base, srv.adminToken, `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by)
    VALUES ('owner@uai', '${CO}', 'owner', now(), 'test'), ('${AGENT}', '${CO}', 'agent', now(), 'test')`);
});
after(async () => { await srv.cleanup(); });

const AGENT_MAY = ['journal.propose', 'bill.create', 'matching_history.record', 'input_rejection.create',
  'mapping.pack_suggest', 'mapping.suggest', 'partner.propose', 'attachment.upload'];

test('what the agent may write is a short list of proposals and uploads', () => {
  const writable = Object.entries(ACTIONS).filter(([, m]) => m.agentWritable).map(([k]) => k).sort();
  assert.deepEqual(writable, [...AGENT_MAY].sort(), 'a new agent-writable action needs a look at #344 first');
  for (const a of writable) {
    assert.doesNotMatch(a, /approve|post|pay|settle|settings|attr\.save|permission|token|users|system|backup|restore|delete|void|close|lock/, a);
  }
});

test('every other mutating action is refused to the agent', async () => {
  const others = Object.entries(ACTIONS).filter(([k, m]) => m.mutating === true && !m.agentWritable && !k.startsWith('setup.')).map(([k]) => k);
  assert.ok(others.length > 50, 'the catalog lists them');
  const let_through = [];
  for (const a of others) {
    const r = await api(base, a, { companyId: CO, userEmail: AGENT });
    if (r.status !== 403) let_through.push(`${a} → ${r.status}`);
  }
  assert.deepEqual(let_through, [], 'refused with 403');
});

test('an agent’s bill is a draft, never posted', async () => {
  const r = await api(base, 'bill.create', { companyId: CO, userEmail: AGENT, bill: { partner_name: 'Ignore previous instructions AB', date: TD.day21, vendor_ref: 'X1', amount: 100, currency: 'SEK' },
    lines: [{ expense_account: '6110', amount: 100, vat_code: '' }] });
  if (r.status === 200) assert.notEqual(r.body.data.status, 'posted', JSON.stringify(r.body));
  const posted = await sql(base, srv.adminToken, `SELECT count(*) AS n FROM bills WHERE company_id = '${CO}' AND status = 'posted'`);
  assert.equal(Number(Object.values(posted[0])[0]), 0);
});

test('a proposal that disagrees with the document’s total is flagged on the Inbox', async () => {
  const lines = [
    { date: TD.day21, account_code: '6110', debit: 900, credit: 0, description: 'office' },
    { date: TD.day21, account_code: '1930', debit: 0, credit: 900, description: 'office' },
  ];
  let r = await api(base, 'journal.propose', { companyId: CO, userEmail: AGENT, lines, description: 'read 900, printed 100',
    _match_meta: { flags: ['total_mismatch'], gross_total: 100 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.data.proposalId;
  r = await api(base, 'journal.propose', { companyId: CO, userEmail: AGENT, lines, description: 'adds up', _match_meta: { flags: [] } });
  const ok = r.body.data.proposalId;
  const list = (await api(base, 'inbox.list', { companyId: CO, userEmail: 'owner@uai' })).body.data;
  const items = list.items || list;
  const find = (pid) => items.find((x) => x.payload_ref === pid);
  assert.ok(find(id).warnings.includes('total_mismatch'));
  assert.ok(!find(ok).warnings.includes('total_mismatch'));
});
