'use strict';
const { J } = require('../html');
/**
 * freeBooks — Calendar page (calendar-reminders-documents-spec.md, ratified 2026-08-29)
 *
 * Renamed from Fiscal (fiscal-filings-lifecycle-spec.md's Filings tab and its
 * submission-tracking write surface are superseded — see the spec's §4.2 for
 * what was dropped and why). gKey moved from `f` to `c`, freed by the company
 * switcher moving to `g w` (nav-registry.js).
 *
 * Tabs: Periods · Reminders · Close Checklist (h/l switch; tab-strip precedence
 * per §2). Close Checklist's permanent home is still undecided (spec §0.2) —
 * carried over here unchanged, not redesigned.
 *
 * Periods tab: the shared periods grid (pages/periods-grid.js) in FLAT mode
 * (tree:false — no row expansion). w writes via period.upsert, u reverts, Esc
 * never saves, period names immutable on saved rows. The FX status column is
 * gone (spec §3) — FX gaps now surface only through the notification bell,
 * which fx-scanner.js already feeds regardless of this page.
 *
 * Reminders tab: a foldable section per period (as the checklist), each
 * heading with what is left, overdue and next — jurisdiction-pack descriptors seeded once into
 * `reminders` (spec §4.3) plus free-standing user-added rows, both editable
 * in place (due date, done/not-done). No submission mechanics, no per-filing
 * method branching, no frozen-snapshot machinery — the read-only SRU/SIE
 * download chips are the one thing kept from the superseded Filings tab.
 *
 * Close Checklist tab: unchanged from the superseded spec — flat table of
 * close-checklist items across ALL periods (period.close_check). Manual
 * attestation items toggle via ~ (chip click or key), writing through
 * period.upsert tax_attrs.
 */

const { t, current: currentLang } = require('../i18n');   // #333
const { commonStyle, navBar, layoutEnd, flagsBootstrapJson, getRelevanceFlags } = require('./common');
const { periodsGridClientJS } = require('./periods-grid');

async function handleCalendarPage(req, res) {
  const { company } = req.params;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(buildCalendarPage(company, flagsBootstrapJson(await getRelevanceFlags(company))));
}

function buildCalendarPage(company, flagsJson) {
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Calendar')} — freeBooks</title>
${commonStyle()}
<style>
  /* .tabs/.tab/.tab-panel now in common.css (2026-09-09). */
  table.edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; white-space:nowrap; }
  table.edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; white-space:nowrap; }
  table.edit-table input[type=text], table.edit-table input[type=date], table.edit-table select { width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; background:var(--surface); color:var(--text); }
  #tab-periods tbody td { cursor:text; }
  .dirty-val { color:var(--warning); }
  tr.row-editing > td { background:var(--warning-bg); }
  .row-actions { white-space:nowrap; text-align:right; }
  /* .fb-tag base (cursor/padding/border/hover) is the shared component (common.css) */
  a.fb-tag { display:inline-block; color:var(--accent-text); margin-left:6px; }
  a.fb-tag:first-child { margin-left:0; }
  .due-past { color:var(--danger); font-weight:600; }
  .rem-name { padding-left:24px !important; }
  tr.rem-isdone > td { color:var(--text-muted); }
  .ck-pass { color:var(--success); font-weight:600; }
  .ck-fail { color:var(--danger); font-weight:600; }
  .ck-detail { color:var(--text-muted); font-style:italic; }
  .ck-row-focused > td { background:var(--warning-bg); }
  .ck-first:not(:first-child) > td { border-top:2px solid var(--border); }
  .rem-own { color:var(--text-muted); font-size:0.6875rem; margin-left:6px; }
  /* #reminder-add-row's inputs are type=text/type=date inside table.edit-table
     — the shared table.edit-table input[type=text]/[type=date] rule above
     already styles them identically (and, unlike this now-removed ID rule,
     responds to the density toggle). This was dead-weight duplication, not a
     deliberate override — an ID selector here would out-specificity the
     comfortable-density override regardless. */
</style>
</head>
<body>${navBar(company, 'calendar')}
<div class="page">
  <div class="header"><h1>📅 ${t('Calendar')}</h1></div>

  <div class="tabs">
    <div class="tab active" data-tab="periods" data-onclick="showTab('periods')">${t('Periods')}</div>
    <div class="tab" data-tab="reminders" data-onclick="showTab('reminders')">${t('Reminders')}</div>
    <div class="tab" data-tab="checklist" data-onclick="showTab('checklist')">${t('Close Checklist')}</div>
    <div class="fb-new-btns"><button type="button" class="btn-sm fb-new-btn" id="reminder-new-btn" data-act="reminder-add-show" hidden>+ ${t('New reminder')}</button></div>
  </div>

  <!-- PERIODS TAB — shared flat grid (no row expansion) -->
  <div id="tab-periods" class="tab-panel active">
    <table class="edit-table" id="periods-table">
      <thead><tr><th>${t('Period Name')}</th><th>${t('Start Date')}</th><th>${t('End Date')}</th><th>${t('Locked')}</th><th></th></tr></thead>
      <tbody id="periods-body"></tbody>
    </table>
  </div>

  <!-- REMINDERS TAB — jurisdiction-pack imports + user-added, done/not-done -->
  <div id="tab-reminders" class="tab-panel">
    <table class="edit-table" id="reminders-table">
      <thead><tr><th>${t('Reminder')}</th><th>${t('Authority')}</th><th>${t('Due Date')}</th><th>${t('Done')}</th><th></th></tr></thead>
      <tbody id="reminders-body"></tbody>
      <tfoot><tr id="reminder-add-row"></tr></tfoot>
    </table>
  </div>

  <!-- CLOSE CHECKLIST TAB — a foldable section per period -->
  <div id="tab-checklist" class="tab-panel">
    <table class="edit-table" id="checklist-table">
      <thead><tr><th>${t('Period')}</th><th>${t('Step')}</th><th>${t('Done')}</th><th>${t('Detail')}</th><th></th></tr></thead>
      <tbody id="checklist-body"></tbody>
    </table>
  </div>
</div>
${layoutEnd()}
<script>
var COMPANY = ${J(company)};
window.__fbFlags = ${flagsJson};   // the country decides how amounts are written

function postAction(action, body, idemKey) {
  var headers = { 'Content-Type': 'application/json' };
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  return fetch('/api/action', { method: 'POST', headers: headers,
    body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body)) })
    .then(function (r) { return r.json(); });
}

// ── Tabs (h/l strip precedence per §2: common.js owns h/l on tabbed pages) ──
var tabLoaded = {};
function showTab(t) {
  var cur = document.querySelector('.tab-panel.active');
  var curTab = cur ? cur.id.replace('tab-', '') : '';
  if (curTab && curTab !== t) {
    if (window.FB && FB.list && FB.list.anyDirty()) {
      FB.list.guard(function() { showTab(t); });
      return;
    }
  }
  document.querySelectorAll('.tab').forEach(function(el) { el.classList.toggle('active', el.dataset.tab === t); });
  document.querySelectorAll('.tab-panel').forEach(function(el) { el.classList.remove('active'); });
  document.getElementById('tab-' + t).classList.add('active');
  if (!tabLoaded[t]) {
    tabLoaded[t] = true;
    if (t === 'periods') loadPeriods();
    if (t === 'reminders') loadReminders();
  }
  // Checked anew each time: what was done elsewhere shows.
  if (t === 'checklist') loadChecklist(true);
}

${periodsGridClientJS({
  keysId: 'periods',
  activeExpr: "!!document.getElementById('tab-periods') && document.getElementById('tab-periods').classList.contains('active')",
  onChromeBody: ''
})}

// ── Reminders tab (calendar-reminders-documents-spec.md §4) ─────────────────
// remGroups: one section per period, newest first; reminders without a period
// come last, under Other. Folded or not: what the user chose (kept in this
// browser), else what was decided when the section was first shown.
var remGroups = [], remOpen = {}, remDefault = {};
try { remOpen = JSON.parse(localStorage.getItem('fb.remindersOpen.' + COMPANY) || '{}') || {}; } catch (e) {}
function groupOpen(g) { return g.key in remOpen ? !!remOpen[g.key] : !!remDefault[g.key]; }
function setGroupOpen(key, open) {
  remOpen[key] = open;
  try { localStorage.setItem('fb.remindersOpen.' + COMPANY, JSON.stringify(remOpen)); } catch (e) {}
}
function remDue(r) { return r.due_date ? String(r.due_date).slice(0, 10) : ''; }

