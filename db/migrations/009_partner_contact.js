'use strict';
// 009 — partner contact details (partner form page, 2026-12-08).
//
// partners.address (free text, may hold several lines) and partners.email:
// where a customer's invoices go (receivables-spec §3), and a vendor's
// contact. Additive and safe on a fresh database.
exports.up = async ({ run, all }) => {
  const have = new Set((await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'partners'`)).map((c) => c.column_name));
  if (!have.has('address')) await run(`ALTER TABLE partners ADD COLUMN address VARCHAR`);
  if (!have.has('email')) await run(`ALTER TABLE partners ADD COLUMN email VARCHAR`);
};
