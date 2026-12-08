'use strict';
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
const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');

async function handlePartnerPage(req, res) {
  const { company, id } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    res.send(buildPartnerPage(company, id || null, flags, req.query));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildPartnerPage(company, partnerId, flags, q) {
  const flagsJson = flagsBootstrapJson(flags);
  const baseCcy = (flags && flags.baseCurrency) || '';
  const preset = { customer: q && q.role === 'customer' };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${partnerId ? 'Partner' : 'New partner'} - freeBooks</title>
${commonStyle()}
<style>
  .pe-sections { display:grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap:16px; margin-bottom:16px; }
  .pe-card { border:1px solid var(--border); border-radius:6px; padding:12px 14px; background:var(--surface); }
  .pe-card h2 { margin:0 0 10px; font-size:0.75rem; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); font-weight:700; }
  .pe-grid { display:grid; grid-template-columns: 140px 1fr; gap:8px 10px; align-items:center; }
  .pe-grid > span { font-size:0.75rem; font-weight:600; color:var(--text-muted); text-transform:uppercase; letter-spacing:.03em; }
  .pe-grid input[type="text"], .pe-grid input[type="email"], .pe-grid input[type="number"], .pe-grid textarea {
    padding:4px 6px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; font-family:inherit;
    background:var(--surface); color:var(--text); box-sizing:border-box; height:30px; }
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
  .pe-meta { color:var(--text-muted); font-size:0.8125rem; margin:-6px 0 14px; }
  .pe-notes { width:100%; min-height:70px; }
  input.req { border-color:var(--danger) !important; }
</style>
</head>
<body>${navBar(company, 'payables')}
<div class="page">
  <div class="header"><h1 id="pe-title">${partnerId ? 'Partner' : 'New partner'}</h1></div>
  <div class="pe-meta" id="pe-meta"></div>

  <div class="pe-sections">
    <div class="pe-card">
      <h2>Partner</h2>
      <div class="pe-grid">
        <span>Name *</span><input type="text" id="pe-name" class="pe-w-name" data-hint="partner" autocomplete="off" maxlength="200">
        <span>Org / VAT number</span><input type="text" id="pe-tax" class="pe-w-org" autocomplete="off" maxlength="20" placeholder="556677-8899">
        <span>Role</span>
        <div class="pe-roles">
          <label><input type="checkbox" id="pe-vendor" checked> Vendor</label>
          <label><input type="checkbox" id="pe-customer"> Customer</label>
        </div>
        <span>Active</span><div class="pe-roles"><label><input type="checkbox" id="pe-active" checked> Active</label></div>
      </div>
    </div>

    <div class="pe-card">
      <h2>Terms</h2>
      <div class="pe-grid">
        <span>Currency</span><div><input type="text" id="pe-ccy" class="pe-w-ccy" data-hint="currency" autocomplete="off" maxlength="3" placeholder="${baseCcy}"></div>
        <span>Payment terms</span><div><input type="number" id="pe-terms" class="pe-w-terms" min="0" max="365" step="1" value="30"> <span class="pe-acct-name">days</span></div>
      </div>
      <h2 style="margin-top:14px">Contact</h2>
      <div class="pe-grid">
        <span>Address</span><textarea id="pe-address" class="pe-w-addr" rows="3" maxlength="400"></textarea>
        <span>Email</span><input type="email" id="pe-email" class="pe-w-email" autocomplete="off" maxlength="200">
      </div>
    </div>

    <div class="pe-card" id="pe-vendor-card">
      <h2>Vendor</h2>
      <div class="pe-grid">
        <span>Expense account</span><div><input type="text" id="pe-exp" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-exp"></span></div>
        <span>AP account</span><div><input type="text" id="pe-ap" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-ap"></span></div>
        <span>Bankgiro</span><input type="text" id="pe-bg" class="pe-w-bg" autocomplete="off" maxlength="9" placeholder="NNNN-NNNN">
        <span>Plusgiro</span><input type="text" id="pe-pg" class="pe-w-bg" autocomplete="off" maxlength="9" placeholder="NNNNNN-N">
        <span>IBAN</span><input type="text" id="pe-iban" class="pe-w-iban" autocomplete="off" maxlength="42">
        <span>BIC</span><input type="text" id="pe-bic" class="pe-w-bic" autocomplete="off" maxlength="11">
      </div>
    </div>

    <div class="pe-card" id="pe-customer-card">
      <h2>Customer</h2>
      <div class="pe-grid">
        <span>Revenue account</span><div><input type="text" id="pe-rev" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-rev"></span></div>
        <span>AR account</span><div><input type="text" id="pe-ar" class="pe-w-acct pe-acct" data-hint="account" autocomplete="off" maxlength="10"><span class="pe-acct-name" data-for="pe-ar"></span></div>
      </div>
    </div>
  </div>

  <div class="pe-card" style="margin-bottom:16px">
    <h2>Notes</h2>
    <textarea id="pe-notes" class="pe-notes" maxlength="2000" style="width:100%;box-sizing:border-box;padding:6px;border:1px solid var(--border);border-radius:4px;font-family:inherit;font-size:0.8125rem;background:var(--surface);color:var(--text)"></textarea>
  </div>

  <div style="display:flex;gap:12px;align-items:center">
    <button class="btn-primary" id="pe-save" type="button">Save</button>
    <button class="btn-sm" id="pe-back" type="button">Back</button>
    <button class="btn-sm danger" id="pe-delete" type="button" style="display:none">Delete</button>
    <span class="pe-msg" id="pe-msg"></span>
  </div>
</div>
<script>
(function () {
'use strict';
window.__fbFlags = ${flagsJson};
const COMPANY = ${JSON.stringify(company)};
let PARTNER_ID = ${JSON.stringify(partnerId)};
const PRESET = ${JSON.stringify(preset)};
const BACK = '/' + COMPANY + '/payables?tab=partners';

const FIELDS = {
  name: 'pe-name', tax_id: 'pe-tax', default_currency: 'pe-ccy', payment_terms_days: 'pe-terms',
  address: 'pe-address', email: 'pe-email', notes: 'pe-notes',
  default_expense_account: 'pe-exp', default_ap_account: 'pe-ap',
  default_revenue_account: 'pe-rev', default_ar_account: 'pe-ar',
  bankgiro: 'pe-bg', plusgiro: 'pe-pg', iban: 'pe-iban', bic: 'pe-bic',
};
const FLAGS = { is_vendor: 'pe-vendor', is_customer: 'pe-customer', is_active: 'pe-active' };
let accounts = [];
let currencies = [];
let saved = null;   // last saved state, for the unsaved-changes check
let saving = false;

function el(id) { return document.getElementById(id); }
function msg(text, cls) { const m = el('pe-msg'); m.textContent = text || ''; m.className = 'pe-msg' + (cls ? ' ' + cls : ''); }
function api(action, body) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body || {})) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      if (!res || res.ok === false || res.error) throw new Error((res && res.error && (res.error.message || res.error)) || 'Request failed');
      return res.data !== undefined ? res.data : res;
    });
}

