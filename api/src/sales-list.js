'use strict';
/**
 * freeBooks — the EU sales list: sales without VAT to businesses in other EU
 * countries, per customer (Calendar → Reminders). Filed only for a month or a
 * quarter with such sales, so its reminders come from the books.
 *
 *   GET /api/:company/sales-list/file?start=&end=          the file
 *   GET /api/:company/sales-list/file?start=&end=&check=1  what goes in it, as JSON
 *
 * By the invoices' dates, whatever the accounting method: the list follows the
 * sales, not the payments. Which VAT codes count, how often it is filed and
 * how the file looks is in the country pack (filings/*.json, period_kind
 * 'sales_list').
 */
const { query } = require('./db');
const { te, tErr, t, tn } = require('./i18n');
const { r2 } = require('./home-amounts');
const { packFilings, packEmitter } = require('./jurisdiction-packs');
const { parseReportBox } = require('./vat');
const refuse = (error, code, status) => Object.assign(error, { code, status: status || 409 });
const KINDS = ['goods', 'triangular', 'services'];

const descriptor = (jurisdiction) => packFilings(jurisdiction).find((d) => d.period_kind === 'sales_list' && d.list) || null;
/** VAT code → goods | triangular | services, for the codes that go in the list. */
async function kindsOf(companyId, desc) {
  const byBox = new Map(KINDS.map((k) => [desc.list.boxes[k], k]).filter(([box]) => box)), out = new Map();
  for (const c of await query(`SELECT vat_code, report_box FROM vat_codes WHERE company_id = @companyId`, { companyId })) {
    const kind = byBox.get(parseReportBox(c.report_box).salesNet);
    if (kind) out.set(c.vat_code, kind);
  }
  return out;
}
/** Every such sale: from invoices, and booked by voucher (no customer there). */
async function salesOf(companyId, desc, from = '0001-01-01', to = '9999-12-31') {
  const kinds = await kindsOf(companyId, desc);
  if (!kinds.size) return [];
  const p = { companyId, from, to }, codes = [...kinds.keys()].map((c, i) => { p['c' + i] = c; return '@c' + i; }).join(', ');
  const invoiced = await query(`SELECT CAST(i.date AS VARCHAR) AS date, l.vat_code, i.invoice_number, i.partner_id, i.partner_name, i.partner_tax_id, p.tax_id, l.amount * i.fx_rate * CASE WHEN i.doc_type = 'credit_note' THEN -1 ELSE 1 END AS amount
    FROM invoices i JOIN invoice_lines l ON l.company_id = i.company_id AND l.invoice_id = i.invoice_id LEFT JOIN partners p ON p.company_id = i.company_id AND p.partner_id = i.partner_id
    WHERE i.company_id = @companyId AND i.status <> 'draft' AND i.doc_type IN ('invoice', 'credit_note') AND i.date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE) AND l.amount <> 0 AND l.vat_code IN (${codes})`, p);
  const booked = await query(`SELECT CAST(je.date AS VARCHAR) AS date, je.vat_code, je.reference, j.code AS journal, je.net_amount_home AS amount
    FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code LEFT JOIN journals j ON j.company_id = je.company_id AND j.journal_id = je.journal_id
    WHERE je.company_id = @companyId AND je.invoice_id IS NULL AND je.date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE) AND a.account_type = 'Revenue' AND je.vat_code IN (${codes})`, p);
  // Vouchers that take each other out on a day (a correction) are no sale.
  const net = new Map(), key = (r) => r.date + '|' + r.vat_code;
  for (const r of booked) net.set(key(r), r2((net.get(key(r)) || 0) + Number(r.amount)));
  return [...invoiced.map((r) => ({ ...r, invoice: true })), ...booked.filter((r) => net.get(key(r)))].map((r) => ({ ...r, date: r.date.slice(0, 10), kind: kinds.get(r.vat_code), amount: r2(Number(r.amount)) })).filter((r) => r.amount);
}

