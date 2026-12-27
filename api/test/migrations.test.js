'use strict';
// Versioned migrations (#307): fresh databases, pre-migration databases and
// numbered migrations all end at the same schema, failures roll back, and a
// backup is taken before an existing database is changed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { migrate, loadStatements, listMigrations } = require('../../db/migrate');
const LATEST = Math.max(1, ...listMigrations(path.resolve(__dirname, '../../db/migrations')).map(m => m.version));

const REPO = path.resolve(__dirname, '../..');
const quiet = { log: () => {}, warn: () => {} };

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'fb-mig-')); }

// Copy the repo's real db/migrations into a test migrations dir; returns the
// highest real migration number, so test migrations can be numbered after it.
function seedRealMigrations(migDir) {
  const real = path.join(__dirname, '..', '..', 'db', 'migrations');
  let max = 1;
  for (const f of fs.readdirSync(real)) {
    const m = /^(\d{3})_.+\.(sql|js)$/.exec(f);
    if (!m) continue;
    fs.copyFileSync(path.join(real, f), path.join(migDir, f));
    max = Math.max(max, Number(m[1]));
  }
  return max;
}

async function open(file) {
  const instance = await DuckDBInstance.create(file);
  const conn = await instance.connect();
  const all = async (sql) => (await conn.runAndReadAll(sql)).getRowObjects();
  const close = () => { conn.closeSync(); instance.closeSync(); };
  return { conn, all, close };
}

// Replays a schema file the way pre-migration boot did: every statement,
// failures ignored.
async function replayTolerant(conn, file) {
  for (const s of loadStatements(file)) { try { await conn.run(s); } catch { /* expected on some */ } }
}

async function snapshot(all, { columnOrder = true } = {}) {
  const cols = await all(`SELECT table_name, column_index, column_name, data_type, column_default, is_nullable
    FROM duckdb_columns() WHERE schema_name = 'main' AND NOT internal ORDER BY table_name, column_index`);
  const columns = cols.map(c => `${c.table_name}.${c.column_name} ${c.data_type} default=${c.column_default} null=${c.is_nullable}` + (columnOrder ? ` @${c.column_index}` : ''));
  if (!columnOrder) columns.sort();
  const indexes = (await all(`SELECT sql FROM duckdb_indexes() WHERE schema_name = 'main' ORDER BY index_name`)).map(r => r.sql);
  const constraints = (await all(`SELECT table_name, constraint_type, constraint_text FROM duckdb_constraints()
    WHERE schema_name = 'main' ORDER BY ALL`)).map(r => `${r.table_name} ${r.constraint_type} ${r.constraint_text}`);
  const views = (await all(`SELECT view_name FROM duckdb_views() WHERE NOT internal ORDER BY view_name`)).map(r => r.view_name);
  const macros = (await all(`SELECT DISTINCT function_name FROM duckdb_functions() WHERE NOT internal AND function_type IN ('macro', 'table_macro') ORDER BY ALL`)).map(r => r.function_name);
  const sequences = (await all(`SELECT sequence_name FROM duckdb_sequences() ORDER BY ALL`)).map(r => r.sequence_name);
  return { columns, indexes, constraints, views, macros, sequences };
}

async function freshSnapshot(dir, opts) {
  const db = await open(path.join(dir, 'fresh.duckdb'));
  try {
    const r = await migrate(db.conn, quiet);
    assert.equal(r.version, LATEST);
    return await snapshot(db.all, opts);
  } finally { db.close(); }
}

