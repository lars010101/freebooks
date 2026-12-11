'use strict';
/**
 * freeBooks — request guards against other websites (2026-12-11).
 *
 * The app trusts whoever can reach its port (no login yet), so it must make
 * sure "whoever" is not a web page in the user's browser:
 *
 *   - Host check (DNS rebinding): a hostile domain can re-point itself at
 *     127.0.0.1 and then talk to the app as "same origin". Requests must
 *     name a host the app is known by: localhost, 127.0.0.1, ::1, the bind
 *     address (all local interface addresses and the hostname when bound to
 *     0.0.0.0), plus FREEBOOKS_ALLOWED_HOSTS (comma-separated, e.g. the
 *     reverse proxy's public name).
 *   - Origin check (cross-site requests): a request a browser sends from
 *     another site carries an Origin header; it must be one of those hosts or
 *     FREEBOOKS_ALLOWED_ORIGINS. No CORS headers are ever sent, so another
 *     site can't read responses either. Non-browser clients (agents, curl,
 *     MCP) send no Origin and are unaffected.
 *   - Secrets never leave the server once saved: maskSecrets() for any
 *     settings read-out.
 */
const os = require('os');

function splitEnv(v) {
  return String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function hostOnly(h) {
  h = String(h || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));          // [::1]:3000
  const i = h.lastIndexOf(':');
  return (i > -1 && h.indexOf(':') === i) ? h.slice(0, i) : h;          // name:port (not bare IPv6)
}

function allowedHosts(bind) {
  const set = new Set(['localhost', '127.0.0.1', '::1']);
  const b = hostOnly(bind);
  if (b === '0.0.0.0' || b === '::' || b === '') {
    set.add(os.hostname().toLowerCase());
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) set.add(a.address.toLowerCase());
  } else set.add(b);
  for (const h of splitEnv(process.env.FREEBOOKS_ALLOWED_HOSTS)) set.add(hostOnly(h));
  return set;
}

function requestGuard({ bind }) {
  const hosts = allowedHosts(bind);
  const origins = new Set(splitEnv(process.env.FREEBOOKS_ALLOWED_ORIGINS));
  return function (req, res, next) {
    const host = hostOnly(req.headers.host);
    if (!hosts.has(host)) {
      return res.status(421).type('text/plain').send(`freeBooks does not answer to the host name "${host}". Add it to FREEBOOKS_ALLOWED_HOSTS if it is yours.`);
    }
    const origin = req.headers.origin;
    if (origin) {
      let ok = origins.has(String(origin).toLowerCase());
      if (!ok && origin !== 'null') {
        try { ok = hosts.has(hostOnly(new URL(origin).host)); } catch (e) { ok = false; }
      }
      if (!ok) return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Requests from other websites are not accepted' } });
    }
    next();
  };
}

const SECRET_KEY = /(api_key|token|secret|password)$/i;
function maskSecrets(settings) {
  const out = {};
  for (const [k, v] of Object.entries(settings || {})) {
    out[k] = (SECRET_KEY.test(k) && v) ? '••••' + String(v).slice(-4) : v;
  }
  return out;
}

module.exports = { requestGuard, maskSecrets, hostOnly, allowedHosts };