const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
/**
 * The periods a list is due for, oldest first: calendar months in a quarter
 * with sales of goods and the four after it, else whole quarters. Only those
 * with sales. invoiced: some of them have an invoice here.
 */
async function salesListPeriods(companyId, desc) {
  const sales = await salesOf(companyId, desc), no = (d) => Number(d.slice(0, 4)) * 4 + Math.floor((Number(d.slice(5, 7)) - 1) / 3);
  const goods = new Set(sales.filter((s) => s.kind !== 'services').map((s) => no(s.date))), out = new Map();
  for (const s of sales) {
    const q = no(s.date), y = Number(s.date.slice(0, 4)), m = Number(s.date.slice(5, 7)), quarter = (q % 4) + 1;
    let monthly = false;
    for (let i = 0; i <= (desc.list.goodsMonthlyFor || 0); i++) if (goods.has(q - i)) monthly = true;
    const x = monthly ? { key: s.date.slice(0, 7), start: `${s.date.slice(0, 7)}-01`, end: lastDay(y, m), quarter: null }
      : { key: `${y}-Q${quarter}`, start: `${y}-${String(quarter * 3 - 2).padStart(2, '0')}-01`, end: lastDay(y, quarter * 3), quarter };
    out.set(x.key, { ...x, invoiced: !!s.invoice || !!(out.get(x.key) || {}).invoiced });
  }
  return [...out.values()].sort((a, b) => a.start.localeCompare(b.start));
}

/** The customer's VAT number as the list wants it, or null when it can't be one. */
function vatNumber(desc, value) {
  const s = String(value || '').toUpperCase().replace(/[^0-9A-Z]/g, ''), country = (desc.list.prefixes || {})[s.slice(0, 2)] || s.slice(0, 2), rest = s.slice(2);
  return desc.list.countries.includes(country) && /^[0-9A-Z]{2,12}$/.test(rest) && /\d/.test(rest) ? country + rest : null;
}

