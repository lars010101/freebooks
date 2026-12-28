'use strict';
/**
 * freeBooks — customer invoices (receivables-spec §4, stage 2 of #1).
 *
 * A draft can be changed or deleted and has no number. Issuing it gives it the
 * next number in the company's series, books it and locks it, all in one
 * transaction: either everything is saved or nothing, so the series has no
 * gaps. An issued invoice is never deleted or voided; it is corrected with a
 * credit note: an invoice of its own in the same series (doc_type
 * 'credit_note', credits_invoice_id), amounts kept positive and booked the
 * other way round. Payments, credit and refunds: receipts.js.
 *
 * What an invoice must contain comes from the country's pack (invoicing.js).
 * Amounts are worked out here, never taken from the request.
 */
const { randomUUID: uuid } = require('crypto');
const { t, te } = require('./i18n');
const { query, withTransaction } = require('./db');
const { r2, roundHomeAmounts } = require('./home-amounts');
const { isCashMethod } = require('./accounting-method');
const { readPackJson } = require('./jurisdiction-packs');
const { resolveCenters } = require('./centers');
const { emitEvent } = require('./events');
const { invoicingOn, companyInvoiceDetails, assertCountryAllows, arJournal, nextNumber } = require('./invoicing');
const { formatAddress, addressMissing } = require('./addresses');
const { renderInvoice, qrFor, isAbroad, isOcr } = require('./invoice-document');
const receipts = require('./receipts');

const invalid = (m) => Object.assign(m instanceof Error ? m : new Error(m), { code: 'INVALID_INPUT' });
const notFound = () => Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND' });
const str = (v, max = 500) => { const s = String(v == null ? '' : v).trim(); if (s.length > max) throw invalid(te('At most {max} characters: “{text}…”', { max, text: s.slice(0, 40) })); return s || null; };
const day = (v) => (v == null || v === '' ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

function realDay(v) {
  const d = day(v);
  if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d)) throw invalid(te('Not a date: {value}', { value: String(v) }));
  return d;
}
function number(v, fallback) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw invalid(te('Not a number: {value}', { value: String(v) }));
  return Math.round(n * 1e4) / 1e4; // as stored
}

/** The number, its length digit and a check digit (Bankgirot's OCR). */
function ocrFor(n) {
  const s = String(n), base = s + ((s.length + 2) % 10);
  let sum = 0;
  [...base].reverse().forEach((c, i) => { let d = Number(c); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } sum += d; });
  return base + ((10 - (sum % 10)) % 10);
}
const referenceFor = (rules, n) => (rules.paymentReference === 'ocr' ? ocrFor(n) : String(n));

/** The lines as entered, with their amounts. A line without an amount is a line of text. */
function readLines(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > 500) throw invalid(new Error('At most 500 lines'));
  return list.map((l) => {
    const quantity = number(l.quantity, 1), unit_price = number(l.unit_price, 0), discount_pct = number(l.discount_pct, 0);
    if (discount_pct < 0 || discount_pct > 100) throw invalid(new Error('A discount must be from 0 to 100 %'));
    return { description: str(l.description, 1000), quantity, unit: str(l.unit, 20), unit_price, discount_pct, amount: r2(quantity * unit_price * (1 - discount_pct / 100)),
      vat_code: str(l.vat_code, 40), revenue_account: str(l.revenue_account, 40), cost_center: str(l.cost_center, 100), profit_center: str(l.profit_center, 100) };
  }).filter((l) => l.description || l.amount || l.unit_price);
}

const isCredit = (x) => !!x && x.doc_type === 'credit_note';

