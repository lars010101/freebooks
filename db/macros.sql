-- freeBooks — DuckDB Macros
-- Parameterized table macros for formatted financial reports.
-- Usage: SELECT * FROM pl('example_sg', '2025-02-01', '2026-01-31');

-- =============================================================================
-- P&L — Profit & Loss
-- Returns: row_type, section, account_code, account_name, amount
-- row_type: 'account' | 'subtotal' | 'total'
-- =============================================================================
CREATE OR REPLACE MACRO pl(cid, start_date, end_date) AS TABLE
WITH base AS (
  SELECT
    a.account_type,
    COALESCE(a.account_subtype, a.account_type) AS section,
    je.account_code,
    a.account_name,
    CASE
      WHEN a.account_type = 'Revenue' THEN SUM(je.credit_home) - SUM(je.debit_home)
      ELSE SUM(je.debit_home) - SUM(je.credit_home)
    END AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.account_type IN ('Revenue', 'Expense')
  GROUP BY a.account_type, section, je.account_code, a.account_name
),
subtotals AS (
  SELECT
    account_type,
    section,
    NULL AS account_code,
    'Total ' || section AS account_name,
    SUM(amount) AS amount
  FROM base
  GROUP BY account_type, section
),
net AS (
  SELECT
    'ZZZ' AS account_type,
    'Net' AS section,
    NULL AS account_code,
    CASE WHEN SUM(CASE WHEN account_type='Revenue' THEN amount ELSE -amount END) >= 0
      THEN 'NET PROFIT' ELSE 'NET LOSS' END AS account_name,
    SUM(CASE WHEN account_type='Revenue' THEN amount ELSE -amount END) AS amount
  FROM base
)
SELECT 'account'  AS row_type, account_type, section, account_code, account_name, amount,
  CASE account_type WHEN 'Revenue' THEN 1 WHEN 'Expense' THEN 2 ELSE 3 END AS sort1,
  1 AS sort2 FROM base
UNION ALL
SELECT 'subtotal' AS row_type, account_type, section, account_code, account_name, amount,
  CASE account_type WHEN 'Revenue' THEN 1 WHEN 'Expense' THEN 2 ELSE 3 END AS sort1,
  2 AS sort2 FROM subtotals
UNION ALL
SELECT 'total'    AS row_type, account_type, section, account_code, account_name, amount,
  3 AS sort1, 3 AS sort2 FROM net
ORDER BY sort1, section, sort2, account_code NULLS LAST;

-- =============================================================================
-- PL_CENTERS — the same revenue and expense lines as pl(), split by center
-- One row per account and cost/profit center pair (either may be NULL); the
-- report pivots them into columns (reports/render.js buildPLCenters). Keep the
-- filter and signs identical to pl(): the report's Total must equal it.
-- =============================================================================
CREATE OR REPLACE MACRO pl_centers(cid, start_date, end_date) AS TABLE
SELECT
  a.account_type,
  COALESCE(a.account_subtype, a.account_type) AS section,
  je.account_code,
  a.account_name,
  NULLIF(je.cost_center, '') AS cost_center,
  NULLIF(je.profit_center, '') AS profit_center,
  CASE
    WHEN a.account_type = 'Revenue' THEN SUM(je.credit_home) - SUM(je.debit_home)
    ELSE SUM(je.debit_home) - SUM(je.credit_home)
  END AS amount
FROM journal_entries je
LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
WHERE je.company_id = cid
  AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
  AND a.account_type IN ('Revenue', 'Expense')
GROUP BY a.account_type, COALESCE(a.account_subtype, a.account_type), je.account_code, a.account_name, NULLIF(je.cost_center, ''), NULLIF(je.profit_center, '');

