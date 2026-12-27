'use strict';
/**
 * freeBooks — Express API entry point
 *
 * Single POST endpoint that routes to action handlers.
 * Same route signatures as the original Cloud Function.
 */

try { process.loadEnvFile(); } catch (e) { if (e.code !== 'ENOENT') throw e; }   // .env in the current folder, if any; the environment wins

const express = require('express');
const { randomUUID: uuid } = require('crypto');

const { checkPermission, resolveActor, resolveToken, remoteTokenRequired, ROLE_HIERARCHY } = require('./auth');
const { handleJournal } = require('./journal');
const { handleInbox } = require('./inbox');
const { handleBank } = require('./bank');
const { handleBills } = require('./bills');
const { handlePartners } = require('./partners');
const { handleViews } = require('./views');
const { handleReports, mountReportRoutes } = require('./reports');
const { handleVat } = require('./vat');
const { handleWht } = require('./wht');
const { handleFx, providerExists, listProviderIds, MANUAL_PROVIDER, backfillPeriod } = require('./fx');
const { handleSetup, ensureVatCodes } = require('./setup');
const { handleAttachments } = require('./attachments');
const { handleEvents, emitEvent } = require('./events');
const { handleTokens } = require('./tokens');
const { handleSie } = require('./sie-import');
const { handlePeriodsService } = require('./periods-page-service');
const { handleNotifications } = require('./notifications');
const { contactAttributesFor } = require('./jurisdiction-packs');
const { getDb, ensureDb, query, exec, bulkInsert } = require('./db');
const { auditCall } = require('./audit');
const { detectMappingConflicts } = require('./mapping-utils');
const { centersEnabled } = require('./centers');
const PORT = process.env.PORT || 3000;
// Bind address: loopback-only by default (the safe posture). Set
// FREEBOOKS_BIND to a LAN/Tailscale interface IP for the two-server
// deployment (pair with FREEBOOKS_AUTH_MODE=token-remote — never bind a
// public interface without it; spec §2.5).
const HOST = process.env.FREEBOOKS_BIND || '127.0.0.1';

// Auth mode: 'trust' (default, install-level) | 'token-remote' (non-loopback
// clients must present a valid Bearer token — the two-server deployment mode).
const AUTH_MODE = String(process.env.FREEBOOKS_AUTH_MODE || 'trust').trim();

// P1-1: action metadata is the single source of truth — roles, idempotency,
// mutability/audit behavior, and param schemas all live in action-catalog.js
// and are served to agents at GET /api/actions.
const { ACTIONS } = require('./action-catalog');

const ACTION_ROLES = Object.fromEntries(
  Object.entries(ACTIONS).map(([name, meta]) => [name, meta.role])
);

const app = express();
// #336: freeBooks speaks plain HTTP on this computer; a reverse proxy on the
// same computer adds HTTPS (docs/remote-access.md). Its X-Forwarded-* headers
// are believed only when it connects over loopback, so req.secure and req.ip
// are the browser's, and nobody else can claim HTTPS or an address.
app.set('trust proxy', 'loopback');
// Security headers on every answer (#338, #350). Scripts: this server's files
// and inline blocks carrying the response's nonce; no inline handlers.
// Everything else comes from this server only. Same-origin frames are used
// (report previews), so frame-ancestors is 'self'. File downloads set their
// own, stricter policy (file-safety.js).
const CSP = (nonce) => [
  "default-src 'self'", `script-src 'self' 'nonce-${nonce}'`, "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'", "frame-src 'self' blob:",
  "object-src 'none'", "frame-ancestors 'self'", "base-uri 'none'", "form-action 'self'",
].join('; ');
// #350: no inline script runs unless it carries this response's nonce, and
// no inline event handler runs at all (markup uses data-onclick, fb-core.js).
// Every <script> in an HTML page gets the nonce as the page is sent.
app.use((req, res, next) => {
  const nonce = require('crypto').randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;
  res.setHeader('Content-Security-Policy', CSP(nonce));
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body === 'string' && /^\s*<!doctype html|<html/i.test(body.slice(0, 200))) {
      body = body.replace(/<script(?![^>]*\bnonce=)(?=[\s>])/gi, `<script nonce="${nonce}"`);
    }
    return send(body);
  };
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// No CORS: only the app's own pages call its API, from its own address.
// requestGuard refuses other host names (DNS rebinding) and requests a
// browser sends from other websites (security.js, 2026-12-11).
app.use(require('./security').requestGuard({ bind: HOST }));
// ── Sign-in (docs/sign-in-spec.md; #334, #335, #346) ──────────────────────
// Every request comes from a signed-in person (session cookie), an API token,
// or nobody. Off only with FREEBOOKS_AUTH=off and only when freeBooks listens
// on this computer alone (checked at start).
const signin = require('./signin');
const limits = require('./limits');
const AUTH_OFF = String(process.env.FREEBOOKS_AUTH || '').toLowerCase() === 'off'
  || String(process.env.FREEBOOKS_AUTH_MODE || '').trim() === 'trust';
const LOOPBACK_BIND = ['127.0.0.1', '::1', 'localhost'].includes(HOST);
if (AUTH_OFF && !LOOPBACK_BIND) {
  console.error(`freeBooks: sign-in can only be turned off (FREEBOOKS_AUTH=off) when freeBooks listens on this computer only; FREEBOOKS_BIND is ${HOST}.`);
  process.exit(1);
}
if (!LOOPBACK_BIND) {
  console.warn(`freeBooks: listening on ${HOST} over plain HTTP. Passwords and books cross the network unencrypted; put HTTPS in front (docs/remote-access.md).`);
}
// #333: the person's language for everything below (cookie fb_lang, else the
// browser's); page builders call i18n.t() without passing it around.
const i18n = require('./i18n');
const { t, tn, te } = i18n;
app.use(i18n.middleware);
const OPEN_PATHS = new Set(['/login', '/login/code', '/logout', '/setup', '/health', '/favicon.ico']);
const isLoopbackReq = (req) => require('./auth').isLoopbackRequest(req);
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use(async function signinGate(req, res, next) {
  if (AUTH_OFF) { req.fbAuth = 'off'; return next(); }
  if (OPEN_PATHS.has(req.path) || req.path.startsWith('/public/')) return next();
  const wantsPage = req.method === 'GET' && !req.path.startsWith('/api/') && /text\/html/.test(req.get('Accept') || '');
  try {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
    if (m) {
      // The admin endpoints check their own token (FREEBOOKS_ADMIN_TOKEN).
      if (req.path.startsWith('/api/admin/') && process.env.FREEBOOKS_ADMIN_TOKEN) return next();
      // #339: an address that keeps guessing tokens is slowed down.
      const tw = limits.badTokenWait(req.ip);
      if (tw) return limits.tooMany(res, tw, `Too many invalid API tokens. Wait ${tw} seconds.`);
      const t = await require('./auth').resolveToken(m[1].trim());
      if (!t) limits.badToken(req.ip);
      if (!t) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: t('Invalid or revoked API token') } });
      req.fbUser = t.email; req.fbAuth = 'token';
      return next();
    }
    const sess = await signin.resolveSession(signin.readCookie(req));
    if (sess) {
      req.fbUser = sess.email; req.fbAuth = 'session';
      if (sess.mustChange && req.path !== '/change-password') {
        return wantsPage ? res.redirect('/change-password') : res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: t('Change your password first') } });
      }
      return next();
    }
    if (wantsPage) {
      if (!(await signin.hasAccounts())) return res.redirect('/setup');
      return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    }
    return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: t('Sign in first') } });
  } catch (e) { next(e); }
});
// #339: a generous per-caller budget for the API (after the gate: it knows who).
app.use(limits.apiRate);
// #333: the browser's language pack (window.FB_STRINGS), loaded before fb-core.
app.get('/locales/active.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/javascript').send(i18n.clientScript(req.lang));
});

const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) && !/[\r\n\\]/.test(n) ? n : '/');
app.get('/login', async (req, res) => {
  if (AUTH_OFF) return res.redirect('/');
  if (!(await signin.hasAccounts())) return res.redirect('/setup');
  res.type('html').send(require('./pages/signin').loginPage({ next: safeNext(req.query.next) }));
});
app.post('/login', async (req, res) => {
  const { loginPage } = require('./pages/signin');
  const next = safeNext(req.body.next);
  try {
    const u = await signin.signIn(req.body.email, req.body.password, req.ip);
    const secLog = require('./security-log').logSecurity;
    // Two-step (#349): the password is right; the code comes next.
    if (await twoStep.isOn(u.email)) {
      const pid = twoStep.startPending(u.email, u.mustChange);
      res.setHeader('Set-Cookie', `${twoStep.PENDING_COOKIE}=${pid}; HttpOnly; SameSite=Strict; Path=/login; Max-Age=300${req.secure ? '; Secure' : ''}`);
      return res.redirect(303, '/login/code?next=' + encodeURIComponent(next));
    }
    const id = await signin.createSession(u.email, req.get('User-Agent'));
    await secLog('login', { req, about: u.email });
    res.setHeader('Set-Cookie', signin.sessionCookie(req, id));
    res.redirect(303, u.mustChange ? '/change-password' : next);
  } catch (e) {
    // #341: failed and slowed-down sign-ins are security events.
    await require('./security-log').logSecurity(e.code === 'RATE_LIMITED' ? 'rate_limited' : 'login_failed', { req, about: signin.norm(req.body.email) || null });
    res.status(e.code === 'RATE_LIMITED' ? 429 : 401).type('html').send(loginPage({ next, email: req.body.email, error: e.message }));
  }
});
const twoStep = require('./two-step');
app.get('/login/code', (req, res) => {
  if (AUTH_OFF) return res.redirect('/');
  if (!twoStep.getPending(signin.readCookie(req, twoStep.PENDING_COOKIE))) return res.redirect('/login');
  res.type('html').send(require('./pages/signin').codePage({ next: safeNext(req.query.next) }));
});
app.post('/login/code', async (req, res) => {
  const { codePage } = require('./pages/signin');
  const next = safeNext(req.body.next);
  const pid = signin.readCookie(req, twoStep.PENDING_COOKIE);
  const p = twoStep.getPending(pid);
  if (!p) return res.redirect(303, '/login?next=' + encodeURIComponent(next));
  if (!(await twoStep.verify(p.email, req.body.code))) {
    // Five wrong codes and the password is asked again (it has its own brakes).
    await require('./security-log').logSecurity('login_code_failed', { req, about: p.email });
    if (++p.tries >= 5) { twoStep.endPending(pid); return res.redirect(303, '/login?next=' + encodeURIComponent(next)); }
    return res.status(401).type('html').send(codePage({ next, error: t('That code is not right. Codes change every 30 seconds.') }));
  }
  twoStep.endPending(pid);
  const id = await signin.createSession(p.email, req.get('User-Agent'));
  await require('./security-log').logSecurity('login', { req, about: p.email, detail: { twoStep: 'yes' } });
  res.setHeader('Set-Cookie', [signin.sessionCookie(req, id), `${twoStep.PENDING_COOKIE}=; HttpOnly; SameSite=Strict; Path=/login; Max-Age=0`]);
  res.redirect(303, p.mustChange ? '/change-password' : next);
});
// Set up or turn off two-step for yourself (from the account menu).
app.get('/two-step', async (req, res) => {
  const pg = require('./pages/signin');
  if (AUTH_OFF || req.fbAuth !== 'session') return res.redirect('/');
  if (await twoStep.isOn(req.fbUser)) return res.type('html').send(pg.twoStepOnPage({ left: await twoStep.recoveryLeft(req.fbUser) }));
  const secret = await twoStep.begin(req.fbUser);
  res.type('html').send(pg.twoStepSetupPage({ secret, qr: twoStep.qrSvg(twoStep.otpauthUri(req.fbUser, secret)) }));
});
app.post('/two-step', async (req, res) => {
  const pg = require('./pages/signin');
  if (AUTH_OFF || req.fbAuth !== 'session') return res.redirect(303, '/');
  const email = req.fbUser;
  if (req.body.do === 'confirm') {
    const codes = await twoStep.confirm(email, req.body.code);
    if (!codes) {
      const [u] = await query(`SELECT totp_secret FROM users WHERE email = @e`, { e: email });
      if (!u || !u.totp_secret) return res.redirect(303, '/two-step');
      return res.status(400).type('html').send(pg.twoStepSetupPage({ secret: u.totp_secret, qr: twoStep.qrSvg(twoStep.otpauthUri(email, u.totp_secret)),
        error: 'That code is not right. Check the phone’s clock, and type the code the app shows now.' }));
    }
    await signin.endOtherSessions(email, signin.readCookie(req));
    console.log(`[signin] ${email} turned on two-step sign-in`);
    await require('./security-log').logSecurity('two_step_on', { req, about: email });
    return res.type('html').send(pg.recoveryCodesPage({ codes }));
  }
  if (req.body.do === 'off') {
    const u = await signin.getUser(email);
    if (!signin.verifyPassword(req.body.password, u && u.password_hash)) {
      return res.status(400).type('html').send(pg.twoStepOnPage({ left: await twoStep.recoveryLeft(email), error: t('The password is not right.') }));
    }
    await twoStep.turnOff(email);
    console.log(`[signin] ${email} turned off two-step sign-in`);
    await require('./security-log').logSecurity('two_step_off', { req, about: email });
    return res.redirect(303, '/two-step');
  }
  res.redirect(303, '/two-step');
});
app.all('/logout', async (req, res) => {
  try {
    const sid = signin.readCookie(req);
    const who = sid && await signin.resolveSession(sid);
    await signin.endSession(sid);
    if (who) await require('./security-log').logSecurity('logout', { req, about: who.email });
  } catch (e) { /* gone anyway */ }
  res.setHeader('Set-Cookie', signin.clearCookie());
  res.redirect(303, AUTH_OFF ? '/' : '/login');
});
async function existingOwnerEmail() {
  const r = await query(`SELECT email FROM user_permissions WHERE role = 'owner' ORDER BY granted_at LIMIT 1`).catch(() => []);
  return r[0] ? r[0].email : '';
}
app.get('/setup', async (req, res) => {
  if (AUTH_OFF || (await signin.hasAccounts())) return res.redirect('/');
  res.type('html').send(require('./pages/signin').setupPage({ email: await existingOwnerEmail(), needCode: !isLoopbackReq(req) }));
});
app.post('/setup', async (req, res) => {
  const { setupPage } = require('./pages/signin');
  if (AUTH_OFF || (await signin.hasAccounts())) return res.redirect(303, '/');
  const needCode = !isLoopbackReq(req);
  if (needCode && limits.setupTry(req.ip)) return res.status(429).type('html').send(setupPage({ email: req.body.email, needCode, error: t('Too many tries. Wait 15 minutes and try again.') }));
  const again = (error) => res.status(400).type('html').send(setupPage({ email: req.body.email, needCode, error }));
  if (needCode && String(req.body.code || '').trim() !== signin.SETUP_CODE) return again(t('That setup code is not right. It is printed in freeBooks’ terminal or log.'));
  if (req.body.password !== req.body.password2) return again(t('The two passwords are not the same.'));
  try {
    const email = await signin.createOwner(req.body.email, req.body.password);
    const id = await signin.createSession(email, req.get('User-Agent'));
    res.setHeader('Set-Cookie', signin.sessionCookie(req, id));
    console.log(`[signin] owner account created: ${email}`);
    await require('./security-log').logSecurity('owner_created', { req, about: email });
    res.redirect(303, '/');
  } catch (e) { again(e.message); }
});
app.get('/change-password', async (req, res) => {
  if (AUTH_OFF) return res.redirect('/');
  const u = await signin.getUser(req.fbUser);
  res.type('html').send(require('./pages/signin').changePasswordPage({ forced: !!(u && u.must_change_password) }));
});
app.post('/change-password', async (req, res) => {
  const { changePasswordPage } = require('./pages/signin');
  if (AUTH_OFF) return res.redirect(303, '/');
  const u = await signin.getUser(req.fbUser);
  const forced = !!(u && u.must_change_password);
  const again = (error) => res.status(400).type('html').send(changePasswordPage({ forced, error }));
  if (!forced && !signin.verifyPassword(req.body.current, u && u.password_hash)) return again(t('The current password is not right.'));
  if (req.body.password !== req.body.password2) return again(t('The two new passwords are not the same.'));
  const rule = signin.checkPasswordRules(req.body.password);
  if (rule) return again(rule);
  await signin.setPassword(req.fbUser, req.body.password);
  await signin.endOtherSessions(req.fbUser, signin.readCookie(req));
  await require('./security-log').logSecurity('password_changed', { req, about: req.fbUser });
  res.redirect(303, '/');
});
// Who is signed in (the topbar's user menu).
app.get('/api/me', (req, res) => res.json({ ok: true, data: { email: req.fbUser || null, auth: req.fbAuth || 'off' } }));

// JSON bodies: 1 MB; 50 MB only for actions that carry a file, two at a time (#339).
app.use(limits.jsonBody);

// ── P0-2: Unified error envelope ─────────────────────────────────────────────
// All failure paths in the /api dispatch flow return:
//   { ok: false, error: { code, message, details? } }
// with an HTTP status derived from the error code.
const ERROR_STATUS = {
  INVALID_INPUT: 400,
  VALIDATION: 400,
  INVALID_ACCOUNT: 400,
  INVALID_PARTNER_TYPE: 400,
  UNKNOWN_ACTION: 400,
  PERIOD_UNDEFINED: 400,
  INVALID_STATE: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  UNAUTHENTICATED: 401,
  DUPLICATE: 409,
  CONFLICT: 409,
  INVALID_STATUS: 409,
  ALREADY_REVERSED: 409,
  REFERENTIAL_INTEGRITY: 409,
  DUPLICATE_CODE: 409,
  PERIOD_LOCKED: 409,
  SIE_PARSE: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
};

function statusForCode(code) {
  return ERROR_STATUS[code] || 500;
}

function fail(res, code, message, details) {
  // #333: the message in the person's language; the English one stays as en
  // for code that checks the wording. message may be the Error itself (te()).
  const en = message && typeof message === 'object' ? message.message : message;
  const shown = message ? i18n.tErr(message) : t('Internal error');
  const error = { code: code || 'INTERNAL', message: shown };
  if (en && en !== shown) error.en = en;
  if (details !== undefined) error.details = details;
  return res.status(statusForCode(error.code)).json({ ok: false, error });
}

// ── P0-4: audit coverage ─────────────────────────────────────────────────────
// Derived from the catalog: mutating actions are audited unless audit:false.
function isAuditableAction(action) {
  const meta = ACTIONS[action];
  return !!meta && meta.mutating === true && meta.audit !== false;
}

// ── P0-1: Idempotency ────────────────────────────────────────────────────────
// Posting actions that must be safe to retry. When the client supplies an
// Idempotency-Key (header, or body.idempotencyKey fallback), the first
// response is persisted in idempotency_keys and identical retries replay it
// instead of re-executing the posting action.
const IDEMPOTENT_ACTIONS = new Set(
  Object.keys(ACTIONS).filter((name) => ACTIONS[name].idempotent === true)
);

/**
 * Wrap res.status / res.json / res.end so the final status + payload of a
 * first-time (MISS) idempotent request is captured and written to
 * idempotency_keys BEFORE the response is sent. Responses with status >= 500
 * are never stored (they are safe to retry). Generic at the dispatch level:
 * covers both the res.end(JSON-string) success path and the
 * res.status(...).json(...) error path used by handleApiRequest.
 */
function wrapIdempotentResponse(res, key, action, companyId) {
  let capturedStatus = 200;
  let persistStarted = false; // res.json → res.send → this.end: persist exactly once
  const origStatus = res.status.bind(res);
  const origJson = res.json.bind(res);
  const origEnd = res.end.bind(res);

  res.status = function (code) {
    capturedStatus = code;
    return origStatus(code);
  };

  async function persist(rawJson) {
    if (persistStarted) return;
    persistStarted = true;
    // Only persist 2xx successes. 4xx failures are deterministic and free to
    // re-execute — storing them would replay a stale error after the client
    // fixes the payload and retries with the same key. >=500 stays retryable.
    if (capturedStatus >= 300) return;
    try {
      await exec(
        `INSERT INTO idempotency_keys (key, action, company_id, http_status, response_json)
         VALUES (@key, @action, @companyId, @status, @json)`,
        { key, action, companyId: companyId || null, status: capturedStatus, json: rawJson }
      );
    } catch (err) {
      // Concurrent same-key race or DB hiccup — log; the response is still sent.
      console.error(`Idempotency persist failed for key '${key}' (${action}):`, err.message);
    }
  }

  res.json = function (payload) {
    let raw = null;
    try { raw = JSON.stringify(payload); } catch { raw = null; }
    const send = () => origJson(payload);
    return raw === null ? send() : persist(raw).then(send, send);
  };

  res.end = function (chunk, encoding) {
    const raw = typeof chunk === 'string' ? chunk
      : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : null);
    const send = () => origEnd(chunk, encoding);
    return raw === null ? send() : persist(raw).then(send, send);
  };
}

