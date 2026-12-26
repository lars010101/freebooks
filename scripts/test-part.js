#!/usr/bin/env node
'use strict';
/**
 * One part of `npm test`, so CI can run the parts on separate machines.
 *
 *   node scripts/test-part.js 2 4          run part 2 of 4
 *   node scripts/test-part.js --list 4     show what each part runs
 *
 * The commands are read from package.json, so a test added to `npm test` is
 * in exactly one part without a change here. The weights (about seconds) only
 * balance the parts; a command without one counts as 10.
 */
const { spawnSync } = require('child_process');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const WEIGHTS = [
  ['npm test --prefix api', 75], ['roundtrip-lists-ux', 56], ['i18n-layout-ux', 50], ['keys-regressions-ux', 49],
  ['roundtrip-forms-ux', 42], ['leave-forms-ux', 42], ['centers-ux', 31], ['untrusted-pages-ux', 18],
  ['new-company-ux', 16], ['full-year', 12],
];
const weight = (cmd) => (WEIGHTS.find(([k]) => cmd.includes(k)) || [0, 10])[1];

function split(script, n) {
  // The layout test's two widths can run apart.
  const cmds = script.split('&&').map((c) => c.trim()).filter(Boolean)
    .flatMap((c) => (c === 'node tests/i18n-layout-ux.mjs' ? [1280, 800].map((w) => `LAYOUT_WIDTH=${w} ${c}`) : [c]));
  const parts = Array.from({ length: n }, () => ({ total: 0, cmds: [] }));
  for (const c of cmds.map((cmd, i) => ({ cmd, i, w: weight(cmd) })).sort((a, b) => b.w - a.w || a.i - b.i)) {
    const p = parts.reduce((a, b) => (b.total < a.total ? b : a));
    p.total += c.w; p.cmds.push(c.cmd);
  }
  return parts;
}
module.exports = { split };

if (require.main === module) {
  const script = require('../package.json').scripts.test;
  const [a, b] = process.argv.slice(2);
  const n = Number(b);
  if (!(n >= 1) || (a !== '--list' && !(Number(a) >= 1 && Number(a) <= n))) { console.error('Usage: test-part.js <part> <of> | --list <of>'); process.exit(2); }
  const parts = split(script, n);
  if (a === '--list') { parts.forEach((p, i) => console.log(`Part ${i + 1} (~${p.total}s)\n  ${p.cmds.join('\n  ')}`)); process.exit(0); }
  const failed = [];
  for (const cmd of parts[a - 1].cmds) {
    console.log(`\n──── ${cmd}`);
    const t = Date.now();
    const r = spawnSync('bash', ['-c', cmd], { cwd: ROOT, stdio: 'inherit' });
    console.log(`──── ${r.status === 0 ? 'passed' : 'FAILED'} in ${Math.round((Date.now() - t) / 1000)}s`);
    if (r.status !== 0) failed.push(cmd);
  }
  if (failed.length) { console.error(`\nFailed:\n  ${failed.join('\n  ')}`); process.exit(1); }
}
