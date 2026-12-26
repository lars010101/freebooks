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
 * Settings → Backups lists them (Download, Restore…).
 * A failed backup raises a bell notification for every company.
 *
 * How often (off / daily / weekly) and how many are kept are set in
 * Settings → Backups and stored for the whole install in
 * backup-settings.json next to the database (not in the database, so a
 * restore doesn't change them). The environment wins when set:
 *
 *   FREEBOOKS_BACKUP_DIR    folder (default: backups/ next to the database)
 *   FREEBOOKS_BACKUP_KEEP   how many to keep (default 14)
 *   FREEBOOKS_BACKUPS=off   turn automatic backups off
 *
 * Restore (restoreBackup): reads the whole backup into a new file (damage
 * anywhere refuses it), backs up the current database first (so a restore can
 * be undone; damaged books that can't be backed up are set aside as
 * <db>.before-restore-<stamp>), then
 * swaps the files under the running server (db.replaceDatabase), which
 * migrates the older copy forward.
 *
 * Documents (attachments) are files on disk, not in the database. Each
 * backup also copies the ones not yet copied into <backups>/attachments/
 * (same layout; stored files never change, so copying only new ones is
 * enough) and writes <backup>.files.json listing the documents that backup
 * refers to. A copied document is removed only when no kept backup lists it
 * and it is gone from the app. A backup counts only once its documents are
 * copied. Restore copies back any listed document missing on disk.
 *
 * The folder can be chosen in Settings → Backups (a synced or external drive
 * survives a disk failure; freeBooks itself still sends nothing anywhere).
 * Each backup can be downloaded as one zip (database + its documents).
 */
const { te } = require('./i18n');   // #333: messages in the reader's language
const fs = require('fs');
const path = require('path');
const { query, ensureDb, getInstance, replaceDatabase, DB_PATH } = require('./db');

const SCAN_MS = parseInt(process.env.FREEBOOKS_BACKUP_SCAN_MS || (60 * 1000), 10);   // checks the schedule each minute
const NAME = /^freebooks-(\d{8})-(\d{6})\.duckdb$/;

let lastError = null;
let lastErrorAt = null;

const FREQUENCIES = ['off', 'daily', 'weekly', 'monthly'];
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
// When: a start date and a time of day (the server's local time). Daily runs
// at that time every day; weekly on the start date's weekday; monthly on the
// start date's day of the month (the last day in shorter months).
function startDate() { const v = readConfig().startDate; return /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null; }
function timeOfDay() { const v = readConfig().time; return /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '') ? v : '03:00'; }
function localDate(ymd, hm) { const [y, m, d] = ymd.split('-').map(Number); const [h, mi] = hm.split(':').map(Number); return new Date(y, m - 1, d, h, mi); }
function ymdLocal(dt) { return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`; }

/** The latest scheduled moment at or before now (null: none yet). Pure:
 *  sched = { frequency, startDate|null, time }. */
function lastDue(now = new Date(), sched = { frequency: frequency(), startDate: startDate(), time: timeOfDay() }) {
  const f = sched.frequency;
  if (f === 'off') return null;
  const hm = sched.time;
  const sd = sched.startDate;
  const start = localDate(sd || ymdLocal(now), hm);
  if (f === 'daily' || !sd) {
    let occ = localDate(ymdLocal(now), hm);
    if (occ > now) occ.setDate(occ.getDate() - 1);
    return sd && occ < start ? null : occ;
  }
  if (now < start) return null;
  if (f === 'weekly') {
    const days = Math.floor((now - start) / 86400000);
    let occ = new Date(start); occ.setDate(start.getDate() + Math.floor(days / 7) * 7);
    if (occ > now) occ.setDate(occ.getDate() - 7);
    return occ;
  }
  const at = (k) => {                      // monthly: k months after the start
    const y = start.getFullYear(), m = start.getMonth() + k;
    const last = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(start.getDate(), last), start.getHours(), start.getMinutes());
  };
  let k = (now.getFullYear() - start.getFullYear()) * 12 + (now.getMonth() - start.getMonth());
  if (at(k) > now) k--;
  return at(k);
}

function enabled() { return frequency() !== 'off' && DB_PATH !== ':memory:'; }
function defaultDir() { return path.join(path.dirname(DB_PATH), 'backups'); }
function backupDir() { return process.env.FREEBOOKS_BACKUP_DIR || readConfig().dir || defaultDir(); }
function attachmentsRoot() { try { return require('./attachments').ATTACHMENTS_ROOT; } catch (e) { return null; } }
function mirrorDir() { return path.join(backupDir(), 'attachments'); }
function manifestPath(file) { return file + '.files.json'; }

/** Is the backups folder on the same disk as the database? (st_dev of the
 *  nearest existing folder; null when it can't be told) */
function sameDisk() {
  const dev = (p) => { let d = p; for (;;) { try { return fs.statSync(d).dev; } catch (e) { const up = path.dirname(d); if (up === d) return null; d = up; } } };
  const a = dev(backupDir()), b = dev(path.dirname(DB_PATH));
  return a == null || b == null ? null : a === b;
}
function keepCount() {
  const n = parseInt(process.env.FREEBOOKS_BACKUP_KEEP || readConfig().keep || '14', 10);
  return n > 0 ? Math.min(n, KEEP_MAX) : 14;
}

/** Settings → Backups: how often and how many. Returns the new status. */
function setBackupSettings({ frequency: f, keep, dir, startDate: sd, time } = {}) {
  const cfg = readConfig();
  if (sd !== undefined) {
    const v = String(sd || '').trim();
    if (!v) delete cfg.startDate;
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) throw Object.assign(new Error('The date must be like 2026-12-31'), { code: 'INVALID_INPUT' });
    else cfg.startDate = v;
  }
  if (time !== undefined) {
    const v = String(time || '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw Object.assign(new Error('The time must be like 03:00'), { code: 'INVALID_INPUT' });
    cfg.time = v;
  }
  if (dir !== undefined) {
    const d = String(dir || '').trim();
    if (!d) delete cfg.dir;                       // back to the default
    else {
      if (!path.isAbsolute(d)) throw Object.assign(new Error('Give the full path of the folder (starting with / or a drive letter)'), { code: 'INVALID_INPUT' });
      const probe = path.join(d, `.freebooks-write-test-${process.pid}`);
      try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); }
      catch (e) { throw Object.assign(te('freeBooks can\'t write to that folder: {code}', { code: e.code || e.message }), { code: 'INVALID_INPUT' }); }
      cfg.dir = path.resolve(d);
    }
  }
  if (f !== undefined) {
    if (!FREQUENCIES.includes(f)) throw Object.assign(te('frequency must be one of {FREQUENCIES}', { FREQUENCIES: FREQUENCIES.join(', ') }), { code: 'INVALID_INPUT' });
    cfg.frequency = f;
  }
  if (keep !== undefined) {
    const n = Number(keep);
    if (!Number.isInteger(n) || n < 1 || n > KEEP_MAX) throw Object.assign(te('keep must be a whole number from 1 to {KEEP_MAX}', { KEEP_MAX }), { code: 'INVALID_INPUT' });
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
    let documents = null;
    try { documents = (JSON.parse(fs.readFileSync(manifestPath(path.join(dir, f)), 'utf8')).files || []).length; } catch (e) { /* older backup */ }
    return { name: f, path: path.join(dir, f), size: st.size, at, documents };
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
  let files = [];
  let copied = { copied: 0, missing: 0 };
  try {
    const cur = (await conn.runAndReadAll('SELECT current_database() AS d')).getRowObjects()[0].d;
    await conn.run(`ATTACH ${sqlStr(tmp)} AS fb_backup`);
    try {
      await conn.run(`COPY FROM DATABASE "${String(cur).replace(/"/g, '""')}" TO fb_backup`);
      files = (await conn.runAndReadAll(`SELECT DISTINCT storage_path FROM fb_backup.attachments WHERE storage_path IS NOT NULL`))
        .getRowObjects().map((r) => r.storage_path);
    } finally { await conn.run('DETACH fb_backup'); }
    copied = mirrorAttachments(files);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* none */ }
    try { fs.unlinkSync(tmp + '.wal'); } catch (e2) { /* none */ }
    throw e;
  } finally {
    try { conn.closeSync(); } catch (e) { /* best effort */ }
  }
  try { fs.unlinkSync(tmp + '.wal'); } catch (e) { /* none */ }
  fs.writeFileSync(manifestPath(target), JSON.stringify({ files }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, target);
  try { fs.chmodSync(target, 0o600); } catch (e) { /* not on every filesystem */ }

  const removed = [];
  for (const b of listBackups().slice(keepCount())) {
    try { fs.unlinkSync(b.path); removed.push(b.name); } catch (e) { /* keep going */ }
    try { fs.unlinkSync(manifestPath(b.path)); } catch (e) { /* none */ }
  }
  pruneMirror();
  lastError = null; lastErrorAt = null;
  const st = fs.statSync(target);
  console.log(`[backup] ${target} (${Math.round(st.size / 1024)} KB, ${files.length} documents, ${copied.copied} new)${removed.length ? `, removed ${removed.length} old` : ''}`);
  return { name, path: target, size: st.size, removed, documents: files.length, newDocuments: copied.copied, missingDocuments: copied.missing };
}

