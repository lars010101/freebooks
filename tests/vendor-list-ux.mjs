/** The vendor list: the currency shown is the one bills get, and no empty Actions column. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'VLIST';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'V', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Older AB', payment_terms_days: 30 } });
await s.act('partner.upsert', { partner: { name: 'Euro GmbH', default_currency: 'EUR' } });
const p = await (await browser.newContext({ viewport: { width: 1400, height: 700 } })).newPage();
const errors = []; p.on('pageerror', (e) => errors.push(e.message));

await p.goto(`${srv.baseUrl}/${CO}/partner/new`);
await p.waitForFunction(() => document.activeElement && document.activeElement.id === 'pe-name');
ok('a new vendor starts with the company’s currency, as a value', (await p.inputValue('#pe-ccy')) === 'SEK');
ok('nothing counts as changed yet', !(await p.locator('#pe-dirty').isVisible()));
await p.fill('#pe-name', 'Newer AB'); await p.click('#pe-save'); await p.waitForSelector('.pe-msg.ok, .pe-msg.warn');
const [row] = await s.sql(`SELECT default_currency FROM partners WHERE company_id = '${CO}' AND name = 'Newer AB'`);
ok('and it is saved', row.default_currency === 'SEK', row);

await p.goto(`${srv.baseUrl}/${CO}/payables?tab=partners`); await p.waitForSelector('#vendors-body tr[data-key]');
const rows = Object.fromEntries(await p.$$eval('#vendors-body tr[data-key]', (l) => l.map((r) => [r.cells[0].innerText.trim(), { ccy: r.cells[1].innerText.trim(), grey: !!r.cells[1].querySelector('.pe-ro'), cells: r.cells.length }])));
ok('every vendor shows a currency; grey when it is only the company’s', rows['Newer AB'].ccy === 'SEK' && !rows['Newer AB'].grey && rows['Older AB'].ccy === 'SEK' && rows['Older AB'].grey && rows['Euro GmbH'].ccy === 'EUR', rows);
const heads = await p.$$eval('#vendors-table thead th', (l) => l.map((x) => x.innerText.trim()));
ok('no Actions column, and as many headers as cells', !heads.some((h) => /actions/i.test(h)) && heads.length === rows['Newer AB'].cells, heads);
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
await p.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark')); await p.waitForTimeout(300);
const shades = await p.evaluate(() => { const r = document.querySelector('#vendors-body tr[data-key]'); return [r.querySelector('a.ref-link'), r.cells[2]].map((e) => getComputedStyle(e).color); });
ok('dark mode: the name is as light as the other text', shades[0] === shades[1], shades);
await p.keyboard.press('~');
await p.waitForFunction(() => /inactive/i.test(document.querySelector('#vendors-body').innerText));
ok('~ makes one inactive without giving it a currency', (await s.sql(`SELECT count(*) AS n FROM partners WHERE company_id = '${CO}' AND default_currency IS NULL`))[0].n == 1);
ok('no page errors', !errors.length, errors);
await browser.close(); done();
