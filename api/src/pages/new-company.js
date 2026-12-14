'use strict';
/**
 * freeBooks — New company (/setup/new-company), plain questions (#328,
 * 2026-12-10; was a form of technical fields).
 *
 *   Company     — name, organisation number, country (= jurisdiction pack)
 *   First year  — when the first fiscal year starts and ends (one period is
 *                 created from it; a first year may be longer or shorter)
 *   VAT         — registered? how often filed? (the pack's VAT name and periods)
 *   Method      — invoice or cash method, only where the pack offers both
 *   Standard    — reporting standard, only where the pack has a choice
 *   Advanced    — company ID (derived from the name) and currency (the pack's)
 *
 * Everything a jurisdiction decides — currency, VAT name and periods,
 * methods, standards, the tax-ID format and example, "preview" — comes from
 * the packs (jurisdiction-packs.js listPacks); nothing is written in here.
 * On create it ends on "Get your books in" (#327).
 */
const { commonStyle } = require('./common');
const { listPacks } = require('../jurisdiction-packs');
const { query } = require('../db');

async function handleNewCompanyPage(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  let ids = [];
  try { ids = (await query(`SELECT DISTINCT company_id FROM companies`, {})).map((r) => r.company_id); } catch (e) { ids = []; }
  res.send(buildNewCompanyPage(listPacks(), ids));
}