// A storage_path must stay inside its root (it comes from the database).
function inside(root, rel) {
  const full = path.resolve(root, rel);
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}

/** Copy the listed documents not yet in the mirror. A document missing in
 *  the app's folder is counted (the integrity scan reports those), not fatal. */
function mirrorAttachments(files) {
  const root = attachmentsRoot();
  let copiedN = 0, missing = 0;
  if (!root) return { copied: 0, missing: files.length };
  for (const rel of files) {
    const from = inside(root, rel), to = inside(mirrorDir(), rel);
    if (!from || !to) { missing++; continue; }
    if (fs.existsSync(to)) continue;
    if (!fs.existsSync(from)) { missing++; continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.copyFileSync(from, to + '.partial');
    fs.renameSync(to + '.partial', to);
    try { fs.chmodSync(to, 0o600); } catch (e) { /* */ }
    copiedN++;
  }
  return { copied: copiedN, missing };
}

function walk(dir, base = dir, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out;
}

/** Remove copied documents no kept backup lists and the app no longer has. */
let protectedFiles = null;   // a restore's documents while its safety backup runs
function pruneMirror() {
  const keep = new Set((protectedFiles || []).map((f) => path.normalize(f)));
  for (const b of listBackups()) {
    try { for (const f of JSON.parse(fs.readFileSync(manifestPath(b.path), 'utf8')).files || []) keep.add(path.normalize(f)); }
    catch (e) { return; }      // a backup without its list (older ones): prune nothing
  }
  const root = attachmentsRoot();
  for (const rel of walk(mirrorDir())) {
    if (keep.has(path.normalize(rel))) continue;
    if (root && fs.existsSync(path.join(root, rel))) continue;
    try { fs.unlinkSync(path.join(mirrorDir(), rel)); } catch (e) { /* */ }
  }
}

function backupFiles(name) {
  const file = path.join(backupDir(), name);
  try { return JSON.parse(fs.readFileSync(manifestPath(file), 'utf8')).files || []; } catch (e) { return null; }
}

/** After a restore: put back the documents the restored books refer to. */
function restoreAttachments(files) {
  const root = attachmentsRoot();
  let restored = 0, unavailable = 0;
  if (!root) return { restored, unavailable: files.length };
  for (const rel of files) {
    const to = inside(root, rel), from = inside(mirrorDir(), rel);
    if (!to || !from) { unavailable++; continue; }
    if (fs.existsSync(to)) continue;
    if (!fs.existsSync(from)) { unavailable++; continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to + '.partial');
    fs.renameSync(to + '.partial', to);
    restored++;
  }
  return { restored, unavailable };
}

function mirrorSize() {
  let n = 0, bytes = 0;
  for (const rel of walk(mirrorDir())) { n++; try { bytes += fs.statSync(path.join(mirrorDir(), rel)).size; } catch (e) { /* */ } }
  return { count: n, size: bytes };
}

async function notifyFailure(message) {
  try {
    const { raiseNotification, nt } = require('./notifications');
    const cos = await query(`SELECT DISTINCT company_id FROM companies`);
    for (const c of cos) {
      await raiseNotification(c.company_id, 'backup', nt('The daily database backup failed: {error}', { error: message }), 'backup-failed',
        `/${encodeURIComponent(c.company_id)}/settings?tab=backups`);
    }
  } catch (e) { /* the log has it */ }
}

/** Bell notice (once per folder, for every company) while backups sit on
 *  the same disk as the database; cleared when the folder moves off it. */
async function checkSameDisk() {
  if (!enabled()) return;
  const key = `backup-same-disk:${backupDir()}`;
  try {
    if (sameDisk()) {
      const { raiseNotification, nt } = require('./notifications');
      for (const c of await query(`SELECT DISTINCT company_id FROM companies`)) {
        const seen = await query(`SELECT 1 FROM notifications WHERE company_id = @cid AND issue_key = @k LIMIT 1`, { cid: c.company_id, k: key });
        if (seen.length) continue;   // once per folder, even after it's been read
        await raiseNotification(c.company_id, 'backup',
          nt('Backups are on the same disk as your books, so a disk failure would take both. Choose a folder on another drive or a synced folder (Dropbox, iCloud, OneDrive).'),
          key, `/${encodeURIComponent(c.company_id)}/settings?tab=backups`);
      }
    } else {
      await query(`UPDATE notifications SET read_at = now() WHERE issue_key LIKE 'backup-same-disk:%' AND read_at IS NULL`);
    }
  } catch (e) { /* the page still works */ }
}

/** Scheduler job (each minute): a backup when one was due (lastDue) and
 *  none has been taken since — so a backup missed while freeBooks was off is
 *  taken at the next start. */
async function runDailyBackup() {
  if (!enabled()) return null;
  await checkSameDisk();
  const due = lastDue();
  if (!due) return null;
  const latest = listBackups()[0];
  if (latest && Date.parse(latest.at) >= due.getTime()) return null;   // done since it was due
  try { return await backupNow(); }
  catch (e) {
    lastError = String((e && e.message) || e); lastErrorAt = new Date().toISOString();
    console.error(`[backup] failed: ${lastError}`);
    await notifyFailure(lastError);
    return null;
  }
}

/** Read the whole backup into a new file, `work`: every table and row, not
 *  just the first pages, so damage anywhere in it is found here, before the
 *  books are touched. Throws a plain message if it isn't a whole freeBooks
 *  database. */
async function readBackup(file, work) {
  const { DuckDBInstance } = require('@duckdb/node-api');
  let inst, conn;
  try {
    inst = await DuckDBInstance.create(':memory:');
    conn = await inst.connect();
    await conn.run(`ATTACH ${sqlStr(file)} AS src (READ_ONLY)`);
    await conn.run(`ATTACH ${sqlStr(work)} AS work`);
    const t = (await conn.runAndReadAll(`SELECT count(*) AS n FROM information_schema.tables WHERE table_catalog = 'src' AND table_name IN ('companies', 'journal_entries', 'settings')`)).getRowObjects();
    if (Number(t[0].n) < 3) throw new Error('it does not hold freeBooks data');
    await conn.run('COPY FROM DATABASE src TO work');
    const c = (await conn.runAndReadAll('SELECT count(DISTINCT company_id) AS n FROM work.companies')).getRowObjects();
    await conn.run('DETACH work');
    return { companies: Number(c[0].n) };
  } catch (e) {
    throw Object.assign(te('That backup can\'t be used: {value}', { value: (e && e.message) || e }), { code: 'INVALID_INPUT' });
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
    const info = await readBackup(src, work);
    protectedFiles = backupFiles(name);   // the safety backup may rotate the chosen one out
    // Damaged books can't be backed up, and that is when a restore is needed
    // most: the file itself is then set aside, not replaced.
    let safety = null;
    try { safety = await backupNow(); }
    catch (e) { console.warn(`[backup] the current database can't be backed up (${(e && e.message) || e}); setting the file aside`); }
    const { setAside } = await replaceDatabase(work, { keepAside: !safety });
    let files = protectedFiles;
    if (!files) files = (await query(`SELECT DISTINCT storage_path FROM attachments WHERE storage_path IS NOT NULL`)).map((r) => r.storage_path);
    const docs = restoreAttachments(files);
    console.log(`[backup] restored ${name} (the state before it is ${safety ? safety.name : setAside}; ${docs.restored} documents put back, ${docs.unavailable} unavailable)`);
    return { restored: name, safety: safety ? safety.name : null, setAside, companies: info.companies, documentsRestored: docs.restored, documentsUnavailable: docs.unavailable };
  } finally {
    restoring = false;
    protectedFiles = null;
    try { fs.unlinkSync(work); } catch (e) { /* */ }
    try { fs.unlinkSync(work + '.wal'); } catch (e) { /* */ }
  }
}

const RESTORE_STEPS = path.join(__dirname, '../public/how-to-restore.txt');
/** One backup as a zip: how to restore it, the database file and the documents it lists. */
function backupZipEntries(name) {
  if (!NAME.test(String(name || ''))) throw Object.assign(new Error('Unknown backup'), { code: 'INVALID_INPUT' });
  const file = path.join(backupDir(), name);
  if (!fs.existsSync(file)) throw Object.assign(new Error('That backup no longer exists'), { code: 'NOT_FOUND' });
  // The one set of restore steps (English only, on purpose): also linked from
  // Settings → Backups and the README.
  const entries = [{ name: 'HOW-TO-RESTORE.txt', path: RESTORE_STEPS }, { name: 'freebooks.duckdb', path: file }];
  for (const rel of backupFiles(name) || []) {
    const p = inside(mirrorDir(), rel);
    if (p && fs.existsSync(p)) entries.push({ name: 'attachments/' + rel.split(path.sep).join('/'), path: p });
  }
  return entries;
}

function backupStatus() {
  const list = DB_PATH !== ':memory:' ? listBackups() : [];
  return {
    enabled: enabled(), frequency: frequency(), startDate: startDate(), time: timeOfDay(), frequencyFromEnv: !!envFrequency(), keepFromEnv: !!process.env.FREEBOOKS_BACKUP_KEEP,
    dir: backupDir(), dirFromEnv: !!process.env.FREEBOOKS_BACKUP_DIR, defaultDir: defaultDir(), sameDisk: sameDisk(),
    documents: DB_PATH !== ':memory:' ? mirrorSize() : { count: 0, size: 0 },
    keep: keepCount(), dbPath: DB_PATH,
    latest: list[0] || null, count: list.length, recent: list,
    lastError, lastErrorAt,
  };
}

module.exports = { backupDir, lastDue, checkSameDisk, runDailyBackup, backupNow, backupStatus, listBackups, setBackupSettings, restoreBackup, backupZipEntries, SCAN_MS };
