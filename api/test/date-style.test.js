'use strict';
/**
 * freeBooks — per-user date style (docs/UI.md — Dates, 2026-12-07).
 *
 * fb-core.js formats every on-screen date in one of three styles: ISO,
 * day first, month first. Unset, it follows the browser's own date order.
 * Loaded into a bare vm with a stub DOM: only the formatter is under test.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(locale, stored) {
  const store = new Map(stored ? [['fb-date-style', stored]] : []);
  const noop = () => {};
  const el = () => ({ addEventListener: noop, setAttribute: noop, removeAttribute: noop, appendChild: noop, style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, querySelectorAll: () => [], querySelector: () => null, getAttribute: () => null });
  const document = Object.assign(el(), {
    readyState: 'complete', documentElement: el(), body: el(), head: el(),
    createElement: el, getElementById: () => null,
  });
  const RealDTF = Intl.DateTimeFormat;
  const ctx = {
    document, console, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, URLSearchParams,
    location: { pathname: '/test/x', search: '', hash: '' },
    navigator: { language: locale, platform: '' },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    Intl: Object.assign({}, Intl, { DateTimeFormat: function (l, o) { return new RealDTF(l || locale, o); } }),
    addEventListener: noop, removeEventListener: noop, fetch: () => new Promise(noop),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'fb-core.js'), 'utf8'), ctx);
  return { FB: ctx.FB, store };
}

test('unset style follows the browser date order', () => {
  assert.equal(load('en-US').FB.date.style(), 'mdy');
  assert.equal(load('en-GB').FB.date.style(), 'dmy');
  assert.equal(load('en-SG').FB.date.style(), 'dmy');
  assert.equal(load('sv-SE').FB.date.style(), 'iso');
  assert.equal(load('de-DE').FB.date.style(), 'dmy');
});

test('each style formats full dates, never as all-number slashes', () => {
  const { FB } = load('en-US');
  assert.equal(FB.util.fmtDate('2026-12-07', 'iso'), '2026-12-07');
  assert.equal(FB.util.fmtDate('2026-12-07', 'dmy'), '07 Dec 2026');
  assert.equal(FB.util.fmtDate('2026-12-07', 'mdy'), 'Dec 07, 2026');
  assert.equal(FB.util.fmtDate('2026-12-07T10:15:00Z', 'mdy'), 'Dec 07, 2026', 'a timestamp shows its date');
  assert.equal(FB.util.fmtDate(''), '—');
  assert.equal(FB.util.fmtDate('not a date'), 'not a date');
  assert.equal(FB.util.fmtDate('2026-12-07', 3), 'Dec 07, 2026', 'a non-style second arg (map index) is ignored');
});

test('a stored choice wins over the browser, and clearing it goes back', () => {
  const { FB } = load('en-US', 'iso');
  assert.equal(FB.date.style(), 'iso');
  assert.equal(FB.util.fmtDate('2026-12-07'), '2026-12-07');
  FB.date.setStyle('dmy');
  assert.equal(FB.util.fmtDate('2026-12-07'), '07 Dec 2026');
  FB.date.setStyle('');
  assert.equal(FB.date.stored(), '');
  assert.equal(FB.util.fmtDate('2026-12-07'), 'Dec 07, 2026');
});

test('short form drops the current year; ISO keeps the full date', () => {
  const yr = new Date().toISOString().slice(0, 4);
  const { FB } = load('en-US');
  FB.date.setStyle('mdy');
  assert.equal(FB.util.fmtDateShort(yr + '-03-05'), 'Mar 05');
  assert.equal(FB.util.fmtDateShort('2001-03-05'), 'Mar 05, 2001');
  FB.date.setStyle('dmy');
  assert.equal(FB.util.fmtDateShort(yr + '-03-05'), '05 Mar');
  FB.date.setStyle('iso');
  assert.equal(FB.util.fmtDateShort(yr + '-03-05'), yr + '-03-05');
});

test('ranges and dates inside sentences', () => {
  const { FB } = load('en-GB');
  assert.equal(FB.date.range('2026-01-01', '2026-12-31'), '01 Jan 2026 – 31 Dec 2026');
  assert.equal(FB.date.inText('The year ends on 2026-12-31'), 'The year ends on 31 Dec 2026');
});
