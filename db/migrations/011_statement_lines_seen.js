'use strict';
// 011 — statement lines handled without a proposal of their own (transfer
// matching, 2026-12-08).
//
// A bank-statement line whose transaction is already booked (e.g. a payment
// from the bank to the Swedish tax account appears on both statements) is
// matched to that entry instead of being proposed again. It creates no
// journal_proposal, so the duplicate check (which looks at
// journal_proposals.source_transaction_id) needs this record to recognise
// the line when the statement is uploaded again.
//   outcome: 'already_booked' (batch_id set) | 'already_proposed' (proposal_id set)
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS statement_lines_seen (
    company_id VARCHAR NOT NULL,
    account_code VARCHAR,
    source_transaction_id VARCHAR NOT NULL,
    outcome VARCHAR NOT NULL,
    batch_id VARCHAR,
    proposal_id VARCHAR,
    created_at TIMESTAMP DEFAULT(now()) NOT NULL,
    PRIMARY KEY (company_id, source_transaction_id)
  )`);
};
