'use strict';
/**
 * freeBooks — bank rules per statement account (#326, 2026-12-10).
 *
 *   - a rule for one statement account (the tax account 1630) doesn't fire on
 *     another account's statement (the bank 1930); a general rule fires on all;
 *   - for the same text, a rule for the statement's account beats a general one;
 *   - approving a rule suggestion keeps its account (statement_account);
 *   - conflict checks only compare rules that can meet the same lines;
 *   - mapping.pack_suggest offers the SE pack's tax-account rules as
 *     suggestions, with fallback accounts from the chart, and not twice.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'BRU';
const OWNER = 'owner@bru';
const AGENT = 'agent@bru';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'BRU Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test'), ('${AGENT}', '${CO}', 'agent', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const agent = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: AGENT, ...body });
const match = async (account, description, amount) => {
  const r = await call('bank.match', { bankAccount: account, line: { date: TD.day20, amount, description } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};
const offsetOf = (m, bank) => (m.lines || []).map((l) => l.account_code).find((a) => a !== bank);

test('a rule for one statement account stays on that account; a general rule applies to all', async () => {
  const r1 = await call('mapping.upsert', { mapping: { pattern: 'BRU TAXRATE', debit_account: '8314', statement_account: '1630', amount_sign: 'positive' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const onTax = await match('1630', 'BRU TAXRATE jan', 3);
  assert.equal(onTax.tier, 1, JSON.stringify(onTax));
  assert.equal(offsetOf(onTax, '1630'), '8314');
  const onBank = await match('1930', 'BRU TAXRATE jan', 3);
  assert.notEqual(onBank.tier, 1, 'the tax-account rule does not fire on the bank statement');

  const r2 = await call('mapping.upsert', { mapping: { pattern: 'BRU FEE', debit_account: '6570' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal((await match('1930', 'BRU FEE', -10)).tier, 1, 'general rule on the bank');
  assert.equal((await match('1630', 'BRU FEE', -10)).tier, 1, 'general rule on the tax account');

  assert.equal((await call('mapping.upsert', { mapping: { pattern: 'X', debit_account: '8314', statement_account: '9999' } })).status, 400, 'unknown statement account');
});

test('for the same text, the rule for the statement account wins over a general one', async () => {
  await call('mapping.upsert', { mapping: { pattern: 'BRU RANTA', debit_account: '8310' } });
  await call('mapping.upsert', { mapping: { pattern: 'BRU RANTA', debit_account: '8314', statement_account: '1630' } });
  assert.equal(offsetOf(await match('1630', 'BRU RANTA', 5), '1630'), '8314');
  assert.equal(offsetOf(await match('1930', 'BRU RANTA', 5), '1930'), '8310');
});

test('an approved suggestion keeps its account; conflicts are per account', async () => {
  const s = await agent('mapping.suggest', { bank_account: '1630', description_pattern: 'BRU KOSTRANTA', suggested_account: '8410', suggested_amount_sign: 'negative' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const a = await call('mapping.suggestion.approve', { suggestionId: s.body.data.suggestion_id });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const row = await sql(baseUrl, srv.adminToken, `SELECT statement_account FROM bank_mappings WHERE company_id = '${CO}' AND mapping_id = '${a.body.data.mapping_id}'`);
  assert.equal(row[0].statement_account, '1630');

  // The same text to another account on the BANK's statements isn't a contradiction.
  const other = await agent('mapping.suggest', { bank_account: '1930', description_pattern: 'BRU KOSTRANTA', suggested_account: '8420', suggested_amount_sign: 'negative' });
  assert.equal(other.status, 200, 'not blocked by the tax-account rule — ' + JSON.stringify(other.body));
});

test('the SE pack\'s tax-account rules are offered as suggestions, once', async () => {
  const r = await call('mapping.pack_suggest', { statementAccount: '1630' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.ok(d.offered >= 4, JSON.stringify(d));
  const by = Object.fromEntries(d.details.offered.map((o) => [o.pattern, o.account]));
  assert.equal(by['Intäktsränta'], '8314');
  assert.ok(['8423', '8410'].includes(by['Kostnadsränta']), 'first account the chart has: ' + by['Kostnadsränta']);
  assert.equal(by['Moms'], '2650');
  const sug = await sql(baseUrl, srv.adminToken,
    `SELECT count(*) AS n FROM mapping_suggestions WHERE company_id = '${CO}' AND bank_account = '1630' AND status = 'proposed'`);
  assert.ok(Number(sug[0].n) >= d.offered, 'in Inbox → New Rule');

  const again = await call('mapping.pack_suggest', { statementAccount: '1630' });
  assert.equal(again.body.data.offered, 0, 'not offered twice');
  const none = await call('mapping.pack_suggest', { statementAccount: '1930' });
  assert.equal(none.body.data.templates, 0, 'no templates for the bank account');
});
