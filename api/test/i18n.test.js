'use strict';
/**
 * freeBooks — language packs (#333, locales/README.md).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('../test-utils/helpers');
const i18n = require('../src/i18n');
const { check } = require('../../scripts/i18n-check');

test('the packs are consistent: placeholders, plurals, JSON, and en.json is current', () => {
  const { errors, report } = check({ quiet: true });
  assert.deepEqual(errors, []);
  const sv = report.find((r) => r.file === 'sv.json');
  assert.ok(sv && sv.done > 0, 'Swedish is there');
});

test('t / tn: translation, English fallback, placeholders, plurals', () => {
  assert.equal(i18n.t('Switch company', null, 'sv'), 'Byt företag');
  assert.equal(i18n.t('Switch company', null, 'en'), 'Switch company');
  assert.equal(i18n.t('A text no pack has', null, 'sv'), 'A text no pack has', 'missing → English');
  assert.equal(i18n.t('Go to {page}', { page: 'Inkorg' }, 'sv'), 'Gå till Inkorg');
  assert.equal(i18n.tn('{n} row|{n} rows', 1, null, 'en'), '1 row');
  assert.equal(i18n.tn('{n} row|{n} rows', 3, null, 'en'), '3 rows');
});

test('the language comes from the cookie, else the browser, else English', () => {
  const req = (h) => ({ headers: h });
  assert.equal(i18n.langFromRequest(req({ cookie: 'x=1; fb_lang=sv' })), 'sv');
  assert.equal(i18n.langFromRequest(req({ 'accept-language': 'sv-SE,sv;q=0.9,en;q=0.8' })), 'sv');
  assert.equal(i18n.langFromRequest(req({ 'accept-language': 'fr-FR' })), 'en', 'no French pack → English');
  assert.equal(i18n.langFromRequest(req({ cookie: 'fb_lang=xx', 'accept-language': 'sv' })), 'sv', 'an unknown choice falls through');
  assert.ok(i18n.languages().some((l) => l.code === 'sv' && l.name === 'Svenska'));
});

let srv;
before(async () => { srv = await startTestServer(); });
after(async () => { await srv.cleanup(); });

test('pages are rendered in the person’s language, and the browser gets its pack', async () => {
  let r = await fetch(srv.baseUrl + '/locales/active.js', { headers: { Cookie: 'fb_lang=sv' } });
  const js = await r.text();
  assert.match(js, /window\.FB_LANG="sv"/);
  assert.match(js, /"Switch company":"Byt företag"/);
  r = await fetch(srv.baseUrl + '/locales/active.js', { headers: { 'Accept-Language': 'en' } });
  assert.match(await r.text(), /window\.FB_LANG="en";window\.FB_STRINGS=\{\}/);
});

test('the test language qps: longer, placeholders and plural forms kept, only on purpose', () => {
  const p = i18n.pseudo('Go to {page}');
  assert.match(p, /^\[.*\{page\}.*~+\]$/);
  assert.ok(p.length > 'Go to {page}'.length * 1.3, 'clearly longer');
  assert.equal(i18n.pseudo('{n} row|{n} rows').split('|').length, 2);
  assert.equal(i18n.t('Switch company', null, 'qps').startsWith('['), true);
  assert.equal(i18n.langFromRequest({ headers: { cookie: 'fb_lang=qps' } }), 'qps', 'chosen on purpose');
  assert.equal(i18n.langFromRequest({ headers: { 'accept-language': 'qps' } }), 'en', 'never from a browser');
  assert.ok(!i18n.languages().some((l) => l.code === 'qps'), 'not offered unless FREEBOOKS_I18N_PSEUDO=1');
});
