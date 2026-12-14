#!/usr/bin/env node
'use strict';
/**
 * freeBooks — language-pack coverage check (#333, locales/README.md).
 *
 *   node scripts/i18n-check.js           report per language; exit 1 on errors
 *   node scripts/i18n-check.js --write   also rewrite locales/en.json (the catalog)
 *
 * Keys come from the code: fbT('…'), fbTn('…'), FB.t('…'), FB.tn('…'),
 * t('…'), tn('…'), ta('…'); binding hints (hint: '…', shown capitalized);
 * and the labels of the shared menus (nav-registry.js, fb-core.js).
 * Errors: a pack that isn't valid JSON, a translation whose {placeholders}
 * differ from the English, a plural key with the wrong number of forms, or
 * locales/en.json out of date. Missing and unused keys are reported only.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOCALES = path.join(ROOT, 'locales');
const SOURCES = ['api/src', 'api/public'];

function files(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (/\.(js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
const unq = (s) => s.replace(/\\(['"\\])/g, '$1').replace(/\\n/g, '\n').replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function extract() {
  const keys = new Map();   // key → first place it is used
  const add = (k, where) => { if (k && !keys.has(k)) keys.set(k, where); };
  for (const f of SOURCES.flatMap(files)) {
    // Comments are not interface text: blank them out (keeping line numbers).
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
      .replace(/^\s*\/\/.*$/gm, '');
    const line = (i) => src.slice(0, i).split('\n').length;
    for (const re of [/(?<![\w.$])(?:fbTn?|FB\.tn?|tn?|ta)\(\s*'((?:[^'\\\n]|\\.)*)'/g, /(?<![\w.$])(?:fbTn?|FB\.tn?|tn?|ta)\(\s*"((?:[^"\\\n]|\\.)*)"/g]) {
      let m; while ((m = re.exec(src))) add(unq(m[1]), `${f}:${line(m.index)}`);
    }
    let m; const h = /\bhint:\s*'((?:[^'\\\n]|\\.)*)'/g;
    // Column lookup kinds (FB.list hint: 'account' etc.) are not shown text.
    const KINDS = new Set(['account', 'vat', 'partner', 'center', 'cf', 'currency', 'journal', 'wht', 'money']);
    while ((m = h.exec(src))) if (!KINDS.has(unq(m[1]))) add(cap(unq(m[1])), `${f}:${line(m.index)}`);
    if (/nav-registry\.js$|fb-core\.js$/.test(f)) {
      const l = /\blabel:\s*'((?:[^'\\\n]|\\.)*)'/g;
      while ((m = l.exec(src))) add(unq(m[1]), `${f}:${line(m.index)}`);
    }
  }
  return keys;
}

const placeholders = (s) => [...new Set((String(s).match(/\{\w+\}/g) || []))].sort().join(',');

function check({ write = false, quiet = false } = {}) {
  const keys = extract();
  const errors = [];
  const report = [];
  const catalog = {};
  [...keys.keys()].sort((a, b) => a.localeCompare(b)).forEach((k) => { catalog[k] = k; });
  const enPath = path.join(LOCALES, 'en.json');
  const enText = JSON.stringify(catalog, null, 2) + '\n';
  if (write) fs.writeFileSync(enPath, enText);
  else if (!fs.existsSync(enPath) || fs.readFileSync(enPath, 'utf8') !== enText) errors.push('locales/en.json is out of date: run node scripts/i18n-check.js --write');

  for (const f of fs.readdirSync(LOCALES).filter((x) => /^[a-z]{2}(-[A-Z]{2})?\.json$/.test(x) && x !== 'en.json')) {
    let pack;
    try { pack = JSON.parse(fs.readFileSync(path.join(LOCALES, f), 'utf8')); }
    catch (e) { errors.push(`${f}: not valid JSON (${e.message})`); continue; }
    const missing = [], unused = [];
    for (const k of keys.keys()) if (!(typeof pack[k] === 'string' && pack[k])) missing.push(k);
    for (const [k, v] of Object.entries(pack)) {
      if (k === '_meta') continue;
      if (!keys.has(k)) { unused.push(k); continue; }
      if (typeof v !== 'string' || !v) continue;
      if (placeholders(k) !== placeholders(v)) errors.push(`${f}: "${k}" → "${v}": placeholders differ (${placeholders(k) || 'none'} vs ${placeholders(v) || 'none'})`);
      if (k.includes('|') && v.split('|').length !== k.split('|').length) errors.push(`${f}: "${k}": needs ${k.split('|').length} plural forms separated by |`);
    }
    const done = keys.size - missing.length;
    report.push({ file: f, name: (pack._meta && pack._meta.name) || f, done, total: keys.size, missing, unused });
  }
  if (!quiet) {
    console.log(`${keys.size} texts in the interface.`);
    for (const r of report) {
      console.log(`\n${r.file} (${r.name}): ${r.done} of ${r.total} translated (${Math.round(100 * r.done / Math.max(1, r.total))} %)`);
      if (r.missing.length) console.log(`  missing (${r.missing.length}):\n` + r.missing.slice(0, process.argv.includes('--all') ? 1e9 : 25).map((k) => `    ${JSON.stringify(k)}   — ${keys.get(k)}`).join('\n') + (r.missing.length > 25 && !process.argv.includes('--all') ? `\n    … and ${r.missing.length - 25} more (--all lists them)` : ''));
      if (r.unused.length) console.log(`  unused (${r.unused.length}): ` + r.unused.slice(0, 10).map((k) => JSON.stringify(k)).join(', ') + (r.unused.length > 10 ? ' …' : ''));
    }
    if (errors.length) console.log('\nErrors:\n' + errors.map((e) => '  ' + e).join('\n'));
  }
  return { keys, errors, report };
}

module.exports = { check, extract };
if (require.main === module) {
  const { errors } = check({ write: process.argv.includes('--write') });
  process.exit(errors.length ? 1 : 0);
}