// Serve static files from db directory (e.g., currencies.json)
const path = require('path');
// Only the currency list pages fetch — not the whole db/ source folder.
app.get('/db/currencies.json', (_req, res) => res.sendFile(path.join(__dirname, '../../db/currencies.json')));
app.use('/public', express.static(path.join(__dirname, '../public'), {
  // maxAge 0 + etag: browser revalidates every load (304 when unchanged) —
  // JS/CSS can never drift out of sync with the server-rendered HTML that
  // references it. Long maxAge here caused stale-fb-core.js bugs in dev.
  maxAge: 0,
  etag: true,
}));

const APP_VERSION = require('../../package.json').version;
// `instance` echoes FREEBOOKS_INSTANCE_ID when set, so test harnesses can
// confirm they reached the server they started (not one on a reused port).
app.get('/health', (_req, res) => res.json({ ok: true, service: 'freebooks-api', version: APP_VERSION,
  ...(process.env.FREEBOOKS_INSTANCE_ID ? { instance: process.env.FREEBOOKS_INSTANCE_ID } : {}) }));

// P1-1: machine-readable action catalog — agent self-discovery.
app.get('/api/actions', (_req, res) => res.json({ ok: true, actions: ACTIONS }));

// Mount HTML report routes (GET /  /:company  /api/:company/report  etc.)
mountReportRoutes(app);

// #331: install-wide information for Settings → Backups — version and update,
// backups. Not about a company, but asked for from one (role checks apply).
// A restore, a backup download or moving the backups replaces or carries
// every company's books: a signed-in user must own all of them (or '*').
async function ownsAllCompanies(email) {
  if (!email || require('./auth').isLocalIdentity(email)) return true;   // install-level trust (no sign-in)
  const { query } = require('./db');
  const missing = await query(
    `SELECT DISTINCT c.company_id FROM companies c
     WHERE NOT EXISTS (SELECT 1 FROM user_permissions p WHERE p.email = @e AND p.role = 'owner' AND (p.company_id = c.company_id OR p.company_id = '*'))`,
    { e: email });
  return missing.length === 0;
}
const ALL_OWNER = (what) => Object.assign(te('{what} covers every company’s books: only someone who owns all of them can do it', { what }), { code: 'FORBIDDEN' });

async function handleSystem(ctx, action) {
  const backups = require('./backups');
  const updates = require('./update-check');
  if (action === 'system.status') {
    let attachmentsRoot = '';
    try { attachmentsRoot = require('./attachments').ATTACHMENTS_ROOT || ''; } catch (e) { /* optional */ }
    return { version: APP_VERSION, update: updates.status(), backups: backups.backupStatus(), attachmentsRoot };
  }
  if (action === 'system.backup_now') {
    const b = await backups.backupNow();
    return { backup: b, backups: backups.backupStatus() };
  }
  if (action === 'system.update_check') return { update: await updates.checkForUpdate() };
  // Settings → Backups as an attribute grid (same edit/write cycle as the
  // Company and Extensions tabs).
  if (action === 'system.attr.list') {
    const b = backups.backupStatus();
    const envNote = t('Set by the server’s environment, so it can’t be changed here.');
    const rows = [];
    rows.push(
      { key: 'backup_frequency', label: 'Back up', type: 'Choice', readonly: b.frequencyFromEnv, value: b.frequency,
        display: { daily: 'Every day', weekly: 'Every week', monthly: 'Every month', off: 'Off' }[b.frequency],
        hint: b.frequencyFromEnv ? envNote : (b.lastError ? t('The last backup failed: {error}', { error: b.lastError }) : t('A copy of the whole database and its documents.')),
        editor: { type: 'select', options: [{ value: 'daily', label: 'Every day' }, { value: 'weekly', label: 'Every week' }, { value: 'monthly', label: 'Every month' }, { value: 'off', label: 'Off' }] } },
      { key: 'backup_start', label: 'Starting', type: 'Date', readonly: b.frequencyFromEnv, value: b.startDate || '',
        display: b.startDate || 'Today',
        hint: 'Weekly backups run on this date’s weekday, monthly ones on its day of the month.', editor: { type: 'date' } },
      { key: 'backup_time', label: 'At', type: 'Time', readonly: b.frequencyFromEnv, value: b.time, display: b.time,
        hint: 'Time of day, on this computer’s clock. A backup missed while freeBooks was off is taken when it starts.', editor: { type: 'time' } },
      { key: 'backup_keep', label: 'Keep', type: 'Number', readonly: b.keepFromEnv, value: b.keep, display: tn('{n} newest|{n} newest', b.keep),
        hint: b.keepFromEnv ? envNote : t('How many backups to keep (1–365); older ones are deleted.'), editor: { type: 'number' } },
      { key: 'backup_dir', label: 'Backup folder', type: 'Folder', readonly: b.dirFromEnv, value: b.dir,
        display: b.dir,
        hint: b.dirFromEnv ? envNote : t('Backups on the same disk as your books don’t survive a disk failure: choose a folder on an external drive, a NAS, or one Dropbox, iCloud or OneDrive keeps in sync, or download a backup now and then. Empty = the default folder. Backups already made stay where they are.'),
        editor: { type: 'text' } },
    );
    return rows;
  }
  // Sign-in settings (Settings → Access): how long a session lasts.
  if (action === 'system.signin.list') {
    const st = signin.getSettings();
    if (AUTH_OFF) return [{ key: 'signin_off', label: 'Sign-in', type: 'Text', readonly: true, value: 'off',
      display: 'Off — everyone who can open freeBooks on this computer is owner',
      hint: 'FREEBOOKS_AUTH=off. Roles below apply only to API tokens and the agent.' }];
    return [
      { key: 'idle_hours', label: 'Sign out after unused', type: 'Number', value: st.idleHours, display: tn('{n} hour|{n} hours', st.idleHours),
        hint: 'A browser that hasn’t been used this long must sign in again (1–720).', editor: { type: 'number' } },
      { key: 'max_days', label: 'Sign out after in all', type: 'Number', value: st.maxDays, display: tn('{n} day|{n} days', st.maxDays),
        hint: 'However much it is used, a sign-in lasts at most this long (1–365).', editor: { type: 'number' } },
    ];
  }
  if (action === 'system.signin.save') {
    if (AUTH_OFF) throw Object.assign(new Error('Sign-in is off'), { code: 'INVALID_INPUT' });
    if (!(await ownsAllCompanies(ctx.userEmail))) throw ALL_OWNER('How long sign-ins last');
    const { key, value } = ctx.body;
    if (key === 'idle_hours') return signin.setSettings({ idleHours: Number(value) });
    if (key === 'max_days') return signin.setSettings({ maxDays: Number(value) });
    throw Object.assign(te('Unknown setting: {key}', { key }), { code: 'INVALID_INPUT' });
  }
  if (action === 'system.attr.save') {
    const { key, value } = ctx.body;
    const map = { backup_frequency: 'frequency', backup_keep: 'keep', backup_dir: 'dir', backup_start: 'startDate', backup_time: 'time' };
    if (!map[key]) throw Object.assign(te('Unknown setting: {key}', { key }), { code: 'INVALID_INPUT' });
    return handleSystem({ ...ctx, body: { [map[key]]: value } }, 'system.backup_settings');
  }
  if (action === 'system.backup_settings') {
    if (ctx.body.dir !== undefined && !(await ownsAllCompanies(ctx.userEmail))) throw ALL_OWNER('Choosing where backups go');
    const before = backups.backupStatus().dir;
    let st = backups.setBackupSettings({ frequency: ctx.body.frequency, keep: ctx.body.keep, dir: ctx.body.dir, startDate: ctx.body.startDate, time: ctx.body.time });
    if (st.dir !== before) { await backups.backupNow(); st = backups.backupStatus(); }
    await backups.checkSameDisk();   // the new folder gets one right away
    return { backups: st };
  }
  if (action === 'system.restore') {
    // A restore replaces every company's books, so a signed-in user must be
    // owner of all of them (or of '*'), not just of the one they're in.
    if (!(await ownsAllCompanies(ctx.userEmail))) throw ALL_OWNER('Restoring');
    if (ctx.body.confirm !== ctx.body.name) throw Object.assign(new Error('Confirm the restore'), { code: 'INVALID_INPUT' });
    const r = await backups.restoreBackup(ctx.body.name);
    return { ...r, backups: backups.backupStatus() };
  }
  throw Object.assign(te('Unknown action: {action}', { action }), { code: 'INVALID_INPUT' });
}

// #341: which successful actions are security events, and what to note.
function securityEventFor(action, body, result, companyId) {
  const e = (x) => String(x || '').toLowerCase();
  switch (action) {
    case 'auth.token.create': return { event: 'token_created', about: e(body.email), detail: { label: body.label, tokenId: result && result.tokenId } };
    case 'auth.token.revoke': return { event: 'token_revoked', about: null, detail: { tokenId: body.tokenId } };
    case 'permissions.upsert': return { event: 'access_changed', about: e(body.email), detail: { company: companyId, role: body.role } };
    case 'permissions.delete': return { event: 'access_removed', about: e(body.email), detail: { company: companyId, tokensRevoked: result && result.tokensRevoked } };
    case 'users.set_password': return { event: 'temp_password', about: e(body.email), detail: {} };
    case 'users.disable': return { event: body.disabled === false || body.disabled === 'false' ? 'user_enabled' : 'user_disabled', about: e(body.email), detail: {} };
    case 'users.two_step_off': return { event: 'two_step_off', about: e(body.email), detail: { by: 'an owner' } };
    case 'system.signin.save': return { event: 'signin_settings', about: null, detail: { [body.key]: body.value } };
    case 'ai.attr.save':
      if (['llm_endpoint_url', 'llm_vision_endpoint_url', 'ai_provider'].includes(body.key)) return { event: 'ai_settings', about: null, detail: { company: companyId, [body.key]: body.value } };
      if (['llm_api_key', 'llm_vision_api_key'].includes(body.key)) return body.value ? { event: 'ai_settings', about: null, detail: { company: companyId, [body.key]: 'changed' } } : null;
      return null;
    case 'posting_rules.attr.save':
      return body.key === 'fx_provider_api_key' && body.value ? { event: 'fx_key', about: null, detail: { company: companyId } } : null;
    default: return null;
  }
}

async function handleApiRequest(req, res) {
  try {
    const body = req.body;
    let { action, companyId } = body;
    // Who: the signed-in person or the token (sign-in gate above). A body
    // userEmail is believed only when sign-in is off (local, tests).
    let userEmail = req.fbAuth === 'off' ? body.userEmail : req.fbUser;
    // #325: sign-in off and no identity given → this computer's local user.
    if (req.fbAuth === 'off' && !userEmail && !(req.get('Authorization') || '')) userEmail = require('./auth').localIdentity();

    if (!action) return fail(res, 'INVALID_INPUT', 'Missing action');
    if (!action.startsWith('setup.') && !companyId) return fail(res, 'INVALID_INPUT', 'Missing companyId');

    const requiredRole = ACTION_ROLES[action];
    if (!requiredRole) return fail(res, 'INVALID_INPUT', te('Unknown action: {action}', { action }));

    // ── Per-actor API tokens (spec §2.6): a Bearer token authenticates the
    // caller. Valid token → identity comes from the token (body userEmail is
    // IGNORED — no mixed-identity requests). Invalid/revoked token → 401 and
    // NEVER a fall-back to self-asserted identity (downgrade hole). No token
    // → legacy install-level trust, unless FREEBOOKS_AUTH_MODE='token-remote'
    // and the client is non-loopback (the two-server deployment mode).
    const authz = req.get('Authorization') || '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authz);
    let tokenAuth = null;
    if (bearerMatch) {
      tokenAuth = await resolveToken(bearerMatch[1].trim());
      if (!tokenAuth) return fail(res, 'UNAUTHENTICATED', 'Invalid or revoked API token');
      userEmail = tokenAuth.email;
    } else if (remoteTokenRequired(AUTH_MODE, req)) {
      return fail(res, 'UNAUTHENTICATED', 'API token required for remote clients (FREEBOOKS_AUTH_MODE=token-remote)');
    }

    if (userEmail && !action.startsWith('setup.')) {
      const allowed = await checkPermission(userEmail, companyId, requiredRole);
      if (!allowed) return fail(res, 'FORBIDDEN', 'Insufficient permissions');
    }

    // ── A1 (§2.2/§2.3): actor resolution + default-deny whitelist guard ──
    // The actor class comes from the DB role, never from the request (an
    // agent cannot self-assert 'human'). Agents may read + propose only;
    // setup.* is unconditionally forbidden to agents (those actions skip
    // the role check today and must stay human-only), and any mutating
    // action outside AGENT_ALLOWED is FORBIDDEN. This runs BEFORE the
    // idempotency check so a rejected request never persists a response.
    // v1 whitelist: non-mutating actions pass naturally (mutating:false);
    // attachment.upload is admitted here; A3j (§4.3) adds journal.propose so
    // agents can prepare journal batches (never post — that's the human approve).
    // Phase B (agent-readiness-spec §2.3) admits six agent-writable actions:
    //   - attachment.upload   (feed intake — agent never touches disk)
    //   - journal.propose     (prepare batches — human approves to post)
    //   - matching_history.record (learning-store write — proposal outcomes)
    //   - mapping.suggest     (propose bank-mapping rules — human approves)
    //   - bill.create          (agent path saves a DRAFT; human posts via bill.post)
    //   - input_rejection.create (flag statement lines with missing critical data — human retries/discards)
    // Derived from the action catalog's agentWritable flag (single source of
    // truth — the A1 guard-matrix test derives its exclusion set from the same
    // flag, so the two cannot drift). See api/src/action-catalog.js.
    const AGENT_ALLOWED = new Set(Object.entries(ACTIONS).filter(([, m]) => m.agentWritable).map(([name]) => name));
    const actor = userEmail ? await resolveActor(userEmail, companyId) : { role: null, actorType: 'human' };
    const requestId = body.requestId || req.get('X-Request-Id') || null;
    if (actor.actorType === 'agent') {
      if (action.startsWith('setup.')) {
        return fail(res, 'FORBIDDEN', 'Agents may not run setup actions');
      }
      const meta = ACTIONS[action];
      const mutating = !!(meta && meta.mutating === true);
      if (mutating && !AGENT_ALLOWED.has(action)) {
        return fail(res, 'FORBIDDEN', 'Agents may not finalize or mutate master data');
      }
    }

    // P1-1: dispatch-level required-parameter validation from the catalog.
    // Fails fast with every missing field named — before the handler runs.
    const meta = ACTIONS[action];
    if (meta && meta.params) {
      const missing = Object.entries(meta.params)
        .filter(([name, p]) => p.required && (body[name] === undefined || body[name] === null))
        .map(([name]) => name);
      if (missing.length > 0) {
        return fail(res, 'INVALID_INPUT', te(missing.length > 1 ? 'Missing required parameters: {names}' : 'Missing required parameter: {names}', { names: missing.join(', ') }), { missing });
      }
      // P1-1 (strict): declared types are enforced, not advisory. Numeric
      // strings are accepted for 'number' (form-encoded callers) and coerced.
      const TYPE_CHECK = {
        string: (v) => typeof v === 'string',
        number: (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))),
        boolean: (v) => typeof v === 'boolean' || v === 'true' || v === 'false',
        object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
        array: (v) => Array.isArray(v),
        date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v),
      };
      const badType = Object.entries(meta.params)
        .filter(([name, p]) => {
          if (body[name] === undefined || body[name] === null) return false;
          // An optional date sent as '' means "no filter" — every dateFrom/
          // dateTo handler already does `if (dateFrom) { ... }` and has since
          // before this check existed (e.g. bills.js's listBillPayments/
          // listBills). A required date sent as '' still fails below, same
          // as any other bad date string.
          if (p.type === 'date' && body[name] === '' && !p.required) return false;
          return p.type && TYPE_CHECK[p.type] && !TYPE_CHECK[p.type](body[name]);
        })
        .map(([name, p]) => `${name} (expected ${p.type}, got ${Array.isArray(body[name]) ? 'array' : typeof body[name]})`);
      if (badType.length > 0) {
        return fail(res, 'INVALID_INPUT', te('Parameter type mismatch: {names}', { names: badType.join(', ') }), { typeMismatch: badType });
      }
    }

    // ── P0-1: idempotency check (dispatch-level, before handler execution) ──
    // Key from `Idempotency-Key` header, fallback body.idempotencyKey. No key
    // → normal execution (legacy behavior unchanged).
    const idemKeyRaw = req.get('Idempotency-Key') || body.idempotencyKey;
    const idemKey = idemKeyRaw != null && String(idemKeyRaw).trim() !== '' ? String(idemKeyRaw) : null;
    // Keys are namespaced per company (stored as 'company|key'): the table's PK
    // is on `key` alone, so scoping must live inside the stored value — a
    // company-scoped WHERE without this replays another company's response
    // (golden test 2026-07-29) and the unscoped INSERT then violates the PK.
    const scopedKey = idemKey && companyId ? `${companyId}|${idemKey}` : idemKey;
    if (scopedKey && IDEMPOTENT_ACTIONS.has(action)) {
      const existing = await query(
        `SELECT action, http_status, response_json FROM idempotency_keys WHERE key = @key`,
        { key: scopedKey }
      );
      if (existing.length > 0) {
        const row = existing[0];
        if (row.action !== action) {
          // Same key reused for a DIFFERENT action → hard conflict.
          return fail(res, 'IDEMPOTENCY_KEY_REUSED', te('Idempotency key \'{key}\' was already used for action \'{action}\'', { key: idemKey, action: row.action }));
        }
        // HIT → replay the stored response instead of re-executing.
        return res.status(row.http_status || 200).set('Idempotent-Replay', 'true').json(JSON.parse(row.response_json));
      }
      // MISS → capture + persist the first response before it is sent.
      wrapIdempotentResponse(res, scopedKey, action, companyId);
    }

    const ctx = { body, companyId, userEmail, actor, requestId, tokenAuth };
    let result;
    const [module] = action.split('.');

    switch (module) {
      case 'journal':     result = await handleJournal(ctx, action); break;
      case 'inbox':       result = await handleInbox(ctx, action); break;
      case 'bank':        result = await handleBank(ctx, action); break; // bank.match, bank.reconcile.*
      case 'bill':        result = await handleBills(ctx, action); break;
      case 'payment':     result = await handleBills(ctx, action); break; // payment.record — two-way-payments-prep, still lives in bills.js
      case 'partner':    result = await handlePartners(ctx, action); break;
      case 'view':        result = await handleViews(ctx, action); break; // P1-8 read models
      case 'report':      result = await handleReports(ctx, action); break;
      case 'vat':         result = await handleVat(ctx, action); break;
      case 'wht':         result = await handleWht(ctx, action); break;
      case 'fx':          result = await handleFx(ctx, action); break;
      case 'coa':         result = await handleCoa(ctx, action); break;
      case 'mapping':     result = await handleMapping(ctx, action); break;
      case 'matching_history': result = await handleMatchingHistory(ctx, action); break;
      case 'input_rejection':  result = await handleInputRejection(ctx, action); break;
      case 'calibration':      result = await handleCalibration(ctx, action); break;
      case 'center':      result = await handleCenter(ctx, action); break;
      case 'journals':   result = await handleJournals(ctx, action); break;
      case 'settings':
      case 'company':
      case 'period':
      case 'posting_rules':
      case 'ai':          result = await handleSettings(ctx, action); break;
      case 'invoicing':   result = await require('./invoicing').handleInvoicing(ctx, action); break;
      case 'invoice':     result = await require('./invoices').handleInvoices(ctx, action); break;
      case 'reminder':    result = await handlePeriodsService(ctx, action); break;
      case 'permissions': result = await handlePermissions(ctx, action); break;
      case 'users':       result = await handlePermissions(ctx, action); break;
      case 'setup':       result = await handleSetup(ctx, action); break;
      case 'diag':        result = await handleDiag(ctx, action); break;
      case 'attachment':  result = await handleAttachments(ctx, action); break;
      case 'orphan':      result = await require('./orphaned-files').handleOrphanedFiles(ctx, action); break;
      case 'event':       result = await handleEvents(ctx, action); break;
      case 'auth':        result = await handleTokens(ctx, action); break;
      case 'sie':         result = await handleSie(ctx, action); break;
      case 'notifications': result = await handleNotifications(ctx, action); break;
      case 'agent':       result = await handleAgent(ctx, action); break;
      case 'chat':        result = await require('./chat').handleChat(ctx, action); break;
      case 'onboarding':  result = await require('./onboarding').handleOnboarding(ctx, action); break;
      case 'system':      result = await handleSystem(ctx, action); break;
      default:
        return fail(res, 'INVALID_INPUT', te('Unknown module: {module}', { module }));
    }

    // P0-4: audit every mutating action after successful execution. Audit
    // failure is logged loudly but must not fail the business request.
    if (isAuditableAction(action)) {
      try {
        // setup.* actions run without a companyId by design (dispatch exempts
        // them). audit_log.company_id is NOT NULL, so the row was silently
        // dropped for every setup action — including setup.add_company, the
        // most audit-worthy event in the system (who created which company,
        // when, with what jurisdiction/currency). Derive the company being
        // created from the payload so the creation event is audited under it.
        // setup.init (schema bootstrap, no company anywhere) stays NULL and
        // remains intentionally unaudited.
        const auditCompanyId = companyId
          || (body && body.company && body.company.company_id)
          || null;
        await auditCall(auditCompanyId, action, userEmail || 'anonymous', body, { actorType: actor.actorType, requestId });
      } catch (auditErr) {
        console.error(`Audit log failed for action ${action}:`, auditErr.message);
      }
      // #341: the security-relevant ones also go to the security log.
      const ev = securityEventFor(action, body, result, companyId);
      if (ev) await require('./security-log').logSecurity(ev.event, { req, about: ev.about, by: userEmail || 'anonymous', detail: ev.detail });
    }

    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, data: result }, (_key, val) =>
      typeof val === 'bigint' ? Number(val) : val
    ));
  } catch (err) {
    console.error('Handler error:', err);
    fail(res, err.code || 'INTERNAL', err.message ? err : 'Internal error', err.details);
  }
}

