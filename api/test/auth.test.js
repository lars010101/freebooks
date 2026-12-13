'use strict';
/**
 * freeBooks — sign-in (docs/sign-in-spec.md; #334, #335, #346), with sign-in ON.
 *
 *   - no account yet: pages go to /setup; the API answers 401;
 *   - /setup from this computer creates the owner (owner of every company) and signs in;
 *   - every page and API route needs a session (or token); a body userEmail is ignored;
 *   - wrong passwords get the same answer, and slow down after 5;
 *   - sign out ends the session; changing the password ends the others;
 *   - the session settings save and are checked.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let base;
const OWNER = 'boss@example.com';
const PW = 'correct horse battery';

before(async () => {
  srv = await startTestServer({ env: { FREEBOOKS_AUTH: 'on' } });
  base = srv.baseUrl;
});
after(async () => { await srv.cleanup(); });

const form = (obj) => new URLSearchParams(obj).toString();
const post = (p, body, cookie) => fetch(base + p, { method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) }, body: form(body) });
const page = (p, cookie) => fetch(base + p, { redirect: 'manual', headers: { Accept: 'text/html', ...(cookie ? { Cookie: cookie } : {}) } });
const action = (cookie, action, body = {}) => fetch(base + '/api/action', { method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify({ action, ...body }) });
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

let session;

test('before any account: pages go to setup, the API refuses', async () => {
  let r = await page('/');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/setup');
  r = await action(null, 'company.list');
  assert.equal(r.status, 401);
  r = await fetch(base + '/health');
  assert.equal(r.status, 200, 'health stays open');
  r = await fetch(base + '/db/schema.sql');
  assert.notEqual(r.status, 200, 'the db/ source folder is not served');
});

test('setup creates the owner and signs in; then setup is closed', async () => {
  let r = await post('/setup', { email: OWNER, password: 'short', password2: 'short' });
  assert.equal(r.status, 400, 'too short');
  r = await post('/setup', { email: OWNER, password: PW, password2: PW + 'x' });
  assert.equal(r.status, 400, 'not the same');
  r = await post('/setup', { email: OWNER, password: PW, password2: PW });
  assert.equal(r.status, 303);
  session = cookieOf(r);
  assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  r = await post('/setup', { email: 'other@example.com', password: PW, password2: PW });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/', 'a second owner cannot be created this way');

  r = await action(session, 'setup.add_company', {
    company: { company_id: 'AUT', company_name: 'Auth AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  const txt = await r.text();
  assert.equal(r.status, 200, 'add_company: ' + txt);
  r = await action(session, 'company.list', { companyId: 'AUT' });
  assert.equal(r.status, 200, 'the owner may act in the company');
});

test('every route needs a session; a body userEmail is not believed', async () => {
  for (const p of ['/', '/AUT/settings', '/AUT/payables']) {
    const r = await page(p);
    assert.equal(r.status, 302, p);
    assert.match(r.headers.get('location'), /^\/login\?next=/);
  }
  for (const p of ['/api/attachments/x', '/api/AUT/report?type=pl', '/api/system/backups/x.duckdb/download', '/api/me']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 401, p);
  }
  const r = await action(null, 'company.list', { companyId: 'AUT', userEmail: OWNER });
  assert.equal(r.status, 401, 'claiming to be the owner is not enough');
});

test('sign-in: same answer for a wrong password and an unknown email; brakes after 5', async () => {
  let r = await post('/login', { email: OWNER, password: 'wrong wrong wrong' });
  assert.equal(r.status, 401);
  const a = await r.text();
  r = await post('/login', { email: 'nobody@example.com', password: 'wrong wrong wrong' });
  assert.equal(r.status, 401);
  assert.ok(a.includes('Wrong email or password.') && (await r.text()).includes('Wrong email or password.'));
  for (let i = 0; i < 4; i++) await post('/login', { email: OWNER, password: 'wrong wrong wrong' });
  r = await post('/login', { email: OWNER, password: 'wrong wrong wrong' });
  assert.equal(r.status, 429, 'slowed down after 5 failures');
});

test('next is only ever a path on this site', async () => {
  const r = await page('/login?next=//evil.example/x');
  const html = await r.text();
  assert.ok(html.includes('name="next" value="/"'), 'an off-site next becomes /');
});

test('sign out ends the session; session settings save and are checked', async () => {
  let r = await action(session, 'system.signin.list', { companyId: 'AUT' });
  const rows = (await r.json()).data;
  assert.deepEqual(rows.map((x) => x.key), ['idle_hours', 'max_days']);
  r = await action(session, 'system.signin.save', { companyId: 'AUT', key: 'idle_hours', value: 2 });
  assert.equal(r.status, 200);
  r = await action(session, 'system.signin.save', { companyId: 'AUT', key: 'max_days', value: 0 });
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/me', { headers: { Cookie: session } });
  assert.equal((await r.json()).data.email, OWNER);
  r = await post('/logout', {}, session);
  assert.equal(r.status, 303);
  r = await fetch(base + '/api/me', { headers: { Cookie: session } });
  assert.equal(r.status, 401, 'the old cookie no longer works');
});

test('changing the password ends the other sessions', async () => {
  let r = await post('/login', { email: OWNER, password: PW, next: '/' });
  // The brakes from the earlier test may still be on: wait them out once.
  if (r.status === 429) { await new Promise((res) => setTimeout(res, 2100)); r = await post('/login', { email: OWNER, password: PW, next: '/' }); }
  assert.equal(r.status, 303);
  const a = cookieOf(r);
  r = await post('/login', { email: OWNER, password: PW, next: '/' });
  const b = cookieOf(r);
  const NEW = 'another long passphrase';
  r = await post('/change-password', { current: 'not it at all', password: NEW, password2: NEW }, a);
  assert.equal(r.status, 400, 'the current password is checked');
  r = await post('/change-password', { current: PW, password: NEW, password2: NEW }, a);
  assert.equal(r.status, 303);
  assert.equal((await fetch(base + '/api/me', { headers: { Cookie: a } })).status, 200, 'this browser stays signed in');
  assert.equal((await fetch(base + '/api/me', { headers: { Cookie: b } })).status, 401, 'the other one is signed out');
});
