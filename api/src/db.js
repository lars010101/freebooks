'use strict';
const { te } = require('./i18n');   // #333: messages in the reader's language
const path = require('path');
const fs = require('fs');
const { DuckDBInstance } = require('@duckdb/node-api');

// Under the node test runner (it sets NODE_TEST_CONTEXT in each test file's
// process), a test that loads server modules in-process without setting
// FREEBOOKS_DB_PATH must never reach the real ~/.freebooks database: until
// 2026-11-22 tests/bill-extraction.test.mjs opened (and migrated) it on every
// local `npm test`. Fall back to a per-process throwaway file instead.
const _testFallback = process.env.NODE_TEST_CONTEXT
  ? path.join(require('os').tmpdir(), `fb-test-${process.pid}`, 'freebooks.duckdb') : null;
if (_testFallback) fs.mkdirSync(path.dirname(_testFallback), { recursive: true });
const DB_PATH = process.env.FREEBOOKS_DB_PATH || process.env.DB_PATH || _testFallback || path.join(require('os').homedir(), '.freebooks', 'freebooks.duckdb');
const WAL_PATH = DB_PATH + '.wal';

let _instance = null;
let _conn = null;
let _dbReady = null;

async function _openWithWalRecovery() {
  try {
    _instance = await DuckDBInstance.create(DB_PATH);
  } catch (err) {
    // Another process has the database open (a second server on the same
    // file): its WAL is live, never stale. Stop here and touch nothing.
    if (/lock/i.test(String(err && err.message))) throw err;
    if (fs.existsSync(WAL_PATH)) {
      // Kept aside, not deleted: it may hold the last changes.
      const aside = `${WAL_PATH}.unreplayed-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`;
      console.warn(`⚠ DuckDB WAL replay failed — moved it aside to ${aside} and retrying.`);
      fs.renameSync(WAL_PATH, aside);
      _instance = await DuckDBInstance.create(DB_PATH);
    } else {
      throw err;
    }
  }
  _conn = await _instance.connect();
  // Versioned migrations (db/migrate.js). A failed migration throws, so boot
  // stops instead of serving a half-migrated schema.
  const { migrate } = require('../../db/migrate');
  const r = await migrate(_conn, { dbPath: DB_PATH, log: m => console.log(m), warn: m => console.warn(m) });
  console.log(`Database schema at version ${r.version}.`);
  return _conn;
}

function ensureDb() {
  if (_dbReady) return _dbReady;
  _dbReady = _openWithWalRecovery();
  return _dbReady;
}

function getDb() {
  // Returns connection synchronously — only safe after ensureDb() has resolved.
  // Kept for backward compat. Prefer ensureDb() at startup.
  if (!_conn) throw new Error('DB not yet initialised — call ensureDb() first');
  return _conn;
}

/**
 * Replace @paramName tokens with positional $1, $2... and return ordered values array.
 */
/**
 * Normalize values for JSON serialization: convert Date/BigInt to primitives.
 */
function normalizeValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    const iso = val.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (typeof val === 'object') {
    // @duckdb/node-api returns DuckDB-specific typed objects (DuckDBDateValue etc.)
    // Try .toJSON() — many DuckDB types implement this
    if (typeof val.toJSON === 'function') {
      try {
        const j = val.toJSON();
        if (j instanceof Date) {
          if (isNaN(j.getTime())) return null;
          const iso = j.toISOString();
          return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
        }
        if (j !== null && typeof j !== 'object') return j;
      } catch {}
    }
    // Try valueOf() — some DuckDB types return epoch millis
    const prim = val.valueOf();
    if (prim !== val) {
      if (typeof prim === 'bigint') return Number(prim);
      if (typeof prim === 'number' && !isNaN(prim)) {
        const d = new Date(prim);
        if (!isNaN(d.getTime())) {
          const iso = d.toISOString();
          return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
        }
        return prim;
      }
      if (typeof prim === 'string' && prim !== '[object Object]') return prim;
    }
    // toString as last resort
    const str = String(val);
    return str === '[object Object]' ? null : str;
  }
  return val;
}

