'use strict';
const { E, J } = require('../html');
/**
 * freeBooks — Partner page (/:company/partner/new, /:company/partner/:id),
 * 2026-12-08.
 *
 * One full page for a vendor and/or customer, laid out like the bill page's
 * header grid: the Vendors list's inline edit row was too narrow for the
 * partner's fields (currency, terms, accounts, payment details), and
 * Receivables needs customer fields on top. The Vendors list is read-only
 * and opens this page (n = new, Enter = open).
 *
 * Sections: Partner (name, org/VAT number, vendor/customer, active) · Terms
 * (currency, payment terms) · Contact (address, email) · Vendor (expense and
 * AP accounts, bankgiro/plusgiro/IBAN/BIC) · Customer (revenue and AR
 * accounts) · Notes. Vendor and Customer sections show when the role is
 * ticked. Saves through partner.upsert, which checks accounts, currency,
 * terms, email and payment details and warns about possible duplicates.
 *
 * Keys: w saves, Esc goes back (asks first when there are unsaved changes).
 */
const { t, current: currentLang } = require('../i18n');   // #333
const { reqStar, commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { query } = require('../db');
const { invoicingOn, companyInvoiceDetails } = require('../invoicing');
const { countryList, hiddenParts, isCountry } = require('../addresses');

async function handlePartnerPage(req, res) {
  const { company, id } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    // The codes for sales; reverse charge is the buyer's.
    const vatCodes = flags.vatRegistered ? await query(`SELECT vat_code, description FROM vat_codes WHERE company_id = @company AND is_active = true AND is_reverse_charge IS NOT TRUE ORDER BY vat_code`, { company }) : [];
    const terms = !id && req.query.role === 'customer' && invoicingOn(company) ? (await companyInvoiceDetails(company)).terms : 30;
    res.send(buildPartnerPage(company, id || null, flags, req.query, vatCodes, terms));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildPartnerPage(company, partnerId, flags, q, vatCodes, terms) {
  const flagsJson = flagsBootstrapJson(flags);
  const baseCcy = (flags && flags.baseCurrency) || '';
  const centersOn = !!(flags && flags.centersEnabled);
  const preset = { customer: !!(q && q.role === 'customer') };
  // Opened from Receivables → Customers: goes back there.
  const fromCustomers = preset.customer && invoicingOn(company);
  // Opened from a bill, an invoice or a list: Esc goes back there. Only these
  // addresses, so a link can't send the user anywhere else.
  const back = String((q && q.back) || '');
  const backTo = /^(bill|invoice)\/[A-Za-z0-9_-]+$|^(payables\?tab=bills|receivables\?tab=invoices|bank\?tab=payments)$/.test(back) ? '/' + back : '';
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${partnerId ? t('Partner') : t('New partner')} - freeBooks</title>
${commonStyle()}
<style>
  .pe-sections { display:grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap:16px; margin-bottom:16px; }
  .pe-card { border:1px solid var(--border); border-radius:6px; padding:12px 14px; background:var(--surface); }
  .pe-card h2 { margin:0 0 10px; font-size:0.75rem; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); font-weight:700; }
  .pe-grid { display:grid; grid-template-columns: 140px 1fr; gap:8px 10px; align-items:center; }
  .pe-grid > span { font-size:0.75rem; font-weight:600; color:var(--text-muted); text-transform:uppercase; letter-spacing:.03em; }
  .pe-grid input[type="text"], .pe-grid input[type="email"], .pe-grid input[type="number"], .pe-grid select, .pe-grid textarea {
    padding:4px 6px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; font-family:inherit;
    background:var(--surface); color:var(--text); box-sizing:border-box; height:30px; }
  .pe-grid select { width:100%; }
  .pe-grid > * { min-width:0; }
  .pe-grid textarea { height:auto; min-height:58px; resize:vertical; }
  /* Widths from the fields' real lengths (docs/UI.md — Overflow). */
  .pe-w-name { width:100%; } .pe-w-org { width:18ch; } .pe-w-ccy { width:9ch; text-transform:uppercase; }
  .pe-w-terms { width:9ch; } .pe-w-acct { width:12ch; } .pe-w-bg { width:12ch; } .pe-w-iban { width:40ch; max-width:100%; text-transform:uppercase; }
  .pe-w-bic { width:13ch; text-transform:uppercase; } .pe-w-email { width:100%; } .pe-w-addr { width:100%; }
  .pe-roles { display:flex; gap:16px; align-items:center; font-size:0.8125rem; }
  .pe-roles label { display:flex; gap:6px; align-items:center; cursor:pointer; }
  .pe-acct-name { color:var(--text-muted); font-size:0.75rem; margin-left:8px; }
  .pe-hidden { display:none; }
  .pe-msg { min-height:1em; font-size:0.8125rem; }
  .pe-msg.err { color:var(--danger); } .pe-msg.ok { color:var(--success); } .pe-msg.warn { color:var(--warning); }
  .pe-dirty { color:var(--warning); font-size:0.8125rem; font-weight:600; }
  .pe-meta { color:var(--text-muted); font-size:0.8125rem; margin:-6px 0 14px; }
  /* Notes takes the free place beside Vendor or Customer and fills its height. */
  /* Both roles: Vendor on the left, Customer and Notes stacked on the right. */
  .pe-sections.pe-both #pe-vendor-card { grid-row: span 2; }
  .pe-notes-card { display:flex; flex-direction:column; }
  .pe-notes { width:100%; flex:1; min-height:70px; box-sizing:border-box; padding:6px; border:1px solid var(--border); border-radius:4px;
    font-family:inherit; font-size:0.8125rem; background:var(--surface); color:var(--text); resize:vertical; }
</style>
</head>
<body>${navBar(company, fromCustomers ? 'receivables' : 'payables')}
<div class="page">
  <div class="header" style="display:flex;align-items:baseline;gap:14px"><h1 id="pe-title">${partnerId ? t('Partner') : t('New partner')}</h1><span class="pe-dirty" id="pe-dirty" role="status" hidden>● ${t('Unsaved changes')}</span></div>
  <div class="pe-meta" id="pe-meta"></div>

  <div class="pe-sections">
    <div class="pe-card">
      <h2>${t('Partner')}</h2>
      <div class="pe-grid">
        <span>${t('Name')} ${reqStar()}</span><input type="text" id="pe-name" class="pe-w-name" data-hint="partner" autocomplete="off" maxlength="200">
        <span>${t('Org / VAT number')}</span><input type="text" id="pe-tax" class="pe-w-org" autocomplete="off" maxlength="20" placeholder="556677-8899">
        <span>${t('Role')}</span>
        <div class="pe-roles">
          <label><input type="checkbox" id="pe-vendor" checked> ${t('Vendor')}</label>
          <label><input type="checkbox" id="pe-customer"> ${t('Customer')}</label>
        </div>
        <span>${t('Active')}</span><div class="pe-roles"><label><input type="checkbox" id="pe-active" checked> ${t('Active')}</label></div>
      </div>
    </div>

    <div class="pe-card">
      <h2>${t('Terms')}</h2>
      <div class="pe-grid">
        <span>${t('Currency')}</span><div><input type="text" id="pe-ccy" class="pe-w-ccy" data-hint="currency" autocomplete="off" maxlength="3" placeholder="${E(baseCcy)}"></div>
        <span>${t('Payment terms')}</span><div><input type="number" id="pe-terms" class="pe-w-terms" min="0" max="365" step="1" value="${terms}"> <span class="pe-acct-name">${t('days')}</span></div>
      </div>
      <h2 style="margin-top:14px">${t('Contact')}</h2>
      <div class="pe-grid">
        <span>${t('Address')}</span><textarea id="pe-address" class="pe-w-addr" rows="2" maxlength="400" title="${t('Street or box, and c/o or floor on a line of its own')}"></textarea>
        <span data-part="postal_code">${t('Postal code')}</span><div data-part="postal_code"><input type="text" id="pe-postal" class="pe-w-org" autocomplete="off" maxlength="20"></div>
        <span data-part="city">${t('City')}</span><input data-part="city" type="text" id="pe-city" class="pe-w-name" autocomplete="off" maxlength="100">
        <span data-part="state">${t('State / province')}</span><input data-part="state" type="text" id="pe-state" class="pe-w-name" autocomplete="off" maxlength="100">
        <span>${t('Country')}</span><select id="pe-country" title="${t('On an invoice only when it is another country than yours')}"><option value="">—</option>${countryList(currentLang()).map(([c, n]) => `<option value="${c}">${E(n)}</option>`).join('')}</select>
        <span>${t('Email')}</span><input type="email" id="pe-email" class="pe-w-email" autocomplete="off" maxlength="200">
      </div>
    </div>

    <div class="pe-card" id="pe-vendor-card">
      <h2>${t('Vendor')}</h2>
      <div class="pe-grid">
        <span>${t('Expense account')}</span><div><input type="text" id="pe-exp" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-exp"></span></div>
        <span>${t('AP account')}</span><div><input type="text" id="pe-ap" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-ap"></span></div>
        ${centersOn ? `<span>${t('Usual cost center')}</span><div><input type="text" id="pe-cc" class="pe-w-acct" data-hint="center" autocomplete="off" title="${t('Filled in on new bills from this supplier')}"><span class="pe-acct-name" id="pe-cc-name"></span></div>` : ''}
        <span>${t('Bankgiro')}</span><input type="text" id="pe-bg" class="pe-w-bg" autocomplete="off" maxlength="9" placeholder="NNNN-NNNN">
        <span>${t('Plusgiro')}</span><input type="text" id="pe-pg" class="pe-w-bg" autocomplete="off" maxlength="9" placeholder="NNNNNN-N">
        <span>${t('IBAN')}</span><input type="text" id="pe-iban" class="pe-w-iban" autocomplete="off" maxlength="42">
        <span>${t('BIC')}</span><input type="text" id="pe-bic" class="pe-w-bic" autocomplete="off" maxlength="11">
      </div>
    </div>

    <div class="pe-card" id="pe-customer-card">
      <h2>${t('Customer')}</h2>
      <div class="pe-grid">
        <span>${t('Revenue account')}</span><div><input type="text" id="pe-rev" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-rev"></span></div>
        <span>${t('AR account')}</span><div><input type="text" id="pe-ar" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-ar"></span></div>
        ${flags.vatRegistered ? `<span>${t('VAT code')}</span><div><select id="pe-vat"><option value="">—</option>${vatCodes.map((v) => `<option value="${E(v.vat_code)}">${E(v.vat_code)} · ${E(t(v.description || ''))}</option>`).join('')}</select></div>` : ''}
      </div>
    </div>

    <div class="pe-card pe-notes-card">
      <h2>${t('Notes')}</h2>
      <textarea id="pe-notes" class="pe-notes" maxlength="2000"></textarea>
    </div>
  </div>

  <div style="display:flex;gap:12px;align-items:center">
    <button class="btn-primary" id="pe-save" type="button">${t('Save')}</button>
    <button class="btn-sm" id="pe-back" type="button">${t('Back')}</button>
    <button class="btn-sm danger" id="pe-delete" type="button" style="display:none">${t('Delete')}</button>
    <span class="pe-msg" id="pe-msg"></span>
  </div>
</div>
<script>
(function () {
'use strict';
window.__fbFlags = ${flagsJson};
const COMPANY = ${J(company)};
let PARTNER_ID = ${J(partnerId)};
const PRESET = ${J(preset)};
const FROM_CUSTOMERS = ${fromCustomers ? 'true' : 'false'};
const BACK = '/' + COMPANY + (${J(backTo)} || (FROM_CUSTOMERS ? '/receivables?tab=customers' : '/payables?tab=partners'));

const FIELDS = {
  name: 'pe-name', tax_id: 'pe-tax', default_currency: 'pe-ccy', payment_terms_days: 'pe-terms',
  address: 'pe-address', postal_code: 'pe-postal', city: 'pe-city', state: 'pe-state', country: 'pe-country', email: 'pe-email', notes: 'pe-notes',
  default_expense_account: 'pe-exp', default_ap_account: 'pe-ap',
  default_revenue_account: 'pe-rev', default_ar_account: 'pe-ar',
  bankgiro: 'pe-bg', plusgiro: 'pe-pg', iban: 'pe-iban', bic: 'pe-bic',
};
const CENTERS_ON = ${centersOn ? 'true' : 'false'};
if (CENTERS_ON) FIELDS.default_cost_center = 'pe-cc';
if (document.getElementById('pe-vat')) FIELDS.default_sales_vat_code = 'pe-vat';
const FLAGS = { is_vendor: 'pe-vendor', is_customer: 'pe-customer', is_active: 'pe-active' };
// The parts of an address a country doesn't use (api/src/addresses.js).
const HIDDEN_PARTS = ${J(hiddenParts())};
function hidden() { return HIDDEN_PARTS[el('pe-country').value] || []; }
let accounts = [];
let currencies = [];
let centers = [];
let saved = null;   // last saved state, for the unsaved-changes check
let saving = false;

function el(id) { return document.getElementById(id); }
function msg(text, cls) { const m = el('pe-msg'); m.textContent = text || ''; m.className = 'pe-msg' + (cls ? ' ' + cls : ''); }
function api(action, body) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body || {})) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      if (!res || res.ok === false || res.error) throw new Error((res && res.error) || fbT('Request failed'));
      return res.data !== undefined ? res.data : res;
    });
}