app.post('/api', handleApiRequest);
app.post('/api/action', handleApiRequest);

// Attachment routes
const { uploadMiddleware, handleUpload, serveAttachment, runAttachmentGC, handleAdminGC } = require('./attachments');
app.post('/api/upload', uploadMiddleware, handleUpload);
app.get('/api/attachments/:attachmentId', serveAttachment);

// #331: one backup as a zip (database + its documents), for keeping a copy
// elsewhere. Same trust as the rest of the API: a Bearer token must belong to
// someone who owns every company; remote callers need one in token-remote mode.
app.get('/api/system/backups/:name/download', async (req, res) => {
  try {
    // Who: the sign-in gate set it (session or token); with sign-in off,
    // install-level trust as before.
    const email = req.fbAuth === 'off' ? null : (req.fbUser || null);
    if (!(await ownsAllCompanies(email))) return res.status(403).json({ ok: false, error: ALL_OWNER('A backup').message });
    const entries = require('./backups').backupZipEntries(req.params.name);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.name.replace(/\.duckdb$/, '')}.zip"`);
    await require('./zip').writeZip(res, entries);
  } catch (e) {
    const code = e.code === 'NOT_FOUND' ? 404 : e.code === 'INVALID_INPUT' ? 400 : 500;
    if (!res.headersSent) res.status(code).json({ ok: false, error: e.message });
    else res.destroy(e);
  }
});
// calendar-reminders-documents-spec.md §5.5: "Open" for a Documents
// orphan_file row — same no-extra-scoping posture as serveAttachment.
const { serveOrphanFile } = require('./orphaned-files');
app.get('/api/orphaned-file/:orphanId', serveOrphanFile);
// A4 (§4.7): token-gated admin trigger for the attachment GC (mirrors
// /api/admin/query). GC also runs at boot + every 24h (scheduler, below).
app.post('/api/admin/gc-attachments', handleAdminGC);

// --- COA ---

