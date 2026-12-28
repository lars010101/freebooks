'use strict';
/**
 * freeBooks — customer payments from the bank file (receivables-spec §7,
 * stage 5 of #1): which open invoice an incoming line pays, and which credit
 * an outgoing one pays back.
 *
 * A match books nothing. It is a plan — the same body payment.record or
 * invoice.credit.refund takes — with the voucher it would give, worked out by
 * a dry run. Approving it runs the plan (receipts.js), so exchange rates, the
 * cash method, overpayments and undoing have one set of rules.
 *
 * What identifies an invoice, strongest first: the OCR freeBooks put on it,
 * its number, the customer's name, and last the amount alone. When two
 * customers fit equally well nothing is guessed.
 */
const { query } = require('./db');
const { r2 } = require('./home-amounts');
const { partnerNameMatch } = require('./mapping-utils');
const { getRate } = require('./fx');
const receipts = require('./receipts');

const same = (a, b) => Math.abs(a - b) < 0.005;
const openOf = (d) => r2(d.open);
const sum = (list) => r2(list.reduce((s, d) => s + d.open, 0));
const oneCustomer = (list) => new Set(list.map((d) => d.partner_id)).size === 1;
const byDue = (a, b) => String(a.due_date || a.date).localeCompare(String(b.due_date || b.date)) || Number(a.invoice_number) - Number(b.invoice_number);

/** Open invoices and credits, less what suggestions still waiting in the Inbox take. */
async function openDocuments(companyId, home) {
  const docs = await query(`SELECT invoice_id, doc_type, invoice_number, partner_id, partner_name, date, due_date, currency, fx_rate, amount, amount_paid, ar_account, payment_reference
    FROM invoices WHERE company_id = @companyId AND status = 'issued' AND amount - amount_paid > 0.005`, { companyId });
  if (!docs.length) return docs;
  const taken = new Map();
  for (const p of await query(`SELECT match_meta FROM journal_proposals WHERE company_id = @companyId AND status = 'proposed' AND match_meta LIKE '%"receipt"%'`, { companyId })) {
    let r = null;
    try { r = JSON.parse(p.match_meta).receipt; } catch (e) { r = null; }
    if (!r || !r.body) continue;
    for (const a of r.body.allocations || [{ invoiceId: r.body.creditId, amount: r.body.amount }]) {
      taken.set(a.invoiceId, (taken.get(a.invoiceId) || 0) + (r.body.closeRest ? Infinity : Number(a.amount)));
    }
  }
  return docs.map((d) => ({ ...d, open: Number(d.amount) - Number(d.amount_paid) - (taken.get(d.invoice_id) || 0), foreign: d.currency !== home }))
    .filter((d) => d.open > 0.005).sort(byDue);
}

