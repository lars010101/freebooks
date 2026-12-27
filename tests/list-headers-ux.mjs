/** Column headings: filter and sort on every Journal tab, ≡ beside its heading on
 *  every list, no empty cell at the end of the rows, and the Trial Balance's total. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'HEADS';
const s = await session(browser, srv, CO);
await s.act('setup.add_company', { company: { company_id: CO, company_name: 'H', jurisdiction: 'SE', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } });
await s.act('period.upsert', { period: { period_id: 'FY2026', start_date: '2026-01-01', end_date: '2026-12-31' } });
await s.act('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
await s.act('partner.upsert', { partner: { name: 'Hyra AB', is_vendor: true, is_customer: true } });
const misc = (await s.act('journals.list')).find((j) => j.code === 'MISC').journal_id;
const post = (amount, acct) => s.act('journal.post', { journalId: misc, lines: [{ date: '2026-03-10', account_code: '1930', debit: amount, credit: 0, description: 'In' }, { date: '2026-03-10', account_code: acct, debit: 0, credit: amount, description: 'In' }] });
await post(25000, '2081'); await post(1234567.5, '2081');
await s.act('bill.create', { bill: { partner_name: 'Hyra AB', vendor_ref: 'R-1', date: '2026-03-11', due_date: '2026-04-11', ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', amount: 1000, expense_account: '5010' }] } });
const p = await s.open(), range = 'start=2026-01-01&end=2026-12-31';
const plain = (x) => x.replace(/[\s\u00a0\u202f]+/g, ' ').trim();

// For each visible list heading: its button, how far from the text, whether it sorts.
const heads = () => p.evaluate(() => [...document.querySelectorAll('table')].filter((t) => t.offsetParent && t.querySelector('.fb-th-filterable')).flatMap((t) => {
  const row = t.querySelector('tbody tr[data-key]');
  return [...t.querySelectorAll('thead th')].filter((h) => h.offsetParent && getComputedStyle(h).visibility === 'visible').map((h) => {
    const b = h.querySelector('.fb-filter-btn'), r = document.createRange();
    const text = document.createTreeWalker(h, NodeFilter.SHOW_TEXT, (n) => (n.data.trim() && !n.parentElement.closest('.fb-filter-btn') ? 1 : 2)).nextNode();
    if (text) r.selectNodeContents(text);
    const lab = h.querySelector('.fb-th-label'), end = Math.min(r.getBoundingClientRect().right, lab ? lab.getBoundingClientRect().right : 1e9), B = b && b.getBoundingClientRect(), H = h.getBoundingClientRect();
    
    // A name cut short with … is only for tables whose columns have a set width.
    const cut = !!lab && lab.scrollWidth > lab.clientWidth && getComputedStyle(t).tableLayout !== 'fixed';
    return { cut, name: text ? text.data.trim() : '', gap: b ? Math.round(B.left - end) : null, inside: !b || B.right <= H.right + 1, sort: h.classList.contains('fb-th-sortable'),
      extra: row ? row.cells.length - t.querySelectorAll('thead th').length : 0 };
  });
}));
// The same clear gap in every column, amounts too (a cut heading ends a little earlier).
const beside = (l) => l.filter((h) => h.gap != null).every((h) => h.gap >= 3 && h.gap <= 12 && h.inside && !h.cut);

const tab = { 'voucher-register': [6, 6], journal: [8, 8], tb: [7, 7], gl: [6, 2] };
for (const w of [1500, 1000, 900]) {
  await p.setViewportSize({ width: w, height: 800 });
  for (const [t, [filters, sorts]] of Object.entries(tab)) {
    await p.go(`/journal?t=${t}&${range}`); await p.waitForSelector('#report-body tr[data-key]');
    const h = await heads();
    ok(`Journal, ${t} at ${w}px: ${filters} filters, ${sorts} sorted columns, each ≡ beside its heading`, h.filter((x) => x.gap != null).length === filters && h.filter((x) => x.sort).length === sorts && beside(h), h);
    ok(`Journal, ${t} at ${w}px: as many cells as headings`, h.every((x) => x.extra === 0), h[0].extra);
    if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}${t}-${w}.png`, clip: { x: 0, y: 140, width: w, height: 260 } });
  }
  for (const u of ['/payables?tab=bills', '/payables?tab=partners', '/payables?tab=aging', '/receivables?tab=invoices', '/receivables?tab=customers', '/bank', '/accounting', '/accounting?tab=journals']) {
    await p.go(u + (u.includes('?') ? '&' : '?') + 'dateFrom=2026-01-01&dateTo=2026-12-31'); await p.waitForFunction(() => [...document.querySelectorAll('.fb-filter-btn')].some((b) => b.offsetParent)); await p.settled();
    const h = await heads(); ok(`${u} at ${w}px: each ≡ beside its heading`, h.length > 0 && beside(h) && (!u.includes('aging') || h[0].extra === 0), h.filter((x) => x.gap != null && (x.cut || x.gap < 3 || x.gap > 12 || !x.inside)));
    if (u.includes('bills')) { // set widths: the amount headings must fit
      const out = await p.$$eval('#bills-table th[data-col="amount"], #bills-table th[data-col="outstanding"]', (l) => l.filter((t) => t.querySelector('.th-label').getBoundingClientRect().left < t.getBoundingClientRect().left).map((t) => t.innerText));
      ok(`Bills at ${w}px: Amount and Balance fit`, !out.length, out);
    }
    if (u.includes('aging')) { await p.locator('#ap-body .fb-fold').first().click(); await p.waitForTimeout(200);
      const right = await p.$$eval('#ap-body tr', (l) => l.slice(0, 2).map((r) => { const c = r.cells[6], x = document.createRange(); x.selectNodeContents(c); return Math.round(x.getBoundingClientRect().right); }));
      ok(`Aging at ${w}px: a bill's amounts under the supplier's`, right[0] === right[1], right); }
    if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}${u.replace(/\W/g, '_')}-${w}.png`, clip: { x: 0, y: 140, width: w, height: 260 } });
  }
}

// ── Trial Balance ──
await p.setViewportSize({ width: 1500, height: 800 });
await p.go(`/journal?t=tb&${range}`); await p.waitForSelector('#tb-body tr[data-key]');
const codes = () => p.$$eval('#tb-body tr[data-key]', (l) => l.map((r) => r.cells[1].innerText.trim()));
const total = async () => plain(await p.locator('tfoot tr.total').innerText());
const th = (f) => p.locator(`#report-body th[data-field="${f}"]`);
const all = await codes(), sum = await total();
ok('Trial Balance: every account, and the total', all.join() === '1930,2081,5010,2440' && /1 260 567,50 1 260 567,50 0,00$/.test(sum), [all, sum]);
await th('debit').click(); await th('debit').click();
ok('amounts in the company’s format', plain(await p.locator('#tb-body tr').first().innerText()).endsWith('1 259 567,50 1 259 567,50'), await p.locator('#tb-body tr').first().innerText());
ok('sorted by debit, largest first; the total stays last', (await codes())[0] === '1930' && (await codes())[1] === '5010' && (await p.locator('#report-body table tr').last().innerText()).includes('TOTAL'), await codes());
await th('account_code').locator('.fb-filter-btn').click(); await p.locator('.fb-col-filter-dd input').fill('50'); await p.keyboard.press('Enter');
ok('filtered on the code; the total still counts every account', (await codes()).join() === '5010' && (await total()) === sum, [await codes(), await total()]);
const csv = await p.evaluate(() => window.__fbDownloadCsv().csv);
ok('the CSV has every account and the total, no ≡', all.every((c) => csv.includes(`"${c}"`)) && /TOTAL/.test(csv) && !/[≡]/.test(csv), csv);
await p.keyboard.press('Escape'); await p.keyboard.press('Enter');
await p.waitForURL(/t=gl&account=5010/, { timeout: 5000 }).catch(() => {});
ok('Enter opens the account in the General Ledger', /t=gl&account=5010/.test(p.url()), p.url());
await p.goto(`${srv.baseUrl}/api/${CO}/report?type=tb&${range}`, { waitUntil: 'networkidle' });
ok('the page for PDF is complete and plain', (await p.locator('#tb-body tr').count()) === 4 && !(await p.locator('.fb-filter-btn').count()));
ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
