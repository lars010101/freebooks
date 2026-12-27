'use strict';
const { J } = require('../html');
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
 * ?how=import|balances (from the new-company page) shows only that card, with
 * a link to the other one.
 *
 * A company that already has vouchers gets a note (never a block): an
 * import skips vouchers it already imported, but opening balances entered
 * twice would double.
 */
const { t, tn, current: currentLang } = require('../i18n');   // #333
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
    const bank = await require('../bank').defaultBankAccount(company);
    const how = bookImport && ['import', 'balances'].includes(req.query.how) ? req.query.how : '';
    res.send(buildStartPage(company, flags, {
      how,
      name: c.company_name || company,
      currency: c.currency || '',
      bookImport: bookImport ? { action: bookImport.action, formatName: bookImport.formatName || '', programs: bookImport.programs || '',
        whereToFind: bookImport.whereToFind || '', accept: bookImport.accept || '' } : null,
      firstDay: (p[0] && p[0].d) ? String(p[0].d).slice(0, 10) : '',
      vouchers: Number((n[0] && n[0].n) || 0),
      bank,
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildStartPage(company, flags, info) {
  const flagsJson = flagsBootstrapJson(flags);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Get your books in')} - freeBooks</title>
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
  .st-card.st-only { max-width:640px; }
  .st-drop { display:flex; flex-direction:column; align-items:center; gap:8px; padding:24px 16px; border:1px dashed var(--border); border-radius:6px; background:var(--bg); color:var(--text-muted); font-size:0.8125rem; text-align:center; }
  .st-drop.over { border-color:var(--accent); background:var(--dd-active); }
  .st-foot { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .st-diff-ok { color:var(--success); } .st-diff-bad { color:var(--danger); }
</style>
</head>
<body>${navBar(company, 'accounting')}
<div class="page">
  <div class="header"><h1>${t('Get your books in')}</h1></div>
  <p style="color:var(--text-muted);font-size:0.8125rem;margin:-6px 0 14px">${esc(t('{name} — how are you starting?', { name: info.name }))}</p>
  ${info.vouchers ? `<div class="st-note">${esc(tn('This company already has {n} voucher. An import from another program skips vouchers it has already imported, but opening balances entered twice would count twice.|This company already has {n} vouchers. An import from another program skips vouchers it has already imported, but opening balances entered twice would count twice.', info.vouchers))}</div>` : ''}

  <div class="st-cards">
    ${info.bookImport ? `
    <div class="st-card${info.how ? ' st-only' : ''}" id="st-imp"${info.how === 'balances' ? ' hidden' : ''}>
      <h2>${t('Moving from another program')}</h2>
      <p>${esc(info.bookImport.formatName ? t('Export a {format} file from your current program', { format: info.bookImport.formatName }) : t('Export your books from your current program'))}${info.bookImport.programs ? ' (' + esc(info.bookImport.programs) + (info.bookImport.whereToFind ? ' — ' + esc(info.bookImport.whereToFind) : '') + ')' : ''}. ${t('It brings your chart of accounts, opening balances and vouchers. Nothing is saved until you have checked the file.')}</p>
      <div class="st-drop" id="st-drop">
        <span id="st-file-name">${t('Drop the file here, or')}</span>
        <button type="button" class="btn-sm" id="st-choose">${t('Choose file')}</button>
        <input type="file" id="st-file" hidden accept="${esc(info.bookImport.accept ? info.bookImport.accept + ',' + info.bookImport.accept.toUpperCase() + ',text/plain' : '')}">
      </div>
      <div class="st-msg" id="st-imp-msg"></div>
      <div class="st-preview" id="st-preview" hidden></div>
    </div>` : ''}

    <div class="st-card${info.how ? ' st-only' : ''}" id="st-fresh"${info.how === 'import' ? ' hidden' : ''}>
      <h2>${info.bookImport ? t('Starting fresh') : t('Opening balances')}</h2>
      <p>${t('Enter what the company owns and owes on the first day of its first fiscal year')}${info.firstDay ? ' (<b id="st-first-day">' + info.firstDay + '</b>)' : ''} — ${t('typically the bank balance and the share capital. Balance-sheet accounts only; debits must equal credits. A brand-new company with nothing yet can skip this.')}</p>
      <table class="st-table st-ob">
        <thead><tr><th>${t('Account')}</th><th></th><th class="num">${t('Debit')}</th><th class="num">${t('Credit')}</th><th></th></tr></thead>
        <tbody id="st-ob-body"></tbody>
        <tfoot><tr><td colspan="2"><button type="button" class="btn-sm" id="st-ob-add">+ ${t('Add line')}</button></td><td class="num" id="st-ob-dr"></td><td class="num" id="st-ob-cr"></td><td></td></tr></tfoot>
      </table>
      <div class="st-row"><span id="st-ob-diff"></span></div>
      <div class="st-row"><button type="button" class="btn-primary" id="st-ob-post" disabled>${t('Post opening balances')}</button></div>
      <div class="st-msg" id="st-ob-msg"></div>
    </div>
  </div>
  <div class="st-foot">
    <button type="button" class="btn-sm" id="st-leave">${info.vouchers ? t('Go to the Inbox') : t('Skip for now')}</button>
    ${info.how ? `<button type="button" class="btn-sm" id="st-other">${info.how === 'import' ? t('Enter opening balances instead') : t('Import from another program instead')}</button>` : ''}
  </div>
</div>

<script>
window.__fbFlags = ${flagsJson};
var COMPANY = ${J(company)};
var INFO = ${J(info)};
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

// Something is in the books now: there is nothing left to skip.
function booksIn() { document.getElementById('st-leave').textContent = fbT('Go to the Inbox'); }
(function () {
  document.getElementById('st-leave').addEventListener('click', function () { window.location.href = '/' + COMPANY; });
  var other = document.getElementById('st-other');
  if (other) other.addEventListener('click', function () {
    window.location.href = '/' + COMPANY + '/start?how=' + (INFO.how === 'import' ? 'balances' : 'import');
  });
})();

// ── Accounts (names, types) ──────────────────────────────────────────────
var ACCOUNTS = {};
fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).then(function (rows) {
  (rows || []).forEach(function (a) { ACCOUNTS[String(a.account_code)] = a; });
  refreshOb();
}).catch(function () {});

// ── Import from another program (the pack's bookImport) ───────────────────────────────────────────────────────────
var importContent = null, importName = '';
var WARN_TEXT = {
  orgnr_mismatch: function (w) { return fbT('The file is for organisation number {file}, this company has {company}.', { file: w.file, company: w.company }); },
  account_type_inferred: function (w) { return fbT('Account {account}: type not given in the file, set to {type} by its number — check it in Accounting.', { account: w.account, type: fbT(w.type) }); },
};
WARN_TEXT.center_type_conflict = function (w) { return w.type === 'Cost'
  ? fbT('Cost center {center} is left out: that code is already a profit center.', { center: w.center })
  : fbT('Profit center {center} is left out: that code is already a cost center.', { center: w.center }); };
WARN_TEXT.dimension_left_out = function (w) { return fbTn('{dimension}: on {n} line in the file, left out. freeBooks has no place for it.|{dimension}: on {n} lines in the file, left out. freeBooks has no place for it.', w.lines, { dimension: w.dimension }); };
// Cost and profit centers in the file. Where they are off in Settings, bringing
// them in is the user's choice: an import can't be repeated to add them later.
function centersText(c, dryRun) {
  if (dryRun && !c.enabled) {
    if (!c.mayTurnOn) return esc(fbT('{n} in the file, left out: cost and profit centers are off. Ask an owner to turn them on in Settings before you import.', { n: c.inFile }));
    return '<label><input type="checkbox" id="st-centers" checked> ' + esc(fbT('{n} in the file: bring them in and turn on cost and profit centers in Settings', { n: c.inFile })) + '</label>'
      + '<div style="color:var(--text-muted)">' + esc(fbT('Importing the same file again later doesn’t add them.')) + '</div>';
  }
  if (!c.broughtIn) return esc(fbT('{n} in the file; left out', { n: c.inFile }));
  return esc(dryRun ? fbT('{n} in the file; {added} would be added, the rest already exist', { n: c.inFile, added: c.created.length }) : fbT('{n} in the file; {added} added, the rest already exist', { n: c.inFile, added: c.created.length }));
}
function warnText(w) { return WARN_TEXT[w.code] ? WARN_TEXT[w.code](w) : (w.message || w.code || JSON.stringify(w)); }
function runImport(dryRun) {
  if (!importContent) { setMsg('st-imp-msg', fbT('Choose a file first.'), 'err'); return; }
  setMsg('st-imp-msg', dryRun ? fbT('Checking the file…') : fbT('Importing…'));
  var btn = document.getElementById('st-import'); if (btn) btn.disabled = true;
  var body = { contentBase64: importContent, fileName: importName, dryRun: dryRun, importOpeningBalances: true };
  var cc = document.getElementById('st-centers');
  if (cc && !dryRun) body.importCenters = cc.checked;
  postAction(INFO.bookImport.action, body, dryRun ? null : idemKey())
    .then(function (res) {
      if (!res || res.ok === false || res.error) { setMsg('st-imp-msg', (res && res.error) || fbT('The file could not be read.'), 'err'); if (btn) btn.disabled = false; return; }
      renderImport(res.data || {}, dryRun);
    })
    .catch(function (e) { setMsg('st-imp-msg', e.message, 'err'); if (btn) btn.disabled = false; });
}
function renderImport(d, dryRun) {
  var f = d.file || {}, a = d.accounts || {}, v = d.vouchers || {}, ob = d.openingBalance || {}, rec = d.reconciliation || { diffs: [] };
  var failed = v.failed || [];
  var obText = ob.skipped ? fbT('not imported — {reason}', { reason: ob.reason })
    : ob.failed ? fbT('cannot be imported — {reason}', { reason: ob.reason })
    : (dryRun ? fbTn('{n} account|{n} accounts', ob.wouldPost || 0) : fbTn('{n} account posted|{n} accounts posted', ob.posted || 0));
  var html = '<dl>'
    + '<dt>' + esc(fbT('File')) + '</dt><dd>' + esc(f.fnamn || '—') + (f.orgnr ? ' (' + esc(f.orgnr) + ')' : '') + ' · ' + esc(INFO.bookImport.formatName || '') + (f.program ? ' · ' + esc(fbT('from')) + ' ' + esc(typeof f.program === 'object' ? [f.program.name, f.program.version].filter(Boolean).join(' ') : f.program) : '') + '</dd>'
    + (f.yearStart ? '<dt>' + esc(fbT('Fiscal year')) + '</dt><dd>' + esc(FB.util.fmtDateRange(f.yearStart, f.yearEnd))
      + ((d.periodsAdded || []).length ? ' · ' + esc(dryRun ? fbT('{years} would be added under Calendar → Periods, as calendar years', { years: d.periodsAdded.join(', ') }) : fbT('{years} added under Calendar → Periods, as calendar years', { years: d.periodsAdded.join(', ') })) : '') + '</dd>' : '')
    + '<dt>' + esc(fbT('Accounts')) + '</dt><dd>' + esc(dryRun ? fbT('{n} in the file; {added} would be added, the rest already exist', { n: a.inFile || 0, added: (a.created || []).length }) : fbT('{n} in the file; {added} added, the rest already exist', { n: a.inFile || 0, added: (a.created || []).length })) + '</dd>'
    + '<dt>' + esc(fbT('Vouchers')) + '</dt><dd>' + esc(dryRun ? fbT('{n} in the file; {imported} would be imported', { n: v.inFile || 0, imported: v.imported || 0 }) : fbT('{n} in the file; {imported} imported', { n: v.inFile || 0, imported: v.imported || 0 }))
      + ((v.skippedDuplicate || 0) ? ', ' + esc(fbT('{n} already imported', { n: v.skippedDuplicate })) : '') + (failed.length ? ', <b style="color:var(--danger)">' + esc(fbT('{n} cannot be imported', { n: failed.length })) + '</b>' : '') + '</dd>'
    + (v.inFile ? '<dt>' + esc(fbT('Voucher dates')) + '</dt><dd>' + esc(FB.util.fmtDateRange(v.firstDate, v.lastDate)) + '</dd>'
      + '<dt>' + esc(fbT('Transactions')) + '</dt><dd>' + esc(fbTn('{n} line in the file, {amount} in debit|{n} lines in the file, {amount} in debit', v.lines || 0, { amount: fmt(v.debit || 0) })) + '</dd>' : '')
    + (d.centers && d.centers.inFile ? '<dt>' + esc(fbT('Cost and profit centers')) + '</dt><dd>' + centersText(d.centers, dryRun) + '</dd>' : '')
    + '<dt>' + esc(fbT('Opening balances')) + '</dt><dd>' + esc(obText) + '</dd>'
    + '<dt>' + esc(fbT('Check against the file')) + '</dt><dd>' + (rec.checked
        ? (rec.diffs.length ? '<span class="st-diff-bad">' + esc(fbTn('{n} account ends differently from the file’s own closing balance|{n} accounts end differently from the file’s own closing balance', rec.diffs.length)) + '</span>' : '<span class="st-diff-ok">' + esc(fbT('every account ends at the file’s own closing balance')) + '</span>')
        : '—') + '</dd>'
    + '</dl>';
  if (rec.diffs && rec.diffs.length) {
    html += '<table class="st-table"><thead><tr><th>' + esc(fbT('Account')) + '</th><th class="num">' + esc(fbT('In the file')) + '</th><th class="num">' + esc(fbT('After import')) + '</th><th class="num">' + esc(fbT('Difference')) + '</th></tr></thead><tbody>'
      + rec.diffs.slice(0, 20).map(function (x) { return '<tr><td>' + esc(x.account) + '</td><td class="num">' + fmt(x.declared) + '</td><td class="num">' + fmt(x.computed) + '</td><td class="num">' + fmt(x.diff) + '</td></tr>'; }).join('')
      + '</tbody></table>';
  }
  if (failed.length) {
    html += '<table class="st-table"><thead><tr><th>' + esc(fbT('Voucher')) + '</th><th>' + esc(fbT('Why it cannot be imported')) + '</th></tr></thead><tbody>'
      + failed.slice(0, 20).map(function (x) { return '<tr><td>' + esc(x.ref || '') + '</td><td>' + esc([].concat(x.errors || []).join('; ')) + '</td></tr>'; }).join('') + '</tbody></table>';
  }
  if ((d.warnings || []).length) html += '<div class="st-msg warn">' + d.warnings.slice(0, 10).map(function (w) { return '\\u26a0 ' + esc(warnText(w)); }).join('<br>') + '</div>';
  if (dryRun) {
    html += '<div class="st-row"><button type="button" class="btn-primary" id="st-import">' + esc(fbT('Import')) + '</button><span style="color:var(--text-muted)">' + esc(fbT('Writes the accounts, vouchers and opening balances above.')) + '</span></div>';
    setMsg('st-imp-msg', fbT('Checked — nothing has been saved yet.'), 'ok');
  } else {
    html += '<div class="st-row"><a class="fb-tag" href="/' + COMPANY + '/statements?t=bs">' + esc(fbT('Balance Sheet')) + '</a>' + (d.centers && d.centers.broughtIn ? '<a class="fb-tag" href="/' + COMPANY + '/statements?t=pl-centers">' + esc(fbT('Profit & Loss by center')) + '</a>' : '') + '<a class="fb-tag" href="/' + COMPANY + '/journal?t=voucher-register">' + esc(fbT('Transactions')) + '</a><a class="fb-tag" href="/' + COMPANY + '">' + esc(fbT('Inbox')) + '</a></div>';
    setMsg('st-imp-msg', fbT('Imported.'), 'ok'); booksIn();
  }
  var box = document.getElementById('st-preview');
  box.innerHTML = html; box.hidden = false;
  var imp = document.getElementById('st-import');
  if (imp) imp.addEventListener('click', function () { runImport(false); });
  if (stForm.mode() === 'NORMAL') stForm.moveTo(0, 1, imp ? stCells(box).indexOf(imp) : 0, false);   // on Import, or the links after it
}
(function () {
  var file = document.getElementById('st-file');
  if (!file) return;
  var drop = document.getElementById('st-drop');
  document.getElementById('st-choose').addEventListener('click', function () { file.value = ''; file.click(); });
  file.addEventListener('change', function () { take(file.files && file.files[0]); });
  // A file dropped beside the box must not make the browser open it.
  ['dragover', 'drop'].forEach(function (ev) { document.getElementById('st-imp').addEventListener(ev, function (e) { e.preventDefault(); }); });
  drop.addEventListener('dragover', function () { drop.classList.add('over'); });
  drop.addEventListener('dragleave', function () { drop.classList.remove('over'); });
  drop.addEventListener('drop', function (e) { drop.classList.remove('over'); take(e.dataTransfer && e.dataTransfer.files[0]); });
  // Checked as soon as it is chosen; nothing is saved until Import.
  function take(f) {
    importContent = null; document.getElementById('st-preview').hidden = true; setMsg('st-imp-msg', '');
    if (!f) return;
    importName = f.name;
    document.getElementById('st-file-name').textContent = f.name;
    var rd = new FileReader();
    rd.onload = function () { var s = String(rd.result || ''); importContent = s.slice(s.indexOf(',') + 1); runImport(true); };
    rd.onerror = function () { setMsg('st-imp-msg', fbT('The file could not be read.'), 'err'); };
    rd.readAsDataURL(f);
  }
})();

// ── Opening balances ─────────────────────────────────────────────────────
var BS_TYPES = { Asset: 1, Liability: 1, Equity: 1 };
function obRow(code) {
  var tr = document.createElement('tr');
  tr.innerHTML = '<td><input type="text" class="acct" data-hint="account" autocomplete="off" aria-label="' + esc(fbT('Account number or name')) + '" maxlength="40" value="' + esc(code || '') + '"></td>'
    + '<td class="st-acct-name"></td>'
    + '<td class="num"><input type="number" class="amt dr" min="0" step="0.01"></td>'
    + '<td class="num"><input type="number" class="amt cr" min="0" step="0.01"></td>'
    + '<td><a class="chip chip-cancel" title="' + esc(fbT('Remove line')) + '" aria-label="' + esc(fbT('Remove line')) + '" data-act="rm">&#10005;</a></td>';
  document.getElementById('st-ob-body').appendChild(tr);
  // Search by number or name; balance-sheet accounts only.
  FB.dropdown.attach(tr.querySelector('.acct'), {
    minWidth: 280,   // keys: the form's (below)
    source: function (q) {
      q = (q || '').toLowerCase();
      return Object.keys(ACCOUNTS).sort().map(function (k) { return ACCOUNTS[k]; })
        .filter(function (a) { return BS_TYPES[a.account_type] && (String(a.account_code).toLowerCase().indexOf(q) >= 0 || String(a.account_name || '').toLowerCase().indexOf(q) >= 0); })
        .map(function (a) { return { primary: String(a.account_code), secondary: a.account_name }; });
    },
    onPick: function (it, inp) { inp.value = it.primary; refreshOb(); },
  });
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
    nameEl.textContent = l.code ? (a ? a.account_name : fbT('unknown account')) : '';
    nameEl.style.color = l.code && (!a || !BS_TYPES[a.account_type]) ? 'var(--danger)' : '';
    if (l.code && a && !BS_TYPES[a.account_type]) { nameEl.textContent = fbT('{name} — not a balance-sheet account', { name: a.account_name }); }
    if ((l.dr || l.cr) && (!a || !BS_TYPES[a.account_type])) bad.push(l.code || fbT('(no account)'));
    dr += l.dr; cr += l.cr;
  });
  document.getElementById('st-ob-dr').textContent = fmt(dr);
  document.getElementById('st-ob-cr').textContent = fmt(cr);
  var diff = Math.round((dr - cr) * 100) / 100;
  var any = dr > 0 || cr > 0;
  var d = document.getElementById('st-ob-diff');
  d.innerHTML = !any ? '' : (diff === 0 ? '<span class="st-diff-ok">' + esc(fbT('Balanced')) + '</span>' : '<span class="st-diff-bad">' + esc(fbT('Difference {amount}', { amount: fmt(diff) })) + '</span>');
  document.getElementById('st-ob-post').disabled = !any || diff !== 0 || bad.length > 0 || !INFO.firstDay;
  if (bad.length) setMsg('st-ob-msg', fbT('Only balance-sheet accounts: {codes}', { codes: bad.join(', ') }), 'err');
  else if (!INFO.firstDay) setMsg('st-ob-msg', fbT('The company has no fiscal year yet — add one in Calendar first.'), 'err');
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
      return { date: INFO.firstDay, account_code: l.code, debit: l.dr, credit: l.cr, description: fbT('Opening balance') };
    });
    postAction('journal.post', { lines: lines, description: fbT('Opening balances') }, idemKey()).then(function (res) {
      if (!res || res.ok === false || res.error) { setMsg('st-ob-msg', (res && res.error) || fbT('Could not post'), 'err'); btn.disabled = false; return; }
      var d = res.data || {};
      document.getElementById('st-ob-msg').innerHTML = esc(fbT('Posted on {date} as voucher', { date: FB.util.fmtDate(INFO.firstDay) })) + ' <a href="/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(d.batchId) + '">' + esc(d.reference || '') + '</a>';
      booksIn();
      document.getElementById('st-ob-msg').className = 'st-msg ok';
    }).catch(function (e) { setMsg('st-ob-msg', e.message, 'err'); btn.disabled = false; });
  });
})();

