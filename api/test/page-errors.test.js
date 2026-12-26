'use strict';
/**
 * Pages must read a refusal's text from `res.error`: common.js turns the
 * server's { code, message } into that text, so `res.error.message` is
 * undefined and the person sees an empty message (bill page and New Payment
 * did, until 2026-12-25). The code and details are in `res.errorInfo`.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('no page reads res.error.message, .code or .details', () => {
  const bad = [];
  for (const dir of ['../src/pages', '../public']) {
    const abs = path.join(__dirname, dir);
    for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.js'))) {
      fs.readFileSync(path.join(abs, f), 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (/\.error\.(message|code|details|en)\b/.test(line)) bad.push(`${f}:${i + 1} ${line.trim().slice(0, 120)}`);
      });
    }
  }
  assert.deepStrictEqual(bad, []);
});
