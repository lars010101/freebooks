'use strict';
const { J } = require('../html');
/**
 * freeBooks — Full-page bill editor (P1-4)
 *
 * Escape hatch for complex bills (many lines, attachments, per-line VAT
 * review). Same interaction semantics as the tree-table (spec:
 * docs/payables-ux-spec.md §P1-4): loads in INSERT, Esc saves-and-returns,
 * server computes totals (never sends bill.amount), FX from master data at
 * post, supplier-stated per-line GST with tolerance warnings.
 *
 * Deviations flagged for owner (see commit message):
 * - Line delete is keyboard-accessible: `x` (NORMAL verb) or Enter/Space on
 *   the delete button cell (FB.form button-cell activation).
 *
 * bill-post-payment-consolidation-spec.md: `p` is retired. `w` is the one
 * commit key — it always posts (the Draft toggle was removed 2026-09-06,
 * per owner: users never save drafts manually anymore). Agent/`:bill`-
 * authored drafts still land via bill.create/bill.draft.save server-side,
 * untouched by this page.
 */
const { t, current: currentLang } = require('../i18n');   // #333
const { taxLabelFor } = require('../jurisdiction-packs');
const { makeQuery, reqStar, commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');

// Stage 1 (2026-09-06, bill-edit/bill-detail merge): renamed from
// handleBillEditPage/buildBillEditPage in prep for taking over the /bill/:id
// route once Stages 2-4 port bill-detail.js's posted-bill view (journal
// trail, void, amount cards) in here. Not yet wired to /bill/:id — reports.js
// still routes that to the unmerged bill-detail.js for now. id is read from
// req.params.id (the eventual /bill/:id shape) with a req.query.id fallback
// so the still-registered /bill/edit?id= path (used by Payables' I verb)
// keeps working unchanged during the transition.
async function handleBillPage(req, res) {
  const { company, id } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    res.send(buildBillPage(company, id || req.query.id || null, flags, {
      // Credit notes (2026-12-01): /bill/new?credits=<billId> opens a new
      // credit note pre-filled from that bill; ?apply=1 opens a credit
      // note's Apply credit panel. Embedded like editId (see below).
      creditsId: (!id && req.query.credits) ? String(req.query.credits) : null,
      applyMode: req.query.apply === '1',
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildBillPage(company, editId, flags, opts) {
  opts = opts || {};
  // Relevance flags (settings-ux-spec §7 item 9 + fx-automation-spec §1):
  // vatOn=false drops the VAT code column / stated-GST total / per-code rows;
  // fxOn=false locks the CCY field to the company base currency.
  const vatOn = !flags || flags.vatRegistered !== false;
  const fxOn = !flags || flags.fxTracking !== 'off';
  const whtOn = !!(flags && flags.whtTracking === 'true');
  const centersOn = !!(flags && flags.centersEnabled);
  const baseCcy = (flags && flags.baseCurrency) || '';
  // Jurisdiction-aware tax label (2026-09-06, ported from bill-detail.js —
  // fixes a pre-existing bug where this page always said "GST" regardless
  // of jurisdiction; bill-detail.js already got this right).
  const taxLabel = t(taxLabelFor(flags && flags.jurisdiction));
  const flagsJson = flagsBootstrapJson(flags);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Bill Editor')} - freeBooks</title>
${commonStyle()}
<style>
  /* Header fields (2026-09-11): each field is sized to what it holds
     instead of dividing the row into equal fractions — a date input never
     needed a third of a 1600px page. Sizing/padding/border-radius now lend
     from the payables/bills .data-table's own dense recipe (docs/UI.md)
     rather than inventing separate numbers: padding 4px 6px, 3px radius, no
     forced input height (natural height from padding+font, same as
     Vendors' .edit-table inputs).
     Row 1 (2026-09-11, per owner): Partner/Date/Due/Reference/Amount/CCY/
     Status — literally the Bills table's own column order and titles
     (payables.js #bills-table thead), so a bill reads the same way whether
     you're looking at the list row or the full-page editor. Amount is the
     line items' computed gross, read-only (the old "Total" auto-row in the
     lines grid is retired — updateTotals() writes here instead); Status
     shows "Unposted" pre-post, the same locked badge as before once posted. */
  .be-grid-header { margin-bottom:12px; }
  /* The heading of a new document is the choice of what it is: New Bill ▾ */
  .be-type { position:relative; display:inline-block; }
  .be-type select { appearance:none; -webkit-appearance:none; field-sizing:content; font:inherit; letter-spacing:inherit; color:inherit; background:transparent; border:0; border-radius:3px; margin:0; padding:0 1.1em 0 0; cursor:pointer; }
  .be-type::after { content:'▾'; position:absolute; right:.15em; top:0; pointer-events:none; color:var(--text-muted); }
  .be-type select:hover { background:var(--bg); }
  .be-gh-row { display:flex; gap:12px; align-items:end; margin-bottom:10px; }
  .be-gh-row:last-child { margin-bottom:0; }
  .be-grid-header label {
    display:flex; flex-direction:column; gap:3px;
    font-weight:600; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted);
  }
  .be-grid-header input, .be-grid-header select {
    padding:4px 6px; border:1px solid var(--border); border-radius:3px;
    font-size:0.8125rem; box-sizing:border-box; background:var(--surface); color:var(--text);
    /* Browsers don't inherit the page font into form controls by default —
       without this, every input here (most visibly the date boxes, whose
       spinner/segments render in the same computed font) silently falls
       back to Chromium's plain-Arial form-control default while the
       surrounding labels use body's Helvetica Neue stack. Same bug class
       already fixed once in the topbar search box (common.css .tb-search). */
    font-family:inherit;
  }
  /* Caption left-align (2026-09-11, per owner — same fix as the line-items
     grid, applied here too): a caption sitting directly in the label starts
     at x:0, but the input below it starts 7px in (1px border + 6px
     padding) — the caption needs its own 7px inset to land where the
     input's TEXT starts, not the input's outer wall. Wrapped in a span
     (rather than padding the label itself) because padding on the label
     would shift the input too, not just the caption. */
  .be-gh-cap { padding-left:7px; }
  /* Amount is right-aligned (its value is), so its caption mirrors that —
     right-aligned, padded from the right by the same 7px the input's own
     right-side inset uses, instead of the left-aligned default. */
  .be-gh-cap-right { padding-left:0; padding-right:7px; text-align:right; }
  /* Status has no input at all — its "cell" is the badge span next to the
     label, whose own inset is .badge's padding (3px 10px, no border), not
     an input's (1px border + 6px padding) — a different number, so it gets
     its own rule rather than reusing .be-gh-cap's 7px. */
  .be-gh-status label { padding-left:10px; }
  .be-gh-partner { width:320px; }
  .be-gh-partner input { width:100%; }
  .be-gh-date, .be-gh-due { width:150px; }
  .be-gh-due input { width:100%; }
  .be-gh-ref { width:200px; }
  /* Computed from the lines, so plain text and no box that looks typeable;
     the transparent border keeps it level with the inputs beside it. */
  .be-gh-amount output { display:block; padding:4px 6px; border:1px solid transparent; text-align:right; font-size:0.8125rem; line-height:normal; color:var(--text); font-variant-numeric:tabular-nums; cursor:default; }
  .be-gh-ccy { width:90px; }
  .be-gh-amount, .be-gh-status { width:140px; }
  .be-gh-memo { width:100%; max-width:460px; }
  .be-gh-memo input { width:100%; }
  /* Attachments icon (2026-09-11) — borrows Inbox's source-document badge
     concept (underlagBadge/.ul-badge in inbox.js): a compact 📎 pill with a
     count, click opens a modal listing/managing them, instead of an
     always-open bordered box that took a full row even with zero files. */
  .be-attach-icon-btn {
    display:inline-flex; align-items:center; gap:4px;
    padding:5px 10px; border:1px solid var(--border); border-radius:9px;
    font-size:0.75rem; font-weight:600; background:var(--surface); color:var(--text-muted);
    cursor:pointer; white-space:nowrap; box-sizing:border-box;
  }
  .be-attach-icon-btn.has-files { background:var(--info-bg); color:var(--info); border-color:transparent; }
  #be-attach-count:empty { display:none; }
  .be-lines-wrap, .bl-header, .bl-row { column-gap: 8px; }
  .bl-header, .bl-row { display: grid; grid-template-columns: var(--bl-cols); }
  /* Divider (2026-09-11, per owner): sits above the line item column
     headers — separating the header-fields section (Memo/Attachments) from
     the whole line-items block, headers included — not under the last line
     before "+ Add Line". #be-lines-body's LAST row (whichever one that
     currently is — a real line, or the last auto VAT/WHT row once one
     exists) drops its own border, so there's exactly this one divider, not
     a second one trailing the rows too. */
  .bl-header { border-top:1px solid var(--border); }
  .bl-row { border-bottom:1px solid var(--border); }
  #be-lines-body .bl-row:last-child { border-bottom:none; }
  .bl-group { display: contents; }
  /* Cell padding/font-size lent from .data-table th/td (docs/UI.md — no
     reason for the line-items grid to run a different density than every
     other table in the app).
     Header padding-left is 13px, not the cell's own 6px (2026-09-11, per
     owner): a body cell's typed text actually starts 13px in from the
     cell's left edge (6px .bl-cell padding + 1px input border + 6px input
     padding) — the header needs to match where the TEXT starts, not the
     input's outer wall, or it reads as left of every column it labels. */
  .bl-cell { padding:4px 6px; display:flex; align-items:center; min-width:0; }
  .bl-header .bl-cell { padding:6px 6px 6px 13px; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); }
  .bl-cell input, .bl-cell select { min-width:0; width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; box-sizing:border-box; background:var(--surface); color:var(--text); font-family:inherit; }
  /* Debit/Credit are the grid's monetary columns — right-aligned values,
     header right-aligned to match (2026-09-11, per owner: same standard
     Bills' own Amount column already uses — th[data-col="amount"] .th-inner
     { justify-content:flex-end } in payables.js). The header's padding
     flips (13px moves from left to right) to mirror the input's own
     right-side inset instead of its left one. */
  .bl-header .bl-debit, .bl-header .bl-credit { justify-content:flex-end; padding-left:6px; padding-right:13px; }
  .bl-cell input.bl-debit, .bl-cell input.bl-credit { text-align:right; font-variant-numeric:tabular-nums; }
  .be-line-x { visibility:hidden; cursor:pointer; color:var(--text-muted); border:none; background:none; font-size:0.875rem; padding:0 4px; }
  .bl-row:hover .be-line-x { visibility:visible; }
  .be-line-x.fb-form-cursor-btn { visibility: visible; }
  .bl-row.bl-auto { background:var(--bg); }
  .bl-auto-label { color:var(--text-muted); font-size:0.75rem; }
  /* Line-item equivalent of the shared .fb-locked-fields header treatment
     (common.css) — native :disabled here since these inputs are always
     individually disabled, not toggled via a wrapper class. */
  .bl-cell input:disabled { background:transparent; border-color:transparent; color:var(--text-muted); }
  @media (max-width: 1100px) {
    .bl-header { display: none; }
    .bl-row {
      display: flex;
      flex-direction: column;
      row-gap: 4px;
      padding-bottom: 8px;
    }
    .bl-group {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .bl-group .bl-cell { flex: 1 1 120px; }
  }
  .be-msg { min-height:1em; font-size:0.8125rem; }
  .be-msg.err { color:var(--danger); }
  .be-msg.ok { color:var(--success); }
  .be-msg.warn { color:var(--warning); }
  /* Attachment rows (2026-09-11) — the same .fb-attach-row/.fb-att-* recipe
     journal-voucher.js and inbox.js each carry their own copy of (docs/UI.md
     — duplicated per-page, like .fb-att-add-btn/.be-attach-add-btn); the
     shared FB.attachments.rowHtml() (fb-attachments.js) emits this markup
     for already-uploaded rows so the modal matches Inbox's source-document
     panel exactly, not just visually similar. */
  .fb-attach-row { display:flex; align-items:center; gap:6px; padding:3px 6px; border-bottom:1px solid var(--border); border-radius:3px; font-size:0.8125rem; }
  .fb-att-link { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text); text-decoration:none; }
  .fb-att-link:hover { text-decoration:underline; }
  .fb-att-meta { color:var(--text-muted); font-size:0.6875rem; white-space:nowrap; }
  .fb-att-del { border:none; background:none; cursor:pointer; color:var(--text-muted); font-size:0.875rem; padding:0 4px; }
  .fb-att-del:hover { color:var(--danger); }
  .fb-attach-empty { color:var(--text-faint); font-size:0.75rem; font-style:italic; padding:6px; }
  /* + Add attachment row (2026-09-06, retires A) — fb-list add-row parity.
     Base recipe is shared (.be-attach-add-btn in common.css). These rows now
     live inside the attachments modal (2026-09-11), not a keyboard-navigable
     FB.form zone, so there's no row-focus colour override to carry any more. */
  /* JE ref link (2026-09-06) — see loadJournalRef() */
  .be-journal-ref-link { color:var(--accent-text); font-weight:500; text-decoration:none; }
  .be-journal-ref-link:hover { text-decoration:underline; }
  /* Status badge (shared .badge component, common.css) — lives in the
     header grid's row 1 now (2026-09-11), not next to the h1; see
     updateStatusBadge(). */
  .be-amount-cards { display:flex; gap:16px; font-size:0.8125rem; margin-top:10px; }
  .header { display:flex; justify-content:space-between; align-items:flex-start; }
</style>
</head>
<body>${navBar(company, 'payables')}
<div class="page page-wide">
  <div class="header">
    <!-- align-items:baseline (not the h1's own display:inline trick this
         used to use) — keeps the badge/JE-ref visually attached to the h1's
         text without the h1 losing its normal block-level box, which was
         quietly shifting the whole header 6px down relative to every other
         page (docs/UI.md — chrome alignment: .header's height/position must
         trace to the h1 alone). -->
    <div style="display:flex;align-items:baseline;gap:10px">
      <h1><span id="be-title">${t('New Bill')}</span><span class="be-type" id="be-type" style="display:none"><select id="be-doctype" title="${t('Document type')}" aria-label="${t('Document type')}">
        <option value="bill">${t('New Bill')}</option>
        <option value="credit_note">${t('New Credit Note')}</option>
      </select></span></h1>
      <span id="be-dirty" role="status" hidden style="color:var(--warning);font-size:0.8125rem;font-weight:600">● ${t('Unsaved changes')}</span>
      <span id="be-doc-link" style="font-size:0.75rem"></span>
      <!-- JE ref (2026-09-06, replaces the old Journal Entries trail table —
           per owner: the line items already show the same Account/Debit/
           Credit info; the doc-no link was the only thing missing). -->
      <span id="be-je-ref" style="font-size:0.75rem"></span>
    </div>
    <!-- Void (2026-09-06, ported from bill-detail.js): shown only for a
         posted, unpaid bill — matches the server's own refusal to void a
         partial/paid/already-void bill. Also reachable via x on the header
         zone, same "x means something bigger here" pattern as
         journal-voucher's reversal entry. -->
    <button id="be-void" class="btn-sm danger" type="button" style="display:none">&#8856; Void</button>
    <!-- Credit notes (2026-12-01): Credit on a posted bill opens a new credit
         note for it; Apply credit on a credit note with open credit. -->
    <button id="be-credit" class="btn-sm" type="button" style="display:none">${t('Credit')}</button>
    <button id="be-apply" class="btn-sm" type="button" style="display:none">${t('Apply credit')}</button>
    <button id="be-refund" class="btn-sm" type="button" style="display:none">${t('Record refund')}</button>
  </div>

  <div class="be-grid-header">
    <!-- Row 1: Partner/Date/Due/Reference/Amount/CCY/Status — the Bills
         table's own column order and titles (docs/UI.md — lend, don't
         diverge). Amount and Status are read-only displays here, not
         inputs; Amount comes from updateTotals(), Status from
         updateStatusBadge(). -->
    <div class="be-gh-row">
      <label class="be-gh-partner"><span class="be-gh-cap">${t('Partner')} ${reqStar()}</span><input id="be-partner-name" aria-required="true" data-hint="partner" autocomplete="off"></label>
      <label class="be-gh-date"><span class="be-gh-cap">${t('Date')} ${reqStar()}</span><input id="be-date" aria-required="true" type="date"></label>
      <label class="be-gh-due" id="be-due-field"><span class="be-gh-cap">${t('Due')} ${reqStar()}</span><input id="be-due" aria-required="true" type="date"></label>
      <!-- A credit note has nothing to pay by a date: the bill it credits instead. -->
      <label class="be-gh-due" id="be-credits-field" style="display:none"><span class="be-gh-cap">${t('Original bill')}</span><input id="be-credits" autocomplete="off" placeholder="${t('Optional')}" disabled></label>
      <label class="be-gh-ref"><span class="be-gh-cap">${t('Reference')} ${reqStar()}</span><input id="be-ref" aria-required="true" autocomplete="off"></label>
      <label class="be-gh-amount"><span class="be-gh-cap be-gh-cap-right">${t('Amount')}</span><output id="be-amount" title="${t('The sum of the lines')}">0.00</output></label>
      ${fxOn
        ? '<label class="be-gh-ccy"><span class="be-gh-cap">' + t('CCY') + '</span><input id="be-ccy" data-hint="currency" maxlength="3" autocomplete="off" style="text-transform:uppercase"></label>'
        : '<input id="be-ccy" type="hidden" value="' + baseCcy + '">'}
      <div class="be-gh-status"><label style="margin-bottom:0">${t('Status')}</label><span id="be-status-badge"></span></div>
    </div>
    <!-- Row 2: Memo + attachments (icon opens a modal — see openAttachmentsModal()). -->
    <div class="be-gh-row">
      <label class="be-gh-memo"><span class="be-gh-cap">${t('Memo')}</span><input id="be-memo" autocomplete="off"></label>
      <label class="be-gh-payref"><span class="be-gh-cap">${t('Payment ref (OCR)')}</span><input id="be-payref" autocomplete="off" style="width:170px"></label>
      <span id="be-payto" style="font-size:0.75rem;color:var(--text-muted);align-self:flex-end;padding-bottom:6px"></span>
      <button type="button" id="be-attach-icon-btn" class="be-attach-icon-btn" title="${t('Attachments')}">📎 <span id="be-attach-count"></span></button>
      <input type="file" id="be-file" style="display:none" multiple>
    </div>
  </div>

  <div class="be-lines-wrap" id="be-lines-wrap">
    <div class="bl-header" id="be-lines-header"></div>
    <div id="be-lines-body"></div>
  </div>
  <div style="margin-top:6px">
    <button class="btn-sm" id="be-add-row-btn" type="button">+ ${t('Add Line')}</button>
  </div>

  ${whtOn ? '<div class="totals"><span title="' + t('Withheld and remitted to the tax authority separately — not paid to the vendor') + '">' + t('WHT') + ' <b id="be-tot-wht" style="color:var(--warning)">0.00</b></span><span>' + t('Payable to vendor') + ' <b id="be-tot-payable">0.00</b></span></div>' : ''}

  <!-- Amount Paid/Due (2026-09-06, ported from bill-detail.js) — payment
       progress, distinct from the bill's face amount (the line items' own
       Total row, computed by computeAutoLines()); these track what's
       actually been paid against it. Only meaningful once posted. -->
  <div id="be-amount-cards" class="be-amount-cards" style="display:none">
    <div>${t('Amount Paid')} <b id="be-amount-paid">0.00</b></div>
    <div>${t('Amount Due')} <b id="be-amount-due">0.00</b></div>
  </div>

  <div style="margin-top:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <button class="btn-primary" id="be-post" type="button">${t('Post')}</button>
    <button class="btn-sm" id="be-save" type="button">${t('Back')}</button>
    <span class="be-msg" id="be-msg"></span>
  </div>

</div>
<script>
// IIFE-wrapped: fbNavigate re-executes inline scripts on SPA navigation —
// top-level const/let would throw "already declared" on every repeat visit.
(function () {
'use strict';
window.__fbFlags = ${flagsJson};
const COMPANY = ${J(company)};
const VAT_ON = ${vatOn ? 'true' : 'false'};
const FX_ON = ${fxOn ? 'true' : 'false'};
const BASE_CCY = ${JSON.stringify(baseCcy).replace(/</g, '\\u003c')};
const WHT_ON = ${whtOn ? 'true' : 'false'};
const CENTERS_ON = ${centersOn ? 'true' : 'false'};
const TAX_LABEL = ${J(taxLabel)};
// Server-embedded: fbNavigate re-executes this script BEFORE pushState, so
// window.location.search still holds the OLD page's query at parse time.
const editId = ${J(editId)};
const CREDITS_ID = ${J(opts.creditsId || null)};
const APPLY_MODE = ${opts.applyMode ? 'true' : 'false'};

const S = {
  partners: [], accounts: [], vatCodes: [], whtCodes: [], centers: [], currencies: [],
  billId: editId || null,
  selectedPartnerId: null,  // partner_id from dropdown pick (bills-partner-fk-spec §4.2)
  selectedApAccount: null,  // resolved ap_account — no visible field; §1 of bill-edit-header-cleanup-spec.md
  stagedFiles: [],       // File objects staged pre-first-save
  existingAttachments: [], // attachment.list rows for an already-saved bill (2026-09-11, attachments modal)
  saving: false,
  savedSnapshot: null,   // JSON of last-saved (or initial) form state
  status: null,          // bill.status once loaded — 'draft' | 'posted' | 'paid' | 'void' | 'rejected'
  locked: false,         // Stage 2 (2026-09-06, bill-edit/bill-detail merge): true once status !== 'draft'
  vatAmountsStated: null, // per-VAT-code override map restored from bill.get, seeds the first renderAutoLines() pass
  docType: 'bill',       // 'bill' | 'credit_note' (credit-notes spec 2026-12-01)
  creditsBillId: null,   // the bill a credit note corrects
};
function isCreditNote() { return S.docType === 'credit_note'; }
function docLabel() { return isCreditNote() ? fbT('Credit Note') : fbT('Bill'); }

// ── Line-item column config — single source of truth ──────────────────────
// Extend this array (not hand-typed widths in separate places) when #3
// (qty × unit price) and #4 (withholding tax) land — see §3.2 of
// bill-line-items-layout-prep-spec.md for the reserved slots.
//
// INVARIANT: tier-1 entries must precede tier-2 entries in this array.
// §3.4's Tier-B rendering groups cells by tier and relies on each group's
// internal order matching this array's order — see §2.3.
// Account/Debit/Credit replaces the old single Amount + "DR: Expense
// account" pair (bill-line-item-grid-spec.md). Every user line is a debit on
// a bill and a credit on a credit note, as it is booked (.bl-amt is the field
// typed in, whichever column it is in); the auto-generated VAT/
// WHT/total rows built by renderAutoLines() reuse this same column set so
// everything lines up under one shared --bl-cols grid.
// Column order (2026-09-06, per owner): Description, Debit, Credit, Tax
// code, [WHT code], Account, Cost center — Account moved to tier 2 so it
// renders after the tax codes, not mirroring journal-voucher.js's order
// (Account first) any more; that was never a hard requirement, just how
// this shipped originally.
const LINE_COLUMNS = [
  { id: 'desc',   label: fbT('Line Item Description'), cls: 'bl-desc', tier: 1 },
  // Reserved for the #3 spec (qty × unit price) — do not build ahead of it:
  // { id: 'qty',  label: fbT('Qty'),          cls: 'bl-qty',    tier: 1 },
  // { id: 'rate', label: fbT('Rate'),         cls: 'bl-rate',   tier: 1 },
  { id: 'debit',  label: fbT('Debit'),        cls: 'bl-debit',  tier: 1 },
  { id: 'credit', label: fbT('Credit'),       cls: 'bl-credit', tier: 1 },
  { id: 'vat',    label: fbT('{tax} code', { tax: TAX_LABEL }), cls: 'bl-vat', tier: 2, conditionalOn: () => VAT_ON },
  { id: 'wht',    label: fbT('WHT code'),     cls: 'bl-wht',    tier: 2, conditionalOn: () => WHT_ON },
  { id: 'acct',   label: fbT('Account'),      cls: 'bl-acct',   tier: 2 },
  { id: 'cc',     label: fbT('Cost center'),  cls: 'bl-cc',     tier: 2, conditionalOn: () => CENTERS_ON },
  { id: 'del',    label: '',             cls: 'be-line-x', tier: 2 },
];
function activeColumns() { return LINE_COLUMNS.filter(c => !c.conditionalOn || c.conditionalOn()); }

// Tier A (wide, single row) column-track widths, keyed by column id — see
// §3.3. Kept separate from LINE_COLUMNS itself so the reserved/commented
// entries above can stay terse; a width only needs to exist once its column
// is actually wired up in renderCell (§2.3).
const WIDE_TRACK_WIDTH = {
  desc: 'minmax(200px,2.4fr)', qty: 'minmax(70px,0.6fr)', rate: 'minmax(90px,0.7fr)',
  acct: 'minmax(160px,1.4fr)', debit: 'minmax(90px,0.8fr)', credit: 'minmax(90px,0.8fr)',
  vat: 'minmax(90px,0.8fr)', wht: 'minmax(90px,0.8fr)',
  cc:   'minmax(120px,1fr)', del: '32px',
};
function computeWideColumns() { return activeColumns().map(c => WIDE_TRACK_WIDTH[c.id] || '1fr').join(' '); }

function msg(text, cls) {
  const el = document.getElementById('be-msg');
  el.textContent = text || '';
  el.className = 'be-msg' + (cls ? ' ' + cls : '');
}
function apiAction(action, payload) {
  return fetch('/api/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ action, companyId: COMPANY }, payload || {})),
  }).then(r => r.json()).then(res => {
    if (res && res.ok === false) { const i = res.errorInfo || {}, e = new Error(res.error); e.en = i.en || res.error; e.code = i.code; e.details = i.details; throw e; }
    return res.data !== undefined ? res.data : res;
  });
}

// ── Load ────────────────────────────────────────────────────────────────────
Promise.all([
  apiAction('partner.list', { partner_type: 'vendor' }).then(d => { S.partners = d || []; }),
  apiAction('coa.list').then(d => { S.accounts = d || []; }),
  ...(VAT_ON ? [apiAction('vat.codes.list').then(d => { S.vatCodes = d || []; })] : []),
  ...(WHT_ON ? [apiAction('wht.codes.list').then(d => { S.whtCodes = d || []; })] : []),
  ...(CENTERS_ON ? [apiAction('center.list').then(d => { S.centers = d || []; })] : []),
  fetch('/db/currencies.json').then(r => r.json()).then(d => { S.currencies = d || []; }),
]).then(async () => {
  if (S.billId) await prefillFromExisting(S.billId);
  else if (CREDITS_ID) await prefillCredit(CREDITS_ID);
  else {
    document.getElementById('be-date').value = FB.util.today();
    document.getElementById('be-due').value = FB.util.today();
    fillCurrency();
    S.status = 'draft';
    addLine({});
    // A brand-new document can be a bill or a credit note: chosen in the heading.
    var dt = document.getElementById('be-doctype');
    document.getElementById('be-title').style.display = 'none';
    document.getElementById('be-type').style.display = '';
    FB.dropdown.attachSelect(dt, { minWidth: 200 });
    dt.addEventListener('change', function () { setDocType(dt.value); });
  }
  wireHeader();
  showDocType();
  wireAttachIcon();
  renderLinesHeader();
  applyGridColumns();
  if (S.billId) {
    document.getElementById('be-title').textContent =
      (S.status && S.status !== 'draft') ? docLabel() + ' — ' + fbT(S.status.charAt(0).toUpperCase() + S.status.slice(1)) : (isCreditNote() ? fbT('Edit Draft Credit Note') : fbT('Edit Draft Bill'));
    if (S.status && S.status !== 'draft') applyLockedMode();
  }
  updateStatusBadge();
  updateAttachIcon();
  updateTotals();
  takeSnapshot(); // baseline for dirty tracking
  if (APPLY_MODE && isCreditNote() && S.status === 'posted' && (S.amount - S.amountPaid) > 0.005) openApplyCredit();
}).catch(function (e) {
  // Surface init failures in the status bar instead of dying silently —
  // a rejected fetch previously left the page static-HTML-only with no focus.
  msg(fbT('Load error: {error}', { error: e && e.message ? e.message : e }), 'err');
}).finally(function () {
  // FB.form owns cursor/mode now: paint the cursor on the first cell once
  // rows exist. The form starts in NORMAL (user presses i/Enter to edit).
  if (!beForm) return;
  // The heading's choice comes first in the form; the cursor starts on Partner.
  var c = beForm.cur();
  if (typeRow() && c.z === 0) beForm.moveTo(0, 1, c.c); else beForm.refresh();
});

// New credit note pre-filled from the bill it credits (x → Credit, or
// /bill/new?credits=<id>). Same vendor, currency, AP account and lines; you
// enter the supplier's credit-note number and edit the lines down to what
// is credited.
async function prefillCredit(billId) {
  const [bill, lines] = await Promise.all([
    apiAction('bill.get', { billId: billId }),
    apiAction('bill.lines', { billId: billId }),
  ]);
  S.status = 'draft';
  S.docType = 'credit_note';
  S.creditsBillId = billId;
  S.creditsRef = bill.vendor_ref || '';
  document.getElementById('be-title').textContent = fbT('New Credit Note');
  document.getElementById('be-partner-name').value = bill.partner_name || '';
  S.selectedPartnerId = bill.partner_id || null;
  document.getElementById('be-date').value = FB.util.today();
  document.getElementById('be-due').value = FB.util.today();
  document.getElementById('be-ref').value = '';
  document.getElementById('be-ccy').value = bill.currency || '';
  S.selectedApAccount = bill.ap_account || null;
  document.getElementById('be-memo').value = fbT('Credit for {ref}', { ref: bill.vendor_ref || '' });
  copyLines(lines);
}
// A bill's lines as the start of its credit note.
function copyLines(lines) {
  (lines || []).forEach(l => addLine({
    description: l.description || '', expense_account: l.account_code || '',
    amount: l.amount || '', vat_code: l.vat_code || '', wht_code: l.wht_code || '',
    cost_center: l.cost_center || '', profit_center: l.profit_center || '',
  }));
  if (!(lines || []).length) addLine({});
}

// "Pay to (invoice): BG 123-4567" — the destination printed on the invoice,
// as the agent read it. The server warns when it differs from the vendor's
// stored details.
function renderPayTo() {
  var el = document.getElementById('be-payto');
  if (!el) return;
  var p = S.payTo || {};
  var parts = [];
  var giro = function (v, tail) { var d = String(v).replace(/\D/g, ''); return d.length > tail ? d.slice(0, d.length - tail) + '-' + d.slice(-tail) : d; };
  if (p.bankgiro) parts.push('BG ' + giro(p.bankgiro, 4));
  if (p.plusgiro) parts.push('PG ' + giro(p.plusgiro, 1));
  if (p.iban) parts.push('IBAN ' + String(p.iban).replace(/(.{4})/g, '$1 ').trim());
  el.textContent = parts.length ? fbT('Pay to (invoice): {where}', { where: parts.join(' · ') }) : '';
}

// "Original bill": a field while the credit note can be edited, a link once posted.
function showDocType() {
  var cn = isCreditNote(), due = document.getElementById('be-due'), cb = document.getElementById('be-credits');
  var posted = !!S.status && S.status !== 'draft';
  document.getElementById('be-due-field').style.display = cn ? 'none' : ''; due.disabled = cn;
  document.getElementById('be-credits-field').style.display = cn && !posted ? '' : 'none'; cb.disabled = !cn || posted;
  if (S.creditsBillId && !S.creditsPartner) S.creditsPartner = partnerKey();
  if (cn && !posted) loadCreditBills();
  if (!cn || !S.creditsBillId) return;
  var show = function (ref) {
    S.creditsRef = ref || S.creditsBillId.slice(0, 8);
    if (posted) document.getElementById('be-doc-link').innerHTML = FB.util.esc(fbT('Original bill')) + ' <a href="/' + COMPANY + '/bill/' + encodeURIComponent(S.creditsBillId) + '">' + FB.util.esc(S.creditsRef) + '</a>';
    else cb.value = S.creditsRef;
  };
  if (S.creditsRef) show(S.creditsRef);
  else { show(''); apiAction('bill.get', { billId: S.creditsBillId }).then(function (b) { if (S.creditsBillId === b.bill_id) show(b.vendor_ref); }).catch(function () {}); }
}
// The heading's choice: what is typed stays, and the amounts change column.
function setDocType(type) {
  type = type === 'credit_note' ? 'credit_note' : 'bill';
  if (type === S.docType) return;
  S.vatAmountsStated = collectVatAmountsStated(); // a VAT amount typed over
  S.docType = type;
  renderLinesHeader(); // the * follows the amount
  userLineRows().forEach(function (row) {
    var d = row.querySelector('.bl-debit'), c = row.querySelector('.bl-credit'), dCell = d.parentNode, cCell = c.parentNode;
    dCell.appendChild(c); cCell.appendChild(d);
    d.classList.replace('bl-debit', 'bl-credit'); c.classList.replace('bl-credit', 'bl-debit');
  });
  document.querySelectorAll('#be-lines-body .bl-auto').forEach(function (el) { el.remove(); });
  updateTotals();
  S.vatAmountsStated = null;
  showDocType();
  UNSAVED.refresh();
}
function typeRow() { var el = document.getElementById('be-type'); return el && el.style.display !== 'none' ? el : null; }

function partnerKey() { return document.getElementById('be-partner-name').value.trim().toLowerCase(); }
// The supplier's open bills this credit can be deducted from, oldest due first.
function creditableBills() {
  return apiAction('bill.aging', { asOfDate: '9999-12-31' }).then(function (rows) {
    var partner = partnerKey(), ccy = document.getElementById('be-ccy').value.trim().toUpperCase();
    return (rows || []).filter(function (r) {
      return (r.doc_type || 'bill') === 'bill' && Number(r.balance_due) > 0.005
        && String(r.partner_name || '').trim().toLowerCase() === partner
        && String(r.currency || '').toUpperCase() === ccy
        && (!S.selectedApAccount || r.ap_account === S.selectedApAccount);
    }).sort(function (a, b) { return String(a.due_date || '').localeCompare(String(b.due_date || '')); });
  });
}
function loadCreditBills() {
  if (!isCreditNote() || S.locked) return;
  // Another supplier: the bill chosen isn't theirs.
  if (S.creditsBillId && S.creditsPartner !== partnerKey()) { S.creditsBillId = null; S.creditsRef = ''; document.getElementById('be-credits').value = ''; }
  creditableBills().then(function (b) {
    S.creditBills = b;
    document.getElementById('be-credits').placeholder = partnerKey() && !b.length ? fbT('No open bills') : fbT('Optional');
  }).catch(function () { S.creditBills = []; });
}
// The chosen bill's lines, unless there are lines typed here already. Lines
// copied from another bill and not touched since are replaced.
function linesFromBill() {
  var id = S.creditsBillId;
  var free = function () { var l = collectLines(); return !l.length || JSON.stringify(l) === S.copiedLines; };
  if (!id || id === S.copiedFrom || !free()) return;
  apiAction('bill.lines', { billId: id }).then(function (lines) {
    if (S.creditsBillId !== id || S.locked || !(lines || []).length || !free()) return;
    userLineRows().forEach(function (row) { row.remove(); });
    copyLines(lines);
    S.copiedFrom = id; S.copiedLines = JSON.stringify(collectLines());
    updateTotals(); refreshAddRow(); UNSAVED.refresh();
  }).catch(function (e) { msg(fbT('Load error: {error}', { error: e.message }), 'err'); });
}
function wireCreditsBill() {
  var el = document.getElementById('be-credits');
  var pick = function (b) { S.creditsBillId = b ? b.bill_id : null; S.creditsRef = b ? b.vendor_ref || '' : ''; S.creditsPartner = partnerKey(); if (b && !S.selectedApAccount) S.selectedApAccount = b.ap_account || null; };
  FB.dropdown.attach(el, {
    minWidth: 260,
    source: function (q) {
      q = (q || '').toLowerCase();
      return (S.creditBills || []).filter(function (b) { return String(b.vendor_ref || '').toLowerCase().includes(q); })
        .map(function (b) { return { primary: b.vendor_ref || b.bill_id.slice(0, 8), secondary: FB.util.fmtDate(b.due_date) + ' · ' + FB.util.fmtAmt(Number(b.balance_due)), data: b }; });
    },
    onPick: function (it, inp) { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); pick(it.data); linesFromBill(); UNSAVED.refresh(); }
  });
  el.addEventListener('input', function () {
    var v = el.value.trim().toLowerCase(), hits = v ? (S.creditBills || []).filter(function (b) { return String(b.vendor_ref || '').trim().toLowerCase() === v; }) : [];
    pick(hits.length === 1 ? hits[0] : null);
  });
  el.addEventListener('change', linesFromBill); // typed in full and left
  el.addEventListener('click', function () { if (!el.disabled && !FB.dropdown.isOpen()) FB.dropdown.openFull(el); });
}

// Apply credit (P, or the Apply credit button): pick open bills of the same
// vendor, currency and payables account and how much to apply to each.
// Prefilled oldest due date first, up to the open credit.
function openApplyCredit() {
  var open = Math.round((S.amount - S.amountPaid) * 100) / 100;
  if (!(open > 0.005)) { msg(fbT('This credit note has no open credit.'), 'err'); return; }
  var ccy = document.getElementById('be-ccy').value.trim().toUpperCase();
  creditableBills().then(function (bills) {
    if (!bills.length) { msg(fbT('No open bills from this vendor in {ccy} to apply the credit to.', { ccy: ccy }), 'err'); return; }
    var left = open;
    var rowsHtml = bills.map(function (b, i) {
      var bal = Number(b.balance_due);
      var pre = Math.min(bal, left); left = Math.round((left - pre) * 100) / 100;
      return '<tr><td>' + FB.util.esc(b.vendor_ref || '') + '</td><td>' + FB.util.esc(FB.util.fmtDate(b.due_date)) + '</td>'
        + '<td class="amt">' + FB.util.fmtAmt(bal) + '</td>'
        + '<td><input type="number" step="0.01" min="0" max="' + bal + '" class="ac-amt" data-bill="' + FB.util.esc(b.bill_id) + '" id="ac-amt-' + i + '" value="' + (pre > 0 ? pre.toFixed(2) : '') + '" style="width:110px;text-align:right"></td></tr>';
    }).join('');
    FB.modal.open({
      title: fbT('Apply credit'),
      body: FB.util.esc(fbT('Open credit:')) + ' <b>' + FB.util.fmtAmt(open) + ' ' + FB.util.esc(ccy) + '</b>'
        + '<table class="edit-table" style="margin-top:10px;width:100%"><thead><tr><th>' + FB.util.esc(fbT('Bill')) + '</th><th>' + FB.util.esc(fbT('Due')) + '</th><th class="amt">' + FB.util.esc(fbT('Balance')) + '</th><th>' + FB.util.esc(fbT('Apply')) + '</th></tr></thead><tbody>' + rowsHtml + '</tbody></table>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
        { label: fbT('Apply'), primary: true, onClick: function (api) {
            var allocations = Array.prototype.slice.call(document.querySelectorAll('.ac-amt'))
              .map(function (inp) { return { billId: inp.dataset.bill, amount: Number(inp.value) || 0 }; })
              .filter(function (a) { return a.amount > 0; });
            if (!allocations.length) { msg(fbT('Enter an amount for at least one bill.'), 'err'); return; }
            api.close();
            apiAction('bill.credit.apply', { creditNoteId: S.billId, allocations: allocations }).then(function (r) {
              msg(r.openCredit > 0.005 ? fbT('Applied {amount}; {open} credit still open', { amount: FB.util.fmtAmt(r.applied), open: FB.util.fmtAmt(r.openCredit) }) : fbT('Applied {amount}', { amount: FB.util.fmtAmt(r.applied) }), 'ok');
              setTimeout(function () { window.location.href = '/' + COMPANY + '/bill/' + encodeURIComponent(S.billId); }, 800);
            }).catch(function (e) { msg(fbT('Apply failed: {error}', { error: e.message }), 'err'); });
          } }
      ]
    });
  }).catch(function (e) { msg(fbT('Could not load open bills: {error}', { error: e.message }), 'err'); });
}

// Record refund (credit-notes spec §6): money the supplier paid back against
// this credit note's open credit. Bank account, date, amount (prefilled with
// the open credit).
function openRecordRefund() {
  var open = Math.round((S.amount - S.amountPaid) * 100) / 100;
  if (!(open > 0.005)) { msg(fbT('This credit note has no open credit.'), 'err'); return; }
  var banks = (S.accounts || []).filter(function (a) { return a.cf_category === 'Cash' && a.is_active !== false; });
  if (!banks.length) { msg(fbT('No bank account found (an account with cash-flow category Cash).'), 'err'); return; }
  var ccy = document.getElementById('be-ccy').value.trim().toUpperCase();
  FB.modal.open({
    title: fbT('Record refund'),
    body: FB.util.esc(fbT('Open credit:')) + ' <b>' + FB.util.fmtAmt(open) + ' ' + FB.util.esc(ccy) + '</b>'
      + '<div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;margin-top:12px;align-items:center">'
      + '<label for="rf-date">' + FB.util.esc(fbT('Date')) + ' ' + FB.util.reqStar() + '</label><input type="date" id="rf-date" value="' + FB.util.today() + '">'
      + '<label for="rf-bank">' + FB.util.esc(fbT('Bank account')) + ' ' + FB.util.reqStar() + '</label><select id="rf-bank">' + banks.map(function (a) { return '<option value="' + FB.util.esc(a.account_code) + '">' + FB.util.esc(a.account_code + ' ' + (a.account_name || '')) + '</option>'; }).join('') + '</select>'
      + '<label for="rf-amount">' + FB.util.esc(fbT('Amount ({ccy})', { ccy: ccy })) + ' ' + FB.util.reqStar() + '</label><input type="number" step="0.01" min="0" id="rf-amount" value="' + open.toFixed(2) + '">'
      + '</div>',
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Record refund'), primary: true, onClick: function (api) {
          var body = { creditNoteId: S.billId, date: document.getElementById('rf-date').value,
            bankAccount: document.getElementById('rf-bank').value, amount: Number(document.getElementById('rf-amount').value) || 0 };
          document.getElementById('rf-date').classList.toggle('req', !body.date);
          document.getElementById('rf-amount').classList.toggle('req', !(body.amount > 0));
          if (!body.date || !(body.amount > 0)) { api.error(fbT('Enter a date and an amount above zero.')); return; }
          api.close();
          apiAction('bill.credit.refund', body).then(function (r) {
            msg(r.openCredit > 0.005 ? fbT('Refund of {amount} recorded; {open} credit still open', { amount: FB.util.fmtAmt(r.refunded), open: FB.util.fmtAmt(r.openCredit) }) : fbT('Refund of {amount} recorded', { amount: FB.util.fmtAmt(r.refunded) }), 'ok');
            setTimeout(function () { window.location.href = '/' + COMPANY + '/bill/' + encodeURIComponent(S.billId); }, 800);
          }).catch(function (e) { msg(fbT('Refund failed: {error}', { error: e.message }), 'err'); });
        } }
    ]
  });
}

