'use strict';
// 029 — voucher numbers run per fiscal year (2026-12-28). They restarted every
// 1 January, so a year from September to August got two vouchers numbered
// MISC 00001. Each voucher now says which year's series its number belongs to:
// 2026 for a calendar year, else the first day of the fiscal year, 20250901.
//
// No voucher is renumbered: those with a journal keep the calendar year they
// were numbered in, and the next number follows the highest one in the fiscal
// year (api/src/db.js nextNumbers). Imported ones without a journal carry
// another program's numbers, which were per fiscal year all along.
exports.up = async ({ run }) => {
  await run(`DROP INDEX IF EXISTS uq_voucher_number`); // back at every start: db/migrate.js ensureVoucherKey
  await run(`ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS number_year INTEGER`);
  await run(`UPDATE vouchers SET number_year = year(date)`);
  await run(`UPDATE vouchers SET number_year = y.k FROM (
      SELECT v.company_id, v.batch_id, MIN(CAST(strftime(p.start_date, '%Y%m%d') AS INTEGER)) AS k
      FROM vouchers v JOIN periods p ON p.company_id = v.company_id AND v.date BETWEEN p.start_date AND p.end_date
      WHERE v.journal_id IS NULL AND date_diff('day', p.start_date, p.end_date) >= 299
        AND NOT (strftime(p.start_date, '%m%d') = '0101' AND strftime(p.end_date, '%m%d') = '1231' AND year(p.start_date) = year(p.end_date))
      GROUP BY 1, 2) y
    WHERE y.company_id = vouchers.company_id AND y.batch_id = vouchers.batch_id`);
};
