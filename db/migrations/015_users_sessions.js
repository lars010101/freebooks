'use strict';
// 015 — sign-in (#334/#335, docs/sign-in-spec.md, 2026-12-13).
//
// users: a person who can sign in (roles per company stay in
// user_permissions). sessions: signed-in browsers; only the SHA-256 of the
// session id is stored.
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS users (
    email VARCHAR PRIMARY KEY,
    password_hash VARCHAR,
    must_change_password BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT now(),
    last_login_at TIMESTAMP,
    disabled_at TIMESTAMP
  )`);
  await run(`CREATE TABLE IF NOT EXISTS sessions (
    id_hash VARCHAR PRIMARY KEY,
    email VARCHAR NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    last_seen_at TIMESTAMP DEFAULT now(),
    expires_at TIMESTAMP NOT NULL,
    user_agent VARCHAR
  )`);
};
