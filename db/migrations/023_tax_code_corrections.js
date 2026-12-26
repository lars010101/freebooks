'use strict';
// 023 — corrections to tax codes that came with the country packs (2026-12-26).
// Only texts and boxes still as the pack wrote them: a company's own stay.
exports.up = async ({ run }) => {
  const text = (code, was, now) => run(`UPDATE vat_codes SET description = '${now}' WHERE vat_code = '${code}' AND description = '${was}'`);
  // Sweden: food is 6 %, not 12 %, from 2026-04-01 to 2027-12-31.
  await text('SE12', 'Reduced rate 12% (food, hotels)', 'Reduced rate 12% (restaurants, hotels)');
  await text('SE6', 'Reduced rate 6% (books, transport, culture)', 'Reduced rate 6% (books, travel, culture; food to end 2027)');
  // Singapore: the value of reverse-charge purchases also goes in boxes 1 and
  // 5. Not on a code already used: that would change returns already filed.
  await run(`UPDATE vat_codes SET report_box = '1,6/5+14,7' WHERE vat_code = 'SGRC' AND report_box = ',6/14,7'
    AND company_id NOT IN (SELECT DISTINCT company_id FROM journal_entries WHERE vat_code = 'SGRC')`);
};
