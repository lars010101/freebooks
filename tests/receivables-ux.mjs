/** Receivables on screen (#1, stage 1): turned on in Settings, the Customers
 *  tab, the customer form and back, and Settings → Invoicing with the logo. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'RECV', OTHER = 'RECVOFF';
const s = await session(browser, srv, CO);
for (const id of [CO, OTHER]) await s.act('setup.add_company', { companyId: id, company: { company_id: id, company_name: id, jurisdiction: 'SE', tax_id: '556016-0680', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('partner.upsert', { partner: { name: 'Leverantör AB', is_vendor: true } });
const p = await s.open();
const path = () => new URL(p.url()).pathname + new URL(p.url()).search;
const press = async (...k) => { for (const x of k) await p.keyboard.press(x); };
const plus = async () => { await p.click('#tb-new-btn'); const x = await p.innerText('#tb-new-dropdown'); await p.keyboard.press('Escape'); return x; };
const attr = (label) => p.locator('#tab-invoicing tr[data-key]', { hasText: label });

// ── Off ──
await p.go('/payables'); await p.settled(); await press('g', 'r'); await p.waitForTimeout(300);
ok('off: g r does nothing', path().startsWith(`/${CO}/payables`), path());
ok('off: the + menu has no customer invoice', !/Customer/.test(await plus()));

// ── Turned on in Settings ──
await p.go('/settings?tab=bookkeeping'); await p.settled();
await p.locator('#ext-postrules-body tr', { hasText: 'Customer invoices' }).locator('td').nth(1).dblclick();
await p.locator('tr.row-editing input[type=checkbox]').check(); await press('Escape', 'w');
await p.waitForSelector('.tab:has-text("Invoicing")');
ok('on: the Invoicing tab appears by itself', true);
const tabs = await p.locator('.tabs .tab').count();
for (let i = 0; i < tabs; i++) {
  await p.locator('.tabs .tab').nth(i).click(); await p.waitForTimeout(80);
  const at = await p.evaluate(() => [document.querySelector('.tab.active').dataset.onclick, document.querySelector('.tab-panel.active').id]);
  ok(`Settings tab ${i + 1} opens its own panel`, at[0] === `showTab('${at[1].replace('tab-', '')}')`, at);
}
await p.locator('.tab', { hasText: 'Invoicing' }).click(); await attr('VAT number').waitFor();
ok('the VAT number is suggested from the org number', /SE556016068001/.test(await attr('VAT number').innerText()));
ok('a missing address is said', /Missing/.test(await attr('Address').innerText()));
// The address is filled in on Company: Invoicing shows it without a reload.
await p.locator('.tab', { hasText: 'Company' }).click();
for (const [k, v] of [['address', 'Storgatan 1'], ['postort', 'Umeå']]) {
  const r = p.locator(`#company-attrs-body tr[data-key="contact_${k}"]`); await r.waitFor();
  await r.locator('td').nth(1).dblclick(); await p.locator('tr.row-editing input').fill(v); await press('Escape', 'w'); await p.settled();
}
await p.locator('.tab', { hasText: 'Invoicing' }).click(); await p.settled();
ok('an address saved on Company shows on Invoicing at once', /Storgatan 1/.test(await attr('Address').innerText()), await attr('Address').innerText());
const edit = async (label, v) => { await attr(label).locator('td').nth(1).dblclick(); await p.locator('tr.row-editing input').fill(v); await press('Escape', 'w'); await p.settled(); };
await edit('Bankgiro', '5050-1056');
ok('a wrong bankgiro is refused, and the row stays open to correct', /bankgiro/i.test(await p.innerText('#fb-status-banner')) || /bankgiro/i.test(await p.innerText('body')));
await press('u'); await edit('Bankgiro', '50501055'); await edit('Payment terms', '20');
ok('bankgiro and terms are saved', /5050-1055/.test(await attr('Bankgiro').innerText()) && /20/.test(await attr('Payment terms').innerText()));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + 'settings.png' });

// A picture wider than needed is made smaller.
const big = Buffer.from((await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 2000; c.height = 500; c.getContext('2d').fillRect(0, 0, 900, 500); return c.toDataURL('image/png'); })).split(',')[1], 'base64');
await p.setInputFiles('#logo-file', { name: 'logo.png', mimeType: 'image/png', buffer: big }); await p.locator('#logo-remove').waitFor();
await p.go('/settings?tab=invoicing'); await p.locator('#logo-remove').waitFor();
ok('the logo is there after reopening, at most 800 wide', (await p.evaluate(() => { const i = document.getElementById('logo-img'); return [i.naturalWidth, i.naturalHeight]; })).join() === '800,200');
await p.setInputFiles('#logo-file', { name: 'x.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') }); await p.waitForTimeout(300);
ok('a file that isn’t a picture is refused', /not a picture/.test(await p.innerText('body')));
await p.click('#logo-remove'); await p.locator('#logo-none').waitFor();
ok('and it can be removed', (await s.act('invoicing.logo.get')).logo === null);

// ── Customers ──
await press('Escape'); await p.locator('h1').click(); await press('g', 'r'); await p.waitForURL(/receivables/); await p.locator('.tab', { hasText: 'Customers' }).click();
await p.waitForSelector('#customers-body a[href*="partner/new"]');
ok('g r opens Receivables; empty, it offers a new customer', /No customers yet/.test(await p.innerText('#customers-body')));
ok('on: the + menu names it', /Customer/.test(await plus()));
await p.locator('h1').click(); await press('n'); await p.waitForURL(/partner\/new\?role=customer/); await p.waitForFunction(() => document.activeElement.id === 'pe-name');
ok('n: a customer, with the company’s terms', await p.isChecked('#pe-customer') && !(await p.isChecked('#pe-vendor')) && (await p.inputValue('#pe-terms')) === '20');
const codes = await p.$$eval('#pe-vat option', (l) => l.map((o) => o.value));
ok('VAT codes for sales only', codes.includes('SE25') && codes.includes('SEEUS') && !codes.includes('SERC'), codes);
ok('every field stays inside its card', await p.evaluate(() => [...document.querySelectorAll('.pe-card input, .pe-card select, .pe-card textarea')].filter((e) => e.offsetParent).every((e) => e.getBoundingClientRect().right <= e.closest('.pe-card').getBoundingClientRect().right)));
await p.fill('#pe-name', 'Kund AB'); await p.fill('#pe-tax', '556677-8899'); await p.fill('#pe-email', 'faktura@example.com'); await p.selectOption('#pe-vat', 'SE25');
await p.click('#pe-save'); await p.waitForSelector('.pe-msg.ok, .pe-msg.warn');
await p.reload(); await p.waitForFunction(() => document.getElementById('pe-name').value === 'Kund AB');
ok('reopened: the VAT code is there, and nothing counts as changed', (await p.inputValue('#pe-vat')) === 'SE25' && !(await p.locator('#pe-dirty').isVisible()));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + 'customer.png' });
await p.locator('h1').click(); await press('Escape'); await p.waitForURL(/receivables/); await p.waitForSelector('#customers-body tr[data-key]');
const list = await p.innerText('#customers-body');
ok('Esc goes back to Customers, which lists customers only', /Kund AB/.test(list) && /SE25/.test(list) && /faktura@example.com/.test(list) && !/Leverantör/.test(list), list);
ok('as many headings as cells', await p.evaluate(() => document.querySelectorAll('#customers-table thead th').length === document.querySelector('#customers-body tr[data-key]').cells.length));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + 'customers.png' });
const look = (sel) => p.evaluate((q) => ['thead th', 'tbody td', 'tbody a'].map((x) => { const c = getComputedStyle(document.querySelector(q + ' ' + x)); return [c.fontSize, c.padding, c.borderBottomWidth, c.textTransform, c.color, c.textDecorationLine].join(' '); }).join(' | '), sel);
const mine = await look('#customers-table');
const before = (await s.sql(`SELECT * FROM partners WHERE company_id = '${CO}' AND name = 'Kund AB'`))[0];
await press('~'); await p.waitForFunction(() => /Inactive/.test(document.querySelector('#customers-body').innerText));
const after = (await s.sql(`SELECT * FROM partners WHERE company_id = '${CO}' AND name = 'Kund AB'`))[0];
ok('~ changes only whether it is active', JSON.stringify({ ...before, is_active: false }) === JSON.stringify(after), after);
await press('~'); await p.waitForFunction(() => !/Inactive/.test(document.querySelector('#customers-body').innerText));
await press('Enter'); await p.waitForURL(/partner\/.*role=customer/); ok('Enter opens the customer', true);
await p.go('/payables?tab=partners'); await p.waitForSelector('#vendors-body tr[data-key]');
ok('Customers looks like Vendors', (await look('#vendors-table')) === mine, [await look('#vendors-table'), mine]);
const heads = (id) => p.$$eval(id + ' thead th', (l) => l.map((x) => x.textContent.replace('≡', '').trim()).join());
ok('Vendors has the same columns, but for the accounts', (await heads('#vendors-table')) === 'Name,Org / VAT number,Email,CCY,Terms (days),Expense Account,AP Account,Active', await heads('#vendors-table'));
ok('Vendors leaves out those who are only customers', !/Kund AB/.test(await p.innerText('#vendors-body')) && /Leverantör/.test(await p.innerText('#vendors-body')));
await p.locator('h1').click(); await press('/'); await p.keyboard.type('Kund AB'); await p.locator('text=Kund AB').last().waitFor(); await p.waitForTimeout(500);
await press('Enter'); await p.waitForURL(/receivables\?tab=customers&filter/, { timeout: 4000 }).catch(() => {});
ok('search opens the customer in Customers', /receivables\?tab=customers&filter/.test(path()), path());

// ── Vendors, Customers and back by key, without a reload ──
await p.go('/payables?tab=partners'); await p.waitForSelector('#vendors-body tr[data-key]');
await p.locator('h1').click(); await press('g', 'r'); await p.waitForSelector('#customers-body tr[data-key]');
ok('and Customers', (await heads('#customers-table')) === 'Name,Org / VAT number,Email,CCY,Terms (days),Revenue account,AR account,VAT code,Active', await heads('#customers-table'));
await press('g', 'p'); await p.waitForSelector('#vendors-body', { state: 'attached' });
if (!(await p.locator('#tab-vendors.active').count())) await p.locator('.tab', { hasText: 'Vendors' }).click();
await p.waitForTimeout(500);
ok('Vendors is filled in when coming back from Customers', /Leverantör/.test(await p.innerText('#vendors-body')), await p.innerText('#vendors-body'));

// ── Esc on the customer page ──
const customer = async () => { await p.go('/receivables?tab=customers'); await p.waitForSelector('#customers-body tr[data-key]'); await press('Enter'); await p.waitForURL(/partner\//); await p.waitForFunction(() => document.getElementById('pe-name').value); };
const back = () => p.waitForURL(/\/receivables/, { timeout: 3000 }).then(() => true, () => path());
await customer(); await press('Escape'); ok('Esc goes back to Customers', (await back()) === true, path());
await customer(); await p.click('#pe-active'); await p.click('#pe-active'); await press('Escape'); ok('also from a tick box, at once', (await back()) === true, path());
await customer(); await p.click('#pe-name'); await press('Escape'); await p.waitForTimeout(200);
ok('from a field, the first Esc leaves the field', /partner/.test(path()) && (await p.evaluate(() => document.activeElement === document.body)));
await press('Escape'); ok('and the second goes back', (await back()) === true, path());
await customer(); await press('g', 'p'); await p.waitForSelector('#bills-tbody', { state: 'attached' }); await press('Escape'); await p.waitForTimeout(300);
ok('once left, its Esc is gone', /payables/.test(path()), path());
await p.goBack(); await p.waitForSelector('#pe-name'); await p.waitForFunction(() => document.getElementById('pe-name').value); await press('Escape');
ok('reached with the browser’s Back, Esc still goes to Customers', (await back()) === true, path());

// ── Esc on New Payment, the same way ──
const pay = async () => { await p.go('/payment/new'); await p.waitForSelector('#pn-save', { state: 'attached' }); await p.locator('h1').click(); };
await pay(); await press('Escape'); ok('New Payment: Esc goes back to Payables', await p.waitForURL(/\/payables/, { timeout: 3000 }).then(() => true, () => false), path());
await pay(); await press('g', 'r'); await p.waitForSelector('#customers-body', { state: 'attached' }); await press('Escape'); await p.waitForTimeout(400);
ok('once left, its Esc is gone', /receivables/.test(path()), path());

// ── Another company, by the switcher: its own menu ──
await p.go('/receivables'); await p.settled();
await p.click('.tb-company-trigger'); await p.locator(`.tb-company-opt[href="/${OTHER}"]`).click(); await p.waitForURL(new RegExp(`/${OTHER}`)); await p.settled();
await p.locator('h1').first().click(); await press('g', 'r'); await p.waitForTimeout(400);
ok('a company without it: g r does nothing after switching', !/receivables/.test(path()), path());
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
