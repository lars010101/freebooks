'use strict';
/**
 * freeBooks — Receivables (/:company/receivables, `g r`), #1. Laid out like
 * Payables: Invoices · Customers · Aging · Control. Only in companies that turned customer
 * invoices on (Settings → Bookkeeping, invoicing.js).
 */
const { J } = require('../html');
const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { t, current: currentLang } = require('../i18n');
const { invoicingOn } = require('../invoicing');
const { partnersTabJS, partnersHead } = require('./payables-partners');
const { invoicesTabJS } = require('./receivables-invoices');
const { docListCss } = require('./doc-shared');
const { reportEmbedCss, reportEmbedJs } = require('./report-embed');

async function handleReceivablesPage(req, res) {
  const { company } = req.params;
  const flags = await getRelevanceFlags(company);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const head = `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Receivables')} — freeBooks</title>
${commonStyle()}
<style>
  .page { max-width:1100px; }
${docListCss('invoices-table')}
${reportEmbedCss()}
  /* No room beside a long heading: under it. */
  @media (max-width:900px) { .stat-strip { position:static; transform:none; justify-content:flex-end; margin-top:6px; } }
  .row-afford { display:inline-block; margin-left:6px; opacity:.45; }
  .data-table tbody tr:hover .row-afford, .data-table tr.nav-row-focus .row-afford, .row-afford:focus { opacity:1; }
</style>
</head>
<body>${navBar(company, 'receivables')}
<div class="page page-wide">
  <div class="header"><h1>🧾 ${t('Receivables')}</h1>`;
  if (!invoicingOn(company)) {
    return res.send(`${head}</div>
  <p style="color:var(--text-muted)">${t('Customer invoices are turned off for this company.')} <a href="/${encodeURIComponent(company)}/settings?tab=bookkeeping">${t('Turn them on in Settings → Bookkeeping')}</a></p>
</div>
${layoutEnd()}
</body></html>`);
  }
  const vatOn = flags.vatRegistered;
  const stat = (id, label, cls = '') => `<div class="stat-item"><span class="stat-label">${label}</span><span class="stat-value${cls}" id="kpi-${id}">—</span></div>`;
  const th = (col, type, label) => `<th class="sortable" data-col="${col}" data-filter-type="${type}"><div class="th-inner"><span class="th-label">${label}</span><span class="th-sort"></span></div></th>`;
  res.send(`${head}
    <div class="stat-strip" id="receivables-stat-strip">
      ${stat('outstanding', t('Outstanding'))}<span class="stat-sep"></span>${stat('overdue', t('Overdue'), ' overdue')}<span class="stat-sep"></span>${stat('upcoming', t('Next 7 Days'))}
    </div>
  </div>
  <div class="tabs">
    <div class="tab active" data-tab="invoices" data-onclick="showTab('invoices')">${t('Invoices')}</div>
    <div class="tab" data-tab="customers" data-onclick="showTab('customers')">${t('Customers')}</div>
    <div class="tab" data-tab="aging" data-onclick="showTab('aging')">${t('Aging')}</div>
    <div class="tab" data-tab="control" data-onclick="showTab('control')">${t('Control')}</div>
  </div>
  <div id="tab-invoices" class="tab-panel active">
    <div class="table-card">
    <table class="data-table" id="invoices-table">
      <colgroup>${['partner', 'date', 'due', 'ref', 'amount', 'outstanding', 'ccy', 'status', 'actions'].map((c) => `<col class="col-${c}">`).join('')}</colgroup>
      <thead><tr>
        ${th('partner_name', 'text', t('Customer'))}${th('date', 'date', t('Date'))}${th('due_date', 'date', t('Due'))}${th('invoice_number', 'text', t('Number'))}
        ${th('amount', 'amount', t('Amount'))}${th('outstanding', 'amount', t('Balance'))}${th('currency', 'list', t('CCY'))}${th('status', 'list', t('Status'))}
        <th>${t('Actions')}</th>
      </tr></thead>
      <tbody id="invoices-tbody"><tr><td colspan="9" class="table-empty">${t('Loading…')}</td></tr></tbody>
    </table>
    </div>
  </div>
  <div id="tab-customers" class="tab-panel">
    <table class="edit-table" id="customers-table">
      ${partnersHead({ customers: true, vat: vatOn })}
      <tbody id="customers-body"></tbody>
    </table>
  </div>
  <div id="tab-aging" class="tab-panel"><div id="aging-body" class="rpt-embed"><p class="rpt-embed-msg">${t('Loading…')}</p></div></div>
  <div id="tab-control" class="tab-panel"><div id="control-body" class="rpt-embed"><p class="rpt-embed-msg">${t('Loading…')}</p></div></div>
</div>
<script>
var COMPANY = ${J(company)};
var BASE_CURRENCY = ${J(flags.baseCurrency || '')};
window.__fbFlags = ${flagsBootstrapJson(flags)};
var esc = FB.util.esc;
${partnersTabJS({ customers: true, vat: vatOn })}
${invoicesTabJS()}
${reportEmbedJs('ar')}
var _customersLoaded = false; // set anew each time the page opens: window outlives it
var RECEIVABLES_TABS = ['invoices', 'customers', 'aging', 'control'];
function showTab(t) {
  if (FB.list.anyDirty()) { FB.list.guard(function () { showTab(t); }); return; }
  RECEIVABLES_TABS.forEach(function (tab) {
    document.querySelector('.tab[data-tab="' + tab + '"]').classList.toggle('active', tab === t);
    document.getElementById('tab-' + tab).classList.toggle('active', tab === t);
  });
  document.getElementById('receivables-stat-strip').hidden = t !== 'invoices';
  if (t === 'customers' && !_customersLoaded) {
    _customersLoaded = true;
    var loaded = loadPartners(), filter = new URLSearchParams(window.location.search).get('filter');
    if (filter && loaded && loaded.then) loaded.then(function () { partnersList.applyFilterExpr('name:' + filter); });
  }
  if (t === 'aging') loadReportEmbed('aging-body', 'ar-aging');
  if (t === 'control') loadReportEmbed('control-body', 'ar-control');
  updateDownloadHooks(t);
  FB.period.setRelevance({ invoices: 'range', customers: 'none' }[t] || 'asOf');
  try { sessionStorage.setItem('fb.tab.receivables', t); } catch (e) {}
}
function fbPageInitReceivables() {
  // Without a period the list never loads: say so instead of "Loading…".
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'period.list', companyId: COMPANY }) })
    .then(function (r) { return r.json(); }).then(function (res) {
      var tb = document.getElementById('invoices-tbody');
      if (tb && Array.isArray(res.data) && !res.data.length) tb.innerHTML = '<tr class="fb-toomany-row"><td colspan="9">' + esc(fbT('No accounting periods configured yet.')) + '</td></tr>';
    }).catch(function () {});
  var tab = new URLSearchParams(window.location.search).get('tab') || '';
  if (!tab) { try { tab = sessionStorage.getItem('fb.tab.receivables') || ''; } catch (e) {} }
  showTab(RECEIVABLES_TABS.indexOf(tab) >= 0 ? tab : 'invoices');
}
window.addEventListener('DOMContentLoaded', fbPageInitReceivables);
window.fbPageInit = fbPageInitReceivables;
</script>
${layoutEnd()}
</body>
</html>`);
}

module.exports = { handleReceivablesPage };
