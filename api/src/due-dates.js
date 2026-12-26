'use strict';
/**
 * freeBooks — due dates from the jurisdiction pack (filings/*.json `due`).
 *
 * Rules (closed set, checked by tests/jurisdiction-packs.mjs):
 *   fy_end_plus_months        { months, endOfMonth: true } — endOfMonth: the
 *                             last day of that month, whatever day the period ended
 *   date_in_later_year        { yearsAfter, month, day }
 *   nth_day_after_period_end  { day }
 *   nth_of_month              { monthsAfter, day, dayInMonth: { "8": 17 } }
 *   by_end_month              { table: [{ through, month, day }] } — the period
 *                             ends in month <= through: due the next time that
 *                             month and day come round
 *   by_vat_frequency          { monthly, monthlyLarge: { over, … }, quarterly,
 *                             annual, annualEuTrade, euBoxes } — each a rule
 * `weekend: "next"` moves a Saturday or Sunday to the Monday. `replaces` lists
 * rules the pack used before, so dates they gave are brought up to date.
 */

function addDays(ymd, n) {
  const dt = new Date(ymd + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function addMonths(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  // Clamp to the target month's last day (Aug 31 + 6 months = Feb 28).
  const lastDay = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, lastDay))).toISOString().slice(0, 10);
}
const ymdOf = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const LEAF = {
  fy_end_plus_months: (r, end) => {
    const date = addMonths(end, Number(r.months || 0));
    return r.endOfMonth ? addDays(addMonths(date.slice(0, 8) + '01', 1), -1) : date;
  },
  date_in_later_year: (r, end) => ymdOf(Number(end.slice(0, 4)) + Number(r.yearsAfter), r.month, r.day),
  nth_day_after_period_end: (r, end) => addDays(end, Number(r.day || 0)),
  nth_of_month: (r, end) => {
    const [y, m] = addMonths(end.slice(0, 8) + '01', Number(r.monthsAfter)).split('-').map(Number);
    return ymdOf(y, m, (r.dayInMonth && r.dayInMonth[String(m)]) || r.day);
  },
  by_end_month: (r, end) => {
    const [y, m] = end.split('-').map(Number);
    const row = r.table.find((x) => m <= x.through);
    return row ? ymdOf(row.month > m ? y : y + 1, row.month, row.day) : null;
  },
};
function leafDate(rule, end, weekend) {
  if (!rule || !LEAF[rule.rule]) return null;
  let date = LEAF[rule.rule](rule, end);
  if (date && weekend === 'next') {
    const wd = new Date(date + 'T00:00:00Z').getUTCDay();
    if (wd === 6) date = addDays(date, 2); else if (wd === 0) date = addDays(date, 1);
  }
  return date;
}

/** The due date for a period ending on `end`. facts: { frequency, euTrade, turnover }. */
function dueDate(due, end, facts) {
  if (!due) return null;
  if (due.rule !== 'by_vat_frequency') return leafDate(due, end, due.weekend);
  const f = facts || {};
  let rule = due[f.frequency] || due.annual;
  if (rule === due.annual && f.euTrade && due.annualEuTrade) rule = due.annualEuTrade;
  if (rule === due.monthly && due.monthlyLarge && Number(f.turnover) > due.monthlyLarge.over) rule = due.monthlyLarge;
  return leafDate(rule, end, due.weekend);
}

/** Every date the pack's rules, now or before, could have given: a stored date
 *  that is one of these was not chosen by the user. */
function possibleDates(due, end) {
  if (!due) return [];
  const rules = due.rule === 'by_vat_frequency' ? [due.monthly, due.monthlyLarge, due.quarterly, due.annual, due.annualEuTrade] : [due];
  return rules.map((r) => leafDate(r, end, due.weekend)).concat((due.replaces || []).map((r) => leafDate(r, end))).filter(Boolean);
}

module.exports = { dueDate, possibleDates, addDays, addMonths, RULES: [...Object.keys(LEAF), 'by_vat_frequency'] };
