/** A list that loaded while its tab was hidden shows its row cursor when the tab
 *  opens (2026-12-26: Payables reloaded on Vendors, then h: no row marked, and
 *  the first j went to row 2). Every page with tabs, reloaded on every tab. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'TABS';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'T', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Hyra AB' } });
for (const n of [1, 2]) await s.act('bill.create', { bill: { partner_name: 'Hyra AB', vendor_ref: 'R-' + n, date: '2026-03-1' + n, due_date: '2026-04-11', ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', amount: 1000 * n, expense_account: '5010' }] } });
const p = await s.open();
const state = () => p.evaluate(() => {
  const seen = (e) => e.offsetParent;
  const rows = [...document.querySelectorAll('tbody tr[data-key]')].filter(seen);
  return { tab: (document.querySelector('.tabs .tab.active') || {}).textContent, rows: rows.length, marked: rows.map((r, i) => (r.classList.contains('nav-row-focus') ? i : -1)).filter((i) => i >= 0) };
});
const press = async (k) => { await p.keyboard.press(k); await p.waitForLoadState('networkidle'); await p.waitForTimeout(150); };

await p.goto(`${srv.baseUrl}/${CO}/payables?tab=vendors`, { waitUntil: 'networkidle' });
await press('h');
let r = await state(); ok('Vendors, h: the first bill is marked', r.rows === 2 && r.marked.join() === '0', r);
await press('j');
r = await state(); ok('then j goes to the second', r.marked.join() === '1', r);
await press('l'); await press('h');
r = await state(); ok('to Vendors and back: still on the second', r.marked.join() === '1', r);

for (const page of ['payables', 'accounting', 'calendar', 'settings']) {
  await p.goto(`${srv.baseUrl}/${CO}/${page}`, { waitUntil: 'networkidle' });
  const n = await p.locator('.tabs .tab:visible').count();
  for (const [start, key] of [[0, 'l'], [n - 1, 'h']]) {
    await p.locator('.tabs .tab:visible').nth(start).click(); await p.waitForLoadState('networkidle');
    await p.reload({ waitUntil: 'networkidle' });
    // Calendar and Settings reopen on their first tab: go to the start again.
    if (!(await p.locator('.tabs .tab:visible').nth(start).getAttribute('class')).includes('active')) { await p.locator('.tabs .tab:visible').nth(start).click(); await p.waitForLoadState('networkidle'); await p.waitForTimeout(150); }
    const bad = [], seen = [];
    for (let i = 0; i < n; i++) {
      r = await state(); seen.push(r.tab.trim());
      if (r.rows && r.marked.length !== 1) bad.push(r);
      if (i < n - 1) await press(key);
    }
    ok(`${page}, ${key} through ${n} tabs: one row marked in each list`, n > 1 && !bad.length && new Set(seen).size === n, { bad, seen });
  }
}
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
