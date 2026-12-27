'use strict';
/**
 * freeBooks — contract-test helpers (P1-2)
 *
 * Boots a throwaway API server (own DuckDB file, own port) for tests and
 * seeds a minimal company ENTIRELY through the public action API — the same
 * surface agents use. No direct DB access, no fixtures drift.
 *
 * Usage:
 *   const { startTestServer, api, seedCompany } = require('./helpers');
 *   const srv = await startTestServer();           // before hook
 *   await seedCompany(srv.baseUrl, 'T');           // per suite
 *   ... api(srv.baseUrl, 'bill.create', {...})
 *   await srv.cleanup();                           // after hook
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '../..');
const API_DIR = path.join(REPO_ROOT, 'api');


function runInit(dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(REPO_ROOT, 'db/init.js')], {
      env: { ...process.env, FREEBOOKS_DB_PATH: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`db/init.js exited ${code}: ${err}`))));
  });
}

// Ports come from the OS (listen on 0, read the port, close). The old
// `3900 + pid % 100` counter let parallel test files (node --test runs each
// file in its own process) pick overlapping ports: the second server failed
// to bind, but its health check was answered by the OTHER file's server, so
// the test ran against someone else's database (the intermittent failures in
// #309).
//
// The port is free again from here until the server binds it, a second or more
// later (the database is made in between), and another test process could be
// given the same one. So it is also reserved, by a file that only one process
// can create, for as long as this process lives.
const reserved = [];
process.on('exit', () => { for (const f of reserved) { try { fs.unlinkSync(f); } catch { /* gone */ } } });
function reserve(port) {
  const file = `/tmp/fb-test-port-${port}`;
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
    reserved.push(file);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // Left by a process that was killed: cleared for next time.
    try { process.kill(Number(fs.readFileSync(file, 'utf8')) || process.pid, 0); } catch (gone) {
      if (gone.code === 'ESRCH') { try { fs.unlinkSync(file); } catch { /* gone */ } }
    }
    return false;
  }
}
async function getFreePort() {
  for (let i = 0; i < 50; i++) {
    const port = await askPort();
    if (reserve(port)) return port;
  }
  throw new Error('no free port for a test server after 50 tries');
}
function askPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Waits until the server answers /health AND reports the instance id we
// gave it, so a different server on the same port can never pass. Fails fast
// if the child exits.
async function waitForHealth(baseUrl, { child, instanceId, timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`server for ${baseUrl} exited with code ${child.exitCode} before becoming healthy`);
    }
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) {
        const body = await r.json();
        if (!instanceId || body.instance === instanceId) return;
        throw new Error(`port collision: ${baseUrl} is served by another test server`);
      }
    } catch (e) {
      if (/port collision/.test(e.message)) throw e;
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

async function startTestServer({ withAdminToken = true, env: extraEnv = {} } = {}) {
  const port = await getFreePort();
  const instanceId = crypto.randomUUID();
  const dbPath = `/tmp/fb-contract-${process.pid}-${port}.duckdb`;
  for (const suffix of ['', '.wal']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* fresh */ }
  }
  await runInit(dbPath);

  // Isolate file storage too (FREEBOOKS_ATTACHMENTS_ROOT, 2026-09-08) —
  // without this, any test hitting attachment.upload writes real files
  // into the developer's actual ~/.freebooks/attachments, same gap the DB
  // isolation above already closes for the database itself.
  const attachmentsRoot = `/tmp/fb-contract-${process.pid}-${port}-attachments`;
  try { fs.rmSync(attachmentsRoot, { recursive: true, force: true }); } catch { /* fresh */ }

  const env = {
    ...process.env,
    FREEBOOKS_DB_PATH: dbPath,
    FREEBOOKS_ATTACHMENTS_ROOT: attachmentsRoot,
    PORT: String(port),
    FREEBOOKS_INSTANCE_ID: instanceId,
    // No test reaches the internet: AI model lists and recommendations are
    // off unless a test points them at its own fake (#329).
    FREEBOOKS_AI_CATALOGUE_URL: 'off',
    FREEBOOKS_AI_RECOMMENDATIONS_URL: 'off',
    // …nor the update check; daily backups are off unless a test turns them on (#331).
    FREEBOOKS_UPDATE_CHECK: 'off',
    FREEBOOKS_BACKUPS: 'off',
    // Sign-in is off unless a test turns it on (auth.test.js).
    FREEBOOKS_AUTH: 'off', FREEBOOKS_RATE_API_PER_MIN: '100000', FREEBOOKS_SECRET_KEY: 'test secret key',
    ...extraEnv,
  };
  if (withAdminToken) { env.FREEBOOKS_ADMIN_TOKEN = 'contract-test-token'; env.FREEBOOKS_ADMIN_SQL_WRITE = env.FREEBOOKS_ADMIN_SQL_WRITE || '1'; }
  else delete env.FREEBOOKS_ADMIN_TOKEN;

  const child = spawn('node', [path.join(API_DIR, 'src/index.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(baseUrl, { child, instanceId });

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!child.killed) child.kill('SIGKILL');
    try { fs.rmSync(attachmentsRoot, { recursive: true, force: true }); } catch { /* already gone */ }
    for (const suffix of ['', '.wal']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* already gone */ }
    }
  }

  return { baseUrl, port, dbPath, attachmentsRoot, child, cleanup, adminToken: withAdminToken ? 'contract-test-token' : null };
}

