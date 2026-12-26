'use strict';
/**
 * freeBooks — Reconciliation-alert scanner (#138)
 *
 * Server job: on startup + every FREEBOOKS_RECONCILIATION_SCAN_MS (default
 * daily). Same shape as reminder-scanner.js / bills-due-scanner.js.
 *
 * Replaces the Inbox's former 'reconciliation' filter view: a reconciliation
 * alert carries no in-place decision, only a "go look" verb (o = open in
 * Bank Reconciliation) — that's a notification, not an approval queue item.
 * Cash-category accounts holding entries uncleared for more than 30 days
 * raise a bell notification linking to the account's reconciliation tab.
 *
 * Dedupe: one open notification per account (issue_key = reconciliation:
 * <company>:<account_code>). Recomputed live from journal_entries/
 * reconciliations each scan — nothing persisted beyond the notification row
 * itself (R8: aggregate, never stage).
 */

const { query } = require('./db');
const { raiseNotification, nt } = require('./notifications');

const SCAN_MS = parseInt(process.env.FREEBOOKS_RECONCILIATION_SCAN_MS || (24 * 60 * 60 * 1000), 10);

/**
 * Run one scan cycle. Called on boot and on the interval timer.
 * Never throws — failures are logged, not fatal.
 */
async function runReconciliationScan() {
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (a settings edit inserts a fresh row rather than updating in place),
    // so a company that's ever had its settings edited would otherwise be
    // scanned once per historical row per cycle.
    const companies = await query(`SELECT company_id FROM v_companies_latest ORDER BY company_id`);
    let notified = 0;
    for (const co of companies) {
      try {
        notified += await scanCompany(co.company_id);
      } catch (e) {
        console.error(`Reconciliation scan error for ${co.company_id}:`, e.message);
      }
    }
    return { scanned: companies.length, notified };
  } catch (e) {
    console.error('Reconciliation scan failed:', e.message);
    return { error: e.message };
  }
}

async function scanCompany(companyId) {
  const rows = await query(
    `SELECT a.account_code, a.account_name,
            COUNT(DISTINCT je.batch_id) AS stale_count,
            MIN(je.date) AS oldest_date
     FROM journal_entries je
     JOIN accounts a ON a.account_code = je.account_code AND a.company_id = je.company_id
     LEFT JOIN reconciliations r
       ON r.company_id = je.company_id AND r.batch_id = je.batch_id AND r.account_code = je.account_code
     WHERE je.company_id = @companyId AND a.cf_category = 'Cash' AND r.batch_id IS NULL
       AND je.reversed_by IS NULL AND je.reverses IS NULL
       AND CAST(je.date AS DATE) < CAST(CURRENT_DATE AS DATE) - INTERVAL '30 days'
     GROUP BY a.account_code, a.account_name`,
    { companyId }
  );

  let notified = 0;
  for (const row of rows) {
    const oldestStr = String(row.oldest_date).slice(0, 10);
    const count = Number(row.stale_count);
    const issueKey = `reconciliation:${companyId}:${row.account_code}`;
    const msg = nt('{n} uncleared entry in {account} older than 30 days (oldest {date})|{n} uncleared entries in {account} older than 30 days (oldest {date})',
      { n: count, account: row.account_code + ' — ' + (row.account_name || ''), date: oldestStr });
    const linkUrl = `/${companyId}/bank?tab=reconciliation`;
    const raised = await raiseNotification(companyId, 'reconciliation-alert', msg, issueKey, linkUrl);
    if (raised) notified++;
  }
  return notified;
}


module.exports = { runReconciliationScan, scanCompany, SCAN_MS };