// x on a posted bill's header: Void or Credit (credit-notes spec §5). Paid or
// part-paid bills can't be voided, so they go straight to Credit.
function doVoidOrCredit() {
  var credit = function () { window.location.href = '/' + COMPANY + '/bill/new?credits=' + encodeURIComponent(S.billId); };
  if (S.amountPaid > 0.005) { credit(); return; }
  FB.modal.open({
    title: fbT('Void or credit this bill?'),
    body: FB.util.esc(fbT('Void if the entry was wrong: the whole bill is cancelled.')) + '<br>' + FB.util.esc(fbT('Credit if the supplier sent a credit note: opens a new credit note for this bill.')),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Credit'), onClick: function (api) { api.close(); credit(); } },
      { label: fbT('Void'), danger: true, onClick: function (api) { api.close(); doVoid(); } }
    ]
  });
}

async function prefillFromExisting(id) {
  const [bill, lines] = await Promise.all([
    apiAction('bill.get', { billId: id }),
    apiAction('bill.lines', { billId: id }),
  ]);
  S.status = bill.status || 'draft';
  S.docType = bill.doc_type === 'credit_note' ? 'credit_note' : 'bill';
  S.creditsBillId = bill.credits_bill_id || null;
  document.getElementById('be-payref').value = bill.payment_reference || '';
  try { S.payTo = bill.pay_to ? JSON.parse(bill.pay_to) : null; } catch (e) { S.payTo = null; }
  renderPayTo();
  // An opened draft is the agent's proposal: posting it is your approval.
  if (S.status === 'draft') { var pb = document.getElementById('be-post'); if (pb) pb.textContent = fbT('Approve & post'); }
  S.amount = Number(bill.amount || 0);
  S.amountPaid = Number(bill.amount_paid || 0);
  S.dueDateRaw = bill.due_date || null;
  // Recently-viewed for the search empty-state dropdown (global-search-spec.md
  // §2.1) — ported from bill-detail.js (Stage 4, 2026-09-06); was missing
  // here entirely, since bill-edit.js previously only ever showed drafts.
  if (window.FB && FB.search && FB.search.pushRecent) {
    FB.search.pushRecent({ type: 'bill', id: id,
      label: (bill.partner_name || '') + (bill.vendor_ref ? ' ' + bill.vendor_ref : ''),
      route: '/bill/' + encodeURIComponent(id) });
  }
  document.getElementById('be-partner-name').value = bill.partner_name || '';
  S.selectedPartnerId = bill.partner_id || null;  // bills-partner-fk-spec §4.2 — preserve link on re-save
  document.getElementById('be-date').value = (bill.date || '').slice(0, 10);
  document.getElementById('be-due').value = (bill.due_date || bill.date || '').slice(0, 10);
  document.getElementById('be-ref').value = bill.vendor_ref || '';
  document.getElementById('be-ccy').value = bill.currency || '';
  S.selectedApAccount = bill.ap_account || null;
  document.getElementById('be-memo').value = bill.description || '';
  // Per-VAT-code override map (bill.get enriches drafts with it from
  // draft_lines, and posted bills with the VAT as booked) — seeds computeAutoLines()'s first pass, before any
  // .bl-auto DOM row exists to read dataset.stated off of.
  S.vatAmountsStated = (VAT_ON && bill.vat_amounts_stated) ? bill.vat_amounts_stated : null;
  (lines || []).forEach(l => addLine({
    description: l.description || '',
    expense_account: l.account_code || '',
    amount: l.amount || '',
    vat_code: l.vat_code || '',
    wht_code: l.wht_code || '',
    // A center on the whole bill counts for each line without one.
    cost_center: l.cost_center || (l.profit_center ? '' : bill.cost_center) || '',
    profit_center: l.profit_center || (l.cost_center ? '' : bill.profit_center) || '',
  }));
  // A VAT total stated for the whole bill (read from the invoice) has no field
  // here: kept while the amounts and VAT codes are as they were.
  S.vatStatedTotal = S.status === 'draft' && Number(bill.vat_amount) > 0 ? Number(bill.vat_amount) : null;
  S.vatStatedFor = vatBasis(collectLines());
  if (!(lines || []).length) addLine({});
  await loadExistingAttachments();
  updateAttachIcon();
}