/** The invoice a credit note credits, and how much of it is left to credit. */
async function creditedInvoice(companyId, creditId, id) {
  const [o] = await query(`SELECT * FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: String(id || '') });
  if (!o || o.doc_type !== 'invoice' || o.status === 'draft') throw invalid(new Error('A credit note credits an issued invoice'));
  const [c] = await query(`SELECT COALESCE(SUM(amount), 0) AS n FROM invoices WHERE company_id = @companyId AND doc_type = 'credit_note' AND status <> 'draft' AND credits_invoice_id = @id AND invoice_id <> @not`, { companyId, id: o.invoice_id, not: String(creditId || '') });
  // What is written off as a bad debt has had its VAT taken back already.
  const [b] = await query(`SELECT COALESCE(SUM(COALESCE(amount_foreign, amount)), 0) AS n FROM payments WHERE company_id = @companyId AND invoice_id = @id AND method = 'bad_debt' AND voided_at IS NULL`, { companyId, id: o.invoice_id });
  const codes = (await query(`SELECT DISTINCT vat_code FROM invoice_lines WHERE company_id = @companyId AND invoice_id = @id AND vat_code IS NOT NULL`, { companyId, id: o.invoice_id })).map((l) => l.vat_code);
  return { ...o, date: day(o.date), number: Number(o.invoice_number), left: r2(Number(o.amount) - Number(c.n) - Number(b.n)), lost: Number(b.n), codes };
}

/**
 * Everything about an invoice worked out from what was entered: its customer
 * as on the card now, amounts, VAT per code, accounts; and what stops it from
 * being issued: `missing` (things to fill in, with the form's field) and
 * `errors` (sentences). A draft is saved whatever is missing.
 */
async function build(companyId, inv) {
  let co = await companyInvoiceDetails(companyId);
  const missing = [], errors = [], warnings = [];
  assertCountryAllows(co.rules);
  const miss = (field, label) => missing.push({ field, label });

  // A credit note takes customer, currency, rate and VAT from its invoice.
  const orig = isCredit(inv) ? await creditedInvoice(companyId, inv.invoice_id, inv.credits_invoice_id) : null;
  if (orig) co = { ...co, vatRegistered: orig.codes.length > 0 };
  const partner_id = orig ? orig.partner_id : str(inv.partner_id, 200);
  const [p] = partner_id ? await query(`SELECT * FROM partners WHERE company_id = @companyId AND partner_id = @partner_id LIMIT 1`, { companyId, partner_id }) : [];
  if (!p) throw invalid(new Error('Choose a customer from the list. A new one is added under Receivables → Customers.'));
  if (!orig && p.is_customer !== true) throw invalid(te('{name} is not marked as a customer', { name: p.name }));
  const date = realDay(inv.date);
  if (!date) throw invalid(new Error('The invoice needs a date'));
  const due_date = orig ? null : realDay(inv.due_date), delivery_date = realDay(inv.delivery_date);
  if (orig) { if (date < orig.date) errors.push(t('The credit note is dated before invoice {number} ({date}).', { number: orig.number, date: orig.date })); }
  else if (!due_date) miss('due_date', t('Due date'));
  else if (due_date < date) errors.push(t('The due date is before the invoice date.'));

  // ── Lines and VAT ──
  const lines = readLines(inv.lines);
  const roles = Object.fromEntries((await query(`SELECT default_role, account_code FROM accounts WHERE company_id = @companyId AND default_role IN ('AR', 'Sales') AND is_active = true ORDER BY account_code DESC`, { companyId })).map((a) => [a.default_role, a.account_code]));
  const accounts = new Set((await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND is_active = true`, { companyId })).map((a) => a.account_code));
  const codes = new Map((await query(`SELECT vat_code, rate, vat_account_output, is_reverse_charge, is_active FROM vat_codes WHERE company_id = @companyId`, { companyId }))
    .filter((c) => c.is_active !== false || (orig && orig.codes.includes(c.vat_code))).map((c) => [c.vat_code, c]));
  const needsNumber = new Set((readPackJson(co.jurisdiction, 'vat_codes.json') || []).filter((c) => c.customer_vat_number).map((c) => c.vat_code));
  const ar_account = (orig && orig.ar_account) || p.default_ar_account || roles.AR || null;
  if (!ar_account || !accounts.has(ar_account)) errors.push(t('No account for customers’ debts: give one the Default “AR” in Accounting → Chart of Accounts.'));
  const vat = new Map(); // code → { rate, account, net, amount }
  let forNumber = null;
  lines.forEach((l, i) => {
    const n = i + 1;
    if (!co.vatRegistered) l.vat_code = null;
    if (!l.amount) return;
    if (!l.description) miss(`lines.${i}.description`, t('Description on line {n}', { n }));
    l.revenue_account = l.revenue_account || p.default_revenue_account || roles.Sales || null;
    if (!l.revenue_account) miss(`lines.${i}.revenue_account`, t('Account on line {n}', { n }));
    else if (!accounts.has(l.revenue_account)) errors.push(t('Account {account} on line {n} does not exist or is inactive.', { account: l.revenue_account, n }));
    else if (l.revenue_account === ar_account) errors.push(t('Line {n} uses the account for customers’ debts: choose a sales account.', { n }));
    if (!co.vatRegistered) return;
    if (!l.vat_code) return miss(`lines.${i}.vat_code`, t('VAT code on line {n}', { n }));
    const c = codes.get(l.vat_code), rate = c ? Number(c.rate) : 0;
    if (!c) return errors.push(t('VAT code {code} on line {n} does not exist or is inactive.', { code: l.vat_code, n }));
    if (c.is_reverse_charge) return errors.push(t('VAT code {code} on line {n} is for purchases.', { code: l.vat_code, n }));
    if (rate && !c.vat_account_output) return errors.push(t('VAT code {code} has no account for output VAT (Accounting → Tax Codes).', { code: l.vat_code }));
    if (needsNumber.has(l.vat_code)) forNumber = l.vat_code;
    const b = vat.get(l.vat_code) || { rate, account: c.vat_account_output, net: 0 };
    b.net = r2(b.net + l.amount); vat.set(l.vat_code, b);
  });
  for (const b of vat.values()) b.amount = r2(b.net * b.rate);
  warnings.push(...await resolveCenters(companyId, lines));
  const net_amount = r2(lines.reduce((s, l) => s + l.amount, 0)), vat_amount = r2([...vat.values()].reduce((s, b) => s + b.amount, 0)), amount = r2(net_amount + vat_amount);
  if (!lines.some((l) => l.amount)) miss('lines.0.unit_price', t('at least one line with an amount'));
  else if (amount <= 0) errors.push(t('The total must be above zero.'));
  // An öre over is rounding: two part credits can each round VAT up.
  if (orig && amount > orig.left + 0.02) errors.push(orig.left > 0.005 ? t('Only {left} {currency} of invoice {number} is left to credit.', { left: orig.left.toFixed(2), currency: orig.currency, number: orig.number }) : orig.lost > 0.005 ? t('Invoice {number} is written off as a bad debt: undo that before crediting it.', { number: orig.number }) : t('Invoice {number} is already credited in full.', { number: orig.number }));
  if (orig) for (const c of vat.keys()) if (!orig.codes.includes(c)) warnings.push(t('VAT code {code} is not on invoice {number}.', { code: c, number: orig.number }));

  // ── What the country asks for ──
  const tax = String(p.tax_id || '').trim(), lacks = addressMissing(p);
  const asked = {
    company_address: [co.addressComplete, t('your address (Settings → Company)')],
    company_tax_id: [co.taxId, t('your tax ID (Settings → Company)')],
    company_vat_number: [!co.vatRegistered || co.vatNumber, t('your {label} (Settings → Invoicing)', { label: t(co.rules.vatNumber.label) })],
    company_registered_office: [!co.needsOffice || co.registeredOffice, t('the town of your registered office (Settings → Invoicing)')],
    customer_address: [!lacks.length, p.address || p.city ? t('the customer’s {parts} (on the customer’s card)', { parts: lacks.join(', ') }) : t('the customer’s address (on the customer’s card)')],
    customer_tax_id: [tax, t('the customer’s Org/VAT number (on the customer’s card)')],
  };
  for (const k of co.rules.requires) if (asked[k] && !asked[k][0]) miss(k.startsWith('customer') ? 'partner' : null, asked[k][1]);
  if (forNumber && !/^[A-Z]{2}[0-9A-Z]{2,13}$/.test(tax.toUpperCase().replace(/[\s.-]/g, ''))) {
    miss('partner', t('the customer’s VAT number, with its country code first (on the customer’s card; VAT code {code} needs it)', { code: forNumber }));
  }

  // ── Currency and period ──
  const currency = String((orig && orig.currency) || inv.currency || p.default_currency || co.currency).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw invalid(te('Unknown currency: {currency}', { currency }));
  let fx_rate = 1;
  if (orig) fx_rate = Number(orig.fx_rate);
  else if (currency !== co.currency) {
    fx_rate = await require('./fx').getRate(currency, co.currency, date);
    if (!fx_rate) { errors.push(t('No exchange rate for {from} → {to} on {date}. Add it on the Exchange Rates page.', { from: currency, to: co.currency, date })); fx_rate = 0; }
  }
  const periods = await query(`SELECT period_name, locked FROM periods WHERE company_id = @companyId AND start_date <= CAST(@date AS DATE) AND end_date >= CAST(@date AS DATE)`, { companyId, date });
  if (!periods.length) errors.push(t('Date {d} does not fall within any defined period', { d: date }));
  const locked = periods.find((x) => x.locked);
  if (locked) errors.push(t('Date {d} falls into a locked period ({period_name})', { d: date, period_name: locked.period_name }));

  const head = { doc_type: orig ? 'credit_note' : 'invoice', credits_invoice_id: orig ? orig.invoice_id : null, partner_id, partner_name: p.name, partner_address: formatAddress(p, co.jurisdiction) || null, partner_tax_id: tax || null, date, due_date, delivery_date, currency, fx_rate, net_amount, vat_amount, amount, ar_account,
    our_reference: str(inv.our_reference, 100), your_reference: str(inv.your_reference, 100), memo: str(inv.memo) };
  return { co, head, credits: orig ? { number: orig.number, date: orig.date } : null, customerCountry: p.country, lines, vat: [...vat].map(([vat_code, b]) => ({ vat_code, ...b })), missing, errors, warnings };
}

