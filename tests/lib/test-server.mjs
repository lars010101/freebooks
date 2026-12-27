'use strict';
/**
 * ESM helper that boots a throwaway in-process freeBooks API server for the
 * standalone integration scripts in tests/ (sru-golden, reversal).
 *
 * This mirrors the pattern used by api/test/contract.test.js via the CJS
 * `startTestServer` helper: it spawns `node api/src/index.js` against a fresh
 * throwaway DuckDB file on an ephemeral port, waits for /health, and returns a
 * `baseUrl` + `cleanup()`. No externally-started server is required, so the
 * scripts never hit ECONNREFUSED (issue #112).
 *
 * Usage (ESM):
 *   import { startServer, apiPost, apiGetText, apiGetJson } from '../lib/test-server.mjs';
 *   const srv = await startServer();
 *   try { ... await apiPost(srv.baseUrl, 'journal.post', co, {...}); }
 *   finally { await srv.cleanup(); }
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

// Free-port allocation and instance-checked health wait are shared with the
// API test helpers (see the comment there on the old port-collision flake).
const { getFreePort, waitForHealth } = createRequire(import.meta.url)('../../api/test-utils/helpers.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const API_INDEX = path.join(REPO_ROOT, 'api/src/index.js');
const DB_INIT = path.join(REPO_ROOT, 'db/init.js');


function runInit(dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [DB_INIT], {
      env: { ...process.env, FREEBOOKS_DB_PATH: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`db/init.js exited ${code}: ${err}`))));
  });
}

/**
 * Boot a throwaway server. Returns { baseUrl, port, dbPath, cleanup }.
 * @param {{adminToken?: boolean, ownDir?: boolean, env?: object}} [opts]
 *   ownDir: a folder of its own for the database, for tests that change what is
 *   kept next to it (backups and their settings)
 */
export async function startServer({ adminToken = true, ownDir = false, env: extraEnv = {} } = {}) {
  const port = await getFreePort();
  const instanceId = crypto.randomUUID();
  const dir = ownDir ? fs.mkdtempSync('/tmp/fb-script-') : '/tmp';
  const dbPath = `${dir}/fb-script-${process.pid}-${port}.duckdb`;
  for (const suffix of ['', '.wal']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* fresh */ }
  }
  await runInit(dbPath);

  // Isolate file storage too (FREEBOOKS_ATTACHMENTS_ROOT, 2026-09-08) —
  // without this, any script hitting attachment.upload writes real files
  // into the developer's actual ~/.freebooks/attachments, same gap the DB
  // isolation above already closes for the database itself.
  const attachmentsRoot = `/tmp/fb-script-${process.pid}-${port}-attachments`;
  try { fs.rmSync(attachmentsRoot, { recursive: true, force: true }); } catch { /* fresh */ }

  const env = { ...process.env, FREEBOOKS_DB_PATH: dbPath, FREEBOOKS_ATTACHMENTS_ROOT: attachmentsRoot, PORT: String(port), FREEBOOKS_INSTANCE_ID: instanceId,
    FREEBOOKS_UPDATE_CHECK: 'off', FREEBOOKS_BACKUPS: 'off', FREEBOOKS_AUTH: 'off', FREEBOOKS_RATE_API_PER_MIN: '100000', FREEBOOKS_SECRET_KEY: 'test secret key', FREEBOOKS_AI_CATALOGUE_URL: 'off', FREEBOOKS_AI_RECOMMENDATIONS_URL: 'off', ...extraEnv };
  if (adminToken) { env.FREEBOOKS_ADMIN_TOKEN = 'script-test-token'; env.FREEBOOKS_ADMIN_SQL_WRITE = '1'; }
  else delete env.FREEBOOKS_ADMIN_TOKEN;

  let cleaned = false;
  const child = spawn('node', [API_INDEX], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => { process.stderr.write(`[server] ${d}`); });
  // A test that ends without cleanup() (process.exit, an error, a time limit)
  // takes its server and files with it; hundreds were once left running.
  const removeFiles = () => {
    for (const f of [attachmentsRoot, dbPath, dbPath + '.wal', ...(ownDir ? [dir] : [])]) { try { fs.rmSync(f, { recursive: true, force: true }); } catch { /* already gone */ } }
  };
  process.once('exit', () => { if (cleaned) return; try { child.kill('SIGKILL'); } catch { /* gone */ } removeFiles(); });
  for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) if (!process.listenerCount(sig)) process.once(sig, () => process.exit(code));
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(baseUrl, { child, instanceId });

  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) { try { child.kill('SIGKILL'); } catch { /* */ } }
    removeFiles();
  }

  return { baseUrl, port, dbPath, dir, attachmentsRoot, child, cleanup, adminToken: adminToken ? 'script-test-token' : null };
}

// ── HTTP helpers (operate against the booted baseUrl) ────────────────────────

/** POST /api with an action envelope. Returns `data` on ok, throws on error. */
export async function apiPost(baseUrl, action, companyId, body, idempotencyKey) {
  const payload = { action, companyId, ...(body || {}) };
  if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
  const headers = { 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`${baseUrl}/api`, { method: 'POST', headers, body: JSON.stringify(payload) });
  const json = await res.json();
  if (!json.ok) {
    throw new Error(`API ${action} failed: ${JSON.stringify(json.error)}`);
  }
  return json.data;
}

export async function apiGetText(baseUrl, url) {
  const res = await fetch(url.startsWith('http') ? url : `${baseUrl}${url}`);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}: ${await res.text()}`);
  return res.text();
}

export async function apiGetJson(baseUrl, url) {
  const res = await fetch(url.startsWith('http') ? url : `${baseUrl}${url}`);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}: ${await res.text()}`);
  return res.json();
}