function loadReminders(force) {
  var tb = document.getElementById('reminders-body');
  if (!tb || (tb.dataset.loaded && !force)) return;
  return postAction('reminder.list', {}).then(function (res) {
    if (res && res.error) throw new Error(res.error);
    var today = FB.util.today(), byKey = {}, soonest = '';
    remGroups = [];
    ((res && res.data && res.data.reminders) || (res && res.reminders) || []).forEach(function (r) {
      var key = r.period_id || '', g = byKey[key];
      if (!g) { g = byKey[key] = { key: key, start: '', items: [], left: 0, overdue: 0, next: '' }; remGroups.push(g); }
      if (r.period_start) g.start = String(r.period_start);
      g.items.push(r);
      if (r.done) return;
      g.left++;
      var due = remDue(r);
      if (due && due < today) g.overdue++;
      else if (due && (!g.next || due < g.next)) g.next = due;
    });
    remGroups.sort(function (a, b) { return a.start === b.start ? a.key.localeCompare(b.key) : a.start < b.start ? 1 : -1; });
    remGroups.forEach(function (g) { if (g.next && (!soonest || g.next < soonest)) soonest = g.next; });
    // Unfolded to begin with: something overdue, or the next deadline.
    remGroups.forEach(function (g) { if (!(g.key in remDefault)) remDefault[g.key] = g.overdue > 0 || (!!g.next && g.next === soonest); });
    tb.dataset.loaded = '1';
    renderReminders();
  }).catch(function (e) {
    FB.status.show(fbT('Failed to load reminders: {error}', { error: (e && e.message || e) }), true);
  });
}

function renderReminders() {
  var today = FB.util.today();
  document.getElementById('reminders-body').innerHTML = remGroups.map(function (g) {
    var open = groupOpen(g);
    var state = !g.left ? '<span class="ck-pass">✓</span> ' + esc(fbT('All done')) : [
      esc(fbTn('{n} left|{n} left', g.left)),
      g.overdue ? '<span class="due-past">' + esc(fbTn('{n} overdue|{n} overdue', g.overdue)) + '</span>' : '',
      g.next ? esc(fbT('next {date}', { date: FB.util.fmtDate(g.next) })) : ''
    ].filter(Boolean).join(' · ');
    return '<tr data-id="' + esc('period:' + g.key) + '" class="ck-first" aria-expanded="' + open + '" style="cursor:pointer"><td colspan="5">'
      + '<span aria-hidden="true">' + (open ? '▾' : '▸') + '</span> <b>' + esc(g.key || fbT('Other')) + '</b>'
      + '<span style="margin-left:16px">' + state + '</span></td></tr>'
      + (open ? g.items.map(function (r) { return reminderRow(r, today); }).join('') : '');
  }).join('') || '<tr><td colspan="5" class="pe-ro">' + esc(fbT('No reminders for this company.')) + '</td></tr>';
  paintReminderFocus();
}

function reminderRow(r, today) {
  var id = esc(r.reminder_id), iso = remDue(r);
  var due = iso ? '<span title="' + esc(iso) + '">' + esc(FB.util.fmtDateShort(iso)) + '</span>' : '—';
  var actions = (r.artifacts || []).map(function (a) {
    return '<a href="' + esc(a.href) + '"' + (a.kind === 'page' ? '' : ' target="_blank" rel="noopener"') + ' class="fb-tag">' + esc(a.label) + '</a>';
  }).join(' ');
  var own = r.source === 'user';
  if (own) actions += ' <a class="fb-tag" tabindex="0" data-act="reminder-delete" data-id="' + id + '" data-label="' + esc(r.label) + '">' + esc(fbT('Delete')) + '</a>';
  return '<tr data-id="' + id + '"' + (r.done ? ' class="rem-isdone"' : '') + '>'
    + '<td class="rem-name">' + esc(r.label) + (r.about ? ' · ' + esc(r.about) : '') + (own ? ' <span class="rem-own">' + esc(fbT('Added by you')) + '</span>' : '') + '</td>'
    + '<td>' + esc(r.authority || '') + '</td>'
    + '<td' + (iso && !r.done && iso < today ? ' class="due-past"' : '') + '><span class="due-val" data-act="reminder-due-edit" data-id="' + id + '" data-due="' + esc(iso) + '">' + due + '</span></td>'
    + '<td><input type="checkbox" data-act="reminder-done-toggle" data-id="' + id + '" aria-label="' + esc(fbT('Done')) + '"' + (r.done ? ' checked' : '') + '></td>'
    + '<td class="row-actions">' + actions + '</td></tr>';
}

// Space, or a click on the heading. From a reminder, it folds the period it is in.
function toggleReminderGroup() {
  var g = remGroups.filter(function (x) {
    return focusedRemId === 'period:' + x.key || x.items.some(function (r) { return r.reminder_id === focusedRemId; });
  })[0];
  if (!g) return;
  setGroupOpen(g.key, !groupOpen(g));
  focusedRemId = 'period:' + g.key;
  renderReminders();
}
function reminderSaved(res) { if (res && res.error) throw new Error(res.error); return res; }

// Inline due-date edit (click → <input type=date> → save on blur/enter)
FB.keys.pageOn(document, 'click', function (e) {
  var span = e.target.closest('[data-act="reminder-due-edit"]');
  if (!span) return;
  var id = span.dataset.id;
  var input = document.createElement('input');
  input.type = 'date';
  input.value = span.dataset.due;
  input.style.cssText = 'width:120px;padding:2px 4px;border:1px solid var(--border);border-radius:3px;font-size:0.8125rem';
  span.replaceWith(input);
  input.focus();
  var saved = false;
  function saveDue() {
    if (saved) return;
    saved = true; // Enter also leaves the field
    if (!input.value || input.value === span.dataset.due) { loadReminders(true); return; }
    postAction('reminder.set_due', { reminderId: id, dueDate: input.value }).then(reminderSaved).then(function () {
      FB.status.show(fbT('Due date saved.'));
      loadReminders(true);
    }).catch(function (err) { FB.status.show(fbT('Save failed: {error}', { error: (err && err.message || err) }), true); });
  }
  input.addEventListener('blur', saveDue);
  input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') saveDue(); if (ev.key === 'Escape') { saved = true; loadReminders(true); } ev.stopPropagation(); });
});

// Done/not-done toggle
FB.keys.pageOn(document, 'change', function (e) {
  var box = e.target.closest('[data-act="reminder-done-toggle"]');
  if (!box) return;
  postAction('reminder.set_done', { reminderId: box.dataset.id, done: box.checked }).then(reminderSaved).then(function () {
    loadReminders(true);
  }).catch(function (err) { FB.status.show(fbT('Save failed: {error}', { error: (err && err.message || err) }), true); });
});

