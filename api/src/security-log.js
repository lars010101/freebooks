'use strict';
/**
 * freeBooks — security events (#341).
 *
 * Install-wide rows in audit_log: company_id '*', table_name 'security',
 * action = the event, field_name = whose account it is about, changed_by =
 * who did it, new_value = JSON { ip, ua, ...detail }. Shown on Settings →
 * Access (owners of every company). Repeated failed sign-ins and new API
 * tokens also ring the bell.
 */
const { randomUUID: uuid } = require('crypto');
const { query, bulkInsert } = require('./db');

const LABELS = {
  login: 'Signed in', login_failed: 'Failed sign-in', login_code_failed: 'Wrong two-step code', logout: 'Signed out',
  owner_created: 'Owner account created', password_changed: 'Password changed', temp_password: 'Temporary password set',
  user_disabled: 'Sign-in disabled', user_enabled: 'Sign-in enabled', two_step_on: 'Two-step sign-in on', two_step_off: 'Two-step sign-in off',
  token_created: 'API token created', token_revoked: 'API token revoked',
  access_changed: 'Access changed', access_removed: 'Access removed', signin_settings: 'Sign-in settings changed',
  ai_settings: 'AI connection changed', fx_key: 'Exchange-rate API key changed', rate_limited: 'Slowed down (too many tries)',
};

function clientOf(req) {
  if (!req) return {};
  return { ip: req.ip || null, ua: String((req.get && req.get('User-Agent')) || '').slice(0, 160) || null };
}

async function logSecurity(event, { req = null, about = null, by = null, detail = {} } = {}) {
  try {
    await bulkInsert('audit_log', [{
      company_id: '*', log_id: uuid(), table_name: 'security', record_id: event, action: event,
      field_name: about, old_value: null, new_value: JSON.stringify({ ...clientOf(req), ...detail }),
      changed_by: by || about || 'unknown', changed_at: new Date().toISOString(), actor_type: 'human', request_id: null,
    }]);
    if ((event === 'login_failed' || event === 'rate_limited') && about) await maybeWarnFailures(about);
    if (event === 'token_created') await ringAll(by && by !== about ? require('./notifications').nt('New API token “{label}” for {who}, created by {by}.', { label: detail.label || '', who: about, by }) : require('./notifications').nt('New API token “{label}” for {who}.', { label: detail.label || '', who: about }), `security-token:${detail.tokenId || uuid()}`);
  } catch (e) {
    console.error('[security-log] could not write', event, e.message);
  }
}

async function ringAll(message, issueKey) {
  const { raiseNotification } = require('./notifications');
  const cos = await query(`SELECT DISTINCT company_id FROM companies`);
  for (const c of cos) await raiseNotification(c.company_id, 'security', message, issueKey, `/${c.company_id}/settings?tab=access`);
}
/** Five failed sign-ins for one email within an hour: once per hour on the bell
 *  (counted in memory, like the sign-in brakes). */
const recentFails = new Map();   // email → [ms]
async function maybeWarnFailures(email) {
  const now = Date.now();
  const list = (recentFails.get(email) || []).filter((t) => now - t < 3600000);
  list.push(now);
  recentFails.set(email, list);
  if (list.length === 5) {
    await ringAll(require('./notifications').nt('5 failed or blocked sign-ins for {email} in the last hour. If that wasn’t them, check Settings → Access.', { email }),
      `security-failed:${email}:${new Date().toISOString().slice(0, 13)}`);
  }
}

async function listSecurity({ limit = 300 } = {}) {
  const rows = await query(`SELECT changed_at, action, field_name, changed_by, new_value FROM audit_log
    WHERE company_id = '*' AND table_name = 'security' ORDER BY changed_at DESC LIMIT ${Math.min(1000, Number(limit) || 300)}`);
  return rows.map((r) => {
    let d = {}; try { d = JSON.parse(r.new_value || '{}'); } catch (e) { /* */ }
    const { ip, ua, ...rest } = d;
    return { at: r.changed_at, event: r.action, what: LABELS[r.action] || r.action, about: r.field_name, by: r.changed_by,
      ip: ip || '', ua: ua || '', detail: Object.entries(rest).map(([k, v]) => `${k}: ${v}`).join(', ') };
  });
}

// ── Redaction for the action audit (auditCall stores the request) ─────────
const SECRET_FIELD = /api_?key|password|secret|^token$|^code$/i;
const SECRET_SETTING = /api_key/i;
function redact(v, depth = 0) {
  if (depth > 6 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'contentBase64' && typeof x === 'string') out[k] = `[file, ${Math.floor(x.length * 3 / 4)} bytes]`;
    else if (SECRET_FIELD.test(k) && typeof x === 'string' && x) out[k] = '[redacted]';
    else out[k] = redact(x, depth + 1);
  }
  if (typeof v.key === 'string' && SECRET_SETTING.test(v.key) && 'value' in out && out.value) out.value = '[redacted]';
  return out;
}

module.exports = { logSecurity, listSecurity, redact, LABELS };