// ── Keyboard (FB.form) ────────────────────────────────────────────────────
function stRows(sel) { return Array.from(document.querySelectorAll(sel)).filter(function (el) { return el.offsetParent !== null; }); }
function stCells(row) { return Array.from(row.querySelectorAll('input:not([type="file"]),button,.fb-tag')).filter(function (el) { return !el.disabled && el.offsetParent !== null; }); }
var OB = 1;   // the zone with the opening-balance lines
var stForm = FB.form.create({
  formId: 'get-your-books-in',
  zones: ['#st-drop, #st-preview', '#st-ob-body tr', '#st-fresh tfoot tr', '#st-fresh .st-row', '.st-foot'].map(function (sel, i) {
    return { id: 'z' + i, cells: stCells, rows: function () { return stRows(sel).filter(function (r) { return stCells(r).length; }); } };
  }),
  verbs: {
    add: { key: 'n', hint: 'new line', when: function () { return !document.getElementById('st-fresh').hidden; }, run: function () { document.getElementById('st-ob-add').click(); } },
    delete: { key: 'x', hint: 'delete line', when: function (api) { return api.cur().z === OB && stRows('#st-ob-body tr').length > 0; }, run: function (api) {
      stRows('#st-ob-body tr')[api.cur().r].remove(); refreshOb(); api.refresh();
    } },
    write: { key: 'w', hint: 'post / import', run: function () {
      var imp = document.getElementById('st-import'), post = document.getElementById('st-ob-post');
      if (imp && !imp.disabled && imp.offsetParent !== null) return imp.click();
      if (post.offsetParent === null) return setMsg('st-imp-msg', fbT('Choose a file first.'), 'err');
      if (!post.disabled) return post.click();
      if (!obLines().some(function (l) { return l.dr || l.cr; })) setMsg('st-ob-msg', fbT('Enter the amounts first.'), 'err');
    } },
  },
});
// Tab or Enter from a field onto a button: nothing to type there.
document.querySelector('.page').addEventListener('focusin', function (e) {
  if (e.target.tagName === 'BUTTON') setTimeout(function () { if (document.activeElement === e.target && stForm.mode() === 'INSERT') stForm.exitEdit(); }, 0);
});
if (INFO.how === 'balances') stForm.moveTo(OB, 0, 1, true);   // the bank account's amount
</script>
${layoutEnd()}
</body>
</html>`;
}

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

module.exports = { handleStartPage };
