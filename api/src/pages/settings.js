'use strict';
const { J } = require('../html');
const { makeQuery, commonStyle, navBar, layoutEnd } = require('./common');
const { t, current: currentLang } = require('../i18n');   // #333

async function handleSettingsPage(req, res) {
  const { company } = req.params;
  // 2026-08-27 IA restructure 2: old redirect handlers deleted (clean cutover).
  // ?tab= is still read on initial load for palette deep-links (§2.4).
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildSettingsPage(company));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}


function buildSettingsPage(company) {
  const invoicing = require('../invoicing').invoicingOn(company);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Settings')} - freeBooks</title>
${commonStyle()}
<style>
  /* .tabs/.tab/.tab-panel now in common.css (2026-09-09). */
  table.edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; white-space:nowrap; }
  table.edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; white-space:nowrap; }
  table.edit-table input[type=text], table.edit-table input[type=date], table.edit-table select { width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; background:var(--surface); color:var(--text); }
  table.edit-table .ro { background:var(--bg); color:var(--text-muted); padding:4px 6px; border-radius:3px; display:block; }
  .field-row { display:flex; flex-direction:column; gap:4px; margin-bottom:14px; }
  .field-row label { font-weight:600; font-size:0.8125rem; color:var(--text-muted); }
  .field-row input[type=text], .field-row select { padding:8px 12px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; max-width:300px; background:var(--surface); color:var(--text); }
  .dirty-val { color:var(--warning); }
  tr.row-editing > td { background:var(--warning-bg); }
  .row-actions { white-space:nowrap; text-align:right; }
  .type-badge { display:inline-block; padding:1px 7px; border-radius:3px; font-size:0.75rem; font-weight:600; }
  /* .action-btn is only a hook for the Extensions buttons' scripts; they look
     like every other .btn-sm (docs/UI.md — Buttons). */
  /* System tab (#331): long folder paths wrap instead of widening the page. */
  .sys-table { width:100%; table-layout:fixed; }
  .sys-table td { vertical-align:middle; overflow-wrap:anywhere; white-space:normal !important; overflow:visible !important; text-overflow:clip !important; }
  .sys-table code { overflow-wrap:anywhere; word-break:break-all; font-size:0.75rem; }
  .sys-table td.sys-act { text-align:right; white-space:nowrap; }
  .sys-table .num { text-align:right; }
  .sys-table a.btn-sm { display:inline-flex; align-items:center; box-sizing:border-box; text-decoration:none; vertical-align:middle; }
  .sys-note { margin-top:3px; font-size:0.75rem; color:var(--text-muted); }
  .sys-input { padding:3px 8px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; font-family:inherit; background:var(--surface); color:var(--text); }
