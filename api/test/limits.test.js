'use strict';
/**
 * freeBooks — request size and rate limits (#339).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, seedCompany } = require('../test-utils/helpers');

let srv, base;
before(async () => {
  srv = await startTestServer({ env: { FREEBOOKS_RATE_API_PER_MIN: '40' } });
  base = srv.baseUrl;
  await seedCompany(base, 'LIM');
});
after(async () => { await srv.cleanup(); });

const send = (body, headers = {}) => fetch(base + '/api/action', { method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const pad = (n) => 'x'.repeat(n);

test('over 1 MB: refused unless the action carries a file', async () => {
  let r = await send({ action: 'company.list', companyId: 'LIM', junk: pad(2 * 1024 * 1024) });
  assert.equal(r.status, 413);
  assert.equal((await r.json()).error.code, 'TOO_LARGE');
  r = await fetch(base + '/api/LIM/report?type=pl', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ junk: pad(2 * 1024 * 1024) }) });
  assert.equal(r.status, 413, 'other routes: 1 MB');
  // A 2 MB file upload goes through the size gate (the handler then judges the file).
  r = await send({ action: 'attachment.upload', companyId: 'LIM', entityType: 'document', entityId: 'big-1', filename: 'big.pdf',
    contentType: 'application/pdf', contentBase64: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1500 * 1024, 32)]).toString('base64') });
  assert.notEqual(r.status, 413, 'a file upload may be larger: ' + r.status);
  r = await send('{"action": "company.list", ');
  assert.equal(r.status, 400, 'broken JSON gets a JSON answer');
});

test('the API budget per caller answers 429 with Retry-After', async () => {
  let last;
  for (let i = 0; i < 45; i++) last = await fetch(base + '/api/me');
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
  assert.equal((await fetch(base + '/health')).status, 200, 'health is not counted');
});

test('guessing API tokens is slowed down', async () => {
  let r;
  for (let i = 0; i < 21; i++) r = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer nope-' + i } });
  assert.equal(r.status, 429);
});
