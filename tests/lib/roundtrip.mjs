/**
 * Save-and-reopen checks: what a person enters on a page is what is saved.
 *
 * For each form or list a test gives every field two values. The helpers here
 *   1. fail on an editable field the test has no value for, so a new field
 *      can't be added without a check;
 *   2. fill in everything, save, load the page again and compare;
 *   3. change one field at a time (and clear the optional ones) and compare
 *      again — and compare the database row, so that saving one field can't
 *      change another, also one the page doesn't show.
 */
let pass = 0, fail = 0;
export const failures = [];
export const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓', name); return true; }
  fail++; failures.push(name);
  console.log('  ✗ FAIL:', name, detail !== undefined ? `— ${JSON.stringify(detail)}` : '');
  return false;
};
export const same = (name, got, want) => {
  const diff = {};
  for (const k of new Set([...Object.keys(want), ...Object.keys(got)])) {
    if (k in want && JSON.stringify(got[k]) !== JSON.stringify(want[k])) diff[k] = { entered: want[k], reopened: got[k] };
  }
  return ok(name, !Object.keys(diff).length, diff);
};
export const done = () => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };

/** Actions, SQL and pages for one company on a test server. */
export async function session(browser, srv, co) {
  const act = async (action, body = {}) => {
    const r = await fetch(`${srv.baseUrl}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: co, action, ...body }) });
    const j = await r.json();
    if (j.ok === false) throw new Error(`${action}: ${JSON.stringify(j.error)}`);
    return j.data !== undefined ? j.data : j;
  };
  const sql = async (q) => {
    const r = await fetch(`${srv.baseUrl}/api/admin/query`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv.adminToken}` }, body: JSON.stringify({ sql: q }) });
    const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j.rows || [];
  };
  const errors = [];
  const open = async () => {
    const p = await (await browser.newContext({ viewport: { width: 1500, height: 950 } })).newPage();
    p.setDefaultTimeout(7000);
    p.on('pageerror', (e) => errors.push(e.message + ' ' + ((e.stack || '').match(/http[^)\s]*/) || [''])[0]));
    p.on('dialog', (d) => d.accept());
    // Esc in a real browser also stops a page that is loading or changing,
    // unless the page took the key: going back was cancelled that way
    // (2026-12-27). Not so in the browser tests run in, so it is done here.
    await p.addInitScript(() => {
      let leaving = false;
      window.addEventListener('beforeunload', () => { leaving = true; });
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) setTimeout(() => { if (leaving || document.readyState !== 'complete') window.stop(); leaving = false; }, 0);
      });
    });
    // SLOW_SAVES=1200: answers from the server take that much longer, to find
    // checks that read before a save is done (a slower computer does the same).
    const slow = Number(process.env.SLOW_SAVES) || 0;
    if (slow) await p.route('**/api/action', async (r) => { await new Promise((z) => setTimeout(z, slow)); await r.continue().catch(() => {}); });
    // Until the page has had nothing to wait for from the server for a moment.
    const open = new Set(); let last = Date.now();
    p.on('request', (r) => { if (r.url().includes('/api/')) { open.add(r); last = Date.now(); } });
    for (const e of ['requestfinished', 'requestfailed']) p.on(e, (r) => { if (open.delete(r)) last = Date.now(); });
    p.on('framenavigated', (f) => { if (f === p.mainFrame()) open.clear(); });   // what the old page asked for is gone
    p.settled = async () => { last = Date.now(); for (const end = Date.now() + 15000; Date.now() < end && (open.size || Date.now() - last < 300);) await p.waitForTimeout(50); };
    p.go = (u) => p.goto(`${srv.baseUrl}/${co}${u}`, { waitUntil: 'networkidle' });
    return p;
  };
  return { act, sql, open, errors, co };
}

// Bookkeeping columns that change on every save.
const NOISE = new Set(['created_at', 'updated_at', 'fetched_at', 'updated_by']);
export const changed = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])]
  .filter((k) => !NOISE.has(k) && JSON.stringify((a || {})[k] ?? null) !== JSON.stringify((b || {})[k] ?? null)).sort();

export const setControl = async (loc, v) => {
  const kind = await loc.evaluate((e) => (e.type === 'checkbox' ? 'checkbox' : e.tagName));
  if (kind === 'checkbox') await loc.setChecked(v);
  else if (kind === 'SELECT') await loc.selectOption(v);
  else await loc.fill(String(v));
};
export const readControl = (loc) => loc.evaluate((e) => (e.type === 'checkbox' ? e.checked : (e.type === 'number' || e.hasAttribute('data-amt')) && e.value !== '' ? String(Number(e.value)) : e.value));

// ── Editable lists (FB.list) ─────────────────────────────────────────────────
const EDITING = 'tr.row-editing';
const rowFields = (p) => p.locator(EDITING).evaluate((tr) => [...tr.querySelectorAll('[class*="fb-e-"]')]
  .filter((e) => !e.disabled).map((e) => [...e.classList].find((c) => c.startsWith('fb-e-')).slice(5)));
