'use strict';
// ── Route registry — the single source of truth for app navigation ──────────
// K1 (keyboard-nav program). Every app route lives here once. Three consumers
// share this table so they can never drift:
//   1. sidebar        — api/src/pages/common.js navBar() renders the sidebar
//                       anchors from the entries where sidebar:true.
//   2. g-prefix map   — api/public/fb-core.js reads window.FB_ROUTES (injected
//                       by navBar) and maps gKey letters → routes.
//   3. ? help overlay  — api/public/fb-core.js help.open() reads
//                       window.FB_ROUTES and renders g-key destinations
//                       as NAV rows (#149; relocated from : palette).
//
// Entry shape:
//   {
//     key:          string   — stable section id (sidebar active-state match,
//                              usage-tracking section, palette dedupe id)
//     route:        string   — route template; ':company' is the company segment
//                              placeholder (e.g. '/:company/bank'). Absolute
//                              company-less routes set absolute:true.
//     label:        string   — human label (sidebar text + palette 'Go to …')
//     icon:         string|null — sidebar glyph (null for non-sidebar routes)
//     sidebar:      bool     — render in the sidebar nav?
//     gKey:         string|null — go-to-map letter (e.g. 'b' for bank) or null.
//                              Non-sidebar routes get null.
//     palette:      bool     — surface as a 'Go to …' palette row?
//     absolute:     bool     — company-less route (e.g. /setup/new-company)
//     needs:        'invoicing'|undefined — left out of FB_ROUTES unless the
//                              company has that part turned on.
//     newItem:      { label, route }|undefined — what bare `n` creates on this
//                              page when no list/form/page hook binds `n`
//                              itself (fb-core.js _pageNew, 2026-11-30).
//     dateRelevance: 'range'|'asOf'|'none' — stub for the follow-up chrome
//                              spec's global Period Selector (§9 of
//                              ia-restructure-2-spec.md). Consumed by nothing
//                              yet; declared now so pages aren't touched twice.
//   }
//
// How to add a route:
//   1. Append an entry here (keep sidebar entries in sidebar display order).
//   2. If it belongs in the sidebar, set sidebar:true + icon; navBar renders
//      it automatically.
//   3. Sidebar routes are visible in the ? help overlay's NAV section
//      (g-key destinations). Non-sidebar routes without a gKey are
//      sidebar/palette-reachable only; they do not appear in ? NAV. The :
//      palette no longer lists routes (#149).
//   4. Assign a gKey letter only for ratified go-to destinations.
//
// g-key slate (ratified calendar-reminders-documents-spec.md §2, 2026-08-29;
// updated ia-restructure-3-spec.md, 2026-08-30):
//   g i = Inbox              · g j = Journal (was Books, trimmed)
//   g p = Payables (was Bills)   · g c = Calendar (was Fiscal/Periods+Filings)
//   g t = Statements (new)   · g s = Settings
//   g a = Accounting (new — reuses Admin's freed key; gains Integrity tab)
//   g x = Exchange Rates (new)
//   g d = Documents (new)
//   g w = FREE (was the company switcher, now bare `C` — 2026-11-30: every
//        g-sequence is a page; the switcher is a top-bar picker like `p`)
//   g r = Receivables (#1; only where Settings → Bookkeeping → Customer invoices is on)
//   g b = Bank (revived — Payments + Reconciliation, two-way-payments-prep;
//        was freed by Books→Journal renaming off it, unclaimed until now)
//   g m = FREE (Master Data dissolved) · g v = FREE · g f = still free
// 2026-08-27 IA restructure 2: Bills → Payables (gKey `p`); Reports split into
//   Statements (gKey `t`) + Books (gKey `b`); Periods → Fiscal (gKey `f`);
//   Settings slimmed (Company · Access · Extensions); Accounting new (gKey `a`,
//   reuses Admin's freed key — COA · Tax Codes · Journals · Cost/Profit Centers);
//   Exchange Rates promoted standalone (gKey `x`); Master Data dissolved;
//   Admin dissolved (Companies → switcher, Access → Settings, Operations dropped).
//   No compatibility redirects — single-user install, clean cutover.
// 2026-08-30 IA restructure 3: Books renamed Journal (gKey `b`→`j`), tabs
//   relabeled (Transactions · Line items · Trial Balance · General Ledger),
//   Integrity Check tab removed (→ Accounting) and SIE export moved here.
//   Statements' and Journal's report pickers become tab strips (fetch-based,
//   iframe removed). Accounting gains a 5th "Integrity" tab. Clean cutover,
//   no redirect — see the ia-restructure-3 spec.
// Receivables dropped 2026-08-05: sidebar entry + gKey 'v' removed; route + page handler deleted.
// Bank page dropped 2026-08-09 (issue #137): sidebar entry + gKey 'b' removed; page modules
//   (pages/bank.js, pages/bank-import.js) deleted. api/src/bank.js server handlers kept
//   (bank.match, bank.reconcile.*).
// Bank page revived (two-way-payments-prep): new pages/bank.js (Payments +
//   Reconciliation tabs — distinct scope from the old, deleted one, which
//   also had an import wizard; imports stay agent/Inbox-only). Reclaims gKey
//   `b`. Wires up bank.reconcile.list/.clear (zero callers since dissolution)
//   and payment.list's new billId-optional company-wide mode.

