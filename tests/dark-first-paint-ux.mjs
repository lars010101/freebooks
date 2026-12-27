// Dark mode must be set before a page is first painted: set later, every
// change of page flashes white (2026-12-26, seen on Escape from a bill).
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), CO = 'DARK';
const browser = await chromium.launch();
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'Dark', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
await s.act('partner.upsert', { partner: { name: 'Hyra AB' } });
await s.act('bill.create', { bill: { partner_name: 'Hyra AB', vendor_ref: 'R-1', date: '2026-03-11', due_date: '2026-04-11', ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', amount: 1000, expense_account: '5010' }] } });

const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
await ctx.addInitScript(() => {
  localStorage.setItem('fb-theme', 'dark');
  // The theme at the moment <body> appears: nothing is painted before that.
  new MutationObserver((_, o) => {
    if (!document.body) return;
    window.__themeAtBody = document.documentElement.getAttribute('data-theme'); o.disconnect();
  }).observe(document, { childList: true, subtree: true });
});
const p = await ctx.newPage();
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
const first = () => p.evaluate(() => window.__themeAtBody);

for (const u of ['/', `/${CO}`, ...['inbox', 'payables?tab=bills', 'bill/new', 'payment/new', 'receivables', 'invoice/new', 'bank', 'journal', 'journal/voucher', 'statements', 'calendar', 'documents', 'accounting', 'settings'].map((x) => `/${CO}/${x}`)]) {
  const r = await p.goto(srv.baseUrl + u, { waitUntil: 'load' });
  if (r.status() === 404) { ok(`${u} exists`, false); continue; }
  const t = await first(); ok(`${u}: dark from the start`, t === 'dark', t);
}
await p.goto(`${srv.baseUrl}/${CO}/payables?tab=bills`, { waitUntil: 'networkidle' });
await p.goto(`${srv.baseUrl}/${CO}/bill/new`, { waitUntil: 'networkidle' });
await p.keyboard.press('Escape'); await p.waitForTimeout(150);
if (!/payables/.test(p.url())) await p.keyboard.press('Escape');
await p.waitForURL(/payables/); await p.waitForLoadState('load');
ok('Escape from a bill: the list is dark from the start', await first() === 'dark', await first());
ok('no page errors', !errors.length, errors);
await browser.close(); done();