/** Thin client for the action API. Returns { status, body }. */
async function api(baseUrl, action, payload = {}, headers = {}) {
  const r = await fetch(`${baseUrl}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ action, ...payload }),
  });
  let body = null;
  try { body = await r.json(); } catch { /* non-json */ }
  return { status: r.status, body, headers: r.headers };
}

/** Arbitrary SQL via the (token-gated) admin endpoint. */
async function sql(baseUrl, adminToken, query, params = []) {
  const r = await fetch(`${baseUrl}/api/admin/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ sql: query, params }),
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`admin query failed ${r.status}: ${JSON.stringify(body)}`);
  return body.rows || [];
}

/**
 * Derive test dates from the PREVIOUS month so all transaction dates are
 * guaranteed in the past (the server rejects future posting dates).  Tests
 * import this and use the returned constants instead of hardcoded dates —
 * the suite is wall-clock independent (issue #111).
 */
function testDates() {
  const now = new Date();
  let y = now.getUTCFullYear();
  let m = now.getUTCMonth(); // 0-indexed

  // Use the PREVIOUS month as the test month — all days are in the past.
  if (m === 0) { y -= 1; m = 11; } else { m -= 1; }

  const year = String(y);
  const periodId = `${y}-${String(m + 1).padStart(2, '0')}`;
  const monthStart = `${periodId}-01`;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const monthEnd = `${periodId}-${String(lastDay).padStart(2, '0')}`;
  const d = (day) => `${periodId}-${String(day).padStart(2, '0')}`;

  // Two months before the test month (for locked-period tests that need a
  // DIFFERENT period, also in the past).
  let prevY, prevM;
  if (m === 0) { prevY = y - 1; prevM = 11; } else { prevY = y; prevM = m - 1; }
  const prevPeriodId = `${prevY}-${String(prevM + 1).padStart(2, '0')}`;
  const prevMonthStart = `${prevPeriodId}-01`;
  const prevLastDay = new Date(Date.UTC(prevY, prevM + 1, 0)).getUTCDate();
  const prevMonthEnd = `${prevPeriodId}-${String(prevLastDay).padStart(2, '0')}`;
  const prevDay15 = `${prevPeriodId}-15`;

  // Month AFTER the test month (= the current month — for A2 period-transition
  // tests that need a non-test period; no transactions are posted to it).
  let nextY, nextM;
  if (m === 11) { nextY = y + 1; nextM = 0; } else { nextY = y; nextM = m + 1; }
  const nextMonthId = `${nextY}-${String(nextM + 1).padStart(2, '0')}`;
  const nextMonthStart = `${nextMonthId}-01`;
  const nextMonthLastDay = new Date(Date.UTC(nextY, nextM + 1, 0)).getUTCDate();
  const nextMonthEnd = `${nextMonthId}-${String(nextMonthLastDay).padStart(2, '0')}`;

  // SIE format dates (YYYYMMDD, no dashes).
  const sieDay = (day) => `${periodId.replace(/-/g, '')}${String(day).padStart(2, '0')}`;
  const sieFYStart = `${y}0101`;
  const sieFYEnd = `${y}1231`;

  return {
    year,
    periodId,
    startDate: monthStart,
    endDate: monthEnd,
    fyStart: `${y}-01-01`,
    fyEnd: `${y}-12-31`,
    day: d,
    day15: d(15), day16: d(16), day17: d(17), day18: d(18),
    day19: d(19), day20: d(20), day21: d(21), day22: d(22), day23: d(23),
    day25: d(25),
    prevPeriodId,
    prevMonthStart,
    prevMonthEnd,
    prevDay15,
    nextMonthId,
    nextMonthStart,
    nextMonthEnd,
    sieDay,
    sieDay15: sieDay(15),
    sieFYStart,
    sieFYEnd,
  };
}