// Tax return files: fetched, so that a refusal (accounts with no field in the
// return, year not locked, address missing) is shown in words.
function notCreated(text, code) {
  var toPeriods = code === 'PERIOD_NOT_LOCKED';
  FB.modal.open({ title: fbT('The file was not created'), body: '<p>' + esc(text) + '</p>',
    buttons: (toPeriods ? [{ label: fbT('Go to Periods'), primary: true, onClick: function (api) { api.close(); showTab('periods'); } }] : [])
      .concat(code === 'ORG_NUMBER' || code === 'CONTACT' ? [{ label: fbT('Open Settings'), primary: true, onClick: function () { location.href = '/' + encodeURIComponent(COMPANY) + '/settings?tab=company'; } }] : [])
      .concat([{ label: fbT('Close'), onClick: function (api) { api.close(); } }]) });
}
function downloadTaxFile(href, name) {
  return fetch(href).then(function (r) {
    if (!r.ok) return r.json().then(function (j) { notCreated(j.error || r.status, j.errorInfo && j.errorInfo.code); });
    return r.blob().then(function (b) {
      var url = URL.createObjectURL(b), dl = document.createElement('a');
      dl.href = url; dl.download = name; dl.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    });
  });
}
// The VAT return as a file: first what goes in it, box by box, then the file.
// The return and the books have different VAT: by how much, and which vouchers.
function vatAgainstBooks(c) {
  if (!c) return '';
  var amt = FB.util.fmtAmt, vat = function (n) { return amt(Math.abs(n)) + ' ' + (n < 0 ? fbT('to get back') : fbT('to pay')); };
  return '<div id="vat-compare"><p class="ck-fail">' + esc(fbT('The return doesn’t have the same VAT as the books.')) + '</p>'
    + ckLine(fbT('VAT in this return'), vat(c.returned)) + ckLine(fbT('VAT in the books'), vat(c.books)) + ckLine(fbT('Difference'), amt(Math.abs(c.difference)))
    + '<p><small>' + esc(fbT('Not in the return as they are booked:')) + '<br>' + c.vouchers.slice(0, 15).map(function (v) { return esc(FB.util.fmtDate(v.date) + ' · ' + v.voucher) + ': ' + amt(v.amount); }).join('<br>') + (c.vouchers.length > 15 ? '<br>…' : '')
    + '</small></p><p><small>' + esc(fbT('Reverse such a voucher and book it on the VAT account with a VAT code, or correct the amounts yourself on the tax agency’s website.')) + '</small></p></div>';
}
function openVatFile(href) {
  return fetch(href + '&check=1').then(function (r) { return r.json(); }).then(function (d) {
    if (d.error) { notCreated(d.error, d.errorInfo && d.errorInfo.code); return; }
    var kr = function (n) { return Number(n).toLocaleString('sv-SE', { maximumFractionDigits: 0 }); };
    FB.modal.open({
      title: fbT('VAT return {start} – {end}', { start: esc(FB.util.fmtDate(d.start)), end: esc(FB.util.fmtDate(d.end)) }),
      body: d.warnings.map(function (w) { return '<p class="ck-fail">' + esc(FB.date.inText(w)) + '</p>'; }).join('')
        + vatAgainstBooks(d.compare)
        + d.boxes.map(function (b) { return ckLine(b.box + ' ' + b.label, kr(b.amount)); }).join('')
        + '<b>' + ckLine(d.payable.box + ' ' + (d.payable.amount < 0 ? fbT('VAT to get back') : fbT('VAT to pay')), kr(Math.abs(d.payable.amount))) + '</b>'
        + '<p><small>' + esc(fbT('Whole kronor, as the return asks for. Upload the file in {service} on the tax agency’s website, check it there and sign it.', { service: d.service })) + '</small></p>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
        { label: fbT('Create the file'), primary: true, onClick: function (api) { api.close(); downloadTaxFile(href, d.filename).catch(function (e) { FB.status.show(e.message, true); }); } }
      ]
    });
    var main = document.querySelector('.fb-modal .btn-primary'); if (main) main.focus();
  });
}
// The EU sales list: what is reported per customer, then the file.
function openSalesList(href) {
  return fetch(href + '&check=1').then(function (r) { return r.json(); }).then(function (d) {
    if (d.error) { notCreated(d.error, d.errorInfo && d.errorInfo.code); return; }
    var kr = function (n) { return n == null ? '' : Number(n).toLocaleString('sv-SE', { maximumFractionDigits: 0 }); }, cell = 'padding:3px 0 3px 16px;text-align:right;white-space:nowrap';
    var kinds = [['goods', fbT('Goods')], ['triangular', fbT('Triangular trade')], ['services', fbT('Services')]].filter(function (k) { return d.rows.some(function (r) { return r[k[0]] != null; }); });
    var line = function (first, r, tag) { return '<tr style="border-top:1px solid var(--border)">' + first + kinds.map(function (k) { return '<' + tag + ' style="' + cell + '">' + kr(r[k[0]]) + '</' + tag + '>'; }).join('') + '</tr>'; };
    FB.modal.open({
      title: fbT('EU sales list {period}', { period: esc(d.period) }),
      body: d.warnings.map(function (w) { return '<p class="ck-fail">' + esc(w) + '</p>'; }).join('')
        + '<table id="sales-list" style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:left">' + esc(fbT('Customer')) + '</th>' + kinds.map(function (k) { return '<th style="' + cell + '">' + esc(k[1]) + '</th>'; }).join('') + '</tr></thead><tbody>'
        + d.rows.map(function (r) { return line('<td style="padding:3px 0">' + esc(r.vatNumber) + ' ' + esc(r.name) + '</td>', r, 'td'); }).join('')
        + line('<th style="text-align:left">' + esc(fbT('Total')) + '</th>', d.totals, 'th') + '</tbody></table>'
        + '<p><small>' + esc(fbT('Whole kronor, by invoice date. Upload the file in {service} on the tax agency’s website. Months are used when goods are sold; if you have permission to report goods each quarter, fill in the list there instead.', { service: d.service })) + '</small></p>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
        { label: fbT('Create the file'), primary: true, onClick: function (api) { api.close(); downloadTaxFile(href, d.filename).catch(function (e) { FB.status.show(e.message, true); }); } }
      ]
    });
    var main = document.querySelector('.fb-modal .btn-primary'); if (main) main.focus();
  });
}
FB.keys.pageOn(document, 'click', function (e) {
  var a = e.target.closest('#reminders-body a[href*="/sales-list/file"]');
  if (!a) return;
  e.preventDefault();
  openSalesList(a.getAttribute('href')).catch(function (err) { FB.status.show(fbT('Error') + ': ' + (err && err.message || err), true); });
});
FB.keys.pageOn(document, 'click', function (e) {
  var a = e.target.closest('#reminders-body a[href*="/vat/file"]');
  if (!a) return;
  e.preventDefault();
  openVatFile(a.getAttribute('href')).catch(function (err) { FB.status.show(fbT('Error') + ': ' + (err && err.message || err), true); });
});
FB.keys.pageOn(document, 'click', function (e) {
  var a = e.target.closest('#reminders-body a[href*="/sru/"]');
  if (!a) return;
  e.preventDefault();
  var href = a.getAttribute('href');
  (/\\/sru\\/ink2/.test(href) ? openInk2(href) : downloadTaxFile(href, a.textContent))
    .catch(function (err) { FB.status.show(fbT('Error') + ': ' + (err && err.message || err), true); });
});