/** What to know before issuing: nothing here stops it. */
async function advice(companyId, b, invoiceId) {
  const { head, co } = b, out = [...b.warnings], credit = isCredit(head);
  if (credit) { const [o] = await query(`SELECT amount, amount_paid FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: head.credits_invoice_id }); const over = r2(head.amount - receipts.openOf(o));
    if (over > 0.005) out.push(t('{amount} {currency} of this is already paid: it stays as the customer’s credit, to use on another invoice or pay back.', { amount: over.toFixed(2), currency: head.currency })); }
  if (!credit && !Object.entries(co.methods).some(([k, v]) => k !== 'bic' && v)) out.push(t('No payment details are filled in (Settings → Invoicing): the customer won’t see where to pay.'));
  if (!credit && co.paymentQr && !isAbroad(b) && head.currency === co.currency && !qrFor(b, '1')) out.push(t('No QR code on the invoice: the payment details it needs are missing (Settings → Invoicing).'));
  const [later] = await query(`SELECT invoice_number, CAST(date AS VARCHAR) AS date FROM invoices WHERE company_id = @companyId AND invoice_number IS NOT NULL AND date > CAST(@date AS DATE) ORDER BY invoice_number DESC LIMIT 1`, { companyId, date: head.date });
  if (later) out.push(t('Invoice {number} has a later date ({date}): invoices are usually numbered in date order.', { number: Number(later.invoice_number), date: later.date }));
  const [same] = credit ? [] : await query(
    `SELECT invoice_number FROM invoices WHERE company_id = @companyId AND partner_id = @partner AND status <> 'draft' AND doc_type = 'invoice' AND currency = @currency AND ABS(amount - @amount) < 0.005
       AND ABS(date_diff('day', date, CAST(@date AS DATE))) <= 7 AND invoice_id <> @id ORDER BY invoice_number DESC LIMIT 1`,
    { companyId, partner: head.partner_id, currency: head.currency, amount: head.amount, date: head.date, id: invoiceId || '' });
  if (same) out.push(t('Invoice {number} to the same customer has the same amount and nearly the same date.', { number: Number(same.invoice_number) }));
  return out;
}

const refusal = (b) => {
  const parts = [...(b.missing.length ? [t('Missing: {fields}', { fields: b.missing.map((m) => m.label).join(', ') })] : []), ...b.errors];
  return parts.length ? parts.join(' · ') : null;
};

/** The voucher: receivables in debit, sales and output VAT in credit; a credit note the other way round, its VAT negative. */
function voucherLines(companyId, invoiceId, b, number, batchId, by) {
  const { head } = b, now = new Date().toISOString(), s = isCredit(head) ? -1 : 1;
  const text = [s < 0 ? t('Credit note {number} (invoice {original})', { number, original: b.credits.number }) : t('Invoice {number}', { number }), head.partner_name].join(' / ');
  const row = (account_code, n, extra, amount = s * n) => ({ // amount: + credit, − debit
    company_id: companyId, entry_id: uuid(), batch_id: batchId, date: head.date, account_code, debit: amount < 0 ? -amount : 0, credit: amount > 0 ? amount : 0,
    currency: head.currency, fx_rate: head.fx_rate, debit_home: amount < 0 ? -amount * head.fx_rate : 0, credit_home: amount > 0 ? amount * head.fx_rate : 0,
    vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0, description: text, voucher_text: text, source: s < 0 ? 'invoice.credit_note' : 'invoice',
    cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: null, invoice_id: invoiceId, created_by: by, created_at: now, ...extra });
  const rates = new Map(b.vat.map((v) => [v.vat_code, v.rate]));
  const out = [row(head.ar_account, -head.amount)];
  for (const l of b.lines) {
    if (!l.amount) continue;
    // Without VAT there is no VAT line to carry the code: the sales line does (vat.js).
    out.push(row(l.revenue_account, l.amount, { description: `${text} / ${l.description}`, vat_code: l.vat_code && !rates.get(l.vat_code) ? l.vat_code : null,
      net_amount: s * l.amount, net_amount_home: s * l.amount * head.fx_rate, cost_center: l.cost_center, profit_center: l.profit_center }));
  }
  for (const v of b.vat) {
    if (v.amount) out.push(row(v.account, v.amount, { vat_code: v.vat_code, vat_amount: s * v.amount, vat_amount_home: s * v.amount * head.fx_rate, net_amount: s * v.net, net_amount_home: s * v.net * head.fx_rate }));
  }
  return roundHomeAmounts(out, head.ar_account);
}

const HEAD = ['doc_type', 'credits_invoice_id', 'partner_id', 'partner_name', 'partner_address', 'partner_tax_id', 'date', 'due_date', 'delivery_date', 'currency', 'fx_rate', 'net_amount', 'vat_amount', 'amount', 'ar_account', 'our_reference', 'your_reference', 'memo'];

async function getInvoice(companyId, invoiceId, db = { query }) {
  const [inv] = await db.query(`SELECT * FROM invoices WHERE company_id = @companyId AND invoice_id = @invoiceId`, { companyId, invoiceId: String(invoiceId || '') });
  if (!inv || inv.doc_type === 'overpayment') throw notFound();
  for (const k of ['date', 'due_date', 'delivery_date', 'booked_at']) inv[k] = day(inv[k]);
  inv.invoice_number = inv.invoice_number == null ? null : Number(inv.invoice_number);
  delete inv.cash_lines;
  inv.lines = await db.query(`SELECT * FROM invoice_lines WHERE company_id = @companyId AND invoice_id = @invoiceId ORDER BY line_number`, { companyId, invoiceId: inv.invoice_id });
  return inv;
}

/** An invoice as shown: with its VAT per code and its voucher. */
async function showInvoice(companyId, invoiceId) {
  const inv = await getInvoice(companyId, invoiceId), about = new Map((await query(`SELECT vat_code, description, rate FROM vat_codes WHERE company_id = @companyId`, { companyId })).map((c) => [c.vat_code, c]));
  let rows; // as booked, whatever the rate is today; a draft by today's rate
  if (inv.status === 'draft') {
    const net = new Map();
    for (const l of inv.lines) if (l.vat_code && about.has(l.vat_code)) net.set(l.vat_code, r2((net.get(l.vat_code) || 0) + Number(l.amount)));
    rows = [...net].map(([vat_code, n]) => ({ vat_code, net: n, amount: r2(n * Number(about.get(vat_code).rate)) }));
  } else if (inv.batch_id) {
    rows = await query(`SELECT vat_code, net_amount AS net, vat_amount AS amount FROM journal_entries WHERE company_id = @companyId AND batch_id = @b AND vat_amount <> 0 ORDER BY line_no`, { companyId, b: inv.batch_id });
    const [v] = await query(`SELECT v.reference, j.code FROM vouchers v LEFT JOIN journals j ON j.company_id = v.company_id AND j.journal_id = v.journal_id WHERE v.company_id = @companyId AND v.batch_id = @b`, { companyId, b: inv.batch_id });
    if (v) Object.assign(inv, { voucher_reference: v.reference, journal_code: v.code });
  } else {
    const [c] = await query(`SELECT cash_lines FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: inv.invoice_id });
    rows = JSON.parse((c && c.cash_lines) || '[]').filter((l) => Number(l.vat_amount)).map((l) => ({ vat_code: l.vat_code, net: l.net_amount, amount: l.vat_amount }));
  }
  const s = inv.status !== 'draft' && isCredit(inv) ? -1 : 1; // booked negative on a credit note
  inv.vat = rows.filter((r) => Number(r.amount)).map((r) => ({ vat_code: r.vat_code, description: (about.get(r.vat_code) || {}).description || '', net: s * Number(r.net), amount: s * Number(r.amount) }));
  const [p] = await query(`SELECT country FROM partners WHERE company_id = @companyId AND partner_id = @id`, { companyId, id: inv.partner_id });
  inv.ocr = isOcr({ co: await companyInvoiceDetails(companyId), head: inv, customerCountry: p && p.country });
  if (isCredit(inv)) { const o = await creditedInvoice(companyId, inv.invoice_id, inv.credits_invoice_id); inv.credits = { invoiceId: o.invoice_id, number: o.number, date: o.date, left: o.left }; }
  if (inv.status !== 'draft') {
    // What settled it, newest last; undone ones are kept in the Payments list.
    inv.payments = await query(`SELECT p.payment_id, p.batch_id, CAST(p.date AS VARCHAR) AS date, p.method, p.reference, COALESCE(p.amount_foreign, p.amount) AS amount,
        (SELECT COUNT(*) FROM payments q WHERE q.company_id = p.company_id AND q.batch_id = p.batch_id AND q.voided_at IS NULL) AS together,
        v.reference AS voucher_reference, j.code AS journal_code
      FROM payments p LEFT JOIN vouchers v ON v.company_id = p.company_id AND v.batch_id = p.batch_id LEFT JOIN journals j ON j.company_id = v.company_id AND j.journal_id = v.journal_id
      WHERE p.company_id = @companyId AND p.invoice_id = @id AND p.voided_at IS NULL ORDER BY p.date, p.created_at`, { companyId, id: inv.invoice_id });
    const sum = (m) => inv.payments.filter((x) => x.method === m).reduce((n, x) => n + Number(x.amount), 0);
    inv.bad_debt = r2(sum('bad_debt')); inv.bad_debt_left = r2(sum('bad_debt') - sum('recovered'));
    if (!isCredit(inv)) {
      inv.credit_notes = (await query(`SELECT invoice_id, invoice_number, amount, status FROM invoices WHERE company_id = @companyId AND credits_invoice_id = @id AND doc_type = 'credit_note' ORDER BY invoice_number NULLS LAST`, { companyId, id: inv.invoice_id })).map((c) => ({ ...c, invoice_number: c.invoice_number == null ? null : Number(c.invoice_number), amount: Number(c.amount) }));
      inv.left_to_credit = r2(Number(inv.amount) - inv.bad_debt - inv.credit_notes.filter((c) => c.status !== 'draft').reduce((n, c) => n + c.amount, 0));
    }
  }
  return inv;
}

