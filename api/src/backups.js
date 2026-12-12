'use strict';
/**
 * freeBooks — automatic daily backups of the database (#331, 2026-12-11).
 *
 * Once a day (checked hourly, and at start) the whole database is copied to
 * the backups folder with DuckDB's COPY FROM DATABASE on a dedicated
 * connection: one consistent snapshot even while the app keeps writing
 * (copying the file itself could catch a half-written page). The copy is
 * written under a temporary name and renamed when complete, so a crash never
 * leaves a truncated "backup". The newest FREEBOOKS_BACKUP_KEEP (default 14)
 * are kept; older ones are deleted. The backups taken before each schema
 * upgrade (freebooks.duckdb.bak-*) are separate and never pruned here.
 *
 * Settings → System shows where they are, the latest, and "Back up now".
 * A failed backup raises a bell notification for every company.
 *
 * How often (off / daily / weekly) and how many are kept are set in
 * Settings → System and stored for the whole install in
 * backup-settings.json next to the database (not in the database, so a
 * restore doesn't change them). The environment wins when set:
 *
 *   FREEBOOKS_BACKUP_DIR    folder (default: backups/ next to the database)
 *   FREEBOOKS_BACKUP_KEEP   how many to keep (default 14)
 *   FREEBOOKS_BACKUPS=off   turn automatic backups off
 *
 * Restore (restoreBackup): checks the backup opens and holds freeBooks data,
 * backs up the current database first (so a restore can be undone), then
 * swaps the files under the running server (db.replaceDatabase), which
 * migrates the older copy forward.
 *
 * Attachments (the files on disk) are not inside the database and are not
 * copied: the page says to include that folder in the computer's own backup.
 */
const fs = require('fs');
const path = require('path');
const { query, ensureDb, getInstance, replaceDatabase, DB_PATH } = require('./db');

const SCAN_MS = parseInt(process.env.FREEBOOKS_BACKUP_SCAN_MS || (60 * 60 * 1000), 10);
const NAME = /^freebooks-(\d{8})-(\d{6})\.duckdb$/;

let lastError = null;
let lastErrorAt = null;

const FREQUENCIES = ['off', 'daily', 'weekly'];
const KEEP_MAX = 365;
function configPath() { return path.join(path.dirname(DB_PATH), 'backup-settings.json'); }
function readConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {}; } catch (e) { return {}; }
}
function envFrequency() { return String(process.env.FREEBOOKS_BACKUPS || '').toLowerCase() === 'off' ? 'off' : null; }
function frequency() {
  if (envFrequency()) return envFrequency();
  const f = readConfig().frequency;
  return FREQUENCIES.includes(f) ? f : 'daily';
}
function enabled() { return frequency() !== 'off' && DB_PATH !== ':memory:'; }
function backupDir() { return process.env.FREEBOOKS_BACKUP_DIR || path.join(path.dirname(DB_PATH), 'backups'); }
function keepCount() {
  const n = parseInt(process.env.FREEBOOKS_BACKUP_KEEP || readConfig().keep || '14', 10);
  return n > 0 ? Math.min(n, KEEP_MAX) : 14;
}

/** Settings → System: how often and how many. Returns the new status. */
function setBackupSettings({ frequency: f, keep } = {}) {
  const cfg = readConfig();
  if (f !== undefined) {
    if (!FREQUENCIES.includes(f)) throw Object.assign(new Error(`frequency must be one of ${FREQUENCIES.join(', ')}`), { code: 'INVALID_INPUT' });
    cfg.frequency = f;
  }
  if (keep !== undefined) {
    const n = Number(keep);
    if (!Number.isInteger(n) || n < 1 || n > KEEP_MAX) throw Object.assign(new Error(`keep must be a whole number from 1 to ${KEEP_MAX}`), { code: 'INVALID_INPUT' });
    cfg.keep = n;
  }
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  return backupStatus();
}

function listBackups() {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse().map((f) => {
    const st = fs.statSync(path.join(dir, f));
    const m = NAME.exec(f);
    const at = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}Z`;
    return { name: f, path: path.join(dir, f), size: st.size, at };
  });
}

function sqlStr(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

async function backupNow() {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Names are per second; never overwrite one (a restore's safety backup
  // can follow "Back up now" within the same second).
  let name, target;
  for (;;) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '');
    name = `freebooks-${stamp}.duckdb`;
    target = path.join(dir, name);
    if (!fs.existsSync(target)) break;
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5));
  }
  const tmp = target + '.partial';
  try { fs.unlinkSync(tmp); } catch (e) { /* none */ }

  await ensureDb();
  const conn = await getInstance().connect();
  try {
    const cur = (await conn.runAndReadAll('SELECT current_database() AS d')).getRowObjects()[0].d;
    await conn.run(`ATTACH ${sqlStr(tmp)} AS fb_backup`);
    try { await conn.run(`COPY FROM DATABASE "${String(cur).replace(/"/g, '""')}" TO fb_backup`); }
    finally { await conn.run('DETACH fb_backup'); }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* none */ }
    throw e;
  } finally {
    try { conn.closeSync(); } catch (e) { /* best effort */ }
  }
  try { fs.unlinkSync(tmp + '.wal'); } catch (e) { /* none */ }
  fs.renameSync(tmp, target);
  try { fs.chmodSync(target, 0o600); } catch (e) { /* not on every filesystem */ }

  const removed = [];
  for (const b of listBackups().slice(keepCount())) {
    try { fs.unlinkSync(b.path); removed.push(b.name); } catch (e) { /* keep going */ }
  }
  lastError = null; lastErrorAt = null;
  const st = fs.statSync(target);
  console.log(`[backup] ${target} (${Math.round(st.size / 1024)} KB)${removed.length ? `, removed ${removed.length} old` : ''}`);
  return { name, path: target, size: st.size, removed };
}