// INK2: what the books can't say — older losses, what the purchases are, and
// amounts taxed differently from how they were booked. Kept with the period.
function openInk2(href) {
  return fetch(href + '&check=1').then(function (r) { return r.json().then(function (d) {
    if (!r.ok || d.error) { notCreated(d.error || r.status, d.errorInfo && d.errorInfo.code); return; }
    if (d.blocked) { notCreated(d.blocked.message); return; }
    var lang = window.FB_LANG === 'sv' ? 'sv' : 'en';
    var kr = function (n) { return Number(n).toLocaleString('sv-SE', { maximumFractionDigits: 0 }); };
    var field = function (label, control, hint) {
      return '<label style="display:flex;gap:12px;align-items:center;justify-content:space-between;margin:6px 0">'
        + '<span>' + label + (hint ? '<br><small>' + hint + '</small>' : '') + '</span>' + control + '</label>';
    };
    var amount = function (id, v) { return '<input type="text" data-amt data-plain id="' + id + '" value="' + (v == null || v === '' ? '' : esc(String(v))) + '" style="width:110px;text-align:right;font-family:inherit;flex:none">'; };
    var yes = function (id, on) { return '<input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '>'; };
    var adjRow = function (x) {
      var hints = [];
      if (x.auto) hints.push(esc(fbT('{amount} comes from the accounts; enter only what is to be added.', { amount: kr(x.auto) })));
      if (x.hint && (x.auto || x.entered)) hints.push(esc(x.hint[lang]));
      if (x.because.length) hints.push(esc(fbT('Check this row: account {accounts} was used.', { accounts: x.because.join(', ') })));
      return field(esc(x.row) + ' ' + esc(x.label[lang]), amount('adj-' + x.code, x.entered || ''), hints.join('<br>'));
    };
    var first = d.adjustments.filter(function (x) { return x.auto || x.entered || x.because.length || x.code === '7653'; });
    var rest = d.adjustments.filter(function (x) { return first.indexOf(x) < 0; });
    // Last year's return made here gives the older loss; a saved answer that
    // differs from it stays, but says so.
    var ly = d.lastYear;
    var lossHint = !ly ? fbT('Row 4.16 in last year’s return; 0 if there was none.')
      : d.attrs.loss_cf != null && Math.round(d.attrs.loss_cf) !== ly.deficit ? fbT('{period} gives {amount}. Check which is right.', { period: ly.year, amount: kr(ly.deficit) })
      : fbT('Worked out from {period}: its older loss and its result. Change it if Skatteverket decided another amount.', { period: ly.year });
    var body = '<form id="ink2-form" style="max-height:62vh;overflow:auto;padding-right:8px"><button type="submit" hidden></button>'
      + (d.contactMissing.length ? '<p>' + esc(fbT('Skatteverket requires these about the company. They are saved under Settings → Company.')) + '</p>'
          + d.contactMissing.map(function (c) { return field(esc(fbT(c.label)), '<input type="text" id="ink2-' + esc(c.key) + '" value="' + esc(c.value) + '" style="width:180px;font-family:inherit;flex:none">'); }).join('') : '')
      + (d.choices.purchasesUsed ? field(esc(fbT('Purchases (accounts 4000–4799) are')), '<select id="ink2-purchases" style="font-family:inherit"><option value="">' + esc(fbT('Choose…')) + '</option>'
          + [['goods', fbT('Goods for resale')], ['materials', fbT('Raw materials and supplies')]].map(function (o) { return '<option value="' + o[0] + '"' + (d.choices.purchases === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>') : '')
      + field(esc(fbT('Unused loss from earlier years')), amount('ink2-loss', d.attrs.loss_cf == null && d.lastYear ? d.lastYear.deficit : d.attrs.loss_cf), esc(lossHint))
      + field(esc(fbT('The annual report has been audited')), yes('ink2-audited', d.attrs.audited))
      + field(esc(fbT('A consultant helped prepare the annual report')), yes('ink2-consultant', d.attrs.consultant))
      + '<p style="margin:12px 0 4px"><b>' + esc(fbT('Tax adjustments')) + '</b></p>' + first.map(adjRow).join('')
      + '<details style="margin-top:8px"><summary>' + esc(fbT('More adjustments')) + '</summary>' + rest.map(adjRow).join('') + '</details>'
      + '<p id="ink2-sum" style="margin-top:12px"></p>'
      + '<p><small>' + esc(fbT('Property tax and rows 1.3 and 1.5–1.16 are not in the file. Add them on Skatteverket’s website if they apply.')) + '</small></p></form>';
    var el = function (id) { return document.getElementById(id); };
    // Whole kronor, typed with or without spaces and a decimal part.
    var num = function (id) { var s = el(id).value.replace(/[\\s\\u00a0]/g, '').replace('−', '-').replace(',', '.'); return s === '' ? 0 : (/^-?\\d+(\\.\\d+)?$/.test(s) ? Math.round(Number(s)) : NaN); };
    var bad = function () {
      for (var k = 0; k < d.contactMissing.length; k++) if (!el('ink2-' + d.contactMissing[k].key).value.trim()) return fbT('Fill in: {field}', { field: fbT(d.contactMissing[k].label) });
      if (el('ink2-tax_id')) {
        var org = el('ink2-tax_id').value.replace(/[^0-9]/g, ''), check = 0;
        for (var c = 0; c < org.length; c++) { var g = Number(org[c]) * (c % 2 ? 1 : 2); check += g > 9 ? g - 9 : g; }
        if (org.length !== 10 || check % 10) return fbT('Check the organisation number: ten digits, for example {example}.', { example: '556677-8899' });
        el('ink2-tax_id').value = org.slice(0, 6) + '-' + org.slice(6);
      }
      if (d.choices.purchasesUsed && !el('ink2-purchases').value) return fbT('Choose what the purchases are.');
      if (el('ink2-loss').value.trim() === '') return fbT('Enter the unused loss from earlier years, or 0.');
      if (!(num('ink2-loss') >= 0)) return fbT('The loss must be a whole amount, without a minus sign.');
      for (var i = 0; i < d.adjustments.length; i++) {
        var x = d.adjustments[i], n = num('adj-' + x.code);
        if (isNaN(n)) return fbT('Row {row}: enter an amount in whole kronor.', { row: x.row });
        if (x.min === 0 && x.auto + n < 0) return fbT('Row {row} can’t be negative.', { row: x.row });
      }
      return '';
    };
    var sum = function () {
      var t = Math.sign(d.bookResult) * Math.round(Math.abs(d.bookResult)) - (num('ink2-loss') || 0);
      d.adjustments.forEach(function (x) { t += x.sign * (x.auto + (num('adj-' + x.code) || 0)); });
      el('ink2-sum').innerHTML = esc(fbT('Result in the books: {amount}', { amount: kr(d.bookResult) })) + '<br><b>'
        + esc(t >= 0 ? fbT('Surplus to tax: {amount}', { amount: kr(t) }) : fbT('Deficit to carry forward: {amount}', { amount: kr(-t) })) + '</b>';
    };
    var save = function (api) {
      var why = bad();
      if (why) { api.error(why); return; }
      var adjust = {};
      d.adjustments.forEach(function (x) { var n = num('adj-' + x.code); if (n) adjust[x.code] = n; });
      // The company details first: a refused one (a postal code of four digits)
      // is said here, with everything typed still in place.
      d.contactMissing.reduce(function (before, c) {
        return before.then(function () { return postAction('company.attr.save', { key: c.key, value: el('ink2-' + c.key).value.trim() }); })
          .then(function (res) { if (res && res.error) throw new Error(res.error); });
      }, Promise.resolve()).then(function () { return postAction('period.list', {}); }).then(function (res) {
        var rows = (res && res.data) || res || [];
        var p = rows.filter(function (r) { return r.period_id === d.period; })[0];
        if (!p) throw new Error(fbT('Period not found: {error}', { error: d.period }));
        var attrs = Object.assign({}, p.tax_attrs || {});
        if (ly && num('ink2-loss') === ly.deficit) delete attrs.loss_cf; else attrs.loss_cf = num('ink2-loss'); // worked out: follows last year
        attrs.audited = el('ink2-audited').checked; attrs.consultant = el('ink2-consultant').checked;
        attrs.ink2 = Object.assign({}, attrs.ink2, { adjust: adjust }, d.choices.purchasesUsed ? { purchases: el('ink2-purchases').value } : {});
        return postAction('period.upsert', { period: { period_id: p.period_id, period_name: p.period_id,
          start_date: String(p.start_date).slice(0, 10), end_date: String(p.end_date).slice(0, 10), locked: !!p.locked, tax_attrs: attrs } });
      }).then(function (res) { if (res && res.error) throw new Error(res.error); api.close(); return downloadTaxFile(href, 'blanketter.sru'); })
        .catch(function (err) { api.error(fbT('Save failed: {error}', { error: (err && err.message || err) })); });
    };
    var dlg = FB.modal.open({ title: fbT('Tax return INK2 for {year}', { year: d.period.replace(/^FY/, '') }), body: body, buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Save and create the file'), primary: true, onClick: save } ] });
    // A correction clears the message about it.
    document.querySelector('.fb-modal').addEventListener('input', function () { dlg.error(''); sum(); });
    // Enter in a field saves; typing can start at once.
    el('ink2-form').addEventListener('submit', function (ev) { ev.preventDefault(); save(dlg); });
    document.querySelector('#ink2-form input, #ink2-form select').focus();
    sum();
  }); });
}

// Delete (user-added rows only)
FB.keys.pageOn(document, 'click', function (e) {
  var chip = e.target.closest('[data-act="reminder-delete"]');
  if (!chip) return;
  e.preventDefault(); e.stopPropagation();
  FB.modal.open({
    title: fbT('Delete reminder "{name}"?', { name: chip.dataset.label }),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Delete'), danger: true, onClick: function (api) {
          api.close();
          postAction('reminder.delete', { reminderId: chip.dataset.id }).then(reminderSaved).then(function () {
            FB.status.show(fbT('Deleted.'));
            loadReminders(true);
          }).catch(function (err) { FB.status.show(fbT('Delete failed: {error}', { error: ((err && err.message) || err) }), true); });
        } }
    ]
  });
});

// Reminder row keys (2026-12-01): j/k move, Space folds the period, ~ marks done / not done (the
// same toggle key as the Close Checklist's attest), Enter edits the due
// date, x deletes a reminder you added; Tab steps through the row's buttons
// (on to the next row's after the last) and Enter presses the one it is on.
// h/l and the left/right arrows stay with the tabs. Each runs the row's own mouse
// control, so the two paths can't drift apart.
var focusedRemId = null;
function reminderRows() { return Array.prototype.slice.call(document.querySelectorAll('#reminders-body tr[data-id]')); }
function focusedReminderRow() {
  return focusedRemId ? document.querySelector('#reminders-body tr[data-id="' + focusedRemId + '"]') : null;
}
function paintReminderFocus() {
  var rows = reminderRows();
  if (focusedRemId && !focusedReminderRow()) focusedRemId = null;
  rows.forEach(function (tr) { tr.classList.toggle('nav-row-focus', tr.dataset.id === focusedRemId); });
  var cur = focusedReminderRow();
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
}
function moveReminderFocus(delta) {
  var rows = reminderRows();
  if (!rows.length) return;
  var i = rows.findIndex(function (tr) { return tr.dataset.id === focusedRemId; });
  i = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + delta));
  if (onReminderButton()) document.activeElement.blur();
  focusedRemId = rows[i].dataset.id;
  paintReminderFocus();
}
FB.keys.pageOn(document, 'click', function (e) {
  var tr = e.target.closest && e.target.closest('#reminders-body tr[data-id]');
  if (!tr) return;
  focusedRemId = tr.dataset.id; paintReminderFocus();
  if (tr.hasAttribute('aria-expanded')) toggleReminderGroup(); // the whole heading folds
});
// The button Tab (dir 1) or Shift+Tab (-1) goes to from where the cursor is.
function reminderButton(dir) {
  var row = focusedReminderRow();
  if (!row) return null;
  var all = Array.prototype.slice.call(document.querySelectorAll('#reminders-body .row-actions a'));
  var at = all.indexOf(document.activeElement);
  if (at >= 0) return all[at + dir] || null;
  var rows = reminderRows(), from = rows.indexOf(row);
  var ok = all.filter(function (a) { var i = rows.indexOf(a.closest('tr')); return dir > 0 ? i >= from : i < from; });
  return (dir > 0 ? ok[0] : ok[ok.length - 1]) || null;
}
function onReminderButton() { var a = document.activeElement; return a && a.closest && a.closest('#reminders-body .row-actions a') ? a : null; }
if (window.FB && FB.keys) {
  var remRowEl = function (sel) { var tr = focusedReminderRow(); return tr ? tr.querySelector(sel) : null; };
  FB.keys.register('calendar-reminders', {
    active: function () {
      var el = document.getElementById('tab-reminders');
      return !!(el && el.classList.contains('active'));
    },
    bindings: [
      { key: ' ', mode: 'NORMAL', hint: 'fold / unfold the period', when: function () { return !!focusedReminderRow(); }, run: toggleReminderGroup },
      { key: 'j', mode: 'NORMAL', run: function () { moveReminderFocus(1); } },
      { key: 'k', mode: 'NORMAL', run: function () { moveReminderFocus(-1); } },
      { key: '~', mode: 'NORMAL', hint: 'done / not done',
        when: function () { return !!remRowEl('[data-act="reminder-done-toggle"]'); },
        run: function () { var b = remRowEl('[data-act="reminder-done-toggle"]'); if (b) b.click(); } },
      { key: 'Tab', mode: 'NORMAL', hint: 'to the row’s buttons',
        when: function (e) { return !!reminderButton(e && e.shiftKey ? -1 : 1); },
        run: function (e) {
          var b = reminderButton(e && e.shiftKey ? -1 : 1);
          if (!b) return;
          focusedRemId = b.closest('tr').dataset.id; paintReminderFocus(); b.focus();
        } },
      { key: 'Enter', mode: 'NORMAL', hint: 'press the button',
        when: function () { return !!onReminderButton(); },
        run: function () { var b = onReminderButton(); if (b) b.click(); } },
      { key: 'Enter', mode: 'NORMAL', hint: 'edit due date',
        when: function () { return !!remRowEl('[data-act="reminder-due-edit"]'); },
        run: function () { var d = remRowEl('[data-act="reminder-due-edit"]'); if (d) d.click(); } },
      { key: 'x', mode: 'NORMAL', hint: 'delete',
        when: function () { return !!remRowEl('[data-act="reminder-delete"]'); },
        run: function () { var c = remRowEl('[data-act="reminder-delete"]'); if (c) c.click(); } },
    ],
  });
}

// "+ New reminder" sits on the tab bar (like FB.list's New button — the
// "+ Add reminder" row was removed 2026-11-30), shown only on Reminders.
(function () {
  var btn = document.getElementById('reminder-new-btn');
  var panel = document.getElementById('tab-reminders');
  if (!btn || !panel) return;
  var sync = function () { btn.hidden = !panel.classList.contains('active'); };
  sync();
  if (window.MutationObserver) new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['class'] });
})();
// n = new reminder on the Reminders tab (fb-core.js _pageNew page hook;
// the Periods tab's list binds n itself). Same path as the button.
window.__fbNew = { label: 'new reminder',
  when: function () { var p = document.getElementById('tab-reminders'); return !!(p && p.classList.contains('active')); },
  run: function () { var b = document.getElementById('reminder-new-btn'); if (b) b.click(); } };

// New reminder — a small inline form in the table's footer row
FB.keys.pageOn(document, 'click', function (e) {
  var chip = e.target.closest('[data-act="reminder-add-show"]');
  if (!chip) return;
  var row = document.getElementById('reminder-add-row');
  row.innerHTML = '<td colspan="5">'
    + '<input type="text" id="reminder-new-label" placeholder="' + esc(fbT('Label')) + '" style="width:220px"> ' + FB.util.reqStar()
    + ' <input type="date" id="reminder-new-due" aria-label="' + esc(fbT('Due date')) + '"> ' + FB.util.reqStar()
    + ' <a class="fb-tag" data-act="reminder-add-save">' + esc(fbT('Save')) + '</a>'
    + ' <a class="fb-tag" data-act="reminder-add-cancel">' + esc(fbT('Cancel')) + '</a>'
    + '</td>';
  document.getElementById('reminder-new-label').focus();
});
FB.keys.pageOn(document, 'click', function (e) {
  if (e.target.closest('[data-act="reminder-add-cancel"]')) { loadReminders(true); resetAddRow(); }
});
function resetAddRow() {
  document.getElementById('reminder-add-row').innerHTML = '';
}
FB.keys.pageOn(document, 'click', function (e) {
  if (!e.target.closest('[data-act="reminder-add-save"]')) return;
  var label = (document.getElementById('reminder-new-label') || {}).value || '';
  var due = (document.getElementById('reminder-new-due') || {}).value || '';
  ['label', 'due'].forEach(function (k) { var el = document.getElementById('reminder-new-' + k); if (el) el.classList.toggle('req', !el.value.trim()); });
  if (!label.trim() || !due) { FB.status.show(fbT('Label and due date required.'), true); return; }
  postAction('reminder.create', { label: label.trim(), dueDate: due }).then(reminderSaved).then(function () {
    FB.status.show(fbT('Reminder added.'));
    setGroupOpen('', true); // it has no period: show it where it went
    resetAddRow();
    loadReminders(true);
  }).catch(function (err) { FB.status.show(fbT('Save failed: {error}', { error: (err && err.message || err) }), true); });
});

// ── Close Checklist tab — a foldable section per period, newest first ──────
// checkYears: one per period; items null until they are fetched. checkRows is
// what is on screen: each year's heading, then its steps when unfolded.
var checkYears = [], checkRows = [], checkLoad = 0;
var focusedCheckIdx = -1;
// Unfolded or not: what the user chose (kept in this browser), else what was
// decided when the year was first shown.
var checkOpen = {}, checkDefault = {};
try { checkOpen = JSON.parse(localStorage.getItem('fb.checklistOpen.' + COMPANY) || '{}') || {}; } catch (e) {}
function yearLeft(y) { return y.items ? y.items.filter(function (c) { return !c.pass; }).length : 0; }
function yearOpen(y) { return y.period_id in checkOpen ? !!checkOpen[y.period_id] : !!checkDefault[y.period_id]; }

function fetchYear(y) {
  return postAction('period.close_check', { periodId: y.period_id }).then(function (r) {
    if (!r || r.error || !r.data) throw new Error((r && r.error) || '');
    y.items = r.data.items.map(function (it) { return Object.assign({ period_id: y.period_id }, it); });
  }).catch(function (e) {
    y.items = [{ id: 'failed', period_id: y.period_id, label: fbT('Could not be checked'), detail: (e && e.message) || '', pass: false }];
  });
}

function loadChecklist(force, keep) {
  var tb = document.getElementById('checklist-body');
  if (!tb || (tb.dataset.loaded && !force)) return;
  if (!keep) {
    tb.innerHTML = '<tr><td colspan="5" class="pe-ro">' + esc(fbT('Loading…')) + '</td></tr>';
    checkRows = []; focusedCheckIdx = -1;
  }
  var mine = ++checkLoad;
  return postAction('period.list', {}).then(function (res) {
    if (res && res.error) throw new Error(res.error);
    var today = FB.util.today();
    var years = ((res && res.data) || []).slice().sort(function (a, b) { return String(a.start_date) < String(b.start_date) ? 1 : -1; })
      .map(function (p) { return { period_id: p.period_id, locked: !!p.locked, ended: String(p.end_date).slice(0, 10) < today, items: null }; });
    var lastLocked = years.filter(function (y) { return y.locked && y.ended; })[0];
    // Older locked years are fetched when they are unfolded.
    var now = years.filter(function (y) { return !y.locked || y === lastLocked || yearOpen(y); });
    return Promise.all(now.map(fetchYear)).then(function () {
      if (mine !== checkLoad) return; // a later load has taken over
      checkYears = years;
      // Unfolded to begin with: years with steps left. One that is finished
      // now stays open until the page is opened again.
      now.forEach(function (y) { if (!(keep && y.period_id in checkDefault)) checkDefault[y.period_id] = yearLeft(y) > 0; });
      layCheckRows();
      // After a step: on to the next thing left to do in that year, or the next.
      if (keep) {
        var todo = function (c) { return !c.year && !c.pass && c.action && c.action.key; };
        var at = checkRows.findIndex(function (c) { return c.period_id === keep.period_id && c.id === keep.id; });
        if (at >= 0 && checkRows[at].pass) {
          var next = checkRows.findIndex(function (c, i) { return i > at && c.period_id === keep.period_id && todo(c); });
          for (var n = years.findIndex(function (y) { return y.period_id === keep.period_id; }) - 1; next < 0 && n >= 0; n--) {
            next = checkRows.findIndex(function (c) { return c.period_id === years[n].period_id && todo(c); });
          }
          if (next >= 0) at = next;
        }
        focusedCheckIdx = at;
      }
      renderChecklist();
      if (keep) focusCheckRow();
      // Unfolded while this was loading.
      years.filter(function (y) { return yearOpen(y) && !y.items; }).forEach(fillYear);
    });
  }).catch(function (e) {
    if (mine !== checkLoad) return;
    FB.status.show(fbT('Failed to load close checklist: {error}', { error: (e && e.message || e) }), true);
    tb.innerHTML = '<tr><td colspan="5" class="pe-ro">' + esc(fbT('Failed to load.')) + '</td></tr>';
  });
}

function layCheckRows() {
  checkRows = [].concat.apply([], checkYears.map(function (y) {
    return [{ id: 'year', year: y, period_id: y.period_id }].concat(!yearOpen(y) ? [] : y.items || [{ id: 'loading', period_id: y.period_id, loading: true }]);
  }));
}

// Fetch a year's steps into the list; the cursor stays on the row it is on.
function relayCheck(on) {
  on = on || checkRows[focusedCheckIdx] || {};
  layCheckRows();
  focusedCheckIdx = checkRows.findIndex(function (r) { return r.period_id === on.period_id && r.id === on.id; });
  renderChecklist(); focusCheckRow();
}
function fillYear(y) { return fetchYear(y).then(function () { if (checkYears.indexOf(y) >= 0) relayCheck(); }); }

// Space, or a click on the heading. From a step, it folds the year the step is in.
function toggleYear(idx) {
  var c = checkRows[idx];
  if (!c) return;
  var y = checkYears.filter(function (x) { return x.period_id === c.period_id; })[0];
  checkOpen[y.period_id] = !yearOpen(y);
  try { localStorage.setItem('fb.checklistOpen.' + COMPANY, JSON.stringify(checkOpen)); } catch (e) {}
  relayCheck({ period_id: y.period_id, id: 'year' });
  if (checkOpen[y.period_id] && !y.items) fillYear(y);
}

function renderChecklist() {
  var tb = document.getElementById('checklist-body');
  if (!tb) return;
  tb.dataset.loaded = '1';
  if (!checkRows.length) {
    tb.innerHTML = '<tr><td colspan="5" class="pe-ro">' + esc(fbT('No periods yet. Add one under Periods.')) + '</td></tr>';
    return;
  }
  tb.innerHTML = checkRows.map(function (c, i) {
    var attrs = ' data-check-idx="' + i + '" tabindex="-1" class="' + (i === focusedCheckIdx ? 'ck-row-focused ' : '') + (c.year ? 'ck-first' : '') + '"';
    if (c.year) {
      var y = c.year, left = yearLeft(y), open = yearOpen(y);
      var state = !y.items ? '' : left ? esc(fbTn('{n} step left|{n} steps left', left)) : '<span class="ck-pass">✓</span> ' + esc(fbT('All done'));
      return '<tr' + attrs + ' aria-expanded="' + open + '" style="cursor:pointer"><td style="white-space:nowrap"><span aria-hidden="true">' + (open ? '▾' : '▸') + '</span> <b>' + esc(c.period_id) + '</b></td>'
        + '<td colspan="4">' + [state, y.locked ? esc(fbT('Locked')) : ''].filter(Boolean).join(' · ') + '</td></tr>';
    }
    if (c.loading) return '<tr' + attrs + '><td></td><td colspan="4" class="pe-ro">' + esc(fbT('Loading…')) + '</td></tr>';
    var word = c.pass ? fbT('Done') : fbT('Not done');
    var icon = '<span class="' + (c.pass ? 'ck-pass' : 'ck-fail') + '" title="' + esc(word) + '" aria-label="' + esc(word) + '">' + (c.pass ? '✓' : '✗') + '</span>';
    var action = '';
    if (c.kind === 'manual') {
      action = '<a class="fb-tag" data-act="period-check-attest" data-item="' + esc(c.id) + '" data-period="' + esc(c.period_id) + '" data-idx="' + i + '">'
        + esc(c.pass ? fbT('Not done') : fbT('Mark done')) + '</a>';
    } else if (c.action && c.action.key) {
      action = '<a class="fb-tag" data-act="period-check-run" data-idx="' + i + '">' + esc(c.action.label) + '</a>';
    }
    return '<tr' + attrs + '>'
      + '<td></td>'
      + '<td>' + esc(c.label) + '</td>'
      + '<td>' + icon + '</td>'
      + '<td><span class="ck-detail">' + esc(FB.date.inText(c.detail || '')) + '</span></td>'
      + '<td>' + action + '</td></tr>';
  }).join('');
}

// Year-end actions from the checklist. Each shows what it is about to book and
// asks first. ckAsk: a dialog whose go(api) returns a promise of the server's
// answer; an error stays in the dialog, done(data) gives the status text.
function ckAsk(c, o) {
  var busy = false;
  var go = function (api) {
    if (busy) return;
    var sent = o.go(api);
    if (!sent) return;
    busy = true;
    sent.then(function (r) {
      busy = false;
      if (r && r.error) { api.error(r.error); return; }
      api.close();
      FB.status.show(o.done((r && r.data) || {}));
      periodsList.load();
      loadChecklist(true, c);
    }).catch(function (e) { busy = false; api.error((e && e.message) || String(e)); });
  };
  var dlg = FB.modal.open({ title: o.title, body: '<form id="ck-form">' + o.body + (o.preview ? '<div id="ck-voucher">' + esc(fbT('Loading…')) + '</div>' : '') + '<input type="submit" hidden></form>', buttons: [
    { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
    { label: o.button, primary: true, onClick: go }
  ] });
  document.getElementById('ck-form').addEventListener('submit', function (e) { e.preventDefault(); go(dlg); });
  var f = document.querySelector('#ck-form input:not([type="submit"])');
  // The voucher as it will be booked, from the same code that books it.
  if (o.preview) {
    var nr = 0, box = document.getElementById('ck-voucher'), show = function () {
      var mine = ++nr, sent = o.preview();
      if (!sent) { box.innerHTML = ''; return; }
      sent.then(function (r) {
        if (mine !== nr) return; // the amount was changed again meanwhile
        if (r && r.error) { box.innerHTML = ''; dlg.error(r.error); return; }
        dlg.error(''); box.innerHTML = ckVouchers(r.data || {}, o.explain ? o.explain(r.data || {}) : '');
      }).catch(function (e) { if (mine === nr) { box.innerHTML = ''; dlg.error((e && e.message) || String(e)); } });
    }, timer = null;
    show();
    if (f) f.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(show, 250); });
  }
  if (f) { f.focus(); f.select(); }
  else { var main = document.querySelector('.fb-modal .btn-primary'); if (main) main.focus(); }
}
// Vouchers as { date, journal, description, lines }; "why" is a line under them.
function ckVouchers(d, why) {
  if (!(d.vouchers || []).length) return '<p>' + esc(fbT('Nothing to book.')) + '</p>';
  return FB.util.voucherTables(d.vouchers) + (why ? '<p><small>' + esc(why) + '</small></p>' : '');
}
function ckLine(label, value) { return '<div style="display:flex;justify-content:space-between;gap:24px;margin:4px 0"><span>' + esc(label) + '</span><span>' + value + '</span></div>'; }
function ckInput(id, label, value, type) {
  return '<label style="display:flex;gap:12px;align-items:center;justify-content:space-between;margin:10px 0"><span>' + esc(label) + '</span>'
    + '<input id="' + id + '" type="' + (type || 'text') + '"' + (type ? '' : ' data-amt') + ' value="' + (value == null ? '' : esc(String(value))) + '" style="width:150px;font-family:inherit;flex:none' + (type ? '' : ';text-align:right') + '"></label>';
}
// An amount of 0 or more, or null.
function ckAmount(id) {
  var v = document.getElementById(id).value;
  return /^\\d+(\\.\\d+)?$/.test(v) ? Number(v) : null;
}
// One period with some fields changed; the rest is sent as it is.
function patchPeriod(periodId, change) {
  return postAction('period.list', {}).then(function (res) {
    var p = ((res && res.data) || []).filter(function (x) { return x.period_id === periodId; })[0];
    if (!p) return { error: (res && res.error) || fbT('Period not found: {error}', { error: periodId }) };
    var attrs = p.tax_attrs || {};
    if (typeof attrs === 'string') { try { attrs = JSON.parse(attrs); } catch (x) { attrs = {}; } }
    var out = { period_id: p.period_id, period_name: p.period_id, start_date: String(p.start_date).slice(0, 10), end_date: String(p.end_date).slice(0, 10), locked: !!p.locked, tax_attrs: attrs };
    change(out);
    return postAction('period.upsert', { period: out });
  });
}

