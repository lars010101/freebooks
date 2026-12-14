// tests/untrusted-text-ux.mjs — text the AI read from a document is shown as
// text, never run as HTML (#344). A bill or statement can carry anything; the
// agent's proposals (description, partner name, reference) reach the Inbox
// and Payables, so a payload there must stay inert.
//   Run: node tests/untrusted-text-ux.mjs   (skips without Chromium)
import { startServer } from './lib/test-server.mjs';

const CO = 'untrusted';
const AGENT = 'agent@untrusted';
const PAYLOAD = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
let BASE = '', ADMIN = '';
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail ? `— ${detail}` : ''); } };

async function act(action, body = {}) {
  const r = await fetch(`${BASE}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companyId: CO, action, ...body }) });
  const j = await r.json();
  if (j.error) throw new Error(`${action}: ${JSON.stringify(j.error)}`);
  return j.data;
}
async function sql(q) {
  const r = await fetch(`${BASE}/api/admin/query`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ sql: q }) });
  if (!r.ok) throw new Error('admin query ' + r.status + ' ' + await r.text());
}

async function run(chromium) {
  const y = new Date().getFullYear();
  await act('setup.add_company', { companyId: undefined, company: { company_id: CO, company_name: 'Untrusted AB', jurisdiction: 'SE', currency: 'SEK',
    vat_registered: false, fy_start: `${y}-01-01`, fy_end: `${y}-12-31` } });
  await sql(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${AGENT}', '${CO}', 'agent', now(), 'test')`);
  await act('period.upsert', { period: { period_id: `${y}-06`, start_date: `${y}-06-01`, end_date: `${y}-06-30` } });
  const d = `${y}-06-15`;
  await act('journal.propose', { userEmail: AGENT, description: PAYLOAD, reference: PAYLOAD,
    lines: [{ date: d, account_code: '6110', debit: 100, credit: 0, description: PAYLOAD }, { date: d, account_code: '1930', debit: 0, credit: 100, description: PAYLOAD }],
    _match_meta: { flags: ['total_mismatch'] } });
  await act('bill.create', { userEmail: AGENT, bill: { partner_name: PAYLOAD, vendor_ref: 'U1', date: d, due_date: d, currency: 'SEK', description: PAYLOAD,
    ap_account: '2440', lines: [{ expense_account: '6110', amount: 100, description: PAYLOAD }] } });

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const path of [`/${CO}`, `/${CO}/payables`]) {
    await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const text = await page.locator('body').innerText();
    ok(`${path}: the payload shows as text`, text.includes('<img src=x'), text.slice(0, 200));
    ok(`${path}: no element was made from it`, (await page.locator('img[src="x"]').count()) === 0);
    ok(`${path}: none of it ran`, (await page.evaluate(() => window.__xss)) === undefined);
  }
  // Unfold the journal proposal: its lines carry the payload too.
  await page.goto(`${BASE}/${CO}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const row = page.locator('#txn-tbody tr').first();
  await row.locator('td').first().click();
  await page.keyboard.press(' ');
  await page.waitForTimeout(400);
  ok('unfolded lines: no element, nothing ran', (await page.locator('img[src="x"]').count()) === 0 && (await page.evaluate(() => window.__xss)) === undefined);
  ok('the total-mismatch warning shows', /don’t add up to the total printed/.test(await page.locator('#tab-transactions').innerHTML()));
  ok('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail) { console.log('UNTRUSTED TEXT UX REGRESSION: FAIL'); process.exitCode = 1; } else console.log('UNTRUSTED TEXT UX REGRESSION: PASS');
}

(async () => {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); }
  catch { console.log('=== Untrusted text UX regression — SKIP ==='); process.exit(0); }
  const srv = await startServer();
  BASE = srv.baseUrl; ADMIN = srv.adminToken;
  try {
    console.log('=== Untrusted text UX regression ===');
    await run(chromium);
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg.includes('Executable doesn\'t exist') || msg.includes('browserType.launch')) console.log('=== Untrusted text UX regression — SKIP ===');
    else { console.error('Untrusted text UX test error:', e); process.exitCode = 1; }
  } finally {
    await srv.cleanup();
    process.exit(process.exitCode || 0);
  }
})();
