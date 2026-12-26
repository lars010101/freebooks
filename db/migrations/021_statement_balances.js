'use strict';
// 021 — the balance the bank states for an account at the end of a period
// (2026-12-25), entered under Bank → Reconciliation and compared with the
// cleared entries there.
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS statement_balances (
    company_id VARCHAR NOT NULL,
    account_code VARCHAR NOT NULL,
    date DATE NOT NULL,
    balance DECIMAL(18,2) NOT NULL,
    entered_by VARCHAR,
    entered_at TIMESTAMP DEFAULT(now()) NOT NULL,
    PRIMARY KEY (company_id, account_code, date)
  )`);
};
