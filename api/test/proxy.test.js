'use strict';
/**
 * freeBooks — behind a reverse proxy on this computer (#336,
 * docs/remote-access.md): forwarded requests are not "this computer", and
 * HTTPS is believed only from a proxy on loopback.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('../test-utils/helpers');

let srv, base;
before(async () => { srv = await startTestServer({ env: { FREEBOOKS_AUTH: 'on' } }); base = srv.baseUrl; });
after(async () => { await srv.cleanup(); });

const PW = 'proxy test passphrase';
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body).toString() });

test('isLoopbackRequest: a forwarded request or a public host name is not this computer', () => {
  const { isLoopbackRequest } = require('../src/auth');
  const lo = { remoteAddress: '127.0.0.1' };
  assert.equal(isLoopbackRequest({ socket: lo, headers: { host: 'localhost:3000' } }), true);
  assert.equal(isLoopbackRequest({ socket: lo, headers: { host: 'localhost', 'x-forwarded-for': '203.0.113.9' } }), false);
  assert.equal(isLoopbackRequest({ socket: lo, headers: { host: 'books.example.com' } }), false);
  assert.equal(isLoopbackRequest({ socket: lo, headers: { host: 'localhost', 'cf-connecting-ip': '203.0.113.9' } }), false);
});

test('first run through a proxy asks for the setup code', async () => {
  const r = await fetch(base + '/setup', { headers: { Accept: 'text/html', 'X-Forwarded-For': '203.0.113.9' } });
  assert.match(await r.text(), /name="code"/, 'the setup code is asked for');
  const r2 = await post('/setup', { email: 'p@example.com', password: PW, password2: PW }, { 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(r2.status, 400, 'no code, no owner');
});

test('HTTPS from a proxy on loopback: Secure cookie and HSTS; plain HTTP: neither', async () => {
  let r = await post('/setup', { email: 'p@example.com', password: PW, password2: PW });
  assert.equal(r.status, 303);
  assert.doesNotMatch(r.headers.get('set-cookie'), /Secure/);
  assert.equal(r.headers.get('strict-transport-security'), null);
  r = await post('/login', { email: 'p@example.com', password: PW, next: '/' }, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(r.status, 303);
  assert.match(r.headers.get('set-cookie'), /; Secure/);
  assert.match(r.headers.get('strict-transport-security') || '', /max-age=/);
});

test('security headers on a page, an API answer and the sign-in page (#338)', async () => {
  for (const [p, opts] of [['/login', { headers: { Accept: 'text/html' } }], ['/health', {}], ['/api/me', {}]]) {
    const r = await fetch(base + p, { redirect: 'manual', ...opts });
    const csp = r.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/, p);
    assert.match(csp, /frame-ancestors 'self'/, p);
    assert.match(csp, /base-uri 'none'/, p);
    assert.match(csp, /object-src 'none'/, p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', p);
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin', p);
  }
});

test('scripts: no unsafe-inline, every page script carries the nonce, no inline handlers (#350)', async () => {
  const r = await fetch(base + '/login', { headers: { Accept: 'text/html' } });
  const csp = r.headers.get('content-security-policy');
  const m = /script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
  assert.ok(m, csp);
  assert.doesNotMatch(csp.split(';').find((d) => d.includes('script-src ')), /unsafe-inline/);
  assert.match(csp, /script-src-attr 'none'/);
  const html = await r.text();
  const tags = html.match(/<script\b[^>]*>/g) || [];
  assert.ok(tags.length > 0);
  for (const t of tags) assert.ok(t.includes(`nonce="${m[1]}"`), t);
  const r2 = await fetch(base + '/login', { headers: { Accept: 'text/html' } });
  assert.notEqual(/nonce-([^']+)/.exec(r2.headers.get('content-security-policy'))[1], m[1], 'a new nonce each time');

  // No page source puts an inline event handler in markup (they would be blocked).
  const fs = require('fs'), path = require('path');
  const dirs = [path.join(__dirname, '../src/pages'), path.join(__dirname, '../public')];
  const found = [];
  for (const d of dirs) for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(d, f), 'utf8');
    const re = /(?<![-\w.])on(click|change|input|submit|keydown|keyup|keypress|blur|focus|load|error|mouse\w+)=\\{0,2}["']/g;
    let x; while ((x = re.exec(src))) found.push(`${f}: ${src.slice(x.index, x.index + 40)}`);
  }
  assert.deepEqual(found, [], 'use data-onclick (fb-core.js) instead');
});
