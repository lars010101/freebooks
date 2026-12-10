'use strict';
// 014 — bank rules per statement account (#326, 2026-12-10).
//
// bank_mappings.statement_account: the account whose statements a rule
// applies to (e.g. 1630 for the Swedish tax account), or NULL for every
// account (as before). "Intäktsränta → 8314" learned on the tax account
// must not fire on the bank account, where the same word can mean
// something else. bank.match prefers a rule for the statement's account,
// then a general one.
exports.up = async ({ run, all }) => {
  const have = new Set((await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'bank_mappings'`)).map((c) => c.column_name));
  if (!have.has('statement_account')) await run(`ALTER TABLE bank_mappings ADD COLUMN statement_account VARCHAR`);
};
