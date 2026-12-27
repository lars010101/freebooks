'use strict';
const { J } = require('../html');
// accounting.js — IA restructure 2 (2026-08-27).
// Split out from master-data.js: Chart of Accounts, Tax Codes (VAT + WHT
// merged into one tab), Journals, Cost/Profit Centers. Partners moved to
// payables; Exchange Rates moved to exchange-rates.js.
const { t, current: currentLang } = require('../i18n');   // #333
const { taxLabelFor } = require('../jurisdiction-packs');
const { makeQuery, commonStyle, navBar, layoutEnd, getRelevanceFlags } = require('./common');

async function handleAccountingPage(req, res) {
  const { company } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    res.send(buildAccountingPage(company, flags));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildAccountingPage(company, flags) {
  // The centers tab exists only while centers are turned on in Settings.
  const centersOn = !!(flags && flags.centersEnabled);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Accounting')} - freeBooks</title>
${commonStyle()}
<style>
  /* .tabs/.tab/.tab-panel now in common.css (2026-09-09). */
  table.edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; white-space:nowrap; }
  table.edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; white-space:nowrap; }
  table.edit-table input[type=text], table.edit-table input[type=date], table.edit-table select { width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; background:var(--surface); color:var(--text); }
  table.edit-table .ro { background:var(--bg); color:var(--text-muted); padding:4px 6px; border-radius:3px; display:block; }
  .dirty-val { color:var(--warning); }
  tr.row-editing > td { background:var(--warning-bg); }
  .row-actions { white-space:nowrap; text-align:right; }
  .type-badge { display:inline-block; padding:1px 7px; border-radius:3px; font-size:0.75rem; font-weight:600; }
  .subhead { font-size:0.875rem; font-weight:700; color:var(--text); margin:18px 0 6px; }
  .subhead:first-child { margin-top:0; }
  /* Integrity tab — fetched report fragment, not FB.list (nothing to edit).
     Sits flush on the page, no wrapping card — same as Payables' Aging/
     Control embeds and every FB.list table (docs/UI.md "A report fragment
     embedded in a host page sits flush"): header cell 6px 6px, body cell
     4px 6px, no table margin, so the headers start at the same x/y as a
     sibling table's. Converted 2026-11-22 from the 2026-09-17 QBO/Xero
     white card. Screen-only — print/PDF use the standalone report's CSS.
     the ia-restructure-3 spec §3.3. */
  .rpt-embed { display:block; }
  .rpt-embed .page { padding:0; max-width:none; }
  .rpt-embed .header { display:none; } /* period/company header — redundant with this page's own H1 */
  .rpt-embed table { width:100%; border-collapse:collapse; }
  .rpt-embed th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  .rpt-embed td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:top; color:var(--text); }
  /* Numeric columns (RE roll-forward): header aligns with its right-aligned
     figures — the report's own th.num/td.num rules don't survive the
     fragment extraction, same mirror as reports-hub.js. */
  .rpt-embed th.num { text-align:right; }
  .rpt-embed td.num { text-align:right; font-variant-numeric:tabular-nums; }
  /* .doc-link's own rule lives in the report's <style> (render.js htmlPage())
     — stripped along with the rest of <head> by the DOMParser fragment
     extraction below (only .page's markup survives). Without a mirror here
     the class carries no CSS: browser-default blue underline. */
  .rpt-embed .doc-link { color:var(--accent-text); text-decoration:none; font-weight:500; }
  .rpt-embed .doc-link:hover { text-decoration:underline; }
  .rpt-embed .footer { margin-top:24px; padding-top:12px; border-top:1px solid var(--border); font-size:0.75rem; color:var(--text-muted); }
  .rpt-embed-msg { padding:1rem 0; color:var(--text-muted); }
