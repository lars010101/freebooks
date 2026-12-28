'use strict';
/**
 * freeBooks — Action catalog (P1-1)
 *
 * Single source of truth for the action API. Replaces the scattered
 * ACTION_ROLES map, the IDEMPOTENT_ACTIONS set, and the READONLY_ACTION_RE
 * regex — all are derived from this table in index.js.
 *
 * Served at GET /api/actions for agent self-discovery and used for
 * dispatch-level required-parameter validation (400 INVALID_INPUT naming the
 * missing fields, before the handler runs).
 *
 * Entry shape:
 *   role        'viewer' | 'data_entry' | 'owner'  (permission required)
 *   mutating    false for reads — mutating actions are audited (P0-4)
 *   idempotent  true → dispatch honors Idempotency-Key (P0-1)
 *   audit       false → skip audit logging even though mutating (noisy ops)
 *   agentWritable  true → mutating action an agent actor may call (the §2.3
 *                whitelist guard's allowlist is derived from this flag in
 *                dispatch; the A1 guard-matrix test derives its exclusion set
 *                from the same flag — single source of truth, no drift)
 *   description human/agent summary
 *   params      { name: { type, required } } — dispatch enforces presence of
 *               required fields AND declared types ('string'|'number'|'boolean'|
 *               'object'|'array'|'date'), 400 INVALID_INPUT naming the offender.
 *               Numeric strings pass 'number' (form-encoded callers); 'date'
 *               requires a YYYY-MM-DD-prefixed string.
 */

