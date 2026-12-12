'use strict';
const { makeQuery, commonStyle, navBar, layoutEnd } = require('./common');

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
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Settings - freeBooks</title>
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
  .sys-table td.sys-label { font-weight:600; }
  .sys-table td.sys-act { text-align:right; white-space:nowrap; }
  .sys-table .num { text-align:right; }
  .sys-table a.btn-sm { display:inline-flex; align-items:center; box-sizing:border-box; text-decoration:none; vertical-align:middle; }
  .sys-note { margin-top:3px; font-size:0.75rem; color:var(--text-muted); }
  .sys-table select.sys-input, .sys-table input.sys-input { width:auto; max-width:100%; }
  .sys-table input#sys-dir { width:100%; }
  .sys-input { padding:3px 8px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; font-family:inherit; background:var(--surface); color:var(--text); }
  .sys-head { display:flex; align-items:center; justify-content:space-between; margin:28px 0 10px; }
  .sys-head h3 { margin:0; font-size:0.8125rem; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); }
</style>
</head>
<body>${navBar(company, 'settings')}
<div class="page">
  <div class="header">
    <h1>⚙ Settings</h1>
  </div>

  <div class="tabs">
    <div class="tab active" onclick="showTab('company')">Company<span id="tab-dot-company" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" onclick="showTab('access')">Access<span id="tab-dot-access" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" onclick="showTab('extensions')">Extensions<span id="tab-dot-extensions" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" onclick="showTab('preferences')">Preferences</div>
    <div class="tab" onclick="showTab('system')">System<span id="tab-dot-system" style="display:none;color:var(--warning)"> ●</span></div>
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
      <thead><tr><th>Attribute</th><th>Value</th><th>Type</th><th></th></tr></thead>
      <tbody id="company-attrs-body"></tbody>
    </table>

    <!-- DANGER ZONE — settings-ux-spec §7 item 1 rev 2026-07-27 final.
         Deletes the CURRENT company via company.delete. Server guards:
         last-company refusal + posted-books (journal entries) refusal. On
         success the client redirects to the first surviving company. -->
    <div id="company-danger-zone" class="company-danger-zone"
         style="margin-top:28px;padding:14px 18px;border:1px solid var(--danger-border);border-radius:6px;background:var(--danger-bg)">
      <div style="font-weight:700;color:var(--danger);font-size:0.8125rem;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">Danger Zone</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
        <div style="font-size:0.8125rem;color:var(--text)">Delete this company and all of its books. This is permanent and cannot be undone.</div>
        <button type="button" class="btn-sm danger" id="cr-delete-btn" onclick="companyDanger.confirmDelete()">Delete this company</button>
      </div>
    </div>
  </div>

  <!-- ACCESS TAB — moved from dissolved Admin page (2026-08-27 IA restructure 2).
       Same register (permissions.list/upsert/delete), same columns
       (Email, Role, Global-scope badge). -->
  <div id="tab-access" class="tab-panel">
    <table class="edit-table" id="access-table">
      <thead><tr><th>Email</th><th>Role</th><th>Scope</th><th></th></tr></thead>
      <tbody id="access-body"></tbody>
    </table>

    <!-- API TOKENS — access-tab-api-tokens-spec.md. Separate register: a token
         is a different one-to-many relationship off an email than a permission
         grant (zero, one, or several tokens per email, independent of role). -->
    <h3 style="margin:28px 0 10px;font-size:0.8125rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted)">API Tokens</h3>
    <table class="edit-table" id="access-tokens-table">
      <thead><tr><th>Label</th><th>Email</th><th>Created</th><th>Status</th><th></th></tr></thead>
      <tbody id="access-tokens-body"></tbody>
    </table>
  </div>

  <!-- EXTENSIONS TAB — renamed from AI (2026-08-27 IA restructure 2).
       Absorbs FX Provider, FX API Key, Bill Extraction Tolerance from the
       dissolved Posting Rules tab, plus the existing agent/LLM/Vision config
       rows and the "Test connection" action. Two action families back this tab:
       posting_rules.attr.* (inherited fields) and ai.attr.* (original AI fields). -->
  <div id="tab-extensions" class="tab-panel">
    <!-- Extensions posting-rules rows (Multi-Currency, FX Provider, FX API Key,
         Bill Extraction Tolerance) — same FB.list as the old Posting Rules tab,
         minus the deleted VAT tolerance fields. -->
    <table class="edit-table" id="ext-postrules-table">
      <thead><tr><th>Attribute</th><th>Value</th><th>Type</th><th></th></tr></thead>
      <tbody id="ext-postrules-body"></tbody>
    </table>
    <!-- Extensions AI rows (agent/LLM/Vision config + Test connection) -->
    <table class="edit-table" id="ext-ai-table" style="margin-top:24px">
      <thead><tr><th>Attribute</th><th>Value</th><th>Type</th><th></th></tr></thead>
      <tbody id="ext-ai-body"></tbody>
    </table>
  </div>

  <!-- PREFERENCES TAB (2026-12-07) — yours, in this browser, for every
       company (like the theme and density buttons). Date style: docs/UI.md —
       Dates; unset follows the browser's own date order. -->
  <div id="tab-preferences" class="tab-panel">
    <table class="edit-table" id="prefs-table">
      <thead><tr><th>Preference</th><th>Value</th><th>Shows as</th></tr></thead>
      <tbody>
        <tr>
          <td>Date style</td>
          <td><select id="pref-date-style" onchange="prefs.setDateStyle(this.value)"></select></td>
          <td id="pref-date-example" style="white-space:nowrap"></td>
        </tr>
        <tr>
          <td>Getting started list</td>
          <td><label style="display:inline-flex;align-items:center;gap:6px"><input type="checkbox" id="pref-gs" onchange="prefs.setGettingStarted(this.checked)"> Show on the Inbox</label></td>
          <td id="pref-gs-note" class="pe-ro"></td>
        </tr>
      </tbody>
    </table>
    <p style="margin-top:10px;font-size:0.8125rem;color:var(--text-muted)">Date style applies to you in this browser, for every company; exports and stored data always use ISO dates (2026-12-07). The Getting started list is for this company.</p>
  </div>

  <!-- SYSTEM TAB (#331, 2026-12-11) — the whole install, not this company:
       version and updates, database backups, where the files are. -->
  <div id="tab-system" class="tab-panel">
    <table class="edit-table sys-table" id="sys-table">
      <thead><tr><th style="width:170px">Setting</th><th>Value</th><th style="width:180px"></th></tr></thead>
      <tbody id="sys-body"><tr><td colspan="3">Loading…</td></tr></tbody>
    </table>
    <div id="sys-notes" style="margin-top:12px"></div>
    <div class="sys-head">
      <h3>Backups</h3>
      <button type="button" class="btn-sm" data-sys="backup">Back up now</button>
    </div>
    <table class="edit-table sys-table" id="sys-backups-table">
      <thead><tr><th>Taken</th><th class="num" style="width:110px">Size</th><th class="num" style="width:110px">Documents</th><th style="width:200px"></th></tr></thead>
      <tbody id="sys-backups-body"></tbody>
    </table>
  </div>

</div>

<script>
var COMPANY = '${company}';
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
    // Modal doctrine (docs/archive/settings-ux-spec.md §4): dirty rows in ANY FB.list
    // tab route through the Save/Discard/Stay modal. Buffers are page-global,
    // so the guard fires when leaving ANY tab.
    if (window.FB && FB.list && FB.list.anyDirty()) {
      FB.list.guard(function(){ showTab(t); });
      return;
    }
    if (dirtyTabs.has(curTab)) {
      FB.modal.open({
        title: 'Discard unsaved changes?',
        buttons: [
          { label: 'Keep editing', onClick: function (api) { api.close(); } },
          { label: 'Discard', danger: true, onClick: function (api) { api.close(); resetDirty(curTab); showTabFinish(t); } }
        ]
      });
      return;
    }
  }
  showTabFinish(t);
}
function showTabFinish(t) {
  var tabs = ['company','access','extensions','preferences','system'];
  document.querySelectorAll('.tab').forEach(function(el,i){ el.classList.toggle('active', tabs[i]===t); });
  document.querySelectorAll('.tab-panel').forEach(function(el){ el.classList.remove('active'); });
  document.getElementById('tab-'+t).classList.add('active');
  if (!tabLoaded[t]) {
    tabLoaded[t] = true;
    if (t === 'company')  { loadCompanyAttrs(); }
    if (t === 'access')   { loadAccess(); loadTokens(); }
    if (t === 'extensions') { loadExtPostRules(); loadAiSettings(); }
    if (t === 'preferences') { prefs.load(); }
  }
  if (t === 'system') { loadSystem(); }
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
function sysErr(r) { return (r && r.error && (r.error.message || r.error)) || 'unknown error'; }
var SYS = null;
var SYS_EDIT_DIR = false;
var SYS_OPEN = {};   // which explanations are folded open
function loadSystem() {
  sysPost('system.status').then(function (r) {
    if (!r || r.ok === false) { document.getElementById('sys-body').innerHTML = '<tr><td>Could not load: ' + sysEsc(r && r.error && (r.error.message || r.error)) + '</td></tr>'; return; }
    SYS = r.data; renderSystem();
  });
}
function renderSystem() {
  var d = SYS, u = d.update || {}, b = d.backups || {};
  var row = function (label, value, action) {
    return '<tr><td class="sys-label">' + label + '</td><td>' + value + '</td><td class="sys-act">' + (action || '') + '</td></tr>';
  };
  var btn = function (what, label) { return '<button type="button" class="btn-sm" data-sys="' + what + '">' + label + '</button>'; };
  // Explanations fold open under the label (▸/▾, as on the Inbox's Getting
  // started list); only exceptions (a failure, same disk) show without asking.
  var fold = function (id, label, text) {
    if (!text) return '<span class="fb-fold"></span>' + label;
    var open = !!SYS_OPEN[id];
    return '<a class="gs-toggle" data-sys-fold="' + id + '"><span class="fb-fold">' + (open ? '&#9662;' : '&#9656;') + '</span><span class="gs-title">' + label + '</span></a>';
  };
  var more = function (id, text) { return (text && SYS_OPEN[id]) ? '<div class="sys-note">' + text + '</div>' : ''; };
  var envText = 'Set by the server’s environment, so it can’t be changed here.';

  var ver;
  if (!u.enabled) ver = sysEsc(d.version) + ' <span class="pe-ro">· update check is off</span>';
  else if (u.available) ver = sysEsc(d.version) + ' &nbsp;<span class="badge badge-warning">' + sysEsc(u.latest) + ' is available</span>'
    + (u.url ? ' <a href="' + sysEsc(u.url) + '" target="_blank" rel="noopener">What changed &rarr;</a>' : '');
  else if (u.error) ver = sysEsc(d.version) + ' <span class="pe-ro">· couldn’t check for updates (' + sysEsc(u.error) + ')</span>';
  else if (u.checkedAt) ver = sysEsc(d.version) + ' <span class="pe-ro">· up to date (checked ' + sysEsc(sysWhen(u.checkedAt)) + ')</span>';
  else ver = sysEsc(d.version) + ' <span class="pe-ro">· not checked yet</span>';
  var h = row(fold('ver', 'Version', ''), ver, u.enabled ? btn('check', 'Check now') : '');
  if (u.available) h += row(fold('how', 'How to update', ''), 'Docker: <code>docker pull ghcr.io/lars010101/freebooks:latest</code>, then re-create the container with the same volume. '
    + 'Installed with the install script: run it again. From source: <code>git pull</code>, <code>npm install --prefix api</code>, restart. The database is backed up before it is upgraded.');

  var freqOpts = [['daily', 'Every day'], ['weekly', 'Every week'], ['off', 'Off']].map(function (o) {
    return '<option value="' + o[0] + '"' + (b.frequency === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
  }).join('');
  h += row(fold('freq', 'Back up', b.frequencyFromEnv && envText), '<select id="sys-freq" class="sys-input"' + (b.frequencyFromEnv ? ' disabled' : '') + '>' + freqOpts + '</select>' + more('freq', b.frequencyFromEnv && envText)
    + (b.lastError ? '<div class="sys-note" style="color:var(--danger)">The last backup failed: ' + sysEsc(b.lastError) + '</div>' : ''));
  h += row(fold('keep', 'Keep', b.keepFromEnv && envText), '<input id="sys-keep" class="sys-input" type="number" min="1" max="365" step="1" style="width:5.5em" value="' + sysEsc(b.keep) + '"' + (b.keepFromEnv ? ' disabled' : '') + '> newest backups' + more('keep', b.keepFromEnv && envText));
  var folderText = SYS_EDIT_DIR || b.dirFromEnv ? (b.dirFromEnv ? envText : '')
    : 'Backups on the same disk as your books don’t survive a disk failure. Choose a folder on an external drive, a NAS, or one your Dropbox, iCloud or OneDrive keeps in sync — or download a backup now and then. Backups already made stay where they are when you change it.';
  var folder = SYS_EDIT_DIR
    ? '<input id="sys-dir" class="sys-input" type="text" style="width:100%" value="' + sysEsc(b.dir) + '" placeholder="' + sysEsc(b.defaultDir) + '">'
    : '<code>' + sysEsc(b.dir) + '</code>' + (b.sameDisk ? ' <span class="badge badge-warning">same disk as your books</span>' : '');
  h += row(fold('folder', 'Folder', folderText), folder + more('folder', folderText),
    b.dirFromEnv ? '' : SYS_EDIT_DIR ? btn('dir-save', 'Save') + ' ' + btn('dir-cancel', 'Cancel') : btn('dir-edit', 'Change…'));
  var docs = b.documents || { count: 0, size: 0 };
  var docsText = 'Documents (attachments) are files, not part of the database. Each backup copies the new ones from <code>' + sysEsc(d.attachmentsRoot || '') + '</code>; a restore puts back any that are missing.';
  h += row(fold('docs', 'Documents', docsText), (docs.count ? sysEsc(docs.count) + ' files, ' + sysEsc(sysSize(docs.size)) : 'None copied yet') + more('docs', docsText));
  document.getElementById('sys-body').innerHTML = h;

  var list = (b.recent || []).map(function (x) {
    return '<tr><td>' + sysEsc(sysWhen(x.at)) + '</td><td class="num">' + sysEsc(sysSize(x.size)) + '</td>'
      + '<td class="num">' + (x.documents == null ? '<span class="pe-ro">—</span>' : sysEsc(x.documents)) + '</td>'
      + '<td class="sys-act"><a class="btn-sm" href="/api/system/backups/' + encodeURIComponent(x.name) + '/download" download>Download</a> '
      + '<button type="button" class="btn-sm" data-sys="restore" data-name="' + sysEsc(x.name) + '" data-at="' + sysEsc(sysWhen(x.at)) + '">Restore…</button></td></tr>';
  }).join('');
  document.getElementById('sys-backups-body').innerHTML = list || '<tr><td colspan="4" class="pe-ro">No backups yet.</td></tr>';

  var notes = document.getElementById('sys-notes');
  notes.innerHTML = (u.available && u.notes) ? '<details><summary>What’s new in ' + sysEsc(u.latest) + '</summary><pre style="white-space:pre-wrap;font-size:0.8125rem">' + sysEsc(u.notes) + '</pre></details>' : '';
}
document.addEventListener('click', function (e) {
  var f = e.target.closest('[data-sys-fold]');
  if (f) { var id = f.getAttribute('data-sys-fold'); SYS_OPEN[id] = !SYS_OPEN[id]; renderSystem(); return; }
  var btn = e.target.closest('[data-sys]');
  if (!btn) return;
  var what = btn.getAttribute('data-sys');
  btn.disabled = true;
  if (what === 'backup') {
    FB.status.show('Backing up…');
    sysPost('system.backup_now').then(function (r) {
      btn.disabled = false;
      if (!r || r.ok === false) { FB.status.show('Backup failed: ' + ((r && r.error && (r.error.message || r.error)) || 'unknown error'), true); return; }
      FB.status.show('Backed up to ' + r.data.backup.path);
      SYS.backups = r.data.backups; renderSystem();
    });
  } else if (what === 'dir-edit' || what === 'dir-cancel') {
    SYS_EDIT_DIR = what === 'dir-edit'; renderSystem();
    var inp = document.getElementById('sys-dir'); if (inp) inp.focus();
  } else if (what === 'dir-save') {
    sysPost('system.backup_settings', { dir: document.getElementById('sys-dir').value }).then(function (r) {
      btn.disabled = false;
      if (!r || r.ok === false) { FB.status.show('Not saved: ' + sysErr(r), true); return; }
      SYS_EDIT_DIR = false; SYS.backups = r.data.backups; renderSystem();
      FB.status.show('Backups now go to ' + r.data.backups.dir + ' (a first backup is there now).');
    });
  } else if (what === 'restore') {
    btn.disabled = false;
    sysRestore(btn.getAttribute('data-name'), btn.getAttribute('data-at'));
  } else {
    sysPost('system.update_check').then(function (r) {
      btn.disabled = false;
      if (!r || r.ok === false) { FB.status.show('Check failed', true); return; }
      SYS.update = r.data.update; renderSystem();
    });
  }
});

function sysSaveSchedule() {
  var f = document.getElementById('sys-freq'), k = document.getElementById('sys-keep');
  var extra = {};
  if (f && !f.disabled) extra.frequency = f.value;
  if (k && !k.disabled) extra.keep = Number(k.value);
  sysPost('system.backup_settings', extra).then(function (r) {
    if (!r || r.ok === false) { FB.status.show('Not saved: ' + sysErr(r), true); renderSystem(); return; }
    SYS.backups = r.data.backups; renderSystem(); FB.status.show('Backup schedule saved');
  });
}
document.addEventListener('change', function (e) {
  if (e.target && (e.target.id === 'sys-freq' || e.target.id === 'sys-keep')) sysSaveSchedule();
});
function sysRestore(name, at) {
  FB.modal.open({
    title: 'Restore the backup from ' + at + '?',
    body: 'Every company’s books go back to how they were then. Everything entered since is replaced — for all companies, not just this one.'
      + '<br><br>The current state is backed up first, so you can restore it again from this list. Documents the restored books refer to are put back if they are missing; other documents are left as they are.',
    typeConfirm: { match: 'restore', label: 'Type restore to confirm' },
    buttons: [
      { label: 'Restore', danger: true, requiresConfirm: true, onClick: function (api) {
        var b0 = api.btn(0), b1 = api.btn(1);
        if (b0) { b0.disabled = true; b0.textContent = 'Restoring…'; }
        if (b1) b1.disabled = true;
        sysPost('system.restore', { name: name, confirm: name }).then(function (r) {
          if (!r || r.ok === false) { api.error(String(sysErr(r))); if (b0) { b0.disabled = false; b0.textContent = 'Restore'; } if (b1) b1.disabled = false; return; }
          api.close();
          FB.status.show('Restored the backup from ' + at + '. Reloading…');
          setTimeout(function () { location.reload(); }, 800);
        });
      } },
      { label: 'Cancel', onClick: function (api) { api.close(); } }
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
// company.attr.save — validation is server-authoritative (Magnus: these are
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
        if (!d._dirty) return esc(d.display != null ? String(d.display) : '');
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
    map: function(r) { return { label: r.label, value: r.value, display: r.display, hint: r.hint || '', type_label: r.type, editor: r.editor, readonly: !!r.readonly, _key: r.key }; } },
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
    if (!current.id) { showMsg('msg-company', 'No company loaded', true); return; }
    var name = current.name || current.id;
    FB.modal.open({
      title: 'Delete "' + name + '"?',
      body: 'This will permanently delete the company and all of its books (accounts, periods, journals, bills, settings, …). <strong>This cannot be undone.</strong>',
      typeConfirm: { match: name, label: 'Type the company name (' + name + ') to confirm' },
      buttons: [
        { label: 'Delete company', danger: true, requiresConfirm: true, onClick: function (api) { doDelete(api); } },
        { label: 'Cancel', onClick: function (api) { api.close(); } }
      ]
    });
  }

  function doDelete(api) {
    var confirmBtn = api.btn(0);
    var cancelBtn = api.btn(1);
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Deleting…'; }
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
          var errText = (res.error && res.error.message) || res.error || (d.error && d.error.message) || d.error;
          api.error(String(errText));
          if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Delete company'; }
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
        if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Delete company'; }
        if (cancelBtn) { cancelBtn.disabled = false; }
      });
  }

  return { setCompany: setCompany, confirmDelete: confirmDelete };
})();

