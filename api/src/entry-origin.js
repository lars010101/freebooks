'use strict';
/**
 * Where a posted voucher came from (2026-12-10) — one mapping from what the
 * ledger records (journal_entries.source, bill_id, reverses, and for an
 * approved suggestion the proposal's own source) to an origin shown on the
 * voucher page and in Journal → Transactions.
 *
 * journal_entries.source values seen: manual (voucher form — and bills.js,
 * which marks bills by bill_id), proposal (an approved Inbox suggestion),
 * csv_import / sie_import / bank_import, reversal, bill.* and
 * manual_payment (Payables), period_close, fx_revaluation, system, user.
 * journal_proposals.source: 'agent' (the agent pipeline) or 'human'
 * (drafted by a person through the AI chat).
 */

// Two kinds of mark (2026-12-10): how an entry was made is a symbol (✎ 🤖 💬
// ⇩ ↩ ⚙); the part of the ledger it came from is the accountant's own short
// code (AP, AR, YE, FX) — a picture for "Payables" was a guess, and AP vs AR
// needs to be unmistakable. `code` set → shown as a small text tag.
const ORIGINS = {
  manual:      { label: 'Manual',           glyph: '\u270E' },       // ✎
  agent:       { label: 'Agent',            glyph: '\uD83E\uDD16' }, // 🤖
  chat:        { label: 'AI chat',          glyph: '\uD83D\uDCAC' }, // 💬
  import:      { label: 'Import',           glyph: '\u21E9' },       // ⇩
  reversal:    { label: 'Reversal',         glyph: '\u21A9' },       // ↩ (⟲ rendered as an unclear glyph in the app font)
  payables:    { label: 'Payables',         code: 'AP' },
  receivables: { label: 'Receivables',      code: 'AR' },
  closing:     { label: 'Year-end closing', code: 'YE' },
  fx:          { label: 'FX revaluation',   code: 'FX' },
  system:      { label: 'System',           glyph: '\u2699' },       // ⚙
};

/** The mark as HTML: a symbol, or a code in a small tag (class origin-code). */
function originMarkHtml(o) {
  if (!o) return '';
  return o.code ? '<span class="origin-code">' + o.code + '</span>' : (o.glyph || '');
}

const IMPORT_LABELS = { csv_import: 'Imported (CSV)', sie_import: 'Imported (SIE)', bank_import: 'Imported from a bank file' };

/** Origin key for one voucher. */
function originOf({ source, billId, reverses, proposalSource }) {
  const s = String(source || '');
  if (reverses || s === 'reversal') return 'reversal';
  if (s === 'proposal') return proposalSource === 'human' ? 'chat' : 'agent';
  if (billId || s.startsWith('bill') || s === 'manual_payment') return 'payables';
  // Receivables: customer invoices and, later, their receipts.
  if (s.startsWith('invoice') || s.startsWith('receipt')) return 'receivables';
  if (s === 'manual' || s === 'user') return 'manual';
  if (s.endsWith('_import') || s === 'import') return 'import';
  if (s === 'period_close' || s === 'period_tax' || s === 'period_vat' || s === 'period_result') return 'closing';
  if (s === 'fx_revaluation') return 'fx';
  return 'system';
}

/** Short label for an import source ('Imported (CSV)'), else null. */
function importLabel(source) { return IMPORT_LABELS[source] || null; }

module.exports = { ORIGINS, originOf, importLabel, originMarkHtml };
