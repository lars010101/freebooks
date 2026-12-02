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
-- BS — Balance Sheet
-- Returns: row_type, account_type, bs_category, account_code, account_name, balance
-- =============================================================================
CREATE OR REPLACE MACRO bs(cid, as_of_date) AS TABLE
WITH base AS (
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
-- =============================================================================
CREATE OR REPLACE MACRO tb(cid, start_date, end_date) AS TABLE
SELECT
  je.account_code,
  a.account_name,
  a.account_type,
  SUM(je.debit_home)  AS total_debit,
  SUM(je.credit_home) AS total_credit,
  SUM(je.debit_home) - SUM(je.credit_home) AS net_balance
FROM journal_entries je
LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
WHERE je.company_id = cid
  AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
GROUP BY je.account_code, a.account_name, a.account_type
ORDER BY a.account_type, je.account_code;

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
ORDER BY je.date, je.batch_id, je.account_code;

-- =============================================================================
-- CF — Cash Flow Statement (indirect method)
-- Returns: row_type, section, account_code, account_name, amount, sort1, sort2
-- =============================================================================
CREATE OR REPLACE MACRO cf(cid, start_date, end_date) AS TABLE
WITH
-- Net Income from P&L accounts
net_income AS (
  SELECT
    'Operating' AS section,
    NULL AS account_code,
    'Net Income' AS account_name,
    -- Net Income = Revenue - Expenses. Use credit-debit for all P&L:
    -- Revenue (credit-normal): credit-debit = positive income
    -- Expense (debit-normal): credit-debit = negative (expense reduces income)
    SUM(je.credit_home - je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.account_type IN ('Revenue', 'Expense')
),
-- Working Capital movements (credit - debit: positive = cash inflow)
op_wc AS (
  SELECT
    'Operating' AS section,
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.cf_category = 'Op-WC'
  GROUP BY je.account_code, a.account_name
),
-- Tax
op_tax AS (
  SELECT
    'Operating' AS section,
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.cf_category = 'Tax'
  GROUP BY je.account_code, a.account_name
),
-- Investing (credit-debit: positive = cash inflow from asset disposal)
investing AS (
  SELECT
    'Investing' AS section,
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.cf_category = 'Investing'
  GROUP BY je.account_code, a.account_name
),
-- Financing (credit-debit: positive = cash inflow from new borrowings/equity)
financing AS (
  SELECT
    'Financing' AS section,
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.cf_category = 'Financing'
  GROUP BY je.account_code, a.account_name
),
-- Non-cash activities (IAS 7.43 — disclosed separately)
-- Tag the RE/equity contra account as 'NonCash'. Both sides of a non-cash
-- financing entry are then visible: the Financing side (e.g. 203080 Share Capital)
-- shows a credit, and the NonCash side (e.g. 203070 RE) shows a debit.
-- Both are included in net_change so they cancel exactly to zero.
non_cash AS (
  SELECT
    'NonCash' AS section,
    je.account_code,
    a.account_name,
    SUM(je.credit_home) - SUM(je.debit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    AND a.cf_category = 'NonCash'
  GROUP BY je.account_code, a.account_name
),
-- Opening cash balance (before period)
opening_cash AS (
  SELECT
    'Cash' AS section,
    NULL AS account_code,
    'Cash at Beginning of Period' AS account_name,
    SUM(je.debit_home) - SUM(je.credit_home) AS amount
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date < CAST(start_date AS DATE)
    AND a.cf_category = 'Cash'
),
-- All account lines
all_lines AS (
  SELECT 'Net Income'  AS subsection, section, account_code, account_name, amount FROM net_income
  UNION ALL
  SELECT 'Op-WC'       AS subsection, section, account_code, account_name, amount FROM op_wc
  UNION ALL
  SELECT 'Tax'         AS subsection, section, account_code, account_name, amount FROM op_tax
  UNION ALL
  SELECT 'Investing'   AS subsection, section, account_code, account_name, amount FROM investing
  UNION ALL
  SELECT 'Financing'   AS subsection, section, account_code, account_name, amount FROM financing
  UNION ALL
  SELECT 'NonCash'     AS subsection, section, account_code, account_name, amount FROM non_cash
),
-- Subtotals per section
section_totals AS (
  SELECT section, NULL AS account_code,
    'Total ' || section AS account_name,
    SUM(amount) AS amount
  FROM all_lines
  GROUP BY section
),
-- Grand total
net_change AS (
  SELECT NULL AS account_code, 'Net Change in Cash' AS account_name, SUM(amount) AS amount
  FROM section_totals
)
SELECT
  'account'  AS row_type,
  section,
  account_code,
  account_name,
  amount,
  CASE section WHEN 'Operating' THEN 1 WHEN 'Investing' THEN 2 WHEN 'Financing' THEN 3 WHEN 'NonCash' THEN 7 ELSE 4 END AS sort1,
  1 AS sort2
FROM all_lines
UNION ALL
SELECT
  'subtotal' AS row_type,
  section,
  NULL AS account_code,
  account_name,
  amount,
  CASE section WHEN 'Operating' THEN 1 WHEN 'Investing' THEN 2 WHEN 'Financing' THEN 3 WHEN 'NonCash' THEN 7 ELSE 4 END AS sort1,
  2 AS sort2
FROM section_totals
UNION ALL
SELECT
  'total'       AS row_type,
  'Net Change'  AS section,
  NULL          AS account_code,
  account_name,
  amount,
  5             AS sort1,
  3             AS sort2
FROM net_change
UNION ALL
SELECT
  'total'       AS row_type,
  'Cash'        AS section,
  NULL          AS account_code,
  account_name,
  amount,
  6             AS sort1,
  1             AS sort2
FROM opening_cash
UNION ALL
SELECT
  'total'       AS row_type,
  'Cash'        AS section,
  NULL          AS account_code,
  'Cash at End of Period' AS account_name,
  (SELECT SUM(je2.debit_home) - SUM(je2.credit_home)
   FROM journal_entries je2
   LEFT JOIN accounts a2 ON a2.company_id = je2.company_id AND a2.account_code = je2.account_code
   WHERE je2.company_id = cid AND je2.date <= CAST(end_date AS DATE) AND a2.cf_category = 'Cash') AS amount,
  6             AS sort1,
  2             AS sort2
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
)
SELECT
  ac.account_code,
  ac.account_name,
  COALESCE(o.opening_balance, 0) AS opening_balance,
  COALESCE(m.movements, 0)       AS movements,
  COALESCE(o.opening_balance, 0) + COALESCE(m.movements, 0) AS closing_balance
FROM all_codes ac
LEFT JOIN opening    o ON o.account_code = ac.account_code
LEFT JOIN period_mvt m ON m.account_code = ac.account_code
ORDER BY ac.account_code;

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
    CASE WHEN ABS(
      SUM(CASE WHEN account_type = 'Asset'     THEN debit_home - credit_home ELSE 0 END) -
      SUM(CASE WHEN account_type = 'Liability' THEN credit_home - debit_home ELSE 0 END) -
      SUM(CASE WHEN account_type = 'Equity'    THEN credit_home - debit_home ELSE 0 END)
    ) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'Assets: ' || ROUND(SUM(CASE WHEN account_type='Asset' THEN debit_home-credit_home ELSE 0 END), 2)
    || ' | Liab+Equity: ' || ROUND(
      SUM(CASE WHEN account_type='Liability' THEN credit_home-debit_home ELSE 0 END) +
      SUM(CASE WHEN account_type='Equity'    THEN credit_home-debit_home ELSE 0 END), 2
    ) AS detail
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
)
SELECT * FROM bs_check
UNION ALL
SELECT * FROM batch_check
UNION ALL
SELECT * FROM orphan_check
UNION ALL
SELECT * FROM zero_check;

-- =============================================================================
-- GL — General Ledger
-- =============================================================================

CREATE OR REPLACE MACRO gl(cid, start_date, end_date) AS TABLE
WITH
-- Accounts that have activity in the selected period
active_accounts AS (
  SELECT DISTINCT je.account_code, a.account_name
  FROM journal_entries je
  LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
  WHERE je.company_id = cid
    AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
),
-- Opening balance per account: net debit-credit before period start
-- P2-1: temporary accounts (Revenue, Expense, Cost of Sales, Closing) always
-- open at 0 — their cumulative balances must not carry into the period.
opening AS (
  SELECT
    aa.account_code,
    aa.account_name,
    COALESCE(
      CASE WHEN a.account_type IN ('Revenue', 'Expense', 'Cost of Sales', 'Closing')
           THEN 0
           ELSE SUM(je.debit_home) - SUM(je.credit_home)
      END, 0
    ) AS opening_balance
  FROM active_accounts aa
  LEFT JOIN accounts a ON a.company_id = cid AND a.account_code = aa.account_code
  LEFT JOIN journal_entries je ON je.company_id = cid
    AND je.account_code = aa.account_code
    AND je.date < CAST(start_date AS DATE)
  GROUP BY aa.account_code, aa.account_name, a.account_type
)
-- Opening balance pseudo-rows (sorted before period transactions via date trick)
SELECT
  CAST(start_date AS DATE) - 1 AS date,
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
  CASE WHEN o.opening_balance < 0  THEN -o.opening_balance ELSE 0 END AS credit_home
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
  je.credit_home
FROM journal_entries je
LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
WHERE je.company_id = cid
  AND je.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
ORDER BY account_code, date, batch_id;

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
-- INTEGRITY_EXTENDED — Additional integrity checks
-- Returns: check_name, status, detail
-- =============================================================================
CREATE OR REPLACE MACRO integrity_extended(cid, start_date, end_date, closing_account) AS TABLE
WITH
-- Trial Balance check (debits = credits)
tb_check AS (
  SELECT
    'Trial Balance' AS check_name,
    CASE WHEN ROUND(ABS(SUM(debit_home) - SUM(credit_home)), 4) <= 0.01 THEN 'OK' ELSE 'FAIL' END AS status,
    'Debits: ' || ROUND(SUM(debit_home), 2) || ' | Credits: ' || ROUND(SUM(credit_home), 2)
      || ' | Diff: ' || ROUND(SUM(debit_home) - SUM(credit_home), 4) AS detail
  FROM journal_entries
  WHERE company_id = cid
    AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
),
-- Uncategorised CF accounts (BS accounts with NULL cf_category, excluding P&L)
cf_uncat AS (
  SELECT
    'Uncategorised CF Accounts' AS check_name,
    CASE WHEN COUNT(*) = 0 THEN 'OK' ELSE 'WARN' END AS status,
    CASE WHEN COUNT(*) = 0 THEN 'All BS accounts have CF category'
      ELSE COUNT(*) || ' account(s) missing CF category: '
        || STRING_AGG(account_code || ' ' || account_name, ', ')
    END AS detail
  FROM accounts
  WHERE company_id = cid
    AND account_type IN ('Asset', 'Liability', 'Equity')
    AND cf_category IS NULL
    AND is_active = TRUE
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
-- AP Subledger vs GL (P2-3)
-- Period-range check: AP journal movements in period should match bill postings
-- (new bills minus payments). FX bills with small diff → WARN.
ap_control_check AS (
  SELECT
    'AP Subledger vs GL' AS check_name,
    -- reversed_by IS NULL deliberately NOT applied to this net (credit-debit)
    -- GL sum, unlike the one-sided debit_home "payments applied" sums below
    -- (those genuinely need it — there's no natural offsetting within a
    -- one-sided sum). Here it would exclude a reversed original entry while
    -- still counting its reversal, so a fully-cancelled pair nets to the
    -- REVERSAL's amount instead of zero — found 2026-09-15 on test23, where
    -- 27 reversal pairs skewed this "OK" check's GL figure by over $1,000.
    -- A plain SUM naturally nets a reversal pair to zero without any filter.
    CASE WHEN ABS(
      COALESCE((SELECT SUM(credit_home - debit_home) FROM journal_entries
        WHERE company_id = cid
        AND account_code IN (SELECT DISTINCT ap_account FROM bills WHERE company_id = cid)
        AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)), 0)
      -
      COALESCE((SELECT SUM(b.amount_home) FROM bills b
        WHERE b.company_id = cid
        AND b.status = 'posted'
        AND b.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)), 0)
      +
      COALESCE((SELECT SUM(je.debit_home) FROM journal_entries je
        JOIN bills b ON b.bill_id = je.bill_id AND b.company_id = je.company_id
        WHERE b.company_id = cid
        AND b.status = 'posted'
        AND b.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND je.account_code = b.ap_account
        AND je.debit > 0
        AND je.reversed_by IS NULL), 0)
    ) <= 0.01 THEN 'OK'
    WHEN EXISTS (
      SELECT 1 FROM bills b
      WHERE b.company_id = cid
      AND b.status = 'posted'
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
      AND b.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
    ) THEN 'WARN'
    ELSE 'FAIL' END AS status,
    -- Same net-sum, same reversed_by fix as the status CASE above — this is
    -- only the human-readable "detail" string, must report the same number.
    'GL: ' || ROUND(COALESCE((SELECT SUM(credit_home - debit_home) FROM journal_entries
      WHERE company_id = cid
      AND account_code IN (SELECT DISTINCT ap_account FROM bills WHERE company_id = cid)
      AND date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)), 0), 2)
    || ' | Subledger: ' || ROUND(
      COALESCE((SELECT SUM(b.amount_home) FROM bills b
        WHERE b.company_id = cid
        AND b.status = 'posted'
        AND b.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)), 0)
      -
      COALESCE((SELECT SUM(je.debit_home) FROM journal_entries je
        JOIN bills b ON b.bill_id = je.bill_id AND b.company_id = je.company_id
        WHERE b.company_id = cid
        AND b.status = 'posted'
        AND b.date BETWEEN CAST(start_date AS DATE) AND CAST(end_date AS DATE)
        AND je.account_code = b.ap_account
        AND je.debit > 0
        AND je.reversed_by IS NULL), 0)
    , 2) AS detail
)
SELECT * FROM tb_check
UNION ALL
SELECT * FROM cf_uncat
UNION ALL
SELECT * FROM pl_close
UNION ALL
SELECT * FROM ap_control_check;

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
  WHERE b.company_id = cid
    AND b.status = 'posted'
    AND b.booked_at IS NOT NULL
    AND b.date <= CAST(as_of_date AS DATE)
  GROUP BY b.ap_account
),
-- Cash method: approved bills whose cost isn't booked yet (paid at payment
-- time or booked at year end). Not in the GL, so not in the comparison.
unbooked_side AS (
  SELECT b.ap_account, COUNT(*) AS unbooked_count,
         SUM(CASE WHEN COALESCE(b.doc_type, 'bill') = 'credit_note' THEN -(b.amount - b.amount_paid) ELSE b.amount - b.amount_paid END) AS unbooked_total
  FROM bills b
  WHERE b.company_id = cid AND b.status = 'posted' AND b.booked_at IS NULL AND b.cash_lines IS NOT NULL
    AND b.date <= CAST(as_of_date AS DATE)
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
        AND b.status = 'posted'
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
