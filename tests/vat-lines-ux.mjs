/** VAT on the voucher page: a line on a VAT account, the code that must be chosen,
 *  the question before a cost goes against 1650, and the VAT dialog's comparison. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), Y = new Date().getUTCFullYear() - 1, D = (md) => `${Y}-${md}`;
const s = await session(browser, srv, 'VLUX');
await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'VLUX', company_name: 'Exempel AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: D('01-01'), fy_end: D('12-31') } });
const p = await s.open(), shot = async (n) => { if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/vl-${n}.png` }); };
const plain = (t) => t.replace(/[\s\u00a0\u202f]+/g, ' ').trim(), modal = p.locator('.fb-modal');
const fill = async (rows) => {
  await p.go('/journal/voucher'); await p.waitForSelector('.debit-input'); await p.settled(); await p.fill('#entry-date', D('08-31'));
  while (await p.locator('.debit-input').count() < rows.length) await p.click('#btn-add-line');
  for (const [i, [account, dr, cr, code]] of rows.entries()) {
    await p.locator('.acct-input').nth(i).fill(account); await p.keyboard.press('Escape');
    if (dr) await p.locator('.debit-input').nth(i).fill(dr); if (cr) await p.locator('.credit-input').nth(i).fill(cr);
    if (code) await p.locator('.tax-select').nth(i).selectOption(code);
  }
  await p.locator('.credit-input').nth(1).press('Tab');
};
const vouchers = async () => Number((await s.sql(`SELECT COUNT(DISTINCT batch_id) AS n FROM journal_entries WHERE company_id = 'VLUX'`))[0].n);

await fill([['6540', '77.60', ''], ['1650', '', '77.60']]); await p.click('#btn-post'); await modal.waitFor(); await shot('ask');
ok('a cost against 1650: asked before it is posted', /1650 won’t reach the VAT return.*use 2641/.test(plain(await modal.innerText())) && await vouchers() === 0, await modal.innerText());
await p.keyboard.press('Enter'); await modal.waitFor({ state: 'hidden' });
ok('back to the voucher as it was', await p.locator('.acct-input').nth(1).inputValue().then((v) => /1650/.test(v)) && !await p.locator('#btn-post').isDisabled());
await p.click('#btn-post'); await modal.waitFor(); await modal.locator('button', { hasText: 'Post anyway' }).click();
await p.locator('body', { hasText: 'Posted ✓' }).waitFor(); same('Post anyway posts it', [await vouchers()], [1]);

await fill([['1930', '1250', ''], ['3040', '', '1000'], ['2611', '', '250']]); await p.click('#btn-post');
await p.locator('.tax-select.req').waitFor(); const at = await p.evaluate(() => [...document.querySelectorAll('.tax-select')].findIndex((e) => e.classList.contains('fb-form-cursor'))), said = plain(await p.locator('body').innerText()); await shot('choose');
ok('2611 needs a code: said, and its list is marked and has the cursor', /choose a VAT code for account 2611/.test(said) && at === 2, [at, said.slice(-300)]);
await p.locator('.tax-select').nth(2).selectOption('SE25'); await p.locator('.credit-input').nth(2).press('Tab');
ok('a code on the VAT line adds no VAT to it', !await p.locator('#btn-post').isDisabled());
await p.click('#btn-post'); await p.waitForFunction(() => document.body.innerText.includes('Posted ✓')); same('and it is posted', [await vouchers()], [2]);

await p.go('/calendar'); await p.locator('.tab[data-tab="reminders"]').click(); await p.locator('#reminders-body a[href*="/vat/file"]').first().click();
await p.waitForSelector('#vat-compare'); await shot('compare'); const c = plain(await p.innerText('#vat-compare'));
ok('the VAT dialog: return, books, the difference and the voucher', /250,00 to pay/.test(c) && /327,60 to pay/.test(c) && /Difference 77,60/.test(c) && /MISC 00001: 77,60/.test(c), c);
same('no page errors', s.errors || [], []);
await browser.close(); await srv.cleanup(); done();
