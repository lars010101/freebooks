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

const ROUTES_FILE = require('path').join(require('os').tmpdir(), `fb-routes-${process.pid}.json`);
before(async () => {
  srv = await startTestServer({ env: { FREEBOOKS_AUTH: 'on', FREEBOOKS_ROUTES_FILE: ROUTES_FILE } });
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

test('no route answers before the sign-in gate, except the open ones', () => {
  const table = JSON.parse(require('fs').readFileSync(ROUTES_FILE, 'utf8'));
  const gate = table.find((l) => l.name === 'signinGate');
  assert.ok(gate, 'the gate is installed');
  const early = table.filter((l) => l.i < gate.i && l.path);
  assert.deepEqual(early.map((l) => l.path), [], 'routes registered before the gate');
  assert.ok(table.filter((l) => l.path).length > 20, 'the table lists the routes');
});

test('an owner sets a temporary password and disables a person', async () => {
  const s = cookieOf(await post('/login', { email: OWNER, password: 'another long passphrase', next: '/' }));
  const act = (a, b) => action(s, a, { companyId: 'AUT', ...b });
  assert.equal((await act('permissions.upsert', { email: 'clerk@example.com', role: 'data_entry' })).status, 200);
  let list = (await (await act('permissions.list')).json()).data;
  assert.equal(list.find((r) => r.email === 'clerk@example.com').signin, 'none');
  assert.equal(list.filter((r) => r.email === OWNER).length, 1, 'one row per person');

  const r = await act('users.set_password', { email: 'clerk@example.com' });
  const temp = (await r.json()).data.password;
  assert.ok(temp && temp.length >= 10);
  let c = await post('/login', { email: 'clerk@example.com', password: temp, next: '/' });
  assert.equal(c.headers.get('location'), '/change-password', 'must choose their own first');
  const clerk = cookieOf(c);
  assert.equal((await action(clerk, 'company.list', { companyId: 'AUT' })).status, 403, 'nothing else until then');

  assert.equal((await act('users.disable', { email: OWNER })).status, 400, 'not yourself');
  assert.equal((await act('users.disable', { email: 'clerk@example.com' })).status, 200);
  assert.equal((await fetch(base + '/api/me', { headers: { Cookie: clerk } })).status, 401, 'signed out');
  c = await post('/login', { email: 'clerk@example.com', password: temp, next: '/' });
  assert.equal(c.status, 401, 'a disabled person cannot sign in');
  list = (await (await act('permissions.list')).json()).data;
  assert.equal(list.find((r) => r.email === 'clerk@example.com').signin, 'disabled');
  assert.equal((await act('users.disable', { email: 'clerk@example.com', disabled: false })).status, 200);
});

// ── Two-step sign-in (#349) ─────────────────────────────────────────────────
const crypto = require('crypto');
function totp(key, offset = 0) {
  const B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0; const out = [];
  for (const c of key.replace(/\s/g, '')) { val = (val << 5) | B.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = crypto.createHmac('sha1', Buffer.from(out)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const OWNER_PW = 'another long passphrase';
async function signInOwner() {
  let r = await post('/login', { email: OWNER, password: OWNER_PW, next: '/' });
  if (r.status === 429) { await new Promise((res) => setTimeout(res, 2100)); r = await post('/login', { email: OWNER, password: OWNER_PW, next: '/' }); }
  return r;
}

test('two-step: set up with a code, then sign-in asks for it; codes and recovery codes work once', async () => {
  const s = cookieOf(await signInOwner());
  let r = await page('/two-step', s);
  const html = await r.text();
  assert.match(html, /<svg/, 'a QR code is drawn');
  const key = /user-select:all">([A-Z2-7 ]+)</.exec(html)[1];
  r = await post('/two-step', { do: 'confirm', code: '000000' === totp(key) ? '111111' : '000000' }, s);
  assert.equal(r.status, 400, 'a wrong first code does not turn it on');
  const first = totp(key);
  r = await post('/two-step', { do: 'confirm', code: first }, s);
  assert.equal(r.status, 200);
  const codes = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(await r.text())[1].match(/[a-z0-9]{5}-[a-z0-9]{5}/g);
  assert.equal(codes.length, 10, 'ten recovery codes');

  r = await signInOwner();
  assert.equal(r.status, 303);
  assert.match(r.headers.get('location'), /^\/login\/code/);
  assert.equal(r.headers.get('set-cookie').includes('fb_session'), false, 'no session yet');
  const pend = cookieOf(r);
  assert.equal((await fetch(base + '/api/me', { headers: { Cookie: pend } })).status, 401, 'the pending step is not a session');
  r = await post('/login/code', { code: first, next: '/' }, pend);
  assert.equal(r.status, 401, 'a code already used does not work again');
  r = await post('/login/code', { code: codes[0], next: '/' }, pend);
  assert.equal(r.status, 303, 'a recovery code works');
  const s2 = cookieOf(r);
  assert.equal((await (await fetch(base + '/api/me', { headers: { Cookie: s2 } })).json()).data.email, OWNER);

  r = await signInOwner();
  r = await post('/login/code', { code: codes[0], next: '/' }, cookieOf(r));
  assert.equal(r.status, 401, 'a recovery code works once');

  // Turning it off needs the password.
  r = await post('/two-step', { do: 'off', password: 'not it at all' }, s2);
  assert.equal(r.status, 400);
  r = await post('/two-step', { do: 'off', password: OWNER_PW }, s2);
  assert.equal(r.status, 303);
  r = await signInOwner();
  assert.equal(r.headers.get('location'), '/', 'password alone again');
});

test('two-step: five wrong codes ask for the password again; an owner turns it off for someone else', async () => {
  const s = cookieOf(await signInOwner());
  const act = (a, b) => action(s, a, { companyId: 'AUT', ...b });
  // The clerk from the earlier test: a fresh temporary password, then their own.
  const temp = (await (await act('users.set_password', { email: 'clerk@example.com' })).json()).data.password;
  let c = cookieOf(await post('/login', { email: 'clerk@example.com', password: temp, next: '/' }));
  const CPW = 'clerk long passphrase';
  assert.equal((await post('/change-password', { password: CPW, password2: CPW }, c)).status, 303);
  const key = /user-select:all">([A-Z2-7 ]+)</.exec(await (await page('/two-step', c)).text())[1];
  assert.equal((await post('/two-step', { do: 'confirm', code: totp(key) }, c)).status, 200);

  let list = (await (await act('permissions.list')).json()).data;
  assert.equal(list.find((r) => r.email === 'clerk@example.com').two_step, true);
  let r = await post('/login', { email: 'clerk@example.com', password: CPW, next: '/' });
  const pend = cookieOf(r);
  for (let i = 0; i < 4; i++) assert.equal((await post('/login/code', { code: '12345a' }, pend)).status, 401);
  r = await post('/login/code', { code: '12345a' }, pend);
  assert.match(r.headers.get('location'), /^\/login\?/, 'back to the password');

  assert.equal((await act('users.two_step_off', { email: OWNER })).status, 400, 'not yourself');
  assert.equal((await act('users.two_step_off', { email: 'clerk@example.com' })).status, 200);
  r = await post('/login', { email: 'clerk@example.com', password: CPW, next: '/' });
  assert.equal(r.headers.get('location'), '/', 'password alone after the owner turned it off');
});

test('the security log lists sign-ins, failures and changes with the address (#341)', async () => {
  const s = cookieOf(await signInOwner());
  const r = await action(s, 'users.security_log', { companyId: 'AUT' });
  assert.equal(r.status, 200);
  const rows = (await r.json()).data;
  const has = (ev, about) => rows.some((x) => x.event === ev && (!about || x.about === about));
  for (const ev of ['owner_created', 'login', 'login_failed', 'logout', 'password_changed', 'two_step_on', 'two_step_off', 'temp_password', 'user_disabled', 'access_changed', 'signin_settings', 'rate_limited']) {
    assert.ok(has(ev), 'logged: ' + ev);
  }
  assert.ok(has('login_failed', 'nobody@example.com'), 'a failure for an unknown email names the email tried');
  assert.ok(rows.every((x) => x.ip), 'every row has the address');
  assert.ok(new Date(rows[0].at) >= new Date(rows[rows.length - 1].at), 'newest first');
  // Five failures for one email in an hour ring the bell.
  const n = await action(s, 'notifications.list', { companyId: 'AUT' });
  assert.match(JSON.stringify(await n.json()), /failed or blocked sign-ins for boss@example\.com/);
});

test('a voucher records who posted it: the signed-in person, whatever the request claims (#325)', async () => {
  const s = cookieOf(await signInOwner());
  const act = (a, b) => action(s, a, { companyId: 'AUT', ...b });
  assert.equal((await act('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } })).status, 200);
  const r = await act('journal.post', { userEmail: 'someone-else@example.com', lines: [
    { date: TD.day21, account_code: '6110', debit: 50, credit: 0, description: 'who' },
    { date: TD.day21, account_code: '1930', debit: 0, credit: 50, description: 'who' },
  ] });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  const g = await (await act('journal.get', { batchId: body.data.batchId })).json();
  assert.equal(g.data[0]._origin.createdBy, OWNER);
});
