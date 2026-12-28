/** Customer invoices on screen (#1, stage 2): the form by keyboard, what fills
 *  itself in, drafts, the preview, issuing and the lock, and the list. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done, unknownFields, readIds, setControl } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'INVUX';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
for (const key of ['invoicing_enabled', 'centers_enabled', 'multi_currency']) await s.act('posting_rules.attr.save', { key, value: true });
await s.act('center.upsert', { center: { center_id: 'CA', center_type: 'Cost', name: 'Center CA' } });
await s.act('fx.rates.save', { rates: [{ date: '2026-03-10', from_currency: 'EUR', to_currency: 'SEK', rate: 11 }] });
const add = (partner) => s.act('partner.upsert', { partner: { is_customer: true, is_vendor: false, ...partner } });
await add({ name: 'Kund AB', payment_terms_days: 20 });
await add({ name: 'Bokköparen AB', address: 'Vägen 2\n222 33 Byn', default_sales_vat_code: 'SE6', default_revenue_account: '3010', default_currency: 'EUR', payment_terms_days: 0 });
const p = await s.open();
const path = () => new URL(p.url()).pathname + new URL(p.url()).search;
const press = async (...k) => { for (const x of k) await p.keyboard.press(x); };
const val = (id) => p.locator('#' + id).inputValue();
const line = (i, c) => p.locator('#be-lines-body .bl-row:not(.bl-auto)').nth(i).locator('.bl-' + c);
const pick = async (name) => { await p.fill('#iv-partner', name.slice(0, 5)); await p.locator('.fb-dd-item', { hasText: name }).click(); };
const msg = () => p.locator('#iv-msg').innerText();
const heading = () => p.locator('h1').first().click();
const shot = async (n) => { if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + n + '.png' }); };
const list = async () => (await s.act('invoice.list', { threshold: 100 })).data;

// ── To the form: the + menu, g r then n ──
await p.go('/receivables'); await p.settled();
ok('Receivables opens on Invoices, empty, with a link to make one', /No invoices here/.test(await p.innerText('#invoices-tbody')), await p.innerText('#invoices-tbody'));
await p.click('#tb-new-btn'); await p.locator('#tb-new-dropdown', { hasText: 'Invoice to Customer' }).getByText('Invoice to Customer').click(); await p.waitForURL(/invoice\/new/);
ok('+ → Invoice to Customer opens the form', true);
await p.go('/receivables'); await p.settled(); await heading(); await press('n'); await p.waitForURL(/invoice\/new/); await p.waitForFunction(() => document.querySelector('.bl-row .bl-acct')?.value);
ok('n in the list opens it too', true);

// ── What fills itself in ──
await setControl(p.locator('#iv-date'), '2026-03-10'); await p.locator('#iv-date').dispatchEvent('change');
await pick('Kund AB');
same('customer: terms, currency, VAT code and account are filled in', [await val('iv-due'), await val('iv-ccy'), await line(0, 'vat').inputValue(), await line(0, 'acct').inputValue()], ['2026-03-30', 'SEK', 'SE25', '3040']);
ok('a missing address is said under the name', /No address/.test(await p.innerText('#iv-customer')));
await pick('Bokköparen AB');
same('another customer: they follow', [await val('iv-due'), await val('iv-ccy'), await line(0, 'vat').inputValue(), await line(0, 'acct').inputValue()], ['2026-03-10', 'EUR', 'SE6', '3010']);
await line(0, 'vat').fill('SE12'); await p.fill('#iv-due', '2026-05-01'); await pick('Kund AB');
same('but what was typed stays', [await val('iv-due'), await line(0, 'vat').inputValue()], ['2026-05-01', 'SE12']);

// ── Sums ──
await line(0, 'vat').fill('SE25'); await line(0, 'desc').fill('Arbete'); await line(0, 'qty').fill('10'); await line(0, 'price').fill('100');
ok('the amount stands in Credit and the VAT on a row of its own', /1.000[.,]00/.test(await line(0, 'credit').inputValue()) && /250[.,]00/.test(await p.locator('.bl-auto .bl-credit').inputValue()) && /1.250[.,]00/.test(await p.innerText('#iv-amount')), await p.innerText('#iv-amount'));
// A field's suggestions close 150 ms after it is left, and Esc closes them first.
await line(0, 'desc').click(); await p.waitForFunction(() => !FB.dropdown.isOpen()); await press('Escape', 'n'); await p.waitForTimeout(100); await p.keyboard.type('Avdrag');
await line(1, 'price').fill('-100');
ok('n adds a line; a deduction stands in Debit', /100[.,]00/.test(await line(1, 'debit').inputValue()) && (await line(1, 'credit').inputValue()) === '' && /1.125[.,]00/.test(await p.innerText('#iv-amount')), await p.innerText('#iv-amount'));
await shot('form');

// ── Issue: refused, saying and marking what is missing ──
await line(1, 'desc').fill(''); await heading(); await press('w'); await p.waitForFunction(() => document.getElementById('iv-msg').textContent);
ok('w: refused, naming what is missing', /Missing: .*Description on line 2.*your address.*the customer’s address/.test(await msg()), await msg());
ok('and it is marked', (await line(1, 'desc').evaluate((e) => e.classList.contains('req'))) && (await p.locator('#iv-partner.req').count()) === 1);
ok('nothing was saved', !(await list()).length);
await line(1, 'desc').fill('Avdrag');
for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
await s.act('invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
const kund = (await s.act('partner.list', { partner_type: 'customer' })).find((x) => x.name === 'Kund AB');
await s.act('partner.upsert', { partner: { ...kund, address: 'Gatan 1\n111 22 Orten', tax_id: '556036-0793' } });

// ── A draft: every field comes back ──
const H = { 'iv-partner': 'Kund AB', 'iv-date': '2026-03-10', 'iv-due': '2026-05-01', 'iv-ccy': 'SEK', 'iv-delivery': '2026-03-05', 'iv-yourref': 'PO "7" <b>', 'iv-ourref': 'Åsa', 'iv-memo': 'egen \'not\'' };
for (const id of ['iv-delivery', 'iv-yourref', 'iv-ourref', 'iv-memo']) await setControl(p.locator('#' + id), H[id]);
const L = ['desc', 'qty', 'unit', 'price', 'disc', 'vat', 'acct', 'cc'], first = ['Arbete <b>&"', '1.5', 'tim', '100.25', '10', 'SE25', '3010', 'CA'];
const missing = await unknownFields(p, '.page', [...Object.keys(H), ...L.map((c) => 'bl-' + c), 'bl-debit', 'bl-credit']);
ok('every field on the page has a check', !missing.length, missing);
for (const [i, c] of L.entries()) await line(0, c).fill(first[i]);
await heading(); await press('W'); await p.waitForFunction(() => /Draft saved/.test(document.getElementById('iv-msg').textContent));
ok('W saves a draft, with its own address', /\/invoice\/[0-9a-f-]+$/.test(path()) && !(await p.locator('#iv-dirty').isVisible()), path());
const url = path().replace('/' + CO, ''), id = url.split('/').pop();
await p.go(url); await p.waitForFunction(() => document.getElementById('iv-partner').value);
same('reopened: the head is as entered', await readIds(p, Object.keys(H)), H);
same('and the line', await Promise.all(L.map((c) => line(0, c).evaluate((e) => e.value))), first);
ok('it says Draft, and nothing is unsaved', /Draft/.test(await p.innerText('h1')) && !(await p.locator('#iv-dirty').isVisible()));

// ── Issue: preview, cancel, issue ──
await p.fill('#iv-memo', ''); await heading(); await press('w'); await p.locator('.fb-modal-overlay').waitFor();
const text = await p.locator('.fb-modal-overlay').innerText();
ok('the preview has number, OCR, VAT, voucher and what is worth knowing', /Issue invoice 1\?/.test(text) && /133/.test(text) && /SE25/.test(text) && /1510/.test(text) && /No payment details/.test(text) && /can’t be changed or deleted/.test(text), text);
await shot('preview');
await p.locator('.fb-modal-overlay button', { hasText: 'Cancel' }).click();
ok('Cancel: still a draft, no number taken', (await list())[0].invoice_number === null);
await p.locator('#iv-issue').click(); await p.locator('.fb-modal-overlay button', { hasText: 'Issue invoice' }).click();
await p.waitForFunction(() => /^Invoice 1$/.test(document.querySelector('#iv-title')?.textContent || ''));
ok('issued: number, OCR and voucher are shown', (await p.innerText('#iv-number')) === '1' && (await p.innerText('#iv-ocr')) === '133' && /AR 00001/.test(await p.innerText('#iv-voucher')), [await p.innerText('#iv-number'), await p.innerText('#iv-ocr'), await p.innerText('#iv-voucher')]);
same('locked but for due date, references and note', await p.$$eval('.page input:not([disabled]):not([type=hidden])', (l) => l.map((x) => x.id)), ['iv-due', 'iv-yourref', 'iv-ourref', 'iv-memo']);
ok('no Issue, Save, Add line or Delete', !(await p.locator('#iv-issue:visible, #iv-save:visible, #iv-add:visible, #iv-delete:visible, .be-line-x:visible').count()));
await shot('issued');
const name = p.locator('.be-partner-link');
ok('the customer’s name is the link, and no second one', (await name.innerText()) === 'Kund AB' && (await p.locator('#iv-customer a').count()) === 0 && (await p.innerText('#iv-customer')).trim() === 'Gatan 1\n111 22 Orten');
await name.click(); await p.waitForURL(/partner\//); await p.waitForFunction(() => document.getElementById('pe-name').value === 'Kund AB'); await press('Escape');
ok('and Esc there comes back to the invoice', await p.waitForURL((u) => u.pathname.endsWith(id), { timeout: 3000 }).then(() => true, () => false), path());
await p.waitForFunction(() => /Invoice 1/.test(document.querySelector('#iv-title')?.textContent || ''));
await p.goto(`${srv.baseUrl}/${CO}/partner/${kund.partner_id}?role=customer&back=` + encodeURIComponent('//example.com')); await p.settled(); await press('Escape'); await p.waitForURL(/receivables/);
ok('an address from elsewhere is not followed', path() === `/${CO}/receivables?tab=customers`, path());
await p.go('/receivables?tab=invoices'); await p.waitForSelector('#invoices-tbody tr[data-key]');
// ── The printed invoice: o, print, back ──
const paper = () => p.waitForFunction(() => document.getElementById('ip-sheet')?.shadowRoot).then(() => p.evaluate(() => document.getElementById('ip-sheet').shadowRoot.querySelector('.inv').innerText));
ok('an issued invoice has the printed one as its action', (await p.locator('#invoices-tbody [data-act="verb:o"]').count()) === 1);
await p.locator('#invoices-tbody tr[data-key]').first().click({ position: { x: 3, y: 3 } }).catch(() => {}); await p.go('/receivables?tab=invoices'); await p.waitForSelector('#invoices-tbody tr[data-key]');
await press('o'); await p.waitForURL(/\/print/); const doc1 = await paper();
ok('o in the list opens it', /Faktura/.test(doc1) && /Kund AB/.test(doc1) && /Säte\s+Orten/.test(doc1), doc1);
await shot('print');
await p.evaluate(() => { window.printed = 0; window.print = () => { window.printed++; }; }); await press('p'); await p.click('#ip-print');
ok('p and the button print', (await p.evaluate(() => window.printed)) === 2);
await p.emulateMedia({ media: 'print' });
same('on paper: only the invoice, at the top left', await p.evaluate(() => { const r = document.getElementById('ip-sheet').getBoundingClientRect(); return [document.getElementById('top-bar').offsetHeight, document.querySelector('.ip-bar').offsetHeight, Math.round(r.left), Math.round(r.top)]; }), [0, 0, 0, 0]);
const pages = async () => ((await p.pdf({ preferCSSPageSize: true, printBackground: true })).toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
ok('one page', (await pages()) === 1, await pages());
await p.emulateMedia({ media: 'screen' });
await press('Escape'); ok('Esc goes back to the list it came from', await p.waitForURL(/receivables\?tab=invoices/, { timeout: 3000 }).then(() => true, () => false), path());
await p.waitForSelector('#invoices-tbody tr[data-key]');
await p.locator('#invoices-tbody a', { hasText: 'Kund AB' }).click(); await p.waitForURL(/partner\//); await p.waitForFunction(() => document.getElementById('pe-name').value); await press('Escape');
ok('the name in the list opens the customer, and Esc comes back', await p.waitForURL(/receivables\?tab=invoices/, { timeout: 3000 }).then(() => true, () => false), path());
await p.go(url); await p.waitForFunction(() => /Invoice 1/.test(document.querySelector('#iv-title')?.textContent || ''));
await p.fill('#iv-yourref', 'Bo'); await p.locator('#iv-yourref').blur(); await p.waitForFunction(() => /Saved/.test(document.getElementById('iv-msg').textContent));
ok('and it says the printed invoice stays', /printed invoice stays/.test(await msg()), await msg());
await heading(); await press('o'); await p.waitForURL(/\/print/); ok('o on the invoice shows it, as issued', !/Er referens\s+Bo/.test(await paper())); await press('Escape'); await p.waitForURL((u) => u.pathname.endsWith(id)); await p.waitForFunction(() => /Invoice 1/.test(document.querySelector('#iv-title')?.textContent || ''));
ok('a reference changed afterwards is saved', (await s.act('invoice.get', { invoiceId: id })).your_reference === 'Bo');
await p.locator('#iv-voucher a').click(); await p.waitForURL(/journal\/voucher/); await p.locator('a', { hasText: 'Invoice 1' }).first().waitFor();
ok('the voucher has the invoice as its document', /\/print$/.test(await p.locator('#jv-invoice-doc a').getAttribute('href')) && await p.locator('#jv-invoice-doc a').isVisible());
await p.locator('a', { hasText: 'Invoice 1' }).first().click(); await p.waitForURL(/invoice\//);
ok('the voucher links back to the invoice', path().endsWith(id), path());
await p.waitForFunction(() => /Invoice 1/.test(document.querySelector('#iv-title')?.textContent || '')); await heading(); await press('Escape');
ok('Esc goes back to the list', await p.waitForURL(/receivables/, { timeout: 3000 }).then(() => true, () => false), path());

// ── The list, like Bills ──
const book = (await s.act('partner.list', { partner_type: 'customer' })).find((x) => x.name === 'Bokköparen AB').partner_id;
const make = async (issue, more) => { const d = await s.act('invoice.draft.save', { invoice: { partner_id: book, date: '2026-03-10', due_date: '2026-03-20', currency: 'EUR', lines: [{ description: 'Böcker', quantity: 2, unit_price: 50, vat_code: 'SE6' }, { description: 'Frakt', unit_price: 10, vat_code: 'SE25' }], ...more } }); if (issue) await s.act('invoice.issue', { invoiceId: d.invoiceId }); return d.invoiceId; };
await make(true); const dr = await make(false);
await p.go('/receivables?tab=invoices&dateFrom=2026-01-01&dateTo=2026-12-31'); await p.waitForSelector('#invoices-tbody tr[data-key]');
const row = (k) => p.locator(`#invoices-tbody tr[data-key="${k}"]`);
ok('a draft has an action, so the column is there', await p.locator('#invoices-table th').last().isVisible());
ok('three invoices, the draft without a number', (await p.locator('#invoices-tbody tr[data-key]').count()) === 3 && /Draft/.test(await row(dr).innerText()), await p.innerText('#invoices-tbody'));
ok('what is owed is in the company’s currency', !/^(—|0[.,]00)$/.test(await p.innerText('#kpi-outstanding')), await p.innerText('#kpi-outstanding'));
const size = (t) => p.evaluate((id) => { const x = document.getElementById(id), f = (e) => { const c = getComputedStyle(e); return [c.fontSize, c.padding, c.fontFamily].join(); }; return JSON.stringify([f(x.querySelector('th')), [...x.querySelectorAll('thead th')].map((h) => Math.round(h.getBoundingClientRect().width))]); }, t);
const mine = await size('invoices-table'); await shot('list');
await heading(); await press('g', 'g'); await row(dr).click().catch(() => {}); await p.waitForTimeout(200);
if (/invoice\//.test(path())) { await p.go('/receivables?tab=invoices'); await p.waitForSelector('#invoices-tbody tr[data-key]'); }
await heading(); await press('j', 'k', 'Space'); await p.locator('#invoices-tbody tr[data-child-of] .amt').first().waitFor();
const kids = await p.locator('#invoices-tbody tr[data-child-of]').allInnerTexts();
ok('Space unfolds the lines and the VAT', kids.length === 4 && /Böcker/.test(kids[0]) && /SE6/.test(kids.join()) && /SE25/.test(kids.join()), kids);
await press('Enter'); await p.waitForURL(/\/invoice\//); ok('Enter opens it', true);
await p.go('/receivables?tab=invoices'); await p.waitForSelector('#invoices-tbody tr[data-key]');
await row(dr).locator('.row-afford').click(); await p.locator('.fb-modal-overlay').waitFor();
ok('✓ on a draft opens it with the preview', /Issue invoice 3\?/.test(await p.locator('.fb-modal-overlay').innerText()), path());
await p.locator('.fb-modal-overlay button', { hasText: 'Cancel' }).click();
await p.locator('#iv-delete').click(); await p.locator('.fb-modal-overlay button', { hasText: 'Delete draft' }).click(); await p.waitForURL(/receivables/);
ok('a draft can be deleted', (await list()).length === 2);
await s.act('bill.create', { bill: { partner_name: 'Lev', vendor_ref: 'R', date: '2026-03-10', due_date: '2026-04-10', currency: 'EUR', ap_account: '2440', lines: [{ description: 'x', amount: 100, expense_account: '5010' }] } });
await s.act('bill.create', { bill: { partner_name: 'Lev', vendor_ref: 'R2', date: '2026-03-10', due_date: '2026-04-10', currency: 'SEK', ap_account: '2440', lines: [{ description: 'x', amount: 100, expense_account: '5010' }] } });
await p.go('/payables?tab=bills'); await p.waitForSelector('#bills-tbody tr[data-key]');
ok('the list has the Bills list’s type and column widths', (await size('bills-table')) === mine, [await size('bills-table'), mine]);

// ── Vendors' names in the same way ──
const lev = await s.act('partner.upsert', { partner: { name: 'Leverans AB', is_vendor: true } });
const b = await s.act('bill.create', { bill: { partner_id: lev.partnerId || lev.partner_id, partner_name: 'Leverans AB', vendor_ref: 'L1', date: '2026-03-10', due_date: '2026-04-10', currency: 'SEK', ap_account: '2440', lines: [{ description: 'x', amount: 100, expense_account: '5010' }] } });
await s.act('payment.record', { billId: b.billId, date: '2026-03-11', amount: 40, bankAccount: '1930' });
for (const [from, sel] of [['/payables?tab=bills', '#bills-tbody a'], ['/bill/' + b.billId, '.be-partner-link'], ['/bank?tab=payments', '#tab-payments a']]) {
  await p.go(from); await p.locator(sel, { hasText: 'Leverans AB' }).first().click(); await p.waitForURL(/partner\//); await p.waitForFunction(() => document.getElementById('pe-name').value === 'Leverans AB'); await press('Escape');
  ok(from.split('/')[1] + ': the vendor’s name opens the vendor, and Esc comes back', await p.waitForURL((u) => u.pathname + u.search === `/${CO}${from}`, { timeout: 3000 }).then(() => true, () => false), path());
  if (process.env.SHOT && /^.bill/.test(from)) { await p.settled(); await shot('bill'); }
}

// ── Search ──
await heading(); await press('/'); await p.keyboard.type('Bokköparen'); await p.waitForTimeout(700);
ok('search finds invoices by customer', /Invoices|Bokköparen AB/.test(await p.innerText('body')) && (await (await fetch(`${srv.baseUrl}/api/${CO}/search?q=133&scope=invoice`)).json()).results.length === 1);

// ── A customer not in the list ──
await press('Escape', 'Escape'); await p.go('/invoice/new'); await p.settled(); await p.fill('#iv-partner', 'Ny Kund'); await p.locator('#iv-partner').blur();
ok('an unknown customer: a link to add it', /Not one of your customers/.test(await p.innerText('#iv-customer')) && /name=Ny%20Kund/.test(await p.locator('#iv-customer a').getAttribute('href')));

// ── The customer's address in parts ──
await p.go('/payables'); await p.evaluate((c) => fbNavigate('/' + c + '/payment/new'), CO); await p.waitForSelector('#pn-save'); await p.settled();
await p.locator('.page input[type=text]:visible, .page input:not([type]):visible').first().click(); await p.waitForFunction(() => !FB.dropdown.isOpen()).catch(() => {}); await press('Escape'); await p.waitForTimeout(300);
ok('New Payment, opened from within the app: the first Esc only leaves the field', /payment\/new/.test(path()), path());
const sign = () => p.locator('#fb-vim-mode').isVisible();
await p.go('/invoice/new?partner=' + kund.partner_id); await p.waitForFunction(() => document.querySelector('#iv-customer a')); await p.locator('#iv-memo').click();
const on = await sign(); await p.evaluate(() => fbNavigate(document.querySelector('#iv-customer a').getAttribute('href'))); await p.waitForFunction(() => document.getElementById('pe-name')?.value);
ok('EDITING goes away with the page it was on', on && !(await sign()));
await p.locator('#pe-email').click(); const typing = await sign(); await press('Escape'); await p.waitForTimeout(100); const after = await sign();
await press('w'); await p.waitForFunction(() => /Saved/.test(document.getElementById('pe-msg').textContent));
ok('on the card it shows while typing, and is gone after Esc and w', typing && !after && !(await sign()), [typing, after]);
await p.locator('#pe-active').click(); await press('w');
const off = async () => (await s.act('partner.get', { partnerId: kund.partner_id })).is_active === false;
for (let i = 0; i < 20 && !(await off()); i++) await p.waitForTimeout(100);
ok('w saves right after clicking a tick box', await off());
await p.locator('#pe-active').focus(); await press('Space'); ok('and Space still ticks it', await p.locator('#pe-active').isChecked()); await press('w');
for (let i = 0; i < 20 && (await off()); i++) await p.waitForTimeout(100);
await press('g', 'r'); ok('other keys work there too (g r)', await p.waitForURL(/receivables/, { timeout: 3000 }).then(() => true, () => false), path());
await p.go('/partner/new?role=customer'); await p.settled();
const parts = () => p.$$eval('input[data-part], div[data-part]', (l) => l.filter((x) => !x.hidden).map((x) => x.dataset.part).join());
ok('a new customer: the company’s country, without state', (await val('pe-country')) === 'SE' && (await parts()) === 'postal_code,city', await parts());
await shot('card');
const country = async (c) => { await p.locator('#pe-country').focus(); await p.selectOption('#pe-country', c); };
await country('US'); ok('nothing moves while choosing a country', (await parts()) === 'postal_code,city'); await country('SG'); await press('Tab');
ok('and Tab goes on to Email', (await p.evaluate(() => document.activeElement.id)) === 'pe-email');
ok('Singapore: only the postal code', (await parts()) === 'postal_code');
await country('US'); await press('Tab'); ok('US: state too', (await parts()) === 'postal_code,city,state');
for (const [i, v] of [['pe-name', 'Texas Inc'], ['pe-address', '1 Main St'], ['pe-postal', '78701'], ['pe-city', 'Austin']]) await p.fill('#' + i, v);
await p.click('#pe-save'); await p.waitForFunction(() => /Saved/.test(document.getElementById('pe-msg').textContent));
const tex = path().match(/partner\/([^?]+)/)[1];
await p.go('/invoice/new?partner=' + tex); await p.waitForFunction(() => /Austin/.test(document.getElementById('iv-customer').textContent));
ok('the invoice shows it the American way, and what it lacks', /1 Main St\nAustin, 78701\nUnited States\n+The address lacks: state \/ province/.test(await p.innerText('#iv-customer')), await p.innerText('#iv-customer'));
await p.go('/partner/' + tex + '?role=customer'); await p.waitForFunction(() => document.getElementById('pe-name').value);
await p.fill('#pe-state', 'TX'); await p.selectOption('#pe-country', 'SE'); await p.click('#pe-save'); await p.waitForFunction(() => /Saved/.test(document.getElementById('pe-msg').textContent));
ok('a part the country doesn’t use is not kept', (await s.act('partner.get', { partnerId: tex })).state === null);
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
