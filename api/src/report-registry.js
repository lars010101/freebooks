'use strict';

// ── Report registry (the reports-dashboard spec §4) ─────────────────────
// THE single declarative list of reports. Consumed by:
//   - Statements hub + Books hub (pages/reports-hub.js, split 2026-08-27)
//   - Dashboard drill-through links (pages/company.js)
// Future consumers: command palette, export adapters (annual report package,
// authority filings — VAT return, ACRA XBRL, Bolagsverket).
// A new report = a registry entry, not a new page.
//
// 2026-08-27 IA restructure 2: REPORT_REGISTRY split into two page scopes:
//   - Statements (id group: pl, bs, cf, sce) — financial statement output
//   - Books (id group: voucher-register, tb, gl, journal, integrity) — ledger/audit
//   Removed: ap-aging, ap-control (→ Payables tabs), ar (→ Fiscal Filings only).
//   The page (Statements vs Books) is the category now — REPORT_CATEGORIES
//   and reportsByCategory() were deleted 2026-09-05 (dead: the one endpoint
//   that plausibly used them, /api/:company/reports/registry, actually reads
//   REPORT_REGISTRY directly).
// 2026-08-30 IA restructure 3: Books renamed Journal — page value 'books' →
//   'journal' for voucher-register/tb/gl/journal; labels relabeled (Transaction
//   Register → Transactions, Journal Line Listing → Line items). integrity's
//   page moves to 'accounting' (bespoke fetch-rendered tab there, not a
//   report-hub page — see the ia-restructure-3 spec §3.3) and its label
//   shortens to "Integrity". SIE export gate follows the page-key rename in
//   reports-hub.js (pageKey === 'journal').

// multiperiod — MoM/YoY comparison supported (hub enables the step buttons)
// needsStart  — report requires a start date (false = end-date/as-of only)
// page        — which hub page this report belongs to ('statements' | 'journal';
//               'accounting' for integrity — a bespoke tab there, not a report-hub page)
// requires    — a relevance flag (pages/common.js getRelevanceFlags) that must be
//               on for the report to be offered
const REPORT_REGISTRY = [
  // ── Statements (financial statement output) ──
  { id: 'pl',        label: 'Profit & Loss',       category: 'financial', page: 'statements', multiperiod: true,  needsStart: true  },
  { id: 'pl-centers', label: 'Profit & Loss by center', category: 'financial', page: 'statements', multiperiod: false, needsStart: true, requires: 'centersEnabled' },
  { id: 'bs',        label: 'Balance Sheet',       category: 'financial', page: 'statements', multiperiod: true,  needsStart: true  },
  { id: 'cf',        label: 'Cash Flow',           category: 'financial', page: 'statements', multiperiod: true,  needsStart: true  },
  { id: 'sce',       label: 'Statement of Equity', category: 'financial', page: 'statements', multiperiod: false, needsStart: true  },
  // ── Journal (ledger/transactional tooling, was Books) ──
  { id: 'voucher-register', label: 'Transactions',       category: 'audit', page: 'journal', multiperiod: false, needsStart: true  },
  { id: 'journal',   label: 'Line items',          category: 'audit', page: 'journal', multiperiod: false, needsStart: true  },
  { id: 'tb',        label: 'Trial Balance',       category: 'audit', page: 'journal', multiperiod: false, needsStart: true  },
  { id: 'gl',        label: 'General Ledger',      category: 'audit', page: 'journal', multiperiod: false, needsStart: true  },
  // Integrity: relocated to Accounting (a bespoke fetch-rendered tab, not a
  // report-hub page) — page value doesn't select a hub's dropdown/tabs, it's
  // read directly by id. See the ia-restructure-3 spec §3.3.
  { id: 'integrity', label: 'Integrity',           category: 'audit', page: 'accounting', multiperiod: false, needsStart: true  },
];

// The reports a company is offered, by its relevance flags.
function availableReports(flags) {
  return REPORT_REGISTRY.filter(r => !r.requires || !!(flags && flags[r.requires]));
}
// …by page scope — used by the Statements and Journal hub pages.
function reportsByPage(page, flags) {
  return availableReports(flags).filter(r => r.page === page);
}

module.exports = { REPORT_REGISTRY, availableReports, reportsByPage };