// Suppliers' bills and customers' invoices, in one step.
function bookOpen(asOf, dryRun) {
  return postAction('bill.book_open', { asOf: asOf, dryRun: dryRun }).then(function (res) {
    if ((res && res.error) || !(window.FB_ROUTES || []).some(function (r) { return r.key === 'receivables'; })) return res;
    return postAction('invoice.book_open', { asOf: asOf, dryRun: dryRun }).then(function (inv) {
      if (inv && inv.error) return inv;
      var d = res.data, i = inv.data;
      return { data: { vouchers: (d.vouchers || []).concat(i.vouchers || []), bills: (d.bills || []).concat((i.invoices || []).map(function (x) { return Object.assign({ customer: true, vendor_ref: String(x.invoice_number) }, x); })), booked: (d.booked || []).concat(i.booked || []) } };
    });
  });
}

function runCheckAction(idx) {
  var c = checkRows[idx];
  if (!c || !c.action) return;
  var a = c.action, amt = FB.util.fmtAmt;
  if (a.key === 'link') { location.href = a.href; return; }
  if (a.key === 'reminders') { showTab('reminders'); return; }
  if (a.key === 'book_open' || a.key === 'revalue') {
    var open = a.key === 'book_open';
    (open ? bookOpen(a.asOf, true) : postAction('fx.revaluation_post', { revalDate: a.asOf, dryRun: true })).then(function (res) {
      if (res && res.error) { FB.status.show(fbT('Could not load the preview: {error}', { error: res.error }), true); return; }
      var d = (res && res.data) || {};
      if (open) {
        var n = (d.bills || []).length;
        ckAsk(c, {
          title: fbT('Book open invoices on {date}?', { date: esc(a.asOf) }), button: fbT('Book them'),
          body: '<p>' + esc(fbTn('{n} open document will be booked, with its VAT in the last VAT period of the year:|{n} open documents will be booked, with their VAT in the last VAT period of the year:', n)) + '</p>'
            + (d.bills || []).map(function (b) {
              var credit = b.docType === 'credit_note';
              return ckLine((b.customer ? fbT('To receive') : fbT('To pay')) + ' · ' + (credit ? fbT('Credit note') + ' ' : '') + (b.vendor_ref || '') + ' · ' + (b.partner_name || '') + ' · ' + b.date, amt((credit ? -1 : 1) * b.remaining) + (b.currency ? ' ' + esc(b.currency) : ''));
            }).join(''),
          preview: function () { return Promise.resolve(res); },
          go: function () { return bookOpen(a.asOf, false); },
          done: function (r) { return fbTn('Booked {n} open document.|Booked {n} open documents.', (r.booked || []).length); }
        });
        return;
      }
      ckAsk(c, {
        title: fbT('Revalue balances in foreign currency on {date}?', { date: esc(a.asOf) }), button: fbT('Revalue'),
        body: '<p>' + esc(fbT('The balances are booked at the rates on that day. The difference is an exchange gain or loss.')) + '</p>'
          + (d.adjustments || []).filter(function (x) { return !x.error; }).map(function (x) {
            return ckLine(x.accountCode + ' ' + (x.accountName || '') + ' · ' + amt(x.foreignBalance) + ' ' + x.currency + (x.closingRate ? ' · ' + x.closingRate : ''), amt(x.fxGainLoss));
          }).join('') + '<b>' + ckLine(d.totalGainLoss < 0 ? fbT('Exchange loss') : fbT('Exchange gain'), amt(Math.abs(d.totalGainLoss))) + '</b>',
        preview: function () { return Promise.resolve(res); },
        go: function () { return postAction('fx.revaluation_post', { revalDate: a.asOf }); },
        done: function () { return fbT('Balances in foreign currency are revalued.'); }
      });
    }).catch(function (e) { FB.status.show(fbT('Could not load the preview: {error}', { error: (e && e.message || e) }), true); });
    return;
  }
  if (a.key === 'move_result') {
    ckAsk(c, {
      title: fbT('Move last year’s result?'), button: fbT('Move it'),
      body: '<p>' + esc(fbT('Last year’s result becomes part of retained earnings, so that this year’s result starts from zero.')) + '</p>',
      preview: function () { return postAction('period.move_result', { periodId: a.periodId, dryRun: true }); },
      go: function () { return postAction('period.move_result', { periodId: a.periodId }); },
      done: function () { return fbT('Last year’s result is moved.'); }
    });
    return;
  }
  if (a.key === 'move_vat') {
    ckAsk(c, {
      title: fbT('Move the VAT for {period}?', { period: esc(a.periodId) }), button: fbT('Move the VAT'),
      body: '<p>' + esc(fbT('Empties the VAT accounts into one: what you get back is a receivable, what you owe a debt. The year’s result and the VAT return don’t change.')) + '</p>',
      preview: function () { return postAction('period.move_vat', { periodId: a.periodId, dryRun: true }); },
      go: function () { return postAction('period.move_vat', { periodId: a.periodId }); },
      done: function () { return fbT('The VAT is moved.'); }
    });
    return;
  }
  if (a.key === 'set_attr') {
    ckAsk(c, {
      title: esc(a.title) + ' · ' + esc(a.periodId), button: fbT('Save'),
      body: '<p>' + esc(a.auto ? fbT('Worked out from {period}: {amount}. Enter another amount only if the tax authority decided otherwise; empty uses the one worked out.', { period: a.auto.period, amount: amt(a.auto.amount) }) : fbT('Row 4.16 in last year’s return; 0 if there was none.')) + '</p>' + ckInput('ck-amount', fbT('Amount'), a.value),
      go: function (api) {
        var v = ckAmount('ck-amount'), auto = a.auto && (!document.getElementById('ck-amount').value.trim() || Math.round(v) === a.auto.amount);
        if (v == null && !auto) { api.error(fbT('Enter an amount, 0 or more.')); return null; }
        // The amount worked out is not stored: it follows last year's books.
        return patchPeriod(a.periodId, function (p) { if (auto) delete p.tax_attrs[a.attr]; else p.tax_attrs[a.attr] = Math.round(v); });
      },
      done: function () { return fbT('Saved.'); }
    });
    return;
  }
  if (a.key === 'book_tax') {
    ckAsk(c, {
      title: fbT('Book the tax for {period}?', { period: esc(a.periodId) }), button: fbT('Book the tax'),
      body: ckLine(fbT('Result before tax'), amt(a.beforeTax))
        + (a.adjusted ? ckLine(fbT('Taxable result, after the tax return’s adjustments'), amt(a.taxable)) : '')
        + ckLine(fbT('Unused loss from earlier years'), a.loss == null ? esc(fbT('not entered')) : amt(-a.loss))
        + ckLine(a.banded ? fbT('Tax, {percent} % on average', { percent: a.percent }) : fbT('Tax at {percent} %', { percent: a.percent }), amt(a.suggested))
        + (a.booked ? ckLine(fbT('Booked already'), amt(a.booked)) : '')
        + (a.loss == null ? '<p>' + esc(fbT('If there is a loss from earlier years, enter it in the step above first: it lowers the tax.')) + '</p>' : '')
        + (a.note ? '<p>' + esc(a.note) + '</p>' : '')
        + ckInput('ck-amount', fbT('Tax for the year'), a.suggested)
        + '<p><small>' + esc(fbT('A suggestion: change it if your tax return gives another amount.')) + '</small></p>',
      preview: function () { var v = ckAmount('ck-amount'); return v == null ? null : postAction('period.book_tax', { periodId: a.periodId, amount: v, dryRun: true }); },
      go: function (api) {
        var v = ckAmount('ck-amount');
        if (v == null) { api.error(fbT('Enter an amount, 0 or more.')); return null; }
        return postAction('period.book_tax', { periodId: a.periodId, amount: v });
      },
      done: function (r) { return fbT('The tax for the year is {amount}.', { amount: amt(r.tax) }); }
    });
    return;
  }
  if (a.key === 'close_year') {
    ckAsk(c, {
      title: fbT('Close {period}?', { period: esc(a.periodId) }), button: fbT('Close the year'),
      body: '<p>' + esc(fbT('The year’s result goes from the income statement to equity on the balance sheet. The year stays open for changes until you lock it. Do the steps above first.')) + '</p>',
      preview: function () { return postAction('period.close', { periodId: a.periodId, dryRun: true }).then(function (r) { return r && r.data && r.data.closed === false ? { error: r.data.reason } : r; }); },
      explain: function (d) {
        var v = { net: amt(d.net), income: amt(d.income), costs: amt(d.costs), closed: amt(-d.moved) };
        return d.moved ? fbT('{net} = income {income} less costs {costs} less {closed} closed already', v) : fbT('{net} = income {income} less costs {costs}', v);
      },
      go: function () { return postAction('period.close', { periodId: a.periodId }).then(function (r) { return r && r.data && r.data.closed === false ? { error: r.data.reason } : r; }); },
      done: function () { return fbT('{period} is closed.', { period: a.periodId }); }
    });
    return;
  }
  if (a.key === 'lock_year' || a.key === 'unlock_year') {
    var lock = a.key === 'lock_year';
    ckAsk(c, {
      title: lock ? fbT('Lock {period}?', { period: esc(a.periodId) }) : fbT('Unlock {period}?', { period: esc(a.periodId) }),
      button: lock ? fbT('Lock the year') : fbT('Unlock the year'),
      body: '<p>' + esc(lock ? fbT('Nothing can be booked in a locked year. You can unlock it again.') : fbT('The steps left can then be done. Lock the year again afterwards.')) + '</p>',
      go: function () { return patchPeriod(a.periodId, function (p) { p.locked = lock; }); },
      done: function () { return lock ? fbT('{period} is locked.', { period: a.periodId }) : fbT('{period} is unlocked.', { period: a.periodId }); }
    });
    return;
  }
  if (a.key === 'add_year') {
    ckAsk(c, {
      title: fbT('Add the next year?'), button: fbT('Add it'),
      body: ckInput('ck-name', fbT('Name'), a.period_name, 'text') + ckInput('ck-start', fbT('Start date'), a.start_date, 'date') + ckInput('ck-end', fbT('End date'), a.end_date, 'date'),
      go: function (api) {
        var v = function (id) { return document.getElementById(id).value.trim(); };
        if (!v('ck-name') || !v('ck-start') || !v('ck-end')) { api.error(fbT('Name, start and end required')); return null; }
        return postAction('period.list', {}).then(function (res) {
          if (((res && res.data) || []).some(function (p) { return p.period_id === v('ck-name'); })) return { error: fbT('There is already a period named {name}.', { name: v('ck-name') }) };
          return postAction('period.upsert', { period: { period_id: v('ck-name'), start_date: v('ck-start'), end_date: v('ck-end') } });
        });
      },
      done: function () { return fbT('The next year is added.'); }
    });
  }
}
FB.keys.pageOn(document, 'click', function (e) {
  var link = e.target.closest('a[data-act="period-check-run"]');
  if (!link) return;
  e.preventDefault(); e.stopPropagation();
  runCheckAction(parseInt(link.dataset.idx, 10));
});

