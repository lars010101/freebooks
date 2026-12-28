// tests/untrusted-pages-ux.mjs — names and texts in the books, and whatever a
// link carries, are shown as text on every page, never run as HTML. An
// account, period or company name (from an imported SIE file, say) can hold
// anything, and so can a link somebody sends. The server puts its script nonce
// on every <script> in a page, so one that got in would run. Each report is
// opened on its own (the PDF view) and inside the app, then the other pages.
//   Run: node tests/untrusted-pages-ux.mjs   (skips without Chromium)
import { startServer } from './lib/test-server.mjs';

const CO = 'untrustedrep';
// Breaks out of a <script> block, out of an attribute, and into plain HTML.
const PAYLOAD = '</script><script>window.__xss=1</script>"><img src=x onerror="window.__xss=2">';
const MARK = '<img src=x';   // what a reader must see as text
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail ? `— ${detail}` : ''); } };

async function run(chromium, { baseUrl: BASE, adminToken }) {
  const act = async (action, body = {}) => {
    const r = await fetch(`${BASE}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) });
    const j = await r.json();
    if (j.error) throw new Error(`${action}: ${JSON.stringify(j.error)}`);
    return j.data;
  };
  const sql = async (q) => {
    const r = await fetch(`${BASE}/api/admin/query`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ sql: q }) });
    if (!r.ok) throw new Error('admin query ' + r.status + ' ' + await r.text());
  };
  const y = new Date().getFullYear(), d = `${y}-06-15`, start = `${y}-01-01`, end = `${y}-12-31`;
  await act('setup.add_company', { companyId: undefined, firstPeriod: true, company: { company_id: CO, company_name: 'Rep ' + PAYLOAD, jurisdiction: 'SE', currency: 'SEK',
    vat_registered: false, fy_start: start, fy_end: end } });
  await act('posting_rules.attr.save', { key: 'centers_enabled', value: true });
  await act('center.upsert', { center: { center_id: 'PC', center_type: 'Profit', name: 'Center ' + PAYLOAD } });
  const post = (debit, credit, amount) => act('journal.post', { source: 'manual', lines: [
    { account_code: debit, debit: amount, credit: 0, date: d, description: 'Line ' + PAYLOAD },
    { account_code: credit, debit: 0, credit: amount, date: d, description: 'Line ' + PAYLOAD, ...(credit === '3010' ? { profit_center: 'PC' } : {}) }] });
  await post('1930', '3010', 1000); await post('6110', '1930', 200); await post('1930', '2081', 500);
  await act('bill.create', { bill: { partner_name: 'Vendor ' + PAYLOAD, vendor_ref: 'R ' + PAYLOAD, date: d, due_date: d, currency: 'SEK', ap_account: '2440',
    lines: [{ expense_account: '6110', amount: 100, description: 'Bill ' + PAYLOAD }] } });
  const q = PAYLOAD.replace(/'/g, "''");
  await sql(`UPDATE accounts SET account_name = 'Acct ${q}' WHERE company_id = '${CO}'`);
  await sql(`UPDATE accounts SET account_subtype = 'Sub ${q}' WHERE company_id = '${CO}' AND account_code IN ('6110', '3010', '2440')`);
  await sql(`UPDATE periods SET period_name = 'Period ${q}' WHERE company_id = '${CO}'`);

  await sql(`UPDATE settings SET value = 'true' WHERE company_id = '${CO}' AND key = 'invoicing_enabled'`);
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  // One tab: open, wait for the report, then look at what the page became.
  const check = async (label, url, ready, before, anyText) => {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      if (before) await page.addInitScript(before);
      await page.goto(BASE + url, { waitUntil: 'networkidle' });
      if (ready) await page.waitForSelector(ready, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      const got = await page.evaluate(() => ({ ran: window.__xss, img: document.querySelectorAll('img[src="x"]').length, text: document.body.innerText + ' ' + document.body.textContent }));
      ok(label, got.ran === undefined && !got.img && !errors.length && (anyText || got.text.includes(MARK)),
        JSON.stringify({ ran: got.ran, elements: got.img, errors, shown: got.text.includes(MARK) }));
    } finally { await page.close(); }
  };
  const rep = (type, more = '') => `/api/${CO}/report?type=${type}&start=${start}&end=${end}${more}`;
  const jobs = [];
  for (const t of ['pl', 'pl-centers', 'bs', 'cf', 'sce', 'tb', 'gl', 'journal', 'voucher-register', 'integrity', 'ap-aging', 'ap-control', 'ar-aging', 'ar-control']) jobs.push([`${t}, on its own`, rep(t)]);
  for (const t of ['pl', 'bs', 'cf']) for (const s of ['mom', 'yoy', 'fy']) jobs.push([`${t}, compared by ${s}`, rep(t, `&step=${s}`)]);
  jobs.push(['pl with every account', rep('pl', '&all=1')], ['bs with every account', rep('bs', '&all=1')]);
  for (const t of ['pl', 'pl-centers', 'bs', 'cf', 'sce']) jobs.push([`${t}, in Statements`, `/${CO}/statements?t=${t}`, '#report-body table']);
  for (const t of ['voucher-register', 'journal', 'tb', 'gl']) jobs.push([`${t}, in Journal`, `/${CO}/journal?t=${t}`, '#report-body tbody tr']);
  jobs.push(['integrity, in Accounting', `/${CO}/accounting?tab=integrity`, '#integrity-body table']);
  for (const t of ['aging', 'control']) for (const at of ['payables', 'receivables']) jobs.push([`${t}, in ${at}`, `/${CO}/${at}?tab=${t}`, '.rpt-embed table']);
  // A date in the address is text too.
  jobs.push(['the ledger for a center', rep('gl', '&center=profit:PC')], ['a center in the address', rep('gl', '&center=profit:' + encodeURIComponent(PAYLOAD))]);
  jobs.push(['a date in the address', `/api/${CO}/report?type=ap-aging&end=${encodeURIComponent('2026-06-30' + PAYLOAD)}`]);
  for (const u of ['', '/payables', '/payables?tab=partners', '/receivables', '/receivables?tab=customers', '/invoice/new', '/settings?tab=invoicing', '/partner/new?role=customer', '/accounting', '/accounting?tab=centers', '/settings', '/bank', '/start', '/start?how=balances', '/calendar', '/documents', '/chat', '/exchange-rates', '/journal/voucher', '/bill/new', '/payment/new', '/partner/new']) jobs.push([`page ${u || '/ (Inbox)'}`, `/${CO}${u}`, null, null, true]);
  // Links somebody could send.
  const x = encodeURIComponent(PAYLOAD);
  for (const u of ['/payment/new?billId=X', '/bill/X', '/bill/new?credits=X', '/bill/new?id=X', '/partner/X', '/partner/new?name=X', '/partner/new?type=X&from=X&return=X', '/journal/voucher?batch=X&from=X&rpt_start=X',
    '/statements?t=X', '/journal?t=gl&account=X', '/journal?t=gl&center=profit:X', '/accounting?tab=X&filter=X', '/payables?tab=X&billIds=X&partner=X', '/receivables?filter=X', '/receivables?tab=X', '/invoice/X', '/invoice/new?partner=X', '/bank?tab=X&billIds=X&account=X', '/settings?tab=X', '/documents?q=X', '/calendar?tab=X', '/start?how=X']) jobs.push([`link ${u}`, `/${CO}${u.replace(/X/g, x)}`, null, null, true]);
  for (const u of ['', '/statements', '/settings', '/bank', '/payables', '/journal/voucher', '/exchange-rates', '/accounting']) jobs.push([`a made-up company${u}`, `/${x}${u}`, null, null, true]);
  jobs.push(['a made-up company, report', `/api/${x}/report?type=pl&start=${start}&end=${end}`, null, null, true]);
  const work = jobs.slice();
  await Promise.all([1, 2, 3, 4, 5, 6].map(async () => { while (work.length) await check(...work.shift()); }));

  const bad = await fetch(`${BASE}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'setup.add_company', company: { company_id: 'a<b', company_name: 'x', jurisdiction: 'SE', currency: 'SEK', fy_start: start, fy_end: end } }) });
  ok('a company ID with such characters is refused', bad.status === 400, String(bad.status));

  // The CSV keeps the name as it is in the books.
  const csv = await (await fetch(BASE + rep('pl', '&format=csv'))).text();
  ok('the CSV keeps the plain name', csv.includes('Acct </script>') && !csv.includes('&lt;'), csv.slice(0, 300));
  await browser.close();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail) process.exitCode = 1;
}

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { console.log('=== Untrusted text on pages — SKIP ==='); process.exit(0); }
const srv = await startServer();
try { await run(chromium, srv); } catch (e) {
  const msg = String((e && e.message) || e);
  if (msg.includes("Executable doesn't exist") || msg.includes('browserType.launch')) console.log('=== Untrusted text on pages — SKIP ===');
  else { console.error(e); process.exitCode = 1; }
} finally { await srv.cleanup(); process.exit(process.exitCode || 0); }
