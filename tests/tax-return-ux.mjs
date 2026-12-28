/** The tax return to read through: the same amounts as the file, every row
 *  named, last year beside it, the rounding said, and reached by keyboard. */
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, same, done } from './lib/roundtrip.mjs';

const pack = JSON.parse(readFileSync(new URL('../db/jurisdictions/SE/filings/ink2.json', import.meta.url)));
same('every row in the file has a name', Object.values(pack.order).flat().filter((c) => !((pack.fields[c].label || {}).sv || pack.review.names[c])), []);

const srv = await startServer(), browser = await chromium.launch(), s = await session(browser, srv, 'TRX');
try {
  await s.act('setup.add_company', { firstPeriod: true, company: { company_id: 'TRX', company_name: 'Exempel & Co AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: '2024-01-01', fy_end: '2024-12-31' } });
  for (const [key, value] of [['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await s.act('company.attr.save', { key, value });
  await s.act('period.upsert', { period: { period_id: 'FY2025', start_date: '2025-01-01', end_date: '2025-12-31' } });
  await s.act('coa.upsert', { account: { account_code: '2393', account_name: 'Lån från aktieägare', account_type: 'Liability' } });
  const post = (date, account_code, amount) => s.act('journal.post', { lines: [{ date, account_code: '1930', debit: amount, credit: 0 }, { date, account_code, debit: 0, credit: amount }] });
  for (const [d, a, v] of [['2024-02-02', '2081', 25000], ['2024-03-03', '3040', 1000], ['2024-03-04', '4010', -1500], ['2025-02-02', '2393', 5000], ['2025-03-03', '3040', 1000.5], ['2025-03-04', '4010', -500.4], ['2025-03-05', '6540', -100.4]]) await post(d, a, v);
  const p = await s.open(), at = (sel) => p.locator('#tr-sheet').locator(sel);
  const reminders = async () => { await p.go('/calendar?tab=reminders'); await p.locator('#reminders-body a[href*="tax-return"]').first().waitFor(); };
  await reminders(); await p.locator('#reminders-body a[href*="tax-return?period=FY2025"]').click(); await at('h1').waitFor();
  ok('opens before the year is locked, and says so', /Lock FY2025/.test(await at('.warn').innerText()));

  const lock = async (y, tax_attrs) => s.act('period.upsert', { period: { period_id: `FY${y}`, start_date: `${y}-01-01`, end_date: `${y}-12-31`, locked: true, tax_attrs } });
  await lock(2024, { loss_cf: 0 }); await lock(2025);
  await p.go('/tax-return?period=FY2025'); ok('says that the purchases must be chosen', /goods for resale or raw materials/.test(await at('.warn').innerText()));
  await lock(2025, { ink2: { purchases: 'materials' } }); await p.go('/tax-return?period=FY2025'); await at('h1').waitFor();
  same('no message when the file can be made', [await at('.warn').count()], [0]);
  const read = (col) => at('tr[data-code]').evaluateAll((l, n) => Object.fromEntries(l.map((r) => [r.dataset.code, r.children[n].textContent.replace(/\u00a0/g, '').replace('−', '-')]).filter(([, v]) => v !== '')), col);
  const file = async (y) => { const f = await (await fetch(`${srv.baseUrl}/api/TRX/sru/ink2?period=FY${y}`)).text(); return Object.fromEntries([...f.matchAll(/^#UPPGIFT (\d+) (.*)$/gm)].map((m) => [m[1], m[2]]).filter(([c]) => !['7011', '7012'].includes(c))); };
  const now = await read(3), want = await file(2025);
  same('every amount is the file’s, and there are no others', now, want); same('and the other way round', want, now);
  ok('with the loan, the older loss and the purchases on it', now[8026] === '5000' && now[7763] === '500' && now[7511] === '500' && now[7770] === '100', now);
  const last = await read(4); ok('last year beside it, with this year’s answer on the purchases', last[7511] === '1500' && last[7550] === '500' && !last[7512], last);
  const sums = (await at('.sums').innerText()).replace(/\u00a0/g, ' ');
  ok('the rounded rows that miss the result by 1 are pointed out', /Income less costs\s+1 from 400: each row is rounded/.test(sums.replace(/\n/g, ' ')) && now[7450] === '400', sums);
  ok('assets, and equity and liabilities, are the same, and nothing is said about them', /Assets\s+29 900\s+24 500\s+Equity and liabilities\s+29 900\s+24 500/.test(sums), sums);
  ok('empty rows are hidden until asked for', !await at('tr[data-code="7201"]').isVisible() && await at('tr[data-code="7354"]').isVisible());
  if (process.env.SHOT_DIR) { await p.screenshot({ path: `${process.env.SHOT_DIR}/tr-page.png`, fullPage: true }); await p.pdf({ path: `${process.env.SHOT_DIR}/tr.pdf`, preferCSSPageSize: true }); }
  await p.keyboard.press('a'); ok('a shows them', await at('tr[data-code="7201"]').isVisible());
  await p.keyboard.press('Escape'); await p.waitForURL(/calendar\?tab=reminders/); await p.locator('#reminders-body a[href*="tax-return"]').first().waitFor();
  ok('Esc goes back to Reminders', await p.locator('#tab-reminders').isVisible());
  await p.go('/tax-return?period=FY2030'); ok('a year that isn’t there is said in words', /FY2030/.test(await p.locator('[role=alert]').innerText()));
  same('no page errors', s.errors, []);
} finally { await browser.close(); await srv.cleanup(); }
done();