// ========== UNSAVED CHANGES PROTECTION ==========
window.onbeforeunload = function(e) {
  if (dirtyTabs.size > 0) {
    var msg = 'You have unsaved changes.';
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
  keysId: 'settings-extensions-postrules',
  active: function() { var p = document.getElementById('tab-extensions'); return !!(p && p.classList.contains('active')); },
  tbody: 'ext-postrules-body',
  companyId: function() { return COMPANY; },
  canAdd: false,
  hint: 'Rules used when posting: currency conversion, FX rate provider and VAT tolerance. Only the value changes; the server checks it when you save. Leaving the FX API key blank keeps the stored key.',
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
    { field: 'type_label', type: 'text', width: 70, ro: 'always', label: 'Type', filterType: null,
      display: function(v) { return '<span class="pe-ro">' + esc(v) + '</span>'; } }
  ],
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'postrules-attr',
  list: { action: 'posting_rules.attr.list',
    map: function(r) { return { label: r.label, value: r.value, display: r.display, hint: r.hint || '', type_label: r.type, editor: r.editor, readonly: !!r.readonly, _key: r.key }; } },
  save: { action: 'posting_rules.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
    focusKey: function(d) { return d._key; },
    // Show "Downloading FX rates..." in the status bar before the save
    // round-trip when this edit triggers a blocking FX scan server-side.
    onSaveStart: function(d) {
      var triggers = (d._key === 'multi_currency' && (d.value === true || d.value === 'true')) ||
                     (d._key === 'fx_provider' && d.value !== 'manual');
      if (triggers && window.FB && FB.status) FB.status.show('Downloading FX rates...', false);
    },
    // The save response carries fxScanResult when a scan ran.
    onSaved: function(d, res) {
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
    var dot = document.getElementById('tab-dot-extensions');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('extensions'); else resetDirty('extensions');
  }
});