</style>
</head>
<body>${navBar(company, 'settings')}
<div class="page">
  <div class="header">
    <h1>⚙ ${t('Settings')}</h1>
  </div>

  <div class="tabs">
    <div class="tab active" data-onclick="showTab('company')">${t('Company')}<span id="tab-dot-company" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" data-onclick="showTab('bookkeeping')">${t('Bookkeeping')}<span id="tab-dot-bookkeeping" style="display:none;color:var(--warning)"> ●</span></div>
    ${invoicing ? `<div class="tab" data-onclick="showTab('invoicing')">${t('Invoicing')}<span id="tab-dot-invoicing" style="display:none;color:var(--warning)"> ●</span></div>` : ''}
    <div class="tab" data-onclick="showTab('access')">${t('Access')}<span id="tab-dot-access" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" data-onclick="showTab('ai')">AI<span id="tab-dot-ai" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" data-onclick="showTab('preferences')">${t('Preferences')}</div>
    <div class="tab" data-onclick="showTab('backups')">${t('Backups')}<span id="tab-dot-backups" style="display:none;color:var(--warning)"> ●</span></div>
  </div>

  <!-- 2026-08-27 IA restructure 2: Settings slimmed to Company · Access · Extensions.
       Posting Rules tab deleted (VAT tolerance rows moved into this Extensions
       grid — the :vat-tolerance/:gst-tolerance command-bar aliases that once
       stood in for a UI surface are retired, 2026-09-01).
       AI tab renamed Extensions (absorbs FX Provider, FX API Key, Bill Extraction
       Tolerance from dissolved Posting Rules). Access moved from dissolved Admin. -->

  <!-- COMPANY TAB — FB.list attribute/value grid (settings-ux-spec §7 item 1
       rev. 3, supersedes the slim record form). One FIXED row per company
       attribute (canAdd: false — no add, no delete; every row is critical).
       Columns Attribute | Value | Type; only the Value cell edits, with a
       per-row editor (text/number/checkbox/select) resolved from the
       server-sent row shape. w writes ONE attribute via company.attr.save
       (server-authoritative validation); u reverts; Esc never saves. -->
  <div id="tab-company" class="tab-panel active">
    <table class="edit-table" id="company-attrs-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th>${t('Type')}</th><th></th></tr></thead>
      <tbody id="company-attrs-body"></tbody>
    </table>

    <!-- DANGER ZONE — settings-ux-spec §7 item 1 rev 2026-07-27 final.
         Deletes the CURRENT company via company.delete. Server guards:
         last-company refusal + posted-books (journal entries) refusal. On
         success the client redirects to the first surviving company. -->
    <div id="company-danger-zone" class="company-danger-zone"
         style="margin-top:28px;padding:14px 18px;border:1px solid var(--danger-border);border-radius:6px;background:var(--danger-bg)">
      <div style="font-weight:700;color:var(--danger);font-size:0.8125rem;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">${t('Danger Zone')}</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
        <div style="font-size:0.8125rem;color:var(--text)">${t('Delete this company and all of its books. This is permanent and cannot be undone.')}</div>
        <button type="button" class="btn-sm danger" id="cr-delete-btn" data-onclick="companyDanger.confirmDelete()">${t('Delete this company')}</button>
      </div>
    </div>
  </div>

  ${invoicing ? `<div id="tab-invoicing" class="tab-panel">
    <table class="edit-table" id="invoicing-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th>${t('Type')}</th><th></th></tr></thead>
      <tbody id="invoicing-body"></tbody>
    </table>
    <div style="margin-top:20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap">
      <b style="font-size:0.8125rem">${t('Logo')}</b>
      <img id="logo-img" alt="${t('Logo')}" style="display:none;max-width:200px;max-height:75px;background:#fff;border:1px solid var(--border);border-radius:4px;padding:4px">
      <span id="logo-none" class="pe-ro">${t('None. The company name is printed instead.')}</span>
      <button type="button" class="btn-sm" id="logo-choose" data-onclick="logo.choose()">${t('Choose picture…')}</button>
      <button type="button" class="btn-sm danger" id="logo-remove" style="display:none" data-onclick="logo.save(null)">${t('Remove')}</button>
      <input type="file" id="logo-file" accept="image/png,image/jpeg" hidden>
    </div>
  </div>` : ''}

  <!-- ACCESS TAB — moved from dissolved Admin page (2026-08-27 IA restructure 2).
       Same register (permissions.list/upsert/delete), same columns
       (Email, Role, Global-scope badge). -->
  <div id="tab-access" class="tab-panel">
    <table class="edit-table" id="signin-table" style="margin-bottom:24px">
      <thead><tr><th>${t('Sign-in')}</th><th>${t('Value')}</th><th></th></tr></thead>
      <tbody id="signin-body"></tbody>
    </table>
    <table class="edit-table" id="access-table">
      <thead><tr><th>${t('Email')}</th><th>${t('Role')}</th><th>${t('Sign-in')}</th><th>${t('API tokens')}</th><th></th></tr></thead>
      <tbody id="access-body"></tbody>
    </table>

    <!-- API TOKENS — access-tab-api-tokens-spec.md. Separate register: a token
         is a different one-to-many relationship off an email than a permission
         grant (zero, one, or several tokens per email, independent of role). -->
    <div id="access-tokens-wrap" style="display:none">
    <h3 style="margin:28px 0 10px;font-size:0.8125rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted)">${t('API tokens')}</h3>
    <table class="edit-table" id="access-tokens-table">
      <thead><tr><th>${t('Email')}</th><th>${t('Label')}</th><th>${t('Created')}</th><th>${t('Status')}</th><th></th></tr></thead>
      <tbody id="access-tokens-body"></tbody>
    </table>
    </div>
    <div style="margin-top:12px"><button type="button" class="btn-sm" id="access-tokens-revoked" style="display:none" data-onclick="toggleRevokedTokens()"></button></div>
    <!-- Security log (#341): owners of every company; folded away. -->
    <details id="sec-log" style="margin-top:24px;display:none">
      <summary class="gs-toggle" style="font-size:0.8125rem;color:var(--text-muted);cursor:pointer">${t('Security log')}</summary>
      <table class="edit-table" id="sec-log-table" style="margin-top:8px">
        <thead><tr><th>${t('When')}</th><th>${t('What')}</th><th>${t('Person')}</th><th>${t('By')}</th><th>${t('Address')}</th><th>${t('Detail')}</th><th></th></tr></thead>
        <tbody id="sec-log-body"></tbody>
      </table>
    </details>
    <style>
      /* Only exceptions (#347): a column nobody has anything in is hidden. */
      #access-table.no-signin tr > :nth-child(3), #access-table.no-tokens tr > :nth-child(4), #access-tokens-table.no-status tr > :nth-child(4) { display:none; }
    </style>
  </div>

  <!-- BOOKKEEPING TAB (#348, 2026-12-13) — foreign currencies and the
       tolerances used when matching and posting (posting_rules.attr.*). -->
  <div id="tab-bookkeeping" class="tab-panel">
    <table class="edit-table" id="ext-postrules-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th></th></tr></thead>
      <tbody id="ext-postrules-body"></tbody>
    </table>
  </div>

  <!-- AI TAB (#348) — provider, key, models, the agent (ai.attr.*);
       addresses, temperature and polling under Advanced. -->
  <div id="tab-ai" class="tab-panel">
    <table class="edit-table" id="ext-ai-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th></th></tr></thead>
      <tbody id="ext-ai-body"></tbody>
    </table>
    <details id="ai-adv" style="margin-top:20px">
      <summary class="gs-toggle" style="font-size:0.8125rem;color:var(--text-muted);cursor:pointer">${t('Advanced')}</summary>
      <table class="edit-table" style="margin-top:8px">
        <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th></th></tr></thead>
        <tbody id="ai-adv-body"></tbody>
      </table>
    </details>
  </div>

  <!-- PREFERENCES TAB (2026-12-07) — yours, in this browser, for every
       company (like the theme and density buttons). Date style: docs/UI.md —
       Dates; unset follows the browser's own date order. -->
  <div id="tab-preferences" class="tab-panel">
    <table class="edit-table" id="prefs-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th>${t('Type')}</th><th></th></tr></thead>
      <tbody id="prefs-body"></tbody>
    </table>
  </div>

  <!-- SYSTEM TAB (#331, 2026-12-11) — the whole install, not this company:
       version and updates, database backups, where the files are. -->
  <div id="tab-backups" class="tab-panel">
    <table class="edit-table" id="sys-table">
      <thead><tr><th>${t('Attribute')}</th><th>${t('Value')}</th><th></th></tr></thead>
      <tbody id="sys-body"></tbody>
    </table>
    <table class="edit-table sys-table" id="sys-backups-table" style="margin-top:24px">
      <thead><tr><th>${t('Backups')}</th><th class="num" style="min-width:110px">${t('Size')}</th><th class="num" style="min-width:110px">${t('Documents')}</th><th style="min-width:200px"></th></tr></thead>
      <tbody id="sys-backups-body"></tbody>
    </table>
    <p style="margin-top:16px;font-size:0.8125rem;color:var(--text-muted)">${t('New computer, or freeBooks can’t start?')} <a href="/public/how-to-restore.txt" style="color:var(--accent-text)" target="_blank" rel="noopener">${t('How to restore a backup by hand')}</a> ${t('(in English; also in every downloaded zip)')}</p>
  </div>

</div>

<script>
var COMPANY = ${J(company)};
var VAT_NAMES = { SG:'GST', SE:'VAT' };

// ========== DIRTY STATE MANAGER (all tabs) ==========
var dirtyTabs = new Set();
var tabLoaded = {};
function markDirty(tab) {
  dirtyTabs.add(tab);
  var btn = document.getElementById('btn-save-' + tab);
  if (btn) btn.disabled = false;
}
function resetDirty(tab) {
  dirtyTabs.delete(tab);
  var btn = document.getElementById('btn-save-' + tab);
  if (btn) btn.disabled = true;
}

function showTab(t) {
  var cur = document.querySelector('.tab-panel.active');
  var curTab = cur ? cur.id.replace('tab-','') : '';
  if (curTab && curTab !== t) {
    // Modal doctrine (the settings-ux spec §4): dirty rows in ANY FB.list
    // tab route through the Save/Discard/Stay modal. Buffers are page-global,
    // so the guard fires when leaving ANY tab.
    if (window.FB && FB.list && FB.list.anyDirty()) {
      FB.list.guard(function(){ showTab(t); });
      return;
    }
    if (dirtyTabs.has(curTab)) {
      FB.askDiscard(function () { resetDirty(curTab); showTabFinish(t); });
      return;
    }
  }
  showTabFinish(t);
}
function showTabFinish(t) {
  var tabs = ['company','bookkeeping',${invoicing ? "'invoicing'," : ''}'access','ai','preferences','backups'];
  document.querySelectorAll('.tab').forEach(function(el,i){ el.classList.toggle('active', tabs[i]===t); });
  document.querySelectorAll('.tab-panel').forEach(function(el){ el.classList.remove('active'); });
  document.getElementById('tab-'+t).classList.add('active');
  if (!tabLoaded[t]) {
    tabLoaded[t] = true;
    if (t === 'access')   { signinAttrs.load(); loadAccess(); loadTokens(); }
    if (t === 'invoicing') { logo.load(); document.getElementById('logo-file').addEventListener('change', function () { logo.pick(this); }); }
    if (t === 'ai') { loadAiSettings(); }
    if (t === 'preferences') { prefs.load(); }
  }
  // Read every time: what is saved on one of these shows on the others (the
  // address on Company is printed on invoices).
  if (t === 'company') { loadCompanyAttrs(); }
  if (t === 'bookkeeping') { loadExtPostRules(); }
  if (t === 'invoicing') { invoicingAttrs.load(); }
  if (t === 'backups') { loadSystem(); }
}

// ========== SYSTEM TAB (#331) ==========
function sysEsc(t) { return FB.util.esc(t == null ? '' : String(t)); }
function sysSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; }
function sysWhen(iso) { if (!iso) return ''; var d = new Date(iso); return FB.util.fmtDate(iso.slice(0, 10)) + ' ' + d.toTimeString().slice(0, 5); }
function sysPost(action, extra) {
  var body = { action: action, companyId: COMPANY };
  for (var k in (extra || {})) body[k] = extra[k];
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) }).then(function (r) { return r.json(); });
}
function sysErr(r) { return (r && r.error) || 'unknown error'; }
var SYS = null;
// The settings rows are an attribute grid like Company and Extensions:
// Enter edits the value, w writes it, u / Esc reverts. Settings and the
// backups only: a new version, a failed backup or backups on the same disk
// as the books come to the bell.
function attrValueDisplay(v, d) {
  if (!d._dirty) {
    var t = esc(d.display != null ? String(d.display) : '');
    return t;
  }
  var ed = d.editor || {};
  if (ed.type === 'checkbox') return v ? 'Yes' : 'No';
  if (ed.type === 'select') {
    var opts = ed.options || [];
    for (var i = 0; i < opts.length; i++) { if (opts[i].value === v) return esc(opts[i].label); }
  }
  return (v !== '' && v != null) ? esc(String(v)) : '<span class="pe-ro">—</span>';
}
function attrColumns(noType) {
  var cols = [
    { field: 'label', type: 'text', width: 190, ro: 'always', label: 'Attribute',
      display: function(v) { return '<span style="font-weight:600">' + esc(v) + '</span>'; } },
    { field: 'value', type: 'text', width: 300, label: 'Value',
      hint: function(v, d) { return !d._dirty && d.hint ? d.hint : ''; },
      display: attrValueDisplay,
      editor: function(d) { return d.editor || { type: 'text' }; } },
    { field: 'type_label', type: 'text', width: 70, ro: 'always', label: 'Type', filterType: null,
      display: function(v) { return '<span class="pe-ro">' + esc(v) + '</span>'; } }
  ];
  if (noType) { cols = cols.slice(0, 2); cols[1].cut = false; }  // a folder path shows whole
  return cols;
}
// #333: the server's rows carry English labels, hints and choices; they're
// translated here, for every attribute grid on the page.
function attrMap(r) {
  var ed = r.editor;
  if (ed && ed.options) ed = Object.assign({}, ed, { options: ed.options.map(function (o) { return typeof o === 'object' ? Object.assign({}, o, { label: fbT(o.label) }) : { value: o, label: fbT(o) }; }) });
  if (ed && ed.label) ed = Object.assign({}, ed, { label: fbT(ed.label) });
  return { label: fbT(r.label), value: r.value, display: typeof r.display === 'string' ? fbT(r.display) : r.display, hint: fbT(r.hint || ''), url: r.url || null, type_label: fbT(r.type || ''), editor: ed, readonly: !!r.readonly, mistyped: !!r.mistyped, _key: r.key };
}

var sysAttrs = FB.list.create({
  keysId: 'settings-system',
  active: function() { var p = document.getElementById('tab-backups'); return !!(p && p.classList.contains('active')); },
  tbody: 'sys-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: attrColumns(true),
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },   // the server checks
  firstField: function() { return 'value'; },
  track: 'system-attr',
  list: { action: 'system.attr.list', map: attrMap },
  save: { action: 'system.attr.save',
    body: function(d) { return { key: d._key, value: d._key === 'backup_keep' ? Number(d.value) : d.value }; },
    onSaved: function(d, res) {
      loadSystemStatus();
      return d._key === 'backup_dir' ? fbT('Saved: backups now go to {folder} (a first backup is there now).', { folder: res.data.backups.dir }) : null;
    },
    focusKey: function(d) { return d._key; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-backups');
    if (dot) dot.style.display = dirty ? '' : 'none';
  }
});

