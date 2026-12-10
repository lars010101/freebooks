'use strict';
/**
 * freeBooks — "How are you starting?" (/:company/start), 2026-12-10, #327.
 *
 * The last step of the new-company wizard, and reachable later (Accounting,
 * search): getting a company's books in.
 *
 *   - Moving from another program: upload the export file the jurisdiction
 *     pack names (bookImport — SE: a SIE 4 file from Fortnox, Visma, Bokio…).
 *     "Check file" runs the pack's import action as a dry run and shows what
 *     would happen — accounts added, vouchers, opening balance, the
 *     reconciliation against the file's own closing balances, warnings —
 *     before "Import" writes anything. Only where the pack declares one; the
 *     format, programs and wording all come from the pack.
 *   - Starting fresh: opening balances for balance-sheet accounts, posted as
 *     one ordinary voucher (journal.post) on the first day of the first
 *     fiscal year. Debits must equal credits.
 *
 * A company that already has vouchers gets a note (never a block): an
 * import skips vouchers it already imported, but opening balances entered
 * twice would double.
 */
const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { query } = require('../db');
const { bookImportFor } = require('../jurisdiction-packs');

async function handleStartPage(req, res) {
  const { company } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    const co = await query(`SELECT company_name, jurisdiction, currency FROM v_companies_latest WHERE company_id = @cid LIMIT 1`, { cid: company });
    const c = co[0] || {};
    const bookImport = bookImportFor(c.jurisdiction);
    const p = await query(`SELECT MIN(start_date)::VARCHAR AS d FROM periods WHERE company_id = @cid`, { cid: company });
    const n = await query(`SELECT count(DISTINCT batch_id) AS n FROM journal_entries WHERE company_id = @cid`, { cid: company });
    const bank = await query(`SELECT value FROM settings WHERE company_id = @cid AND key = 'default_bank_account' LIMIT 1`, { cid: company });
    res.send(buildStartPage(company, flags, {
      name: c.company_name || company,
      currency: c.currency || '',
      bookImport: bookImport ? { action: bookImport.action, formatName: bookImport.formatName || '', programs: bookImport.programs || '',
        whereToFind: bookImport.whereToFind || '', accept: bookImport.accept || '' } : null,
      firstDay: (p[0] && p[0].d) ? String(p[0].d).slice(0, 10) : '',
      vouchers: Number((n[0] && n[0].n) || 0),
      bank: (bank[0] && bank[0].value) || '',
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildStartPage(company, flags, info) {
  const flagsJson = flagsBootstrapJson(flags);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Get your books in - freeBooks</title>
${commonStyle()}
<style>
  .st-cards { display:grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap:16px; margin-bottom:16px; }
  .st-card { border:1px solid var(--border); border-radius:6px; padding:14px 16px; background:var(--surface); }
  .st-card h2 { margin:0 0 6px; font-size:0.9375rem; font-weight:700; }
  .st-card p { margin:0 0 10px; color:var(--text-muted); font-size:0.8125rem; line-height:1.5; }
  .st-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:8px 0; font-size:0.8125rem; }
  .st-msg { min-height:1em; font-size:0.8125rem; margin-top:6px; }
  .st-msg.err { color:var(--danger); } .st-msg.ok { color:var(--success); } .st-msg.warn { color:var(--warning); }
  .st-note { border:1px solid var(--warning-border); background:var(--warning-bg); color:var(--text); border-radius:6px; padding:8px 12px; font-size:0.8125rem; margin-bottom:14px; }
  table.st-table { width:100%; border-collapse:collapse; font-size:0.8125rem; margin:8px 0; }
  table.st-table th { text-align:left; font-size:0.6875rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:4px 6px; }
  table.st-table td { padding:4px 6px; border-bottom:1px solid var(--border); }
  table.st-table td.num, table.st-table th.num { text-align:right; font-variant-numeric:tabular-nums; }
  .st-preview dl { display:grid; grid-template-columns: 170px 1fr; gap:4px 10px; font-size:0.8125rem; margin:8px 0; }
  .st-preview dt { color:var(--text-muted); }
  .st-ob input { padding:4px 6px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; font-family:inherit; background:var(--surface); color:var(--text); }
  .st-ob .acct { width:9ch; } .st-ob .amt { width:13ch; text-align:right; }
  .st-acct-name { color:var(--text-muted); font-size:0.75rem; }
  .st-diff-ok { color:var(--success); } .st-diff-bad { color:var(--danger); }
</style>
</head>
<body>${navBar(company, 'accounting')}
<div class="page">
  <div class="header"><h1>Get your books in</h1></div>
  <p style="color:var(--text-muted);font-size:0.8125rem;margin:-6px 0 14px">${esc(info.name)} — how are you starting?</p>
  ${info.vouchers ? `<div class="st-note">This company already has ${info.vouchers} voucher(s). An import from another program skips vouchers it has already imported, but opening balances entered twice would count twice.</div>` : ''}

  <div class="st-cards">
    ${info.bookImport ? `
    <div class="st-card" id="st-imp">
      <h2>Moving from another program</h2>
      <p>Export ${esc(info.bookImport.formatName ? 'a ' + info.bookImport.formatName + ' file' : 'your books')} from your current program${info.bookImport.programs ? ' (' + esc(info.bookImport.programs) + (info.bookImport.whereToFind ? ' — ' + esc(info.bookImport.whereToFind) : '') + ')' : ''}. It brings your chart of accounts, opening balances and vouchers. Nothing is saved until you have checked the file.</p>
      <div class="st-row"><input type="file" id="st-file" accept="${esc(info.bookImport.accept ? info.bookImport.accept + ',' + info.bookImport.accept.toUpperCase() + ',text/plain' : '')}"><button type="button" class="btn-sm" id="st-check">Check file</button></div>
      <div class="st-msg" id="st-imp-msg"></div>
      <div class="st-preview" id="st-preview" hidden></div>
    </div>` : ''}

    <div class="st-card" id="st-fresh">
      <h2>${info.bookImport ? 'Starting fresh' : 'Opening balances'}</h2>
      <p>Enter what the company owns and owes on the first day of its first fiscal year${info.firstDay ? ' (<b id="st-first-day">' + info.firstDay + '</b>)' : ''} — typically the bank balance and the share capital. Balance-sheet accounts only; debits must equal credits. A brand-new company with nothing yet can skip this.</p>
      <table class="st-table st-ob">
        <thead><tr><th>Account</th><th></th><th class="num">Debit</th><th class="num">Credit</th><th></th></tr></thead>
        <tbody id="st-ob-body"></tbody>
        <tfoot><tr><td colspan="2"><a class="fb-tag" id="st-ob-add">+ Add line</a></td><td class="num" id="st-ob-dr"></td><td class="num" id="st-ob-cr"></td><td></td></tr></tfoot>
      </table>
      <div class="st-row"><span id="st-ob-diff"></span></div>
      <div class="st-row"><button type="button" class="btn-primary" id="st-ob-post" disabled>Post opening balances</button></div>
      <div class="st-msg" id="st-ob-msg"></div>
    </div>
  </div>
</div>

<script>
window.__fbFlags = ${flagsJson};
var COMPANY = ${JSON.stringify(company)};
var INFO = ${JSON.stringify(info)};
function postAction(action, body, idem) {
  var h = { 'Content-Type': 'application/json' };
  if (idem) h['Idempotency-Key'] = idem;
  return fetch('/api/action', { method: 'POST', headers: h, body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body)) })
    .then(function (r) { return r.json(); });
}
function idemKey() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('st-' + Date.now() + '-' + Math.random().toString(36).slice(2)); }
function fmt(n) { return FB.util.fmtAmt(Number(n || 0)); }
function setMsg(id, text, kind) { var el = document.getElementById(id); if (!el) return; el.textContent = text || ''; el.className = 'st-msg' + (kind ? ' ' + kind : ''); }

// The fiscal year's first day in the user's date style.
(function () { var el = document.getElementById('st-first-day'); if (el && INFO.firstDay) el.textContent = FB.util.fmtDate(INFO.firstDay); })();

// ── Accounts (names, types) ──────────────────────────────────────────────
var ACCOUNTS = {};
fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).then(function (rows) {
  (rows || []).forEach(function (a) { ACCOUNTS[String(a.account_code)] = a; });
  refreshOb();
}).catch(function () {});

