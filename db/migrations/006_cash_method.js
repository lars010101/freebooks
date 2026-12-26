'use strict';
// 006 — cash method (docs/cash-method-spec.md §3).
//
// bills.booked_at: when the bill's cost was booked. Invoice method: the bill
//   date, set at approval. Cash method: NULL until paid (each payment books
//   its share), or the fiscal-year-end date once the year-end step books the
//   open remainder.
// bills.cash_lines: JSON of the journal lines approval built (and validated)
//   for a cash-method bill, so payments and the year-end step book exactly
//   those lines, proportionally.
//
// Backfill: every existing approved bill was booked at approval (the cash
// method wasn't implemented before), so booked_at = date.
exports.up = async ({ run, all }) => {
  const have = new Set((await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'bills'`)).map((c) => c.column_name));
  if (!have.has('booked_at')) await run(`ALTER TABLE bills ADD COLUMN booked_at DATE`);
  if (!have.has('cash_lines')) await run(`ALTER TABLE bills ADD COLUMN cash_lines VARCHAR`);
  await run(`UPDATE bills SET booked_at = CAST(date AS DATE) WHERE booked_at IS NULL AND status NOT IN ('draft', 'rejected')`);
};