function loadExtPostRules(focusKey) { return postRulesAttrs.load(focusKey); }

// ========== EXTENSIONS — AI ROWS (FB.list, settings-ai-flattened-spec.md) =====
// 2026-08-27 IA restructure 2: AI tab renamed Extensions. Same grid, new tbody.
// Flattened from grouped sections into a single Attribute/Value/Type grid.
// Each row edits and saves independently via ai.attr.save (server-authoritative).
// The Test connection row (#179) is type "Action": readonly, renders a button.
var aiAttrs = FB.list.create({
  keysId: 'settings-extensions-ai',
  active: function() { var p = document.getElementById('tab-extensions'); return !!(p && p.classList.contains('active')); },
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
          return '<button type="button" class="btn-sm action-btn" data-action="' + esc(d.editor.action || '') + '" data-key="' + esc(d._key || '') + '">' + esc(d.editor.label || 'Test connection') + '</button>';
        }
        if (!d._dirty) return esc(d.display != null ? String(d.display) : '');
        var ed = d.editor || {};
        if (ed.type === 'checkbox') return v ? 'Yes' : 'No';
        if (ed.type === 'number') return esc(String(Number(v)));
        return (v !== '' && v != null) ? esc(String(v)) : '<span class="pe-ro">—</span>';
      },
      editor: function(d) { return d.editor || { type: 'text' }; } },
    { field: 'type_label', type: 'text', width: 70, ro: 'always', label: 'Type', filterType: null,
      display: function(v) { return '<span class="pe-ro">' + esc(v) + '</span>'; } }
  ],
  editable: function(d) { return !d.readonly; },
  same: function(b, s) { return b.value === s.value; },
  validate: function() { return null; },
  firstField: function() { return 'value'; },
  track: 'ai-attr',
  list: { action: 'ai.attr.list',
    map: function(r) { return { label: r.label, value: r.value, display: r.display, hint: r.hint || '', type_label: r.type, editor: r.editor, readonly: !!r.readonly, _key: r.key }; } },
  save: { action: 'ai.attr.save',
    body: function(d) { return { key: d._key, value: d.value }; },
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
          var orig = 'Test connection';
          btn.disabled = true;
          btn.textContent = 'Testing…';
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
              if (window.FB && FB.status) FB.status.show('✗ ' + ((d && d.error) || res.error || 'Connection failed'), true);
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
    var dot = document.getElementById('tab-dot-extensions');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('extensions'); else resetDirty('extensions');
  }
});

