'use strict';
// 022 — each voucher line's number within its voucher (2026-12-26): the order
// it was entered in, and what lets the database refuse a second voucher with
// the same number (the unique key: migrate.js, ensureVoucherKey).
exports.up = async ({ run }) => {
  await run(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS line_no INTEGER`);
  await run(`UPDATE journal_entries SET line_no = x.n FROM (
    SELECT entry_id AS id, ROW_NUMBER() OVER (PARTITION BY company_id, batch_id ORDER BY rowid) AS n FROM journal_entries) x
    WHERE x.id = journal_entries.entry_id`);
};
