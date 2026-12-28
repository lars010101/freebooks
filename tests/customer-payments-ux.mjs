/** Customer payments and credit notes on screen (#1, stage 4): receiving a
 *  payment, one that is too big, write-off and undo, crediting an invoice,
 *  using and paying back a credit, by keyboard; and the cash method's step in
 *  the Close Checklist. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`;
const setUp = async (co, more) => {
  const s = await session(browser, srv, co);
  await s.act('setup.add_company', { firstPeriod: true, company: { company_id: co, company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31'), ...more } });
  await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
  await s.act('invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
  await s.act('partner.upsert', { partner: { name: 'Kund AB', is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country: 'SE' } });
  const partner_id = (await s.act('partner.list', { partner_type: 'customer' }))[0].partner_id;
  s.issue = async (unit_price, due = '04-10') => (await s.act('invoice.issue', { invoiceId: (await s.act('invoice.draft.save', { invoice: { partner_id, date: D('03-10'), due_date: D(due), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }] } })).invoiceId })).invoiceId;
  s.left = async (id) => { const i = await s.act('invoice.get', { invoiceId: id }); return Math.round((i.amount - i.amount_paid) * 100) / 100; };
  return s;
};
const s = await setUp('KUNDUX'), p = await s.open();
await s.act('period.upsert', { period: { period_id: 'NOW', period_name: 'NOW', start_date: `${Y + 1}-01-01`, end_date: `${Y + 1}-12-31` } }); // credit is used and undone today
const shot = async (n) => { if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + 'pay-' + n + '.png' }); };
const path = () => new URL(p.url()).pathname + new URL(p.url()).search;
const button = (name) => p.locator('.fb-modal').getByRole('button', { name, exact: true });
const plain = (t) => t.replace(/[\s\u00a0\u202f]/g, '').replace(/−/g, '-');
const a = await s.issue(1000), b = await s.issue(200, '04-20');
const list = async () => { await p.go(`/receivables?dateFrom=${D('01-01')}&dateTo=${D('12-31')}`); await p.settled(); };
const row = (id) => p.locator(`#invoices-tbody tr[data-key="${id}"]`);
const focus = async (id) => { for (let i = 0; i < 12; i++) await p.keyboard.press('k'); for (let i = 0; i < 12; i++) { if (await p.locator(`tr.nav-row-focus[data-key="${id}"]`).count()) return; await p.keyboard.press('j'); } throw new Error('row not reached'); };
const payForm = async () => { await p.waitForURL(/payment\/new/); await p.waitForSelector('.pn-bill-row'); await p.waitForFunction(() => document.getElementById('pn-acct').value); await p.fill('#pn-date', D('04-01')); };

// ── A payment that is too big ──
await list(); await focus(a); await p.keyboard.press('P'); await payForm();
same('P on an invoice: its payment form, oldest invoice first, this one ticked', [path(), await p.locator('h1').innerText(), await p.locator('.pn-bill-row').evaluateAll((l) => l.map((r) => [r.querySelector('.pn-check').checked, r.querySelector('.pn-alloc').value]))], [`/KUNDUX/payment/new?invoiceId=${a}`, 'Payment from Customer', [[true, '1250.00'], [false, '']]]);
await p.locator('.pn-alloc').first().fill('1400'); await p.keyboard.press('Escape'); await p.keyboard.press('w'); await p.waitForSelector('.fb-modal');
ok('more than is open: asked about first', /150,00SEKmore/.test(plain(await p.locator('.fb-modal').innerText())), await p.locator('.fb-modal').innerText()); await shot('ask');
await button('Change the amount').click(); await p.waitForSelector('.fb-modal', { state: 'detached' });
same('nothing is booked until it is confirmed', [await s.left(a)], [1250]);
await p.click('#pn-save'); await button('Keep as credit').click(); await p.waitForURL(/receivables/);
await list();
const over = (await s.act('invoice.list', { threshold: 100 })).data.find((i) => i.doc_type === 'overpayment');
ok('the rest stands in the list as the customer’s credit, with a minus', /KundAB.*-150,00-150,00Overpaid/.test(plain(await row(over.invoice_id).innerText())), plain(await row(over.invoice_id).innerText()));
ok('and lowers what is outstanding', plain(await p.innerText('#kpi-outstanding')) === '100,00', await p.innerText('#kpi-outstanding')); await shot('list');

// ── Using it ──
await focus(over.invoice_id); await p.keyboard.press('P'); await p.waitForSelector('.cc-use');
same('P on a credit: suggested on the open invoice', [await p.locator('.cc-use').evaluateAll((l) => l.map((i) => [i.dataset.invoice, i.value]))], [[[b, '150.00']]]); await shot('use');
await button('Use credit').click(); await p.waitForSelector('.fb-modal', { state: 'detached' }); await p.settled();
same('used', [await s.left(b)], [100]);

// ── The invoice's page: what settled it, undo ──
await row(b).locator('a[href*="/invoice/"]').first().click(); await p.waitForSelector('#iv-settled .iv-undo');
ok('the page shows it, with its voucher', /Creditused.*150,00.*AR/.test(plain(await p.innerText('#iv-settled'))), await p.innerText('#iv-settled')); await shot('page');
await p.click('.iv-undo'); ok('undo says that more is undone', /together/.test(await p.locator('.fb-modal').innerText()));
await button('Undo').click(); await p.waitForFunction(() => !document.querySelector('#iv-settled .iv-undo')); await p.settled();
same('undone: open again', [await s.left(b)], [250]);

// ── Write off ──
await p.keyboard.press('P'); await payForm(); await p.locator('.pn-bill-row:has(.pn-check:checked) .pn-alloc').fill('249.60'); await p.fill('#pn-ref', 'BG 77'); await p.click('#pn-save'); await p.waitForURL(/receivables/);
await p.go('/invoice/' + b); await p.waitForSelector('#iv-writeoff:visible'); await p.keyboard.press('W'); await p.waitForSelector('.fb-modal'); await button('Write off').click(); await p.waitForFunction(() => /Paid/.test(document.getElementById('iv-status').textContent));
ok('W closes the last 0.40', /BG77.*249,60/.test(plain(await p.innerText('#iv-settled'))) && /Write-off.*0,40/.test(plain(await p.innerText('#iv-settled'))) && !(await p.isVisible('#iv-pay')), await p.innerText('#iv-settled'));

// ── Credit note ──
await p.go('/invoice/' + a); await p.waitForSelector('#iv-credit:visible'); await p.keyboard.press('x'); await p.waitForURL(/credits=/); await p.waitForSelector('#iv-credits');
const val = (q) => p.locator(q).inputValue();
same('x: a credit note with the invoice’s lines, customer fixed, amounts in Debit', [await p.innerText('#iv-title'), await val('#iv-partner'), await p.isDisabled('#iv-partner'), await p.isVisible('#iv-due'), plain(await val('input.bl-price')), plain(await val('.bl-row:not(.bl-auto) input.bl-debit'))], ['New Credit Note', 'Kund AB', true, false, '1000,00', '1000,00']);
await p.fill('#iv-date', D('04-05')); await p.locator('input.bl-price').first().fill('5000'); await p.click('#iv-issue'); await p.waitForFunction(() => document.getElementById('iv-msg').textContent);
ok('more than the invoice is refused', /Only 1250.00 SEK of invoice 1/.test(await p.innerText('#iv-msg')), await p.innerText('#iv-msg'));
await p.locator('input.bl-price').first().fill('400'); await p.locator('h1').click(); await p.keyboard.press('w'); await p.waitForSelector('.fb-modal'); await shot('credit-ask');
ok('w: shows what happens, and that it was paid already', /500.00 SEK of this is already paid/.test(await p.locator('.fb-modal').innerText()), await p.locator('.fb-modal').innerText());
await button('Issue credit note').click(); await p.waitForSelector('#iv-refund:visible');
ok('issued, in the same number series', (await p.innerText('#iv-title')) === 'Credit note 3' && /Open/.test(await p.innerText('#iv-status')), await p.innerText('#iv-title')); await shot('credit');
const cn = path().split('/').pop();
await p.click('#iv-refund'); await p.waitForSelector('#cr-date'); await p.fill('#cr-date', D('04-06')); await p.fill('#cr-amount', '600'); await button('Record refund').click(); await p.waitForFunction(() => /more than/.test(document.querySelector('.fb-modal')?.textContent || ''));
ok('paying back too much is refused in the dialog', true);
await p.fill('#cr-amount', '500'); await button('Record refund').click(); await p.waitForFunction(() => /Used/.test(document.getElementById('iv-status')?.textContent || ''));
same('paid back', [await s.left(cn)], [0]);
await p.keyboard.press('o'); await p.waitForURL(/print/); const doc = await p.waitForFunction(() => document.getElementById('ip-sheet')?.shadowRoot?.textContent); await shot('print');
ok('the printed credit note names its invoice', /Kreditnota[\s\S]*Krediterar faktura1 \(/.test(await doc.jsonValue()), await doc.jsonValue());
await p.go('/invoice/' + a); await p.waitForSelector('#iv-settled a'); ok('the invoice names its credit note', /Credit notes: 3/.test(await p.innerText('#iv-settled')), await p.innerText('#iv-settled'));

// ── The payments list and the voucher ──
await p.go(`/bank?tab=payments&dateFrom=${D('01-01')}&dateTo=${D('12-31')}`); await p.settled();
const pays = plain(await p.innerText('#payments-tbody'));
ok('Bank → Payments has them, in and out', /OutKundAB3500,00Refund/.test(pays) && /InKundAB1.*1250,00Manual/.test(pays) && /Keptascredit/.test(pays), pays); await shot('bank');
await p.go('/invoice/' + b); await p.waitForSelector('#iv-settled a[href*="voucher"]'); await p.locator('#iv-settled a[href*="voucher"]').first().click(); await p.waitForFunction(() => /Invoice 2/.test(document.getElementById('jv-origin')?.textContent || ''));
ok('the payment’s voucher leads back to its invoice', true);

// ── From the + menu, without an invoice; dark mode for the looks ──
await p.click('#tb-new-btn'); await p.getByText('Payment from Customer').click(); await p.waitForURL(/from=customer/); await p.settled(); await p.fill('#pn-partner', 'Kund'); await p.locator('.fb-dd-item', { hasText: 'Kund AB' }).click();
ok('+ → Payment from Customer; the customer’s credit is mentioned', /150,00SEKtotheircredit/.test(plain(await p.innerText('#pn-credits'))) && /No open invoices/.test(await p.innerText('#pn-bills')), await p.innerText('#pn-credits'));
await p.getByText('Use it first').click(); await p.waitForSelector('#cr-date'); ok('and with no invoice to use it on, paying back is offered', /no open invoice/.test(await p.locator('.fb-modal').innerText()));
await button('Record refund').click(); await p.waitForSelector('#pn-credits', { state: 'hidden' }); ok('done there, the form is up to date', /150,00SEKrecorded/.test(plain(await p.innerText('#pn-msg'))), await p.innerText('#pn-msg'));

// ── Cash method: the Close Checklist books customers' open invoices too ──
const k = await setUp('KUNDKM', { accounting_method: 'cash' }), open = await k.issue(1000), q = await k.open();
await k.act('payment.record', { invoiceId: open, amount: 250, date: D('04-01'), bankAccount: '1930' });
await q.go('/calendar'); await q.locator('.tab[data-tab="checklist"]').click(); const step = q.locator('#checklist-body tr', { hasText: 'Open invoices booked' }).first(); await step.waitFor();
ok('the step counts it', /1 open document, 1[\s\u00a0\u202f]?[.,]?000[.,]00 SEK/.test(await step.innerText()), await step.innerText());
await step.locator('button, a').first().click(); await q.waitForSelector('.fb-modal'); ok('and lists it', /To receive · 1 · Kund AB/.test(await q.locator('.fb-modal').innerText()), await q.locator('.fb-modal').innerText());
await q.locator('.fb-modal').getByRole('button', { name: 'Book them' }).click(); await q.waitForSelector('.fb-modal', { state: 'detached' }); await q.settled();
same('booked as receivables', [(await k.sql(`SELECT CAST(SUM(debit_home - credit_home) AS DOUBLE) AS n FROM journal_entries WHERE company_id = 'KUNDKM' AND account_code = '1510'`))[0].n], [1000]);
ok('and the step is done', /Nothing left to book/.test(await step.innerText()), await step.innerText());

// ── Chart of Accounts: blanks filled in by account number, seen first ──
for (let i = 0; i < 2; i++) await k.act('coa.upsert', { account: { account_code: '1941', account_name: 'Sparkonto', account_type: 'Asset' } }); // the second save leaves both blank
await q.go('/accounting?tab=coa'); await q.click('#coa-fill'); await q.waitForSelector('.fb-modal');
ok('Fill in…: shows what would be saved', /1941 Sparkonto\s+Cash and Equivalents\s+Cash/.test(await q.locator('.fb-modal').innerText()), await q.locator('.fb-modal').innerText()); if (process.env.SHOT) await q.screenshot({ path: process.env.SHOT + 'pay-coa.png' });
await q.locator('.fb-modal').getByRole('button', { name: 'Fill in', exact: true }).click(); await q.waitForSelector('#coa-missing', { state: 'hidden' });
same('saved, and nothing left to fill in', await k.sql(`SELECT account_subtype AS s, cf_category AS c FROM accounts WHERE company_id = 'KUNDKM' AND account_code = '1941'`), [{ s: 'Cash and Equivalents', c: 'Cash' }]);

same('no page errors', [...s.errors, ...k.errors], []);
await browser.close(); await srv.cleanup?.();
done();