function loadAiSettings(focusKey) { return aiAttrs.load(focusKey); }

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
  if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'ai.models.list', companyId: COMPANY }) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      var d = (res && res.data) || {};
      if (res && res.error) { FB.status.show(res.error.message || 'Could not load the models', true); return; }
      if (d.source !== 'live' || !(d.models || []).length) {
        FB.status.show('Could not get this provider’s model list' + (d.error ? ' (' + d.error + ')' : '') + ' — check the endpoint and key, or enter model names in the rows below', true);
        return;
      }
      var rec = d.recommended || {}, cur = d.current || {};
      var note = (d.detailed ? '' : '<div class="pe-ro" style="margin:4px 0">This provider doesn’t say which models read pictures or produce JSON — every model is listed.</div>')
        + '<div class="pe-ro" style="margin:4px 0">★ recommended for freeBooks (' + (d.recommendationsFrom === 'repository' ? 'from the freeBooks repository' : 'built-in list') + ') · ✓ chosen now</div>';
      var css = 'width:100%;font-family:inherit;font-size:0.8125rem';
      FB.modal.open({
        title: 'Choose AI models (' + (d.models || []).length + ' offered)',
        body: '<div style="font-size:0.8125rem">'
          + '<input type="text" id="mp-filter" placeholder="Filter by name…" autocomplete="off" style="' + css + ';padding:4px 6px;margin-bottom:8px">'
          + '<div style="font-weight:600;margin-top:4px">Main model — reads statements and matches lines (needs JSON output)</div>'
          + '<select id="mp-model" size="7" style="' + css + '">' + modelOptions(d.models, 'json', rec.model, cur.model, '') + '</select>'
          + '<div style="font-weight:600;margin-top:10px">Vision model — reads PDFs and photos (needs to accept images)</div>'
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
                if (i >= saves.length) { FB.status.show(saves.length ? 'Models saved — ' + (m || '') + (v ? ' and ' + v : '') : 'No change', false); loadAiSettings(); return; }
                fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'ai.attr.save', companyId: COMPANY, key: saves[i].key, value: saves[i].value }) })
                  .then(function () { next(i + 1); }).catch(function (e) { FB.status.show(e.message, true); });
              })(0);
            } },
          { label: 'Cancel', onClick: function (mapi) { mapi.close(); } }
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
    .then(function () { if (btn) { btn.disabled = false; btn.textContent = 'Choose models…'; } });
}

