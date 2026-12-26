/** Credit note on the bill form: chosen in the heading, amounts in Credit as they
 *  are booked, no due date, and the bill it credits (2026-12-26). */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'CRED';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'C', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
for (const name of ['Hyra AB', 'Annan AB']) await s.act('partner.upsert', { partner: { name, default_expense_account: '5010', default_ap_account: '2440' } });
const codes = await s.act('vat.codes.list'), vat = codes.find((v) => Number(v.rate) === 0.25 && !v.is_reverse_charge).vat_code;
const bill = (partner_name, vendor_ref, amount) => s.act('bill.create', { bill: { partner_name, vendor_ref, date: '2026-03-01', due_date: '2026-03-31', ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', amount, expense_account: '5010', vat_code: vat }] } });
const rent = (await bill('Hyra AB', 'R-1', 1000)).billId; await bill('Annan AB', 'X-9', 500);

const p = await s.open(), num = (v) => Number(String(v || 0).replace(/\s/g, '').replace(',', '.'));
const grid = () => p.locator('#be-lines-body .bl-row').evaluateAll((l) => l.map((r) => [r.classList.contains('bl-auto') ? 'vat' : 'line', r.querySelector('.bl-debit').value, r.querySelector('.bl-credit').value]));
const is = (g, side, line, tax) => { const i = side === 'credit' ? 2 : 1, o = 3 - i; return g.length === 2 && num(g[0][i]) === line && num(g[1][i]) === tax && !num(g[0][o]) && !num(g[1][o]); };
const type = p.locator('#be-doctype');
const choose = async (name) => { await type.click(); await p.locator('.fb-dd-item', { hasText: name }).click(); await p.settled(); };
const shot = async (n) => { if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-${n}.png`, clip: { x: 0, y: 0, width: 1280, height: 420 } }); };
const booked = async (ref) => (await s.sql(`SELECT * FROM bills WHERE company_id='${CO}' AND vendor_ref='${ref}'`))[0];
const post = async (wait = 9000) => { await p.locator('#be-post').click(); await p.waitForURL(/payables/, { timeout: wait }).catch(() => {}); return p.url().includes('payables') ? '' : p.locator('#be-msg').innerText(); };

// ── The heading ──
await p.go('/bill/new'); await type.waitFor(); await p.settled();
const look = await p.evaluate(() => { const c = (e) => { const g = getComputedStyle(e); return [g.fontSize, g.fontWeight, g.color].join(); }; return [c(document.getElementById('be-doctype')), c(document.querySelector('.header h1'))]; });
ok('the heading is the choice, in the heading’s own size and colour', look[0] === look[1] && (await type.evaluate((e) => !!e.closest('h1'))), look);
ok('the cursor starts on Partner', await p.locator('#be-partner-name.fb-form-cursor').count() === 1);
await shot('bill');

// ── What is typed moves to Credit, and back ──
await p.fill('#be-partner-name', 'Hyra AB'); await p.keyboard.press('Tab'); await p.fill('#be-due', '2026-12-31');
await p.locator('input.bl-desc').first().fill('Rent back'); await p.locator('input.bl-amt').first().fill('200'); await p.locator('input.bl-vat').first().fill(vat);
let g = await grid(); ok('a bill: amount and VAT in Debit', is(g, 'debit', 200, 50), g);
await p.locator('.bl-auto-amt').fill('49');
await choose('New Credit Note');
g = await grid(); ok('a credit note: both in Credit, the VAT typed over is kept', is(g, 'credit', 200, 49), g);
ok('only the Credit side can be typed in', await p.locator('#be-lines-body .bl-row .bl-debit:enabled').count() === 0 && await p.locator('#be-lines-body .bl-row .bl-credit:enabled').count() === 2);
ok('the * for the amount is on Credit', await p.locator('#be-lines-header .bl-credit .fb-star').count() === 1 && !(await p.locator('#be-lines-header .bl-debit .fb-star').count()));
ok('no due date, a Original bill field', !(await p.locator('#be-due').isVisible()) && await p.locator('#be-credits').isVisible());
await choose('New Bill');
g = await grid(); ok('back to a bill: Debit again, with its due date', is(g, 'debit', 200, 49) && await p.locator('#be-due').isVisible() && await p.locator('#be-due').inputValue() === '2026-12-31', g);

// ── Keyboard: k to the heading, Enter, j, Enter ──
await p.locator('#be-partner-name').focus(); await p.keyboard.press('Escape'); await p.keyboard.press('k');
ok('k from the first row goes to the heading', await p.locator('#be-doctype.fb-form-cursor').count() === 1);
await p.keyboard.press('Enter'); await p.keyboard.press('j'); await p.keyboard.press('Enter'); await p.settled();
g = await grid(); ok('Enter, j, Enter makes it a credit note', is(g, 'credit', 200, 49) && await p.locator('#be-credits').isVisible(), g);

// ── The bill it credits ──
await p.locator('#be-credits').click(); await p.waitForSelector('.fb-dd-item');
const offered = await p.locator('.fb-dd-item').allInnerTexts();
ok('Original bill offers this supplier’s open bills', offered.length === 1 && /R-1/.test(offered[0]), offered);
await p.keyboard.press('Escape'); await p.fill('#be-credits', 'Z-0'); await p.fill('#be-date', '2026-04-10'); await p.fill('#be-ref', 'K-1');
let err = await post(700); ok('a bill that isn’t there is refused, not dropped', /Original bill/.test(err), err);
await p.locator('#be-credits').fill('R-'); await p.locator('.fb-dd-item', { hasText: 'R-1' }).click(); await p.settled(); await shot('credit');
g = await grid(); ok('lines typed here are left alone', is(g, 'credit', 200, 49), g);
err = await post(1500); ok('posted; the page stays with its warning (VAT typed over), and the choice is off', /Credit Note posted/.test(err) && /49.00/.test(err) && await type.isDisabled(), err);
let c = await booked('K-1'); const b = await booked('R-1');
ok('and deducted from the bill', !!c && c.credits_bill_id === rent && num(b.amount_paid) === 249 && num(c.amount) === 249, c && [c.credits_bill_id, b.amount_paid, c.amount]);
const j = await s.sql(`SELECT account_code, debit, credit FROM journal_entries WHERE company_id='${CO}' AND bill_id='${c.bill_id}' AND account_code='5010'`);
ok('booked on the side the form showed', j.length === 1 && num(j[0].credit) === 200 && !num(j[0].debit), j);
await p.go('/bill/' + c.bill_id); await p.waitForFunction(() => document.getElementById('be-partner-name').value); await p.settled();
g = await grid(); ok('opened again: still in Credit, linked to its bill, nothing to choose', is(g, 'credit', 200, 49) && num(await p.locator('#be-amount').innerText()) === 249 && /Original bill R-1/.test(await p.locator('#be-doc-link').innerText()) && !(await type.isVisible()) && !(await p.locator('#be-credits').isVisible()), g);
ok('posted: no * left', !(await p.locator('.fb-star:visible').count()));
await shot('posted');

// ── From the bill, and another supplier ──
await p.go('/bill/new?credits=' + rent); await p.waitForFunction(() => document.getElementById('be-credits').value === 'R-1'); await p.settled();
g = await grid(); ok('Credit on a bill: its lines, in Credit, with the bill filled in', is(g, 'credit', 1000, 250), g);
await p.fill('#be-partner-name', 'Annan AB'); await p.keyboard.press('Tab'); await p.settled();
ok('another supplier: the bill is cleared', await p.locator('#be-credits').inputValue() === '');
await p.fill('#be-ref', 'K-2'); err = await post(); c = await booked('K-2');
ok('without a bill it is posted as open credit', !err && c && !c.credits_bill_id && !num(c.amount_paid), err || c);

// ── Choosing a bill with no lines typed copies its lines ──
await bill('Annan AB', 'X-10', 80);
await p.go('/bill/new'); await type.waitFor(); await p.fill('#be-partner-name', 'Annan AB'); await p.keyboard.press('Tab'); await choose('New Credit Note');
const take = async (ref) => { await p.locator('#be-credits').click(); await p.locator('.fb-dd-item', { hasText: ref }).click(); await p.settled(); await p.waitForTimeout(150); };
await take('X-9'); g = await grid();
const first = await p.locator('#be-lines-body .bl-row').first().evaluate((r) => ['bl-desc', 'bl-acct', 'bl-vat'].map((c) => r.querySelector('input.' + c).value));
ok('the bill’s line comes with its text, account and VAT, in Credit', is(g, 'credit', 500, 125) && first.join() === ['Rent', '5010', vat].join(), [g, first]);
await take('X-10'); g = await grid(); ok('another bill: untouched copied lines are replaced', is(g, 'credit', 80, 20), g);
await p.locator('input.bl-amt').first().fill('30'); await take('X-9'); g = await grid(); ok('once changed, they stay', is(g, 'credit', 30, 7.5), g);
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
