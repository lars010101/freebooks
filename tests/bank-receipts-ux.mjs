/** Customer payments from the bank file, in the Inbox (#1, stage 5): what the
 *  suggestion says it pays, ~ for a small difference, approving by keyboard. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`;
const s = await session(browser, srv, 'BANKIN');
await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'BANKIN', company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31') } });
await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
await s.act('invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
await s.act('partner.upsert', { partner: { name: 'Kund AB', is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country: 'SE' } });
const partner_id = (await s.act('partner.list', { partner_type: 'customer' }))[0].partner_id;
const issue = async (unit_price) => (await s.act('invoice.issue', { invoiceId: (await s.act('invoice.draft.save', { invoice: { partner_id, date: D('03-10'), due_date: D('04-10'), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }] } })).invoiceId }));
const left = async (i) => { const x = await s.act('invoice.get', { invoiceId: i.invoiceId }); return Math.round((x.amount - x.amount_paid) * 100) / 100; };
const bank = async (description, amount) => {
  const m = await s.act('bank.match', { bankAccount: '1930', line: { date: D('04-01'), description, amount } });
  return (await s.act('journal.propose', { lines: m.lines, description, _match_meta: { statement_account: '1930', evidence: m.evidence, settlement: m.settlement, receipt: m.receipt } })).proposalId;
};
const a = await issue(1000), b = await issue(200);
await bank(`Kund AB Faktura ${a.invoice_number}`, 1400); await bank(`Kund AB Faktura ${b.invoice_number}`, 249.5);

const p = await s.open(), shot = async (n) => { if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/bank-${n}.png` }); };
const plain = (t) => t.replace(/[\s\u00a0\u202f]+/g, ' ');
const row = (i) => p.locator('tr', { hasText: `Faktura ${i.invoice_number}` }).first();
await p.go('/inbox'); await row(a).waitFor(); await shot('list');
ok('the row says which invoice is paid, and the customer', new RegExp(`Kund AB.*Invoice ${a.invoice_number} paid`).test(plain(await row(a).innerText())), await row(a).innerText());
ok('nothing to choose for one paid in full', !/Full|Partial/.test(await row(a).innerText()));
const toggle = row(b).locator('[data-act="verb:~"]');
same('a small difference: written off unless changed', [await toggle.innerText()], ['Full']);
await toggle.click(); await p.waitForFunction((t) => [...document.querySelectorAll('tr')].some((r) => r.innerText.includes(t) && r.innerText.includes('Partial')), `Faktura ${b.invoice_number}`);
ok('~ leaves it open instead', /in part/.test(await row(b).innerText()), await row(b).innerText());
await toggle.click(); await p.waitForFunction((t) => [...document.querySelectorAll('tr')].some((r) => r.innerText.includes(t) && /\bFull\b/.test(r.innerText)), `Faktura ${b.invoice_number}`);

const approve = async (i) => {
  await row(i).locator('td').nth(2).click();
  for (let n = 0; n < 5 && !(await p.locator('tr.nav-row-focus').innerText().catch(() => '')).includes(`Faktura ${i.invoice_number}`); n++) await p.keyboard.press('j');
  await p.keyboard.press('y'); await p.waitForSelector('.fb-modal');
  const text = plain(await p.locator('.fb-modal').innerText()); await shot('approve-' + i.invoice_number);
  await p.locator('.fb-modal').locator('.btn-primary').click(); await p.waitForSelector('.fb-modal', { state: 'detached' }); await p.settled();
  return text;
};
let text = await approve(b);
ok('approving says what is written off', /Written off: 0,50 SEK/.test(text) && /250,00 SEK open/.test(text), text);
text = await approve(a);
ok('and what is kept as the customer’s credit', /Kept as the customer’s credit: 150,00 SEK/.test(text), text);
same('both invoices are paid', [await left(a), await left(b)], [0, 0]);
await p.go(`/invoice/${b.invoiceId}`); await p.waitForSelector('#iv-settled .iv-undo'); await shot('invoice');
ok('the invoice shows the payment and the write-off', /Payment.*249,50/.test(plain(await p.innerText('#iv-settled'))) && /Write-off.*0,50/.test(plain(await p.innerText('#iv-settled'))), await p.innerText('#iv-settled'));
same('no page errors', s.errors, []);
await browser.close(); await srv.cleanup?.();
done();