async function handleCoa(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'coa.list') {
    return query(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY account_code ORDER BY created_at DESC) AS rn
         FROM accounts WHERE company_id = @companyId
       ) t WHERE rn = 1 ORDER BY account_code`,
      { companyId }
    );
  }
  // NOTE: the COA list also carries default_role via GET /api/:company/accounts
  // (reports.js handleAccounts), which is the payload the settings.js FB.list
  // grid actually consumes.

  if (action === 'coa.defaults.missing' || action === 'coa.defaults.fill') return require('./account-defaults').handleAccountDefaults(ctx, action);

  if (action === 'coa.upsert') {
    const { account } = body;
    if (!account || !account.account_code || !account.account_name || !account.account_type) throw Object.assign(new Error('account_code, account_name, account_type required'), { code: 'INVALID_INPUT' });

    // default_role: NULL | 'AP' | 'Expense'. Invalid value -> INVALID_INPUT.
    // Single-holder is enforced here in the SAME write: setting a new holder
    // clears default_role from the company's other accounts that previously
    // held that role (settings-ux-spec §7 item 1, second bullet).
    const ALLOWED_ROLES = new Set([null, '', 'AP', 'Expense', 'FX Gain/Loss', 'Cash', 'Write-off', 'Discount received', 'Bank charges', 'AR', 'Sales']);
    let role = (account.default_role === undefined ? null : account.default_role);
    if (role === '') role = null;
    if (!ALLOWED_ROLES.has(role)) {
      throw Object.assign(te('default_role must be null, \'AP\', \'Expense\', \'FX Gain/Loss\', \'Cash\', \'Write-off\', \'Discount received\', \'Bank charges\', \'AR\' or \'Sales\' (got: {default_role})', { default_role: JSON.stringify(account.default_role) }), { code: 'INVALID_INPUT' });
    }
    const roleValue = role; // null | 'AP' | 'Expense'

    // Checks (accounting setup review, 2026-12-07). Type and cash flow
    // category: only the values the statements know — an "Income" account
    // was left out of every statement.
    const TYPES = ['Asset', 'Liability', 'Equity', 'Revenue', 'Expense', 'Closing'];
    const CF = ['Cash', 'Op-WC', 'Operating', 'Tax', 'Investing', 'Financing', 'NonCash', 'Excluded'];
    if (!TYPES.includes(account.account_type)) {
      throw Object.assign(te('account_type must be one of {TYPES} (got: {account_type})', { TYPES: TYPES.join(', '), account_type: JSON.stringify(account.account_type) }), { code: 'INVALID_INPUT' });
    }
    if (account.cf_category && !CF.includes(account.cf_category)) {
      throw Object.assign(te('cf_category must be empty or one of {CF} (got: {cf_category})', { CF: CF.join(', '), cf_category: JSON.stringify(account.cf_category) }), { code: 'INVALID_INPUT' });
    }

    const now = new Date().toISOString();
    const existing = await query(`SELECT account_code, account_type FROM accounts WHERE company_id = @companyId AND account_code = @code`, { companyId, code: account.account_code });
    const firstEntry = await query(
      `SELECT MIN(date)::VARCHAR AS d FROM journal_entries WHERE company_id = @companyId AND account_code = @code`,
      { companyId, code: account.account_code });
    const firstDate = firstEntry[0] && firstEntry[0].d ? String(firstEntry[0].d).slice(0, 10) : null;
    // An account with entries keeps its type: changing it moved the whole
    // history (Revenue → Asset took it out of past P&Ls and closed years).
    // Between debts and equity is allowed: both are on the same side of the
    // balance sheet, no result changes, and an import can have it wrong.
    const sameSide = existing.length > 0 && [existing[0].account_type, account.account_type].every((x) => x === 'Liability' || x === 'Equity');
    if (existing.length > 0 && firstDate && existing[0].account_type !== account.account_type && !sameSide) {
      throw Object.assign(te('Account {account_code} has entries from {firstDate}: its type ({value}) can\'t change — create a new account and move the balance with a journal entry', { account_code: account.account_code, firstDate, value: existing[0].account_type }), { code: 'REFERENTIAL_INTEGRITY' });
    }
    // The start date can't be after the account's first entry (those entries
    // would read as invalid and postings in between were refused).
    const effFrom = account.effective_from ? String(account.effective_from).slice(0, 10) : null;
    if (effFrom && firstDate && effFrom > firstDate) {
      throw Object.assign(te('Account {account_code} has entries from {firstDate}: it can\'t start later than that', { account_code: account.account_code, firstDate }), { code: 'INVALID_INPUT' });
    }

    // Single-holder enforcement + upsert in one transaction. DuckDB
    // connection runs statements sequentially; we clear the previous holder
    // for the chosen role (if any) BEFORE setting the new one so the final
    // state always has at most one account per role per company.
    if (roleValue !== null) {
      await exec(
        `UPDATE accounts SET default_role = NULL
         WHERE company_id = @companyId AND default_role = @role
           AND account_code <> @code`,
        { companyId, role: roleValue, code: account.account_code }
      );
    }

    if (existing.length > 0) {
      await exec(`UPDATE accounts SET account_name=@name, account_type=@type, account_subtype=@subtype, cf_category=@cf, is_active=@active, default_role=@role, effective_from=COALESCE(@effFrom, effective_from) WHERE company_id=@companyId AND account_code=@code`,
        { companyId, code: account.account_code, name: account.account_name, type: account.account_type, subtype: account.account_subtype || null, cf: account.cf_category || null, active: account.is_active !== false, role: roleValue, effFrom: account.effective_from || null });
    } else {
      // A new account starts with the company's first period, unless given a
      // date — "today" refused booking last month's entry on it.
      let start = effFrom;
      if (!start) {
        const fp = await query(`SELECT MIN(start_date)::VARCHAR AS d FROM periods WHERE company_id = @companyId`, { companyId });
        start = fp[0] && fp[0].d ? String(fp[0].d).slice(0, 10) : now.slice(0, 10);
      }
      // Left blank: by the number, from the country pack.
      const { accountDefaults, jurisdictionOf } = require('./account-defaults');
      const usual = accountDefaults(await jurisdictionOf(companyId), account.account_code, account.account_type);
      await bulkInsert('accounts', [{ company_id: companyId, account_code: account.account_code, account_name: account.account_name, account_type: account.account_type, account_subtype: account.account_subtype || usual.account_subtype, cf_category: account.cf_category || usual.cf_category, is_active: account.is_active !== false, default_role: roleValue, effective_from: start, effective_to: null, created_at: now }]);
    }
    return { saved: true, default_role: roleValue };
  }

  if (action === 'coa.delete') {
    const { accountCode } = body;
    if (!accountCode) throw Object.assign(new Error('accountCode required'), { code: 'INVALID_INPUT' });
    // Not only posted lines: VAT/WHT codes, bank rules, bills, partner
    // defaults and settings pointing at it count too (accounting setup
    // review, 2026-12-07).
    const { accountUses, inUseError } = require('./setup-guards');
    const used = await accountUses(companyId, accountCode);
    if (used.length) throw inUseError(`Account ${accountCode}`, used, 'deactivate it instead');
    await exec(`DELETE FROM accounts WHERE company_id = @companyId AND account_code = @code`, { companyId, code: accountCode });
    return { deleted: true };
  }
}

// --- Bank Mappings ---

async function handleMapping(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'mapping.list') {
    return query(`SELECT * FROM bank_mappings WHERE company_id = @companyId ORDER BY priority`, { companyId });
  }

  if (action === 'mapping.save') {
    const { mappings } = body;
    if (!mappings || !Array.isArray(mappings)) throw Object.assign(new Error('mappings array required'), { code: 'INVALID_INPUT' });

    await exec(`DELETE FROM bank_mappings WHERE company_id = @companyId`, { companyId });

    const rows = mappings.map((m) => ({
      company_id: companyId,
      mapping_id: m.mapping_id || uuid(),
      pattern: m.pattern,
      match_type: m.match_type || 'contains',
      debit_account: m.debit_account,
      credit_account: m.credit_account,
      description_override: m.description_override || null,
      vat_code: m.vat_code || null,
      cost_center: m.cost_center || null,
      profit_center: m.profit_center || null,
      priority: m.priority || 100,
      is_active: m.is_active !== false,
      statement_account: m.statement_account || null,
    }));

    if (rows.length > 0) await bulkInsert('bank_mappings', rows);
    return { saved: rows.length };
  }

  if (action === 'mapping.upsert') {
    const { mapping } = body;
    if (!mapping || !mapping.pattern || !mapping.debit_account) throw Object.assign(new Error('pattern and debit_account required'), { code: 'INVALID_INPUT' });
    const mappingId = mapping.mapping_id || uuid();
    const existing = await query(`SELECT mapping_id, cost_center, profit_center FROM bank_mappings WHERE company_id = @companyId AND mapping_id = @mappingId`, { companyId, mappingId });
    // statement_account (#326): the account whose statements the rule applies
    // to; empty = every account. Must be a known account when given.
    const stmtAcct = mapping.statement_account ? String(mapping.statement_account).trim() : '';
    if (stmtAcct) {
      const a = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @code LIMIT 1`, { companyId, code: stmtAcct });
      if (!a.length) throw Object.assign(te('Account {stmtAcct} does not exist', { stmtAcct }), { code: 'INVALID_INPUT' });
    }
    const da = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @code LIMIT 1`, { companyId, code: mapping.debit_account });
    if (!da.length) throw Object.assign(te('Account {debit_account} does not exist', { debit_account: mapping.debit_account }), { code: 'INVALID_INPUT' });
    // Centers: kept as they are when not sent, or while they're turned off in
    // Settings. A new cost center without a profit center drops the old one;
    // a linked profit center is filled in when the line is booked.
    const { centersEnabled, checkChosenCenters } = require('./centers');
    const oldC = existing[0] || {};
    const centers = { cost_center: oldC.cost_center || null, profit_center: oldC.profit_center || null };
    if (('cost_center' in mapping || 'profit_center' in mapping) && await centersEnabled(companyId)) {
      if ('cost_center' in mapping) {
        centers.cost_center = mapping.cost_center || null;
        if (centers.cost_center !== (oldC.cost_center || null)) centers.profit_center = null;
      }
      if ('profit_center' in mapping) centers.profit_center = mapping.profit_center || null;
      await checkChosenCenters(companyId, centers, oldC);
    }
    const row = { company_id: companyId, mapping_id: mappingId, pattern: mapping.pattern, match_type: mapping.match_type || 'contains', debit_account: mapping.debit_account, credit_account: mapping.credit_account || mapping.debit_account, description_override: mapping.description_override || null, vat_code: null, ...centers, priority: mapping.priority || 100, is_active: mapping.is_active !== false, amount_sign: mapping.amount_sign || 'any', statement_account: stmtAcct || null };
    if (existing.length > 0) {
      await exec(`UPDATE bank_mappings SET pattern=@pattern, match_type=@match_type, debit_account=@debit_account, credit_account=@credit_account, description_override=@description_override, priority=@priority, is_active=@is_active, amount_sign=@amount_sign, statement_account=@statement_account, cost_center=@cost_center, profit_center=@profit_center WHERE company_id=@companyId AND mapping_id=@mapping_id`,
        { companyId, mapping_id: mappingId, pattern: row.pattern, match_type: row.match_type, debit_account: row.debit_account, credit_account: row.credit_account, description_override: row.description_override, priority: row.priority, is_active: row.is_active, amount_sign: row.amount_sign, statement_account: row.statement_account, ...centers });
    } else {
      await bulkInsert('bank_mappings', [row]);
    }
    return { saved: true, mappingId };
  }

  if (action === 'mapping.delete') {
    const { mappingId } = body;
    if (!mappingId) throw Object.assign(new Error('mappingId required'), { code: 'INVALID_INPUT' });
    await exec(`DELETE FROM bank_mappings WHERE company_id = @companyId AND mapping_id = @mappingId`, { companyId, mappingId });
    return { deleted: true };
  }

  // --- mapping_suggestions (bank-matching-spec §10.2/§10.4) ---
  // Agent proposes candidate rules to mapping_suggestions (never to
  // bank_mappings); human approves/rejects. "Approve" writes the rule into
  // bank_mappings (human-attributed) — the same "approve is the post" pattern
  // as journal.approve (agent-readiness-spec §4.1).

  // Starter rules for a statement account from the jurisdiction pack (#326):
  // created as ordinary rule suggestions (Inbox → New Rule) for the user to
  // approve — never installed silently. Skips a pattern already covered by a
  // rule for this account (or a general one) or by a suggestion of any status
  // for it (a rejected one is not offered again). Returns what was offered.
  if (action === 'mapping.pack_suggest') {
    const statementAccount = String(body.statementAccount || '').trim();
    if (!statementAccount) throw Object.assign(new Error('statementAccount required'), { code: 'INVALID_INPUT' });
    const co = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
    const { bankRuleTemplatesFor } = require('./jurisdiction-packs');
    const tpl = bankRuleTemplatesFor(co.length ? co[0].jurisdiction : null, statementAccount);
    const offeredKey = 'pack_rules_offered:' + statementAccount;
    const markOffered = async (n) => {
      const done = await query(`SELECT 1 FROM settings WHERE company_id = @companyId AND key = @k LIMIT 1`, { companyId, k: offeredKey });
      if (!done.length) await exec(`INSERT INTO settings (company_id, key, value, updated_at) VALUES (@companyId, @k, @v, now())`, { companyId, k: offeredKey, v: String(n) });
    };
    if (!tpl) { await markOffered(0); return { offered: 0, skipped: 0, templates: 0 }; }
    const chart = new Set((await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND is_active = true`, { companyId })).map((r) => String(r.account_code)));
    const bank = await require('./bank').defaultBankAccount(companyId);
    const covered = new Set([
      ...(await query(`SELECT upper(pattern) AS p FROM bank_mappings WHERE company_id = @companyId AND (statement_account IS NULL OR statement_account = '' OR statement_account = @a)`, { companyId, a: statementAccount })).map((r) => r.p),
      ...(await query(`SELECT upper(description_pattern) AS p FROM mapping_suggestions WHERE company_id = @companyId AND bank_account = @a`, { companyId, a: statementAccount })).map((r) => r.p),
    ]);
    const offered = [], skipped = [];
    for (const r of tpl.rules) {
      const account = (r.accounts || []).map((c) => (c === '@bank' ? bank : String(c))).find((c) => c && chart.has(c));
      if (!account) { skipped.push({ pattern: r.pattern, reason: 'no matching account in the chart' }); continue; }
      if (covered.has(String(r.pattern).toUpperCase())) { skipped.push({ pattern: r.pattern, reason: 'already a rule or suggestion' }); continue; }
      const res = await handleMapping({ ...ctx, userEmail: ctx.userEmail || 'anonymous', body: {
        bank_account: statementAccount, description_pattern: r.pattern, suggested_account: account,
        suggested_amount_sign: r.amount_sign || 'any', suggested_match_type: 'contains',
        evidence: [{ type: 'jurisdiction_pack', description: 'Standard rule for ' + (tpl.label || statementAccount) + ' (jurisdiction pack)' }],
      } }, 'mapping.suggest');
      offered.push({ pattern: r.pattern, account, suggestion_id: res && res.suggestion_id });
    }
    // Offered once per account (the agent checks this key).
    await markOffered(offered.length);
    return { offered: offered.length, skipped: skipped.length, templates: tpl.rules.length, label: tpl.label || null, details: { offered, skipped } };
  }

  if (action === 'mapping.suggest') {
    const { suggestionId, bank_account, description_pattern, suggested_account,
           suggested_vat_code, suggested_dimensions, evidence, source_proposal_id,
           suggested_amount_sign, suggested_match_type } = body;
    if (!description_pattern) throw Object.assign(new Error('description_pattern required'), { code: 'INVALID_INPUT' });
    if (!suggested_account) throw Object.assign(new Error('suggested_account required'), { code: 'INVALID_INPUT' });

    const now = new Date().toISOString();
    const dimsJson = suggested_dimensions != null ? JSON.stringify(suggested_dimensions) : null;
    const amountSign = suggested_amount_sign || 'any';
    const matchType = suggested_match_type || 'contains';

    // ── §4.5: Conflict check at suggestion creation ──────────────────────────
    const conflicts = await detectMappingConflicts(
      companyId, description_pattern, matchType, suggested_account, amountSign, null, bank_account || ''
    );

    // Exact contradiction with active rule → don't create (§4.5)
    const activeContradictions = conflicts.contradictions.filter((c) => c.source === 'bank_mapping');
    if (activeContradictions.length > 0) {
      const c = activeContradictions[0];
      throw Object.assign(
        te('A rule for pattern \'{description_pattern}\' already exists mapping to account {account}. Edit the existing rule instead.', { description_pattern, account: c.account }),
        { code: 'CONFLICT' }
      );
    }
    // Exact contradiction with pending suggestion → don't create (§4.5)
    const pendingContradictions = conflicts.contradictions.filter((c) => c.source === 'mapping_suggestion');
    if (pendingContradictions.length > 0) {
      const c = pendingContradictions[0];
      throw Object.assign(
        te('A pending suggestion for pattern \'{description_pattern}\' already exists mapping to account {account}.', { description_pattern, account: c.account }),
        { code: 'CONFLICT' }
      );
    }

    // Attach conflict warnings + historical conflicts to evidence (§4.5)
    let enrichedEvidence = evidence;
    if (conflicts.hasWarning) {
      const warnings = [];
      if (conflicts.overlaps.length > 0) {
        warnings.push({ type: 'overlap_warning', conflicts: conflicts.overlaps });
      }
      if (conflicts.historicalConflicts.length > 0) {
        warnings.push({ type: 'historical_conflict', conflicts: conflicts.historicalConflicts });
      }
      if (conflicts.exactDuplicates.length > 0) {
        warnings.push({ type: 'duplicate_warning', conflicts: conflicts.exactDuplicates });
      }
      enrichedEvidence = Array.isArray(evidence) ? [...evidence, ...warnings] : warnings;
    }
    const evidenceJson = enrichedEvidence != null ? JSON.stringify(enrichedEvidence) : null;

    // Upsert: if suggestionId is provided AND a matching proposed row owned by
    // this caller exists, UPDATE it (same pattern as journal.propose's
    // proposalId upsert). Otherwise INSERT a new row.
    if (suggestionId) {
      const existing = await query(
        `SELECT suggestion_id, status, created_by FROM mapping_suggestions
         WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
        { companyId, suggestionId }
      );
      if (existing.length > 0) {
        const row = existing[0];
        if (String(row.status) !== 'proposed') {
          throw Object.assign(te('Cannot upsert a suggestion in status \'{status}\' (only \'proposed\' is editable)', { status: row.status }), { code: 'INVALID_STATUS' });
        }
        if (String(row.created_by) !== String(ctx.userEmail)) {
          throw Object.assign(new Error('Cannot upsert a suggestion owned by another actor'), { code: 'FORBIDDEN' });
        }
        await exec(
          `UPDATE mapping_suggestions
             SET bank_account = @bank_account,
                 description_pattern = @description_pattern,
                 suggested_account = @suggested_account,
                 suggested_vat_code = @suggested_vat_code,
                 suggested_dimensions = @suggested_dimensions,
                 suggested_amount_sign = @suggested_amount_sign,
                 suggested_match_type = @suggested_match_type,
                 evidence = @evidence,
                 source_proposal_id = @source_proposal_id
           WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
          { bank_account: bank_account || null, description_pattern, suggested_account,
            suggested_vat_code: suggested_vat_code || null,
            suggested_dimensions: dimsJson,
            suggested_amount_sign: amountSign,
            suggested_match_type: matchType,
            evidence: evidenceJson,
            source_proposal_id: source_proposal_id || null,
            companyId, suggestionId }
        );
        await emitEvent(ctx, 'mapping.suggested', 'mapping_suggestion', suggestionId,
          { description_pattern, suggested_account, source_proposal_id: source_proposal_id || null });
        return { suggestion_id: suggestionId, status: 'proposed', conflicts: { has_warning: conflicts.hasWarning } };
      }
      // suggestionId supplied but no existing row → first creation with a
      // caller-chosen id (same as journal.propose).
    }

    const newId = suggestionId || uuid();
    await bulkInsert('mapping_suggestions', [{
      company_id: companyId,
      suggestion_id: newId,
      bank_account: bank_account || null,
      description_pattern,
      suggested_account,
      suggested_vat_code: suggested_vat_code || null,
      suggested_dimensions: dimsJson,
      suggested_amount_sign: amountSign,
      suggested_match_type: matchType,
      evidence: evidenceJson,
      source_proposal_id: source_proposal_id || null,
      status: 'proposed',
      created_by: ctx.userEmail,
      reviewed_by: null,
      reviewed_at: null,
      created_at: now,
    }]);
    await emitEvent(ctx, 'mapping.suggested', 'mapping_suggestion', newId,
      { description_pattern, suggested_account, source_proposal_id: source_proposal_id || null });
    return { suggestion_id: newId, status: 'proposed', conflicts: { has_warning: conflicts.hasWarning } };
  }

  if (action === 'mapping.suggestion.approve') {
    const { suggestionId } = body;
    if (!suggestionId) throw Object.assign(new Error('suggestionId required'), { code: 'INVALID_INPUT' });

    const rows = await query(
      `SELECT suggestion_id, bank_account, description_pattern, suggested_account,
              suggested_vat_code, suggested_dimensions, source_proposal_id, status, created_by,
              suggested_amount_sign, suggested_match_type
       FROM mapping_suggestions
       WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
      { companyId, suggestionId }
    );
    if (rows.length === 0) throw Object.assign(new Error('Mapping suggestion not found'), { code: 'NOT_FOUND' });
    const sug = rows[0];
    if (String(sug.status) !== 'proposed') {
      throw Object.assign(te('Cannot approve a suggestion in status \'{status}\' (only \'proposed\' can be approved)', { status: sug.status }), { code: 'INVALID_STATUS' });
    }

    // ── §4.5: Conflict check at suggestion approval ──────────────────────────
    // Re-run the conflict check against active rules + OTHER pending suggestions
    // (excluding self). Historical regression is re-run too — history may have
    // changed since the suggestion was created.
    const amountSign = sug.suggested_amount_sign || 'any';
    const matchType = sug.suggested_match_type || 'contains';
    const conflicts = await detectMappingConflicts(
      companyId, sug.description_pattern, matchType, sug.suggested_account, amountSign, suggestionId, sug.bank_account || ''
    );

    // Exact contradiction with active rule → BLOCK (§4.5)
    const activeContradictions = conflicts.contradictions.filter((c) => c.source === 'bank_mapping');
    if (activeContradictions.length > 0) {
      const c = activeContradictions[0];
      throw Object.assign(
        te('A rule for pattern \'{description_pattern}\' already exists mapping to account {account}. Edit the existing rule instead.', { description_pattern: sug.description_pattern, account: c.account }),
        { code: 'CONFLICT' }
      );
    }

    // Write the rule into bank_mappings (human-attributed). The approving
    // human is the author of the mapping row, regardless of who proposed it.
    // §5: inherit amount_sign + match_type from the suggestion.
    const mappingId = uuid();
    await bulkInsert('bank_mappings', [{
      company_id: companyId,
      mapping_id: mappingId,
      pattern: sug.description_pattern,
      match_type: matchType,
      debit_account: sug.suggested_account,
      credit_account: sug.suggested_account,
      description_override: null,
      vat_code: sug.suggested_vat_code || null,
      cost_center: null,
      profit_center: null,
      priority: 100,
      is_active: true,
      amount_sign: amountSign,
      // The statement account the suggestion was made for (#326) — the rule
      // applies to that account's statements only. NULL = every account.
      statement_account: sug.bank_account || null,
    }]);

    const now = new Date().toISOString();
    // 'anonymous' when no user is known (local app without a login — the
    // same fallback journal.js uses; issue #325): a bare null parameter has
    // no type and DuckDB refused it, so approving a rule suggestion always
    // failed with "Cannot create values of type ANY" (found 2026-12-10).
    await exec(
      `UPDATE mapping_suggestions
          SET status = 'approved', reviewed_by = @reviewed_by, reviewed_at = @reviewed_at
        WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
      { reviewed_by: ctx.userEmail || 'anonymous', reviewed_at: now, companyId, suggestionId }
    );

    await emitEvent(ctx, 'mapping.suggestion.approved', 'mapping_suggestion', suggestionId,
      { mapping_id: mappingId, description_pattern: sug.description_pattern, suggested_account: sug.suggested_account });

    // Return warnings (overlap, historical conflicts) but don't block
    const warnings = [];
    if (conflicts.overlaps.length > 0) {
      warnings.push({ type: 'overlap_warning', message: 'Approved rule overlaps with existing rules/suggestions', conflicts: conflicts.overlaps });
    }
    if (conflicts.historicalConflicts.length > 0) {
      warnings.push({ type: 'historical_conflict', message: 'Pattern matches historical transactions posted to different accounts', count: conflicts.historicalConflicts.length });
    }
    return { approved: true, mapping_id: mappingId, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  if (action === 'mapping.suggestion.reject') {
    const { suggestionId } = body;
    if (!suggestionId) throw Object.assign(new Error('suggestionId required'), { code: 'INVALID_INPUT' });

    const rows = await query(
      `SELECT suggestion_id, status FROM mapping_suggestions
       WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
      { companyId, suggestionId }
    );
    if (rows.length === 0) throw Object.assign(new Error('Mapping suggestion not found'), { code: 'NOT_FOUND' });
    const sug = rows[0];
    if (String(sug.status) !== 'proposed') {
      throw Object.assign(te('Cannot reject a suggestion in status \'{status}\' (only \'proposed\' can be rejected)', { status: sug.status }), { code: 'INVALID_STATUS' });
    }

    const now = new Date().toISOString();
    await exec(
      `UPDATE mapping_suggestions
          SET status = 'rejected', reviewed_by = @reviewed_by, reviewed_at = @reviewed_at
        WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
      { reviewed_by: ctx.userEmail || 'anonymous', reviewed_at: now, companyId, suggestionId }
    );

    await emitEvent(ctx, 'mapping.suggestion.rejected', 'mapping_suggestion', suggestionId, {});
    return { rejected: true };
  }

  if (action === 'mapping.suggestion.list') {
    const status = body.status && String(body.status).trim() !== '' ? String(body.status).trim() : null;
    const rawLimit = Number(body.limit);
    const limit = (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.min(Math.floor(rawLimit), 1000) : 100;
    if (status) {
      return query(
        `SELECT * FROM mapping_suggestions
         WHERE company_id = @companyId AND status = @status
         ORDER BY created_at DESC
         LIMIT @lim`,
        { companyId, status, lim: limit }
      );
    }
    return query(
      `SELECT * FROM mapping_suggestions
       WHERE company_id = @companyId
       ORDER BY created_at DESC
       LIMIT @lim`,
      { companyId, lim: limit }
    );
  }

  if (action === 'mapping.suggestion.get') {
    const { suggestionId } = body;
    if (!suggestionId) throw Object.assign(new Error('suggestionId required'), { code: 'INVALID_INPUT' });
    const rows = await query(
      `SELECT * FROM mapping_suggestions
       WHERE company_id = @companyId AND suggestion_id = @suggestionId`,
      { companyId, suggestionId }
    );
    if (rows.length === 0) throw Object.assign(new Error('Mapping suggestion not found'), { code: 'NOT_FOUND' });
    return rows[0];
  }
}

// --- Matching History (bank-matching-spec §10.3) ---
// Learning store: every proposal's review outcome across all tiers.
// matching_history.record is agent-only (in AGENT_ALLOWED); query/get are
// viewer reads. Feeds calibration (§6) and rule crystallization/retirement
// (§10.5).

const MATCHING_HISTORY_OUTCOMES = ['approved_unedited', 'approved_edited', 'rejected'];
const MATCHING_HISTORY_SOURCE_TYPES = ['learned_rule', 'open_item', 'master_data', 'llm_semantic'];

async function handleMatchingHistory(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'matching_history.record') {
    const {
      bank_account, description_pattern, counterparty, amount,
      proposed_dimensions, approved_dimensions, source_type,
      confidence, evidence, outcome,
    } = body;

    // Validate required non-empty strings.
    if (!description_pattern || typeof description_pattern !== 'string')
      throw Object.assign(new Error('description_pattern required'), { code: 'INVALID_INPUT' });
    if (!source_type || typeof source_type !== 'string')
      throw Object.assign(new Error('source_type required'), { code: 'INVALID_INPUT' });
    if (!outcome || typeof outcome !== 'string')
      throw Object.assign(new Error('outcome required'), { code: 'INVALID_INPUT' });
    if (!MATCHING_HISTORY_SOURCE_TYPES.includes(source_type))
      throw Object.assign(te('source_type must be one of: {MATCHING_HISTORY_SOURCE_TYPES}', { MATCHING_HISTORY_SOURCE_TYPES: MATCHING_HISTORY_SOURCE_TYPES.join(', ') }), { code: 'INVALID_INPUT' });
    if (!MATCHING_HISTORY_OUTCOMES.includes(outcome))
      throw Object.assign(te('outcome must be one of: {MATCHING_HISTORY_OUTCOMES}', { MATCHING_HISTORY_OUTCOMES: MATCHING_HISTORY_OUTCOMES.join(', ') }), { code: 'INVALID_INPUT' });

    // amount is a number or null.
    const amountVal = (typeof amount === 'number') ? amount : null;

    // JSON columns are VARCHAR — JSON.stringify before storing.
    const proposedDimsJson = proposed_dimensions != null ? JSON.stringify(proposed_dimensions) : null;
    const approvedDimsJson = approved_dimensions != null ? JSON.stringify(approved_dimensions) : null;
    const confidenceJson = confidence != null ? JSON.stringify(confidence) : null;
    const evidenceJson = evidence != null ? JSON.stringify(evidence) : null;

    const id = uuid();
    await exec(
      `INSERT INTO matching_history
         (id, company_id, bank_account, description_pattern, counterparty, amount,
          proposed_dimensions, approved_dimensions, source_type, confidence, evidence, outcome)
       VALUES
         (@id, @companyId, @bank_account, @description_pattern, @counterparty, @amount,
          @proposed_dimensions, @approved_dimensions, @source_type, @confidence, @evidence, @outcome)`,
      {
        id, companyId,
        bank_account: bank_account || null,
        description_pattern,
        counterparty: counterparty || null,
        amount: amountVal,
        proposed_dimensions: proposedDimsJson,
        approved_dimensions: approvedDimsJson,
        source_type,
        confidence: confidenceJson,
        evidence: evidenceJson,
        outcome,
      }
    );
    return { recorded: true, id };
  }

  if (action === 'matching_history.query') {
    const { description_pattern, counterparty, bank_account } = body;
    let limit = Number(body.limit);
    if (!Number.isFinite(limit) || limit <= 0) limit = 100;
    if (limit > 1000) limit = 1000;

    const where = [`company_id = @companyId`];
    const params = { companyId };
    if (description_pattern) { where.push(`description_pattern = @description_pattern`); params.description_pattern = description_pattern; }
    if (counterparty) { where.push(`counterparty = @counterparty`); params.counterparty = counterparty; }
    if (bank_account) { where.push(`bank_account = @bank_account`); params.bank_account = bank_account; }

    const sql = `SELECT * FROM matching_history WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`;
    return query(sql, params);
  }

  throw Object.assign(te('Unknown matching_history action: {action}', { action }), { code: 'INVALID_INPUT' });
}

// --- Input rejections (bank-matching-spec §11.2) ---
// Statement lines with missing critical data (missing date, missing amount,
// missing description AND counterparty). The agent creates a rejection item
// (one per statement) via input_rejection.create; the inbox aggregates it as
// a Class B item with verbs r (retry) / d (discard). The input_rejections
// table IS the source of truth (R8). input_rejection.create is agent-only (in
// AGENT_ALLOWED); list/get are viewer reads; discard is data_entry (human).

/**
 * The same line failing again (the file imported once more, or an overlapping
 * one) replaces its earlier report instead of standing there twice: each new
 * line takes out one equal open line of the same account. A file refused as a
 * whole replaces the report on an identical file.
 */
async function supersedeRejections(companyId, statementId, newLines) {
  const files = await query(`SELECT attachment_id, sha256, statement_account FROM attachments WHERE company_id = @companyId AND entity_type = 'bank_statement'`, { companyId });
  const file = new Map(files.map((f) => [f.attachment_id, f]));
  const of = (id) => file.get(id) || {};
  const accountOf = (id) => of(id).statement_account || '';
  const keyOf = (id, l) => (l.line ? 'line|' + accountOf(id) + '|' + l.raw : 'file|' + (of(id).sha256 || id) + '|' + accountOf(id));
  const left = new Map();
  for (const l of newLines) { const k = keyOf(statementId, l); left.set(k, (left.get(k) || 0) + 1); }
  const open = await query(`SELECT rejection_id, statement_id, rejected_lines FROM input_rejections WHERE company_id = @companyId AND status = 'open' ORDER BY created_at DESC`, { companyId });
  for (const r of open) {
    let lines;
    try { lines = JSON.parse(r.rejected_lines || '[]'); } catch (e) { continue; }
    if (!Array.isArray(lines)) continue;
    const keep = lines.filter((l) => {
      const k = keyOf(r.statement_id, l);
      const n = left.get(k) || 0;
      if (n) left.set(k, n - 1);
      return !n;
    });
    if (keep.length === lines.length) continue;
    await exec(keep.length
      ? `UPDATE input_rejections SET rejected_lines = @lines WHERE company_id = @companyId AND rejection_id = @id`
      : `UPDATE input_rejections SET status = 'superseded' WHERE company_id = @companyId AND rejection_id = @id`,
    keep.length ? { companyId, id: r.rejection_id, lines: JSON.stringify(keep) } : { companyId, id: r.rejection_id });
  }
}

async function handleInputRejection(ctx, action) {
  const { companyId, body, userEmail } = ctx;

  // input_rejection.create (agent-only): insert a new open rejection item.
  if (action === 'input_rejection.create') {
    const { statement_id, statement_date, rejected_lines } = body;

    if (!statement_id || typeof statement_id !== 'string')
      throw Object.assign(new Error('statement_id required'), { code: 'INVALID_INPUT' });
    if (!Array.isArray(rejected_lines) || rejected_lines.length === 0)
      throw Object.assign(new Error('rejected_lines must be a non-empty array'), { code: 'INVALID_INPUT' });

    await supersedeRejections(companyId, statement_id, rejected_lines);
    const rejectionId = uuid();
    const linesJson = JSON.stringify(rejected_lines);
    const dateVal = statement_date || null;

    await exec(
      `INSERT INTO input_rejections
         (rejection_id, company_id, statement_id, statement_date, rejected_lines, status, created_by)
       VALUES
         (@rejectionId, @companyId, @statement_id, @statement_date, @rejected_lines, 'open', @created_by)`,
      {
        rejectionId, companyId,
        statement_id,
        statement_date: dateVal,
        rejected_lines: linesJson,
        created_by: userEmail || 'agent',
      }
    );

    await emitEvent(ctx, 'input_rejection.created', 'input_rejection', rejectionId,
      { statement_id, line_count: rejected_lines.length });

    return { rejection_id: rejectionId, status: 'open' };
  }

  // input_rejection.list (viewer): list items, optional status filter.
  if (action === 'input_rejection.list') {
    const { status } = body;
    let limit = Number(body.limit);
    if (!Number.isFinite(limit) || limit <= 0) limit = 100;
    if (limit > 1000) limit = 1000;

    const where = [`company_id = @companyId`];
    const params = { companyId };
    if (status && typeof status === 'string') {
      where.push(`status = @status`);
      params.status = status;
    }

    const sql = `SELECT rejection_id, statement_id, statement_date, rejected_lines,
                        status, created_by, created_at
                 FROM input_rejections
                 WHERE ${where.join(' AND ')}
                 ORDER BY created_at DESC
                 LIMIT ${limit}`;
    return query(sql, params);
  }

  // input_rejection.get (viewer): fetch one item; parse rejected_lines JSON.
  if (action === 'input_rejection.get') {
    const { rejectionId } = body;
    if (!rejectionId)
      throw Object.assign(new Error('rejectionId required'), { code: 'INVALID_INPUT' });

    const rows = await query(
      `SELECT rejection_id, statement_id, statement_date, rejected_lines,
              status, created_by, created_at
       FROM input_rejections
       WHERE company_id = @companyId AND rejection_id = @rejectionId`,
      { companyId, rejectionId }
    );
    if (rows.length === 0) {
      throw Object.assign(new Error('Input rejection not found'), { code: 'NOT_FOUND' });
    }
    const row = rows[0];
    let lines = [];
    try { lines = JSON.parse(row.rejected_lines || '[]'); } catch (e) { /* malformed */ }
    return {
      rejection_id: row.rejection_id,
      statement_id: row.statement_id,
      statement_date: row.statement_date,
      rejected_lines: lines,
      status: row.status,
      created_by: row.created_by,
      created_at: row.created_at,
    };
  }

  // input_rejection.discard (data_entry, human-only): terminal discard.
  if (action === 'input_rejection.discard') {
    const { rejectionId } = body;
    if (!rejectionId)
      throw Object.assign(new Error('rejectionId required'), { code: 'INVALID_INPUT' });

    const rows = await query(
      `SELECT rejection_id, status FROM input_rejections
       WHERE company_id = @companyId AND rejection_id = @rejectionId`,
      { companyId, rejectionId }
    );
    if (rows.length === 0) {
      throw Object.assign(new Error('Input rejection not found'), { code: 'NOT_FOUND' });
    }
    if (rows[0].status !== 'open') {
      throw Object.assign(new Error('Input rejection is not open (status=' + rows[0].status + ')'), { code: 'INVALID_STATUS' });
    }

    await exec(
      `UPDATE input_rejections SET status = 'discarded'
       WHERE company_id = @companyId AND rejection_id = @rejectionId`,
      { companyId, rejectionId }
    );

    await emitEvent(ctx, 'input_rejection.discarded', 'input_rejection', rejectionId, {});
    return { discarded: true };
  }

  // input_rejection.retry (data_entry, human-only): re-queue the original
  // attachment for agent reprocessing. There is no line-editor to correct
  // the raw data first, so this re-emits the SAME attachment.uploaded event
  // attachments.js's own upload emits — the next agent poll cycle picks it
  // up and reprocesses through the identical path (bank statement / bill /
  // journal document) a first-time upload takes, no separate reprocessing
  // logic to duplicate here. Safe to re-run even for a bank statement whose
  // OTHER lines already succeeded: bank.match's own duplicate check (see
  // processBankStatement, agent-loop.js) skips lines that already have a
  // proposal. Terminal for this row — a fresh failure creates a NEW
  // input_rejection row the same way any upload does.
  if (action === 'input_rejection.retry') {
    const { rejectionId } = body;
    if (!rejectionId)
      throw Object.assign(new Error('rejectionId required'), { code: 'INVALID_INPUT' });

    const rows = await query(
      `SELECT rejection_id, status, statement_id FROM input_rejections
       WHERE company_id = @companyId AND rejection_id = @rejectionId`,
      { companyId, rejectionId }
    );
    if (rows.length === 0) {
      throw Object.assign(new Error('Input rejection not found'), { code: 'NOT_FOUND' });
    }
    if (rows[0].status !== 'open') {
      throw Object.assign(new Error('Input rejection is not open (status=' + rows[0].status + ')'), { code: 'INVALID_STATUS' });
    }
    const attachmentId = rows[0].statement_id;

    const attRows = await query(
      `SELECT attachment_id, entity_type, entity_id, filename, content_type, file_size, sha256, statement_account
       FROM attachments WHERE company_id = @companyId AND attachment_id = @attachmentId`,
      { companyId, attachmentId }
    );
    if (attRows.length === 0) {
      throw Object.assign(new Error('The original attachment no longer exists — it may have been deleted. Discard this rejection instead.'), { code: 'NOT_FOUND' });
    }
    const att = attRows[0];

    await exec(
      `UPDATE input_rejections SET status = 'retried'
       WHERE company_id = @companyId AND rejection_id = @rejectionId`,
      { companyId, rejectionId }
    );

    await emitEvent(ctx, 'attachment.uploaded', 'attachment', attachmentId, {
      entityType: att.entity_type, entityId: att.entity_id,
      filename: att.filename, contentType: att.content_type,
      ...(att.statement_account ? { statementAccount: att.statement_account } : {}),
      fileSize: att.file_size, sha256: att.sha256,
    });

    await emitEvent(ctx, 'input_rejection.retried', 'input_rejection', rejectionId, { statement_id: attachmentId });
    return { retried: true, rejection_id: rejectionId, attachment_id: attachmentId };
  }

  throw Object.assign(te('Unknown input_rejection action: {action}', { action }), { code: 'INVALID_INPUT' });
}

// --- Calibration (bank-matching-spec §6.2) ---
// Plain running counter per (source_type, confidence_band), computed over
// full history. realized_accuracy = approved_unedited / proposed; below N=10
// the number is not trusted (null). confidence is stored as JSON VARCHAR, so
// we aggregate in JS after fetching all rows.

async function handleCalibration(ctx, action) {
  const { companyId } = ctx;

  if (action === 'calibration.get') {
    const rows = await query(
      `SELECT source_type, confidence, outcome FROM matching_history WHERE company_id = @companyId`,
      { companyId }
    );

    // Aggregate in JS by (source_type, confidence_band). The confidence
    // column is a JSON VARCHAR; parse it to extract the `band` field.
    const groups = new Map();
    for (const row of rows) {
      let band = 'unknown';
      if (row.confidence) {
        try {
          const parsed = JSON.parse(row.confidence);
          if (parsed && typeof parsed.band === 'string') band = parsed.band;
        } catch (_e) {
          // Malformed JSON — fall through to 'unknown' band.
        }
      }
      const key = `${row.source_type || 'unknown'}|${band}`;
      let g = groups.get(key);
      if (!g) {
        g = { source_type: row.source_type || 'unknown', confidence_band: band,
              proposed: 0, approved_unedited: 0, approved_edited: 0, rejected: 0 };
        groups.set(key, g);
      }
      g.proposed += 1;
      if (row.outcome === 'approved_unedited') g.approved_unedited += 1;
      else if (row.outcome === 'approved_edited') g.approved_edited += 1;
      else if (row.outcome === 'rejected') g.rejected += 1;
    }

    const calibration = Array.from(groups.values()).map((g) => {
      // N=10 floor: below it, realized_accuracy is not trusted.
      const realized_accuracy = g.proposed >= 10
        ? (g.proposed > 0 ? g.approved_unedited / g.proposed : 0)
        : null;
      return { ...g, realized_accuracy };
    });

    return { calibration };
  }

  throw Object.assign(te('Unknown calibration action: {action}', { action }), { code: 'INVALID_INPUT' });
}

// --- Centers ---

async function handleCenter(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'center.list') {
    return query(
      `SELECT c.company_id, c.center_id, c.center_type, c.name, c.is_active,
              c.profit_center_id, pc.name AS profit_center_name
       FROM centers c
       LEFT JOIN centers pc
         ON pc.company_id = c.company_id AND pc.center_id = c.profit_center_id
       WHERE c.company_id = @companyId
       ORDER BY c.center_type, c.center_id`,
      { companyId }
    );
  }

  if (action === 'center.upsert') {
    const { center } = body;
    if (!center || !center.center_id) throw Object.assign(new Error('center_id required'), { code: 'INVALID_INPUT' });
    if (!(await centersEnabled(companyId))) {
      throw Object.assign(te('Turn on cost and profit centers in Settings → Bookkeeping first.'), { code: 'INVALID_INPUT' });
    }

    const centerType = center.center_type || 'Cost';
    if (!['Cost', 'Profit'].includes(centerType)) {
      throw Object.assign(new Error(`center_type must be 'Cost' or 'Profit'`), { code: 'INVALID_INPUT' });
    }

    // Validate profit_center_id constraints (spec §6a).
    if (centerType === 'Cost') {
      if (center.profit_center_id) {
        const [target] = await query(
          `SELECT center_type, is_active FROM centers WHERE company_id = @companyId AND center_id = @profitCenterId`,
          { companyId, profitCenterId: center.profit_center_id }
        );
        if (!target || target.center_type !== 'Profit') {
          throw Object.assign(te('{profit_center_id} is not a valid profit center', { profit_center_id: center.profit_center_id }), { code: 'INVALID_INPUT' });
        }
        if (!target.is_active && center.is_active !== false) {
          throw Object.assign(te('Profit center {id} is inactive', { id: center.profit_center_id }), { code: 'INVALID_INPUT' });
        }
      }
    } else if (center.profit_center_id) {
      throw Object.assign(new Error(`Profit centers must not set profit_center_id`), { code: 'INVALID_INPUT' });
    }

    const row = {
      company_id: companyId,
      center_id: center.center_id,
      center_type: centerType,
      name: center.name || '',
      profit_center_id: center.profit_center_id || null,
      is_active: center.is_active !== false
    };
    const existing = await query(`SELECT center_type FROM centers WHERE company_id = @companyId AND center_id = @center_id`, { companyId, center_id: center.center_id });
    if (existing.length > 0) {
      if (existing[0].center_type !== centerType) {
        const { centerUses, inUseError } = require('./setup-guards');
        const used = await centerUses(companyId, center.center_id);
        if (used.length) throw inUseError(`Center ${center.center_id}`, used, 'its type can’t change');
      }
      if (centerType === 'Profit' && !row.is_active) {
        const under = await query(`SELECT center_id FROM centers WHERE company_id = @companyId AND profit_center_id = @id AND is_active = TRUE ORDER BY center_id`, { companyId, id: center.center_id });
        if (under.length) {
          throw Object.assign(te('{id} still has active cost centers: {list}. Move or deactivate them first.', { id: center.center_id, list: under.map((c) => c.center_id).join(', ') }), { code: 'REFERENTIAL_INTEGRITY' });
        }
      }
      await exec(`UPDATE centers SET center_type = @center_type, name = @name, profit_center_id = @profit_center_id, is_active = @is_active WHERE company_id = @company_id AND center_id = @center_id`, row);
    } else {
      await exec(`INSERT INTO centers (company_id, center_id, center_type, name, profit_center_id, is_active) VALUES (@company_id, @center_id, @center_type, @name, @profit_center_id, @is_active)`, row);
    }
    return { saved: 1 };
  }

  if (action === 'center.delete') {
    const { centerId } = body;
    if (!centerId) throw Object.assign(new Error('centerId required'), { code: 'INVALID_INPUT' });
    const { centerUses, inUseError } = require('./setup-guards');
    const used = await centerUses(companyId, centerId);
    if (used.length) throw inUseError(`Center ${centerId}`, used, 'deactivate it instead');
    await exec(`DELETE FROM centers WHERE company_id = @companyId AND center_id = @centerId`, { companyId, centerId });
    return { deleted: 1 };
  }
}

