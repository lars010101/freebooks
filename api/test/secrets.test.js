'use strict';
/**
 * freeBooks — API keys encrypted at rest (#340).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, seedCompany } = require('../test-utils/helpers');

let srv, base;
const CO = 'SEC';
const KEY = 'sk-test-0123456789abcdef';
before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  base = srv.baseUrl;
  await seedCompany(base, CO);
  await sql(base, srv.adminToken, `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('owner@sec', '${CO}', 'owner', now(), 'test')`);
});
after(async () => { await srv.cleanup(); });

test('an API key is stored encrypted, never returned, and still used', async () => {
  let r = await api(base, 'ai.attr.save', { companyId: CO, userEmail: 'owner@sec', key: 'llm_api_key', value: KEY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = await sql(base, srv.adminToken, `SELECT value FROM settings WHERE company_id = '${CO}' AND key = 'llm_api_key'`);
  const stored = Object.values(rows[0])[0];
  assert.match(stored, /^enc:v1:/, 'encrypted in the database');
  assert.ok(!stored.includes(KEY));

  // No action hands the key back.
  for (const a of ['ai.attr.list', 'settings.get']) {
    r = await api(base, a, { companyId: CO, userEmail: 'owner@sec' });
    assert.ok(!JSON.stringify(r.body).includes(KEY), a + ' does not return the key');
  }
  r = await api(base, 'ai.attr.list', { companyId: CO, userEmail: 'owner@sec' });
  assert.match(JSON.stringify(r.body), /cdef/, 'the last four show, so the owner can tell which key it is');
  // #341: nor does the action audit trail keep it.
  const audit = await sql(base, srv.adminToken, `SELECT new_value FROM audit_log WHERE company_id = '${CO}' AND record_id = 'ai.attr.save'`);
  assert.ok(audit.length > 0);
  assert.ok(audit.every((x) => !JSON.stringify(x).includes(KEY)), 'the audit trail has no key');
  assert.match(JSON.stringify(audit), /\[redacted\]/);
});

test('encrypt / decrypt round trip; a wrong key gives nothing back', () => {
  process.env.FREEBOOKS_SECRET_KEY = 'unit key one';
  delete require.cache[require.resolve('../src/secrets')];
  const s1 = require('../src/secrets');
  const e = s1.encrypt(KEY);
  assert.notEqual(e, s1.encrypt(KEY), 'a new IV each time');
  assert.equal(s1.decrypt(e), KEY);
  assert.equal(s1.forStore('llm_model', 'gpt'), 'gpt', 'other settings stay plain');
  process.env.FREEBOOKS_SECRET_KEY = 'another key';
  delete require.cache[require.resolve('../src/secrets')];
  assert.equal(require('../src/secrets').decrypt(e), '', 'unreadable without the key');
  delete process.env.FREEBOOKS_SECRET_KEY;
});