function state() {
  const s = {};
  Object.keys(FIELDS).forEach(function (k) { s[k] = el(FIELDS[k]).value.trim(); });
  Object.keys(FLAGS).forEach(function (k) { s[k] = el(FLAGS[k]).checked; });
  s.default_currency = s.default_currency.toUpperCase();
  hidden().forEach(function (k) { s[k] = ''; });   // not used in that country
  return s;
}
function dirty() { return saved && JSON.stringify(state()) !== JSON.stringify(saved); }
// "Unsaved changes" beside the title, and a question before leaving.
const UNSAVED = FB.unsaved('pe-dirty', function () {
  const d = !!dirty();
  if (d && el('pe-msg').classList.contains('ok')) msg('');   // an old "Saved."
  return d;
});
function fill(p) {
  Object.keys(FIELDS).forEach(function (k) {
    const v = p[k];
    if (k === 'default_sales_vat_code' && v && ![].some.call(el(FIELDS[k]).options, function (o) { return o.value === v; })) el(FIELDS[k]).add(new Option(v, v));   // since deactivated
    el(FIELDS[k]).value = v == null ? (k === 'payment_terms_days' ? '30' : '') : String(v);
  });
  // Payment details are stored as digits / no spaces; shown in their usual
  // groups (bankgiro NNNN-NNNN, plusgiro NNNNNN-N, IBAN in fours).
  const giro = function (v, tail) { const d = String(v || '').replace(/[^0-9]/g, ''); return d.length > tail ? d.slice(0, d.length - tail) + '-' + d.slice(-tail) : d; };
  if (p.bankgiro) el('pe-bg').value = giro(p.bankgiro, 4);
  if (p.plusgiro) el('pe-pg').value = giro(p.plusgiro, 1);
  if (p.iban) el('pe-iban').value = String(p.iban).replace(/(.{4})/g, '$1 ').trim();
  el('pe-vendor').checked = p.is_vendor !== false;
  el('pe-customer').checked = p.is_customer === true;
  el('pe-active').checked = p.is_active !== false;
  roles(); addressParts(); acctNames(); centerName();
  saved = state();
}