</style>
</head>
<body>${navBar(company, 'accounting')}
<div class="page page-wide">
  <div class="header" style="display:flex;justify-content:space-between;align-items:center">
    <h1>📊 ${t('Accounting')}</h1>
    <a class="fb-tag" href="/${encodeURIComponent(company)}/start" title="${t('Import your books from another program, or enter opening balances')}">${t('Get your books in')}</a>
  </div>

  <div class="tabs">
    <div class="tab active" data-onclick="showTab('coa')">${t('Chart of Accounts')}<span id="tab-dot-coa" title="${t('Unsaved changes')}" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" id="tab-taxcodes-label" data-onclick="showTab('taxcodes')">${t('Tax Codes')}<span id="tab-dot-taxcodes" title="${t('Unsaved changes')}" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" data-onclick="showTab('journals')">${t('Journals')}<span id="tab-dot-journals" title="${t('Unsaved changes')}" style="display:none;color:var(--warning)"> ●</span></div>
    ${centersOn ? `<div class="tab" data-onclick="showTab('centers')">${t('Cost/Profit Centers')}<span id="tab-dot-centers" title="${t('Unsaved changes')}" style="display:none;color:var(--warning)"> ●</span></div>` : ''}
    <div class="tab" data-onclick="showTab('rules')">${t('Booking rules')}<span id="tab-dot-rules" title="${t('Unsaved changes')}" style="display:none;color:var(--warning)"> ●</span></div>
    <div class="tab" data-onclick="showTab('integrity')">${t('Integrity')}<span id="tab-dot-integrity" title="${t('Integrity checks failing')}" style="display:none;color:var(--danger)"> ●</span></div>
  </div>

  <!-- COA TAB -->
  <div id="tab-coa" class="tab-panel active">
    <p id="coa-missing" style="margin:0 0 12px" hidden></p>
    <table class="edit-table" id="coa-table">
      <thead><tr><th>${t('Code')}</th><th>${t('Account Name')}</th><th>${t('Type')}</th><th>${t('Subtype')}</th><th>${t('CF Category')}</th><th>${t('Active')}</th><th>${t('Default')}</th><th>${t('Start')}</th><th></th></tr></thead>
      <tbody id="coa-body"></tbody>
    </table>
  </div>

  <!-- TAX CODES TAB (merged: VAT/GST + WHT in one grid) -->
  <div id="tab-taxcodes" class="tab-panel">
    <table class="edit-table" id="taxcodes-table">
      <thead><tr><th style="width:50px">${t('Type')}</th><th style="width:60px">${t('Code')}</th><th>${t('Description')}</th><th style="width:55px">${t('Rate %')}</th><th style="width:70px">${t('In Acct')}</th><th style="width:70px">${t('Out Acct / WHT')}</th><th style="width:50px;text-align:center">${t('RC')}</th><th style="width:80px" title="${t('VAT codes: sales net,sales VAT/purchase net,purchase VAT (blank = not reported). SE25: 05,10/,48 · EU services RC: ,30/21,48 · export: 36/')}">${t('Report Box')}</th><th style="width:50px;text-align:center">${t('Active')}</th><th></th></tr></thead>
      <tbody id="taxcodes-body"></tbody>
    </table>
    <p id="taxcodes-missing" style="margin-top:16px" hidden></p>
  </div>

  <!-- JOURNALS TAB -->
  <div id="tab-journals" class="tab-panel">
    <table class="edit-table" id="journals-table">
      <thead><tr><th>${t('Code')}</th><th>${t('Name')}</th><th style="text-align:center">${t('Active')}</th><th></th></tr></thead>
      <tbody id="journals-body"></tbody>
    </table>
  </div>

  <!-- COST/PROFIT CENTERS TAB -->
  <div id="tab-centers" class="tab-panel">
    <table class="edit-table" id="centers-table">
      <thead><tr><th>${t('Center ID')}</th><th>${t('Name')}</th><th>${t('Type')}</th><th>${t('Profit Center')}</th><th style="text-align:center">${t('Active')}</th><th></th></tr></thead>
      <tbody id="centers-body"></tbody>
    </table>
  </div>

  <!-- BOOKING RULES TAB (#326) — how an uploaded statement's lines are booked by their text -->
  <div id="tab-rules" class="tab-panel">
    <table class="edit-table" id="rules-table">
      <thead><tr><th>${t('Applies to')}</th><th>${t('Text')}</th><th>${t('Match')}</th><th>${t('Amount')}</th><th>${t('Book to')}</th>${centersOn ? `<th>${t('Center')}</th>` : ''}<th style="text-align:center">${t('Active')}</th><th></th></tr></thead>
      <tbody id="rules-tbody"></tbody>
    </table>
  </div>

  <!-- INTEGRITY TAB — fetched report fragment (report?type=integrity), not
       FB.list: nothing here to edit/add/delete. the ia-restructure-3 spec §3.3 -->
  <div id="tab-integrity" class="tab-panel">
    <div id="integrity-body" class="rpt-embed"><p class="rpt-embed-msg">${t('Loading…')}</p></div>
  </div>

</div>

<script>
var COMPANY = ${J(company)};
var CENTERS_ON = ${centersOn ? 'true' : 'false'};
// In the order the tabs are drawn: showTabFinish matches them by position.
var TABS = ['coa','taxcodes','journals'].concat(CENTERS_ON ? ['centers'] : [], ['rules','integrity']);
${require('./bank-rules').rulesTabJS()}
var CF_OPTS = ['','Cash','Op-WC','Operating','Tax','Investing','Financing','NonCash','Excluded'];
var TAX_LABEL = ${J(t(taxLabelFor(flags && flags.jurisdiction)))};

// ========== DIRTY STATE MANAGER ==========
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
  document.querySelectorAll('.tab').forEach(function(el,i){ el.classList.toggle('active', TABS[i]===t); });
  document.querySelectorAll('.tab-panel').forEach(function(el){ el.classList.remove('active'); });
  document.getElementById('tab-'+t).classList.add('active');
  // Persist last-active tab.
  try { sessionStorage.setItem('accounting-last-tab', t); } catch(e) {}
  if (!tabLoaded[t]) {
    tabLoaded[t] = true;
    if (t === 'coa') {
      var coaLoaded = loadCoa();
      // Deep-linked from search (global-search-spec.md's account→list follow-up)
      // — pre-filter to the matched row once data is in, reusing the same
      // applyFilterExpr() qualifier grammar the ≡ column filters already use.
      var coaFilter = new URLSearchParams(window.location.search).get('filter');
      if (coaFilter && coaLoaded && coaLoaded.then) coaLoaded.then(function () { coaList.applyFilterExpr('account_code:' + coaFilter); });
    }
    if (t === 'taxcodes') loadTaxCodes();
    if (t === 'journals') loadJournals();
    if (t === 'centers') loadCenters();
    if (t === 'rules') rulesList.load();
  }
  // Integrity re-fetches on every visit (not just the first) — cheap, and the
  // globally-selected period may have changed since the tab was last shown.
  if (t === 'integrity') loadIntegrity();
  updateDownloadHooks(t);
}

