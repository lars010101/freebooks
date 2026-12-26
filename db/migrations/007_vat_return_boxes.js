'use strict';
// 007 — VAT return boxes per direction (docs/receivables-spec.md §2).
//
// vat_codes.report_box changes meaning: "<sales net>,<sales VAT>/<purchase
// net>,<purchase VAT>" (api/src/vat.js parseReportBox). Until now one box
// string served both directions, so purchase VAT under e.g. SE25 landed in
// the sales boxes (05/10) instead of 48, and several SE boxes were wrong
// (12 % and 6 % sales nets go to 05; reverse-charge VAT to 30/31, not 21/23).
//
// For each company's codes: a row still holding the old pack value gets the
// new pack value (a value the user changed is left alone; it reads as a
// legacy box with purchases unassigned until edited). Descriptions still
// equal to the old pack text are updated the same way. Codes the pack has
// gained (SE: SERCG, SERCX, SEEUG, SEEUS, SEEXP, SEEXS) are added to
// companies that already have that pack's codes; a company with no VAT codes
// (e.g. VAT booked straight to accounts) gets none.
//
// Journal lines are not touched: direction is read from each line's account
// at report time.
const fs = require('fs');
const path = require('path');

const OLD_BOX = {
  SE25: '05,10', SE12: '06,11', SE6: '07,12', SE0: '08', SERC: '20,21,48', SERC12: '22,23,48',
  SG9: '6,7', SG0: '2', SGEX: '3', SGRC: '14,15,7',
};
const OLD_DESC = {
  SE0: 'Zero rate / exempt / export',
  SERC: 'Reverse charge 25% (EU purchases)',
  SERC12: 'Reverse charge 12% (EU purchases, reduced)',
};

exports.up = async ({ run, all }) => {
  const packDir = path.join(__dirname, '..', 'jurisdictions');
  const companies = await all(
    `SELECT company_id, jurisdiction FROM (
       SELECT company_id, jurisdiction, ROW_NUMBER() OVER (PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies
     ) WHERE rn = 1`);
  const packs = {};
  const pack = (j) => {
    if (!(j in packs)) {
      const p = path.join(packDir, j, 'vat_codes.json');
      packs[j] = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
    }
    return packs[j];
  };
  for (const co of companies) {
    const codes = pack(co.jurisdiction || 'SE');
    if (!codes) continue;
    const rows = await all(`SELECT vat_code, report_box, description, effective_from FROM vat_codes WHERE company_id = $c`, { c: co.company_id });
    if (!rows.length) continue;
    const have = new Map(rows.map((r) => [r.vat_code, r]));
    const packCodes = new Set(codes.map((c) => c.vat_code));
    if (!rows.some((r) => packCodes.has(r.vat_code))) continue; // not this pack's codes
    for (const c of codes) {
      const row = have.get(c.vat_code);
      if (row) {
        if (OLD_BOX[c.vat_code] !== undefined && (row.report_box || '') === OLD_BOX[c.vat_code]) {
          await run(`UPDATE vat_codes SET report_box = $b WHERE company_id = $c AND vat_code = $v`, { b: c.report_box, c: co.company_id, v: c.vat_code });
        }
        if (OLD_DESC[c.vat_code] && row.description === OLD_DESC[c.vat_code]) {
          await run(`UPDATE vat_codes SET description = $d WHERE company_id = $c AND vat_code = $v`, { d: c.description, c: co.company_id, v: c.vat_code });
        }
      } else {
        const from = rows.map((r) => String(r.effective_from).slice(0, 10)).sort()[0] || '2000-01-01';
        await run(
          `INSERT INTO vat_codes (company_id, vat_code, description, rate, vat_account_input, vat_account_output, report_box, is_reverse_charge, is_active, effective_from, effective_to)
           VALUES ($c, $v, $d, $r, $i, $o, $b, $rc, true, CAST($f AS DATE), NULL)`,
          { c: co.company_id, v: c.vat_code, d: c.description, r: c.rate, i: c.vat_account_input || null, o: c.vat_account_output || null,
            b: c.report_box || null, rc: !!c.is_reverse_charge, f: from });
      }
    }
  }
};