// ── Import from another program (the pack's bookImport) ───────────────────────────────────────────────────────────
var importContent = null, importName = '';
var WARN_TEXT = {
  orgnr_mismatch: function (w) { return 'The file is for organisation number ' + w.file + ', this company has ' + w.company + '.'; },
  account_type_inferred: function (w) { return 'Account ' + w.account + ': type not given in the file, set to ' + w.type + ' by its number — check it in Accounting.'; },
};
function warnText(w) { return WARN_TEXT[w.code] ? WARN_TEXT[w.code](w) : (w.message || w.code || JSON.stringify(w)); }
function runImport(dryRun) {
  if (!importContent) { setMsg('st-imp-msg', 'Choose a file first.', 'err'); return; }
  setMsg('st-imp-msg', dryRun ? 'Checking the file…' : 'Importing…');
  var btn = document.getElementById('st-import'); if (btn) btn.disabled = true;
  postAction(INFO.bookImport.action, { contentBase64: importContent, fileName: importName, dryRun: dryRun, importOpeningBalances: true }, dryRun ? null : idemKey())
    .then(function (res) {
      if (!res || res.ok === false || res.error) { setMsg('st-imp-msg', (res && res.error && res.error.message) || 'The file could not be read.', 'err'); if (btn) btn.disabled = false; return; }
      renderImport(res.data || {}, dryRun);
    })
    .catch(function (e) { setMsg('st-imp-msg', e.message, 'err'); if (btn) btn.disabled = false; });
}
function renderImport(d, dryRun) {
  var f = d.file || {}, a = d.accounts || {}, v = d.vouchers || {}, ob = d.openingBalance || {}, rec = d.reconciliation || { diffs: [] };
  var failed = v.failed || [];
  var obText = ob.skipped ? 'not imported — ' + ob.reason
    : ob.failed ? 'cannot be imported — ' + ob.reason
    : (dryRun ? (ob.wouldPost || 0) + ' account(s)' : (ob.posted || 0) + ' account(s) posted');
  var html = '<dl>'
    + '<dt>File</dt><dd>' + esc(f.fnamn || '—') + (f.orgnr ? ' (' + esc(f.orgnr) + ')' : '') + ' · ' + esc(INFO.bookImport.formatName || '') + (f.program ? ' · from ' + esc(typeof f.program === 'object' ? [f.program.name, f.program.version].filter(Boolean).join(' ') : f.program) : '') + '</dd>'
    + '<dt>Accounts</dt><dd>' + (a.inFile || 0) + ' in the file; ' + (a.created || []).length + (dryRun ? ' would be added' : ' added') + ', the rest already exist</dd>'
    + '<dt>Vouchers</dt><dd>' + (v.inFile || 0) + ' in the file; ' + (v.imported || 0) + (dryRun ? ' would be imported' : ' imported')
      + ((v.skippedDuplicate || 0) ? ', ' + v.skippedDuplicate + ' already imported' : '') + (failed.length ? ', <b style="color:var(--danger)">' + failed.length + ' cannot be imported</b>' : '') + '</dd>'
    + '<dt>Opening balances</dt><dd>' + esc(obText) + '</dd>'
    + '<dt>Check against the file</dt><dd>' + (rec.checked
        ? (rec.diffs.length ? '<span class="st-diff-bad">' + rec.diffs.length + ' account(s) end differently from the file\\u2019s own closing balance</span>' : '<span class="st-diff-ok">every account ends at the file\\u2019s own closing balance</span>')
        : '—') + '</dd>'
    + '</dl>';
  if (rec.diffs && rec.diffs.length) {
    html += '<table class="st-table"><thead><tr><th>Account</th><th class="num">In the file</th><th class="num">After import</th><th class="num">Difference</th></tr></thead><tbody>'
      + rec.diffs.slice(0, 20).map(function (x) { return '<tr><td>' + esc(x.account) + '</td><td class="num">' + fmt(x.declared) + '</td><td class="num">' + fmt(x.computed) + '</td><td class="num">' + fmt(x.diff) + '</td></tr>'; }).join('')
      + '</tbody></table>';
  }
  if (failed.length) {
    html += '<table class="st-table"><thead><tr><th>Voucher</th><th>Why it cannot be imported</th></tr></thead><tbody>'
      + failed.slice(0, 20).map(function (x) { return '<tr><td>' + esc(x.ref || '') + '</td><td>' + esc([].concat(x.errors || []).join('; ')) + '</td></tr>'; }).join('') + '</tbody></table>';
  }
  if ((d.warnings || []).length) html += '<div class="st-msg warn">' + d.warnings.slice(0, 10).map(function (w) { return '\\u26a0 ' + esc(warnText(w)); }).join('<br>') + '</div>';
  if (dryRun) {
    html += '<div class="st-row"><button type="button" class="btn-primary" id="st-import">Import</button><span style="color:var(--text-muted)">Writes the accounts, vouchers and opening balances above.</span></div>';
    setMsg('st-imp-msg', 'Checked — nothing has been saved yet.', 'ok');
  } else {
    html += '<div class="st-row"><a class="fb-tag" href="/' + COMPANY + '/statements?t=bs">Balance Sheet</a><a class="fb-tag" href="/' + COMPANY + '/journal?t=voucher-register">Transactions</a><a class="fb-tag" href="/' + COMPANY + '">Inbox</a></div>';
    setMsg('st-imp-msg', 'Imported.', 'ok');
  }
  var box = document.getElementById('st-preview');
  box.innerHTML = html; box.hidden = false;
  var imp = document.getElementById('st-import');
  if (imp) imp.addEventListener('click', function () { runImport(false); });
}
(function () {
  var file = document.getElementById('st-file');
  if (!file) return;
  file.addEventListener('change', function () {
    importContent = null; document.getElementById('st-preview').hidden = true; setMsg('st-imp-msg', '');
    var f = file.files && file.files[0]; if (!f) return;
    importName = f.name;
    var rd = new FileReader();
    rd.onload = function () { var s = String(rd.result || ''); importContent = s.slice(s.indexOf(',') + 1); runImport(true); };
    rd.onerror = function () { setMsg('st-imp-msg', 'The file could not be read.', 'err'); };
    rd.readAsDataURL(f);
  });
  document.getElementById('st-check').addEventListener('click', function () { runImport(true); });
})();

