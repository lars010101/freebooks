'use strict';
/**
 * freeBooks — Receivables (/:company/receivables, `g r`), #1. Laid out like
 * Payables. Stage 1: Customers. Only in companies that turned customer
 * invoices on (Settings → Bookkeeping, invoicing.js).
 */
const { J } = require('../html');
const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { t, current: currentLang } = require('../i18n');
const { invoicingOn } = require('../invoicing');
const { partnersTabJS } = require('./payables-partners');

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
  /* The Vendors list's (payables.js). */
  .edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  .edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  .edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; }
  .ref-link { color:var(--accent-text); text-decoration:none; font-weight:500; }
  .ref-link:hover { text-decoration:underline; }
</style>
</head>
<body>${navBar(company, 'receivables')}
<div class="page page-wide">
  <div class="header"><h1>🧾 ${t('Receivables')}</h1></div>`;
  if (!invoicingOn(company)) {
    return res.send(`${head}
  <p style="color:var(--text-muted)">${t('Customer invoices are turned off for this company.')} <a href="/${encodeURIComponent(company)}/settings?tab=bookkeeping">${t('Turn them on in Settings → Bookkeeping')}</a></p>
</div>
${layoutEnd()}
</body></html>`);
  }
  const vatOn = flags.vatRegistered;
  res.send(`${head}
  <div class="tabs">
    <div class="tab active" data-tab="customers">${t('Customers')}</div>
  </div>
  <div id="tab-customers" class="tab-panel active">
    <table class="edit-table" id="customers-table">
      <thead><tr><th>${t('Name')}</th><th>${t('Org / VAT number')}</th><th>${t('Email')}</th><th>${t('CCY')}</th><th>${t('Terms (days)')}</th><th>${t('Revenue account')}</th><th>${t('AR account')}</th>${vatOn ? `<th>${t('VAT code')}</th>` : ''}<th>${t('Active')}</th></tr></thead>
      <tbody id="customers-body"></tbody>
    </table>
  </div>
</div>
<script>
var COMPANY = ${J(company)};
var BASE_CURRENCY = ${J(flags.baseCurrency || '')};
window.__fbFlags = ${flagsBootstrapJson(flags)};
var esc = FB.util.esc;
${partnersTabJS({ customers: true, vat: vatOn })}
(function () {
  if (FB.period) FB.period.setRelevance('none');
  var filter = new URLSearchParams(window.location.search).get('filter');
  var loaded = loadPartners();
  if (filter && loaded && loaded.then) loaded.then(function () { partnersList.applyFilterExpr('name:' + filter); });
})();
</script>
${layoutEnd()}
</body>
</html>`);
}

module.exports = { handleReceivablesPage };
