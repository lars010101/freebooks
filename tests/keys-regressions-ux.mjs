// Keyboard regressions found by the 2026-11-23 keybinding audit.
//
//   1. Journal: j/k move the visible list after switching tabs. Report lists
//      treated a missing tbody as active, so a visited tab's list (swapped
//      out of the DOM) kept swallowing j/k.
//   2. Bill page, x on the header (cursor starts there):
//        new (not yet saved)  → nothing happens;
//        saved draft          → confirm, then the draft is deleted;
//        posted, nothing paid → confirm, then voided (reversal entry).
//   3. W on a posted, part-paid bill writes off the remainder.
//   4. The ? overlay lists only keys that do something here: no Edit/Write/
//      Undo on read-only lists, "Delete draft" vs "Void (reverse)" by bill
//      state, every active list (Settings → Access shows both lists), and
//      the navigation rows p / C / Esc / ? with h/l as tabs.
//  10. C toggles the company switcher (was g w); g w no longer opens it.
//  11. n = new everywhere, + opens the New menu, Enter never folds
//      (2026-11-30): n on Journal / Bank / Accounting / the bill page, the
//      + menu by keyboard, Aging vendor rows open Bills, the Enter fallback
//      steps into New Payment's first field, and help lists n.
//  13. w commits the open form, y approves in queues, P = pay (2026-12-01):
//      the bill page's w says Post on a new bill and Approve & post on an
//      agent draft (no y there); on the Bills list y only approves drafts
//      and P opens New Payment for a posted bill.
//  14. Credit notes: x on a posted bill → Credit opens a pre-filled credit
//      note; w posts it and applies it to the bill; the Bills list shows it
//      negative with a Credit note badge.
//  15. Duplicate check: w on a draft that looks like a posted bill (same
//      vendor, same net, within 7 days) asks "Possible duplicate" first.
//  16. Payment details: not in the Vendors list; bill page OCR field.
//  12. Keyless pages get their keys (2026-12-01): New Payment w records
//      (the button promised it), Reminders j/k ~ Enter x, Documents j/k
//      Enter (open the file) x.
//  17. Enter on the last field of a list row being edited stops editing.
//   8. Payables → Bills: hovering a posted bill reveals ✓ / ≈ in the Actions
//      cell without growing the row (they used to sit in Status and wrap it).
//   9. Payables → Control: Enter on the AP account opens the GL with a full
//      period (the link carries only ?end=; the selector used to come up
//      with an empty start and the GL showed only "select a period").
//
// Run: node tests/keys-regressions-ux.mjs   (skips without Chromium)

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { startTestServer, api, sql, seedCompany, testDates } = require('../api/test-utils/helpers');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗ FAIL:', name, detail ? `— ${detail}` : ''); }
}

let chromium;
try { ({ chromium } = require('playwright-core')); } catch {
  console.log('=== Keyboard regressions UX — SKIP ===');
  process.exit(0);
}