// ── The printed invoice ──────────────────────────────────────────────────────
const logoOf = async (companyId) => ((await query(`SELECT data_url FROM company_logos WHERE company_id = @companyId`, { companyId }))[0] || {}).data_url;

/** An invoice issued before the printed one was kept, worked out as build() does. */
async function asIssued(companyId, inv) {
  const co = await companyInvoiceDetails(companyId), codes = new Map((await query(`SELECT vat_code, rate, vat_account_output FROM vat_codes WHERE company_id = @companyId`, { companyId })).map((c) => [c.vat_code, c]));
  const [p] = await query(`SELECT country FROM partners WHERE company_id = @companyId AND partner_id = @id`, { companyId, id: inv.partner_id });
  const n = (o, keys) => ({ ...o, ...Object.fromEntries(keys.map((k) => [k, Number(o[k])])) });
  const head = n(inv, ['fx_rate', 'net_amount', 'vat_amount', 'amount']), lines = inv.lines.map((l) => n(l, ['quantity', 'unit_price', 'discount_pct', 'amount'])), vat = new Map();
  for (const l of lines) {
    if (!l.amount || !l.vat_code) continue;
    const c = codes.get(l.vat_code) || {}, v = vat.get(l.vat_code) || { vat_code: l.vat_code, rate: Number(c.rate) || 0, account: c.vat_account_output, net: 0 };
    v.net = r2(v.net + l.amount); v.amount = r2(v.net * v.rate); vat.set(l.vat_code, v);
  }
  const o = isCredit(inv) ? await creditedInvoice(companyId, inv.invoice_id, inv.credits_invoice_id) : null;
  return { co, head, lines, credits: o && { number: o.number, date: o.date }, customerCountry: p && p.country, vat: [...vat.values()] };
}