/**
 * Normalize all rows: apply normalizeValue to each field.
 */
function normalizeRows(rows) {
  return rows.map(row => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
    return out;
  });
}

/**
 * Convert @paramName → $paramName (named) and return {paramName: value} object.
 * @duckdb/node-api uses named binding only — positional $1/$2 not supported.
 */
function bindParams(sql, params = {}) {
  const namedParams = {};
  const finalSql = sql.replace(/@([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
    if (!(name in params)) throw te('Missing query parameter: {name}', { name });
    namedParams[name] = params[name];
    return `$${name}`;
  });
  return { sql: finalSql, params: namedParams };
}

/**
 * Two writes to the same rows at the same moment: DuckDB refuses the later one
 * ("Conflict on update", "write-write conflict") and undoes it. It is done
 * again shortly after, a few times, rather than failing for the person who
 * happened to be second. Only for work that is undone as a whole when refused:
 * one statement on the shared connection, or a whole withTransaction.
 */
const isConflict = (e) => /\bconflict\b/i.test(String(e && e.message)) && /transaction|write-write|conflict on/i.test(String(e.message));
async function retryConflicts(fn) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (!isConflict(e) || attempt >= 8) throw e;
      await new Promise((done) => setTimeout(done, attempt * 10 + Math.random() * 20));
    }
  }
}
/** A statement on conn: tried again only outside a transaction (inside one, the whole transaction is). */
const runOn = (conn, fn) => (conn === _conn ? retryConflicts(fn) : fn());

async function query(sql, params = {}, opts = {}) {
  const conn = await ensureDb();
  const { sql: finalSql, params: namedParams } = bindParams(sql, params);
  const hasParams = Object.keys(namedParams).length > 0;
  const result = await runOn(conn, () => (hasParams ? conn.runAndReadAll(finalSql, namedParams) : conn.runAndReadAll(finalSql)));
  const rows = normalizeRows(result.getRowObjects());
  // #340: API keys are stored encrypted; readers of `settings` get them back.
  return !opts.raw && /\bsettings\b/i.test(sql) ? require('./secrets').revealRows(rows) : rows;
}

async function exec(sql, params = {}) {
  const conn = await ensureDb();
  const { sql: finalSql, params: namedParams } = bindParams(sql, params);
  const hasParams = Object.keys(namedParams).length > 0;
  await runOn(conn, () => (hasParams ? conn.run(finalSql, namedParams) : conn.run(finalSql)));
}

async function bulkInsert(table, rows) {
  if (!rows || rows.length === 0) return;
  const conn = await ensureDb();
  await bulkInsertOn(conn, table, rows);
}

/**
 * Transaction-scoped helpers: identical logic to query/exec/bulkInsert but
 * operate on a passed connection object (a dedicated DuckDB connection
 * opened by withTransaction) instead of the shared _conn. This keeps a
 * transaction's reads/writes on its own connection so BEGIN/COMMIT/ROLLBACK
 * actually scope the work (the shared _conn is unaffected).
 */
async function queryOn(conn, sql, params = {}) {
  const { sql: finalSql, params: namedParams } = bindParams(sql, params);
  const hasParams = Object.keys(namedParams).length > 0;
  const result = await runOn(conn, () => (hasParams ? conn.runAndReadAll(finalSql, namedParams) : conn.runAndReadAll(finalSql)));
  return normalizeRows(result.getRowObjects());
}

async function execOn(conn, sql, params = {}) {
  const { sql: finalSql, params: namedParams } = bindParams(sql, params);
  const hasParams = Object.keys(namedParams).length > 0;
  await runOn(conn, () => (hasParams ? conn.run(finalSql, namedParams) : conn.run(finalSql)));
}

