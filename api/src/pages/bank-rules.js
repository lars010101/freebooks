'use strict';
// Accounting → Booking rules (2026-12-10, #326; first built as Bank → Rules):
// the rules (bank_mappings) that book a statement line to an account by its
// text — per account they apply to (a bank, the tax account, a card; "All
// accounts" = any). Named "booking rules", not "statement rules", so they
// aren't confused with the Statements reports. Rules are learned from
// approved Inbox rule suggestions; here they can be seen, edited, switched
// off and deleted. The jurisdiction pack's starter rules (SE: the tax
// account) are offered from here, and from a hint in Inbox → New Rule.

function rulesTabJS(packTemplates) {
  return `
// ========== RULES TAB — FB.list ==========
var RULE_PACK_TEMPLATES = ${JSON.stringify(packTemplates || [])};
var ruleAccountOptions = [{ value: '', label: 'All accounts' }];
var MATCH_TYPES = [
  { value: 'contains', label: 'contains' }, { value: 'starts_with', label: 'starts with' },
  { value: 'exact', label: 'is exactly' }, { value: 'regex', label: 'regex' },
];
var AMOUNT_SIGNS = [
  { value: 'any', label: 'In or out' }, { value: 'positive', label: 'In (+)' }, { value: 'negative', label: 'Out (−)' },
];
function optLabel(opts, v) { var o = opts.filter(function (x) { return x.value === (v || ''); })[0]; return o ? o.label : (v || ''); }

fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).then(function (rows) {
  // Statement accounts: balance-sheet accounts (a bank, the tax account, a card).
  ruleAccountOptions = [{ value: '', label: 'All accounts' }].concat((rows || [])
    .filter(function (a) { return a.account_type === 'Asset' || a.account_type === 'Liability'; })
    .map(function (a) { return { value: a.account_code, label: a.account_code + ' ' + a.account_name }; }));
  if (window.rulesList) rulesList.render();
}).catch(function () {});

var rulesList = FB.list.create({
  keysId: 'bank-rules',
  tbody: 'rules-tbody',
  companyId: function () { return COMPANY; },
  newHint: 'new rule',
  active: function () { var p = document.getElementById('tab-rules'); return !!(p && p.classList.contains('active')); },
  hint: 'A line on an uploaded statement whose text matches a rule is booked to the rule\\'s account. A rule for one account wins over an "All accounts" rule. New rules come from Inbox → New Rule.',
  columns: [
    { field: 'statement_account', type: 'select', label: 'Applies to', sortable: true, filterType: 'list', hint: 'account',
      options: function () { return ruleAccountOptions; },
      display: function (v) { return v ? esc(optLabel(ruleAccountOptions, v)) : '<span class="pe-ro">All accounts</span>'; } },
    { field: 'pattern', type: 'text', label: 'Text', sortable: true, filterType: 'text' },
    { field: 'match_type', type: 'select', label: 'Match', sortable: true, filterType: 'list', options: MATCH_TYPES,
      display: function (v) { return esc(optLabel(MATCH_TYPES, v)); } },
    { field: 'amount_sign', type: 'select', label: 'Amount', sortable: true, filterType: 'list', options: AMOUNT_SIGNS,
      display: function (v) { return esc(optLabel(AMOUNT_SIGNS, v || 'any')); } },
    { field: 'debit_account', type: 'text', label: 'Book to', sortable: true, filterType: 'text', hint: 'account' },
    { field: 'is_active', type: 'checkbox', label: 'Active', align: 'center', filterType: 'list',
      display: function (v) { return v ? 'Yes' : 'No'; } },
  ],
  blank: function () { return { statement_account: '', pattern: '', match_type: 'contains', amount_sign: 'any', debit_account: '', is_active: true }; },
  isBlank: function (b) { return !b.pattern && !b.debit_account; },
  same: function (b, s) {
    return (b.statement_account || '') === (s.statement_account || '') && b.pattern === s.pattern && b.match_type === s.match_type
      && (b.amount_sign || 'any') === (s.amount_sign || 'any') && b.debit_account === s.debit_account && !!b.is_active === !!s.is_active;
  },
  validate: function (d) { return (d.pattern && d.debit_account) ? null : 'Text and account required'; },
  firstField: function (isNew) { return isNew ? 'statement_account' : 'pattern'; },
  list: { action: 'mapping.list',
    map: function (m) { return { _key: m.mapping_id, mapping_id: m.mapping_id, statement_account: m.statement_account || '', pattern: m.pattern || '',
      match_type: m.match_type || 'contains', amount_sign: m.amount_sign || 'any', debit_account: m.debit_account || '', is_active: m.is_active !== false }; } },
  save: { action: 'mapping.upsert',
    body: function (d) { return { mapping: { mapping_id: d._isNew ? null : d._key, statement_account: d.statement_account || null, pattern: d.pattern,
      match_type: d.match_type, amount_sign: d.amount_sign, debit_account: d.debit_account, credit_account: d.debit_account, is_active: !!d.is_active } }; },
    focusKey: function (d, res) { return d._isNew ? (res.mappingId || d._key) : d._key; } },
  del: { action: 'mapping.delete',
    body: function (d) { return { mappingId: d._key }; },
    confirm: function (d) { return 'Delete the rule "' + d.pattern + '"? Statements are then matched without it.'; } },
});

// Starter rules from the jurisdiction pack — offered as rule suggestions.
function offerPackRules(account) {
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'mapping.pack_suggest', companyId: COMPANY, statementAccount: account }) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      if (!res || res.ok === false || res.error) { FB.status.show((res && res.error && res.error.message) || 'Could not offer the rules', true); return; }
      var d = res.data || {};
      FB.status.show(d.offered
        ? 'Offered ' + d.offered + ' standard booking rule(s) — approve them in Inbox → New Rule'
        : 'Nothing new to offer: every standard rule is already a rule or a suggestion', !d.offered);
      if (typeof onPackOffered === 'function') onPackOffered(account);
      window.dispatchEvent(new Event('fb:queue-changed'));
    })
    .catch(function (e) { FB.status.show(e.message, true); });
}
(function () {
  var box = document.getElementById('rules-pack');
  if (!box || !RULE_PACK_TEMPLATES.length) return;
  box.innerHTML = RULE_PACK_TEMPLATES.map(function (t) {
    return '<a class="fb-tag" data-pack-account="' + esc(t.account) + '" title="Adds the standard rules for this account to Inbox → New Rule, to approve">'
      + 'Suggest standard booking rules for ' + esc(t.label) + ' (' + esc(t.account) + ')</a>';
  }).join(' ');
  box.hidden = false;
  box.addEventListener('click', function (e) {
    var a = e.target.closest('[data-pack-account]');
    if (a) offerPackRules(a.dataset.packAccount);
  });
})();
`;
}

// The pack's starter-rule templates for accounts this company has, and
// whether each was offered already (settings pack_rules_offered:<account>).
async function packTemplatesFor(query, company) {
  const out = [];
  try {
    const { getJurisdictionPack } = require('../jurisdiction-packs');
    const co = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @cid LIMIT 1`, { cid: company });
    const pack = getJurisdictionPack(co.length ? co[0].jurisdiction : '');
    const tpl = (pack && pack.bankRuleTemplates) || {};
    const accts = Object.keys(tpl).filter((k) => !k.startsWith('_'));
    if (!accts.length) return out;
    const have = new Set((await query(`SELECT account_code FROM accounts WHERE company_id = @cid`, { cid: company })).map((r) => String(r.account_code)));
    const offered = new Set((await query(`SELECT key FROM settings WHERE company_id = @cid AND key LIKE 'pack_rules_offered:%'`, { cid: company }))
      .map((r) => String(r.key).slice('pack_rules_offered:'.length)));
    accts.filter((a) => have.has(a)).forEach((a) => out.push({ account: a, label: tpl[a].label || a, offered: offered.has(a) }));
  } catch (e) { /* no templates shown */ }
  return out;
}

module.exports = { rulesTabJS, packTemplatesFor };