/**
 * The invoice as printed: kept when it was issued and never made again. A
 * draft shows what it would be, with the number it would get.
 */
async function invoiceDocument(companyId, invoiceId) {
  const inv = await getInvoice(companyId, invoiceId), id = inv.invoice_id, preview = inv.status === 'draft';
  const about = { status: inv.status, doc_type: inv.doc_type, invoice_number: inv.invoice_number, partner_name: inv.partner_name };
  const kept = async () => (await query(`SELECT html FROM invoice_documents WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id }))[0];
  const old = preview ? null : await kept();
  if (old) return { ...about, html: old.html };
  const b = preview ? await build(companyId, inv) : await asIssued(companyId, inv);
  const number = preview ? (await nextNumber(companyId)).next : inv.invoice_number;
  const html = renderInvoice(b, { number, reference: preview ? (isCredit(inv) ? null : referenceFor(b.co.rules, number)) : inv.payment_reference, rows: voucherLines(companyId, id, b, number, null, null), logo: await logoOf(companyId), preview });
  if (preview) return { ...about, invoice_number: number, html };
  await withTransaction((db) => db.exec(`INSERT INTO invoice_documents (company_id, invoice_id, html, created_at) VALUES (@companyId, @id, @html, now()) ON CONFLICT DO NOTHING`, { companyId, id, html }));
  return { ...about, html: (await kept()).html };
}

async function saveDraft(ctx) {
  const { companyId, body } = ctx;
  if (!body.invoice || typeof body.invoice !== 'object') throw invalid(new Error('invoice object required'));
  // What kind of document it is, and what it credits, is settled when it is made.
  const [was] = body.invoice.invoice_id ? await query(`SELECT doc_type, credits_invoice_id FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: String(body.invoice.invoice_id) }) : [];
  const inv = { ...body.invoice, ...(was || {}) };
  const b = await build(companyId, inv), id = inv.invoice_id ? String(inv.invoice_id) : uuid();
  const head = Object.fromEntries(HEAD.map((k) => [k, b.head[k]]));
  await withTransaction(async (db) => {
    if (inv.invoice_id) {
      const [old] = await db.query(`SELECT status, invoice_number FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id });
      if (!old) throw notFound();
      if (old.status !== 'draft') throw alreadyIssued(old);
      await db.exec(`UPDATE invoices SET ${HEAD.map((k) => `${k} = @${k}`).join(', ')} WHERE company_id = @companyId AND invoice_id = @id`, { ...head, companyId, id });
      await db.exec(`DELETE FROM invoice_lines WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id });
    } else {
      await db.bulkInsert('invoices', [{ company_id: companyId, invoice_id: id, status: 'draft', ...head, created_by: ctx.userEmail || null, created_at: new Date().toISOString() }]);
    }
    await db.bulkInsert('invoice_lines', b.lines.map((l, i) => ({ company_id: companyId, invoice_id: id, line_number: i + 1, ...l })));
  });
  return { saved: true, invoiceId: id, amount: b.head.amount };
}
const alreadyIssued = (inv) => Object.assign(te('Invoice {number} is issued and can’t be changed; correct it with a credit note', { number: Number(inv.invoice_number) }), { code: 'CONFLICT' });

