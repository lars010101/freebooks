'use strict';
/**
 * freeBooks — VAT / GST engine
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { query, exec, bulkInsert } = require('./db');

async function handleVat(ctx, action) {
  switch (action) {
    case 'vat.codes.list': return listVatCodes(ctx);
    case 'vat.codes.upsert': return upsertVatCode(ctx);
    case 'vat.codes.delete': return deleteVatCode(ctx);
    default:
      throw Object.assign(te('Unknown VAT action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

// ── VAT return (2026-12-02, receivables-spec §2) ──────────────────────────
// A code's report_box maps four roles to boxes:
//   "<sales net>,<sales VAT>/<purchase net>,<purchase VAT>"
// e.g. SE25 "05,10/,48", SE reverse charge on EU services ",30/21,48",
// export "36/". Blank = not reported. A legacy value without "/" is read as
// "<sales net>,<sales VAT>" with purchases unassigned (shown, not dropped).
//
// Direction comes from the line's account: the code's output account →
// sales, its input account → purchases. A line on neither (a zero-rate line,
// which keeps its code on the revenue/expense line) → sales when the account
// is a Revenue account, else purchases. Amounts are the stored signed
// vat_amount_home / net_amount_home (reversals and credit notes negative).
function parseReportBox(rb) {
  const s = String(rb || '').replace(/\s/g, '');
  if (!s) return { salesNet: null, salesVat: null, purchNet: null, purchVat: null };
  const [sales, purch] = s.includes('/') ? s.split('/') : [s, null];
  const [sn, sv] = (sales || '').split(',');
  const [pn, pv] = (purch || '').split(',');
  return { salesNet: sn || null, salesVat: sv || null, purchNet: pn || null, purchVat: pv || null, legacy: !s.includes('/') };
}

async function generateVatReturn(ctx) {
  const { companyId, body } = ctx;
  const { periodFrom, periodTo } = body;

  if (!periodFrom || !periodTo) {
    throw Object.assign(new Error('periodFrom and periodTo required'), { code: 'INVALID_INPUT' });
  }

  const rows = await query(
    `SELECT je.vat_code, vc.description AS vat_description, vc.report_box, vc.rate,
       CASE WHEN je.account_code = vc.vat_account_output THEN 'sales'
            WHEN je.account_code = vc.vat_account_input THEN 'purchases'
            WHEN a.account_type = 'Revenue' THEN 'sales'
            ELSE 'purchases' END AS direction,
       SUM(je.net_amount_home) AS total_net,
       SUM(je.vat_amount_home) AS total_vat
     FROM journal_entries je
     JOIN vat_codes vc ON je.company_id = vc.company_id AND je.vat_code = vc.vat_code
     LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
     WHERE je.company_id = @companyId
       AND je.date >= @periodFrom
       AND je.date <= @periodTo
       AND je.vat_code IS NOT NULL
     GROUP BY ALL`,
    { companyId, periodFrom, periodTo }
  );

  const r2 = (n) => Math.round(n * 100) / 100;
  const boxes = new Map();
  const add = (box, role, row, amount) => {
    if (!box || Math.abs(amount) < 0.005) return; // blank role = not reported
    const key = box;
    if (!boxes.has(key)) boxes.set(key, { box: key, amount: 0, items: [] });
    const b = boxes.get(key);
    b.amount = r2(b.amount + amount);
    b.items.push({ vatCode: row.vat_code, description: row.vat_description, rate: Number(row.rate), role, direction: row.direction, amount: r2(amount) });
  };
  let outputVat = 0, inputVat = 0;
  for (const row of rows) {
    const m = parseReportBox(row.report_box);
    const net = Number(row.total_net) || 0;
    const vat = Number(row.total_vat) || 0;
    if (row.direction === 'sales') {
      add(m.salesNet, 'net', row, net);
      add(m.salesVat, 'vat', row, vat);
      outputVat += vat;
    } else {
      // Legacy (no "/") codes have no purchase boxes: report as UNASSIGNED.
      if (m.legacy) add('UNASSIGNED', 'vat', row, vat);
      else { add(m.purchNet, 'net', row, net); add(m.purchVat, 'vat', row, vat); }
      inputVat += vat;
    }
  }
  const list = Array.from(boxes.values()).sort((a, b) => {
    const na = parseInt(a.box, 10), nb = parseInt(b.box, 10);
    if (isNaN(na)) return 1; if (isNaN(nb)) return -1; return na - nb;
  });
  return {
    companyId, periodFrom, periodTo, boxes: list,
    outputVat: r2(outputVat), inputVat: r2(inputVat), payable: r2(outputVat - inputVat),
  };
}

async function listVatCodes(ctx) {
  const { companyId } = ctx;
  return query(`SELECT * FROM vat_codes WHERE company_id = @companyId ORDER BY vat_code`, { companyId });
}

async function upsertVatCode(ctx) {
  const { companyId, body } = ctx;
  const { vatCode } = body;
  if (!vatCode || !vatCode.vat_code) throw Object.assign(new Error('vat_code required'), { code: 'INVALID_INPUT' });
  const { vatPostedUses, inUseError } = require('./setup-guards');
  // Checks (accounting setup review, 2026-12-07): a rate is a fraction
  // (0.25, not 25 — that would be 2,500 %), and the VAT accounts must exist.
  const rate = Number(vatCode.rate || 0);
  if (!(rate >= 0 && rate < 1)) {
    throw Object.assign(te('VAT rate must be a fraction from 0 to under 1 (0.25 for 25 %), got {rate}', { rate: vatCode.rate }), { code: 'INVALID_INPUT' });
  }
  for (const acct of [vatCode.input_account, vatCode.output_account].filter(Boolean)) {
    const a = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @acct LIMIT 1`, { companyId, acct });
    if (!a.length) throw Object.assign(te('Account {acct} does not exist', { acct }), { code: 'INVALID_INPUT' });
  }
  const existing = await query(
    `SELECT vat_code, rate, vat_account_input, vat_account_output, report_box, is_reverse_charge FROM vat_codes WHERE company_id = @companyId AND vat_code = @code`,
    { companyId, code: vatCode.vat_code });
  if (existing.length > 0) {
    // A code with posted lines keeps what its history depends on: the VAT
    // return reads the report box and the input/output accounts (sale or
    // purchase) from the code as it is now, so changing them rewrote returns
    // already filed. Description and active can change; a new rate or new
    // accounts need a new code.
    const cur = existing[0];
    const changed = [];
    if (Math.abs(Number(cur.rate) - rate) > 1e-9) changed.push('rate');
    if ((cur.vat_account_input || null) !== (vatCode.input_account || null)) changed.push('input account');
    if ((cur.vat_account_output || null) !== (vatCode.output_account || null)) changed.push('output account');
    if (String(cur.report_box || '').replace(/\s/g, '') !== String(vatCode.report_box || '').replace(/\s/g, '')) changed.push('report box');
    if (!!cur.is_reverse_charge !== !!vatCode.is_reverse_charge) changed.push('reverse charge');
    if (changed.length) {
      const used = await vatPostedUses(companyId, vatCode.vat_code);
      if (used.length) throw inUseError(`VAT code ${vatCode.vat_code}`, used, `its ${changed.join(', ')} can't change (past VAT returns depend on it); create a new code and deactivate this one`);
    }
    await exec(`UPDATE vat_codes SET description=@desc, rate=@rate, vat_account_input=@inp, vat_account_output=@out, report_box=@box, is_reverse_charge=@rc, is_active=@active WHERE company_id=@companyId AND vat_code=@code`,
      { companyId, code: vatCode.vat_code, desc: vatCode.description || null, rate, inp: vatCode.input_account || null, out: vatCode.output_account || null, box: vatCode.report_box || null, rc: !!vatCode.is_reverse_charge, active: vatCode.is_active !== false });
  } else {
    await bulkInsert('vat_codes', [{ company_id: companyId, vat_code: vatCode.vat_code, description: vatCode.description || null, rate, vat_account_input: vatCode.input_account || null, vat_account_output: vatCode.output_account || null, report_box: vatCode.report_box || null, is_reverse_charge: !!vatCode.is_reverse_charge, is_active: vatCode.is_active !== false, effective_from: vatCode.effective_from || new Date().toISOString().slice(0, 10), effective_to: null }]);
  }
  return { saved: true };
}

async function deleteVatCode(ctx) {
  const { companyId, body } = ctx;
  const { vatCode } = body;
  if (!vatCode) throw Object.assign(new Error('vatCode required'), { code: 'INVALID_INPUT' });
  // A used code isn't deleted: the VAT return only counts lines whose code
  // still exists, so its lines vanished from every return, filed ones too.
  const { vatUses, inUseError } = require('./setup-guards');
  const used = await vatUses(companyId, vatCode);
  if (used.length) throw inUseError(`VAT code ${vatCode}`, used, 'deactivate it instead');
  await exec(`DELETE FROM vat_codes WHERE company_id = @companyId AND vat_code = @vatCode`, { companyId, vatCode });
  return { deleted: true };
}

module.exports = { handleVat, generateVatReturn, parseReportBox };