-- =============================================================================
-- UNCLOSED_RESULT — the result not yet closed to equity, as of a date
-- Credit-positive (a profit is positive). Every Revenue, Expense and Closing
-- line up to the date: the P&L itself, less what closing entries (8999 /
-- 999999) have already moved into equity. 0 once every year is closed.
-- One definition for the balance sheet, the equity statement and Integrity
-- (2026-12-07; before, render.js computed it twice in JS and the CSV export,
-- comparatives and Integrity's SQL left it out).
-- =============================================================================
CREATE OR REPLACE MACRO unclosed_result(cid, as_of_date) AS (
  SELECT COALESCE(SUM(je.credit_home - je.debit_home), 0)
  FROM journal_entries je
  JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date <= CAST(as_of_date AS DATE)
    AND a.account_type IN ('Revenue', 'Expense', 'Closing')
);

-- =============================================================================
-- BS — Balance Sheet
-- Returns: row_type, account_type, bs_category, account_code, account_name, balance
-- The unclosed result is an Equity row of its own ("Unallocated net income /
-- (loss)", account_code NULL), inside Total Equity, so the statement balances
-- in every consumer: screen, CSV, comparatives, chat.
-- =============================================================================
CREATE OR REPLACE MACRO bs(cid, as_of_date) AS TABLE
WITH accts AS (
  SELECT
    a.account_type,
    COALESCE(a.account_subtype, a.account_type) AS bs_category,
    je.account_code,
    a.account_name,
    CASE
      WHEN a.account_type = 'Asset' THEN SUM(je.debit_home) - SUM(je.credit_home)
      ELSE SUM(je.credit_home) - SUM(je.debit_home)
    END AS balance
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date <= CAST(as_of_date AS DATE)
    AND a.account_type IN ('Asset', 'Liability', 'Equity')
  GROUP BY a.account_type, bs_category, je.account_code, a.account_name
),
eq_cat AS (
  SELECT COALESCE((SELECT MIN(bs_category) FROM accts WHERE account_type = 'Equity'), 'Equity') AS c
),
base AS (
  SELECT * FROM accts
  UNION ALL
  SELECT 'Equity', (SELECT c FROM eq_cat), NULL, 'Unallocated net income / (loss)', unclosed_result(cid, as_of_date)
  WHERE ABS(unclosed_result(cid, as_of_date)) > 0.0001
),
subtotals AS (
  SELECT account_type, bs_category,
    NULL AS account_code,
    'Total ' || bs_category AS account_name,
    SUM(balance) AS balance
  FROM base
  GROUP BY account_type, bs_category
),
type_totals AS (
  SELECT account_type, account_type AS bs_category,
    NULL AS account_code,
    'TOTAL ' || UPPER(account_type) AS account_name,
    SUM(balance) AS balance
  FROM base
  GROUP BY account_type
)
SELECT 'account'    AS row_type, account_type, bs_category, account_code, account_name, balance FROM base
UNION ALL
SELECT 'subtotal'   AS row_type, account_type, bs_category, account_code, account_name, balance FROM subtotals
UNION ALL
SELECT 'type_total' AS row_type, account_type, bs_category, account_code, account_name, balance FROM type_totals
ORDER BY account_type, bs_category, row_type, account_code NULLS LAST;

-- =============================================================================
-- TB — Trial Balance
-- Returns: account_code, account_name, account_type, opening_balance,
--          total_debit, total_credit, net_balance (period movement),
--          closing_balance — all debit-positive.
-- 2026-12-07: opening and closing balances, like a Swedish saldobalans
-- (IB · period · UB). Balance-sheet accounts open with everything before the
-- period; P&L and Closing accounts open with the fiscal year to date (from
-- the start of the fiscal year the period starts in), so a March trial
-- balance shows January–February's result as the opening. Before, the
-- report showed period movements only: the bank row was the year's change,
-- not the bank balance.
-- =============================================================================
CREATE OR REPLACE MACRO tb(cid, d_from, d_to) AS TABLE
WITH fy AS (
  SELECT COALESCE(
    (SELECT MAX(p.start_date) FROM periods p
      WHERE p.company_id = cid AND p.start_date <= CAST(d_from AS DATE) AND p.end_date >= CAST(d_from AS DATE)),
    CAST(d_from AS DATE)) AS fy_start
),
lines AS (
  SELECT je.account_code, a.account_name, a.account_type, je.date, je.debit_home, je.credit_home,
         a.account_type IN ('Revenue', 'Expense', 'Closing') AS is_pl
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid AND je.date <= CAST(d_to AS DATE)
),
agg AS (
  SELECT account_code, MAX(account_name) AS account_name, MAX(account_type) AS account_type,
    COALESCE(SUM(CASE WHEN date < CAST(d_from AS DATE)
                       AND (NOT COALESCE(is_pl, false) OR date >= (SELECT fy_start FROM fy))
                      THEN debit_home - credit_home END), 0) AS opening_balance,
    COALESCE(SUM(CASE WHEN date >= CAST(d_from AS DATE) THEN debit_home END), 0) AS total_debit,
    COALESCE(SUM(CASE WHEN date >= CAST(d_from AS DATE) THEN credit_home END), 0) AS total_credit
  FROM lines
  GROUP BY account_code
)
SELECT account_code, account_name, account_type, opening_balance, total_debit, total_credit,
       total_debit - total_credit AS net_balance,
       opening_balance + total_debit - total_credit AS closing_balance
FROM agg
WHERE ABS(opening_balance) > 0.0001 OR total_debit <> 0 OR total_credit <> 0
ORDER BY account_type, account_code;

-- =============================================================================
-- JOURNAL — Journal Entries (grouped by batch)
-- =============================================================================
CREATE OR REPLACE MACRO journal(cid, start_date, end_date) AS TABLE
SELECT
  je.date,
  je.batch_id,
  je.account_code,
  a.account_name,
  je.description,
  je.reference,
  je.debit,
  je.credit,
  je.currency,
  je.fx_rate,
  je.debit_home,
  je.credit_home,
  je.source
FROM journal_entries je
LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
WHERE je.company_id = cid
  AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
ORDER BY je.date, je.batch_id, je.account_code, je.line_no;

-- =============================================================================
-- CF — Cash Flow Statement (indirect method)
-- Returns: row_type, section, account_code, account_name, amount, sort1, sort2
--
-- Rewritten 2026-12-07 so the statement always reconciles: Net Change in Cash
-- must equal Cash at End − Cash at Beginning. Every period line lands in one
-- bucket (amount = credit − debit, positive = cash in):
--   * a year-end closing entry (a batch of only the 'Closing' account,
--     8999 / 999999, and equity) is left out, both legs: the result is
--     already in Net Income, and the transfer to equity moves no cash. A
--     Closing line inside a larger batch (an imported opening balance that
--     carries the year's result) goes to Non-cash so the batch still nets. Before, its equity
--     leg landed in Non-cash (203070 is tagged NonCash) with no offset, so
--     every closed year was off by exactly the year's result.
--   * a batch that only moves amounts between equity accounts (a bonus issue
--     from retained earnings into share capital, 2099→2098→2091 reclasses)
--     is shown in Non-cash with both legs, cancelling to zero (IAS 7.43).
--   * Revenue/Expense → Net Income; cf_category Op-WC/Operating, Tax,
--     Investing, Financing, NonCash → that section.
--   * no category: the section 'Unclassified' ("set a cash flow category"),
--     never a guess. The statement still adds up, the gap is visible, and
--     Integrity's "Uncategorised CF Accounts" fails, so the user decides.
--     Before, these were dropped silently (example_se: a large transfer out of
--     2091 in 2022).
--   * 'Excluded' is honoured; if an excluded account moves in a mixed batch
--     the statement can't reconcile, and the Integrity "Cash Flow" check
--     names it.
-- =============================================================================
CREATE OR REPLACE MACRO cf(cid, start_date, end_date) AS TABLE
WITH
lines AS (
  SELECT je.batch_id, je.account_code, a.account_name, a.account_type, a.cf_category,
         je.credit_home - je.debit_home AS amt,
         BOOL_OR(a.account_type = 'Closing') OVER (PARTITION BY je.batch_id) AS is_closing,
         BOOL_AND(a.account_type IN ('Equity', 'Closing')) OVER (PARTITION BY je.batch_id) AS equity_only
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
),
bucketed AS (
  SELECT *,
    CASE
      WHEN is_closing AND equity_only THEN NULL
      WHEN account_type = 'Closing' THEN 'NonCash'
      WHEN cf_category = 'Cash' THEN NULL
      WHEN account_type IN ('Revenue', 'Expense') THEN 'Net Income'
      WHEN equity_only THEN 'NonCash'
      WHEN cf_category IN ('Op-WC', 'Operating') THEN 'Op-WC'
      WHEN cf_category IN ('Tax', 'Investing', 'Financing', 'NonCash') THEN cf_category
      WHEN cf_category = 'Excluded' THEN NULL
      WHEN account_type IN ('Asset', 'Liability', 'Equity') THEN 'Unclassified'
      ELSE NULL
    END AS subsection
  FROM lines
),
all_lines AS (
  SELECT 'Net Income' AS subsection, 'Operating' AS section, NULL AS account_code, 'Net Income' AS account_name,
         COALESCE(SUM(amt), 0) AS amount
  FROM bucketed WHERE subsection = 'Net Income'
  UNION ALL
  SELECT subsection,
         CASE WHEN subsection IN ('Op-WC', 'Tax') THEN 'Operating' ELSE subsection END AS section,
         account_code, MAX(account_name) AS account_name, SUM(amt) AS amount
  FROM bucketed WHERE subsection IN ('Op-WC', 'Tax', 'Investing', 'Financing', 'NonCash', 'Unclassified')
  GROUP BY subsection, account_code
),
cash_bal AS (
  SELECT
    COALESCE(SUM(CASE WHEN je.date < CAST(start_date AS DATE) THEN je.debit_home - je.credit_home END), 0) AS opening,
    COALESCE(SUM(je.debit_home - je.credit_home), 0) AS closing
  FROM journal_entries je
  JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid AND je.date <= CAST(end_date AS DATE) AND a.cf_category = 'Cash'
),
section_totals AS (
  SELECT section, NULL AS account_code, 'Total ' || section AS account_name, SUM(amount) AS amount
  FROM all_lines GROUP BY section
),
net_change AS (
  SELECT NULL AS account_code, 'Net Change in Cash' AS account_name, COALESCE(SUM(amount), 0) AS amount
  FROM section_totals
)
SELECT 'account' AS row_type, section, account_code, account_name, amount,
  CASE section WHEN 'Operating' THEN 1 WHEN 'Investing' THEN 2 WHEN 'Financing' THEN 3 WHEN 'NonCash' THEN 7 ELSE 4 END AS sort1,
  CASE WHEN subsection = 'Net Income' THEN 0 ELSE 1 END AS sort2
FROM all_lines
UNION ALL
SELECT 'subtotal' AS row_type, section, NULL, account_name, amount,
  CASE section WHEN 'Operating' THEN 1 WHEN 'Investing' THEN 2 WHEN 'Financing' THEN 3 WHEN 'NonCash' THEN 7 ELSE 4 END AS sort1,
  2 AS sort2
FROM section_totals
UNION ALL
SELECT 'total', 'Net Change', NULL, account_name, amount, 5, 3 FROM net_change
UNION ALL
SELECT 'total', 'Cash', NULL, 'Cash at Beginning of Period', opening, 6, 1 FROM cash_bal
UNION ALL
SELECT 'total', 'Cash', NULL, 'Cash at End of Period', closing, 6, 2 FROM cash_bal
ORDER BY sort1, sort2, account_code NULLS LAST;

-- =============================================================================
-- SCE — Statement of Changes in Equity
-- Returns: account_code, account_name, opening_balance, movements, closing_balance
-- =============================================================================
CREATE OR REPLACE MACRO sce(cid, start_date, end_date) AS TABLE
WITH
opening AS (
  SELECT
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS opening_balance
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date < CAST(start_date AS DATE)
    AND a.account_type = 'Equity'
  GROUP BY je.account_code, a.account_name
),
period_mvt AS (
  SELECT
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS movements
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.account_type = 'Equity'
  GROUP BY je.account_code, a.account_name
),
all_codes AS (
  SELECT account_code, account_name FROM opening
  UNION
  SELECT account_code, account_name FROM period_mvt
),
-- The result not yet closed to equity (2026-12-07): the period's profit or
-- loss until the closing entry moves it into an equity account. Without this
-- row the statement's closing total missed the balance sheet's Total Equity
-- whenever the year was still open.
unclosed AS (
  SELECT
    NULL AS account_code,
    'Unallocated net income / (loss)' AS account_name,
    unclosed_result(cid, CAST(start_date AS DATE) - 1) AS opening_balance,
    unclosed_result(cid, end_date) - unclosed_result(cid, CAST(start_date AS DATE) - 1) AS movements,
    unclosed_result(cid, end_date) AS closing_balance
)
SELECT * FROM (
  SELECT
    ac.account_code,
    ac.account_name,
    COALESCE(o.opening_balance, 0) AS opening_balance,
    COALESCE(m.movements, 0)       AS movements,
    COALESCE(o.opening_balance, 0) + COALESCE(m.movements, 0) AS closing_balance
  FROM all_codes ac
  LEFT JOIN opening    o ON o.account_code = ac.account_code
  LEFT JOIN period_mvt m ON m.account_code = ac.account_code
  UNION ALL
  SELECT * FROM unclosed WHERE ABS(opening_balance) > 0.0001 OR ABS(closing_balance) > 0.0001
)
ORDER BY account_code NULLS LAST;

-- =============================================================================
-- INTEGRITY — Integrity Checks
-- Returns: check_name, status (OK/FAIL), detail
-- =============================================================================
CREATE OR REPLACE MACRO integrity(cid, start_date, end_date) AS TABLE
WITH
-- BS Balance check
bs_check AS (
  SELECT
    'BS Balance' AS check_name,
    -- Liabilities + equity include the result not yet closed to equity
    -- (2026-12-07; before, this failed for every open year and render.js
    -- patched the text with a regex that only read positive numbers).
    CASE WHEN ABS(
      COALESCE(SUM(CASE WHEN account_type = 'Asset'     THEN debit_home - credit_home ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN account_type = 'Liability' THEN credit_home - debit_home ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN account_type = 'Equity'    THEN credit_home - debit_home ELSE 0 END), 0) -
      unclosed_result(cid, end_date)
    ) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'Assets: ' || ROUND(COALESCE(SUM(CASE WHEN account_type='Asset' THEN debit_home-credit_home ELSE 0 END), 0), 2)
    || ' | Liab+Equity: ' || ROUND(
      COALESCE(SUM(CASE WHEN account_type='Liability' THEN credit_home-debit_home ELSE 0 END), 0) +
      COALESCE(SUM(CASE WHEN account_type='Equity'    THEN credit_home-debit_home ELSE 0 END), 0) +
      unclosed_result(cid, end_date), 2
    )
    || CASE WHEN ABS(unclosed_result(cid, end_date)) > 0.005
         THEN ' (incl. result not closed: ' || ROUND(unclosed_result(cid, end_date), 2) || ')' ELSE '' END AS detail
  FROM (
    SELECT a.account_type, je.debit_home, je.credit_home
    FROM journal_entries je
    LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
    WHERE je.company_id = cid
      AND je.date <= CAST(end_date AS DATE)
      AND a.account_type IN ('Asset', 'Liability', 'Equity')
  ) t
),
-- Journal Balance: unbalanced batches
batch_check AS (
  SELECT
    'Journal Balance' AS check_name,
    CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'FAIL' END AS status,
    CASE WHEN COUNT(*) = 0 THEN 'All batches balance'
      ELSE 'Unbalanced batches: ' || STRING_AGG(batch_id || ' (diff=' || ROUND(diff,2) || ')', ', ')
    END AS detail
  FROM (
    SELECT batch_id, SUM(debit_home) - SUM(credit_home) AS diff
    FROM journal_entries
    WHERE company_id = cid
      AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    GROUP BY batch_id
    HAVING ABS(SUM(debit_home) - SUM(credit_home)) > 0.01
  ) unbalanced
),
-- Orphan accounts
orphan_check AS (
  SELECT
    'Orphan Accounts' AS check_name,
    CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'FAIL' END AS status,
    CASE WHEN COUNT(*) = 0 THEN 'No orphan accounts'
      ELSE COUNT(DISTINCT je.account_code) || ' orphan code(s): ' || STRING_AGG(DISTINCT je.account_code, ', ')
    END AS detail
  FROM journal_entries je
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND NOT EXISTS (
      SELECT 1 FROM accounts a
      WHERE a.company_id = je.company_id AND a.account_code = je.account_code
    )
),
-- Zero lines
zero_check AS (
  SELECT
    'Zero Lines' AS check_name,
    CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'FAIL' END AS status,
    CASE WHEN COUNT(*) = 0 THEN 'No zero lines'
      ELSE COUNT(*) || ' zero-line(s) found'
    END AS detail
  FROM journal_entries
  WHERE company_id = cid
    AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND debit = 0 AND credit = 0
),
-- A line whose voucher is missing would be left out of every report (#17).
-- The program saves both together; this finds what came another way.
lines_check AS (
  SELECT
    'Voucher Lines' AS check_name,
    CASE WHEN stray = 0 AND bare = 0 THEN 'OK' ELSE 'FAIL' END AS status,
    CASE WHEN stray = 0 AND bare = 0 THEN 'Every line has its voucher'
      ELSE stray || ' line(s) without a voucher, ' || bare || ' voucher(s) without lines' END AS detail
  FROM (SELECT
    (SELECT COUNT(*) FROM voucher_lines l ANTI JOIN vouchers v ON v.company_id = l.company_id AND v.batch_id = l.batch_id WHERE l.company_id = cid) AS stray,
    (SELECT COUNT(*) FROM vouchers v ANTI JOIN voucher_lines l ON v.company_id = l.company_id AND v.batch_id = l.batch_id WHERE v.company_id = cid) AS bare) t
)
SELECT * FROM lines_check
UNION ALL
SELECT * FROM bs_check
UNION ALL
SELECT * FROM batch_check
UNION ALL
SELECT * FROM orphan_check
UNION ALL
SELECT * FROM zero_check
UNION ALL
-- Duplicate account codes (2026-12-10, #317): a second row for a code doubles
-- that account in every report. The database refuses one since migration 013;
-- this keeps it visible should one ever get in another way.
SELECT
  'Duplicate Account Codes' AS check_name,
  CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'FAIL' END AS status,
  CASE WHEN COUNT(*) = 0 THEN 'Every account code is unique'
    ELSE 'Defined more than once: ' || string_agg(account_code, ', ' ORDER BY account_code)
  END AS detail
FROM (SELECT account_code FROM accounts WHERE company_id = cid GROUP BY account_code HAVING COUNT(*) > 1)
UNION ALL
-- Two vouchers with one number (2026-12-26). The database refuses it for our
-- own journals (uq_voucher_number); this also covers imported numbers, and books
-- that had duplicates before the key.
SELECT
  'Voucher Numbers' AS check_name,
  CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'FAIL' END AS status,
  CASE WHEN COUNT(*) = 0 THEN 'Every voucher number is used once'
    ELSE 'Used by more than one voucher: ' || string_agg(num, ', ' ORDER BY num)
  END AS detail
FROM (
  SELECT COALESCE(j.code || ' ', '') || je.reference || ' (' || year(MIN(je.date)) || ')' AS num
  FROM vouchers je
  LEFT JOIN journals j ON j.company_id = je.company_id AND j.journal_id = je.journal_id
  WHERE je.company_id = cid AND je.reference IS NOT NULL
  GROUP BY je.journal_id, j.code, je.number_year, je.reference
  HAVING COUNT(DISTINCT je.batch_id) > 1);

-- =============================================================================
-- GL — General Ledger
-- =============================================================================

CREATE OR REPLACE MACRO gl(cid, d_from, d_to, cc := NULL, pc := NULL) AS TABLE
-- d_from/d_to, not start_date/end_date: the fy CTE reads periods.start_date,
-- and a macro parameter of the same name makes DuckDB's binder refuse it.
-- cc / pc: only the lines on this cost / profit center ('' = lines without
-- one); opening balances then count only those lines too.
WITH
lines AS (
  SELECT * FROM journal_entries
  WHERE company_id = cid
    AND (CAST(cc AS VARCHAR) IS NULL OR COALESCE(cost_center, '') = CAST(cc AS VARCHAR))
    AND (CAST(pc AS VARCHAR) IS NULL OR COALESCE(profit_center, '') = CAST(pc AS VARCHAR))
),
-- Start of the fiscal year the period starts in — the same rule tb() uses,
-- so the General Ledger and the Trial Balance open alike (2026-12-10, #316).
fy AS (
  SELECT COALESCE(
    (SELECT MAX(p.start_date) FROM periods p
      WHERE p.company_id = cid AND p.start_date <= CAST(d_from AS DATE) AND p.end_date >= CAST(d_from AS DATE)),
    CAST(d_from AS DATE)) AS fy_start
),
-- Accounts that have activity in the selected period
active_accounts AS (
  SELECT DISTINCT je.account_code, a.account_name
  FROM lines je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(d_from AS DATE) AND CAST(d_to AS DATE)
),
-- Opening balance per account: net debit-credit before period start.
-- Temporary accounts (Revenue, Expense, Cost of Sales, Closing) open with the
-- fiscal year to date — what was booked from the start of the fiscal year up
-- to the period — not their all-time balance, and not 0 (2026-12-10, #316:
-- a March-only GL opened expenses at 0 while the Trial Balance showed the
-- January–February figure). Balance-sheet accounts carry everything before.
opening AS (
  SELECT
    aa.account_code,
    aa.account_name,
    COALESCE(SUM(CASE
      WHEN a.account_type IN ('Revenue', 'Expense', 'Cost of Sales', 'Closing')
           AND je.date < (SELECT fy_start FROM fy) THEN 0
      ELSE je.debit_home - je.credit_home END), 0) AS opening_balance
  FROM active_accounts aa
  LEFT JOIN accounts a ON a.company_id = cid AND a.account_code = aa.account_code
  LEFT JOIN lines je ON je.company_id = cid
    AND je.account_code = aa.account_code
    AND je.date < CAST(d_from AS DATE)
  GROUP BY aa.account_code, aa.account_name, a.account_type
)
-- Within a day: as booked, then the voucher's own line order. The running
-- balance follows this order, so it has to be the same every time (batch_id is
-- random, and lines of one voucher had no order at all until 2026-12-26).
SELECT * EXCLUDE (booked_at, line_no) FROM (
-- Opening balance pseudo-rows (sorted before period transactions via date trick)
SELECT
  CAST(d_from AS DATE) - 1 AS date,
  'Opening Balance' AS batch_id,
  o.account_code,
  o.account_name,
  NULL AS description,
  NULL AS reference,
  CASE WHEN o.opening_balance >= 0 THEN o.opening_balance ELSE 0 END AS debit,
  CASE WHEN o.opening_balance < 0  THEN -o.opening_balance ELSE 0 END AS credit,
  NULL AS currency,
  NULL AS fx_rate,
  CASE WHEN o.opening_balance >= 0 THEN o.opening_balance ELSE 0 END AS debit_home,
  CASE WHEN o.opening_balance < 0  THEN -o.opening_balance ELSE 0 END AS credit_home,
  NULL AS cost_center,
  NULL AS profit_center,
  NULL AS booked_at,
  NULL AS line_no
FROM opening o
UNION ALL
-- Period transactions
SELECT
  je.date,
  je.batch_id,
  je.account_code,
  a.account_name,
  je.description,
  je.reference,
  je.debit,
  je.credit,
  je.currency,
  je.fx_rate,
  je.debit_home,
  je.credit_home,
  NULLIF(je.cost_center, '') AS cost_center,
  NULLIF(je.profit_center, '') AS profit_center,
  je.created_at AS booked_at,
  je.line_no
FROM lines je
LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
WHERE je.company_id = cid
  AND je.date BETWEEN CAST(d_from AS DATE) AND CAST(d_to AS DATE)
)
ORDER BY account_code, date, booked_at, reference, batch_id, line_no;

-- =============================================================================
-- RE_ROLLFORWARD — Retained Earnings Roll-Forward (all periods)
-- Returns one row per period defined in the periods table
-- =============================================================================
CREATE OR REPLACE MACRO re_rollforward(cid, closing_account, re_account) AS TABLE
WITH
-- Closing account: DR closing_account / CR re_account (Retained Earnings)
-- We identify closing entries as movements on the RE account from MISC journals
periods_data AS (
  SELECT
    p.period_name,
    p.start_date,
    p.end_date,
    -- P&L net income for the period (credit - debit for all P&L accounts)
    COALESCE((
      SELECT SUM(je.credit_home - je.debit_home)
      FROM journal_entries je
      LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
      WHERE je.company_id = cid
        AND je.date BETWEEN p.start_date AND p.end_date
        AND a.account_type IN ('Revenue', 'Expense')
    ), 0) AS pl_net,
    -- Closing entry: movement on re_account in batches that also involve closing_account
    COALESCE((
      SELECT SUM(je.credit_home - je.debit_home)
      FROM journal_entries je
      WHERE je.company_id = cid
        AND je.date BETWEEN p.start_date AND p.end_date
        AND je.account_code = re_account
        AND je.batch_id IN (
          SELECT DISTINCT batch_id FROM journal_entries
          WHERE company_id = cid AND account_code = closing_account
        )
    ), 0) AS closing_entry,
    -- Non-cash equity adjustments (e.g. RE capitalisation, IAS 7.43)
    -- Excludes closing batches (those involve closing_account)
    COALESCE((
      SELECT SUM(je.credit_home - je.debit_home)
      FROM journal_entries je
      LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
      WHERE je.company_id = cid
        AND je.date BETWEEN p.start_date AND p.end_date
        AND a.cf_category = 'NonCash'
        AND je.batch_id NOT IN (
          SELECT DISTINCT batch_id FROM journal_entries
          WHERE company_id = cid AND account_code = closing_account
        )
    ), 0) AS noncash_adj,
    -- Opening RE: cumulative credit-debit on re_account before period start
    COALESCE((
      SELECT SUM(je.credit_home - je.debit_home)
      FROM journal_entries je
      WHERE je.company_id = cid
        AND je.date < p.start_date
        AND je.account_code = re_account
    ), 0) AS opening_re
  FROM periods p
  WHERE p.company_id = cid
)
SELECT
  period_name,
  start_date,
  end_date,
  opening_re,
  pl_net,
  closing_entry,
  noncash_adj,
  opening_re + closing_entry + noncash_adj AS closing_re,
  ROUND(ABS(pl_net - closing_entry), 4) AS diff,
  CASE WHEN ROUND(ABS(pl_net - closing_entry), 4) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS pl_close_status
FROM periods_data
ORDER BY start_date;

-- =============================================================================
-- BILLS_OPEN_AT — what was open on each bill and credit note on a given day, in
-- the document's own currency. Worked out from today's balance: settlements
-- dated later are added back, settlements undone later are taken off (an undone
-- payment is reversed on the day it is undone, as in the ledger).
-- Parameters: cid (company_id), as_of_date
-- Returns: bill_id, ap_account, open_amount (positive for credit notes too;
-- negative on days a bill was paid twice in the ledger, one payment undone later)
-- =============================================================================
CREATE OR REPLACE MACRO bills_open_at(cid, as_of_date) AS TABLE
WITH s AS (
  SELECT bill_id,
    COALESCE(SUM(COALESCE(amount_foreign, amount)) FILTER (WHERE voided_at IS NULL AND date > CAST(as_of_date AS DATE)), 0) AS later,
    COALESCE(SUM(COALESCE(amount_foreign, amount)) FILTER (WHERE voided_at IS NOT NULL AND date <= CAST(as_of_date AS DATE)
      AND CAST(voided_at AS DATE) > CAST(as_of_date AS DATE)), 0) AS undone_later,
    COUNT(*) FILTER (WHERE date <= CAST(as_of_date AS DATE)
      AND (voided_at IS NULL OR CAST(voided_at AS DATE) > CAST(as_of_date AS DATE))) AS settled_by_then
  FROM payments WHERE company_id = cid GROUP BY bill_id
),
-- A cancelled bill was open until the day its voucher was reversed.
ledger AS (
  SELECT je.bill_id, SUM(je.credit_home - je.debit_home) AS balance
  FROM journal_entries je
  JOIN bills b ON b.company_id = je.company_id AND b.bill_id = je.bill_id AND b.ap_account = je.account_code
  WHERE je.company_id = cid AND b.status = 'void' AND je.date <= CAST(as_of_date AS DATE)
  GROUP BY je.bill_id
)
SELECT bill_id, ap_account, ROUND(open_amount, 4) AS open_amount FROM (
  SELECT b.bill_id, b.ap_account,
    CASE
      WHEN b.status = 'void' THEN CASE WHEN ABS(COALESCE(l.balance, 0)) > 0.005 THEN b.amount - COALESCE(s.undone_later, 0) ELSE 0 END
      -- Nothing settled yet by then: all of it (a discount or a fee can make
      -- the payments add up to less than the bill).
      WHEN COALESCE(s.settled_by_then, 0) = 0 AND COALESCE(s.later, 0) > 0 THEN b.amount
      ELSE CASE WHEN b.status = 'paid' THEN 0 ELSE b.amount - b.amount_paid END
           + COALESCE(s.later, 0) - COALESCE(s.undone_later, 0)
    END AS open_amount
  FROM bills b
  LEFT JOIN s ON s.bill_id = b.bill_id
  LEFT JOIN ledger l ON l.bill_id = b.bill_id
  WHERE b.company_id = cid AND b.status IN ('posted', 'paid', 'void') AND b.date <= CAST(as_of_date AS DATE)
) WHERE ABS(open_amount) > 0.005;

-- =============================================================================
-- INVOICES_OPEN_AT — the same for customers: what was open on each issued
-- invoice, credit note and overpayment on a given day, in its own currency.
-- Returns: invoice_id, ar_account, doc_type, open_amount (positive; a credit
-- note or an overpayment is money owed to the customer)
-- =============================================================================
CREATE OR REPLACE MACRO invoices_open_at(cid, as_of_date) AS TABLE
WITH s AS (
  SELECT invoice_id,
    COALESCE(SUM(COALESCE(amount_foreign, amount)) FILTER (WHERE voided_at IS NULL AND date > CAST(as_of_date AS DATE)), 0) AS later,
    COALESCE(SUM(COALESCE(amount_foreign, amount)) FILTER (WHERE voided_at IS NOT NULL AND date <= CAST(as_of_date AS DATE)
      AND CAST(voided_at AS DATE) > CAST(as_of_date AS DATE)), 0) AS undone_later
  FROM payments WHERE company_id = cid AND invoice_id IS NOT NULL AND method NOT IN ('overpayment', 'recovered') GROUP BY invoice_id
),
-- An overpayment whose payment was undone counted until that day.
undone AS (
  SELECT invoice_id, MAX(CAST(voided_at AS DATE)) AS day FROM payments
  WHERE company_id = cid AND method = 'overpayment' AND voided_at IS NOT NULL GROUP BY invoice_id
)
SELECT invoice_id, ar_account, doc_type, ROUND(open_amount, 4) AS open_amount FROM (
  SELECT i.invoice_id, i.ar_account, i.doc_type,
    CASE WHEN i.status = 'void' AND NOT COALESCE(u.day > CAST(as_of_date AS DATE), false) THEN 0
         ELSE i.amount - i.amount_paid + COALESCE(s.later, 0) - COALESCE(s.undone_later, 0) END AS open_amount
  FROM invoices i
  LEFT JOIN s ON s.invoice_id = i.invoice_id
  LEFT JOIN undone u ON u.invoice_id = i.invoice_id
  WHERE i.company_id = cid AND i.status <> 'draft' AND i.date <= CAST(as_of_date AS DATE)
) WHERE ABS(open_amount) > 0.005;

-- =============================================================================
-- AP_CONTROL — AP Subledger vs GL Control Report (P2-3)
-- Point-in-time reconciliation: open-bill outstanding (subledger) vs GL AP balance.
-- Parameters: cid (company_id), as_of_date
-- Returns: ap_account, account_name, gl_balance, subledger_balance, difference,
--          status, bill_count, posted_total, paid_total
-- =============================================================================
CREATE OR REPLACE MACRO ap_control(cid, as_of_date) AS TABLE
WITH
-- GL AP balance per AP account (all journal entries, including reversals —
-- that comment was already the intent here; the code didn't match it until
-- 2026-09-15. reversed_by IS NULL, deliberately absent: this is a net
-- (credit-debit) SUM, which already nets a reversed entry against its
-- reversal to zero on its own; filtering reversed_by here instead excluded
-- the reversed ORIGINAL while still counting its reversal, so a fully-
-- cancelled pair contributed the reversal's amount instead of nothing —
-- found on test23, where 27 reversal pairs skewed this balance by over
-- $1,000 (a difference large enough to flip the AP Control report to FAIL).
-- subledger_side below keeps its own reversed_by filters — those are
-- one-sided debit_home sums with no natural netting, so they still need it.
gl_side AS (
  SELECT
    je.account_code AS ap_account,
    a.account_name,
    SUM(je.credit_home - je.debit_home) AS gl_balance
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date <= CAST(as_of_date AS DATE)
    AND je.account_code IN (SELECT DISTINCT ap_account FROM bills WHERE company_id = cid)
  GROUP BY je.account_code, a.account_name
),
-- Subledger: open booked documents per AP account (home currency). A
-- document's balance is the net of the AP lines tagged to it, credits minus
-- debits, over ALL rows: a bill's posting credit, payments' debits, applied
-- credit; a credit note's posting debit (negative balance) and applications;
-- a cash-method bill's year-end booking credit. Reversals are included so a
-- voided pair cancels, like gl_side. Rewritten 2026-12-02 (cash method):
-- the previous amount_home − tagged debits formula assumed the whole bill
-- was booked at once, which a year-end-booked cash bill isn't.
-- Cash-method bills not booked yet (booked_at IS NULL) have no GL lines and
-- are left out here; unbooked_side reports them.
subledger_side AS (
  SELECT
    b.ap_account,
    SUM(COALESCE((SELECT SUM(je.credit_home) FROM journal_entries je
      WHERE je.company_id = b.company_id AND je.bill_id = b.bill_id AND je.account_code = b.ap_account
        AND je.date <= CAST(as_of_date AS DATE) AND je.reversed_by IS NULL AND je.reverses IS NULL AND je.credit > 0), 0)) AS posted_total,
    SUM(COALESCE((SELECT SUM(je.debit_home) FROM journal_entries je
      WHERE je.company_id = b.company_id AND je.bill_id = b.bill_id AND je.account_code = b.ap_account
        AND je.date <= CAST(as_of_date AS DATE) AND je.reversed_by IS NULL AND je.reverses IS NULL AND je.debit > 0), 0)) AS paid_total,
    SUM(COALESCE((SELECT SUM(je.credit_home - je.debit_home) FROM journal_entries je
      WHERE je.company_id = b.company_id AND je.bill_id = b.bill_id AND je.account_code = b.ap_account
        AND je.date <= CAST(as_of_date AS DATE)), 0)) AS subledger_balance,
    COUNT(*) AS bill_count
  FROM bills b
  JOIN bills_open_at(cid, as_of_date) o ON o.bill_id = b.bill_id  -- open on that day, whatever happened since
  WHERE b.company_id = cid
    AND b.booked_at IS NOT NULL AND b.booked_at <= CAST(as_of_date AS DATE)
  GROUP BY b.ap_account
),
-- Cash method: approved bills whose cost isn't booked yet (paid at payment
-- time or booked at year end). Not in the GL, so not in the comparison.
unbooked_side AS (
  SELECT b.ap_account, COUNT(*) AS unbooked_count,
         SUM(CASE WHEN COALESCE(b.doc_type, 'bill') = 'credit_note' THEN -o.open_amount ELSE o.open_amount END) AS unbooked_total
  FROM bills b
  JOIN bills_open_at(cid, as_of_date) o ON o.bill_id = b.bill_id
  WHERE b.company_id = cid AND b.cash_lines IS NOT NULL
    AND (b.booked_at IS NULL OR b.booked_at > CAST(as_of_date AS DATE))
  GROUP BY b.ap_account
)
SELECT
  COALESCE(g.ap_account, s.ap_account, u.ap_account) AS ap_account,
  COALESCE(g.account_name, '') AS account_name,
  COALESCE(g.gl_balance, 0) AS gl_balance,
  COALESCE(s.subledger_balance, 0) AS subledger_balance,
  COALESCE(s.subledger_balance, 0) - COALESCE(g.gl_balance, 0) AS difference,
  CASE
    WHEN ABS(COALESCE(s.subledger_balance, 0) - COALESCE(g.gl_balance, 0)) <= 0.01 THEN 'OK'
    WHEN EXISTS (
      SELECT 1 FROM bills b
      WHERE b.company_id = cid
        AND b.bill_id IN (SELECT bill_id FROM bills_open_at(cid, as_of_date))
        -- companies is append-versioned (api/src/index.js mergeCompanyRow: a
      -- settings edit INSERTs a fresh row, never UPDATEs in place) — any
      -- company whose settings have been edited even once has 2+ rows here,
      -- and a scalar subquery with no LIMIT throws "more than one row
      -- returned" the instant this branch is evaluated, which the caller's
      -- try/catch (reports/render.js buildApControl) silently swallows into
      -- a fake all-zero/OK report. Found 2026-09-15 chasing an AP Control
      -- report that looked empty for a real company. ORDER BY + LIMIT 1
      -- picks the current row, matching index.js's own latestCompanyRow().
      AND b.currency != (SELECT currency FROM companies WHERE company_id = cid ORDER BY created_at DESC LIMIT 1)
        AND b.date <= CAST(as_of_date AS DATE)
    ) AND ABS(COALESCE(s.subledger_balance, 0) - COALESCE(g.gl_balance, 0)) < 100 THEN 'WARN'
    ELSE 'FAIL'
  END AS status,
  COALESCE(s.bill_count, 0) AS bill_count,
  COALESCE(s.posted_total, 0) AS posted_total,
  COALESCE(s.paid_total, 0) AS paid_total,
  COALESCE(u.unbooked_count, 0) AS unbooked_count,
  COALESCE(u.unbooked_total, 0) AS unbooked_total
FROM gl_side g
FULL OUTER JOIN subledger_side s ON g.ap_account = s.ap_account
FULL OUTER JOIN unbooked_side u ON u.ap_account = COALESCE(g.ap_account, s.ap_account)
ORDER BY ap_account;

-- =============================================================================
-- AR_CONTROL — the same for customers: what is open on the invoices against the
-- receivables accounts they are booked on, on a given day.
-- Invoices in the company's currency count with what is open on them, foreign
-- ones with what their voucher lines carry. `without_invoice` is what else is
-- booked on the account. Balances brought in with a SIE file have no invoices
-- here: when they are among it, a difference it explains is WARN, not FAIL.
-- Returns: ar_account, account_name, gl_balance, subledger_balance, difference,
--          without_invoice, status, invoice_count, unbooked_count, unbooked_total
-- =============================================================================
CREATE OR REPLACE MACRO ar_control(cid, as_of_date) AS TABLE
WITH
ledger AS (
  SELECT je.account_code AS ar_account,
    SUM(je.debit_home - je.credit_home) AS gl_balance,
    COALESCE(SUM(je.debit_home - je.credit_home) FILTER (WHERE je.invoice_id IS NULL), 0) AS without_invoice,
    COALESCE(BOOL_OR(je.source = 'sie_import') FILTER (WHERE je.invoice_id IS NULL), false) AS imported
  FROM journal_entries je
  WHERE je.company_id = cid AND je.date <= CAST(as_of_date AS DATE)
    AND je.account_code IN (SELECT DISTINCT ar_account FROM invoices WHERE company_id = cid AND status <> 'draft')
  GROUP BY je.account_code
),
carried AS (
  SELECT je.invoice_id, je.account_code, SUM(je.debit_home - je.credit_home) AS net
  FROM journal_entries je
  WHERE je.company_id = cid AND je.invoice_id IS NOT NULL AND je.date <= CAST(as_of_date AS DATE)
  GROUP BY je.invoice_id, je.account_code
),
documents AS (
  SELECT i.ar_account,
    COALESCE(i.booked_at <= CAST(as_of_date AS DATE), false) AS booked,
    CASE WHEN i.doc_type = 'invoice' THEN o.open_amount ELSE -o.open_amount END AS own,
    CASE WHEN i.currency = (SELECT currency FROM v_companies_latest WHERE company_id = cid LIMIT 1)
         THEN CASE WHEN i.doc_type = 'invoice' THEN o.open_amount ELSE -o.open_amount END
         ELSE COALESCE(c.net, 0) END AS home,
    i.fx_rate
  FROM invoices_open_at(cid, as_of_date) o
  JOIN invoices i ON i.company_id = cid AND i.invoice_id = o.invoice_id
  LEFT JOIN carried c ON c.invoice_id = i.invoice_id AND c.account_code = i.ar_account
),
subledger AS (
  SELECT ar_account,
    COALESCE(SUM(home) FILTER (WHERE booked), 0) AS balance, COUNT(*) FILTER (WHERE booked) AS n,
    COALESCE(SUM(ROUND(own * COALESCE(fx_rate, 1), 2)) FILTER (WHERE NOT booked), 0) AS unbooked_total, COUNT(*) FILTER (WHERE NOT booked) AS unbooked_count
  FROM documents GROUP BY ar_account
),
both_sides AS (
  SELECT COALESCE(l.ar_account, s.ar_account) AS ar_account,
    COALESCE(l.gl_balance, 0) AS gl_balance, COALESCE(s.balance, 0) AS subledger_balance,
    COALESCE(s.balance, 0) - COALESCE(l.gl_balance, 0) AS difference,
    COALESCE(l.without_invoice, 0) AS without_invoice, COALESCE(l.imported, false) AS imported,
    COALESCE(s.n, 0) AS invoice_count, COALESCE(s.unbooked_count, 0) AS unbooked_count, COALESCE(s.unbooked_total, 0) AS unbooked_total
  FROM ledger l FULL OUTER JOIN subledger s ON s.ar_account = l.ar_account
)
SELECT b.ar_account, COALESCE(a.account_name, '') AS account_name, b.gl_balance, b.subledger_balance, b.difference, b.without_invoice,
  CASE WHEN ABS(b.difference) <= 0.01 THEN 'OK'
       WHEN b.imported AND ABS(b.difference + b.without_invoice) <= 0.01 THEN 'WARN'
       ELSE 'FAIL' END AS status,
  b.invoice_count, b.unbooked_count, b.unbooked_total
FROM both_sides b
LEFT JOIN accounts a ON a.company_id = cid AND a.account_code = b.ar_account
ORDER BY b.ar_account;

-- Numbers used twice in one fiscal year because they restarted on 1 January
-- (until 2026-12-28, migration 029), as text; NULL when there are none. A macro
-- of its own: `periods` has columns named like integrity's parameters.
CREATE OR REPLACE MACRO numbers_twice(cid, d_from, d_to) AS (
  SELECT STRING_AGG(num, ', ' ORDER BY num) FROM (
    SELECT DISTINCT COALESCE(j.code, '?') || ' ' || a.reference AS num
    FROM vouchers a
    JOIN vouchers b ON b.company_id = a.company_id AND b.journal_id = a.journal_id AND b.reference = a.reference AND b.number_year > a.number_year
    JOIN periods p ON p.company_id = a.company_id AND a.date BETWEEN p.start_date AND p.end_date AND b.date BETWEEN p.start_date AND p.end_date
    LEFT JOIN journals j ON j.journal_id = a.journal_id
    WHERE a.company_id = cid AND a.date BETWEEN CAST(d_from AS DATE) AND CAST(d_to AS DATE) AND b.date BETWEEN CAST(d_from AS DATE) AND CAST(d_to AS DATE)));

-- =============================================================================
-- INTEGRITY_EXTENDED — Additional integrity checks
-- Returns: check_name, status, detail
-- =============================================================================
CREATE OR REPLACE MACRO integrity_extended(cid, start_date, end_date, closing_account) AS TABLE
WITH
-- Trial Balance check (debits = credits)
tb_check AS (
  SELECT
    'Trial Balance' AS check_name,
    -- No vouchers in the period: the sums are NULL, and nothing is out of balance.
    CASE WHEN ROUND(ABS(COALESCE(SUM(debit_home), 0) - COALESCE(SUM(credit_home), 0)), 4) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'Debits: ' || ROUND(COALESCE(SUM(debit_home), 0), 2) || ' | Credits: ' || ROUND(COALESCE(SUM(credit_home), 0), 2)
      || ' | Diff: ' || ROUND(COALESCE(SUM(debit_home), 0) - COALESCE(SUM(credit_home), 0), 4) AS detail
  FROM journal_entries
  WHERE company_id = cid
    AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
),
-- Uncategorised CF accounts (BS accounts with NULL cf_category, excluding P&L)
cf_uncat AS (
  -- A balance-sheet account with no cash flow category that moved in the
  -- period lands in the cash flow statement's "Unclassified" section: FAIL,
  -- so the category gets set (2026-12-07). One with no movement doesn't
  -- touch this period's statement: WARN.
  SELECT
    'Uncategorised CF Accounts' AS check_name,
    CASE WHEN COUNT(*) FILTER (WHERE moved) > 0 THEN 'FAIL'
         WHEN COUNT(*) > 0 THEN 'WARN' ELSE 'OK' END AS status,
    CASE WHEN COUNT(*) = 0 THEN 'All BS accounts have CF category'
         WHEN COUNT(*) FILTER (WHERE moved) > 0 THEN
           COUNT(*) FILTER (WHERE moved) || ' account(s) with entries in the period have no CF category (shown as Unclassified in the cash flow): '
           || STRING_AGG(account_code || ' ' || account_name, ', ' ORDER BY account_code) FILTER (WHERE moved)
         ELSE COUNT(*) || ' account(s) missing CF category: ' || STRING_AGG(account_code || ' ' || account_name, ', ' ORDER BY account_code)
    END AS detail
  FROM (
    SELECT a.account_code, a.account_name,
           EXISTS (SELECT 1 FROM journal_entries je WHERE je.company_id = a.company_id AND je.account_code = a.account_code
                     AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)) AS moved
    FROM accounts a
    WHERE a.company_id = cid
      AND a.account_type IN ('Asset', 'Liability', 'Equity')
      AND a.cf_category IS NULL
      AND (a.is_active = TRUE OR EXISTS (SELECT 1 FROM journal_entries je WHERE je.company_id = a.company_id AND je.account_code = a.account_code
                     AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)))
  ) u
),
-- P&L vs Closing Entry for the specified period
-- The closing account (e.g. 8999) receives the OPPOSITE side of the closing
-- entry, so P&L net + closing account movement should sum to zero.
-- (P&L net = -500 for a loss; closing account credit-debit = +500 → sum = 0.)
pl_close AS (
  SELECT
    'P&L vs Closing Entry' AS check_name,
    CASE WHEN ROUND(ABS(
      COALESCE((SELECT SUM(credit_home-debit_home) FROM journal_entries je
        LEFT JOIN accounts a ON a.company_id=je.company_id AND a.account_code=je.account_code
        WHERE je.company_id=cid AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND a.account_type IN ('Revenue','Expense')), 0)
      +
      COALESCE((SELECT SUM(credit_home-debit_home) FROM journal_entries
        WHERE company_id=cid AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND account_code=closing_account), 0)
    ), 4) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'P&L net: ' || ROUND(
      COALESCE((SELECT SUM(credit_home-debit_home) FROM journal_entries je
        LEFT JOIN accounts a ON a.company_id=je.company_id AND a.account_code=je.account_code
        WHERE je.company_id=cid AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND a.account_type IN ('Revenue','Expense')), 0), 2)
    || ' | Closing entry: ' || ROUND(
      COALESCE((SELECT SUM(credit_home-debit_home) FROM journal_entries
        WHERE company_id=cid AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND account_code=closing_account), 0), 2) AS detail
),
-- Cash flow reconciles (2026-12-07): Net Change in Cash must equal Cash at
-- End − Cash at Beginning. If not, the usual cause is an account set to
-- 'Excluded' that moved together with other accounts; those are named.
cf_check AS (
  SELECT
    'Cash Flow' AS check_name,
    CASE WHEN ABS(net - (cash_end - cash_start)) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'Net change: ' || ROUND(net, 2) || ' | Cash end − start: ' || ROUND(cash_end - cash_start, 2)
      || CASE WHEN ABS(net - (cash_end - cash_start)) > 0.01 AND excluded IS NOT NULL
           THEN ' | Excluded accounts that moved: ' || excluded ELSE '' END AS detail
  FROM (
    SELECT
      COALESCE((SELECT amount FROM cf(cid, start_date, end_date) WHERE account_name = 'Net Change in Cash'), 0) AS net,
      COALESCE((SELECT amount FROM cf(cid, start_date, end_date) WHERE account_name = 'Cash at Beginning of Period'), 0) AS cash_start,
      COALESCE((SELECT amount FROM cf(cid, start_date, end_date) WHERE account_name = 'Cash at End of Period'), 0) AS cash_end,
      (SELECT STRING_AGG(DISTINCT je.account_code, ', ')
         FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
        WHERE je.company_id = cid AND a.cf_category = 'Excluded'
          AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)) AS excluded
  ) t
),
-- Voucher numbering (2026-12-07; Bokföringslagen: every voucher carries an
-- identifier). FAIL: a voucher in the period with no number, or a number
-- used by two vouchers in the same journal and fiscal year. WARN: gaps in a
-- journal's running numbers for the years the period touches (a posting
-- that fails after taking its number leaves one; each needs an
-- explanation). Imported vouchers (csv_import, sie_import) keep their source
-- system's numbers and are left out of the gap count.
number_years AS (
  SELECT DISTINCT number_year AS y FROM vouchers WHERE company_id = cid AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
),
numbering_check AS (
  SELECT
    'Voucher Numbering' AS check_name,
    CASE WHEN missing > 0 OR dups > 0 THEN 'FAIL' WHEN gaps > 0 OR again IS NOT NULL THEN 'WARN' ELSE 'OK' END AS status,
    CASE WHEN missing = 0 AND dups = 0 AND gaps = 0 AND again IS NULL THEN 'Every voucher numbered, no number reused, no gaps'
      ELSE CONCAT_WS(' | ',
        CASE WHEN missing > 0 THEN missing || ' voucher(s) without a number' END,
        CASE WHEN dups > 0 THEN dups || ' number(s) used twice: ' || dup_list END,
        CASE WHEN gaps > 0 THEN gaps || ' gap(s): ' || gap_list END,
        CASE WHEN again IS NOT NULL THEN 'Twice in the fiscal year, from when numbers ran per calendar year; both stay: ' || again END)
    END AS detail
  FROM (
    SELECT
      (SELECT COUNT(*) FROM (
         SELECT batch_id FROM journal_entries WHERE company_id = cid
           AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
         GROUP BY batch_id HAVING MAX(reference) IS NULL)) AS missing,
      (SELECT COUNT(*) FROM (
         SELECT journal_id, number_year, reference FROM (
           SELECT batch_id, journal_id, number_year, reference FROM vouchers
           WHERE company_id = cid AND journal_id IS NOT NULL AND reference IS NOT NULL
             AND number_year IN (SELECT y FROM number_years))
         GROUP BY journal_id, number_year, reference HAVING COUNT(DISTINCT batch_id) > 1)) AS dups,
      (SELECT STRING_AGG(j.code || ' ' || d.y || '/' || d.reference, ', ') FROM (
         SELECT journal_id, number_year AS y, reference FROM (
           SELECT batch_id, journal_id, number_year, reference FROM vouchers
           WHERE company_id = cid AND journal_id IS NOT NULL AND reference IS NOT NULL
             AND number_year IN (SELECT y FROM number_years))
         GROUP BY journal_id, number_year, reference HAVING COUNT(DISTINCT batch_id) > 1) d
         LEFT JOIN journals j ON j.journal_id = d.journal_id) AS dup_list,
      (SELECT COALESCE(SUM(g), 0) FROM (
         SELECT MAX(n) - MIN(n) + 1 - COUNT(DISTINCT n) AS g FROM (
           SELECT journal_id, number_year AS y, TRY_CAST(reference AS INTEGER) AS n FROM vouchers
           WHERE company_id = cid AND journal_id IS NOT NULL AND regexp_matches(reference, '^[0-9]+$')
             AND source NOT IN ('csv_import', 'sie_import')
             AND number_year IN (SELECT y FROM number_years))
         GROUP BY journal_id, y)) AS gaps,
      (SELECT STRING_AGG(code || ' ' || y || ' (' || g || ')', ', ') FROM (
         SELECT j.code, x.y, MAX(x.n) - MIN(x.n) + 1 - COUNT(DISTINCT x.n) AS g FROM (
           SELECT journal_id, number_year AS y, TRY_CAST(reference AS INTEGER) AS n FROM vouchers
           WHERE company_id = cid AND journal_id IS NOT NULL AND regexp_matches(reference, '^[0-9]+$')
             AND source NOT IN ('csv_import', 'sie_import')
             AND number_year IN (SELECT y FROM number_years)) x
         LEFT JOIN journals j ON j.journal_id = x.journal_id
         GROUP BY j.code, x.y HAVING MAX(x.n) - MIN(x.n) + 1 - COUNT(DISTINCT x.n) > 0)) AS gap_list,
      numbers_twice(cid, start_date, end_date) AS again
  ) t
),
-- AP Subledger vs GL (P2-3)
-- AP subledger vs GL at the period end: the AP Control report's own
-- point-in-time reconciliation (ap_control below), so the two never disagree
-- (2026-12-07). The old check compared period movements with bills dated in
-- the period, which flagged every prior-year bill paid this year and every
-- cash-method bill, and gave different numbers from the AP Control report.
ap_control_check AS (
  SELECT
    'AP Subledger vs GL' AS check_name,
    CASE WHEN n = 0 THEN 'OK' WHEN any_fail THEN 'FAIL' WHEN any_warn THEN 'WARN' ELSE 'OK' END AS status,
    CASE WHEN n = 0 THEN 'No payables'
         ELSE 'GL: ' || ROUND(gl, 2) || ' | Subledger: ' || ROUND(sub, 2) END AS detail
  FROM (
    SELECT COUNT(*) AS n, BOOL_OR(status = 'FAIL') AS any_fail, BOOL_OR(status = 'WARN') AS any_warn,
           SUM(gl_balance) AS gl, SUM(subledger_balance) AS sub
    FROM ap_control(cid, end_date)
  ) t
),
-- The same for customers; only where invoices have been issued.
ar_control_check AS (
  SELECT 'AR Subledger vs GL' AS check_name,
    CASE WHEN any_fail THEN 'FAIL' WHEN any_warn THEN 'WARN' ELSE 'OK' END AS status,
    'GL: ' || ROUND(gl, 2) || ' | Subledger: ' || ROUND(sub, 2)
      || CASE WHEN any_fail OR any_warn THEN ' | Booked without an invoice: ' || ROUND(other, 2) ELSE '' END AS detail
  FROM (
    SELECT COUNT(*) AS n, BOOL_OR(status = 'FAIL') AS any_fail, BOOL_OR(status = 'WARN') AS any_warn,
           SUM(gl_balance) AS gl, SUM(subledger_balance) AS sub, SUM(without_invoice) AS other
    FROM ar_control(cid, end_date)
  ) t WHERE n > 0
)
SELECT * FROM tb_check
UNION ALL
SELECT * FROM cf_uncat
UNION ALL
SELECT * FROM pl_close
UNION ALL
SELECT * FROM cf_check
UNION ALL
SELECT * FROM numbering_check
UNION ALL
SELECT * FROM ap_control_check
UNION ALL
SELECT * FROM ar_control_check;
