'use strict';
const { J } = require('../html');
const { t, current: currentLang } = require('../i18n');   // #333
const { reqStar, commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');

async function handleJournalVoucherPage(req, res) {
  const { company } = req.params;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Relevance flags (settings-ux-spec §7 item 9): vatRegistered=false drops the
  // Tax Code column + the vat-codes fetch — journal lines carry no tax tags.
  const flags = await getRelevanceFlags(company);
  res.send(buildJournalVoucherPage(company, flags));
}


function buildJournalVoucherPage(company, flags) {
  const vatOn = !flags || flags.vatRegistered !== false;
  const fxOn = !!(flags && flags.fxTracking === 'true');
  const baseCcy = (flags && flags.baseCurrency) || '';
  // Cost Center/Profit Center columns: only while centers are turned on in
  // Settings → Bookkeeping.
  const centersOn = !!(flags && flags.centersEnabled);
  const flagsJson = flagsBootstrapJson(flags);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Journal Voucher')} — freeBooks</title>
${commonStyle()}
<style>
  table.jv-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.jv-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  table.jv-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; }
  table.jv-table input[type=text], table.jv-table input[type=number], table.jv-table select { padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; background:var(--surface); color:var(--text); }
  /* K4: shared attachment-queue rows (fb-attachments.js classes) */
  .fb-attach-row { display:flex; justify-content:space-between; align-items:center; padding:3px 6px; border-bottom:1px solid var(--border); border-radius:3px; }
  .fb-attach-row .fb-att-meta { color:var(--text-muted); font-size:0.6875rem; }
  .fb-attach-row .fb-att-del { border:none; background:none; cursor:pointer; color:var(--danger); font-size:0.875rem; padding:0 4px; }
  /* Row focus (2026-09-11): converged onto the same rgba(61,100,148,…) tint
     as nav-row-focus/.fb-form-cursor (docs/UI.md) — was a solid var(--accent)
     fill forcing every child (.fb-att-meta/.fb-att-del/.fb-att-add-btn) to
     on-accent/white just to stay legible on top of it. A tint this light
     doesn't need that: .fb-att-meta's text-muted, .fb-att-del's danger red,
     and .fb-att-add-btn's text-muted (common.css) all read fine underneath
     unforced, so those three overrides are gone, not just recoloured. */
  .fb-attach-row.fb-form-row-focus { background:rgba(61, 100, 148, 0.18) !important; }
  [data-theme="dark"] .fb-attach-row.fb-form-row-focus { background:rgba(61, 100, 148, 0.35) !important; }
  /* A1 (owner 2026-07-28): read-only original-entry rows shown above the
     swapped reversal rows. Plain-text <td>s (no inputs) — grayed + italic. */
  .jv-orig-hdr td, .jv-orig-line td { color:var(--text-muted); background:var(--bg); font-style:italic; }
  /* Status badge uses the shared .badge component (common.css) — see updateStatusBadge() below */
  /* Normalize disabled/readonly header fields to the same gray background —
     for fields disabled OUTSIDE locked/posted mode (the cost/profit-center
     mutual-exclusion disable below), not the flatten case, which the next
     rule overrides back to transparent at higher specificity. */
  .header-fields input:disabled, .header-fields select:disabled,
  .header-fields input[readonly] { background:var(--bg) !important; }
  /* Posted/view mode: flatten treatment itself is the shared .fb-locked-fields
     component (common.css); this page adds its own layout tweak (no
     horizontal padding) and must re-win the :disabled/[readonly] fight
     against the generic rule above at equal specificity — same selector
     shape, declared later in this file. */
  .header-fields.fb-locked-fields input,
  .header-fields.fb-locked-fields select { padding:4px 0 !important; font-size:0.8125rem; }
  .header-fields.fb-locked-fields input:disabled,
  .header-fields.fb-locked-fields select:disabled,
  .header-fields.fb-locked-fields input[readonly] { background:transparent !important; }
</style>
</head>
<body>${navBar(company, 'newjv')}
<div class="page">
  <div class="header" style="display:flex;justify-content:space-between;align-items:flex-start">
    <div>
      <div style="display:flex;align-items:baseline;gap:14px"><h1>${t('Journal Voucher')}</h1><span id="jv-dirty" role="status" hidden style="color:var(--warning);font-size:0.8125rem;font-weight:600">● ${t('Unsaved changes')}</span></div>
      <p class="sub">
        <span id="jv-status-badge" class="badge badge-info">${t('New')}</span>
        <span id="jv-origin" class="jv-origin" hidden style="margin-left:10px;color:var(--text-muted);font-size:0.8125rem"></span>
      </p>
    </div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn-sm" id="btn-duplicate" data-onclick="duplicateVoucher()" style="display:none" title="${t('New voucher with the same lines (d)')}">⧉ ${t('Duplicate')}</button>
      <button class="btn-sm" id="btn-reversal-mode" data-onclick="toggleReversalMode()">⟲ ${t('Reversal')}</button>
    </div>
  </div>

  <!-- Reversal search panel (hidden by default) -->
  <div id="reversal-panel" style="display:none;margin-bottom:16px;padding:14px;background:var(--warning-bg);border:1px solid var(--warning-border);border-radius:6px">
    <div style="font-weight:600;margin-bottom:8px;color:var(--warning)">${t('Find entry to reverse')}</div>
    <input type="text" id="reversal-search" placeholder="${t('Search by reference or description…')}"
      data-oninput="onReversalSearch(this.value)"
      style="width:400px;padding:7px 10px;border:1px solid var(--warning-border);border-radius:4px;font-size:0.8125rem">
    <div id="reversal-results" style="margin-top:6px;max-height:200px;overflow-y:auto;background:var(--surface);border:1px solid var(--border);border-radius:4px;display:none"></div>
  </div>

  <!-- Correct & Resubmit banner (?correct=<proposalId>): shown only when
       loading a rejected proposal's original (wrong) values for a fresh,
       fully-editable post. -->
  <div id="correction-banner" style="display:none;margin-bottom:16px;padding:14px;background:var(--warning-bg);border:1px solid var(--warning-border);border-radius:6px">
    <div style="font-weight:600;color:var(--warning)">${t('Correcting a rejected proposal')}</div>
    <div style="font-size:0.8125rem;margin-top:4px">${t('Rejected:')} <span id="correction-reason"></span></div>
    <div style="font-size:0.75rem;color:var(--text-muted);margin-top:4px">${t('Lines below are pre-filled with the original (rejected) values — edit and post. This does not touch the original proposal; it stays Rejected for the record.')}</div>
  </div>

  <div class="header-fields">
    <label><span>${t('Date')} ${reqStar()}</span> <input type="date" id="entry-date"></label>
    <label><span>${t('Journal #voucher series')} ${reqStar()}</span> <select id="entry-journal" style="width:180px;height:32px;padding:4px 6px"><option value="">— ${t('loading')} —</option></select></label>
    <label>${t('Doc Nr')} <input type="text" id="jv-reference" readonly style="width:80px;border:1px solid var(--border);border-radius:3px;padding:4px 6px;font-size:0.8125rem"></label>
    <label>${t('Description')} <input type="text" id="entry-desc" placeholder="${t('e.g. Salary payment')}" style="width:400px"></label>
    ${fxOn
      ? '<label>' + t('CCY') + ' <input type="text" id="entry-ccy" data-hint="currency" maxlength="3" autocomplete="off" style="text-transform:uppercase;width:60px" value="' + baseCcy + '"></label>'
      : '<input type="hidden" id="entry-ccy" value="' + baseCcy + '">'}
    <label class="fx-rate-field" style="display:none"><span>${t('FX Rate')} ${reqStar()}</span> <input type="number" id="entry-fx-rate" step="0.000001" style="width:90px"></label>
  </div>

  <div id="jv-pre-attach-section" style="margin-top:6px;padding:12px;border:1px solid var(--border);border-radius:4px;background:var(--bg)">
    <div style="font-size:0.8125rem;font-weight:600;margin-bottom:6px">📎 ${t('Attachments')}</div>
    <input type="file" id="jv-pre-attach-input" style="display:none" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt" data-onchange="addJvAttachment(this)" multiple>
    <div id="jv-pending-list" style="font-size:0.75rem"></div>
  </div>

  <div id="jv-attachment-panel" style="display:none;margin-top:6px;padding:12px;border:1px solid var(--border);border-radius:4px;background:var(--bg)">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <span style="font-size:0.8125rem;font-weight:600">📎 ${t('Attachments for this entry')}</span>
      <label style="cursor:pointer;padding:4px 12px;border:1px solid var(--border);border-radius:3px;background:var(--surface);font-size:0.75rem">
        + Attach
        <input type="file" id="jv-attach-input" style="display:none" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt" data-onchange="uploadJvAttachment(this)">
      </label>
    </div>
    <div id="jv-invoice-doc" style="font-size:0.75rem"></div>
    <div id="jv-attachments-list" style="font-size:0.75rem">
      <span style="color:var(--text-faint);font-size:0.75rem">${t('No attachments yet')}</span>
    </div>
  </div>

  <table class="jv-table">
    <thead>
      <tr>
        <th>${t('Account')} ${reqStar()}</th><th class=\"num\">${t('Debit')} ${reqStar(t('Required: debit or credit'))}</th><th class=\"num\">${t('Credit')} ${reqStar(t('Required: debit or credit'))}</th>
        <th>${t('Line Description')}</th>${vatOn ? '<th>' + t('Tax Code') + '</th><th class=\"num\">' + t('VAT') + '</th>' : ''}${centersOn ? '<th>' + t('Cost Center') + '</th><th>' + t('Profit Center') + '</th>' : ''}<th></th>
      </tr>
    </thead>
    <tbody id="lines-body"></tbody>
  </table>

  <div class="totals">
    <div>${t('Debits:')} <span id="total-dr">0.00</span></div>
    <div>${t('Credits:')} <span id="total-cr">0.00</span></div>
    <div>${t('VAT:')} <span id="total-vat">0.00</span></div>
    <div>${t('Diff:')} <span id="total-diff" style="color:var(--danger)">0.00</span></div>
  </div>

  <div style="margin-top:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <button class="btn-sm" id="btn-add-line" data-onclick="addLine()">+ ${t('Add Line')}</button>
    <button class="btn-primary" id="btn-post" data-onclick="postEntry()">${t('Post Entry')}</button>
    <span id="jv-why" style="font-size:0.8125rem;color:var(--text-muted)"></span>
    <span id="status-msg" style="font-size:0.8125rem"></span>
  </div>
</div>
<script>
  window.__fbFlags = ${flagsJson};
  var COMPANY = ${J(company)};
  var VAT_ON = ${vatOn ? 'true' : 'false'};
  var BASE_CCY = ${J(baseCcy)};
  var FX_ON = ${fxOn ? 'true' : 'false'};
  var CENTERS_ON = ${centersOn ? 'true' : 'false'};
  var accountsMap = {};
  var vatCodes = [];
  var centers = [];
  var currencies = [];
  var currentBatchId = null;
  // The batch being reversed while reversal lines are shown (journal review,
  // 2026-12-07). Post then calls journal.reverse, which mirrors the original
  // exactly (VAT codes and signed VAT included, so the VAT return cancels),
  // marks it reversed and numbers the reversal in its journal. Before, the
  // swapped lines went through journal.post as an ordinary new entry: the VAT
  // lines lost their codes and the original stayed "posted".
  var reversalOf = null;
  var pendingJvAttachments = [];
  // View mode (?batch=<id>): a posted batch loaded read-only. FROM_REPORT
  // (§10.4) reroutes quit back to the originating report instead of the
  // company root.
  var VIEW_BATCH = new URLSearchParams(window.location.search).get('batch');
  // Correct & Resubmit (?correct=<proposalId>): a rejected proposal's
  // original (wrong) lines, loaded fully editable — NOT a view/reversal
  // mode. Mutually exclusive with VIEW_BATCH (a proposal never has a batch).
  var CORRECT_PROPOSAL = new URLSearchParams(window.location.search).get('correct');
  // Duplicate (?duplicate=<batchId>, 2026-12-08): a new voucher with a posted
  // one's lines and date (to edit), a new document number on post.
  var DUPLICATE_OF = new URLSearchParams(window.location.search).get('duplicate');
  var FROM_REPORT = new URLSearchParams(window.location.search).get('from');
  var RPT_START = new URLSearchParams(window.location.search).get('rpt_start') || '';
  var RPT_END = new URLSearchParams(window.location.search).get('rpt_end') || '';
  // Where Esc returns to when this page was opened from another voucher
  // (Duplicate, 2026-12-09): that voucher's own URL, report context and all.
  var BACK_URL = (function () { var b = new URLSearchParams(window.location.search).get('back') || ''; return b.charAt(0) === '/' && b.charAt(1) !== '/' ? b : ''; })();
  var viewBatchLines = null, viewBatchRef = '', viewBatchDate = '', viewBatchDesc = '';
  var viewBatchReversed = false;

  // ── Status badge + reference field ───────────────────────────────────
  // jvStatus: 'new' | 'posted' | 'reversed' (client-side inferred).
  // Posted/reversed are locked and immutable (docs/UI.md posted-vs-draft
  // visual language) — the 🔒 is a second, non-color-dependent signal of
  // that, not just decoration; 'new' is still an editable draft.
  // Reversed is settled history, not a problem needing action → neutral
  // (2026-12-10; red is for Overdue/Rejected — docs/UI.md status chip).
  var JV_STATUS_BADGE_CLASS = { new: 'badge-info', posted: 'badge-success', reversed: 'badge-neutral' };
  var JV_STATUS_LOCKED = { posted: true, reversed: true };
  function updateStatusBadge(status) {
    var el = document.getElementById('jv-status-badge');
    if (!el) return;
    var label = { new: fbT('New'), posted: fbT('Posted'), reversed: fbT('Reversed') }[status] || status;
    el.textContent = JV_STATUS_LOCKED[status] ? ('🔒 ' + label) : label;
    el.className = 'badge ' + (JV_STATUS_BADGE_CLASS[status] || 'badge-neutral');
  }
  function setReference(ref) {
    var el = document.getElementById('jv-reference');
    if (el) el.value = ref || '';
  }

  // ── §1.2 FX Rate behavior ───────────────────────────────────────────────
  // Resolve the FX rate for the currently-selected header currency against
  // BASE_CCY. Hides + clears the field when ccy is blank or the base; shows
  // it and (if empty) pre-fills via fx.rates.get for a foreign currency.
  // Mirrors bill-edit.js's be-ccy resolution pattern.
  // The rate follows the posting date (2026-12-08): a rate the page filled
  // in (data-auto) is replaced when the date or currency changes; a rate the
  // user typed is theirs and stays. (The lookup used to send its params
  // nested under "body", which the server refused — it never filled.)
  function resolveFxRate() {
    var ccyEl = document.getElementById('entry-ccy');
    if (!ccyEl) return;
    var ccy = ccyEl.value.trim().toUpperCase();
    var frf = document.querySelector('.fx-rate-field');
    var rateEl = document.getElementById('entry-fx-rate');
    if (!ccy || ccy === BASE_CCY) {
      if (frf) frf.style.display = 'none';
      if (rateEl) rateEl.value = '';
      return;
    }
    if (frf) frf.style.display = '';
    var date = document.getElementById('entry-date').value;
    if (rateEl && (!rateEl.value || rateEl.dataset.auto === '1') && date) {
      var asked = ccy + '|' + date;
      rateEl.dataset.asked = asked;
      fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action: 'fx.rates.get', companyId: COMPANY, fromCurrency: ccy, toCurrency: BASE_CCY, date: date }) })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (rateEl.dataset.asked !== asked) return;              // a newer date/currency won
          if (rateEl.value && rateEl.dataset.auto !== '1') return;   // typed meanwhile
          var r = res && res.data ? res.data.rate : null;
          if (r != null) {
            rateEl.value = Number(r);
            rateEl.dataset.auto = '1';
          } else {
            // No stored rate for that exact date: leave it empty (post is
            // blocked until one is entered) rather than keep another date's.
            rateEl.value = '';
            rateEl.dataset.auto = '1';
            showStatus(fbT('No {ccy} rate stored for {date} — enter it, or add it on the Exchange Rates page', { ccy: ccy, date: FB.util.fmtDate(date) }), true);
          }
        })
        .catch(function () { /* leave as is — validation blocks an empty rate */ });
    }
  }

  fetch('/api/' + COMPANY + '/accounts')
    .then(r => r.json())
    .then(rows => {
      rows.forEach(a => { accountsMap[a.account_code] = a.account_name; });
      if (VIEW_BATCH) initViewMode();   // accounts needed for line names
      else if (CORRECT_PROPOSAL) applyCorrectionLines(CORRECT_PROPOSAL);
      else if (DUPLICATE_OF) applyDuplicateLines(DUPLICATE_OF);
      else applyPrefill();
    });

  if (VAT_ON)
  fetch('/api/' + COMPANY + '/vat-codes')
    .then(r => r.json())
    .then(rows => {
      if (!Array.isArray(rows)) return;
      vatCodes = rows.filter(v => v.is_active !== false);
      document.querySelectorAll('.tax-select').forEach(sel => populateTaxSelect(sel));
    });

  // Load journals into dropdown (inactive ones only to show a posted voucher's)
  var allJournals = [];
  function journalOption(j) { return '<option value="' + esc(j.journal_id) + '">' + esc(j.code) + ' — ' + esc(j.name) + '</option>'; }
  function showViewJournal() {
    var sel = document.getElementById('entry-journal'), id = (viewBatchLines[0] && viewBatchLines[0].journal_id) || '';
    var own = allJournals.find(function (j) { return j.journal_id === id; });
    if (own && !Array.from(sel.options).some(function (o) { return o.value === id; })) sel.insertAdjacentHTML('beforeend', journalOption(own));
    sel.value = id;
  }
  fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ action:'journals.list', companyId: COMPANY, includeInactive: true }) })
    .then(r => r.json())
    .then(res => {
      var journals = res.data || res;
      var sel = document.getElementById('entry-journal');
      if (!Array.isArray(journals) || journals.length === 0) {
        sel.innerHTML = '<option value="">— ' + esc(fbT('no journals')) + ' —</option>';
        return;
      }
      sel.innerHTML = '<option value="">— ' + esc(fbT('select journal')) + ' —</option>'
        + journals.filter(j => j.active !== false).map(journalOption).join('');
      allJournals = journals;
      // Default to MISC if available
      var miscOpt = Array.from(sel.options).find(o => o.text.startsWith('MISC'));
      if (miscOpt) sel.value = miscOpt.value;
      if (VIEW_BATCH && viewBatchLines) showViewJournal();   // the voucher was loaded first
    })
    .catch(() => {
      document.getElementById('entry-journal').innerHTML = '<option value="">— unavailable —</option>';
    });

  // §2: fetch cost centers once on page load (centers array is consumed by
  // attachCenterDd's source function). Re-attach to any .cc-input already in
  // the DOM (initial blank lines + reversal-prefilled rows).
  if (CENTERS_ON) fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ action:'center.list', companyId: COMPANY }) })
    .then(r => r.json())
    .then(res => { centers = (res.data || res) || []; })
    .then(() => {
      document.querySelectorAll('.cc-input').forEach(function (el) { attachCenterDd(el, 'Cost'); });
      document.querySelectorAll('.pc-input').forEach(function (el) { attachCenterDd(el, 'Profit'); });
    })
    .catch(() => { /* centers stays empty — autocomplete degrades gracefully */ });

  // A line on a VAT account (2641, 2611) is the VAT itself: nothing is added to it.
  function isVatAccount(code) { return vatCodes.some(function (v) { return v.vat_account_input === code || v.vat_account_output === code; }); }
  function lineAccount(tr) { var a = tr.querySelector('.acct-input'); return a ? a.dataset.code || a.value.trim().split(' \u2014 ')[0] : ''; }
  function populateTaxSelect(sel) {
    var current = sel.value;
    sel.innerHTML = '<option value="">\u2014 ' + esc(fbT('none')) + ' \u2014</option>'
      + vatCodes.map(v => '<option value="'+v.vat_code+'"'+(v.vat_code===current?' selected':'')+'>'+v.vat_code+' \u2014 '+v.description+'</option>').join('');
  }

  // ── Account autocomplete (FB.dropdown) ────────────────────────────────────
  function getAccountList() {
    return Object.keys(accountsMap).map(code => ({ code, name: accountsMap[code] }));
  }

  function pickAccount(acct, input) {
    input.value = acct.code + ' — ' + acct.name;
    input.dataset.code = acct.code;
  }

  function attachAcctDd(input) {
    if (!window.FB || !FB.dropdown) return;
    FB.dropdown.attach(input, {
      // No keys:true — this is an FB.keys page (FB.form, K3); dropdown keys
      // route through the form's INSERT bindings (fb-list parity).
      minWidth: 280,
      source: function (q) {
        q = (q || '').toLowerCase();
        return getAccountList().filter(function (a) {
          return a.code.toLowerCase().indexOf(q) >= 0 || a.name.toLowerCase().indexOf(q) >= 0;
        }).map(function (a) { return { primary: a.code, secondary: a.name, data: a }; });
      },
      onPick: function (it, inp) { pickAccount(it.data, inp); }
    });
  }

  // ── §2.2/§2.3 Cost Center + Profit Center autocomplete (FB.dropdown) ────────
  // Single parameterized helper: type is 'Cost' or 'Profit', filtered on
  // c.center_type === type (stored capitalized). Inactive centers aren't
  // offered: posting on one is refused.
  function attachCenterDd(input, type) {
    if (!input || !window.FB || !FB.dropdown) return;
    FB.dropdown.attach(input, {
      minWidth: 180,
      source: function (q) {
        q = (q || '').toLowerCase();
        return centers.filter(function (c) { return c.center_type === type && c.is_active !== false; })
          .filter(function (c) {
            return (c.center_id || '').toLowerCase().indexOf(q) >= 0
              || (c.name || '').toLowerCase().indexOf(q) >= 0;
          })
          .map(function (c) { return { primary: c.center_id, secondary: c.name, data: c }; });
      },
      onPick: function (it, inp) { inp.value = it.primary; }
    });
  }

  // ── §2.4 Mutual exclusivity — Cost Center vs Profit Center ────────────────
  // journal.post's precedence silently overwrites profit_center when both
  // fields are filled (cost-side derivation wins). Prevent the user from
  // ever having both populated: typing in either clears + disables the other;
  // clearing a field re-enables its counterpart.
  function attachCenterExclusivity(ccInput, pcInput) {
    if (!ccInput || !pcInput) return;
    ccInput.addEventListener('input', function () {
      if (ccInput.value.trim()) { pcInput.value = ''; pcInput.disabled = true; }
      else { pcInput.disabled = false; }
    });
    pcInput.addEventListener('input', function () {
      if (pcInput.value.trim()) { ccInput.value = ''; ccInput.disabled = true; }
      else { ccInput.disabled = false; }
    });
  }
  // ──────────────────────────────────────────────────────────────────────────

  function addLine() {
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td><input type="text" class="acct-input" data-hint="account" style="width:200px" placeholder="' + esc(fbT('Code or name…')) + '"></td>'
      +'<td><input type="number" class="debit-input" min="0" step="0.01" data-oninput="updateTotals()" style="width:100px"></td>'
      +'<td><input type="number" class="credit-input" min="0" step="0.01" data-oninput="updateTotals()" style="width:100px"></td>'
      +'<td><input type="text" class="desc-input" style="width:160px" placeholder="' + esc(fbT('optional')) + '"></td>'
      +(VAT_ON ? '<td><select class="tax-select" data-hint="vat" style="width:120px" data-onchange="updateTotals()"><option value="">\u2014 ' + esc(fbT('none')) + ' \u2014</option></select></td>' : '')
      +(VAT_ON ? '<td class="vat-display amt" style="width:70px;color:var(--text-muted)">0.00</td>' : '')
      +(CENTERS_ON ? '<td><input type="text" class="cc-input" data-hint="center" style="width:120px" placeholder="' + esc(fbT('Cost center')) + '"></td>' : '')
      +(CENTERS_ON ? '<td><input type="text" class="pc-input" data-hint="center" style="width:120px" placeholder="' + esc(fbT('Profit center')) + '"></td>' : '')
      +'<td><button class="btn-sm danger" data-onclick="jvRemoveLine(this)" aria-label="' + esc(fbT('Remove line')) + '">&times;</button></td>';
    document.getElementById('lines-body').appendChild(tr);
    if (VAT_ON) populateTaxSelect(tr.querySelector('.tax-select'));
    var codeIn = tr.querySelector('.acct-input');
    attachAcctDd(codeIn);
    // §2.2/§2.3: attach center autocompletes + mutual exclusivity (only when
    // the columns are rendered, i.e. CENTERS_ON).
    if (CENTERS_ON) {
      var ccInput = tr.querySelector('.cc-input');
      var pcInput = tr.querySelector('.pc-input');
      attachCenterDd(ccInput, 'Cost');
      attachCenterDd(pcInput, 'Profit');
      attachCenterExclusivity(ccInput, pcInput);
    }
    // §3.2: exact code typed directly (no dropdown pick) → resolve to
    // "CODE — Name" display form on blur. If the dropdown already set
    // dataset.code, leave as-is. Unknown text is left untouched —
    // postEntry's "Unknown account(s)" validation will catch it.
    codeIn.addEventListener('blur', function () {
      var v = codeIn.value.trim();
      if (!v) { delete codeIn.dataset.code; return; }
      if (accountsMap[v]) {
        pickAccount({ code: v, name: accountsMap[v] }, codeIn);
      } else if (codeIn.dataset.code) {
        // Already resolved via dropdown — leave as-is
      }
      // else: unknown — postEntry validation will catch it
    });
    return tr;
  }

  function jvRemoveLine(btn) { var tr = btn.closest("tr"); if (tr) tr.remove(); updateTotals(); }
  function updateTotals() {
    var dr = 0, cr = 0, vatDebit = 0, vatCredit = 0;
    document.querySelectorAll('#lines-body tr').forEach(tr => {
      // A1: skip read-only original-entry rows (no .debit-input/.credit-input)
      var dEl = tr.querySelector('.debit-input');
      var cEl = tr.querySelector('.credit-input');
      if (!dEl || !cEl) return;
      var d = parseFloat(dEl.value || 0);
      var c = parseFloat(cEl.value || 0);
      dr += d;
      cr += c;

      // P2-4a: computed VAT per line (tax-exclusive — amount × rate).
      // The balance indicator reflects the POSTED batch (net + VAT GL lines =
      // gross offset): diff = (dr + vatDebit) − (cr + vatCredit).
      var vatEl = tr.querySelector('.vat-display');
      var taxSel = tr.querySelector('.tax-select');
      var lineVat = 0;
      // A reversal mirrors the original's lines, VAT lines included: nothing to compute.
      // A duplicated VAT GL line already IS the VAT (dupVat) — no VAT on top.
      if (VAT_ON && !reversalOf && taxSel && taxSel.value && !tr.dataset.dupVat && !isVatAccount(lineAccount(tr))) {
        var vc = vatCodes.find(function (v) { return v.vat_code === taxSel.value; });
        if (vc) {
          var rate = Number(vc.rate) || 0;
          var amt = d || c || 0;
          lineVat = Math.round(amt * rate * 100) / 100;
          if (vc.is_reverse_charge) {
            vatDebit += lineVat;   // DR input VAT
            vatCredit += lineVat;  // CR output VAT (self-balancing)
          } else {
            if (d > 0) vatDebit += lineVat; else vatCredit += lineVat;
          }
        }
      }
      if (tr.dataset.dupVat) { var dv = dupVatAdjust(tr); lineVat = dv ? Math.abs(dv.vat_amount) : 0; }
      if (vatEl) vatEl.textContent = FB.util.fmtAmt(lineVat);
    });
    document.getElementById('total-dr').textContent = FB.util.fmtAmt(dr);
    document.getElementById('total-cr').textContent = FB.util.fmtAmt(cr);
    var totalVat = Math.round((vatDebit + vatCredit) * 100) / 100;
    var vatTotalEl = document.getElementById('total-vat');
    if (vatTotalEl) vatTotalEl.textContent = FB.util.fmtAmt(totalVat);
    // P2-4a §4.2: balance reflects the posted batch — net + VAT = gross.
    var diff = Math.round(((dr + vatDebit) - (cr + vatCredit)) * 100) / 100;
    var diffEl = document.getElementById('total-diff');
    diffEl.textContent = FB.util.fmtAmt(diff);
    diffEl.style.color = diff === 0 ? 'var(--success)' : 'var(--danger)';
    var postBtn = document.getElementById('btn-post');
    postBtn.disabled = diff !== 0;
    // Post is off: say why, next to it.
    document.getElementById('jv-why').textContent = diff !== 0 && postBtn.style.display !== 'none'
      ? fbT('Debit and credit differ by {amount}', { amount: FB.util.fmtAmt(Math.abs(diff)) }) : '';
  }

  function loadJvAttachments() {
    if (!currentBatchId) return;
    var listEl = document.getElementById('jv-attachments-list');
    if (!listEl) return;
    fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'attachment.list', companyId: COMPANY, entityType: 'journal', entityId: currentBatchId }) })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        var items = res.data || res || [];
        if (!Array.isArray(items) || !items.length) {
          listEl.innerHTML = document.getElementById('jv-invoice-doc').innerHTML ? '' : '<span style="color:var(--text-faint);font-size:0.75rem">' + esc(fbT('No attachments yet')) + '</span>';
          return;
        }
        listEl.innerHTML = items.map(function(a) {
          var kb = (a.file_size / 1024).toFixed(1);
          // Reuses .fb-attach-row/.fb-att-del (this file's shared attachment-row
          // classes, above) instead of duplicating their recipe inline \u2014 this is
          // the read-only "already attached to a posted entry" list, a separate
          // rendering path from the pending-attachment queue those classes were
          // named for, but the same visual row.
          return '<div class="fb-attach-row">'
            + '<a href="/api/attachments/' + a.attachment_id + '" target="_blank" style="color:var(--text);text-decoration:none;font-size:0.75rem">'
            + '\ud83d\udcc4 ' + a.filename + ' <span style="color:var(--text-muted);font-size:0.6875rem">(' + kb + ' KB)</span></a>'
            // No delete: a posted voucher's documents are kept (the server
            // refuses it; Inbox/Settings/Documents pass, 2026-12-07).
            + '</div>';
        }).join('');
      }).catch(function(){});
  }

  function uploadJvAttachment(input) {
    if (!input.files || !input.files[0] || !currentBatchId) return;
    var file = input.files[0];
    input.value = '';
    var listEl = document.getElementById('jv-attachments-list');
    listEl.innerHTML = '<span style="color:var(--text-muted)">' + esc(fbT('Uploading {name}…', { name: file.name })) + '</span>';
    var fd = new FormData();
    fd.append('companyId', COMPANY);
    fd.append('entityType', 'journal');
    fd.append('entityId', currentBatchId);
    fd.append('file', file);
    fetch('/api/upload', { method: 'POST', body: fd })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.error || !res.ok) { alert(fbT('Upload failed: {error}', { error: res.error || fbT('unknown') })); loadJvAttachments(); return; }
        loadJvAttachments();
      })
      .catch(function(e) { alert(fbT('Upload failed: {error}', { error: e.message })); loadJvAttachments(); });
  }

  function deleteJvAttachment(attachmentId) {
    FB.modal.open({
      title: fbT('Remove attachment?'),
      buttons: [
        { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
        { label: fbT('Remove'), danger: true, onClick: function (api) {
            api.close();
            fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'attachment.delete', companyId: COMPANY, attachmentId: attachmentId }) })
              .then(function(r) { return r.json(); })
              .then(function() { loadJvAttachments(); })
              .catch(function(){});
          } }
      ]
    });
  }

  function postEntry(sure) {
    if (reversalOf) { postReversal(); return; }
    var date      = document.getElementById('entry-date').value;
    var journalId = document.getElementById('entry-journal').value;
    var desc      = document.getElementById('entry-desc').value.trim();
    document.querySelectorAll('.req').forEach(function (el) { el.classList.remove('req'); });
    var stop = function (el, text) { el.classList.add('req'); showStatus(text, true); };
    if (!date) { stop(document.getElementById('entry-date'), fbT('Date is required')); return; }
    if (!journalId) { stop(document.getElementById('entry-journal'), fbT('Select a journal')); return; }

    // §1.3: currency + fx_rate are header-level — read once, stamp per line.
    var currency = document.getElementById('entry-ccy') ? document.getElementById('entry-ccy').value.trim().toUpperCase() : BASE_CCY;
    var fxRate   = document.getElementById('entry-fx-rate') ? document.getElementById('entry-fx-rate').value : null;
    // §5 validation: foreign currency with no rate → block post
    if (FX_ON && currency && currency !== BASE_CCY && !fxRate) {
      stop(document.getElementById('entry-fx-rate'), fbT('Exchange rate required for {ccy}', { ccy: currency }));
      return;
    }

    // A1: skip read-only original-entry rows (no inputs) before mapping
    var entryRows = Array.from(document.querySelectorAll('#lines-body tr'))
      .filter(function(tr) { return !tr.classList.contains('jv-orig-line') && !tr.classList.contains('jv-orig-hdr'); });
    // An amount without an account is never left out quietly (2026-12-26: two
    // such lines that evened out were dropped, and the rest was posted).
    var noAccount = [];
    entryRows.forEach(function (tr, i) {
      var a = tr.querySelector('.acct-input');
      var amount = parseFloat(tr.querySelector('.debit-input').value) || parseFloat(tr.querySelector('.credit-input').value);
      if (amount && !a.value.trim() && !a.dataset.code) { a.classList.add('req'); noAccount.push(i + 1); }
    });
    if (noAccount.length) { showStatus(fbT('Missing: {fields}', { fields: noAccount.map(function (n) { return fbT('Account on line {n}', { n: n }); }).join(', ') }), true); return; }
    var lines = entryRows.map(tr => ({
      date,
      account_code:  tr.querySelector('.acct-input').dataset.code
        || tr.querySelector('.acct-input').value.trim().split(' \u2014 ')[0],
      debit:         parseFloat(tr.querySelector('.debit-input').value  || 0),
      credit:        parseFloat(tr.querySelector('.credit-input').value || 0),
      description:   tr.querySelector('.desc-input').value.trim() || desc || null,
      vat_code:      (function(){ var s = tr.querySelector('.tax-select'); return s ? (s.value || null) : null; })(),
      cost_center:   tr.querySelector('.cc-input') ? (tr.querySelector('.cc-input').value.trim() || null) : null,
      profit_center: tr.querySelector('.pc-input') ? (tr.querySelector('.pc-input').value.trim() || null) : null,
      currency,
      fx_rate:       fxRate ? Number(fxRate) : undefined,
      vat_adjust:    dupVatAdjust(tr),
    })).map(function (l) { if (l.vat_adjust) l.vat_code = null; else delete l.vat_adjust; return l; })
      .filter(l => l.account_code && (l.debit > 0 || l.credit > 0));
    // Validate codes
    var badCodes = lines.filter(l => !accountsMap[l.account_code]).map(l => l.account_code);
    if (badCodes.length) {
      entryRows.forEach(function (tr) { var a = tr.querySelector('.acct-input'); if (badCodes.indexOf(a.dataset.code || a.value.trim().split(' \u2014 ')[0]) >= 0) a.classList.add('req'); });
      showStatus(fbTn('Unknown account: {codes}|Unknown accounts: {codes}', badCodes.length, { codes: badCodes.join(', ') }), true); return; }

    if (lines.length < 2) { showStatus(fbT('At least 2 lines required'), true); return; }

    document.getElementById('btn-post').disabled = true;
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.post', companyId: COMPANY, journalId, lines, description: desc || undefined, askFirst: sure !== true }) })
      .then(r => r.json())
      .then(res => {
        var d = res.data || res;
        if (res.error || d.errors) {
          showStatus((d.errors || [res.error]).join('; '), true);
          document.getElementById('btn-post').disabled = false;
          if (res.errorInfo && res.errorInfo.code === 'VAT_CODE_NEEDED') {
            var need = entryRows.filter(function (tr) { var s = tr.querySelector('.tax-select'); return s && !s.value && isVatAccount(lineAccount(tr)); }).map(function (tr) { return tr.querySelector('.tax-select'); });
            need.forEach(function (s) { s.classList.add('req'); });
            if (need[0]) need[0].focus();
          }
        } else if (d.ask) {
          document.getElementById('btn-post').disabled = false;
          FB.modal.open({
            title: fbT('Not in the VAT return'),
            body: d.ask.map(function (x) { return '<p>' + esc(x) + '</p>'; }).join(''),
            buttons: [
              { label: fbT('Change the voucher'), primary: true, onClick: function (m) { m.close(); } },
              { label: fbT('Post anyway'), onClick: function (m) { m.close(); postEntry(true); } }
            ]
          });
          var first = document.querySelector('.fb-modal .btn-primary'); if (first) first.focus();
        } else {
          showStatus(fbT('Posted ✓ {ref}', { ref: d.reference || d.batchId }), false);
          currentBatchId = d.batchId;
          // Correct & Resubmit: link this batch back to the rejected proposal
          // it corrects, and feed the correction into crystallization
          // (\u00a73.1). Best-effort \u2014 the ledger post already succeeded and
          // must not be blocked or rolled back by this side effect.
          if (CORRECT_PROPOSAL) {
            fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
              body: JSON.stringify({ action:'journal.proposal.correct', companyId: COMPANY, proposalId: CORRECT_PROPOSAL, batchId: d.batchId }) })
              .catch(function () {});
          }
          UNSAVED.refresh();
          document.getElementById('jv-attachment-panel').style.display = '';
          document.getElementById('jv-attachments-list').innerHTML = '<span style="color:var(--text-faint);font-size:0.75rem">No attachments yet</span>';
          uploadPendingJvAttachments(d.batchId).then(function (failed) {
            renderJvPendingList();
            UNSAVED.refresh();
            if (currentBatchId) loadJvAttachments();
            if (failed.length) showStatus(fbT('Posted, but these files were not saved: {files}. Attach them again.', { files: failed.join(', ') }), true);
          });
          // Stay on the posted JV: render it read-only with status + reference
          // instead of resetting to a blank form. The lines come from the
          // ledger (journal.get) — the post reply carries no rows (it hasn't
          // since the Phase A hardening), so the posted view showed an empty
          // voucher with zero totals (2026-12-09).
          showPostedFromLedger(d);
        }
      })
      .catch(e => { showStatus(e.message, true); document.getElementById('btn-post').disabled = false; });
  }

  function postReversal() {
    var date = document.getElementById('entry-date').value;
    if (!date) { showStatus(fbT('Date is required'), true); return; }
    document.getElementById('btn-post').disabled = true;
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.reverse', companyId: COMPANY, batchId: reversalOf, reversalDate: date }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        var d = res.data || res;
        if (res.error || !d.reversalBatchId) {
          showStatus(res.error || fbT('Reversal failed'), true);
          document.getElementById('btn-post').disabled = false;
          return;
        }
        showStatus(fbT('Reversed ✓ {ref}', { ref: d.reference || '' }), false);
        reversalOf = null;
        UNSAVED.end();
        window.location.href = '/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(d.reversalBatchId);
      })
      .catch(function (e) { showStatus(e.message, true); document.getElementById('btn-post').disabled = false; });
  }

  function showStatus(msg, isErr) {
    var el = document.getElementById('status-msg');
    el.textContent = msg;
    el.style.color = isErr ? 'var(--danger)' : 'var(--success)';
    el.dataset.err = isErr ? '1' : '';
  }
  // What was wrong is being put right: the message has done its job.
  ['input', 'change'].forEach(function (ev) {
    document.addEventListener(ev, function () { if (document.getElementById('status-msg').dataset.err) showStatus('', false); });
  });

  document.getElementById('entry-date').value = FB.util.today();
  // §1.2: Currency blur/change and Date change re-resolve the FX rate field.
  var ccyField = document.getElementById('entry-ccy');
  if (ccyField) {
    ccyField.addEventListener('blur', resolveFxRate);
    ccyField.addEventListener('change', function () {
      var rf = document.getElementById('entry-fx-rate');
      if (rf && rf.dataset.auto === '1') rf.value = '';  // another currency: fetch afresh
      resolveFxRate();
    });
  }
  var rateField = document.getElementById('entry-fx-rate');
  if (rateField) rateField.addEventListener('input', function () { delete rateField.dataset.auto; });
  var dateField = document.getElementById('entry-date');
  if (dateField) {
    dateField.addEventListener('change', function () {
      // Only re-resolve if a foreign currency is already set
      var c = document.getElementById('entry-ccy');
      if (c && c.value.trim().toUpperCase() && c.value.trim().toUpperCase() !== BASE_CCY) {
        resolveFxRate();
      }
    });
  }
  if (!VIEW_BATCH) { addLine(); addLine(); renderJvPendingList(); }
  updateTotals();

  // ── Prefill from :post command (stored in sessionStorage by fb-core.js) ─────
  // :post <amount> <account> [from <account>] [due <date>]
  //   → { amount, account, fromAccount, date }
  // Populates date, then sets line 1 debit to <account> and line 2 credit
  // to <fromAccount> (or leaves line 2 blank when fromAccount is null).
  function applyPrefill() {
    var raw = null;
    try { raw = sessionStorage.getItem('fb-cmd-prefill'); } catch (e) { return; }
    if (!raw) return;
    try { sessionStorage.removeItem('fb-cmd-prefill'); } catch (e) {}
    var pf;
    try { pf = JSON.parse(raw); } catch (e) { return; }
    if (!pf || typeof pf !== 'object') return;

    if (pf.date) document.getElementById('entry-date').value = pf.date;

    var rows = document.querySelectorAll('#lines-body tr');
    if (rows.length < 2) { addLine(); addLine(); }
    rows = document.querySelectorAll('#lines-body tr');

    // Line 1: debit the target account
    var r0 = rows[0];
    var codeIn0 = r0.querySelector('.acct-input');
    if (codeIn0 && pf.account) {
      codeIn0.value = pf.account;
      codeIn0.dispatchEvent(new Event('input'));
    }
    var debitIn0 = r0.querySelector('.debit-input');
    if (debitIn0 && pf.amount != null) debitIn0.value = pf.amount;

    // Line 2: credit the source account (from)
    var r1 = rows[1];
    if (r1 && pf.fromAccount) {
      var codeIn1 = r1.querySelector('.acct-input');
      if (codeIn1) {
        codeIn1.value = pf.fromAccount;
        codeIn1.dispatchEvent(new Event('input'));
      }
      var creditIn1 = r1.querySelector('.credit-input');
      if (creditIn1 && pf.amount != null) creditIn1.value = pf.amount;
    }

    updateTotals();
  }

  // ── Correct & Resubmit (?correct=<proposalId>) ───────────────────────
  // A rejected proposal is terminal — never edited, never reposted through
  // itself. This loads its ORIGINAL (wrong) values into an ordinary, fully
  // editable voucher (unlike view/reversal mode, nothing here is read-only
  // or swapped) so a human can fix the mistake and post it the normal way.
  // On successful post, postEntry() calls journal.proposal.correct
  // best-effort to link the new batch back to the rejected proposal and
  // feed the correction into crystallization (§3.1).
  function applyCorrectionLines(proposalId) {
    var reversalBtn = document.getElementById('btn-reversal-mode');
    if (reversalBtn) reversalBtn.style.display = 'none';   // nothing posted yet to reverse
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.proposal.get', companyId: COMPANY, proposalId: proposalId }) })
      .then(function (r) { return r.json(); })
      .then(function (resp) {
        var p = resp.data || resp;
        if (resp.error || !p || !p.proposal_id) { showStatus(resp.error || fbT('Proposal not found'), true); return; }
        if (p.status !== 'rejected') { showStatus(fbT('Only a rejected proposal can be corrected (status: {status})', { status: p.status }), true); return; }
        var lines = Array.isArray(p.lines) ? p.lines : [];

        document.getElementById('correction-banner').style.display = '';
        document.getElementById('correction-reason').textContent = p.review_note || fbT('(no reason recorded)');

        // Keep the ORIGINAL date — this is a correction of that entry, not a
        // new one dated today (contrast with applyReversalLines, which
        // deliberately dates the reversal today).
        var dateEl = document.getElementById('entry-date');
        if (p.date) dateEl.value = String(p.date).slice(0, 10);
        document.getElementById('entry-desc').value = p.description || '';
        if (p.journal_id) document.getElementById('entry-journal').value = p.journal_id;
        var ccy = (lines[0] && lines[0].currency) || BASE_CCY;
        var rate = (lines[0] && lines[0].fx_rate) || null;
        if (document.getElementById('entry-ccy')) document.getElementById('entry-ccy').value = ccy;
        if (ccy !== BASE_CCY && document.getElementById('entry-fx-rate') && rate) {
          document.getElementById('entry-fx-rate').value = rate;
          var frf = document.querySelector('.fx-rate-field');
          if (frf) frf.style.display = '';
        }

        document.getElementById('lines-body').innerHTML = '';
        lines.forEach(function (l) {
          var tr = addLine();
          var acctInput = tr.querySelector('.acct-input');
          pickAccount({ code: l.account_code || '', name: accountsMap[l.account_code] || '' }, acctInput);
          tr.querySelector('.debit-input').value  = parseFloat(l.debit  || 0) || '';
          tr.querySelector('.credit-input').value = parseFloat(l.credit || 0) || '';
          tr.querySelector('.desc-input').value = l.description || '';
          var taxSel = tr.querySelector('.tax-select');
          if (taxSel && l.vat_code) taxSel.value = l.vat_code;
          var ccIn = tr.querySelector('.cc-input');
          if (ccIn && l.cost_center) ccIn.value = l.cost_center;
          var pcIn = tr.querySelector('.pc-input');
          if (pcIn && l.profit_center) pcIn.value = l.profit_center;
        });
        if (!lines.length) { addLine(); addLine(); }
        updateTotals();
        showStatus(fbT('Correcting rejected proposal — review and post'), false);
        jvForm.moveTo(1, 0, 0, false);
        jvForm.refresh();
      })
      .catch(function (e) { showStatus(e.message, true); });
  }

  // Something entered on a voucher that isn't posted yet (new, duplicate or
  // correction; not a viewed or just-posted one, nor a loaded reversal, where
  // nothing is typed). Files still being uploaded count until they're saved.
  function hasUnpostedEntry() {
    if (VIEW_BATCH) return false;
    if (pendingJvAttachments.length) return true;
    if (currentBatchId || reversalOf) return false;
    if (document.getElementById('entry-desc').value.trim()) return true;
    return Array.from(document.querySelectorAll('#lines-body tr')).some(function (tr) {
      var a = tr.querySelector('.acct-input'), d = tr.querySelector('.debit-input'), c = tr.querySelector('.credit-input');
      var t = tr.querySelector('.desc-input');
      return (a && a.value.trim()) || (d && d.value) || (c && c.value) || (t && t.value.trim());
    });
  }
  // The indicator beside the title, and a question before leaving by a link,
  // by closing the tab or by soft navigation. Esc has its own (quit, below).
  var UNSAVED = FB.unsaved('jv-dirty', hasUnpostedEntry);

  // ── Duplicate (?duplicate=<batchId>) ────────────────────────────────
  // Copies a posted voucher's journal, description, currency/rate and lines
  // into a new, editable voucher. The posting date is the original's, for
  // the user to change (the cursor starts there; usually only the year or
  // month differs); the document number is minted on post.
  // Attachments are not copied — a new voucher needs its own source document.
  //
  // VAT: a posted voucher already holds the VAT as separate GL lines (the
  // entered line's vat_code was expanded into them, journal.js
  // expandJournalVatLines). Re-entering those with a VAT code would expand
  // them a second time, so a VAT GL line carries its code and amounts as
  // vat_adjust instead (scaled if its amount is edited) — the duplicate
  // posts exactly the lines it shows, and the VAT report sees the same codes.
  // From a posted voucher: one opened to view, or one just posted here.
  function duplicateSource() { return VIEW_BATCH || (document.getElementById('btn-duplicate').style.display !== 'none' ? currentBatchId : null); }
  function duplicateVoucher() {
    var src = duplicateSource();
    if (!src) return;
    // back = this page, so Esc from the duplicate returns here (and from
    // here, on to the report it was opened from).
    var here = VIEW_BATCH ? window.location.pathname + window.location.search
      : '/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(src);
    fbNavigate('/' + COMPANY + '/journal/voucher?duplicate=' + encodeURIComponent(src) + '&back=' + encodeURIComponent(here));
  }
  window.duplicateVoucher = duplicateVoucher;
  function dupVatAdjust(tr) {
    if (!tr.dataset.dupVat) return undefined;
    var v; try { v = JSON.parse(tr.dataset.dupVat); } catch (e) { return undefined; }
    var amt = parseFloat(tr.querySelector('.debit-input').value || 0) || parseFloat(tr.querySelector('.credit-input').value || 0) || 0;
    var ratio = v.amt ? amt / v.amt : 1;
    return { vat_code: v.code, vat_amount: Math.round(v.vat * ratio * 100) / 100, net_amount: Math.round(v.net * ratio * 100) / 100 };
  }
  function applyDuplicateLines(batchId) {
    var reversalBtn = document.getElementById('btn-reversal-mode');
    if (reversalBtn) reversalBtn.style.display = 'none';
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.get', companyId: COMPANY, batchId: batchId }) })
      .then(function (r) { return r.json(); })
      .then(function (resp) {
        var lines = resp.data || resp;
        if (!Array.isArray(lines) || !lines.length) { showStatus(fbT('Voucher to duplicate not found'), true); return; }
        var first = lines[0];
        // The original's date, to edit (2026-12-09: usually only the year or
        // month changes). The FX rate below follows whatever date is set.
        document.getElementById('entry-date').value = first.date ? String(first.date).slice(0, 10) : '';
        // Header description: the line text most lines share (VAT lines add
        // a suffix of their own).
        var tally = {};
        lines.forEach(function (l) { var d = l.description || ''; if (d) tally[d] = (tally[d] || 0) + 1; });
        var common = Object.keys(tally).sort(function (a, b) { return tally[b] - tally[a]; })[0] || '';
        common = first.voucher_text || common;
        document.getElementById('entry-desc').value = common;
        if (first.journal_id) document.getElementById('entry-journal').value = first.journal_id;
        var ccy = first.currency || BASE_CCY;
        if (document.getElementById('entry-ccy')) document.getElementById('entry-ccy').value = ccy;
        // The rate is not copied: it is looked up for the posting date, and
        // again whenever the date changes.
        if (ccy !== BASE_CCY && document.getElementById('entry-fx-rate')) {
          var rf = document.getElementById('entry-fx-rate');
          rf.value = ''; rf.dataset.auto = '1';
          resolveFxRate();
        }
        document.getElementById('lines-body').innerHTML = '';
        lines.forEach(function (l) {
          var tr = addLine();
          pickAccount({ code: l.account_code || '', name: accountsMap[l.account_code] || '' }, tr.querySelector('.acct-input'));
          var dr = parseFloat(l.debit || 0) || 0, cr = parseFloat(l.credit || 0) || 0;
          tr.querySelector('.debit-input').value  = dr || '';
          tr.querySelector('.credit-input').value = cr || '';
          // a line-level description only where it differs from the header's
          tr.querySelector('.desc-input').value = (l.description && l.description !== common) ? l.description : '';
          if (l.vat_code && Number(l.vat_amount)) {
            tr.dataset.dupVat = JSON.stringify({ code: l.vat_code, vat: Number(l.vat_amount) || 0, net: Number(l.net_amount) || 0, amt: dr || cr });
            var ts = tr.querySelector('.tax-select');
            if (ts) { ts.value = l.vat_code; ts.disabled = true; ts.title = fbT('VAT line copied as posted'); }
          }
          var ccIn = tr.querySelector('.cc-input');
          if (ccIn && l.cost_center) ccIn.value = l.cost_center;
          var pcIn = tr.querySelector('.pc-input');
          if (pcIn && l.profit_center) pcIn.value = l.profit_center;
        });
        updateTotals();
        showStatus(fbT('Duplicate of {ref} — change the posting date, attach its source document, and post', { ref: first.reference || batchId }), false);
        jvForm.moveTo(1, 0, 0, false);
        jvForm.refresh();
        var d = document.getElementById('entry-date'); if (d) d.focus();
      })
      .catch(function (e) { showStatus(e.message, true); });
  }

  // ── View mode (?batch=<id>) ─────────────────────────────────────────
  // Loads a posted batch read-only. Reversal is pre-targeted at the viewed
  // batch (no search step). Quit returns to FROM_REPORT when set (§10.4).
  function setCreateControls(visible) {
    var addBtn = document.querySelector('button[data-onclick="addLine()"]');
    var postBtn = document.getElementById('btn-post');
    [addBtn, postBtn].forEach(function (b) { if (b) b.style.display = visible ? '' : 'none'; });
  }

  function renderViewMode() {
    var dateEl = document.getElementById('entry-date');
    dateEl.value = viewBatchDate;
    dateEl.disabled = true;
    var jSel = document.getElementById('entry-journal');
    jSel.disabled = true;
    showViewJournal();
    var descEl = document.getElementById('entry-desc');
    descEl.value = viewBatchDesc;
    descEl.readOnly = true;
    // §3.5: show currency read-only for posted/viewed foreign-currency vouchers
    var ccyEl = document.getElementById('entry-ccy');
    if (ccyEl) {
      ccyEl.value = (viewBatchLines[0] && viewBatchLines[0].currency) || BASE_CCY;
      ccyEl.readOnly = true;
      var rateEl = document.getElementById('entry-fx-rate'), foreign = ccyEl.value !== BASE_CCY;
      document.querySelector('.fx-rate-field').style.display = foreign ? '' : 'none';
      if (foreign) rateEl.value = Number(viewBatchLines[0].fx_rate) || '';
      rateEl.readOnly = true;
    }
    document.querySelector('.header-fields').classList.add('fb-locked-fields');
    document.title = fbT('Journal Voucher') + ' — freeBooks';
    updateStatusBadge(viewBatchReversed ? 'reversed' : 'posted');
    setReference(viewBatchRef);
    var body = document.getElementById('lines-body');
    body.innerHTML = '';
    var dr = 0, cr = 0;
    viewBatchLines.forEach(function (l) {
      dr += parseFloat(l.debit || 0); cr += parseFloat(l.credit || 0);
      var tr = document.createElement('tr');
      tr.className = 'jv-view-line';
      tr.innerHTML = '<td>' + esc(l.account_code || '') + ' \u2014 ' + esc(accountsMap[l.account_code] || '') + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.debit || 0) || 0) + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.credit || 0) || 0) + '</td>'
        + '<td>' + esc(l.description || '') + '</td>'
        + (VAT_ON ? '<td data-hint="vat">' + esc(l.vat_code || '') + '</td>' : '')
        + (VAT_ON ? '<td class="num">' + FB.util.fmtAmt(parseFloat(l.vat_amount || 0) || 0) + '</td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.cost_center || '') + '</td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.profit_center || '') + '</td>' : '')
        + '<td></td>';
      body.appendChild(tr);
    });
    document.getElementById('total-dr').textContent = FB.util.fmtAmt(dr);
    document.getElementById('total-cr').textContent = FB.util.fmtAmt(cr);
    var viewVat = Math.round(viewBatchLines.reduce(function (s, l) { return s + parseFloat(l.vat_amount || 0); }, 0) * 100) / 100;
    var viewVatEl = document.getElementById('total-vat');
    if (viewVatEl) viewVatEl.textContent = FB.util.fmtAmt(viewVat);
    var diff = Math.round((dr - cr) * 100) / 100;
    var diffEl = document.getElementById('total-diff');
    diffEl.textContent = FB.util.fmtAmt(diff);
    diffEl.style.color = diff === 0 ? 'var(--success)' : 'var(--danger)';
    setCreateControls(false);
    var dupBtnV = document.getElementById('btn-duplicate');
    if (dupBtnV) dupBtnV.style.display = '';
    currentBatchId = VIEW_BATCH;
    document.getElementById('jv-pre-attach-section').style.display = 'none';
    document.getElementById('jv-attachment-panel').style.display = '';
    loadJvAttachments();
  }

  // ── Post-stay mode ──────────────────────────────────────────────────
  // After a successful post, render the posted lines read-only (same as
  // view mode) using the post-response data instead of a separate fetch.
  // Updates status → Posted, sets the reference, disables all inputs.
  function showPostedFromLedger(d) {
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.get', companyId: COMPANY, batchId: d.batchId }) })
      .then(function (r) { return r.json(); })
      .then(function (resp) {
        var rows = Array.isArray(resp.data) ? resp.data : [];
        renderPostedVoucher(Object.assign({}, d, { rows: rows }));
      })
      .catch(function () { renderPostedVoucher(d); });
  }
  function renderPostedVoucher(d) {
    var postedLines = d.rows || [];
    renderOrigin(postedLines[0] && postedLines[0]._origin);
    var postedRef = d.reference || '';
    var dateEl = document.getElementById('entry-date');
    dateEl.disabled = true;
    var jSel = document.getElementById('entry-journal');
    jSel.disabled = true;
    var descEl = document.getElementById('entry-desc');
    descEl.readOnly = true;
    // §3.5: show currency read-only for posted vouchers
    var ccyEl = document.getElementById('entry-ccy');
    if (ccyEl) {
      ccyEl.value = (postedLines[0] && postedLines[0].currency) || BASE_CCY;
      ccyEl.readOnly = true;
    }
    document.querySelector('.header-fields').classList.add('fb-locked-fields');
    updateStatusBadge('posted');
    setReference(postedRef);
    var body = document.getElementById('lines-body');
    body.innerHTML = '';
    var dr = 0, cr = 0;
    postedLines.forEach(function (l) {
      dr += parseFloat(l.debit || 0); cr += parseFloat(l.credit || 0);
      var tr = document.createElement('tr');
      tr.className = 'jv-view-line';
      tr.innerHTML = '<td>' + esc(l.account_code || '') + ' \u2014 ' + esc(accountsMap[l.account_code] || '') + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.debit || 0) || 0) + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.credit || 0) || 0) + '</td>'
        + '<td>' + esc(l.description || '') + '</td>'
        + (VAT_ON ? '<td data-hint="vat">' + esc(l.vat_code || '') + '</td>' : '')
        + (VAT_ON ? '<td class="num">' + FB.util.fmtAmt(parseFloat(l.vat_amount || 0) || 0) + '</td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.cost_center || '') + '</td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.profit_center || '') + '</td>' : '')
        + '<td></td>';
      body.appendChild(tr);
    });
    document.getElementById('total-dr').textContent = FB.util.fmtAmt(dr);
    document.getElementById('total-cr').textContent = FB.util.fmtAmt(cr);
    var postedVat = Math.round(postedLines.reduce(function (s, l) { return s + parseFloat(l.vat_amount || 0); }, 0) * 100) / 100;
    var vatEl = document.getElementById('total-vat');
    if (vatEl) vatEl.textContent = FB.util.fmtAmt(postedVat);
    var diff = Math.round((dr - cr) * 100) / 100;
    var diffEl = document.getElementById('total-diff');
    diffEl.textContent = FB.util.fmtAmt(diff);
    diffEl.style.color = diff === 0 ? 'var(--success)' : 'var(--danger)';
    setCreateControls(false);
    var dupBtn = document.getElementById('btn-duplicate');
    if (dupBtn) dupBtn.style.display = '';
    document.getElementById('jv-pre-attach-section').style.display = 'none';
    document.getElementById('jv-attachment-panel').style.display = '';
    jvForm.refresh();
  }

  // Origin line (2026-12-10): where a posted voucher came from — typed
  // here, proposed by the agent, imported, a reversal, Payables… — from
  // journal.get's _origin (journal.js entryOrigin).
  function renderOrigin(o) {
    var el = document.getElementById('jv-origin');
    if (!el) return;
    if (!o || !o.key) { el.hidden = true; return; }
    // The voucher's own document: the invoice as it was issued.
    if (o.ownDocument) document.getElementById('jv-invoice-doc').innerHTML = '<div class="fb-attach-row"><a href="/' + COMPANY + '/invoice/' + encodeURIComponent(o.invoiceId) + '/print" style="color:var(--text);text-decoration:none;font-size:0.75rem">\ud83d\udcc4 ' + esc(fbT('Invoice {number}', { number: o.invoiceNumber })) + '</a></div>';
    function who(x) { return x && x !== 'anonymous' ? String(x).replace(/^local:/, '') : ''; }
    // #325: who posted or approved; entries from before it was recorded say so.
    function by(x) { return who(x) ? esc(who(x)) : esc(fbT('an unknown user')); }
    function day(x) { return x ? FB.util.fmtDate(String(x).slice(0, 10)) : ''; }
    var parts = [];
    if (o.key === 'agent') {
      parts.push(who(o.proposedBy) ? fbT('Proposed by the agent ({who})', { who: esc(who(o.proposedBy)) }) : fbT('Proposed by the agent'));
      if (o.reviewedAt) parts.push(fbT('approved {date} by {who}', { date: day(o.reviewedAt), who: by(o.reviewedBy) }));
    } else if (o.key === 'chat') {
      parts.push(who(o.proposedBy) ? fbT('Drafted via AI chat by {who}', { who: esc(who(o.proposedBy)) }) : fbT('Drafted via AI chat'));
      if (o.reviewedAt) parts.push(fbT('approved {date} by {who}', { date: day(o.reviewedAt), who: by(o.reviewedBy) }));
    } else if (o.key === 'manual') {
      parts.push(fbT('Entered manually by {who}', { who: by(o.createdBy) }));
    } else if (o.key === 'import') {
      parts.push(esc(o.importLabel || fbT('Imported')));
    } else if (o.key === 'reversal') {
      parts.push(o.reverses
        ? fbT('Reversal of {link}', { link: '<a href="/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(o.reverses.batchId) + '">' + esc(o.reverses.reference || fbT('the original')) + '</a>' })
        : fbT('Reversal'));
    } else if (o.key === 'payables') {
      parts.push(o.billId
        ? fbT('Posted from Payables') + ' \u2014 <a href="/' + COMPANY + '/bill/' + encodeURIComponent(o.billId) + '">' + esc(fbT('open the bill')) + '</a>'
        : fbT('Posted from Payables'));
    } else if (o.key === 'receivables' && o.invoiceId) {
      parts.push(fbT('Posted from Receivables') + ' \u2014 <a href="/' + COMPANY + '/invoice/' + encodeURIComponent(o.invoiceId) + '">' + esc(fbT('Invoice {number}', { number: o.invoiceNumber })) + '</a>');
    } else if (o.key === 'receivables' && (o.invoices || []).length) {
      parts.push(fbT('Posted from Receivables') + ' \u2014 ' + o.invoices.map(function (i) { return '<a href="/' + COMPANY + '/invoice/' + encodeURIComponent(i.invoiceId) + '">' + esc(i.docType === 'credit_note' ? fbT('Credit note {number}', { number: i.invoiceNumber }) : fbT('Invoice {number}', { number: i.invoiceNumber })) + '</a>'; }).join(', '));
    } else {
      parts.push(esc(o.label));
    }
    if (o.statement && o.statement.filename) parts.push(fbT('from statement {file}', { file: esc(o.statement.filename) }));
    el.innerHTML = '<span aria-hidden="true">' + (o.markHtml || o.glyph || '') + '</span> ' + parts.join(' \u00b7 ');
    el.title = o.source ? fbT('Origin: {label} (source: {source})', { label: o.label, source: o.source }) : fbT('Origin: {label}', { label: o.label });
    el.hidden = false;
  }

  function initViewMode() {
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.get', companyId: COMPANY, batchId: VIEW_BATCH }) })
      .then(function (r) { return r.json(); })
      .then(function (resp) {
        var lines = resp.data || resp;
        if (!Array.isArray(lines) || !lines.length) { showStatus(fbT('Batch not found'), true); return; }
        viewBatchLines = lines;
        renderOrigin(lines[0]._origin);
        viewBatchRef = lines[0].reference || '';
        viewBatchDate = lines[0].date ? String(lines[0].date).slice(0, 10) : '';
        viewBatchDesc = lines[0].voucher_text || lines[0].description || viewBatchRef || '';
        viewBatchReversed = !!lines[0].reversed_by;
        renderViewMode();
        // global-search-spec.md §2.1 — recently-viewed objects for the empty-state
        // dropdown. A bare doc number is meaningless out of context (same gap
        // fixed for search results, search.js's _searchJournals) — echo date/
        // description/amount too so the row is identifiable at a glance.
        if (window.FB && FB.search && FB.search.pushRecent) {
          var recentAmount = 0;
          viewBatchLines.forEach(function (l) { recentAmount += parseFloat(l.debit || 0); });
          var recentBits = ['DOC ' + (viewBatchRef || VIEW_BATCH)];
          if (viewBatchDate) recentBits.push(viewBatchDate);
          if (viewBatchDesc && viewBatchDesc !== viewBatchRef) recentBits.push(viewBatchDesc);
          if (recentAmount) recentBits.push(FB.util.fmtAmt(recentAmount));
          FB.search.pushRecent({ type: 'journal', id: VIEW_BATCH,
            label: recentBits.join('  '),
            route: '/journal/voucher?batch=' + encodeURIComponent(VIEW_BATCH) });
        }
      })
      .catch(function (e) { showStatus(e.message, true); });
  }

  // Reversal entered from view mode: skip the search panel and populate the
  // swapped rows directly from the already-loaded batch data.
  function toggleViewReversalMode() {
    reversalMode = !reversalMode;
    var btn = document.getElementById('btn-reversal-mode');
    btn.textContent = reversalMode ? '\u2715 ' + fbT('Cancel Reversal') : '\u27f2 ' + fbT('Reversal');
    btn.style.background = reversalMode ? 'var(--dd-active)' : '';
    document.getElementById('reversal-panel').style.display = 'none';
    if (reversalMode) {
      var dateEl = document.getElementById('entry-date');
      dateEl.disabled = false;
      document.getElementById('entry-journal').disabled = false;
      document.getElementById('entry-desc').readOnly = false;
      document.querySelector('.header-fields').classList.remove('fb-locked-fields');
      setCreateControls(true);
      applyReversalLines(VIEW_BATCH, viewBatchRef, viewBatchLines);
    } else {
      renderViewMode();
    }
  }

  // ── Reversal mode ──────────────────────────────────────────────────
  var reversalMode = false;
  var reversalSearchTimer = null;

  // K3: keyboard navigation for reversal results — ArrowUp/Down inside the
  // search input move the highlight (sticky), Enter picks (FB.dropdown
  // contract feel), Esc peels back to NORMAL via the form's general binding.
  var reversalRows = [];
  var revIdx = -1;
  function paintReversal() {
    reversalRows.forEach(function (d, i) { d.style.background = (i === revIdx) ? 'var(--dd-active)' : ''; });
    if (reversalRows[revIdx] && reversalRows[revIdx].scrollIntoView) reversalRows[revIdx].scrollIntoView({ block: 'nearest' });
  }
  function moveReversal(d) {
    if (!reversalRows.length) return;
    revIdx += d;
    if (revIdx < 0) revIdx = 0;
    if (revIdx > reversalRows.length - 1) revIdx = reversalRows.length - 1;
    paintReversal();
  }
  function pickReversal() {
    if (revIdx >= 0 && reversalRows[revIdx]) reversalRows[revIdx].click();
  }

  function toggleReversalMode() {
    if (VIEW_BATCH && viewBatchLines) return toggleViewReversalMode();
    reversalMode = !reversalMode;
    document.getElementById('reversal-panel').style.display = reversalMode ? '' : 'none';
    document.getElementById('btn-reversal-mode').textContent = reversalMode ? '\u2715 ' + fbT('Cancel Reversal') : '\u27f2 ' + fbT('Reversal');
    document.getElementById('btn-reversal-mode').style.background = reversalMode ? 'var(--dd-active)' : '';
    if (!reversalMode) {
      reversalOf = null;
      document.getElementById('entry-desc').readOnly = false;
      document.getElementById('entry-journal').disabled = false;
      document.getElementById('btn-add-line').style.display = '';
      document.getElementById('reversal-search').value = '';
      document.getElementById('reversal-results').style.display = 'none';
      document.getElementById('entry-desc').value = '';
      document.getElementById('lines-body').innerHTML = '';
      addLine(); addLine();
      updateTotals();
    }
  }

  function onReversalSearch(q) {
    clearTimeout(reversalSearchTimer);
    var res = document.getElementById('reversal-results');
    // Min query length 1 (owner 2026-07-28 — single chars silently showed
    // nothing at min-2; an empty box hides results instead).
    if (q.trim().length < 1) { res.style.display = 'none'; reversalRows = []; revIdx = -1; return; }
    reversalSearchTimer = setTimeout(function() {
      fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action:'journal.search', companyId: COMPANY, q: q.trim() }) })
        .then(r => r.json())
        .then(function(resp) {
          var rows = resp.data || resp;
          res.innerHTML = '';
          if (!Array.isArray(rows) || !rows.length) {
            res.innerHTML = '<div style="padding:8px 12px;color:var(--text-muted);font-size:0.8125rem">' + esc(fbT('No matching entries')) + '</div>';
            res.style.display = '';
            reversalRows = []; revIdx = -1;
            return;
          }
          rows.forEach(function(r) {
            var d = document.createElement('div');
            d.style.cssText = 'padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--border);font-size:0.8125rem';
            var ref = r.reference || r.batch_id;
            var date = r.date ? FB.util.fmtDate(r.date) : '';
            d.innerHTML = '<span style="font-weight:600">' + ref + '</span>'
              + '<span style="color:var(--text-muted);margin-left:10px">' + date + '</span>'
              + (r.description ? '<span style="color:var(--text-muted);margin-left:10px">' + r.description + '</span>' : '');
            d.onmouseenter = function() { d.style.background='var(--dd-active)'; };
            d.onmouseleave = function() { d.style.background=''; };
            d.onclick = function() { loadReversalEntry(r.batch_id, ref); };
            res.appendChild(d);
          });
          res.style.display = '';
          reversalRows = Array.from(res.children);
          revIdx = 0;
          paintReversal();
        });
    }, 300);
  }

  function applyReversalLines(batchId, ref, lines) {
    reversalOf = batchId;
    // Set date to today
    var today = new Date();
    var todayStr = today.getFullYear() + '-'
      + String(today.getMonth()+1).padStart(2,'0') + '-'
      + String(today.getDate()).padStart(2,'0');
    var dateEl = document.getElementById('entry-date');
    dateEl.value = '';
    dateEl.value = todayStr;
    dateEl.dispatchEvent(new Event('input'));
    dateEl.dispatchEvent(new Event('change'));
    // Set description
    document.getElementById('entry-desc').value = 'Reversal: ' + ref;
    // Match journal via journal_id already present on the fetched row —
    // no string-parsing, works for old- and new-format reference alike.
    var jId = (lines[0] && lines[0].journal_id) || '';
    if (jId) {
      var jSel = document.getElementById('entry-journal');
      jSel.value = jId;
    }
    // §3.4: pre-fill Currency + FX Rate from the original batch (header-level,
    // uniform across lines per §1.1). Without this, reversing a foreign-
    // currency entry silently drops back to base currency and posts the
    // reversal at fx_rate=1.0 — the exact failure §1.4 exists to prevent.
    var ccy = (lines[0] && lines[0].currency) || BASE_CCY;
    var rate = (lines[0] && lines[0].fx_rate) || null;
    if (document.getElementById('entry-ccy')) document.getElementById('entry-ccy').value = ccy;
    if (ccy !== BASE_CCY && document.getElementById('entry-fx-rate') && rate) {
      document.getElementById('entry-fx-rate').value = rate;
      var frf = document.querySelector('.fx-rate-field');
      if (frf) frf.style.display = '';
    } else if (ccy === BASE_CCY) {
      var frf2 = document.querySelector('.fx-rate-field');
      if (frf2) frf2.style.display = 'none';
    }
    // Clear existing lines and populate reversed
    document.getElementById('lines-body').innerHTML = '';
    // A1 (owner 2026-07-28): render the ORIGINAL (un-swapped) lines as
    // read-only grayed rows ABOVE the swapped reversal rows, so the
    // reviewer can see what's being reversed at a glance. These rows
    // carry no inputs (plain text <td>s) → inherently read-only,
    // excluded from the lines zone (rows() :not() filter) and from
    // post (postEntry/updateTotals guard rows without inputs).
    var thCount = document.querySelectorAll('.jv-table thead th').length;
    var hdrTr = document.createElement('tr');
    hdrTr.className = 'jv-orig-hdr';
    hdrTr.innerHTML = '<td colspan="' + thCount + '">' + esc(fbT('Original entry (read-only)')) + '</td>';
    document.getElementById('lines-body').appendChild(hdrTr);
    lines.forEach(function(l) {
      var otr = document.createElement('tr');
      otr.className = 'jv-orig-line';
      otr.innerHTML = '<td>' + esc(l.account_code || '') + ' \u2014 ' + esc(accountsMap[l.account_code] || '') + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.debit || 0) || 0) + '</td>'
        + '<td class="num">' + FB.util.fmtAmt(parseFloat(l.credit || 0) || 0) + '</td>'
        + '<td>' + esc(l.description || '') + '</td>'
        + (VAT_ON ? '<td data-hint="vat">' + esc(l.vat_code || '') + '</td><td></td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.cost_center || '') + '</td>' : '')
        + (CENTERS_ON ? '<td data-hint="center">' + esc(l.profit_center || '') + '</td>' : '')
        + '<td></td>';
      document.getElementById('lines-body').appendChild(otr);
    });
    lines.forEach(function(l) {
      var tr = addLine();
      var acctInput = tr.querySelector('.acct-input');
      pickAccount({ code: l.account_code || '', name: accountsMap[l.account_code] || '' }, acctInput);
      var debitIn = tr.querySelector('.debit-input');
      var creditIn = tr.querySelector('.credit-input');
      // Swap debit ↔ credit
      debitIn.value  = parseFloat(l.credit || 0) || '';
      creditIn.value = parseFloat(l.debit  || 0) || '';
      var descIn = tr.querySelector('.desc-input');
      descIn.value = l.description || '';
      var taxIn = tr.querySelector('.tax-select');
      if (taxIn && l.vat_code) taxIn.value = l.vat_code;
      // §2: pre-fill cost center + profit center if present on the original line
      var ccIn = tr.querySelector('.cc-input');
      if (ccIn && l.cost_center) ccIn.value = l.cost_center;
      var pcIn = tr.querySelector('.pc-input');
      if (pcIn && l.profit_center) pcIn.value = l.profit_center;
    });
    // The reversal mirrors the original exactly: its lines are shown, not
    // edited (only the date can change). To correct an entry, reverse it,
    // then post the corrected one as a new entry.
    document.querySelectorAll('#lines-body tr:not(.jv-orig-line):not(.jv-orig-hdr)').forEach(function (tr) {
      tr.querySelectorAll('input, select').forEach(function (el) {
        if (el.tagName === 'SELECT') el.disabled = true; else el.readOnly = true;
      });
      tr.classList.add('fb-locked-fields');
      tr.querySelectorAll('button').forEach(function (b) { b.style.visibility = 'hidden'; });
    });
    document.getElementById('btn-add-line').style.display = 'none';
    document.getElementById('entry-desc').readOnly = true;
    document.getElementById('entry-journal').disabled = true; // numbered in the original's journal
    updateTotals();
    showStatus(fbT('Reversal loaded — check the date and post'), false);
    // A2 (owner 2026-07-28): land the cursor on the header date cell
    // (NORMAL) so the reviewer isn't stranded in the search input.
    // Blur the search + collapse results so the reversal zone rows()
    // is empty and the cursor isn't stuck there; j/k from the date
    // cell moves down into the line grid.
    var rs = document.getElementById('reversal-search');
    if (rs) rs.blur();
    jvForm.moveTo(1, 0, 0, false);
    jvForm.refresh();
  }

  function loadReversalEntry(batchId, ref) {
    document.getElementById('reversal-results').style.display = 'none';
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'journal.get', companyId: COMPANY, batchId: batchId }) })
      .then(r => r.json())
      .then(function(resp) {
        var lines = resp.data || resp;
        if (!Array.isArray(lines) || !lines.length) { showStatus(fbT('Entry not found'), true); return; }
        applyReversalLines(batchId, ref, lines);
      })
      .catch(function(e) { showStatus(e.message, true); });
  }

  function addJvAttachment(input) {
    if (!input.files || !input.files.length) return;
    for (var i = 0; i < input.files.length; i++) pendingJvAttachments.push(input.files[i]);
    input.value = '';
    renderJvPendingList();
  }

  function removeJvAttachment(idx) {
    pendingJvAttachments.splice(idx, 1);
    renderJvPendingList();
  }

  function renderJvPendingList() {
    var el = document.getElementById('jv-pending-list');
    if (!el) return;
    // K4 (updated 2026-09-06): shared .fb-attach-row classes — the queue is a
    // FB.form zone, so j/k paint the cursor row and x deletes (data-att-id =
    // staged index, read by the delete verb). The add row is pinned last,
    // FB.list-style — its button is the zone's only actual cell (see the
    // 'attachments' zone's cells() below), so i/Enter or a click opens the
    // file picker; A is retired.
    el.innerHTML = pendingJvAttachments.map(function(f, i) {
      var kb = (f.size / 1024).toFixed(1);
      return '<div class="fb-attach-row" data-att-id="' + i + '">'
        + '<span class="fb-att-name">\ud83d\udcc4 ' + esc(f.name) + ' <span class="fb-att-meta">(' + kb + ' KB)</span></span>'
        + '<button class="fb-att-del" data-onclick="removeJvAttachment(' + i + ')" title="' + esc(fbT('Delete')) + '" aria-label="' + esc(fbT('Delete')) + '">&times;</button>'
        + '</div>';
    }).join('') + '<div class="fb-attach-row fb-attach-add">'
      + '<button type="button" class="fb-att-add-btn" data-onclick="fbClickId(\\'jv-pre-attach-input\\')">+ ' + esc(fbT('Add attachment')) + '</button>'
      + '</div>';
  }

  // Returns the names of files that could not be saved.
  async function uploadPendingJvAttachments(batchId) {
    var failed = [];
    for (var i = 0; i < pendingJvAttachments.length; i++) {
      var fd = new FormData();
      fd.append('companyId', COMPANY);
      fd.append('entityType', 'journal');
      fd.append('entityId', batchId);
      fd.append('file', pendingJvAttachments[i]);
      try {
        var r = await fetch('/api/upload', { method: 'POST', body: fd });
        if (!r.ok) failed.push(pendingJvAttachments[i].name);
      } catch (e) { failed.push(pendingJvAttachments[i].name); }
    }
    pendingJvAttachments = [];
    return failed;
  }

  // ── FB.form (K3, keyboard-ux-spec §8) — the one form machine; this page ──
  // declares config + verbs only. Zones: reversal panel (present only in
  // reversal mode) → header fields → the JV line grid.
  var jvForm = FB.form.create({
    formId: 'journal-voucher',
    zones: [
      { id: 'reversal', rows: function () { return reversalMode ? [document.getElementById('reversal-panel')] : []; } },
      { id: 'header',   rows: function () { return [document.querySelector('.header-fields')]; } },
      // K4 (updated 2026-09-06): the pending-attachment queue is a form zone —
      // j/k reach it, x removes the cursor row via the delete verb. Real
      // attachment rows are cell-less (x deletes them directly, i/Enter is a
      // no-op); the pinned "+ Add attachment" row is the one exception — its
      // button IS the zone's cell, so i/Enter or a click opens the file
      // picker, retiring A as a separate key.
      { id: 'attachments', rows: function () { return Array.from(document.querySelectorAll('#jv-pending-list .fb-attach-row')).filter(function (el) { return el.offsetParent !== null; }); },
        cells: function (rowEl) {
          var btn = rowEl.querySelector('.fb-att-add-btn');
          return btn ? [btn] : [];
        } },
      { id: 'lines',    rows: function () { return Array.from(document.querySelectorAll('#lines-body tr:not(.jv-orig-line):not(.jv-orig-hdr)')); } },
    // The buttons under the lines, so Tab reaches them after the last field.
    { id: 'actions', rows: function () {
        return [document.getElementById('btn-add-line'), document.getElementById('btn-post')]
          .filter(function (el) { return el && !el.disabled && el.offsetParent !== null; });
      },
      cells: function (el) { return [el]; } },
    ],
    verbs: {
      // View mode (a posted entry, not reversing) is read-only: the guards are
      // when-guards so the ? overlay hides these verbs there (2026-11-23).
      add: { key: 'n', hint: 'new line', when: function () { return !(VIEW_BATCH && !reversalMode); }, run: function (api) {
        if (VIEW_BATCH && !reversalMode) return;   // read-only in view mode
        addLine(); updateTotals();
        api.moveTo(3, api.zoneRows(3).length - 1, 0, true);
      } },
      delete: { key: 'x', hint: 'delete',
        when: function (api) { var z = api.cur().z; return !(VIEW_BATCH && !reversalMode) && (z === 2 || z === 3); },
        run: function (api) {
          if (VIEW_BATCH && !reversalMode) return;
          if (api.cur().z === 2) {
            // attachments zone — remove the staged file (K4); the add row
            // has no data-att-id, so this is also its guard against
            // deleting itself.
            var row = api.zoneRows(2)[api.cur().r];
            if (!row || row.classList.contains('fb-attach-add')) return;
            removeJvAttachment(parseInt(row.dataset.attId, 10));
            api.refresh();
            return;
          }
          var tr = api.zoneRows(3)[api.cur().r];
          if (!tr) return;
          tr.remove(); updateTotals(); api.refresh();
        } },
      write: { key: 'w', hint: 'post', when: function () { return !(VIEW_BATCH && !reversalMode); }, run: function () {
        if (VIEW_BATCH && !reversalMode) return;
        var btn = document.getElementById('btn-post');
        if (btn.disabled) { showStatus(fbT('Out of balance — see Diff'), true); return; }
        postEntry();
      } },
      // No dedicated key any more — Esc in NORMAL invokes this directly
      // (fb-form.js unifies the Esc doctrine: INSERT Esc exits a field edit,
      // NORMAL Esc exits the whole form). 'q' is retired. Reversal mode's own
      // Esc (extraBindings below, cancel-the-reversal) is prepended and wins
      // over this while reversalMode is true — this only fires at rest.
      quit: { hint: 'quit', run: function () {
        var url = FROM_REPORT ? '/' + COMPANY + '/journal?t=' + FROM_REPORT : '/' + COMPANY;
        if (FROM_REPORT && RPT_START && RPT_END) {
          url += '&start=' + encodeURIComponent(RPT_START) + '&end=' + encodeURIComponent(RPT_END);
        }
        if (BACK_URL) url = BACK_URL;
        // An unposted voucher with something entered asks first (2026-12-09:
        // Esc dropped a filled-in duplicate without a word).
        if (!hasUnpostedEntry()) { fbNavigate(url); return; }
        FB.modal.open({
          title: fbT('Leave without posting?'),
          body: fbT('This voucher is not posted. Leaving discards what you entered.'),
          buttons: [
            { label: fbT('Keep editing'), onClick: function (m) { m.close(); } },
            { label: fbT('Post'), primary: true, onClick: function (m) {
                m.close();
                var btn = document.getElementById('btn-post');
                if (btn.disabled) { showStatus(fbT('Out of balance — see Diff'), true); return; }
                postEntry();
              } },
            { label: fbT('Discard'), danger: true, onClick: function (m) { m.close(); UNSAVED.end(); fbNavigate(url, { force: true }); } }
          ]
        });
      } }
    },
    extraBindings: function (api) {
      function searchFocused() { return document.activeElement === document.getElementById('reversal-search'); }
      return [
        // A retired (2026-09-06) — the pending-attachment queue's own
        // "+ Add attachment" row (fb-attach-add) now does this job, reached
        // by j/k like any other row and activated by i/Enter/click.
        // x on the header zone starts a reversal (2026-09-06, retires R).
        // Header (z===1) never overlaps the delete verb's own guard
        // (z===2||3, line/attachment rows only), so this can't collide with
        // "delete the focused line" no matter where the cursor is. Guarded
        // on !reversalMode so this is enter-only — once reversing, pressing
        // x on the header again does nothing; Esc is the only way out
        // (below), never a second x.
        { key: 'd', mode: 'NORMAL', hint: 'duplicate',
          when: function () { return !!duplicateSource() && !reversalMode; },
          run: duplicateVoucher },
        { key: 'x', mode: 'NORMAL', hint: 'reversal',
          when: function () { return !reversalMode && api.cur().z === 1; },
          run: function () {
            toggleReversalMode();
            api.refresh();
            if (reversalMode && !VIEW_BATCH) { var s = document.getElementById('reversal-search'); if (s) s.focus(); }
          } },
        { key: 'ArrowDown', mode: 'INSERT', when: searchFocused, run: function () { moveReversal(1); } },
        { key: 'ArrowUp', mode: 'INSERT', when: searchFocused, run: function () { moveReversal(-1); } },
        // Enter inside the search always stays local (never advances the form)
        { key: 'Enter', mode: 'INSERT', when: searchFocused, run: pickReversal },
        // A3 (owner 2026-07-28, updated 2026-09-06): Esc contract — INSERT
        // Esc from the search ONLY exits edit → NORMAL (reversal stays
        // active); NORMAL Esc cancels reversal — the only way out, by
        // design (x on the header only ever enters, never toggles off).
        // x-on-header → (INSERT in search) Esc → NORMAL (still active) →
        // Esc → cancels reversal. This extraBinding is prepended ahead of
        // fb-form's own NORMAL-mode Esc (which quits the page via the
        // 'quit' verb), so it wins outright while reversalMode is true;
        // when reversalMode is false its when-guard fails and Esc falls
        // through to that quit binding instead.
        { key: 'Escape', mode: 'INSERT', when: searchFocused, run: function () {
            api.exitEdit();         // blur + NORMAL — reversal stays active
            api.refresh();
          } },
        { key: 'Escape', mode: 'NORMAL', when: function () { return reversalMode; },
          run: function () {
            toggleReversalMode();   // off — resets search/desc/lines
            api.refresh();          // reversal zone emptied → cursor to header
          } }
      ];
    }
  });
  // Test/introspection handle (read-only): lets the committed regression
  // suite (tests/reversal.mjs) assert cursor zone/mode/reversal state without
  // poking closures. No behavior change.
  window.__jn = {
    cur: function () { return jvForm.cur(); },
    mode: function () { return jvForm.mode(); },
    reversal: function () { return reversalMode; }
  };
<\/script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleJournalVoucherPage };
