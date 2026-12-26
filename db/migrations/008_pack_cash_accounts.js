'use strict';
// 008 — bank and cash accounts are 'Cash' (reports review, 2026-12-07).
//
// The SE and SG chart-of-accounts packs tagged their cash and bank accounts
// (SE 1910 Kassa, 1920 PlusGiro, 1930 Företagskonto, 1940 Övriga bankkonton;
// SG 1010 Cash on Hand, 1020/1030 Bank Accounts) as cf_category 'Excluded'.
// 'Cash' is the app-wide bank-account marker: bill payments, the Bank page,
// bank matching and the cash flow statement all look for it, so a company
// created from a pack had no bank account anywhere (the tests set 'Cash' by
// hand). The packs are fixed; this moves existing companies' rows that still
// hold the old pack value. A category the user set to anything else is left
// alone.
const BANK = {
  SE: ['1910', '1920', '1930', '1940'],
  SG: ['1010', '1020', '1030'],
};

exports.up = async ({ run, all }) => {
  const companies = await all(
    `SELECT company_id, jurisdiction FROM (
       SELECT company_id, jurisdiction, ROW_NUMBER() OVER (PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies
     ) WHERE rn = 1`);
  for (const co of companies) {
    const codes = BANK[co.jurisdiction];
    if (!codes) continue;
    for (const code of codes) {
      await run(
        `UPDATE accounts SET cf_category = 'Cash'
         WHERE company_id = $c AND account_code = $a AND cf_category = 'Excluded' AND account_type = 'Asset'`,
        { c: co.company_id, a: code });
    }
  }
};
