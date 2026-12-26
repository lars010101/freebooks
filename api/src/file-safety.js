'use strict';
/**
 * freeBooks — safe storing and serving of uploaded files (#337, 2026-12-13).
 *
 * An uploaded file is accepted only when its first bytes are one of the kinds
 * the app works with (the claimed type is not trusted):
 *   PDF, PNG, JPEG, GIF, WebP, Office files (.docx/.xlsx = zip, .doc/.xls =
 *   OLE), and plain text (CSV, TXT, SIE) — text that starts like markup
 *   (<html, <svg, <script, <?xml …) is refused, so nothing can be stored that
 *   a browser would run as a page.
 *
 * Serving: always X-Content-Type-Options: nosniff and a locked-down CSP
 * (sandbox, no scripts); only PDF and raster images open in the browser
 * (inline), everything else downloads (attachment, octet-stream). The file
 * name is encoded (RFC 6266/5987), never pasted into the header raw.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const INLINE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function startsWith(buf, bytes, at = 0) {
  if (buf.length < at + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[at + i] !== bytes[i]) return false;
  return true;
}

/** The type the bytes say, or null when it's not a kind freeBooks accepts. */
function sniff(buf, claimedType, filename) {
  if (!buf || !buf.length) return null;
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';                  // %PDF-
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';                               // GIF8
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) {                                                 // zip: docx / xlsx
    if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    return null;
  }
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {                         // OLE: doc / xls
    if (ext === 'doc') return 'application/msword';
    if (ext === 'xls') return 'application/vnd.ms-excel';
    return null;
  }
  // Text: no NUL bytes in the first 8 KB, and not markup.
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return null;
  // Skip byte-order marks (UTF-8 EF BB BF, stray FE/FF) and whitespace.
  const start = head.toString('latin1').replace(/^[\xEF\xBB\xBF\xFE\xFF\s]+/, '').slice(0, 64).toLowerCase();
  if (start.startsWith('<')) return null;
  const ct = String(claimedType || '').toLowerCase();
  return ct === 'text/csv' || ext === 'csv' ? 'text/csv' : 'text/plain';
}

/** Throws INVALID_INPUT (a plain message) when the file isn't accepted. */
function checkUpload(buf, claimedType, filename) {
  const t = sniff(buf, claimedType, filename);
  if (!t) {
    throw Object.assign(te('{filename} can\'t be stored: freeBooks takes PDF, images (PNG, JPEG, GIF, WebP), Word/Excel files and plain text (CSV, TXT, SIE).', { filename: filename || 'This file' }), { code: 'INVALID_INPUT' });
  }
  return t;
}

/** Content-Disposition with an ASCII fallback and the UTF-8 name. */
function disposition(kind, filename) {
  const name = String(filename || 'file').replace(/[\r\n]/g, ' ');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Headers for serving a stored file. */
function setServeHeaders(res, storedType, filename) {
  const t = String(storedType || '').toLowerCase().split(';')[0].trim();
  const inline = INLINE.has(t);
  res.setHeader('Content-Type', inline ? t : 'application/octet-stream');
  res.setHeader('Content-Disposition', disposition(inline ? 'inline' : 'attachment', filename));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // PDFs keep the browser's own viewer (a sandbox CSP blanks it in Chrome);
  // images and downloads get the full lock-down.
  if (t !== 'application/pdf') res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  else res.removeHeader('Content-Security-Policy');   // the app's page policy (#338) would get in the viewer's way
}

module.exports = { sniff, checkUpload, disposition, setServeHeaders, INLINE };
