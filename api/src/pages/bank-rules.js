'use strict';
// Accounting → Booking rules (2026-12-10, #326; first built as Bank → Rules):
// the rules (bank_mappings) that book a statement line to an account by its
// text — per account they apply to (a bank, the tax account, a card; "All
// accounts" = any). Named "booking rules", not "statement rules", so they
// aren't confused with the Statements reports. Rules are learned from
// approved Inbox rule suggestions; here they can be seen, edited, switched
// off and deleted. The jurisdiction pack's starter rules (SE: the tax
// account) arrive in Inbox → New Rule by themselves, the first time an
// account's statement is uploaded (agent-loop.js _offerPackRules).

function rulesTabJS() {
  return `
// ========== RULES TAB — FB.list ==========
var ruleAccountOptions = [{ value: '', label: fbT('All accounts') }];
var MATCH_TYPES = [
  { value: 'contains', label: fbT('contains') }, { value: 'starts_with', label: fbT('starts with') },
  { value: 'exact', label: fbT('is exactly') }, { value: 'regex', label: fbT('regex') },
];
var AMOUNT_SIGNS = [
  { value: 'any', label: fbT('In or out') }, { value: 'positive', label: fbT('In (+)') }, { value: 'negative', label: fbT('Out (−)') },
];
function optLabel(opts, v) { var o = opts.filter(function (x) { return x.value === (v || ''); })[0]; return o ? o.label : (v || ''); }

fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).then(function (rows) {
  // Statement accounts: balance-sheet accounts (a bank, the tax account, a card).
  ruleAccountOptions = [{ value: '', label: fbT('All accounts') }].concat((rows || [])
    .filter(function (a) { return a.account_type === 'Asset' || a.account_type === 'Liability'; })
    .map(function (a) { return { value: a.account_code, label: a.account_code + ' ' + a.account_name }; }));
  if (window.rulesList) rulesList.render();
}).catch(function () {});

// Center (only while cost and profit centers are on): 'cost:<id>' or
// 'profit:<id>'. A linked cost center brings its profit center when booked.
var ruleCenters = [];
var ruleCentersUsed = {};
function ruleCenterOf(m) { return m.cost_center ? 'cost:' + m.cost_center : (m.profit_center ? 'profit:' + m.profit_center : ''); }
function ruleCenterBody(v) {
  if (!CENTERS_ON) return {};
  v = v || '';
  if (v.indexOf('cost:') === 0) return { cost_center: v.slice(5) };
  return { cost_center: null, profit_center: v ? v.slice(7) : null };
}
function ruleCenterOptions() {
  return [{ value: '', label: fbT('- none -') }].concat(ruleCenters.map(function (c) {
    return { value: (c.center_type === 'Cost' ? 'cost:' : 'profit:') + c.center_id, active: c.is_active !== false,
      label: (c.center_type === 'Cost' ? fbT('Cost center') : fbT('Profit center')) + ': ' + c.center_id + (c.name ? ' — ' + c.name : '')
        + (c.is_active === false ? ' (' + fbT('inactive') + ')' : '') };
  }).filter(function (o) { return o.active || ruleCentersUsed[o.value]; }));
}
if (CENTERS_ON) fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'center.list', companyId: COMPANY }) })
  .then(function (r) { return r.json(); }).then(function (res) {
    ruleCenters = (res && res.data) || [];
    if (window.rulesList) rulesList.render();
  }).catch(function () {});

var rulesList = FB.list.create({
  keysId: 'bank-rules',
  empty: esc(fbT('No booking rules yet. Add one with the New rule button (or press n): a pattern in the bank text and the account it books to.')),
  tbody: 'rules-tbody',
  companyId: function () { return COMPANY; },
  newHint: 'new rule',
  active: function () { var p = document.getElementById('tab-rules'); return !!(p && p.classList.contains('active')); },
  hint: 'A line on an uploaded statement whose text matches a rule is booked to the rule’s account. A rule for one account wins over an "All accounts" rule. New rules come from Inbox → New Rule.',
  columns: [
    { field: 'statement_account', type: 'select', label: 'Applies to', sortable: true, filterType: 'list', hint: 'account',
      options: function () { return ruleAccountOptions; },
      display: function (v) { return v ? esc(optLabel(ruleAccountOptions, v)) : '<span class="pe-ro">' + esc(fbT('All accounts')) + '</span>'; } },
    { field: 'pattern', type: 'text', required: true, label: 'Text', sortable: true, filterType: 'text' },
    { field: 'match_type', type: 'select', label: 'Match', sortable: true, filterType: 'list', options: MATCH_TYPES,
      display: function (v) { return esc(optLabel(MATCH_TYPES, v)); } },
    { field: 'amount_sign', type: 'select', label: 'Amount', sortable: true, filterType: 'list', options: AMOUNT_SIGNS,
      display: function (v) { return esc(optLabel(AMOUNT_SIGNS, v || 'any')); } },
    { field: 'debit_account', type: 'text', required: true, label: 'Book to', sortable: true, filterType: 'text', hint: 'account' },
  ].concat(CENTERS_ON ? [
    { field: 'center', type: 'select', label: 'Center', sortable: true, filterType: 'list', options: ruleCenterOptions,
      display: function (v) {
        if (!v) return '';
        var o = ruleCenterOptions().filter(function (x) { return x.value === v; })[0];
        return '<span title="' + FB.util.escAttr(o ? o.label : v) + '">' + esc(v.slice(v.indexOf(':') + 1)) + (o && !o.active ? ' (' + esc(fbT('inactive')) + ')' : '') + '</span>';
      } },
  ] : []).concat([
    { field: 'is_active', type: 'checkbox', label: 'Active', align: 'center', filterType: 'list',
      display: function (v) { return v ? 'Yes' : 'No'; } },
  ]),
  blank: function () { return { statement_account: '', pattern: '', match_type: 'contains', amount_sign: 'any', debit_account: '', center: '', is_active: true }; },
  isBlank: function (b) { return !b.pattern && !b.debit_account; },
  same: function (b, s) {
    return (b.statement_account || '') === (s.statement_account || '') && b.pattern === s.pattern && b.match_type === s.match_type
      && (b.amount_sign || 'any') === (s.amount_sign || 'any') && b.debit_account === s.debit_account && (b.center || '') === (s.center || '') && !!b.is_active === !!s.is_active;
  },
  validate: function (d) { return (d.pattern && d.debit_account) ? null : fbT('Text and account required'); },
  firstField: function (isNew) { return isNew ? 'statement_account' : 'pattern'; },
  list: { action: 'mapping.list',
    map: function (m, i, all) {
      if (i === 0) { ruleCentersUsed = {}; all.forEach(function (x) { ruleCentersUsed[ruleCenterOf(x)] = true; }); }
      return { _key: m.mapping_id, mapping_id: m.mapping_id, statement_account: m.statement_account || '', pattern: m.pattern || '',
      match_type: m.match_type || 'contains', amount_sign: m.amount_sign || 'any', debit_account: m.debit_account || '', center: ruleCenterOf(m), is_active: m.is_active !== false }; } },
  save: { action: 'mapping.upsert',
    body: function (d) { return { mapping: Object.assign(ruleCenterBody(d.center), { mapping_id: d._isNew ? null : d._key, statement_account: d.statement_account || null, pattern: d.pattern,
      match_type: d.match_type, amount_sign: d.amount_sign, debit_account: d.debit_account, credit_account: d.debit_account, is_active: !!d.is_active }) }; },
    focusKey: function (d, res) { return d._isNew ? (res.mappingId || d._key) : d._key; } },
  del: { action: 'mapping.delete',
    body: function (d) { return { mappingId: d._key }; },
    confirm: function (d) { return fbT('Delete the rule “{pattern}”? Statements are then matched without it.', { pattern: d.pattern }); } },
});

`;
}

module.exports = { rulesTabJS };