// Feed the unified topbar download icon (ia-restructure-3-spec.md §6.3) —
// only Integrity is a "report" here (Chart of Accounts/Tax Codes/Journals/
// Centers are editable registers, not reports, and stay without one).
function updateDownloadHooks(t) {
  if (t === 'integrity') {
    window.__fbDownloadPdfUrl = function () {
      var s = window.FB && FB.period ? FB.period.get() : {};
      if (!s.start || !s.end) return null;
      return '/api/' + COMPANY + '/report?type=integrity&start=' + encodeURIComponent(s.start) + '&end=' + encodeURIComponent(s.end);
    };
    window.__fbDownloadCsv = function () {
      var body = document.getElementById('integrity-body');
      var tables = body ? body.querySelectorAll('table') : [];
      if (!tables.length) return null;
      var lines = [];
      tables.forEach(function (tbl) {
        tbl.querySelectorAll('tr').forEach(function (tr) {
          var cells = Array.from(tr.querySelectorAll('th,td'));
          if (cells.length) lines.push(cells.map(function (c) { return '"' + c.textContent.trim().replace(/"/g, '""') + '"'; }).join(','));
        });
        lines.push('');
      });
      var s = window.FB && FB.period ? FB.period.get() : {};
      return { filename: 'integrity_' + (s.start || '') + '_' + (s.end || '') + '.csv', csv: lines.join('\\n') };
    };
  } else {
    window.__fbDownloadPdfUrl = null;
    window.__fbDownloadCsv = null;
  }
}

// ========== INTEGRITY — fetched report fragment, not FB.list ==========
// Same fetch-and-extract technique as reports-hub.js (the ia-restructure-3 spec
// §1/§3.3): fetch the standalone report page, pull out its .page element via
// DOMParser, inject the markup — no iframe. Uses the globally-selected period
// (FB.period) even though this page's dateRelevance is 'none' for its other
// tabs; the integrity() / integrity_extended() checks are period-range checks
// and need a start/end regardless.
function loadIntegrity() {
  var body = document.getElementById('integrity-body');
  if (!body) return;
  var st = (window.FB && FB.period) ? FB.period.get() : {};
  var start = st.start, end = st.end;
  var dot = document.getElementById('tab-dot-integrity');
  if (!start || !end) {
    body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Select a period first.')) + '</p>';
    return;
  }
  body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Loading…')) + '</p>';
  fetch('/api/' + COMPANY + '/report?type=integrity&start=' + encodeURIComponent(start) + '&end=' + encodeURIComponent(end))
    .then(function(r) {
      var ct = r.headers.get('content-type') || '';
      return r.text().then(function(text) { return { ok: r.ok, ct: ct, text: text }; });
    })
    .then(function(r) {
      if (!r.ok || r.ct.indexOf('application/json') === 0) {
        var msg = fbT('Load failed');
        try { msg = JSON.parse(r.text).error || msg; } catch(e) {}
        body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(msg) + '</p>';
        return;
      }
      var doc = new DOMParser().parseFromString(r.text, 'text/html');
      var pageEl = doc.querySelector('.page');
      if (!pageEl) { body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Report returned no content.')) + '</p>'; return; }
      body.innerHTML = pageEl.outerHTML;
      // Dot indicator — a failing check, not "unsaved edits" (the dot's usual
      // meaning on this page's other four tabs). Reused mechanism, distinct
      // color (red vs. the amber dirty-dot) to reduce that ambiguity a little;
      // fully resolving it is an open question (spec §5 item 2).
      var anyFail = Array.from(body.querySelectorAll('td')).some(function(td) { return td.textContent.trim() === 'FAIL'; });
      if (dot) dot.style.display = anyFail ? '' : 'none';
    })
    .catch(function(err) {
      body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(fbT('Load failed: {error}', { error: err && err.message ? err.message : fbT('network error') })) + '</p>';
    });
}
if (window.FB && FB.period) {
  FB.period.onChange(function () {
    var active = document.querySelector('.tab-panel.active');
    if (active && active.id === 'tab-integrity') loadIntegrity();
  });
}

function showMsg(id, msg, isErr) {
  if (window.FB && FB.status) FB.status.show(msg, isErr);
}

// ========== COA — FB.list ==========
var CF_CATS_COA = ['','Cash','Op-WC','Operating','Tax','Investing','Financing','NonCash','Excluded'];
var ACCT_TYPES = [{value:'Asset',label:fbT('Asset')},{value:'Liability',label:fbT('Liability')},{value:'Equity',label:fbT('Equity')},{value:'Revenue',label:fbT('Revenue')},{value:'Expense',label:fbT('Expense')},{value:'Closing',label:fbT('Closing')}];
var SUBTYPES = ['',{value:'Cash and Equivalents',label:fbT('Cash and Equivalents')},{value:'Cost of Goods Sold',label:fbT('Cost of Goods Sold')},{value:'Cost of Revenue',label:fbT('Cost of Revenue')},{value:'Current Assets',label:fbT('Current Assets')},{value:'Current Liabilities',label:fbT('Current Liabilities')},{value:'Depreciation',label:fbT('Depreciation')},{value:'Equity',label:fbT('Equity')},{value:'Financial Assets',label:fbT('Financial Assets')},{value:'Financial Items',label:fbT('Financial Items')},{value:'Intangible Assets',label:fbT('Intangible Assets')},{value:'Net Result',label:fbT('Net Result')},{value:'Non-current Assets',label:fbT('Non-current Assets')},{value:'Non-current Liabilities',label:fbT('Non-current Liabilities')},{value:'Operating Expenses',label:fbT('Operating Expenses')},{value:'Other Income',label:fbT('Other Income')},{value:'Personnel Costs',label:fbT('Personnel Costs')},{value:'Revenue',label:fbT('Revenue')},{value:'Tangible Assets',label:fbT('Tangible Assets')},{value:'Tax',label:fbT('Tax')}];

var coaList = FB.list.create({
  keysId: 'md-coa',
  newHint: 'new account',
  active: function() { var p = document.getElementById('tab-coa'); return !!(p && p.classList.contains('active')); },
  tbody: 'coa-body',
  companyId: function() { return COMPANY; },
  columns: [
    { field: 'account_code', type: 'text', required: true, width: 80, ro: 'saved', hint: 'account' },
    { field: 'account_name', type: 'text', required: true, width: 200 },
    { field: 'account_type', type: 'select', required: true, width: 90, options: ACCT_TYPES, filterType: 'list', display: function(v) { return esc(fbT(v || '')); } },
    { field: 'account_subtype', type: 'select', width: 140, options: SUBTYPES, nullable: true, filterType: 'list', display: function(v) { return esc(v ? fbT(v) : ''); } },
    { field: 'cf_category', type: 'select', width: 100, options: CF_CATS_COA, nullable: true, filterType: 'list', hint: 'cf' },
    { field: 'is_active', type: 'checkbox', align: 'center',
      display: function(v) { return v ? fbT('Yes') : fbT('No'); } },
    { field: 'default_role', type: 'select', width: 70, nullable: true, align: 'center',
      options: ['', 'AP', 'Expense', 'FX Gain/Loss', 'Cash', 'Write-off', 'Discount received', 'Bank charges', 'AR', 'Sales'],
      display: function(v) { return v ? v : '—'; } },
    { field: 'effective_from', type: 'date', width: 100, filterType: 'date' }
  ],
  blank: function() { return { account_code: '', account_name: '', account_type: 'Asset', account_subtype: null, cf_category: null, is_active: true, default_role: null, effective_from: '' }; },
  isBlank: function(b) { return !b.account_code && !b.account_name; },
  same: function(b, s) {
    return b.account_name === s.account_name && b.account_type === s.account_type
      && (b.account_subtype || null) === (s.account_subtype || null)
      && (b.cf_category || null) === (s.cf_category || null)
      && b.is_active === !!s.is_active
      && (b.default_role || null) === (s.default_role || null)
      && (b.effective_from || '') === (s.effective_from || '');
  },
  validate: function(d) { return (d.account_code && d.account_name && d.account_type) ? null : fbT('Code, name and type required'); },
  firstField: function(isNew) { return isNew ? 'account_code' : 'account_name'; },
  track: 'account',
  filter: function(a, q) {
    q = q.toLowerCase();
    return (a.account_code || '').toLowerCase().indexOf(q) >= 0 || (a.account_name || '').toLowerCase().indexOf(q) >= 0;
  },
  list: { url: function() { return '/api/' + COMPANY + '/accounts'; },
    map: function(a) { return { account_code: a.account_code, account_name: a.account_name, account_type: a.account_type, account_subtype: a.account_subtype || null, cf_category: a.cf_category || null, is_active: a.is_active === true, default_role: a.default_role || null, effective_from: (a.effective_from || '').toString().slice(0, 10), _key: a.account_code }; } },
  save: { action: 'coa.upsert',
    body: function(d) { return { account: { account_code: d.account_code, account_name: d.account_name, account_type: d.account_type, account_subtype: d.account_subtype || null, cf_category: d.cf_category || null, is_active: !!d.is_active, default_role: d.default_role || null, effective_from: d.effective_from || null } }; },
    focusKey: function(d) { return d._isNew ? d.account_code : d._key; } },
  del: { action: 'coa.delete',
    body: function(d) { return { accountCode: d._key }; },
    confirm: function(d) { return fbT('Delete account "{code}"? This will fail if the account has transactions.', { code: d.account_code }); } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-coa');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('coa'); else resetDirty('coa');
  }
});

function loadCoa(focusKey) { _missingDefaults(); return coaList.load(focusKey); }

// Accounts with no subtype or cash flow category that the country pack knows by
// number (an import leaves them blank): a line above the list, only when there are any.
function _missingDefaults() {
  var el = document.getElementById('coa-missing');
  taxPost('coa.defaults.missing').then(function(r) {
    var list = r.accounts; el.hidden = !list.length;
    if (!list.length) return;
    el.innerHTML = esc(fbTn('{n} account has no subtype or cash flow category.|{n} accounts have no subtype or cash flow category.', list.length)) + ' <button type="button" class="btn-sm" id="coa-fill">' + esc(fbT('Fill in…')) + '</button>';
    document.getElementById('coa-fill').onclick = function() {
      var cell = 'style="text-align:left;padding:4px 12px 4px 0;border-bottom:1px solid var(--border)"';
      FB.modal.open({
        title: fbT('Fill in what is missing?'),
        body: '<p>' + esc(fbT('By account number, from the country’s rules. Only blanks are filled in, and every account can be changed afterwards.')) + '</p>'
          + '<div style="max-height:50vh;overflow:auto"><table style="width:100%;border-collapse:collapse"><thead><tr><th ' + cell + '>' + esc(fbT('Account')) + '</th><th ' + cell + '>' + esc(fbT('Subtype')) + '</th><th ' + cell + '>' + esc(fbT('CF Category')) + '</th></tr></thead><tbody>'
          + list.map(function(a) { return '<tr><td ' + cell + '>' + esc(a.account_code + ' ' + a.account_name) + '</td><td ' + cell + '>' + esc(a.account_subtype ? fbT(a.account_subtype) : '') + '</td><td ' + cell + '>' + esc(a.cf_category || '') + '</td></tr>'; }).join('')
          + '</tbody></table></div>',
        buttons: [
          { label: fbT('Cancel'), onClick: function(m) { m.close(); } },
          { label: fbT('Fill in'), primary: true, onClick: function(m) {
            taxPost('coa.defaults.fill').then(function(done) {
              m.close(); FB.status.show(fbTn('{n} account filled in|{n} accounts filled in', done.accounts.length)); loadCoa();
            }).catch(function(e) { m.error(e.message); });
          } }
        ]
      });
    };
  }).catch(function() { el.hidden = true; });
}

// ========== TAX CODES — merged VAT/GST + WHT in one FB.list =========
// One grid, one tbody. Rows carry a 'type' field ('vat' or 'wht') that drives:
// - which account columns are editable (In Acct + RC read-only for WHT,
//   Out Acct / WHT read-only for VAT)
// - which backend action save/del routes to (vat.codes.* vs wht.codes.*)
// The 'code' field maps to vat_code or wht_code on the backend.
var TAX_TYPES = [{ value: 'vat', label: 'VAT' }, { value: 'wht', label: 'WHT' }];
var _taxCfg = {
  keysId: 'acct-taxcodes',
  newHint: 'new tax code',
  active: function() { var p = document.getElementById('tab-taxcodes'); return !!(p && p.classList.contains('active')); },
  tbody: 'taxcodes-body',
  companyId: function() { return COMPANY; },
  columns: [
    { field: 'type', type: 'select', width: 50, options: TAX_TYPES, filterType: 'list',
      display: function(v, d) {
        if (!d._dirty) return esc(v === 'wht' ? 'WHT' : TAX_LABEL);
        return esc(v === 'wht' ? 'WHT' : 'VAT');
      },
      ro: 'saved'
    },
    { field: 'code', type: 'text', width: 60, required: true, ro: 'saved', hintLoads: ['vat', 'wht'], hint: function (v, r) { return r.type === 'wht' ? FB.hint.wht(v) : FB.hint.vat(v); } },
    { field: 'description', type: 'text', width: 160 },
    { field: 'rate', type: 'number', step: '0.01', width: 55, filterType: 'amount' },
    { field: 'in_acct', type: 'text', width: 70, hint: 'account',
      ro: function(d) { return d.type === 'wht'; },
      display: function(v, d) { return d.type === 'wht' ? '' : esc(v || ''); } },
    { field: 'out_wht_acct', type: 'text', width: 70, hint: 'account',
      ro: function(d) { return d.type !== 'wht'; },
      display: function(v, d) { return d.type === 'wht' ? esc(v || '') : esc(v || ''); } },
    { field: 'is_reverse_charge', type: 'checkbox', align: 'center',
      ro: function(d) { return d.type === 'wht'; },
      display: function(v, d) { return d.type === 'wht' ? '\u2014' : (v ? fbT('Yes') : fbT('No')); } },
    { field: 'report_box', type: 'text', width: 80 },
    { field: 'is_active', type: 'checkbox', align: 'center',
      display: function(v) { return v ? fbT('Yes') : fbT('No'); } }
  ],
  blank: function() { return { type: 'vat', code: '', description: '', rate: 0, in_acct: '', out_wht_acct: '', is_reverse_charge: false, report_box: '', is_active: true }; },
  isBlank: function(b) { return !b.code && !b.description; },
  same: function(b, s) {
    return b.type === s.type && b.description === (s.description || '') && b.rate === (s.rate || 0)
      && b.in_acct === (s.in_acct || '') && b.out_wht_acct === (s.out_wht_acct || '')
      && b.report_box === (s.report_box || '') && b.is_reverse_charge === !!s.is_reverse_charge && b.is_active === !!s.is_active;
  },
  validate: function(d) { return d.code ? null : fbT('Code required'); },
  firstField: function(isNew) { return isNew ? 'code' : 'description'; },
  track: 'tax-code',
  // Load from BOTH endpoints, merge into one row set (list.fetch is supported
  // by FB.list for multi-source registers).
  list: { fetch: function() { return _loadTaxCodes(); },
    map: function(r) { return r; } },
  // Save/del: FB.list calls post(cfg.save.action, cfg.save.body(d)) — the action
  // string is read from the config object at call time. We mutate _taxCfg.save.action
  // / _taxCfg.del.action per-row in onSaveStart / confirm() to route correctly.
  save: { action: 'vat.codes.upsert',
    body: function(d) {
      if (d.type === 'wht') {
        return { whtCode: { wht_code: d._isNew ? d.code : d._key.replace(/^wht:/, ''), description: d.description || null, rate: d.rate || 0, wht_account: d.out_wht_acct || null, report_box: d.report_box || null, is_active: !!d.is_active } };
      }
      return { vatCode: { vat_code: d._isNew ? d.code : d._key.replace(/^vat:/, ''), description: d.description || null, rate: d.rate || 0, input_account: d.in_acct || null, output_account: d.out_wht_acct || null, report_box: d.report_box || null, is_reverse_charge: !!d.is_reverse_charge, is_active: !!d.is_active } };
    },
    focusKey: function(d) { return d._key; },
    onSaveStart: function(d) {
      _taxCfg.save.action = d.type === 'wht' ? 'wht.codes.upsert' : 'vat.codes.upsert';
    } },
  del: { action: 'vat.codes.delete',
    body: function(d) {
      if (d.type === 'wht') return { whtCode: d._key.replace(/^wht:/, '') };
      return { vatCode: d._key.replace(/^vat:/, '') };
    },
    confirm: function(d) {
      _taxCfg.del.action = d.type === 'wht' ? 'wht.codes.delete' : 'vat.codes.delete';
      return fbT('Delete tax code "{code}"?', { code: d.code });
    },
    deleted: fbT('Deleted') },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-taxcodes');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('taxcodes'); else resetDirty('taxcodes');
  }
};
var taxCodesList = FB.list.create(_taxCfg);

function _loadTaxCodes() {
  return Promise.all([
    fetch('/api/' + COMPANY + '/vat-codes').then(function(r) { return r.json(); }),
    fetch('/api/' + COMPANY + '/wht-codes').then(function(r) { return r.json(); })
  ]).then(function(results) {
    var vatRows = Array.isArray(results[0]) ? results[0] : (results[0].rows || []);
    var whtRows = Array.isArray(results[1]) ? results[1] : (results[1].rows || []);
    var merged = [];
    for (var i = 0; i < vatRows.length; i++) {
      var v = vatRows[i];
      merged.push({
        type: 'vat', code: v.vat_code, description: v.description || '', rate: v.rate || 0,
        in_acct: v.vat_account_input || v.input_account || '', out_wht_acct: v.vat_account_output || v.output_account || '',
        is_reverse_charge: !!v.is_reverse_charge, report_box: v.report_box || '', is_active: !!v.is_active,
        _key: 'vat:' + v.vat_code
      });
    }
    for (var j = 0; j < whtRows.length; j++) {
      var w = whtRows[j];
      merged.push({
        type: 'wht', code: w.wht_code, description: w.description || '', rate: w.rate || 0,
        in_acct: '', out_wht_acct: w.wht_account || '',
        is_reverse_charge: false, report_box: w.report_box || '', is_active: !!w.is_active,
        _key: 'wht:' + w.wht_code
      });
    }
    return merged;
  });
}

function loadTaxCodes(focusKey) { taxCodesList.load(focusKey); _missingTaxCodes(); }

// The country pack's codes this company doesn't have: a line below the list,
// only when there are any.
function _missingTaxCodes() {
  var el = document.getElementById('taxcodes-missing');
  taxPost('vat.codes.missing').then(function(r) {
    el.hidden = !r.codes.length;
    if (!r.codes.length) return;
    el.innerHTML = esc(fbT('In the country pack but not here: {list}.', { list: r.codes.join(', ') })) + ' <button type="button" class="btn-sm" id="taxcodes-add">' + esc(fbT('Add them')) + '</button>';
    document.getElementById('taxcodes-add').onclick = function() {
      this.disabled = true;
      taxPost('vat.codes.add_missing').then(function(done) {
        FB.status.show(fbTn('{n} tax code added|{n} tax codes added', done.codes.length));
        loadTaxCodes();
      }).catch(function(e) { FB.status.show(e.message, true); _missingTaxCodes(); });
    };
  }).catch(function() { el.hidden = true; });
}
function taxPost(action) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: action, companyId: COMPANY }) })
    .then(function(r) { return r.json(); })
    .then(function(j) { if (j.error) throw new Error(j.error); return j.data; });
}