// ── Locked mode (2026-09-06, bill-edit/bill-detail merge Stage 2) ──────────
// Once a bill is anything other than 'draft', its lines are a posted
// accounting record — editing them after the fact means editing history,
// which is exactly what void/reversal exist to handle correctly instead.
// vendor_ref and due_date stay live-editable (ported from bill-detail.js's
// meta-strip: saveRef/saveDueDate), auto-saving via bill.update — there is
// no explicit "save" step left once locked, so the Save button and the
// draft/post machinery (commitBill, the 'a' and line-delete verbs) all
// become no-ops. Journal trail and Void are Stage 3, not here yet.
function applyLockedMode() {
  S.locked = true;
  // Posted-vs-draft visual language (docs/UI.md Components): flatten the
  // header to plain text via the shared component, same treatment as
  // journal-voucher.js's locked header — previously this just fell back to
  // the browser's default greyed-out disabled box.
  var gridHeader = document.querySelector('.be-grid-header');
  if (gridHeader) gridHeader.classList.add('fb-locked-fields');
  document.getElementById('be-lines-wrap').classList.add('be-lines-locked');
  ['be-partner-name', 'be-date', 'be-ccy', 'be-memo'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.disabled = true;
  });
  document.querySelectorAll('#be-lines-body .bl-row input, #be-lines-body .bl-row select').forEach(function (el) {
    el.disabled = true;
  });
  // Posted: a line can't be taken away, not on screen either.
  document.querySelectorAll('#be-lines-body .be-line-x').forEach(function (el) { el.disabled = true; el.style.display = 'none'; });
  document.querySelectorAll('#be-lines-body .bl-row input.bl-debit, #be-lines-body .bl-row input.bl-credit').forEach(function (el) {
    if (el.value) setAmt(el, parseFloat(el.value));
  });
  var addRowBtn = document.getElementById('be-add-row-btn');
  if (addRowBtn) addRowBtn.style.display = 'none';
  var postBtn = document.getElementById('be-post');
  if (postBtn) postBtn.style.display = 'none';
  var refEl = document.getElementById('be-ref');
  var dueEl = document.getElementById('be-due');
  if (S.status === 'void') {
    // updateBill refuses any edit once void — match that server truth
    // instead of offering fields that will just error on save.
    if (refEl) refEl.disabled = true;
    if (dueEl) dueEl.disabled = true;
    var prV = document.getElementById('be-payref'); if (prV) prV.disabled = true;
  } else {
    if (refEl) refEl.addEventListener('change', function () { saveMetaField('vendor_ref', refEl.value.trim()); });
    if (dueEl) dueEl.addEventListener('change', function () { saveMetaField('due_date', dueEl.value); });
    // Payment reference stays editable on a posted bill (you often need it
    // when paying later); a wrong OCR check digit saves with a warning.
    var prEl = document.getElementById('be-payref');
    if (prEl) prEl.addEventListener('change', function () { saveMetaField('payment_reference', prEl.value.trim()); });
  }
  // Void (Stage 3, 2026-09-06) — same guard the server enforces: only a
  // 'posted' bill with nothing paid toward it can be voided (any amount
  // paid, 'paid', or 'void' are all refused). 'partial' is no longer a
  // stored status (2026-09-15) — a partly-paid bill is still 'posted', so
  // amountPaid is the check now, not status alone (same fix as
  // payables-bills.js's voidBill()).
  if (S.status === 'posted' && S.amountPaid <= 0.005) {
    var voidBtn = document.getElementById('be-void');
    if (voidBtn) { voidBtn.style.display = ''; voidBtn.onclick = doVoid; }
  }
  if (!isCreditNote() && (S.status === 'posted' || S.status === 'paid')) {
    var creditBtn = document.getElementById('be-credit');
    if (creditBtn) { creditBtn.style.display = ''; creditBtn.onclick = function () { window.location.href = '/' + COMPANY + '/bill/new?credits=' + encodeURIComponent(S.billId); }; }
  }
  if (isCreditNote() && S.status === 'posted' && (S.amount - S.amountPaid) > 0.005) {
    var applyBtn = document.getElementById('be-apply');
    if (applyBtn) { applyBtn.style.display = ''; applyBtn.onclick = openApplyCredit; }
    var refundBtn = document.getElementById('be-refund');
    if (refundBtn) { refundBtn.style.display = ''; refundBtn.onclick = openRecordRefund; }
  }
  // JE ref (2026-09-06) — only ever populated once locked.
  loadJournalRef();
  // Amount Paid/Due (Stage 4, 2026-09-06, ported from bill-detail.js) —
  // payment progress, distinct from the Net/Gross totals computed from the
  // lines above. Status badge itself is updateStatusBadge()'s job now (row 1
  // of the header grid, not here) — called from init regardless of locked
  // state, so no need to duplicate it in this function.
  var cardsEl = document.getElementById('be-amount-cards');
  if (cardsEl) {
    cardsEl.style.display = '';
    document.getElementById('be-amount-paid').textContent = FB.util.fmtAmt(S.amountPaid);
    document.getElementById('be-amount-due').textContent = FB.util.fmtAmt(S.amount - S.amountPaid);
  }
}