async function buildSalesList(companyId, start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) throw refuse(new Error('start and end must be dates (YYYY-MM-DD)'), 'INVALID_INPUT', 400);
  const [co] = await query(`SELECT jurisdiction, tax_id FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
  if (!co) throw refuse(new Error('Company not found'), 'NOT_FOUND', 404);
  const desc = descriptor(co.jurisdiction), emitter = desc && packEmitter(co.jurisdiction, desc.emitter);
  if (!emitter) throw refuse(new Error('There is no EU sales list for this country.'), 'NOT_SUPPORTED');
  const period = (await salesListPeriods(companyId, desc)).find((p) => p.start === start && p.end === end);
  if (!period) throw refuse(new Error('No sales to businesses in other EU countries in this period, or it is filed for another period: open it from Calendar → Reminders.'), 'NO_SALES');
  if (end >= require('./dates').today()) throw refuse(te('The period isn’t over until {date}.', { date: end }), 'PERIOD_NOT_OVER');
  const { needsOrgNumber, loadContact, queryPositional } = require('./filings');
  if (needsOrgNumber(co)) throw refuse(co.tax_id ? te('The organisation number {value} is not valid; a digit is probably mistyped. Correct it under Settings → Company.', { value: co.tax_id }) : new Error('The company needs its organisation number (10 digits) first: Settings → Company.'), 'ORG_NUMBER');

  const sales = await salesOf(companyId, desc, start, end), rows = new Map(), wrong = new Map();
  for (const s of sales.filter((x) => x.invoice)) {
    const nr = vatNumber(desc, s.tax_id) || vatNumber(desc, s.partner_tax_id); // the card first: it may have been corrected
    if (!nr) { wrong.set(s.partner_name, s.tax_id || s.partner_tax_id || '—'); continue; }
    const r = rows.get(nr) || { vatNumber: nr, name: s.partner_name, goods: null, triangular: null, services: null };
    r[s.kind] = r2((r[s.kind] || 0) + s.amount); rows.set(nr, r);
  }
  if (wrong.size) throw refuse(te('Not a VAT number from another EU country: {list}. Correct it on the customer’s card (Receivables → Customers).', { list: [...wrong].map(([n, v]) => `${n} (${v})`).join(', ') }), 'VAT_NUMBER');
  const vouchers = sales.filter((x) => !x.invoice);
  if (!rows.size) throw refuse(te('These sales are booked without an invoice, so freeBooks doesn’t know the customer. Fill in the list yourself on the tax agency’s website. Vouchers: {list}', { list: names(vouchers) }), 'NO_CUSTOMER');
  const saved = await loadContact(queryPositional, companyId), contact = { name: saved.contact_name, phone: saved.contact_phone, email: saved.contact_email }, lacks = emitter.contactProblem ? emitter.contactProblem(contact) : null;
  if (lacks) throw refuse(lacks === 'name' ? new Error('The list needs the name of a contact: Settings → Company.') : new Error('The list needs a phone number to the contact, digits with a hyphen after the area code: Settings → Company.'), 'CONTACT');

  const warnings = [];
  if (vouchers.length) warnings.push(t('{amount} is booked without an invoice, so freeBooks doesn’t know the customer, and it is not in the list. Add it yourself on the tax agency’s website. Vouchers: {list}', { amount: r2(vouchers.reduce((x, v) => x + v.amount, 0)).toFixed(2), list: names(vouchers) }));
  // Vouchers from another program: the VAT return reads them from their accounts.
  const imported = await require('./vat-imported').importedVat(companyId, start, end, parseReportBox), boxes = new Set(Object.values(desc.list.boxes));
  const other = r2(imported.rows.filter((r) => boxes.has(parseReportBox(r.report_box).salesNet)).reduce((x, r) => x + (Number(r.total_net) || 0), 0));
  if (Math.abs(other) >= 0.005) warnings.push(t('{amount} comes from vouchers imported from another program and is not in the list: freeBooks doesn’t know the customers. Add it yourself on the tax agency’s website.', { amount: other.toFixed(2) }));
  const waiting = (await query(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND status = 'draft' AND date BETWEEN CAST(@start AS DATE) AND CAST(@end AS DATE)`, { companyId, start, end }))[0].n;
  if (Number(waiting)) warnings.push(tn('{n} draft invoice is dated in this period and is not in the list.|{n} draft invoices are dated in this period and are not in the list.', Number(waiting)));

  // Whole kronor per customer and kind; 0 when sales and credit even out.
  const list = [...rows.values()].map((r) => ({ ...r, ...Object.fromEntries(KINDS.map((k) => [k, r[k] == null ? null : Math.trunc(r[k]) || 0])) })).sort((a, b) => a.vatNumber.localeCompare(b.vatNumber));
  return { start, end, period: period.key, rows: list, totals: Object.fromEntries(KINDS.map((k) => [k, list.reduce((x, r) => x + (r[k] || 0), 0)])), warnings, service: desc.list.service,
    filename: `${desc.list.name || 'eusaleslist'}${period.key.replace(/\W/g, '')}.${emitter.extension}`, contentType: emitter.contentType, encoding: emitter.encoding || 'utf8',
    text: emitter.emitSalesList({ orgNumber: co.tax_id, period, contact, rows: list }) };
}
const names = (vouchers) => { const n = [...new Set(vouchers.map((v) => [v.journal, v.reference].filter(Boolean).join(' ') || v.date))]; return n.slice(0, 10).join(', ') + (n.length > 10 ? ' …' : ''); };

async function handleSalesList(req, res) {
  try {
    const { text, contentType, encoding, ...rest } = await buildSalesList(req.params.company, req.query.start, req.query.end);
    if (String(req.query.check) === '1') return res.json(rest);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', require('./file-safety').disposition('attachment', rest.filename));
    return res.send(Buffer.from(text, encoding));
  } catch (err) {
    if (!err.status) console.error('EU sales list error:', err);
    return res.status(err.status || 500).json({ ok: false, error: { code: err.code || 'INTERNAL', message: err.status ? tErr(err) : t('The file could not be created.') } });
  }
}

module.exports = { handleSalesList, buildSalesList, salesListPeriods, descriptor };
