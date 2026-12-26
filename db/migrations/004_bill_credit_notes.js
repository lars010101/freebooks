'use strict';
// 004 — supplier credit notes (docs/ap-credit-notes-spec.md §2).
//
// bills.doc_type: 'bill' | 'credit_note'. Existing rows are bills.
// bills.credits_bill_id: the bill a credit note corrects (nullable,
// informational + default allocation target).
//
// Additive: ADD COLUMN IF NOT EXISTS + a backfill of existing rows. DuckDB
// can't add a NOT NULL column with a default to a table that has indexes
// inside a transaction, so doc_type is nullable at the column level and
// every write path sets it; readers treat NULL as 'bill' (COALESCE).
exports.up = async ({ run, all }) => {
  const cols = await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'bills'`);
  const have = new Set(cols.map((c) => c.column_name));
  if (!have.has('doc_type')) await run(`ALTER TABLE bills ADD COLUMN doc_type VARCHAR DEFAULT 'bill'`);
  if (!have.has('credits_bill_id')) await run(`ALTER TABLE bills ADD COLUMN credits_bill_id VARCHAR`);
  await run(`UPDATE bills SET doc_type = 'bill' WHERE doc_type IS NULL`);
};
