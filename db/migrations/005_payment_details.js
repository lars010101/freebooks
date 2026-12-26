'use strict';
// 005 — supplier payment details (2026-12-02).
//
// partners: bankgiro, plusgiro (digits only), iban, bic (upper case, no
// spaces) — where to pay this vendor. Checked by api/src/paydetails.js.
// bills: payment_reference — the OCR (digits) or message to pay with;
// pay_to — JSON {bankgiro, plusgiro, iban} as printed on the invoice (the
// agent reads it), compared with the vendor's stored details to catch an
// invoice that asks for payment somewhere else.
//
// Additive and safe on a fresh database.
exports.up = async ({ run, all }) => {
  const have = async (table) => new Set((await all(`SELECT column_name FROM duckdb_columns() WHERE table_name = '${table}'`)).map((c) => c.column_name));
  const p = await have('partners');
  for (const c of ['bankgiro', 'plusgiro', 'iban', 'bic']) {
    if (!p.has(c)) await run(`ALTER TABLE partners ADD COLUMN ${c} VARCHAR`);
  }
  const b = await have('bills');
  if (!b.has('payment_reference')) await run(`ALTER TABLE bills ADD COLUMN payment_reference VARCHAR`);
  if (!b.has('pay_to')) await run(`ALTER TABLE bills ADD COLUMN pay_to VARCHAR`);
};
