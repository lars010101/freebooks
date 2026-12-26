'use strict';
/**
 * A crash or power cut right after an upgrade must not cost the books
 * (2026-12-26): DuckDB could not replay its change log when a migration had
 * added a column, and the database did not open again.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { migrate } = require('../../db/migrate');

const REAL = path.resolve(__dirname, '../../db/migrations');
const quiet = { log: () => {}, warn: () => {} };

async function open(file) {
  const instance = await DuckDBInstance.create(file);
  const conn = await instance.connect();
  return { conn, close: () => { conn.closeSync(); instance.closeSync(); } };
}
/** The files as a crash would leave them: copied while the database is open. */
function crash(file, to) {
  fs.copyFileSync(file, to);
  if (fs.existsSync(file + '.wal')) fs.copyFileSync(file + '.wal', to + '.wal');
}
const book = async (conn, id) => {
  await conn.run(`INSERT INTO vouchers (company_id, batch_id, date, source, reference, journal_id) VALUES ('X', '${id}', '2026-01-02', 'manual', '${id}', 'J')`);
  await conn.run(`INSERT INTO voucher_lines (company_id, entry_id, batch_id, line_no, account_code, debit, credit, currency) VALUES ('X', '${id}', '${id}', 1, '1930', 5, 0, 'SEK')`);
};
const count = async (conn) => Number((await conn.runAndReadAll('SELECT count(*) AS n FROM journal_entries')).getRowObjects()[0].n);

for (const from of ['a new database', 'an upgraded one']) {
  test(`${from} opens again after a crash, with what was booked since`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-crash-'));
    const file = path.join(dir, 'books.duckdb');
    try {
      if (from === 'an upgraded one') {
        const old = path.join(dir, 'migrations'); fs.mkdirSync(old);
        for (const f of fs.readdirSync(REAL)) if (Number(f.slice(0, 3)) < 20) fs.copyFileSync(path.join(REAL, f), path.join(old, f));
        const db = await open(file);
        await migrate(db.conn, { ...quiet, migrationsDir: old }).catch((e) => assert.match(e.message, /views\/macros/));
        await db.conn.run('CHECKPOINT');
        db.close();
      }
      const db = await open(file);
      await migrate(db.conn, quiet);
      await book(db.conn, '00001');
      crash(file, path.join(dir, 'after.duckdb'));
      db.close();

      const again = await open(path.join(dir, 'after.duckdb'));
      assert.equal(await count(again.conn), 1);
      await migrate(again.conn, quiet);
      await book(again.conn, '00002');
      assert.equal(await count(again.conn), 2);
      again.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
