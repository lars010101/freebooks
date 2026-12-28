/** An invoice the customer can't pay, money after all, and the EU sales list: the
 *  dialogs, by mouse and keyboard (#1). What they book is in the API tests. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`;
const s = await session(browser, srv, 'BDUX');
await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'BDUX', company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31') } });
await s.act('period.upsert', { period: { period_id: `FY${Y + 1}`, start_date: `${Y + 1}-01-01`, end_date: `${Y + 1}-12-31` } });
await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten'], ['contact_contact_name', 'Bo Ek'], ['contact_contact_phone', '08-123456']]) await s.act('company.attr.save', { key, value });
await s.act('invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
for (const x of [['Alfa AB', 'SE'], ['Kunde GmbH', 'DE', 'DE123456789']]) await s.act('partner.upsert', { partner: { name: x[0], is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country: x[1], tax_id: x[2] } });
const ids = Object.fromEntries((await s.act('partner.list', { partner_type: 'customer' })).map((x) => [x.name, x.partner_id]));
const issue = async (who, unit_price, vat_code = 'SE25') => (await s.act('invoice.issue', { invoiceId: (await s.act('invoice.draft.save', { invoice: { partner_id: ids[who], date: D('10-01'), due_date: D('10-31'), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code }] } })).invoiceId })).invoiceId;
const big = await issue('Alfa AB', 8000), small = await issue('Alfa AB', 1000); await issue('Kunde GmbH', 1500, 'SEEUS');
await s.act('payment.record', { invoiceId: small, amount: 1249.5, date: D('11-01'), bankAccount: '1930' });

const p = await s.open(), shot = async (n) => { if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/bd-${n}.png` }); };
const plain = (t) => t.replace(/[\s\u00a0\u202f]+/g, ' ').trim(), modal = p.locator('.fb-modal'), text = async () => plain(await modal.innerText());
const button = (t) => modal.locator('button', { hasText: t });
const openInvoice = async (id) => { await p.go(`/invoice/${id}`); await p.waitForSelector('#iv-back'); await p.settled(); };
await openInvoice(big); await p.locator('#iv-writeoff').waitFor();
await p.keyboard.press('W'); await modal.waitFor(); await shot('loss');
const t1 = await text();
ok('W on an unpaid invoice: the conditions and the voucher', /must be confirmed/.test(t1) && /6351 .*8 000,00/.test(t1) && /2611 .*2 000,00/.test(t1) && /1510 .*10 000,00/.test(t1), t1);
await button('Write off').click(); ok('it needs to know what shows the loss', await modal.isVisible() && /Enter the date/.test(await text()));
await p.fill('#bd-date', D('12-15')); await p.locator('#bd-voucher', { hasText: 'Dec 15' }).waitFor(); ok('the voucher follows the date', true);
await p.fill('#bd-reason', 'Bankruptcy'); await button('Write off').click(); await modal.waitFor({ state: 'hidden' });
await p.locator('#iv-status', { hasText: 'Bad debt' }).waitFor(); await p.settled(); await shot('written-off');
ok('the invoice says so, and can’t be written off or credited again', !await p.locator('#iv-writeoff').isVisible() && !await p.locator('#iv-credit').isVisible());
await p.keyboard.press('P'); await modal.waitFor(); await p.waitForSelector('#cr-amount'); await shot('recover');
same('P: the customer paid after all, for what was written off', [plain(await p.inputValue('#cr-amount'))], ['10 000,00']);
await p.fill('#cr-amount', '2500'); await button('Record payment').click(); await modal.waitFor({ state: 'hidden' });
await p.locator('body', { hasText: 'Paid after a bad debt' }).waitFor(); await p.settled();
const inv = await s.act('invoice.get', { invoiceId: big }); same('booked on the invoice', [inv.bad_debt_left, inv.payments.map((x) => x.method).sort().join()], [7500, 'bad_debt,recovered']);
await p.go(`/receivables?tab=invoices&invoiceIds=${big},${small}`); await p.locator('#invoices-tbody tr[data-key]', { hasText: 'Alfa AB' }).first().waitFor();
ok('the list marks it', await p.locator('#invoices-tbody tr', { hasText: 'Bad debt' }).count() === 1);
await openInvoice(small); await p.keyboard.press('W'); await modal.waitFor(); await shot('small');
ok('a small remainder is still rounding, with the other way beside it', /rounding loss/.test(await text()) && await button('can’t pay').isVisible());
await button('can’t pay').click(); await p.waitForSelector('#bd-reason'); ok('which leads to the bad debt', /Write off as a bad debt/.test(await text()));
await p.keyboard.press('Escape');

await p.go('/calendar'); await p.locator('.tab[data-tab="reminders"]').click();
const row = p.locator('#reminders-body tr', { hasText: 'EU Sales List' }); await row.first().waitFor(); await p.settled(); await shot('reminders');
same('Reminders: one list, for the quarter', [await row.count(), new RegExp(`${Y}-Q4`).test(await row.innerText())], [1, true]);
await row.locator('a[href*="/sales-list/file"]').click(); await p.waitForSelector('#sales-list'); await shot('sales-list');
ok('it shows the customers first', /DE123456789 Kunde GmbH 1 500/.test(await text()), await text());
const [file] = await Promise.all([p.waitForEvent('download'), button('Create the file').click()]);
same('and makes the file', [file.suggestedFilename()], [`periodisksammanstallning${Y}Q4.txt`]);
same('no page errors', s.errors || [], []);
await browser.close(); await srv.cleanup(); done();