/** What issuing would do, with nothing saved and no number taken. */
async function preview(ctx) {
  const { companyId, body } = ctx, inv = body.invoice || await getInvoice(companyId, body.invoiceId);
  const b = await build(companyId, inv), { next } = await nextNumber(companyId), blocked = refusal(b);
  return { ...b.head, vat: b.vat.map(({ vat_code, rate, net, amount }) => ({ vat_code, rate, net, amount })), missing: b.missing, errors: b.errors, refusal: blocked,
    warnings: blocked ? [] : await advice(companyId, b, inv.invoice_id), invoice_number: next, payment_reference: isCredit(b.head) ? null : referenceFor(b.co.rules, next), credits: b.credits, ocr: isOcr(b), booked: !(await isCashMethod(companyId)),
    voucher: blocked ? [] : voucherLines(companyId, null, b, next, null, null).map((l) => ({ account_code: l.account_code, description: l.description, debit: l.debit, credit: l.credit, vat_code: l.vat_code, cost_center: l.cost_center, profit_center: l.profit_center })) };
}

async function issue(ctx) {
  const { companyId, body } = ctx, id = String(body.invoiceId || '');
  // Cash method: booked when it is paid (cash-method-spec), so the lines wait on the invoice.
  const cash = await isCashMethod(companyId), logo = await logoOf(companyId);
  const done = await withTransaction(async (db) => {
    const inv = await getInvoice(companyId, id, db);
    if (inv.status !== 'draft') throw alreadyIssued(inv);
    const b = await build(companyId, inv), no = refusal(b);
    if (no) throw Object.assign(new Error(no), { code: 'INVALID_INPUT', details: { missing: b.missing, errors: b.errors } });
    await db.exec(`INSERT INTO invoice_sequences (company_id, last_number) VALUES (@companyId, 0) ON CONFLICT DO NOTHING`, { companyId });
    const [s] = await db.query(`UPDATE invoice_sequences SET last_number = last_number + 1 WHERE company_id = @companyId RETURNING last_number`, { companyId });
    const n = Number(s.last_number), batchId = uuid(), rows = voucherLines(companyId, id, b, n, batchId, ctx.userEmail || null);
    let reference = null;
    if (!cash) {
      const journal_id = await arJournal(db, companyId);
      await db.bulkInsert('journal_entries', rows.map((r) => ({ ...r, journal_id })));
      reference = (await db.query(`SELECT reference FROM vouchers WHERE company_id = @companyId AND batch_id = @batchId`, { companyId, batchId }))[0].reference;
    }
    // The customer as on the card today: the invoice keeps it from here on.
    const set = { ...Object.fromEntries(HEAD.map((k) => [k, b.head[k]])), status: 'issued', invoice_number: n, amount_home: rows[0].debit_home || rows[0].credit_home, payment_reference: isCredit(inv) ? null : referenceFor(b.co.rules, n),
      batch_id: cash ? null : batchId, booked_at: cash ? null : b.head.date, issued_by: ctx.userEmail || null, issued_at: new Date().toISOString(),
      cash_lines: cash ? JSON.stringify(rows.map((r, i) => ({ account_code: r.account_code, debit: r.debit, credit: r.credit, currency: r.currency, fx_rate: r.fx_rate, vat_code: r.vat_code, vat_amount: r.vat_amount, net_amount: r.net_amount,
        cost_center: r.cost_center, profit_center: r.profit_center, description: r.description, is_ar: i === 0 }))) : null };
    await db.exec(`UPDATE invoices SET ${Object.keys(set).map((k) => `${k} = @${k}`).join(', ')} WHERE company_id = @companyId AND invoice_id = @id`, { ...set, companyId, id });
    // The printed invoice, kept with it from the start: it belongs to the voucher.
    await db.bulkInsert('invoice_documents', [{ company_id: companyId, invoice_id: id, html: renderInvoice(b, { number: n, reference: set.payment_reference, rows, logo }), created_at: set.issued_at }]);
    for (const [i, l] of b.lines.entries()) { // accounts and centers filled in here
      await db.exec(`UPDATE invoice_lines SET revenue_account = @a, vat_code = @v, cost_center = @c, profit_center = @p WHERE company_id = @companyId AND invoice_id = @id AND line_number = @n`,
        { companyId, id, n: Number(inv.lines[i].line_number), a: l.revenue_account, v: l.vat_code, c: l.cost_center, p: l.profit_center });
    }
    // A credit note comes off its invoice at once, as far as that is still open.
    let applied = null;
    if (isCredit(inv)) {
      const [o] = await db.query(`SELECT * FROM invoices WHERE company_id = @companyId AND invoice_id = @o`, { companyId, o: b.head.credits_invoice_id }), open = receipts.openOf(o);
      if (open > 0.005) applied = await receipts.useCredit(db, ctx, { creditId: id, allocations: [{ invoiceId: o.invoice_id, amount: Math.min(open, b.head.amount) }], date: b.head.date, home: b.co.currency, rate: b.head.fx_rate });
    }
    return { applied: applied && applied.applied, openCredit: isCredit(inv) ? r2(b.head.amount - (applied ? applied.applied : 0)) : undefined, doc_type: b.head.doc_type, issued: true, invoiceId: id, invoice_number: n, payment_reference: set.payment_reference, batchId: set.batch_id, reference, booked: !cash, amount: b.head.amount, currency: b.head.currency, partner_name: b.head.partner_name, date: b.head.date };
  });
  await emitEvent(ctx, 'invoice.issued', 'invoice', id, { doc_type: done.doc_type, invoice_number: done.invoice_number, partner_name: done.partner_name, date: done.date, amount: done.amount, currency: done.currency, batchId: done.batchId });
  return done;
}