// Ported from bill-detail.js, extended (2026-09-11) to also cover the
// not-yet-posted case — statusBadge() now runs unconditionally from init
// (row 1 of the header grid, Status column), not only from applyLockedMode().
// Every OTHER label still corresponds to a locked bill and keeps the 🔒
// (posted-vs-draft visual language, docs/UI.md Components): a second,
// non-color-dependent signal that the record can no longer be edited —
// "Unposted" carries no lock since the bill is still fully editable.
function statusBadge(status, dueDate) {
  var today = FB.util.today();
  // 'partial' is no longer a stored status (2026-09-15) — payment progress
  // shows via the Outstanding column on the Bills list; here Overdue is
  // purely a due-date flag on an open bill, matching payables-bills.js's
  // statusBadge().
  // A credit note has no payment date: never overdue.
  var isOverdue = status === 'posted' && !isCreditNote() && dueDate && String(dueDate).slice(0, 10) < today;
  if (isOverdue) return '<span class="badge badge-danger">🔒 ' + FB.util.esc(fbT('Overdue')) + '</span>';
  if (status === 'posted')  return '<span class="badge badge-info">🔒 ' + FB.util.esc(fbT('Open')) + '</span>';
  if (status === 'paid')    return '<span class="badge badge-success">🔒 ' + FB.util.esc(fbT('Paid')) + '</span>';
  if (status === 'void')    return '<span class="badge badge-neutral">🔒 ' + FB.util.esc(fbT('Void')) + '</span>';
  if (!status || status === 'draft') return '<span class="badge badge-neutral">' + FB.util.esc(fbT('Unposted')) + '</span>';
  return '<span class="badge badge-neutral">🔒 ' + FB.util.esc(status || '') + '</span>';
}
function updateStatusBadge() {
  var badge = document.getElementById('be-status-badge');
  if (badge) badge.innerHTML = statusBadge(S.status, S.dueDateRaw);
}

