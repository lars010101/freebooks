// tests/ai-settings-ux.mjs — Settings → AI: the Test connection button by mouse
// and keyboard, also after the list was redrawn; the light on the chat button
// is not green without a working key.   Run: node tests/ai-settings-ux.mjs
import http from 'node:http';
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';

let fail = 0;
const ok = (name, cond, detail = '') => { if (!cond) fail++; console.log(cond ? '  ✓' : '  ✗ FAIL:', name, cond ? '' : detail); };
// A provider that wants a key for everything.
const fake = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); if (req.headers.authorization !== 'Bearer good') res.statusCode = 401; res.end('{"data":[{"id":"m1"}]}'); });
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const srv = await startServer();
const call = async (action, body = {}) => { const j = await (await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: 'AIUX', action, ...body }) })).json(); if (!j.ok) throw new Error(action + ' ' + JSON.stringify(j.error)); return j.data; };
const browser = await chromium.launch();
try {
  await call('setup.add_company', { firstPeriod: true, company: { company_id: 'AIUX', company_name: 'AI AB', jurisdiction: 'SE', currency: 'SEK', fy_start: '2025-01-01', fy_end: '2025-12-31' } });
  await call('ai.attr.save', { key: 'llm_endpoint_url', value: `http://127.0.0.1:${fake.address().port}/v1` });
  const page = await browser.newPage(); page.on('pageerror', (e) => ok('no page errors', false, e.message));
  let tests = 0; page.on('request', (r) => { if ((r.postData() || '').includes('ai.test_connection')) tests++; });
  await page.goto(srv.baseUrl + '/AIUX/settings?tab=ai');
  const button = page.locator('#ext-ai-body button[data-action="ai.test_connection"]'), dot = page.locator('#tb-chat-dot');
  await button.waitFor(); await page.locator('#tb-chat-dot:not([hidden])').waitFor({ timeout: 8000 });
  ok('no key: the light is not green, and the button says why', !/\bok\b/.test(await dot.getAttribute('class')) && /key is missing/.test(await page.locator('#tb-chat-btn').getAttribute('title')), await page.locator('#tb-chat-btn').getAttribute('title'));
  const said = (t) => page.getByText(t).first().waitFor({ timeout: 5000 }).then(() => true, () => false);
  // Editing a row redraws them all, and with them the button (it died until a reload).
  await page.locator('#ext-ai-body tr').nth(2).click(); await page.keyboard.press('Enter'); await page.waitForTimeout(200); await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  let before = tests; await button.click();
  ok('a click tests it, after the list was redrawn', await said('✗ The API key is missing') && tests > before, tests - before);
  await page.waitForTimeout(500); before = tests;
  const at = () => button.evaluate((b) => b.closest('tr').classList.contains('nav-row-focus'));
  for (let i = 0; i < 12 && !(await at()); i++) await page.keyboard.press('j');
  for (let i = 0; i < 12 && !(await at()); i++) await page.keyboard.press('k');
  await page.keyboard.press('Enter'); await page.waitForTimeout(500);
  ok('Enter on the row tests it too', tests > before, tests - before);
  await call('ai.attr.save', { key: 'llm_api_key', value: 'good' }); await button.click();
  ok('with a working key it connects', await said('✓ Connected'));
  // (The light itself stays grey here: test servers run without the agent.)
  await page.waitForFunction(() => !/missing/.test(document.getElementById('tb-chat-btn').title), null, { timeout: 5000 }).then(() => ok('and the chat button stops complaining at once', true), () => ok('and the chat button stops complaining at once', false));
} finally { await browser.close(); await srv.cleanup(); fake.close(); }
process.exit(fail ? 1 : 0);
