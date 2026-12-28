'use strict';
const { J } = require('../html');
const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { docListCss } = require('./doc-shared');
const { t, current: currentLang } = require('../i18n');   // #333
const { query } = require('../db');
const { taxLabelFor } = require('../jurisdiction-packs');
const { billsTabJS } = require('./payables-bills');
const { partnersTabJS, partnersHead } = require('./payables-partners');

async function handlePayablesPage(req, res) {
  const { company } = req.params;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Server-side relevance flags (settings-ux-spec §7 item 9 + fx-automation-spec
  // §1): read once here, drive both server-rendered chrome (none on this page —
  // the VAT column lives in the client-rendered bill tree) and the
  // window.__fbFlags bootstrap that billsTabJS reads to drop the VAT column /
  // stated-VAT footer / per-code footers + lock CCY to base when fxTracking='off'.
  const flags = await getRelevanceFlags(company);
  const [co] = await query(`SELECT jurisdiction, currency AS base_currency FROM companies WHERE company_id = @cid LIMIT 1`, { cid: company }).catch(() => [{}]);
  const taxLabel = taxLabelFor(co && co.jurisdiction);
  const baseCurrency = (flags && flags.baseCurrency) || (co && co.base_currency) || '';
  res.send(buildPayablesPage(company, taxLabel, baseCurrency, flags));
}

function buildPayablesPage(company, taxLabel = 'VAT', baseCurrency = '', flags = null) {
  const flagsJson = flagsBootstrapJson(flags);
  const split = require('../invoicing').invoicingOn(company);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Payables')} — freeBooks</title>
${commonStyle()}
<style>
  .page { max-width:1100px; }

${docListCss('bills-table')}
  .draft-input { border:1px solid var(--border); border-radius:4px; padding:4px 8px; height:32px; font-size:0.875rem; width:100%; box-sizing:border-box; background:var(--warning-bg); font-family:inherit; }
  .draft-input:focus { outline:none; border-color:var(--accent); }
  .draft-input.req { border:2px solid var(--danger); box-shadow:0 0 0 1px var(--danger); }
  select.draft-input { padding:4px 4px; }
  /* Make draft inputs fill their cells properly */
  .draft-partner-input { flex:1 !important; min-width:0 !important; margin-left:10px !important; width:auto !important; }
  .draft-input[type="date"] { width:100%; }
  /* AP-account cell in the draft parent: input fills the column, save icon fixed */
  .draft-ap-cell { display:flex; align-items:center; gap:6px; }
  .draft-ap-cell .draft-input { flex:1; min-width:0; }
  .draft-ap-cell .btn-save-draft { flex-shrink:0; }
  /* Draft child row amount input — sits in the AMOUNT column: same gutter as
     posted figures so the draft row aligns with data rows (td.amt). */
  .child-row td input[type="number"], .child-row td input[data-amt] { width:100%; box-sizing:border-box; }
  tr[data-draft="true"] td { background:var(--warning-bg); }
  tr[data-draft="true"]:hover td { background:var(--warning-bg); }
  tr[data-draft="true"].child-row td { background:var(--warning-bg); }

  /* Row state classes */
  tr[data-row-type="parent"]:hover td { background:var(--bg); }
  tr.row-loading { opacity:0.6; }
  .child-row:last-child td { border-bottom:1px solid var(--border); }
  .data-table th:last-child,
  .data-table td:last-child { min-width: 110px; }

  /* Bills keyboard nav — the plain (non-draft) cursor tint is now just the
     common.css nav-row-focus default; only the draft-row boost (needed to
     stay visible over the warning-tinted background) is page-local. */
  tr.nav-row-focus[data-draft="true"] td { background: rgba(61, 100, 148, 0.35) !important; }
  [data-theme="dark"] tr.nav-row-focus[data-draft="true"] td { background: rgba(61, 100, 148, 0.50) !important; }

  /* Inline journal preview rows (fold area, replaces popup) */
  .data-table tbody.preview-mode tr:hover td { background:inherit !important; }
  tr.preview-row td { background:var(--bg); border-bottom:1px solid var(--border); padding:8px 18px; font-size:0.8125rem; vertical-align:top; }
  tr.preview-row .preview-acct { padding-left:48px; }
  tr.preview-row .preview-acct-name { color:var(--accent-text); font-weight:500; }
  tr.preview-row .preview-desc { color:var(--text-muted); font-size:0.75rem; margin-top:2px; }
  tr.preview-row .preview-side { color:var(--text-muted); font-size:0.75rem; text-align:center; width:50px; font-weight:600; }
  tr.preview-row .preview-amt { color:var(--text); text-align:right; font-variant-numeric:tabular-nums; }
  tr.preview-row .preview-amt .preview-amt-home { color:var(--text-muted); font-size:0.75rem; }
  tr.preview-row.preview-totals td { font-weight:600; border-top:1px solid var(--border); background:var(--bg); }
  tr.preview-row.preview-totals .preview-totals-label { padding-left:48px; }
  tr.preview-row.preview-fx-header-row td { background:var(--warning-bg); }
  tr.preview-row .preview-fx-header { color:var(--text-muted); font-size:0.8125rem; font-style:italic; }
  tr.preview-row input.preview-acct-input:focus { outline:none; border-color:var(--accent); background:var(--warning-bg); }

  .btn-save-draft { background:none; border:none; cursor:pointer; font-size:1rem; padding:2px 6px; color:var(--text-faint); line-height:1; border-radius:4px; }
  .btn-save-draft:hover { color:var(--accent-text); background:var(--bg); }
  /* Row-action chips: always there but quiet, clear on the row under the
     mouse or the cursor. Hidden until hovered (until 2026-12-26) they left
     the Actions column looking empty. */
  .row-afford { display:inline-block; margin-left:6px; opacity:.45; }
  #bills-table td.row-actions { white-space:nowrap; }
  .data-table tbody tr:hover .row-afford, .data-table tr.nav-row-focus .row-afford, .row-afford:focus { opacity:1; }
  /* P1-9: inline payment row. Consolidated onto var(--accent)/var(--dd-active) —
     was a dedicated #5b8def/#f6f9ff blue pair with no dark-theme variant. */
  .pay-row td.pay-cell { padding:6px 12px 6px 60px; background:var(--dd-active); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pay-row .pay-lbl { font-weight:600; font-size:0.625rem; color:var(--accent-text); text-transform:uppercase; letter-spacing:0.4px; margin-right:8px; }
  tr.pay-row td.pay-cell input.draft-input { height:26px; font-size:0.75rem; margin-right:6px; width:auto; display:inline-block; }
  tr.pay-row td.pay-cell input.pay-date { width:130px; }
  tr.pay-row td.pay-cell input.pay-acct { width:90px; }
  tr.pay-row td.pay-cell input.pay-amount { width:90px; text-align:right; }
  tr.pay-row td.pay-cell input.pay-ref { width:110px; }
  tr.pay-row td.pay-cell input.pay-fx { width:70px; text-align:right; }
  .pay-row .pay-ccy { font-size:0.625rem; color:var(--text-muted); margin-right:6px; }
  .pay-row .pay-hint { font-size:0.625rem; color:var(--text-muted); margin-left:8px; }
  .pay-row .pay-hint a { color:var(--accent-text); cursor:pointer; text-decoration:none; }
  .pay-row .pay-hint a:hover { text-decoration:underline; }
  /* Issue #131: multi-bill settlement panel (child row, same palette as pay-row) */
  .multi-pay-row td.multi-pay-cell { padding:8px 12px 8px 60px; background:var(--dd-active); vertical-align:top; }
  .multi-pay-row .mp-lbl { font-weight:600; font-size:0.625rem; color:var(--accent-text); text-transform:uppercase; letter-spacing:0.4px; margin-right:8px; }
  .multi-pay-row .mp-shared { margin-bottom:6px; white-space:nowrap; }
  tr.multi-pay-row td.multi-pay-cell input.draft-input { height:26px; font-size:0.75rem; margin-right:6px; width:auto; display:inline-block; }
  tr.multi-pay-row td.multi-pay-cell input.mp-date { width:130px; }
  tr.multi-pay-row td.multi-pay-cell input.mp-acct { width:90px; }
  tr.multi-pay-row td.multi-pay-cell input.mp-ref { width:110px; }
  tr.multi-pay-row td.multi-pay-cell input.mp-fx { width:70px; text-align:right; }
  tr.multi-pay-row td.multi-pay-cell input.mp-total { width:100px; text-align:right; font-weight:600; }
  tr.multi-pay-row td.multi-pay-cell input.mp-alloc { width:90px; text-align:right; }
  .multi-pay-row .mp-ccy { font-size:0.625rem; color:var(--text-muted); margin-right:6px; }
  .multi-pay-row .mp-list { margin:4px 0 6px 0; }
  .multi-pay-row .mp-item { display:flex; align-items:center; padding:3px 0; border-top:1px solid var(--border); }
  .multi-pay-row .mp-item:first-child { border-top:none; }
  .multi-pay-row .mp-check { width:22px; font-weight:600; color:var(--accent-text); cursor:pointer; user-select:none; text-align:center; font-size:0.8125rem; }
  .multi-pay-row .mp-item.mp-off .mp-check { color:var(--text-faint); }
  .multi-pay-row .mp-item.mp-focused .mp-check { outline:1px solid var(--accent); }
  .multi-pay-row .mp-item.mp-off .mp-alloc { opacity:0.4; }
  .multi-pay-row .mp-desc { flex:1; font-size:0.75rem; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin:0 8px; }
  .multi-pay-row .mp-desc .mp-amt { color:var(--text-muted); font-size:0.625rem; }
  .multi-pay-row .mp-balance { font-size:0.625rem; font-weight:600; margin-left:8px; }
  .multi-pay-row .mp-balance.ok { color:var(--success); }
  .multi-pay-row .mp-balance.warn { color:var(--warning); }
  .multi-pay-row .mp-hint { font-size:0.625rem; color:var(--text-muted); margin-left:8px; }
  .multi-pay-row .mp-hint a { color:var(--accent-text); cursor:pointer; text-decoration:none; }
  .multi-pay-row .mp-hint a:hover { text-decoration:underline; }
  /* P1-9: payment history rows on unfold */
  .payment-history-row td { font-size:0.625rem; color:var(--text-muted); font-style:italic; }
  .payment-history-row .pay-voided { text-decoration:line-through; color:var(--text-faint); }
  .msg-pay { margin-top:10px; font-size:0.8125rem; }
  .msg-pay.ok { color:var(--success); }
  .msg-pay.err { color:var(--danger); }

  /* Partner cell navigation (editing only; browse mode uses shared .nav-row-focus) */
  .data-table tbody td.vcell-selected { background:var(--accent) !important; color:var(--on-accent) !important; }
  .data-table tbody td.vcell-selected span:not(.avatar):not(.badge) { color:var(--on-accent) !important; }
  .data-table tbody td.vcell-selected .badge { opacity:0.85; }
  .data-table tbody td.vcell-editing { background:var(--surface) !important; color:var(--text) !important; box-shadow:inset 0 0 0 2px var(--accent); padding:3px 8px !important; }
  .data-table tbody td.vcell-editing input { border:none; outline:none; background:transparent; font-size:inherit; font-family:'Helvetica Neue',Arial,sans-serif !important; color:var(--text) !important; padding:0; box-sizing:border-box; }
  #vendors-body input { font-family:'Helvetica Neue',Arial,sans-serif !important; font-size:inherit !important; }
  .fb-dd { font-family:'Helvetica Neue',Arial,sans-serif; }

  /* Aging/Control tabs — fetched report fragment, not an iframe (no nested
     document navigation, no duplicate <head>/CSS parse). Mirrors
     reports/render.js htmlPage()'s embedded styling, theme-aware. Flush on
     the page, no wrapping card — same as Bills/Vendors (docs/UI.md Table
     standard), so the column headers start at the identical x/y. This
     reverses the 2026-09-17 white-card (QBO/Xero) look; screen-only —
     print/PDF use the standalone report page's own CSS.
     the ia-restructure-3 spec §1. */
  .rpt-embed { border:none; width:100%; min-height:500px; display:block; }
  .rpt-embed .page { padding:0; max-width:none; }
  .rpt-embed .header { display:none; } /* period/company header — redundant with this page's own H1 */
  /* Sticky-header scroll fix (owner, 2026-09-17/18) — same root cause and
     fix as reports-hub.js's identical, longer comment: position:sticky was
     anchoring several plain-div layers up (this whole page's own #page-main
     scroll), a distant/indirect relationship that produced a header sticking
     to a different boundary than this card's true edge. Made .table-wrap
     itself the one scrolling container instead. This page (unlike reports-
     hub.js's flex-column layout) has no ambient flex chain to cascade a
     height down through, so a fixed viewport-relative bound is used instead
     of height:100% — self-contained regardless of the surrounding layout. */
  .rpt-embed .table-wrap { max-height: 60vh; overflow: auto; }
  /* AP Aging's fragment has a sticky <thead th> — same border-collapse/
     position:sticky bug fix as reports-hub.js's identical comment
     (owner, 2026-09-17). */
  .rpt-embed table { width:100%; border-collapse:separate; border-spacing:0; }
  .rpt-embed th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  /* AP Aging's fragment carries <table class="edit-table"> (FB.list-
     editable) — common.css's shared sticky-header rule paints that th
     gray (.edit-table thead th { background:var(--bg) }), which out-
     specifies .rpt-embed th above regardless of source order, same issue
     as reports-hub.js's identical fix (owner, 2026-09-17). */
  /* Same box-shadow fix as reports-hub.js's identical comment. */
  .rpt-embed table.edit-table thead th { background:var(--bg); box-shadow:0 -200px 0 0 var(--bg); }
  /* Same padding-right gap as reports-hub.js's identical comment — AP
     Aging's ≡ filter icon was rendering overlapping its own header text,
     with no space reserved for it (owner, 2026-09-18). */
  .rpt-embed th.fb-th-filterable { padding-right: 24px; }
  .rpt-embed th.num { text-align:right; }
  .rpt-embed td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:top; color:var(--text); }
  /* AP Aging's own row classes (tr.total-row, tr[data-child-of]) had no
     mirror here at all — the total row rendered with no weight/border,
     same "not even a total rule" gap PL/BS's tr.total had before darker
     borders were added (owner, 2026-09-16). */
  .rpt-embed tr.total-row td { font-weight:700; border-top:3px solid var(--text); background:var(--bg); }
  .rpt-embed tr[data-child-of] td { font-size:0.75rem; color:var(--text-muted); background:var(--bg); padding:4px 6px; }
  .rpt-embed tr[data-child-of] td:first-child { padding-left:24px; }
  .rpt-embed #ap-body tr[data-child-of] td:not(:first-child) { text-align:right; }
  /* .doc-link's own rule lives in the report's <style> (render.js htmlPage())
     — stripped along with the rest of <head> by loadReportEmbed's DOMParser
     extraction (only .page's markup survives). Without a mirror here the
     class carries no CSS: browser-default blue underline, not the quiet
     link (.ref-link above uses the same var(--accent)/no-underline pair). */
  .rpt-embed .doc-link { color:var(--accent-text); text-decoration:none; font-weight:500; }
  .rpt-embed .doc-link:hover { text-decoration:underline; }
  .rpt-embed .footer { margin-top:24px; padding-top:12px; border-top:1px solid var(--border); font-size:0.75rem; color:var(--text-muted); }
  .rpt-embed-msg { padding:1rem 0; color:var(--text-muted); }
</style>
</head>
<body>${navBar(company, 'payables')}
<div class="page page-wide">

  <!-- Page header -->
  <div class="header">
    <h1>📋 ${t('Payables')}</h1>
    <!-- Bills-only stat strip (same computeKpis() numbers the old below-tabs
         KPI cards showed) — hidden/shown per active tab by showTab(), a
         pure visibility toggle over data already loaded at page init. -->
    <div class="stat-strip" id="payables-stat-strip">
      <div class="stat-item">
        <span class="stat-label">${t('Outstanding')}</span>
        <span class="stat-value" id="kpi-outstanding">—</span>
      </div>
      <span class="stat-sep"></span>
      <div class="stat-item">
        <span class="stat-label">${t('Overdue')}</span>
        <span class="stat-value overdue" id="kpi-overdue">—</span>
      </div>
      <span class="stat-sep"></span>
      <div class="stat-item">
        <span class="stat-label">${t('Next 7 Days')}</span>
        <span class="stat-value" id="kpi-upcoming">—</span>
      </div>
    </div>
  </div>

  <!-- Tab strip (IA restructure 2: 4 tabs — Bills · Vendors · Aging · Control) -->
  <div class="tabs">
    <div class="tab active" data-tab="bills" data-onclick="showTab('bills')">${t('Bills')}</div>
    <div class="tab" data-tab="vendors" data-onclick="showTab('vendors')">${t('Vendors')}</div>
    <div class="tab" data-tab="aging" data-onclick="showTab('aging')">${t('Aging')}</div>
    <div class="tab" data-tab="control" data-onclick="showTab('control')">${t('Control')}</div>
  </div>

  <!-- BILLS TAB -->
  <div id="tab-bills" class="tab-panel active">
  <div id="pay-panel-bills">

  <!-- Table card -->
  <div class="table-card">
    <table class="data-table" id="bills-table">
      <!-- Column weighting lives in CSS on the col classes (single source of
           truth — the .single-ccy state re-weights when CCY collapses). Fixed
           layout reads widths from the colgroup.
           8 tracks, not 7: fb-list.js's rowHtml() always appends a trailing
           row-actions <td> after cfg.columns (the hover "Pay" affordance
           lives there) — this colgroup/thead previously declared only the 7
           cfg.columns, so that 8th cell had no reserved track at all and
           rendered at ~0px width (docs/UI.md — Table: an actions column
           still gets a header label). -->
      <colgroup>
        <col class="col-partner">   <!-- PARTNER -->
        <col class="col-date">     <!-- DATE (year-elided "21 Jul" + ISO tooltip) -->
        <col class="col-due">      <!-- DUE -->
        <col class="col-ref">      <!-- REFERENCE -->
        <col class="col-amount">   <!-- AMOUNT (incl. icon-width alignment gutter) -->
        <col class="col-outstanding"> <!-- OUTSTANDING (amount - amount_paid; blank unless posted) -->
        <col class="col-ccy">      <!-- CCY -->
        <col class="col-status">   <!-- STATUS -->
        <col class="col-actions">  <!-- ACTIONS (framework row-actions cell) -->
      </colgroup>
      <thead>
        <tr>
          <th class="sortable" data-col="partner_name" data-filter-type="text"><div class="th-inner"><span class="th-label">${t('Partner')}</span><span class="th-sort"></span></div></th>
          <th class="sortable" data-col="date" data-filter-type="date"><div class="th-inner"><span class="th-label">${t('Date')}</span><span class="th-sort"></span></div></th>
          <th class="sortable" data-col="due_date" data-filter-type="date"><div class="th-inner"><span class="th-label">${t('Due')}</span><span class="th-sort"></span></div></th>
          <th data-col="vendor_ref" data-filter-type="text"><div class="th-inner"><span class="th-label">${t('Reference')}</span></div></th>
          <th class="sortable" data-col="amount" data-filter-type="amount"><div class="th-inner"><span class="th-label">${t('Amount')}</span><span class="th-sort"></span></div></th>
          <th class="sortable" data-col="outstanding" data-filter-type="amount"><div class="th-inner"><span class="th-label">${t('Balance')}</span><span class="th-sort"></span></div></th>
          <th class="sortable" data-col="currency" data-filter-type="list"><div class="th-inner"><span class="th-label">${t('CCY')}</span><span class="th-sort"></span></div></th>
          <th class="sortable" data-col="status" data-filter-type="list"><div class="th-inner"><span class="th-label">${t('Status')}</span><span class="th-sort"></span></div></th>
          <th>${t('Actions')}</th>
        </tr>
      </thead>
      <tbody id="bills-tbody">
        <tr><td colspan="9" class="table-empty">${t('Loading…')}</td></tr>
      </tbody>
    </table>
    <div class="pagination-row" id="pagination-row" style="display:none">
      <span id="pag-info"></span>
      <div class="page-btns" id="pag-btns"></div>
    </div>
  </div>

  </div><!-- /pay-panel-bills -->
  </div><!-- /tab-bills -->

  <!-- VENDORS TAB -->
  <div id="tab-vendors" class="tab-panel">
    <table class="edit-table" id="vendors-table">
      ${partnersHead({ split })}
      <tbody id="vendors-body"></tbody>
    </table>
  </div>

  <!-- AGING TAB — fetched fragment of report?type=ap-aging -->
  <div id="tab-aging" class="tab-panel">
    <div id="aging-body" class="rpt-embed"><p class="rpt-embed-msg">${t('Loading…')}</p></div>
  </div>

  <!-- CONTROL TAB — fetched fragment of report?type=ap-control -->
  <div id="tab-control" class="tab-panel">
    <div id="control-body" class="rpt-embed"><p class="rpt-embed-msg">${t('Loading…')}</p></div>
  </div>

</div>

<script>
var COMPANY = ${J(company)};
var BASE_CURRENCY = ${J(baseCurrency)};
// Relevance flags (settings-ux-spec §7 item 9 + fx-automation-spec §1):
// server-rendered so billsTabJS can drop the VAT column / stated-VAT footer /
// per-code footers when vatRegistered=false, and lock CCY to base currency when
// fxTracking='off' — no flash, no async client hiding.
window.__fbFlags = ${flagsJson};
${billsTabJS(flags)}
${partnersTabJS({ split })}

// ========== TAB SWITCHER (IA restructure 2: Bills · Vendors · Aging · Control) ==========
var _vendorsLoaded = false; // set anew each time the page opens: window outlives it
var PAYABLES_TABS = ['bills','vendors','aging','control'];
function showTab(t) {
  // Modal guard — don't abandon a dirty row mid-edit.
  if (window.FB && FB.list && FB.list.anyDirty()) {
    FB.list.guard(function(){ showTab(t); }); return;
  }
  PAYABLES_TABS.forEach(function(tab) {
    var el = document.querySelector('.tab[data-tab="' + tab + '"]');
    var panel = document.getElementById('tab-' + tab);
    if (el) el.classList.toggle('active', tab === t);
    if (panel) panel.classList.toggle('active', tab === t);
  });
  // Stat strip is Bills-only — pure visibility toggle, no re-fetch (the
  // numbers are already computed from the bills load that happens eagerly
  // at page init regardless of which tab is active).
  var statStrip = document.getElementById('payables-stat-strip');
  if (statStrip) statStrip.hidden = (t !== 'bills');
  // Load tab content on first visit.
  if (t === 'vendors' && !_vendorsLoaded) {
    _vendorsLoaded = true;
    if (typeof loadPartners === 'function') {
      var vendorsLoaded = loadPartners();
      // Deep-linked from search — pre-filter to the matched partner once
      // data is in (same applyFilterExpr() qualifier grammar as Accounting's).
      var vendorFilter = new URLSearchParams(window.location.search).get('filter');
      if (vendorFilter && vendorsLoaded && vendorsLoaded.then) vendorsLoaded.then(function () { partnersList.applyFilterExpr('name:' + vendorFilter); });
    }
  }
  if (t === 'aging') loadReportEmbed('aging-body', 'ap-aging');
  if (t === 'control') loadReportEmbed('control-body', 'ap-control');
  updateDownloadHooks(t);
  // Persist last-active tab (session-scoped, §2.4).
  // Per-tab relevance override (global-period-selector-chrome-spec §4.2):
  // bills→range, vendors→none, aging→asOf, control→asOf.
  var TAB_RELEVANCE = { bills: 'range', vendors: 'none', aging: 'asOf', control: 'asOf' };
  if (window.FB && FB.period) FB.period.setRelevance(TAB_RELEVANCE[t] || 'none');
  try { sessionStorage.setItem('fb.tab.payables', t); } catch(e) {}
}

// Load (or reload) a report fragment for the Aging/Control tabs — fetches the
// standalone report page and extracts its .page element client-side
// (DOMParser), same technique as reports-hub.js and accounting.js's Integrity
// tab (the ia-restructure-3 spec §1). No nested-document navigation, no
// duplicate <head>/CSS parse, cached per URL for the session. Reads the
// as-of date from FB.period.get().end — the server requires ?end= for all
// report types including as-of reports (ap-aging, ap-control). If no period
// is resolved yet (fresh company, no transactions), the container shows a
// prompt rather than firing a 400.
//
// De-iframe migration (2026-09-16): ap-aging used to be excluded from this
// path — its <tbody> is empty, populated entirely by an embedded
// FB.list.create().load() script, and running that script in this host
// page's own shared scope used to corrupt it (verified root cause, fixed
// the same day: window.__fbFlags was a bare replacement instead of a
// merge, and its FB.list registered active():true unconditionally instead
// of gating on its own visibility — reports/render.js). With that fixed at
// the source, ap-aging runs through the exact same path as ap-control now;
// no report type is special-cased in this function anymore.
var _rptEmbedCache = {};
function loadReportEmbed(containerId, reportType) {
  var body = document.getElementById(containerId);
  if (!body) return;
  var st = window.FB && FB.period ? FB.period.get() : { end: '' };
  var end = st.end || '';
  if (!end) { body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Select a period first.')) + '</p>'; return; }
  var url = '/api/' + COMPANY + '/report?type=' + reportType + '&end=' + encodeURIComponent(end);
  if (_rptEmbedCache[url]) {
    body.innerHTML = _rptEmbedCache[url];
    if (window.FB && FB.util && FB.util.execInlineScripts) FB.util.execInlineScripts(body);
    return;
  }
  body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Loading…')) + '</p>';
  fetch(url).then(function(r) {
    var ct = r.headers.get('content-type') || '';
    return r.text().then(function(text) { return { ok: r.ok, ct: ct, text: text }; });
  }).then(function(r) {
    if (!r.ok || r.ct.indexOf('application/json') === 0) {
      var msg = fbT('Load failed');
      try { msg = JSON.parse(r.text).error || msg; } catch(e) {}
      body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(msg) + '</p>';
      return;
    }
    var doc = new DOMParser().parseFromString(r.text, 'text/html');
    var pageEl = doc.querySelector('.page');
    if (!pageEl) { body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Report returned no content.')) + '</p>'; return; }
    _rptEmbedCache[url] = pageEl.outerHTML;
    body.innerHTML = pageEl.outerHTML;
    // AP Aging's rows only exist once its embedded <script> runs
    // (FB.list.create().load()) — innerHTML alone never executes a
    // <script> it inserts, so this is required, not optional (harmless
    // no-op for ap-control, whose rows are already server-rendered).
    if (window.FB && FB.util && FB.util.execInlineScripts) FB.util.execInlineScripts(body);
  }).catch(function(err) {
    body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(fbT('Load failed: {reason}', { reason: err && err.message ? err.message : fbT('network error') })) + '</p>';
  });
}

// Feed the unified topbar download icon (ia-restructure-3-spec.md §6.3) —
// Aging/Control had NO download affordance at all before this; Bills/Vendors
// are editable registers, not reports, and stay without one. AP Aging's raw
// fetched data never reaches window scope as a flat array the way GL/Line
// items/Transactions do — its own script groups straight into a nested
// vendorRows global (vendor summary rows, each carrying a _bills array) —
// the generic row→CSV converter below already drops any key starting with
// "_", so exporting vendorRows directly yields the vendor-level summary
// (Current/1-30/31-60/61-90/90+/Total), which is the report's own content.
function _rowsToCsvPayables(rows) {
  if (!rows || !rows.length) return null;
  var keys = Object.keys(rows[0]).filter(function (k) { return k.charAt(0) !== '_'; });
  var header = keys.map(function (k) { return '"' + k.replace(/_/g, ' ').replace(/\\b\\w/g, function (c) { return c.toUpperCase(); }) + '"'; }).join(',');
  var lines = [header];
  rows.forEach(function (r) {
    lines.push(keys.map(function (k) { return '"' + String(r[k] == null ? '' : r[k]).replace(/"/g, '""') + '"'; }).join(','));
  });
  return lines.join('\\n');
}
function _fragmentCsvPayables(containerId) {
  var body = document.getElementById(containerId);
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
  return lines.join('\\n');
}
function updateDownloadHooks(t) {
  var st = window.FB && FB.period ? FB.period.get() : {};
  if (t === 'aging' || t === 'control') {
    var reportType = t === 'aging' ? 'ap-aging' : 'ap-control';
    var suffix = reportType + (st.end ? '_' + st.end : '');
    window.__fbDownloadPdfUrl = function () {
      var s = window.FB && FB.period ? FB.period.get() : {};
      if (!s.end) return null;
      return '/api/' + COMPANY + '/report?type=' + reportType + '&end=' + encodeURIComponent(s.end);
    };
    if (t === 'aging') {
      // ap-aging's own var vendorRows (reports/render.js buildAPAging) —
      // just window.vendorRows now that its script runs in this page's own
      // scope (de-iframe migration, 2026-09-16), not frame.contentWindow.
      window.__fbDownloadCsv = function () {
        var csv = _rowsToCsvPayables(window.vendorRows);
        return csv ? { filename: suffix + '.csv', csv: csv } : null;
      };
    } else {
      window.__fbDownloadCsv = function () {
        var csv = _fragmentCsvPayables('control-body');
        return csv ? { filename: suffix + '.csv', csv: csv } : null;
      };
    }
  } else {
    window.__fbDownloadPdfUrl = null;
    window.__fbDownloadCsv = null;
  }
}

// Reload the visible report tab when the global period changes.
if (window.FB && FB.period) {
  FB.period.onChange(function () {
    var active = document.querySelector('.tab-panel.active');
    if (!active) return;
    if (active.id === 'tab-aging') loadReportEmbed('aging-body', 'ap-aging');
    if (active.id === 'tab-control') loadReportEmbed('control-body', 'ap-control');
  });
}

// Restore last-active tab on load (or ?tab= param, which takes precedence).
(function() {
  var params = new URLSearchParams(window.location.search);
  var tab = params.get('tab') || '';
  if (!tab) {
    try { tab = sessionStorage.getItem('fb.tab.payables') || ''; } catch(e) {}
  }
  if (tab && PAYABLES_TABS.indexOf(tab) >= 0 && tab !== 'bills') {
    showTab(tab);
  }
})();

</script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handlePayablesPage, handleBillsPage: handlePayablesPage };