function state() {
  const s = {};
  Object.keys(FIELDS).forEach(function (k) { s[k] = el(FIELDS[k]).value.trim(); });
  Object.keys(FLAGS).forEach(function (k) { s[k] = el(FLAGS[k]).checked; });
  s.default_currency = s.default_currency.toUpperCase();
  return s;
}
function dirty() { return saved && JSON.stringify(state()) !== JSON.stringify(saved); }
function fill(p) {
  Object.keys(FIELDS).forEach(function (k) {
    const v = p[k];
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
  roles(); acctNames();
  saved = state();
}

// Vendor / Customer sections follow the role boxes; at least one role.
function roles() {
  el('pe-vendor-card').classList.toggle('pe-hidden', !el('pe-vendor').checked);
  el('pe-customer-card').classList.toggle('pe-hidden', !el('pe-customer').checked);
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

function attachAccount(inp) {
  FB.dropdown.attach(inp, {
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
  if (!s.name) { msg('Name required', 'err'); el('pe-name').classList.add('req'); el('pe-name').focus(); return; }
  if (!s.is_vendor && !s.is_customer) { msg('Tick Vendor, Customer or both', 'err'); return; }
  saving = true;
  msg('Saving…', '');
  const partner = Object.assign({ partner_id: PARTNER_ID || null }, s);
  partner.payment_terms_days = s.payment_terms_days === '' ? 30 : Number(s.payment_terms_days);
  Object.keys(partner).forEach(function (k) { if (partner[k] === '') partner[k] = null; });
  api('partner.upsert', { partner: partner }).then(function (d) {
    saving = false;
    const warn = (d.warnings || []).length ? ' Possible duplicate: ' + d.warnings.join('; ') + '.' : '';
    if (!PARTNER_ID) {
      PARTNER_ID = d.partnerId;
      history.replaceState(null, '', '/' + COMPANY + '/partner/' + encodeURIComponent(PARTNER_ID));
    }
    saved = state();
    el('pe-title').textContent = s.name;
    document.title = s.name + ' - freeBooks';
    msg('Saved.' + warn, warn ? 'warn' : 'ok');
    load(true);
  }).catch(function (e) { saving = false; msg(e.message, 'err'); });
}

function back() {
  if (!dirty()) { window.location.href = BACK; return; }
  FB.modal.open({
    title: 'Leave without saving?',
    body: 'Your changes to this partner are not saved.',
    buttons: [
      { label: 'Keep editing', onClick: function (m) { m.close(); } },
      { label: 'Save', primary: true, onClick: function (m) { m.close(); save(); } },
      { label: 'Discard', danger: true, onClick: function (m) { m.close(); saved = state(); window.location.href = BACK; } },
    ],
  });
}

function del() {
  FB.modal.open({
    title: 'Delete ' + (el('pe-name').value || 'this partner') + '?',
    body: 'The partner is removed. This can\\u2019t be undone.',
    buttons: [
      { label: 'Cancel', onClick: function (m) { m.close(); } },
      { label: 'Delete', danger: true, onClick: function (m) {
          m.close();
          api('partner.delete', { partnerId: PARTNER_ID }).then(function () { saved = state(); window.location.href = BACK; })
            .catch(function (e) { msg(e.message, 'err'); });
        } },
    ],
  });
}

function load(quiet) {
  if (!PARTNER_ID) { if (!quiet) { el('pe-customer').checked = !!PRESET.customer; el('pe-vendor').checked = !PRESET.customer; roles(); saved = state(); } return; }
  api('partner.get', { partnerId: PARTNER_ID }).then(function (p) {
    if (!quiet) fill(p);
    el('pe-title').textContent = p.name;
    document.title = p.name + ' - freeBooks';
    const bills = Number(p.bill_count || 0);
    el('pe-meta').innerHTML = bills
      ? bills + ' bill' + (bills === 1 ? '' : 's') + (p.open_bill_count ? ' (' + p.open_bill_count + ' open)' : '') + (p.is_active === false ? ' \\u00b7 inactive' : '')
      : (p.is_active === false ? 'Inactive' : 'No bills yet');
    // A partner with bills is kept (deactivate it instead).
    el('pe-delete').style.display = bills ? 'none' : '';
  }).catch(function (e) { msg(e.message, 'err'); });
}

el('pe-save').addEventListener('click', save);
el('pe-back').addEventListener('click', back);
el('pe-delete').addEventListener('click', del);
window.addEventListener('beforeunload', function (e) { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

if (window.FB && FB.keys) {
  FB.keys.register('partner-edit', {
    active: function () { return !!el('pe-save'); },
    bindings: [
      { key: 'w', mode: 'NORMAL', hint: 'save',
        when: function () { const a = document.activeElement; return !(a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)); },
        run: save },
    ],
  });
}
// Esc: leaves a field first, then goes back (the same plain handler as New
// Payment, so it works whatever the key mode).
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape' || document.querySelector('.fb-modal-overlay')) return;
  const a = document.activeElement;
  if (a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) { a.blur(); return; }
  back();
});

Promise.all([
  fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).catch(function () { return []; }),
  fetch('/db/currencies.json').then(function (r) { return r.json(); }).catch(function () { return []; }),
]).then(function (res) {
  accounts = Array.isArray(res[0]) ? res[0] : [];
  currencies = Array.isArray(res[1]) ? res[1] : [];
  document.querySelectorAll('.pe-acct').forEach(attachAccount);
  attachCurrency(el('pe-ccy'));
  acctNames();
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