// Track focus on checklist rows (click / keyboard navigation).
FB.keys.pageOn(document, 'click', function (e) {
  var tr = e.target.closest('#checklist-body tr[data-check-idx]');
  if (tr) {
    focusedCheckIdx = parseInt(tr.dataset.checkIdx, 10);
    renderChecklist();
    if (checkRows[focusedCheckIdx].year) toggleYear(focusedCheckIdx); // the whole heading folds
  }
});

// ~ or the link marks a step done that only the user can know about, and
// takes it back. Kept with the period (tax_attrs.checklist).
function toggleCheck(idx) {
  var c = checkRows[idx];
  if (!c || c.kind !== 'manual') { FB.status.show(fbT('Only steps with “Mark done” can be ticked by hand.'), true); return; }
  var on = !c.pass;
  patchPeriod(c.period_id, function (p) {
    p.tax_attrs.checklist = p.tax_attrs.checklist || {};
    if (on) p.tax_attrs.checklist[c.id] = true; else delete p.tax_attrs.checklist[c.id];
  }).then(function (r) {
    if (r && r.error) { FB.status.show(fbT('Write failed: {error}', { error: r.error }), true); return; }
    FB.status.show(on ? fbT('Marked done.') : fbT('No longer marked done.'));
    loadChecklist(true, { period_id: c.period_id, id: c.id });
  }).catch(function (err) { FB.status.show(fbT('Write failed: {error}', { error: (err && err.message || err) }), true); });
}

