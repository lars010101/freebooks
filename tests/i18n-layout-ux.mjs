// tests/i18n-layout-ux.mjs — longer languages don't break the layout (#333).
//
// Loads the converted pages in the pseudo-language "qps" (every text ~40 %
// longer, accented, in brackets) at a desktop and a narrow width, and fails
// on text that runs out of its box, overlaps an icon or a neighbour, is cut
// off with no way to read it, or makes the page scroll sideways. When a page
// is converted to language packs (#333), add it to PAGES.
//   Run: node tests/i18n-layout-ux.mjs   (skips without Chromium)
import { startServer, apiPost } from './lib/test-server.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = fs.readFileSync(path.join(HERE, 'lib', 'overflow.js'), 'utf8');
const CO = 'i18nlay';
const PAGES = [
  ['Inbox', `/${CO}/inbox`],
  ['Settings → Company', `/${CO}/settings?tab=company`],
  ['Settings → Bookkeeping', `/${CO}/settings?tab=bookkeeping`],
  ['Settings → Access', `/${CO}/settings?tab=access`],
  ['Settings → AI', `/${CO}/settings?tab=ai`],
  ['Settings → Preferences', `/${CO}/settings?tab=preferences`],
  ['Settings → Backups', `/${CO}/settings?tab=backups`],
  ['Payables', `/${CO}/payables`],
  ['Receivables', `/${CO}/receivables`],
  ['Bank', `/${CO}/bank`],
  ['Accounting', `/${CO}/accounting`],
  ['Journal', `/${CO}/journal`],
  ['Journal voucher', `/${CO}/journal/voucher`],
  ['Statements', `/${CO}/statements`],
  ['Calendar', `/${CO}/calendar`],
  ['Documents', `/${CO}/documents`],
  ['Exchange rates', `/${CO}/exchange-rates`],
  ['Chat', `/${CO}/chat`],
  ['Get your books in', `/${CO}/start`],
  ['New company', `/setup/new-company`],
  ['Bill editor', `/${CO}/bill/new`],
  ['Invoice editor', `/${CO}/invoice/new`],
  ['Partner editor', `/${CO}/partner/new`],
  ['New payment', `/${CO}/payment/new`],
];
// LAYOUT_WIDTH=800 runs one width only, so the two can run side by side.
const WIDTHS = process.env.LAYOUT_WIDTH ? [Number(process.env.LAYOUT_WIDTH)] : [1280, 800];

let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail ? `— ${detail}` : ''); } };

async function run(chromium, BASE) {
  await apiPost(BASE, 'setup.add_company', 'x', { company: { company_id: CO, company_name: 'Layout Test Aktiebolag med ett långt namn', jurisdiction: 'SE', currency: 'SEK',
    vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, 'lay-setup');
  await apiPost(BASE, 'posting_rules.attr.save', CO, { key: 'invoicing_enabled', value: true }, 'lay-inv');
  const browser = await chromium.launch();
  for (const w of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 800 } });
    await ctx.addCookies([{ name: 'fb_lang', value: 'qps', url: BASE }]);
    await ctx.addInitScript(LIB);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    for (const [name, url] of PAGES) {
      const resp = await page.goto(BASE + url, { waitUntil: 'networkidle' });
      if (!resp || !resp.ok()) { ok(`${name} at ${w}px: page loads`, false, `HTTP ${resp && resp.status()}`); continue; }
      await page.waitForTimeout(500);
      const found = await page.evaluate(() => window.__fbOverflow());
      // …and every other tab on the page (a new tab is covered without a test change)
      const tabs = await page.locator('.tabs .tab').count();
      for (let i = 1; i < tabs; i++) {
        await page.locator('.tabs .tab').nth(i).click().catch(() => {});
        await page.waitForTimeout(400);
        const label = (await page.locator('.tabs .tab').nth(i).innerText().catch(() => '')).trim();
        for (const x of await page.evaluate(() => window.__fbOverflow())) found.push({ ...x, el: `[tab ${label}] ${x.el}` });
      }
      ok(`${name} at ${w}px: no text clipped or overlapping`, found.length === 0, found.map((x) => `${x.why}: ${x.el} "${x.text}"`).join(' | '));
    }
    await page.goto(BASE + `/${CO}/inbox`, { waitUntil: 'networkidle' });
    await page.keyboard.press('?'); await page.waitForTimeout(300);
    const help = await page.evaluate(() => window.__fbOverflow());
    ok(`help panel at ${w}px: no text clipped or overlapping`, help.length === 0, help.map((x) => `${x.why}: ${x.el} "${x.text}"`).join(' | '));
    ok(`no page errors at ${w}px`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  console.log(fail ? 'I18N LAYOUT UX REGRESSION: FAIL' : 'I18N LAYOUT UX REGRESSION: PASS');
  if (fail) process.exitCode = 1;
}

(async () => {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); }
  catch { console.log('=== I18n layout UX regression — SKIP ==='); process.exit(0); }
  const srv = await startServer();
  try {
    console.log('=== I18n layout UX regression ===');
    await run(chromium, srv.baseUrl);
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg.includes('Executable doesn\'t exist') || msg.includes('browserType.launch')) console.log('=== I18n layout UX regression — SKIP ===');
    else { console.error('I18n layout UX test error:', e); process.exitCode = 1; }
  } finally {
    await srv.cleanup();
    process.exit(process.exitCode || 0);
  }
})();