const cell = (p, f) => p.locator(`${EDITING} .fb-e-${f}`);

async function openRow(p, body, key, first) {
  const row = p.locator(`#${body} tr[data-key]`).filter({ hasText: key }).first();
  if (!(await row.count())) return false;
  // Keyboard, not a double click: its second click would land on the field.
  await row.locator(`td[data-field="${first}"]`).click();
  await p.waitForTimeout(80);
  if (!(await p.locator(EDITING).count())) await p.keyboard.press('Enter');
  await p.locator(EDITING).waitFor();
  return true;
}
export async function openListRow(p, body, key, first, load) {
  await load?.(); await p.locator(`#${body} tr[data-key]`).first().waitFor();
  if (!(await openRow(p, body, key, first))) throw new Error(`no row ${key} in ${body}`);
}
/** Leave the row by the keyboard and write it, as a person does. Returns the message shown. */
export async function writeRow(p) {
  for (let i = 0; i < 3 && (await p.locator(EDITING).count()); i++) { await p.keyboard.press('Escape'); await p.waitForTimeout(60); }
  const reply = p.waitForResponse((r) => r.url().includes('/api') && r.request().method() === 'POST' && /upsert|save|create|\.set"/.test(r.request().postData() || ''), { timeout: 20000 }).catch(() => null);
  await p.keyboard.press('w');
  const r = await reply;
  await p.waitForTimeout(120);
  if (!r) return { sent: false, error: 'nothing was sent' };
  const j = await r.json().catch(() => ({}));
  return { sent: true, error: j.ok === false || j.error ? JSON.stringify(j.error) : null };
}
// A choice kept in this browser: nothing goes to the server.
const writeLocal = async (p) => { await p.keyboard.press('Escape'); await p.waitForTimeout(60); await p.keyboard.press('w'); await p.settled(); return {}; };
const readRow = async (p) => { const o = {}; for (const f of await rowFields(p)) o[f] = await readControl(cell(p, f)); return o; };

/**
 * g: { name, url, body, first, find (text naming the row; find2 once edited),
 *      fields: { field: [first value, second value, ...more] }, row: sql for its
 *      database row, column: { field: 'db_column' | [..] } where they differ }
 */
export async function checkList(s, g) {
  const p = await s.open();
  const values = Object.fromEntries(Object.entries(g.fields).map(([f, v]) => [f, v[0]]));
  const load = async () => { await p.go(g.url); if (g.ready) { await g.ready(p); await p.settled(); } };
  try {
    await load();
    await p.locator('h1').first().click();
    await p.keyboard.press('n');
    await p.locator(EDITING).waitFor();
    // Order of the columns, since one choice can change what another offers.
    const shown = await rowFields(p);
    ok(`${g.name}: every field on a new row has a check`, shown.every((f) => f in g.fields), shown.filter((f) => !(f in g.fields)));
    for (const f of shown) if (values[f] !== undefined) await setControl(cell(p, f), values[f]);
    const w = await writeRow(p);
    ok(`${g.name}: a new row is saved`, w.sent && !w.error, w.error);
    ok(`${g.name}: in the table it belongs to`, (await s.sql(g.row)).length === 1);
    await load();
    if (!ok(`${g.name}: it is there after loading again`, await openRow(p, g.body, g.find, g.first))) return;
    const again = await readRow(p);
    const want = Object.fromEntries(Object.entries(values).filter(([f, v]) => f in again && v !== undefined));
    same(`${g.name}: every field comes back as entered`, again, want);
    await g.afterNew?.(p);
    const current = { ...again };
    let find = g.find;
    for (const [f, [, ...next]] of Object.entries(g.fields)) {
      if (!(f in again)) continue;
      for (const v of next) {
        if (!(await p.locator(EDITING).count())) { await load(); await openRow(p, g.body, find, g.first); }
        const before = (await s.sql(g.row))[0];
        await setControl(cell(p, f), v);
        const r = await writeRow(p);
        if (f === g.first && g.findBy !== 'id') find = String(v);
        await load();
        const what = `${g.name}: ${f} → ${v === '' ? '(cleared)' : v}`;
        if (r.error) { ok(what + ' is saved', false, r.error); if (f === g.first) find = String(current[f]); continue; }
        if (!(await openRow(p, g.body, find, g.first))) { ok(what + ' — the row is still there', false); return; }
        const now = await readRow(p);
        current[f] = v;
        const okNow = same(`${what} is saved, and nothing else on the row changes`, now, current);
        if (!okNow) Object.assign(current, now);
        const allowed = [].concat(g.column?.[f] || f);
        const extra = changed(before, (await s.sql(g.row))[0]).filter((c) => !allowed.includes(c));
        if (extra.length) ok(`${what} leaves the rest of the record alone`, false, extra);
      }
    }
  } catch (e) { ok(`${g.name}: ran to the end`, false, e.message.split('\n').slice(0, 3).join(' | ') + ' @ ' + p.url()); } finally { await p.context().close(); }
}

/** Settings pages: one row per setting. values: key → value, or { skip: why }. */
export async function checkSettings(s, g) {
  const p = await s.open();
  const load = async () => { await p.go(g.url); await g.before?.(p); await p.locator(`#${g.body} tr[data-key]`).first().waitFor(); };
  try {
    await load();
    const keys = await p.locator(`#${g.body} tr[data-key]`).evaluateAll((r) => r.map((e) => e.dataset.key));
    for (const key of keys) {
      const plan = g.values[key];
      const what = `${g.name}: ${key}`;
      if (plan && plan.skip) { console.log(`  – ${what}: ${plan.skip}`); continue; }
      const row = p.locator(`#${g.body} tr[data-key="${key}"]`);
      if (!(await row.count())) { ok(`${what} is still listed`, false); continue; }
      const edit = async () => { await row.locator('td[data-field="label"]').click(); await p.waitForTimeout(80); if (!(await p.locator(EDITING).count())) await p.keyboard.press('Enter'); await p.waitForTimeout(60); };
      await edit();
      if (plan?.readonly || !(await cell(p, 'value').count())) {
        ok(`${what} can't be edited, as expected`, plan?.readonly === true && !(await cell(p, 'value').count())); await p.keyboard.press('Escape'); continue;
      }
      const c = cell(p, 'value');
      const labels = await c.evaluate((e) => (e.tagName === 'SELECT' ? [...e.options].map((o) => o.text) : null));
      if (labels && labels.includes('undefined')) { ok(`${what}: its choices can be read and picked`, false, labels); await p.keyboard.press('Escape'); await load(); continue; }
      const kind = await c.evaluate((e) => (e.type === 'checkbox' ? 'checkbox' : e.tagName));
      let vals = plan === undefined ? null : [].concat(plan);
      const old = await readControl(c);
      if (!vals && kind === 'checkbox') vals = [!old, old];
      if (!vals && kind === 'SELECT') vals = [await c.locator('option').evaluateAll((o, was) => (o.find((x) => x.value !== was) || {}).value, old)];
      if (!vals || vals[0] === undefined) { ok(`${what} has a check`, false, kind); continue; }
      for (const v of vals) {
        if (!(await c.count())) { await edit(); await c.waitFor(); }
        const before = g.rows ? await s.sql(g.rows) : [];
        await setControl(c, v);
        const r = g.local ? await writeLocal(p) : await writeRow(p);
        await p.waitForTimeout(150); await load();
        await edit(); await c.waitFor();
        const now = await readControl(c);
        const good = kind === 'checkbox' || kind === 'SELECT' ? now === v : String(now) === String(v) || (now !== '' && Number(now) === Number(v));
        ok(`${what} → ${v === '' ? '(cleared)' : v}`, !r.error && good, r.error || { entered: v, reopened: now });
        const after = g.rows ? await s.sql(g.rows) : [];
        const byKey = (rows) => Object.fromEntries(rows.map((x) => [x.key, x.value]));
        const extra = !before.length ? [] : changed(byKey(before), byKey(after)).filter((k) => !(k === (g.stored?.[key] || key)) && !(g.also?.[key] || []).includes(k));
        if (extra.length) ok(`${what} leaves other settings alone`, false, extra);
      }
      await p.keyboard.press('Escape');
    }
  } catch (e) { ok(`${g.name}: ran to the end`, false, e.message.split('\n').slice(0, 3).join(' | ') + ' @ ' + p.url()); } finally { await p.context().close(); }
}

// ── Form pages ───────────────────────────────────────────────────────────────
/** Editable controls in `scope` that aren't in `known` (ids, or classes of line fields). */
export const unknownFields = (p, scope, known) => p.locator(scope).evaluate((root, k) => [...root.querySelectorAll('input,select,textarea')]
  .filter((e) => e.offsetParent && !e.disabled && !e.readOnly && e.type !== 'file' && !e.closest('#top-bar'))
  .filter((e) => !k.includes(e.id) && ![...e.classList].some((c) => k.includes(c)))
  .map((e) => e.id || e.className), known);
export const readIds = async (p, ids) => { const o = {}; for (const i of ids) o[i] = await readControl(p.locator('#' + i)); return o; };

export async function main(run, opts) {
  const { startServer } = await import('./test-server.mjs');
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch { /* below */ }
  if (!chromium) { console.log('SKIP: playwright-core not installed'); process.exit(0); }
  const srv = await startServer(opts);
  const browser = await chromium.launch();
  try { await run(browser, srv); } catch (e) { ok('ran to the end', false, e.message); console.error(e); } finally { await browser.close(); await srv.cleanup(); }
  done();
}
