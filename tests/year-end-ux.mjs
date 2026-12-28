// The year-end steps by keyboard, in the browser: Calendar → Close Checklist.
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
const CO = 'BOKSLUT', Y = new Date().getUTCFullYear() - 1, OUT = process.env.SHOT_DIR;
let failed = 0;
const ok = (name, pass, got) => { if (!pass) failed++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' — ' + JSON.stringify(got)}`); };
const srv = await startServer();
const act = async (action, body = {}) => { const r = await (await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) })).json(); if (r.error) throw new Error(`${action}: ${JSON.stringify(r.error)}`); return r.data; };
const browser = await chromium.launch();
try {
  await act('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempelbolaget AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  await act('journal.post', { lines: [{ date: `${Y}-03-01`, account_code: '1930', debit: 97000, credit: 0 }, { date: `${Y}-03-01`, account_code: '3040', debit: 0, credit: 97000 }] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage(); const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  let n = 0; const shot = async (t) => { if (OUT) await p.screenshot({ path: `${OUT}/${++n}-${t}.png` }); };
  const open = async () => { await p.goto(`${srv.baseUrl}/${CO}/calendar`); await p.locator('.tab[data-tab="checklist"]').click(); await p.waitForSelector('#checklist-body tr[data-check-idx]'); };
  const row = (text) => p.locator('#checklist-body tr', { hasText: text }).first();
  const focused = () => p.locator('#checklist-body tr.ck-row-focused').innerText();
  const toRow = async (text) => { for (let i = 0; i < 30; i++) await p.keyboard.press('k'); for (let i = 0; i < 30; i++) { if (await p.locator('.ck-row-focused').count() && (await focused()).includes(text)) return; await p.keyboard.press('j'); } throw new Error('no row ' + text); };
  const dialog = async (key) => { await p.keyboard.press(key); await p.waitForSelector('.fb-modal'); return p.locator('.fb-modal').innerText(); };
  const send = async () => { await p.keyboard.press('Enter'); const loaded = p.waitForResponse((r) => r.url().includes('/api/action') && (r.request().postData() || '').includes('period.close_check'), { timeout: 8000 }).catch(() => {}); await p.waitForSelector('.fb-modal', { state: 'detached' }); await loaded; await p.waitForLoadState('networkidle'); await p.waitForTimeout(500); };

  // Locking before everything is done: asked about on Periods.
  await p.goto(`${srv.baseUrl}/${CO}/calendar`); await p.waitForSelector('#periods-body tr');
  await p.keyboard.press('j'); let text = await dialog('~');
  ok('Locking an unfinished year asks first, and says what is left', /anyway/.test(text) && /Year closed/.test(text), text); await shot('lock-anyway');
  await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  ok('Cancelled: not locked', !(await act('period.list'))[0].locked);

  await open(); await shot('start');
  await toRow('Unused loss'); text = await dialog('Enter'); await p.keyboard.type('abc'); await p.keyboard.press('Enter');
  ok('A wrong amount stays in the dialog', /not an amount/.test(await p.locator('.fb-amt-msg').innerText()) && await p.locator('.fb-modal').isVisible());
  await p.keyboard.press('Control+A'); await p.keyboard.type('7 000'); await send();
  ok('After a step the next one is selected', (await focused()).includes('Tax on'), await focused());
  text = await dialog('Enter'); await shot('tax');
  const voucher = async (want) => { await p.waitForFunction((t) => (document.querySelector('.fb-modal .ck-voucher') || { innerText: '' }).innerText.replace(/\s/g, '').includes(t), want, { timeout: 5000 }).catch(() => {}); return (await p.locator('.fb-modal .ck-voucher').innerText()).replace(/\s+/g, ' '); };
  const has = (v, ...parts) => parts.every((x) => v.replace(/ /g, '').includes(x));
  let v = await voucher('18540'); ok('The tax: the voucher is shown', has(v, '8910', '2512', '18540') || has(v, '8910', '2510', '18540'), v);
  await p.locator('#ck-amount').fill('100'); v = await voucher('8910'); await p.waitForTimeout(500); v = await voucher('100'); ok('and follows the amount typed', has(v, '100') && !has(v, '18540'), v); await p.locator('#ck-amount').fill('18540'); await voucher('18540');
  const value = await p.locator('#ck-amount').evaluate((e) => e.value);
  ok('The tax is suggested: 90,000 at 20.6 %', value === '18540', [value, text]); await send();
  ok('No VAT on the accounts: nothing to do', (await row('VAT moved').innerText()).includes('✓'));
  ok('Then closing', (await focused()).includes('Year closed'), await focused());
  // A purchase with VAT, booked meanwhile: the step comes back.
  for (const [d, c, x] of [['2641', '1930', 250]]) await act('journal.post', { lines: [{ date: `${Y}-12-30`, account_code: d, debit: x, credit: 0 }, { date: `${Y}-12-30`, account_code: c, debit: 0, credit: x }] });
  await open(); await toRow('VAT moved'); await dialog('Enter'); v = await voucher('1650'); await shot('vat');
  ok('The VAT: moved to the receivable, voucher shown first', has(v, '1650', '2641', '250,00'), v); await send();
  ok('Moved, and closing is next', (await row('VAT moved').innerText()).includes('1650') && (await focused()).includes('Year closed'), await focused());
  await dialog('Enter'); v = await voucher('8999'); await shot('close');
  ok('Closing: accounts, amount and where it comes from are shown first', has(v, '8999', '2099', '78460') && /= income .* less costs/.test(await p.locator('.fb-modal').innerText()), await p.locator('.fb-modal').innerText());
  ok('Showing it books nothing', !(await row('Year closed').innerText()).includes('✓')); await send();
  ok('Closed: a link to the voucher', /voucher\?batch=/.test(await p.evaluate(() => (checkRows.find((c) => c.id === 'year_closed').action || {}).href || '')));
  ok('Then locking', (await focused()).includes('Year locked'), await focused());
  await dialog('Enter'); await send();
  ok('The year is locked', (await act('period.list')).find((x) => x.period_id === `FY${Y}`).locked);
  ok('Then the next year', (await focused()).includes('Next year'), await focused());
  await dialog('Enter'); await shot('next-year'); await send();
  ok('The next year is added', (await act('period.list')).some((x) => x.period_id === `FY${Y + 1}`));
  // One section per year, newest first; steps left: unfolded. Older locked ones are folded, and fetched when unfolded.
  for (const i of [3, 2, 1]) await act('period.upsert', { period: { period_id: `FY${Y - i}`, start_date: `${Y - i}-01-01`, end_date: `${Y - i}-12-31`, locked: i > 1 } });
  const head = (y) => p.locator('#checklist-body tr[aria-expanded]', { hasText: `FY${y}` }), isOpen = async (y) => (await head(y).getAttribute('aria-expanded')) === 'true';
  const steps = (y) => head(y).evaluate((h) => { let n = 0; for (let r = h.nextElementSibling; r && !r.hasAttribute('aria-expanded'); r = r.nextElementSibling) n++; return n; });
  await open(); const heads = await p.locator('#checklist-body tr[aria-expanded] b').allInnerTexts();
  ok('Every year has a heading, newest first', heads.join() === [1, 0, -1, -2, -3].map((d) => `FY${Y + d}`).join(), heads);
  ok('Steps left: unfolded and counted; an older locked year is folded', await isOpen(Y - 1) && /left/.test(await head(Y - 1).innerText()) && !(await isOpen(Y - 3)), [await head(Y - 1).innerText(), await head(Y - 3).innerText()]);
  await head(Y - 3).scrollIntoViewIfNeeded(); const box = await head(Y - 3).boundingBox(); await p.mouse.click(box.x + box.width - 40, box.y + box.height / 2);
  await p.waitForFunction((t) => /left|done/i.test([...document.querySelectorAll('#checklist-body tr[aria-expanded]')].find((r) => r.innerText.includes(t)).innerText), `FY${Y - 3}`, { timeout: 8000 });
  ok('A click anywhere on the heading unfolds it', await isOpen(Y - 3) && await steps(Y - 3) > 3, await steps(Y - 3)); await shot('years');
  await p.keyboard.press('j'); await p.keyboard.press(' ');
  ok('Space on a step folds its year, with the cursor on the heading', !(await isOpen(Y - 3)) && await steps(Y - 3) === 0 && (await focused()).includes(`FY${Y - 3}`), await focused());
  await head(Y - 1).click(); await open();
  ok('What was folded stays folded after a reload', !(await isOpen(Y - 1)));
  await act('period.upsert', { period: { period_id: `FY${Y}`, start_date: `${Y}-01-01`, end_date: `${Y}-12-31`, locked: true, tax_attrs: { loss_cf: 7000 } } });
  await act('company.attr.save', { key: 'tax_id', value: '556677-8890' });
  const st = await ctx.newPage(); await st.goto(`${srv.baseUrl}/${CO}/settings?tab=company`); await st.locator('#company-attrs-body tr', { hasText: '556677-8890' }).waitFor({ timeout: 8000 });
  ok('Settings: a mistyped number says so', /probably mistyped/.test(await st.locator('#company-attrs-body tr', { hasText: '556677-8890' }).innerText())); if (OUT) await st.screenshot({ path: `${OUT}/mistyped.png` }); await st.close();
  await act('company.attr.save', { key: 'tax_id', value: '556677-8899' });
  await open();
  await toRow('Last year’s result'); await dialog('Enter'); v = await voucher('2099'); ok('Moving the result: the voucher is shown', has(v, '2099', '2098') || has(v, '2099', '2091'), v); await send(); await row('Last year’s result').filter({ hasText: '✓' }).waitFor({ timeout: 8000 }).catch(() => {});
  ok('Last year’s result is moved', (await row('Last year’s result').innerText()).includes('✓'), await row('Last year’s result').innerText());
  if (!(await isOpen(Y))) await head(Y).click();
  await toRow('Annual general'); await p.keyboard.press('~'); await row('Annual general').filter({ hasText: '✓' }).waitFor({ timeout: 8000 }).catch(() => {});
  ok('~ marks a step done', (await row('Annual general').innerText()).includes('✓'), await row('Annual general').innerText()); await shot('done');

  // A new period starts out as the one after the last.
  await p.locator('.tab[data-tab="periods"]').click(); await p.waitForTimeout(400); await p.keyboard.press('n'); await p.waitForTimeout(300);
  const filled = await p.locator('#periods-body input:not([type="checkbox"])').evaluateAll((x) => x.map((i) => i.value));
  ok('New period: the next year is filled in', filled.join() === `FY${Y + 2},${Y + 2}-01-01,${Y + 2}-12-31`, filled); await shot('new-period');

  // The VAT return as a file, by keyboard from Reminders.
  const vp = await ctx.newPage(); vp.on('pageerror', (e) => errors.push(e.message)); await vp.goto(`${srv.baseUrl}/${CO}/calendar`); await vp.locator('.tab[data-tab="reminders"]').click();
  const vat = vp.locator(`#reminders-body a[href*="/vat/file?start=${Y}-01-01"]`); await vat.waitFor({ timeout: 8000 }); await vat.focus(); await vp.keyboard.press('Enter');
  await vp.waitForSelector('.fb-modal'); if (OUT) await vp.screenshot({ path: `${OUT}/vat-file.png` });
  const [dl] = await Promise.all([vp.waitForEvent('download', { timeout: 5000 }), vp.keyboard.press('Enter')]);
  ok('VAT file: the figures first, then the file', dl.suggestedFilename() === `moms-${Y}-12.xml`, dl.suggestedFilename());

  // Swedish: nothing of the checklist left in English.
  const sv = await browser.newContext({ viewport: { width: 1280, height: 900 } }); await sv.addCookies([{ name: 'fb_lang', value: 'sv', url: srv.baseUrl }]);
  const q = await sv.newPage(); await q.goto(`${srv.baseUrl}/${CO}/calendar`); await q.locator('.tab[data-tab="checklist"]').click(); await q.waitForSelector('#checklist-body tr[data-check-idx]');
  const body = await q.locator('#checklist-table').innerText(); if (OUT) await q.screenshot({ path: `${OUT}/sv.png` });
  const english = body.match(/\b(the|not|year|open|booked|locked|marked|nothing|missing|step|done|enter|change)\b/gi);
  ok('Swedish: no English left', !english, [english, body]);
  ok('No page errors', !errors.length, errors);
} catch (e) { failed++; console.log('FAIL', e.stack); } finally { await browser.close(); await srv.cleanup(); }
process.exit(failed ? 1 : 0);