async function notifyFailure(message) {
  try {
    const { raiseNotification } = require('./notifications');
    const cos = await query(`SELECT DISTINCT company_id FROM companies`);
    for (const c of cos) {
      await raiseNotification(c.company_id, 'backup', `The daily database backup failed: ${message}`, 'backup-failed',
        `/${encodeURIComponent(c.company_id)}/settings?tab=system`);
    }
  } catch (e) { /* the log has it */ }
}

/** Scheduler job (hourly): a backup when the latest is from before today
 *  (daily) or more than six days ago (weekly), UTC days. */
async function runDailyBackup() {
  if (!enabled()) return null;
  const latest = listBackups()[0];
  if (latest) {
    const days = Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) - Date.parse(latest.at.slice(0, 10))) / 86400000);
    if (days < (frequency() === 'weekly' ? 7 : 1)) return null;
  }
  try { return await backupNow(); }
  catch (e) {
    lastError = String((e && e.message) || e); lastErrorAt = new Date().toISOString();
    console.error(`[backup] failed: ${lastError}`);
    await notifyFailure(lastError);
    return null;
  }
}

/** Is this a freeBooks database we can open? Throws a plain message if not. */
async function verifyBackup(file) {
  const { DuckDBInstance } = require('@duckdb/node-api');
  let inst, conn;
  try {
    inst = await DuckDBInstance.create(file, { access_mode: 'READ_ONLY' });
    conn = await inst.connect();
    const t = (await conn.runAndReadAll(`SELECT count(*) AS n FROM information_schema.tables WHERE table_name IN ('companies', 'journal_entries', 'settings')`)).getRowObjects();
    if (Number(t[0].n) < 3) throw new Error('it does not hold freeBooks data');
    const c = (await conn.runAndReadAll('SELECT count(DISTINCT company_id) AS n FROM companies')).getRowObjects();
    return { companies: Number(c[0].n) };
  } catch (e) {
    throw Object.assign(new Error(`That backup can't be used: ${(e && e.message) || e}`), { code: 'INVALID_INPUT' });
  } finally {
    try { conn && conn.closeSync(); } catch (e) { /* */ }
    try { inst && inst.closeSync(); } catch (e) { /* */ }
  }
}

let restoring = false;
/** Put a backup (by its file name, from the backups folder) in place of the
 *  running database. The current state is backed up first. */
async function restoreBackup(name) {
  if (!NAME.test(String(name || ''))) throw Object.assign(new Error('Unknown backup'), { code: 'INVALID_INPUT' });
  const src = path.join(backupDir(), name);
  if (!fs.existsSync(src)) throw Object.assign(new Error('That backup no longer exists'), { code: 'NOT_FOUND' });
  if (restoring) throw Object.assign(new Error('A restore is already running'), { code: 'CONFLICT' });
  restoring = true;
  const work = path.join(backupDir(), `.restore-${process.pid}-${Date.now()}.duckdb`);
  try {
    // Work from a copy: the backup taken next may prune the chosen file.
    fs.copyFileSync(src, work);
    const info = await verifyBackup(work);
    const safety = await backupNow();
    await replaceDatabase(work);
    console.log(`[backup] restored ${name} (the state before it is ${safety.name})`);
    return { restored: name, safety: safety.name, companies: info.companies };
  } finally {
    restoring = false;
    try { fs.unlinkSync(work); } catch (e) { /* */ }
    try { fs.unlinkSync(work + '.wal'); } catch (e) { /* */ }
  }
}

function backupStatus() {
  const list = DB_PATH !== ':memory:' ? listBackups() : [];
  return {
    enabled: enabled(), frequency: frequency(), frequencyFromEnv: !!envFrequency(), keepFromEnv: !!process.env.FREEBOOKS_BACKUP_KEEP,
    dir: backupDir(), keep: keepCount(), dbPath: DB_PATH,
    latest: list[0] || null, count: list.length, recent: list,
    lastError, lastErrorAt,
  };
}

module.exports = { runDailyBackup, backupNow, backupStatus, listBackups, setBackupSettings, restoreBackup, SCAN_MS };