// Base currency and jurisdiction are fixed once the books have entries
// (Inbox/Settings/Documents pass, 2026-12-07): a new base currency silently
// relabelled every stored amount (SEK 50,000 → EUR 50,000), a new
// jurisdiction switched closing accounts, VAT boxes and SIE under the old
// chart of accounts.
async function assertNoEntriesFor(companyId, field, value, label, why) {
  const cur = await query(`SELECT currency, jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  if (cur.length && String(cur[0][field] || '') === String(value)) return;
  const n = await query(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId`, { companyId });
  if (Number(n[0].n) > 0) {
    throw Object.assign(te('The {label} can\'t change once the books have entries ({why}). Set up a new company instead.', { label, why }), { code: 'CONFLICT' });
  }
}

// --- Journals ---

// MISC, BANK, AP and AR number the system's own vouchers (journal entries
// without a journal, payments, bills, customer invoices). Deactivating one left new vouchers
// unnumbered (accounting setup review, 2026-12-07).
async function assertJournalNotRequired(companyId, journalId) {
  const j = await query(`SELECT code FROM journals WHERE company_id = @companyId AND journal_id = @journalId LIMIT 1`, { companyId, journalId });
  if (j.length && ['MISC', 'BANK', 'AP', 'AR'].includes(String(j[0].code).toUpperCase())) {
    throw Object.assign(te('Journal {value} numbers the system\'s own vouchers and can\'t be deactivated', { value: j[0].code }), { code: 'CONFLICT' });
  }
}

async function handleJournals(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'journals.list') {
    return query(
      `SELECT * FROM journals WHERE company_id = @companyId ${body.includeInactive === true ? '' : 'AND active = true'} ORDER BY code`,
      { companyId }
    );
  }

  if (action === 'journals.save') {
    const { journal } = body;
    if (!journal || !journal.code || !journal.name) throw Object.assign(new Error('journal.code and journal.name required'), { code: 'INVALID_INPUT' });
    const journalId = journal.journal_id || `${companyId}_${journal.code.toLowerCase()}`;
    if (journal.active === false) await assertJournalNotRequired(companyId, journalId);
    await exec(
      `INSERT INTO journals (journal_id, company_id, code, name, active)
       VALUES (@journalId, @companyId, @code, @name, @active)
       ON CONFLICT (journal_id) DO UPDATE SET name = @name, active = @active`,
      { journalId, companyId, code: journal.code, name: journal.name, active: journal.active !== false }
    );
    return { saved: true, journalId };
  }

  if (action === 'journals.delete') {
    const { journalId } = body;
    if (!journalId) throw Object.assign(new Error('journalId required'), { code: 'INVALID_INPUT' });
    await assertJournalNotRequired(companyId, journalId);
    await exec(`UPDATE journals SET active = false WHERE company_id = @companyId AND journal_id = @journalId`, { companyId, journalId });
    return { deleted: true };
  }
}

// --- Settings / Company / Periods ---

