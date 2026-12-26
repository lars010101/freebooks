'use strict';
// 025 — customer invoices (#1, docs/receivables-spec.md): the invoices with
// their lines, the invoice number series, the company's logo, and a customer's
// usual VAT code.
//
// invoice_number is NULL until the invoice is issued. The customer's name,
// address and VAT number are kept as they were on the invoice, whatever
// happens to the customer's card later.
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS invoices (
    company_id VARCHAR NOT NULL,
    invoice_id VARCHAR NOT NULL PRIMARY KEY,
    doc_type VARCHAR DEFAULT('invoice') NOT NULL,
    status VARCHAR DEFAULT('draft') NOT NULL,
    invoice_number BIGINT,
    credits_invoice_id VARCHAR,
    partner_id VARCHAR,
    partner_name VARCHAR NOT NULL,
    partner_address VARCHAR,
    partner_tax_id VARCHAR,
    date DATE NOT NULL,
    delivery_date DATE,
    due_date DATE,
    currency VARCHAR NOT NULL,
    fx_rate DECIMAL(18,6) DEFAULT(1.0) NOT NULL,
    net_amount DECIMAL(18,4) DEFAULT(0) NOT NULL,
    vat_amount DECIMAL(18,4) DEFAULT(0) NOT NULL,
    rounding_amount DECIMAL(18,4) DEFAULT(0) NOT NULL,
    amount DECIMAL(18,4) DEFAULT(0) NOT NULL,
    amount_home DECIMAL(18,4) DEFAULT(0) NOT NULL,
    amount_paid DECIMAL(18,4) DEFAULT(0) NOT NULL,
    ar_account VARCHAR,
    payment_reference VARCHAR,
    our_reference VARCHAR,
    your_reference VARCHAR,
    memo VARCHAR,
    batch_id VARCHAR,
    booked_at DATE,
    cash_lines VARCHAR,
    created_by VARCHAR,
    created_at TIMESTAMP DEFAULT(now()) NOT NULL,
    issued_by VARCHAR,
    issued_at TIMESTAMP,
    UNIQUE (company_id, invoice_number)
  )`);
  await run(`CREATE INDEX IF NOT EXISTS idx_invoices_company_date ON invoices(company_id, date)`);
  await run(`CREATE TABLE IF NOT EXISTS invoice_lines (
    company_id VARCHAR NOT NULL,
    invoice_id VARCHAR NOT NULL,
    line_number INTEGER NOT NULL,
    description VARCHAR,
    quantity DECIMAL(18,4) DEFAULT(1) NOT NULL,
    unit VARCHAR,
    unit_price DECIMAL(18,4) DEFAULT(0) NOT NULL,
    discount_pct DECIMAL(8,4) DEFAULT(0) NOT NULL,
    amount DECIMAL(18,4) DEFAULT(0) NOT NULL,
    vat_code VARCHAR,
    revenue_account VARCHAR,
    cost_center VARCHAR,
    profit_center VARCHAR,
    PRIMARY KEY (company_id, invoice_id, line_number)
  )`);
  // One series per company, credit notes included. Counted up in the same
  // transaction as the invoice is issued in, so no number is lost.
  await run(`CREATE TABLE IF NOT EXISTS invoice_sequences (
    company_id VARCHAR NOT NULL PRIMARY KEY,
    last_number BIGINT DEFAULT(0) NOT NULL
  )`);
  // Kept in the database, so a backup has it: a data: URL, made small by the browser.
  await run(`CREATE TABLE IF NOT EXISTS company_logos (
    company_id VARCHAR NOT NULL PRIMARY KEY,
    data_url VARCHAR NOT NULL,
    updated_at TIMESTAMP DEFAULT(now()) NOT NULL
  )`);
  await run(`ALTER TABLE partners ADD COLUMN IF NOT EXISTS default_sales_vat_code VARCHAR`);
};
