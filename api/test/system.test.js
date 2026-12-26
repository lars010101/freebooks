'use strict';
/**
 * freeBooks — Settings → System: daily backups and the update notice (#331).
 *
 *   - "Back up now" writes a complete, openable copy of the database to the
 *     backups folder; only the newest FREEBOOKS_BACKUP_KEEP are kept;
 *   - the update check reads a (fake) GitHub feed: newest vX.Y.Z tag, its
 *     release notes; a newer version raises one bell notification per
 *     company, once per version;
 *   - newer() compares versions.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DuckDBInstance } = require('@duckdb/node-api');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { newer } = require('../src/update-check');
const { lastDue } = require('../src/backups');
const TD = testDates();

let srv;
let baseUrl;
let fake;
const CO = 'SYS';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-backups-'));

before(async () => {
  fake = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/repos/x/fb/tags')) return res.end(JSON.stringify([{ name: 'v0.1.0' }, { name: 'v9.2.0' }, { name: 'nightly' }, { name: 'v9.10.1' }]));
    if (req.url === '/repos/x/fb/releases/tags/v9.10.1') return res.end(JSON.stringify({ body: '- New: things', html_url: 'https://example.invalid/r/9.10.1' }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  srv = await startTestServer({ withAdminToken: true, env: {
    FREEBOOKS_BACKUPS: 'on', FREEBOOKS_BACKUP_DIR: dir, FREEBOOKS_BACKUP_KEEP: '2',
    FREEBOOKS_UPDATE_CHECK: 'on', FREEBOOKS_UPDATE_API: `http://127.0.0.1:${fake.address().port}`, FREEBOOKS_UPDATE_REPO: 'x/fb',
    FREEBOOKS_UPDATE_SCAN_MS: '1000', // the scheduler's job repeats quickly here
  } });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'Sys AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
});
after(async () => { await srv.cleanup(); fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, ...body });

test('Back up now writes a complete copy; only the newest are kept', async () => {
  const names = [];
  for (let i = 0; i < 3; i++) {
    const r = await call('system.backup_now', {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    names.push(r.body.data.backup.name);
    if (i < 2) await new Promise((res) => setTimeout(res, 1100)); // names are per second
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.duckdb')).sort();
  assert.deepEqual(files, names.slice(1).sort(), 'the oldest was removed (keep 2)');
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.partial')).length, 0, 'no leftovers');

  const db = await DuckDBInstance.create(path.join(dir, names[2]), { access_mode: 'READ_ONLY' });
  const c = await db.connect();
  const rows = (await c.runAndReadAll(`SELECT company_name FROM companies WHERE company_id = '${CO}'`)).getRowObjects();
  assert.equal(rows[0].company_name, 'Sys AB', 'the backup opens and holds the data');
  c.closeSync();

  const st = (await call('system.status', {})).body.data;
  assert.equal(st.backups.dir, dir);
  assert.equal(st.backups.count, 2);
  assert.equal(st.backups.latest.name, names[2]);
  assert.ok(st.attachmentsRoot);
});

test('the update check finds the newest version and tells each company once', async () => {
  const u = (await call('system.update_check', {})).body.data.update;
  assert.equal(u.latest, '9.10.1', 'semver order, not text order; non-version tags ignored');
  assert.equal(u.available, true);
  assert.equal(u.notes, '- New: things');
  assert.equal(u.url, 'https://example.invalid/r/9.10.1');

  // The server's scheduled job notifies: one bell notice per company per
  // version, not a new one on each run.
  const count = async () => Number((await sql(baseUrl, srv.adminToken,
    `SELECT count(*) AS n FROM notifications WHERE company_id = '${CO}' AND kind = 'update' AND issue_key = 'update:9.10.1'`))[0].n);
  for (let i = 0; i < 50 && (await count()) === 0; i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(await count(), 1);
  await sql(baseUrl, srv.adminToken, `UPDATE notifications SET read_at = now() WHERE company_id = '${CO}' AND kind = 'update'`);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await count(), 1, 'not raised again after it was read');
});

test('the schedule is set from Settings; bad values are refused', async () => {
  let r = await call('system.backup_settings', { frequency: 'weekly', keep: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.backups.frequency, 'weekly');
  assert.equal(r.body.data.backups.keep, 2, 'FREEBOOKS_BACKUP_KEEP in the environment wins');
  assert.equal(r.body.data.backups.keepFromEnv, true);
  r = await call('system.backup_settings', { frequency: 'hourly' });
  assert.equal(r.status, 400);
  r = await call('system.backup_settings', { keep: 0 });
  assert.equal(r.status, 400);
  await call('system.backup_settings', { frequency: 'daily' });
});

test('restore puts a backup back, keeps the state before it, and the server goes on', async () => {
  const b = (await call('system.backup_now', {})).body.data.backup;
  const c2 = await api(baseUrl, 'setup.add_company', {
    company: { company_id: 'SYS2', company_name: 'Later AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));

  let r = await call('system.restore', { name: b.name, confirm: 'nope' });
  assert.equal(r.status, 400, 'confirm must repeat the name');
  r = await call('system.restore', { name: '../freebooks.duckdb', confirm: '../freebooks.duckdb' });
  assert.equal(r.status, 400, 'only files from the backups folder');

  // Requests sent during the swap wait and then succeed.
  const during = Promise.all([1, 2, 3].map(() => sql(baseUrl, srv.adminToken, `SELECT count(*) AS n FROM companies`)));
  r = await call('system.restore', { name: b.name, confirm: b.name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await during;
  assert.ok(r.body.data.safety && r.body.data.safety !== b.name);

  const rows = await sql(baseUrl, srv.adminToken, `SELECT company_id FROM companies WHERE company_id IN ('${CO}', 'SYS2')`);
  assert.deepEqual(rows.map((x) => x.company_id).sort(), [CO], 'the later company is gone');
  assert.equal((await call('system.status', {})).status, 200, 'the server keeps working');
  assert.ok(fs.existsSync(path.join(dir, r.body.data.safety)), 'the state before the restore was kept');
});

test('documents are copied with each backup, put back on restore, and a backup downloads as a zip', async () => {
  const up = await call('attachment.upload', { entityType: 'document', entityId: 'sys-doc-1', filename: 'kvitto.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 kvitto 123').toString('base64') });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const sp = (await sql(baseUrl, srv.adminToken, `SELECT storage_path FROM attachments WHERE attachment_id = '${up.body.data.attachment_id}'`))[0].storage_path;
  const b = (await call('system.backup_now', {})).body.data.backup;
  assert.ok(b.documents >= 1);
  const mirrored = path.join(dir, 'attachments', sp);
  assert.ok(fs.existsSync(mirrored), 'the document was copied');
  assert.ok(fs.existsSync(path.join(dir, b.name + '.files.json')));

  // The document disappears from the app's folder; a restore puts it back.
  const root = (await call('system.status', {})).body.data.attachmentsRoot;
  fs.unlinkSync(path.join(root, sp));
  const r = await call('system.restore', { name: b.name, confirm: b.name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.documentsRestored, 1);
  assert.equal(fs.readFileSync(path.join(root, sp), 'utf8'), '%PDF-1.4 kvitto 123');

  // Download: a zip holding the database and the document.
  const res = await fetch(`${baseUrl}/api/system/backups/${b.name}/download`);
  assert.equal(res.status, 200);
  const zip = Buffer.from(await res.arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const s = zip.toString('latin1');
  assert.ok(s.includes('HOW-TO-RESTORE.txt'), 'the restore steps are in the zip');
  assert.equal((await fetch(`${baseUrl}/public/how-to-restore.txt`)).status, 200, 'and linked from Settings');
  assert.ok(s.includes('freebooks.duckdb') && s.includes('attachments/' + sp.split(path.sep).join('/')));
  assert.equal((await fetch(`${baseUrl}/api/system/backups/..%2Fx.duckdb/download`)).status, 400);
});

test('the backup folder can be moved; a bad folder is refused', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-backups2-'));
  try {
    let r = await call('system.backup_settings', { dir: 'relative/path' });
    assert.equal(r.status, 400);
    r = await call('system.backup_settings', { dir: other });
    // FREEBOOKS_BACKUP_DIR is set in this test server, so the env wins.
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.backups.dir, dir);
    assert.equal(r.body.data.backups.dirFromEnv, true);
    assert.equal(typeof r.body.data.backups.sameDisk, 'boolean');
  } finally { fs.rmSync(other, { recursive: true, force: true }); }
});

test('System settings are attribute rows, saved one at a time like the other tabs', async () => {
  const rows = (await call('system.attr.list', {})).body.data;
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.deepEqual(Object.keys(by), ['backup_frequency', 'backup_start', 'backup_time', 'backup_keep', 'backup_dir'], 'settings only');
  assert.equal(by.backup_keep.readonly, true, 'set by the environment here');
  let r = await call('system.attr.save', { key: 'backup_frequency', value: 'weekly' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('system.attr.list', {})).body.data.find((x) => x.key === 'backup_frequency').value, 'weekly');
  r = await call('system.attr.save', { key: 'backup_frequency', value: 'hourly' });
  assert.equal(r.status, 400);
  r = await call('system.attr.save', { key: 'documents', value: '9' });
  assert.equal(r.status, 400);
  await call('system.attr.save', { key: 'backup_frequency', value: 'daily' });

  // The test backups folder is on the same disk as the test database: one
  // bell notice per company, not repeated.
  const same = async () => Number((await sql(baseUrl, srv.adminToken,
    `SELECT count(*) AS n FROM notifications WHERE company_id = '${CO}' AND issue_key LIKE 'backup-same-disk:%'`))[0].n);
  for (let i = 0; i < 30 && (await same()) === 0; i++) await new Promise((res) => setTimeout(res, 200));
  assert.equal(await same(), 1);
});

test('the schedule: date, time and every day / week / month', async () => {
  const at = (y, m, d, h, mi) => new Date(y, m - 1, d, h, mi);
  const S = (frequency, startDate, time) => ({ frequency, startDate, time });
  // Daily at 03:00: before 03:00 the due one is yesterday's.
  assert.deepEqual(lastDue(at(2027, 3, 10, 2, 0), S('daily', null, '03:00')), at(2027, 3, 9, 3, 0));
  assert.deepEqual(lastDue(at(2027, 3, 10, 4, 0), S('daily', null, '03:00')), at(2027, 3, 10, 3, 0));
  assert.equal(lastDue(at(2027, 3, 10, 4, 0), S('daily', '2027-04-01', '03:00')), null, 'not started yet');
  // Weekly from Wed 2027-03-03 22:30.
  assert.deepEqual(lastDue(at(2027, 3, 16, 12, 0), S('weekly', '2027-03-03', '22:30')), at(2027, 3, 10, 22, 30));
  assert.deepEqual(lastDue(at(2027, 3, 17, 23, 0), S('weekly', '2027-03-03', '22:30')), at(2027, 3, 17, 22, 30));
  // Monthly from the 31st: the last day in shorter months.
  assert.deepEqual(lastDue(at(2027, 2, 28, 10, 0), S('monthly', '2027-01-31', '09:00')), at(2027, 2, 28, 9, 0));
  assert.deepEqual(lastDue(at(2027, 2, 27, 10, 0), S('monthly', '2027-01-31', '09:00')), at(2027, 1, 31, 9, 0));
  assert.equal(lastDue(at(2027, 1, 1, 0, 0), S('off', null, '03:00')), null);

  // Saved like the other settings; bad values refused.
  assert.equal((await call('system.attr.save', { key: 'backup_time', value: '22:30' })).status, 200);
  assert.equal((await call('system.attr.save', { key: 'backup_start', value: '2027-01-31' })).status, 200);
  assert.equal((await call('system.attr.save', { key: 'backup_frequency', value: 'monthly' })).status, 200);
  assert.equal((await call('system.attr.save', { key: 'backup_time', value: '25:00' })).status, 400);
  assert.equal((await call('system.attr.save', { key: 'backup_start', value: '31/01/2027' })).status, 400);
  const by = Object.fromEntries((await call('system.attr.list', {})).body.data.map((r) => [r.key, r]));
  assert.equal(by.backup_time.value, '22:30');
  assert.equal(by.backup_start.value, '2027-01-31');
  await call('system.attr.save', { key: 'backup_frequency', value: 'daily' });
  await call('system.attr.save', { key: 'backup_start', value: '' });
});

test('newer()', () => {
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('v1.0.0', '1.0.0'), false);
  assert.equal(newer('0.1.0', '0.2.0'), false);
  assert.equal(newer('nightly', '0.1.0'), false);
});