async function deleteDraft(ctx) {
  const { companyId, body } = ctx, id = String(body.invoiceId || '');
  await withTransaction(async (db) => {
    const inv = await getInvoice(companyId, id, db);
    if (inv.status !== 'draft') throw alreadyIssued(inv);
    await db.exec(`DELETE FROM invoice_lines WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id });
    await db.exec(`DELETE FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id });
  });
  return { deleted: true, invoiceId: id };
}

/** An issued invoice: the due date, the references and your own note may still change. */
async function updateInvoice(ctx) {
  const { companyId, body } = ctx, inv = await getInvoice(companyId, body.invoiceId);
  if (inv.status === 'draft') throw invalid(new Error('This is a draft: save it with invoice.draft.save'));
  const set = {};
  if ('due_date' in body && !isCredit(inv)) {
    set.due_date = realDay(body.due_date);
    if (!set.due_date) throw invalid(new Error('The invoice needs a due date'));
    if (set.due_date < inv.date) throw invalid(new Error('The due date is before the invoice date.'));
  }
  for (const k of ['our_reference', 'your_reference']) if (k in body) set[k] = str(body[k], 100);
  if ('memo' in body) set.memo = str(body.memo);
  if (!Object.keys(set).length) throw invalid(new Error('Nothing to change'));
  await withTransaction((db) => db.exec(`UPDATE invoices SET ${Object.keys(set).map((k) => `${k} = @${k}`).join(', ')} WHERE company_id = @companyId AND invoice_id = @id`, { ...set, companyId, id: inv.invoice_id }));
  return { updated: true, invoiceId: inv.invoice_id };
}

