'use strict';
// 028 — customer payments and credit notes (#1): each voucher line says which
// customer invoice it belongs to, as bill_id does for bills. A payment can
// settle several invoices in one voucher, so it can't sit on the voucher.
// (The journal_entries view gets the column from db/views.sql, at every start.)
exports.up = async ({ run }) => {
  await run(`ALTER TABLE voucher_lines ADD COLUMN IF NOT EXISTS invoice_id VARCHAR`);
  await run(`UPDATE voucher_lines SET invoice_id = i.invoice_id FROM invoices i
    WHERE i.company_id = voucher_lines.company_id AND i.batch_id = voucher_lines.batch_id AND voucher_lines.invoice_id IS NULL`);
};