// ========== JOURNALS — FB.list ==========
var journalsList = FB.list.create({
  keysId: 'md-journals',
  newHint: 'new journal',
  active: function() { var p = document.getElementById('tab-journals'); return !!(p && p.classList.contains('active')); },
  tbody: 'journals-body',
  companyId: function() { return COMPANY; },
  hint: fbT('Journal codes appear in the reference sequence (e.g. MISC/2026/0001). Codes should be short uppercase strings.'),
  columns: [
    { field: 'code', type: 'text', width: 70, required: true, ro: 'saved', uppercase: true, hint: 'journal' },
    { field: 'name', type: 'text', width: 180, required: true },
    { field: 'active', type: 'checkbox', align: 'center',
      display: function(v) { return v ? fbT('Yes') : fbT('No'); } }
  ],
  blank: function() { return { code: '', name: '', active: true }; },
  isBlank: function(b) { return !b.code && !b.name; },
  same: function(b, s) { return b.name === s.name && b.active === !!s.active; },
  validate: function(d) { return (d.code && d.name) ? null : fbT('Code and name required'); },
  firstField: function(isNew) { return isNew ? 'code' : 'name'; },
  track: 'journal-type',
  // Inactive ones too: this is where they are turned back on.
  list: { action: 'journals.list', body: function() { return { includeInactive: true }; },
    map: function(j) { return { journal_id: j.journal_id, code: j.code || '', name: j.name || '', active: !!j.active, _key: j.journal_id }; } },
  save: { action: 'journals.save',
    body: function(d) { return { journal: { journal_id: d._isNew ? null : d._key, code: d.code, name: d.name, active: !!d.active } }; },
    focusKey: function(d, res) { return d._isNew ? (res.journalId || d.code) : d._key; } },
  del: { action: 'journals.delete',
    body: function(d) { return { journalId: d._key }; },
    confirm: function(d) { return fbT('Deactivate journal "{code}"? Existing entries keep their references.', { code: d.code }); } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-journals');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('journals'); else resetDirty('journals');
  }
});