// Sign-in settings (Access tab): how long a sign-in lasts.
var signinAttrs = FB.list.create({
  keysId: 'settings-signin',
  active: function() { var p = document.getElementById('tab-access'); return !!(p && p.classList.contains('active')); },
  tbody: 'signin-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: attrColumns(true),
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'signin-attr',
  list: { action: 'system.signin.list', map: attrMap },
  save: { action: 'system.signin.save', body: function(d) { return { key: d._key, value: Number(d.value) }; }, focusKey: function(d) { return d._key; } }
});

function loadSystemStatus() {
  return sysPost('system.status').then(function (r) {
    if (!r || r.ok === false) return;
    SYS = r.data; renderBackups();
  });
}
function loadSystem() { sysAttrs.load(); loadSystemStatus(); }

function renderBackups() {
  var b = SYS.backups || {};
  var list = (b.recent || []).map(function (x) {
    return '<tr><td>' + sysEsc(sysWhen(x.at)) + '</td><td class="num">' + sysEsc(sysSize(x.size)) + '</td>'
      + '<td class="num">' + (x.documents == null ? '<span class="pe-ro">—</span>' : sysEsc(x.documents)) + '</td>'
      + '<td class="sys-act"><a class="btn-sm" href="/api/system/backups/' + encodeURIComponent(x.name) + '/download" download>' + esc(fbT('Download')) + '</a> '
      + '<button type="button" class="btn-sm" data-sys="restore" data-name="' + sysEsc(x.name) + '" data-at="' + sysEsc(sysWhen(x.at)) + '">' + esc(fbT('Restore…')) + '</button></td></tr>';
  }).join('');
  document.getElementById('sys-backups-body').innerHTML = list || '<tr><td colspan="4" class="pe-ro">' + esc(fbT('No backups yet.')) + '</td></tr>';
}

document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-sys]');
  if (!btn) return;
  var what = btn.getAttribute('data-sys');
  if (what === 'restore') {
    sysRestore(btn.getAttribute('data-name'), btn.getAttribute('data-at'));
  }
});

function sysRestore(name, at) {
  FB.modal.open({
    title: fbT('Restore the backup from {when}?', { when: at }),
    body: fbT('Every company’s books go back to how they were then. Everything entered since is replaced — for all companies, not just this one.')
      + '<br><br>' + fbT('The current state is backed up first, so you can restore it again from this list. Documents the restored books refer to are put back if they are missing; other documents are left as they are.'),
    typeConfirm: { match: 'restore', label: fbT('Type restore to confirm') },
    buttons: [
      { label: fbT('Restore'), danger: true, requiresConfirm: true, onClick: function (api) {
        var b0 = api.btn(0), b1 = api.btn(1);
        if (b0) { b0.disabled = true; b0.textContent = fbT('Restoring…'); }
        if (b1) b1.disabled = true;
        sysPost('system.restore', { name: name, confirm: name }).then(function (r) {
          if (!r || r.ok === false) { api.error(String(sysErr(r))); if (b0) { b0.disabled = false; b0.textContent = fbT('Restore'); } if (b1) b1.disabled = false; return; }
          api.close();
          var aside = (r.data || r).setAside;
          if (aside) {   // damaged books: say where they are before reloading
            FB.modal.open({
              title: fbT('Restored the backup from {when}', { when: at }),
              body: esc(fbT('The books as they were could not be backed up, probably because the file is damaged. The file was kept, not deleted: {file}', { file: aside })),
              buttons: [{ label: fbT('Reload'), onClick: function () { location.reload(); } }]
            });
            return;
          }
          FB.status.show(fbT('Restored the backup from {when}. Reloading…', { when: at }));
          setTimeout(function () { location.reload(); }, 800);
        });
      } },
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } }
    ]
  });
}

function showMsg(id, msg, isErr) {
  // The ONE status channel (2026-07-23): the topbar slot via FB.status.
  // Per-screen spans retired; never auto-dismisses — a message stays until
  // the next one replaces it. The id arg is accepted for back-compat.
  if (window.FB && FB.status) FB.status.show(msg, isErr);
}

function wireDirty(tr, tab) {
  var els = tr.querySelectorAll('input,select');
  els.forEach(function(el){
    var prev = el.oninput;
    el.oninput = function(e){ if (prev) prev.call(this, e); markDirty(tab); };
    var prevC = el.onchange;
    el.onchange = function(e){ if (prevC) prevC.call(this, e); markDirty(tab); };
  });
}

// ========== COMPANY ATTRIBUTES — FB.list (settings-ux-spec §7 item 1 rev. 3) =========
// One FIXED row per company attribute: canAdd false, no delete — every row is
// critical. The server owns the attribute registry (company.attr.list returns
// labels, display strings and per-row editor shapes); the client renders what
// it is given. Only the Value cell edits — the editor type comes from the row
// (column editor fn, fb-list rev 2026-07-27). w writes ONE attribute via
// company.attr.save — validation is server-authoritative (owner: these are
// highly sensitive settings; front-end checks are advisory only). Company ID
// is a read-only row (editable false). The danger zone stays an action below.
var companyAttrs = FB.list.create({
  keysId: 'settings-company',
  active: function() { var p = document.getElementById('tab-company'); return !!(p && p.classList.contains('active')); },
  tbody: 'company-attrs-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  hint: 'One row per company attribute; only the value changes. The server checks it when you save.',
  columns: [
    { field: 'label', type: 'text', width: 190, ro: 'always', label: 'Attribute',
      display: function(v) { return '<span style="font-weight:600">' + esc(v) + '</span>'; } },
    { field: 'value', type: 'text', width: 300, label: 'Value',
      // Server-provided long form of a coded value (currency, jurisdiction,
      // reporting standard); the raw value otherwise. Not while dirty: the
      // hint describes the saved value.
      hint: function(v, d) { return !d._dirty && d.hint ? d.hint : (v != null && v !== '' && typeof v !== 'boolean' ? String(v) : ''); },
      display: function(v, d) {
        if (!d._dirty) return esc(d.display != null ? String(d.display) : '') + (d.mistyped ? ' <small style="color:var(--danger)">' + esc(fbT('Not a valid number; a digit is probably mistyped')) + '</small>' : '');
        // Dirty preview: render the buffer value in the row's own terms.
        var ed = d.editor || {};
        if (ed.type === 'checkbox') return v ? 'Yes' : 'No';
        if (ed.type === 'select') {
          var opts = ed.options || [];
          for (var i = 0; i < opts.length; i++) {
            var o = opts[i], ov = (typeof o === 'string') ? o : o.value;
            if (ov === v) return esc((typeof o === 'string') ? (o || '- none -') : o.label);
          }
          return esc(String(v));
        }
        if (ed.type === 'number') {
          return d._key === 'vat_tolerance_pct' ? esc(Number(v).toFixed(2) + '%') : esc(String(Number(v)));
        }
        return (v !== '' && v != null) ? esc(String(v)) : '<span class="pe-ro">—</span>';
      },
      editor: function(d) { return d.editor || { type: 'text' }; } },
    { field: 'type_label', type: 'text', width: 70, ro: 'always', label: 'Type', filterType: null,
      display: function(v) { return '<span class="pe-ro">' + esc(v) + '</span>'; } }
  ],
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; }, // server-authoritative (settings-ux-spec §7 item 1 rev. 3)
  firstField: function() { return 'value'; },
  track: 'company-attr',
  list: { action: 'company.attr.list',
    map: attrMap },
  save: { action: 'company.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
    focusKey: function(d) { return d._key; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-company');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('company'); else resetDirty('company');
  },
  onLoaded: function(rows) {
    // Side-effects the rest of the page reads from the current company:
    // the danger zone addresses the company by name.
    var byKey = {};
    rows.forEach(function(r) { byKey[r._key] = r; });
    companyDanger.setCompany(
      byKey.company_id ? byKey.company_id.value : COMPANY,
      byKey.company_name ? byKey.company_name.value : COMPANY
    );
  }
});

function loadCompanyAttrs(focusKey) { return companyAttrs.load(focusKey); }