const srv = await startTestServer();
const B = srv.baseUrl, CO = 'KEYREG', TD = testDates();
let browser;
try {
  console.log('=== Keyboard regressions UX regression ===');
  const { AP, EXP, accounts } = await seedCompany(B, CO, { jurisdiction: 'SE', currency: 'SEK' });
  const ap = AP || accounts.find(a => a.account_code === '2440').account_code;
  // bill.void posts its reversal dated today: give the company the current month too.
  await api(B, 'period.upsert', { companyId: CO, period: { period_id: TD.nextMonthId, start_date: TD.nextMonthStart, end_date: TD.nextMonthEnd } });
  for (let n = 0; n < 3; n++) {
    await api(B, 'journal.post', { companyId: CO, lines: [
      { date: TD.day21, account_code: EXP, debit: 10 + n, credit: 0, description: 'L' + n },
      { date: TD.day21, account_code: '1930', debit: 0, credit: 10 + n, description: 'L' + n }] });
  }
  const draft = async (ref) => (await api(B, 'bill.draft.save', { companyId: CO, bill: {
    partner_name: 'Acme Pte Ltd', vendor_ref: ref, date: TD.day20, due_date: TD.day25, currency: 'SEK',
    ap_account: ap, lines: [{ description: 'Line', expense_account: EXP, amount: 100 }] } })).body.data.billId;
  const draftId = await draft('KR-D');
  const postedId = await draft('KR-P');
  await api(B, 'bill.draft.post', { companyId: CO, billId: postedId });
  // Part-paid bill: 100 posted, 99.50 paid → 0.50 left (inside the default
  // write-off threshold of max(1.00, 1%)).
  const dupDraftId = await draft('KR-DUP');   // same vendor + net as KR-P, other number
  const creditBillId = await draft('KR-C');
  await api(B, 'bill.draft.post', { companyId: CO, billId: creditBillId });
  const partId = await draft('KR-W');
  await api(B, 'bill.draft.post', { companyId: CO, billId: partId });
  await sql(B, srv.adminToken, `UPDATE accounts SET cf_category='Cash' WHERE company_id='${CO}' AND account_code='1930'`);
  const woAcct = accounts.find(a => a.account_type === 'Expense' && a.account_code !== EXP).account_code;
  await sql(B, srv.adminToken, `UPDATE accounts SET default_role='Write-off' WHERE company_id='${CO}' AND account_code='${woAcct}'`);
  const pay = await api(B, 'payment.record', { companyId: CO, billId: partId, date: TD.day21, bankAccount: '1930', amount: 99.5, reference: 'KR' });
  if (pay.status !== 200) throw new Error('payment.record: ' + JSON.stringify(pay.body));
  // An owner and one API token, so Settings → Access has rows in both lists.
  await sql(B, srv.adminToken, `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('owner@kr', '${CO}', 'owner', now(), 'test')`);
  const tok = await api(B, 'auth.token.create', { companyId: CO, userEmail: 'owner@kr', email: 'owner@kr', label: 'kr-token' });
  if (tok.status !== 200) throw new Error('auth.token.create: ' + JSON.stringify(tok.body));
  const billOutstanding = async (id) => {
    const r = await api(B, 'bill.get', { companyId: CO, billId: id });
    const d = r.body.data || {};
    return Math.round((Number(d.amount) - Number(d.amount_paid)) * 100) / 100;
  };
  const billStatus = async (id) => {
    const r = await api(B, 'bill.get', { companyId: CO, billId: id });
    return r.status === 200 ? (r.body.data || {}).status : `HTTP ${r.status}`;
  };

  try { browser = await chromium.launch({ headless: true }); } catch (e) {
    if (/Executable doesn't exist|browserType\.launch/.test(String(e && e.message))) {
      console.log('=== Keyboard regressions UX regression — SKIP ===');
      process.exit(0);
    }
    throw e;
  }
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const blur = () => page.evaluate(() => document.activeElement && document.activeElement.blur());
  const focused = () => page.evaluate(() => {
    const tr = document.querySelector('tr.nav-row-focus');
    return tr ? ((tr.closest('tbody') || {}).id || '?') + '#' + tr.dataset.idx : null;
  });

  // Help overlay text for the current page state.
  const help = async () => {
    await blur();
    await page.keyboard.press('?'); await page.waitForTimeout(150);
    const t = await page.evaluate(() => { const el = document.getElementById('fb-keys-overlay'); return el ? el.innerText : ''; });
    await page.evaluate(() => FB.keys.help.close());
    return t;
  };

  // 4a. Read-only list: no Edit / Write / Undo; navigation rows present
  await page.goto(`${B}/${CO}/payables`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#bills-tbody tr[data-key]', { timeout: 8000 });
  await page.click('#bills-tbody tr[data-key] td[data-field="date"]');
  let h = await help();
  ok('Bills help has no Edit / Write / Undo', !/\bEdit\b|\bWrite\b(?! off)|\bUndo\b/.test(h), h.replace(/\s+/g, ' ').slice(-300));
  ok('Bills help keeps Open', /\bOpen\b/.test(h));
  ok('? on a read-only list has no While editing block', !/While editing/.test(h));
  ok('help lists p, C, Esc and ? with h/l as tabs',
    /Period selector/.test(h) && /Switch company/.test(h) && /Close \/ cancel/.test(h) && /This help/.test(h) && /Previous \/ next tab/.test(h));

  // 5. c no longer clears filters (2026-11-24); Esc does, and help says so
  await page.evaluate(() => { const l = FB.list.visible && FB.list.visible(); if (l && l.applyFilterExpr) l.applyFilterExpr('vendor_ref:KR-P'); });
  await page.waitForTimeout(200);
  const rows = () => page.locator('#bills-tbody tr[data-key]').count();
  const filtered = await rows();
  await page.click('#bills-tbody tr[data-key] td[data-field="date"]').catch(() => {});
  h = await help();
  ok('filtered list help: Esc clear filters, no c', /Esc\s*clear filters/i.test(h) && !/\bc\s*clear filters/i.test(h), h.replace(/\s+/g, ' ').slice(-300));
  await blur();
  await page.keyboard.press('c'); await page.waitForTimeout(200);
  ok('c leaves the filter on', (await rows()) === filtered, `rows ${filtered} → ${await rows()}`);
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  ok('Esc clears the filter', (await rows()) > filtered, `rows ${filtered} → ${await rows()}`);

  // 4b. Settings → Access shows both lists
  await page.goto(`${B}/${CO}/settings`, { waitUntil: 'networkidle' });
  await page.locator('.tabs .tab', { hasText: 'Access' }).click();
  await page.waitForTimeout(800);
  h = await help();
  // The tokens section may appear for its note, but the grants list owns the
  // shared keys: no key rows under the tokens heading.
  await blur(); await page.keyboard.press('?'); await page.waitForTimeout(150);
  const tokenKeyRows = await page.evaluate(() => {
    const heads = [...document.querySelectorAll('#fb-keys-overlay .fb-keys-mode')];
    const t = heads.find((el) => /Settings-access-tokens/i.test(el.textContent));
    if (!t) return 0;
    let n = 0;
    for (let el = t.nextElementSibling; el && !el.classList.contains('fb-keys-mode'); el = el.nextElementSibling) if (el.classList.contains('fb-hint-row')) n++;
    return n;
  });
  await page.evaluate(() => FB.keys.help.close());
  ok('Settings → Access: grants list owns the shared keys by default', /Settings-access\b/.test(h) && tokenKeyRows === 0, 'token key rows: ' + tokenKeyRows);
  // List notes show in ? under their list (2026-12-01; they went to the
  // removed sidebar before, so nobody saw them).
  ok('? shows the Access list note', /Email identifies the person/.test(h), h.replace(/\s+/g, ' ').slice(0, 300));
  await page.click('#access-tokens-body tr[data-key] td');
  await page.waitForTimeout(200);
  h = await help();
  ok('after clicking a token row, help shows the tokens list', /Settings-access-tokens/.test(h), h.replace(/\s+/g, ' ').slice(-300));
  ok('? shows the API token note (shown once)', /shown once/.test(h));

  // 4c. Bill help follows the bill's state (draft before it is deleted below)
  await page.goto(`${B}/${CO}/bill/${draftId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  h = await help();
  ok('draft bill help: Delete draft, no Void', /Delete draft/.test(h) && !/Void/.test(h));
  ok('draft bill help: w Approve & post, no y, no Save', /\bw\s*Approve & post/.test(h) && !/\by\s*Approve/.test(h) && !/\bSave\b/.test(h), h.replace(/\s+/g, ' ').slice(-300));
  ok('draft bill button says Approve & post', (await page.locator('#be-post').textContent()).trim() === 'Approve & post');
  await page.goto(`${B}/${CO}/bill/${postedId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  h = await help();
  ok('posted bill help: Void or credit, no Delete draft', /Void or credit/.test(h) && !/Delete draft/.test(h), h.replace(/\s+/g, ' ').slice(-300));
  ok('posted bill help: P Pay, no y', /\bP\s*Pay/.test(h) && !/\by\s*Approve/.test(h), h.replace(/\s+/g, ' ').slice(-300));

  // 3. W on a part-paid bill
  await page.goto(`${B}/${CO}/bill/${partId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  h = await help();
  ok('part-paid bill help: Write off remainder, no Void', /Write off remainder/.test(h) && !/Void/.test(h));
  await blur();
  await page.keyboard.press('W');
  const wo = page.getByRole('button', { name: 'Write off' });
  await wo.waitFor({ timeout: 5000 }).catch(() => {});
  ok('W asks to write off the remainder', await wo.count() === 1);
  if (await wo.count()) { await wo.click(); await page.waitForTimeout(1200); }
  ok('remainder written off', (await billOutstanding(partId)) === 0, `outstanding ${await billOutstanding(partId)}`);

  // 1. Journal tab switch
  await page.goto(`${B}/${CO}/journal`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.locator('.tabs .tab').nth(1).click();          // Line items
  await page.waitForSelector('#jl-body tr[data-idx]', { timeout: 8000 });
  await blur();
  await page.keyboard.press('j'); await page.keyboard.press('j');
  await page.waitForTimeout(150);
  const f = await focused();
  ok('j moves the Line items list after leaving Transactions', /^jl-body#[1-9]/.test(f || ''), `focused: ${f}`);
  // 6. Enter on a read-only register row drills to the entry (ia-spec §10);
  // FB.list used to swallow Enter there and do nothing.
  await page.keyboard.press('Enter');
  await page.waitForURL(u => /\/journal\/voucher\?batch=/.test(u.href), { timeout: 5000 }).catch(() => {});
  ok('Enter on a Line items row opens its journal entry', /\/journal\/voucher\?batch=/.test(page.url()), page.url().replace(B, ''));

  // 7. Statements: j reaches the account rows (they used to have no keyboard
  // path past the one-cell comparison form); Enter opens the account in the GL.
  await page.goto(`${B}/${CO}/statements`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#report-body a.doc-link', { timeout: 8000 }).catch(() => {});
  await blur();
  h = await help();
  // The toolbar row holds the zero-accounts toggle, then the comparison icon
  // (dbd514d): ~ on each says what it does; l moves from one to the other.
  ok('Statements help offers the zero-accounts toggle first', /zero accounts/i.test(h), h.replace(/\s+/g, ' ').slice(-200));
  await blur();
  await page.keyboard.press('l'); await page.waitForTimeout(150);
  h = await help();
  ok('Statements help offers comparison on the toggle', /comparison/i.test(h), h.replace(/\s+/g, ' ').slice(-200));
  await blur();
  const tabNow = () => page.evaluate(() => { const t = document.querySelector('.tabs .tab.active'); return t ? t.textContent.trim() : null; });
  const tab0 = await tabNow();
  await page.keyboard.press('l'); await page.waitForTimeout(400);
  const tab1 = await tabNow();
  ok('l at the row’s right edge still moves to the next tab', tab0 && tab1 && tab0 !== tab1, `${tab0} → ${tab1}`);
  await page.goto(`${B}/${CO}/statements`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#report-body a.doc-link', { timeout: 8000 }).catch(() => {});
  await blur();
  await blur();
  await page.keyboard.press('j'); await page.keyboard.press('j'); await page.waitForTimeout(150);
  const onAcct = await page.evaluate(() => { const c = document.querySelector('#report-body .fb-form-cursor-btn, #report-body .fb-form-cursor, #report-body .fb-form-cursor-btn-ro'); return c ? c.textContent.trim() : null; });
  ok('j moves into the Statements account rows', !!onAcct && /^\d{4}$/.test(onAcct), `cursor on: ${onAcct}`);
  // Link cells get the underline cursor everywhere (2026-12-01): Statements
  // used to ring them while AP Control underlined the same kind of link.
  ok('Statements account link uses the underline cursor, not the ring',
    await page.evaluate(() => !!document.querySelector('#report-body a.fb-form-cursor-btn-ro') && !document.querySelector('#report-body a.fb-form-cursor-btn')));
  await page.keyboard.press('Enter');
  await page.waitForURL(u => /t=gl/.test(u.href), { timeout: 5000 }).catch(() => {});
  ok('Enter on an account opens the General Ledger', /\/journal\?t=gl&account=\d{4}/.test(page.url()), page.url().replace(B, ''));

  // 8. Bills hover chips sit in the Actions cell; the row keeps its height
  // (explicit range: the GL visit above left a different period selected)
  await page.goto(`${B}/${CO}/payables?start=${TD.startDate}&end=${TD.endDate}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#bills-tbody tr[data-key]', { timeout: 8000 });
  const postedRow = page.locator('#bills-tbody tr[data-key]', { has: page.locator('.row-afford') }).first();
  const hBefore = (await postedRow.boundingBox()).height;
  await postedRow.hover(); await page.waitForTimeout(150);
  const hAfter = (await postedRow.boundingBox()).height;
  ok('pay / write-off chips live in the Actions cell', await postedRow.locator('td.row-actions .row-afford').count() >= 1
    && await postedRow.locator('td[data-field="status"] .row-afford').count() === 0);
  ok('hovering a posted bill does not grow the row', Math.abs(hAfter - hBefore) < 1, `${hBefore} → ${hAfter}`);

  // 9. Control → Enter on the AP account → GL with a usable period
  await page.goto(`${B}/${CO}/payables?tab=control`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#ap-control-table a.doc-link', { timeout: 8000 }).catch(() => {});
  await blur();
  await page.keyboard.press('j'); await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await page.waitForURL(u => /t=gl/.test(u.href), { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(800);
  const glState = await page.evaluate(() => ({ p: FB.period.get(), txt: document.body.innerText }));
  ok('Control → Enter opens the GL', /\/journal\?t=gl&account=\d{4}/.test(page.url()), page.url().replace(B, ''));
  ok('GL from Control has a start date', !!glState.p.start && !!glState.p.end, JSON.stringify(glState.p));
  ok('GL from Control does not ask for a period', !/select a period/i.test(glState.txt));

  // 17. Enter while editing a list row: next field, and on the last one it
  // stops editing like Esc; the change waits for w.
  await page.goto(`${B}/${CO}/settings?tab=company`, { waitUntil: 'networkidle' });
  const nameRow = page.locator('#company-attrs-body tr[data-key="company_name"]');
  await nameRow.waitFor(); await nameRow.locator('td').nth(1).click();
  await nameRow.locator('input').first().waitFor(); await page.keyboard.type('x'); await page.keyboard.press('Enter');
  ok('Enter on a row’s only field stops editing, unsaved', await nameRow.locator('input:not([type=checkbox])').count() === 0 && await nameRow.locator('[data-act="write"]').count() === 1);
  await page.keyboard.press('Enter'); await nameRow.locator('input').first().waitFor({ timeout: 2000 }).catch(() => {});
  ok('and Enter again edits it again', await nameRow.locator('input:not([type=checkbox])').count() === 1);
  await page.keyboard.press('Escape'); await page.keyboard.press('u');
  await page.goto(`${B}/${CO}/accounting?tab=coa`, { waitUntil: 'networkidle' });
  const acct = page.locator('#coa-body tr[data-key]').first(); await acct.waitFor(); await blur(); await page.keyboard.press('Enter');
  await page.locator('tr[data-key] input:focus').waitFor();
  const at = () => page.evaluate(() => { const e = document.activeElement, r = e.closest('tr'); return r ? [...r.querySelectorAll('input,select')].filter((x) => !x.disabled).indexOf(e) : -1; });
  const first = await at(); await page.keyboard.press('Enter');
  ok('with more fields Enter goes to the next one', await at() === first + 1, `${first} → ${await at()}`);
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');

  // 10. C opens / closes the company switcher; g w does nothing now
  const switcherOpen = () => page.evaluate(() => { const d = document.getElementById('tb-company-dropdown'); return !!(d && d.style.display !== 'none'); });
  await blur();
  await page.keyboard.press('Shift+C'); await page.waitForTimeout(400);
  ok('C opens the company switcher', await switcherOpen());
  await page.keyboard.press('Shift+C'); await page.waitForTimeout(200);
  ok('C closes the company switcher', !(await switcherOpen()));
  await page.keyboard.press('g'); await page.keyboard.press('w'); await page.waitForTimeout(400);
  ok('g w no longer opens the switcher', !(await switcherOpen()));

  // 11a. n on pages whose lists can't add → the page's new-item route
  const pathAfter = async (url, key) => {
    await page.goto(`${B}/${CO}${url}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400); await blur();
    await page.keyboard.press(key);
    await page.waitForTimeout(800);
    return new URL(page.url()).pathname;
  };
  ok('n on Journal opens a new journal entry', (await pathAfter('/journal', 'n')) === `/${CO}/journal/voucher`);
  ok('n on Bank opens a new payment', (await pathAfter('/bank', 'n')) === `/${CO}/payment/new`);
  // 11b. Enter with nothing focused steps into New Payment's first field
  await blur();
  await page.keyboard.press('Enter'); await page.waitForTimeout(200);
  ok('Enter on New Payment focuses the first field', await page.evaluate(() => { const a = document.activeElement; return !!a && /INPUT|TEXTAREA/.test(a.tagName); }));
  // 12a. w records the payment (empty form → the save path's own validation)
  await blur();
  ok('New Payment button reads "Record payment"', (await page.locator('#pn-save').textContent()).trim() === 'Record payment');
  await page.keyboard.press('w'); await page.waitForTimeout(300);
  ok('w on New Payment runs the record path (validation shows)', /required|Select at least one bill/i.test(await page.locator('#pn-msg').textContent()));
  // 11c. n on an editable list opens a new row in edit
  await page.goto(`${B}/${CO}/accounting`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#coa-body tr[data-key]', { timeout: 8000 });
  await blur(); await page.keyboard.press('j'); await page.waitForTimeout(150); // a click would open the row in edit
  h = await help();
  ok('? shows the While editing keys on an editable list', /While editing/.test(h) && /Stop editing/.test(h));
  ok('Accounting help lists n, not i', /\bn\s*New/i.test(h) && !/\bi\s*Edit/.test(h), h.replace(/\s+/g, ' ').slice(0, 300));
  await blur();
  await page.keyboard.press('n'); await page.waitForTimeout(300);
  ok('n on the chart of accounts opens a new row', await page.locator('#coa-body input').count() > 0);
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  // The New button replaces the add row: only the active tab's button shows
  ok('Accounting shows "+ New account" on the tab bar, and only that one',
    await page.locator('.tabs .fb-new-btn:visible').count() === 1 && await page.locator('.tabs .fb-new-btn', { hasText: '+ New account' }).isVisible());
  await page.locator('.tabs .tab', { hasText: 'Journals' }).click(); await page.waitForTimeout(300);
  ok('switching tabs swaps the button to "+ New journal"', await page.locator('.tabs .fb-new-btn', { hasText: '+ New journal' }).isVisible()
    && !(await page.locator('.tabs .fb-new-btn', { hasText: '+ New account' }).isVisible()));
  await page.locator('.tabs .fb-new-btn', { hasText: '+ New journal' }).click(); await page.waitForTimeout(300);
  ok('clicking "+ New journal" opens a new row', await page.locator('#journals-body input').count() > 0);
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  ok('no add rows anywhere on Accounting', await page.locator('tr.fb-add-row').count() === 0);
  // 11d. n on the bill page adds a line (was a)
  await page.goto(`${B}/${CO}/bill/new`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  ok('new bill button says Post', (await page.locator('#be-post').textContent()).trim() === 'Post');
  const linesBefore = await page.locator('#be-lines-body .bl-row').count();
  await page.keyboard.press('n'); await page.waitForTimeout(300);
  const linesAfter = await page.locator('#be-lines-body .bl-row').count();
  ok('n on the bill page adds a line', linesAfter > linesBefore, `${linesBefore} → ${linesAfter}`);
  // 11e. + opens the New menu; j + Enter picks the second item (Bill)
  await page.goto(`${B}/${CO}/statements`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('+'); await page.waitForTimeout(200);
  ok('+ opens the New menu', await page.locator('#tb-new-dropdown:not([hidden])').count() === 1);
  await page.keyboard.press('j'); await page.keyboard.press('Enter');
  await page.waitForURL(u => u.pathname.endsWith('/bill/new'), { timeout: 5000 }).catch(() => {});
  ok('+ then j, Enter opens New Bill', new URL(page.url()).pathname === `/${CO}/bill/new`, page.url());
  // 11f. Aging: Enter on a vendor row opens Bills for that vendor; Space folds
  await page.goto(`${B}/${CO}/payables?tab=aging&end=${TD.endDate}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#ap-body tr[data-key]', { timeout: 8000 }).catch(() => {});
  await page.click('#ap-body tr[data-key]:not([data-child-of]) td');
  await page.keyboard.press(' '); await page.waitForTimeout(300);
  ok('Space unfolds an Aging vendor row', await page.locator('#ap-body tr[data-child-of]').count() > 0);
  await page.keyboard.press(' '); await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await page.waitForURL(u => /billIds=/.test(u.href), { timeout: 5000 }).catch(() => {});
  ok('Enter on an Aging vendor row opens its bills', /\/payables\?tab=bills&billIds=/.test(page.url()), page.url().replace(B, ''));

  // 12b. Calendar → Reminders: j, ~ done, Enter edits the due date, x deletes
  const rem = await api(B, 'reminder.create', { companyId: CO, userEmail: 'owner@kr', label: 'KR reminder', dueDate: TD.day25 });
  if (rem.status !== 200) throw new Error('reminder.create: ' + JSON.stringify(rem.body));
  await page.goto(`${B}/${CO}/calendar`, { waitUntil: 'networkidle' });
  await page.locator('.tabs .tab', { hasText: 'Reminders' }).click();
  await page.waitForSelector('#reminders-body tr[data-id]', { timeout: 8000 }).catch(() => {});
  const krRow = () => page.locator('#reminders-body tr[data-id]', { hasText: 'KR reminder' });
  await blur();
  const nRem = await page.locator('#reminders-body tr[data-id]').count();
  for (let i = 0; i < nRem && !(await krRow().evaluate((tr) => tr.classList.contains('nav-row-focus')).catch(() => false)); i++) {
    await page.keyboard.press('j'); await page.waitForTimeout(80);
  }
  ok('j reaches the reminder row', await krRow().evaluate((tr) => tr.classList.contains('nav-row-focus')));
  await page.keyboard.press('~'); await page.waitForTimeout(700);
  ok('~ marks the reminder done', await krRow().locator('input[data-act="reminder-done-toggle"]').isChecked());
  await page.keyboard.press('Enter'); await page.waitForTimeout(200);
  ok('Enter opens the due-date editor', await krRow().locator('input[type="date"]').count() === 1);
  await page.keyboard.press('Escape'); await blur(); await page.waitForTimeout(500);
  await page.keyboard.press('x'); await page.waitForTimeout(300);
  ok('x asks to delete a reminder you added', await page.getByRole('button', { name: 'Delete' }).count() === 1);
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);

  // 12c. Documents: Enter opens the file in a new tab, x asks to delete
  await sql(B, srv.adminToken, `INSERT INTO attachments (company_id, attachment_id, entity_type, entity_id, filename, storage_path, content_type, file_size, uploaded_at)
    VALUES ('${CO}', 'kr-doc-1', 'document', 'kr-doc-1', 'kr-doc.pdf', 'kr/fake/doc.pdf', 'application/pdf', 10, now())`);
  await page.goto(`${B}/${CO}/documents`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#documents-body tr[data-doc-key]', { timeout: 8000 }).catch(() => {});
  await blur();
  await page.keyboard.press('j'); await page.waitForTimeout(100);
  ok('j focuses a document row', await page.locator('#documents-body tr.nav-row-focus').count() === 1);
  const popup = page.context().waitForEvent('page', { timeout: 3000 }).catch(() => null);
  await page.keyboard.press('Enter');
  const tab = await popup;
  ok('Enter opens the document in a new tab', !!tab && /\/api\/attachments\/|kr-doc/.test(tab.url()), tab ? tab.url() : 'no tab');
  if (tab) await tab.close();
  await page.keyboard.press('x'); await page.waitForTimeout(300);
  ok('x asks to delete an uploaded document', await page.locator('.fb-modal, [role=dialog]').count() > 0);
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);

  // 16. Payment details are not in the Vendors list (2026-12-27); the bill page
  // has the Payment ref (OCR) field.
  await page.goto(`${B}/${CO}/payables?tab=vendors`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const vendHead = await page.locator('#tab-vendors thead').innerText().catch(() => '');
  ok('the Vendors list leaves out payment details', /Name/i.test(vendHead) && !/giro|IBAN|BIC/i.test(vendHead), vendHead.replace(/\s+/g, ' '));
  await page.goto(`${B}/${CO}/bill/new`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(300);
  ok('the bill page has a Payment ref (OCR) field', await page.locator('#be-payref').count() === 1);

  // 15. Similar-duplicate warning before posting
  await page.goto(`${B}/${CO}/bill/${dupDraftId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('w');
  const dupTitle = page.locator('.fb-modal-title', { hasText: 'Possible duplicate' });
  await dupTitle.waitFor({ timeout: 5000 }).catch(() => {});
  ok('w on a likely duplicate asks first', await dupTitle.count() === 1);
  if (await dupTitle.count()) await page.locator('.fb-modal').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(300);
  ok('Cancel leaves it unposted', (await billStatus(dupDraftId)) === 'draft');

  // 14. Credit note flow
  await page.goto(`${B}/${CO}/bill/${creditBillId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('x');
  const creditBtn = page.locator('.fb-modal').getByRole('button', { name: 'Credit', exact: true });
  await creditBtn.waitFor({ timeout: 5000 }).catch(() => {});
  if (await creditBtn.count()) await creditBtn.click();
  await page.waitForURL(u => /\/bill\/new\?credits=/.test(u.href), { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(600);
  ok('Credit opens a new credit note for the bill', (await page.locator('#be-title').textContent()).trim() === 'New Credit Note');
  ok('the credit note is pre-filled from the bill', (await page.locator('#be-partner-name').inputValue()) === 'Acme Pte Ltd'
    && !!(await page.locator('#be-credits').inputValue()));
  await page.fill('#be-ref', 'KR-CN');
  await blur();
  await page.keyboard.press('w');
  await page.waitForURL(u => u.pathname.endsWith('/payables'), { timeout: 8000 }).catch(() => {});
  const credited = (await api(B, 'bill.get', { companyId: CO, billId: creditBillId })).body.data;
  ok('w posts the credit note and closes the bill', credited && credited.status === 'paid' && Number(credited.amount_paid) === Number(credited.amount), JSON.stringify(credited && { s: credited.status, p: credited.amount_paid, a: credited.amount }));
  await page.goto(`${B}/${CO}/payables?tab=bills&start=${TD.startDate}&end=${TD.nextMonthEnd}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const cnRow = page.locator('#bills-tbody tr[data-key]', { hasText: 'KR-CN' });
  ok('Bills list shows the credit note with its badge', await cnRow.count() === 1 && /Credit note/.test(await cnRow.innerText()));
  ok('the credit note amount shows negative', /[−-]\s?100/.test(await cnRow.locator('td[data-field="amount"]').innerText()), await cnRow.locator('td[data-field="amount"]').innerText().catch(() => ''));

  // 13. Bills list: y approves drafts only; P pays a posted bill
  await page.goto(`${B}/${CO}/payables?tab=bills&start=${TD.startDate}&end=${TD.endDate}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#bills-tbody tr[data-key]', { timeout: 8000 });
  await blur();
  const rowsN = await page.locator('#bills-tbody tr[data-key]').count();
  let sawPostedHelp = false;
  for (let i = 0; i < rowsN && !sawPostedHelp; i++) {
    await page.keyboard.press(i === 0 ? 'g' : 'j'); if (i === 0) await page.keyboard.press('g');
    await page.waitForTimeout(80);
    const st = await page.evaluate(() => { const tr = document.querySelector('#bills-tbody tr.nav-row-focus'); return tr ? tr.innerText : ''; });
    if (/Open|Overdue/i.test(st) && !/Draft|Void|Paid/i.test(st)) {
      h = await help();
      sawPostedHelp = true;
      ok('Bills list, posted bill: P Pay offered, y not', /\bP\s*Pay/.test(h) && !/\by\s*(Approve|Post)/.test(h), h.replace(/\s+/g, ' ').slice(-300));
      await blur();
      await page.keyboard.press('y'); await page.waitForTimeout(300);
      ok('y on a posted bill no longer opens New Payment', !/\/payment\/new/.test(page.url()));
      await page.keyboard.press('P');
      await page.waitForURL(u => /\/payment\/new\?billId=/.test(u.href), { timeout: 5000 }).catch(() => {});
      ok('P on a posted bill opens New Payment for it', /\/payment\/new\?billId=/.test(page.url()), page.url().replace(B, ''));
    }
  }
  ok('found a posted bill on the Bills list', sawPostedHelp);

  // 2a. New bill: x on the header does nothing
  await page.goto(`${B}/${CO}/bill/new`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('x'); await page.waitForTimeout(300);
  ok('x on a new bill opens no dialog', await page.locator('.fb-modal, [role=dialog]').count() === 0);

  // 2b. Saved draft: x deletes after confirm
  await page.goto(`${B}/${CO}/bill/${draftId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('x');
  const del = page.getByRole('button', { name: 'Delete draft' });
  await del.waitFor({ timeout: 5000 }).catch(() => {});
  ok('x on a draft asks to delete it', await del.count() === 1);
  if (await del.count()) {
    await del.click();
    await page.waitForURL(u => u.pathname.endsWith('/payables'), { timeout: 5000 }).catch(() => {});
  }
  ok('draft is deleted', (await billStatus(draftId)) !== 'draft', `status: ${await billStatus(draftId)}`);

  // 2c. Posted, unpaid: x asks Void or Credit; Void then confirms
  await page.goto(`${B}/${CO}/bill/${postedId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400); await blur();
  await page.keyboard.press('x');
  const choose = page.locator('.fb-modal').getByRole('button', { name: 'Void', exact: true });
  await choose.waitFor({ timeout: 5000 }).catch(() => {});
  ok('x on a posted bill asks Void or Credit', await choose.count() === 1 && await page.locator('.fb-modal').getByRole('button', { name: 'Credit', exact: true }).count() === 1);
  if (await choose.count()) await choose.click();
  const vd = page.getByRole('button', { name: 'Void bill' });
  await vd.waitFor({ timeout: 5000 }).catch(() => {});
  ok('choosing Void asks to confirm the void', await vd.count() === 1);
  if (await vd.count()) {
    await vd.click();
    await page.waitForURL(u => u.pathname.endsWith('/payables'), { timeout: 5000 }).catch(() => {});
  }
  ok('posted bill is voided', (await billStatus(postedId)) === 'void', `status: ${await billStatus(postedId)}`);

  ok('no uncaught JS errors', errors.length === 0, errors.join('; '));
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
} finally {
  if (browser) await browser.close();
  await srv.cleanup();
}
process.exit(fail ? 1 : 0);