function addressParts() {
  const off = hidden();
  document.querySelectorAll('[data-part]').forEach(function (x) { x.hidden = off.indexOf(x.dataset.part) >= 0; });
}
// When the field is left, not on change: the arrow keys change it at every step.
el('pe-country').addEventListener('blur', addressParts);
el('pe-country').addEventListener('change', function () { if (document.activeElement !== this) addressParts(); });   // filled in by the browser

// Vendor / Customer sections follow the role boxes; at least one role.
function roles() {
  el('pe-vendor-card').classList.toggle('pe-hidden', !el('pe-vendor').checked);
  el('pe-customer-card').classList.toggle('pe-hidden', !el('pe-customer').checked);
  document.querySelector('.pe-sections').classList.toggle('pe-both', el('pe-vendor').checked && el('pe-customer').checked);
}
el('pe-vendor').addEventListener('change', roles);
el('pe-customer').addEventListener('change', roles);

function acctNames() {
  document.querySelectorAll('.pe-acct-name[data-for]').forEach(function (s) {
    const code = el(s.dataset.for).value.trim();
    const a = accounts.find(function (x) { return x.account_code === code; });
    s.textContent = code ? (a ? a.account_name : 'unknown account') : '';
  });
}

function centerName() {
  if (!CENTERS_ON) return;
  const id = el('pe-cc').value.trim();
  const c = centers.find(function (x) { return x.center_id === id && x.center_type === 'Cost'; });
  el('pe-cc-name').textContent = !id ? '' : !c ? fbT('unknown cost center')
    : (c.name || '') + (c.is_active === false ? ' (' + fbT('inactive') + ')' : '');
}
function attachCenter(inp) {
  FB.dropdown.attach(inp, {
    keys: true,   // arrows, Enter, Tab, Esc: this page has no FB.form
    minWidth: 220,
    source: function (q) {
      q = (q || '').trim().toLowerCase();
      return centers.filter(function (c) {
        return c.center_type === 'Cost' && c.is_active !== false
          && (!q || c.center_id.toLowerCase().indexOf(q) >= 0 || (c.name || '').toLowerCase().indexOf(q) >= 0);
      }).map(function (c) { return { primary: c.center_id, secondary: c.name || '', data: { code: c.center_id } }; });
    },
    onPick: function (item, input) { input.value = item.data.code; centerName(); }
  });
  inp.addEventListener('input', centerName);
}
function attachAccount(inp) {
  FB.dropdown.attach(inp, {
    keys: true,   // arrows, Enter, Tab, Esc: this page has no FB.form
    source: function (q) {
      q = (q || '').trim().toLowerCase();
      return accounts.filter(function (a) {
        return a.is_active !== false && (!q || (a.account_code || '').toLowerCase().indexOf(q) >= 0 || (a.account_name || '').toLowerCase().indexOf(q) >= 0);
      }).map(function (a) { return { primary: a.account_code, secondary: a.account_name || '', data: { code: a.account_code } }; });
    },
    onPick: function (item, input) { input.value = item.data.code; acctNames(); }
  });
  inp.addEventListener('input', acctNames);
}
function attachCurrency(inp) {
  FB.dropdown.attach(inp, {
    keys: true,   // arrows, Enter, Tab, Esc: this page has no FB.form
    source: function (q) {
      q = (q || '').trim().toLowerCase();
      return currencies.filter(function (c) {
        return !q || (c.code || '').toLowerCase().indexOf(q) >= 0 || (c.name || '').toLowerCase().indexOf(q) >= 0;
      }).map(function (c) { return { primary: (c.code || '').toUpperCase(), secondary: c.name || '', data: { code: (c.code || '').toUpperCase() } }; });
    },
    onPick: function (item, input) { input.value = item.data.code; }
  });
}