/**
 * Ledger guard (journal review, 2026-12-07). Every write of journal lines
 * passes here — journal.post, reversals, bills, payments, write-offs, FX
 * revaluation, the year-end close, imports — so no path can skip the rules
 * a voucher must meet, now or when a new path is added:
 *   1. each line's date falls in a defined, unlocked period;
 *   2. no line is zero on both sides;
 *   3. every voucher has a journal and a running number (Bokföringslagen:
 *      every voucher carries an identifier). One arriving without a number
 *      is numbered in its journal, else in MISC; a reference with no
 *      journal is replaced the same way, except an imported voucher keeping
 *      its source system's number (_externalRef). No MISC journal = refused.
 *   4. every line has its number within the voucher (line_no).
 * Balance is not checked here: some paths write one voucher in several
 * inserts. The main posting path validates balance, and Integrity's
 * "Journal Balance" check covers the rest.
 */
async function guardJournalRows(conn, rows) {
  const byCompany = new Map();
  for (const r of rows) {
    if (!byCompany.has(r.company_id)) byCompany.set(r.company_id, []);
    byCompany.get(r.company_id).push(r);
  }
  for (const [companyId, list] of byCompany) {
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (!(Number(r.debit) || 0) && !(Number(r.credit) || 0)) {
        throw Object.assign(te('Journal line {value} ({account_code}): debit and credit are both zero', { value: i + 1, account_code: r.account_code }), { code: 'VALIDATION' });
      }
    }
    const periods = await queryOn(conn,
      `SELECT period_name, CAST(start_date AS VARCHAR) AS s, CAST(end_date AS VARCHAR) AS e, locked FROM periods WHERE company_id = @companyId`,
      { companyId });
    for (const d of new Set(list.map((r) => String(r.date instanceof Date ? r.date.toISOString() : r.date).slice(0, 10)))) {
      const cover = periods.filter((p) => String(p.s).slice(0, 10) <= d && String(p.e).slice(0, 10) >= d);
      if (!cover.length) {
        throw Object.assign(te('Date {d} does not fall within any defined period', { d }), { code: 'VALIDATION' });
      }
      const locked = cover.find((p) => p.locked);
      if (locked) {
        throw Object.assign(te('Date {d} falls into a locked period ({period_name})', { d, period_name: locked.period_name }), { code: 'PERIOD_LOCKED' });
      }
    }
    const [co] = await queryOn(conn, `SELECT CAST(fy_end AS VARCHAR) AS fy_end FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
    const years = new Map(); // by date: an import has thousands of vouchers
    const yearAt = (date) => { const d = dayOf(date); if (!years.has(d)) years.set(d, numberYear(periods, co && co.fy_end, d)); return years.get(d); };
    for (const r of list) r.number_year = yearAt(r.date).key;
    const batches = new Map();
    for (const r of list) {
      if (!batches.has(r.batch_id)) batches.set(r.batch_id, []);
      batches.get(r.batch_id).push(r);
    }
    // Lines are numbered on from those already saved: some vouchers are written in parts.
    const lastLine = new Map((await queryOn(conn,
      `SELECT batch_id, MAX(line_no) AS n FROM journal_entries WHERE company_id = @companyId AND batch_id IN (SELECT UNNEST(string_split(@ids, chr(10)))) GROUP BY batch_id`,
      { companyId, ids: [...batches.keys()].join('\n') })).map((r) => [r.batch_id, Number(r.n)]));
    for (const [batchId, bl] of batches) {
      bl.forEach((r, i) => { r.line_no = (lastLine.get(batchId) || 0) + i + 1; });
      const ref = bl.find((r) => r.reference);
      const jr = bl.find((r) => r.journal_id);
      // Already numbered: a journal and a number (from getNextReference), or
      // an imported voucher keeping its source system's number.
      if (jr && ref) {
        for (const r of bl) { r.journal_id = jr.journal_id; r.reference = ref.reference; }
        // A number brought along into one of our journals: count on from it.
        if (ref._externalRef && /^\d{5}$/.test(ref.reference)) {
          await execOn(conn,
            `INSERT INTO journal_sequences (company_id, journal_id, year, last_seq) VALUES (@companyId, @journalId, @year, @n)
             ON CONFLICT DO UPDATE SET last_seq = GREATEST(last_seq, EXCLUDED.last_seq)`,
            { companyId, journalId: jr.journal_id, year: yearAt(bl[0].date).key, n: Number(ref.reference) });
        }
        continue;
      }
      if (ref && bl.every((r) => r._externalRef)) continue;
      // An earlier insert of the same voucher already numbered it?
      const prior = await queryOn(conn,
        `SELECT journal_id, reference FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId AND reference IS NOT NULL LIMIT 1`,
        { companyId, batchId });
      let journalId, number;
      if (prior.length) {
        journalId = prior[0].journal_id; number = prior[0].reference;
      } else {
        // Number it: in its own journal if it has one, else in MISC. No
        // journal to number it in = no posting (Bokföringslagen: every
        // voucher carries an identifier).
        journalId = jr ? jr.journal_id : null;
        if (!journalId) {
          const j = await queryOn(conn,
            `SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'MISC' AND active = true LIMIT 1`, { companyId });
          if (!j.length) {
            throw Object.assign(new Error('No active MISC journal: the voucher can\'t be numbered. Add or reactivate journal MISC under Accounting → Journals.'), { code: 'VALIDATION' });
          }
          journalId = j[0].journal_id;
        }
        [number] = await nextNumbers({ query: (q, p) => queryOn(conn, q, p), exec: (q, p) => execOn(conn, q, p) }, companyId, journalId, bl[0].date, 1, yearAt(bl[0].date));
      }
      for (const r of bl) { r.journal_id = journalId; r.reference = number; }
    }
  }
  for (const r of rows) delete r._externalRef;
  // Every row carries the same keys (bulkInsertOn takes the column list from rows[0]).
  if (rows.some((r) => 'journal_id' in r)) for (const r of rows) if (!('journal_id' in r)) r.journal_id = null;
  if (rows.some((r) => 'reference' in r)) for (const r of rows) if (!('reference' in r)) r.reference = null;
}

/**
 * The year a voucher number runs in: the fiscal year its date falls in (it was
 * the calendar year until 2026-12-28, so a year from September to August had
 * two vouchers 00001). `key`: 2026 for a calendar year, else the year's first
 * day, 20250901. Months or quarters as periods: from the company's fy_end.
 * `periods`: [{ period_name, s, e }], as dates in text.
 */
function numberYear(periods, fyEnd, date) {
  const { isFiscalYear, addDays } = require('./year-end');
  const d = dayOf(date), list = periods.map((p) => ({ period_name: p.period_name, start_date: dayOf(p.s), end_date: dayOf(p.e) })).sort((a, b) => a.start_date.localeCompare(b.start_date));
  const year = list.find((p) => p.start_date <= d && p.end_date >= d && isFiscalYear(p, list, fyEnd));
  let start, end;
  if (year) ({ start_date: start, end_date: end } = year);
  else {
    const next = fyEnd ? addDays(dayOf(fyEnd), 1).slice(5) : '01-01', first = next === '02-29' ? '03-01' : next, y = Number(d.slice(0, 4)) - (d.slice(5) < first ? 1 : 0);
    start = `${y}-${first}`; end = addDays(`${y + 1}-${first}`, -1);
  }
  const calendar = start.slice(5) === '01-01' && end === start.slice(0, 4) + '-12-31';
  return { key: calendar ? Number(start.slice(0, 4)) : Number(start.replace(/-/g, '')), start, end };
}

/** The same, read from the database. db: { query, exec }, a transaction's or the shared connection's. */
async function numberYearOf(db, companyId, date) {
  const periods = await db.query(`SELECT period_name, CAST(start_date AS VARCHAR) AS s, CAST(end_date AS VARCHAR) AS e FROM periods WHERE company_id = @companyId`, { companyId });
  const [co] = await db.query(`SELECT CAST(fy_end AS VARCHAR) AS fy_end FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
  return numberYear(periods, co && co.fy_end, date);
}

/**
 * The next `count` voucher numbers in a journal for the fiscal year of `date`.
 * Never one that is used in that year already, also when it was given while
 * numbers ran per calendar year, or before the year's dates were changed.
 */
async function nextNumbers(db, companyId, journalId, date, count = 1, year = null) {
  const y = year || await numberYearOf(db, companyId, date);
  const [{ used }] = await db.query(
    `SELECT COALESCE(MAX(CAST(reference AS INTEGER)), 0) AS used FROM vouchers
     WHERE company_id = @companyId AND journal_id = @journalId AND regexp_full_match(reference, '[0-9]{5}')
       AND (number_year = @key OR date BETWEEN CAST(@start AS DATE) AND CAST(@end AS DATE))`, { companyId, journalId, ...y });
  await db.exec(
    `INSERT INTO journal_sequences (company_id, journal_id, year, last_seq) VALUES (@companyId, @journalId, @key, 0) ON CONFLICT DO NOTHING`,
    { companyId, journalId, key: y.key });
  // Raised and read in one statement: read separately, two people posting at
  // the same moment got the same number (2026-12-26).
  const [row] = await db.query(
    `UPDATE journal_sequences SET last_seq = GREATEST(last_seq, @used) + @count
     WHERE company_id = @companyId AND journal_id = @journalId AND year = @key RETURNING last_seq`,
    { companyId, journalId, key: y.key, used: Number(used), count });
  if (!row) throw new Error('Failed to generate reference');
  const last = Number(row.last_seq);
  return Array.from({ length: count }, (_, i) => String(last - count + 1 + i).padStart(5, '0'));
}

// What belongs to the voucher, not the line (#17): one row in `vouchers`.
const VOUCHER_FIELDS = ['date', 'journal_id', 'reference', 'number_year', 'voucher_text', 'source', 'reverses', 'reversed_by', 'created_by', 'created_at'];

/**
 * Journal lines, as every posting path builds them (each line with its
 * voucher's date, number, journal …), saved as vouchers and voucher_lines.
 * Both or neither: in the caller's transaction, else in one of their own.
 */
async function insertVouchers(conn, rows) {
  await guardJournalRows(conn, rows);
  const heads = new Map();
  for (const r of rows) {
    const key = JSON.stringify([r.company_id, r.batch_id]);
    if (!heads.has(key)) heads.set(key, { company_id: r.company_id, batch_id: r.batch_id, ...Object.fromEntries(VOUCHER_FIELDS.map((f) => [f, null])) });
    const h = heads.get(key);
    if (h.date !== null && dayOf(h.date) !== dayOf(r.date)) throw oneDate();
    for (const f of VOUCHER_FIELDS) if (h[f] === null && r[f] !== undefined) h[f] = r[f];
  }
  for (const h of heads.values()) h.created_at = h.created_at || new Date().toISOString();
  const lines = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !VOUCHER_FIELDS.includes(k))));
  const write = async (db) => {
    // Some vouchers are written in parts: the first part made the header.
    const fresh = [];
    for (const h of heads.values()) {
      const [had] = await db.query('SELECT CAST(date AS VARCHAR) AS date FROM vouchers WHERE company_id = @c AND batch_id = @b', { c: h.company_id, b: h.batch_id });
      if (!had) fresh.push(h); else if (dayOf(had.date) !== dayOf(h.date)) throw oneDate();
    }
    await db.bulkInsert('vouchers', fresh);
    await db.bulkInsert('voucher_lines', lines);
  };
  if (conn === _conn) return retryConflicts(() => transactionOnce(write));
  return write({ query: (sql, params) => queryOn(conn, sql, params), bulkInsert: (table, list) => bulkInsertOn(conn, table, list) });
}
const dayOf = (d) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10);
const oneDate = () => Object.assign(new Error('All lines of a voucher must have the same date.'), { code: 'VALIDATION' });