// ========== COMPANY DANGER ZONE (delete) =========
// Action, not a grid row. Routes the CURRENT company through company.delete;
// the styled fb-modal surfaces the irreversibility confirmation and, on
// INVALID_STATE, the server's explanatory message (last-company / posted-books
// refusals). Identity comes from the attribute grid's onLoaded.
var companyDanger = (function () {
  var current = { id: null, name: '' };

  function setCompany(id, name) { current = { id: id, name: name }; }

  // K2: FB.modal type-to-confirm (keyboard-ux-spec §7) — an exact company-name
  // match arms the danger button; Enter inside the input activates it; the
  // button carries NO letter key (deliberate friction); Esc/backdrop cancel.
  function confirmDelete() {
    if (!current.id) { showMsg('msg-company', fbT('No company loaded'), true); return; }
    var name = current.name || current.id;
    FB.modal.open({
      title: fbT('Delete “{name}”?', { name: name }),
      body: esc(fbT('This will permanently delete the company and all of its books (accounts, periods, journals, bills, settings, …).')) + ' <strong>' + esc(fbT('This cannot be undone.')) + '</strong>',
      typeConfirm: { match: name, label: fbT('Type the company name ({name}) to confirm', { name: name }) },
      buttons: [
        { label: fbT('Delete company'), danger: true, requiresConfirm: true, onClick: function (api) { doDelete(api); } },
        { label: fbT('Cancel'), onClick: function (api) { api.close(); } }
      ]
    });
  }

  function doDelete(api) {
    var confirmBtn = api.btn(0);
    var cancelBtn = api.btn(1);
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = fbT('Deleting…'); }
    if (cancelBtn) { cancelBtn.disabled = true; }
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'company.delete', companyId: current.id }) })
      .then(function (r){ return r.json(); })
      .then(function (res){
        var d = res.data || res;
        if (res.error || d.error) {
          // Surface the server's message inside the modal (last-company /
          // posted-books refusals explain themselves). Re-enable the buttons
          // so the user can dismiss or retry.
          var errText = res.error || d.error;
          api.error(String(errText));
          if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = fbT('Delete company'); }
          if (cancelBtn) { cancelBtn.disabled = false; }
          return;
        }
        var remaining = (d && Array.isArray(d.remaining)) ? d.remaining : [];
        var next = remaining[0];
        api.close();
        if (next) {
          // Switch the active company and redirect to the survivor's settings.
          try { localStorage.setItem('freebooks_company', next); } catch (e) {}
          window.location.href = '/' + next + '/settings';
        } else {
          // No survivors — shouldn't happen (server refuses the last company),
          // but degrade gracefully back to the new-company page.
          window.location.href = '/setup/new-company';
        }
      })
      .catch(function (e){ 
        api.error(e.message);
        if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = fbT('Delete company'); }
        if (cancelBtn) { cancelBtn.disabled = false; }
      });
  }

  return { setCompany: setCompany, confirmDelete: confirmDelete };
})();

// ========== UNSAVED CHANGES PROTECTION ==========
// Fields outside the lists (the lists ask for themselves).
(function () {
  var lists = window.fbBeforeTabSwitch;
  window.fbBeforeTabSwitch = function (url) {
    if (typeof lists === 'function' && lists(url) === false) return false;
    if (!dirtyTabs.size || !document.getElementById('tab-company')) return true;
    FB.askDiscard(function () { dirtyTabs.clear(); fbNavigate(url, { force: true }); });
    return false;
  };
})();
window.onbeforeunload = function(e) {
  if (dirtyTabs.size > 0) {
    var msg = fbT('You have unsaved changes.');
    e.returnValue = msg;
    return msg;
  }
};


// ========== EXTENSIONS — POSTING RULES ROWS (FB.list) =========
// 2026-08-27 IA restructure 2: Posting Rules tab dissolved; non-VAT fields moved
// to Extensions. Same FB.list pattern, new tbody. VAT tolerance fields
// (vat_tolerance, vat_tolerance_pct) render here like every other posting-rule
// attribute — this grid is their only UI surface now that the :vat-tolerance/
// :gst-tolerance commands are retired.
var postRulesAttrs = FB.list.create({
  keysId: 'settings-bookkeeping',
  active: function() { var p = document.getElementById('tab-bookkeeping'); return !!(p && p.classList.contains('active')); },
  tbody: 'ext-postrules-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  hint: 'Bookkeeping rules: foreign currencies and the tolerances used when matching and posting. Only the value changes; the server checks it when you save.',
  columns: [
    { field: 'label', type: 'text', width: 190, ro: 'always', label: 'Attribute',
      display: function(v) { return '<span style="font-weight:600">' + esc(v) + '</span>'; } },
    { field: 'value', type: 'text', width: 300, label: 'Value',
      // Server-provided long form of a coded value (currency, jurisdiction,
      // reporting standard); the raw value otherwise. Not while dirty: the
      // hint describes the saved value.
      hint: function(v, d) { return !d._dirty && d.hint ? d.hint : (v != null && v !== '' && typeof v !== 'boolean' ? String(v) : ''); },
      display: function(v, d) {
        if (!d._dirty) return esc(d.display != null ? String(d.display) : '');
        var ed = d.editor || {};
        if (ed.type === 'checkbox') return v ? 'Yes' : 'No';
        if (ed.type === 'select') {
          var opts = ed.options || [];
          for (var i = 0; i < opts.length; i++) {
            var o = opts[i], ov = (typeof o === 'string') ? o : o.value;
            if (ov === v) return esc((typeof o === 'string') ? (o || '- none -') : o.label);
          }
          return esc(String(v));
        }
        if (ed.type === 'number') {
          return d._key === 'vat_tolerance_pct' ? esc(Number(v).toFixed(2) + '%') : esc(String(Number(v)));
        }
        return (v !== '' && v != null) ? esc(String(v)) : '<span class="pe-ro">—</span>';
      },
      editor: function(d) { return d.editor || { type: 'text' }; } },
  ],
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'postrules-attr',
  list: { action: 'posting_rules.attr.list',
    map: attrMap },
  save: { action: 'posting_rules.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
    focusKey: function(d) { return d._key; },
    // Show "Downloading FX rates..." in the status bar before the save
    // round-trip when this edit triggers a blocking FX scan server-side.
    onSaveStart: function(d) {
      var triggers = (d._key === 'multi_currency' && (d.value === true || d.value === 'true')) ||
                     (d._key === 'fx_provider' && d.value !== 'manual');
      if (triggers && window.FB && FB.status) FB.status.show(fbT('Downloading exchange rates…'), false);
    },
    // The save response carries fxScanResult when a scan ran.
    onSaved: function(d, res) {
      // The menu and the tabs are built by the server.
      if (d._key === 'invoicing_enabled') { setTimeout(function () { location.href = '/' + COMPANY + '/settings?tab=bookkeeping'; }, 600); return null; }
      // When multi_currency is toggled, re-fetch the posting rules to
      // update the Exchange Rates tab visibility on the Master Data page.
      // The Settings page itself has no FX tab (IA restructure moved it
      // to Master Data), so we just ensure the value is correct for the
      // next navigation. The Master Data page re-evaluates on every load.
      var r = res && res.fxScanResult;
      if (!r) return null; // no scan — default 'Saved'
      if (r.error) return 'FX scan failed: ' + r.error;
      var fetched = r.fetched || 0, notified = r.notified || 0;
      return 'FX rates downloaded: ' + fetched + (notified ? ' (' + notified + ' gap notification' + (notified === 1 ? '' : 's') + ')' : '');
    } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-bookkeeping');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('bookkeeping'); else resetDirty('bookkeeping');
  }
});

function loadExtPostRules(focusKey) { return postRulesAttrs.load(focusKey); }

// ========== INVOICING (#1) — what is printed on customer invoices ==========
${invoicing ? `
var invoicingAttrs = FB.list.create({
  keysId: 'settings-invoicing',
  active: function() { var p = document.getElementById('tab-invoicing'); return !!(p && p.classList.contains('active')); },
  tbody: 'invoicing-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: attrColumns(),
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },   // the server checks
  firstField: function() { return 'value'; },
  track: 'invoicing-attr',
  list: { action: 'invoicing.attr.list', map: attrMap },
  save: { action: 'invoicing.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
    focusKey: function(d) { return d._key; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-invoicing');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('invoicing'); else resetDirty('invoicing');
  }
});
var logo = {
  show: function (url) {
    var img = document.getElementById('logo-img');
    img.style.display = url ? '' : 'none';
    if (url) img.src = url; else img.removeAttribute('src');
    document.getElementById('logo-none').style.display = url ? 'none' : '';
    document.getElementById('logo-remove').style.display = url ? '' : 'none';
  },
  choose: function () { document.getElementById('logo-file').click(); },
  load: function () { sysPost('invoicing.logo.get').then(function (r) { if (r.ok === false || r.error) return; logo.show((r.data || r).logo); }); },
  save: function (url) {
    return sysPost('invoicing.logo.save', { logo: url }).then(function (r) {
      if (r.ok === false || r.error) { FB.status.show(sysErr(r), 'err'); return; }
      logo.show(url);
      FB.status.show(url ? fbT('Logo saved.') : fbT('Logo removed.'), false);
    });
  },
  // Made at most 800 x 300 before it is sent: it is printed a few centimetres wide.
  pick: function (input) {
    var f = input.files[0]; input.value = '';
    if (!f) return;
    var img = new Image(), url = URL.createObjectURL(f);
    img.onerror = function () { URL.revokeObjectURL(url); FB.status.show(fbT('That file is not a picture.'), 'err'); };
    img.onload = function () {
      URL.revokeObjectURL(url);
      var k = Math.min(1, 800 / img.naturalWidth, 300 / img.naturalHeight), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      logo.save(c.toDataURL('image/png'));
    };
    img.src = url;
  }
};` : ''}