// ── Opening balances ─────────────────────────────────────────────────────
var BS_TYPES = { Asset: 1, Liability: 1, Equity: 1 };
function obRow(code) {
  var tr = document.createElement('tr');
  tr.innerHTML = '<td><input type="text" class="acct" data-hint="account" maxlength="10" value="' + esc(code || '') + '"></td>'
    + '<td class="st-acct-name"></td>'
    + '<td class="num"><input type="number" class="amt dr" min="0" step="0.01"></td>'
    + '<td class="num"><input type="number" class="amt cr" min="0" step="0.01"></td>'
    + '<td><a class="chip chip-cancel" title="Remove line" aria-label="Remove line" data-act="rm">&#10005;</a></td>';
  document.getElementById('st-ob-body').appendChild(tr);
  return tr;
}
function obLines() {
  return Array.from(document.querySelectorAll('#st-ob-body tr')).map(function (tr) {
    return { tr: tr, code: tr.querySelector('.acct').value.trim(), dr: parseFloat(tr.querySelector('.dr').value || 0) || 0, cr: parseFloat(tr.querySelector('.cr').value || 0) || 0 };
  });
}
function refreshOb() {
  var dr = 0, cr = 0, bad = [];
  obLines().forEach(function (l) {
    var a = ACCOUNTS[l.code];
    var nameEl = l.tr.querySelector('.st-acct-name');
    nameEl.textContent = l.code ? (a ? a.account_name : 'unknown account') : '';
    nameEl.style.color = l.code && (!a || !BS_TYPES[a.account_type]) ? 'var(--danger)' : '';
    if (l.code && a && !BS_TYPES[a.account_type]) { nameEl.textContent = a.account_name + ' — not a balance-sheet account'; }
    if ((l.dr || l.cr) && (!a || !BS_TYPES[a.account_type])) bad.push(l.code || '(no account)');
    dr += l.dr; cr += l.cr;
  });
  document.getElementById('st-ob-dr').textContent = fmt(dr);
  document.getElementById('st-ob-cr').textContent = fmt(cr);
  var diff = Math.round((dr - cr) * 100) / 100;
  var any = dr > 0 || cr > 0;
  var d = document.getElementById('st-ob-diff');
  d.innerHTML = !any ? '' : (diff === 0 ? '<span class="st-diff-ok">Balanced</span>' : '<span class="st-diff-bad">Difference ' + fmt(diff) + '</span>');
  document.getElementById('st-ob-post').disabled = !any || diff !== 0 || bad.length > 0 || !INFO.firstDay;
  if (bad.length) setMsg('st-ob-msg', 'Only balance-sheet accounts: ' + bad.join(', '), 'err');
  else if (!INFO.firstDay) setMsg('st-ob-msg', 'The company has no fiscal year yet — add one in Calendar first.', 'err');
  else if (document.getElementById('st-ob-msg').className.indexOf('ok') < 0) setMsg('st-ob-msg', '');
}
(function () {
  // The usual first lines: the bank account and the share capital.
  [INFO.bank || '1930', '2081'].forEach(function (c) { obRow(c); });
  obRow('');
  var body = document.getElementById('st-ob-body');
  body.addEventListener('input', refreshOb);
  body.addEventListener('click', function (e) { if (e.target.closest('[data-act="rm"]')) { e.target.closest('tr').remove(); refreshOb(); } });
  document.getElementById('st-ob-add').addEventListener('click', function () { obRow('').querySelector('.acct').focus(); });
  document.getElementById('st-ob-post').addEventListener('click', function () {
    var btn = this; btn.disabled = true;
    var lines = obLines().filter(function (l) { return l.code && (l.dr || l.cr); }).map(function (l) {
      return { date: INFO.firstDay, account_code: l.code, debit: l.dr, credit: l.cr, description: 'Opening balance' };
    });
    postAction('journal.post', { lines: lines, description: 'Opening balances' }, idemKey()).then(function (res) {
      if (!res || res.ok === false || res.error) { setMsg('st-ob-msg', (res && res.error && res.error.message) || 'Could not post', 'err'); btn.disabled = false; return; }
      var d = res.data || {};
      document.getElementById('st-ob-msg').innerHTML = 'Posted as voucher <a href="/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(d.batchId) + '">' + esc(d.reference || '') + '</a> on ' + esc(FB.util.fmtDate(INFO.firstDay)) + '.';
      document.getElementById('st-ob-msg').className = 'st-msg ok';
    }).catch(function (e) { setMsg('st-ob-msg', e.message, 'err'); btn.disabled = false; });
  });
})();
</script>
${layoutEnd()}
</body>
</html>`;
}

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

module.exports = { handleStartPage };