test('fresh database: baseline, migrations, views and macros; no backup', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.duckdb');
  const db = await open(file);
  try {
    const r = await migrate(db.conn, { ...quiet, dbPath: file });
    assert.equal(r.version, LATEST);
    assert.deepEqual(r.backups, []);
    const s = await snapshot(db.all);
    assert.ok(s.columns.length > 300, 'baseline created the tables');
    assert.ok(s.views.includes('v_companies_latest'));
    assert.ok(s.macros.length > 10, 'macros loaded');
    // Re-running is a no-op.
    const again = await migrate(db.conn, { ...quiet, dbPath: file });
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.backups, []);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pre-migration database at the last legacy schema upgrades to exactly the baseline, data intact', async () => {
  const dir = tmpDir();
  try {
    const expected = await freshSnapshot(dir);
    const file = path.join(dir, 'legacy.duckdb');
    const db = await open(file);
    try {
      await replayTolerant(db.conn, path.join(REPO, 'db/legacy/pre-baseline.sql'));
      await db.conn.run(`INSERT INTO companies (company_id, company_name, jurisdiction, currency, reporting_standard, fy_start, fy_end)
        VALUES ('old_co', 'Old Co', 'SE', 'SEK', 'K2', '2026-01-01', '2026-12-31')`);
      await db.conn.run(`INSERT INTO journal_entries (company_id, entry_id, batch_id, date, account_code, debit, credit, currency, debit_home, credit_home, reference, source)
        VALUES ('old_co', 'e1', 'b1', '2026-03-01', '1930', 100, 0, 'SEK', 100, 0, 'MISC/2026/00001', 'manual')`);
      const r = await migrate(db.conn, { ...quiet, dbPath: file });
      assert.equal(r.version, LATEST);
      assert.equal(r.backups.length, 1, 'backup taken before touching an existing database');
      assert.ok(fs.existsSync(r.backups[0]));
      const s = await snapshot(db.all);
      s.columns = s.columns.filter(c => !c.startsWith('schema_migrations.'));
      expected.columns = expected.columns.filter(c => !c.startsWith('schema_migrations.'));
      assert.deepEqual(s, expected);

      const je = await db.all(`SELECT debit, journal_id FROM journal_entries`);
      assert.equal(je.length, 1);
      assert.equal(Number(je[0].debit), 100);
      assert.equal(je[0].journal_id, 'old_co_misc', 'legacy backfills ran (default journals, then journal_id)');
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('numbered migrations: applied in order once; a failure rolls back and stops', async () => {
  const dir = tmpDir();
  const migDir = path.join(dir, 'migrations');
  fs.mkdirSync(migDir);
  // The real migrations first: views/macros (re-applied on every migrate) are
  // written against the latest schema, so a baseline-only database can't
  // load them. The test's own migrations are numbered after the real ones.
  const base = seedRealMigrations(migDir);
  const n = (k) => String(base + k).padStart(3, '0');
  const file = path.join(dir, 'm.duckdb');
  const db = await open(file);
  try {
    await migrate(db.conn, { ...quiet, dbPath: file, migrationsDir: migDir });

    fs.writeFileSync(path.join(migDir, n(1) + '_add_widgets.sql'),
      "-- comment; with a semicolon\nCREATE TABLE widgets (id INTEGER);\nINSERT INTO widgets VALUES (1);");
    fs.writeFileSync(path.join(migDir, n(2) + '_js_step.js'),
      "exports.up = async ({ run }) => { await run('INSERT INTO widgets VALUES (2)'); };");
    const r = await migrate(db.conn, { ...quiet, dbPath: file, migrationsDir: migDir });
    assert.deepEqual(r.applied, [base + 1, base + 2]);
    assert.equal(r.version, base + 2);
    assert.equal(r.backups.length, 1);
    assert.equal((await db.all('SELECT count(*) AS n FROM widgets'))[0].n, 2n);

    fs.writeFileSync(path.join(migDir, n(3) + '_broken.sql'),
      "INSERT INTO widgets VALUES (3);\nSELECT * FROM no_such_table;");
    await assert.rejects(migrate(db.conn, { ...quiet, dbPath: file, migrationsDir: migDir }), new RegExp(n(3) + '_broken\\.sql failed and was rolled back'));
    assert.equal((await db.all('SELECT count(*) AS n FROM widgets'))[0].n, 2n, 'partial migration rolled back');
    assert.equal((await db.all('SELECT max(version) AS v FROM schema_migrations'))[0].v, base + 2);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('refuses a database newer than the code, and bad migration file names', async () => {
  const dir = tmpDir();
  const migDir = path.join(dir, 'migrations');
  fs.mkdirSync(migDir);
  seedRealMigrations(migDir); // views/macros need the latest schema (see above)
  const db = await open(':memory:');
  try {
    await migrate(db.conn, { ...quiet, migrationsDir: migDir });
    await db.conn.run("INSERT INTO schema_migrations (version, name) VALUES (99, 'future')");
    await assert.rejects(migrate(db.conn, { ...quiet, migrationsDir: migDir }), /version 99/);

    fs.writeFileSync(path.join(migDir, '001_clash.sql'), 'SELECT 1;');
    await assert.rejects(migrate(db.conn, { ...quiet, migrationsDir: migDir }), /reserved for the baseline/);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('books that already share a voucher number still open; the key comes once it is gone', async () => {
  const dir = tmpDir(), file = path.join(dir, 'dup.duckdb');
  const migDir = path.join(dir, 'migrations'); fs.mkdirSync(migDir);
  seedRealMigrations(migDir);
  fs.rmSync(path.join(migDir, '022_voucher_line_numbers.js'));
  const later = fs.readdirSync(migDir).filter((f) => Number(f.slice(0, 3)) > 22);
  for (const f of later) fs.rmSync(path.join(migDir, f));
  const db = await open(file);
  try {
    // Books from before line numbers, two vouchers numbered 00001 (views and macros come after).
    await migrate(db.conn, { ...quiet, migrationsDir: migDir }).catch((e) => assert.match(e.message, /views\/macros/));
    const line = (id, batch, d, c) => db.conn.run(`INSERT INTO journal_entries (company_id, entry_id, batch_id, date, account_code, debit, credit, currency, source, reference, journal_id)
      VALUES ('X', '${id}', '${batch}', '2026-01-02', '1930', ${d}, ${c}, 'SEK', 'manual', '00001', 'J')`);
    await line('a1', 'A', 5, 0); await line('a2', 'A', 0, 5); await line('b1', 'B', 7, 0); await line('b2', 'B', 0, 7);
    const said = [];
    await migrate(db.conn, { log: () => {}, warn: (m) => said.push(m) });
    assert.match(said.join(), /Voucher numbers are not protected/);
    const key = () => db.all(`SELECT 1 FROM duckdb_indexes() WHERE index_name = 'uq_voucher_number'`);
    assert.equal((await key()).length, 0);
    assert.deepEqual((await db.all(`SELECT line_no FROM journal_entries ORDER BY entry_id`)).map((r) => Number(r.line_no)), [1, 2, 1, 2], 'nothing else changed');
    await db.conn.run(`UPDATE vouchers SET reference = '00002' WHERE batch_id = 'B'`);
    await migrate(db.conn, quiet);
    assert.equal((await key()).length, 1);
    await assert.rejects(db.conn.run(`INSERT INTO vouchers (company_id, batch_id, date, source, reference, journal_id, number_year) VALUES ('X', 'C', '2026-01-02', 'manual', '00001', 'J', 2026)`), /unique/i);
    // A later migration can still add a column to the tables.
    for (const t of ['vouchers', 'voucher_lines']) { await db.conn.run('BEGIN'); await db.conn.run(`ALTER TABLE ${t} ADD COLUMN later VARCHAR`); await db.conn.run('COMMIT'); }
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('vouchers get a header (024): every line keeps what it had, and lines that disagree become vouchers of their own', async () => {
  const dir = tmpDir(), migDir = path.join(dir, 'migrations'); fs.mkdirSync(migDir);
  seedRealMigrations(migDir);
  for (const f of fs.readdirSync(migDir)) if (Number(f.slice(0, 3)) >= 24) fs.rmSync(path.join(migDir, f));
  const db = await open(path.join(dir, 'b.duckdb'));
  try {
    await migrate(db.conn, { ...quiet, migrationsDir: migDir }).catch((e) => assert.match(e.message, /views\/macros/));
    const line = (id, batch, no, date, ref, d, c, extra = 'NULL') => db.conn.run(`INSERT INTO journal_entries (company_id, entry_id, batch_id, line_no, date, account_code, debit, credit, currency, source, reference, journal_id, description, voucher_text, reversed_by)
      VALUES ('X', '${id}', '${batch}', ${no}, '${date}', '1930', ${d}, ${c}, 'SEK', 'manual', ${ref}, 'J', 'line ${id}', 'text ${batch}', ${extra})`);
    await line('a1', 'A', 2, '2026-01-02', "'1'", 5, 0, "'B'"); await line('a2', 'A', 1, '2026-01-02', "'1'", 0, 5, "'B'");
    await line('b1', 'B', 1, '2026-01-03', "'2'", 7, 0); await line('b2', 'B', 2, '2026-01-03', 'NULL', 0, 7); // one line without the number
    await line('c1', 'C', 1, '2026-01-04', "'3'", 9, 0); await line('c2', 'C', 2, '2026-02-04', "'3'", 0, 9);   // two dates
    const read = () => db.all(`SELECT entry_id, CAST(date AS VARCHAR) AS date, debit::INT AS d, credit::INT AS c, journal_id, description, voucher_text, reversed_by FROM journal_entries ORDER BY entry_id`);
    const before = await read();
    await migrate(db.conn, quiet);
    assert.deepEqual(await read(), before);
    assert.deepEqual((await db.all(`SELECT batch_id, reference FROM vouchers ORDER BY 1`)).map((r) => r.batch_id + ' ' + r.reference), ['A 1', 'B 2', 'C 3', 'C~2 3']);
    assert.deepEqual((await db.all(`SELECT entry_id FROM journal_entries WHERE batch_id = 'A' ORDER BY line_no`)).map((r) => r.entry_id), ['a2', 'a1']);
    const check = async () => (await db.all(`SELECT status, detail FROM integrity('X', '2026-01-01', '2026-12-31') WHERE check_name = 'Voucher Lines'`))[0];
    assert.equal((await check()).status, 'OK');
    await db.conn.run(`DELETE FROM vouchers WHERE batch_id = 'B'`);
    assert.deepEqual(await check(), { status: 'FAIL', detail: '2 line(s) without a voucher, 0 voucher(s) without lines' });
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