const ROUTES = [
  // ── Sidebar entries (display order = array order) ──
  // A5 §10: Inbox is the human's review queue (sidebar first, 📥, g i). The
  // Journal-list queue half moved here; the Journal list is the pure register.
  // 2026-08-03: Dashboard dropped; Inbox is now the root route (/:company).
  { key: 'inbox',          route: '/:company',             label: 'Inbox',           icon: '📥', sidebar: true,  gKey: 'i',  palette: true,  absolute: false, dateRelevance: 'none' },
  // 2026-08-27 IA restructure 2: Bills renamed Payables (gKey `p`, freed by Fiscal
  //   moving off it). Re-expanded to four tabs: Bills · Vendors · Aging · Control.
  { key: 'payables',       route: '/:company/payables',    label: 'Payables',        icon: '📋', sidebar: true,  gKey: 'p',  palette: true,  absolute: false, dateRelevance: 'range', newItem: { label: 'new bill', route: '/bill/new' } },
  // Receivables (#1): customers, later invoices. Only in companies that turned
  // customer invoices on; `needs` is checked by navBar (common.js).
  { key: 'receivables',    route: '/:company/receivables', label: 'Receivables',     icon: '🧾', sidebar: true,  gKey: 'r',  palette: true,  absolute: false, dateRelevance: 'none', needs: 'invoicing', newItem: { label: 'new customer', route: '/partner/new?role=customer' } },
  // Bank revived (two-way-payments-prep): Payments (unified AP/AR subledger
  // browsing, no longer bill-scoped only) + Reconciliation (wires up
  // api/src/bank.js's bank.reconcile.* actions, orphaned since the old Bank
  // page was dissolved 2026-08-09, issue #137 — see below). `b` was freed
  // when Books renamed to Journal (`j`) and has sat unclaimed since.
  { key: 'bank',           route: '/:company/bank',        label: 'Bank',            icon: '🏦', sidebar: true,  gKey: 'b',  palette: true,  absolute: false, dateRelevance: 'range', newItem: { label: 'new payment', route: '/payment/new' } },
  // 2026-08-27 IA restructure 2: Reports split into Statements + Books. Statements
  //   (gKey `t`) — P&L · Balance Sheet · Cash Flow · Statement of Equity.
  //   dateRelevance is per-report (REPORT_REGISTRY's multiperiod/needsStart), not
  //   a page-level flag — 'none' here is a placeholder, the chrome spec reads the
  //   registry directly.
  { key: 'statements',     route: '/:company/statements',  label: 'Statements',      icon: '📊', sidebar: true,  gKey: 't',  palette: true,  absolute: false, dateRelevance: 'none' },
  // IA restructure 3 (2026-08-30): Books renamed Journal (gKey `b`→`j`, `g b`
  //   freed, unclaimed). Ledger/transactional tooling: Transactions · Line
  //   items · Trial Balance · General Ledger. Integrity moved to Accounting;
  //   SIE export moved here (the ia-restructure-3 spec §3.2).
  { key: 'journal',        route: '/:company/journal',     label: 'Journal',         icon: '📈', sidebar: true,  gKey: 'j',  palette: true,  absolute: false, dateRelevance: 'none', newItem: { label: 'new journal entry', route: '/journal/voucher' } },
  // calendar-reminders-documents-spec.md §2: Fiscal renamed Calendar, gKey
  //   moved from `f` to `c` (freed by the company switcher moving to `w`) —
  //   judged a more frequent, higher-value jump. Tabs: Periods · Reminders ·
  //   Close Checklist (the last one's permanent home is still undecided —
  //   left in place here, not redesigned).
  { key: 'calendar',       route: '/:company/calendar',    label: 'Calendar',        icon: '📅', sidebar: true,  gKey: 'c',  palette: true,  absolute: false, dateRelevance: 'none' },
  // calendar-reminders-documents-spec.md §5: new page — a DB-driven registry
  //   of every attachment (system-linked + standalone uploads), never built
  //   from the filesystem. No link to/from Calendar (explicitly rejected —
  //   the two surfaces only share a Period column for filtering).
  { key: 'documents',      route: '/:company/documents',   label: 'Documents',       icon: '📄', sidebar: true,  gKey: 'd',  palette: true,  absolute: false, dateRelevance: 'none' },
  // 2026-08-27 IA restructure 2: Settings slimmed — Company · Access · Extensions.
  { key: 'settings',       route: '/:company/settings',    label: 'Settings',        icon: '⚙',  sidebar: true,  gKey: 's',  palette: true,  absolute: false, dateRelevance: 'none' },
  // 2026-08-27 IA restructure 2: Accounting (gKey `a`, reuses Admin's freed key) —
  //   Chart of Accounts · Tax Codes (VAT+WHT merged) · Journals · Cost/Profit Centers.
  // #327 (2026-12-10): get a company's books in — import from another
  // program (the format is the jurisdiction pack's bookImport), or opening
  // balances. Ends the new-company wizard; search finds it.
  { key: 'start',          route: '/:company/start',       label: 'Get your books in (import from another program, opening balances)', icon: null, sidebar: false, gKey: null, palette: true, absolute: false, dateRelevance: 'none' },
  { key: 'accounting',     route: '/:company/accounting',  label: 'Accounting',      icon: '🗂', sidebar: true,  gKey: 'a',  palette: true,  absolute: false, dateRelevance: 'none' },
  // 2026-08-27 IA restructure 2: Exchange Rates promoted standalone (gKey `x`) —
  //   no tabs, single page (was the sole tenant of dissolved Master Data).
  { key: 'exchange-rates', route: '/:company/exchange-rates', label: 'Exchange Rates', icon: '💱', sidebar: true,  gKey: 'x',  palette: true,  absolute: false, dateRelevance: 'range' },
  // ── Non-sidebar routes. journal-voucher / new-company keep palette:false — the
  // action catalog already navigates to them with action labels (dedupe =\n
  // registry decision, spec §4).
  { key: 'journal-voucher', route: '/:company/journal/voucher',   label: 'Journal Entry',   icon: null, sidebar: false, gKey: null, palette: false, absolute: false, dateRelevance: 'none' },
  { key: 'new-company',     route: '/setup/new-company',          label: 'New Company',     icon: null, sidebar: false, gKey: null, palette: false, absolute: true,  dateRelevance: 'none' },
  // chat-with-ai-spec.md §1: utility surface reached via the topbar 💬 icon
  // + search, not the sidebar — no sidebar slot free anyway (every letter
  // g-key is claimed above).
  { key: 'chat',            route: '/:company/chat',              label: 'Chat with AI',    icon: '💬', sidebar: false, gKey: null, palette: true,  absolute: false, dateRelevance: 'none' },
];

module.exports = { ROUTES };
