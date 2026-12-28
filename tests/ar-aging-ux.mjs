/** Receivables → Aging and Control (#1, stage 6): the tables, the way to the
 *  invoices and back, by keyboard, and that Payables' tabs still are theirs. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`;
const s = await session(browser, srv, 'ARUX');
await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'ARUX', company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31') } });
await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
await s.act('invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
for (const name of ['Alfa AB', 'Beta AB']) await s.act('partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country: 'SE' } });
const ids = Object.fromEntries((await s.act('partner.list', { partner_type: 'customer' })).map((x) => [x.name, x.partner_id]));
await s.act('fx.rates.save', { rates: [{ date: D('10-01'), from_currency: 'EUR', to_currency: 'SEK', rate: 10 }] });
const issue = async (who, unit_price, due_date, more = {}) => s.act('invoice.issue', { invoiceId: (await s.act('invoice.draft.save', { invoice: { partner_id: ids[who], date: D('10-01'), due_date, lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }], ...more } })).invoiceId });
await issue('Alfa AB', 800, D('12-10')); const eur = await issue('Alfa AB', 80, D('10-15'), { currency: 'EUR' }); await issue('Beta AB', 400, D('12-31'));
await s.act('payment.record', { invoiceId: (await issue('Beta AB', 40, D('12-31'))).invoiceId, amount: 80, date: D('11-01'), bankAccount: '1930', keepExcess: true });

const p = await s.open(), shot = async (n) => { if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/ar-${n}.png` }); };
const plain = (t) => t.replace(/[\s\u00a0\u202f]+/g, ' ').trim();
const cells = async (l) => (await l.locator('td').allInnerTexts()).map(plain);
await p.go('/receivables?tab=aging');
await p.evaluate((end) => FB.period.set({ start: end.slice(0, 4) + '-01-01', end }), D('12-31')).catch(() => {});
const row = (name) => p.locator('#ap-body tr:not([data-child-of])', { hasText: name });
await row('Alfa AB').waitFor(); await p.settled();
ok('the heading says customer', /Customer/i.test(await p.innerText('#aging-body thead')) && !/Vendor/i.test(await p.innerText('#aging-body thead')));
same('one row per customer, in kronor', [(await cells(row('Alfa AB'))).slice(1), (await cells(row('Beta AB'))).slice(1)], [['', '1 000,00', '', '1 000,00', '', '2 000,00'], ['470,00', '', '', '', '', '470,00']]);
same('the total', (await cells(p.locator('#ap-foot tr'))).slice(-1), ['2 470,00']);
if (!await p.locator('#ap-body tr[data-child-of]').count()) await row('Alfa AB').locator('.fb-fold').click();
await shot('aging');
ok('a foreign invoice shows its own amount too', /100,00 EUR/.test(plain(await p.locator('#ap-body tr[data-child-of]', { hasText: 'EUR' }).innerText())));
await p.locator('#ap-body tr[data-child-of]', { hasText: 'EUR' }).click();
await p.waitForURL(`**/invoice/${eur.invoiceId}**`); await p.waitForSelector('#iv-back'); await p.settled();
ok('a click opens the invoice', true);
await p.keyboard.press('Escape'); await p.waitForURL('**/receivables?tab=aging'); await row('Alfa AB').waitFor(); await p.settled();
ok('Esc comes back to Aging', true);
const focused = () => p.locator('tr.nav-row-focus').first().innerText().catch(() => '');
for (let n = 0; n < 9 && !/Alfa AB/.test(await focused()); n++) await p.keyboard.press('k');
await p.keyboard.press('Enter'); await p.waitForURL('**/receivables?tab=invoices&invoiceIds=**'); await p.waitForSelector('#invoices-tbody tr[data-key]');
same('Enter on a customer lists exactly those invoices', [await p.locator('#invoices-tbody tr[data-key]:not([data-child-of])').count(), await p.locator('#invoices-tbody tr', { hasText: 'Beta AB' }).count()], [2, 0]);

await p.go('/receivables?tab=control'); const line = p.locator('#ar-control-table tbody tr'); await line.waitFor(); await shot('control');
same('Control: ledger, open invoices, difference', (await cells(line)).slice(0, 1).concat((await cells(line)).slice(2)), ['1510', '2 470,00', '2 470,00', '0,00', 'OK', '4', '0,00']);
await p.locator('#ar-control-table tbody a').first().waitFor(); await p.keyboard.press('j'); await p.keyboard.press('l'); await p.keyboard.press('Enter');
await p.waitForURL('**/receivables?tab=invoices&invoiceIds=**'); await p.waitForSelector('#invoices-tbody tr[data-key]');
same('its number leads to those invoices, by keyboard', [await p.locator('#invoices-tbody tr[data-key]:not([data-child-of])').count()], [4]);

await s.act('bill.create', { bill: { partner_name: 'Leverantören AB', vendor_ref: 'L1', date: D('11-01'), due_date: D('12-01'), currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '6540', amount: 100 }] } });
await p.go('/payables?tab=aging'); await row('Leverantören AB').waitFor();
ok('Payables → Aging still shows vendors only', /Vendor/i.test(await p.innerText('#aging-body thead')) && !await row('Alfa AB').count());
await p.locator('.tab[data-tab="control"]').click(); await p.waitForSelector('#ap-control-table tbody tr'); ok('and its Control', /2440/.test(await p.innerText('#ap-control-table')));
same('no page errors', s.errors || [], []);
await browser.close(); await srv.cleanup(); done();
