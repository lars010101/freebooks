/** New bill by keyboard, the question before posting, and what the unfolded bill shows. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'BKEY';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'B', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Hyra AB', default_expense_account: '5010', default_ap_account: '2440' } });
const code = (await s.act('vat.codes.list')).find((v) => Number(v.rate) === 0.25 && !v.is_reverse_charge).vat_code;
const p = await (await browser.newContext({ viewport: { width: 1400, height: 800 } })).newPage();
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
await p.goto(`${srv.baseUrl}/${CO}/bill/new`); await p.waitForSelector('input.bl-acct');
const focus = () => p.evaluate(() => { const a = document.activeElement; return a.id || a.className || a.tagName; });
const tabs = async (n, key = 'Tab') => { const seen = []; for (let i = 0; i < n; i++) { await p.keyboard.press(key); seen.push(await focus()); } return seen; };

// ── * marks what posting needs, and Post names what is missing ──
const stars = await p.$$eval('.be-gh-row label, #be-lines-header .bl-cell', (l) => l.filter((e) => e.offsetParent && e.querySelector('.fb-star[title="Required"]')).map((e) => e.innerText.replace(/\s*\*/, '').trim().toUpperCase()));
ok('* on every field posting needs', stars.join() === 'PARTNER,DATE,DUE,REFERENCE,DEBIT,ACCOUNT', stars);
await p.locator('input.bl-desc').first().fill('x'); await p.locator('#be-post').click();
const said = await p.locator('#be-msg').innerText(), red = await p.$$eval('input.req', (l) => l.map((e) => e.id || e.className.split(' ')[0]));
ok('Post says what is missing by the fields’ own names, and marks them', said === 'Missing: Partner, Reference, Account on line 1, an amount above zero' && red.join() === 'be-partner-name,be-ref,bl-amt,bl-acct', [said, red]);
await p.locator('input.bl-desc').first().fill('');

// ── Tab reaches the buttons ──
await p.fill('#be-partner-name', 'Hyra AB'); await p.keyboard.press('Tab');
await p.fill('#be-date', '2026-03-10'); await p.fill('#be-due', '2026-04-10'); await p.fill('#be-ref', 'R1'); await p.fill('#be-payref', '1234567');
await p.locator('input.bl-desc').first().fill('Rent / March'); await p.locator('input.bl-debit').first().fill('100'); await p.locator('input.bl-vat').first().fill(code);
await p.locator('input.bl-acct').first().click(); await p.waitForTimeout(200); await p.keyboard.press('Escape'); await p.locator('input.bl-acct').first().focus();
const seen = await tabs(8);
ok('Tab goes from the last field to Add Line, Post and Back', seen.join().endsWith('be-add-row-btn,be-post,be-save') || seen.join().includes('be-add-row-btn,be-post,be-save'), seen);
ok('Shift+Tab goes back', (await tabs(1, 'Shift+Tab'))[0] === 'be-post', await focus());

// ── The window keeps Tab ──
await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.waitForSelector('.fb-modal-btns button');
const inside = []; for (let i = 0; i < 5; i++) { await p.keyboard.press('Tab'); inside.push(await p.evaluate(() => document.activeElement.closest('.fb-modal-btns') ? document.activeElement.innerText : 'OUT ' + document.activeElement.tagName)); }
ok('Tab stays in the question', new Set(inside).size === 2 && !inside.some((x) => x.startsWith('OUT')), inside);
await p.locator('.fb-modal-btns button', { hasText: 'Keep editing' }).click();

// ── A wrong OCR number is asked about before posting ──
const count = async () => Number((await s.sql(`SELECT count(*) AS n FROM bills WHERE company_id = '${CO}'`))[0].n);
await p.click('#be-post'); await p.waitForSelector('.fb-modal');
ok('a wrong OCR number is asked about first, and nothing is posted', /check digit/.test(await p.innerText('.fb-modal')) && (await count()) === 0, await p.innerText('.fb-modal'));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '1.png' });
await p.locator('.fb-modal-btns button', { hasText: 'Cancel' }).click(); await p.waitForTimeout(300);
ok('Cancel goes back to the bill', (await count()) === 0 && /bill\/new/.test(p.url()));
await p.click('#be-post'); await p.locator('.fb-modal-btns button', { hasText: 'Post anyway' }).click();
await p.waitForURL((u) => /payables/.test(u.pathname), { timeout: 15000 });
ok('Post anyway posts it', (await count()) === 1);

// ── The unfolded bill ──
await p.goto(`${srv.baseUrl}/${CO}/payables?dateFrom=2026-01-01&dateTo=2026-12-31`); await p.waitForSelector('#bills-tbody tr[data-key], #bills-tbody tr[data-idx]');
await p.locator('#bills-tbody .fb-fold').first().click(); await p.waitForSelector('#bills-tbody .child-desc'); await p.waitForTimeout(500);
const kids = await p.$$eval('#bills-tbody tr', (l) => l.filter((r) => r.querySelector('.child-desc')).map((r) => [r.querySelector('.child-desc').innerText.trim(), r.querySelector('.amt').innerText.trim()]));
ok('shows the line as entered, then the VAT with the VAT amount', kids.length === 2 && kids[0].join('|') === 'Rent / March|100,00' && kids[1][0].startsWith(code) && kids[1][1] === '25,00', kids);
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '2.png' });

// The code stands once; on the lines only when they differ or it has no VAT row.
const codes = await s.act('vat.codes.list'), std = (x) => codes.find((v) => Number(v.rate) === x && !v.is_reverse_charge).vat_code;
const c12 = std(0.12), c0 = std(0);
const unfold = async (ref, lines) => {
  await s.act('bill.create', { bill: { partner_name: 'Hyra AB', vendor_ref: ref, date: '2026-03-11', due_date: '2026-04-11', ap_account: '2440', currency: 'SEK', lines: lines.map(([description, amount, vat_code]) => ({ description, amount, vat_code, expense_account: '5010' })) } });
  await p.goto(`${srv.baseUrl}/${CO}/payables?tab=bills&dateFrom=2026-01-01&dateTo=2026-12-31`);
  await p.locator('#bills-tbody tr[data-key]', { hasText: ref }).locator('.fb-fold').click(); await p.waitForSelector('#bills-tbody .child-desc'); await p.waitForTimeout(500);
  return p.$$eval('#bills-tbody tr', (l) => l.filter((x) => x.querySelector('.child-desc')).map((x) => x.innerText.replace(/\s+/g, ' ').trim()));
};
ok('one code: named on the VAT row only', kids[0][0] === 'Rent / March' && !(await p.locator('.line-vat').count()));
const mix = await unfold('MIX', [['A', 100, code], ['B', 100, c12], ['C', 100, '']]);
ok('different codes: each line says its own, after the description', mix.length === 5 && mix[0] === `A · ${code} 100,00` && mix[1] === `B · ${c12} 100,00` && mix[2] === 'C 100,00', mix);
const zero = await unfold('ZERO', [['Free', 100, c0]]);
ok('0 %: no VAT row, so the line says it', zero.length === 1 && zero[0] === `Free · ${c0} 100,00`, zero);

// ── Same for a voucher ──
await p.goto(`${srv.baseUrl}/${CO}/journal/voucher`); await p.waitForSelector('#lines-body input');
await p.locator('#lines-body tr').last().locator('input:not([disabled])').last().focus();
const v = await tabs(4);
ok('Tab reaches the voucher’s buttons', v.includes('btn-add-line'), v);
ok('no page errors', !errors.length, errors);
await browser.close(); done();