function doVoid() {
  FB.modal.open({
    title: fbT('Void this bill?'),
    body: fbT('The journal entry will be auto-reversed.'),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Void bill'), danger: true, onClick: function (api) {
          api.close();
          var btn = document.getElementById('be-void');
          btn.disabled = true;
          apiAction('bill.void', { billId: S.billId })
            .then(function () { UNSAVED.end(); window.location.href = '/' + COMPANY + '/payables'; })
            .catch(function (e) { btn.disabled = false; msg(e.message, 'err'); });
        } }
    ]
  });
}

// x on the header of a saved draft (2026-11-23): delete the draft. Only
// saved drafts — a new bill has nothing stored, and posted bills are voided
// (reversed), never deleted.
function doDeleteDraft() {
  FB.modal.open({
    title: fbT('Delete this draft bill?'),
    body: fbT('The draft and its lines are removed. Nothing has been posted, so no journal entry is affected.'),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Delete draft'), danger: true, onClick: function (api) {
          api.close();
          apiAction('bill.draft.delete', { billId: S.billId })
            .then(function () { UNSAVED.end(); window.location.href = '/' + COMPANY + '/payables'; })
            .catch(function (e) { msg(e.message, 'err'); });
        } }
    ]
  });
}

// W on a posted, part-paid bill (2026-11-23): close the remainder with
// bill.write_off (DR AP / CR the Write-off account). Mirrors writeOffBill()
// in payables-bills.js; the materiality threshold is server-side.
function doWriteOff() {
  var outstanding = S.amount - S.amountPaid;
  FB.modal.open({
    title: fbT('Write off the remaining balance?'),
    body: FB.util.esc(fbT('Close the remaining {amount} on this bill with no payment. A journal entry is posted to the Write-off account. Amounts above the write-off threshold (Settings → Bookkeeping) are refused.', { amount: FB.util.fmtAmt(outstanding) })),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Write off'), danger: true, onClick: function (api) {
          api.close();
          apiAction('bill.write_off', { billId: S.billId })
            .then(function () { window.location.reload(); })
            .catch(function (e) { msg(fbT('Write-off failed: {error}', { error: e.message }), 'err'); });
        } }
    ]
  });
}

// JE ref link (2026-09-06, replaces the old full journal-trail table —
// per owner: the line items already show the same Account/Debit/Credit
// info the trail table repeated; the doc-no link was the only thing it had
// that the line items don't. One or more batches (e.g. the original post
// plus a void-reversal) each get their own link, deduped by batch_id.
function loadJournalRef() {
  apiAction('journal.list', { billId: S.billId, sortBy: 'date', sortDir: 'ASC' }).then(function (entries) {
    var el = document.getElementById('be-je-ref');
    if (!el) return;
    var seen = {}, refs = [];
    (entries || []).forEach(function (e) {
      var bId = e.batch_id || 'default';
      if (seen[bId]) return;
      seen[bId] = true;
      refs.push('<a class="be-journal-ref-link" href="/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(bId) + '">' + FB.util.esc(e.reference || bId) + '</a>');
    });
    el.innerHTML = refs.length ? FB.util.esc(fbT('JE:')) + ' ' + refs.join(', ') : '';
  }).catch(function () {
    var el = document.getElementById('be-je-ref');
    if (el) el.textContent = '';
  });
}

// Live-save a single header field once locked (partial update — bill.update
// only touches fields it's given, so no need to resend the others).
function saveMetaField(field, value) {
  if (!S.billId) return;
  var payload = { billId: S.billId };
  payload[field] = value;
  apiAction('bill.update', payload)
    .then(function (r) { if (r && r.warning) msg(fbT('Saved — {warning}', { warning: r.warning }), 'warn'); else msg(fbT('Saved'), 'ok'); })
    .catch(function (e) { msg(e.message, 'err'); });
}

// ── Header wiring (dropdowns + partner defaults) ─────────────────────────────
function wireHeader() {
  FB.dropdown.attach(document.getElementById('be-partner-name'), {
    minWidth: 260,
    source: q => {
      q = (q || '').toLowerCase();
      return S.partners.filter(v => (v.name || '').toLowerCase().includes(q))
        .map(v => ({ primary: v.name, secondary: v.default_currency || '', data: v }));
    },
    onPick: (it, inp) => {
      inp.value = it.primary;
      const v = it.data;
      if (v.payment_terms_days) {
        const d = document.getElementById('be-date').value;
        if (d) {
          const due = new Date(d); due.setUTCDate(due.getUTCDate() + Number(v.payment_terms_days)); // UTC throughout: a local day is an hour short at the clock change
          document.getElementById('be-due').value = due.toISOString().slice(0, 10);
        }
      }
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      // After the event: the listener below clears both when the name changes.
      S.selectedPartnerId = v.partner_id || null;  // bills-partner-fk-spec §4.2
      S.selectedApAccount = v.default_ap_account || null;  // §1.4 — carried silently
      fillSupplierDefaults(); fillCurrency(); loadCreditBills();
    },
  });
  const ccy = document.getElementById('be-ccy');
  attachCcy(ccy);
  // One typed or picked here stays when the supplier changes. It starts filled
  // in, so the click that enters it selects it, for typing to replace.
  let entered = false;
  ccy.addEventListener('input', () => { delete ccy.dataset.auto; });
  ccy.addEventListener('mousedown', () => { entered = document.activeElement !== ccy; });
  ccy.addEventListener('click', () => { if (entered) ccy.select(); entered = false; });
  // bills-partner-fk-spec §4.2.4: if user types/edits the name without picking
  // from the dropdown, clear the stored partner_id — same free-text behavior as §0.2.
  const _partnerInput = document.getElementById('be-partner-name');
  if (_partnerInput) _partnerInput.addEventListener('input', () => {
    // A name typed in full is that supplier, as if picked from the list.
    const typed = _partnerInput.value.trim().toLowerCase();
    const hits = typed ? S.partners.filter(v => (v.name || '').trim().toLowerCase() === typed) : [];
    S.selectedPartnerId = hits.length === 1 ? hits[0].partner_id || null : null;
    S.selectedApAccount = hits.length === 1 ? hits[0].default_ap_account || null : null;
  });
  // Typed in full and left: the same defaults as when picked.
  if (_partnerInput) _partnerInput.addEventListener('change', () => { fillSupplierDefaults(); fillCurrency(); loadCreditBills(); });
  ccy.addEventListener('change', loadCreditBills);
  wireCreditsBill();
}
function attachCcy(input) {
  FB.dropdown.attach(input, {
    source: q => {
      q = (q || '').toLowerCase();
      return S.currencies.filter(c => c.code.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q))
        .map(c => ({ primary: c.code, secondary: c.name, data: c }));
    },
    onPick: (it, inp) => { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); },
  });
}
function attachAcct(input) {
  FB.dropdown.attach(input, {
    minWidth: 280,
    source: q => {
      q = (q || '').toLowerCase();
      return S.accounts.filter(a => a.account_code.toLowerCase().includes(q) || (a.account_name || '').toLowerCase().includes(q))
        .map(a => ({ primary: a.account_code, secondary: a.account_name, data: a }));
    },
    onPick: (it, inp) => { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); },
  });
}
function attachVat(sel) {
  FB.dropdown.attach(sel, {
    minWidth: 220,
    source: q => {
      q = (q || '').toLowerCase();
      return [{ vat_code: '', description: 'none', rate: 0 }].concat(S.vatCodes)
        .filter(v => (v.vat_code || '').toLowerCase().includes(q) || (v.description || '').toLowerCase().includes(q))
        .map(v => ({ primary: v.vat_code || '—', secondary: v.description || '', data: v }));
    },
    onPick: (it, inp) => {
      inp.value = it.data.vat_code;
      inp.dataset.rate = it.data.rate != null ? it.data.rate : (it.data.rate_percent || 0);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    },
  });
}
function attachWht(input) {
  FB.dropdown.attach(input, {
    minWidth: 220,
    source: q => {
      q = (q || '').toLowerCase();
      return [{ wht_code: '', description: 'none', rate: 0 }].concat(S.whtCodes)
        .filter(w => (w.wht_code || '').toLowerCase().includes(q) || (w.description || '').toLowerCase().includes(q))
        .map(w => ({ primary: w.wht_code || '—', secondary: w.description || '', data: w }));
    },
    onPick: (it, inp) => { inp.value = it.data.wht_code; inp.dispatchEvent(new Event('input', { bubbles: true })); },
  });
}
function attachCenter(input) {
  FB.dropdown.attach(input, {
    minWidth: 180,
    source: q => {
      q = (q || '').toLowerCase();
      return S.centers.filter(c => c.center_type === 'Cost' && c.is_active !== false)
        .filter(c => c.center_id.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q))
        .map(c => ({ primary: c.center_id, secondary: c.name, data: c }));
    },
    onPick: (it, inp) => { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); },
  });
}

