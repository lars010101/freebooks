// tests/aging-currency-ux.mjs — Payables → Aging with bills in two currencies:
// totals in the company's currency, each foreign bill's own amount beside it.
//   Run: node tests/aging-currency-ux.mjs
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';

let fail = 0;
const ok = (name, cond, detail = '') => { if (!cond) fail++; console.log(cond ? '  ✓' : '  ✗ FAIL:', name, cond ? '' : detail); };
const srv = await startServer(), Y = new Date().getUTCFullYear() - 1, day = `${Y}-03-01`;
const call = async (action, body) => {
  const r = await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: 'AGE', action, ...body }) });
  const j = await r.json(); if (!j.ok) throw new Error(action + ' ' + JSON.stringify(j.error)); return j.data;
};
const browser = await chromium.launch();
try {
  await call('setup.add_company', { firstPeriod: true, company: { company_id: 'AGE', company_name: 'AGE AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  await call('fx.rates.save', { rates: [{ date: day, from_currency: 'USD', to_currency: 'SEK', rate: 10 }] });
  for (const [ref, currency, amount] of [['KR', 'SEK', 100], ['DOLLAR', 'USD', 70]]) {
    await call('bill.create', { bill: { partner_name: 'Mixed AB', vendor_ref: ref, date: day, due_date: day, currency, ap_account: '2440', lines: [{ expense_account: '6540', amount }] } });
  }
  const page = await browser.newPage();
  page.on('pageerror', (e) => ok('no page errors', false, e.message));
  await page.goto(`${srv.baseUrl}/api/AGE/report?type=ap-aging&start=${Y}-01-01&end=${Y}-12-31`);
  const row = page.locator('#ap-body tr', { hasText: 'Mixed AB' });
  await row.waitFor({ timeout: 8000 });
  const num = (t) => t.replace(/[^\d,.-]/g, '');
  ok('the supplier total is in kronor', /800,00\s*$/.test(await row.innerText()) && !/170,00/.test(await row.innerText()), await row.innerText());
  ok('so is the page total', num(await page.locator('#ap-foot td').last().innerText()) === '800,00', await page.locator('#ap-foot').innerText());
  if (!await page.getByText('DOLLAR').count()) await row.locator('.fb-fold').click();
  const child = await page.locator('#ap-body tr[data-child-of]', { hasText: 'DOLLAR' }).innerText();
  ok('the dollar bill shows both amounts', /70,00 USD/.test(child) && /700,00/.test(child), child);
  const kr = await page.locator('#ap-body tr[data-child-of]', { hasText: 'KR' }).first().innerText();
  ok('the kronor bill shows no currency', !/SEK/.test(kr), kr);
} finally { await browser.close(); await srv.cleanup(); }
process.exit(fail ? 1 : 0);