function loadJournals(focusKey) { journalsList.load(focusKey); }

// ========== COST/PROFIT CENTERS — FB.list ==========
var centersList = FB.list.create({
  keysId: 'md-centers',
  newHint: 'new center',
  active: function() { var p = document.getElementById('tab-centers'); return !!(p && p.classList.contains('active')); },
  tbody: 'centers-body',
  companyId: function() { return COMPANY; },
  columns: [
    { field: 'center_id', type: 'text', required: true, width: 120, ro: 'saved', hint: 'center' },
    { field: 'name', type: 'text', width: 200 },
    { field: 'center_type', type: 'select', width: 90, options: [{value:'Cost',label:fbT('Cost')},{value:'Profit',label:fbT('Profit')}], filterType: 'list',
      display: function(v) { return v ? esc(fbT(v)) : '—'; },
      onChange: function(row, val) {
        // Profit centers don't have a profit_center_id; clear it when switching to Profit.
        if (val === 'Profit') row.profit_center_id = '';
      }
    },
    { field: 'profit_center_id', type: 'select', width: 140, hint: 'center',
      options: function() { return centersProfitCenterOptions; },
      display: function(v, row) {
        if (row && row.center_type === 'Profit') return '';
        return v ? (centersProfitCenterNames[v] || v) : '—';
      },
      visible: function(row) { return !row || row.center_type !== 'Profit'; }
    },
    { field: 'is_active', type: 'checkbox', align: 'center',
      display: function(v) { return v ? fbT('Yes') : fbT('No'); } }
  ],
  blank: function() { return { center_id: '', name: '', center_type: 'Cost', is_active: true, profit_center_id: '' }; },
  isBlank: function(b) { return !b.center_id && !b.name; },
  same: function(b, s) {
    return b.name === (s.name || '') && b.center_type === (s.center_type || 'Cost') && b.is_active === !!s.is_active
      && (b.profit_center_id || '') === (s.profit_center_id || '');
  },
  validate: function(d) { return d.center_id ? null : fbT('Center ID required'); },
  firstField: function(isNew) { return isNew ? 'center_id' : 'name'; },
  track: 'center',
  list: { action: 'center.list',
    map: function(c, i, all) { if (i === 0) refreshProfitCenterOptions(all); return {
      center_id: c.center_id,
      name: c.name || '',
      center_type: c.center_type || 'Cost',
      profit_center_id: c.profit_center_id || '',
      is_active: c.is_active !== false,
      _key: c.center_id
    }; } },
  save: { action: 'center.upsert',
    body: function(d) { return { center: {
      center_id: d._isNew ? d.center_id : d._key,
      center_type: d.center_type || 'Cost',
      name: d.name || '',
      profit_center_id: (d.center_type === 'Cost' && d.profit_center_id) ? d.profit_center_id : null,
      is_active: d.is_active !== false
    } }; },
    focusKey: function(d) { return d._isNew ? d.center_id : d._key; } },
  del: { action: 'center.delete',
    body: function(d) { return { centerId: d._key }; },
    confirm: function(d) { return fbT('Delete center "{code}"?', { code: d.center_id }); } },
  onChrome: function(dirty) {
    var dot = document.getElementById('tab-dot-centers');
    if (dot) dot.style.display = dirty ? '' : 'none';
    if (dirty) markDirty('centers'); else resetDirty('centers');
  }
});