// ── Lines ───────────────────────────────────────────────────────────────────
function renderLinesHeader() {
  // c.cls carried onto the header cell too (not just the body input) so
  // column-specific CSS — the Debit/Credit right-align rule — can target
  // the header the same way it targets the input. Skipped for 'del' (label
  // is '' anyway) — its cls (be-line-x) names a button recipe, not a column.
  document.getElementById('be-lines-header').innerHTML =
    activeColumns().map(c => '<div class="bl-cell' + (c.id === 'del' ? '' : ' ' + c.cls) + '">' + FB.util.esc(c.label) + (c.id === 'acct' || c.id === (isCreditNote() ? 'credit' : 'debit') ? '&nbsp;' + FB.util.reqStar() : '') + '</div>').join('');
}
function applyGridColumns() {
  document.getElementById('be-lines-wrap').style.setProperty('--bl-cols', computeWideColumns());
}
function renderCell(col, data) {
  var inner;
  switch (col.id) {
    case 'desc':   inner = '<input class="bl-desc" value="' + FB.util.escAttr(data.description || '') + '">'; break;
    case 'acct':   inner = '<input class="bl-acct" data-hint="account" value="' + FB.util.escAttr(data.expense_account || '') + '" autocomplete="off">'; break;
    // The amount is a debit on a bill, a credit on a credit note; the other
    // column stays blank on a user line.
    case 'debit':
    case 'credit':
      inner = (col.id === 'credit') === isCreditNote()
        ? '<input class="bl-amt ' + col.cls + '" type="number" step="0.01" min="0" value="' + (data.amount !== '' && data.amount != null ? data.amount : '') + '">'
        : '<input class="' + col.cls + '" type="number" value="" disabled tabindex="-1">';
      break;
    case 'vat':    inner = '<input class="bl-vat" data-hint="vat" data-hint-dir="purchase" value="' + FB.util.escAttr(data.vat_code || '') + '" autocomplete="off" placeholder="—">'; break;
    case 'wht':    inner = '<input class="bl-wht" data-hint="wht" value="' + FB.util.escAttr(data.wht_code || '') + '" autocomplete="off" placeholder="—">'; break;
    case 'cc':     inner = '<input class="bl-cc" data-hint="center" value="' + FB.util.escAttr(data.cost_center || '') + '" autocomplete="off">'; break;
    case 'del':    inner = '<button class="be-line-x" type="button" title="delete line" aria-label="Delete line">×</button>'; break;
    default:
      throw new Error('renderCell: no case for column "' + col.id + '" — add one before enabling it in LINE_COLUMNS.');
  }
  return '<div class="bl-cell">' + inner + '</div>';
}
// The supplier's usual cost center, while it can be used. Like the account, it
// fills empty lines and follows a change of supplier; one the user typed stays.
function supplierCenter() {
  if (!CENTERS_ON) return '';
  const v = S.partners.find(x => x.partner_id === S.selectedPartnerId);
  const id = v && v.default_cost_center;
  return id && S.centers.some(c => c.center_id === id && c.center_type === 'Cost' && c.is_active !== false) ? id : '';
}
// The supplier's usual expense account, while it can be used.
function supplierAccount() {
  const v = S.partners.find(x => x.partner_id === S.selectedPartnerId);
  const code = v && v.default_expense_account;
  return code && S.accounts.some(a => a.account_code === code && a.is_active !== false) ? code : '';
}
function fillSupplierDefaults() {
  const usual = { '.bl-acct': supplierAccount(), '.bl-cc': supplierCenter() };
  userLineRows().forEach(row => Object.keys(usual).forEach(sel => {
    const i = row.querySelector(sel);
    if (i && (!i.value.trim() || i.value === i.dataset.auto)) { i.value = usual[sel]; i.dataset.auto = usual[sel]; }
  }));
}
// The supplier's currency, or else the company's (what an empty one is booked as).
function fillCurrency() {
  const i = document.getElementById('be-ccy');
  if (!FX_ON || (i.value.trim() && i.value !== i.dataset.auto)) return;
  const v = S.partners.find(x => x.partner_id === S.selectedPartnerId);
  i.value = i.dataset.auto = (v && v.default_currency) || BASE_CCY;
}
function addEmptyLine() {
  const row = addLine({});
  fillSupplierDefaults();
  return row;
}
function addLine(data) {
  const container = document.getElementById('be-lines-body');
  const cols = activeColumns();
  const row = document.createElement('div');
  row.className = 'bl-row';
  const g1 = cols.filter(c => c.tier === 1).map(c => renderCell(c, data)).join('');
  const g2 = cols.filter(c => c.tier === 2).map(c => renderCell(c, data)).join('');
  // A profit center has no field here: kept while the cost center is as it was.
  row.dataset.pc = data.profit_center || '';
  row.dataset.pcFor = data.cost_center || '';
  row.innerHTML = '<div class="bl-group">' + g1 + '</div><div class="bl-group">' + g2 + '</div>';
  // New rows go before the auto-generated VAT/WHT/total rows, which must
  // always stay last (renderAutoLines() re-appends them on every edit).
  const firstAuto = container.querySelector('.bl-auto');
  if (firstAuto) container.insertBefore(row, firstAuto); else container.appendChild(row);
  attachAcct(row.querySelector('.bl-acct'));
  if (VAT_ON) attachVat(row.querySelector('.bl-vat'));
  if (WHT_ON) attachWht(row.querySelector('.bl-wht'));
  if (CENTERS_ON) attachCenter(row.querySelector('.bl-cc'));
  row.querySelector('.be-line-x').onclick = () => { row.remove(); updateTotals(); refreshAddRow(); };
  row.querySelectorAll('input').forEach(i => i.addEventListener('input', () => { updateTotals(); refreshAddRow(); }));
  refreshAddRow();
  return row;
}
function vatRateOf(code) {
  const v = S.vatCodes.find(x => x.vat_code === code);
  return v ? Number(v.rate != null ? v.rate : (v.rate_percent || 0)) : 0;
}
function userLineRows() { return document.querySelectorAll('#be-lines-body .bl-row:not(.bl-auto)'); }
// An amount in a line: a number to edit, or on a posted bill text in the
// company's own format ("1 000,00"), with the number kept beside it.
function setAmt(el, n) {
  if (!S.locked) { el.value = n ? n.toFixed(2) : ''; return; }
  el.type = 'text'; el.dataset.num = n || 0; el.value = n ? FB.util.fmtAmt(n) : '';
}
function amtOf(el) { return parseFloat(el.dataset.num !== undefined ? el.dataset.num : el.value) || 0; }
function lastLineHasData() {
  const rows = userLineRows();
  if (!rows.length) return false;
  const last = rows[rows.length - 1];
  return !!(last.querySelector('.bl-desc').value.trim() || last.querySelector('.bl-amt').value);
}
function refreshAddRow() {
  const el = document.getElementById('be-add-row-btn');
  const has = lastLineHasData();
  el.disabled = !has;
}
document.getElementById('be-add-row-btn').onclick = () => {
  if (!lastLineHasData()) return;
  const row = addEmptyLine();
  row.querySelector('.bl-desc').focus();
};

// ── Totals + auto-generated lines (bill-line-item-grid-spec.md) ─────────────
// User-entered lines only — the auto-generated VAT/WHT/total rows below
// (.bl-auto) are computed output, never sent back as "lines" to the server.
function collectLines() {
  // A line holding only the supplier's usual account is still an empty line.
  return Array.from(userLineRows()).filter(row => {
    const a = row.querySelector('.bl-acct');
    return !(a.dataset.auto && a.value === a.dataset.auto && !row.querySelector('.bl-desc').value.trim() && !row.querySelector('.bl-amt').value);
  }).map(row => ({
    description: row.querySelector('.bl-desc').value.trim(),
    expense_account: row.querySelector('.bl-acct').value.trim(),
    amount: amtOf(row.querySelector('.bl-amt')),
    vat_code: (function(){ var s = row.querySelector('.bl-vat'); return s ? (s.value.trim() || '') : ''; })(),
    wht_code: (function(){ var w = row.querySelector('.bl-wht'); return w ? (w.value.trim() || '') : ''; })(),
    cost_center: (function(){ var c = row.querySelector('.bl-cc'); return c ? (c.value.trim() || null) : null; })(),
    profit_center: (function(){ var c = row.querySelector('.bl-cc'); return c && c.value.trim() === row.dataset.pcFor ? (row.dataset.pc || null) : null; })(),
  })).filter(l => l.description || l.amount || l.expense_account);
}
// Reads back a supplier-stated override already sitting in an auto VAT row's
// amount input (marked via dataset.stated by wireAutoRow's listener) so
// rebuilding the row on every keystroke doesn't clobber what the user typed.
// Before that row exists at all (first render after loading an existing
// draft), falls back to S.vatAmountsStated — restored from bill.get.
function statedOverride(key) {
  const input = document.querySelector('.bl-auto[data-key="' + key + '"] .bl-auto-amt');
  if (input) return (input.dataset.stated === '1' && input.value !== '') ? (parseFloat(input.value) || 0) : null;
  if (S.vatAmountsStated && key.indexOf('vat:') === 0) {
    const v = S.vatAmountsStated[key.slice(4)];
    return (v !== undefined && v !== null && v !== '' && !isNaN(Number(v))) ? Number(v) : null;
  }
  return null;
}
function computeAutoLines() {
  const lines = collectLines();
  const net = lines.reduce((s, l) => s + l.amount, 0);
  const std = {}, rc = {}, wht = {}, stdOrder = [], rcOrder = [], whtOrder = [];
  lines.forEach(l => {
    if (l.vat_code) {
      const v = S.vatCodes.find(x => x.vat_code === l.vat_code);
      if (v) {
        const amt = Math.round(l.amount * vatRateOf(l.vat_code) * 100) / 100;
        const bucket = v.is_reverse_charge ? rc : std;
        const order = v.is_reverse_charge ? rcOrder : stdOrder;
        if (!(l.vat_code in bucket)) { order.push(l.vat_code); bucket[l.vat_code] = { v, amt: 0 }; }
        bucket[l.vat_code].amt += amt;
      }
    }
    if (WHT_ON && l.wht_code) {
      const w = S.whtCodes ? S.whtCodes.find(x => x.wht_code === l.wht_code) : null;
      if (w) {
        const amt = Math.round(l.amount * Number(w.rate) * 100) / 100;
        if (!(l.wht_code in wht)) { whtOrder.push(l.wht_code); wht[l.wht_code] = { w, amt: 0 }; }
        wht[l.wht_code].amt += amt;
      }
    }
  });
  const rows = [];
  let stdTotal = 0;
  stdOrder.forEach(code => {
    const entry = std[code];
    if (!entry.amt) return;
    const stated = statedOverride('vat:' + code);
    const debit = stated !== null ? stated : entry.amt;
    stdTotal += debit;
    rows.push({ key: 'vat:' + code, account: entry.v.vat_account_input, label: code + ': ' + (entry.v.description || code), debit, credit: 0, editable: !S.locked, stated: stated !== null });
  });
  rcOrder.forEach(code => {
    const entry = rc[code];
    if (!entry.amt) return;
    rows.push({ key: 'rc-dr:' + code, account: entry.v.vat_account_input, label: fbT('Input {tax} RC — {code}', { tax: TAX_LABEL, code: code }), debit: entry.amt, credit: 0, editable: false });
    rows.push({ key: 'rc-cr:' + code, account: entry.v.vat_account_output, label: fbT('Output {tax} RC — {code}', { tax: TAX_LABEL, code: code }), debit: 0, credit: entry.amt, editable: false });
  });
  let whtTotal = 0;
  whtOrder.forEach(code => {
    const entry = wht[code];
    if (!entry.amt) return;
    whtTotal += entry.amt;
    rows.push({ key: 'wht:' + code, account: entry.w.wht_account, label: fbT('WHT — {code}', { code: code }), debit: 0, credit: entry.amt, editable: false });
  });
  // No "Total" row (2026-09-11, retired per owner) — the bill's gross
  // amount now lives in the header grid's row 1 (Amount, read-only), lent
  // straight from the Bills table's own Amount column instead of repeating
  // it as one more line in the grid.
  // A credit note is booked the other way round (bills.js mirrors every line).
  if (isCreditNote()) rows.forEach(r => { const d = r.debit; r.debit = r.credit; r.credit = d; });
  return { rows, net, stdTotal, whtTotal, gross: Math.round((net + stdTotal) * 100) / 100 };
}
function autoRowCells(r) {
  const cols = activeColumns();
  const cell = c => {
    var inner;
    switch (c.id) {
      case 'desc':   inner = '<span class="bl-auto-label">' + FB.util.esc(r.label) + '</span>'; break;
      case 'acct':   inner = '<input class="bl-acct" data-hint="account" value="' + FB.util.escAttr(r.account || '') + '" disabled tabindex="-1">'; break;
      case 'debit':
      case 'credit':
        inner = '<input class="' + c.cls + (r.editable && (c.id === 'credit') === isCreditNote() ? ' bl-auto-amt" step="0.01" min="0"' : '" disabled tabindex="-1"') + ' type="number" value="' + (r[c.id] ? r[c.id].toFixed(2) : '') + '">';
        break;
      case 'del':    inner = ''; break;
      default:       inner = ''; // vat/wht/cc: blank on every auto row (spec §8)
    }
    return '<div class="bl-cell">' + inner + '</div>';
  };
  const g1 = cols.filter(c => c.tier === 1).map(cell).join('');
  const g2 = cols.filter(c => c.tier === 2).map(cell).join('');
  return '<div class="bl-group">' + g1 + '</div><div class="bl-group">' + g2 + '</div>';
}
function wireAutoRow(row, r) {
  if (!r.editable) return;
  const input = row.querySelector('.bl-auto-amt');
  input.title = fbT('Supplier-stated {tax} for this code — pre-filled computed; edit to match the supplier invoice; clear to return to computed', { tax: TAX_LABEL });
  input.addEventListener('input', function () {
    input.dataset.stated = input.value !== '' ? '1' : '';
    updateTotals();
  });
}
function updateAutoRowCells(row, r) {
  const acctInput = row.querySelector('.bl-acct');
  if (acctInput) acctInput.value = r.account || '';
  setAmt(row.querySelector('.bl-debit'), r.debit);
  setAmt(row.querySelector('.bl-credit'), r.credit);
  const stated = row.querySelector('.bl-auto-amt');
  if (stated) stated.style.color = stated.dataset.stated === '1' ? 'var(--warning)' : '';
  const label = row.querySelector('.bl-auto-label');
  if (label) label.textContent = r.label;
}
// Reconciles .bl-auto rows against freshly computed data without destroying
// the DOM node the user is actively typing into — a naive full rebuild on
// every keystroke would steal focus from an in-progress VAT override edit.
function renderAutoLines(rows) {
  const container = document.getElementById('be-lines-body');
  const existingByKey = {};
  container.querySelectorAll('.bl-auto').forEach(el => { existingByKey[el.dataset.key] = el; });
  const seen = {};
  rows.forEach(r => {
    seen[r.key] = true;
    let row = existingByKey[r.key];
    if (!row) {
      row = document.createElement('div');
      row.className = 'bl-row bl-auto';
      row.dataset.key = r.key;
      row.innerHTML = autoRowCells(r);
      if (S.locked) updateAutoRowCells(row, r);
      wireAutoRow(row, r);
      if (r.stated) { const di = row.querySelector('.bl-auto-amt'); if (di) { di.dataset.stated = '1'; di.style.color = 'var(--warning)'; } }
    } else if (!row.contains(document.activeElement)) {
      updateAutoRowCells(row, r);
    }
    container.appendChild(row); // moves (not recreates) — re-establishes order, keeps focus
  });
  Object.keys(existingByKey).forEach(key => { if (!seen[key]) existingByKey[key].remove(); });
}
function collectVatAmountsStated() {
  const map = {};
  document.querySelectorAll('.bl-auto .bl-auto-amt').forEach(input => {
    if (input.dataset.stated === '1' && input.value !== '') {
      const code = input.closest('.bl-auto').dataset.key.slice('vat:'.length);
      map[code] = parseFloat(input.value) || 0;
    }
  });
  return map;
}
function updateTotals() {
  const auto = computeAutoLines();
  renderAutoLines(auto.rows);
  var amtEl = document.getElementById('be-amount');
  if (amtEl) amtEl.value = FB.util.fmtAmt(auto.gross);
  var whtEl = document.getElementById('be-tot-wht');
  var payEl = document.getElementById('be-tot-payable');
  if (whtEl) whtEl.textContent = FB.util.fmtAmt(auto.whtTotal);
  if (payEl) payEl.textContent = FB.util.fmtAmt(auto.gross - auto.whtTotal);
}

