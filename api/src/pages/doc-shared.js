'use strict';
/**
 * freeBooks — the look bills and customer invoices share: the form (header
 * grid, line grid) and the list (Payables → Bills, Receivables → Invoices).
 * One copy, so the two can't drift apart. Used inside a page's <style>.
 */
const DOC_FORM_CSS = `  /* Header fields (2026-09-11): each field is sized to what it holds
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
  .be-partner-link { display:block; padding:5px 7px; font-size:0.8125rem; font-weight:500; line-height:1.2; text-transform:none; color:var(--accent-text); text-decoration:none; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .be-partner-link:hover { text-decoration:underline; }
  .be-journal-ref-link:hover { text-decoration:underline; }
  /* Status badge (shared .badge component, common.css) — lives in the
     header grid's row 1 now (2026-09-11), not next to the h1; see
     updateStatusBadge(). */
  .be-amount-cards { display:flex; gap:16px; font-size:0.8125rem; margin-top:10px; }
  .header { display:flex; justify-content:space-between; align-items:flex-start; }
`;

/** The list's styles for the table with this id. */
const docListCss = (id) => LIST_CSS.replaceAll('#bills-table', '#' + id);
const LIST_CSS = `  /* Page header — h1 + the Bills-tab stat strip share the row (was a plain
     block, common.css default; needs flex now that it carries a second
     child). Hoisted out of the KPI cards that used to sit below the tab
     strip (Bills-only) — same underlying numbers (billsTabJS's
     computeKpis(), unchanged), just repositioned + only visible while the
     Bills tab is active, toggled by showTab() below. Nothing about the
     data fetch changes: bills load eagerly at page init regardless of
     which tab is showing, so toggling this strip's [hidden] attribute is a
     pure CSS operation, never a re-fetch. */
  /* The stat-strip must NEVER participate in .header's own height — an
     in-flow flex sibling did, twice (first align-items:center nudged the
     h1 down since the strip was taller; then a flex-start + padding-top
     "fix" kept the h1's own text aligned but let the now-taller .header
     box itself grow past Inbox's h1-only height, pushing the tab strip
     and table down instead — same bug moved one level down, still caught
     by comparing against Inbox). position:absolute removes it from flow
     entirely: .header's height is h1's alone, on every page, at every
     viewport width the h1's own clamp() can produce — not a value tuned
     to fit at one measured width. */
  .header { position:relative; }
  .stat-strip { position:absolute; right:0; top:50%; transform:translateY(-50%); display:flex; align-items:center; gap:22px; }
  .stat-item { display:flex; flex-direction:column; align-items:flex-end; gap:2px; }
  .stat-label { font-size:0.6875rem; color:var(--text-faint); font-weight:600; text-transform:uppercase; letter-spacing:.05em; }
  .stat-value { font-size:1rem; font-weight:700; color:var(--text); font-variant-numeric:tabular-nums; }
  .stat-value.overdue { color:var(--danger); }
  .stat-sep { width:1px; height:30px; background:var(--border); }
  /* [hidden] vs. this element's own display:flex — equal specificity, later
     stylesheet wins the tie unless paired explicitly (docs/UI.md — the
     #agent-warn precedent). */
  .stat-strip[hidden] { display:none; }

  /* Table card */
  /* Borderless, flush on the page — matches Inbox's table (no wrapping
     card). Per-cell border-bottom row separators were already identical
     between the two (both 1px solid var(--border)); the only real
     difference was this outer 1px + 8px-radius card frame, which Inbox's
     .jrnl-table never had (confirmed via computed-style comparison, not
     just visual impression — the header/body cell backgrounds were
     already the same var(--bg) on both, no banding to account for). */
  .table-card { overflow:visible; }
  .data-table { width:100%; border-collapse:collapse; font-size:0.8125rem; table-layout:fixed; }
  /* Sticky thead: now a shared common.css rule (.data-table/.edit-table/
     .jrnl-table thead th) — this page's own copy retired 2026-09-16. */
  /* Dense by default (docs/UI.md Purpose: scanning volume beats looking
     nicer with fewer rows visible) — matches the .jrnl-table/.edit-table
     row height Inbox uses. Comfortable is the escape hatch for the avatar/
     badge breathing room this table's roomy-by-default padding used to
     force on everyone; scoped to #bills-table (this file's only .data-table
     user) rather than folded into common.css's shared comfortable-density
     rule, which targets the OTHER archetype and already assumes a 4px/6px
     dense base — this table's own base moved to match. */
  .data-table th { text-align:left; font-size:0.75rem; color:var(--text-muted); text-transform:uppercase; background:var(--bg); border-bottom:1px solid var(--border); padding:6px 6px; }
  .data-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; color:var(--text); }
  :root[data-density="comfortable"] #bills-table th,
  :root[data-density="comfortable"] #bills-table td { padding:8px 12px; }
  .data-table tbody tr:last-child td { border-bottom:none; }
  .data-table tbody tr:hover td { background:var(--bg); }
  /* Suppress hover when keyboard was last input or in INSERT mode */
  .data-table tbody.kb-active tr:hover td,
  .data-table tbody.insert-mode tr:hover td { background:inherit !important; }
  /* nav-row-focus persists through hover regardless (standard cursor tint —
     common.css; renamed from this page's old bespoke .bill-row-focus). */
  .data-table tbody tr.nav-row-focus:hover td { background: rgba(61, 100, 148, 0.18) !important; }
  .data-table tbody.kb-active tr.nav-row-focus:hover td,
  .data-table tbody.insert-mode tr.nav-row-focus:hover td { background: rgba(61, 100, 148, 0.18) !important; }
  .data-table tbody tr.nav-row-focus[data-draft="true"]:hover td,
  .data-table tbody.kb-active tr.nav-row-focus[data-draft="true"]:hover td,
  .data-table tbody.insert-mode tr.nav-row-focus[data-draft="true"]:hover td { background: rgba(61, 100, 148, 0.35) !important; }
  .data-table tbody tr[data-url] { cursor:pointer; }

  /* Sortable/filterable column headers */
  .data-table th.sortable { cursor:pointer; user-select:none; }
  .data-table th.sortable:hover { background:var(--bg); }
  .th-inner { display:flex; align-items:center; gap:4px; position:relative; }
  .th-sort { font-size:0.6875rem; color:var(--text); width:12px; text-align:center; flex-shrink:0; }
  .th-sort:empty { display:none; } /* no reserved gap: header label stays flush with cell content */
  /* The ≡ filter affordance is the framework's .fb-filter-btn (common.css) —
     the bespoke .th-filter-btn spans were deleted 2026-07-24 (double icon). */
  /* Amount and Balance: the figures end where their heading does, left of ≡
     (28px = the heading's 6px + ≡ and its gap). */
  #bills-table td[data-field="amount"], #bills-table td[data-field="outstanding"], #bills-table td.draft-total-amount,
  #bills-table tr[data-child-of]:not(.row-editing) td.amt { padding-right:28px; }
  /* Column weights (P1-3 density pass, agreed 2026-07-21; CCY widened 7→9%
     2026-07-22 — at 7% the corner-pinned filter icon overlapped the "CCY"
     label at ≤1400px viewports). Partner is information-dense; CCY only needs
     a 3-letter code + header affordances. */
  #bills-table col.col-partner { width:15%; }
  #bills-table col.col-date   { width:10%; }
  #bills-table col.col-due    { width:10%; }
  #bills-table col.col-ref    { width:13%; }
  #bills-table col.col-amount { width:13%; }
  #bills-table col.col-outstanding { width:12%; }
  #bills-table col.col-ccy    { width:8%; }
  #bills-table col.col-status { width:10%; }
  /* ACTIONS: the framework's trailing row-actions <td> (fb-list.js rowHtml —
     every parent row, tree or not), home of the hover ✓ pay / ≈ write-off
     chips. An explicit 9% (≈100px), so the tracks sum to exactly 100% in both
     states. It used to be an auto "remainder" column, but visibility:collapse
     on CCY shrinks the table by CCY's track, which took the remainder with it
     (Actions measured 11px with one currency), so the chips wrapped and the
     row grew on hover (2026-11-30). A fixed 4% was too narrow for the chips
     (2026-10-04). */
  #bills-table col.col-actions { width:9%; }
  /* CCY collapsed: redistribute its 8% so the non-Actions columns still sum
     to 91% (partner +5, ref +1, amount +1, status +1). */
  #bills-table.single-ccy col.col-partner { width:20%; }
  #bills-table.single-ccy col.col-date   { width:10%; }
  #bills-table.single-ccy col.col-due    { width:10%; }
  #bills-table.single-ccy col.col-ref    { width:14%; }
  #bills-table.single-ccy col.col-amount { width:14%; }
  #bills-table.single-ccy col.col-outstanding { width:12%; }
  #bills-table.single-ccy col.col-status { width:11%; }
  /* Conditional CCY: column hidden when all visible bills share one currency.
     visibility:collapse on the <col> is the spec'd mechanism — the column's
     space is reclaimed WITHOUT breaking column-track mapping (display:none on
     th/td would slide later columns into the wrong track). The th also gets
     visibility:hidden: Chrome leaks the absolutely-positioned filter icon out
     of the collapsed column (it painted over the STATUS label). */
  #bills-table.single-ccy col.col-ccy { visibility: collapse; width:0; }
  #bills-table.single-ccy th[data-col="currency"] { visibility: hidden; }
  /* Chrome leaks the collapsed track's cell text (width 0, paint remains) —
     hide the cells too. data-field (not nth-child): column order is cfg-owned. */
  #bills-table.single-ccy td[data-field="currency"] { visibility: hidden; }
  /* No row has anything to do: no Actions column, the same way as CCY. */
  #bills-table.no-actions col.col-actions { visibility: collapse; width:0; }
  #bills-table.no-actions th:last-child, #bills-table.no-actions td.row-actions { visibility: hidden; }
  /* Partner avatar */
  .partner-cell { display:inline-flex; align-items:center; gap:10px; }
  /* One line per row (docs/UI.md — Overflow): text cells cut with an
     ellipsis and show the full value on hover (title=). Amounts, dates and
     badges are sized to fit instead. Partner: the fold caret (14px) and the
     selection checkbox or its empty slot (19px, FB.list cfg.select) share
     the cell, so the name gets the rest. */
  #bills-table td[data-field="partner_name"],
  #bills-table td[data-field="vendor_ref"],
  #bills-table td.child-desc { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  #bills-table .partner-cell { max-width:calc(100% - 33px); vertical-align:middle; }
  #bills-table .partner-cell > :last-child { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  /* Rounded square, not a circle — matches the topbar's identity-mark shape
     language (.tb-mark company avatar, .tb-icon-btn icons: both border-
     radius 5px). A circular avatar was a one-off shape introduced only
     here; the app doesn't otherwise use circles for identity marks. */
  /* 24px, not 32px — at the dense row height this table now shares with
     Inbox, a 32px avatar (+ 8px top/bottom cell padding = 40px) was the
     single thing forcing every row taller than Inbox's (measured: 41px
     rows here vs Inbox's ~34px, ~20% fewer rows fitting on screen for the
     same viewport height). 24px lets the row's badge/text content — the
     same height on both tables already — set the row height instead. */
  .avatar { width:24px; height:24px; border-radius:5px; display:inline-flex; align-items:center; justify-content:center; font-size:0.625rem; font-weight:700; color:var(--on-accent); flex-shrink:0; }

  /* Link */
  .ref-link { color:var(--accent-text); text-decoration:none; font-weight:500; }
  .ref-link:hover { text-decoration:underline; }

  .overdue-date { color:var(--danger); font-weight:600; }

  /* Pagination */
  .pagination-row { display:flex; justify-content:space-between; align-items:center; padding:14px 18px; border-top:1px solid var(--border); font-size:0.8125rem; color:var(--text-muted); }
  .page-btns { display:flex; gap:4px; align-items:center; }
  .page-btn { padding:5px 11px; border:1px solid var(--border); border-radius:5px; background:var(--surface); cursor:pointer; font-size:0.75rem; color:var(--text); }
  .page-btn:hover { background:var(--bg); }
  .page-btn.active { background:var(--accent); color:var(--on-accent); border-color:var(--accent); }
  .page-btn:disabled { opacity:.4; cursor:default; }
  /* .tabs/.tab/.tab-panel now in common.css (2026-09-09) — this page's own
     tighter spacing matches Inbox's precedent (its one deliberate deviation
     from the 24px common.css default), so the header/tabs/table starting
     y-position lines up exactly between the two pages. */
  .tabs { margin-bottom:20px; }

  .edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  .edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  .edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:middle; }
  .edit-table input[type=text], .edit-table select { width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; }

  /* Tree table — child rows */
  .child-row td { background:var(--bg); border-bottom:1px solid var(--border); color:var(--text-muted); padding:14px 18px; font-size:0.8125rem; }
  .child-ccy { font-size:0.75rem; color:var(--text-muted); text-align:center; }
  .child-row td.child-desc { padding-left:60px; color:var(--text-muted); position:relative; }

  /* Vertical stepper line — connects parent avatar down through child rows.
     var(--border) replaces the old #d0d0d0/#444 pair — no [data-theme="dark"]
     override needed, the token already adapts. */
  .child-row td.child-desc::before {
    content:'';
    position:absolute;
    left:34px;             /* aligned with parent avatar center (18px padding + 16px) */
    top:0;
    bottom:0;
    width:1px;
    background:var(--border);
  }
  /* Last child: vertical line stops at middle, horizontal connector points to text */
  .child-row:last-child td.child-desc::before { bottom:50%; }
  .child-row:last-child td.child-desc::after {
    content:'';
    position:absolute;
    left:34px;
    top:50%;
    width:18px;
    height:1px;
    background:var(--border);
  }

`;

