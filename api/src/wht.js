'use strict';
const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { query, exec, bulkInsert } = require('./db');

async function handleWht(ctx, action) {
  switch (action) {
    case 'wht.codes.list':   return listWhtCodes(ctx);
    case 'wht.codes.upsert': return upsertWhtCode(ctx);
    case 'wht.codes.delete': return deleteWhtCode(ctx);
    default:
      throw Object.assign(te('Unknown wht action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

async function listWhtCodes(ctx) {
  const { companyId } = ctx;
  return query(
    `SELECT wht_code, description, rate, wht_account, report_box, is_active, effective_from, effective_to
     FROM wht_codes WHERE company_id = @companyId ORDER BY wht_code`,
    { companyId }
  );
}

async function upsertWhtCode(ctx) {
  const { companyId, body } = ctx;
  const w = body.whtCode;
  if (!w || !w.wht_code) throw Object.assign(new Error('wht_code required'), { code: 'INVALID_INPUT' });
  // A rate is a fraction (0.15 for 15 %); the payable account must exist
  // (accounting setup review, 2026-12-07).
  const rate = Number(w.rate || 0);
  if (!(rate >= 0 && rate < 1)) {
    throw Object.assign(te('WHT rate must be a fraction from 0 to under 1 (0.15 for 15 %), got {rate}', { rate: w.rate }), { code: 'INVALID_INPUT' });
  }
  if (w.wht_account) {
    const a = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @acct LIMIT 1`, { companyId, acct: w.wht_account });
    if (!a.length) throw Object.assign(te('Account {wht_account} does not exist', { wht_account: w.wht_account }), { code: 'INVALID_INPUT' });
  }
  const existing = await query(
    `SELECT wht_code FROM wht_codes WHERE company_id=@companyId AND wht_code=@code LIMIT 1`,
    { companyId, code: w.wht_code }
  );
  const params = {
    companyId, code: w.wht_code,
    description: w.description || '', rate: Number(w.rate) || 0,
    wht_account: w.wht_account || null, report_box: w.report_box || null,
    is_active: w.is_active !== false,
  };
  if (existing.length) {
    await exec(
      `UPDATE wht_codes SET description=@description, rate=@rate, wht_account=@wht_account,
         report_box=@report_box, is_active=@is_active
       WHERE company_id=@companyId AND wht_code=@code`,
      params
    );
  } else {
    await bulkInsert('wht_codes', [{
      company_id: companyId, wht_code: w.wht_code, description: w.description || '',
      rate: Number(w.rate) || 0, wht_account: w.wht_account || null, report_box: w.report_box || null,
      is_active: w.is_active !== false, effective_from: new Date().toISOString().slice(0, 10), effective_to: null,
    }]);
  }
  return { saved: true, wht_code: w.wht_code };
}

async function deleteWhtCode(ctx) {
  const { companyId, body } = ctx;
  const code = body.whtCode;
  if (!code) throw Object.assign(new Error('whtCode required'), { code: 'INVALID_INPUT' });
  const { whtUses, inUseError } = require('./setup-guards');
  const used = await whtUses(companyId, code);
  if (used.length) throw inUseError(`WHT code ${code}`, used, 'deactivate it instead');
  await exec(`DELETE FROM wht_codes WHERE company_id=@companyId AND wht_code=@code`, { companyId, code });
  return { deleted: true };
}

module.exports = { handleWht };
