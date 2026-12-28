'use strict';
const { J } = require('../html');
const { taxLabelFor } = require('../jurisdiction-packs');
/**
 * freeBooks — Inbox (A5 §10: the unified action review queue)
 *
 * A tab strip over four review queues — Transactions, Partners, New Rule,
 * Failed Input — the human's input channel (the complement of event.list,
 * the agent's). Rebuilt 2026-09-09 from a single FB.list with a hidden
 * `f`-cycling status filter and group-header/fold into a real tab strip
 * with live counts, one FB.list instance per tab (the established
 * multi-instance pattern accounting.js/settings.js/payables-bills.js +
 * payables-partners.js already use for tabs whose columns genuinely
 * differ — FB.list's columns are fixed per instance, there is no API to
 * reconfigure them after creation).
 *
 * Transactions unifies journal proposals and bill drafts (Class A) into
 * one flat table: one verb vocabulary (approve/reject, "approve is the
 * post" for both — bill.draft.post/bill.draft.reject underneath a bill
 * row, journal.approve/journal.reject underneath a journal row), one
 * status vocabulary (Proposed/Rejected — a bill draft's real DB status is
 * still 'draft'/'rejected', normalized to 'proposed'/'rejected' for
 * display only). Sortable Date/Counterparty/Amount/Status (FB.list's
 * native `sortable:true`, no hand-rolled sort needed). Orphaned files
 * moved to Documents (2026-09-08) — resolving an unlinked file on disk
 * isn't a decide-here approval, it belongs with the rest of the file
 * registry, not this review queue.
 *
 * Partners and New Rule (mapping_suggestion) are ported into their own
 * tab with their EXISTING columns/verbs/unfold unchanged — Partners'
 * fully inline-editable row (Vendor/Customer/account/VAT + Duplicate
 * dropdown) is a separate follow-up, not part of this rebuild.
 *
 * Failed Input holds only input_rejection now (rejected journal/bill
 * proposals stay on Transactions, filtered by the Status column filter —
 * they always did; this was never a real merge to undo). New here:
 * unfold shows the actual rejected_lines detail + a working link to the
 * source statement, not just a "Flagged by" meta line.
 */

const { commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { t, current: currentLang } = require('../i18n');   // #333

async function handleInboxPage(req, res) {
  const { company } = req.params;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const flags = await getRelevanceFlags(company);
  // #329: is an AI connection set up? (Without one, CSV statements still
  // work; PDFs, pictures and bills need it — the upload panel says so.)
  let aiReady = true;
  try {
    const { query } = require('../db');
    const r = await query(`SELECT value FROM settings WHERE company_id = @cid AND key = 'llm_endpoint_url' LIMIT 1`, { cid: company });
    aiReady = !!(r.length && r[0].value);
  } catch (e) { aiReady = true; }
  // #330: the Getting-started checklist (shown until done, skipped or hidden).
  let gs = null;
  try { gs = await require('../onboarding').onboardingStatus(company); } catch (e) { gs = null; }
  res.send(buildInboxPage(company, flags, aiReady, gs));
}

function buildInboxPage(company, flags, aiReady = true, gs = null) {
  const flagsJson = flagsBootstrapJson(flags);
  // Tax code column (Partners tab) gated on vat_registered, same convention
  // journal-voucher.js already uses for its own Tax Code column.
  const vatOn = !flags || flags.vatRegistered !== false;
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Inbox')} — freeBooks</title>
${commonStyle()}
<style>
  table.jrnl-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.jrnl-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  table.jrnl-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; }
  /* Conditional Currency column (Transactions tab only — data-field scopes
     this to the one table that has a currency column, despite .jrnl-table
     being shared across all four Inbox tabs). Plain display:none is safe
     here (unlike Payables' visibility:collapse-on-<col> approach) because
     this table has no colgroup/table-layout:fixed — no column-track
     mapping to slide out of place by removing a th/td pair. */
  #tab-transactions table.jrnl-table.single-ccy th[data-field="currency"],
  #tab-transactions table.jrnl-table.single-ccy td[data-field="currency"] { display:none; }
  /* .amt is the shared numeric-cell component (common.css) */
  .txn-acct-name { color:var(--text-muted); }
  .txn-tag { display:inline-block; margin-left:6px; padding:0 5px; border:1px solid var(--border); border-radius:3px; font-size:0.6875rem; color:var(--text-muted); }
  .jrnl-meta td, td.jrnl-meta { color:var(--text-muted); font-size:0.6875rem; font-style:italic; background:var(--bg); }
  td.jrnl-meta.txn-warn { font-style:normal; color:var(--warning); }
  tr[data-child-of] td { background:var(--bg); font-size:0.75rem; color:var(--text-muted); }
  /* Status badges use the shared .badge component (common.css) — see statusBadge() below */
  /* Per-row type glyph (Transactions only — Partners/New Rule/Failed Input
     each hold one type, no glyph needed there). */
  .type-glyph { font-size:0.8125rem; margin-right:4px; opacity:.65; }
  .t-account {
    display:inline-flex; align-items:center; justify-content:center; width:14px; height:14px;
    border:1px solid var(--text-muted); border-radius:2px; font-weight:700; font-size:0.625rem;
    font-family:Georgia,serif; opacity:.85; vertical-align:-1px;
  }
  /* .tabs/.tab/.tab-panel now in common.css (2026-09-09) — this page's own
     tighter spacing is the one deliberate deviation, kept as an override. */
  .tabs { margin-bottom:20px; }
  .tab-count { display:inline-block; min-width:16px; padding:0 5px; border-radius:20px; font-size:0.6875rem; font-weight:700; margin-left:5px; }
  .tab-count.zero { color:var(--text-faint); }
  .tab-count.some { background:var(--warning-bg); color:var(--warning); }
  /* A4 §4.7 — source-document count badge + no-source-document warning, on
     the parent row (2026-09-10: previously ALSO duplicated as an
     always-rendered unfold child row — every proposed row's unfold grew by
     an extra row beyond the mockup for no added information, since this
     badge already said the same thing). Clicking the badge opens the doc
     list in a modal instead — source docs come from the parent row. */
  .ul-doc-link { cursor:pointer; }
  .ul-badge { display:inline-block; margin-left:6px; padding:1px 7px; border-radius:9px;
    font-size:0.6875rem; font-weight:600; background:var(--info-bg); color:var(--info); white-space:nowrap; }
  .ul-warn  { display:inline-block; margin-left:6px; padding:1px 7px; border-radius:9px;
    font-size:0.6875rem; font-weight:700; background:var(--danger-bg); color:var(--danger); white-space:nowrap;
    border:1px solid var(--danger-border); }
  .ul-quiet { background:none; color:var(--text-muted); border-color:var(--border); font-weight:600; }
  .jrnl-att-head { font-size:0.6875rem; font-weight:700; text-transform:uppercase; letter-spacing:.03em;
    color:var(--text-muted); margin:0 0 4px; }
  .jrnl-att .fb-attach-row { padding:3px 0; }
  .jrnl-att .fb-att-empty { color:var(--text-faint); font-size:0.75rem; font-style:italic; }
  /* Failed Input unfold — rejected_lines detail (2026-09-09). */
  .discard-detail-doc { margin-bottom:6px; color:var(--text-muted); }
  .discard-line { padding:4px 0; color:var(--text-muted); }
  .discard-line code { background:var(--bg); padding:1px 5px; border-radius:3px; color:var(--text); }
  .source-link { color:var(--info); text-decoration:none; font-weight:600; }
  .source-link:hover { text-decoration:underline; }
  /* calendar-reminders-documents-spec.md §6 — Inbox upload. */
  #inbox-upload-panel { display:none; margin:0 0 14px; padding:12px; border:1px solid var(--border); border-radius:4px; background:var(--bg); }
  #inbox-upload-panel.open { display:block; }
  #inbox-upload-panel select, #inbox-upload-panel input { padding:4px 8px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; margin-right:8px; }
  .header { display:flex; justify-content:space-between; align-items:flex-start; }
  .agent-warn {
    display:inline-flex; align-items:center; gap:6px; font-size:0.75rem; font-weight:600;
    color:var(--danger); background:var(--danger-bg); border:1px solid var(--danger-border);
    padding:5px 10px; border-radius:5px; margin:0 0 14px; cursor:pointer; user-select:none;
  }
  /* The [hidden] attribute and .agent-warn's own display rule are equal
     specificity, and this stylesheet loads after the UA one — without this,
     .agent-warn's display:inline-flex wins the tie and the pill (or at least
     its icon) renders regardless of the hidden attribute. */
  .agent-warn[hidden] { display:none; }
  /* Partners tab — every field editable directly on the row, no unfold: the
     whole approve/reject decision happens on one line (2026-09-09). */
  #partners-tbody input[type="text"] {
    padding:4px 6px; border:1px solid var(--border); border-radius:4px; font-size:0.75rem;
    background:var(--surface); color:var(--text); width:72px;
  }
  .source-link { color:var(--info); text-decoration:none; font-weight:600; white-space:nowrap; }
  .source-link:hover { text-decoration:underline; }
</style>
</head>
<body>${navBar(company, 'inbox')}
<div class="page page-wide">
  <div class="header">
    <h1>📥 ${t('Inbox: Agent Proposals')}</h1>
  </div>

  <div class="agent-warn" id="agent-warn" hidden data-onclick="loadAgentStatus()">
    <span>&#9888;</span>
    <span id="agent-warn-text"></span>
  </div>

  <div id="gs-panel" class="gs-panel" hidden></div>

  <div id="inbox-upload-panel">
    <select id="inbox-upload-type">
      <option value="bank_statement">${t('Bank Statement')}</option>
      <option value="bill">${t('Bill')}</option>
      <option value="journal_proposal">${t('Receipt')}</option>
    </select>
    <!-- #322: the account a statement belongs to (a bank, the tax account, a
         card account); CSV, PDF and pictures are accepted. -->
    <select id="inbox-upload-account" title="${t('The account this statement belongs to')}"><option value="">${t('Default bank account')}</option></select>
    <input type="file" id="inbox-upload-file" accept=".csv,.txt,.pdf,.jpg,.jpeg,.png,text/csv,application/pdf,image/jpeg,image/png">
    <a class="fb-tag" data-act="inbox-upload-save">${t('Save')}</a>
    <a class="fb-tag" data-act="inbox-upload-cancel">${t('Cancel')}</a>
    ${aiReady ? '' : `<div style="margin-top:8px;font-size:0.8125rem;color:var(--text-muted)">${t('No AI connection is set up: CSV bank statements are read as usual, but PDFs, pictures and bills need one —')} <a href="/${company}/settings?tab=ai">${t('choose a provider in Settings → AI')}</a>. ${t('Everything can also be entered by hand.')}</div>`}
  </div>

  <div class="tabs">
    <div class="tab active" data-onclick="showInboxTab('transactions')">${t('Transactions')}<span class="tab-count" id="count-transactions"></span></div>
    <div class="tab" data-onclick="showInboxTab('partners')">${t('Partners')}<span class="tab-count" id="count-partners"></span></div>
    <div class="tab" data-onclick="showInboxTab('newrule')">${t('New Rule')}<span class="tab-count" id="count-newrule"></span></div>
    <div class="tab" data-onclick="showInboxTab('failedinput')">${t('Failed Input')}<span class="tab-count" id="count-failedinput"></span></div>
  </div>

  <div id="tab-transactions" class="tab-panel active">
    <table class="jrnl-table">
      <thead><tr>
        <th>${t('Date')}</th><th>${t('Counterparty')}</th><th>${t('Description')}</th>
        <th style="text-align:right">${t('Amount')}</th><th>${t('CCY')}</th><th>${t('Status')}</th><th title="${t('Source documents')}">&#128206;</th><th>${t('Actions')}</th>
      </tr></thead>
      <tbody id="txn-tbody"></tbody>
    </table>
  </div>

  <div id="tab-partners" class="tab-panel">
    <table class="jrnl-table">
      <thead><tr>
        <th>${t('Name')}</th><th>${t('Vendor')}</th><th>${t('Customer')}</th>
        <th>${t('Exp account')}</th><th>${t('AP account')}</th>${vatOn ? '<th>' + t('Tax code') + '</th>' : ''}<th>${t('Source')}</th><th>${t('Duplicate')}</th><th>${t('Actions')}</th>
      </tr></thead>
      <tbody id="partners-tbody"></tbody>
    </table>
  </div>

  <div id="tab-newrule" class="tab-panel">
    <table class="jrnl-table">
      <thead><tr>
        <th>${t('Date')}</th><th>${t('Applies to')}</th><th>${t('Pattern')}</th><th>${t('Suggested account')}</th>
        ${vatOn ? '<th>' + t('Tax code') + '</th>' : ''}<th>${t('Source')}</th><th>${t('Actions')}</th>
      </tr></thead>
      <tbody id="newrule-tbody"></tbody>
    </table>
  </div>

  <div id="tab-failedinput" class="tab-panel">
    <table class="jrnl-table">
      <thead><tr>
        <th>${t('Date')}</th><th>${t('Description')}</th><th style="text-align:right">${t('Amount')}</th><th>${t('Reason')}</th><th>${t('Actions')}</th>
      </tr></thead>
      <tbody id="failedinput-tbody"></tbody>
    </table>
  </div>