// ── Gather + validate ───────────────────────────────────────────────────────
function vatBasis(lines) { return JSON.stringify(lines.map(l => [l.amount, l.vat_code])); }
function gatherBill() {
  const lines = collectLines();
  return {
    bill_id: S.billId || undefined,
    partner_name: document.getElementById('be-partner-name').value.trim(),
    partner_id: S.selectedPartnerId || null,  // bills-partner-fk-spec §4.2
    date: document.getElementById('be-date').value,
    due_date: document.getElementById(isCreditNote() ? 'be-date' : 'be-due').value,
    vendor_ref: document.getElementById('be-ref').value.trim(),
    currency: document.getElementById('be-ccy').value.trim().toUpperCase() || undefined,
    ap_account: S.selectedApAccount || undefined,
    description: document.getElementById('be-memo').value.trim() || undefined,
    vat_amounts_stated: VAT_ON ? collectVatAmountsStated() : undefined,
    vat_amount_stated: VAT_ON && S.vatStatedTotal && vatBasis(lines) === S.vatStatedFor ? S.vatStatedTotal : undefined,
    lines: lines,
    // NO amount — server computes (P2-4)
    doc_type: S.docType,
    credits_bill_id: isCreditNote() ? (S.creditsBillId || null) : null,
    payment_reference: document.getElementById('be-payref').value.trim() || null,
    pay_to: S.payTo || null,   // as captured from the invoice; kept on re-save
  };
}
function validateClient(bill, forPost) {
  const missing = [];
  document.querySelectorAll('.req').forEach(el => el.classList.remove('req'));
  const mark = id => { document.getElementById(id).classList.add('req'); };
  if (!bill.partner_name) { missing.push(fbT('Partner')); mark('be-partner-name'); }
  if (!bill.date) { missing.push(fbT('Date')); mark('be-date'); }
  if (forPost) {
    if (!bill.vendor_ref) { missing.push(fbT('Reference')); mark('be-ref'); }
    const first = userLineRows()[0];
    if (!bill.lines.length) missing.push(fbT('at least one line'));
    else {
      bill.lines.forEach((l, i) => { if (!l.expense_account) missing.push(fbT('Account on line {n}', { n: i + 1 })); });
      userLineRows().forEach(row => { const a = row.querySelector('.bl-acct'); if (!a.value.trim() && (row.querySelector('.bl-desc').value.trim() || row.querySelector('.bl-amt').value)) a.classList.add('req'); });
    }
    if (!bill.lines.some(l => l.amount > 0)) { if (bill.lines.length) missing.push(fbT('an amount above zero')); if (first) first.querySelector('.bl-amt').classList.add('req'); }
    // bill-post-payment-consolidation-spec.md §5: aligned with payables-bills.js's
    // billValidateBuf, which already requires both of these for a save.
    if (isCreditNote() && !S.creditsBillId && document.getElementById('be-credits').value.trim()) { missing.push(fbT('an open bill from this supplier in Original bill, or leave it empty')); mark('be-credits'); }
    if (!bill.due_date) { missing.push(fbT('Due')); mark('be-due'); }
    else if (bill.due_date < bill.date) { missing.push(fbT('a due date on or after the bill’s date')); mark('be-due'); }
  }
  return missing;
}

// ── Dirty tracking (snapshot after load + after each save) ──────────────────
// Choosing bill or credit note is nothing to lose by itself.
function formState() { return JSON.stringify(Object.assign(gatherBill(), { doc_type: null })); }
function takeSnapshot() { S.savedSnapshot = formState(); UNSAVED.refresh(); }
// Files added but not uploaded yet count too.
function isDirty() { return formState() !== S.savedSnapshot || S.stagedFiles.length > 0; }
// "Unsaved changes" beside the title, and a question before leaving.
const UNSAVED = FB.unsaved('be-dirty', () => !!S.savedSnapshot && !S.locked && isDirty());

// ── Save / post ─────────────────────────────────────────────────────────────
async function saveDraft(quiet) {
  if (S.saving) return null;
  const bill = gatherBill();
  const empty = !bill.partner_name && !bill.lines.length;
  if (empty) { if (!quiet) msg(fbT('Nothing to save — bill is empty'), 'err'); return null; }
  const missing = validateClient(bill, false);
  if (missing.length) { msg(fbT('Missing: {fields}', { fields: missing.join(', ') }), 'err'); return null; }
  S.saving = true;
  msg(fbT('Saving…'));
  try {
    const r = await apiAction('bill.draft.save', { bill });
    S.billId = r.billId;
    const failed = await uploadStaged();
    takeSnapshot();
    // Kept in the list, so saving again retries them.
    if (failed.length) { msg(fbT('These files were not saved: {files}. Try again.', { files: failed.join(', ') }), 'err'); return null; }
    if (!quiet) msg(fbT('Draft saved'), 'ok');
    return r.billId;
  } catch (e) {
    msg(e.message, 'err');
    return null;
  } finally { S.saving = false; }
}

// Duplicate check before posting (2026-12-02): an exact match (same vendor
// + invoice number) stops here with the reason (the server would refuse
// it anyway); a similar one (same vendor and net amount within 7 days)
// asks before posting. Resolves true to go ahead.
function confirmNotDuplicate(bill) {
  var net = (bill.lines || []).reduce(function (t, l) { return t + (Number(l.amount) || 0); }, 0);
  return apiAction('bill.duplicates', { bill: {
    partner_id: bill.partner_id, partner_name: bill.partner_name, vendor_ref: bill.vendor_ref,
    net_amount: Math.round(net * 100) / 100, date: bill.date, doc_type: bill.doc_type, exclude_bill_id: S.billId || '',
    payment_reference: bill.payment_reference, pay_to: bill.pay_to,
  } }).then(function (d) {
    var line = function (x) { return FB.util.esc(x.vendor_ref || '(no ref)') + ' · ' + FB.util.esc(FB.util.fmtDate(x.date)) + ' · ' + FB.util.fmtAmt(Number(x.amount)) + ' ' + FB.util.esc(x.currency || ''); };
    if (d && d.exact && d.exact.length) {
      msg(docLabel() + ' ' + (bill.vendor_ref || '') + ' from ' + bill.partner_name + ' is already recorded (' + FB.util.fmtDate(d.exact[0].date) + '). Void that one first if this replaces it.', 'err');
      return false;
    }
    // The payment details are asked about here too: said only after posting,
    // the page was gone before anyone could read it.
    var warns = (d && d.warnings) || [], similar = (d && d.similar) || [];
    S.toldWarnings = warns;
    if (!similar.length && !warns.length) return true;
    return new Promise(function (resolve) {
      FB.modal.open({
        title: similar.length ? fbT('Possible duplicate') : fbT('Check before posting'),
        body: warns.map(function (w) { return FB.util.esc(w) + '<br>'; }).join('') + (warns.length ? '<br>' : '') + (!similar.length ? '' : FB.util.esc(fbTn('This vendor already has {n} document with the same net amount within a week:|This vendor already has {n} documents with the same net amount within a week:', similar.length)) + '<br>'
          + similar.map(line).join('<br>') + '<br><br>') + FB.util.esc(fbT('Post this one anyway?')),
        buttons: [
          { label: fbT('Cancel'), onClick: function (api) { api.close(); resolve(false); } },
          { label: fbT('Post anyway'), primary: true, onClick: function (api) { api.close(); resolve(true); } }
        ]
      });
    });
  }).catch(function () { return true; }); // the check is advisory; the server still blocks exact duplicates
}

async function postBill() {
  if (S.saving) return;
  const bill = gatherBill();
  const missing = validateClient(bill, true);
  if (missing.length) { msg(fbT('Missing: {fields}', { fields: missing.join(', ') }), 'err'); return; }
  if (!(await confirmNotDuplicate(bill))) return;
  // Edits to a reopened draft are saved first; if that fails, nothing is
  // posted (saveDraft says why). It must run before S.saving is set: it stops
  // when a save is already running, and the edits were lost that way.
  if (S.billId && isDirty() && !(await saveDraft(true))) return;
  S.saving = true;
  msg(fbT('Posting…'));
  try {
    let res;
    if (S.billId) {
      res = await apiAction('bill.draft.post', { billId: S.billId });
    } else {
      res = await apiAction('bill.create', { bill });
      // The bill is posted: from here its files are saved with it.
      S.billId = res.billId;
      const failed = await uploadStaged();
      if (failed.length) {
        UNSAVED.end();
        document.getElementById('be-post').disabled = true;
        msg(fbT('Posted, but these files were not saved: {files}. Attach them again.', { files: failed.join(', ') }), 'err');
        setTimeout(() => { window.location.href = '/' + COMPANY + '/bill/' + encodeURIComponent(S.billId); }, 4000);
        return;
      }
    }
    takeSnapshot();
    // What was asked about before posting isn't said again.
    const news = ((res && res.warnings) || []).filter(w => (S.toldWarnings || []).indexOf(w) < 0);
    const warns = news.length ? ' — ⚠ ' + news.join('; ') : '';
    var appliedNote = (res && res.applied && res.applied.applied) ? ' — ' + fbT('{amount} applied to the bill', { amount: FB.util.fmtAmt(res.applied.applied) }) : '';
    // Cash method: approval books nothing; the cost is booked when paid.
    if (res && res.booked === false) appliedNote += ' — ' + fbT('cash method: its cost is booked when it is paid');
    msg((bill.bill_id ? fbT('{doc} approved and posted', { doc: docLabel() }) : fbT('{doc} posted', { doc: docLabel() })) + appliedNote + warns, warns ? 'warn' : 'ok');
    // Something new to read: stay until the person leaves. It is posted, so
    // nothing here can be changed or posted again.
    if (warns) {
      S.locked = true;
      document.querySelectorAll('.be-grid-header input, #be-lines-body input, #be-lines-body button, #be-add-row-btn, #be-post, #be-doctype').forEach(x => { x.disabled = true; });
      return;
    }
    setTimeout(() => { window.location.href = '/' + COMPANY + '/payables'; }, 900);
  } catch (e) {
    let m = e.message;
    if ((e.en + ' ' + e.message).includes('AP account is required')) m += ' — ' + fbT('set a payables account on the supplier’s card, or set Default to ‘AP’ on an account in Accounting → Chart of Accounts.');
    msg(m, 'err');
  } finally { S.saving = false; }
}

// q = quit (no save). Dirty → confirm discard (same guard as Partners).
// Locked bills have nothing pending — vendor_ref/due_date already auto-save
// on change — so there's no dirty-check left to run.
// Return-context (ported from bill-detail.js's escape handler, Stage 4,
// 2026-09-06 — ap-aging-drilldown-spec.md §6): drilled in from AP Aging with
// ?from=ap-aging&asof=&ccy= → back to that report at the same as-of date/
// currency, not a reset default. Anything else falls through to Payables.
function returnUrl() {
  var params = new URLSearchParams(window.location.search);
  if (params.get('from') === 'ap-aging') {
    var asof = params.get('asof') || '';
    var ccy = params.get('ccy') || '';
    var url = '/' + COMPANY + '/reports?t=ap-aging&end=' + encodeURIComponent(asof);
    if (ccy) url += '&ccy=' + encodeURIComponent(ccy);
    return url;
  }
  return '/' + COMPANY + '/payables';
}

function quitEditor() {
  if (S.locked) { window.location.href = returnUrl(); return; }
  if (!isDirty()) { window.location.href = returnUrl(); return; }
  FB.askDiscard(function () { UNSAVED.end(); window.location.href = returnUrl(); });
}