// ========== EXTENSIONS — AI ROWS (FB.list, settings-ai-flattened-spec.md) =====
// 2026-08-27 IA restructure 2: AI tab renamed Extensions. Same grid, new tbody.
// Flattened from grouped sections into a single Attribute/Value/Type grid.
// Each row edits and saves independently via ai.attr.save (server-authoritative).
// The Test connection row (#179) is type "Action": readonly, renders a button.
var aiAttrs = FB.list.create({
  keysId: 'settings-ai',
  active: function() { var p = document.getElementById('tab-ai'); return !!(p && p.classList.contains('active')); },
  tbody: 'ext-ai-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: [
    { field: 'label', type: 'text', width: 190, ro: 'always', label: 'Attribute',
      display: function(v) { return '<span style="font-weight:600">' + esc(v) + '</span>'; } },
    { field: 'value', type: 'text', width: 300, label: 'Value',
      // Server-provided long form of a coded value (currency, jurisdiction,
      // reporting standard); the raw value otherwise. Not while dirty: the
      // hint describes the saved value.
      hint: function(v, d) { return !d._dirty && d.hint ? d.hint : (v != null && v !== '' && typeof v !== 'boolean' ? String(v) : ''); },
      display: function(v, d) {
        // Action row (#179): render a button instead of text. The row is
        // readonly so editable() returns false — it never enters edit mode;
        // the click is wired separately in onLoaded below.
        if (d.editor && d.editor.type === 'action') {
          return '<button type="button" class="btn-sm action-btn" data-action="' + esc(d.editor.action || '') + '" data-key="' + esc(d._key || '') + '">' + esc(d.editor.label || fbT('Test connection')) + '</button>';
        }
        if (!d._dirty) return esc(d.display != null ? String(d.display) : '');
        var ed = d.editor || {};
        if (ed.type === 'checkbox') return v ? 'Yes' : 'No';
        if (ed.type === 'number') return esc(String(Number(v)));
        return (v !== '' && v != null) ? esc(String(v)) : '<span class="pe-ro">—</span>';
      },
      editor: function(d) { return d.editor || { type: 'text' }; } },
  ],
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'ai-attr',
  list: { action: 'ai.attr.list', body: function() { return { group: 'main' }; },
    map: attrMap },
  save: { action: 'ai.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
    // A provider fills in the Advanced rows (address): show them fresh.
    onSaved: function() { if (window.aiAdvAttrs) aiAdvAttrs.load(); return null; },
    focusKey: function(d) { return d._key; } },
  rowVerbs: [
    { key: 'Enter', label: 'test', hint: 'Run test connection',
      when: function(d) { return d.editor && d.editor.type === 'action'; },
      affordance: function(d) { return ''; },
      run: function(api, d) {
        var btn = document.querySelector('#ext-ai-body button.action-btn[data-key="' + esc(d._key) + '"]');
        if (btn && !btn.disabled) btn.click();
      } }
  ],
  onLoaded: function() {
    // Wire up any Action-type buttons in the Extensions AI grid (#179).
    var tbody = document.getElementById('ext-ai-body');
    if (!tbody) return;
    // #329: Choose models… opens the picker (the provider's live list).
    Array.prototype.forEach.call(tbody.querySelectorAll('button.action-btn[data-action="ai.models.list"]'), function (b) {
      if (b.dataset.wired) return;
      b.dataset.wired = '1';
      b.addEventListener('click', function () { openModelPicker(b); });
    });
    var btns = tbody.querySelectorAll('button.action-btn[data-action="ai.test_connection"]');
    for (var i = 0; i < btns.length; i++) {
      (function(btn) {
        if (btn.dataset.wired) return;
        btn.dataset.wired = '1';
        btn.addEventListener('click', function() {
          if (btn.disabled) return;
          var orig = fbT('Test connection');
          btn.disabled = true;
          btn.textContent = fbT('Testing…');
          fetch('/api/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'ai.test_connection', companyId: COMPANY })
          }).then(function(r) { return r.json(); }).then(function(res) {
            // The API wrapper sends { ok: true, data: result } for any action
            // that doesn't throw — res.ok just means "action executed", not
            // "connection succeeded". The test_connection action returns its
            // own { ok, error, models } inside data. Check d.ok, not res.ok.
            var d = res.data || res;
            if (d && d.ok) {
              var models = (d.models && d.models.length) ? ' (' + d.models.length + ' models)' : '';
              // #329: say whether the models entered are offered — a typo
              // otherwise only shows when a statement fails.
              var missing = [];
              if (d.modelFound === false) missing.push('model "' + d.model + '"');
              if (d.visionModelFound === false) missing.push('vision model "' + d.visionModel + '"');
              var retiring = [];
              if (d.modelExpires) retiring.push(d.model + ' retires ' + String(d.modelExpires).slice(0, 10));
              if (d.visionModelExpires) retiring.push(d.visionModel + ' retires ' + String(d.visionModelExpires).slice(0, 10));
              if (window.FB && FB.status) FB.status.show(missing.length
                ? '⚠ Connected' + models + ', but this provider doesn’t offer the ' + missing.join(' or the ') + ' — Choose models…'
                : retiring.length
                ? '⚠ Connected' + models + ', but ' + retiring.join(' and ') + ' — Choose models…'
                : '✓ Connected' + models + (d.model ? ' — ' + d.model + (d.visionModel ? ' and ' + d.visionModel : '') + ' available' : ''), missing.length > 0 || retiring.length > 0);
            } else {
              if (window.FB && FB.status) FB.status.show('✗ ' + ((d && d.error) || res.error || fbT('Connection failed')), true);
            }
          }).catch(function(e) {
            if (window.FB && FB.status) FB.status.show('✗ Connection failed: ' + (e && e.message || e), true);
          }).then(function() {
            btn.disabled = false;
            btn.textContent = orig;
          });
        });
      })(btns[i]);
    }
  },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-ai');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('ai'); else resetDirty('ai');
  }
});

// Settings → AI, Advanced (#348): addresses, temperature, inbox folder and
// polling — folded away under the main grid; same save action.
var aiAdvAttrs = window.aiAdvAttrs = FB.list.create({
  keysId: 'settings-ai-advanced',
  active: function() { var p = document.getElementById('tab-ai'); var f = document.getElementById('ai-adv'); return !!(p && p.classList.contains('active') && f && f.open); },
  tbody: 'ai-adv-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: attrColumns(true),
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'ai-adv-attr',
  list: { action: 'ai.attr.list', body: function() { return { group: 'advanced' }; }, map: attrMap },
  save: { action: 'ai.attr.save', body: function(d) { return { key: d._key, value: d.value }; },
    onSaved: function() { aiAttrs.load(); return null; }, focusKey: function(d) { return d._key; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-ai');
    if (dot) dot.style.display = dirty ? '' : 'none';
  }
});
function loadAiSettings(focusKey) { aiAdvAttrs.load(); return aiAttrs.load(focusKey); }

// ========== AI MODEL PICKER (#329) ==========
// The provider's live list: OpenRouter's catalogue with what each model
// accepts, price per million tokens, context size and retirement date; other
// providers' own list (names only). The main model must support JSON output;
// the vision model must accept images. The recommended ones (freeBooks
// repository file) are marked, and preselected when nothing is chosen yet.
function modelLabel(m, rec, cur) {
  var bits = [m.id];
  if (m.priceIn != null) bits.push('$' + m.priceIn + ' / $' + (m.priceOut != null ? m.priceOut : '?') + ' per M tokens');
  if (m.context) bits.push(m.context >= 1000000 ? (Math.round(m.context / 100000) / 10) + 'M' : Math.round(m.context / 1000) + 'k');
  if (m.expires) bits.push('retires ' + String(m.expires).slice(0, 10));
  return (m.id === rec ? '★ ' : '') + (m.id === cur ? '✓ ' : '') + bits.join(' · ');
}
function modelOptions(models, need, rec, cur, q) {
  var ql = String(q || '').toLowerCase();
  var list = models.filter(function (m) { return m[need] !== false && (!ql || m.id.toLowerCase().indexOf(ql) >= 0 || String(m.name || '').toLowerCase().indexOf(ql) >= 0 || m.id === cur || m.id === rec); });
  list.sort(function (a, b) {
    var ra = (a.id === rec ? 0 : a.id === cur ? 1 : 2), rb = (b.id === rec ? 0 : b.id === cur ? 1 : 2);
    return ra - rb || a.id.localeCompare(b.id);
  });
  var sel = cur || rec || '';
  return list.map(function (m) { return '<option value="' + esc(m.id) + '"' + (m.id === sel ? ' selected' : '') + '>' + esc(modelLabel(m, rec, cur)) + '</option>'; }).join('');
}
function openModelPicker(btn) {
  if (btn) { btn.disabled = true; btn.textContent = fbT('Loading…'); }
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'ai.models.list', companyId: COMPANY }) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      var d = (res && res.data) || {};
      if (res && res.error) { FB.status.show(res.error || fbT('Could not load the models'), true); return; }
      if (d.source !== 'live' || !(d.models || []).length) {
        FB.status.show(fbT('Could not get this provider’s model list{error} — check the endpoint and key, or enter model names in the rows below', { error: d.error ? ' (' + d.error + ')' : '' }), true);
        return;
      }
      var rec = d.recommended || {}, cur = d.current || {};
      var note = (d.detailed ? '' : '<div class="pe-ro" style="margin:4px 0">' + esc(fbT('This provider doesn’t say which models read pictures or produce JSON — every model is listed.')) + '</div>')
        + '<div class="pe-ro" style="margin:4px 0">★ recommended for freeBooks (' + (d.recommendationsFrom === 'repository' ? 'from the freeBooks repository' : 'built-in list') + ') · ✓ chosen now</div>';
      var css = 'width:100%;font-family:inherit;font-size:0.8125rem';
      FB.modal.open({
        title: fbT('Choose AI models ({n} offered)', { n: (d.models || []).length }),
        body: '<div style="font-size:0.8125rem">'
          + '<input type="text" id="mp-filter" placeholder="' + esc(fbT('Filter by name…')) + '" autocomplete="off" style="' + css + ';padding:4px 6px;margin-bottom:8px">'
          + '<div style="font-weight:600;margin-top:4px">' + esc(fbT('Main model — reads statements and matches lines (needs JSON output)')) + '</div>'
          + '<select id="mp-model" size="7" style="' + css + '">' + modelOptions(d.models, 'json', rec.model, cur.model, '') + '</select>'
          + '<div style="font-weight:600;margin-top:10px">' + esc(fbT('Vision model — reads PDFs and photos (needs to accept images)')) + '</div>'
          + '<select id="mp-vision" size="7" style="' + css + '">' + modelOptions(d.models, 'vision', rec.vision, cur.vision, '') + '</select>'
          + note + '</div>',
        buttons: [
          { label: 'Save', primary: true, onClick: function (mapi) {
              var m = document.getElementById('mp-model').value, v = document.getElementById('mp-vision').value;
              var saves = [];
              if (m && m !== cur.model) saves.push({ key: 'llm_model', value: m });
              if (v && v !== cur.vision) saves.push({ key: 'llm_vision_model', value: v });
              mapi.close();
              (function next(i) {
                if (i >= saves.length) { FB.status.show(saves.length ? fbT('Models saved: {models}', { models: [m, v].filter(Boolean).join(', ') }) : fbT('No change'), false); loadAiSettings(); return; }
                fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'ai.attr.save', companyId: COMPANY, key: saves[i].key, value: saves[i].value }) })
                  .then(function () { next(i + 1); }).catch(function (e) { FB.status.show(e.message, true); });
              })(0);
            } },
          { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
        ],
        onCancel: function () {}
      });
      var f = document.getElementById('mp-filter');
      if (f) f.addEventListener('input', function () {
        var mv = document.getElementById('mp-model'), vv = document.getElementById('mp-vision');
        var keepM = mv.value, keepV = vv.value;
        mv.innerHTML = modelOptions(d.models, 'json', rec.model, cur.model, f.value); mv.value = keepM;
        vv.innerHTML = modelOptions(d.models, 'vision', rec.vision, cur.vision, f.value); vv.value = keepV;
      });
    })
    .catch(function (e) { FB.status.show(e.message, true); })
    .then(function () { if (btn) { btn.disabled = false; btn.textContent = fbT('Choose models…'); } });
}