// ========== ACCESS TAB — FB.list (moved from dissolved Admin, 2026-08-27) =====
var accessList = FB.list.create({
  keysId: 'settings-access',
  newHint: 'new user',
  active: function() { var p = document.getElementById('tab-access'); return !!(p && p.classList.contains('active')); },
  tbody: 'access-body',
  companyId: function() { return COMPANY; },
  hint: 'Email identifies the person: to change an email, remove the row and add a new one. Rows marked Global come from a grant for all companies and can\u2019t be changed here.',
  columns: [
    { field: 'email', type: 'text', width: 240, ro: 'saved', label: 'Email' },
    { field: 'role', type: 'select', width: 130, label: 'Role', filterType: 'list',
      options: [
        { value: 'owner', label: 'Owner' },
        { value: 'data_entry', label: 'Data Entry' },
        { value: 'agent', label: 'Agent' },
        { value: 'viewer', label: 'Viewer' }
      ] },
    { field: 'scope_badge', type: 'text', width: 70, ro: 'always', filterType: null,
      display: function(v, d) { return d.isGlobal ? '<span class="type-badge" style="background:var(--info-bg);color:var(--info)">Global</span>' : ''; } }
  ],
  blank: function() { return { email: '', role: 'viewer' }; },
  isBlank: function(b) { return !b.email; },
  same: function(b, s) { return b.email === s.email && b.role === s.role; },
  validate: function(d) {
    if (!d.email) return 'Email required.';
    d.email = d.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return 'Not a valid email address.';
    return null;
  },
  editable: function(d) { return !d.isGlobal; },
  deletable: function(d) { return !d.isGlobal; },
  firstField: function() { return 'email'; },
  track: 'access-grant',
  list: { action: 'permissions.list',
    map: function(r) {
      return { email: r.email, role: r.role, isGlobal: r.company_id === '*', _key: r.email };
    } },
  save: { action: 'permissions.upsert',
    body: function(d) { return { email: d.email, role: d.role }; },
    focusKey: function(d) { return d.email; } },
  del: { action: 'permissions.delete',
    body: function(d) { return { email: d.email }; },
    confirm: function(d) { return 'Revoke access for "' + d.email + '"?'; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-access');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('access'); else resetDirty('access');
  }
});

function loadAccess() { accessList.load(); }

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
        + 'Copy this token now — it will not be shown again. Only its hash is stored on the server.</div>'
        + '<input type="text" id="fb-token-reveal-val" readonly onclick="this.select()" value="' + esc(token || '') + '" '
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
  newHint: 'new API token',
  active: function() { var p = document.getElementById('tab-access'); return !!(p && p.classList.contains('active')); },
  tbody: 'access-tokens-body',
  companyId: function() { return COMPANY; },
  hint: 'Tokens let agents and remote programs call the API. The token is shown once, when created: copy it then. Revoking is permanent.',
  columns: [
    { field: 'label', type: 'text', width: 180, ro: 'saved', label: 'Label' },
    { field: 'email', type: 'text', width: 220, ro: 'saved', label: 'Email' },
    { field: 'created_at', type: 'text', width: 140, ro: 'always', label: 'Created', filterType: 'date',
      display: function(v) { return v ? '<span title="' + esc(String(v).slice(0, 10)) + '">' + esc(FB.util.fmtDate(v)) + '</span>' : ''; } },
    { field: 'status', type: 'text', width: 100, ro: 'always', filterType: 'list', label: 'Status',
      display: function(v, d) { return d.revoked_at
        ? '<span class="pe-ro">Revoked ' + esc(FB.util.fmtDate(d.revoked_at)) + '</span>'
        : '<span style="color:var(--success)">Active</span>'; } }
  ],
  blank: function() { return { label: '', email: '' }; },
  isBlank: function(b) { return !b.label && !b.email; },
  same: function() { return true; },
  validate: function(d) {
    if (!d.label) return 'Label required.';
    if (!d.email) return 'Email required.';
    d.email = d.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return 'Not a valid email address.';
    return null;
  },
  editable: function() { return false; },
  deletable: function(d) { return !d.revoked_at; },
  firstField: function() { return 'label'; },
  track: 'api-token',
  list: { action: 'auth.token.list',
    map: function(r) {
      return { label: r.label, email: r.email, created_at: r.created_at, revoked_at: r.revoked_at, _key: r.token_id };
    } },
  save: { action: 'auth.token.create',
    body: function(d) { return { label: d.label, email: d.email }; },
    focusKey: function(d, res) { return res.tokenId; },
    // The create response carries the raw token, shown once (fbRevealToken).
    onSaved: function(d, res) {
      if (res && res.token) fbRevealToken(res.token);
      return 'Token created — copy it now, it won’t be shown again.';
    } },
  del: { action: 'auth.token.revoke',
    body: function(d) { return { tokenId: d._key }; },
    confirm: function(d) { return 'Revoke token "' + d.label + '" (' + d.email + ')? This cannot be undone.'; } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-access');
    if (dirty) markDirty('access'); else resetDirty('access');
  }
});

