'use strict';
/**
 * freeBooks — Reminder due-soon scanner (calendar-reminders-documents-spec.md §4.4)
 *
 * Server job: on startup + every FREEBOOKS_REMINDER_SCAN_MS (default daily —
 * due dates don't move hour to hour, unlike FX rate gaps). Same shape as
 * fx-scanner.js: a second producer into the notifications table, the bell UI
 * needs no changes at all.
 *
 * Reuses periods-page-service.js's listReminders (not a duplicate query) so
 * the same idempotent seed-once-from-the-jurisdiction-pack step runs here
 * too — a system reminder starts generating due-soon alerts on this scanner's
 * own schedule, not only after a human has opened the Reminders tab once.
 */

const { query } = require('./db');
const { listReminders } = require('./periods-page-service');
const { raiseNotification, nt } = require('./notifications');

const SCAN_MS = parseInt(process.env.FREEBOOKS_REMINDER_SCAN_MS || (24 * 60 * 60 * 1000), 10);
const LEAD_DAYS = parseInt(process.env.FREEBOOKS_REMINDER_LEAD_DAYS || '7', 10);

/**
 * Run one scan cycle. Called on boot and on the interval timer.
 * Never throws — failures are logged, not fatal.
 */
async function runReminderScan() {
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
        console.error(`Reminder scan error for ${co.company_id}:`, e.message);
      }
    }
    return { scanned: companies.length, notified };
  } catch (e) {
    console.error('Reminder scan failed:', e.message);
    return { error: e.message };
  }
}

async function scanCompany(companyId) {
  const { reminders } = await listReminders({ companyId, body: {} });
  const today = new Date();
  const dates = require('./dates');
  const horizon = dates.today(new Date(today.getFullYear(), today.getMonth(), today.getDate() + LEAD_DAYS));
  const todayStr = dates.today(today);

  let notified = 0;
  for (const r of reminders) {
    if (r.done || !r.due_date) continue;
    const due = String(r.due_date).slice(0, 10);
    if (due > horizon) continue; // not due soon yet
    const overdue = due < todayStr;
    const issueKey = `reminder-due:${companyId}:${r.reminder_id}`;
    const msg = overdue
      ? nt('Reminder overdue: "{label}" was due {date}', { label: r.label, date: due })
      : nt('Reminder due soon: "{label}" is due {date}', { label: r.label, date: due });
    const raised = await raiseNotification(companyId, 'reminder-due', msg, issueKey);
    if (raised) notified++;
  }
  return notified;
}


module.exports = { runReminderScan, scanCompany, SCAN_MS };
