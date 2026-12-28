/** Going back to a page without a reload runs its script again. What it listens
 *  for must not pile up: one click on INFO.SRU gave a file per visit. */
import { readdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const pages = new URL('../api/src/pages/', import.meta.url);
same('no page listens on the document or window directly (use FB.keys.pageOn)', readdirSync(pages).filter((f) => f.endsWith('.js')
  && /\b(document|window)\.addEventListener\((?!'DOMContentLoaded')/.test(readFileSync(new URL(f, pages), 'utf8'))), []);

const srv = await startServer(), browser = await chromium.launch(), s = await session(browser, srv, 'PGL');
try {
  await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'PGL', company_name: 'Exempel AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: '2025-01-01', fy_end: '2025-12-31' } });
  for (const [key, value] of [['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
  const [y] = await s.act('period.list'); await s.act('period.upsert', { period: { period_id: y.period_id, start_date: '2025-01-01', end_date: '2025-12-31', locked: true } });
  const counting = async () => { const p = await s.open(); await p.addInitScript(() => {   // counts what is being listened for on the document and window
    const live = window.__live = [], add = EventTarget.prototype.addEventListener, rem = EventTarget.prototype.removeEventListener;
    const top = (t) => t === document || t === window, cap = (o) => !!(o && typeof o === 'object' ? o.capture : o);
    const at = (t, type, fn, o) => live.findIndex((l) => l.t === t && l.type === type && l.fn === fn && l.c === cap(o));
    EventTarget.prototype.addEventListener = function (type, fn, o) { if (top(this) && type !== 'DOMContentLoaded' && at(this, type, fn, o) < 0) live.push({ t: this, type, fn, c: cap(o) }); return add.call(this, type, fn, o); };
    EventTarget.prototype.removeEventListener = function (type, fn, o) { const i = top(this) ? at(this, type, fn, o) : -1; if (i >= 0) live.splice(i, 1); return rem.call(this, type, fn, o); };
  }); return p; };
  const visit = async (p, u) => { await p.evaluate((x) => fbNavigate(x, { force: true }), `/PGL${u}`); await p.waitForFunction((x) => location.pathname + location.search === x, `/PGL${u}`); await p.settled(); };
  const count = (p) => p.evaluate(() => { const n = {}; for (const l of window.__live) n[l.type] = (n[l.type] || 0) + 1; return n; });
  const todo = ['', '/calendar', '/tax-return?period=FY2025', '/documents', '/settings', '/journal', '/journal/voucher', '/payables', '/receivables', '/bank', '/statements', '/accounting', '/exchange-rates', '/bill/new', '/payment/new', '/partner/new', '/invoice/new', '/chat'];
  // Four at a time, each in its own window.
  await Promise.all([0, 1, 2, 3].map(async () => { const p = await counting(); for (let u; (u = todo.shift()) !== undefined;) {
    await p.go('/start'); await visit(p, u); await visit(p, '/start'); await visit(p, u); const second = await count(p);
    await visit(p, '/start'); await visit(p, u); await visit(p, '/start'); await visit(p, u);
    const last = await count(p); ok(`${u || '/ (Inbox)'}: the fourth visit listens for no more than the second`, JSON.stringify(last) === JSON.stringify(second), { second, last });
  } }));
  const p = await s.open(); await p.go('/calendar'); for (let i = 0; i < 3; i++) { await visit(p, '/documents'); await visit(p, '/calendar'); }
  let files = 0; p.on('download', () => files++);
  await p.locator('.tab[data-tab="reminders"]').click(); await p.locator('#reminders-body a[href*="/sru/info"]').first().click();
  await p.waitForTimeout(1500); same('INFO.SRU on the fourth visit: one file', [files], [1]);
  same('no page errors', s.errors, []);
} finally { await browser.close(); await srv.cleanup(); }
done();