/** What the text says: its numbers, and which of them stand after a word for invoice. */
function readText(text) {
  const s = String(text || '').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  const whole = (t) => t.match(/(?<![\p{L}\d.,])\d+(?![\p{L}\d]|[.,]\d)/gu) || [];
  const marked = new Set();
  for (const m of s.matchAll(/(?:faktura|fakt|invoice|inv|credit note|kreditfaktura)\p{L}*[\s.:#-]*(?:nr|no|number|nummer)?[\s.:#-]*(\d+(?:\s*(?:,|\+|&|och|and)\s*\d+)*)/giu)) for (const n of m[1].match(/\d+/g)) marked.add(n);
  return { numbers: new Set([...whole(s), ...marked]), marked, ocr: new Set([...whole(s), ...whole(s.replace(/(\d)[ -](?=\d)/g, '$1'))]) };
}

/** Two to eight of a customer's invoices that add up to the amount. */
function addingUp(docs, amount, must) {
  const list = docs.slice(0, 20), out = [];
  const go = (from, left, picked) => {
    if (out.length > 1) return;
    if (picked.length > 1 && Math.abs(left) < 0.005) { if (!must || picked.includes(must)) out.push(picked); return; }
    if (picked.length === 8) return;
    for (let i = from; i < list.length; i++) if (list[i].open < left + 0.005) go(i + 1, left - list[i].open, [...picked, list[i]]);
  };
  go(0, amount, []);
  return out.length === 1 ? out[0] : null; // more than one way: no guess
}

/**
 * The plan for an incoming amount, or null: { docs, by, kind, confidence }.
 * kind: exact | rest (a little short) | partial | over | fx | fx_partial.
 */
function choose(all, amount, text, band) {
  const invoices = all.filter((d) => d.doc_type === 'invoice'), said = readText(text);
  const named = invoices.filter((d) => partnerNameMatch(text, d.partner_name || ''));
  const isNamed = (d) => named.includes(d), fits = (d) => !d.foreign && same(openOf(d), amount);
  const single = (d, by) => {
    if (d.foreign) {
      const expected = d.open * (Number(d.fx_rate) || 1);
      if (amount > expected * (1 + band)) return null;
      const full = amount >= expected * (1 - band);
      return { docs: [d], by, kind: full ? 'fx' : 'fx_partial', confidence: full ? 0.8 : 0.6 };
    }
    if (fits(d)) return { docs: [d], by, kind: 'exact', confidence: 1 };
    const more = addingUp(invoices.filter((x) => !x.foreign && x.partner_id === d.partner_id && x.ar_account === d.ar_account), amount, d);
    if (more) return { docs: more, by, kind: 'exact', confidence: 0.9 };
    if (amount < d.open) return { docs: [d], by, kind: 'partial', confidence: by === 'ocr' ? 0.9 : by === 'number' ? 0.75 : 0.6 };
    return by === 'name' ? null : { docs: [d], by, kind: 'over', confidence: 0.7 };
  };
  const several = (list, by) => (list.length > 1 && oneCustomer(list) && !list.some((d) => d.foreign) && same(sum(list), amount) ? { docs: list, by, kind: 'exact', confidence: 1 } : null);

  // The OCR. A short one (invoice 1 has 133) could be any number: it needs the
  // amount or the name too.
  const ocr = invoices.filter((d) => {
    const n = String(d.payment_reference || '').replace(/\D/g, '');
    return n && said.ocr.has(n) && (n.length >= 5 || fits(d) || isNamed(d));
  });
  if (several(ocr, 'ocr')) return several(ocr, 'ocr');
  if (ocr.length === 1) return single(ocr[0], 'ocr');

  const numbered = invoices.filter((d) => said.numbers.has(String(d.invoice_number)));
  if (several(numbered, 'number')) return several(numbered, 'number');
  const sure = numbered.filter((d) => isNamed(d) || (said.marked.has(String(d.invoice_number)) && (fits(d) || String(d.invoice_number).length > 2)));
  if (sure.length === 1) return single(sure[0], 'number');

  if (named.length) {
    // Only the customer the text names, also when nothing of theirs fits.
    if (!oneCustomer(named)) { const f = named.filter(fits); return f.length === 1 ? single(f[0], 'name') : null; }
    const f = named.find(fits);
    if (f) return single(f, 'name');
    const more = addingUp(named.filter((d) => !d.foreign), amount);
    if (more) return { docs: more, by: 'name', kind: 'exact', confidence: 0.9 };
    return named.length === 1 ? single(named[0], 'name') : null;
  }
  const f = invoices.filter(fits);
  return f.length && oneCustomer(f) ? { docs: [f[0]], by: 'amount', kind: 'exact', confidence: 0.85 } : null;
}

const KIND = { exact: 'open_item_exact', rest: 'small_difference', partial: 'partial_payment', over: 'overpayment', fx: 'fx_rounding', fx_partial: 'partial_payment' };
const BY = { ocr: 'OCR', number: 'number', name: 'name', amount: 'amount' };

/** What bank.match returns for a plan. `plans`: the suggested one first, then what ~ in the Inbox switches to. */
async function suggestion(ctx, { kind, plans, docs, line, bankAccount, confidence, type, description }) {
  const { companyId } = ctx, [first, other] = plans, d = docs[0], inflow = kind === 'payment';
  let lines, blockedReason = null;
  try { lines = await planned(ctx, { kind, body: first.body }); } catch (e) {
    if (!first.fx) { console.warn(`bank.match: a customer ${kind} could not be planned: ${e.message}`); return null; }
    blockedReason = e.message; // e.g. no account for exchange differences: said in the Inbox, approved once it is there
    const amount = Math.abs(Number(line.amount)), base = { date: line.date, description: line.description };
    lines = [{ ...base, account_code: inflow ? bankAccount : d.ar_account, debit: amount, credit: 0 }, { ...base, account_code: inflow ? d.ar_account : bankAccount, debit: 0, credit: amount }];
  }
  const receipt = { kind, mode: first.mode, body: first.body, other: other || null };
  return {
    matched: true, tier: 2, source_type: 'open_item',
    confidence: {
      account: { value: d.ar_account, confidence, derived_from: ['invoice'] },
      vat_code: { value: null, confidence: 0, derived_from: [] },
      counterparty: { value: d.partner_name, confidence, derived_from: ['invoice'] },
    },
    evidence: [{ type: type === 'open_item_exact' ? type : 'open_item_tolerance', description, discrepancy_type: type, partner_id: d.partner_id, invoices: docs.map((x) => x.invoice_id) }],
    // No account: a payment without an invoice must not learn to go to receivables.
    suggested_dimensions: { account: null, vat_code: null, counterparty: d.partner_name, cost_center: null, profit_center: null },
    lines, receipt, settlement: other || blockedReason ? { mode: first.mode, blocked: !!blockedReason, ...(blockedReason ? { blockedReason } : {}) } : null,
  };
}

/** An incoming line: the invoice it pays. `only`: accept nothing weaker than these. */
async function matchReceipt(ctx, { line, docs, bankAccount, home, band, only }) {
  const amount = r2(Number(line.amount)), text = [line.description, line.counterparty].filter(Boolean).join(' ');
  if (!(amount > 0) || !docs.length || !bankAccount) return null;
  const m = choose(docs, amount, text, band);
  if (!m || (only && !only.includes(m.by))) return null;
  const { companyId } = ctx, d = m.docs[0], date = String(line.date).slice(0, 10);
  const body = (allocations, more) => ({ date, bankAccount, reference: String(line.description).slice(0, 200), keepExcess: true, allocations, ...more });
  let plans, type = KIND[m.kind];
  if (d.foreign) {
    const full = { mode: 'full', fx: true, body: body([{ invoiceId: d.invoice_id, amount: openOf(d) }], { fxRate: amount / openOf(d) }) };
    const part = r2(amount / (await getRate(d.currency, home, date) || Number(d.fx_rate) || 1));
    const partial = part > 0 && part < d.open - 0.005 ? { mode: 'partial', fx: true, body: body([{ invoiceId: d.invoice_id, amount: part }], { fxRate: amount / part }) } : null;
    plans = m.kind === 'fx' || !partial ? [full, partial] : [partial, full];
  } else if (m.docs.length > 1) plans = [{ mode: 'full', body: body(m.docs.map((x) => ({ invoiceId: x.invoice_id, amount: openOf(x) }))) }];
  else {
    const one = [{ invoiceId: d.invoice_id, amount }], rest = r2(d.open - amount);
    plans = [{ mode: m.kind === 'partial' ? 'partial' : 'full', body: body(one) }];
    // A little short: rounding is written off at once; a larger difference
    // within the write-off limit stays open unless ~ says otherwise.
    if (m.kind === 'partial') {
      const limits = await require('./bills').getWriteOffThreshold(companyId), close = { mode: 'full', body: body(one, { closeRest: true }) };
      if (rest <= Math.max(limits.flat, limits.pct * Number(d.amount)) + 0.005 && await planned(ctx, { kind: 'payment', body: close.body }).then(() => true, () => false)) {
        if (rest <= limits.flat + 0.005) { plans.unshift(close); type = KIND.rest; } else plans.push(close);
      }
    }
  }
  return suggestion(ctx, { kind: 'payment', plans, docs: m.docs, line, bankAccount, confidence: m.confidence, type,
    description: `Paid by ${d.partner_name}: invoice ${m.docs.map((x) => Number(x.invoice_number)).join(', ')} (found by ${BY[m.by]})` });
}

/** An outgoing line that pays back a customer's credit: the whole of it, and the text names the customer or the credit note. */
async function matchRefund(ctx, { line, docs, bankAccount }) {
  const amount = r2(-Number(line.amount)), text = [line.description, line.counterparty].filter(Boolean).join(' '), said = readText(text);
  if (!(amount > 0) || !bankAccount) return null;
  const hits = docs.filter((d) => d.doc_type !== 'invoice' && !d.foreign && same(openOf(d), amount)
    && (partnerNameMatch(text, d.partner_name || '') || (d.invoice_number != null && said.marked.has(String(d.invoice_number)))));
  if (!hits.length || !oneCustomer(hits)) return null;
  const d = hits[0];
  return suggestion(ctx, { kind: 'refund', docs: [d], line, bankAccount, confidence: 0.95, type: 'open_item_exact',
    plans: [{ mode: 'full', body: { creditId: d.invoice_id, amount, date: String(line.date).slice(0, 10), bankAccount, reference: String(line.description).slice(0, 200) } }],
    description: `Paid back to ${d.partner_name}: ${d.doc_type === 'credit_note' ? `credit note ${Number(d.invoice_number)}` : 'overpayment'}` });
}

const run = (ctx, receipt, opts) => (receipt.kind === 'refund' ? receipts.refundCredit : receipts.recordReceipt)({ ...ctx, body: receipt.body }, { method: 'bank_match', ...opts });
/** The voucher a plan gives, without booking it. */
async function planned(ctx, receipt) {
  const { lines } = await run(ctx, receipt, { dryRun: true });
  return lines.map(({ entry_id, batch_id, created_at, created_by, ...l }) => l);
}

/** Per account, in the company's currency: what the reviewer saw against what is booked now. */
function sameVoucher(a, b) {
  const per = (lines) => lines.reduce((m, l) => m.set(l.account_code, (m.get(l.account_code) || 0) + Number(l.debit_home) - Number(l.credit_home)), new Map());
  const x = per(a), y = per(b);
  // Shares of VAT can move by an öre with the order payments are approved in.
  return [...new Set([...x.keys(), ...y.keys()])].every((k) => Math.abs((x.get(k) || 0) - (y.get(k) || 0)) < 0.05);
}

module.exports = { openDocuments, matchReceipt, matchRefund, planned, sameVoucher, run, _choose: choose };
