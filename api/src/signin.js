'use strict';
/**
 * freeBooks — sign-in: accounts, sessions, brute-force brakes
 * (docs/sign-in-spec.md; #334, #335, #346).
 *
 * Passwords: scrypt (Node's crypto), stored "scrypt$N$r$p$salt$hash".
 * Sessions: a random 32-byte id in an HttpOnly, SameSite=Strict cookie; only
 * its SHA-256 is stored. They end after `idleHours` unused or `maxDays` in all
 * (install settings in auth-settings.json next to the database).
 */
const { t } = require('./i18n');   // #333: messages in the person's language
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query, exec, DB_PATH } = require('./db');

const COOKIE = 'fb_session';
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

// ── Settings ────────────────────────────────────────────────────────────────
const DEFAULTS = { idleHours: 12, maxDays: 14 };
function settingsPath() { return path.join(path.dirname(DB_PATH), 'auth-settings.json'); }
function getSettings() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) || {}; } catch (e) { /* defaults */ }
  const n = (v, d, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
  return { idleHours: n(c.idleHours, DEFAULTS.idleHours, 1, 24 * 30), maxDays: n(c.maxDays, DEFAULTS.maxDays, 1, 365) };
}
function setSettings({ idleHours, maxDays }) {
  const cur = getSettings();
  const bad = (m) => Object.assign(new Error(m), { code: 'INVALID_INPUT' });
  if (idleHours !== undefined) {
    const v = Number(idleHours);
    if (!Number.isInteger(v) || v < 1 || v > 720) throw bad('Hours unused must be a whole number from 1 to 720');
    cur.idleHours = v;
  }
  if (maxDays !== undefined) {
    const v = Number(maxDays);
    if (!Number.isInteger(v) || v < 1 || v > 365) throw bad('Days in all must be a whole number from 1 to 365');
    cur.maxDays = v;
  }
  fs.writeFileSync(settingsPath(), JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
  return getSettings();
}

// ── Passwords ───────────────────────────────────────────────────────────────
// The most common passwords (a short list: length ≥ 10 already removes most).
const COMMON = new Set(['1234567890', '0123456789', 'qwertyuiop', 'password1', 'password12', 'password123', 'password1234',
  'iloveyou12', 'qwerty1234', 'qwerty12345', '1q2w3e4r5t', '1qaz2wsx3edc', 'asdfghjkl1', 'aaaaaaaaaa', '1111111111',
  'abcdefghij', 'abc1234567', 'letmein123', 'welcome123', 'sommar2026', 'sommar2025', 'losenord12', 'lösenord12',
  'changeme12', 'administrator', 'freebooks1', 'freebooks123', 'passw0rd12', 'football12', 'princess12']);
function checkPasswordRules(pw) {
  const s = String(pw || '');
  if (s.length < 10) return t('Use at least 10 characters.');
  if (s.length > 200) return t('Use at most 200 characters.');
  if (COMMON.has(s.toLowerCase())) return t('That password is too common; choose another.');
  return null;
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([^$]+)\$([^$]+)$/.exec(String(stored || ''));
  if (!m) return false;
  const want = Buffer.from(m[5], 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(m[4], 'base64'), want.length, { N: +m[1], r: +m[2], p: +m[3], maxmem: SCRYPT.maxmem });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// Spent on unknown emails too, so the answer time doesn't tell whether one exists.
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));

// ── Accounts ────────────────────────────────────────────────────────────────
const norm = (e) => String(e || '').trim().toLowerCase();
async function hasAccounts() {
  return (await query(`SELECT 1 FROM users WHERE password_hash IS NOT NULL AND disabled_at IS NULL LIMIT 1`)).length > 0;
}
async function getUser(email) {
  return (await query(`SELECT * FROM users WHERE email = @e LIMIT 1`, { e: norm(email) }))[0] || null;
}
async function setPassword(email, pw, { mustChange = false } = {}) {
  const e = norm(email);
  const h = hashPassword(pw);
  if (await getUser(e)) {
    await exec(`UPDATE users SET password_hash = @h, must_change_password = @m, disabled_at = NULL WHERE email = @e`, { h, m: mustChange, e });
  } else {
    await exec(`INSERT INTO users (email, password_hash, must_change_password) VALUES (@e, @h, @m)`, { e, h, m: mustChange });
  }
}