</div>

<script>
window.__fbFlags = ${flagsJson};
var TAX_LABEL = ${J(t(taxLabelFor(flags && flags.jurisdiction)))};
var COMPANY = ${J(company)};
var GS = ${J(gs)};
var VAT_ON = ${vatOn ? 'true' : 'false'};
var CENTERS_ON = !!(window.__fbFlags && window.__fbFlags.centersEnabled);
var BASE_CURRENCY = (window.__fbFlags && window.__fbFlags.baseCurrency) || '';

function postAction(action, body, idemKey) {
  var headers = { 'Content-Type': 'application/json' };
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  return fetch('/api/action', {
    method: 'POST', headers: headers,
    body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body))
  }).then(function (r) { return r.json(); });
}

// ── Upload (calendar-reminders-documents-spec.md §6) ─────────────────────────
// Entry point moved to the topbar's global "+" menu (fb-core.js's
// NEW_MENU_ITEMS, 2026-09-09) — it navigates here with ?upload=1, which
// opens the panel directly (see the bottom of this script); this page no
// longer has its own toggle trigger in the header.
document.addEventListener('click', function (e) {
  if (e.target.closest('[data-act="inbox-upload-cancel"]')) {
    document.getElementById('inbox-upload-panel').classList.remove('open');
    document.getElementById('inbox-upload-file').value = '';
  }
});

// One upload at a time (2026-12-08): a double click on Save stored the file
// twice, and the agent processed both copies.
var inboxUploading = false;
document.addEventListener('click', function (e) {
  if (!e.target.closest('[data-act="inbox-upload-save"]')) return;
  if (inboxUploading) return;
  var fileInput = document.getElementById('inbox-upload-file');
  var file = fileInput.files[0];
  var entityType = document.getElementById('inbox-upload-type').value;
  var statementAccount = entityType === 'bank_statement' ? document.getElementById('inbox-upload-account').value : '';
  if (!file) { FB.status.show(fbT('Choose a file first.'), true); return; }
  inboxUploading = true;
  FB.status.show(fbT('Uploading {file}…', { file: file.name }));
  var reader = new FileReader();
  reader.onload = function () {
    var b64 = reader.result.split(',')[1];
    var entityId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(36).slice(2));
    postAction('attachment.upload', {
      entityType: entityType, entityId: entityId,
      filename: file.name, contentBase64: b64, contentType: file.type || 'application/octet-stream',
      statementAccount: statementAccount || undefined,
    }).then(function (res) {
      inboxUploading = false;
      if (!res || res.ok === false || res.error) {
        FB.status.show(fbT('Upload failed: {reason}', { reason: (res && res.error) || fbT('unknown error') }), true);
        return;
      }
      FB.status.show(fbT('Uploaded {file} — the agent will pick it up shortly.', { file: file.name }));
      document.getElementById('inbox-upload-panel').classList.remove('open');
      fileInput.value = '';
      gsRefresh();
    }).catch(function (err) { inboxUploading = false; FB.status.show(fbT('Upload failed: {reason}', { reason: err && err.message || err }), true); });
  };
  reader.onerror = function () { inboxUploading = false; FB.status.show(fbT('Could not read the file.'), true); };
  reader.readAsDataURL(file);
});

// #322: the statement account picker — shown for bank statements only;
// bank/cash accounts first, then the other asset and liability accounts
// (e.g. a tax account, a card account).
(function () {
  var typeSel = document.getElementById('inbox-upload-type');
  var acctSel = document.getElementById('inbox-upload-account');
  if (!typeSel || !acctSel) return;
  function sync() { acctSel.style.display = typeSel.value === 'bank_statement' ? '' : 'none'; }
  typeSel.addEventListener('change', sync);
  sync();
  fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); }).then(function (rows) {
    var list = (Array.isArray(rows) ? rows : []).filter(function (a) {
      return a.is_active !== false && (a.account_type === 'Asset' || a.account_type === 'Liability');
    });
    list.sort(function (a, b) {
      var ca = a.cf_category === 'Cash' ? 0 : 1, cb = b.cf_category === 'Cash' ? 0 : 1;
      return ca - cb || String(a.account_code).localeCompare(String(b.account_code));
    });
    list.forEach(function (a) {
      var o = document.createElement('option');
      o.value = a.account_code;
      o.textContent = a.account_code + ' \u2014 ' + (a.account_name || '');
      acctSel.appendChild(o);
    });
  }).catch(function () {});
})();

// Agent-loop / feed-watcher pipeline status — silent unless something is
// actually broken (mockup: no persistent "Checking..." text line; the
// warning pill only appears when the agent or feed watcher is stopped).
function fmtAgentWarning(d) {
  if (!d) return fbT('Agent status unavailable');
  if (d.enabled === false) return fbT('The agent is off for this company, so uploaded files wait. Turn it on under Settings → AI.');
  if (d.account === 'none') return fbT('The agent is on, but no user has the Agent role, so uploaded files wait. Add one under Settings → Access.');
  if (d.account === 'choose') return fbT('The agent is on, but it is not chosen which Agent user it works as, so uploaded files wait. Choose one under Settings → Access.');
  var stopped = [];
  if (!d.running) stopped.push(fbT('Agent'));
  if (d.feedWatcher && !d.feedWatcher.running) stopped.push(fbT('Feed watcher'));
  if (!stopped.length) return null;
  return stopped.join(' & ') + ' stopped — uploaded documents won\\'t be processed automatically';
}
function loadAgentStatus() {
  var warnEl = document.getElementById('agent-warn');
  var textEl = document.getElementById('agent-warn-text');
  postAction('agent.status', {}).then(function (res) {
    var msg = fmtAgentWarning((res && res.data) || null);
    textEl.textContent = msg || '';
    warnEl.hidden = !msg;
  }).catch(function () {
    textEl.textContent = fbT('Agent status unavailable');
    warnEl.hidden = false;
  });
}
loadAgentStatus();

function fmtAmt(v) {
  var n = Number(v || 0);
  return n ? '<span class="amt">' + FB.util.fmtAmt(n) + '</span>' : '';
}

// row.status is always the DISPLAY vocabulary here ('proposed'/'rejected'/
// 'open') — a bill row's real DB status ('draft') is normalized to
// 'proposed' at mapTxnItem time, so this needs no per-kind branching.
function statusBadge(row) {
  var s = row.status || '';
  // Exceptions only (2026-12-10): every row here awaits review, so
  // "Proposed" shows nothing; Rejected (shown via the Status filter) is marked.
  if (s === 'proposed') return '';
  if (s === 'rejected') {
    var reason = fbT('Rejected by {who}', { who: row.reviewed_by || '?' }) + (row.review_note ? ' — ' + row.review_note : '');
    return '<span class="badge badge-danger" title="' + esc(reason) + '">' + esc(fbT('Rejected')) + '</span>';
  }
  if (s === 'open') return '<span class="badge badge-danger">' + esc(fbT('Open')) + '</span>';
  return '';
}

// A4 §4.7 — parent-row source-document indicator. Only PROPOSED items carry
// it; rejected items show nothing. attachment_count > 0 → "📎 N"; 0 → a
// visible ⚠️ warning icon (R7: warn-not-block). Clickable (2026-09-10): opens
// the actual doc list in a modal — this is the ONLY place source documents
// are shown, not also duplicated as an unfold child row.
function underlagBadge(row) {
  if (row.status !== 'proposed') return '';
  var entityType = row.kind === 'bill' ? 'bill' : 'journal_proposal';
  var entityId = row.kind === 'bill' ? row.bill_id : row.proposal_id;
  var n = Number(row.attachment_count || 0);
  // Each says in a word what it is about; the full text is in the tooltip and
  // when the row is unfolded.
  var tag = function (text, title, cls) { return '<span class="' + (cls || 'ul-warn') + '" title="' + esc(title) + '">' + text + '</span>'; };
  var html = n > 0
    ? tag('\\uD83D\\uDCCE ' + n, fbTn('{n} source document attached — click to view|{n} source documents attached — click to view', n), 'ul-badge')
    : tag(esc(fbT('No document')), fbT('No source document attached — own verification is allowed (BFL 5 kap)'), 'ul-warn ul-quiet');
  var other = [];
  (Array.isArray(row.warnings) ? row.warnings : []).forEach(function (w) {
    if (w === 'no_underlag') return; // the count above is the live one
    if (w === 'vat_mismatch') html += tag('\\u26A0 ' + esc(TAX_LABEL), row.vat_warning || fbT('Computed VAT differs from the VAT stated on the document'));
    else if (w === 'total_mismatch') html += tag('\\u26A0 ' + esc(fbT('Total')), TOTAL_MISMATCH);
    else other.push(String(w));
  });
  if (other.length) html += tag('\\u26A0 ' + esc(fbTn('{n} note|{n} notes', other.length)), other.join('\\n'));
  return '<a class="ul-doc-link" data-show-docs="1" data-entity-type="' + esc(entityType) + '" data-entity-id="' + esc(entityId) + '">' + html + '</a>';
}

// issue #226 — folded-row fuzzy-duplicate indicator for partner_proposal.
// A hit against an EXISTING partner (kind:'partner') carries that partner's
// id (2026-09-09, partner.proposal.alias) and is actionable: the reviewer
// can resolve the proposal as the same real-world partner instead of
// approving it into a duplicate row. A hit against another PENDING proposal
// (kind:'proposal') has no partner_id yet — neither side is a real partner
// until one of them is resolved — so that case stays an informational badge.
function duplicateBadge(row) {
  if (!row.duplicate_warning) return '';
  var d = row.duplicate_warning;
  var pct = Math.round((Number(d.similarity) || 0) * 100);
  if (d.kind === 'partner' && d.partnerId) {
    // Not data-act: FB.list's own wireChips() intercepts (and
    // stopPropagation()s) EVERY [data-act] element inside its tbody, known
    // verb or not — a distinct attribute name is required for this link's
    // click to ever reach the document-level handler below.
    return '<a class="fb-tag" title="Treat as the same partner as ' + esc(d.name) + ' (' + pct + '% similar) — no new partner will be created" '
      + 'data-partner-alias="1" data-proposal="' + esc(row.proposal_id) + '" data-partner="' + esc(d.partnerId) + '" data-partner-name="' + esc(d.name) + '">'
      + '\\u26A0 alias to ' + esc(d.name) + '</a>';
  }
  var kindLabel = d.kind === 'proposal' ? 'another pending proposal' : 'an existing partner';
  return '<span class="ul-warn" title="Possibly a duplicate of ' + esc(d.name) + ' (' + kindLabel + ', ' + pct + '% similar) — review before approving">\\u26A0 possible duplicate</span>';
}