// ========== ACCESS TAB — FB.list (moved from dissolved Admin, 2026-08-27) =====
var accessList = FB.list.create({
  keysId: 'settings-access',
  newHint: 'new user',
  active: function() { var p = document.getElementById('tab-access'); return !!(p && p.classList.contains('active')); },
  tbody: 'access-body',
  companyId: function() { return COMPANY; },
  hint: 'Email identifies the person: to change an email, remove the row and add a new one. Rows for all companies can\u2019t be changed here. T creates an API token for the person; A picks the agent account the AI agent works as; removing someone from every company revokes their tokens.',
  columns: [
    { field: 'email', type: 'text', width: 240, ro: 'saved', label: 'Email', required: true },
    { field: 'role', type: 'select', width: 190, label: 'Role', filterType: 'list',
      display: function(v, d) { var o = fbT({ owner: 'Owner', data_entry: 'Data Entry', agent: 'Agent', viewer: 'Viewer' }[v] || v);
        return esc(o) + (d.isGlobal ? ' <span class="pe-ro">· ' + esc(fbT('all companies')) + '</span>' : '')
          + (d.pipeline ? ' <span class="pe-ro">· ' + esc(fbT('runs the AI agent')) + '</span>' : ''); },
      options: [
        { value: 'owner', label: 'Owner' },
        { value: 'data_entry', label: 'Data Entry' },
        { value: 'agent', label: 'Agent' },
        { value: 'viewer', label: 'Viewer' }
      ] },
    // Sign-in (spec §9): only the exceptions — blank when the person signs in
    // normally, and for agents (they use API tokens).
    { field: 'signin', type: 'text', width: 150, ro: 'always', label: 'Sign-in', filterType: 'list',
      display: function(v) {
        if (v === 'none') return '<span class="badge badge-warning">' + esc(fbT('No password yet')) + '</span>';
        if (v === 'temporary') return '<span class="pe-ro">' + esc(fbT('Temporary password')) + '</span>';
        if (v === 'disabled') return '<span class="badge badge-danger">' + esc(fbT('Disabled')) + '</span>';
        return '';
      } },
    // API tokens (#347): how many live ones this person has; blank for none.
    { field: 'tokens', type: 'text', width: 90, ro: 'always', label: 'API tokens', filterType: null,
      display: function(v) { return v ? esc(fbTn('{n} token|{n} tokens', v)) : ''; } }
  ],
  rowVerbs: [
    { key: 'T', label: 'new API token', hint: 'Create an API token for this person',
      when: function(d) { return !d._isNew; },
      affordance: function() { return '<a class="chip" title="' + esc(fbT('New API token')) + '" aria-label="' + esc(fbT('New API token')) + '" data-act="verb:T">&#9741;</a>'; },
      run: function(api, d) { accessNewToken(d.email); } },
    // #349: an owner turns off two-step for someone who lost their phone.
    { key: 'S', label: 'turn off two-step sign-in', hint: 'Turn off two-step sign-in (lost phone)',
      when: function(d) { return !d._isNew && d.twoStep && d.email !== ACCESS_ME; },
      affordance: function() { return '<a class="chip chip-cancel" title="' + esc(fbT('Turn off two-step sign-in')) + '" aria-label="' + esc(fbT('Turn off two-step sign-in')) + '" data-act="verb:S">&#128241;</a>'; },
      run: function(api, d) {
        FB.modal.open({
          title: fbT('Turn off two-step sign-in for {email}?', { email: d.email }),
          body: fbT('For someone who lost their authenticator app. They’re signed out everywhere and sign in with their password alone until they set it up again.'),
          buttons: [
            { label: fbT('Turn off'), primary: true, onClick: function (m) {
              sysPost('users.two_step_off', { email: d.email }).then(function (r) {
                if (!r || r.ok === false) { m.error(String(sysErr(r))); return; }
                m.close(); FB.status.show(fbT('Two-step sign-in is off for {email}.', { email: d.email })); loadAccess();
              });
            } },
            { label: fbT('Cancel'), onClick: function (m) { m.close(); } }
          ]
        });
      } },
    // #347: which agent account the AI agent works as, chosen here.
    { key: 'A', label: 'run the AI agent as this account', hint: 'The AI agent works as this account',
      when: function(d) { return !d._isNew && d.role === 'agent' && !d.pipeline; },
      affordance: function() { return '<a class="chip" title="' + esc(fbT('Run the AI agent as this account')) + '" aria-label="' + esc(fbT('Run the AI agent as this account')) + '" data-act="verb:A">&#9881;</a>'; },
      run: function(api, d) {
        sysPost('ai.attr.save', { key: 'agent_pipeline_email', value: d.email }).then(function (r) {
          if (!r || r.ok === false) { FB.status.show(String(sysErr(r)), true); return; }
          FB.status.show(fbT('The AI agent now works as {email}.', { email: d.email }));
          loadAccess();
        });
      } },
    { key: 'P', label: 'set password', hint: 'Set a temporary password',
      when: function(d) { return !d._isNew && d.signin !== 'agent' && d.email !== ACCESS_ME; },   // yourself: Change password
      affordance: function() { return '<a class="chip" title="' + esc(fbT('Set a temporary password')) + '" aria-label="' + esc(fbT('Set a temporary password')) + '" data-act="verb:P">&#128273;</a>'; },
      run: function(api, d) { accessSetPassword(d.email); } },
    { key: 'D', label: 'disable', hint: 'Disable or re-enable sign-in',
      when: function(d) { return !d._isNew && d.email !== ACCESS_ME && (d.signin === 'yes' || d.signin === 'temporary' || d.signin === 'disabled'); },
      affordance: function(d) { return d.signin === 'disabled'
        ? '<a class="chip chip-ok" title="' + esc(fbT('Enable sign-in')) + '" aria-label="' + esc(fbT('Enable sign-in')) + '" data-act="verb:D">&#8634;</a>'
        : '<a class="chip chip-cancel" title="' + esc(fbT('Disable sign-in')) + '" aria-label="' + esc(fbT('Disable sign-in')) + '" data-act="verb:D">&#8856;</a>'; },
      run: function(api, d) { accessDisable(d.email, d.signin !== 'disabled'); } }
  ],
  blank: function() { return { email: '', role: 'viewer' }; },
  isBlank: function(b) { return !b.email; },
  same: function(b, s) { return b.email === s.email && b.role === s.role; },
  validate: function(d) {
    if (!d.email) return fbT('Email required.');
    d.email = d.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return fbT('Not a valid email address.');
    return null;
  },
  editable: function(d) { return !d.isGlobal; },
  deletable: function(d) { return !d.isGlobal; },
  firstField: function() { return 'email'; },
  track: 'access-grant',
  list: { action: 'permissions.list',
    map: function(r) {
      return { email: r.email, role: r.role, isGlobal: r.company_id === '*', signin: r.signin, twoStep: !!r.two_step, pipeline: !!r.pipeline, tokens: TOKEN_COUNT[r.email] || 0, _key: r.email };
    } },
  save: { action: 'permissions.upsert',
    body: function(d) { return { email: d.email, role: d.role }; },
    focusKey: function(d) { return d.email; } },
  del: { action: 'permissions.delete',
    body: function(d) { return { email: d.email }; },
    confirm: function(d) { return fbT('Revoke access for {email}?', { email: d.email }); } },
  onLoaded: function(rows) {
    var t = document.getElementById('access-table');
    if (!t) return;
    t.classList.toggle('no-signin', !rows.some(function (r) { return r.signin === 'none' || r.signin === 'temporary' || r.signin === 'disabled'; }));
    t.classList.toggle('no-tokens', !rows.some(function (r) { return r.tokens; }));
  },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-access');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('access'); else resetDirty('access');
  }
});

var ACCESS_ME = null;   // the signed-in person (no actions on your own row)
var TOKEN_COUNT = {};   // email → live API tokens (#347)
function loadAccess() {
  fetch('/api/me').then(function (r) { return r.json(); }).then(function (r) { ACCESS_ME = r && r.data && r.data.email; })
    .catch(function () {}).then(function () { return loadTokens(); }).then(function () { accessList.load(); });
}

// #347: a token is created from its person’s row (T) and named in a small dialog.
function accessNewToken(email) {
  FB.modal.open({
    title: fbT('New API token for {email}', { email: email }),
    body: '<label style="display:block;font-size:0.8125rem;color:var(--text-muted);margin-bottom:4px" for="fb-token-label">' + esc(fbT('What it’s for')) + ' ' + FB.util.reqStar() + '</label>'
      + '<input type="text" id="fb-token-label" placeholder="e.g. MCP on my laptop" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:4px;box-sizing:border-box;background:var(--surface);color:var(--text);font-family:inherit">',
    buttons: [
      { label: fbT('Create token'), primary: true, onClick: function (m) {
        var el = document.getElementById('fb-token-label');
        var label = el ? el.value.trim() : '';
        if (!label) { m.error(fbT('Say what it’s for.')); return; }
        sysPost('auth.token.create', { email: email, label: label }).then(function (r) {
          if (!r || r.ok === false) { m.error(String(sysErr(r))); return; }
          m.close();
          fbRevealToken(r.data.token);
          loadAccess();
        });
      } },
      { label: fbT('Cancel'), onClick: function (m) { m.close(); } }
    ]
  });
  setTimeout(function () { var el = document.getElementById('fb-token-label'); if (el) el.focus(); }, 0);
}

// Sign-in, phase 2: a temporary password (shown once) and disable / enable.
function accessSetPassword(email) {
  FB.modal.open({
    title: fbT('Set a temporary password for {email}?', { email: email }),
    body: fbT('They’re signed out everywhere and choose their own password the next time they sign in.'),
    buttons: [
      { label: fbT('Set password'), primary: true, onClick: function (m) {
        sysPost('users.set_password', { email: email }).then(function (r) {
          if (!r || r.ok === false) { m.error(String(sysErr(r))); return; }
          m.close();
          FB.modal.open({
            title: fbT('Temporary password for {email}', { email: email }),
            body: '<div style="font-size:0.8125rem;color:var(--text-muted);margin-bottom:8px">' + esc(fbT('Give it to them now — it isn’t shown again.')) + '</div>'
              + '<input type="text" readonly data-onclick="this.select()" value="' + esc(r.data.password) + '" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:4px;font-family:monospace">',
            buttons: [{ label: 'Done', primary: true, onClick: function (m2) { m2.close(); } }]
          });
          loadAccess();
        });
      } },
      { label: fbT('Cancel'), onClick: function (m) { m.close(); } }
    ]
  });
}
function accessDisable(email, disable) {
  sysPost('users.disable', { email: email, disabled: disable }).then(function (r) {
    if (!r || r.ok === false) { FB.status.show(String(sysErr(r)), true); return; }
    FB.status.show(disable ? email + ' can no longer sign in (signed out everywhere).' : email + ' can sign in again.');
    loadAccess();
  });
}

// ========== API TOKENS — access-tab-api-tokens-spec.md =========
// The token value (tokens.js: auth.token.create) is shown ONCE at creation —
// only its sha256 hash is ever stored. FB.modal already gives us a
// never-auto-dismiss, explicit-button-close surface (K2, keyboard-ux-spec §7),
// so the reveal panel is built on that rather than a bespoke overlay.
function fbRevealToken(token) {
  if (!(window.FB && FB.modal)) return;
  FB.modal.open({
    title: 'API token created',
    body: '<div style="font-size:0.8125rem;color:var(--text-muted);margin-bottom:8px">'
        + esc(fbT('Copy this token now — it will not be shown again. Only its hash is stored on the server.')) + '</div>'
        + '<input type="text" id="fb-token-reveal-val" readonly data-onclick="this.select()" value="' + esc(token || '') + '" '
        + 'style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:4px;'
        + 'font-family:monospace;font-size:0.8125rem;box-sizing:border-box;background:var(--bg);color:var(--text)">',
    buttons: [
      { label: 'Copy', onClick: function () {
          var el = document.getElementById('fb-token-reveal-val');
          if (!el) return;
          el.select();
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(el.value).catch(function () {});
          }
        } },
      { label: 'I’ve saved this', primary: true, onClick: function (api) { api.close(); } }
    ]
  });
}

// Create-or-revoke only — tokens.js has no update action, so there is no
// in-place edit (editable: false). Revoking is permanent; an already-revoked
// row isn't offered for delete again (deletable gated on !revoked_at).
var tokensList = FB.list.create({
  keysId: 'settings-access-tokens',
  canAdd: false,
  active: function() { var p = document.getElementById('tab-access'); return !!(p && p.classList.contains('active')); },
  tbody: 'access-tokens-body',
  companyId: function() { return COMPANY; },
  hint: 'Tokens let agents and remote programs call the API as their person. Create one with T on the person’s row above; it’s shown once, when created. Revoking is permanent.',
  columns: [
    { field: 'email', type: 'text', width: 220, ro: 'always', label: 'Email' },
    { field: 'label', type: 'text', width: 180, ro: 'always', label: 'Label' },
    { field: 'created_at', type: 'text', width: 140, ro: 'always', label: 'Created', filterType: 'date',
      display: function(v) { return v ? '<span title="' + esc(String(v).slice(0, 10)) + '">' + esc(FB.util.fmtDate(v)) + '</span>' : ''; } },
    { field: 'status', type: 'text', width: 100, ro: 'always', filterType: 'list', label: 'Status',
      display: function(v, d) { return d.revoked_at
        ? '<span class="pe-ro">' + esc(fbT('Revoked {date}', { date: FB.util.fmtDate(d.revoked_at) })) + '</span>'
        : ''; } }
  ],
  blank: function() { return { label: '', email: '' }; },
  isBlank: function(b) { return !b.label && !b.email; },
  same: function() { return true; },
  validate: function(d) {
    if (!d.label) return fbT('Label required.');
    if (!d.email) return fbT('Email required.');
    d.email = d.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return fbT('Not a valid email address.');
    return null;
  },
  editable: function() { return false; },
  deletable: function(d) { return !d.revoked_at; },
  firstField: function() { return 'label'; },
  track: 'api-token',
  list: { fetch: function() {
      return sysPost('auth.token.list').then(function (r) {
        if (!r || r.ok === false) return r;
        var all = r.data || [], live = all.filter(function (t) { return !t.revoked_at; });
        TOKEN_COUNT = {};
        live.forEach(function (t) { TOKEN_COUNT[t.email] = (TOKEN_COUNT[t.email] || 0) + 1; });
        var nRevoked = all.length - live.length;
        var shown = (tokensShowRevoked ? all : live).slice().sort(function (a, b) {
          return a.email < b.email ? -1 : a.email > b.email ? 1 : String(b.created_at) < String(a.created_at) ? -1 : 1; });
        var wrap = document.getElementById('access-tokens-wrap');
        if (wrap) wrap.style.display = shown.length ? '' : 'none';
        var tt = document.getElementById('access-tokens-table');
        if (tt) tt.classList.toggle('no-status', !shown.some(function (t) { return t.revoked_at; }));
        var link = document.getElementById('access-tokens-revoked');
        if (link) { link.style.display = nRevoked ? '' : 'none';
          link.textContent = tokensShowRevoked ? fbT('Hide revoked tokens') : fbT('Show revoked tokens ({n})', { n: nRevoked }); }
        return { ok: true, data: shown };
      });
    },
    map: function(r) {
      return { label: r.label, email: r.email, created_at: r.created_at, revoked_at: r.revoked_at, _key: r.token_id };
    } },
  save: { action: 'auth.token.create',
    body: function(d) { return { label: d.label, email: d.email }; },
    focusKey: function(d, res) { return res.tokenId; },
    // The create response carries the raw token, shown once (fbRevealToken).
    onSaved: function(d, res) {
      if (res && res.token) fbRevealToken(res.token);
      return fbT('Token created — copy it now, it won’t be shown again.');
    } },
  del: { action: 'auth.token.revoke',
    body: function(d) { return { tokenId: d._key }; },
    confirm: function(d) { return fbT('Revoke token “{label}” ({email})? This cannot be undone.', { label: d.label, email: d.email }); } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-access');
    if (dirty) markDirty('access'); else resetDirty('access');
  }
});