// The profit centers a cost center can belong to. Filled from the raw rows
// before the list draws (list.map), so names show at once.
var centersProfitCenterOptions = [{ value: '', label: fbT('- none -') }];
var centersProfitCenterNames = {};
function refreshProfitCenterOptions(centers) {
  centersProfitCenterOptions = [{ value: '', label: fbT('- none -') }];
  centersProfitCenterNames = {};
  for (var i = 0; i < centers.length; i++) {
    var c = centers[i];
    if (c.center_type === 'Profit') {
      if (c.is_active !== false) centersProfitCenterOptions.push({ value: c.center_id, label: c.center_id + (c.name ? ' — ' + c.name : '') });
      centersProfitCenterNames[c.center_id] = c.name || c.center_id;
    }
  }
}
function loadCenters(focusKey) { return centersList.load(focusKey); }

// ========== UNSAVED CHANGES PROTECTION ==========
window.onbeforeunload = function(e) {
  if (dirtyTabs.size > 0) {
    var msg = fbT('You have unsaved changes.');
    e.returnValue = msg;
    return msg;
  }
};

// ========== JURISDICTION-BASED VAT LABEL (SG→GST, SE→VAT) ==========
function loadCompanyJurisdiction() {
  fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ action:'company.attr.list', companyId: COMPANY }) })
    .then(function(r){ return r.json(); })
    .then(function(res){
      var data = res.data || res;
      var rows = Array.isArray(data) ? data : (data.rows || []);
      var byKey = {};
      rows.forEach(function(r) { byKey[r.key] = r; });
      if (byKey.jurisdiction && byKey.jurisdiction.value) {
        var lbl = document.getElementById('tab-taxcodes-label');
        if (lbl) lbl.innerHTML = esc(fbT('Tax Codes')) + '<span id="tab-dot-taxcodes" style="display:none;color:var(--warning)"> \u25cf</span>';
      }
    })
    .catch(function(){});
}

// ========== INIT ==========
(function() {
  var params = new URLSearchParams(window.location.search);
  var tab = params.get('tab');
  // Restore last-active tab from sessionStorage unless a ?tab= deep link overrides.
  var stored = '';
  try { stored = sessionStorage.getItem('accounting-last-tab') || ''; } catch(e) {}
  var initial = tab || stored || 'coa';
  if (TABS.indexOf(initial) < 0) initial = 'coa';
  loadCompanyJurisdiction();
  showTab(initial);
})();
</script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleAccountingPage };
