'use strict';
/**
 * Restoring when something is damaged (2026-12-25): one bad spot deep inside a
 * backup refuses it before the books are touched; books that can't be read any
 * more don't stop a good backup from being restored, and their file is kept.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();
const CO = 'DMG';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-damaged-'));
const live = path.join(dir, 'freebooks.duckdb');
const backups = path.join(dir, 'backups');
const GOOD = 'freebooks-20260101-030000.duckdb', BAD = 'freebooks-20260102-030000.duckdb';
let srv;
const call = (action, body) => api(srv.baseUrl, action, { companyId: CO, ...body });
const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
// Reads every value of the table the damage is in.
const readable = () => db(`SELECT count(DISTINCT v)::INT AS n FROM filler`).then((r) => r[0].n === 3000, () => false);

before(async () => {
  fs.mkdirSync(backups);
  const first = await startTestServer({ env: { FREEBOOKS_DB_PATH: live } });
  const c = await api(first.baseUrl, 'setup.add_company', { company: { company_id: CO, company_name: 'Exempelbolaget AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const gone = new Promise((r) => first.child.once('exit', r));
  await first.cleanup(); await gone;

  // A table stored as plain text, so a spot in the middle of it can be found.
  const inst = await DuckDBInstance.create(live); const conn = await inst.connect();
  await conn.run(`PRAGMA force_compression='uncompressed'`);
  await conn.run(`CREATE TABLE filler AS SELECT i, 'SPOT-' || i || '-' || repeat(md5(i::VARCHAR), 20) AS v FROM range(3000) t(i)`);
  await conn.run('CHECKPOINT'); conn.closeSync(); inst.closeSync();
  fs.copyFileSync(live, path.join(backups, GOOD));
  const bytes = fs.readFileSync(live);
  const at = bytes.indexOf('SPOT-1500-');
  assert.ok(at > 0, 'the spot was found');
  bytes.fill(7, at, at + 64);
  fs.writeFileSync(path.join(backups, BAD), bytes);
  srv = await startTestServer({ env: { FREEBOOKS_DB_PATH: live, FREEBOOKS_BACKUP_DIR: backups } });
});
after(async () => { if (srv) await srv.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a backup damaged in one spot is refused, and the books stay as they are', async () => {
  const r = await call('system.restore', { name: BAD, confirm: BAD });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /That backup can't be used/);
  assert.equal(await readable(), true);
  assert.deepEqual(fs.readdirSync(backups).filter((f) => f.startsWith('.restore') || f.endsWith('.partial')), [], 'nothing left behind');
});

test('damaged books: a good backup is still restored, and the damaged file is kept', async () => {
  const gone = new Promise((r) => srv.child.once('exit', r));
  await srv.cleanup(); await gone;
  fs.copyFileSync(path.join(backups, BAD), live); fs.rmSync(live + '.wal', { force: true });
  srv = await startTestServer({ env: { FREEBOOKS_DB_PATH: live, FREEBOOKS_BACKUP_DIR: backups } });
  assert.equal(await readable(), false, 'the books are damaged');
  const r = await call('system.restore', { name: GOOD, confirm: GOOD });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.equal(d.safety, null);
  assert.ok(d.setAside.startsWith(live + '.before-restore-') && fs.existsSync(d.setAside), 'the damaged file is kept');
  assert.equal(await readable(), true);
  assert.equal((await call('partner.upsert', { partner: { name: 'Efter AB', is_vendor: true } })).status, 200, 'and the server goes on');

  const again = (await call('system.restore', { name: GOOD, confirm: GOOD })).body.data;
  assert.ok(again.safety && again.setAside === null, 'healthy books are backed up as usual');
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.before-restore-') && !f.endsWith('.wal')).length, 1);
});
