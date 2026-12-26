'use strict';
/**
 * freeBooks — secret settings encrypted at rest (#340).
 *
 * API keys in `settings` are stored as "enc:v1:<iv>:<tag>:<data>" (AES-256-GCM,
 * base64). The key comes from FREEBOOKS_SECRET_KEY (any text; hashed to 32
 * bytes) or a key file OUTSIDE the data folder — FREEBOOKS_SECRET_KEY_FILE,
 * default ~/.config/freebooks/secret.key — created 0600 on first use. So the
 * database and its backups alone don't give the keys away.
 *
 * db.query decrypts values on the way out of queries that read `settings`;
 * responses still mask them (ai.attr.list / settings.get).
 */
const { te } = require('./i18n');   // #333: messages in the reader's language
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SECRET_KEYS = new Set(['llm_api_key', 'llm_vision_api_key', 'fx_provider_api_key']);
const PREFIX = 'enc:v1:';

function keyFilePath() {
  return process.env.FREEBOOKS_SECRET_KEY_FILE || path.join(os.homedir(), '.config', 'freebooks', 'secret.key');
}
let _key = null;
function key() {
  if (_key) return _key;
  if (process.env.FREEBOOKS_SECRET_KEY) {
    _key = crypto.createHash('sha256').update(process.env.FREEBOOKS_SECRET_KEY).digest();
    return _key;
  }
  const f = keyFilePath();
  try {
    _key = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64');
    if (_key.length !== 32) throw te('{f} does not hold a 32-byte key', { f });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const k = crypto.randomBytes(32);
    fs.writeFileSync(f, k.toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    console.log(`[secrets] created the key for stored API keys: ${f} — keep it with your backups, apart from them`);
    _key = k;
  }
  return _key;
}

const isEncrypted = (v) => typeof v === 'string' && v.startsWith(PREFIX);
function encrypt(plain) {
  if (plain == null || plain === '' || isEncrypted(plain)) return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join(':');
}
let warned = false;
function decrypt(v) {
  if (!isEncrypted(v)) return v;
  try {
    const [iv, tag, data] = v.slice(PREFIX.length).split(':').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch (e) {
    if (!warned) { warned = true; console.warn(`[secrets] a stored API key can't be decrypted with this key (${process.env.FREEBOOKS_SECRET_KEY ? 'FREEBOOKS_SECRET_KEY' : keyFilePath()}): enter it again in Settings → AI / Bookkeeping`); }
    return '';
  }
}
/** Store-side: the value to write for a settings key. */
const forStore = (k, v) => (SECRET_KEYS.has(k) ? encrypt(v) : v);
/** Read-side: decrypt in rows from a settings query (in place). */
function revealRows(rows) {
  for (const r of rows) for (const c in r) if (isEncrypted(r[c])) r[c] = decrypt(r[c]);
  return rows;
}
/** Start-up: encrypt secrets still stored in plain text. */
async function encryptExisting({ query, exec }) {
  const rows = await query(`SELECT company_id, key, value FROM settings WHERE key IN ('${[...SECRET_KEYS].join("','")}') AND value <> '' AND value NOT LIKE '${PREFIX}%'`, {}, { raw: true });
  for (const r of rows) {
    await exec(`UPDATE settings SET value = @v WHERE company_id = @c AND key = @k`, { v: encrypt(r.value), c: r.company_id, k: r.key });
  }
  if (rows.length) console.log(`[secrets] encrypted ${rows.length} stored API key(s)`);
  return rows.length;
}

module.exports = { SECRET_KEYS, encrypt, decrypt, isEncrypted, forStore, revealRows, encryptExisting, keyFilePath };
