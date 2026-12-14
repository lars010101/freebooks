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

function packs() {
  if (_packs) return _packs;
  _packs = {};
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
  return [{ code: 'en', name: 'English' }].concat(Object.entries(packs()).map(([code, p]) => ({ code, name: (p._meta && p._meta.name) || code })));
}
const has = (code) => code === 'en' || !!packs()[code];

function langFromRequest(req) {
  const m = /(?:^|;\s*)fb_lang=([a-zA-Z-]{2,5})/.exec((req && req.headers && req.headers.cookie) || '');
  if (m && has(m[1])) return m[1];
  for (const part of String((req && req.headers && req.headers['accept-language']) || '').split(',')) {
    const code = part.split(';')[0].trim();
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
  const v = p && typeof p[key] === 'string' && p[key] ? p[key] : key;
  return fill(v, params);
}
/** Plural: key "one form|other form"; n picks the form. */
function tn(key, n, params, lang) {
  const L = lang || current();
  const p = L !== 'en' ? packs()[L] : null;
  const forms = String(p && p[key] ? p[key] : key).split('|');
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

module.exports = { t, tn, middleware, langFromRequest, languages, clientScript, current, _reload: () => { _packs = null; } };
