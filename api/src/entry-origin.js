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

const ORIGINS = {
  manual:   { label: 'Manual',          glyph: '✎' },      // ✎
  agent:    { label: 'Agent',           glyph: '🤖' }, // 🤖
  chat:     { label: 'AI chat',         glyph: '💬' }, // 💬
  import:   { label: 'Import',          glyph: '⇩' },      // ⇩
  reversal: { label: 'Reversal',        glyph: '⟲' },      // ⟲
  payables: { label: 'Payables',        glyph: '🧾' }, // 🧾
  closing:  { label: 'Year-end closing', glyph: '🔒' }, // 🔒
  fx:       { label: 'FX revaluation',  glyph: '⇄' },      // ⇄
  system:   { label: 'System',          glyph: '⚙' },      // ⚙
};

const IMPORT_LABELS = { csv_import: 'Imported (CSV)', sie_import: 'Imported (SIE)', bank_import: 'Imported from a bank file' };

/** Origin key for one voucher. */
function originOf({ source, billId, reverses, proposalSource }) {
  const s = String(source || '');
  if (reverses || s === 'reversal') return 'reversal';
  if (s === 'proposal') return proposalSource === 'human' ? 'chat' : 'agent';
  if (billId || s.startsWith('bill') || s === 'manual_payment') return 'payables';
  if (s === 'manual' || s === 'user') return 'manual';
  if (s.endsWith('_import') || s === 'import') return 'import';
  if (s === 'period_close') return 'closing';
  if (s === 'fx_revaluation') return 'fx';
  return 'system';
}

/** Short label for an import source ('Imported (CSV)'), else null. */
function importLabel(source) { return IMPORT_LABELS[source] || null; }

module.exports = { ORIGINS, originOf, importLabel };
