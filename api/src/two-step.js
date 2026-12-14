'use strict';
/**
 * freeBooks — two-step sign-in with an authenticator app (#349).
 * TOTP per RFC 6238 (SHA-1, 6 digits, 30 s), checked one step either side;
 * each code works once. Ten recovery codes, shown once, stored hashed.
 * Nothing leaves this machine: the QR code is drawn here.
 */
const crypto = require('crypto');
const { query, exec } = require('./db');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of clean) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function codeAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const stepNow = () => Math.floor(Date.now() / 30000);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normRecovery = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A matching step, or null (one step either side, never one used before). */
function matchStep(secret, code, lastStep) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const now = stepNow();
  for (const s of [now, now - 1, now + 1]) {
    if (lastStep != null && s <= Number(lastStep)) continue;
    if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(c))) return s;
  }
  return null;
}

/** Check a code (or a recovery code) for a person with two-step on. */
async function verify(email, code) {
  const [u] = await query(`SELECT totp_secret, totp_last_step, recovery_hashes FROM users WHERE email = @e AND totp_enabled_at IS NOT NULL`, { e: email });
  if (!u) return false;
  const step = matchStep(u.totp_secret, code, u.totp_last_step);
  if (step != null) {
    await exec(`UPDATE users SET totp_last_step = @s WHERE email = @e`, { s: step, e: email });
    return true;
  }
  const r = normRecovery(code);
  if (r.length === 10) {
    const list = JSON.parse(u.recovery_hashes || '[]');
    const i = list.indexOf(sha(r));
    if (i >= 0) {
      list.splice(i, 1);
      await exec(`UPDATE users SET recovery_hashes = @h WHERE email = @e`, { h: JSON.stringify(list), e: email });
      console.warn(`[signin] ${email} used a recovery code (${list.length} left)`);
      return true;
    }
  }
  return false;
}

async function isOn(email) {
  return (await query(`SELECT 1 FROM users WHERE email = @e AND totp_enabled_at IS NOT NULL`, { e: email })).length > 0;
}
async function recoveryLeft(email) {
  const [u] = await query(`SELECT recovery_hashes FROM users WHERE email = @e`, { e: email });
  return u ? JSON.parse(u.recovery_hashes || '[]').length : 0;
}

/** Start setting up: a new secret (not on until confirmed). */
async function begin(email) {
  const secret = b32encode(crypto.randomBytes(20));
  await exec(`UPDATE users SET totp_secret = @s, totp_enabled_at = NULL, totp_last_step = NULL, recovery_hashes = NULL WHERE email = @e`, { s: secret, e: email });
  return secret;
}
function otpauthUri(email, secret) {
  return `otpauth://totp/${encodeURIComponent('freeBooks:' + email)}?secret=${secret}&issuer=freeBooks&algorithm=SHA1&digits=6&period=30`;
}
function qrSvg(text) {
  const qrcode = require('qrcode-generator');
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}
function makeRecoveryCodes() {
  return Array.from({ length: 10 }, () => {
    const s = b32encode(crypto.randomBytes(7)).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
    return s.slice(0, 5) + '-' + s.slice(5);
  });
}
/** Confirm with a first code: two-step is on; returns the recovery codes (shown once). */
async function confirm(email, code) {
  const [u] = await query(`SELECT totp_secret FROM users WHERE email = @e AND totp_secret IS NOT NULL AND totp_enabled_at IS NULL`, { e: email });
  if (!u) return null;
  const step = matchStep(u.totp_secret, code, null);
  if (step == null) return null;
  const codes = makeRecoveryCodes();
  await exec(`UPDATE users SET totp_enabled_at = now(), totp_last_step = @s, recovery_hashes = @h WHERE email = @e`,
    { s: step, h: JSON.stringify(codes.map((c) => sha(normRecovery(c)))), e: email });
  return codes;
}
async function turnOff(email) {
  await exec(`UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_hashes = NULL WHERE email = @e`, { e: email });
}

// ── The step between password and session (in memory, 5 minutes) ──────────
const pending = new Map();   // sha(id) → { email, mustChange, until, tries }
function startPending(email, mustChange) {
  const id = crypto.randomBytes(24).toString('base64url');
  pending.set(sha(id), { email, mustChange, until: Date.now() + 5 * 60000, tries: 0 });
  for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k);
  return id;
}
function getPending(id) {
  const p = id && pending.get(sha(id));
  return p && p.until > Date.now() ? p : null;
}
function endPending(id) { if (id) pending.delete(sha(id)); }

module.exports = { codeAt, stepNow, b32encode, b32decode, matchStep, verify, isOn, recoveryLeft, begin, otpauthUri, qrSvg, confirm, turnOff,
  startPending, getPending, endPending, PENDING_COOKIE: 'fb_2step' };