function save() {
  if (saving) return;
  document.querySelectorAll('.req').forEach(function (x) { x.classList.remove('req'); });
  const s = state();
  if (!s.name) { msg(fbT('Name required'), 'err'); el('pe-name').classList.add('req'); el('pe-name').focus(); return; }
  if (!s.is_vendor && !s.is_customer) { msg(fbT('Tick Vendor, Customer or both'), 'err'); return; }
  saving = true;
  msg(fbT('Saving…'), '');
  const partner = Object.assign({ partner_id: PARTNER_ID || null }, s);
  partner.payment_terms_days = s.payment_terms_days === '' ? 30 : Number(s.payment_terms_days);
  Object.keys(partner).forEach(function (k) { if (partner[k] === '') partner[k] = null; });
  api('partner.upsert', { partner: partner }).then(function (d) {
    saving = false;
    const warn = (d.warnings || []).length ? ' Possible duplicate: ' + d.warnings.join('; ') + '.' : '';
    if (!PARTNER_ID) {
      PARTNER_ID = d.partnerId;
      history.replaceState(null, '', '/' + COMPANY + '/partner/' + encodeURIComponent(PARTNER_ID) + location.search);
    }
    saved = state();
    el('pe-title').textContent = s.name;
    document.title = s.name + ' - freeBooks';
    UNSAVED.refresh();
    msg(fbT('Saved.') + warn, warn ? 'warn' : 'ok');
    load(true);
  }).catch(function (e) { saving = false; msg(e.message, 'err'); });
}

