// tests/centers-ux.mjs — cost and profit centers on screen: nothing shows
// until they're turned on in Settings → Bookkeeping; then the tab, the list
// (link, edit, deactivate), the bill lines and the voucher.
//   Run: node tests/centers-ux.mjs   (skips without Chromium)
import { startServer, apiPost } from './lib/test-server.mjs';

const CO = 'cux';
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail !== undefined ? `— ${JSON.stringify(detail)}` : ''); } };

async function run(chromium, BASE) {
  const browser = await chromium.launch();
  const act = async (action, body = {}) => {
    const r = await fetch(`${BASE}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) });
    const j = await r.json(); return j.data !== undefined ? j.data : j;
  };
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p = await ctx.newPage();
  p.setDefaultTimeout(6000);
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('dialog', (d) => d.accept());
  const go = (u) => p.goto(`${BASE}/${CO}${u}`, { waitUntil: 'networkidle' });
  const tabs = () => p.locator('.tabs .tab').allInnerTexts();
  const activeTab = () => p.evaluate(() => [document.querySelector('.tab.active').innerText.trim(), document.querySelector('.tab-panel.active').id]);

  await apiPost(BASE, 'setup.add_company', CO, { firstPeriod: true, company: { company_id: CO, company_name: 'Centers AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, 'cux');

  // ── Off (the default) ──
  await go('/accounting?tab=centers');
  ok('off: Accounting has no centers tab', !(await tabs()).some((x) => /Centers/.test(x)), await tabs());
  ok('off: a link to the tab opens the first one', (await activeTab())[1] === 'tab-coa', await activeTab());
  await p.locator('.tab', { hasText: 'Booking rules' }).click();
  ok('off: the tabs after it still match their panels', /Booking rules/.test((await activeTab())[0]) && (await activeTab())[1] === 'tab-rules', await activeTab());
  await go('/bill/new');
  ok('off: the bill has no cost center', !(await p.locator('.bl-cc').count()));
  await p.locator('input.bl-desc').first().fill('Rent');
  ok('off: bill lines still work', (await p.locator('input.bl-desc').first().inputValue()) === 'Rent');
  await go('/partner/new');
  ok('off: the supplier page has no cost center', !(await p.locator('#pe-cc').count()));
  await go('/accounting?tab=rules');
  ok('off: booking rules have no center column', !/Center/i.test(await p.locator('#rules-table thead').innerText()));
  await go('/journal/voucher');
  ok('off: the voucher has no center columns', !(await p.locator('.cc-input, .pc-input').count()));

  await go('/statements?t=pl-centers');
  ok('off: Statements has no by-center report', !(await tabs()).some((x) => /by center/.test(x)), await tabs());
  const search = async () => { await p.locator('.page').first().click({ position: { x: 5, y: 5 } }).catch(() => {}); await p.keyboard.press('/'); await p.waitForTimeout(400); await p.keyboard.type('profit & loss'); await p.waitForTimeout(500); return p.locator('body').innerText(); };
  ok('off: search doesn\'t offer it', !/Loss by center/.test(await search()));

  // ── Turn it on in Settings ──
  await go('/settings?tab=bookkeeping');
  const row = p.locator('tr', { hasText: 'Cost and profit centers' });
  ok('Settings → Bookkeeping has the switch, off', /No/.test(await row.innerText()), await row.innerText());
  await row.locator('td').nth(1).dblclick();
  await p.waitForTimeout(150);
  await p.locator('tr.row-editing input[type=checkbox]').check();
  await p.keyboard.press('Escape'); await p.keyboard.press('w');
  await p.waitForTimeout(500);
  ok('the switch is saved', (await act('posting_rules.attr.list')).find((a) => a.key === 'centers_enabled').value === true);

  // ── The list ──
  for (const c of [{ center_id: 'PN', center_type: 'Profit', name: 'North' }, { center_id: 'POLD', center_type: 'Profit', name: 'Old', is_active: false },
    { center_id: 'CS', center_type: 'Cost', name: 'Sales' }, { center_id: 'COLD', center_type: 'Cost', name: 'Closed', is_active: false }]) await act('center.upsert', { center: c });
  await go('/accounting?tab=centers');
  ok('on: the centers tab opens', (await activeTab())[1] === 'tab-centers', await activeTab());
  const edit = async (text) => { await p.locator('#centers-body tr', { hasText: text }).locator('td').nth(1).dblclick(); await p.waitForTimeout(150); };
  await edit('Sales');
  const sel = p.locator('tr.row-editing .fb-e-profit_center_id');
  const opts = await sel.locator('option').allInnerTexts();
  ok('a cost center can be linked to an active profit center', opts.length === 2 && /PN — North/.test(opts[1]), opts);
  await sel.selectOption('PN');
  await p.locator('tr.row-editing .fb-e-name').fill('Sales team');
  await p.keyboard.press('Escape'); await p.keyboard.press('w'); await p.waitForTimeout(500);
  const cs = (await act('center.list')).find((c) => c.center_id === 'CS');
  ok('the edit is saved', cs.name === 'Sales team' && cs.profit_center_id === 'PN', cs);
  ok('the list names the profit center', /North/.test(await p.locator('#centers-body tr', { hasText: 'Sales team' }).innerText()));

  // ── Bill and voucher ──
  const suggest = async (loc) => { await loc.click(); await p.keyboard.type('C'); await p.waitForTimeout(250); return p.locator('.fb-dd-item:visible').allInnerTexts(); };
  await go('/bill/new');
  const b = await suggest(p.locator('input.bl-cc').first());
  ok('the bill suggests active cost centers', b.length === 1 && /CS/.test(b[0]), b);
  await go('/journal/voucher');
  const v = await suggest(p.locator('.cc-input').first());
  ok('the voucher suggests active cost centers', v.length === 1 && /CS/.test(v[0]), v);
  // ── Supplier default ──
  await act('center.upsert', { center: { center_id: 'C2', center_type: 'Cost', name: 'Shop' } });
  await go('/partner/new');
  const unsaved = () => p.locator('#pe-dirty').isVisible();
  const clean = await unsaved();
  await p.locator('#pe-name').fill('Hyresbolaget');
  const typed = await unsaved(); await p.locator('#pe-name').fill('');
  ok('the supplier page says when there are unsaved changes, not after undoing them', !clean && typed && !(await unsaved()), [clean, typed]);
  await p.locator('#pe-name').fill('Hyresbolaget');
  await p.locator('#pe-cc').click(); await p.keyboard.type('sal'); await p.waitForTimeout(250); await p.locator('.fb-dd-item:visible').first().click();
  ok('the supplier page picks a usual cost center and names it', (await p.locator('#pe-cc').inputValue()) === 'CS' && /Sales team/.test(await p.locator('#pe-cc-name').innerText()));
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/partner.png' });
  await p.locator('#pe-save').click(); await p.waitForURL(/partner\/(?!new)/, { timeout: 5000 });
  await p.waitForTimeout(200);
  const afterSave = await unsaved(), savedMsg = await p.locator('#pe-msg').innerText();
  await p.locator('#pe-cc').fill('sal'); await p.waitForTimeout(250); await p.locator('.fb-dd-item:visible').first().click();
  const samePick = await unsaved(); await p.locator('#pe-cc').fill('x');
  ok('saving clears it; a new edit brings it back and removes "Saved."', !afterSave && /Saved/.test(savedMsg) && !samePick && (await unsaved()) && !(await p.locator('#pe-msg').innerText()), [afterSave, savedMsg, samePick]);
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/dirty.png' });
  const hyr = (await act('partner.list')).find((x) => x.name === 'Hyresbolaget');
  ok('and saves it', hyr.default_cost_center === 'CS', hyr);
  await act('partner.upsert', { partner: { name: 'Butiksbolaget', default_cost_center: 'C2' } });
  const pickSupplier = async (name) => { await p.waitForTimeout(200); const i = p.locator('#be-partner-name'); await i.click(); await i.fill(name); await p.waitForTimeout(250); await p.locator('.fb-dd-item:visible').first().click(); await p.waitForTimeout(100); };
  const ccs = () => p.locator('input.bl-cc').evaluateAll((x) => x.map((i) => i.value).join());
  await go('/bill/new');
  const billClean = !(await p.locator('#be-dirty').isVisible());
  await p.locator('#be-memo').fill('m'); const memoDirty = await p.locator('#be-dirty').isVisible(); await p.locator('#be-memo').fill('');
  ok('a new bill starts without "Unsaved changes"; undoing an edit removes it', billClean && memoDirty && !(await p.locator('#be-dirty').isVisible()), [billClean, memoDirty]);
  await p.locator('#be-file').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  ok('an added file counts as unsaved', await p.locator('#be-dirty').isVisible());
  await go('/bill/new');
  await pickSupplier('Hyres');
  ok('picking a supplier shows unsaved changes on the bill', await p.locator('#be-dirty').isVisible());
  ok('picking the supplier fills the bill line', (await ccs()) === 'CS', await ccs());
  await p.locator('input.bl-desc').first().fill('Rent'); await p.locator('input.bl-debit').first().fill('100');
  await p.locator('#be-add-row-btn').click();
  ok('a new line gets it too', (await ccs()) === 'CS,CS', await ccs());
  await p.locator('input.bl-cc').nth(1).fill('PARK');
  await pickSupplier('Butik');
  ok('another supplier replaces the filled-in one, not a typed one', (await ccs()) === 'C2,PARK', await ccs());
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/bill.png' });
  let sent = null;
  p.on('request', (r) => { const d = r.postData() || ''; if (/"bill\.(create|draft|post|save)/.test(d)) sent = JSON.parse(d); });
  await p.locator('input.bl-cc').nth(1).fill('');
  await p.locator('input.bl-acct').first().fill('5010'); await p.locator('#be-date').fill('2026-03-10'); await p.locator('#be-due').fill('2026-04-10');
  await p.locator('#be-ref').fill('R1'); await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.locator('#be-post').click();
  // Posting leaves the page by itself; opening the next one before that is done collides with it.
  await p.waitForURL((u) => !/\/bill\/new/.test(u.pathname), { waitUntil: 'networkidle', timeout: 15000 });
  const but = (await act('partner.list')).find((x) => x.name === 'Butiksbolaget');
  ok('the bill is sent with the center and linked to the supplier', sent && sent.bill && sent.bill.partner_id === but.partner_id && sent.bill.lines[0].cost_center === 'C2', sent || (await p.locator('#be-msg, .be-msg').allInnerTexts()));
  const VC = (await act('vat.codes.list')).find((v) => Number(v.rate) === 0.25 && !v.is_reverse_charge).vat_code;
  const dr = await act('bill.draft.save', { bill: { ap_account: '2440', partner_name: 'Hyresbolaget', partner_id: hyr.partner_id, vendor_ref: 'D1', date: '2026-03-10', due_date: '2026-04-10', currency: 'SEK', amount: 62.4, expense_account: '5010', vat_amount_stated: 12.4, lines: [{ description: 'Rent', amount: 50, expense_account: '5010', cost_center: 'C2', profit_center: 'PN', vat_code: VC }] } });
  const drId = dr.bill_id || dr.billId;
  await go('/bill/' + drId);
  for (let i = 0; i < 40 && !(await ccs()); i++) await p.waitForTimeout(100);   // the lines arrive after the page
  ok('opening a bill shows the centers on its lines', (await ccs()).split(',')[0] === 'C2', [await ccs(), dr]);
  const draftClean = !(await p.locator('#be-dirty').isVisible());
  await p.locator('input.bl-desc').first().fill('Rent March'); await p.keyboard.press('Escape');
  ok('an opened draft is clean until edited', draftClean && await p.locator('#be-dirty').isVisible());
  await p.locator('#be-post').click(); await p.waitForTimeout(900);   // saves the edits, then posts
  ok('gone once posted', !(await p.locator('#be-dirty').isVisible().catch(() => false)));
  const dl = await act('bill.lines', { billId: drId }), db = await act('bill.get', { billId: drId });
  ok('approving a reopened draft keeps them', db.status === 'posted' && dl[0].description === 'Rent March' && dl[0].cost_center === 'C2', [db.status, dl, await p.locator('body').innerText().then((t) => t.slice(0, 400))]);
  ok('the edit is posted, with the VAT the supplier stated and the line\'s profit center', Math.abs(Number(db.vat_amount) - 12.4) < 0.001 && dl[0].profit_center === 'PN', [db.vat_amount, dl]);
  await go('/bill/new?credits=' + drId); await p.waitForTimeout(300);
  ok('a credit note starts with the bill\'s centers', (await ccs()).split(',')[0] === 'C2', await ccs());

  // ── Booking rules ──
  await act('mapping.upsert', { mapping: { pattern: 'PARKERING', debit_account: '5010' } });
  await go('/accounting?tab=rules'); await p.waitForSelector('#rules-tbody tr');
  await p.locator('#rules-tbody tr', { hasText: 'PARKERING' }).locator('td').nth(1).dblclick(); await p.waitForTimeout(150);
  const rs = p.locator('tr.row-editing .fb-e-center'), ro = await rs.locator('option').allInnerTexts();
  ok('a rule offers the active centers', ro.some((x) => /Cost center: CS — Sales team/.test(x)) && ro.some((x) => /Profit center: PN/.test(x)) && !ro.some((x) => /OLD/.test(x)), ro);
  await rs.selectOption('cost:CS'); await p.locator('tr.row-editing .fb-e-pattern').click(); await p.keyboard.press('Escape'); await p.keyboard.press('w'); await p.waitForTimeout(500);
  const savedRule = (await act('mapping.list')).find((m) => m.pattern === 'PARKERING');
  ok('the rule saves its center and shows it', savedRule.cost_center === 'CS' && /CS/.test(await p.locator('#rules-tbody tr', { hasText: 'PARKERING' }).innerText()), savedRule);
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/rules.png' });
  // ── Report ──
  const post = (lines) => act('journal.post', { source: 'manual', lines: lines.map((l) => ({ debit: 0, credit: 0, date: '2026-03-10', description: 'r', ...l })) });
  await act('center.upsert', { center: { center_id: 'PX', center_type: 'Profit', name: '<img src=x onerror=window.__x=1>' } });
  await post([{ account_code: '1930', debit: 1000 }, { account_code: '3010', credit: 1000, profit_center: 'PN' }]);
  await post([{ account_code: '1930', debit: 70 }, { account_code: '3010', credit: 70, profit_center: 'PX' }]);
  await post([{ account_code: '5010', debit: 300, cost_center: 'CS' }, { account_code: '1930', credit: 300 }]);
  await p.evaluate(() => localStorage.removeItem('fb-rpt-type'));
  await go('/statements?t=pl-centers');
  await p.waitForSelector('#rpt-by-toggle');
  const head = () => p.locator('#report-body thead').innerText();
  const net = () => p.locator('#report-body tr.total').innerText();
  ok('the report shows a column per profit center', /PN/i.test(await head()) && /No profit center/i.test(await head()) && /650/.test(await net()), [await head(), await net()]);
  ok('a center name shows as text', !(await p.evaluate(() => window.__x)) && !(await p.locator('#report-body th img').count()));
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/report.png' });
  const csv = await p.evaluate(() => { const c = window.__fbDownloadCsv(); return c && c.csv.split('\n')[0]; });
  ok('the CSV header leaves the buttons out', /"Description"/.test(csv) && /"Total"$/.test(csv), csv);
  await p.keyboard.press('~'); await p.waitForTimeout(500);
  ok('~ switches to cost centers', /CS/.test(await head()) && /No cost center/i.test(await head()), await head());
  await p.locator('#rpt-zero-toggle').click(); await p.waitForTimeout(500);
  ok('zero accounts can be shown', (await p.locator('#report-body tr.account').count()) > 10);
  // ── From an amount to that center's entries in the General Ledger ──
  const ledger = () => p.evaluate(() => ({ rows: document.querySelectorAll('#gl-body tr.gl-txn').length, note: (document.getElementById('gl-center-note') || {}).innerText || '', head: [...document.querySelectorAll('#report-body thead th')].map((h) => h.dataset.field).join() }));
  await go('/statements?t=pl-centers'); await p.waitForSelector('#rpt-by-toggle');
  await p.keyboard.press('~'); await p.waitForTimeout(400);   // back to profit centers
  await p.locator('#report-body a[href*="center=profit%3APN"]', { hasText: /1.?000/ }).click();
  await p.waitForSelector('#gl-body tr.gl-txn');
  let led = await ledger();
  ok('an amount opens the ledger for that account and center', led.rows === 1 && /PN — North/.test(led.note) && /center/.test(led.head), led);
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/ledger.png' });
  await p.locator('#gl-center-clear').click(); await p.waitForFunction(() => document.querySelectorAll('#gl-body tr.gl-txn').length === 2, null, { timeout: 4000 }).catch(() => {});
  led = await ledger();
  ok('Show all brings back the other centers', led.rows === 2 && !led.note && !/center=/.test(p.url()), [led, p.url()]);
  await p.locator('th[data-field="center"] .fb-filter-btn').click();
  const pick = await p.locator('.fb-col-filter-dd .fb-cf-item').allInnerTexts();
  ok('the Center column offers every center and "none"', pick.some((x) => /PN — North/.test(x)) && pick.some((x) => /No cost center/.test(x)), pick);
  await p.locator('.fb-col-filter-dd .fb-cf-item', { hasText: 'PX' }).click(); await p.waitForSelector('#gl-center-note');
  led = await ledger();
  ok('picking one filters the ledger, and a reload keeps it', led.rows === 1 && /center=profit/.test(p.url()) && !(await p.evaluate(() => window.__x)), [led, p.url()]);
  await p.locator('th[data-field="center"] .fb-filter-btn').click(); await p.waitForFunction(() => !document.getElementById('gl-center-note'), null, { timeout: 4000 }).catch(() => {});
  ok('the lit ≡ clears it', !(await ledger()).note);
  await go('/statements?t=pl');
  await p.locator('.tab[data-type="pl"]').click(); await p.waitForSelector('#rpt-period-toggle');
  ok('the ordinary report keeps its own buttons', !(await p.locator('#rpt-by-toggle').count()) && (await p.locator('#rpt-zero-toggle').count()) === 1);
  ok('search offers the report', /Loss by center/.test(await search()));

  // ── A SIE file with centers, into a company where they're off ──
  const SI = 'cuxsie';
  await apiPost(BASE, 'setup.add_company', SI, { firstPeriod: true, company: { company_id: SI, company_name: 'Moved AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, 'cuxsie');
  const sie = ['#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 5010 "Hyra"', '#DIM 1 "x"', '#DIM 6 "<img src=x onerror=window.__x=1>"', '#OBJEKT 1 "S" "Shop"',
    '#VER A 1 20260301 "Rent"', '{', '#TRANS 5010 {1 "S" 6 "Z"} 500', '#TRANS 1930 {} -500', '}', ''].join('\r\n');
  const load = async () => {
    await p.goto(`${BASE}/${SI}/start?how=import`, { waitUntil: 'networkidle' });
    await p.setInputFiles('#st-file', { name: 'x.se', mimeType: 'text/plain', buffer: Buffer.from(sie) });
    await p.waitForSelector('#st-import');
  };
  await load();
  ok('the file check offers to bring centers in and turn them on', await p.locator('#st-centers').isChecked() && /1 in the file: bring them in/.test(await p.innerText('#st-preview')), await p.innerText('#st-preview'));
  ok('the check shows the file’s year, voucher dates and number of lines', /Fiscal year[\s\S]*Voucher dates[\s\S]*Transactions\s*\d+ lines? in the file/.test(await p.innerText('#st-preview')), await p.innerText('#st-preview'));
  ok('a project is named as left out, as text', /onerror.*on 1 line/.test(await p.innerText('#st-preview')) && !(await p.evaluate(() => window.__x)));
  ok('the keyboard starts on Import, not the check box', await p.evaluate(() => { const i = document.getElementById('st-import'), c = document.getElementById('st-centers'); const lit = (e) => e.matches('.fb-cell-active,.kb-cell,.fb-cur') || e === document.activeElement || getComputedStyle(e).outlineStyle !== 'none' || getComputedStyle(e).boxShadow !== 'none'; return lit(i) && !lit(c); }));
  if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/sie-centers.png` });
  await p.click('#st-import');
  await p.waitForSelector('#st-preview a[href*="pl-centers"]');
  ok('imported with its center', /1 in the file; 1 added/.test(await p.innerText('#st-preview')), await p.innerText('#st-preview'));
  await p.click('#st-preview a[href*="pl-centers"]'); await p.waitForLoadState('networkidle');
  ok('and the report by center opens', /by center/.test((await tabs()).join()), await tabs());
  await load();
  ok('once on, no check box; nothing new to add', !(await p.locator('#st-centers').count()) && /1 in the file; 0 would be added/.test(await p.innerText('#st-preview')), await p.innerText('#st-preview'));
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