function buildNewCompanyPage(packs, existingIds) {
  const thisYear = new Date().getFullYear();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>New company — freeBooks</title>
${commonStyle()}
<style>
  .nc-wrap { max-width:640px; }
  .field-row { display:flex; flex-direction:column; gap:4px; margin-bottom:14px; }
  .field-row label, .field-row .lbl { font-weight:600; font-size:0.8125rem; color:var(--text); }
  .field-row small { color:var(--text-muted); font-weight:400; font-size:0.75rem; }
  .field-row input[type=text], .field-row input[type=date], .field-row select { padding:8px 12px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; max-width:320px; background:var(--surface); color:var(--text); font-family:inherit; }
  .field-row .choices { display:flex; gap:18px; flex-wrap:wrap; font-size:0.8125rem; }
  .field-row .choices label { font-weight:400; display:flex; gap:6px; align-items:flex-start; cursor:pointer; max-width:280px; }
  .field-row .inline { display:flex; gap:10px; align-items:center; flex-wrap:wrap; font-size:0.8125rem; }
  .section-title { font-weight:700; font-size:0.875rem; margin:22px 0 10px; border-bottom:1px solid var(--border); padding-bottom:6px; }
  details.nc-adv { margin-top:18px; font-size:0.8125rem; }
  details.nc-adv summary { cursor:pointer; color:var(--text-muted); margin-bottom:10px; }
  .msg { margin-top:10px; font-size:0.8125rem; }
  .msg.err { color:var(--danger); } .msg.warn { color:var(--warning); }
  .nc-hint { color:var(--text-muted); font-size:0.75rem; }
</style>
</head>
<body>
<div class="page nc-wrap">
  <div class="back"><a href="/">← All companies</a></div>
  <div class="header"><h1>New company</h1></div>

  <div class="section-title">The company</div>
  <div class="field-row"><label for="nc-name">Company name</label><input type="text" id="nc-name" autocomplete="off" maxlength="120"></div>
  <div class="field-row"><label for="nc-country">Country</label><select id="nc-country"></select></div>
  <div class="field-row"><label for="nc-taxid"><span id="nc-taxid-label">Tax ID</span> <small id="nc-taxid-hint"></small></label><input type="text" id="nc-taxid" autocomplete="off" maxlength="20"><span class="nc-hint" id="nc-taxid-msg"></span></div>

  <div class="section-title">First fiscal year</div>
  <div class="field-row"><label for="nc-fy-start">Starts</label><input type="date" id="nc-fy-start" value="${thisYear}-01-01"></div>
  <div class="field-row"><label for="nc-fy-end">Ends <small>usually 12 months later; a first year may be shorter or longer</small></label><input type="date" id="nc-fy-end" value="${thisYear}-12-31"></div>

  <div class="section-title" id="nc-vat-title">VAT</div>
  <div class="field-row"><span class="lbl" id="nc-vat-q">Registered for VAT?</span>
    <div class="choices"><label><input type="radio" name="nc-vat" value="yes"> Yes</label><label><input type="radio" name="nc-vat" value="no" checked> No</label></div></div>
  <div class="field-row" id="nc-vat-period-row" hidden><label for="nc-vat-period" id="nc-vat-period-q">How often do you report VAT?</label><select id="nc-vat-period"></select></div>

  <div id="nc-method-block">
    <div class="section-title">When are bills and invoices booked?</div>
    <div class="field-row"><div class="choices">
      <label><input type="radio" name="nc-method" value="accrual" checked> <span><b>Invoice method</b><br><small>when an invoice is issued or a bill arrives</small></span></label>
      <label><input type="radio" name="nc-method" value="cash"> <span><b>Cash method</b><br><small>when it is paid; open ones at year end</small></span></label>
    </div></div>
  </div>

  <div class="field-row" id="nc-standard-row"><label for="nc-standard">Reporting standard</label><select id="nc-standard"></select></div>

  <details class="nc-adv"><summary>Advanced</summary>
    <div class="field-row"><label for="nc-id">Company ID <small>used in links; made from the name</small></label><input type="text" id="nc-id" autocomplete="off" maxlength="40" pattern="[a-z0-9_]+"></div>
    <div class="field-row"><label for="nc-currency">Currency</label><input type="text" id="nc-currency" maxlength="3" style="max-width:90px;text-transform:uppercase"></div>
  </details>

  <div style="margin-top:24px;display:flex;gap:12px;align-items:center">
    <button class="btn-primary" id="btn-create" data-onclick="createCompany()">Create company</button>
    <span id="msg" class="msg"></span>
  </div>
  <div class="fb-hint-bar" id="nc-hints" style="margin-top:14px"></div>
</div>
<script>
var PACKS = ${JSON.stringify(packs)};
var EXISTING_IDS = ${JSON.stringify(existingIds)};
var VAT_PERIOD_LABELS = { monthly: 'Monthly', quarterly: 'Quarterly', annual: 'Once a year' };
var idEdited = false;
function $(id) { return document.getElementById(id); }
function pack() { var c = $('nc-country').value; return PACKS.filter(function (p) { return p.code === c; })[0] || PACKS[0]; }

// Country list from the packs (a preview pack says so); the first
// non-preview pack is the default.
var DEFAULT_PACK = (PACKS.filter(function (p) { return !p.preview; })[0] || PACKS[0] || {}).code;
$('nc-country').innerHTML = PACKS.map(function (p) {
  return '<option value="' + esc(p.code) + '"' + (p.code === DEFAULT_PACK ? ' selected' : '') + '>' + esc(p.name) + (p.preview ? ' (preview)' : '') + '</option>';
}).join('');

function applyPack() {
  var p = pack(); if (!p) return;
  $('nc-currency').value = p.currency;
  $('nc-taxid').placeholder = p.taxIdExample ? 'e.g. ' + p.taxIdExample : '';
  $('nc-vat-title').textContent = p.vatName;
  $('nc-vat-q').textContent = 'Registered for ' + p.vatName + '?';
  $('nc-vat-period-q').textContent = 'How often do you report ' + p.vatName + '?';
  $('nc-taxid-label').textContent = p.taxIdLabel;
  $('nc-vat-period').innerHTML = p.vatPeriods.map(function (v) { return '<option value="' + esc(v) + '">' + esc(VAT_PERIOD_LABELS[v] || v) + '</option>'; }).join('');
  // the method question only where the pack offers a choice
  var methods = p.accountingMethods || ['accrual'];
  $('nc-method-block').hidden = methods.length < 2;
  document.querySelector('input[name="nc-method"][value="' + (p.defaultAccountingMethod || 'accrual') + '"]').checked = true;
  // the standard only where there is a choice
  $('nc-standard').innerHTML = (p.reportingStandards || []).map(function (s) { return '<option' + (s === p.defaultReportingStandard ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('');
  $('nc-standard-row').hidden = (p.reportingStandards || []).length < 2;
  checkTaxId();
  deriveId();
}
function vatYes() { return document.querySelector('input[name="nc-vat"]:checked').value === 'yes'; }
function syncVat() { $('nc-vat-period-row').hidden = !vatYes(); }

// Company ID from the name: lowercase ASCII, underscores, the country code; unique.
function slug(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .replace(/\\b(ab|aktiebolag|pte|ltd|limited|inc|hb|kb)\\b/g, ' ').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28);
}
function deriveId() {
  if (idEdited) return;
  var base = slug($('nc-name').value);
  if (!base) { $('nc-id').value = ''; return; }
  var id = base + '_' + pack().code.toLowerCase(), n = 2;
  while (EXISTING_IDS.indexOf(id) >= 0) id = base + '_' + pack().code.toLowerCase() + '_' + (n++);
  $('nc-id').value = id;
}
// The tax ID: the pack's format, and its optional rewrite into the usual
// form (SE: 5568806854 → 556880-6854) — no jurisdiction's rules in here.
function checkTaxId() {
  var p = pack(), el = $('nc-taxid'), v = el.value.trim(), msg = $('nc-taxid-msg');
  if (p.taxIdRewrite && p.taxIdRewrite.from) {
    var compact = v.replace(/[\\s-]/g, '');
    var rx = new RegExp(p.taxIdRewrite.from);
    if (rx.test(compact)) { v = compact.replace(rx, p.taxIdRewrite.to); el.value = v; }
  }
  msg.textContent = v && p.taxIdFormat && !new RegExp(p.taxIdFormat).test(v) ? 'Doesn\\u2019t look like ' + (p.taxIdExample ? 'the usual format (e.g. ' + p.taxIdExample + ')' : 'the usual format') + ' — you can still continue.' : '';
}
// The first year's end: 12 months after its start, unless edited.
var endEdited = false;
function syncEnd() {
  if (endEdited) return;
  var s = $('nc-fy-start').value; if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(s)) return;
  var d = new Date(s + 'T00:00:00Z'); d.setUTCFullYear(d.getUTCFullYear() + 1); d.setUTCDate(d.getUTCDate() - 1);
  $('nc-fy-end').value = d.toISOString().slice(0, 10);
}
function periodName(s, e) { return 'FY' + (s.slice(0, 4) === e.slice(0, 4) ? s.slice(0, 4) : s.slice(0, 4) + '/' + e.slice(2, 4)); }

$('nc-country').addEventListener('change', applyPack);
$('nc-name').addEventListener('input', deriveId);
$('nc-id').addEventListener('input', function () { idEdited = !!$('nc-id').value; });
$('nc-taxid').addEventListener('change', checkTaxId);
$('nc-fy-start').addEventListener('change', syncEnd);
$('nc-fy-end').addEventListener('change', function () { endEdited = true; });
document.querySelectorAll('input[name="nc-vat"]').forEach(function (r) { r.addEventListener('change', syncVat); });
applyPack(); syncVat();

function fail(text) { var m = $('msg'); m.textContent = text; m.className = 'msg err'; $('btn-create').disabled = false; }
function createCompany() {
  var name = $('nc-name').value.trim(), id = $('nc-id').value.trim(), s = $('nc-fy-start').value, e = $('nc-fy-end').value;
  if (!name) return fail('Enter the company name.');
  if (!/^[a-z0-9_]+$/.test(id)) return fail('The company ID (Advanced) may only contain a–z, 0–9 and _.');
  if (EXISTING_IDS.indexOf(id) >= 0) return fail('A company with the ID ' + id + ' already exists.');
  if (!s || !e || e < s) return fail('Check the first fiscal year: it must end after it starts.');
  $('btn-create').disabled = true;
  var p = pack();
  var co = {
    company_id: id, company_name: name, jurisdiction: p.code,
    currency: ($('nc-currency').value || p.currency).trim().toUpperCase(),
    tax_id: $('nc-taxid').value.trim(),
    reporting_standard: $('nc-standard').value || p.defaultReportingStandard,
    vat_registered: vatYes(),
    vat_frequency: vatYes() ? $('nc-vat-period').value : undefined,
    accounting_method: $('nc-method-block').hidden ? (p.defaultAccountingMethod || 'accrual') : document.querySelector('input[name="nc-method"]:checked').value,
    fy_start: s, fy_end: e,
  };
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'setup.add_company', companyId: id, company: co }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || d.ok === false || d.error) return fail((d && d.error && d.error.message) || 'Could not create the company.');
      return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'period.save', companyId: id, periods: [{ company_id: id, period_id: periodName(s, e), start_date: s, end_date: e, locked: false }] }) })
        .then(function (r) { return r.json(); })
        .then(function (pr) {
          if (pr && pr.error) return fail('The company was created, but its fiscal year was not: ' + (pr.error.message || '') + ' — add it in Calendar.');
          $('msg').textContent = 'Company created.'; $('msg').className = 'msg';
          // the last step: how are you starting? (#327)
          window.location.href = '/' + id + '/start';
        });
    })
    .catch(function (err) { fail(err.message); });
}

// Keyboard (FB.form): one zone of the visible questions; w creates.
var ncForm = FB.form.create({
  formId: 'new-company',
  zones: [
    { id: 'company', rows: function () { return Array.prototype.slice.call(document.querySelectorAll('.field-row')).filter(function (r) { return r.offsetParent !== null; }); } }
  ],
  verbs: { write: { key: 'w', hint: 'create', run: function () { createCompany(); } } }
});
FB.keys.renderHints('new-company', $('nc-hints'), { layout: 'inline' });
</script>
</body>
</html>`;
}

module.exports = { handleNewCompanyPage };