/** A partner's name is the link to their page, everywhere it is plain text;
 *  Esc there comes back to `back` (partner-edit.js backTo). */
const PARTNER_LINK_JS = `
function partnerHref(id, back, customer) {
  return '/' + encodeURIComponent(COMPANY) + '/partner/' + encodeURIComponent(id) + '?' + (customer ? 'role=customer&' : '') + 'back=' + encodeURIComponent(back);
}
// A locked bill or invoice: the name field becomes the link.
function linkPartnerField(input, id, back, customer) {
  if (!id || !input || input.hidden) return;
  var a = document.createElement('a');
  a.className = 'be-partner-link'; a.href = partnerHref(id, back, customer); a.textContent = input.value;
  input.hidden = true; input.insertAdjacentElement('afterend', a);
}
`;

/** The list's name cell: initials on a colour that follows from the name. */
const PARTNER_CELL_JS = `${PARTNER_LINK_JS}
var AVATAR_COLORS = ['var(--avatar-1)','var(--avatar-2)','var(--avatar-3)','var(--avatar-4)','var(--avatar-5)','var(--avatar-6)','var(--avatar-7)','var(--avatar-8)'];
function partnerCell(name, href) {
  if (!name) return '<span style="color:var(--text-faint)">—</span>';
  var initials = name.trim().split(/\\s+/).map(function(w){ return w[0]; }).slice(0,2).join('').toUpperCase();
  var color = AVATAR_COLORS[Math.abs(hashStr(name)) % AVATAR_COLORS.length];
  return '<div class="partner-cell">'
    + '<span class="avatar" style="background:' + color + '">' + esc(initials) + '</span>'
    + (href ? '<a class="ref-link" href="' + esc(href) + '" title="' + esc(name) + '" data-onclick="event.stopPropagation()">' + esc(name) + '</a>' : '<span>' + esc(name) + '</span>')
    + '</div>';
}

function hashStr(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
`;

module.exports = { DOC_FORM_CSS, docListCss, PARTNER_CELL_JS, PARTNER_LINK_JS };