/**
 * Seed a company through the action API: jurisdiction COA + VAT codes, one
 * unlocked period covering the previous month (all test dates are in the past;
 * void actions reverse with reversalDate = server "today" — seedVoidCoverPeriod
 * handles that separately), one vendor.
 * Returns handy account codes.
 */
async function seedCompany(baseUrl, companyId, { jurisdiction = 'SG', currency = 'SGD' } = {}) {
  const td = testDates();
  const c = await api(baseUrl, 'setup.add_company', {
    company: {
      company_id: companyId,
      company_name: `Test ${companyId}`,
      jurisdiction,
      currency,
      fy_start: td.fyStart,
      fy_end: td.fyEnd,
    },
  });
  if (c.status !== 200) throw new Error(`add_company failed: ${JSON.stringify(c.body)}`);

  const p = await api(baseUrl, 'period.upsert', {
    companyId,
    period: { period_id: td.periodId, start_date: td.startDate, end_date: td.endDate },
  });
  if (p.status !== 200) throw new Error(`period.upsert failed: ${JSON.stringify(p.body)}`);

  const v = await api(baseUrl, 'partner.upsert', {
    companyId,
    partner: { name: 'Acme Pte Ltd', default_currency: currency },
  });
  if (v.status !== 200) throw new Error(`partner.upsert failed: ${JSON.stringify(v.body)}`);

  const coa = await api(baseUrl, 'coa.list', { companyId });
  const accounts = coa.body.data || [];
  const ap = accounts.find((a) => a.account_type === 'Liability' && /payable/i.test(a.account_name || ''));
  const exp = accounts.find((a) => a.account_type === 'Expense');
  return { AP: ap && ap.account_code, EXP: exp && exp.account_code, accounts };
}

/**
 * A year-end step with dryRun shows its vouchers and writes nothing; posted,
 * exactly those are booked. Returns the posted answer.
 */
async function previewThenPost(baseUrl, token, companyId, action, body) {
  const assert = require('node:assert/strict');
  const count = async () => Number((await sql(baseUrl, token, `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = '${companyId}'`))[0].n);
  const before = await count();
  const dry = await api(baseUrl, action, { companyId, ...body, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(await count(), before, action + ': the preview writes nothing');
  const old = new Set((await sql(baseUrl, token, `SELECT entry_id FROM journal_entries WHERE company_id = '${companyId}'`)).map((r) => r.entry_id));
  const done = await api(baseUrl, action, { companyId, ...body });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const rows = (await sql(baseUrl, token, `SELECT entry_id, batch_id, CAST(date AS VARCHAR) AS date, account_code, debit_home, credit_home FROM journal_entries WHERE company_id = '${companyId}' ORDER BY batch_id, line_no`)).filter((r) => !old.has(r.entry_id));
  const shape = (l) => [l.account_code, Number(l.debit_home ?? l.debit).toFixed(2), Number(l.credit_home ?? l.credit).toFixed(2)].join(' ');
  const booked = Object.values(rows.reduce((m, r) => { (m[r.batch_id] = m[r.batch_id] || [r.date.slice(0, 10)]).push(shape(r)); return m; }, {})).map((v) => v.join('|')).sort();
  const shown = dry.body.data.vouchers.map((v) => [v.date, ...v.lines.map(shape)].join('|')).sort();
  assert.ok(shown.length > 0, action + ': something to show');
  assert.deepEqual(shown, booked, action + ': shown is what gets booked');
  assert.ok(dry.body.data.vouchers.every((v) => v.journal && v.lines.every((l) => l.account_name)), 'with journal and account names');
  return done.body.data;
}

module.exports = {
  previewThenPost, startTestServer, api, sql, seedCompany, testDates, runInit, getFreePort, waitForHealth };