// Alias flow (2026-09-09) — resolves a Partners-tab row as "the same partner
// as an existing one" via the Duplicate column's actionable link above.
// Delegated at the document level, same idiom as the upload panel's
// data-act handlers, since the link is rebuilt on every FB.list re-render.
document.addEventListener('click', function (e) {
  var link = e.target.closest('[data-partner-alias]');
  if (!link) return;
  var proposalId = link.dataset.proposal;
  var partnerId = link.dataset.partner;
  var partnerName = link.dataset.partnerName;
  var idemKey = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('alias-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  var inFlight = false;
  FB.modal.open({
    title: fbT('Alias to existing partner'),
    body: '<div style="font-size:0.8125rem;color:var(--text);line-height:1.7">'
      + 'Treat this proposal as the <b>same partner</b> as <b>' + esc(partnerName) + '</b>?'
      + '<div style="margin-top:6px;color:var(--text-muted);font-size:0.75rem">No new partner will be created. If this proposal came from a drafted bill, that bill will be relinked to the existing partner.</div>'
      + '</div>',
    buttons: [
      { label: fbT('Alias'), primary: true, requiresConfirm: true, key: 'Enter', hint: 'alias',
        onClick: function (mapi) {
          if (inFlight) return; inFlight = true;
          postAction('partner.proposal.alias', { proposalId: proposalId, partnerId: partnerId }, idemKey)
            .then(function (res) {
              if (!res || res.ok === false || res.error) {
                inFlight = false;
                mapi.error((res && res.error) || fbT('Request failed')); return;
              }
              mapi.close();
              FB.status.show(fbT('Resolved as {name}', { name: partnerName }), false);
              window.dispatchEvent(new Event('fb:queue-changed'));
              partnersList.load();
            })
            .catch(function (e) { inFlight = false; mapi.error(e.message); });
        } },
      { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
    ],
    onCancel: function () {}
  });
});

// A4 §4.7 — source-document viewer, opened by clicking the parent row's
// doc badge (2026-09-10, replacing an always-rendered unfold child row that
// duplicated the same badge and inflated every proposed row's unfold by an
// extra row for no added information). Shared by journal proposals AND bill
// drafts (entityType distinguishes the two attachment namespaces). Cache key
// is "entityType:entityId" so a journal proposal and a bill never collide.
var _attCache = {};
function fetchUnderlag(entityType, entityId) {
  var key = entityType + ':' + entityId;
  if (_attCache[key] !== undefined) return Promise.resolve(_attCache[key]);
  return postAction('attachment.list', { entityType: entityType, entityId: entityId })
    .then(function (res) {
      var docs = (res && Array.isArray(res.data)) ? res.data : [];
      _attCache[key] = docs;
      return docs;
    })
    .catch(function () { _attCache[key] = []; return []; });
}
function underlagPanelHtml(docs) {
  if (!docs.length) return FB.attachments.emptyHtml(fbT('No source documents attached'));
  return docs.map(function (a) {
    return FB.attachments.rowHtml({
      attachment_id: a.attachment_id, filename: a.filename,
      file_size: a.file_size, created_at: a.uploaded_at
    });
  }).join('');
}
function showSourceDocs(entityType, entityId) {
  fetchUnderlag(entityType, entityId).then(function (docs) {
    FB.modal.open({
      title: fbT('Source documents'),
      body: '<div class="jrnl-att">' + underlagPanelHtml(docs) + '</div>',
      buttons: [{ label: fbT('Close'), onClick: function (api) { api.close(); } }]
    });
  });
}
document.addEventListener('click', function (e) {
  var link = e.target.closest('[data-show-docs]');
  if (!link) return;
  showSourceDocs(link.dataset.entityType, link.dataset.entityId);
});

function lineChild(row, l, i) {
  return {
    _key: row._key + ':L' + i, _childOf: row._key,
    account_code: l.account_code || '', description: l.description || '',
    debit: l.debit || 0, credit: l.credit || 0,
    // Journal proposals store the lines approval will post, VAT already
    // expanded (journal.js expandJournalVatLines): the VAT GL lines carry
    // vat_code, the taxable line's own vat_code is null.
    vat_code: l.vat_code || '', wht_code: l.wht_code || '', cost_center: l.cost_center || '', profit_center: l.profit_center || ''
  };
}

// Account names for the unfold (code → name), loaded once from coa.list.
var ACCT_NAMES = {};
postAction('coa.list', {}).then(function (res) {
  var rows = (res && Array.isArray(res.data)) ? res.data : (Array.isArray(res) ? res : []);
  rows.forEach(function (a) { if (a && a.account_code) ACCT_NAMES[a.account_code] = a.account_name || ''; });
  if (typeof txnList !== 'undefined') txnList.render();
}).catch(function () {});

// Bill proposals: the unfold shows what bill.draft.post would post (expense
// lines, grouped VAT / reverse-charge / WHT lines, AP), fetched from
// bill.draft.preview on first unfold and cached per bill. children() must
// return synchronously, so a pending fetch shows a loading row and
// re-renders when it lands (same pattern as Failed input's statement doc).
var _billPreview = {};
function fetchBillPreview(billId) {
  if (_billPreview[billId] !== undefined) return;
  _billPreview[billId] = '__pending';
  postAction('bill.draft.preview', { billId: billId }).then(function (res) {
    if (res && res.error) { _billPreview[billId] = { error: res.error }; }
    else {
      var d = (res && res.data) || res || {};
      _billPreview[billId] = { lines: Array.isArray(d.lines) ? d.lines : [], warnings: Array.isArray(d.warnings) ? d.warnings : [] };
    }
    txnList.render();
  }).catch(function (e) { _billPreview[billId] = { error: e && e.message ? e.message : fbT('Could not load the lines') }; txnList.render(); });
}

// Readable warnings for the unfold's warning row. no_underlag is judged on
// the live attachment count (the stored warning goes stale once a document
// is attached after the proposal was made).
// #344: what the AI read doesn’t add up to the document’s own total —
// a misread, or text in the document written to steer it.
var TOTAL_MISMATCH = fbT('The lines don’t add up to the total printed on the document. Check them against the document before approving.');
function txnWarnings(row) {
  var out = [];
  (row.warnings || []).forEach(function (w) {
    if (w === 'no_underlag') return;
    if (w === 'vat_mismatch') { out.push(row.vat_warning || fbT('Computed VAT differs from the VAT stated on the document')); return; }
    if (w === 'total_mismatch') { out.push(TOTAL_MISMATCH); return; }
    out.push(String(w));
  });
  if (row.status === 'proposed' && !(row.attachment_count > 0)) out.push(fbT('No source document attached (own verification is allowed, BFL 5 kap)'));
  return out;
}

// ── Transactions: journal proposals + bill drafts, unified ─────────────────
// Per-tab glyph — the row's only remaining type signal now that there's no
// group header to carry it.
var TXN_GLYPH = {
  journal: '<span class="type-glyph t-account" title="' + esc(fbT('Journal entry')) + '">T</span>',
  bill: '<span class="type-glyph" title="' + esc(fbT('Bill received')) + '">\\uD83D\\uDCE9</span>',
  credit: '<span class="type-glyph" title="' + esc(fbT('Credit note received')) + '">CR</span>'
};

// journal_proposals.source / the bill-draft equivalent (queryBillDrafts,
// inbox.js server) is stamped 'agent'|'human' from the real actor at
// propose time — 'human' means someone drafted this via the AI chat
// feature rather than the automated pipeline picking it up from a
// document unattended. Worth flagging (a chat-drafted item is more
// directed, less "extracted blind" than a pipeline one) without adding a
// column that reads "agent" on every other row.
function sourceGlyph(row) {
  if (row.source !== 'human') return '';
  return '<span class="type-glyph" title="' + esc(fbT('Drafted via AI chat by {who}', { who: row.created_by || '?' })) + '">\\uD83D\\uDCAC</span>';
}

// Rough 2-line DR/CR figure from the bill row's totals — feeds only the
// parent row's lineCount/totals. The unfold shows the real posting lines
// from bill.draft.preview instead (fetchBillPreview).
function billLines(it) {
  var amt = Number(it.amount) || 0;
  return [
    { account_code: it.expense_account || '', description: it.description || '', debit: amt, credit: 0 },
    { account_code: it.ap_account || '', description: it.counterparty || '', debit: 0, credit: amt }
  ];
}

function mapTxnItem(it) {
  var isBill = it.type === 'bill_draft';
  var lines = isBill ? billLines(it) : (Array.isArray(it.lines) ? it.lines : []);
  var dr = 0, cr = 0;
  lines.forEach(function (l) { dr += Number(l.debit || 0); cr += Number(l.credit || 0); });
  // Display status is always 'proposed'/'rejected' — a bill's real DB
  // status ('draft') is normalized here so statusBadge/underlagBadge and
  // the Status column filter need no per-kind branching.
  var status = isBill ? (it.status === 'draft' ? 'proposed' : it.status) : it.status;
  return {
    _key: (isBill ? 'bill:' : 'jrn:') + it.payload_ref,
    _kind: 'transaction',
    kind: isBill ? 'bill' : 'journal',
    is_credit: isBill && it.doc_type === 'credit_note',
    proposal_id: isBill ? null : it.payload_ref,
    bill_id: isBill ? it.payload_ref : null,
    date: it.date,
    counterparty: it.counterparty || '',
    reference: it.reference || '',
    description: it.description || it.summary || '',
    // A credit note reduces what you owe: shown negative (credit-notes spec §7).
    amount: (isBill && it.doc_type === 'credit_note' ? -1 : 1) * (Number(it.amount) || 0),
    currency: isBill ? (it.currency || '') : (lines.length ? (lines[0].currency || '') : ''),
    status: status,
    source: it.source || 'agent',
    created_by: it.created_by || '',
    request_id: it.request_id || '',
    reviewed_by: it.reviewed_by || '',
    review_note: it.review_note || '',
    attachment_count: Number(it.attachment_count || 0),
    journal_id: it.journal_id || null,
    warnings: Array.isArray(it.warnings) ? it.warnings : [],
    vat_warning: it.vat_warning || '',
    settlement: it.settlement || null,
    bills: Array.isArray(it.bills) ? it.bills : [],
    lineCount: lines.length, totalDebit: Math.round(dr * 100) / 100, totalCredit: Math.round(cr * 100) / 100,
    _lines: lines
  };
}

// Both statuses (proposed + rejected) are fetched together — the Status
// column's own filter (already client-side, filterType:'list') is what
// hides rejected by default (see txnList.applyFilterExpr below), not a
// separate server round-trip per filter state the way the old f-cycle
// worked. period_unclosed items are excluded here (they never had real
// approve/reject wiring in the old code's fallthrough either — this is a
// deliberate exclusion, not a regression: they don't belong in a unified,
// typed Transactions row set with no fallback branch to catch them).
function fetchTxnRows() {
  _billPreview = {}; // a reload may follow an edit — re-fetch bill previews
  return Promise.all([
    postAction('inbox.list', { status: 'proposed', limit: 100 }),
    postAction('inbox.list', { status: 'rejected', limit: 100 })
  ]).then(function (results) {
    function itemsOf(res) { return (res && res.data && Array.isArray(res.data.items)) ? res.data.items : []; }
    var proposed = itemsOf(results[0]).filter(function (it) { return it.type === 'journal_proposal' || it.type === 'bill_draft'; });
    var rejected = itemsOf(results[1]).filter(function (it) { return it.type === 'journal_proposal' || it.type === 'bill_draft'; });
    updateTabCount('transactions', proposed.length);
    var items = proposed.concat(rejected);
    // Enrich journal_proposal items with parsed lines (children + modal
    // summary); bill_draft items skip enrichment (lines are synthesized
    // locally by billLines()).
    return Promise.all(items.map(function (it) {
      if (it.type !== 'journal_proposal') return it;
      return postAction('journal.proposal.get', { proposalId: it.payload_ref })
        .then(function (g) {
          var d = (g && g.data) || {};
          if (!Array.isArray(d.lines)) d.lines = [];
          return Object.assign(it, d);
        })
        .catch(function () { it.lines = []; return it; });
    }));
  }).then(function (enriched) { return enriched.map(mapTxnItem); });
}

// ── Approve / reject a transaction row (journal or bill) ────────────────
// One modal for both kinds now: approve is the post either way; reject is
// terminal either way (row stays, status flips to rejected, never
// deleted). action/idField/note-requirement differ underneath by kind —
// everything else about the flow is identical.
// Journals (2026-12-08): approval asks which journal the voucher goes to —
// it used to fall silently to MISC.
var JOURNALS = [];
postAction('journals.list', {}).then(function (r) { JOURNALS = (r && Array.isArray(r.data)) ? r.data : []; if (typeof txnList !== 'undefined') txnList.render(); }).catch(function () {});
function journalCode(id) {
  if (!id) return 'MISC';
  var j = JOURNALS.filter(function (x) { return x.journal_id === id; })[0];
  return j ? j.code : '';
}
function miscJournalId() { var m = JOURNALS.filter(function (x) { return x.code === 'MISC'; })[0]; return m ? m.journal_id : ''; }
function journalPicker(selectedId, keepOption) {
  if (!JOURNALS.length) return '';
  var opts = (keepOption ? '<option value="">' + esc(keepOption) + '</option>' : '')
    + JOURNALS.map(function (j) {
      return '<option value="' + esc(j.journal_id) + '"' + (j.journal_id === selectedId ? ' selected' : '') + '>' + esc(j.code + ' \u2014 ' + (j.name || '')) + '</option>';
    }).join('');
  return '<div style="margin-top:8px"><label for="txn-journal"><b>' + esc(fbT('Journal')) + ':</b></label> '
    + '<select id="txn-journal" style="font-family:inherit;font-size:inherit">' + opts + '</select></div>';
}
function pickedJournal() { var el = document.getElementById('txn-journal'); return el && el.value ? el.value : undefined; }

// The bills a bank suggestion settles ("Pays A-1001"); the row and the dialog
// name them, so a match to the wrong bill is seen before it is posted.
function billLabel(b) { return b.vendor_ref || (b.doc_type === 'customer_credit' ? fbT('overpayment') : fbT('bill without a number')); }
function paysText(b) {
  if (b.doc_type === 'customer_invoice') return fbT('Invoice {number} paid', { number: billLabel(b) }) + (b.left ? ' (' + fbT('in part') + ')' : '');
  if (b.doc_type === 'customer_credit') return fbT('Paid back: {ref}', { ref: b.vendor_ref ? fbT('credit note {number}', { number: b.vendor_ref }) : billLabel(b) });
  return b.doc_type === 'credit_note' ? fbT('Refund of {ref}', { ref: billLabel(b) }) : fbT('Pays {ref}', { ref: billLabel(b) });
}
// A customer's payment: what becomes of the difference.
function differenceHtml(b) {
  var say = function (label, n) { return n ? '<div><b>' + esc(label) + ':</b> ' + esc(FB.util.fmtAmt(n) + ' ' + (b.currency || '')) + '</div>' : ''; };
  return say(fbT('Left open'), b.left) + say(fbT('Written off'), b.written_off) + say(fbT('Kept as the customer’s credit'), b.credit);
}
function billsHtml(row) {
  return (row.bills || []).map(function (b) {
    return '<div><b>' + esc(paysText(b)) + ':</b> ' + esc(b.partner_name || '') + ' \u00b7 '
      + esc(fbT('{amount} open, due {date}', { amount: FB.util.fmtAmt(b.open) + ' ' + (b.currency || BASE_CURRENCY || ''), date: b.due_date ? FB.util.fmtDate(b.due_date) : '\u2014' })) + '</div>' + differenceHtml(b);
  }).join('');
}

// What approving would warn about. For a bill that is what posting it says
// (OCR number, payment details…), so it is looked up first.
function approvalWarnings(row) {
  if (row.kind !== 'bill') return Promise.resolve(txnWarnings(row));
  return postAction('bill.draft.preview', { billId: row.bill_id }).then(function (res) {
    var d = (res && res.data) || {};
    return txnWarnings(Object.assign({}, row, { warnings: Array.isArray(d.warnings) ? d.warnings : row.warnings }));
  }).catch(function () { return txnWarnings(row); });
}
function reviewTxn(row, verdict) {
  if (verdict !== 'approve') { reviewTxnDialog(row, verdict, []); return; }
  approvalWarnings(row).then(function (w) { reviewTxnDialog(row, verdict, w); });
}
function reviewTxnDialog(row, verdict, warnings) {
  var approve = verdict === 'approve';
  if (approve && row.settlement && row.settlement.blocked) {
    FB.status.show(row.settlement.blockedReason || fbT('Missing FX setup — cannot approve this proposal.'), true);
    return;
  }
  var isBill = row.kind === 'bill';
  var action = isBill ? (approve ? 'bill.draft.post' : 'bill.draft.reject') : (approve ? 'journal.approve' : 'journal.reject');
  var idemKey = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('rev-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  var inFlight = false;
  FB.modal.open({
    title: isBill ? (approve ? fbT('Approve bill') : fbT('Reject bill')) : (approve ? fbT('Approve journal entry') : fbT('Reject journal entry')),
    body: '<div style="font-size:0.8125rem;color:var(--text);line-height:1.7">'
      + '<div><b>' + esc(fbT('Date')) + ':</b> ' + FB.util.fmtDate(row.date) + '</div>'
      + (row.kind === 'journal' && row.lineCount ? '<div><b>' + esc(fbT('Lines')) + ':</b> ' + row.lineCount + ' &nbsp; <b>' + esc(fbT('Total debit')) + ':</b> ' + FB.util.fmtAmt(row.totalDebit) + (row.currency ? ' ' + esc(row.currency) : '') + '</div>' : '')
      + (row.counterparty ? '<div><b>' + esc(fbT('Counterparty')) + ':</b> ' + esc(row.counterparty) + '</div>' : '')
      + billsHtml(row)
      + (row.amount ? '<div><b>' + esc(fbT('Amount')) + ':</b> ' + FB.util.fmtAmt(row.amount) + (row.currency ? ' ' + esc(row.currency) : '') + '</div>' : '')
      + (row.reference ? '<div><b>' + esc(fbT('Reference')) + ':</b> ' + esc(row.reference) + '</div>' : '')
      + (row.description ? '<div><b>' + esc(fbT('Description')) + ':</b> ' + esc(row.description) + '</div>' : '')
      + (approve && !isBill ? journalPicker(row.journal_id || miscJournalId()) : '')
      + '<div style="margin-top:6px;color:var(--text-muted);font-size:0.75rem">' + esc(fbT('Proposed by {who}', { who: row.created_by || '?' }))
      + (row.request_id ? ' · req ' + esc(row.request_id) : '') + '</div>'
      + FB.modal.warnings(warnings)
      + '</div>',
    noteInput: (isBill && approve) ? undefined : {
      required: !approve,
      label: approve ? fbT('Note (optional)') : fbT('Note (required — the proposer reads this via event.list)'),
      placeholder: approve ? fbT('Optional review note') : fbT('Why is this rejected?')
    },
    buttons: [
      { label: approve ? fbT('Approve') : fbT('Reject'), primary: approve, danger: !approve,
        requiresConfirm: true, key: 'Enter', hint: approve ? 'approve' : 'reject',
        onClick: function (mapi) {
          if (inFlight) return; inFlight = true;
          var body = {};
          body[isBill ? 'billId' : 'proposalId'] = isBill ? row.bill_id : row.proposal_id;
          if (!(isBill && approve)) {
            var note = mapi.confirmValue();
            body.note = (note && note.trim()) || undefined;
          }
          if (approve && !isBill) body.journalId = pickedJournal();
          postAction(action, body, idemKey)
            .then(function (res) {
              if (!res || res.ok === false || res.error) {
                inFlight = false;
                mapi.error((res && res.error) || fbT('Request failed')); return;
              }
              var d = res.data || {};
              mapi.close();
              FB.status.show(approve
                ? (d.reference ? fbT('Approved — posted {ref}', { ref: d.reference }) : fbT('Approved'))
                : fbT('Rejected'), false);
              window.dispatchEvent(new Event('fb:queue-changed'));
              txnList.load();
            })
            .catch(function (e) { inFlight = false; mapi.error(e.message); });
        } },
      { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
    ],
    onCancel: function () {}
  });
}

// Conditional Currency column (docs/UI.md — a conditional column is shown
// only when at least one visible row actually needs it): collapses via
// .single-ccy when every currently-loaded transaction shares one currency.
// Mirrors payables-bills.js's _refreshCcyVisibility/_applyCcyColVisibility
// exactly (this table has no INSERT/edit mode to guard against, unlike
// Bills, so that half of Payables' guard is dropped) — same standard,
// no colgroup/table-layout:fixed needed here since this table uses auto
// layout: hiding the th/td pair by data-field doesn't slide any other
// column's track, so plain display:none is enough (see the CSS rule).
var _txnSingleCcy = false;
function _applyTxnCcyVisibility() {
  var tbl = document.querySelector('#tab-transactions table.jrnl-table');
  if (!tbl) return;
  // Checks the Currency column's OWN filter state (.fb-col-filtered, set by
  // fb-list.js's syncHeaderState), not txnList.anyFilterActive() — this
  // list carries a permanent default status:proposed filter (hides
  // rejected items), so "any filter active" is always true here and would
  // permanently defeat the collapse. The guard's actual point — never hide
  // the only way to see/clear a filter ON THIS COLUMN — only cares about a
  // currency filter specifically.
  var ccyTh = tbl.querySelector('th[data-field="currency"]');
  var ccyFiltering = !!(ccyTh && ccyTh.classList.contains('fb-col-filtered'));
  tbl.classList.toggle('single-ccy', _txnSingleCcy && !ccyFiltering);
}
function _refreshTxnCcyVisibility(saved) {
  var rows = saved || [];
  var ccys = {};
  rows.forEach(function (r) { ccys[(r.currency || BASE_CURRENCY || '').toUpperCase()] = 1; });
  _txnSingleCcy = rows.length > 0 && Object.keys(ccys).length === 1;
  _applyTxnCcyVisibility();
}

var _txnLoads = 0; // the first load is the page's own; later ones (after an approval) refresh Getting started
var txnList = FB.list.create({
  keysId: 'inbox-transactions',
  empty: esc(fbT('No proposals waiting.')) + ' <a href="#" data-act="gs-upload">' + esc(fbT('Upload a bank statement or bill')) + '</a> ' + esc(fbT('(+ → Upload document, or press n) and the suggested bookings appear here.')),
  tbody: 'txn-tbody',
  companyId: function () { return COMPANY; },
  tree: true,
  // Enter opens (Space folds — Enter never folds, 2026-11-30): a bill
  // proposal opens its draft bill; a rejected journal entry opens the
  // correction editor (same as c); a proposed journal entry opens its source
  // documents (same modal as the doc badge) — it has no page of its own, so
  // with no attachment Enter does nothing there and Space shows its lines.
  canOpen: function (row) {
    if (row.kind === 'bill') return !!row.bill_id;
    return row.kind === 'journal' && (row.status === 'rejected' || row.attachment_count > 0);
  },
  openRow: function (row) {
    if (row.kind === 'bill') { fbNavigate('/' + COMPANY + '/bill/' + encodeURIComponent(row.bill_id)); return; }
    if (row.status !== 'rejected') { showSourceDocs('journal_proposal', row.proposal_id); return; }
    window.location.href = '/' + COMPANY + '/journal/voucher?correct=' + encodeURIComponent(row.proposal_id);
  },
  canAdd: false,
  editable: function () { return false; },
  active: function () { var p = document.getElementById('tab-transactions'); return !!(p && p.classList.contains('active')); },
  columns: [
    { field: 'date', sortable: true, filterType: 'date', label: 'Date',
      // sourceGlyph is silent for the routine case (agent pipeline) and
      // only shows an icon for the exception (a human drafted this via AI
      // chat) — same "quiet unless it's the case worth flagging" idea as
      // the agent-status pill, rather than a column/row that reads the
      // same value on every proposal and carries no information most of
      // the time (docs/UI.md's persistent-status-indicator principle).
      display: function (v, r) { return '<span style="white-space:nowrap" title="' + esc(String(v || '').slice(0, 10)) + '">' + TXN_GLYPH[r.is_credit ? 'credit' : r.kind] + sourceGlyph(r) + FB.util.fmtDateShort(v) + '</span>'; } },
    { field: 'counterparty', sortable: true, filterType: 'text', label: 'Counterparty',
      display: function (v, r) {
        var html = v ? esc(v) : '<span class="pe-ro">—</span>';
        return r.reference ? '<span title="' + esc(fbT('Ref: {ref}', { ref: r.reference })) + '">' + html + '</span>' : html;
      } },
    { field: 'description', sortable: true, filterType: 'text', label: 'Description',
      // The journal the voucher will be numbered in (changeable at approval).
      display: function (v, r) {
        var j = r.kind === 'journal' ? journalCode(r.journal_id) : '';
        return (j ? '<span class="fb-tag" title="' + esc(fbT('Journal (change it when approving)')) + '" style="margin-right:6px">' + esc(j) + '</span>' : '')
          + (v ? esc(v) : '<span class="pe-ro">—</span>')
          + (r.bills || []).map(function (b) { return ' <span class="txn-tag" title="' + esc(b.partner_name || '') + '">' + esc(paysText(b)) + '</span>'; }).join('');
      } },
    { field: 'amount', sortable: true, align: 'right', filterType: 'amount', label: 'Amount',
      display: function (v, r) { return fmtAmt(r.amount); } },
    // Dedicated, sortable/filterable Currency column — the Payables
    // standard (2026-09-11), replacing the inline amount-cell suffix this
    // used to be. Collapses via .single-ccy when every visible row shares
    // one currency (_refreshTxnCcyVisibility below), same "conditional
    // column" principle as before, just implemented as a real column
    // instead of folding the value into Amount's own text.
    { field: 'currency', sortable: true, filterType: 'list', label: 'CCY', hint: 'currency',
      display: function (v) { return '<span class="pe-ro">' + esc(v || BASE_CURRENCY) + '</span>'; } },
    { field: 'status', sortable: true, filterType: 'list', label: 'Status',
      display: function (v, r) { return statusBadge(r); } },
    // filterType: null — opts out of fb-list.js's own default (every column
    // gets a 'text' filter unless it's type:'checkbox' or opts out
    // explicitly). _doc isn't a real field on the row (underlagBadge
    // computes it from attachment_count/warnings), so the auto-added
    // filter button would search a value that's always undefined — a
    // dead control, not a working one. Same reasoning applies to
    // Partners' _source column below.
    { field: '_doc', label: '', filterType: null, display: function (v, r) { return underlagBadge(r); } },
  ],
  list: { fetch: fetchTxnRows, map: function (row) { return row; } },
  onLoaded: function (saved) { _refreshTxnCcyVisibility(saved); if (_txnLoads++) gsRefresh(); },
  onChrome: function () { _applyTxnCcyVisibility(); },
  children: function (row) {
    // Matches the mockup exactly (lineRowsHtml): unfold is JUST the line
    // items, no meta row. "Proposed by"/"Rejected by" used to be a separate
    // child row here — created_by is now the parent row's source glyph
    // (silent for the routine agent case), and reviewed_by/review_note
    // are on the Status badge's own tooltip (statusBadge above) — neither
    // needs its own row, and request_id (an idempotency/debug id, not
    // reviewer-facing information) is simply dropped, same as the mockup.
    // Warnings get one muted row under the lines (they used to exist only
    // as the ⚠ badge's tooltip).
    var kids, w;
    if (row.kind === 'bill') {
      var pv = _billPreview[row.bill_id];
      if (pv === undefined || pv === '__pending') {
        fetchBillPreview(row.bill_id);
        return [{ _key: row._key + ':loading', _childOf: row._key, _note: fbT('Loading the lines this bill will post…') }];
      }
      if (pv.error) return [{ _key: row._key + ':warn', _childOf: row._key, _warn: [fbT('Cannot be posted as it stands: {reason}', { reason: pv.error })] }];
      kids = pv.lines.map(function (l, i) { return lineChild(row, l, i); });
      // Preview warnings replace the row's own (same stated-VAT rule, plus
      // anything else posting would warn about).
      w = txnWarnings(Object.assign({}, row, { warnings: pv.warnings }));
      if (w.length) kids.push({ _key: row._key + ':warn', _childOf: row._key, _warn: w });
      return kids;
    }
    kids = (row._lines || []).map(function (l, i) { return lineChild(row, l, i); });
    w = txnWarnings(row);
    if (w.length) kids.push({ _key: row._key + ':warn', _childOf: row._key, _warn: w });
    return kids;
  },
  childRowHtml: function (parent, child) {
    // Mechanical signed convention (2026-09-10, deliberately deviating from
    // the mockup's separate Debit/Credit cells, matching the standard for a
    // multi-account journal-entry line list — same as SAP's own FI amount
    // sign derived from its S/H debit-credit indicator): debit is positive,
    // credit is negative, regardless of account type. This only holds
    // scoped to one full entry's lines together; it would be wrong for a
    // single account's own running ledger, where "positive" instead means
    // "moved in that account's normal-balance direction."
    if (child._note) return '<td></td><td colspan="6" class="jrnl-meta">' + esc(child._note) + '</td><td></td>';
    if (child._warn) {
      return '<td></td><td colspan="6" class="jrnl-meta txn-warn">' + child._warn.map(function (t) { return '\u26A0 ' + esc(t); }).join('<br>') + '</td><td></td>';
    }
    var signed = Number(child.debit || 0) - Number(child.credit || 0);
    var name = ACCT_NAMES[child.account_code];
    var tags = (child.vat_code ? ' <span class="txn-tag" title="' + esc(fbT('VAT line')) + '">' + esc(child.vat_code) + '</span>' : '')
      + (child.wht_code ? ' <span class="txn-tag" title="' + esc(fbT('Withholding tax line')) + '">' + esc(child.wht_code) + '</span>' : '')
      + (CENTERS_ON && child.cost_center ? ' <span class="txn-tag" title="' + esc(fbT('Cost center')) + '">' + esc(child.cost_center) + '</span>' : '')
      + (CENTERS_ON && child.profit_center ? ' <span class="txn-tag" title="' + esc(fbT('Profit center')) + '">' + esc(child.profit_center) + '</span>' : '');
    return '<td></td>'
      + '<td>' + esc(child.account_code) + (name ? ' <span class="txn-acct-name">' + esc(name) + '</span>' : '') + '</td>'
      + '<td>' + esc(child.description) + tags + '</td>'
      + '<td class="amt">' + fmtAmt(signed) + '</td>'
      // colspan 3 covers Currency+Status+source-doc (was 2, covering just
      // Status+source-doc, before the Currency column was added here).
      + '<td colspan="3"></td><td></td>';
  },
  rowVerbs: [
    { key: 'y', label: 'approve',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-ok" title="' + esc(fbT('Approve')) + '" aria-label="' + esc(fbT('Approve')) + '" data-act="verb:y">&#10003;</a>'; },
      run: function (api, row) { reviewTxn(row, 'approve'); } },
    { key: 'x', label: 'reject',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-cancel" title="' + esc(fbT('Reject')) + '" aria-label="' + esc(fbT('Reject')) + '" data-act="verb:x">&#10005;</a>'; },
      run: function (api, row) { reviewTxn(row, 'reject'); } },
    // Correct & Resubmit — journal rows only (a rejected bill's fix is just
    // editing it again via payables-bills.js; there is no bill-voucher
    // equivalent of journal-voucher.js's ?correct= mode).
    { key: 'c', label: 'correct & resubmit',
      when: function (row) { return row.kind === 'journal' && row.status === 'rejected'; },
      affordance: function () { return '<a class="chip" title="' + esc(fbT('Correct & Resubmit')) + '" aria-label="' + esc(fbT('Correct & Resubmit')) + '" data-act="verb:c">&#9998;</a>'; },
      run: function (api, row) { window.location.href = '/' + COMPANY + '/journal/voucher?correct=' + encodeURIComponent(row.proposal_id); } },
    { key: '~', label: 'toggle full/partial settlement',
      when: function (row) { return row.status === 'proposed' && !!row.settlement; },
      affordance: function (row) {
        var mode = row.settlement && row.settlement.mode === 'partial' ? fbT('Partial') : fbT('Full');
        var cls = row.settlement && row.settlement.blocked ? 'chip chip-cancel' : 'chip';
        return '<a class="' + cls + '" title="' + esc(fbT('Toggle full/partial settlement')) + '" data-act="verb:~">' + esc(mode) + '</a>';
      },
      run: function (api, row) {
        postAction('bank.match.toggleSettlement', { proposalId: row.proposal_id, billId: row.settlement.billId })
          .then(function (res) {
            if (!res || res.ok === false || res.error) {
              FB.status.show((res && res.error) || fbT('Toggle failed'), true);
              return;
            }
            FB.status.show(res.data && res.data.mode === 'partial' ? fbT('Settlement set to partial.') : fbT('Settlement set to full.'), false);
            txnList.load();
          })
          .catch(function (e) { FB.status.show(fbT('Toggle failed: {reason}', { reason: e && e.message || e }), true); });
      } }
  ],
  // Multi-select (FB.list cfg.select): checkbox / v / V / Shift-click; with a
  // selection, y / x approve or reject all of it after one confirmation.
  select: {
    can: function (r) { return r.status === 'proposed'; },
    verbs: [
      { key: 'y', label: 'Approve', run: function (rows) { bulkReviewTxn(rows, 'approve'); } },
      { key: 'x', label: 'Reject', run: function (rows) { bulkReviewTxn(rows, 'reject'); } },
    ],
  },
  hint: 'Journal entries and bills the agent proposes. Approving posts them. v selects a row, V all, Shift-click a range; y / x then approve or reject the selection. Rejected entries are hidden; the Status filter (≡) shows them.'
});

// ── Bulk approve / reject (selection, 2026-12-08; shared FB.list select
// and FB.list.bulk since 2026-12-10) ─────────────────────────────────────
// Approving a statement's twelve suggestions one by one was tedious. One
// confirmation for the selection; each is then posted (or rejected) in turn —
// in date order, so the vouchers are numbered chronologically — with one
// journal choice for all journal suggestions.
function bulkReviewTxn(rows, verdict) {
  var approve = verdict === 'approve';
  var blocked = approve ? rows.filter(function (r) { return r.settlement && r.settlement.blocked; }) : [];
  rows = rows.filter(function (r) { return blocked.indexOf(r) === -1; });
  if (!rows.length) { FB.status.show(blocked.length ? fbT('The selected suggestions are blocked (missing FX setup).') : fbT('Nothing selected.'), true); return; }
  rows.sort(function (a, b) { return String(a.date || '').localeCompare(String(b.date || '')) || String(a._key).localeCompare(String(b._key)); });
  var jrows = rows.filter(function (r) { return r.kind === 'journal'; });
  var jids = jrows.map(function (r) { return r.journal_id || miscJournalId(); }).filter(function (v, i, a) { return a.indexOf(v) === i; });
  // A missing document is marked on the rows already; the rest is named here.
  var noDoc = fbT('No source document attached (own verification is allowed, BFL 5 kap)');
  Promise.all(rows.map(function (r) { return approve ? approvalWarnings(r) : []; })).then(function (all) {
  var notes = [];
  all.forEach(function (w, i) {
    w = w.filter(function (x) { return x !== noDoc; });
    if (w.length) notes.push((rows[i].reference || rows[i].counterparty || rows[i].description || '') + ': ' + w.join(' '));
  });
  FB.list.bulk({
    rows: rows, verb: approve ? 'Approve' : 'Reject', past: approve ? 'Approved' : 'Rejected', noun: 'suggestion', danger: !approve,
    // plain text (the dialog and status line escape it) — FB.util.fmtAmt, not
    // the page's fmtAmt, which returns an HTML span
    itemText: function (r) { return FB.util.fmtDate(r.date) + ' \u00b7 ' + (r.description || r.counterparty || r.reference || '')
      + ((r.bills || []).length ? ' \u00b7 ' + r.counterparty + ' ' + r.bills.map(billLabel).join(', ') : '') + (r.amount != null && r.amount !== '' ? ' \u00b7 ' + FB.util.fmtAmt(Number(r.amount)) : ''); },
    note: { required: !approve, label: approve ? fbT('Note (optional, on every one)') : fbT('Note (required, on every one)'), placeholder: approve ? fbT('Optional review note') : fbT('Why are these rejected?') },
    extraHtml: FB.modal.warnings(notes) + (blocked.length ? '<div style="margin-top:6px;color:var(--warning)">' + blocked.length + ' blocked suggestion(s) left out (missing FX setup).</div>' : '')
      + (approve && jrows.length ? journalPicker(jids.length === 1 ? jids[0] : '', jids.length > 1 ? fbT('Each suggestion’s own journal') : '') : ''),
    collect: function () { return { journalId: approve ? pickedJournal() : undefined }; },
    run: function (r, ctx) {
      var isBill = r.kind === 'bill';
      var action = isBill ? (approve ? 'bill.draft.post' : 'bill.draft.reject') : (approve ? 'journal.approve' : 'journal.reject');
      var body = {};
      body[isBill ? 'billId' : 'proposalId'] = isBill ? r.bill_id : r.proposal_id;
      if (!(isBill && approve)) body.note = ctx.note;
      if (approve && !isBill && ctx.extra.journalId) body.journalId = ctx.extra.journalId;
      var key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('bulk-' + Date.now() + '-' + Math.random().toString(36).slice(2));
      return postAction(action, body, key);
    },
    done: function () { window.dispatchEvent(new Event('fb:queue-changed')); txnList.load(); }
  });
  });
}
// Default view: hide rejected rows (the "graveyard" doctrine journal
// proposals already had) — same mechanism accounting.js uses to deep-link
// a pre-filtered column (applyFilterExpr's field:value qualifier grammar).
txnList.load();
txnList.applyFilterExpr('status:proposed');

// ── Partners tab — flat, single-row inline decision (2026-09-09 follow-up) ──
// Every field editable directly on the row, no unfold: Vendor/Customer/
// accounts/tax code are plain inputs (outside FB.list's own dirty-tracking,
// same idiom payables-bills.js's FB.dropdown-wired cells use), read live at
// Approve time — matches the finalized mockup. The Duplicate column is
// actionable when the fuzzy hit is against an EXISTING partner
// (duplicateBadge below, partner.proposal.alias backend action, both added
// 2026-09-09) — a hit against another pending proposal stays an
// informational badge, since neither side is a real partner yet to alias to.
function mapPartnerItem(it) {
  return {
    _key: 'partner:' + it.payload_ref, _kind: 'partner',
    proposal_id: it.payload_ref,
    type: it.type,
    name: it.counterparty || it.reference || '',
    status: it.status,
    created_by: it.created_by || '',
    duplicate_warning: it.duplicate_warning || null,
    is_vendor: it.is_vendor !== false,
    is_customer: it.is_customer === true,
    default_expense_account: it.default_expense_account || '',
    default_ap_account: it.default_ap_account || '',
    suggested_vat_code: it.suggested_vat_code || '',
    source_proposal_id: it.source_proposal_id || null,
    source_bill_id: it.source_bill_id || null,
  };
}
function fetchPartnerRows() {
  return postAction('inbox.list', { status: 'partners', limit: 100 }).then(function (res) {
    var items = (res && res.data && Array.isArray(res.data.items)) ? res.data.items : [];
    updateTabCount('partners', items.length);
    return items.map(mapPartnerItem);
  });
}

// Account/tax-code source lists (fetched once) and the FB.dropdown wiring
// for the Exp/AP/Tax inputs — same endpoints and code-only-value convention
// payables-bills.js's own FB.dropdown cells already use (its dropdowns
// leave input.value as the bare code; the name rides as this row's
// tooltip instead, closing the "which account IS 7010" gap that prompted
// this rebuild in the first place).
var partnerAccountsList = [], partnerVatCodes = [];
function loadPartnerAccounts() {
  if (partnerAccountsList.length) return Promise.resolve();
  return fetch('/api/' + COMPANY + '/accounts').then(function (r) { return r.json(); })
    .then(function (rows) { partnerAccountsList = Array.isArray(rows) ? rows : []; wirePartnerInputs(); })
    .catch(function () {});
}
function loadPartnerVatCodes() {
  if (!VAT_ON || partnerVatCodes.length) return Promise.resolve();
  return fetch('/api/' + COMPANY + '/vat-codes').then(function (r) { return r.json(); })
    .then(function (rows) { partnerVatCodes = Array.isArray(rows) ? rows.filter(function (v) { return v.is_active !== false; }) : []; wirePartnerInputs(); })
    .catch(function () {});
}
loadPartnerAccounts();
loadPartnerVatCodes();

function codeTooltip(code, list, codeKey, nameKey) {
  if (!code) return '';
  var m = list.filter(function (a) { return a[codeKey] === code; })[0];
  return m ? code + ' — ' + (m[nameKey] || '') : code;
}
function wireCodeInput(input, list, codeKey, nameKey) {
  if (input._wired || !list.length) return;   // the lists load after the page
  input._wired = true;
  input.title = codeTooltip(input.value.trim(), list, codeKey, nameKey);
  if (!window.FB || !FB.dropdown) return;
  FB.dropdown.attach(input, {
    minWidth: 240,
    source: function (q) {
      q = (q || '').trim().toLowerCase();
      return list.filter(function (a) {
        if (!q) return true;
        return (a[codeKey] || '').toLowerCase().indexOf(q) >= 0 || (a[nameKey] || '').toLowerCase().indexOf(q) >= 0;
      }).map(function (a) { return { primary: a[codeKey], secondary: a[nameKey] || '', data: a }; });
    },
    onPick: function (item, inp) {
      inp.value = item.data[codeKey];
      inp.title = item.data[codeKey] + ' — ' + (item.data[nameKey] || '');
      rememberPartnerEdit(inp);
    }
  });
  input.addEventListener('blur', function () { input.title = codeTooltip(input.value.trim(), list, codeKey, nameKey); });
}
// What the reviewer changed, by row: the list redraws its cells (sorting,
// filtering), and a change kept only in the box was lost (2026-12-25).
var PF_FIELDS = { 'pf-vendor': 'is_vendor', 'pf-customer': 'is_customer', 'pf-exp': 'default_expense_account', 'pf-ap': 'default_ap_account', 'pf-vat': 'suggested_vat_code' };
var partnerEdits = {};
function partnerValue(row, field) {
  var e = partnerEdits[row._key];
  return e && field in e ? e[field] : row[field];
}
function rememberPartnerEdit(el) {
  var tr = el.closest('tr[data-key]');
  if (!tr) return;
  Object.keys(PF_FIELDS).forEach(function (c) {
    if (el.classList.contains(c)) (partnerEdits[tr.dataset.key] = partnerEdits[tr.dataset.key] || {})[PF_FIELDS[c]] = el.type === 'checkbox' ? el.checked : el.value;
  });
}
['input', 'change'].forEach(function (ev) {
  document.getElementById('partners-tbody').addEventListener(ev, function (e) { rememberPartnerEdit(e.target); });
});
new MutationObserver(function () { wirePartnerInputs(); }).observe(document.getElementById('partners-tbody'), { childList: true, subtree: true });
function wirePartnerInputs() {
  document.querySelectorAll('#partners-tbody .pf-exp, #partners-tbody .pf-ap').forEach(function (el) {
    wireCodeInput(el, partnerAccountsList, 'account_code', 'account_name');
  });
  if (VAT_ON) {
    document.querySelectorAll('#partners-tbody .pf-vat').forEach(function (el) {
      wireCodeInput(el, partnerVatCodes, 'vat_code', 'description');
    });
  }
}

function partnerSourceHtml(row) {
  if (row.source_bill_id) return '<a class="source-link" href="/' + COMPANY + '/bill/' + encodeURIComponent(row.source_bill_id) + '">bill ↗</a>';
  if (row.source_proposal_id) return '<span class="pe-ro" title="' + esc(fbT('Journal proposal {id} — no detail page yet', { id: row.source_proposal_id })) + '">' + esc(fbT('journal proposal')) + '</span>';
  return '<span class="pe-ro">—</span>';
}

// What is approved (single or bulk): the row as proposed, with the
// reviewer's own changes.
function partnerReviewBody(row, approve) {
  var body = { proposalId: row.proposal_id };
  if (approve) {
    var code = function (f) { return String(partnerValue(row, f) || '').trim() || null; };
    body.isVendor = !!partnerValue(row, 'is_vendor');
    body.isCustomer = !!partnerValue(row, 'is_customer');
    body.defaultExpenseAccount = code('default_expense_account');
    body.defaultApAccount = code('default_ap_account');
    if (VAT_ON) body.suggestedVatCode = code('suggested_vat_code');
  }
  return body;
}
function idem() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('bulk-' + Date.now() + '-' + Math.random().toString(36).slice(2)); }
// One bulk verb for the Inbox's simple queues (2026-12-10).
function inboxBulk(rows, o) {
  FB.list.bulk({ rows: rows, verb: o.verb, past: o.past, noun: o.noun, danger: !!o.danger, itemText: o.itemText,
    run: o.run, done: function () { window.dispatchEvent(new Event('fb:queue-changed')); o.list.load(); } });
}

function reviewPartner(row, verdict) {
  var approve = verdict === 'approve';
  var idemKey = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('rev-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  var inFlight = false;
  var tr = document.querySelector('#partners-tbody tr[data-key="' + row._key + '"]');
  FB.modal.open({
    title: approve ? fbT('Approve partner proposal') : fbT('Reject partner proposal'),
    body: '<div style="font-size:0.8125rem;color:var(--text);line-height:1.7">'
      + '<div><b>' + esc(row.name) + '</b></div>'
      + '<div style="margin-top:6px;color:var(--text-muted);font-size:0.75rem">' + esc(fbT('Proposed by {who}', { who: row.created_by || '?' })) + '</div>'
      + '</div>',
    buttons: [
      { label: approve ? fbT('Approve') : fbT('Reject'), primary: approve, danger: !approve,
        requiresConfirm: true, key: 'Enter', hint: approve ? 'approve' : 'reject',
        onClick: function (mapi) {
          if (inFlight) return; inFlight = true;
          var body = partnerReviewBody(row, approve);
          postAction('partner.proposal.' + verdict, body, idemKey)
            .then(function (res) {
              if (!res || res.ok === false || res.error) {
                inFlight = false;
                mapi.error((res && res.error) || fbT('Request failed')); return;
              }
              mapi.close();
              FB.status.show(approve ? fbT('Approved — added to partners') : fbT('Proposal rejected'), false);
              window.dispatchEvent(new Event('fb:queue-changed'));
              partnersList.load();
            })
            .catch(function (e) { inFlight = false; mapi.error(e.message); });
        } },
      { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
    ],
    onCancel: function () {}
  });
}
var partnersList = FB.list.create({
  keysId: 'inbox-partners',
  empty: esc(fbT('No new partners to review. They appear here when a statement or bill names someone who isn’t in Partners yet.')),
  tbody: 'partners-tbody',
  companyId: function () { return COMPANY; },
  tree: false,
  canAdd: false,
  editable: function () { return false; },
  active: function () { var p = document.getElementById('tab-partners'); return !!(p && p.classList.contains('active')); },
  columns: (function () {
    var cols = [
      { field: 'name', sortable: true, filterType: 'text', label: 'Name', display: function (v) { return '🤝 <b>' + esc(v) + '</b>'; } },
      { field: 'is_vendor', align: 'center', sortable: true, filterType: 'list', label: 'Vendor',
        display: function (v, r) { return '<input type="checkbox" class="pf-vendor"' + (partnerValue(r, 'is_vendor') ? ' checked' : '') + '>'; } },
      { field: 'is_customer', align: 'center', sortable: true, filterType: 'list', label: 'Customer',
        display: function (v, r) { return '<input type="checkbox" class="pf-customer"' + (partnerValue(r, 'is_customer') ? ' checked' : '') + '>'; } },
      { field: 'default_expense_account', sortable: true, filterType: 'text', label: 'Exp account', hint: 'account',
        display: function (v, r) { return '<input type="text" class="pf-exp" value="' + esc(partnerValue(r, 'default_expense_account')) + '">'; } },
      { field: 'default_ap_account', sortable: true, filterType: 'text', label: 'AP account', hint: 'account',
        display: function (v, r) { return '<input type="text" class="pf-ap" value="' + esc(partnerValue(r, 'default_ap_account')) + '">'; } },
    ];
    if (VAT_ON) {
      cols.push({ field: 'suggested_vat_code', sortable: true, filterType: 'text', label: 'Tax code', hint: 'vat',
        display: function (v, r) { return '<input type="text" class="pf-vat" value="' + esc(partnerValue(r, 'suggested_vat_code')) + '">'; } });
    }
    cols.push({ field: '_source', label: 'Source', filterType: null, display: function (v, r) { return partnerSourceHtml(r); } });
    cols.push({ field: 'duplicate_warning', sortable: true, filterType: 'text', label: 'Duplicate', display: function (v, r) { return duplicateBadge(r) || '<span class="pe-ro">—</span>'; } });
    return cols;
  })(),
  list: { fetch: fetchPartnerRows, map: function (row) { return row; } },
  rowVerbs: [
    { key: 'y', label: 'approve',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-ok" title="' + esc(fbT('Approve')) + '" aria-label="' + esc(fbT('Approve')) + '" data-act="verb:y">&#10003;</a>'; },
      run: function (api, row) { reviewPartner(row, 'approve'); } },
    { key: 'x', label: 'reject',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-cancel" title="' + esc(fbT('Reject')) + '" aria-label="' + esc(fbT('Reject')) + '" data-act="verb:x">&#10005;</a>'; },
      run: function (api, row) { reviewPartner(row, 'reject'); } },
  ],
  onLoaded: function () {
    wirePartnerInputs();
  },
  select: {
    can: function (r) { return r.status === 'proposed'; },
    verbs: [
      { key: 'y', label: 'Approve', run: function (rows) { inboxBulk(rows, { verb: 'Approve', past: 'Approved', noun: 'partner', list: partnersList,
          itemText: function (r) { return r.name || ''; },
          run: function (r) { return postAction('partner.proposal.approve', partnerReviewBody(r, true), idem()); } }); } },
      { key: 'x', label: 'Reject', run: function (rows) { inboxBulk(rows, { verb: 'Reject', past: 'Rejected', noun: 'partner', danger: true, list: partnersList,
          itemText: function (r) { return r.name || ''; },
          run: function (r) { return postAction('partner.proposal.reject', partnerReviewBody(r, false), idem()); } }); } },
    ],
  },
  hint: 'Vendors and customers the agent proposes. You can edit any field before approving; approving creates the partner. v selects a row, V all, Shift-click a range; y / x then approve or reject the selection.'
});

// ── New Rule tab (mapping_suggestion) — real columns (2026-09-09) ────────
// The mockup never actually designed this tab's columns (it was always the
// empty-state placeholder there), so there was no mockup to port to — these
// are the fields mapping_suggestions actually has (description_pattern,
// suggested_account, suggested_vat_code, source_proposal_id), previously
// fetched server-side but silently dropped before reaching the item (same
// class of gap as queryInputRejections' rejected_lines, fixed in inbox.js
// alongside this).
function mapSuggestionItem(it) {
  return {
    _key: 'sugg:' + it.payload_ref, _kind: 'suggestion',
    suggestion_id: it.payload_ref,
    date: it.date,
    pattern: it.description || it.reference || '',
    // which account's statements the rule will apply to (#326); empty = all
    bank_account: it.bank_account || '',
    suggested_account: it.suggested_account || '',
    suggested_vat_code: it.suggested_vat_code || '',
    source_proposal_id: it.source_proposal_id || null,
    status: it.status,
    created_by: it.created_by || '',
  };
}
function fetchSuggestionRows() {
  return postAction('inbox.list', { status: 'suggestions', limit: 100 }).then(function (res) {
    var items = (res && res.data && Array.isArray(res.data.items)) ? res.data.items : [];
    updateTabCount('newrule', items.length);
    return items.map(mapSuggestionItem);
  });
}
function reviewSuggestion(row, verdict) {
  var approve = verdict === 'approve';
  var idemKey = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('rev-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  var inFlight = false;
  FB.modal.open({
    title: approve ? fbT('Approve rule suggestion') : fbT('Reject rule suggestion'),
    body: '<div style="font-size:0.8125rem;color:var(--text);line-height:1.7">'
      + '<div>' + esc(row.pattern) + ' → ' + esc(row.suggested_account) + '</div>'
      + '<div style="margin-top:6px;color:var(--text-muted);font-size:0.75rem">' + esc(fbT('Suggested by {who}', { who: row.created_by || '?' })) + '</div>'
      + '</div>',
    buttons: [
      { label: approve ? fbT('Approve') : fbT('Reject'), primary: approve, danger: !approve,
        requiresConfirm: true, key: 'Enter', hint: approve ? 'approve' : 'reject',
        onClick: function (mapi) {
          if (inFlight) return; inFlight = true;
          postAction('mapping.suggestion.' + verdict, { suggestionId: row.suggestion_id }, idemKey)
            .then(function (res) {
              if (!res || res.ok === false || res.error) {
                inFlight = false;
                mapi.error((res && res.error) || fbT('Request failed')); return;
              }
              mapi.close();
              FB.status.show(approve ? fbT('Rule approved.') : fbT('Suggestion rejected.'), false);
              window.dispatchEvent(new Event('fb:queue-changed'));
              newRuleList.load();
            })
            .catch(function (e) { inFlight = false; mapi.error(e.message); });
        } },
      { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
    ],
    onCancel: function () {}
  });
}
var newRuleList = FB.list.create({
  keysId: 'inbox-newrule',
  empty: esc(fbT('No rule suggestions. They appear here as you approve similar bookings, and when starter rules are offered for an account.')),
  tbody: 'newrule-tbody',
  companyId: function () { return COMPANY; },
  tree: false,
  canAdd: false,
  editable: function () { return false; },
  active: function () { var p = document.getElementById('tab-newrule'); return !!(p && p.classList.contains('active')); },
  columns: (function () {
    var cols = [
      { field: 'date', sortable: true, filterType: 'date', label: 'Date', display: function (v) { return '<span title="' + esc(String(v || '').slice(0, 10)) + '">' + FB.util.fmtDateShort(v) + '</span>'; } },
      { field: 'bank_account', sortable: true, filterType: 'list', label: 'Applies to', hint: 'account',
        display: function (v) { return v ? esc(v) : '<span class="pe-ro">' + esc(fbT('All accounts')) + '</span>'; } },
      { field: 'pattern', sortable: true, filterType: 'text', label: 'Pattern', display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
      { field: 'suggested_account', sortable: true, filterType: 'text', label: 'Suggested account', hint: 'account', display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
    ];
    if (VAT_ON) {
      cols.push({ field: 'suggested_vat_code', sortable: true, filterType: 'text', label: 'Tax code', hint: 'vat', display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } });
    }
    cols.push({ field: 'created_by', sortable: true, filterType: 'text', label: 'Source', display: function (v, r) {
      var by = esc(v ? fbT('Suggested by {who}', { who: v }) : fbT('Suggested by the agent'));
      return r.source_proposal_id ? by + ' <span class="pe-ro" title="' + esc(fbT('Journal proposal {id}', { id: r.source_proposal_id })) + '">↖</span>' : by;
    } });
    return cols;
  })(),
  list: { fetch: fetchSuggestionRows, map: function (row) { return row; } },
  rowVerbs: [
    { key: 'y', label: 'approve',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-ok" title="' + esc(fbT('Approve')) + '" aria-label="' + esc(fbT('Approve')) + '" data-act="verb:y">&#10003;</a>'; },
      run: function (api, row) { reviewSuggestion(row, 'approve'); } },
    { key: 'x', label: 'reject',
      when: function (row) { return row.status === 'proposed'; },
      affordance: function () { return '<a class="chip chip-cancel" title="' + esc(fbT('Reject')) + '" aria-label="' + esc(fbT('Reject')) + '" data-act="verb:x">&#10005;</a>'; },
      run: function (api, row) { reviewSuggestion(row, 'reject'); } },
  ],
  select: {
    can: function (r) { return r.status === 'proposed'; },
    verbs: [
      { key: 'y', label: 'Approve', run: function (rows) { inboxBulk(rows, { verb: 'Approve', past: 'Approved', noun: 'rule', list: newRuleList,
          itemText: function (r) { return (r.pattern || '') + (r.suggested_account ? ' \u2192 ' + r.suggested_account : ''); },
          run: function (r) { return postAction('mapping.suggestion.approve', { suggestionId: r.suggestion_id }, idem()); } }); } },
      { key: 'x', label: 'Reject', run: function (rows) { inboxBulk(rows, { verb: 'Reject', past: 'Rejected', noun: 'rule', danger: true, list: newRuleList,
          itemText: function (r) { return (r.pattern || '') + (r.suggested_account ? ' \u2192 ' + r.suggested_account : ''); },
          run: function (r) { return postAction('mapping.suggestion.reject', { suggestionId: r.suggestion_id }, idem()); } }); } },
    ],
  },
  hint: 'Bank-matching rules the agent suggests from your past approvals. Approving saves the rule for future statements. v selects a row, V all, Shift-click a range; y / x then approve or reject the selection.'
});

// ── Failed Input tab (input_rejection only) ──────────────────────────────
// Reasons are stored as "code: detail"; the ones the user can act on are said in full.
function reasonText(r) {
  r = String(r || '');
  if (r.indexOf('no_ai_service:') === 0) return fbT('No rule or open bill fits this line, and no AI service is set up to suggest a booking. Book it by hand, or choose a provider under Settings → AI and retry.');
  if (r.indexOf('no_bank_account:') === 0) return fbT('No bank account is known for this file. Choose the account when uploading, or set Default to ‘Cash’ on your bank account in Accounting → Chart of Accounts and retry.');
  if (r.indexOf('unknown_columns:') === 0) return fbT('The columns in this file are not recognised: {columns}. Name them Date, Description and Amount in the first line, and upload the file again.', { columns: r.slice(16).trim() });
  if (r.indexOf('unknown_date:') === 0) return fbT('The date can’t be read: {date}. Write it as 2026-12-31 and upload the file again, or book the line by hand.', { date: r.slice(13).trim() });
  if (r === 'missing date') return fbT('The line has no date.');
  if (r === 'missing amount') return fbT('The line has no amount.');
  if (r === 'missing description and no counterparty') return fbT('The line has no text.');
  if (r.indexOf('ai_suggestion_missing:') === 0) return fbT('The AI gave no suggestion for this line. Book it by hand, or retry.');
  return r;
}
function mapRejectionItem(it) {
  return {
    _key: 'rej:' + it.payload_ref, _kind: 'rejection',
    rejection_id: it.payload_ref,
    date: it.date,
    description: it.summary || it.description || '',
    amount: null,
    // The first line's reason, and how many others: the count is under Description already.
    reason: (function (ls) { var rs = ls.map(function (l) { return reasonText(l.reason); }).filter(function (v, i, a) { return v && a.indexOf(v) === i; }); return rs.length > 1 ? rs[0] + ' (+' + (rs.length - 1) + ')' : (rs[0] || ''); })(Array.isArray(it.rejected_lines) ? it.rejected_lines : []),
    created_by: it.created_by || '',
    statement_id: it.statement_id || null,
    rejected_lines: Array.isArray(it.rejected_lines) ? it.rejected_lines : null,
  };
}
function fetchRejectionRows() {
  return postAction('inbox.list', { status: 'rejections', limit: 100 }).then(function (res) {
    var items = (res && res.data && Array.isArray(res.data.items)) ? res.data.items : [];
    updateTabCount('failedinput', items.length);
    return items.map(mapRejectionItem);
  });
}
function discardRejection(row) {
  FB.modal.open({
    title: fbT('Discard this failed input?'),
    body: esc(fbT('The statement line will not be proposed.')) + '<br>' + esc(row.description),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Discard'), danger: true, onClick: function (api) {
          api.close();
          postAction('input_rejection.discard', { rejectionId: row.rejection_id }).then(function (res) {
            if (!res || res.ok === false || res.error) {
              FB.status.show((res && res.error) || fbT('Discard failed'), true); return;
            }
            FB.status.show(fbT('Discarded.'), false);
            failedInputList.load();
          }).catch(function (e) { FB.status.show(fbT('Discard failed: {reason}', { reason: e && e.message || e }), true); });
        } }
    ]
  });
}
// input_rejection.retry (2026-09-09) — re-queues the ORIGINAL attachment for
// agent reprocessing (the backend re-emits the same attachment.uploaded
// event the agent originally reacted to); there is no line-editor to correct
// the raw data first, so this is a plain re-run — useful when the failure
// was transient (an LLM hiccup, a mapping/CSV-column setting since fixed in
// Settings), not a guarantee. A fresh failure creates a NEW Failed Input row
// the same way any upload does.
function retryRejection(row) {
  FB.modal.open({
    title: fbT('Retry this failed input?'),
    body: esc(fbT('Re-queues the original file for the agent to process again — useful if the failure was transient (e.g. a mapping setting has since been fixed). A fresh failure will show up as a new row.')) + '<br>' + esc(row.description),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Retry'), primary: true, onClick: function (api) {
          api.close();
          postAction('input_rejection.retry', { rejectionId: row.rejection_id }).then(function (res) {
            if (!res || res.ok === false || res.error) {
              FB.status.show((res && res.error) || fbT('Retry failed'), true); return;
            }
            FB.status.show(fbT('Re-queued for the agent.'), false);
            failedInputList.load();
          }).catch(function (e) { FB.status.show(fbT('Retry failed: {reason}', { reason: e && e.message || e }), true); });
        } }
    ]
  });
}
// Statement-doc link — lazy-fetched on first unfold, same caching idiom as
// fetchUnderlag. statement_id IS the attachment's own attachment_id (per
// agent-loop.js's input_rejection.create call: statement_id: ev.entity_id,
// where ev is the attachment.uploaded EVENT — its entity_id is the
// attachment's primary key), NOT the attachment row's own entity_id column
// (a caller-chosen grouping id at upload time, e.g. Inbox's own upload
// panel generates a fresh random one — unrelated to attachment_id). Found
// while building retry (2026-09-09): this previously queried by
// entityType/entityId and could never match a real agent-created row,
// silently showing "Loading source statement…" forever.
var _stmtCache = {};
function fetchStatementDoc(statementId) {
  if (!statementId || _stmtCache[statementId] !== undefined) return;
  _stmtCache[statementId] = '__pending';
  postAction('attachment.list', { attachmentId: statementId })
    .then(function (res) {
      var atts = (res && Array.isArray(res.data)) ? res.data : [];
      _stmtCache[statementId] = atts[0] || null;
      failedInputList.render();
    })
    .catch(function () { _stmtCache[statementId] = null; failedInputList.render(); });
}
var failedInputList = FB.list.create({
  keysId: 'inbox-failedinput',
  empty: esc(fbT('Nothing failed. Statement lines or documents that couldn’t be read land here.')),
  tbody: 'failedinput-tbody',
  companyId: function () { return COMPANY; },
  tree: true,
  // Enter opens the source statement (Space folds the line detail).
  canOpen: function (row) { return !!row.statement_id; },
  openRow: function (row) {
    var c = _stmtCache[row.statement_id];
    if (c && c !== '__pending') { window.open('/api/attachments/' + encodeURIComponent(c.attachment_id), '_blank'); return; }
    var w = window.open('', '_blank'); // open now (popup blockers), point it once known
    postAction('attachment.list', { attachmentId: row.statement_id }).then(function (res) {
      var a = (res && Array.isArray(res.data)) ? res.data[0] : null;
      if (a && w) w.location = '/api/attachments/' + encodeURIComponent(a.attachment_id);
      else if (w) { w.close(); FB.status.show(fbT('Source statement not found.'), true); }
    }).catch(function () { if (w) w.close(); });
  },
  canAdd: false,
  editable: function () { return false; },
  active: function () { var p = document.getElementById('tab-failedinput'); return !!(p && p.classList.contains('active')); },
  columns: [
    // No Type column — this tab holds exactly one row kind now, a per-row
    // label repeating the tab's own name was pure duplication. The icon
    // rides the Date column instead, matching Transactions' own convention.
    { field: 'date', sortable: true, filterType: 'date', label: 'Date',
      display: function (v) { return '<span class="type-glyph" title="' + esc(fbT('Failed input')) + '">\\uD83D\\uDEAB</span><span title="' + esc(String(v || '').slice(0, 10)) + '">' + FB.util.fmtDateShort(v) + '</span>'; } },
    { field: 'description', sortable: true, filterType: 'text', label: 'Description', display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
    { field: 'amount', sortable: true, align: 'right', filterType: 'amount', label: 'Amount', display: function () { return ''; } },
    { field: 'reason', sortable: true, filterType: 'text', label: 'Reason', display: function (v) { return v ? '<span class="pe-ro">' + esc(v) + '</span>' : ''; } },
  ],
  list: { fetch: fetchRejectionRows, map: function (row) { return row; } },
  children: function (row) {
    if (!row.rejected_lines || !row.rejected_lines.length) {
      return [{ _key: row._key + ':meta', _childOf: row._key, _meta: fbT('Flagged by {who}', { who: row.created_by || '?' }) }];
    }
    if (row.statement_id) fetchStatementDoc(row.statement_id);
    return [{ _key: row._key + ':detail', _childOf: row._key, _detail: row }];
  },
  childRowHtml: function (parent, child) {
    if (child._meta) return '<td colspan="4" class="jrnl-meta">' + esc(child._meta) + '</td>';
    var row = child._detail;
    var stmt = row.statement_id ? _stmtCache[row.statement_id] : null;
    var html = '';
    if (row.statement_id) {
      html += stmt
        ? '<div class="discard-detail-doc">' + esc(fbT('Source')) + ': <a href="/api/attachments/' + esc(stmt.attachment_id) + '" target="_blank" class="source-link">' + esc(stmt.filename) + ' \\u2197</a></div>'
        : '<div class="discard-detail-doc pe-ro">' + esc(fbT('Loading source statement…')) + '</div>';
    }
    html += row.rejected_lines.map(function (l) {
      // A statement the AI read: show its reading as a table — every line,
      // the total, and the printed balances — so the misread line can be
      // found (2026-12-08). Other rejections: the raw text as before.
      if (l.read && Array.isArray(l.read.lines)) {
        var rd = l.read, sum = 0;
        var trs = rd.lines.map(function (x) {
          sum += Number(x.amount) || 0;
          return '<tr><td>' + esc(FB.util.fmtDate(x.date)) + '</td><td class="num">' + FB.util.fmtAmt(Number(x.amount) || 0) + '</td><td>' + esc(x.description) + '</td></tr>';
        }).join('');
        var bal = (rd.opening_balance != null && rd.closing_balance != null)
          ? fbT('Printed balances {opening} → {closing} = {change}', { opening: FB.util.fmtAmt(rd.opening_balance), closing: FB.util.fmtAmt(rd.closing_balance), change: FB.util.fmtAmt(rd.closing_balance - rd.opening_balance) })
          : fbT('No balances printed');
        return '<div class="discard-line">' + esc(reasonText(l.reason)) + '</div>'
          + '<div class="discard-line"><b>' + esc(fbT('What the AI read')) + '</b> (' + esc(fbTn('{n} line|{n} lines', rd.lines.length)) + (rd.currency ? ', ' + esc(rd.currency) : '') + ')</div>'
          + '<table class="data-table" style="width:auto;margin:4px 0 8px"><thead><tr><th>${t('Date')}</th><th class="num">${t('Amount')}</th><th>${t('Text')}</th></tr></thead><tbody>' + trs
          + '<tr><td><b>' + esc(fbT('Lines total')) + '</b></td><td class="num"><b>' + FB.util.fmtAmt(Math.round(sum * 100) / 100) + '</b></td><td>' + esc(bal) + '</td></tr></tbody></table>';
      }
      if (!l.line) return '<div class="discard-line">' + esc(reasonText(l.reason)) + '</div>';
      return '<div class="discard-line"><b>' + esc(fbT('Line {n}:', { n: l.line })) + '</b> <code>' + esc(l.raw) + '</code> — ' + esc(reasonText(l.reason)) + '</div>';
    }).join('');
    return '<td colspan="4" class="jrnl-meta">' + html + '</td>';
  },
  rowVerbs: [
    { key: 'x', label: 'discard',
      when: function () { return true; },
      affordance: function () { return '<a class="chip chip-cancel" title="' + esc(fbT('Discard')) + '" aria-label="' + esc(fbT('Discard')) + '" data-act="verb:x">&#10005;</a>'; },
      run: function (api, row) { discardRejection(row); } },
    { key: 'r', label: 'retry',
      when: function () { return true; },
      affordance: function () { return '<a class="chip chip-ok" title="' + esc(fbT('Retry')) + '" aria-label="' + esc(fbT('Retry')) + '" data-act="verb:r">&#8635;</a>'; },
      run: function (api, row) { retryRejection(row); } }
  ],
  select: {
    verbs: [
      { key: 'x', label: 'Discard', run: function (rows) { inboxBulk(rows, { verb: 'Discard', past: 'Discarded', noun: 'failed input', danger: true, list: failedInputList,
          itemText: function (r) { return (r.date ? FB.util.fmtDate(r.date) + ' \u00b7 ' : '') + (r.description || ''); },
          run: function (r) { return postAction('input_rejection.discard', { rejectionId: r.rejection_id }); } }); } },
      { key: 'r', label: 'Retry', run: function (rows) { inboxBulk(rows, { verb: 'Retry', past: 'Sent back', noun: 'failed input', list: failedInputList,
          itemText: function (r) { return (r.date ? FB.util.fmtDate(r.date) + ' \u00b7 ' : '') + (r.description || ''); },
          run: function (r) { return postAction('input_rejection.retry', { rejectionId: r.rejection_id }); } }); } },
    ],
  },
  hint: 'Bank statement lines the agent could not read. Retry sends a line back to the agent; discard drops it. v selects a row, V all, Shift-click a range; x / r then discard or retry the selection.'
});

// ── Tab switching + live counts ─────────────────────────────────────────
var INBOX_TABS = ['transactions', 'partners', 'newrule', 'failedinput'];
var tabCounts = { transactions: 0, partners: 0, newrule: 0, failedinput: 0 };
function updateTabCount(tab, n) {
  tabCounts[tab] = n;
  var el = document.getElementById('count-' + tab);
  if (!el) return;
  el.textContent = n > 0 ? String(n) : '';
  el.className = 'tab-count ' + (n > 0 ? 'some' : 'zero');
}
var INBOX_LISTS = { transactions: txnList, partners: partnersList, newrule: newRuleList, failedinput: failedInputList };
function showInboxTab(t) {
  document.querySelectorAll('.tabs .tab').forEach(function (el, i) { el.classList.toggle('active', INBOX_TABS[i] === t); });
  document.querySelectorAll('.tab-panel').forEach(function (el) { el.classList.remove('active'); });
  document.getElementById('tab-' + t).classList.add('active');
  // Reload on every switch (not lazy/cached like accounting.js's tabs) —
  // this is a review queue; a stale approved/rejected row lingering after
  // an action elsewhere is worse than one extra fetch.
  INBOX_LISTS[t].load();
}

// All four tabs fetch on page load (not lazily on first visit) — the tab
// strip shows every tab's live count up front, so every list needs its
// data whether or not that tab is currently visible.
partnersList.load();
newRuleList.load();
failedInputList.load();

// Deep-link from the topbar's global "+" menu (?upload=1) — same
// read-window.location.search-at-script-time convention bank/settings/
// payables already use for their own ?tab= deep-links (common.js).
if (new URLSearchParams(window.location.search).get('upload')) {
  document.getElementById('inbox-upload-panel').classList.add('open');
}
// ── Getting started (#330) ─────────────────────────────────────────────────
// Each step ticks itself off from the company's data (onboarding.js); the
// only choices here are skip (a step that doesn't apply) and hide.
function gsEsc(t) { return FB.util.esc(t == null ? '' : String(t)); }
var GS_OPEN = {}; // steps whose explanation is folded open
function renderGS() {
  var el = document.getElementById('gs-panel');
  if (!el) return;
  if (!GS || !GS.show) { el.hidden = true; el.innerHTML = ''; return; }
  var total = GS.steps.length;
  var h = '<div class="gs-head"><h2>' + esc(fbT('Getting started')) + '</h2><span class="gs-progress">' + esc(fbT('{done} of {total} done', { done: GS.doneCount, total: total })) + '</span>'
    + '<a class="gs-hide" data-gs-hide title="' + esc(fbT('Hide this list (the steps stay available from their pages)')) + '">' + esc(fbT('Hide')) + '</a></div>';
  GS.steps.forEach(function (s) {
    var cls = s.done ? 'done' : (s.skipped ? 'skipped' : '');
    var mark = s.done ? '&#10003;' : (s.skipped ? '&ndash;' : '&#9675;');
    var right = '';
    if (!s.done) {
      if (s.skipped) right = '<a class="gs-skip" data-gs-unskip="' + gsEsc(s.id) + '">' + esc(fbT('Undo skip')) + '</a>';
      else {
        if (s.id === 'statement') right += '<a class="gs-go" href="#" data-act="gs-upload">' + gsEsc(s.go) + ' &rarr;</a> ';
        else if (s.href) right += '<a class="gs-go" href="' + gsEsc(s.href) + '">' + gsEsc(s.go) + ' &rarr;</a> ';
        if (s.id !== 'company') right += '<a class="gs-skip" data-gs-skip="' + gsEsc(s.id) + '" title="' + esc(fbT('This step doesn’t apply')) + '">' + esc(fbT('Skip')) + '</a>';
      }
    }
    // Compact (2026-12-11): one line per step; the explanation folds open
    // under the title (▸/▾, the lists' fold caret) — click the caret or title.
    var tip = (!s.done && !s.skipped && s.hint) ? s.hint : '';
    var open = !!(tip && GS_OPEN[s.id]);
    h += '<div class="gs-step ' + cls + '"><span class="gs-mark">' + mark + '</span><div class="gs-body">'
      + (tip ? '<a class="gs-toggle" data-gs-fold="' + gsEsc(s.id) + '"><span class="fb-fold">' + (open ? '&#9662;' : '&#9656;') + '</span>'
        + '<span class="gs-title">' + gsEsc(s.title) + '</span></a>'
        : '<span class="fb-fold"></span><span class="gs-title">' + gsEsc(s.title) + '</span>')
      + (open ? '<div class="gs-hint">' + gsEsc(tip) + '</div>' : '') + '</div>' + right + '</div>';
  });
  el.innerHTML = h;
  el.hidden = false;
}
function gsSet(body) {
  postAction('onboarding.set', body).then(function (r) {
    if (!r || r.ok === false) { FB.status.show((r && r.error) || fbT('Could not save'), true); return; }
    GS = r.data; renderGS();
    if (body.hidden) FB.status.show(fbT('Getting started hidden.'));
  });
}
function gsOpenUpload() {
  var panel = document.getElementById('inbox-upload-panel');
  if (!panel) return;
  panel.classList.add('open');
  var f = panel.querySelector('select, input'); if (f) f.focus();
}
document.addEventListener('click', function (e) {
  var t = e.target.closest('[data-gs-skip],[data-gs-unskip],[data-gs-hide],[data-gs-fold],[data-act="gs-upload"]');
  if (!t) return;
  e.preventDefault();
  if (t.hasAttribute('data-gs-fold')) { var id = t.getAttribute('data-gs-fold'); GS_OPEN[id] = !GS_OPEN[id]; renderGS(); return; }
  if (t.hasAttribute('data-gs-hide')) gsSet({ hidden: true });
  else if (t.hasAttribute('data-gs-skip')) gsSet({ skip: t.getAttribute('data-gs-skip') });
  else if (t.hasAttribute('data-gs-unskip')) gsSet({ unskip: t.getAttribute('data-gs-unskip') });
  else gsOpenUpload();
}, true); // capture: the link in an empty list's row sits under the list's own click handling
renderGS();
// Refresh after an approval or upload elsewhere on the page ticks a step.
function gsRefresh() {
  if (!GS || !GS.show) return;
  postAction('onboarding.status', {}).then(function (r) { if (r && r.ok !== false && r.data) { GS = r.data; renderGS(); } });
}

// n = upload a document (fb-core.js _pageNew page hook): open the upload
// panel and focus its first field.
window.__fbNew = { label: 'upload document', run: gsOpenUpload };
</script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleInboxPage };
