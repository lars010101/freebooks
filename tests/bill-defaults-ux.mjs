/** A new bill takes the supplier's usual expense account and currency, and its total is not a box to type in. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'BDEF';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'B', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Hyra AB', default_expense_account: '5010' } });
await s.act('partner.upsert', { partner: { name: 'Telefon AB', default_expense_account: '6200' } });
await s.act('partner.upsert', { partner: { name: 'Utan AB' } });
await s.act('partner.upsert', { partner: { name: 'Euro GmbH', default_currency: 'EUR' } });
const p = await (await browser.newContext({ viewport: { width: 1400, height: 700 } })).newPage();
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
await p.goto(`${srv.baseUrl}/${CO}/bill/new`); await p.waitForSelector('.bl-acct');

ok('a new bill starts in the company’s currency, with nothing unsaved', (await p.inputValue('#be-ccy')) === 'SEK' && !(await p.locator('#be-dirty').isVisible()), await p.inputValue('#be-ccy'));
const pick = async (name) => { await p.waitForTimeout(200); /* a list left just before closes after 150 ms */ await p.fill('#be-partner-name', ''); await p.locator('#be-partner-name').click(); await p.keyboard.type(name.slice(0, 4)); await p.locator('.fb-dd-item', { hasText: name }).click(); };
const accts = () => p.$$eval('#be-lines-body .bl-row:not(.bl-auto) .bl-acct', (l) => l.map((x) => x.value));
await pick('Hyra AB');
ok('picking the supplier fills its expense account', (await accts())[0] === '5010', await accts());
await pick('Telefon AB');
ok('changing supplier changes it', (await accts())[0] === '6200', await accts());
await pick('Utan AB');
ok('a supplier without one leaves it empty', (await accts())[0] === '', await accts());
await p.fill('#be-partner-name', 'hyra ab'); await p.keyboard.press('Tab');
ok('a name typed in full does the same', (await accts())[0] === '5010', await accts());

await p.locator('input.bl-desc').first().fill('Rent'); await p.locator('input.bl-debit').first().fill('100');
await p.click('#be-add-row-btn');
ok('a new line gets it too', (await accts()).join() === '5010,5010', await accts());
await p.locator('input.bl-acct').first().fill('5090');
await pick('Telefon AB');
ok('an account you typed stays', (await accts()).join() === '5090,6200', await accts());

const ccy = () => p.inputValue('#be-ccy');
ok('a supplier without a currency has the company’s', (await ccy()) === 'SEK', await ccy());
await pick('Euro GmbH');
ok('one with its own switches to it', (await ccy()) === 'EUR', await ccy());
await pick('Telefon AB');
ok('and back again', (await ccy()) === 'SEK', await ccy());
await p.click('#be-ccy'); await p.keyboard.type('usd'); await p.keyboard.press('Tab');
await pick('Euro GmbH');
ok('typing replaces it, and one you typed stays', (await ccy()).toUpperCase() === 'USD', await ccy());
await p.fill('#be-ccy', 'SEK'); await pick('Telefon AB');

const amt = p.locator('#be-amount');
ok('the total shows the sum and is not a field', (await amt.innerText()).trim() === '100,00' && await amt.evaluate((e) => e.tagName === 'OUTPUT' && getComputedStyle(e).borderTopColor === 'rgba(0, 0, 0, 0)'), await amt.innerText());
const base = await p.evaluate(() => ['be-ref', 'be-amount'].map((i) => { const r = document.getElementById(i).getBoundingClientRect(); return [r.top, r.bottom]; }));
ok('and sits level with the fields beside it', Math.abs(base[0][0] - base[1][0]) <= 1 && Math.abs(base[0][1] - base[1][1]) <= 1, base);
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });

const sent = p.waitForRequest((r) => r.url().endsWith('/api/action') && /"bill\.create"/.test(r.postData() || ''));
await p.fill('#be-date', '2026-03-10'); await p.fill('#be-due', '2026-04-10'); await p.fill('#be-ref', 'R1');
await p.click('#be-post');
const lines = JSON.parse((await sent).postData()).bill.lines;
await p.waitForURL((u) => !/\/bill\/new/.test(u.pathname), { waitUntil: 'networkidle', timeout: 15000 });
ok('the untouched line is not saved', lines.length === 1 && lines[0].expense_account === '5090', lines);
ok('no page errors', !errors.length, errors);
await browser.close(); done();