function back() {
  if (!dirty()) { window.location.href = BACK; return; }
  FB.modal.open({
    title: fbT('Leave without saving?'),
    body: fbT('Your changes to this partner are not saved.'),
    buttons: [
      { label: fbT('Keep editing'), onClick: function (m) { m.close(); } },
      { label: fbT('Save'), primary: true, onClick: function (m) { m.close(); save(); } },
      { label: fbT('Discard'), danger: true, onClick: function (m) { m.close(); saved = state(); window.location.href = BACK; } },
    ],
  });
}

function del() {
  FB.modal.open({
    title: fbT('Delete {name}?', { name: el('pe-name').value || fbT('this partner') }),
    body: fbT('The partner is removed. This can\\u2019t be undone.'),
    buttons: [
      { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
      { label: fbT('Delete'), danger: true, onClick: function (m) {
          m.close();
          api('partner.delete', { partnerId: PARTNER_ID }).then(function () { saved = state(); window.location.href = BACK; })
            .catch(function (e) { msg(e.message, 'err'); });
        } },
    ],
  });
}

function load(quiet) {
  if (!PARTNER_ID) { if (!quiet) { el('pe-customer').checked = !!PRESET.customer; el('pe-vendor').checked = !PRESET.customer; el('pe-ccy').value = el('pe-ccy').placeholder; el('pe-country').value = ${J(isCountry(flags.jurisdiction) ? flags.jurisdiction : '')}; addressParts(); roles(); saved = state(); } return; }
  api('partner.get', { partnerId: PARTNER_ID }).then(function (p) {
    if (!quiet) fill(p);
    el('pe-title').textContent = p.name;
    document.title = p.name + ' - freeBooks';
    const bills = Number(p.bill_count || 0), invoices = Number(p.invoice_count || 0);
    const inv = invoices ? esc(fbTn('{n} invoice|{n} invoices', invoices)) + (bills ? ' \\u00b7 ' : '') : '';
    el('pe-meta').innerHTML = inv + (bills
      ? esc(fbTn('{n} bill|{n} bills', bills)) + (p.open_bill_count ? ' (' + esc(fbT('{n} open', { n: p.open_bill_count })) + ')' : '') + (p.is_active === false ? ' \\u00b7 ' + esc(fbT('inactive')) : '')
      : inv ? '' : esc(p.is_active === false ? fbT('Inactive') : FROM_CUSTOMERS ? fbT('No invoices yet') : fbT('No bills yet')));
    // A partner with bills or invoices is kept (deactivate it instead).
    el('pe-delete').style.display = bills || invoices ? 'none' : '';
  }).catch(function (e) { msg(e.message, 'err'); });
}

el('pe-save').addEventListener('click', save);
el('pe-back').addEventListener('click', back);
el('pe-delete').addEventListener('click', del);

if (window.FB && FB.keys) {
  FB.keys.register('partner-edit', {
    active: function () { return !!el('pe-save'); },
    bindings: [
      { key: 'w', mode: 'NORMAL', hint: 'save',
        when: function () { const a = document.activeElement; return !(a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.type !== 'checkbox'); },
        run: save },
    ],
  });
}
const PAGE = el('pe-save');
// Esc: leaves a field first, then goes back (the same plain handler as New
// Payment, so it works whatever the key mode).
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape' || !PAGE.isConnected || document.querySelector('.fb-modal-overlay')) return;   // this page was left
  e.preventDefault();   // else the browser's own Esc (stop loading) cancels going back
  const a = e.target;   // where it was pressed: common.js may have left the field already
  // A tick box has nothing typed to leave: one Esc goes back.
  if (a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.type !== 'checkbox') { a.blur(); return; }
  back();
});

Promise.all([
  fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).catch(function () { return []; }),
  fetch('/db/currencies.json').then(function (r) { return r.json(); }).catch(function () { return []; }),
  CENTERS_ON ? api('center.list').catch(function () { return []; }) : [],
]).then(function (res) {
  accounts = Array.isArray(res[0]) ? res[0] : [];
  currencies = Array.isArray(res[1]) ? res[1] : [];
  document.querySelectorAll('.pe-acct').forEach(attachAccount);
  attachCurrency(el('pe-ccy'));
  // It starts filled in: the click that enters it selects it, so typing
  // replaces it (Tab does that by itself). A second click places the caret.
  let entered = false;
  el('pe-ccy').addEventListener('mousedown', function () { entered = document.activeElement !== this; });
  el('pe-ccy').addEventListener('click', function () { if (entered) this.select(); entered = false; });
  acctNames();
  centers = Array.isArray(res[2]) ? res[2] : [];
  if (CENTERS_ON) { attachCenter(el('pe-cc')); centerName(); }
});
load(false);
if (!PARTNER_ID) setTimeout(function () { el('pe-name').focus(); }, 0);
})();
<\/script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handlePartnerPage };
