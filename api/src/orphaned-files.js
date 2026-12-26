'use strict';
/**
 * freeBooks — Orphaned-file resolution (calendar-reminders-documents-spec.md §5.5)
 *
 * Read + write actions for the orphan_file item kind, surfaced on the
 * Documents page (moved from Inbox — orphaned_files IS the source of
 * truth, R8 — no staging). Two resolutions:
 *   - View   → GET /api/orphaned-file/:orphanId (this file's serveOrphanFile,
 *              mirroring attachments.js's serveAttachment: no company scoping
 *              beyond the row lookup itself — same posture as every other
 *              download route in this single-user-install app).
 *   - Delete → delete the file directly off disk (no attachments row exists
 *              to delete). The operator downloads a copy via View first if
 *              one is wanted — no app-managed quarantine/restore path.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const fs = require('fs');
const path = require('path');
const { query, exec } = require('./db');
const { ATTACHMENTS_ROOT } = require('./attachments');

async function handleOrphanedFiles(ctx, action) {
  switch (action) {
    case 'orphan.list': return listOrphans(ctx);
    case 'orphan.delete': return deleteOrphan(ctx);
    default:
      throw Object.assign(te('Unknown orphan action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

/**
 * orphan.list — unresolved orphaned files for the Documents page. Viewer,
 * non-mutating. Returns rows shaped for Documents' own table (filename
 * split out of path for display), oldest-discovered first — the
 * orphaned_files table IS the source of truth (R8), no staging.
 */
async function listOrphans(ctx) {
  const { companyId, body } = ctx;
  const rawLimit = Number(body && body.limit);
  const limit = (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.min(Math.floor(rawLimit), 1000) : 500;
  const rows = await query(
    `SELECT orphan_id, path, discovered_at FROM orphaned_files
     WHERE company_id = @companyId AND resolved_at IS NULL
     ORDER BY discovered_at ASC LIMIT @lim`,
    { companyId, lim: limit }
  );
  return rows.map(function (row) {
    return {
      orphan_id: row.orphan_id,
      path: row.path,
      filename: path.basename(row.path),
      discovered_at: row.discovered_at,
    };
  });
}

async function loadOrphan(companyId, orphanId) {
  const rows = await query(
    `SELECT orphan_id, path FROM orphaned_files WHERE company_id = @companyId AND orphan_id = @id AND resolved_at IS NULL LIMIT 1`,
    { companyId, id: orphanId }
  );
  if (!rows.length) throw Object.assign(new Error('Orphaned file not found (or already resolved)'), { code: 'NOT_FOUND' });
  return rows[0];
}

async function deleteOrphan(ctx) {
  const { companyId, body } = ctx;
  const { orphanId } = body;
  if (!orphanId) throw Object.assign(new Error('orphanId required'), { code: 'INVALID_INPUT' });
  const row = await loadOrphan(companyId, orphanId);
  const fullPath = path.join(ATTACHMENTS_ROOT, row.path);
  try { fs.unlinkSync(fullPath); } catch (e) { /* already gone — fine, still mark resolved */ }
  await exec(`UPDATE orphaned_files SET resolved_at = @now WHERE orphan_id = @id`,
    { now: new Date().toISOString(), id: orphanId });
  return { deleted: true, orphan_id: orphanId };
}

async function serveOrphanFile(req, res) {
  try {
    const { orphanId } = req.params;
    const rows = await query(`SELECT path FROM orphaned_files WHERE orphan_id = @id LIMIT 1`, { id: orphanId });
    if (!rows.length) return res.status(404).json({ error: 'Orphaned file not found' });
    const fullPath = path.join(ATTACHMENTS_ROOT, rows[0].path);
    if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'File not found' });
    // #337: no stored type here — the file's own first bytes decide; only
    // PDF and raster images open in the browser, the rest downloads.
    const fsafe = require('./file-safety');
    const fd = fs.openSync(fullPath, 'r'); const head = Buffer.alloc(8192);
    const n = fs.readSync(fd, head, 0, head.length, 0); fs.closeSync(fd);
    const name = path.basename(rows[0].path);
    fsafe.setServeHeaders(res, fsafe.sniff(head.subarray(0, n), null, name), name);
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    console.error('Serve orphaned file error:', err);
    res.status(500).json({ error: 'Failed to serve file' });
  }
}

module.exports = { handleOrphanedFiles, serveOrphanFile };
