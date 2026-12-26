'use strict';
// 024 — vouchers as a header with lines (#17, 2026-12-27). What belongs to the
// voucher as a whole (date, number, journal, text, source, who and when) was
// repeated on every line; it now has one row in `vouchers`. `journal_entries`
// stays as a read-only view of the two together, with the same columns, so
// everything that reads it is unchanged. Writes go through api/src/db.js.
//
// No foreign key from line to voucher: DuckDB's COPY FROM DATABASE, which
// makes the backups, fails on one. Integrity's "Voucher Lines" check looks
// for lines without a voucher instead.
//
// Lines of one voucher that disagreed on date, journal, number or source
// (possible from an old import) become a voucher each, so every line keeps
// what it had and no report changes.
exports.up = async ({ run, all }) => {
  const isTable = await all(`SELECT 1 FROM duckdb_tables() WHERE schema_name = 'main' AND table_name = 'journal_entries'`);
  if (!isTable.length) return;

  await run(`CREATE TABLE vouchers (
    company_id VARCHAR NOT NULL,
    batch_id VARCHAR NOT NULL,
    date DATE NOT NULL,
    journal_id VARCHAR,
    reference VARCHAR,
    voucher_text VARCHAR,
    "source" VARCHAR NOT NULL,
    reverses VARCHAR,
    reversed_by VARCHAR,
    created_by VARCHAR,
    created_at TIMESTAMP DEFAULT(now()) NOT NULL,
    PRIMARY KEY (company_id, batch_id)
  )`);
  await run(`CREATE TABLE voucher_lines (
    company_id VARCHAR NOT NULL,
    batch_id VARCHAR NOT NULL,
    line_no INTEGER NOT NULL,
    entry_id VARCHAR NOT NULL UNIQUE,
    account_code VARCHAR NOT NULL,
    debit DECIMAL(18,4) DEFAULT(0) NOT NULL,
    credit DECIMAL(18,4) DEFAULT(0) NOT NULL,
    currency VARCHAR NOT NULL,
    fx_rate DECIMAL(18,6) DEFAULT(1.0) NOT NULL,
    debit_home DECIMAL(18,4) DEFAULT(0) NOT NULL,
    credit_home DECIMAL(18,4) DEFAULT(0) NOT NULL,
    vat_code VARCHAR,
    vat_amount DECIMAL(18,4) DEFAULT(0),
    vat_amount_home DECIMAL(18,4) DEFAULT(0),
    net_amount DECIMAL(18,4) DEFAULT(0),
    net_amount_home DECIMAL(18,4) DEFAULT(0),
    wht_code VARCHAR,
    wht_amount DECIMAL(18,4) DEFAULT(0),
    wht_amount_home DECIMAL(18,4) DEFAULT(0),
    description VARCHAR,
    cost_center VARCHAR,
    profit_center VARCHAR,
    bill_id VARCHAR,
    PRIMARY KEY (company_id, batch_id, line_no)
  )`);

  // Each line with the voucher it belongs to (part 1 keeps the voucher's id).
  await run(`CREATE TEMP TABLE _v24 AS
    WITH filled AS (
      SELECT *, COALESCE(line_no, 1000000) AS ord,
        COALESCE(journal_id, MAX(journal_id) OVER b) AS j, COALESCE(reference, MAX(reference) OVER b) AS r
      FROM journal_entries WINDOW b AS (PARTITION BY company_id, batch_id)),
    parts AS (
      SELECT *, MIN(ord) OVER (PARTITION BY company_id, batch_id, date, j, r, "source") AS part_first FROM filled),
    ranked AS (
      SELECT *, DENSE_RANK() OVER (PARTITION BY company_id, batch_id ORDER BY part_first, date, j, r, "source") AS part FROM parts)
    SELECT * REPLACE (CASE WHEN part = 1 THEN batch_id ELSE batch_id || '~' || part END AS batch_id, j AS journal_id, r AS reference,
        CASE WHEN ROW_NUMBER() OVER (PARTITION BY entry_id ORDER BY company_id, batch_id, ord) = 1 THEN entry_id ELSE uuid()::VARCHAR END AS entry_id)
    FROM ranked`);
  await run(`INSERT INTO vouchers
    SELECT company_id, batch_id, MIN(date), MIN(journal_id), MIN(reference), ARG_MIN(voucher_text, ord), MIN("source"),
      MIN(reverses), MIN(reversed_by), ARG_MIN(created_by, ord), MIN(created_at)
    FROM _v24 GROUP BY company_id, batch_id`);
  const cols = `account_code, debit, credit, currency, fx_rate, debit_home, credit_home, vat_code, vat_amount, vat_amount_home,
      net_amount, net_amount_home, wht_code, wht_amount, wht_amount_home, description, cost_center, profit_center, bill_id`;
  await run(`INSERT INTO voucher_lines (company_id, batch_id, line_no, entry_id, ${cols})
    SELECT company_id, batch_id, ROW_NUMBER() OVER (PARTITION BY company_id, batch_id ORDER BY ord, entry_id), entry_id, ${cols} FROM _v24
    ORDER BY company_id, batch_id, ord`);

  // Nothing may be lost: the old table goes only when the new ones hold the same.
  const sum = `COUNT(*) AS n, SUM(debit) AS d, SUM(credit) AS c, SUM(debit_home) AS dh, SUM(credit_home) AS ch, SUM(vat_amount_home) AS v`;
  const key = (r) => ['n', 'd', 'c', 'dh', 'ch', 'v'].map((k) => String(r[k])).join('|');
  const [was] = await all(`SELECT ${sum} FROM journal_entries`);
  const [now] = await all(`SELECT ${sum} FROM voucher_lines JOIN vouchers USING (company_id, batch_id)`);
  if (key(was) !== key(now)) throw new Error(`the vouchers don't add up after the conversion (${key(was)} / ${key(now)})`);

  await run('DROP TABLE _v24');
  await run('DROP TABLE journal_entries');
  // Also in db/views.sql, applied at every start; here for the migrations after this one.
  await run(`CREATE VIEW journal_entries AS
    SELECT l.*, v.date, v.journal_id, v.reference, v.voucher_text, v."source", v.reverses, v.reversed_by, v.created_by, v.created_at
    FROM voucher_lines l JOIN vouchers v ON v.company_id = l.company_id AND v.batch_id = l.batch_id`);
};