function loadTokens() { tokensList.load(); }


// ========== PREFERENCES (this browser) ==========
var prefs = {
  NAMES: { iso: 'ISO, year first', dmy: 'Day first', mdy: 'Month first' },
  load: function () {
    var sel = document.getElementById('pref-date-style');
    var ex = '2026-12-07';
    var browser = FB.date.browserStyle();
    var opts = [['', 'Same as browser (' + prefs.NAMES[browser] + ')']].concat(FB.date.styles.map(function (k) { return [k, prefs.NAMES[k]]; }));
    sel.innerHTML = opts.map(function (o) {
      return '<option value="' + o[0] + '">' + esc(o[1]) + ' \u00b7 ' + esc(FB.util.fmtDate(ex, o[0] || browser)) + '</option>';
    }).join('');
    sel.value = FB.date.stored();
    prefs.example();
    prefs.loadGettingStarted();
  },
  gsRender: function (g) {
    var box = document.getElementById('pref-gs'), note = document.getElementById('pref-gs-note');
    var allDone = g.remaining === 0;
    box.checked = !!g.show; box.disabled = allDone;
    note.textContent = allDone ? 'All steps done' : g.doneCount + ' of ' + g.steps.length + ' steps done';
  },
  loadGettingStarted: function () {
    sysPost('onboarding.status').then(function (r) { if (r && r.ok !== false) prefs.gsRender(r.data); });
  },
  setGettingStarted: function (on) {
    sysPost('onboarding.set', { hidden: !on }).then(function (r) {
      if (!r || r.ok === false) { showMsg(null, 'Not saved: ' + sysErr(r), true); prefs.loadGettingStarted(); return; }
      prefs.gsRender(r.data);
      showMsg(null, on ? 'The Getting started list shows on the Inbox.' : 'The Getting started list is hidden.');
    });
  },
  example: function () {
    var t = FB.util.today();
    document.getElementById('pref-date-example').textContent =
      FB.util.fmtDate(t) + ' \u00b7 in lists: ' + FB.util.fmtDateShort(t);
  },
  setDateStyle: function (v) {
    FB.date.setStyle(v);
    prefs.example();
    if (tabLoaded.access) tokensList.load();
    showMsg(null, 'Date style saved: dates now show as ' + FB.util.fmtDate(FB.util.today()) + '.');
  }
};

// ========== HANDLE ?tab= URL PARAM ==========
(function() {
  var params = new URLSearchParams(window.location.search);
  var tab = params.get('tab');
  // Load the Company attribute grid EAGERLY: relevance flags are derived from
  // its rows and needed by Extensions too.
  tabLoaded['company'] = true;
  loadCompanyAttrs();
  showTab(tab || 'company');
})();
</script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleSettingsPage };
