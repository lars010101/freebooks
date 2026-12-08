'use strict';
// 010 — the account a bank statement belongs to (#322, 2026-12-08).
//
// attachments.statement_account: chosen at upload (Inbox → Upload → Bank
// statement), e.g. 1930 for the bank or 1630 for the Swedish tax account.
// The statement's lines are matched against that account; empty = the
// company's default bank account, as before. Kept on the row so a retry
// reads the statement against the same account.
exports.up = async ({ run, all }) => {
  const have = new Set((await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'attachments'`)).map((c) => c.column_name));
  if (!have.has('statement_account')) await run(`ALTER TABLE attachments ADD COLUMN statement_account VARCHAR`);
};
