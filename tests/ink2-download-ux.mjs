// tests/ink2-download-ux.mjs — the tax return file on the Calendar page: it
// downloads whole when every account has a field, and is refused in words,
// naming the accounts, when one hasn't.   Run: node tests/ink2-download-ux.mjs
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';

let fail = 0;
const ok = (name, cond, detail = '') => { if (!cond) fail++; console.log(cond ? '  ✓' : '  ✗ FAIL:', name, cond ? '' : detail); };
const srv = await startServer(), Y = Math.min(new Date().getUTCFullYear() - 1, 2025);   // the years the form is checked for
const call = async (action, body, companyId = 'INK') => {
  const r = await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, action, ...body }) });
  const j = await r.json(); if (!j.ok) throw new Error(action + ' ' + JSON.stringify(j.error)); return j.data;
};
const post = (account, amount) => call('journal.post', { lines: [{ date: `${Y}-02-02`, account_code: '1930', debit: amount, credit: 0 }, { date: `${Y}-02-02`, account_code: account, debit: 0, credit: amount }] });
const lock = async (locked) => { const p = (await call('period.list')).find((x) => String(x.start_date).startsWith(String(Y))); await call('period.upsert', { period: { ...p, start_date: `${Y}-01-01`, end_date: `${Y}-12-31`, locked } }); };
const browser = await chromium.launch();
try {
  await call('setup.add_company', { firstPeriod: true, company: { company_id: 'INK', company_name: 'INK AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  await post('2081', 25000);
  const page = await browser.newPage();
  page.on('pageerror', (e) => ok('no page errors', false, e.message));
  const link = page.locator(`#reminders-body a[href*="sru/ink2?period=FY${Y}"]`).first();
  const open = async () => {
    await page.goto(srv.baseUrl + '/INK/calendar');
    await page.locator('.tab[data-tab="reminders"]').click();
    await link.waitFor({ timeout: 8000 });
  };
  const save = () => page.getByRole('button', { name: 'Save and create the file' }).click();
  const get = async () => { const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), save()]); return dl; };
  // By keyboard alone: j to the row, Tab to its button, Enter.
  const reach = async () => {
    await open();
    for (let i = 0; i < 12 && !(await link.evaluate((a) => a.closest('tr').classList.contains('nav-row-focus'))); i++) await page.keyboard.press('j');
    await page.keyboard.press('Tab');
    ok('Tab reaches the button of the row', await link.evaluate((a) => a === document.activeElement));
  };
  await reach();
  await page.keyboard.press('Tab');
  ok('Tab goes on to the next button', await page.evaluate(() => /sru\/info/.test(document.activeElement.href || '')));
  await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
  const go = page.getByRole('button', { name: 'Go to Periods' });
  await go.waitFor({ timeout: 5000 });
  ok('an open year: the message names Calendar → Periods', await page.getByText('Calendar → Periods', { exact: false }).isVisible());
  await go.click();
  ok('and the button goes there', await page.locator('#tab-periods').isVisible());
  // Lock it there with ~ (and unlock, and lock again); edits in progress stay.
  const locked = async () => (await call('period.list')).find((x) => x.period_id === `FY${Y}`).locked;
  const shown = (t) => page.getByText(t, { exact: false }).first().waitFor({ timeout: 5000 }).then(() => true, () => false);
  const row = page.locator('#periods-body tr', { hasText: `FY${Y}` }).first();
  await row.waitFor({ timeout: 5000 });
  for (let i = 0; i < 5 && !(await row.evaluate((tr) => tr.classList.contains('nav-row-focus'))); i++) await page.keyboard.press('j');
  await page.keyboard.press('~');
  ok('~ locks the year', await shown(`FY${Y} is locked.`) && await locked());
  await page.waitForTimeout(400); await page.keyboard.press('~');
  ok('~ again unlocks it', await shown(`FY${Y} is unlocked.`) && !(await locked()));
  await page.waitForTimeout(400); await page.keyboard.press('Enter');
  await row.locator('input[type=checkbox]').check(); await page.keyboard.press('Escape'); await page.keyboard.press('~');
  ok('not while the row has unsaved edits', await shown('your changes first') && !(await locked()));
  await page.keyboard.press('u');
  await lock(true);
  await reach(); await page.keyboard.press('Enter'); await page.locator('#ink2-loss').waitFor({ timeout: 5000 });
  // Missing company details are asked for here, not after everything is filled in.
  await page.keyboard.type('5566778890');
  ok('the dialog opens in its first field, the missing org number', await page.locator('#ink2-tax_id').inputValue() === '5566778890');
  await page.locator('#ink2-contact_postnr').fill('1112');
  await page.locator('#ink2-loss').fill('0');
  await page.keyboard.press('Enter');
  ok('a missing city is named', await page.getByText('Fill in: City').isVisible());
  await page.locator('#ink2-contact_postort').fill('Stockholm'); await page.keyboard.press('Enter');
  ok('a mistyped org number is caught', await page.getByText('Check the organisation number').isVisible());
  await page.locator('#ink2-tax_id').fill('5566778899'); await page.keyboard.press('Enter');
  ok('a wrong postal code is refused, keeping what was typed', await shown('5 digits') && await page.locator('#ink2-contact_postort').inputValue() === 'Stockholm');
  await page.locator('#ink2-contact_postnr').fill('111 22');
  const [kd] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.keyboard.press('Enter')]);
  ok('Enter saves and creates the file, with the org number', kd.suggestedFilename() === 'blanketter.sru' && fs.readFileSync(await kd.path(), 'utf8').includes('#IDENTITET 165566778899 '));
  await open(); await link.click(); await page.locator('#ink2-loss').waitFor({ timeout: 5000 });
  await page.locator('#ink2-loss').fill('');
  await save();
  ok('the older loss must be answered', await page.getByText('Enter the unused loss').isVisible());
  await page.locator('#ink2-loss').fill('0');
  let dl = await get();
  const text = fs.readFileSync(await dl.path(), 'utf8');
  ok('the file downloads whole', dl.suggestedFilename() === 'blanketter.sru' && text.includes('#UPPGIFT 7301 25000') && text.includes('#FIL_SLUT'), text.slice(0, 200));
  // A year with sales, purchases, tax and a non-deductible cost, and more of
  // an older loss than the profit: a deficit and no surplus.
  for (const [account_code, account_name, account_type] of [['6072', 'Representation, ej avdragsgill', 'Expense'], ['1400', 'Lager', 'Asset']]) await call('coa.upsert', { account: { account_code, account_name, account_type } });
  await lock(false);
  for (const [a, v] of [['3040', 10000], ['4010', -4000], ['6072', -500], ['8910', -1000]]) await post(a, v);
  await lock(true);
  await open(); await link.click(); await page.locator('#ink2-purchases').waitFor({ timeout: 5000 });
  ok('the earlier answer is remembered', await page.locator('#ink2-loss').inputValue() === '0');
  await save();
  ok('the purchases must be answered', await page.getByText('Choose what the purchases are.').isVisible());
  await page.locator('#ink2-purchases').selectOption('goods');
  ok('answering clears the message', !(await page.getByText('Choose what the purchases are.').isVisible()));
  await page.locator('#ink2-loss').fill('7 000');
  await page.locator('#adj-7653').fill('200');
  const sum = (await page.locator('#ink2-sum').innerText()).replace(/\s/g, ' ');
  ok('the dialog shows what is left', /Deficit to carry forward: 800/.test(sum), sum);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  dl = await get();
  const f = Object.fromEntries([...fs.readFileSync(await dl.path(), 'utf8').matchAll(/^#UPPGIFT (\d+) (.*)$/gm)].map((m) => [m[1], m[2]]));
  // 10000 - 4000 - 500 - 1000 = 4500; + 1000 tax + 700 not deductible - 7000 loss = -800
  const want = { 7410: '10000', 7512: '4000', 7513: '500', 7528: '1000', 7450: '4500', 7650: '4500', 7651: '1000', 7653: '700', 7763: '7000', 7770: '800', 7114: '800' };
  ok('the file has the right amounts', Object.entries(want).every(([k, v]) => f[k] === v) && !('7670' in f) && !('7104' in f) && !('7511' in f), JSON.stringify(f));
  ok('equity includes the result before the year is closed', f['7302'] === '4500', f['7302']);
  ok('the company details are not asked for again', await (async () => { await open(); await link.click(); await page.locator('#ink2-loss').waitFor({ timeout: 5000 }); return !(await page.locator('#ink2-contact_postnr').count()); })());

  // A shareholder's loan goes in row 4.20 too, less what is owed to companies.
  await lock(false); await call('coa.upsert', { account: { account_code: '2393', account_name: 'Lån från aktieägare', account_type: 'Liability' } });
  await post('2393', 50000.69); await lock(true); await open(); await link.click(); await page.locator('#adj-8026').waitFor({ timeout: 5000 });
  const loan = (await page.locator('label', { has: page.locator('#adj-8026') }).innerText()).replace(/\s/g, ' ');
  ok('row 4.20 comes from the accounts, and says whose loans', /4\.20 Loans from shareholders/.test(loan) && /50 001 comes from the accounts/.test(loan) && /private persons/.test(loan) && await page.locator('#adj-8026').isVisible(), loan);
  await page.locator('#adj-8026').fill('-50 002'); await save();
  ok('it can’t be negative', await page.getByText('Row 4.20 can’t be negative').isVisible());
  await page.locator('#adj-8026').fill('-10 000'); await page.locator('summary').click();
  const rows = await page.locator('#ink2-form details label').evaluateAll((l) => l.map((x) => x.innerText.trim().split(/\s/)[0]));
  const nr = (r) => { const [, part, n, c] = r.match(/^(\d)\.(\d+)(\w?)/); return Number(part) * 10000 + Number(n) * 100 + (c ? c.charCodeAt(0) - 96 : 0); };
  ok('the rows are in the form’s order', rows.length > 20 && rows.every((r, i) => !i || nr(r) >= nr(rows[i - 1])), rows.join(' '));
  for (const [c, v] of [['8023', '300'], ['8028', '400']]) await page.locator(`#adj-${c}`).fill(v);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  const info = fs.readFileSync(await (await get()).path(), 'utf8');
  ok('rows 4.19, 4.20 and 4.22 are in the file, and the tax is the same', ['8023 300', '8026 40001', '8028 400', '7770 800', '7354 50001'].every((x) => info.includes(`#UPPGIFT ${x}\n`)), info.slice(-700));

  // The next year starts from this year's deficit; another saved answer stays, with a note.
  const next = (tax_attrs) => call('period.upsert', { period: { period_id: `FY${Y + 1}`, start_date: `${Y + 1}-01-01`, end_date: `${Y + 1}-12-31`, locked: true, ...(tax_attrs ? { tax_attrs } : {}) } });
  const dialog = async (y) => { await open(); await page.evaluate((h) => { openInk2(h); }, `/api/INK/sru/ink2?period=FY${y}`); await page.locator('#ink2-loss').waitFor({ timeout: 5000 }); };
  await next(); await dialog(Y + 1);
  ok('last year’s deficit is filled in', await page.locator('#ink2-loss').inputValue() === '800' && await page.getByText(`Worked out from FY${Y}:`).isVisible());
  await next({ loss_cf: 750 }); await dialog(Y + 1);
  ok('a different saved answer stays, with a note', await page.locator('#ink2-loss').inputValue() === '750' && await page.getByText(`FY${Y} gives 800`).isVisible());

  // An account with no field stops the file before anything is asked.
  await lock(false); await post('1400', 100); await lock(true);
  await open(); await link.click();
  ok('an account with no field is named at once', await shown('accounts that have no field in the tax return yet: 1400') && !(await page.locator('#ink2-loss').count()));

  // A fiscal year that is not the calendar year: from Reminders to the file.
  const other = (action, body) => call(action, body, 'AUG');
  await other('setup.add_company', { firstPeriod: true, company: { company_id: 'AUG', company_name: 'AUG AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2024-09-01', fy_end: '2025-08-31' } });
  for (const [key, value] of [['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await other('company.attr.save', { key, value });
  await other('journal.post', { lines: [{ date: '2025-02-02', account_code: '1930', debit: 500, credit: 0 }, { date: '2025-02-02', account_code: '2081', debit: 0, credit: 500 }] });
  const [aug] = await other('period.list'); await other('period.upsert', { period: { period_id: aug.period_id, start_date: '2024-09-01', end_date: '2025-08-31', locked: true } });
  await page.goto(srv.baseUrl + '/AUG/calendar'); await page.locator('.tab[data-tab="reminders"]').click(); await page.locator('#reminders-body a[href*="sru/ink2"]').first().click();
  await page.locator('#ink2-loss').waitFor({ timeout: 8000 }); await page.locator('#ink2-loss').fill('300');
  const augText = fs.readFileSync(await (await get()).path(), 'utf8');
  ok('a year ending in August: the right form, and the answer is kept', /#BLANKETT INK2-2025P3/.test(augText) && (await other('period.list'))[0].tax_attrs.loss_cf === 300, augText.slice(0, 80));
} finally { await browser.close(); await srv.cleanup(); }
process.exit(fail ? 1 : 0);
