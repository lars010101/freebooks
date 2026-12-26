/** * on every field that must be filled in, and nothing dropped quietly (2026-12-26). */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'REQ';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'R', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Hyra AB', default_ap_account: '2440' } });
await s.act('bill.create', { bill: { partner_name: 'Hyra AB', vendor_ref: 'R-1', date: '2026-03-01', due_date: '2026-03-31', ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', amount: 100, expense_account: '5010' }] } });
const p = await s.open();
const marked = (sel) => p.$$eval(sel, (l) => l.filter((e) => e.offsetParent && [...e.querySelectorAll('.fb-star')].some((x) => x.offsetParent && /^Required/.test(x.title))).map((e) => e.textContent.replace(/[*≡▲▼\u00a0]/g, '').replace(/—.*/, '').trim()));
const shot = async (n) => { if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-${n}.png`, clip: { x: 0, y: 0, width: 1280, height: 420 } }); };

// ── Voucher ──
await p.go('/journal/voucher'); await p.settled();
await p.waitForFunction(() => document.getElementById('entry-journal').value);
let m = await marked('.header-fields label, .jv-table th'); ok('voucher: * on date, journal, account and the amounts', m.length === 5 && /^Date/.test(m[0]) && /^Journal/.test(m[1]) && m.slice(2).join() === 'Account,Debit,Credit', m);
await p.fill('#entry-date', '2026-03-10');
while (await p.locator('#lines-body tr').count() < 4) await p.locator('#btn-add-line').click();
const line = async (i, acct, debit, credit) => { const r = p.locator('#lines-body tr').nth(i); if (acct) { await r.locator('.acct-input').fill(acct); await p.locator('.fb-dd-item').first().click(); } if (debit) await r.locator('.debit-input').fill(debit); if (credit) await r.locator('.credit-input').fill(credit); };
await line(0, '1930', '100'); await line(1, '2081', '', '100'); await line(2, '', '50'); await line(3, '', '', '50');
await p.locator('#btn-post').click(); await p.settled();
const said = await p.locator('#status-msg').innerText(), n = async () => Number((await s.sql(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id='${CO}' AND date='2026-03-10'`))[0].n);
ok('lines with an amount and no account: refused by number, marked, nothing posted', said === 'Missing: Account on line 3, Account on line 4' && await p.locator('.acct-input.req').count() === 2 && await n() === 0, [said, await n()]);
await shot('voucher');
for (const i of [2, 3]) await p.locator('#lines-body tr').nth(i).locator(i === 2 ? '.debit-input' : '.credit-input').fill('');
await p.locator('#btn-post').click(); await p.waitForFunction(() => /Posted/.test(document.getElementById('status-msg').textContent)); await p.settled();
ok('without those amounts it is posted, and no * is left', await n() === 2 && !(await marked('.header-fields label, .jv-table th')).length, await n());

// ── Payment ──
await p.go('/payment/new'); await p.settled();
m = await marked('.pn-header label'); ok('payment: * on partner, date and bank account', m.join() === 'Partner,Date,Bank/cash account', m);
await p.fill('#pn-date', ''); await p.locator('#pn-save').click();
ok('payment: the missing field by its own name, marked', await p.locator('#pn-msg').innerText() === 'Missing: Date' && await p.locator('#pn-date.req').count() === 1, await p.locator('#pn-msg').innerText());

// ── Partner, reminder ──
await p.go('/partner/new'); await p.settled(); ok('partner: * on the name', (await p.locator('.fb-star:visible').count()) === 1);
await p.go('/calendar'); await p.settled(); await p.locator('.tabs .tab', { hasText: 'Reminders' }).click(); await p.settled();
await p.locator('[data-act="reminder-add-show"]').click(); await p.locator('[data-act="reminder-add-save"]').click();
ok('reminder: * on both, and both marked when empty', await p.locator('#reminder-add-row .fb-star').count() === 2 && await p.locator('#reminder-add-row .req').count() === 2);

// ── Lists: only while a row is edited ──
for (const [url, tab, want] of [['/accounting', 'Chart of Accounts', 3], ['/accounting', 'Tax Codes', 1], ['/accounting', 'Journals', 2], ['/accounting', 'Booking rules', 2], ['/calendar', 'Periods', 3], ['/exchange-rates', '', 4]]) {
  await p.go(url); if (tab) await p.locator('.tabs .tab', { hasText: tab }).click(); await p.settled(); await p.waitForTimeout(150);
  const before = await marked('th');
  await p.locator('h1').first().click().catch(() => {}); await p.keyboard.press('n');
  await p.waitForTimeout(200); const during = await marked('th');
  if (tab === 'Chart of Accounts') await shot('list');
  await p.keyboard.press('Escape'); await p.waitForTimeout(150); const after = await marked('th');
  ok(`${tab || url}: * on ${want} heading(s), only while editing`, !before.length && during.length === want && !after.length, { before, during, after });
}
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
