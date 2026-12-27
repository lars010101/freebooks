'use strict';
/**
 * freeBooks — the VAT return as a file (Calendar → Reminders → VAT file).
 *
 *   GET /api/:company/vat/file?start=&end=          the file
 *   GET /api/:company/vat/file?start=&end=&check=1  what goes in it, as JSON
 *
 * Same figures as the VAT return on screen (vat.js generateVatReturn), in whole
 * kronor. Refused when it would be wrong whatever the user does with it: the
 * period isn't over, no organisation number, or VAT that reaches no box.
 */
const { query } = require('./db');
const { te, tErr, t, tn, current } = require('./i18n');
const { generateVatReturn } = require('./vat');

const { packFilings, packEmitter } = require('./jurisdiction-packs');
const refuse = (error, code, status) => Object.assign(error, { code, status: status || 409 });

async function buildVatFile(companyId, start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) throw refuse(new Error('start and end must be dates (YYYY-MM-DD)'), 'INVALID_INPUT', 400);
  const co = (await query(`SELECT jurisdiction, tax_id FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId }))[0];
  if (!co) throw refuse(new Error('Company not found'), 'NOT_FOUND', 404);
  const desc = packFilings(co.jurisdiction).find((d) => d.period_kind === 'vat_period' && d.file);
  const emitter = desc && packEmitter(co.jurisdiction, desc.emitter);
  if (!emitter) throw refuse(new Error('There is no VAT file for this country.'), 'NOT_SUPPORTED');
  if (end >= require('./dates').today()) throw refuse(te('The VAT period isn’t over until {date}.', { date: end }), 'PERIOD_NOT_OVER');
  if (require('./filings').needsOrgNumber(co)) throw refuse(co.tax_id ? te('The organisation number {value} is not valid; a digit is probably mistyped. Correct it under Settings → Company.', { value: co.tax_id }) : new Error('The company needs its organisation number (10 digits) first: Settings → Company.'), 'ORG_NUMBER');

  const vat = await generateVatReturn({ companyId, body: { periodFrom: start, periodTo: end } });
  const known = new Map(desc.file.fields.map((f) => [f.box, f]));
  const lost = vat.boxes.filter((b) => !known.has(b.box)).flatMap((b) => b.items.map((i) => i.vatCode));
  if (lost.length) throw refuse(te('VAT codes without a valid box in the return: {codes}. Set their boxes under Accounting → Tax Codes.', { codes: [...new Set(lost)].join(', ') }), 'NO_BOX');
  // VAT must reach a box that counts towards the total; a code with VAT but a
  // blank box would silently change what is paid.
  const inBoxes = vat.boxes.reduce((x, b) => x + b.amount * (known.get(b.box).vat || 0), 0);
  if (Math.abs(inBoxes - vat.payable) > 0.01) throw refuse(te('VAT of {amount} is on codes without a VAT box, so the return would be wrong. Check the boxes under Accounting → Tax Codes.', { amount: (vat.payable - inBoxes).toFixed(2) }), 'NO_BOX');

  // Öre are dropped box by box; the total is that of the boxes as filed.
  const amounts = new Map(vat.boxes.map((b) => [b.box, Math.trunc(b.amount) || 0]));
  const boxes = desc.file.fields.filter((f) => amounts.get(f.box)).map((f) => ({ box: f.box, tag: f.tag, label: f.label[current()] || f.label.en, vat: f.vat || 0, amount: amounts.get(f.box) }));
  const payable = { ...desc.file.payable, amount: boxes.reduce((x, b) => x + b.vat * b.amount, 0) };

  const warnings = [];
  const waiting = Number((await query(
    `SELECT COUNT(*) AS n FROM journal_proposals WHERE company_id = @companyId AND status = 'proposed' AND date BETWEEN @start AND @end`, { companyId, start, end }))[0].n);
  if (waiting) warnings.push(tn('{n} suggestion in the Inbox is dated in this period and is not in the return.|{n} suggestions in the Inbox are dated in this period and are not in the return.', waiting));
  warnings.push(...vat.imported.warnings);
  // VAT booked by hand on a VAT account, without a code: not in the return. A
  // voucher that only empties the VAT accounts has no income or cost in it.
  const uncoded = await query(
    `WITH va AS (SELECT vat_account_input AS a FROM vat_codes WHERE company_id = @companyId UNION SELECT vat_account_output FROM vat_codes WHERE company_id = @companyId)
     SELECT je.batch_id, ANY_VALUE(je.reference) AS reference FROM journal_entries je
     WHERE je.company_id = @companyId AND je.date BETWEEN @start AND @end AND je.vat_code IS NULL AND je.source <> 'sie_import'
       AND (je.reverses IS NULL OR je.reverses NOT IN (SELECT batch_id FROM vouchers WHERE company_id = @companyId AND source = 'sie_import')) AND je.account_code IN (SELECT a FROM va WHERE a IS NOT NULL)
       AND EXISTS (SELECT 1 FROM journal_entries x JOIN accounts a ON a.company_id = x.company_id AND a.account_code = x.account_code
                    WHERE x.company_id = je.company_id AND x.batch_id = je.batch_id AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales') AND ABS(x.debit_home - x.credit_home) >= 1)
     GROUP BY je.batch_id HAVING ABS(SUM(je.debit_home - je.credit_home)) >= 0.005 ORDER BY 2`, { companyId, start, end });
  if (uncoded.length) warnings.push(t('VAT booked without a VAT code is not in the return. Vouchers: {list}', { list: uncoded.slice(0, 10).map((u) => u.reference || '?').join(', ') + (uncoded.length > 10 ? ' …' : '') }));

  const also = desc.alsoReport;
  if (also && also.boxes.some((b) => amounts.get(b))) warnings.push(also.text[current()] || also.text.en);

  // An empty return is right for a quiet period, and wrong when the codes were forgotten.
  if (!boxes.length && !uncoded.length) {
    const pl = await query(
      `SELECT COUNT(DISTINCT je.batch_id) AS n FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
       WHERE je.company_id = @companyId AND je.date BETWEEN @start AND @end AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales')`, { companyId, start, end });
    const n = Number(pl[0].n);
    if (n) warnings.push(tn('The return is empty, but {n} voucher in the period has income or costs. None has a VAT code.|The return is empty, but {n} vouchers in the period have income or costs. None has a VAT code.', n));
  }

  return { start, end, boxes: boxes.sort((a, b) => a.box.localeCompare(b.box)), payable, warnings, service: desc.file.service,
    filename: `${desc.file.name || 'vat'}-${end.slice(0, 7)}.${emitter.extension}`,
    contentType: emitter.contentType || 'text/plain; charset=utf-8', encoding: emitter.encoding || 'utf8',
    text: emitter.emitVatFile({ orgNumber: co.tax_id, end, boxes: desc.file.fields.map((f) => boxes.find((b) => b.box === f.box)).filter(Boolean), payable }) };
}

async function handleVatFile(req, res) {
  try {
    const { text, contentType, encoding, ...rest } = await buildVatFile(req.params.company, req.query.start, req.query.end);
    if (String(req.query.check) === '1') return res.json(rest);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', require('./file-safety').disposition('attachment', rest.filename));
    return res.send(Buffer.from(text, encoding));
  } catch (err) {
    if (!err.status) console.error('VAT file error:', err);
    return res.status(err.status || 500).json({ ok: false, error: { code: err.code || 'INTERNAL', message: err.status ? tErr(err) : t('The file could not be created.') } });
  }
}

module.exports = { handleVatFile, buildVatFile };
