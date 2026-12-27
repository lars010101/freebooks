'use strict';
// 027 — the printed invoice (#1): the document as it was issued, kept whole so
// that later changes to the company, the logo, the VAT rates or freeBooks'
// layout never change it.
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS invoice_documents (
    company_id VARCHAR NOT NULL,
    invoice_id VARCHAR NOT NULL PRIMARY KEY,
    html VARCHAR NOT NULL,
    created_at TIMESTAMP DEFAULT(now()) NOT NULL
  )`);
};
