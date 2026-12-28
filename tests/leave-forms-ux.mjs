// tests/leave-forms-ux.mjs — the form pages (bill, partner, voucher, new
// payment) show "Unsaved changes" and ask before any way of leaving; and
// files added to a new voucher are saved when it is posted.
//   Run: node tests/leave-forms-ux.mjs   (skips without Chromium)
import { startServer, apiPost } from './lib/test-server.mjs';

const CO = 'lfx';
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail !== undefined ? `— ${JSON.stringify(detail)}` : ''); } };

async function run(chromium, BASE) {
  const browser = await chromium.launch();
  const act = async (action, body = {}) => {
    const r = await fetch(`${BASE}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) });
    const j = await r.json(); return j.data !== undefined ? j.data : j;
  };
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  p.setDefaultTimeout(6000);
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  let asked = 0; p.on('dialog', (d) => { asked++; d.accept(); });
  const go = (u) => p.goto(`${BASE}/${CO}${u}`, { waitUntil: 'networkidle' });
  const seen = (sel) => p.locator(sel).isVisible();
  const overlay = p.locator('.fb-modal-overlay');
  const press = (label) => overlay.locator('button', { hasText: label }).click();

  await apiPost(BASE, 'setup.add_company', CO, { firstPeriod: true, company: { company_id: CO, company_name: 'Leave AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, 'lfx');
  await act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  const bill = (ref) => act('bill.create', { bill: { partner_name: 'Hyresbolaget', vendor_ref: ref, date: '2026-03-10', due_date: '2026-04-10', currency: 'SEK', ap_account: '2440', lines: [{ description: 'Rent', amount: 100, expense_account: '5010' }] } });
  const b1 = await bill('R1'); await bill('R2');

  // ── The same on every form ──
  for (const [page, field, mark] of [['/bill/new', '#be-memo', '#be-dirty'], ['/invoice/new', '#iv-memo', '#iv-dirty'], ['/partner/new', '#pe-name', '#pe-dirty'], ['/journal/voucher', '#entry-desc', '#jv-dirty'], ['/payment/new', '#pn-ref', '#pn-dirty']]) {
    const soft = () => p.evaluate((u) => { window.fbNavigate(u); }, `/${CO}/payables`);
    asked = 0; await go(page);
    const clean = !(await seen(mark));
    await p.locator(field).click(); await p.keyboard.type('hello');
    ok(page + ': "Unsaved changes" shows once something is typed', clean && await seen(mark), clean);
    await soft(); await p.waitForTimeout(300);
    ok(page + ': soft navigation asks first', /Discard unsaved/.test(await overlay.innerText()) && p.url().endsWith(page), p.url());
    await press('Keep editing');
    ok(page + ': Keep editing keeps it', (await p.locator(field).inputValue()) === 'hello' && await seen(mark));
    await soft(); await press('Discard'); await p.waitForTimeout(600);
    const arrived = p.url(); await p.locator('h1').first().click(); await p.keyboard.press('Shift');
    await p.goto(`${BASE}/${CO}/journal`);
    ok(page + ': Discard leaves, and the next page isn\'t asked about it', /payables/.test(arrived) && asked === 0, [arrived, asked]);
    await go(page); await p.locator(field).click(); await p.keyboard.type('hello');
    await p.goto(`${BASE}/${CO}/journal`);
    ok(page + ': closing the tab or typing an address: the browser asks', asked === 1, asked);
    // Every way the app itself knows of: our own dialog, never the browser's.
    asked = 0; await go('/calendar'); await p.evaluate((u) => { window.fbNavigate(u); }, `/${CO}${page}`); await p.waitForSelector(field); await p.waitForTimeout(400);
    await p.locator(field).click(); await p.keyboard.type('hello');
    await p.goBack(); await p.waitForTimeout(200);
    ok(page + ': Back asks in our dialog, and the address stays', /Discard unsaved/.test(await overlay.innerText()) && p.url().endsWith(page) && asked === 0, [p.url(), asked]);
    await press('Keep editing');
    await p.evaluate((u) => { const a = document.createElement('a'); a.href = u; a.textContent = 'x'; a.id = 'plain'; document.getElementById('page-main').prepend(a); }, `/${CO}/payables`);
    await p.locator('#plain').click(); await p.waitForTimeout(200);
    ok(page + ': a link asks in our dialog', /Discard unsaved/.test(await overlay.innerText()) && p.url().endsWith(page) && asked === 0, [p.url(), asked]);
    await press('Discard'); await p.waitForURL(/payables/);
    await go(page); await p.locator(field).click(); await p.keyboard.type('hello'); await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.waitForTimeout(200);
    ok(page + ': Esc asks in our dialog', await overlay.isVisible() && asked === 0, asked);
    await press('Discard'); await p.waitForFunction((u) => !location.pathname.endsWith(u), page);
    ok(page + ': and then leaves without the browser asking too', asked === 0, asked);
    asked = 0; await go(page); await p.goto(`${BASE}/${CO}/journal`);
    ok(page + ': an untouched form doesn\'t ask', asked === 0, asked);
  }

  // ── New bill, only the type changed: nothing to lose, nobody asks ──
  asked = 0; await go('/bill/new'); await p.locator('#be-doctype').selectOption('credit_note'); await p.keyboard.press('Escape');
  await p.waitForURL(/payables/); ok('a switch to credit note alone leaves without a question', asked === 0, asked);

  // ── Search boxes: best match first, and the keyboard works ──
  const hits = () => p.locator('.fb-dd-item .fb-dd-primary').allInnerTexts();
  for (const [page, field] of [['/partner/new', '#pe-exp'], ['/journal/voucher', '.acct-input'], ['/bill/new', 'input.bl-acct']]) {
    await go(page); const f = p.locator(field).first(); await f.click(); await p.keyboard.type('2'); await p.waitForTimeout(150);
    const two = await hits();
    ok(page + ': typing 2 lists the accounts that begin with 2 first', two.length === 12 && two.every((c) => /^2/.test(c)), two);
    await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowDown');
    const lit = await p.locator('.fb-dd-active .fb-dd-primary').innerText().catch(() => '');
    await p.keyboard.press('Enter'); await p.waitForTimeout(100);
    ok(page + ': the arrows move in the list and Enter picks', lit === two[1] && (await f.inputValue()).startsWith(two[1]) && !(await hits()).length, [lit, two[1], await f.inputValue()]);
  }
  await go('/partner/new'); await p.locator('#pe-exp').click(); await p.keyboard.type('lokal'); await p.waitForTimeout(150);
  ok('a name that begins with it comes before one that has it further in', /^lokal/i.test(await p.locator('.fb-dd-item .fb-dd-secondary').first().innerText()), await p.locator('.fb-dd-item').allInnerTexts());
  await p.keyboard.press('Escape'); await p.waitForTimeout(100);
  ok('Esc closes the list first and stays in the field', !(await hits()).length && /partner\/new/.test(p.url()) && await p.evaluate(() => document.activeElement.id === 'pe-exp'));
  await p.locator('#pe-exp').fill(''); await p.locator('#pe-ccy').click(); await p.keyboard.type('us'); await p.waitForTimeout(150); await p.keyboard.press('ArrowDown'); await p.keyboard.press('Enter');
  ok('the currency box too', (await p.locator('#pe-ccy').inputValue()) === 'USD', await p.locator('#pe-ccy').inputValue());

  await go('/payment/new'); await p.locator('#pn-partner').click(); await p.keyboard.type('hyres'); await p.waitForTimeout(150);
  await p.keyboard.press('ArrowDown'); await p.keyboard.press('Enter'); await p.waitForSelector('.pn-bill-row');
  ok('New Payment: a partner is picked with the keyboard', (await p.locator('#pn-partner').inputValue()) === 'Hyresbolaget' && /payment\/new/.test(p.url()));
  await p.locator('#pn-acct').fill(''); await p.keyboard.type('19'); await p.waitForTimeout(150); await p.keyboard.press('ArrowDown'); await p.keyboard.press('Enter');
  ok('New Payment: so is the bank account', /^19/.test(await p.locator('#pn-acct').inputValue()), await p.locator('#pn-acct').inputValue());

  await go('/journal');
  // ── New payment: Esc and Back ──
  asked = 0; await go('/payment/new?billId=' + b1.billId); await p.waitForSelector('.pn-bill-row');
  ok('a payment opened from a bill starts clean', !(await seen('#pn-dirty')) && (await p.locator('.pn-check:checked').count()) === 1);
  await p.locator('.pn-alloc:enabled').fill('40');
  ok('changing an amount shows it', await seen('#pn-dirty'));
  await p.keyboard.press('Escape'); await p.waitForTimeout(200);
  ok('Esc in a field only leaves the field', /payment\/new/.test(p.url()) && !(await overlay.count()));
  await p.keyboard.press('Escape'); await p.waitForTimeout(200);
  ok('Esc again asks', /Discard unsaved/.test(await overlay.innerText()));
  await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  ok('Esc in the question stays on the page', /payment\/new/.test(p.url()) && !(await overlay.count()) && (await p.locator('.pn-alloc:enabled').evaluate((e) => e.value)) === '40', p.url());
  await p.locator('#pn-back').click(); await press('Discard'); await p.waitForURL(/payables/);
  ok('Back asks, Discard leaves without asking twice', asked === 0, asked);
  await go('/payment/new?billId=' + b1.billId); await p.waitForSelector('.pn-bill-row');
  await p.locator('#pn-date').fill('2026-03-12'); await p.locator('#pn-acct').fill('1930'); await p.locator('h1').click();
  await p.locator('#pn-save').click(); await p.waitForURL(/payables/);
  ok('recording a payment leaves without asking', asked === 0 && (await act('bill.get', { billId: b1.billId })).status === 'paid', asked);

  // ── Voucher ──
  const fillVoucher = async () => {
    await p.locator('#entry-date').fill('2026-03-10');
    const l = p.locator('#lines-body tr');
    await l.nth(0).locator('.acct-input').fill('5010'); await l.nth(0).locator('.debit-input').fill('100');
    await l.nth(1).locator('.acct-input').fill('1930'); await l.nth(1).locator('.credit-input').fill('100');
    await l.nth(1).locator('.desc-input').click(); await p.waitForTimeout(200);
  };
  const file = (name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('hej') });
  await go('/journal/voucher');
  await p.locator('#jv-pre-attach-input').setInputFiles([file('kvitto.txt'), file('avtal.txt')]);
  ok('a voucher with only a file counts as unsaved', await seen('#jv-dirty'));
  await fillVoucher(); await p.locator('#btn-post').click(); await p.waitForFunction(() => /Posted/.test(document.getElementById('status-msg').textContent)); await p.waitForTimeout(700);
  const batch = await p.evaluate(() => window.currentBatchId);
  const files = await act('attachment.list', { entityType: 'journal', entityId: batch });
  ok('the voucher\'s files are saved with it', files.length === 2 && /kvitto/.test(JSON.stringify(files)), files);
  ok('and listed on the posted voucher', /kvitto/.test(await p.locator('#jv-attachments-list').innerText()));
  asked = 0; const after = await seen('#jv-dirty'); await p.goto(`${BASE}/${CO}/journal`);
  ok('a posted voucher is clean', !after && asked === 0, [after, asked]);
  await go('/journal/voucher'); await p.route('**/api/upload', (r) => r.fulfill({ status: 500, body: '{}' }));
  await p.locator('#jv-pre-attach-input').setInputFiles(file('<img src=x onerror=window.__x=1>.txt'));
  ok('a file name shows as text', !(await p.locator('#jv-pending-list img').count()));
  await fillVoucher(); await p.locator('#btn-post').click(); await p.waitForTimeout(900); await p.unroute('**/api/upload');
  ok('a file that can\'t be saved is named', /not saved: .*onerror/.test(await p.locator('#status-msg').innerText()), await p.locator('#status-msg').innerText());
  asked = 0; await go('/journal/voucher?batch=' + batch); await p.waitForTimeout(300);
  await p.locator('#btn-reversal-mode').click(); await p.waitForTimeout(300);
  const revDirty = await seen('#jv-dirty');
  await p.locator('#btn-post').click(); await p.waitForTimeout(1200);
  ok('reversing a voucher doesn\'t ask', !revDirty && asked === 0 && !p.url().includes(batch), [revDirty, asked, p.url()]);
  // ── Bill: files added before it is posted ──
  await act('partner.upsert', { partner: { name: 'Fastigheten', default_ap_account: '2440' } });
  const newBill = async (ref) => {
    await go('/bill/new');
    await p.locator('#be-file').setInputFiles(file(ref + '.txt'));
    await p.locator('#be-partner-name').click(); await p.locator('#be-partner-name').fill('Fastig'); await p.waitForTimeout(250); await p.locator('.fb-dd-item:visible').first().click();
    await p.locator('input.bl-desc').first().fill('Rent'); await p.locator('input.bl-debit').first().fill(ref === 'F1' ? '100' : '250'); await p.locator('input.bl-acct').first().fill('5010');
    await p.locator('#be-date').fill('2026-03-10'); await p.locator('#be-due').fill('2026-04-10'); await p.locator('#be-ref').fill(ref); await p.keyboard.press('Escape');
    await p.locator('#be-post').click();
  };
  const billOf = async (ref) => { const l = await act('bill.list', { threshold: 1000 }); return (Array.isArray(l) ? l : l.data).find((b) => b.vendor_ref === ref); };
  asked = 0; await newBill('F1'); await p.waitForURL(/payables/);
  const f1 = await act('attachment.list', { entityType: 'bill', entityId: (await billOf('F1')).bill_id });
  ok('a new bill\'s files are saved when it is posted, and nothing is asked', f1.length === 1 && asked === 0, [f1, asked]);
  await p.route('**/api/upload', (r) => r.fulfill({ status: 500, body: '{}' }));
  await newBill('F2'); await p.waitForTimeout(700);
  ok('a file that can\'t be saved is named, and Post is off', /not saved: F2/.test(await p.locator('#be-msg').innerText()) && await p.locator('#be-post').isDisabled(), await p.locator('#be-msg').innerText());
  await p.waitForURL(/bill\/(?!new)/); await p.unroute('**/api/upload');
  const dr = await act('bill.draft.save', { bill: { partner_name: 'Fastigheten', ap_account: '2440', vendor_ref: 'F3', date: '2026-03-10', due_date: '2026-04-10', currency: 'SEK', lines: [{ description: 'Rent', amount: 70, expense_account: '5010' }] } });
  await p.route('**/api/upload', (r) => r.fulfill({ status: 500, body: '{}' }));
  await go('/bill/' + dr.billId); await p.locator('#be-file').setInputFiles(file('F3.txt')); await p.locator('#be-post').click(); await p.waitForTimeout(700);
  ok('a draft whose file can\'t be saved isn\'t posted', (await act('bill.get', { billId: dr.billId })).status === 'draft' && /not saved: F3/.test(await p.locator('#be-msg').innerText()));
  await p.unroute('**/api/upload'); await p.locator('#be-post').click(); await p.waitForURL(/payables/);
  ok('trying again saves the file and posts it', (await act('bill.get', { billId: dr.billId })).status === 'posted' && (await act('attachment.list', { entityType: 'bill', entityId: dr.billId })).length === 1);
  ok('no page errors', !errors.length, errors);
  await browser.close();
}

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { /* below */ }
if (!chromium) { console.log('SKIP: playwright-core not installed'); process.exit(0); }
const srv = await startServer();
try { await run(chromium, srv.baseUrl); } catch (e) { fail++; console.error('FATAL', e); } finally { await srv.cleanup(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
