'use strict';
/**
 * freeBooks — POST /api/admin/query: SQL for diagnostics and tests (#342).
 *
 * Off unless FREEBOOKS_ADMIN_TOKEN is set (never by the installer), and then:
 *   - from this computer only, whatever the sign-in mode;
 *   - one statement; no file or system access in any form (COPY, ATTACH,
 *     INSTALL/LOAD, PRAGMA, SET, read_csv(), 'file.csv', …);
 *   - read-only: SELECT / WITH / DESCRIBE / SHOW / EXPLAIN / SUMMARIZE, run on
 *     its own connection inside a transaction that is always rolled back.
 *     INSERT / UPDATE / DELETE only with FREEBOOKS_ADMIN_SQL_WRITE=1 (the
 *     test servers set it).
 */
const { queryPositional } = require('../db');
const { isLoopbackRequest } = require('../auth');

const READ = /^(select|with|describe|show|explain|summarize|from)\b/i;
const WRITE = /^(insert|update|delete)\b/i;
const FORBIDDEN = [
  /\b(copy|attach|detach|install|load|pragma|export|import|call|checkpoint|vacuum|create|drop|alter)\b/i,   // SET etc. can only start a statement: refused by the first-word check
  /\b(read_\w+|glob|sniff_csv|parquet_\w+|iceberg_\w+|delta_scan|duckdb_\w+|getenv|current_setting|which_secret)\s*\(/i,
];
// A quoted name where a table goes is a file scan in DuckDB (FROM 'x.csv').
const FILE_SCAN = /\b(from|join)\s*'/i;

/** Why the statement is refused, or null. Exported for tests. */
function refuse(sql, { allowWrite = false } = {}) {
  const s = String(sql || '').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim().replace(/;\s*$/, '');
  if (!s) return 'Missing sql';
  if (s.includes(';')) return 'One statement at a time';
  if (!READ.test(s) && !(allowWrite && WRITE.test(s))) return allowWrite ? 'Only SELECT-type statements and INSERT / UPDATE / DELETE' : 'Read-only: SELECT-type statements only';
  const bare = s.replace(/'(?:[^']|'')*'/g, "''");   // string contents can't run anything
  if (FILE_SCAN.test(s) || FORBIDDEN.some((re) => re.test(bare))) return 'Statements that reach files, extensions or settings are not allowed';
  return null;
}

async function handleAdminQuery(req, res) {
  const adminToken = process.env.FREEBOOKS_ADMIN_TOKEN || '';
  if (!adminToken) {
    return res.status(403).json({ error: 'Admin query is disabled (set FREEBOOKS_ADMIN_TOKEN to enable)' });
  }
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: 'Admin query answers on this computer only' });
  if ((req.get('authorization') || '') !== `Bearer ${adminToken}`) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { sql, params = [] } = req.body || {};
  const allowWrite = process.env.FREEBOOKS_ADMIN_SQL_WRITE === '1';
  const why = refuse(sql, { allowWrite });
  if (why) return res.status(400).json({ error: why });
  try {
    const rows = WRITE.test(String(sql).trim()) ? await queryPositional(sql, params) : await queryPositional(sql, params, { readOnly: true });
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = { handleAdminQuery, refuse };