async function listInvoices(ctx) {
  const { companyId, body } = ctx, params = { companyId }, threshold = Number(body.threshold);
  if (!(threshold > 0)) throw invalid(new Error('threshold required'));
  // An overpayment whose payment was undone is gone, as far as anyone is concerned.
  let where = ` WHERE company_id = @companyId AND status <> 'void'`;
  if (body.status) { where += ` AND status = @status`; params.status = String(body.status); }
  if (body.partnerId) { where += ` AND partner_id = @partnerId`; params.partnerId = String(body.partnerId); }
  if (body.dateFrom) { where += ` AND date >= CAST(@dateFrom AS DATE)`; params.dateFrom = realDay(body.dateFrom); }
  if (body.dateTo) { where += ` AND date <= CAST(@dateTo AS DATE)`; params.dateTo = realDay(body.dateTo); }
  if (Array.isArray(body.invoiceIds) && body.invoiceIds.length) {
    where += ` AND invoice_id IN (${body.invoiceIds.map((id, i) => { params['iid' + i] = String(id); return '@iid' + i; }).join(', ')})`;
  }
  const total = Number((await query(`SELECT COUNT(*) AS n FROM invoices` + where, params))[0].n);
  if (total > threshold) return { data: [], total, tooMany: true };
  const data = await query(`SELECT * EXCLUDE (cash_lines) FROM invoices` + where + ` ORDER BY date DESC, invoice_number DESC NULLS FIRST, created_at DESC`, params);
  const lost = new Map((await query(`SELECT invoice_id, SUM(COALESCE(amount_foreign, amount)) AS n FROM payments WHERE company_id = @companyId AND method = 'bad_debt' AND voided_at IS NULL GROUP BY invoice_id`, { companyId })).map((r) => [r.invoice_id, Number(r.n)]));
  for (const r of data) { r.invoice_number = r.invoice_number == null ? null : Number(r.invoice_number); r.bad_debt = lost.get(r.invoice_id) || 0; }
  return { data, total };
}

/**
 * What each customer owed on a day, by how late it was: bill.aging seen from
 * the other side, with the same field names (one table shows both). Credit
 * counts negative and is never late. In the company's currency it is what the
 * books carry for the invoice; one not booked yet (cash method) at its own rate.
 */
async function aging(ctx) {
  const { companyId, body } = ctx, asOf = body.asOfDate ? realDay(body.asOfDate) : require('./dates').today();
  return query(`
    WITH d AS (
      SELECT i.*, CASE WHEN i.doc_type = 'invoice' THEN o.open_amount ELSE -o.open_amount END AS open,
        CASE WHEN i.doc_type = 'invoice' AND i.due_date IS NOT NULL THEN DATEDIFF('day', i.due_date, CAST(@asOf AS DATE)) ELSE 0 END AS late,
        CASE WHEN i.booked_at <= CAST(@asOf AS DATE) AND i.currency <> (SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1)
          THEN (SELECT SUM(l.debit_home - l.credit_home) FROM journal_entries l WHERE l.company_id = i.company_id AND l.invoice_id = i.invoice_id AND l.account_code = i.ar_account AND l.date <= CAST(@asOf AS DATE)) END AS carried
      FROM invoices i JOIN invoices_open_at(@companyId, @asOf) o ON o.invoice_id = i.invoice_id WHERE i.company_id = @companyId)
    SELECT d.invoice_id AS bill_id, d.invoice_id, COALESCE(p.name, d.partner_name) AS partner_name, d.partner_id, CAST(CAST(d.invoice_number AS BIGINT) AS VARCHAR) AS vendor_ref,
      d.date, d.due_date, d.currency, d.doc_type, d.open AS balance_due, COALESCE(d.carried, ROUND(d.open * COALESCE(d.fx_rate, 1), 2)) AS balance_due_home,
      CASE WHEN d.late <= 0 THEN 'current' WHEN d.late <= 30 THEN '1_30' WHEN d.late <= 60 THEN '31_60' WHEN d.late <= 90 THEN '61_90' ELSE '90plus' END AS bucket, GREATEST(d.late, 0) AS days_overdue
    FROM d LEFT JOIN partners p ON p.company_id = d.company_id AND p.partner_id = d.partner_id
    ORDER BY partner_name, d.due_date, d.invoice_number`, { companyId, asOf });
}

async function assertOn(companyId) {
  if (!invoicingOn(companyId) && !(await require('./invoicing').refreshSwitch(companyId))) {
    throw Object.assign(new Error('Customer invoices are turned off for this company (Settings → Bookkeeping)'), { code: 'NOT_AVAILABLE' });
  }
}
/** For payment.record, which bills.js answers. */
async function forCustomers(ctx, name) { await assertOn(ctx.companyId); return receipts[name](ctx); }

async function handleInvoices(ctx, action) {
  const { companyId, body } = ctx;
  await assertOn(companyId);
  switch (action) {
    case 'invoice.list':         return listInvoices(ctx);
    case 'invoice.aging':        return aging(ctx);
    case 'invoice.get':          return showInvoice(companyId, body.invoiceId);
    case 'invoice.document':     return invoiceDocument(companyId, body.invoiceId);
    case 'invoice.preview':      return preview(ctx);
    case 'invoice.draft.save':   return saveDraft(ctx);
    case 'invoice.draft.delete': return deleteDraft(ctx);
    case 'invoice.issue':        return issue(ctx);
    case 'invoice.update':       return updateInvoice(ctx);
    case 'invoice.credit.apply': return receipts.applyCredit(ctx);
    case 'invoice.credit.refund': return receipts.refundCredit(ctx);
    case 'invoice.write_off':    return receipts.writeOff(ctx);
    case 'invoice.bad_debt':     return receipts.badDebt(ctx);
    case 'invoice.bad_debt.recover': return receipts.recoverBadDebt(ctx);
    case 'invoice.book_open':    return receipts.bookOpen(ctx);
    default: throw Object.assign(te('Unknown action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

module.exports = { handleInvoices, forCustomers, ocrFor, invoiceDocument };
