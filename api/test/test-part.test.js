'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { split } = require('../../scripts/test-part');

test('CI’s parts together run every command of npm test, each once', () => {
  const script = require('../../package.json').scripts.test;
  const wanted = script.split(' && ').flatMap((c) => (c.includes('i18n-layout') ? ['LAYOUT_WIDTH=1280 ' + c, 'LAYOUT_WIDTH=800 ' + c] : [c])).sort();
  for (const n of [1, 4]) assert.deepEqual(split(script, n).flatMap((p) => p.cmds).sort(), wanted);
  assert.ok(split(script, 4).every((p) => p.cmds.length));
});