const ACTIONS = {
  // ── Journal ──────────────────────────────────────────────────────────────
  'journal.post': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Post a balanced manual journal entry (DR=CR per line dates). A sequential doc-number reference (zero-padded, scoped per journal per year) is always minted — journalId omitted defaults to the MISC journal (warning returned). A line on a VAT account together with a sale, cost or purchase is the VAT itself: it gets the account\'s VAT code, or VAT_CODE_NEEDED names the codes to choose from.',
    params: {
      lines: { type: 'array', required: true },
      journalId: { type: 'string' },
      description: { type: 'string', description: 'The voucher\'s own text, kept beside the texts of its lines.' },
      askFirst: { type: 'boolean', description: 'Post nothing and return { posted: false, ask: [texts] } when something should be confirmed first, such as a cost against the VAT settlement account. Without it those texts are warnings.' },
    },
  },
  'journal.reverse': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Reverse a posted journal batch (creates a reversal batch).',
    params: { batchId: { type: 'string', required: true }, reversalDate: { type: 'date' } },
  },
  'journal.list': {
    role: 'viewer', mutating: false,
    description: 'List/search journal entries with filters.',
    params: { dateFrom: { type: 'date' }, dateTo: { type: 'date' }, accountCode: { type: 'string' }, source: { type: 'string' }, journalId: { type: 'string' }, billId: { type: 'string' }, sortBy: { type: 'string' }, sortDir: { type: 'string' }, limit: { type: 'number' } },
  },
  'journal.import': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Bulk-import journal entries (all-or-nothing). Entries carrying a reference keep it (source-system voucher identity preserved); entries without any reference get a sequential one minted (entry.journalId, else MISC). Each entry must balance in home currency; lines with zero debit and credit are skipped; an entry.batchId already in the ledger is refused.',
    params: { entries: { type: 'array', required: true } },
  },
  'sie.import': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Import SIE file (types 1-4): chart of accounts, opening balances, vouchers, cost and profit centers. dryRun default true. importCenters: true also turns centers on in Settings if they are off (owner), false leaves them out; default: brought in where centers are on.',
    params: { contentBase64: { type: 'string' }, content: { type: 'string' }, dryRun: { type: 'boolean' }, importOpeningBalances: { type: 'boolean' }, importCenters: { type: 'boolean' }, fileName: { type: 'string' } },
  },
  'journal.search': {
    role: 'viewer', mutating: false,
    description: 'Full-text search over journal entries.',
    params: { q: { type: 'string', required: true } },
  },
  'journal.get': {
    role: 'viewer', mutating: false,
    description: 'Get one journal batch with its lines.',
    params: { batchId: { type: 'string', required: true } },
  },
  'journal.account_lines': {
    role: 'viewer', mutating: false,
    description: 'All journal lines for one account (date, debit, credit).',
    params: { account_code: { type: 'string', required: true } },
  },
  'journal.account_balance': {
    role: 'viewer', mutating: false,
    description: 'Net balance (SUM debit − SUM credit) for one account.',
    params: { account_code: { type: 'string', required: true } },
  },
  'journal.entry.update': {
    role: 'data_entry', mutating: true,
    description: 'Edit the description of a posted entry. Account and VAT code are not editable (reverse and re-post instead). Refuses bill-owned, reversed, and locked-period entries (P0-3).',
    params: { entryId: { type: 'string', required: true }, description: { type: 'string' } },
  },

  // ── Journal proposals (A3j — §4.3: prepare/approve flow) ───────────────────
  // An agent (or human) proposes a journal batch; a human reviews and approves
  // (which posts to journal_entries) or rejects (terminal). A proposed batch
  // can never reach journal_entries without a human approve (R5).
  'journal.propose': {
    // Catalog role is 'agent' (level 1.5), NOT 'data_entry': dispatch runs the
    // numeric role check BEFORE the §2.3 whitelist guard, so a data_entry entry
    // would reject agents (1.5 < 2) before the whitelist ever sees it. 'agent'
    // lets agents (1.5≥1.5), data_entry (2), owner (3) pass; viewers (1) are
    // excluded. 'journal.propose' carries agentWritable:true so dispatch's
    // AGENT_ALLOWED set (derived from this flag) admits it. This is the spec's
    // intent (§4.3 + §2.3).
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Propose a journal batch (enriched + validated server-side; nothing reaches journal_entries until a human approves). With proposalId: upsert a still-proposed row owned by the same caller.',
    params: {
      source_attachment_id: { type: 'string' },
      lines: { type: 'array', required: true },
      journalId: { type: 'string' },
      reference: { type: 'string' },
      description: { type: 'string' },
      proposalId: { type: 'string' },
    },
  },
  'journal.approve': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Approve a proposed journal batch → posts to journal_entries (re-validates first; created_by = approving human). Stamps reviewer triple + batch_id. journalId (optional) picks the journal the voucher is numbered in; for a bank-statement line it is remembered for that statement account.',
    params: { proposalId: { type: 'string', required: true }, note: { type: 'string' }, journalId: { type: 'string' } },
  },
  'journal.reject': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Reject a proposed journal batch (terminal). note is required — the agent reads the reason via event.list and re-proposes corrected.',
    params: { proposalId: { type: 'string', required: true }, note: { type: 'string', required: true } },
  },
  'journal.proposal.list': {
    role: 'viewer', mutating: false,
    description: 'List journal proposals (queue data) for the company, ordered by date DESC then created_at DESC.',
    params: { status: { type: 'string' }, limit: { type: 'number' } },
  },
  'journal.proposal.get': {
    role: 'viewer', mutating: false,
    description: 'Get one journal proposal incl. parsed enriched lines, proposer, request_id, and review triple.',
    params: { proposalId: { type: 'string', required: true } },
  },
  'journal.proposal.correct': {
    // Correct & Resubmit: a rejected proposal is never revised or reposted
    // through itself — the human enters a fresh, correct batch directly via
    // journal.post (journal-voucher.js's `?correct=` mode), and THIS call
    // runs after that post succeeds purely to stamp the audit link back onto
    // the rejected proposal and feed the corrected lines into the same
    // crystallization pipeline journal.approve uses (§3.1).
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Link a posted batch as the correction for a rejected journal proposal, and crystallize a mapping suggestion from the corrected lines the same way an unedited approval would.',
    params: { proposalId: { type: 'string', required: true }, batchId: { type: 'string', required: true } },
  },

  // ── Period close (P2-1) ────────────────────────────────────────────────────
  'period.close': {
    role: 'owner', mutating: true, idempotent: true, audit: true,
    description: 'Post year-end closing entry: move P&L net result to retained earnings (jurisdiction-pack driven). dryRun returns the voucher (vouchers) without writing.',
    params: { periodId: { type: 'string', required: true }, dryRun: { type: 'boolean' } },
  },
  'period.book_tax': {
    role: 'owner', mutating: true, idempotent: true, audit: true,
    description: 'Book the tax on a fiscal year\'s result on its last day (accounts from the jurisdiction pack). amount is the tax for the whole year; the difference to what is booked already is posted. period.close_check suggests the amount. dryRun returns the voucher (vouchers) without writing.',
    params: { periodId: { type: 'string', required: true }, amount: { type: 'number', required: true }, dryRun: { type: 'boolean' } },
  },
  'period.move_vat': {
    role: 'owner', mutating: true, idempotent: true, audit: true,
    description: 'Empty the VAT accounts on a fiscal year\'s last day into one account: the VAT receivable when VAT comes back, else VAT to pay (accounts from the jurisdiction pack). Run again after a correction it moves the difference. dryRun returns the voucher (vouchers) without writing.',
    params: { periodId: { type: 'string', required: true }, dryRun: { type: 'boolean' } },
  },
  'period.move_result': {
    role: 'owner', mutating: true, idempotent: true, audit: true,
    description: 'Move last year\'s result from the result account to retained earnings on the first day of this fiscal year (jurisdiction-pack driven). dryRun returns the voucher (vouchers) without writing.',
    params: { periodId: { type: 'string', required: true }, dryRun: { type: 'boolean' } },
  },

  // ── Inbox (A5 §10) ───────────────────────────────────────────────────────
  // Unified action inbox — read-only aggregator over pending-approval items
  // across modules. v1 fans out to journal_proposals only (Class A; Class B
  // types append per module as they land, §10.7). Viewer role, non-mutating:
  // agents read it naturally (mutating:false passes the §2.3 whitelist), so it
  // is intentionally NOT added to AGENT_ALLOWED.
  'inbox.list': {
    role: 'viewer', mutating: false,
    description: 'List inbox action items (A5 §10) — normalized pending-approval items across modules; v1: journal proposals only.',
    params: { status: { type: 'string' }, limit: { type: 'number' } },
  },

  // ── Bank ─────────────────────────────────────────────────────────────────
  'bank.reconcile.list': {
    role: 'viewer', mutating: false,
    description: 'List reconciliation batches for an account.',
    params: { accountCode: { type: 'string', required: true }, dateFrom: { type: 'date' }, dateTo: { type: 'date' } },
  },
  'bank.reconcile.clear': {
    role: 'data_entry', mutating: true,
    description: 'Mark/unmark a journal batch as cleared in reconciliation.',
    params: { batchId: { type: 'string', required: true }, accountCode: { type: 'string', required: true }, cleared: { type: 'boolean' } },
  },
  'bank.reconcile.balance': {
    role: 'data_entry', mutating: true,
    description: 'Save the balance the bank states for an account on a date (a period\u2019s last day), compared with the cleared entries in Bank → Reconciliation. An empty balance removes it.',
    params: { accountCode: { type: 'string', required: true }, date: { type: 'date', required: true }, balance: {} },
  },
  'bank.uncleared.list': {
    role: 'viewer', mutating: false,
    description: 'List uncleared ledger lines for an account.',
    params: { accountCode: { type: 'string', required: true }, dateFrom: { type: 'date' }, dateTo: { type: 'date' } },
  },
  // B4 (bank-matching-spec §8.2): deterministic single-line matcher. role is
  // 'agent' (1.5), NOT 'data_entry' (2) — dispatch's numeric role check runs
  // before the §2.3 whitelist guard, so data_entry (2) would reject an agent
  // (1.5 < 2) before the whitelist ever sees it. 'agent' lets agents (1.5),
  // data_entry (2), and owner (3) pass; viewers (1) are excluded. The action
  // is non-mutating (mutating:false) so it passes the §2.3 guard naturally and
  // is intentionally NOT added to AGENT_ALLOWED — it reads data and returns
  // structured match results only (never writes).
  'bank.match': {
    role: 'agent', mutating: false,
    description: 'Match a single bank statement line through tiers 1-3 (learned rules, open items, master data). Returns structured match results with per-dimension confidence and evidence. Does not propose — returns results only (bank-matching-spec §8.2).',
    params: {
      line: { type: 'object', required: true },
      bankAccount: { type: 'string' },
    },
  },

  'bank.match.toggleSettlement': {
    role: 'data_entry', mutating: true, idempotent: false,
    description: "Flip a proposed bank-match journal entry's foreign-currency settlement mode between 'full' and 'partial' for the tagged bill, rebuilding the AP/FX-gain-loss lines accordingly. Human-reviewer-only override of the band-classification default (bank-matching-spec §4.4).",
    params: {
      proposalId: { type: 'string', required: true },
      billId: { type: 'string' }, // not for a customer's payment
    },
  },

  // ── Bills (AP) ───────────────────────────────────────────────────────────
  'bill.create': {
    // Catalog role: agent (1.5) — same dispatch-ordering fix as journal.propose
    // (Phase B, agent-readiness-spec §2.3). The numeric role check runs BEFORE
    // the §2.3 whitelist guard, so a data_entry entry (2) would reject agents
    // (1.5 < 2) before AGENT_ALLOWED ever sees the action. 'agent' lets agents,
    // data_entry, and owner pass; viewers (1) are excluded. bill.create carries
    // agentWritable:true so dispatch's AGENT_ALLOWED set (derived from this
    // flag) admits it. The handler detects agent
    // actors and saves a DRAFT (no journal entries); humans still create+post.
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Create + post a bill in one step (server computes VAT, FX, journals). Agent actors save a draft instead (human posts via bill.draft.post).',
    params: { bill: { type: 'object', required: true }, _replaceDraftId: { type: 'string' }, payment_batch_id: { type: 'string' } },
  },
  'bill.void': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Void a posted bill (auto-reverses its journals). Refuses a paid bill, or one with any amount_paid > 0 (post a credit note or bill.write_off instead).',
    params: { billId: { type: 'string', required: true } },
  },
  'bill.write_off': {
    role: 'data_entry', mutating: true,
    description: 'Close a posted bill\'s small remaining outstanding balance with no real payment — DR the bill\'s AP account / CR the company\'s Write-off account, then marks the bill paid. Gated by the write_off_threshold/write_off_threshold_pct settings (max(flat, pct * bill.amount)) so it only ever closes rounding/FX residue, never a material amount.',
    params: { billId: { type: 'string', required: true }, date: { type: 'date' } },
  },
  'bill.list': {
    role: 'viewer', mutating: false,
    description: 'List bills with filters (status, partner_name, date range, or an explicit billIds set — e.g. an AP Control drill-through). Returns {data, total} or {data:[], total, tooMany:true} when over threshold.',
    params: { status: { type: 'string' }, partner_name: { type: 'string' }, description: { type: 'string' }, dateFrom: { type: 'date' }, dateTo: { type: 'date' }, billIds: { type: 'array' }, threshold: { type: 'number', required: true } },
  },
  'bill.lines': {
    role: 'viewer', mutating: false,
    description: 'Line items of a bill (draft_lines JSON for drafts, bill_lines subledger for posted).',
    params: { billId: { type: 'string', required: true } },
  },
  'bill.aging': {
    role: 'viewer', mutating: false,
    description: 'AP aging report (current / 1-30 / 31-60 / 61-90 / 90+).',
    params: { asOfDate: { type: 'date' }, currency: { type: 'string' } },
  },
  'bill.get': {
    role: 'viewer', mutating: false,
    description: 'Get one bill by id (404 when missing).',
    params: { billId: { type: 'string', required: true } },
  },
  'bill.update': {
    role: 'data_entry', mutating: true,
    description: 'Update bill header fields (vendor_ref, due_date, description, payment_reference). A payment_reference that looks like an OCR but fails its check digit is saved with a warning.',
    params: { billId: { type: 'string', required: true }, vendor_ref: { type: 'string' }, due_date: { type: 'date' }, description: { type: 'string' }, payment_reference: { type: 'string' } },
  },
  'bill.draft.save': {
    role: 'data_entry', mutating: true,
    description: 'Save a draft bill (no journal entries). Re-save is UPDATE-in-place keyed on bill.bill_id INSIDE the bill object.',
    params: { bill: { type: 'object', required: true } },
  },
  'bill.draft.post': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Post a saved draft (same validation as bill.create).',
    params: { billId: { type: 'string', required: true }, bill: { type: 'object' } },
  },
  'bill.book_open': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Cash method year-end step: book the remaining cost of every open, unbooked bill as payables on asOf (the fiscal year\u2019s last day), at each bill\u2019s booking rate. dryRun lists the bills, total and vouchers without writing. period.close refuses a cash-method year until this has run.',
    params: { asOf: { type: 'date', required: true }, dryRun: { type: 'boolean' } },
  },
  'bill.duplicates': {
    role: 'viewer', mutating: false,
    description: 'Possible duplicates of a bill before posting: exact (same vendor + invoice number + document type, not void — posting is blocked) and similar (same vendor, same net amount ±0.01, within 7 days, different invoice number — a warning). warnings: the payment reference has a wrong check digit, or the bill asks for payment to another account than the vendor\u2019s. Pass bill { partner_id|partner_name, vendor_ref, net_amount, date, doc_type, exclude_bill_id, payment_reference, pay_to }.',
    params: { bill: { type: 'object', required: true } },
  },
  'bill.credit.refund': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Record money a supplier refunded against a credit note\u2019s open credit: DR bank / CR payables tagged to the credit note (at its booking rate), FX gain/loss if the rate differs. amount is in the credit note\u2019s currency. Undo with payment.void.',
    params: { creditNoteId: { type: 'string', required: true }, date: { type: 'date', required: true }, bankAccount: { type: 'string', required: true }, amount: { type: 'number', required: true }, fxRate: { type: 'number' }, reference: { type: 'string' } },
  },
  'bill.credit.apply': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Apply a posted supplier credit note to open bills of the same vendor, currency and payables account. One journal batch; each bill and the credit note get a credit_note settlement row. Undo with payment.void on any of those rows.',
    params: { creditNoteId: { type: 'string', required: true }, allocations: { type: 'array', required: true }, date: { type: 'date' } },
  },
  'bill.draft.preview': {
    role: 'viewer', mutating: false,
    description: 'The journal lines bill.draft.post would post for a draft (or rejected) bill — same validation and VAT/WHT logic, nothing written, no reference consumed. Returns {lines, warnings}.',
    params: { billId: { type: 'string', required: true } },
  },
  'bill.draft.delete': {
    role: 'data_entry', mutating: true,
    description: 'Hard-delete a draft bill (drafts only, never posted).',
    params: { billId: { type: 'string', required: true } },
  },
  // Inbox rebuild (2026-09-09): reject is terminal (status='rejected'),
  // never a delete — same doctrine as journal.reject (note required, the
  // agent reads it via event.list and re-proposes corrected), unlike
  // bill.draft.delete's hard removal above, which stays for its other
  // callers unchanged.
  'bill.draft.reject': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Reject a draft bill (terminal — stays in place with status=rejected, never deleted). note is required.',
    params: { billId: { type: 'string', required: true }, note: { type: 'string', required: true } },
  },
  // Renamed from 'bill.payment.record' (two-way-payments-prep) — the
  // dispatch prefix is now 'payment', not 'bill' (see index.js's two
  // dispatch tables), ahead of an eventual invoiceId/direction branch once
  // AR ships. Still bill-only today: only billId/allocations are accepted.
  'payment.record': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Record a payment against one or more posted/partial bills. Single bill: pass billId + amount. Multi-bill: pass allocations array of {billId, amount}. amount is in bill currency. A customer\u2019s payment: invoiceId (or allocations of {invoiceId, amount}) instead; with keepExcess, what is more than the open balance stays as the customer\u2019s credit.',
    params: {
      billId: { type: 'string' },
      invoiceId: { type: 'string' },
      keepExcess: { type: 'boolean' },
      date: { type: 'date', required: true },
      bankAccount: { type: 'string', required: true },
      amount: { type: 'number' },
      reference: { type: 'string' },
      fxRate: { type: 'number' },
      allocations: { type: 'array', items: { billId: { type: 'string' }, invoiceId: { type: 'string' }, amount: { type: 'number', required: true } } },
    },
  },
  // Renamed from 'bill.payments' (two-way-payments-prep, matches
  // 'payment.record' above). billId is now optional (Bank page's Payments
  // tab): present → today's per-bill history; absent → company-wide list
  // (bills.js's listBillPayments branches on this, same threshold/tooMany
  // pattern as bill.list).
  'payment.list': {
    role: 'viewer', mutating: false,
    description: 'Payment history. With billId: history for that bill (amounts, method, reference, voided state). Without: company-wide payments list, filterable by direction/method/date/voided/an explicit billIds set (e.g. an AP Control "Paid" drill-through), capped by threshold like bill.list.',
    params: {
      billId: { type: 'string' },
      direction: { type: 'string' },
      method: { type: 'string' },
      dateFrom: { type: 'date' },
      dateTo: { type: 'date' },
      voided: { type: 'boolean' },
      billIds: { type: 'array' },
      threshold: { type: 'number' },
    },
  },
  // Renamed from 'bill.payment.void' (two-way-payments-prep).
  'payment.void': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Void a payment — reverses the settlement journal, decrements amount_paid, restores bill/invoice status.',
    params: { paymentId: { type: 'string', required: true } },
  },

  // ── Matching history (bank-matching cascade learning store) ──────────────
  // Phase B (bank-matching-spec §10.3): every proposal's review outcome across
  // all tiers, never pruned. matching_history.record is the agent-only write
  // (in AGENT_ALLOWED); query/get are viewer reads that pass the §2.3 guard
  // naturally (mutating:false). Feeds calibration (§6) and rule
  // crystallization/retirement (§10.5).
  'matching_history.record': {
    role: 'agent', mutating: true, agentWritable: true,
    description: 'Record a bank-matching proposal outcome (approved_unedited/approved_edited/rejected). Feeds calibration (§6) and rule crystallization/retirement (§10). Agent-only write to learning store.',
    params: {
      bank_account: { type: 'string' },
      description_pattern: { type: 'string', required: true },
      counterparty: { type: 'string' },
      amount: { type: 'number' },
      proposed_dimensions: { type: 'object' },
      approved_dimensions: { type: 'object' },
      source_type: { type: 'string', required: true },
      confidence: { type: 'object' },
      evidence: { type: 'object' },
      outcome: { type: 'string', required: true },
    },
  },
  'matching_history.query': {
    role: 'viewer', mutating: false,
    description: 'Query prior match outcomes for a given line signal (description pattern, counterparty, amount). The learned-rule store (bank-matching-spec §10).',
    params: {
      description_pattern: { type: 'string' },
      counterparty: { type: 'string' },
      bank_account: { type: 'string' },
      limit: { type: 'number' },
    },
  },
  'calibration.get': {
    role: 'viewer', mutating: false,
    description: 'Get calibration counters per (source_type, confidence_band). Plain running counter with N=10 floor (bank-matching-spec §6.2).',
    params: {},
  },

  // ── Input rejections (bank-matching-spec §11.2) ───────────────────────────
  'input_rejection.create': {
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Create an input rejection item for a statement with lines that have missing critical data (bank-matching-spec §11.2). Agent-only; one item per statement.',
    params: {
      statement_id: { type: 'string', required: true },
      statement_date: { type: 'date' },
      rejected_lines: { type: 'array', required: true },
    },
  },
  'input_rejection.list': {
    role: 'viewer', mutating: false,
    description: 'List input rejection items (filter by status: open/retried/discarded).',
    params: { status: { type: 'string' }, limit: { type: 'number' } },
  },
  'input_rejection.get': {
    role: 'viewer', mutating: false,
    description: 'Get one input rejection item by id (with rejected lines detail).',
    params: { rejectionId: { type: 'string', required: true } },
  },
  'input_rejection.discard': {
    role: 'data_entry', mutating: true,
    description: 'Discard an input rejection — the human decides the lines are spurious (bank header, duplicate, test). Terminal.',
    params: { rejectionId: { type: 'string', required: true } },
  },
  'input_rejection.retry': {
    role: 'data_entry', mutating: true,
    description: 'Re-queue the original attachment for agent reprocessing — re-emits the same attachment.uploaded event so it goes through the identical processing path as a first-time upload. Useful when the failure was transient (LLM hiccup, a mapping/CSV setting since fixed) — a fresh failure creates a new input rejection row, same as any upload. Terminal for this row.',
    params: { rejectionId: { type: 'string', required: true } },
  },

  // ── Read models (P1-8) ───────────────────────────────────────────────────
  'view.bills': {
    role: 'viewer', mutating: false,
    description: 'Read model: Payables Bills tab in one call — partners + bills with embedded lines (draft JSON parsed, posted journal lines). Same filters as bill.list.',
    params: { status: { type: 'string' }, partner_name: { type: 'string' }, description: { type: 'string' }, dateFrom: { type: 'date' }, dateTo: { type: 'date' }, limit: { type: 'number' }, offset: { type: 'number' } },
  },
  'view.bank': {
    role: 'viewer', mutating: false,
    description: 'Read model: cash accounts + journals + (when accountCode) reconciliation rows and opening balance. Formerly served the Bank tab UI; now used by the reconciliation report and action RPC callers.',
    params: { accountCode: { type: 'string' }, dateFrom: { type: 'date' }, dateTo: { type: 'date' } },
  },

  // ── Reminders (calendar-reminders-documents-spec.md §4) ─────────────────────
  // Reminder rows = jurisdiction-pack descriptor × reporting interval,
  // seeded once into the `reminders` table on first discovery, plus
  // free-standing user-added rows in the same table. Replaces the filing.*
  // submission-tracking surface (fiscal-filings-lifecycle-spec.md) — no
  // frozen-snapshot machinery, no method branching, just a due date and a
  // done/not-done status. R2 doctrine carried over: agents never finalize a
  // reminder — every mutating action here is owner-only, not agentWritable.
  'reminder.list': {
    role: 'viewer', mutating: false,
    description: 'List reminders (system-imported from the jurisdiction pack + user-added) with due dates, done/not-done status, and read-only artifact links (SRU/SIE downloads).',
  },
  'reminder.create': {
    role: 'owner', mutating: true,
    description: 'Add a free-standing user reminder (label, due date, optional period).',
    params: {
      label: { type: 'string', required: true },
      dueDate: { type: 'date', required: true },
      periodId: { type: 'string' },
    },
  },
  'reminder.set_done': {
    role: 'owner', mutating: true,
    description: 'Toggle a reminder\'s done/not-done status (any source).',
    params: {
      reminderId: { type: 'string', required: true },
      done: { type: 'boolean', required: true },
    },
  },
  'reminder.set_due': {
    role: 'owner', mutating: true,
    description: 'Edit a reminder\'s due date (any source) — a plain field edit, no separate override layer.',
    params: {
      reminderId: { type: 'string', required: true },
      dueDate: { type: 'date', required: true },
    },
  },
  'reminder.delete': {
    role: 'owner', mutating: true,
    description: 'Delete a user-added reminder. System-imported reminders cannot be deleted (they would just reseed from the pack) — mark done instead.',
    params: { reminderId: { type: 'string', required: true } },
  },

  // ── Chart of accounts ────────────────────────────────────────────────────
  'coa.list': { role: 'viewer', mutating: false, description: 'List accounts (latest revision per code).' },
  'coa.upsert': {
    role: 'owner', mutating: true,
    description: 'Insert or update one account. account.default_role (optional, null|\'AP\'|\'Expense\'|\'FX Gain/Loss\'|\'Cash\'|\'Write-off\'|\'Discount received\'|\'Bank charges\'|\'AR\'|\'Sales\') sets the company default account for that use; single-holder enforced server-side in the same write (setting a new holder clears the previous one).',
    params: { account: { type: 'object', required: true } },
  },
  'coa.defaults.missing': { role: 'owner', mutating: false, description: 'Accounts without a subtype or cash flow category that the country pack can fill in by account number.' },
  'coa.defaults.fill': { role: 'owner', mutating: true, description: 'Fill in those subtypes and cash flow categories. Only blanks; a value already set is kept.' },
  'coa.delete': {
    role: 'owner', mutating: true,
    description: 'Delete an account (blocked when it has transactions).',
    params: { accountCode: { type: 'string', required: true } },
  },

  // ── WHT codes ────────────────────────────────────────────────────────────
  'wht.codes.list':   { role: 'viewer', mutating: false, description: 'List withholding-tax codes.' },
  'wht.codes.upsert': { role: 'owner', mutating: true, description: 'Insert or update one WHT code.',
    params: { whtCode: { type: 'object', required: true } } },
  'wht.codes.delete': { role: 'owner', mutating: true, description: 'Delete one WHT code.',
    params: { whtCode: { type: 'string', required: true } } },

  // ── VAT codes ────────────────────────────────────────────────────────────
  'vat.codes.list': { role: 'viewer', mutating: false, description: 'List VAT/GST codes.' },
  'vat.codes.upsert': {
    role: 'owner', mutating: true,
    description: 'Insert or update one VAT code.',
    params: { vatCode: { type: 'object', required: true } },
  },
  'vat.codes.delete': {
    role: 'owner', mutating: true,
    description: 'Delete one VAT code.',
    params: { vatCode: { type: 'string', required: true } },
  },
  'vat.codes.add_missing': {
    role: 'owner', mutating: true,
    description: 'Add the tax codes of the country pack that the company does not have, with the accounts they need.',
  },
  'vat.codes.missing': { role: 'owner', mutating: false, description: 'The tax codes of the country pack that the company does not have.' },
  'vat.codes.view': {
    role: 'viewer', mutating: false,
    description: 'View tax codes settings page.',
  },
  'journals.view': {
    role: 'viewer', mutating: false,
    description: 'View journals (books) settings page.',
  },
  'ai.view': {
    role: 'viewer', mutating: false,
    description: 'View AI settings page.',
  },

  // ── FX ───────────────────────────────────────────────────────────────────
  'fx.fetch_rates': {
    role: 'data_entry', mutating: true, audit: false,
    description: 'Fetch rates from the configured provider and store them.',
  },
  'fx.revaluation_preview': {
    role: 'owner', mutating: false,
    description: 'Preview IAS 21 period-end FX revaluation (dry run).',
    params: { revalDate: { type: 'date', required: true } },
  },
  'fx.revaluation_post': {
    role: 'owner', mutating: true, idempotent: true,
    description: 'Post the FX revaluation for a date. The adjustments are recomputed on the server (the same as fx.revaluation_preview); any sent are ignored. dryRun returns the voucher (vouchers) without writing.',
    params: { revalDate: { type: 'date', required: true }, fxGainLossAccount: { type: 'string' }, dryRun: { type: 'boolean' } },
  },
  'fx.rates.list': { role: 'viewer', mutating: false, description: 'List stored FX rates for one foreign currency within a date range. Returns {data, total} or {data:[], total, tooMany:true} when over threshold.', params: { foreignCurrency: { type: 'string', required: true }, baseCurrency: { type: 'string' }, dateFrom: { type: 'date' }, dateTo: { type: 'date' }, threshold: { type: 'number', required: true } } },
  'fx.rates.save': {
    role: 'data_entry', mutating: true,
    description: 'Add/update FX rates manually.',
    params: { rates: { type: 'array', required: true } },
  },
  'fx.rates.delete': {
    role: 'data_entry', mutating: true,
    description: 'Delete an FX rate row.',
    params: { date: { type: 'date', required: true }, from_currency: { type: 'string', required: true }, to_currency: { type: 'string', required: true }, source: { type: 'string' } },
  },
  'fx.rates.get': {
    role: 'viewer', mutating: false,
    description: 'Resolve the exact-date rate for a currency pair.',
    params: { fromCurrency: { type: 'string', required: true }, toCurrency: { type: 'string', required: true }, date: { type: 'date', required: true } },
  },
  'fx.coverage': {
    role: 'viewer', mutating: false,
    description: 'Compute FX rate coverage for a date range (stored days vs provider publication days).',
    params: { startDate: { type: 'date', required: true }, endDate: { type: 'date', required: true } },
  },
  'fx.exposed_currencies': {
    role: 'viewer', mutating: false,
    description: 'List currencies with non-zero balance-sheet exposure, for the FX Rates currency picker and scanner scoping.',
  },

  // ── Notifications (fx-automation-spec §7) ────────────────────────────────
  'notifications.list': {
    role: 'viewer', mutating: false,
    description: 'List notifications (unread first). Pass all=true to include read.',
  },
  'notifications.mark_read': {
    role: 'data_entry', mutating: true, audit: false,
    description: 'Mark notifications as read (by ids array or all=true).',
    params: { ids: { type: 'array' }, all: { type: 'boolean' } },
  },

  // ── Mappings / centers / journals / partners ──────────────────────────────
  'mapping.list': { role: 'viewer', mutating: false, description: 'List bank-import mapping rules.' },
  'mapping.save': {
    role: 'data_entry', mutating: true,
    description: 'Replace bank-import mapping rules (bulk).',
    params: { mappings: { type: 'array', required: true } },
  },
  'mapping.upsert': {
    role: 'data_entry', mutating: true,
    description: 'Insert or update one mapping rule.',
    params: { mapping: { type: 'object', required: true } },
  },
  'mapping.delete': {
    role: 'data_entry', mutating: true,
    description: 'Delete one mapping rule.',
    params: { mappingId: { type: 'string', required: true } },
  },
  // ── Mapping suggestions (Phase B, bank-matching-spec §10.2/§10.4) ─────────
  // Agent proposes a candidate bank-mapping rule to mapping_suggestions
  // (NEVER to bank_mappings itself). Human reviews via approve/reject; "approve"
  // writes the rule into bank_mappings (human-attributed) — the same
  // "approve is the post" pattern as journal.approve (agent-readiness-spec §4.1).
  // mapping.suggest is the agent-only write (in AGENT_ALLOWED); the suggestion
  // approve/reject are data_entry (human finalizers); list/get are viewer reads.
  'mapping.pack_suggest': {
    role: 'agent', mutating: true, agentWritable: true,
    description: 'Offer the jurisdiction pack\'s starter bank rules for a statement account (e.g. the Swedish tax account 1630) as rule suggestions (Inbox → New Rule) — never installed silently. Skips patterns already covered by a rule or a suggestion of any status (#326).',
    params: { statementAccount: { type: 'string', required: true } },
  },
  'mapping.suggest': {
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Propose a candidate bank-mapping rule to mapping_suggestions (never to mappings itself). Agent-only; human approves via mapping.suggestion.approve/reject (bank-matching-spec §10.2/§10.4). Runs conflict detection at creation (§4.5).',
    params: {
      suggestionId: { type: 'string' },
      bank_account: { type: 'string' },
      description_pattern: { type: 'string', required: true },
      suggested_account: { type: 'string', required: true },
      suggested_vat_code: { type: 'string' },
      suggested_dimensions: { type: 'object' },
      suggested_amount_sign: { type: 'string' },
      suggested_match_type: { type: 'string' },
      evidence: { type: 'object' },
      source_proposal_id: { type: 'string' },
    },
  },
  'mapping.suggestion.approve': {
    role: 'data_entry', mutating: true,
    description: 'Approve a mapping suggestion — writes the rule into bank_mappings (human-attributed). Same "approve is the post" pattern as journal.approve (agent-readiness-spec §4.1).',
    params: { suggestionId: { type: 'string', required: true } },
  },
  'mapping.suggestion.reject': {
    role: 'data_entry', mutating: true,
    description: 'Reject a mapping suggestion (no note required — lighter than journal reject). Terminal.',
    params: { suggestionId: { type: 'string', required: true } },
  },
  'mapping.suggestion.list': {
    role: 'viewer', mutating: false,
    description: 'List mapping suggestions (filter by status: proposed/approved/rejected).',
    params: { status: { type: 'string' }, limit: { type: 'number' } },
  },
  'mapping.suggestion.get': {
    role: 'viewer', mutating: false,
    description: 'Get one mapping suggestion by id.',
    params: { suggestionId: { type: 'string', required: true } },
  },
  'center.list': { role: 'viewer', mutating: false, description: 'List cost/profit centers.' },
  'center.upsert': { role: 'owner', mutating: true, description: 'Insert or update a cost/profit center. Needs the centers_enabled setting (posting_rules.attr.save).', params: { center: { type: 'object', required: true } } },
  'center.delete': { role: 'owner', mutating: true, description: 'Delete a cost/profit center.', params: { centerId: { type: 'string', required: true } } },
  'journals.list': { role: 'viewer', mutating: false, description: 'List journals (reference sequences); active ones unless includeInactive.', params: { includeInactive: { type: 'boolean' } } },
  'journals.save': {
    role: 'owner', mutating: true,
    description: 'Insert or update a journal.',
    params: { journal: { type: 'object', required: true } },
  },
  'journals.delete': {
    role: 'owner', mutating: true,
    description: 'Delete a journal.',
    params: { journalId: { type: 'string', required: true } },
  },
  'partner.list': {
    role: 'viewer', mutating: false,
    description: 'List partners (vendors and/or customers). Optional partner_type filter: vendor or customer.',
    params: { partner_type: { type: 'string' } },
  },
  'partner.save': {
    role: 'owner', mutating: true,
    description: 'Replace partners (bulk).',
    params: { partners: { type: 'array', required: true } },
  },
  'partner.delete': {
    role: 'owner', mutating: true,
    description: 'Delete a partner.',
    params: { partnerId: { type: 'string', required: true } },
  },
  'partner.upsert': {
    role: 'owner', mutating: true,
    description: 'Insert or update one partner (vendor or customer): name, tax_id, address (street), postal_code, city, state, country (two letters), email, notes, default_currency, payment_terms_days, default expense/AP/revenue/AR accounts, default_sales_vat_code, default_cost_center, bankgiro/plusgiro/iban/bic, is_vendor, is_customer, is_active. Optional fields not sent are kept. Returns warnings for possible duplicates (same org number, similar name).',
    params: { partner: { type: 'object', required: true } },
  },
  'partner.get': {
    role: 'viewer', mutating: false,
    description: 'One partner with all its fields, plus how many bills (and open bills) and customer invoices it has.',
    params: { partnerId: { type: 'string', required: true } },
  },

  // ── Partner proposals (partner-proposal-spec §4.2) ───────────────────────
  'partner.propose': {
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Agent proposes a new partner for human approval. Writes to partner_proposals, never to partners.',
    params: { name: { type: 'string', required: true }, evidence: { type: 'object', required: true } },
  },
  'partner.proposal.approve': {
    role: 'data_entry', mutating: true,
    description: 'Approve a partner proposal — inserts into partners (human-attributed), auto-learns mapping if applicable. Optional override fields let a reviewer correct the agent-proposed values before approving; any field left out uses what was proposed.',
    params: {
      proposalId: { type: 'string', required: true },
      isVendor: { type: 'boolean' },
      isCustomer: { type: 'boolean' },
      defaultExpenseAccount: { type: 'string' },
      defaultApAccount: { type: 'string' },
      suggestedVatCode: { type: 'string' },
    },
  },
  'partner.proposal.reject': {
    role: 'data_entry', mutating: true,
    description: 'Reject a partner proposal (terminal). No note required.',
    params: { proposalId: { type: 'string', required: true } },
  },
  'partner.proposal.alias': {
    role: 'data_entry', mutating: true,
    description: 'Resolve a partner proposal as a duplicate of an existing partner (terminal) — no new partner is created. Relinks the source bill (if any) to the existing partner and auto-learns a mapping suggestion from its account, same as approve.',
    params: {
      proposalId: { type: 'string', required: true },
      partnerId: { type: 'string', required: true },
    },
  },
  'partner.proposal.list': {
    role: 'viewer', mutating: false,
    description: 'List partner proposals (filter by status: proposed/approved/rejected).',
  },
  'partner.proposal.get': {
    role: 'viewer', mutating: false,
    description: 'Get one partner proposal by id.',
    params: { proposalId: { type: 'string', required: true } },
  },

  // ── Settings / company / periods / permissions ───────────────────────────
  'settings.get': { role: 'viewer', mutating: false, description: 'Get company settings.' },
  'settings.ai.test': {
    role: 'data_entry', mutating: false,
    description: 'Test LLM endpoint connectivity. Sends a minimal prompt to the configured endpoint.',
    params: {
      endpoint_url: { type: 'string', required: true },
      api_key: { type: 'string' },
      model: { type: 'string' },
    },
  },
  'agent.status': {
    role: 'viewer', mutating: false,
    description: 'Get agent pipeline status: running/stopped, feed watcher state, whether this company\u2019s agent is on (enabled), and its account (ok | none | choose).',
  },

  // ── Chat with AI (the chat-with-ai spec) ────────────────────────────
  // None of these are agentWritable — this is a human-facing surface; the
  // automated agent loop has its own separate tier-4 path and does not use
  // chat. Role floor data_entry: read Q&A doesn't strictly need write
  // access, but the propose side-effect does, and chat.send's role is what
  // journal.propose/bill.draft.save rely on being satisfied when chat calls
  // them in-process (spec §2 step 7) — do not lower this without also
  // re-guarding executePropose in chat.js.
  'chat.send': {
    role: 'data_entry', mutating: true,
    description: 'Send a chat message. May pause on chat_data_permissions (returns status:"pending_permission") before completing.',
    params: { message: { type: 'string', required: true }, turnId: { type: 'string', required: true } },
  },
  'chat.permission.decide': {
    role: 'data_entry', mutating: true,
    description: 'Resolve one pending data-category permission for a chat turn; allow_always/deny_never persist for future turns.',
    params: {
      turnId: { type: 'string', required: true },
      category: { type: 'string', required: true },
      decision: { type: 'string', required: true },
      aliased: { type: 'boolean' },
    },
  },
  'chat.permissions.list': {
    role: 'data_entry', mutating: false,
    description: 'List current chat data-category permission decisions (the revoke/audit surface).',
  },
  'chat.permissions.revoke': {
    role: 'data_entry', mutating: true,
    description: 'Delete a standing chat data-category permission decision — the category prompts again next time it is needed.',
    params: { category: { type: 'string', required: true } },
  },
  'chat.history.list': {
    role: 'data_entry', mutating: false,
    description: 'List chat conversation history for the company.',
    params: { limit: { type: 'number' } },
  },
  'company.list': { role: 'viewer', mutating: false, description: 'List companies.' },
  'company.delete': {
    role: 'owner', mutating: true,
    description: 'Delete the current company (danger zone). Refused when it is the last remaining company or has posted journal entries; cascades setup-only residue otherwise.',
  },
  'company.attr.list': {
    role: 'viewer', mutating: false,
    description: 'List the current company\'s attribute rows for the Company settings grid (server-side registry: labels, display strings, per-row editor shapes).',
  },
  'company.attr.save': {
    role: 'owner', mutating: true,
    description: 'Write ONE company attribute (server-authoritative validation). key ∈ company_name|currency|jurisdiction|tax_id|reporting_standard|vat_registered|contact_<pack-declared contact attribute>.',
    params: { key: { type: 'string', required: true }, value: { required: true } },
  },
  'posting_rules.attr.list': {
    role: 'viewer', mutating: false,
    description: 'List posting-rules attribute rows for the Posting Rules settings grid (Multi-Currency, FX Provider, FX API Key, VAT Tolerance flat/%). Server-side registry: labels, display strings, per-row editor shapes.',
  },
  'posting_rules.attr.save': {
    role: 'owner', mutating: true,
    description: 'Write ONE posting-rules attribute (server-authoritative validation). key ∈ multi_currency|fx_provider|fx_provider_api_key|vat_tolerance|vat_tolerance_pct|bill_extraction_tolerance|centers_enabled|invoicing_enabled.',
    params: { key: { type: 'string', required: true }, value: { required: true } },
  },
  // Customer invoices (#1). Made and issued by people: an agent has no access.
  'invoice.list': {
    role: 'viewer', mutating: false,
    description: 'List customer invoices with filters (status draft|issued|paid, partnerId, date range). Returns {data, total} or {data:[], total, tooMany:true} when over threshold.',
    params: { status: { type: 'string' }, partnerId: { type: 'string' }, dateFrom: { type: 'date' }, dateTo: { type: 'date' }, invoiceIds: { type: 'array' }, threshold: { type: 'number', required: true } },
  },
  'invoice.aging': {
    role: 'viewer', mutating: false,
    description: 'What each customer owes on a day, by how late it is (current / 1-30 / 31-60 / 61-90 / 90+). Credit counts negative.',
    params: { asOfDate: { type: 'date' } },
  },
  'invoice.get': {
    role: 'viewer', mutating: false,
    description: 'One customer invoice with its lines.',
    params: { invoiceId: { type: 'string', required: true } },
  },
  'invoice.document': {
    role: 'viewer', mutating: false,
    description: 'The printed invoice as HTML: for an issued invoice the document kept when it was issued, for a draft a preview with the number it would get.',
    params: { invoiceId: { type: 'string', required: true } },
  },
  'invoice.preview': {
    role: 'viewer', mutating: false,
    description: 'What issuing would do, with nothing saved and no number taken: amounts, VAT per code, the number and payment reference it would get, the voucher lines, what is missing or wrong, and warnings. Give invoice (as for invoice.draft.save) or invoiceId.',
    params: { invoice: { type: 'object' }, invoiceId: { type: 'string' } },
  },
  'invoice.draft.save': {
    role: 'data_entry', mutating: true,
    description: 'Save a customer invoice as a draft: no number, nothing booked. A credit note: doc_type \u201ccredit_note\u201d with credits_invoice_id; customer, currency and rate are the credited invoice\u2019s. invoice: {invoice_id? (to change a draft), partner_id, date, due_date, delivery_date, currency, our_reference, your_reference, memo, lines: [{description, quantity, unit, unit_price, discount_pct, vat_code, revenue_account, cost_center, profit_center}]}. Prices are without VAT; amounts are worked out by the server.',
    params: { invoice: { type: 'object', required: true } },
  },
  'invoice.draft.delete': {
    role: 'data_entry', mutating: true,
    description: 'Delete a draft invoice. An issued invoice can never be deleted.',
    params: { invoiceId: { type: 'string', required: true } },
  },
  'invoice.issue': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Issue a draft: gives it the next number and payment reference, books it (cash method: when it is paid) and locks it. Refused, naming what is missing, when the invoice lacks something the country requires.',
    params: { invoiceId: { type: 'string', required: true } },
  },
  'invoice.credit.apply': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Use a customer\u2019s credit (an issued credit note, or an overpayment) on open invoices of the same customer, currency and receivables account. One voucher; undo with payment.void on any of its rows.',
    params: { creditId: { type: 'string', required: true }, allocations: { type: 'array', required: true, items: { invoiceId: { type: 'string', required: true }, amount: { type: 'number', required: true } } }, date: { type: 'date' } },
  },
  'invoice.credit.refund': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Record money paid back to a customer from a credit note or an overpayment: DR receivables / CR bank. amount is in the credit\u2019s currency. Undo with payment.void.',
    params: { creditId: { type: 'string', required: true }, date: { type: 'date', required: true }, bankAccount: { type: 'string', required: true }, amount: { type: 'number', required: true }, fxRate: { type: 'number' }, reference: { type: 'string' } },
  },
  'invoice.write_off': {
    role: 'data_entry', mutating: true,
    description: 'Close the small remainder of an issued invoice (or of a customer\u2019s credit) without money, to the Write-off account, no VAT. Refused above the write-off limits in Settings.',
    params: { invoiceId: { type: 'string', required: true }, date: { type: 'date' } },
  },
  'invoice.bad_debt': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Write off what is left of an issued invoice the customer will never pay: DR bad debts and, where the country allows it, output VAT / CR receivables, on the day the loss is confirmed. reason says what shows it. dryRun returns the voucher and the country\u2019s conditions. Undo with payment.void.',
    params: { invoiceId: { type: 'string', required: true }, date: { type: 'date' }, reason: { type: 'string' }, dryRun: { type: 'boolean' } },
  },
  'invoice.bad_debt.recover': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Record money received for an invoice written off as a bad debt: DR bank / CR recovered bad debts and output VAT for that part. amount is in the invoice\u2019s currency. Undo with payment.void.',
    params: { invoiceId: { type: 'string', required: true }, date: { type: 'date', required: true }, bankAccount: { type: 'string', required: true }, amount: { type: 'number', required: true }, fxRate: { type: 'number' }, reference: { type: 'string' } },
  },
  'invoice.book_open': {
    role: 'data_entry', mutating: true, idempotent: true,
    description: 'Cash method year-end step for customers: book what is still open on every issued, unbooked invoice and credit note as receivables, with its VAT, on asOf (the fiscal year\u2019s last day). dryRun lists them and the vouchers without writing.',
    params: { asOf: { type: 'date', required: true }, dryRun: { type: 'boolean' } },
  },
  'invoice.update': {
    role: 'data_entry', mutating: true,
    description: 'Change the due date, references or own note (memo) of an issued invoice. Nothing else can change.',
    params: { invoiceId: { type: 'string', required: true }, due_date: { type: 'date' }, our_reference: { type: 'string' }, your_reference: { type: 'string' }, memo: { type: 'string' } },
  },
  'invoicing.attr.list': {
    role: 'viewer', mutating: false,
    description: 'List the Settings → Invoicing attribute rows: what is printed on every customer invoice (VAT number, payment details, texts), payment terms and the next invoice number.',
  },
  'invoicing.attr.save': {
    role: 'owner', mutating: true,
    description: 'Write ONE invoicing attribute (server-authoritative validation). key ∈ vat_number|terms_days|next_number|interest_text|footer, plus the payment methods and statements the country pack declares (bankgiro, plusgiro, iban, bic, bank_account, paynow, f_tax, registered_office, payment_qr). next_number is refused once an invoice has been issued.',
    params: { key: { type: 'string', required: true }, value: { required: true } },
  },
  'invoicing.logo.get': {
    role: 'viewer', mutating: false,
    description: 'The logo printed on customer invoices, as a data: URL, or null.',
  },
  'invoicing.logo.save': {
    role: 'owner', mutating: true,
    description: 'Set the logo printed on customer invoices (logo: a PNG or JPEG data: URL, at most 500 KB) or remove it (logo: null).',
    params: { logo: { type: 'string' } },
  },
  'ai.attr.list': {
    role: 'viewer', mutating: false,
    params: { group: { type: 'string' } },
    description: 'List AI/agent attribute rows for Settings → AI (labels, display strings, per-row editor shapes). group: "main" (provider, key, models, actions, agent) or "advanced" (addresses, temperature, inbox folder, polling); omitted = both.',
  },
  'ai.attr.save': {
    role: 'owner', mutating: true,
    description: 'Write ONE AI/agent attribute (server-authoritative validation). key ∈ agent_enabled|agent_pipeline_email|agent_poll_interval_ms|agent_inbox_path|llm_endpoint_url|llm_api_key|llm_model|llm_temperature|llm_vision_endpoint_url|llm_vision_model|llm_vision_api_key.',
    params: { key: { type: 'string', required: true }, value: { required: true } },
  },
  'ai.models.list': {
    role: 'owner', mutating: false,
    description: 'The AI provider\'s live model list (OpenRouter: capabilities, prices, retirement dates; others: names), the recommended main/vision models and the current ones (#329).',
  },
  'system.status': {
    role: 'viewer', mutating: false,
    description: 'Install-wide: running version, update availability (from the public GitHub feed), database backups (folder, latest, kept) and the attachments folder (#331).',
  },
  'system.backup_now': {
    role: 'owner', mutating: true,
    description: 'Take a database backup now (same as the automatic daily one). Returns the file and the backup status.',
  },
  'system.backup_settings': {
    role: 'owner', mutating: true,
    params: { frequency: { type: 'string' }, keep: { type: 'number' }, dir: { type: 'string' }, startDate: { type: 'string' }, time: { type: 'string' } },
    description: 'Install-wide backup settings: frequency (off | daily | weekly | monthly), startDate (YYYY-MM-DD) and time (HH:MM, the server’s local time) of the schedule, how many backups to keep (1–365), and the folder (dir: an absolute path freeBooks can write to, "" for the default; owners of every company only). Environment variables, when set, win. A backup (GET /api/system/backups/<name>/download) downloads as a zip of the database and its documents.',
  },
  'system.restore': {
    role: 'owner', mutating: true,
    params: { name: { type: 'string', required: true }, confirm: { type: 'string', required: true } },
    description: 'Replace the whole database (every company) with a backup from the backups folder, by file name; confirm must repeat the name. The whole backup is read first, and a damaged one refused. The current state is backed up first (safety); books too damaged for that are set aside as a file (setAside); the older copy is upgraded to the current schema. Signed-in users must own every company.',
  },
  'system.attr.list': {
    role: 'viewer', mutating: false,
    description: 'Settings → Backups as attribute rows (frequency, start date, time, keep, folder) — the same grid shape as company.attr.list.',
  },
  'system.attr.save': {
    role: 'owner', mutating: true,
    params: { key: { type: 'string', required: true }, value: {} },
    description: 'Save one System setting: backup_frequency (off|daily|weekly|monthly), backup_start (YYYY-MM-DD, "" = today), backup_time (HH:MM), backup_keep (1–365) or backup_dir (absolute path; "" = default). Same rules as system.backup_settings.',
  },
  'system.signin.list': {
    role: 'viewer', mutating: false,
    description: 'Sign-in settings as attribute rows: idle_hours (sign out after unused) and max_days (sign out after in all); one read-only row when sign-in is off.',
  },
  'system.signin.save': {
    role: 'owner', mutating: true,
    params: { key: { type: 'string', required: true }, value: { required: true } },
    description: 'Save one sign-in setting: idle_hours (1–720) or max_days (1–365). Owners of every company only.',
  },
  'system.update_check': {
    role: 'owner', mutating: false,
    description: 'Check the public GitHub feed for a newer freeBooks version now.',
  },
  'onboarding.status': {
    role: 'viewer', mutating: false,
    description: 'The Getting-started checklist (#330): each step (company, books, bank, ai, statement, approved) with done/skipped, worked out from the company\'s data, and whether to show the list.',
  },
  'onboarding.set': {
    role: 'owner', mutating: true,
    description: 'Getting started: { skip: step } / { unskip: step } marks a step that doesn\'t apply; { hidden: true|false } hides or shows the list. Returns the status.',
    params: { skip: { type: 'string' }, unskip: { type: 'string' }, hidden: { type: 'boolean' } },
  },
  'ai.test_connection': {
    role: 'viewer', mutating: false,
    description: 'Test the LLM endpoint connection. Returns { ok: true } or { ok: false, error: "..." }. Reads llm_endpoint_url and llm_api_key from settings.',
  },
  'period.list': { role: 'viewer', mutating: false, description: 'List accounting periods.' },
  'period.close_check': {
    role: 'viewer', mutating: false,
    description: 'The year-end steps for a period in the order they are done, with pass/fail, detail and what the app can do about each; pack steps from closeChecklist. Advisory — never blocks locking.',
    params: { periodId: { type: 'string', required: true } },
  },
  'period.save': {
    role: 'owner', mutating: true,
    description: 'Replace periods (bulk; period_id + start/end required per row).',
    params: { periods: { type: 'array', required: true } },
  },
  'period.upsert': {
    role: 'owner', mutating: true,
    description: 'Insert or update one period (period_id, start_date, end_date).',
    params: { period: { type: 'object', required: true } },
  },
  'period.delete': {
    role: 'owner', mutating: true,
    description: 'Delete a period.',
    params: { periodId: { type: 'string', required: true } },
  },
  'permissions.list': { role: 'owner', mutating: false, description: 'List user permissions.' },
  'permissions.upsert': {
    role: 'owner', mutating: true,
    description: 'Insert or update one user_permissions row (email, role) for the current company.',
    params: { email: { type: 'string', required: true }, role: { type: 'string', required: true } },
  },
  'users.set_password': {
    role: 'owner', mutating: true,
    params: { email: { type: 'string', required: true } },
    description: 'Give a person a new temporary password (returned once; they choose their own at next sign-in) and end their sessions. Owners of every company only; not for agents.',
  },
  'users.security_log': {
    role: 'owner', mutating: false,
    params: { limit: { type: 'number' } },
    description: 'Security events, newest first: sign-ins (and failed ones), passwords, two-step, API tokens, access and AI connection changes — with address and browser. Owners of every company only.',
  },
  'users.two_step_off': {
    role: 'owner', mutating: true,
    params: { email: { type: 'string', required: true } },
    description: 'Turn off two-step sign-in for a person who lost their authenticator app; ends their sessions. Owners of every company only; not yourself.',
  },
  'users.disable': {
    role: 'owner', mutating: true,
    params: { email: { type: 'string', required: true }, disabled: { type: 'boolean' } },
    description: 'Disable (default) or, with disabled:false, re-enable a person’s sign-in; disabling ends their sessions. Owners of every company only; not yourself.',
  },
  'permissions.delete': {
    role: 'owner', mutating: true,
    description: 'Revoke one user\u2019s permission on the current company.',
    params: { email: { type: 'string', required: true } },
  },

  // ── API tokens (spec §2.6): owner-only management. Agents are excluded by
  // the role check (create/revoke are mutating and also outside AGENT_ALLOWED;
  // list is mutating:false but role 'owner' blocks agent accounts at
  // checkPermission before the whitelist guard runs).
  'auth.token.create': {
    role: 'owner', mutating: true,
    description: 'Mint a per-actor API token (returned once; sha256 stored).',
    params: { email: { type: 'string', required: true }, label: { type: 'string', required: true } },
  },
  'auth.token.list': { role: 'owner', mutating: false, description: 'List API tokens (never hashes).' },
  'auth.token.revoke': {
    role: 'owner', mutating: true, idempotent: true,
    description: 'Revoke an API token (handler-level idempotent).',
    params: { tokenId: { type: 'string', required: true } },
  },

  // ── Setup / diag / attachments ───────────────────────────────────────────
  'diag.account': { role: 'owner', mutating: false, description: 'Diagnostic dump for an account.' },
  'setup.init': { role: 'owner', mutating: false, description: 'Verify schema and list jurisdictions.' },
  'setup.add_company': {
    role: 'owner', mutating: true,
    description: 'Create a company; seeds COA + VAT codes from its jurisdiction. All or nothing. firstPeriod: true also creates the fiscal year fy_start–fy_end as its first period (checked against the longest year the jurisdiction allows).',
    params: { company: { type: 'object', required: true }, coaTemplate: { type: 'array' }, vatCodesTemplate: { type: 'array' }, firstPeriod: { type: 'boolean' } },
  },
  'attachment.list': {
    role: 'viewer', mutating: false,
    description: 'List attachments for an entity, look up one attachment by its own attachment_id (attachmentId), or (when all three are omitted) every attachment for the company — the Documents page (calendar-reminders-documents-spec.md §5.3), with entity_type/entity_id exposed and Period derived from the owning transaction\'s date.',
    params: { entityType: { type: 'string' }, entityId: { type: 'string' }, attachmentId: { type: 'string' } },
  },
  'attachment.upload': {
    // Role 'agent' (1.5) admits agents/data_entry/owner and excludes viewers —
    // same pattern as journal.propose (dispatch's numeric role check runs before
    // the §2.3 whitelist guard). Carries agentWritable:true so dispatch's
    // AGENT_ALLOWED set (derived from this flag) admits it; agents may upload.
    role: 'agent', mutating: true, idempotent: true, agentWritable: true,
    description: 'Upload an attachment (base64 content). The browser multipart route POST /api/upload shares the same storage core and enforcement. entityType:"document" (a standalone Documents-page upload, calendar-reminders-documents-spec.md §5.3) carries docType/periodId, which every other entity type ignores.',
    params: {
      entityType: { type: 'string', required: true },
      entityId: { type: 'string', required: true },
      filename: { type: 'string', required: true },
      contentBase64: { type: 'string', required: true },
      contentType: { type: 'string' },
      docType: { type: 'string' },
      periodId: { type: 'string' },
      statementAccount: { type: 'string' },
    },
  },
  'attachment.delete': {
    role: 'data_entry', mutating: true,
    description: 'Delete an attachment.',
    params: { attachmentId: { type: 'string', required: true } },
  },

  // ── Orphaned files (calendar-reminders-documents-spec.md §5.5) ──────────────
  // Read + resolution actions for the orphan_file item kind (a file under
  // ATTACHMENTS_ROOT with no matching attachments row), surfaced on the
  // Documents page (moved from Inbox). Delete is owner-only, not
  // agentWritable — a human decides whether an unreferenced file is safe to
  // discard.
  'orphan.list': {
    role: 'viewer', mutating: false,
    description: 'List unresolved orphaned files (found on disk with no matching attachments row) for the Documents page.',
    params: { limit: { type: 'number' } },
  },
  'orphan.delete': {
    role: 'owner', mutating: true,
    description: 'Delete an orphaned file directly off disk (no attachments row exists to delete) and mark it resolved.',
    params: { orphanId: { type: 'string', required: true } },
  },

  // ── Events (A2 §3.3) ─────────────────────────────────────────────────────
  // event.list is the agent's input channel: an append-only stream of business
  // facts (journal posted, bill posted, payment recorded/voided, attachment
  // uploaded, period locked/unlocked). Viewer role, non-mutating. Polling:
  // caller keeps the highest event_seq seen and passes it as after_seq.
  'event.list': {
    role: 'viewer', mutating: false,
    description: 'List events (append-only stream) ordered by event_seq ASC.',
    params: { after_seq: { type: 'number' }, type: { type: 'string' }, limit: { type: 'number' } },
  },

  // Test-only — no handler is wired for this (module 'test' isn't in
  // index.js's dispatch switch; a human call 404s with "Unknown module").
  // Exists solely so contract.test.js's A1 §8.1 fail-closed proof has a real
  // catalog action shaped {role:'viewer', mutating:true} — the one
  // combination that lets an agent pass the numeric role check and isolates
  // the §2.3 whitelist guard as the only thing that can still deny it. No
  // production action happens to have that shape; report.refresh_vat_return
  // did, until its removal (issue #272) — it was a permanently-broken,
  // UI-unreachable action, and keeping a broken feature alive purely to hold
  // this test's shape was worse than naming the scaffold honestly. The test
  // is a black-box HTTP test against a spawned server process, so this can't
  // be injected at test time — it must live here, in the real catalog the
  // spawned process loads. Never call this in production; it does nothing.
  'test.fail_closed_fixture': {
    role: 'viewer', mutating: true,
    description: 'Test-only — A1 §8.1 fail-closed proof (contract.test.js). No handler.',
  },
};

// ── P1-10 command-palette dispositions ─────────────────────────────────────
// A PALETTE table used to live here, feeding the `:`-triggered command
// palette (FB.palette). That UI was deleted entirely from fb-core.js on
// 2026-09-03 (global-search-spec.md) when it was replaced by `/` global
// search (api/src/search.js) — which is pure record/report search and never
// reads this file. The table was dead from that point on (nothing read
// ACTIONS[n].palette anywhere) and was removed 2026-09-05 (issue #272 review).

module.exports = { ACTIONS };
