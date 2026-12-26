'use strict';
/**
 * freeBooks — language packs (#333, locales/README.md).
 *
 * The key is the English text itself: t('Switch company'). A pack
 * (locales/<code>.json) maps keys to that language; a missing key shows the
 * English. Placeholders are named: t('Approved {date} by {who}', {…}).
 * Plurals: one key "{n} token|{n} tokens" whose value has the language's
 * forms in Intl.PluralRules order (one|other for both English and Swedish).
 *
 * The language is the person's: the fb_lang cookie (Settings → Preferences),
 * else the browser's Accept-Language, else English. Each request's language
 * rides in AsyncLocalStorage, so page builders call t() without passing it.
 */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const DIR = path.join(__dirname, '..', '..', 'locales');
const als = new AsyncLocalStorage();
let _packs = null;

// ── Pseudo-language "qps" (test only) ──────────────────────────────────────
// Every catalog text, accented and ~40 % longer, in brackets: shows where a
// longer language would clip or overlap, and any text that isn't translated
// (it stays plain English). Generated from en.json; never stored.
const ACCENT = { a: 'å', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'î', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ṁ', n: 'ñ', o: 'ö', p: 'þ', r: 'ŕ', s: 'š', t: 'ţ', u: 'û', w: 'ŵ', y: 'ý', z: 'ž',
  A: 'Å', C: 'Ç', D: 'Ð', E: 'É', G: 'Ĝ', I: 'Î', L: 'Ļ', N: 'Ñ', O: 'Ö', S: 'Š', T: 'Ţ', U: 'Û', Y: 'Ý', Z: 'Ž' };
/** "Journal #voucher series": the same English word meant differently.
 *  The part after " #" is a note for translators; it is never shown. */
const bare = (k) => String(k).replace(/ #[^#{}|]*$/, '');
function pseudo(text) {
  return bare(text).split('|').map((form) => {
    let letters = 0;
    const body = form.replace(/(\{\w+\})|([A-Za-z])/g, (m, ph, ch) => { if (ph) return ph; letters++; return ACCENT[ch] || ch; });
    return '[' + body + ' ' + '~'.repeat(Math.max(1, Math.round(letters * 0.4))) + ']';
  }).join('|');
}
const PSEUDO = 'qps';
const pseudoListed = () => process.env.FREEBOOKS_I18N_PSEUDO === '1';

function packs() {
  if (_packs) return _packs;
  _packs = {};
  try {
    const en = JSON.parse(fs.readFileSync(path.join(DIR, 'en.json'), 'utf8'));
    const q = { _meta: { name: 'Pseudo-long (test)', code: PSEUDO } };
    for (const k of Object.keys(en)) q[k] = pseudo(k);
    _packs[PSEUDO] = q;
  } catch (e) { /* no catalog yet */ }
  for (const f of fs.readdirSync(DIR).filter((x) => /^[a-z]{2}(-[A-Z]{2})?\.json$/.test(x))) {
    const code = f.replace(/\.json$/, '');
    if (code === 'en') continue;   // en.json is the catalog of keys, not a translation
    try {
      const data = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      _packs[code] = data;
    } catch (e) { console.warn(`[i18n] ${f} could not be read: ${e.message}`); }
  }
  return _packs;
}
/** Languages offered: English plus every pack, with its own name. */
function languages() {
  return [{ code: 'en', name: 'English' }].concat(Object.entries(packs())
    .filter(([code]) => code !== PSEUDO || pseudoListed())
    .map(([code, p]) => ({ code, name: (p._meta && p._meta.name) || code })));
}
const has = (code) => code === 'en' || !!packs()[code];

function langFromRequest(req) {
  const m = /(?:^|;\s*)fb_lang=([a-zA-Z-]{2,5})/.exec((req && req.headers && req.headers.cookie) || '');
  if (m && has(m[1])) return m[1];
  for (const part of String((req && req.headers && req.headers['accept-language']) || '').split(',')) {
    const code = part.split(';')[0].trim();
    if (code === PSEUDO) continue;   // only on purpose (cookie), never from a browser
    if (has(code)) return code;
    const base = code.split('-')[0];
    if (has(base)) return base;
  }
  return 'en';
}
const current = () => (als.getStore() && als.getStore().lang) || 'en';

function fill(s, params) {
  return params ? String(s).replace(/\{(\w+)\}/g, (m, k) => (params[k] != null ? String(params[k]) : m)) : s;
}
/** Text for key in the current (or given) language. */
function t(key, params, lang) {
  const L = lang || current();
  const p = L !== 'en' ? packs()[L] : null;
  const v = p && typeof p[key] === 'string' && p[key] ? p[key] : bare(key);
  return fill(v, params);
}
/** Plural: key "one form|other form"; n picks the form. */
function tn(key, n, params, lang) {
  const L = lang || current();
  const p = L !== 'en' ? packs()[L] : null;
  const forms = String(p && p[key] ? p[key] : bare(key)).split('|');
  let i = 0;
  try { i = new Intl.PluralRules(L).select(n) === 'one' ? 0 : 1; } catch (e) { i = n === 1 ? 0 : 1; }
  return fill(forms[Math.min(i, forms.length - 1)], Object.assign({ n }, params));
}
/** Express middleware: the request's language for everything below it. */
function middleware(req, res, next) {
  const lang = langFromRequest(req);
  req.lang = lang;
  als.run({ lang }, next);
}
/** The browser's pack as a script: window.FB_LANG / FB_STRINGS. */
function clientScript(lang) {
  const p = lang !== 'en' ? packs()[lang] || {} : {};
  const strings = {};
  for (const [k, v] of Object.entries(p)) if (k !== '_meta' && typeof v === 'string' && v) strings[k] = v;
  return `window.FB_LANG=${JSON.stringify(lang)};window.FB_STRINGS=${JSON.stringify(strings)};`;
}

/** An Error whose message can be shown in the reader's language: English
 *  message for logs and the agent, key + values for the HTTP response. */
function te(key, params, props) {
  return Object.assign(new Error(fill(bare(key), params)), { tKey: key, tParams: params || null }, props || {});
}
/** The message of an error (or a plain text) in the current language. */
function tErr(e) {
  if (e && typeof e === 'object') return e.tKey ? t(e.tKey, e.tParams) : t(String(e.message || ''));
  return t(String(e == null ? '' : e));
}

module.exports = { te, tErr, pseudo, t, tn, middleware, langFromRequest, languages, clientScript, current, _reload: () => { _packs = null; } };