var tokensShowRevoked = false;
function toggleRevokedTokens() { tokensShowRevoked = !tokensShowRevoked; loadTokens(); }
function loadTokens() { return tokensList.load(); }

// ========== SECURITY LOG (#341) — read-only ==========
var secLogList = FB.list.create({
  keysId: 'settings-security-log',
  canAdd: false,
  active: function() { var d = document.getElementById('sec-log'); return !!(d && d.open); },
  tbody: 'sec-log-body',
  companyId: function() { return COMPANY; },
  hint: 'Sign-ins (and failed ones), passwords, two-step, API tokens, access and AI connection changes, newest first, with the address and browser they came from.',
  columns: [
    { field: 'at', type: 'text', width: 150, ro: 'always', label: 'When', filterType: 'date',
      // Stored in UTC; shown in this computer’s time.
      display: function(v) {
        if (!v) return '';
        var t = new Date(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'));
        if (isNaN(t)) return esc(String(v));
        var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
        var local = t.getFullYear() + '-' + p2(t.getMonth() + 1) + '-' + p2(t.getDate());
        return '<span title="' + esc(t.toString()) + '">' + esc(FB.util.fmtDate(local)) + ' ' + p2(t.getHours()) + ':' + p2(t.getMinutes()) + '</span>';
      } },
    { field: 'what', type: 'text', width: 170, ro: 'always', label: 'What', filterType: 'list',
      display: function(v, d) { var bad = /fail|wrong|slowed/i.test(v); return bad ? '<span class="badge badge-warning">' + esc(v) + '</span>' : esc(v); } },
    { field: 'about', type: 'text', width: 180, ro: 'always', label: 'Person', filterType: 'list' },
    { field: 'by', type: 'text', width: 160, ro: 'always', label: 'By', filterType: 'list',
      display: function(v, d) { return v && v !== d.about ? esc(v) : ''; } },
    { field: 'ip', type: 'text', width: 110, ro: 'always', label: 'Address',
      display: function(v, d) { return '<span title="' + esc(d.ua || '') + '">' + esc(v || '') + '</span>'; } },
    { field: 'detail', type: 'text', width: 220, ro: 'always', label: 'Detail' }
  ],
  editable: function() { return false; },
  deletable: function() { return false; },
  same: function() { return true; },
  validate: function() { return null; },
  firstField: function() { return 'what'; },
  track: 'security-event',
  list: { action: 'users.security_log',
    map: function(r, i) { return { at: r.at, what: r.what, about: r.about || '', by: r.by || '', ip: r.ip, ua: r.ua, detail: r.detail, _key: String(r.at) + ':' + r.event + ':' + (r.about || '') + ':' + Math.random() }; } }
});
(function () {
  var d = document.getElementById('sec-log');
  if (!d) return;
  // Shown to owners of every company only (the action says no to the rest).
  sysPost('users.security_log', { limit: 1 }).then(function (r) { if (r && r.ok !== false) d.style.display = ''; });
  d.addEventListener('toggle', function () { if (d.open) secLogList.load(); });
})();


// ========== PREFERENCES ==========
// The same attribute grid as the other tabs (Enter edits, w writes). Date
// style is yours, in this browser (FB.date, no server); the Getting started
// list is this company's (onboarding.set).
var PREF_NAMES = { iso: fbT('ISO, year first'), dmy: fbT('Day first'), mdy: fbT('Month first') };
// #333: languages offered (English + every pack in locales/), and this browser's choice.
var FB_LANGS = ${J(require('../i18n').languages())};
function langStored() { var m = /(?:^|;\\s*)fb_lang=([a-zA-Z-]+)/.exec(document.cookie || ''); return m ? m[1] : ''; }
function langName(code) { var l = FB_LANGS.filter(function (x) { return x.code === code; })[0]; return l ? l.name : code; }
function prefRows() {
  var browser = FB.date.browserStyle();
  var stored = FB.date.stored();
  var ex = '2026-12-07';
  var opts = [{ value: '', label: fbT('Same as browser ({language})', { language: PREF_NAMES[browser] }) }].concat(FB.date.styles.map(function (k) {
    return { value: k, label: PREF_NAMES[k] + ' · ' + FB.util.fmtDate(ex, k) };
  }));
  var t = FB.util.today();
  var ls = langStored();
  var rows = [{ key: 'language', label: fbT('Language'), type: 'Choice', value: ls,
    display: ls ? langName(ls) : fbT('Same as browser ({language})', { language: langName(window.FB_LANG || 'en') }),
    hint: fbT('For you in this browser, for every company. Account names, VAT codes and report titles follow the company’s country.'),
    editor: { type: 'select', options: [{ value: '', label: fbT('Same as browser') }].concat(FB_LANGS.map(function (l) { return { value: l.code, label: l.name }; })) } },
    { key: 'date_style', label: fbT('Date style'), type: 'Choice', value: stored,
    display: fbT('{style} · {date}, in lists {short}', { style: stored ? PREF_NAMES[stored] : fbT('Same as browser'), date: FB.util.fmtDate(t), short: FB.util.fmtDateShort(t) }),
    hint: 'For you in this browser, for every company. Exports and stored data always use ISO dates (2026-12-07).',
    editor: { type: 'select', options: opts } }];
  return sysPost('onboarding.status').then(function (r) {
    if (r && r.ok !== false) {
      var g = r.data, allDone = g.remaining === 0;
      rows.push({ key: 'getting_started', label: fbT('Getting started list'), type: 'Boolean', value: !!g.show, readonly: allDone,
        display: allDone ? fbT('All steps done') : fbT('{state} · {done} of {total} steps done', { state: g.show ? fbT('Shown on the Inbox') : fbT('Hidden'), done: g.doneCount, total: g.steps.length }),
        hint: 'For this company: the checklist at the top of the Inbox.',
        editor: { type: 'checkbox' } });
    }
    return { ok: true, data: rows };
  });
}
var prefsList = FB.list.create({
  keysId: 'settings-preferences',
  active: function() { var p = document.getElementById('tab-preferences'); return !!(p && p.classList.contains('active')); },
  tbody: 'prefs-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  columns: attrColumns(),
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'pref-attr',
  list: { fetch: prefRows, map: attrMap },
  save: {
    run: function(d) {
      if (d._key === 'language') {
        // A cookie, so the server renders pages in it too; then reload.
        document.cookie = 'fb_lang=' + (d.value || '') + '; Path=/; SameSite=Strict; Max-Age=' + (d.value ? 31536000 : 0);
        setTimeout(function () { location.reload(); }, 300);
        return { ok: true, data: {} };
      }
      if (d._key === 'date_style') {
        FB.date.setStyle(d.value || '');
        if (tabLoaded.access) tokensList.load();
        return { ok: true, data: {} };
      }
      return sysPost('onboarding.set', { hidden: !(d.value === true || d.value === 'true') });
    },
    onSaved: function(d) {
      if (d._key === 'language') return fbT('Language saved.');
      if (d._key === 'date_style') return fbT('Date style saved: dates now show as {date}.', { date: FB.util.fmtDate(FB.util.today()) });
      return (d.value === true || d.value === 'true') ? fbT('The Getting started list shows on the Inbox.') : fbT('The Getting started list is hidden.');
    },
    focusKey: function(d) { return d._key; } }
});
var prefs = { load: function () { prefsList.load(); } };

// ========== HANDLE ?tab= URL PARAM ==========
(function() {
  var params = new URLSearchParams(window.location.search);
  var tab = params.get('tab');
  // Load the Company attribute grid EAGERLY: relevance flags are derived from
  // its rows and needed by Extensions too.
  tabLoaded['company'] = true;
  if (!document.getElementById('tab-' + tab)) tab = 'company';   // an unknown ?tab= opens the first
  if (tab !== 'company') loadCompanyAttrs();   // showTab loads the one it opens
  showTab(tab);
})();
</script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleSettingsPage };
