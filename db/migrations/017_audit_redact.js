'use strict';
// 017 — scrub secrets from the action audit (#341, 2026-12-14). Until now
// auditCall stored each request as sent, so saving an API key put it in
// audit_log in plain text, and uploads put the file's base64 there. Keys and
// passwords become "[redacted]", file contents "[file, N bytes]".
const SECRET_FIELD = /api_?key|password|secret|^token$|^code$/i;
function redact(v, depth = 0) {
  if (depth > 6 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'contentBase64' && typeof x === 'string') out[k] = `[file, ${Math.floor(x.length * 3 / 4)} bytes]`;
    else if (SECRET_FIELD.test(k) && typeof x === 'string' && x) out[k] = '[redacted]';
    else out[k] = redact(x, depth + 1);
  }
  if (typeof v.key === 'string' && /api_key/i.test(v.key) && 'value' in out && out.value) out.value = '[redacted]';
  return out;
}
exports.up = async ({ run, all }) => {
  const rows = await all(`SELECT log_id, new_value FROM audit_log WHERE table_name = 'api'
    AND (new_value LIKE '%api_key%' OR new_value LIKE '%password%' OR new_value LIKE '%contentBase64%' OR new_value LIKE '%secret%')`);
  for (const r of rows) {
    let v;
    try { v = JSON.stringify(redact(JSON.parse(r.new_value))); }
    catch (e) {
      // Cut off at 8000 characters: strip what can be found; drop it if a key may remain.
      v = r.new_value.replace(/"contentBase64":"[^"]*("|$)/, '"contentBase64":"[file]"$1');
      if (/api_key|password|secret/i.test(v)) v = '"[redacted: could not be read]"';
    }
    if (v !== r.new_value) await run(`UPDATE audit_log SET new_value = $1 WHERE log_id = $2`, [v, r.log_id]);
  }
};