// ── Attachments (2026-09-11: icon + modal, borrowing Inbox's source-document
// badge concept — underlagBadge/showSourceDocs in inbox.js) instead of an
// always-open bordered box. Staged until first save — or, once locked,
// uploaded immediately since there's no "save" step left to stage them for.
// Click routing (per owner): zero attachments → skip the modal entirely and
// go straight to the file picker; one or more → open the modal (list +
// remove + an "add another" row), same split Inbox doesn't need (it never
// uploads, only views) but the icon itself borrows its look. ────────────────
function wireAttachIcon() {
  document.getElementById('be-attach-icon-btn').onclick = function () {
    const count = S.stagedFiles.length + S.existingAttachments.length;
    if (count === 0) { document.getElementById('be-file').click(); return; }
    openAttachmentsModal();
  };
}
document.getElementById('be-file').addEventListener('change', (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  if (S.locked) { files.forEach(uploadAttachmentNow); return; }
  files.forEach(f => S.stagedFiles.push(f));
  refreshAttachModal();
});
async function uploadAttachmentNow(file) {
  const fd = new FormData();
  fd.append('companyId', COMPANY);
  fd.append('entityType', 'bill');
  fd.append('entityId', S.billId);
  fd.append('file', file);
  try {
    const r = await fetch('/api/upload', { method: 'POST', body: fd });
    if (!r.ok) throw new Error(file.name);
    await loadExistingAttachments();
    refreshAttachModal();
  } catch (e) { msg(fbT('Upload failed: {error}', { error: e && e.message || e }), 'err'); }
}
// Returns the names of files that could not be saved (they stay staged).
async function uploadStaged() {
  if (!S.billId || !S.stagedFiles.length) return [];
  const failed = [];
  for (const f of S.stagedFiles) {
    const fd = new FormData();
    fd.append('companyId', COMPANY);
    fd.append('entityType', 'bill');
    fd.append('entityId', S.billId);
    fd.append('file', f);
    const r = await fetch('/api/upload', { method: 'POST', body: fd }).catch(() => null);
    if (!r || !r.ok) failed.push(f);
  }
  S.stagedFiles = failed;
  await loadExistingAttachments();
  updateAttachIcon();
  return failed.map(f => f.name);
}
async function loadExistingAttachments() {
  if (!S.billId) { S.existingAttachments = []; return; }
  try { S.existingAttachments = await apiAction('attachment.list', { entityType: 'bill', entityId: S.billId }) || []; }
  catch (e) { S.existingAttachments = []; }
}
function updateAttachIcon() {
  const count = S.stagedFiles.length + S.existingAttachments.length;
  const countEl = document.getElementById('be-attach-count');
  if (countEl) countEl.textContent = count ? String(count) : '';
  const btn = document.getElementById('be-attach-icon-btn');
  if (btn) btn.classList.toggle('has-files', count > 0);
}
// Staged (not-yet-uploaded) rows have no attachment_id yet, so they can't
// use FB.attachments.rowHtml (which links to /api/attachments/<id>) — kept
// bespoke, but built from the exact same .fb-attach-row/.fb-att-*  classes
// (see the CSS block) so a staged row and an uploaded row read identically
// apart from the "staged" tag and the disabled download link.
function stagedRowHtml(f, i) {
  return '<div class="fb-attach-row" data-staged-i="' + i + '">'
    + '<span class="fb-att-icon">📄</span>'
    + '<span class="fb-att-link" style="color:var(--text-muted)">' + FB.util.esc(f.name) + '</span>'
    + ' <span class="fb-att-meta">staged — uploads on save</span>'
    + '<button class="fb-att-del" data-staged-i="' + i + '" title="Remove" aria-label="Remove">×</button>'
    + '</div>';
}
// Already-uploaded rows use the shared FB.attachments.rowHtml (fb-attachments.js)
// — the exact same row Inbox's source-document modal renders (per owner:
// "open popup ... exactly like on inbox"), not a page-local reimplementation.
function renderAttachModalBody() {
  const rows = S.stagedFiles.map(stagedRowHtml).join('')
    + S.existingAttachments.map(a => FB.attachments.rowHtml(a)).join('');
  return (rows || FB.attachments.emptyHtml(fbT('No attachments yet')))
    // + Add attachment row (2026-09-06, retires A) — fb-list add-row parity.
    + '<div class="fb-attach-row be-attach-add"><button type="button" class="be-attach-add-btn" data-onclick="fbClickId(\\'be-file\\')">+ Add attachment</button></div>';
}
function wireAttachModalButtons() {
  const el = document.getElementById('be-attach-modal-body');
  if (!el) return;
  el.querySelectorAll('button.fb-att-del[data-staged-i]').forEach(b => b.onclick = () => { S.stagedFiles.splice(Number(b.dataset.stagedI), 1); refreshAttachModal(); });
  // A posted bill's documents are kept (the server refuses the delete;
  // Inbox/Settings/Documents pass, 2026-12-07): no delete button once locked.
  el.querySelectorAll('button.fb-att-del[data-att-id]').forEach(b => {
    if (S.locked) { b.remove(); return; }
    b.onclick = () => deleteExistingAttachment(b.dataset.attId);
  });
}
function refreshAttachModal() {
  const el = document.getElementById('be-attach-modal-body');
  if (el) { el.innerHTML = renderAttachModalBody(); wireAttachModalButtons(); }
  updateAttachIcon();
}
function openAttachmentsModal() {
  FB.modal.open({
    title: fbT('Attachments'),
    body: '<div id="be-attach-modal-body">' + renderAttachModalBody() + '</div>',
    buttons: [{ label: fbT('Close'), onClick: function (api) { api.close(); } }]
  });
  wireAttachModalButtons();
}

// FB.modal is single, app-wide (see fb-core.js) — opening the confirm dialog
// below closes the attachments modal that triggered it, same as any other
// modal-from-modal call in this codebase (there's no nesting). Just refresh
// the header icon's count; the attachments modal itself is gone by the time
// this resolves.
function deleteExistingAttachment(attachmentId) {
  FB.modal.open({
    title: fbT('Remove attachment?'),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Remove'), danger: true, onClick: function (api) {
          api.close();
          apiAction('attachment.delete', { attachmentId })
            .then(async () => { await loadExistingAttachments(); updateAttachIcon(); })
            .catch(e => msg(e.message, 'err'));
        } }
    ]
  });
}

// w commits — always posts (the Draft toggle was removed 2026-09-06, per
// owner: users never save drafts manually anymore). The Save button
// mirrors it exactly (same function, not a second path).
// Locked (2026-09-06): nothing left to commit — vendor_ref/due_date already
// auto-save, lines are frozen, and the Save button itself is hidden.
function commitBill() { if (S.locked) return; return postBill(); }
function isDraft() { return !!S.billId && S.status === 'draft'; }

// ── Buttons + keys ──────────────────────────────────────────────────────────
document.getElementById('be-save').onclick = () => quitEditor();
document.getElementById('be-post').onclick = () => commitBill();

// ── FB.form (K3, keyboard-ux-spec §8) — the one form machine; this page ──
// declares config + verbs only. Zones: header grid → attachments → lines table.
// The page starts in NORMAL; user presses i/Enter to edit a cell.
var beForm = FB.form.create({
  formId: 'bill-edit',
  zones: [
    { id: 'header', rows: function () { return [typeRow(), document.querySelector('.be-grid-header')].filter(Boolean); } },
    // Attachments (2026-09-11): a single button cell — the 📎 icon itself —
    // that opens the attachments modal (openAttachmentsModal, wired via
    // wireAttachIcon). Managing what's inside (add/delete) is mouse-only in
    // the modal now, same as Inbox's own source-document viewer this
    // borrows from; there's no longer a list of keyboard-navigable rows here.
    { id: 'attachments', rows: function () { var b = document.getElementById('be-attach-icon-btn'); return b ? [b] : []; },
      cells: function (rowEl) { return [rowEl]; } },
    { id: 'lines',  rows: function () {
        return Array.from(document.querySelectorAll('#be-lines-body .bl-row'));
      },
      cells: function (rowEl) {
        return Array.prototype.slice.call(rowEl.querySelectorAll('input,select,button'))
          .filter(function (el) { return !el.disabled && el.type !== 'hidden'; });
      } },
    // The buttons under the lines, so Tab reaches them after the last field.
    { id: 'actions', rows: function () {
        return [document.getElementById('be-add-row-btn'), document.getElementById('be-post'), document.getElementById('be-save')]
          .filter(function (el) { return el && !el.disabled && el.offsetParent !== null; });
      },
      cells: function (el) { return [el]; } },
  ],
  verbs: {
    // The when guard (not an early return) carries "lines are frozen once posted"
    // (2026-09-06), so the ? overlay hides these verbs on a locked bill.
    add: { key: 'n', hint: 'new line', when: function () { return !S.locked; }, run: function (api) {
      var row = addEmptyLine();
      updateTotals();
      // bill-line-item-grid-spec.md (2026-09-06): the auto-generated VAT/WHT/
      // total rows now live in the same zone, pinned last by addLine()'s
      // insertBefore — "last row" is no longer the just-added line, so find
      // it by identity instead of assuming it's at zoneRows(2).length - 1.
      var idx = Array.prototype.indexOf.call(api.zoneRows(2), row);
      api.moveTo(2, idx >= 0 ? idx : api.zoneRows(2).length - 1, 0, true);
    } },
    delete: { key: 'x', hint: 'delete',
      // Auto-generated rows (bill-line-item-grid-spec.md) aren't deletable —
      // they're computed output, not a real line — so x is inert on them
      // rather than removing-then-immediately-regenerating one. Lines-only
      // now (2026-09-11) — the attachments zone is a single button cell
      // (open the modal), nothing there for x to delete any more.
      when: function (api) {
        if (S.locked || api.cur().z !== 2) return false;
        var row = api.zoneRows(2)[api.cur().r];
        return api.cur().r > 0 && row && !row.classList.contains('bl-auto');
      },
      run: function (api) {
        if (S.locked) return;   // 2026-09-06: lines are frozen once posted
        var row = api.zoneRows(2)[api.cur().r];
        if (!row) return;
        row.remove(); updateTotals(); refreshAddRow(); api.refresh();
      } },
    // w commits the open form (2026-12-01): posts a new bill, and on a draft
    // (only the agent makes drafts) "approve & post" — opening the draft and
    // pressing w is your approval. One key for both; y stays in the review
    // queues (Inbox, Bills list) where you approve without opening.
    write: { key: 'w', hint: 'post', when: function () { return !S.locked && !isDraft(); }, run: function () { commitBill(); } },
    // Same verb, draft wording — FB.form takes one binding per verb, so the
    // draft case is the extraBinding below.
    // No dedicated key any more — Esc in NORMAL invokes this directly
    // (fb-form.js unifies the Esc doctrine: INSERT Esc exits a field edit,
    // NORMAL Esc exits the whole form). 'q' is retired.
    quit: { hint: 'quit', run: function () { quitEditor(); } }
  },
  extraBindings: function (api) {
    return [
      // x on the header zone acts on the whole bill — same "x means
      // something bigger on the header" pattern as journal-voucher's
      // reversal entry (owner, 2026-11-23):
      //   saved draft            → delete it (bill.draft.delete, confirm);
      //   posted, nothing paid   → void = auto-reversing journal entry;
      //   new (/bill/new, not saved yet: S.billId null), paid, part-paid,
      //   void                   → nothing.
      // Never collides with the generic delete verb's x, which only matches
      // z===2 (lines), never z===0 (header) or z===1 (attachments).
      { key: 'x', mode: 'NORMAL', hint: 'delete draft',
        when: function () { return !!S.billId && S.status === 'draft' && api.cur().z === 0; },
        run: doDeleteDraft },
      // x on a posted bill's header asks Void or Credit (Credit only once
      // anything is paid); on a credit note it voids, while none is applied.
      { key: 'x', mode: 'NORMAL', hint: 'void or credit',
        when: function () { return !isCreditNote() && S.status === 'posted' && S.amountPaid <= 0.005 && api.cur().z === 0; },
        run: doVoidOrCredit },
      { key: 'x', mode: 'NORMAL', hint: 'credit',
        when: function () { return !isCreditNote() && (S.status === 'posted' || S.status === 'paid') && S.amountPaid > 0.005 && api.cur().z === 0; },
        run: doVoidOrCredit },
      { key: 'x', mode: 'NORMAL', hint: 'void (reverse)',
        when: function () { return isCreditNote() && S.status === 'posted' && S.amountPaid <= 0.005 && api.cur().z === 0; },
        run: doVoid },
      // w on an agent's draft: approve & post (see the write verb above).
      { key: 'w', mode: 'NORMAL', hint: 'approve & post',
        when: function () { return !S.locked && isDraft(); },
        run: function () { commitBill(); } },
      // P pays a posted bill with a balance left (2026-12-01, same as the
      // Payables list): New Payment scoped to this bill.
      { key: 'P', mode: 'NORMAL', hint: 'apply credit',
        when: function () { return !!S.billId && isCreditNote() && S.status === 'posted' && (S.amount - S.amountPaid) > 0.005; },
        run: openApplyCredit },
      { key: 'P', mode: 'NORMAL', hint: 'pay',
        when: function () { return !!S.billId && !isCreditNote() && S.status === 'posted' && (S.amount - S.amountPaid) > 0.005; },
        run: function () { window.location.href = '/' + COMPANY + '/payment/new?billId=' + encodeURIComponent(S.billId); } },
      // W writes off the remaining balance of a posted, part-paid bill
      // (2026-11-23, same verb as the Payables list). Part-paid bills can't
      // be voided; the server enforces the write-off threshold and its refusal
      // names the amounts.
      { key: 'W', mode: 'NORMAL', hint: 'write off remainder',
        when: function () { return !isCreditNote() && S.status === 'posted' && S.amountPaid > 0.005 && (S.amount - S.amountPaid) > 0.005; },
        run: doWriteOff },
    ];
  }
});
})();
<\/script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handleBillPage };