// Chip click handler for manual attestation (~ toggle verb).
FB.keys.pageOn(document, 'click', function (e) {
  var chip = e.target.closest('a[data-act="period-check-attest"]');
  if (!chip) return;
  e.preventDefault(); e.stopPropagation();
  var idx = parseInt(chip.dataset.idx, 10);
  if (!isNaN(idx)) toggleCheck(idx);
});

// ~ keyboard binding for the Close Checklist tab.
if (window.FB && FB.keys) {
  FB.keys.register('fiscal-checklist', {
    active: function () {
      var el = document.getElementById('tab-checklist');
      return !!(el && el.classList.contains('active'));
    },
    bindings: [
      { key: '~', mode: 'NORMAL', hint: 'done / not done',
        run: function () {
          if (focusedCheckIdx < 0) { FB.status.show(fbT('Select a row first.'), true); return; }
          toggleCheck(focusedCheckIdx);
        } },
      // Enter runs a year-end step's action (Book open invoices, Close the
      // year) on the focused row.
      { key: 'Enter', mode: 'NORMAL', hint: 'run step',
        when: function () { var c = checkRows[focusedCheckIdx]; return !!(c && c.action && c.action.key); },
        run: function () { runCheckAction(focusedCheckIdx); } }
    ]
  });
}

