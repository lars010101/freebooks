'use strict';
// 012 — one document, several entries (2026-12-08).
//
// A bank statement (one attachment) is the source document of every
// proposal and voucher made from its lines. attachments.entity_type /
// entity_id hold the file's own owner (the statement upload); attachment_links
// points further entities at the same file, so Documents lists it once and
// each voucher shows it. A link follows its proposal to the posted batch on
// approval, like a proposal's own attachments.
exports.up = async ({ run }) => {
  await run(`CREATE TABLE IF NOT EXISTS attachment_links (
    company_id VARCHAR NOT NULL,
    attachment_id VARCHAR NOT NULL,
    entity_type VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    created_at TIMESTAMP DEFAULT(now()) NOT NULL,
    PRIMARY KEY (company_id, attachment_id, entity_type, entity_id)
  )`);
};
