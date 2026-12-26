'use strict';
/**
 * freeBooks — safe storing and serving of uploaded files (#337).
 *
 *   - markup (HTML, SVG, XML) and unknown binaries are refused, whatever type
 *     the uploader claims; the stored type comes from the file's own bytes;
 *   - served files carry nosniff; only PDF and raster images open inline,
 *     the rest downloads as octet-stream under a sandbox CSP;
 *   - the file name is encoded in Content-Disposition, never pasted raw.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, testDates } = require('../test-utils/helpers');
const { sniff, disposition } = require('../src/file-safety');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'FSF';

before(async () => {
  srv = await startTestServer({});
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'File Safety AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
});
after(async () => { await srv.cleanup(); });

const upload = (filename, contentType, text) => api(baseUrl, 'attachment.upload', {
  companyId: CO, entityType: 'document', entityId: 'fs-' + filename, filename, contentType,
  contentBase64: Buffer.from(text, 'latin1').toString('base64'),
});

test('pages and pictures-with-scripts are refused, whatever type is claimed', async () => {
  for (const [name, type, body] of [
    ['evil.html', 'text/html', '<html><script>alert(1)</script></html>'],
    ['evil.pdf', 'application/pdf', '<!doctype html><script>fetch("/api/action")</script>'],
    ['logo.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
    ['data.xml', 'text/xml', '﻿  <?xml version="1.0"?><a/>'],
    ['tool.exe', 'application/octet-stream', 'MZ\x90\x00\x03\x00\x00\x00'],
  ]) {
    const r = await upload(name, type, body);
    assert.equal(r.status, 400, `${name} must be refused: ${JSON.stringify(r.body)}`);
  }
});

test('stored type comes from the bytes; serving is nosniff, inline only for PDF/images', async () => {
  // Claimed text, really a PDF → stored and served as a PDF, inline.
  let r = await upload('kvitto "1".pdf', 'text/plain', '%PDF-1.4 receipt');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let res = await fetch(`${baseUrl}/api/attachments/${r.body.data.attachment_id}`);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /^inline; filename="kvitto _1_.pdf"; filename\*=UTF-8''kvitto%20%221%22.pdf$/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  // A CSV downloads, never renders.
  r = await upload('bank.csv', 'text/csv', 'date;amount\n2026-01-01;100\n');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  res = await fetch(`${baseUrl}/api/attachments/${r.body.data.attachment_id}`);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment;/);
  assert.match(res.headers.get('content-security-policy'), /sandbox/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('sniff() and disposition()', () => {
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniff(Buffer.from('PK\x03\x04rest', 'latin1'), null, 'a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(sniff(Buffer.from('PK\x03\x04rest', 'latin1'), null, 'a.zip'), null, 'a plain zip is not accepted');
  assert.equal(sniff(Buffer.from('#FLAGGA 0\n#PROGRAM x\n')), 'text/plain', 'SIE is text');
  assert.equal(sniff(Buffer.from('  <svg/>')), null);
  assert.equal(disposition('inline', 'a\r\nb.pdf'), "inline; filename=\"a  b.pdf\"; filename*=UTF-8''a%20%20b.pdf");
  assert.equal(disposition('attachment', 'Kvittö.pdf'), "attachment; filename=\"Kvitt_.pdf\"; filename*=UTF-8''Kvitt%C3%B6.pdf");
});
