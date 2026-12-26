'use strict';
// 019 — a supplier's usual cost center (2026-12-24): filled in on its new
// bills and on statement lines booked to its expense account.
exports.up = async ({ run }) => {
  await run(`ALTER TABLE partners ADD COLUMN IF NOT EXISTS default_cost_center VARCHAR`);
};
