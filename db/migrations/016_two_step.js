'use strict';
// 016 — two-step sign-in with an authenticator app (#349, 2026-12-14).
// totp_secret: base32, set while setting up and kept once confirmed
// (totp_enabled_at). totp_last_step: a code is accepted once.
// recovery_hashes: JSON array of SHA-256 of the unused recovery codes.
exports.up = async ({ run }) => {
  await run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret VARCHAR`);
  await run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMP`);
  await run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT`);
  await run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_hashes VARCHAR`);
};
