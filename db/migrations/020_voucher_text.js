'use strict';
// 020 — a voucher's own text (2026-12-25), beside the texts of its lines: it
// was only used to fill in lines without one, and lost when every line had one.
// The same on every line of the voucher; NULL on vouchers from before.
exports.up = async ({ run }) => {
  await run(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS voucher_text VARCHAR`);
};
