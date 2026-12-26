'use strict';
// 013 — one row per account code (2026-12-10, issue #317).
//
// Every report joins journal lines to accounts on (company_id, account_code);
// a second row for a code would silently double that account in P&L, Balance
// Sheet, Trial Balance, Cash Flow and the GL. coa.upsert / SIE import / setup
// each check before inserting, but nothing in the database enforced it (two
// saves at once, or a pack with a repeated code, got through). A unique index
// makes the database refuse the duplicate.
exports.up = async ({ run, all }) => {
  const dups = await all(
    `SELECT company_id, account_code, count(*) AS n FROM accounts GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 1, 2`);
  if (dups.length) {
    // Never pick a row to delete on the user's behalf — say what to fix.
    const list = dups.map((d) => `${d.company_id} ${d.account_code} (${d.n} rows)`).join(', ');
    throw new Error(`Duplicate account codes must be resolved before this upgrade: ${list}`);
  }
  await run(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_company_code_uq ON accounts (company_id, account_code)`);
};