async function bulkInsertOn(conn, table, rows) {
  if (!rows || rows.length === 0) return;
  if (table === 'journal_entries') return insertVouchers(conn, rows);
  const keys = Object.keys(rows[0]);
  const columnList = keys.map(k => `"${k}"`).join(', ');

  // Build one INSERT with all rows as named params — single round-trip
  const allParams = {};
  const valueClauses = rows.map((row, rowIdx) => {
    const placeholders = keys.map(k => {
      const paramName = `${k}_r${rowIdx}`;
      allParams[paramName] = row[k] ?? null;
      return `$${paramName}`;
    });
    return `(${placeholders.join(', ')})`;
  });

  const sql = `INSERT INTO "${table}" (${columnList}) VALUES ${valueClauses.join(', ')}`;
  try { await runOn(conn, () => conn.run(sql, allParams)); } catch (e) {
    const used = table === 'vouchers' && /unique constraint/i.test(e.message) && /reference: ([^,"]+)/.exec(e.message);
    if (used) throw Object.assign(te('Voucher number {number} is already used in this journal and year. Nothing was posted; try again.', { number: used[1] }), { code: 'CONFLICT' });
    throw e;
  }
}

/**
 * Return the DuckDBInstance. Throws if the DB has not been initialised
 * (ensureDb() must have resolved first). withTransaction uses this to open
 * a dedicated connection separate from the shared _conn.
 */
function getInstance() {
  if (!_instance) throw new Error('DB not yet initialised — call ensureDb() first');
  return _instance;
}

/**
 * Run fn inside a single DuckDB transaction on a DEDICATED connection.
 * Opens a fresh connection via _instance.connect(), runs BEGIN, passes scoped
 * query/exec/bulkInsert helpers (bound to that connection) to fn, COMMITs on
 * success, ROLLBACKs on error, and closes the connection in finally.
 *
 * The scoped helpers use the dedicated connection exclusively, so all reads
 * and writes inside fn see the transaction's uncommitted state and are
 * atomically committed or rolled back together. The shared _conn is untouched.
 */
async function withTransaction(fn) {
  const run = _lastTransaction.then(() => retryConflicts(() => transactionOnce(fn)));
  _lastTransaction = run.catch(() => {});
  return run;
}
// One transaction at a time, in the order they came. fn must not call
// withTransaction itself (it would wait for its own end), and may run more than
// once: it must not keep anything from an attempt that was undone.
let _lastTransaction = Promise.resolve();

async function transactionOnce(fn) {
  await ensureDb();               // waits out a restore in progress (#331)
  const instance = getInstance();
  const conn = await instance.connect();
  try {
    await conn.run('BEGIN');
    const result = await fn({
      query:  (sql, params) => queryOn(conn, sql, params),
      exec:   (sql, params) => execOn(conn, sql, params),
      // Copies: numbering fills in the rows, which an undone attempt must not leave behind.
      bulkInsert: (table, rows) => bulkInsertOn(conn, table, (rows || []).map((r) => ({ ...r }))),
    });
    await conn.run('COMMIT');
    return result;
  } catch (err) {
    // After a refused COMMIT nothing is open any more; the first error is the one that counts.
    try { await conn.run('ROLLBACK'); } catch (e) { /* already undone */ }
    throw err;
  } finally {
    try { conn.closeSync(); } catch (e) { /* best effort */ }
  }
}

/**
 * #331: replace the open database with another DuckDB file (a backup) while
 * the server runs. Requests that arrive meanwhile wait (query/exec/
 * withTransaction all go through ensureDb(), which is swapped for a pending
 * promise). The current file is kept as <db>.before-restore-<stamp> until the
 * new one has opened and migrated; on any failure it is put back and
 * reopened, and the error is thrown.
 *
 * With keepAside (the current books could not be backed up: damaged), or when
 * the current file can't be brought up to date first, it stays on disk with
 * its WAL and its path is returned as setAside.
 */
async function replaceDatabase(srcPath, { keepAside = false } = {}) {
  await ensureDb();
  let release;
  const gate = new Promise((r) => { release = r; });
  const prevReady = _dbReady;
  _dbReady = gate;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  // Never an existing name: a file set aside by an earlier restore stays.
  let aside = `${DB_PATH}.before-restore-${stamp}`;
  for (let n = 2; fs.existsSync(aside) || fs.existsSync(`${aside}.wal`); n++) aside = `${DB_PATH}.before-restore-${stamp}-${n}`;
  const closeAll = () => {
    try { _conn && _conn.closeSync(); } catch (e) { /* best effort */ }
    try { _instance && _instance.closeSync(); } catch (e) { /* best effort */ }
    _conn = null; _instance = null;
  };
  let keep = keepAside;
  try {
    try { await _conn.run('CHECKPOINT'); }
    catch (e) { keep = true; console.warn(`[db] the current database can't be checkpointed: ${e.message}`); }
    closeAll();
    fs.renameSync(DB_PATH, aside);
    if (keep) { if (fs.existsSync(WAL_PATH)) fs.renameSync(WAL_PATH, `${aside}.wal`); }
    else { try { fs.unlinkSync(WAL_PATH); } catch (e) { /* none */ } }
    try {
      fs.copyFileSync(srcPath, DB_PATH);
      try { fs.chmodSync(DB_PATH, 0o600); } catch (e) { /* not everywhere */ }
      await _openWithWalRecovery();
    } catch (err) {
      closeAll();
      try { fs.unlinkSync(DB_PATH); } catch (e) { /* none */ }
      try { fs.unlinkSync(WAL_PATH); } catch (e) { /* none */ }
      fs.renameSync(aside, DB_PATH);
      if (fs.existsSync(`${aside}.wal`)) fs.renameSync(`${aside}.wal`, WAL_PATH);
      await _openWithWalRecovery();
      throw err;
    }
    if (!keep) { try { fs.unlinkSync(aside); } catch (e) { /* keep */ } }
    _dbReady = Promise.resolve(_conn);
    return { ok: true, setAside: keep ? aside : null };
  } catch (err) {
    _dbReady = _conn ? Promise.resolve(_conn) : prevReady;
    throw err;
  } finally {
    release(_conn);
  }
}

/**
 * Positional params: handles both ? (sequential) and $N (1-based reusable) style.
 * Values are internal/trusted — inlined as SQL literals to avoid binding issues.
 */
async function queryPositional(sql, params = [], opts = {}) {
  let conn = await ensureDb();
  let seqIdx = 0;
  const inlineVal = (val) => {
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    return `'${String(val).replace(/'/g, "''")}'`;
  };
  const finalSql = sql.replace(/\?(::(?:[A-Za-z]+))?|\$(\d+)(::(?:[A-Za-z]+))?/g, (match, cast1, num, cast2) => {
    const val = num ? params[parseInt(num, 10) - 1] : params[seqIdx++];
    const cast = cast1 || cast2 || '';
    return inlineVal(val) + cast;
  });
  if (!opts.readOnly) {
    const result = await conn.runAndReadAll(finalSql);
    return normalizeRows(result.getRowObjects());
  }
  // #342: on its own connection, in a transaction that is always rolled back.
  conn = await getInstance().connect();
  try {
    await conn.run('BEGIN TRANSACTION');
    const result = await conn.runAndReadAll(finalSql);
    return normalizeRows(result.getRowObjects());
  } finally {
    try { await conn.run('ROLLBACK'); } catch (e) { /* nothing open */ }
    try { conn.closeSync(); } catch (e) { /* */ }
  }
}

module.exports = { nextNumbers, numberYearOf, getDb, ensureDb, query, exec, bulkInsert, queryPositional, withTransaction, getInstance, replaceDatabase, DB_PATH };
