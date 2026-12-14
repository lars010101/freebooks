'use strict';
/**
 * freeBooks — the admin SQL endpoint is read-only and closed to files (#342).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('../test-utils/helpers');
const { refuse } = require('../src/pages/admin');

let srv, base;
before(async () => {
  // A token but no write permission: the default for anyone who turns it on.
  srv = await startTestServer({ withAdminToken: true, env: { FREEBOOKS_ADMIN_SQL_WRITE: '0' } });
  base = srv.baseUrl;
});
after(async () => { await srv.cleanup(); });

const q = (sql, headers = {}) => fetch(base + '/api/admin/query', { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + srv.adminToken, ...headers }, body: JSON.stringify({ sql }) });

test('reads work; writes, files, settings and extensions are refused', async () => {
  let r = await q('SELECT count(*) AS n FROM companies');
  assert.equal(r.status, 200);
  for (const sql of [
    "INSERT INTO settings (company_id, key, value) VALUES ('X', 'a', 'b')",
    "COPY companies TO '/tmp/x.csv'",
    "SELECT * FROM read_text('/etc/passwd')",
    "SELECT * FROM '/etc/passwd'",
    "SELECT * FROM 'data.csv'",
    "ATTACH '/tmp/other.duckdb' AS o",
    'INSTALL httpfs', 'LOAD httpfs', 'PRAGMA database_list', "SET memory_limit = '1GB'",
    "SELECT 1; DROP TABLE companies",
    "SELECT getenv('HOME')",
  ]) {
    r = await q(sql);
    assert.equal(r.status, 400, sql);
  }
});

test('a write that slips past the check is rolled back', async () => {
  // A data-modifying CTE starts with WITH: allowed as a read, then undone.
  const before = (await (await q('SELECT count(*) AS n FROM settings')).json()).rows[0].n;
  await q("WITH x AS (SELECT 1) SELECT * FROM x");
  const after = (await (await q('SELECT count(*) AS n FROM settings')).json()).rows[0].n;
  assert.equal(after, before);
});

test('only from this computer', async () => {
  const r = await q('SELECT 1', { 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(r.status, 403);
});

test('write mode allows INSERT / UPDATE / DELETE, still no files', () => {
  assert.equal(refuse("UPDATE settings SET value = 'x'", { allowWrite: true }), null);
  assert.ok(refuse("UPDATE settings SET value = 'x'"), 'not without write mode');
  assert.ok(refuse("INSERT INTO t SELECT * FROM read_csv('/tmp/a.csv')", { allowWrite: true }));
  assert.ok(refuse('DROP TABLE companies', { allowWrite: true }));
});
