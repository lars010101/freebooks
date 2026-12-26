'use strict';

/**
 * The Vendors list (Payables) and the Customers list (Receivables): one list
 * over partners, with the columns each side needs. `customers`: Customers;
 * `vat`: with the VAT code; `split`: customers have their own page, so Vendors
 * leaves out those who are only customers.
 */
function partnersTabJS({ customers = false, vat = false, split = false } = {}) {
  const panel = customers ? 'customers' : 'vendors';
  const type = customers ? 'customer' : split ? 'vendor' : '';
  const role = customers ? '?role=customer' : '';
  return `
// ========== PARTNERS — FB.list (P3 consolidated) ==========
// The Partners register is a declarative FB.list config. The framework owns the
// add row, nav (j/k incl. add row, gg/G), edit lifecycle (i/Enter/click),
// dirty buffers (w writes, u reverts, Esc exits WITHOUT saving — fixing the
// old Esc-auto-saves doctrine violation), x delete with confirm, and the
// shared leave-guard modal. Screen-specific extras (~ toggle active) are
// declared via extraBindings.
var partnerAccountsList = [];
var partnerCurrenciesList = [];
window.allPartners = []; // read by payables-bills.js bill partner dropdown

function loadPartnerAccounts() {
  if (partnerAccountsList.length) return;
  fetch('/api/' + COMPANY + '/accounts').then(function(r){ return r.json(); }).then(function(rows){
    partnerAccountsList = Array.isArray(rows) ? rows : [];
  }).catch(function(){});
}
function loadPartnerCurrencies() {
  if (partnerCurrenciesList.length) return;
  fetch('/db/currencies.json').then(function(r){ return r.json(); }).then(function(list){
    partnerCurrenciesList = Array.isArray(list) ? list : [];
  }).catch(function(){});
}

function partnerAttachCcy(inp) {
  loadPartnerCurrencies();
  FB.dropdown.attach(inp, {
    source: function(q) {
      q = (q || '').trim().toLowerCase();
      return partnerCurrenciesList.filter(function(c) {
        if (!q) return true;
        return (c.code || '').toLowerCase().indexOf(q) >= 0 ||
               (c.name || '').toLowerCase().indexOf(q) >= 0;
      }).map(function(c) {
        return { primary: (c.code || '').toUpperCase(), secondary: c.name || '', data: { code: (c.code || '').toUpperCase() } };
      });
    },
    onPick: function(item, input) {
      input.value = item.data.code;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}
function partnerAttachAcct(inp) {
  loadPartnerAccounts();
  FB.dropdown.attach(inp, {
    source: function(q) {
      q = (q || '').trim().toLowerCase();
      return partnerAccountsList.filter(function(a) {
        if (!q) return true;
        return (a.account_code || '').toLowerCase().indexOf(q) >= 0 ||
               (a.account_name || '').toLowerCase().indexOf(q) >= 0;
      }).map(function(a) {
        return { primary: a.account_code, secondary: a.account_name || '', data: { code: a.account_code } };
      });
    },
    onPick: function(item, input) {
      input.value = item.data.code;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

// Bankgiro NNN-NNNN / NNNN-NNNN (last 4 after the dash), plusgiro NNNNNN-N.
function fmtGiro(v, tail) { var d = String(v || '').replace(/\D/g, ''); return d.length > tail ? d.slice(0, d.length - tail) + '-' + d.slice(-tail) : d; }
function partnerActiveBadge(v) {
  return v !== false
    ? '<span class="badge badge-success">' + esc(fbT('Active')) + '</span>'
    : '<span class="badge badge-neutral">' + esc(fbT('Inactive')) + '</span>';
}

var partnersList = FB.list.create({
  keysId: 'partners',
  empty: function () { return ${customers
    ? `esc(fbT('No customers yet.')) + ' <a href="/' + COMPANY + '/partner/new?role=customer">' + esc(fbT('New customer')) + '</a> ' + esc(fbT('(or press n).'))`
    : `esc(fbT('No vendors yet.')) + ' <a href="/' + COMPANY + '/partner/new">' + esc(fbT('New vendor')) + '</a> ' + esc(fbT('(or press n); vendors named on statements and bills are also suggested in the Inbox.'))`}; },
  ${customers ? "newHint: 'new customer'," : "newHint: 'new vendor',"}
  active: function() {
    var panel = document.getElementById('tab-${panel}');
    return !!(panel && panel.classList.contains('active'));
  },
  tbody: '${panel}-body',
  companyId: function() { return COMPANY; },
  // Read-only list (2026-12-08): the partner page is the editor — Enter or a
  // click on the name opens it, n opens a new one. The inline edit row was
  // too narrow for the partner's fields.
  editable: function () { return false; },
  noActions: true,
  openRow: function (d) { window.location.href = '/' + COMPANY + '/partner/' + encodeURIComponent(d._key) + '${role}'; },
  onNew: function () { window.location.href = '/' + COMPANY + '/partner/new${role}'; },
  onFocus: function(tr) {
    // common.js's j/k deferral reads this: >= 0 means partner nav owns j/k.
    window.fbPartnerSelRow = tr ? +tr.dataset.idx : -1;
  },
  columns: [
    { field: 'name', type: 'text', width: 180, sortable: true, filterType: 'text',
      display: function(v, d) { return d._key ? '<a class="ref-link" href="/' + COMPANY + '/partner/' + encodeURIComponent(d._key) + '${role}">' + esc(v || '') + '</a>' : esc(v || ''); } },
${customers ? `    { field: 'tax_id', type: 'text', width: 120, sortable: true, filterType: 'text' },
    { field: 'email', type: 'text', width: 170, sortable: true, filterType: 'text' },` : ''}
    { field: 'default_currency', type: 'text', width: 40, hint: 'currency', align: 'center', uppercase: true, attach: partnerAttachCcy, sortable: true, filterType: 'list',
      // None saved: bills use the company's currency, shown in grey.
      display: function(v) { return v ? esc(v) : '<span class="pe-ro" title="' + esc(fbT('The company’s currency')) + '">' + esc(BASE_CURRENCY) + '</span>'; } },
    { field: 'payment_terms_days', type: 'number', width: 55, align: 'center', sortable: true, filterType: 'amount' },
${customers ? `    { field: 'default_revenue_account', type: 'text', width: 100, hint: 'account', sortable: true, filterType: 'text' },
    { field: 'default_ar_account', type: 'text', width: 90, hint: 'account', sortable: true, filterType: 'text' },
${vat ? "    { field: 'default_sales_vat_code', type: 'text', width: 90, hint: 'vat', sortable: true, filterType: 'list' }," : ''}` : `    { field: 'default_expense_account', type: 'text', width: 130, hint: 'account', attach: partnerAttachAcct, sortable: true, filterType: 'text' },
    { field: 'default_ap_account', type: 'text', width: 130, hint: 'account', attach: partnerAttachAcct, sortable: true, filterType: 'text' },
    // Payment details (2026-12-02): checked by their check digits on save
    // (partners.js payDetails); shown in the usual grouped form.
    { field: 'bankgiro', type: 'text', width: 90, sortable: true, filterType: 'text', label: 'Bankgiro', display: function(v) { return v ? esc(fmtGiro(v, 4)) : '<span class="pe-ro">—</span>'; } },
    { field: 'plusgiro', type: 'text', width: 80, sortable: true, filterType: 'text', label: 'Plusgiro', display: function(v) { return v ? esc(fmtGiro(v, 1)) : '<span class="pe-ro">—</span>'; } },
    { field: 'iban', type: 'text', width: 170, sortable: true, filterType: 'text', label: 'IBAN', uppercase: true, display: function(v) { return v ? esc(String(v).replace(/(.{4})/g, '$1 ').trim()) : '<span class="pe-ro">—</span>'; } },
    { field: 'bic', type: 'text', width: 80, sortable: true, filterType: 'text', label: 'BIC', uppercase: true },
    { field: 'is_vendor', type: 'checkbox', align: 'center', width: 50, sortable: true, filterType: 'list', display: function(v) { return v !== false ? '\u2713' : '\u2014'; } },
    { field: 'is_customer', type: 'checkbox', align: 'center', width: 50, sortable: true, filterType: 'list', display: function(v) { return v === true ? '\u2713' : '\u2014'; } },`}
    { field: 'is_active', type: 'checkbox', align: 'center', ro: 'always', sortable: true, filterType: 'list', display: partnerActiveBadge }
  ],
  blank: function() { return { name: '', default_currency: '', payment_terms_days: 30, default_expense_account: '', default_ap_account: '', bankgiro: '', plusgiro: '', iban: '', bic: '', is_vendor: true, is_customer: false, is_active: true }; },
  isBlank: function(b) { return !b.name; },
  same: function(b, s) {
    return b.name === (s.name || '')
      && b.default_currency === (s.default_currency || '')
      && b.payment_terms_days === (s.payment_terms_days != null ? s.payment_terms_days : 30)
      && b.default_expense_account === (s.default_expense_account || '')
      && b.default_ap_account === (s.default_ap_account || '')
      && (b.bankgiro || '') === (s.bankgiro || '') && (b.plusgiro || '') === (s.plusgiro || '')
      && (b.iban || '') === (s.iban || '') && (b.bic || '') === (s.bic || '')
      && (b.is_vendor !== false) === (s.is_vendor !== false)
      && (b.is_customer === true) === (s.is_customer === true);
  },
  validate: function(d) {
    if (!d.name) return fbT('Partner name required.');
    if (d.default_currency && partnerCurrenciesList.length) {
      var ok = partnerCurrenciesList.some(function(c){ return (c.code || '').toUpperCase() === d.default_currency; });
      if (!ok) return fbT('Unknown currency: {code}', { code: d.default_currency });
    }
    return null;
  },
  firstField: function() { return 'name'; },
  track: 'partner',
  list: { action: 'partner.list',${type ? ` body: function() { return { partner_type: '${type}' }; },` : ''}
    map: function(v) { return { tax_id: v.tax_id || '', email: v.email || '', default_revenue_account: v.default_revenue_account || '', default_ar_account: v.default_ar_account || '', default_sales_vat_code: v.default_sales_vat_code || '', partner_id: v.partner_id, name: v.name || '', default_currency: v.default_currency || '', payment_terms_days: v.payment_terms_days != null ? v.payment_terms_days : 30, default_expense_account: v.default_expense_account || '', default_ap_account: v.default_ap_account || '', bankgiro: v.bankgiro || '', plusgiro: v.plusgiro || '', iban: v.iban || '', bic: v.bic || '', is_vendor: v.is_vendor !== false, is_customer: v.is_customer === true, is_active: v.is_active !== false, _key: v.partner_id }; } },
  // payables-bills.js's bill partner dropdown reads the raw allPartners array.
  onLoaded: function(saved) { window.allPartners = saved; },
  save: { action: 'partner.upsert',
    body: function(d) { return { partner: { partner_id: d._isNew ? null : d._key, name: d.name, default_currency: d.default_currency || null, payment_terms_days: parseInt(d.payment_terms_days, 10) || 30, default_expense_account: d.default_expense_account || null, default_ap_account: d.default_ap_account || null, bankgiro: d.bankgiro || null, plusgiro: d.plusgiro || null, iban: d.iban || null, bic: d.bic || null, is_vendor: d.is_vendor !== false, is_customer: d.is_customer === true, is_active: d.is_active !== false } }; },
    focusKey: function(d, res) { return d._isNew ? (res.partnerId || d._key) : d._key; } },
  del: { action: 'partner.delete',
    body: function(d) { return { partnerId: d._key }; },
    confirm: function(d) { return fbT('Delete partner “{name}”?', { name: d.name || d._key }); } },
  extraBindings: function(api) {
    return [
      { key: '~', mode: 'NORMAL', hint: 'toggle active',
        when: function() { var d = api.focusedRow(); return !!(d && !d._isNew); },
        run: function() {
          var d = api.focusedRow();
          if (!d || d._isNew) return;
          var v = { partner_id: d._key, name: d.name, default_currency: d.default_currency || null,
            payment_terms_days: d.payment_terms_days != null ? d.payment_terms_days : 30,
            default_expense_account: d.default_expense_account || null,
            default_ap_account: d.default_ap_account || null,
            // partner.upsert rewrites every column: omitting the role flags
            // made it default is_vendor→true / is_customer→false, silently
            // flipping a customer-only partner into a vendor on toggle.
            is_vendor: d.is_vendor !== false,
            is_customer: d.is_customer === true,
            is_active: d.is_active === false };
          fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({ action:'partner.upsert', companyId: COMPANY, partner: v }) })
            .then(function(r){ return r.json(); })
            .then(function(res){
              var dd = res.data || res;
              if (dd.error || res.error) { FB.status.show(dd.error || res.error, 'err'); return; }
              FB.status.show(v.is_active ? fbT('Marked active.') : fbT('Marked inactive.'), false);
              api.load(d._key);
            })
            .catch(function(e){ FB.status.show(e.message, 'err'); });
        } }
    ];
  }
});

// ── Compat shims for payables-bills.js init ──────────────────────────────────
function loadPartners() { var p = partnersList.load(); loadPartnerCurrencies(); return p; }
function loadPartnerTable() { partnersList.load(); }
function registerPartnerKeyActions() { /* keys registered by FB.list at creation */ }

// Hover suppression while a row is being edited (matches bills tbody).
FB.mode.onChange(function(m) {
  var tb = document.getElementById('${panel}-body');
  if (tb) tb.classList.toggle('insert-mode', m === 'INSERT');
});

${customers ? '' : `// Deep-link: ?tab=partners opens the Vendors tab directly (palette navigate
// entries target it — owner K1 review 2026-07-28). Runs at the end of the
// combined script block: showTab (billsTabJS) + partnersList both exist.
// Deferred to DOMContentLoaded (2026-12-08): called inline, it ran before
// the tab switcher's PAYABLES_TABS was assigned later in the same script, so
// it threw and stopped the rest of the script — the Vendors tab never worked
// when opened by this link.
if ((new URLSearchParams(window.location.search)).get('tab') === 'partners') {
  document.addEventListener('DOMContentLoaded', function () { showTab('vendors'); });
}`}
`;
}

module.exports = { partnersTabJS };