async function handleSettings(ctx, action) {
  const { companyId, body } = ctx;

  // IA-spec step 4 (§5.10): the period.close_check action lives in the
  // Periods section service (read-only live checklist). Routed here because
  // the dispatcher keys on the 'period' module prefix.
  if (action === 'period.close') {
    const { handleClose } = require('./period-close');
    return handleClose(ctx);
  }
  if (action === 'period.book_tax') return require('./year-end').bookTax(ctx);
  if (action === 'period.move_result') return require('./year-end').moveResult(ctx);
  if (action === 'period.close_check') {
    const { handlePeriodsService } = require('./periods-page-service');
    return handlePeriodsService(ctx, action);
  }

  if (action === 'company.list') {
    const rows = await query(
      `SELECT company_id, company_name, jurisdiction, currency, reporting_standard, accounting_method, vat_registered, tax_id
       FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies) t
       WHERE rn = 1 ORDER BY company_id`
    );
    return rows.map((r) => ({ ...r, base_currency: r.currency, vat_registered: !!r.vat_registered, tax_id: r.tax_id || '' }));
  }

  // ── Company attribute grid (settings-ux-spec §7 item 1 rev. 3) ──────────
  // The Company tab is an FB.list attribute/value register: fixed rows, one
  // row per setting. The attribute REGISTRY lives here server-side — the
  // client renders what it is given (labels, display strings, editor shapes)
  // and every write is validated server-authoritatively (owner: these are
  // highly sensitive settings — front-end validation is advisory only).
  //
  // Storage split: company-master attributes (name/currency/jurisdiction/
  // tax_id/reporting_standard/vat_registered) live on the append-versioned
  // companies row; everything else is a per-company settings key.
  async function latestCompanyRow(cid) {
    const rows = await query(
      `SELECT * FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies) t
       WHERE company_id = @cid AND rn = 1`,
      { cid }
    );
    return rows[0] || null;
  }
  async function settingsMap(cid) {
    const rows = await query(`SELECT key, value FROM settings WHERE company_id = @cid`, { cid });
    const m = {};
    for (const r of rows) m[r.key] = r.value;
    return m;
  }
  async function putSetting(cid, key, value) {
    const now = new Date().toISOString();
    await exec(`DELETE FROM settings WHERE company_id = @cid AND key = @key`, { cid, key });
    await bulkInsert('settings', [{ company_id: cid, key, value: require('./secrets').forStore(key, String(value)), updated_at: now }]);
  }
  // Merge one field into the company's master record (append-versioned:
  // read latest, override, insert a fresh row — never UPDATE in place).
  async function mergeCompanyRow(cid, patch) {
    const co = await latestCompanyRow(cid);
    if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
    const now = new Date().toISOString();
    await bulkInsert('companies', [{
      company_id: co.company_id,
      company_name: patch.company_name !== undefined ? patch.company_name : co.company_name,
      jurisdiction: patch.jurisdiction !== undefined ? patch.jurisdiction : co.jurisdiction,
      currency: patch.currency !== undefined ? patch.currency : co.currency,
      reporting_standard: patch.reporting_standard !== undefined ? patch.reporting_standard : co.reporting_standard,
      accounting_method: patch.accounting_method !== undefined ? patch.accounting_method : (co.accounting_method || 'accrual'),
      vat_registered: patch.vat_registered !== undefined ? patch.vat_registered : (co.vat_registered === true || co.vat_registered === 1),
      tax_id: patch.tax_id !== undefined ? patch.tax_id : (co.tax_id || null),
      fy_start: co.fy_start,
      fy_end: co.fy_end,
      created_at: now,
    }]);
  }

  if (action === 'company.attr.list') {
    const co = await latestCompanyRow(companyId);
    // Hover hints for coded values (docs/UI.md — Hover hints).
    const ccyName = (code) => {
      try {
        const list = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'db', 'currencies.json'), 'utf8'));
        const c = list.find((x) => x.code === code);
        return c ? code + ' \u2014 ' + c.name : '';
      } catch (_) { return ''; }
    };
    const packs = require('./jurisdiction-packs').listPacks();
    const pack = packs.find((p) => p.code === co?.jurisdiction);
    const standardName = (x) => (x === 'IFRS' ? 'International Financial Reporting Standards' : (pack && pack.reportingStandardNames[x]) || '');
    const standards = [...new Set([...((pack && pack.reportingStandards) || []), 'IFRS', ...(co?.reporting_standard ? [co.reporting_standard] : [])])];
    const methods = { accrual: 'Invoice method', cash: 'Cash method', ...(pack && pack.accountingMethodNames) };
    if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
    const s = await settingsMap(companyId);
    const dash = '—';
    const attrs = [
      { key: 'company_id', label: 'Company ID', type: 'String', value: co.company_id, display: co.company_id, editor: { type: 'text' }, readonly: true },
      { key: 'company_name', label: 'Company Name', type: 'String', value: co.company_name || '', display: co.company_name || dash, editor: { type: 'text' } },
      { key: 'currency', label: 'Base Currency', type: 'String', value: co.currency || '', display: co.currency || dash, hint: ccyName(co.currency), editor: { type: 'text', uppercase: true } },
      { key: 'jurisdiction', label: 'Jurisdiction', type: 'Choice', value: co.jurisdiction || '', display: co.jurisdiction || dash,
        hint: pack ? pack.code + ' \u2014 ' + pack.name : '',
        editor: { type: 'select', options: packs.map((p) => ({ value: p.code, label: `${p.code} — ${p.name}` })) } },
      { key: 'tax_id', label: 'Tax ID', type: 'String', value: co.tax_id || '', display: co.tax_id || dash,
        mistyped: !!co.tax_id && require('./jurisdiction-packs').taxIdProblem(co.jurisdiction, co.tax_id), editor: { type: 'text' } },
      { key: 'reporting_standard', label: 'Reporting Standard', type: 'Choice', value: co.reporting_standard || 'IFRS', display: co.reporting_standard || dash,
        hint: standardName(co.reporting_standard || 'IFRS') ? (co.reporting_standard || 'IFRS') + ' \u2014 ' + standardName(co.reporting_standard || 'IFRS') : '',
        editor: { type: 'select', options: standards } },
      { key: 'accounting_method', label: 'Accounting Method', type: 'Choice', value: co.accounting_method === 'cash' ? 'cash' : 'accrual',
        display: co.accounting_method === 'cash' ? methods.cash : methods.accrual,
        note: (pack && pack.accountingMethodNote) || 'Changes only at the start of a fiscal year with nothing posted yet.',
        editor: { type: 'select', options: [{ value: 'accrual', label: methods.accrual }, { value: 'cash', label: methods.cash }] } },
      { key: 'vat_registered', label: 'VAT/GST Registered', type: 'Boolean', value: co.vat_registered === true || co.vat_registered === 1, display: (co.vat_registered === true || co.vat_registered === 1) ? 'Yes' : 'No', editor: { type: 'checkbox' } },
    ];
    // Pack-declared contact attributes (SRU MEDIELEV #ADRESS/#POSTNR/#POSTORT
    // and contact person/email/phone). One registry row per pack attribute;
    // the Settings Company tab renders them generically like the rows above.
    for (const attr of contactAttributesFor(co.jurisdiction)) {
      const k = 'contact_' + attr.key;
      const row = {
        key: k,
        label: attr.label,
        type: 'String',
        value: s[k] || '',
        display: s[k] || dash,
        editor: { type: 'text' },
      };
      if (attr.required) row.note = 'Required for the tax return file';
      attrs.push(row);
    }
    return attrs;
  }

  if (action === 'company.attr.save') {
    const { key, value } = body;
    if (!key) throw Object.assign(new Error('key required'), { code: 'INVALID_INPUT' });
    const invalid = (m) => Object.assign(new Error(m), { code: 'INVALID_INPUT' });
    switch (key) {
      case 'company_name': {
        const v = String(value || '').trim();
        if (!v) throw invalid('Company name required');
        await mergeCompanyRow(companyId, { company_name: v });
        break;
      }
      case 'currency': {
        const v = String(value || '').trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(v)) throw invalid('Currency must be a 3-letter ISO code');
        await assertNoEntriesFor(companyId, 'currency', v, 'base currency',
          'every stored amount is in the current base currency');
        await mergeCompanyRow(companyId, { currency: v });
        break;
      }
      case 'jurisdiction': {
        const codes = require('./jurisdiction-packs').listPacks().map((p) => p.code);
        if (!codes.includes(value)) throw invalid('Jurisdiction must be one of: ' + codes.join(', '));
        await assertNoEntriesFor(companyId, 'jurisdiction', value, 'jurisdiction',
          'the chart of accounts, VAT codes and closing rules belong to the current one');
        await mergeCompanyRow(companyId, { jurisdiction: value });
        break;
      }
      case 'tax_id':
        await mergeCompanyRow(companyId, { tax_id: String(value || '').trim() || null });
        break;
      case 'reporting_standard': {
        if (value !== 'IFRS' && !require('./jurisdiction-packs').listPacks().some((p) => p.reportingStandards.includes(value))) throw invalid('Unknown reporting standard');
        await mergeCompanyRow(companyId, { reporting_standard: value });
        break;
      }
      case 'vat_registered': {
        const on = value === true || value === 'true';
        if (on) {
          // Registered later: it needs the VAT codes it was created without.
          const co = await latestCompanyRow(companyId);
          if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
          await ensureVatCodes(companyId, co.jurisdiction, String(co.fy_start).slice(0, 10));
        }
        await mergeCompanyRow(companyId, { vat_registered: on });
        break;
      }
      case 'accounting_method': {
        // cash-method spec §2/§10.1: only at a fiscal-year boundary — no
        // bills or payments yet in the fiscal year containing today — and
        // never leaving the cash method while bills are still unbooked.
        if (!['accrual', 'cash'].includes(value)) throw invalid('Accounting method must be accrual or cash');
        const co = await latestCompanyRow(companyId);
        const current = co && co.accounting_method === 'cash' ? 'cash' : 'accrual';
        if (value === current) break;
        // The fiscal year containing today, from the company's fy_start
        // (month-day); falls back to the longest period covering today.
        const today = require('./dates').today();
        let st = null;
        if (co && co.fy_start) {
          const md = String(co.fy_start).slice(5, 10);
          st = `${today.slice(0, 4)}-${md}`;
          if (st > today) st = `${Number(today.slice(0, 4)) - 1}-${md}`;
        } else {
          const fy = await query(
            `SELECT start_date FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn FROM periods WHERE company_id = @companyId) WHERE rn = 1
               AND start_date <= CAST(@t AS DATE) AND end_date >= CAST(@t AS DATE) ORDER BY end_date - start_date DESC LIMIT 1`,
            { companyId, t: today });
          if (fy.length) st = String(fy[0].start_date).slice(0, 10);
        }
        if (st) {
          const used = await query(
            `SELECT (SELECT COUNT(*) FROM bills WHERE company_id = @companyId AND status NOT IN ('draft', 'rejected') AND CAST(date AS DATE) >= CAST(@st AS DATE))
                  + (SELECT COUNT(*) FROM invoices WHERE company_id = @companyId AND status <> 'draft' AND date >= CAST(@st AS DATE))
                  + (SELECT COUNT(*) FROM payments WHERE company_id = @companyId AND voided_at IS NULL AND CAST(date AS DATE) >= CAST(@st AS DATE)) AS n`,
            { companyId, st });
          if (Number(used[0].n) > 0) throw invalid(`The accounting method can only change at the start of a fiscal year with nothing posted yet; this fiscal year (from ${st}) already has bills, invoices or payments.`);
        }
        if (current === 'cash') {
          const unb = await query(`SELECT COUNT(*) AS n FROM bills WHERE company_id = @companyId AND status = 'posted' AND booked_at IS NULL AND cash_lines IS NOT NULL`, { companyId });
          const [unbInv] = await query(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND status = 'issued' AND booked_at IS NULL AND cash_lines IS NOT NULL`, { companyId });
          if (Number(unbInv.n) > 0) throw invalid(i18n.te('{n} customer invoice(s) are still unbooked under the cash method; run "Book open invoices" at the last year end first.', { n: Number(unbInv.n) }));
          if (Number(unb[0].n) > 0) throw invalid(`${unb[0].n} bill(s) are still unbooked under the cash method; run "Book open invoices" at the last year end first.`);
        }
        await mergeCompanyRow(companyId, { accounting_method: value });
        break;
      }
      default: {
        // Pack-declared contact attributes (contact_<attr.key>). Validated
        // server-side against the jurisdiction pack: unknown keys reject
        // with the same 'Unknown company attribute' INVALID_INPUT as above;
        // format-bearing attributes (e.g. SE postnr) are regex-validated.
        if (String(key).startsWith('contact_')) {
          const attrKey = String(key).slice('contact_'.length);
          const co = await latestCompanyRow(companyId);
          if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
          const attr = contactAttributesFor(co.jurisdiction).find((a) => a.key === attrKey);
          if (!attr) throw invalid(`Unknown company attribute: ${key}`);
          const v = String(value == null ? '' : value).trim();
          if (attr.format && v && !new RegExp(attr.format).test(v)) {
            throw invalid(`${attr.label} has the wrong format${attr.formatHint ? ' (' + attr.formatHint + ')' : ''}`);
          }
          await putSetting(companyId, key, v);
          break;
        }
        throw Object.assign(te('Unknown company attribute: {key}', { key }), { code: 'INVALID_INPUT' });
      }
    }
    return { saved: true, key };
  }

  if (action === 'posting_rules.attr.list') {
    const s = await settingsMap(companyId);
    const providerIds = listProviderIds();
    const curProvider = s.fx_provider || MANUAL_PROVIDER;
    const providerNames = { [MANUAL_PROVIDER]: 'Manual (no auto-download)' };
    for (const id of providerIds) {
      try { providerNames[id] = require(`./fxProviders/${id}.js`).name || id; } catch (e) { providerNames[id] = id; }
    }
    const pctFraction = parseFloat(s.vat_tolerance_pct);
    const pctDisplay = isNaN(pctFraction) ? 1 : Math.round(pctFraction * 100 * 100) / 100;
    const flatNum = parseFloat(s.vat_tolerance);
    const fxBandFraction = parseFloat(s.fx_match_band_pct);
    const fxBandDisplay = isNaN(fxBandFraction) ? 15 : Math.round(fxBandFraction * 100 * 100) / 100;
    const billToleranceFraction = parseFloat(s.bill_match_tolerance_pct);
    const billToleranceDisplay = isNaN(billToleranceFraction) ? 2 : Math.round(billToleranceFraction * 100 * 100) / 100;
    const writeOffPctFraction = parseFloat(s.write_off_threshold_pct);
    const writeOffPctDisplay = isNaN(writeOffPctFraction) ? 1 : Math.round(writeOffPctFraction * 100 * 100) / 100;
    const writeOffFlatNum = parseFloat(s.write_off_threshold);
    const dash = '—';
    // Settings → Bookkeeping (#348): foreign currency first, its rows only
    // while it's on; then the tolerances, each amount next to its %.
    const fxOn = s.fx_tracking === 'true';
    const num = (v, d) => (isNaN(parseFloat(v)) ? d : parseFloat(v));
    const attrs = [
      { key: 'multi_currency', label: 'Foreign currencies', type: 'Boolean', value: fxOn, display: fxOn ? 'Yes' : 'No', editor: { type: 'checkbox' },
        hint: 'Bills, payments and bank accounts in other currencies, with exchange rates.' },
    ];
    if (fxOn) attrs.push(
      { key: 'fx_provider', label: 'Exchange rates from', type: 'Choice', value: curProvider, display: providerNames[curProvider] || curProvider,
        editor: { type: 'select', options: [{ value: MANUAL_PROVIDER, label: providerNames[MANUAL_PROVIDER] }].concat(providerIds.map((id) => ({ value: id, label: providerNames[id] }))) } },
      { key: 'fx_provider_api_key', label: 'Exchange-rate API key', type: 'String', value: '', display: s.fx_provider_api_key ? '••••' + String(s.fx_provider_api_key).slice(-4) : dash,
        editor: { type: 'text' }, hint: 'Only some sources need one. Blank keeps the stored key.' },
      { key: 'fx_match_band_pct', label: 'Exchange-rate match band (%)', type: 'Number', value: fxBandDisplay, display: fxBandDisplay.toFixed(2) + '%', editor: { type: 'number', step: '1' },
        hint: 'How far a bank amount may drift from a foreign bill’s booked rate and still be suggested as its payment.' },
    );
    const centersOn = s.centers_enabled === 'true';
    const inv = require('./invoicing'), support = inv.countrySupport(inv.packInvoicing((await inv.latestCompany({ query }, companyId)).jurisdiction));
    const invoicingBlocked = support.level === 'blocked' && s.invoicing_enabled !== 'true' ? { readonly: true, display: support.label, hint: support.text } : {};
    attrs.push(
      { key: 'centers_enabled', label: 'Cost and profit centers', type: 'Boolean', value: centersOn, display: centersOn ? 'Yes' : 'No', editor: { type: 'checkbox' },
        hint: 'Tag voucher and bill lines with the part of the business they belong to. Set the centers up under Accounting → Cost/Profit Centers. Turning this off hides them; nothing already posted changes.' },
      { key: 'invoicing_enabled', label: 'Customer invoices', type: 'Boolean', value: s.invoicing_enabled === 'true', display: s.invoicing_enabled === 'true' ? 'Yes' : 'No', editor: { type: 'checkbox' },
        hint: 'Shows Receivables (invoices and customers) and Settings → Invoicing. Turning this off hides them; nothing is deleted.', ...invoicingBlocked },
      { key: 'vat_tolerance', label: 'VAT tolerance (amount)', type: 'Number', value: isNaN(flatNum) ? 0.5 : flatNum, display: (isNaN(flatNum) ? 0.5 : flatNum).toFixed(2), editor: { type: 'number', step: '0.01' },
        hint: 'A VAT amount may differ from the computed one by up to the larger of this amount or the % below.' },
      { key: 'vat_tolerance_pct', label: 'VAT tolerance (%)', type: 'Number', value: pctDisplay, display: pctDisplay.toFixed(2) + '%', editor: { type: 'number', step: '0.1' } },
      { key: 'bill_extraction_tolerance', label: 'Bill reading tolerance', type: 'Number', value: num(s.bill_extraction_tolerance, 0.5), display: num(s.bill_extraction_tolerance, 0.5).toFixed(2), editor: { type: 'number', step: '0.01' },
        hint: 'How far the lines read from a bill may add up differently from its total before the bill is flagged.' },
      { key: 'bill_match_tolerance_pct', label: 'Bill match tolerance (%)', type: 'Number', value: billToleranceDisplay, display: billToleranceDisplay.toFixed(2) + '%', editor: { type: 'number', step: '0.5' },
        hint: 'A payment this much below a bill (an early-payment discount) is still suggested as its payment, not matched automatically.' },
      { key: 'write_off_threshold', label: 'Write-off limit (amount)', type: 'Number', value: isNaN(writeOffFlatNum) ? 1 : writeOffFlatNum, display: (isNaN(writeOffFlatNum) ? 1 : writeOffFlatNum).toFixed(2), editor: { type: 'number', step: '0.01' },
        hint: 'A bill’s last remainder can be written off up to the larger of this amount or the % below (of the bill) — for rounding and exchange-rate leftovers.' },
      { key: 'write_off_threshold_pct', label: 'Write-off limit (%)', type: 'Number', value: writeOffPctDisplay, display: writeOffPctDisplay.toFixed(2) + '%', editor: { type: 'number', step: '0.1' } },
    );
    return attrs;
  }

  if (action === 'ai.attr.list') {
    const s = await settingsMap(companyId);
    const dash = '—';
    // #329: the provider row — choosing one fills in the rows below it.
    const { PRESETS, presetById, presetForEndpoint } = require('./ai-presets');
    const curPreset = presetForEndpoint(s.llm_endpoint_url);
    const curP = presetById(curPreset);
    // Settings → AI (#348): what most people set, then the agent; the rest
    // (endpoints, temperature, polling, inbox folder) under Advanced.
    const agentOn = s.agent_enabled === 'true';
    const key4 = (k) => (s[k] ? '••••' + String(s[k]).slice(-4) : dash);
    const aiAttrs = [
      { key: 'ai_provider', label: 'Provider', type: 'Choice',
        value: curPreset, display: curP ? curP.label : (curPreset === 'custom' ? 'Custom' : 'Not set'),
        hint: curP ? curP.keyHint : 'Choosing a provider fills in its address and recommended models; Custom keeps what is entered under Advanced.',
        editor: { type: 'select', options: [{ value: '', label: '— choose —' }].concat(PRESETS.map((p) => ({ value: p.id, label: p.label })), [{ value: 'custom', label: 'Custom' }]) } },
      { key: 'llm_api_key', label: 'API key', type: 'String', value: '', display: key4('llm_api_key'),
        editor: { type: 'text' }, hint: 'Blank keeps the stored key.' },
      { key: 'llm_model', label: 'Model', type: 'String', value: s.llm_model || '', display: s.llm_model || dash, editor: { type: 'text' },
        hint: 'Reads bank statements and bills, and answers in chat.' },
      { key: 'llm_vision_model', label: 'Picture model', type: 'String', value: s.llm_vision_model || '', display: s.llm_vision_model || dash, editor: { type: 'text' },
        hint: 'Reads photos and scanned PDFs.' },
      { key: 'choose_models', label: 'Models', type: 'Action', value: '', display: '', editor: { type: 'action', action: 'ai.models.list', label: 'Choose models…' }, readonly: true },
      { key: 'test_connection', label: 'Connection', type: 'Action', value: '', display: '', editor: { type: 'action', action: 'ai.test_connection', label: 'Test connection' }, readonly: true },
      { key: 'agent_enabled', label: 'Agent', type: 'Boolean', value: agentOn, display: agentOn ? 'On' : 'Off', editor: { type: 'checkbox' },
        hint: 'Reads new files in the inbox folder and prepares proposals for you to approve.' },
    ];
    // Which account the agent works as is chosen on Settings → Access (#347).
    const advanced = [
      { key: 'llm_endpoint_url', label: 'Address', type: 'String', value: s.llm_endpoint_url || '', display: s.llm_endpoint_url || dash, editor: { type: 'text' },
        hint: 'Filled in by the provider; change it only for Custom.' },
      { key: 'llm_vision_endpoint_url', label: 'Picture model address', type: 'String', value: s.llm_vision_endpoint_url || '', display: s.llm_vision_endpoint_url || 'Same as Address', editor: { type: 'text' } },
      { key: 'llm_vision_api_key', label: 'Picture model API key', type: 'String', value: '', display: s.llm_vision_api_key ? key4('llm_vision_api_key') : 'Same as API key',
        editor: { type: 'text' }, hint: 'Blank keeps the stored key.' },
      { key: 'llm_temperature', label: 'Temperature', type: 'Number', value: Number(s.llm_temperature || '0.1'), display: s.llm_temperature || '0.1', editor: { type: 'number', step: '0.1' },
        hint: 'Lower is more predictable. 0.1 suits bookkeeping.' },
      { key: 'agent_inbox_path', label: 'Inbox folder', type: 'String', value: s.agent_inbox_path || '', display: s.agent_inbox_path || 'The default folder', editor: { type: 'text' },
        hint: 'Where the agent looks for new files.' },
      { key: 'agent_poll_interval_ms', label: 'Check for files every (ms)', type: 'Number', value: Number(s.agent_poll_interval_ms || '30000'), display: s.agent_poll_interval_ms || '30000', editor: { type: 'number' } },
    ];
    if (body.group === 'advanced') return advanced;
    if (body.group === 'main') return aiAttrs;
    return aiAttrs.concat(advanced);
  }

  if (action === 'posting_rules.attr.save') {
    const { key, value } = body;
    if (!key) throw Object.assign(new Error('key required'), { code: 'INVALID_INPUT' });
    const invalid = (m) => Object.assign(new Error(m), { code: 'INVALID_INPUT' });
    let triggerFxScan = false; // fire-and-forget after the switch
    switch (key) {
      case 'multi_currency':
        await putSetting(companyId, 'fx_tracking', (value === true || value === 'true') ? 'true' : 'false');
        triggerFxScan = (value === true || value === 'true');
        break;
      case 'centers_enabled':
        await putSetting(companyId, 'centers_enabled', (value === true || value === 'true') ? 'true' : 'false');
        break;
      case 'invoicing_enabled':
        await require('./invoicing').setSwitch(companyId, value);
        break;
      case 'fx_provider': {
        if (value !== MANUAL_PROVIDER && !providerExists(value)) throw invalid(`Unknown FX provider: ${value}`);
        await putSetting(companyId, 'fx_provider', value);
        triggerFxScan = value !== MANUAL_PROVIDER;
        break;
      }
      case 'fx_provider_api_key': {
        const v = String(value || '').trim();
        if (v) await putSetting(companyId, 'fx_provider_api_key', v);
        break;
      }
      case 'vat_tolerance': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Flat tolerance must be a non-negative number');
        await putSetting(companyId, 'vat_tolerance', String(n));
        break;
      }
      case 'vat_tolerance_pct': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Tolerance % must be a non-negative number');
        await putSetting(companyId, 'vat_tolerance_pct', String(n / 100));
        break;
      }
      case 'bill_extraction_tolerance': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Bill extraction tolerance must be a non-negative number');
        await putSetting(companyId, 'bill_extraction_tolerance', String(n));
        break;
      }
      case 'fx_match_band_pct': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('FX match band % must be a non-negative number');
        await putSetting(companyId, 'fx_match_band_pct', String(n / 100));
        break;
      }
      case 'bill_match_tolerance_pct': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Bill match tolerance % must be a non-negative number');
        await putSetting(companyId, 'bill_match_tolerance_pct', String(n / 100));
        break;
      }
      case 'write_off_threshold': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Write-off threshold must be a non-negative number');
        await putSetting(companyId, 'write_off_threshold', String(n));
        break;
      }
      case 'write_off_threshold_pct': {
        const n = Number(value);
        if (!isFinite(n) || n < 0) throw invalid('Write-off threshold % must be a non-negative number');
        await putSetting(companyId, 'write_off_threshold_pct', String(n / 100));
        break;
      }
      default:
        throw Object.assign(te('Unknown posting rules attribute: {key}', { key }), { code: 'INVALID_INPUT' });
    }
    // When multi-currency is enabled or a real provider is set,
    // fire-and-forget an immediate FX scan for this company (fx-automation-
    // spec §4b). The save response returns immediately; the scan runs in the
    // background — same pattern as the period hook (§4).
    if (triggerFxScan) {
      const { scanCompany } = require('./fx-scanner');
      try {
        const rows = await query('SELECT currency FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies) t WHERE company_id = @cid AND rn = 1', { cid: String(companyId) });
        if (rows.length > 0 && rows[0].currency) {
          scanCompany(String(companyId), String(rows[0].currency)).catch((e) => {
            console.error('Triggered FX scan failed:', e.message);
          });
        }
      } catch (e) {
        console.error('Triggered FX scan setup failed:', e.message);
      }
    }
    return { saved: true, key };
  }

  if (action === 'ai.attr.save') {
    const { key, value } = body;
    if (!key) throw Object.assign(new Error('key required'), { code: 'INVALID_INPUT' });
    // #329: a provider preset fills in the endpoint and recommended models
    // (the vision settings are cleared, so pictures reuse the main endpoint
    // and key). The stored key is kept; Custom changes nothing.
    if (key === 'ai_provider') {
      const { presetById } = require('./ai-presets');
      if (!value || value === 'custom') return { saved: true, key };
      const p = presetById(String(value));
      if (!p) throw Object.assign(te('Unknown AI provider: {value}', { value }), { code: 'INVALID_INPUT' });
      // The recommended models (repository file, bundled fallback), the first
      // ones the provider's live list still offers.
      const { listModels, recommendations, pickRecommended } = require('./ai-models');
      const cur = await settingsMap(companyId);
      const list = await listModels({ endpoint: p.endpoint, apiKey: cur.llm_api_key || '' });
      const rec = pickRecommended(p.id, list, await recommendations());
      await putSetting(companyId, 'llm_endpoint_url', p.endpoint);
      if (rec.model) await putSetting(companyId, 'llm_model', rec.model);
      if (rec.vision) await putSetting(companyId, 'llm_vision_model', rec.vision);
      await putSetting(companyId, 'llm_vision_endpoint_url', '');
      await putSetting(companyId, 'llm_vision_api_key', '');
      return { saved: true, key, preset: p.id, model: rec.model, vision: rec.vision };
    }
    const validAiKeys = [
      'agent_enabled', 'agent_pipeline_email', 'agent_poll_interval_ms', 'agent_inbox_path',
      'llm_endpoint_url', 'llm_api_key', 'llm_model', 'llm_temperature',
      'llm_vision_endpoint_url', 'llm_vision_model', 'llm_vision_api_key',
    ];
    if (!validAiKeys.includes(key)) {
      throw Object.assign(te('Unknown AI attribute: {key}', { key }), { code: 'INVALID_INPUT' });
    }
    // API keys: blank keeps the stored key (same convention as FX API key)
    if ((key === 'llm_api_key' || key === 'llm_vision_api_key') && !value) {
      return { saved: true, key };
    }
    if (key === 'agent_enabled') {
      await putSetting(companyId, key, value === true || value === 'true' ? 'true' : 'false');
      await require('./boot-state').syncAgent(); // starts or stops it now, not at the next restart
      return { saved: true, key };
    }
    if (key === 'agent_pipeline_email') {
      const email = String(value || '').trim().toLowerCase();
      if (email) {
        const [agentRow] = await query(
          `SELECT 1 FROM user_permissions
           WHERE (company_id = @companyId OR company_id = '*') AND role = 'agent' AND email = @email LIMIT 1`,
          { companyId, email }
        );
        if (!agentRow) {
          throw Object.assign(te('{email} does not have the agent role — give it role Agent on Settings → Access first', { email }), { code: 'INVALID_INPUT' });
        }
      }
      await putSetting(companyId, 'agent_pipeline_email', email);
      return { saved: true, key };
    }
    await putSetting(companyId, key, String(value));
    return { saved: true, key };
  }

  // ai.models.list (#329): the provider's live model list for the picker —
  // OpenRouter's public catalogue with capabilities, prices and retirement
  // dates; other endpoints' own list (names only) with the stored key — plus
  // the recommended main/vision models and the ones chosen now.
  if (action === 'ai.models.list') {
    const s = await settingsMap(companyId);
    const { listModels, recommendations, pickRecommended } = require('./ai-models');
    const { presetForEndpoint } = require('./ai-presets');
    const provider = presetForEndpoint(s.llm_endpoint_url);
    const list = await listModels({ endpoint: s.llm_endpoint_url, apiKey: s.llm_api_key || '' });
    const reco = await recommendations();
    return { provider, source: list.source, detailed: list.detailed, error: list.error || null, models: list.models,
      recommended: pickRecommended(provider, list, reco), recommendationsFrom: reco._source,
      current: { model: s.llm_model || null, vision: s.llm_vision_model || null } };
  }

  // ai.test_connection (settings-ai-flattened-spec.md, issue #179): read-only
  // health check against the configured LLM endpoint. Mirrors the request
  // shape used by tier4LLMReason (agent-loop.js): GET {url}/v1/models with an
  // Authorization Bearer header when an API key is set. 10s timeout so the UI
  // never hangs waiting on an unresponsive endpoint.
  if (action === 'ai.test_connection') {
    const s = await settingsMap(companyId);
    const url = s.llm_endpoint_url;
    if (!url) return { ok: false, error: 'No LLM endpoint URL configured' };
    const apiKey = s.llm_api_key || '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const resp = await fetch(`${url.replace(/\/v1\/?$/, '')}/v1/models`, {
        method: 'GET',
        headers: { ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}) },
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        return { ok: false, error: `LLM connection failed (HTTP ${resp.status})` };
      }
      const data = await resp.json().catch(() => ({}));
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean)
        : Array.isArray(data?.models) ? data.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean)
        : [];
      // #329: are the models entered actually offered? (A mistyped name
      // otherwise only shows when a statement fails.) Unknown when the
      // provider lists none.
      const have = new Set(models);
      const check = (m) => (!m ? null : (models.length ? have.has(m) : null));
      // Retirement dates, where the provider publishes them (OpenRouter).
      const expiresOf = (m) => {
        const e = Array.isArray(data?.data) ? data.data.find((x) => x && x.id === m) : null;
        return (e && e.expiration_date) || null;
      };
      return { ok: true, models, model: s.llm_model || null, modelFound: check(s.llm_model), modelExpires: expiresOf(s.llm_model),
        visionModel: s.llm_vision_model || null, visionModelFound: check(s.llm_vision_model), visionModelExpires: expiresOf(s.llm_vision_model) };
    } catch (err) {
      if (err && err.name === 'AbortError') return { ok: false, error: 'Connection timed out (10s)' };
      return { ok: false, error: `Connection failed: ${(err && err.message) || String(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  // settings-ux-spec §7 item 1 (rev 2026-07-27): danger-zone delete of the
  // CURRENT company (ctx.companyId is the target). Guards, in order:
  //   (1) cannot delete the LAST remaining company;
  //   (2) cannot delete a company that has journal entries — books are not
  //       droppable by one modal; only setup-only companies can be removed.
  // On success the client redirects to a surviving company.
  if (action === 'company.delete') {
    const all = await query(`SELECT DISTINCT company_id FROM companies ORDER BY company_id`);
    if (all.length <= 1) {
      throw Object.assign(new Error('Cannot delete the last remaining company.'), { code: 'INVALID_STATE' });
    }
    const cnt = await query(`SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId`, { companyId });
    const n = Number((cnt[0] && cnt[0].n) || 0);
    if (n > 0) {
      throw Object.assign(te('Cannot delete company "{companyId}": it has {n} journal lines. Only companies without posted books can be deleted.', { companyId, n }), { code: 'INVALID_STATE' });
    }
    // Cascade the setup-only residue (children before the companies row).
    // fx_rates is intentionally untouched — the rate table is installation-global.
    const TABLES = ['voucher_lines', 'vouchers', 'payments', 'bills', 'invoices', 'invoice_lines', 'invoice_sequences', 'invoice_documents', 'company_logos', 'attachments', 'reconciliations', 'statement_balances', 'bank_mappings',
      'centers', 'vat_codes', 'periods', 'journal_sequences', 'journals', 'accounts',
      'settings', 'user_permissions', 'idempotency_keys', 'partners', 'audit_log', 'companies'];
    for (const t of TABLES) {
      await exec(`DELETE FROM ${t} WHERE company_id = @companyId`, { companyId });
    }
    return { deleted: companyId, remaining: all.filter((c) => c.company_id !== companyId).map((c) => c.company_id) };
  }

  if (action === 'period.list') {
    const rows = await query(
      `SELECT period_name, start_date, end_date, locked, tax_attrs
       FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
         FROM periods WHERE company_id = @companyId
       ) WHERE rn = 1
       ORDER BY start_date DESC`,
      { companyId }
    );
    return rows.map((r) => ({
      company_id: companyId,
      period_id: r.period_name || '',
      start_date: r.start_date || '',
      end_date: r.end_date || '',
      locked: !!r.locked,
      // §3 (Fiscal/Filings Lifecycle spec): expose tax_attrs so the Close
      // Checklist's ~-attest toggle can patch a single sub-key instead of
      // replacing the whole column (the latent data-loss bug in §1.7).
      // JSON.parse here — the column is a VARCHAR holding JSON text.
      tax_attrs: r.tax_attrs ? JSON.parse(r.tax_attrs) : {},
    }));
  }

  if (action === 'period.save') {
    const { periods } = body;
    if (!periods || !Array.isArray(periods) || periods.length === 0) throw Object.assign(new Error('periods array required'), { code: 'INVALID_INPUT' });
    const validPeriods = periods.filter((p) => p.period_id && p.start_date && p.end_date);
    if (validPeriods.length === 0) return { saved: 0 };
    // Bulk replace is for a new company only (new-company page): on one with
    // periods it deleted every lock and checklist attestation (calendar
    // review, 2026-12-07). Existing periods are edited one at a time
    // through period.upsert, which checks each change.
    const have = await query(`SELECT COUNT(*) AS n FROM periods WHERE company_id = @companyId`, { companyId });
    if (Number(have[0].n) > 0) {
      throw Object.assign(new Error('This company already has periods — edit them one at a time in Calendar → Periods'), { code: 'CONFLICT' });
    }
    const now = new Date().toISOString();
    const rows = validPeriods.map((p) => ({ company_id: companyId, period_name: p.period_id, start_date: p.start_date, end_date: p.end_date, locked: !!p.locked, created_at: now, updated_at: now }));
    // DELETE + INSERT: clean replace (no row accumulation)
    await exec(`DELETE FROM periods WHERE company_id = @companyId`, { companyId });
    await bulkInsert('periods', rows);
    return { saved: rows.length };
  }

  if (action === 'period.upsert') {
    const { period } = body;
    if (!period || !period.period_id || !period.start_date || !period.end_date) throw Object.assign(new Error('period_id, start_date, end_date required'), { code: 'INVALID_INPUT' });
    const now = new Date().toISOString();

    const existing = await query(`SELECT period_name, locked, CAST(start_date AS VARCHAR) AS s, CAST(end_date AS VARCHAR) AS e FROM periods WHERE company_id = @companyId AND period_name = @name`, { companyId, name: period.period_id });
    const taxAttrs = period.tax_attrs != null ? JSON.stringify(period.tax_attrs) : null;
    // Server-side rules for a period's dates (calendar review, 2026-12-07;
    // only the screen checked before).
    const ns = String(period.start_date).slice(0, 10), ne = String(period.end_date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ns) || !/^\d{4}-\d{2}-\d{2}$/.test(ne)) {
      throw Object.assign(new Error('Start and end must be dates (YYYY-MM-DD)'), { code: 'INVALID_INPUT' });
    }
    if (ns > ne) throw Object.assign(new Error('The start date must be on or before the end date'), { code: 'INVALID_INPUT' });
    const overlap = await query(
      `SELECT period_name FROM periods WHERE company_id = @companyId AND period_name <> @name
         AND start_date <= CAST(@ne AS DATE) AND end_date >= CAST(@ns AS DATE) LIMIT 1`,
      { companyId, name: period.period_id, ns, ne });
    if (overlap.length) {
      throw Object.assign(te('The dates overlap period {value}', { value: overlap[0].period_name }), { code: 'CONFLICT' });
    }
    if (existing.length > 0) {
      const oldLocked = !!existing[0].locked;
      // A request without a lock state keeps the current one (it unlocked
      // the period before).
      const newLocked = period.locked === undefined || period.locked === null ? oldLocked : !!period.locked;
      const os = String(existing[0].s).slice(0, 10), oe = String(existing[0].e).slice(0, 10);
      const datesChange = os !== ns || oe !== ne;
      if (datesChange && oldLocked) {
        throw Object.assign(te('Period {period_id} is locked — unlock it before changing its dates', { period_id: period.period_id }), { code: 'PERIOD_LOCKED' });
      }
      if (datesChange) {
        // Entries the new range no longer covers must fall in another period.
        const orphaned = await query(
          `SELECT COUNT(*) AS n, MIN(je.date)::VARCHAR AS first FROM journal_entries je
           WHERE je.company_id = @companyId AND je.date BETWEEN CAST(@os AS DATE) AND CAST(@oe AS DATE)
             AND NOT (je.date BETWEEN CAST(@ns AS DATE) AND CAST(@ne AS DATE))
             AND NOT EXISTS (SELECT 1 FROM periods p WHERE p.company_id = je.company_id AND p.period_name <> @name
                               AND je.date BETWEEN p.start_date AND p.end_date)`,
          { companyId, name: period.period_id, os, oe, ns, ne });
        if (Number(orphaned[0].n) > 0) {
          throw Object.assign(te('{value} journal entries (from {value2}) would fall outside every period', { value: orphaned[0].n, value2: orphaned[0].first }), { code: 'CONFLICT' });
        }
      }
      await exec(`UPDATE periods SET start_date=@start, end_date=@end, locked=@locked, tax_attrs=COALESCE(@taxAttrs, tax_attrs), updated_at=@now WHERE company_id=@companyId AND period_name=@name`,
        { companyId, name: period.period_id, start: period.start_date, end: period.end_date, locked: newLocked, taxAttrs, now });
      // A2 (§3.2): emit period.locked / period.unlocked on actual transitions.
      // A new period born locked is a creation, not a transition — skipped.
      if (!oldLocked && newLocked) {
        await emitEvent(ctx, 'period.locked', 'period', period.period_id, { period_id: period.period_id, start_date: period.start_date, end_date: period.end_date });
      } else if (oldLocked && !newLocked) {
        await emitEvent(ctx, 'period.unlocked', 'period', period.period_id, { period_id: period.period_id, start_date: period.start_date, end_date: period.end_date });
      }
    } else {
      await bulkInsert('periods', [{ company_id: companyId, period_name: period.period_id, start_date: period.start_date, end_date: period.end_date, locked: !!period.locked, tax_attrs: taxAttrs, created_at: now, updated_at: now }]);
      // fx-automation-spec §4: fire-and-forget backfill on new period creation.
      // Never awaited — the upsert response returns immediately.
      backfillPeriod(companyId, String(period.start_date).slice(0, 10), String(period.end_date).slice(0, 10));
    }
    return { saved: true };
  }

  if (action === 'period.delete') {
    const { periodId } = body;
    if (!periodId) throw Object.assign(new Error('periodId required'), { code: 'INVALID_INPUT' });
    // Referenced-check (the settings-ux spec §5): periods relate to journal
    // entries by date-range containment — refuse to delete a period whose range
    // contains entries, or the period-lock structure is orphaned.
    const prow = await query(
      `SELECT start_date, end_date FROM periods WHERE company_id = @companyId AND period_name = @periodId ORDER BY created_at DESC LIMIT 1`,
      { companyId, periodId }
    );
    if (prow.length > 0) {
      const cnt = await query(
        `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM journal_entries WHERE company_id = @companyId AND date BETWEEN @start AND @end`,
        { companyId, start: prow[0].start_date, end: prow[0].end_date }
      );
      const n = cnt.length > 0 ? Number(cnt[0].n) : 0;
      if (n > 0) {
        throw Object.assign(
          te('Cannot delete period "{periodId}": {n} journal lines fall within its date range.', { periodId, n }),
          { code: 'INVALID_STATE' }
        );
      }
    }
    await exec(`DELETE FROM periods WHERE company_id = @companyId AND period_name = @periodId`, { companyId, periodId });
    return { deleted: true };
  }

  // API keys and tokens never leave the server once saved (security.js).
  const SECRETS_OUT = (k, v) => require('./security').maskSecrets({ [k]: v })[k];
  if (action === 'settings.get') {
    const rows = await query(`SELECT key, value FROM settings WHERE company_id = @companyId`, { companyId });
    const settings = {};
    for (const row of rows) settings[row.key] = SECRETS_OUT(row.key, row.value);
    const coRows = await query(
      `SELECT company_name, fy_start, fy_end FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`,
      { companyId }
    );
    if (coRows.length > 0) {
      settings.companyName = coRows[0].company_name;
      settings.fyStart = String(coRows[0].fy_start || '');
      settings.fyEnd = String(coRows[0].fy_end || '');
    }
    return settings;
  }

  if (action === 'settings.ai.test') {
    const { endpoint_url, api_key, model } = body;
    if (!endpoint_url) throw Object.assign(new Error('endpoint_url required'), { code: 'INVALID_INPUT' });
    const url = String(endpoint_url).replace(/\/v1\/?$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (api_key) headers['Authorization'] = `Bearer ${api_key}`;
    const t0 = Date.now();
    let r;
    try {
      r = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({
          model: model || 'default',
          messages: [{ role: 'user', content: 'Respond with: ok' }],
          max_tokens: 5,
        }),
      });
    } catch (fetchErr) {
      const latency_ms = Date.now() - t0;
      return { ok: false, error: `Connection failed: ${fetchErr.message}`, latency_ms };
    }
    const latency_ms = Date.now() - t0;
    if (r.ok) return { ok: true, latency_ms };
    const text = await r.text().catch(() => '');
    return { ok: false, error: `LLM connection failed (HTTP ${r.status})`, latency_ms };
  }
}

// --- Permissions ---

async function assertNotLastOwner(companyId, { excludeEmail, newRole }) {
  if (newRole === 'owner') return; // still an owner after the write, trivially fine
  const rows = await query(
    `SELECT 1 FROM user_permissions
     WHERE (company_id = @companyId OR company_id = '*') AND role = 'owner' AND email != @excludeEmail
     LIMIT 1`,
    { companyId, excludeEmail }
  );
  if (rows.length === 0) {
    throw Object.assign(te('Cannot remove the last owner of "{companyId}". Grant another owner first.', { companyId }), { code: 'INVALID_STATE' });
  }
}

async function handlePermissions(ctx, action) {
  const { companyId, body, userEmail } = ctx;

  if (action === 'permissions.list') {
    const rows = await query(`SELECT p.*, u.password_hash IS NOT NULL AS has_password, u.disabled_at, u.must_change_password, u.totp_enabled_at IS NOT NULL AS two_step
      FROM user_permissions p LEFT JOIN users u ON u.email = p.email
      WHERE p.company_id = @companyId OR p.company_id = '*' ORDER BY p.email, p.company_id = '*' DESC`, { companyId });
    // One row per person: a grant for all companies ('*') covers a company
    // grant of the same or a lower role (sign-in setup adds '*' for the owner).
    const lvl = (r) => ROLE_HIERARCHY[r] || 0;
    const global = new Map(rows.filter((r) => r.company_id === '*').map((r) => [r.email, r.role]));
    // #347: the account the AI pipeline works as (the chosen one, or the only agent).
    let pipeline = null;
    try { pipeline = await require('./agent-loop').getAgentAccount(companyId); } catch (e) { /* none */ }
    return rows
      .filter((r) => r.company_id === '*' || !global.has(r.email) || lvl(r.role) > lvl(global.get(r.email)))
      .map((r) => ({ ...r, pipeline: r.email === pipeline, signin: r.role === 'agent' ? 'agent' : r.disabled_at ? 'disabled' : r.has_password ? (r.must_change_password ? 'temporary' : 'yes') : 'none' }));
  }

  // Sign-in, phase 2 (docs/sign-in-spec.md §9): an owner of every company
  // sets a temporary password (shown once; changed at first sign-in) or
  // disables / re-enables a person. Both end that person's sessions.
  if (action === 'users.security_log') {
    if (!(await ownsAllCompanies(userEmail))) throw ALL_OWNER('The security log');
    return require('./security-log').listSecurity({ limit: body.limit });
  }
  if (action === 'users.two_step_off') {
    const signin = require('./signin');
    if (!(await ownsAllCompanies(userEmail))) throw ALL_OWNER('Turning off two-step sign-in');
    const email = signin.norm(body.email);
    if (!email) throw Object.assign(new Error('email required'), { code: 'INVALID_INPUT' });
    if (userEmail && signin.norm(userEmail) === email) throw Object.assign(new Error('Turn off your own from the account menu → Two-step sign-in'), { code: 'INVALID_INPUT' });
    const twoStep = require('./two-step');
    if (!(await twoStep.isOn(email))) throw Object.assign(te('{email} doesn’t have two-step sign-in on', { email }), { code: 'INVALID_INPUT' });
    await twoStep.turnOff(email);
    await exec(`DELETE FROM sessions WHERE email = @e`, { e: email });
    console.log(`[signin] ${userEmail} turned off two-step sign-in for ${email}`);
    return { email, twoStep: false };
  }
  if (action === 'users.set_password' || action === 'users.disable') {
    const signin = require('./signin');
    if (!(await ownsAllCompanies(userEmail))) throw ALL_OWNER('Managing sign-ins');
    const email = signin.norm(body.email);
    if (!email) throw Object.assign(new Error('email required'), { code: 'INVALID_INPUT' });
    const roles = await query(`SELECT DISTINCT role FROM user_permissions WHERE email = @e`, { e: email });
    if (!roles.length) throw Object.assign(te('{email} has no access to any company', { email }), { code: 'NOT_FOUND' });
    if (roles.every((r) => r.role === 'agent')) throw Object.assign(new Error('Agents don’t sign in; give them an API token instead'), { code: 'INVALID_INPUT' });
    if (action === 'users.set_password') {
      const temp = require('crypto').randomBytes(9).toString('base64url');
      await signin.setPassword(email, temp, { mustChange: true });
      await exec(`DELETE FROM sessions WHERE email = @e`, { e: email });
      return { email, password: temp };
    }
    const disable = body.disabled !== false && body.disabled !== 'false';
    if (disable && userEmail && signin.norm(userEmail) === email) throw Object.assign(new Error('You can’t disable yourself'), { code: 'INVALID_INPUT' });
    if (!(await signin.getUser(email))) throw Object.assign(te('{email} has no sign-in yet', { email }), { code: 'INVALID_INPUT' });
    await exec(`UPDATE users SET disabled_at = ${disable ? 'now()' : 'NULL'} WHERE email = @e`, { e: email });
    if (disable) await exec(`DELETE FROM sessions WHERE email = @e`, { e: email });
    return { email, disabled: disable };
  }

  if (action === 'permissions.upsert') {
    let { email, role } = body;
    if (!email) throw Object.assign(new Error('email required'), { code: 'INVALID_INPUT' });
    const ROLES = Object.keys(ROLE_HIERARCHY);
    if (!ROLES.includes(role)) throw Object.assign(te('role must be one of {ROLES}', { ROLES: ROLES.join(', ') }), { code: 'INVALID_INPUT' });
    email = email.toLowerCase(); // normalize BEFORE the DELETE match — DuckDB string comparison
                                  // is case-sensitive; without this, upserting "Agent@x.com" then
                                  // "agent@x.com" misses the existing row and creates a silent
                                  // duplicate instead of updating it (see §2.4a)

    await assertNotLastOwner(companyId, { excludeEmail: email, newRole: role }); // §2.3

    const now = new Date().toISOString();
    await exec(`DELETE FROM user_permissions WHERE company_id = @companyId AND email = @email`, { companyId, email });
    await bulkInsert('user_permissions', [{ email, company_id: companyId, role, granted_at: now, granted_by: userEmail || null }]);
    return { saved: 1 };
  }

  if (action === 'permissions.delete') {
    let { email } = body;
    if (!email) throw Object.assign(new Error('email required'), { code: 'INVALID_INPUT' });
    email = email.toLowerCase(); // same normalization, same reason — an exact-match delete on
                                  // mismatched casing would silently no-op and leave the row behind
    await assertNotLastOwner(companyId, { excludeEmail: email, newRole: null }); // §2.3
    await exec(`DELETE FROM user_permissions WHERE company_id = @companyId AND email = @email`, { companyId, email });
    // #347: tokens belong to a person; when they have no access left anywhere, their tokens go too.
    const left = await query(`SELECT 1 FROM user_permissions WHERE email = @email LIMIT 1`, { email });
    let tokensRevoked = 0;
    if (!left.length) {
      tokensRevoked = (await query(`UPDATE api_tokens SET revoked_at = now(), revoked_by = @by
        WHERE email = @email AND revoked_at IS NULL RETURNING token_id`, { email, by: ctx.userEmail || null })).length;
    }
    return { deleted: 1, tokensRevoked };
  }
}

// --- Agent (B9) ---

async function handleAgent(ctx, action) {
  if (action === 'agent.status') {
    const { feedWatcher, agentLoop } = require('./boot-state');
    // On without an account to work as, uploads wait: only the server's log
    // said so (2026-12-25).
    const { getCompanySettings, getAgentAccount } = require('./agent-loop');
    const enabled = (await getCompanySettings(ctx.companyId)).agent_enabled === 'true';
    let account = 'ok';
    if (enabled && !(await getAgentAccount(ctx.companyId))) {
      const any = await query(`SELECT 1 FROM user_permissions WHERE (company_id = @cid OR company_id = '*') AND role = 'agent' LIMIT 1`, { cid: ctx.companyId });
      account = any.length ? 'choose' : 'none';
    }
    return {
      running: agentLoop?.getStatus()?.running || false,
      feedWatcher: feedWatcher?.getStatus() || null,
      enabled, account,
    };
  }
  throw Object.assign(te('Unknown agent action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
}

// --- Diagnostics ---

async function handleDiag(ctx, action) {
  const { companyId, body } = ctx;

  if (action === 'diag.account') {
    const accountCode = body.accountCode || '';
    if (!accountCode) throw Object.assign(new Error('accountCode required'), { code: 'INVALID_INPUT' });

    const lines = await query(
      `SELECT entry_id, batch_id, date, account_code, debit, credit,
              debit - credit AS net, description, reference, source, created_at
       FROM journal_entries
       WHERE company_id = @companyId AND account_code = @accountCode
       ORDER BY date, created_at`,
      { companyId, accountCode }
    );

    const totals = await query(
      `SELECT COUNT(*) AS line_count, SUM(debit) AS total_debit, SUM(credit) AS total_credit,
              SUM(debit - credit) AS net_balance
       FROM journal_entries
       WHERE company_id = @companyId AND account_code = @accountCode`,
      { companyId, accountCode }
    );

    const byCum = await query(
      `SELECT p.period_name, p.end_date,
              COALESCE(SUM(j.debit - j.credit), 0) AS cumulative_balance
       FROM periods p
       LEFT JOIN journal_entries j
         ON j.company_id = @companyId AND j.account_code = @accountCode AND j.date <= p.end_date
       WHERE p.company_id = @companyId
       GROUP BY p.period_name, p.end_date
       ORDER BY p.end_date`,
      { companyId, accountCode }
    );

    return { accountCode, summary: totals[0] || {}, periodBalances: byCum, lines };
  }
}

// Ensure DB is open (with WAL recovery) before accepting requests
ensureDb().then(async () => {
  // #340: API keys still in plain text get encrypted; the books' files are
  // for this user only (database 0600; its folder, documents, backups 0700).
  try { await require('./secrets').encryptExisting({ query, exec }); }
  catch (e) { console.warn('[secrets] could not encrypt stored API keys:', e.message); }
  try {
    const fs = require('fs'), path = require('path');
    const { DB_PATH } = require('./db');
    const ch = (f, m) => { try { if (fs.existsSync(f)) fs.chmodSync(f, m); } catch (e) { /* not ours, or not supported */ } };
    ch(DB_PATH, 0o600); ch(DB_PATH + '.wal', 0o600);
    if (path.dirname(DB_PATH) === path.join(require('os').homedir(), '.freebooks')) ch(path.dirname(DB_PATH), 0o700);
    ch(require('./attachments').ATTACHMENTS_ROOT, 0o700);
    ch(require('./backups').backupDir ? require('./backups').backupDir() : '', 0o700);
  } catch (e) { /* best effort */ }
  // --reset-password <email>: a temporary password for that person, printed
  // here (having the machine is the proof; sign-in spec §8). Then exit.
  const rpi = process.argv.indexOf('--reset-password');
  if (rpi > 0) {
    const email = signin.norm(process.argv[rpi + 1]);
    if (!email) { console.error('Usage: node api/src/index.js --reset-password you@example.com'); process.exit(2); }
    const temp = require('crypto').randomBytes(9).toString('base64url');
    await signin.setPassword(email, temp, { mustChange: true });
    await exec(`DELETE FROM sessions WHERE email = @e`, { e: email });
    console.log(`Temporary password for ${email}: ${temp}\nSign in with it; you'll be asked to choose a new one.`);
    process.exit(0);
  }
  // ── Background jobs (scheduler.js, #311): each runs at start, then on its
  // interval; errors are logged per job; FREEBOOKS_SCHEDULER=off disables all.
  const scheduler = require('./scheduler');
  const HOUR = 60 * 60 * 1000;
  // A4 (§4.7): purge expired journal_proposal-bound attachments past the
  // 30-day grace; never touches entity_type='journal' rows (BFL 7 kap).
  scheduler.register({ name: 'attachment-gc', intervalMs: 24 * HOUR, run: runAttachmentGC, awaitStart: true });
  // chat-with-ai-spec.md §2b/§7.4: sweep abandoned chat_pending_turns (2h TTL).
  scheduler.register({ name: 'chat-turn-gc', intervalMs: HOUR, run: require('./chat').gcPendingTurns, awaitStart: true });
  // Notification producers feeding the bell (notifications table). Each
  // interval is env-tunable in its module (FREEBOOKS_*_SCAN_MS).
  for (const [name, mod, run] of [
    ['fx-scan', './fx-scanner', 'runFxScan'],                                  // fx-automation-spec §6
    ['reminder-scan', './reminder-scanner', 'runReminderScan'],                // calendar-reminders-documents-spec §4.4
    ['attachment-integrity-scan', './attachment-integrity-scanner', 'runAttachmentIntegrityScan'], // same spec §5.5
    ['bills-due-scan', './bills-due-scanner', 'runBillsDueScan'],              // Inbox Class B reframe
    ['reconciliation-scan', './reconciliation-scanner', 'runReconciliationScan'],
    ['ai-model-scan', './ai-model-scanner', 'runAiModelScan'],                // #329: chosen models withdrawn / retiring
    ['daily-backup', './backups', 'runDailyBackup'],                          // #331: a database backup a day, kept 14
    ['update-check', './update-check', 'runUpdateCheck'],                      // #331: a new freeBooks version
  ]) {
    const m = require(mod);
    scheduler.register({ name, intervalMs: m.SCAN_MS, run: m[run] });
  }
  await scheduler.start();

  // ── B9: in-process agent pipeline boot ─────────────────────────────────
  // Build a dispatchAction function that replicates the HTTP dispatch logic
  // but calls handlers directly in-process (no HTTP, no tokens). The agent
  // loop uses this to call bank.match, journal.propose, event.list, etc.
  const { ACTIONS } = require('./action-catalog');
  const { resolveActor } = require('./auth');
  const { handleEvents } = require('./events');
  // Derived from the catalog's agentWritable flag (same source as HTTP
  // dispatch above) — keeps the in-process agent pipeline in sync.
  const AGENT_ALLOWED = new Set(Object.entries(ACTIONS).filter(([, m]) => m.agentWritable).map(([name]) => name));

  async function dispatchAction(action, params, companyId, agentEmail) {
    const body = { action, companyId, userEmail: agentEmail, ...params };
    const requiredRole = ACTION_ROLES[action];
    if (!requiredRole) throw Object.assign(te('Unknown action: {action}', { action }), { code: 'UNKNOWN_ACTION' });

    const actor = await resolveActor(agentEmail, companyId);
    if (actor.actorType === 'agent') {
      const meta = ACTIONS[action];
      const mutating = !!(meta && meta.mutating === true);
      if (mutating && !AGENT_ALLOWED.has(action)) {
        throw Object.assign(new Error('Agents may not finalize or mutate master data'), { code: 'FORBIDDEN' });
      }
    }

    const ctx = { body, companyId, userEmail: agentEmail, actor, requestId: null, tokenAuth: null };
    const [module] = action.split('.');

    // Reuse the same dispatch switch — delegate to handleApiRequest's handlers
    // by calling them directly. Each handler takes (ctx, action).
    const handlers = {
      journal: () => require('./journal').handleJournal(ctx, action),
      inbox: () => require('./inbox').handleInbox(ctx, action),
      bank: () => require('./bank').handleBank(ctx, action),
      bill: () => require('./bills').handleBills(ctx, action),
      payment: () => require('./bills').handleBills(ctx, action), // payment.record — two-way-payments-prep, still lives in bills.js
      partner: () => require('./partners').handlePartners(ctx, action),
      view: () => require('./views').handleViews(ctx, action),
      report: () => require('./reports').handleReports(ctx, action),
      vat: () => require('./vat').handleVat(ctx, action),
      wht: () => require('./wht').handleWht(ctx, action),
      fx: () => require('./fx').handleFx(ctx, action),
      coa: () => require('./index').handleCoa(ctx, action),
      mapping: () => require('./index').handleMapping(ctx, action),
      matching_history: () => require('./index').handleMatchingHistory(ctx, action),
      input_rejection: () => require('./index').handleInputRejection(ctx, action),
      calibration: () => require('./index').handleCalibration(ctx, action),
      center: () => require('./index').handleCenter(ctx, action),
      journals: () => require('./index').handleJournals(ctx, action),
      settings: () => require('./index').handleSettings(ctx, action),
      company: () => require('./index').handleSettings(ctx, action),
      period: () => require('./index').handleSettings(ctx, action),
      posting_rules: () => require('./index').handleSettings(ctx, action),
      ai: () => require('./index').handleSettings(ctx, action),
      reminder: () => require('./index').handlePeriodsService(ctx, action),
      permissions: () => require('./index').handlePermissions(ctx, action),
      setup: () => { throw Object.assign(new Error('Agents may not run setup actions'), { code: 'FORBIDDEN' }); },
      diag: () => require('./index').handleDiag(ctx, action),
      attachment: () => require('./attachments').handleAttachments(ctx, action),
      orphan: () => require('./orphaned-files').handleOrphanedFiles(ctx, action),
      event: () => handleEvents(ctx, action),
      auth: () => require('./tokens').handleTokens(ctx, action),
      sie: () => require('./sie-import').handleSie(ctx, action),
      notifications: () => require('./notifications').handleNotifications(ctx, action),
      agent: () => require('./index').handleAgent(ctx, action),
    };

    const handler = handlers[module];
    if (!handler) throw Object.assign(te('Unknown module: {module}', { module }), { code: 'INVALID_INPUT' });

    // freebooks_read is a passthrough that dispatches a sub-action
    if (action === 'freebooks_read') {
      const subAction = body.action;
      const subModule = subAction.split('.')[0];
      const subHandler = handlers[subModule];
      if (!subHandler) throw Object.assign(te('Unknown sub-module: {subModule}', { subModule }), { code: 'INVALID_INPUT' });
      return subHandler();
    }

    return handler();
  }

  // Fetch attachment content for the agent loop (reads from disk, not HTTP)
  const path = require('path');
  const fs = require('fs');
  const { ATTACHMENTS_ROOT } = require('./attachments');
  async function fetchAttachmentFn(attachmentId) {
    const rows = await query(
      `SELECT storage_path, content_type, filename FROM attachments WHERE attachment_id = @id LIMIT 1`,
      { id: attachmentId }
    );
    if (rows.length === 0) throw new Error('Attachment not found');
    const { storage_path, content_type, filename } = rows[0];
    const fullPath = path.join(ATTACHMENTS_ROOT, storage_path);
    const buffer = fs.readFileSync(fullPath);
    return {
      contentType: content_type,
      filename,
      buffer,
      text: require('./statement-csv').decodeText(buffer),
    };
  }

  // Feed watcher upload function — calls storeAttachment directly
  const { storeAttachment } = require('./attachments');
  const { resolveActor: resolveActorAuth } = require('./auth');
  async function feedWatcherUpload(companyId, entityType, entityId, filename, buffer, contentType, idempotencyKey) {
    const actor = await resolveActorAuth('agent@freebooks.local', companyId);
    return storeAttachment({
      companyId, entityType, entityId, filename,
      contentType, buffer, uploadedBy: 'agent@freebooks.local',
      actor, requestId: null,
    });
  }

  // Start feed watcher + agent loop when any company has agent_enabled.
  // Previously these were gated separately (feed_watcher_enabled at install
  // level vs agent_enabled at company level), but the split had no UI for the
  // feed-watcher gate and produced a silent failure: agent loop running with
  // nothing feeding it. Consolidated into a single gate — agent_enabled
  // starts both the watcher and the loop.
  const { query: q } = require('./db');
  const feedWatcher = require('./feed-watcher');
  const agentLoop = require('./agent-loop');
  const bootState = require('./boot-state');
  bootState.setFeedWatcher(feedWatcher);
  bootState.setAgentLoop(agentLoop);

  // FREEBOOKS_AGENT=off: neither the agent nor the inbox-folder watcher runs
  // (maintenance runs, where nothing should write but the operator).
  const agentOff = String(process.env.FREEBOOKS_AGENT || '').toLowerCase() === 'off';
  // Run at boot and whenever Settings → AI switches a company's agent on or
  // off (2026-12-25: switching it on did nothing until a restart). One at a
  // time, so two quick changes can't start it twice.
  let agentRunning = false;
  let agentSync = Promise.resolve();
  bootState.setSyncAgent(() => {
    agentSync = agentSync.then(async () => {
      const rows = await q(`SELECT 1 FROM settings WHERE key = 'agent_enabled' AND value = 'true' LIMIT 1`);
      const wanted = !agentOff && rows.length > 0;
      if (wanted === agentRunning) return;
      agentRunning = wanted;
      if (wanted) {
        feedWatcher.startFeedWatcher(feedWatcherUpload);
        await agentLoop.startAgentLoop(dispatchAction, fetchAttachmentFn);
      } else {
        agentLoop.stopAgentLoop();
        feedWatcher.stopFeedWatcher();
      }
    }).catch((e) => console.error('Could not start or stop the agent:', e.message));
    return agentSync;
  });
  await bootState.syncAgent();

  // Tests: write the route table (in order) so auth.test.js can check that
  // nothing is answered before the sign-in gate.
  if (process.env.FREEBOOKS_ROUTES_FILE) {
    const layers = (app.router && app.router.stack) || [];
    const table = layers.map((l, i) => ({ i, name: l.name, path: l.route ? l.route.path : null, methods: l.route ? Object.keys(l.route.methods) : [] }));
    require('fs').writeFileSync(process.env.FREEBOOKS_ROUTES_FILE, JSON.stringify(table));
  }
  const server = app.listen(PORT, HOST, async () => {
    console.log(`freeBooks ${APP_VERSION} listening on ${HOST}:${PORT}`);
    if (AUTH_OFF) console.log('Sign-in is OFF (FREEBOOKS_AUTH=off): everyone who can open freeBooks on this computer is owner.');
    else if (!(await signin.hasAccounts().catch(() => true))) {
      console.log(`No owner account yet: open freeBooks to create it. From another computer, the setup code is ${signin.SETUP_CODE}`);
    }
    // --open (the installer's launcher, #331): open the app in the browser.
    if (process.argv.includes('--open') || process.env.FREEBOOKS_OPEN === '1') {
      const url = `http://localhost:${PORT}/`;
      const { spawn } = require('child_process');
      const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
        : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
      try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => console.log(`Open ${url} in your browser.`)).unref(); }
      catch (e) { console.log(`Open ${url} in your browser.`); }
    }
  });
  // #339: slow requests end. Headers within 20 s; a whole request (a 50 MB upload
  // on a slow line included) within 5 minutes; idle keep-alive sockets close.
  server.headersTimeout = 20000;
  server.requestTimeout = 300000;
  server.keepAliveTimeout = 5000;
}).catch(err => {
  console.error('Fatal: could not open database:', err.message);
  process.exit(1);
});

// Graceful shutdown — flush WAL before exit
async function shutdown(signal) {
  console.log(`\nShutting down… (${signal})`);
  const timer = setTimeout(() => {
    console.warn('Shutdown timed out, forcing exit.');
    process.exit(1);
  }, 5000);
  try {
    const bootState = require('./boot-state');
    if (bootState.agentLoop) bootState.agentLoop.stopAgentLoop();
    if (bootState.feedWatcher) bootState.feedWatcher.stopFeedWatcher();
    require('./scheduler').stop();
    await exec('CHECKPOINT;');
    console.log('Database checkpointed.');
  } catch (err) {
    console.warn('Checkpoint failed:', err.message);
  } finally {
    clearTimeout(timer);
    process.exit(0);
  }
}

process.on('SIGINT',  () => shutdown('SIGINT').catch(() => process.exit(1)));
process.on('SIGTERM', () => shutdown('SIGTERM').catch(() => process.exit(1)));

// Export app and all in-process handlers used by the agent-loop dispatch
// table. The dispatch table in dispatchAction() calls require('./index').handleX
// for modules whose handlers live in this file — without these exports, those
// calls return undefined and crash with "is not a function".
module.exports = app;
module.exports.handleCoa = handleCoa;
module.exports.handleMapping = handleMapping;
module.exports.handleMatchingHistory = handleMatchingHistory;
module.exports.handleInputRejection = handleInputRejection;
module.exports.handleCalibration = handleCalibration;
module.exports.handleCenter = handleCenter;
module.exports.handleJournals = handleJournals;
module.exports.handleSettings = handleSettings;
module.exports.handlePeriodsService = handlePeriodsService;
module.exports.handlePermissions = handlePermissions;
module.exports.handleSetup = handleSetup;
module.exports.handleDiag = handleDiag;
module.exports.handleAgent = handleAgent;