/** First run: the owner account, owner of every company ('*'). */
async function createOwner(email, pw) {
  const e = norm(email);
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw Object.assign(new Error(t('Give an email address.')), { code: 'INVALID_INPUT' });
  const rule = checkPasswordRules(pw);
  if (rule) throw Object.assign(new Error(rule), { code: 'INVALID_INPUT' });
  if (await hasAccounts()) throw Object.assign(new Error(t('The owner account already exists.')), { code: 'CONFLICT' });
  await setPassword(e, pw);
  const has = await query(`SELECT 1 FROM user_permissions WHERE email = @e AND company_id = '*' AND role = 'owner' LIMIT 1`, { e });
  if (!has.length) {
    await exec(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES (@e, '*', 'owner', now(), 'setup')`, { e });
  }
  try { require('./auth').clearPermCache && require('./auth').clearPermCache(); } catch (e2) { /* */ }
  return e;
}

// ── Brute-force brakes (in memory) ──────────────────────────────────────────
const fails = new Map();     // key → { n, first, until }
const HOUR = 3600 * 1000;
function brake(key) {
  const f = fails.get(key);
  if (!f) return 0;
  if (Date.now() - f.first > HOUR) { fails.delete(key); return 0; }
  if (f.lockedUntil && Date.now() < f.lockedUntil) return f.lockedUntil - Date.now();
  if (f.n < 5) return 0;
  const wait = Math.min(60, 2 ** (f.n - 5)) * 1000;
  return Math.max(0, f.last + wait - Date.now());
}
function failed(key, isEmail) {
  const now = Date.now();
  const f = fails.get(key) && now - fails.get(key).first <= HOUR ? fails.get(key) : { n: 0, first: now };
  f.n++; f.last = now;
  if (isEmail && f.n >= 20 && !f.lockedUntil) {
    f.lockedUntil = now + 15 * 60 * 1000;
    console.warn(`[signin] ${key} locked for 15 minutes after ${f.n} failed sign-ins`);
  }
  fails.set(key, f);
}

/** Check a sign-in. Returns { email } or throws with a plain message. */
async function signIn(email, pw, ip) {
  const e = norm(email);
  const wait = Math.max(brake('email:' + e), brake('ip:' + ip));
  if (wait > 0) throw Object.assign(new Error(t('Too many tries. Wait {n} seconds and try again.', { n: Math.ceil(wait / 1000) })), { code: 'RATE_LIMITED' });
  const u = await getUser(e);
  const ok = verifyPassword(pw, u && !u.disabled_at && u.password_hash ? u.password_hash : DUMMY_HASH) && !!(u && u.password_hash && !u.disabled_at);
  if (!ok) {
    failed('email:' + e, true); failed('ip:' + ip, false);
    throw Object.assign(new Error(t('Wrong email or password.')), { code: 'UNAUTHENTICATED' });
  }
  fails.delete('email:' + e);
  await exec(`UPDATE users SET last_login_at = now() WHERE email = @e`, { e });
  return { email: e, mustChange: !!u.must_change_password };
}

// ── Sessions ────────────────────────────────────────────────────────────────
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
async function createSession(email, userAgent) {
  const id = crypto.randomBytes(32).toString('base64url');
  const { maxDays } = getSettings();
  await exec(`INSERT INTO sessions (id_hash, email, expires_at, user_agent)
              VALUES (@h, @e, now() + to_days(CAST(@d AS INTEGER)), @ua)`, { h: sha(id), e: norm(email), d: maxDays, ua: String(userAgent || '').slice(0, 200) });
  return id;
}
const lastTouch = new Map();   // id_hash → ms; last_seen_at is written at most once a minute
async function resolveSession(id) {
  if (!id) return null;
  const h = sha(id);
  const { idleHours } = getSettings();
  const rows = await query(`SELECT s.email, u.must_change_password FROM sessions s JOIN users u ON u.email = s.email
    WHERE s.id_hash = @h AND s.expires_at > now() AND s.last_seen_at > now() - to_hours(CAST(@i AS INTEGER)) AND u.disabled_at IS NULL LIMIT 1`, { h, i: idleHours });
  if (!rows.length) return null;
  if (Date.now() - (lastTouch.get(h) || 0) > 60000) {
    lastTouch.set(h, Date.now());
    await exec(`UPDATE sessions SET last_seen_at = now() WHERE id_hash = @h`, { h });
  }
  return { email: rows[0].email, mustChange: !!rows[0].must_change_password };
}
async function endSession(id) { if (id) await exec(`DELETE FROM sessions WHERE id_hash = @h`, { h: sha(id) }); }
async function endOtherSessions(email, keepId) {
  await exec(`DELETE FROM sessions WHERE email = @e AND id_hash <> @k`, { e: norm(email), k: keepId ? sha(keepId) : '' });
}

function readCookie(req, name = COOKIE) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function sessionCookie(req, id) {
  const { maxDays } = getSettings();
  const secure = !!req.secure;   // from a proxy on loopback only (trust proxy, #336)
  return `${COOKIE}=${encodeURIComponent(id)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxDays * 86400}${secure ? '; Secure' : ''}`;
}
function clearCookie() { return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`; }

// ── Setup code (first run from another machine) ─────────────────────────────
const SETUP_CODE = crypto.randomBytes(6).toString('hex');

module.exports = {
  COOKIE, getSettings, setSettings, checkPasswordRules, hashPassword, verifyPassword,
  hasAccounts, getUser, setPassword, createOwner, signIn,
  createSession, resolveSession, endSession, endOtherSessions,
  readCookie, sessionCookie, clearCookie, SETUP_CODE, norm,
};