// j/k navigation for the checklist tab (focus rows).
if (window.FB && FB.keys) {
  FB.keys.register('fiscal-checklist-nav', {
    active: function () {
      var el = document.getElementById('tab-checklist');
      return !!(el && el.classList.contains('active'));
    },
    bindings: [
      { key: ' ', mode: 'NORMAL', hint: 'fold / unfold the year', when: function () { return !!checkRows[focusedCheckIdx]; }, run: function () { toggleYear(focusedCheckIdx); } },
      { key: 'j', mode: 'NORMAL', hint: 'next', run: function () { moveCheckFocus(1); } },
      { key: 'k', mode: 'NORMAL', hint: 'prev', run: function () { moveCheckFocus(-1); } }
    ]
  });
}
function moveCheckFocus(delta) {
  if (!checkRows.length) return;
  focusedCheckIdx = Math.max(0, Math.min(checkRows.length - 1, (focusedCheckIdx < 0 ? 0 : focusedCheckIdx + delta)));
  renderChecklist();
  focusCheckRow();
}
function focusCheckRow() {
  var tr = document.querySelector('#checklist-body tr[data-check-idx="' + focusedCheckIdx + '"]');
  if (tr) tr.focus();
}

showTab(/[?&]tab=reminders(&|$)/.test(location.search) ? 'reminders' : 'periods');   // back from a page opened there
</script>
</body>
</html>`;
}

module.exports = { handleCalendarPage };
