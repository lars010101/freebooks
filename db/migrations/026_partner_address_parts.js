'use strict';
// 026 — a partner's address in parts (#1): postal code, city, state/province
// and country (two letters) beside the street address. Addresses entered
// before stay whole in `address`: splitting them would be a guess.
exports.up = async ({ run }) => {
  for (const c of ['postal_code', 'city', 'state', 'country']) await run(`ALTER TABLE partners ADD COLUMN IF NOT EXISTS ${c} VARCHAR`);
};
