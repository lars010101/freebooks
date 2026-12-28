'use strict';
/**
 * freeBooks — customer payments, credit and refunds (receivables-spec §5, 6, 8;
 * stage 4 of #1). The same rules as for bills (settlement.js, bills.js), seen
 * from the other side.
 *
 * What a customer owes or has to their credit is a row in `invoices`:
 *   invoice      they owe us; paid off by payments, credit or a write-off
 *   credit_note  we owe them; used on invoices or refunded
 *   overpayment  the same, made when more was paid than was open. It isn't a
 *                document: no number, never printed, void when the payment is
 *                undone.
 * amount_paid is what has been settled of any of them. An invoice the customer
 * will never pay is settled by a bad debt; if money comes after all, that is a
 * payment of its own (`recovered`) which leaves the invoice as it is.
 *
 * Each settlement is one voucher and one `payments` row per invoice or credit
 * it touches, sharing batch_id; undoing it takes the whole batch back. All of
 * it is saved together or not at all.
 */
const { randomUUID: uuid } = require('crypto');
const { t, te } = require('./i18n');
const { query, withTransaction } = require('./db');
const { r2 } = require('./home-amounts');
const { cashShareLines, revaluationReleaseLines } = require('./settlement');
const { getRate } = require('./fx');
const { emitEvent } = require('./events');
const { arJournal } = require('./invoicing');
const { today } = require('./dates');

const fail = (e, code = 'VALIDATION') => Object.assign(e instanceof Error ? e : new Error(e), { code });
const r4 = (n) => Math.round(n * 1e4) / 1e4;
const openOf = (d) => r4(Number(d.amount) - Number(d.amount_paid));
const isInvoice = (d) => d.doc_type === 'invoice';
const unbooked = (d) => !d.booked_at && !!d.cash_lines; // cash method, not booked yet
const nameOf = (d) => (d.doc_type === 'overpayment' ? t('overpayment') : d.doc_type === 'credit_note' ? t('credit note {number}', { number: Number(d.invoice_number) }) : t('invoice {number}', { number: Number(d.invoice_number) }));

async function theDay(value) {
  const d = value ? String(value).slice(0, 10) : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw fail(te('Not a date: {value}', { value: String(value) }), 'INVALID_INPUT');
  if (d > today()) throw fail(te('Date {date} is in the future', { date: d }));
  return d;
}
async function load(db, companyId, id) {
  const [d] = await db.query(`SELECT * FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: String(id || '') });
  if (!d) throw fail(new Error('Invoice not found'), 'NOT_FOUND');
  return d;
}
async function homeOf(companyId) {
  return (await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0].currency;
}
async function rateOn(currency, home, date, given) {
  if (currency === home) return 1;
  const rate = given != null && given !== '' ? Number(given) : await getRate(currency, home, date);
  if (!(rate > 0)) throw fail(te('No FX rate for {currency} on {date} — add it on the Exchange Rates page', { currency, date }));
  return rate;
}
async function bankAccountOk(companyId, code) {
  const [a] = await query(`SELECT cf_category FROM accounts WHERE company_id = @companyId AND account_code = @code AND is_active = true LIMIT 1`, { companyId, code: String(code || '') });
  if (!a) throw fail(te('Unknown or inactive account: {bankAccount}', { bankAccount: code || '—' }), 'INVALID_ACCOUNT');
  if (a.cf_category !== 'Cash') throw fail(te('Not a cash/bank account (cf_category must be \'Cash\'): {bankAccount}', { bankAccount: code }), 'INVALID_ACCOUNT');
}
async function roleAccount(companyId, role) {
  const [a] = await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = @role AND is_active = true ORDER BY account_code LIMIT 1`, { companyId, role });
  return a ? a.account_code : null;
}

/**
 * A voucher under construction and the settlements it makes. `take` moves an
 * amount off an invoice or a credit; `balance` books what differs because of
 * exchange rates; `save` writes the voucher, the payments and the balances.
 */
function settlement({ db, companyId, home, date, source, text, by }) {
  const batchId = uuid(), now = new Date().toISOString(), lines = [], done = [];
  const net = () => r2(lines.reduce((s, l) => s + l.debit_home - l.credit_home, 0));
  /** home: + debit, − credit, in the company's currency; foreign: the same in the invoice's. */
  const add = (account_code, amount, more = {}) => {
    const { foreign, currency, ...rest } = more, own = foreign != null && currency !== home ? Math.abs(foreign) : Math.abs(amount);
    if (!own && !amount) return;
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date, account_code, debit: amount > 0 ? own : 0, credit: amount < 0 ? own : 0,
      currency: own === Math.abs(amount) ? home : currency, fx_rate: own && own !== Math.abs(amount) ? Math.abs(amount) / own : 1, debit_home: amount > 0 ? amount : 0, credit_home: amount < 0 ? -amount : 0,
      vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0, description: text, voucher_text: text, reference: null, source,
      cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: null, invoice_id: null, created_by: by, created_at: now, ...rest });
  };
  return {
    batchId, lines, add, net,
    /** `rate`: for what isn't booked yet (cash method); the rest leaves at its own booking rate. Returns the home amount. */
    async take(d, amount, rate, payment) {
      const prev = Number(d.amount_paid), after = r4(prev + amount), foreign = d.currency !== home, side = isInvoice(d) ? -1 : 1, full = after >= Number(d.amount) - 0.005;
      let amountHome;
      if (unbooked(d)) {
        amountHome = r2(amount * rate);
        for (const l of cashShareLines(d, prev, after, rate, amountHome, side)) {
          const { debit, credit, debit_home, credit_home, wht_code, wht_amount, wht_amount_home, ...keep } = l;
          lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date, currency: d.currency, fx_rate: rate, debit, credit, debit_home, credit_home, voucher_text: text, reference: null, source,
            reverses: null, reversed_by: null, bill_id: null, invoice_id: d.invoice_id, created_by: by, created_at: now, ...keep });
        }
      } else {
        // The settlement that closes it takes what is left of its own rounded amount.
        const own = foreign ? Number(d.fx_rate) || 1 : 1;
        amountHome = full && Math.abs(after - Number(d.amount)) < 0.005 ? r2(r2(Number(d.amount) * own) - r2(prev * own)) : r2(amount * own);
        add(d.ar_account, side * amountHome, { foreign: amount, currency: d.currency, invoice_id: d.invoice_id });
        const left = openOf(d);
        for (const l of await revaluationReleaseLines({ companyId, bill: d, share: full || !(left > 0) ? 1 : Math.min(1, amount / left), q: db.query, key: 'invoice_id' })) {
          add(l.account_code, l.debit - l.credit, { invoice_id: d.invoice_id, description: l.description });
        }
      }
      done.push({ d, amount, after, status: full ? 'paid' : 'issued', payment: { amount: payment && payment.home != null ? payment.home : amountHome, amount_foreign: foreign ? amount : null, direction: isInvoice(d) ? 'in' : 'out', reference: null, ...((payment && payment.row) || {}) } });
      d.amount_paid = after; d.status = full ? 'paid' : 'issued';
      return amountHome;
    },
    async balance(currency) {
      const diff = -net();
      if (Math.abs(diff) < 0.005) return;
      const account = await roleAccount(companyId, 'FX Gain/Loss');
      if (!account) throw fail(new Error('No account is set for exchange differences: in Accounting → Chart of Accounts, set Default to ‘FX Gain/Loss’ on an account first.'));
      add(account, diff, { description: `${diff > 0 ? t('Exchange loss') : t('Exchange gain')} / ${text} / ${currency}` });
    },
    async save(method, journal_id) {
      if (lines.length) await db.bulkInsert('journal_entries', lines.map((l) => ({ ...l, journal_id })));
      const ids = [];
      for (const x of done) {
        const payment_id = uuid(); ids.push(payment_id);
        await db.exec(`UPDATE invoices SET amount_paid = @paid, status = @status WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: x.d.invoice_id, paid: x.after, status: x.status });
        await db.bulkInsert('payments', [{ company_id: companyId, payment_id, bill_id: null, invoice_id: x.d.invoice_id, batch_id: batchId, date, method: x.payment.method || method, created_at: now, amount: x.payment.amount, amount_foreign: x.payment.amount_foreign, direction: x.payment.direction, reference: x.payment.reference }]);
      }
      return ids;
    },
    done,
  };
}
async function bankJournal(db, companyId) {
  const [j] = await db.query(`SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'BANK' AND active = true LIMIT 1`, { companyId });
  return j ? j.journal_id : null;
}

/**
 * payment.record for customers: one receipt over one or more invoices of the
 * same customer in the same currency. More than what is open is kept as the
 * customer's credit, when keepExcess says so; otherwise refused. closeRest:
 * what is left of the one invoice, within the write-off limit, is written off
 * in the same voucher.
 * From the bank file (bank-receipts.js): `dryRun` returns the lines and saves
 * nothing; `expect(lines)` can refuse; `alongside` is saved with the payment.
 */
async function recordReceipt(ctx, { method = 'manual', source = 'receipt', dryRun, journalId, expect, alongside } = {}) {
  const { companyId, body } = ctx, date = await theDay(body.date);
  const list = Array.isArray(body.allocations) && body.allocations.length ? body.allocations : [{ invoiceId: body.invoiceId, amount: body.amount }];
  if (new Set(list.map((a) => a.invoiceId)).size !== list.length) throw fail(new Error('An invoice appears twice in the payment'), 'INVALID_INPUT');
  await bankAccountOk(companyId, body.bankAccount);
  const home = await homeOf(companyId), [first] = await query(`SELECT currency FROM invoices WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: String(list[0].invoiceId || '') });
  if (!first) throw fail(new Error('Invoice not found'), 'NOT_FOUND');
  const currency = first.currency, rate = await rateOn(currency, home, date, body.fxRate), reference = body.reference ? String(body.reference).trim().slice(0, 200) || null : null;

  const out = await withTransaction(async (db) => {
    const docs = [];
    let excess = 0;
    for (const a of list) {
      const d = await load(db, companyId, a.invoiceId), amount = r4(Number(a.amount));
      if (!(amount > 0)) throw fail(new Error('The payment must be above zero'), 'INVALID_INPUT');
      if (!isInvoice(d)) throw fail(new Error('A payment is recorded on an invoice, not on a credit'));
      if (d.status === 'draft') throw fail(new Error('This invoice is a draft: issue it first'), 'INVALID_STATUS');
      if (docs.length && (d.partner_id !== docs[0].d.partner_id || d.currency !== currency || d.ar_account !== docs[0].d.ar_account)) throw fail(new Error('One payment covers invoices of the same customer, in the same currency and on the same receivables account'));
      const open = openOf(d);
      if (!(open > 0.005)) throw fail(te('Invoice {number} is already paid', { number: Number(d.invoice_number) }), 'INVALID_STATUS');
      const use = amount > open - 0.005 && amount < open + 0.005 ? open : Math.min(amount, open);
      excess = r4(excess + Math.max(0, r4(amount - use)));
      docs.push({ d, use });
    }
    if (excess > 0.005 && !body.keepExcess) throw Object.assign(fail(te('{amount} {currency} is more than what is open. Lower the amount, or keep the rest as the customer’s credit.', { amount: excess.toFixed(2), currency })), { details: { excess } });
    const customer = docs[0].d;
    const v = settlement({ db, companyId, home, date, source, by: ctx.userEmail || null, text: [t('Payment'), customer.partner_name, docs.map((x) => Number(x.d.invoice_number)).join(', ')].join(' / ') });
    let bank = 0;
    for (const { d, use } of docs) { const share = r2(use * rate); bank = r2(bank + share); await v.take(d, use, rate, { home: share, row: { reference } }); }
    if (body.closeRest && docs.length === 1 && openOf(customer) > 0.005) await closeRest(v, companyId, customer, rate);
    let credit = null;
    if (excess > 0.005) {
      const share = r2(excess * rate), id = uuid();
      bank = r2(bank + share); credit = { invoiceId: id, amount: excess };
      v.add(customer.ar_account, -share, { foreign: excess, currency, invoice_id: id });
      if (!dryRun) await db.bulkInsert('invoices', [{ company_id: companyId, invoice_id: id, doc_type: 'overpayment', status: 'issued', partner_id: customer.partner_id, partner_name: customer.partner_name, date, currency, fx_rate: rate,
        net_amount: excess, amount: excess, amount_home: share, ar_account: customer.ar_account, batch_id: v.batchId, booked_at: date, created_by: ctx.userEmail || null, created_at: new Date().toISOString() }]);
    }
    v.add(body.bankAccount, bank);
    await v.balance(currency);
    if (dryRun) return { lines: v.lines };
    if (expect) expect(v.lines);
    const ids = await v.save(method, journalId || await bankJournal(db, companyId));
    if (alongside) await alongside(db, v.batchId);
    if (credit) { // what created the credit: listed with the payment, but not a settlement of it
      const payment_id = uuid(); ids.push(payment_id);
      await db.bulkInsert('payments', [{ company_id: companyId, payment_id, bill_id: null, invoice_id: credit.invoiceId, batch_id: v.batchId, date, method: 'overpayment', created_at: new Date().toISOString(), amount: r2(excess * rate), amount_foreign: currency === home ? null : excess, direction: 'in', reference }]);
    }
    return { batchId: v.batchId, paymentId: ids[0], paymentIds: ids, currency, total: r4(docs.reduce((s, x) => s + x.use, 0) + excess), credit, partner_name: customer.partner_name,
      invoices: docs.map((x) => ({ invoiceId: x.d.invoice_id, invoice_number: Number(x.d.invoice_number), status: x.d.status, amountPaid: x.d.amount_paid, outstanding: openOf(x.d) })) };
  });
  if (dryRun) return out;
  await emitEvent(ctx, 'payment.recorded', 'payment', out.paymentId, { invoices: out.invoices.map((i) => i.invoice_number), amount: out.total, currency, method, date, direction: 'in' });
  return out;
}

/** The small remainder of an invoice, written off in the payment's own voucher. */
async function closeRest(v, companyId, d, rate) {
  const left = openOf(d), limits = await require('./bills').getWriteOffThreshold(companyId), limit = Math.max(limits.flat, limits.pct * Number(d.amount));
  if (left > limit + 0.005) throw fail(te('{amount} {currency} is more than the write-off limit ({limit} {currency}): raise it in Settings → Bookkeeping if this is routine, or correct the invoice with a credit note.', { amount: left.toFixed(2), limit: limit.toFixed(2), currency: d.currency }));
  const before = v.lines.length, never = unbooked(d); // cash method: what isn't paid was never booked
  const account = never ? null : await roleAccount(companyId, 'Write-off');
  if (!never && !account) throw fail(new Error('No account is set for write-offs: in Accounting → Chart of Accounts, set Default to ‘Write-off’ on an account first.'));
  const amount = await v.take(d, left, rate, { row: { method: 'write_off' } });
  if (never) v.lines.length = before; else v.add(account, amount);
}

/** Why a customer's credit can't be used on this invoice, or null. */
function whyNot(credit, d) {
  if (!isInvoice(d) || d.status === 'draft') return te('Credit can only be used on an issued invoice');
  if (!(openOf(d) > 0.005)) return te('Invoice {number} is already paid', { number: Number(d.invoice_number) });
  if (d.partner_id !== credit.partner_id) return te('Invoice {number} is to another customer', { number: Number(d.invoice_number) });
  if (d.currency !== credit.currency) return te('Invoice {number} is in another currency', { number: Number(d.invoice_number) });
  if (d.ar_account !== credit.ar_account) return te('Invoice {number} is on another receivables account', { number: Number(d.invoice_number) });
  return null;
}
const mustBeCredit = (c) => {
  if (isInvoice(c)) throw fail(new Error('This is an invoice, not a credit'));
  if (c.status === 'draft') throw fail(new Error('This credit note is a draft: issue it first'), 'INVALID_STATUS');
  if (c.status === 'void' || !(openOf(c) > 0.005)) throw fail(new Error('There is nothing left of this credit'), 'INVALID_STATUS');
};

/** Uses a credit on invoices, in the caller's transaction. */
async function useCredit(db, ctx, { creditId, allocations, date, home, rate }) {
  const { companyId } = ctx, credit = await load(db, companyId, creditId);
  mustBeCredit(credit);
  const targets = [];
  for (const a of allocations) {
    const d = await load(db, companyId, a.invoiceId), amount = r4(Number(a.amount)), no = whyNot(credit, d);
    if (no) throw fail(no);
    if (targets.some((x) => x.d.invoice_id === d.invoice_id)) throw fail(new Error('An invoice appears twice in the payment'), 'INVALID_INPUT');
    if (!(amount > 0)) throw fail(new Error('The amount must be above zero'), 'INVALID_INPUT');
    if (amount > openOf(d) + 0.005) throw fail(te('{amount} is more than what is open on invoice {number} ({open} {currency})', { amount: amount.toFixed(2), number: Number(d.invoice_number), open: openOf(d).toFixed(2), currency: d.currency }));
    if (date < String(d.date).slice(0, 10) || date < String(credit.date).slice(0, 10)) throw fail(new Error('The date is before the invoice or the credit itself'));
    targets.push({ d, amount });
  }
  if (!targets.length) throw fail(new Error('Choose at least one invoice'), 'INVALID_INPUT');
  const total = r4(targets.reduce((s, x) => s + x.amount, 0));
  if (total > openOf(credit) + 0.005) throw fail(te('{amount} is more than what is left of the credit ({open} {currency})', { amount: total.toFixed(2), open: openOf(credit).toFixed(2), currency: credit.currency }));
  const numbers = targets.map((x) => Number(x.d.invoice_number)).join(', ');
  const v = settlement({ db, companyId, home, date, source: 'invoice.credit.apply', by: ctx.userEmail || null, text: [t('Credit used'), credit.partner_name, `${nameOf(credit)} → ${numbers}`].join(' / ') });
  for (const { d, amount } of targets) await v.take(d, amount, rate, { row: { reference: nameOf(credit) } });
  await v.take(credit, total, rate, { row: { reference: numbers, direction: 'out' } });
  await v.balance(credit.currency);
  await v.save('credit_note', await arJournal(db, companyId));
  return { batchId: v.batchId, applied: total, openCredit: openOf(credit), currency: credit.currency, invoices: targets.map((x) => ({ invoice_number: Number(x.d.invoice_number), amount: x.amount, outstanding: openOf(x.d) })) };
}
async function applyCredit(ctx) {
  const { companyId, body } = ctx, date = await theDay(body.date), home = await homeOf(companyId), credit = await load({ query }, companyId, body.creditId);
  const list = Array.isArray(body.allocations) ? body.allocations : [];
  const some = [credit];
  for (const a of list) some.push(await load({ query }, companyId, a.invoiceId));
  // A rate is needed only for what isn't booked yet; the rest has its own.
  const rate = some.some(unbooked) ? await rateOn(credit.currency, home, date) : 1;
  const out = await withTransaction((db) => useCredit(db, ctx, { creditId: credit.invoice_id, allocations: list, date, home, rate }));
  await emitEvent(ctx, 'invoice.credit_applied', 'invoice', credit.invoice_id, { amount: out.applied, currency: out.currency, invoices: out.invoices.map((i) => i.invoice_number), batchId: out.batchId });
  return out;
}

/** Money paid back to the customer. */
async function refundCredit(ctx, { method = 'refund', dryRun, journalId, expect, alongside } = {}) {
  const { companyId, body } = ctx, date = await theDay(body.date), home = await homeOf(companyId);
  await bankAccountOk(companyId, body.bankAccount);
  const c0 = await load({ query }, companyId, body.creditId);
  mustBeCredit(c0);
  const rate = await rateOn(c0.currency, home, date, body.fxRate), amount = r4(Number(body.amount));
  if (!(amount > 0)) throw fail(new Error('The amount must be above zero'), 'INVALID_INPUT');
  const out = await withTransaction(async (db) => {
    const c = await load(db, companyId, body.creditId);
    mustBeCredit(c);
    if (amount > openOf(c) + 0.005) throw fail(te('{amount} is more than what is left of the credit ({open} {currency})', { amount: amount.toFixed(2), open: openOf(c).toFixed(2), currency: c.currency }));
    if (date < String(c.date).slice(0, 10)) throw fail(new Error('The date is before the invoice or the credit itself'));
    const v = settlement({ db, companyId, home, date, source: 'receipt.refund', by: ctx.userEmail || null, text: [t('Refund'), c.partner_name, nameOf(c)].join(' / ') });
    const bank = r2(amount * rate);
    await v.take(c, amount, rate, { home: bank, row: { reference: body.reference ? String(body.reference).slice(0, 200) : null, direction: 'out' } });
    v.add(body.bankAccount, -bank);
    await v.balance(c.currency);
    if (dryRun) return { lines: v.lines };
    if (expect) expect(v.lines);
    const [paymentId] = await v.save(method === 'bank_match' ? 'refund' : method, journalId || await bankJournal(db, companyId));
    if (alongside) await alongside(db, v.batchId);
    return { batchId: v.batchId, paymentId, refunded: amount, openCredit: openOf(c), currency: c.currency };
  });
  if (dryRun) return out;
  await emitEvent(ctx, 'invoice.credit_refunded', 'invoice', c0.invoice_id, { amount, currency: out.currency, batchId: out.batchId });
  return out;
}

/** A small remainder closed without money: 0.40 left after a rounded payment, or 0.40 too much. */
async function writeOff(ctx) {
  const { companyId, body } = ctx, date = await theDay(body.date), home = await homeOf(companyId), limits = await require('./bills').getWriteOffThreshold(companyId);
  const out = await withTransaction(async (db) => {
    const d = await load(db, companyId, body.invoiceId), left = openOf(d);
    if (d.status !== 'issued' || !(left > 0.005)) throw fail(new Error('There is nothing open to write off'), 'INVALID_STATUS');
    const limit = Math.max(limits.flat, limits.pct * Number(d.amount));
    if (left > limit + 0.005) throw fail(te('{amount} {currency} is more than the write-off limit ({limit} {currency}): raise it in Settings → Bookkeeping if this is routine, or correct the invoice with a credit note.', { amount: left.toFixed(2), limit: limit.toFixed(2), currency: d.currency }));
    const v = settlement({ db, companyId, home, date, source: 'invoice.write_off', by: ctx.userEmail || null, text: [t('Write-off'), d.partner_name, nameOf(d)].join(' / ') });
    if (unbooked(d)) { // never paid, so never booked: closed, with nothing to post
      const take = await v.take(d, left, Number(d.fx_rate) || 1); v.lines.length = 0;
      const [paymentId] = await v.save('write_off', null);
      return { writtenOff: true, amount: left, amountHome: take, currency: d.currency, paymentId, batchId: null };
    }
    const account = await roleAccount(companyId, 'Write-off');
    if (!account) throw fail(new Error('No account is set for write-offs: in Accounting → Chart of Accounts, set Default to ‘Write-off’ on an account first.'));
    const amount = await v.take(d, left, 1);
    v.add(account, isInvoice(d) ? amount : -amount);
    const [paymentId] = await v.save('write_off', await arJournal(db, companyId));
    return { writtenOff: true, amount: left, amountHome: amount, currency: d.currency, paymentId, batchId: v.batchId };
  });
  await emitEvent(ctx, 'invoice.written_off', 'invoice', String(body.invoiceId), { amount: out.amount, currency: out.currency, batchId: out.batchId });
  return out;
}

// ── Bad debts ────────────────────────────────────────────────────────────────
/** The country's rule: which accounts, and whether the VAT is taken back. */
async function badDebtRules(companyId) {
  const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const { readPackJson } = require('./jurisdiction-packs'), rule = ((readPackJson(co.jurisdiction, 'jurisdiction.json') || {}).invoicing || {}).badDebt;
  if (!rule) throw fail(new Error('Bad debts are not set up for this country in freeBooks: book the loss with a voucher, or credit the invoice.'), 'NOT_AVAILABLE');
  const chart = readPackJson(co.jurisdiction, 'coa.json') || [], of = (code) => chart.find((a) => a.account_code === code);
  return { vat: !!rule.vat, conditions: (rule.conditions || {})[require('./i18n').current()] || (rule.conditions || {}).en || '', loss: of(rule.account), recovered: of(rule.recoveredAccount) };
}
const yearStart = async (db, companyId) => String((await db.query(`SELECT CAST(fy_start AS VARCHAR) AS d FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0].d).slice(0, 10);
/** The account, added from the country's chart to a company that lacks it. */
async function packAccount(db, companyId, a) {
  const [have] = await db.query(`SELECT is_active FROM accounts WHERE company_id = @companyId AND account_code = @code LIMIT 1`, { companyId, code: a.account_code });
  if (have && have.is_active === false) throw fail(te('Unknown or inactive account: {bankAccount}', { bankAccount: a.account_code }), 'INVALID_ACCOUNT');
  if (!have) await db.bulkInsert('accounts', [{ company_id: companyId, account_code: a.account_code, account_name: a.account_name, account_type: a.account_type, account_subtype: a.account_subtype || null, cf_category: a.cf_category || null, default_role: null, is_active: true, effective_from: await yearStart(db, companyId), effective_to: null, created_at: new Date().toISOString() }]);
  return a.account_code;
}
/** VAT on an invoice per code, less its credit notes, and what it comes to with VAT; in the invoice's currency. */
async function vatOf(db, companyId, d) {
  const docs = [d, ...await db.query(`SELECT * FROM invoices WHERE company_id = @companyId AND credits_invoice_id = @id AND doc_type = 'credit_note' AND status <> 'draft'`, { companyId, id: d.invoice_id })];
  const codes = new Map();
  let total = 0;
  for (const x of docs) {
    total += (isInvoice(x) ? 1 : -1) * Number(x.amount);
    const lines = x.cash_lines ? JSON.parse(x.cash_lines) : await db.query(`SELECT vat_code, account_code, net_amount, vat_amount FROM journal_entries WHERE company_id = @companyId AND batch_id = @b AND vat_code IS NOT NULL`, { companyId, b: x.batch_id });
    for (const l of lines.filter((y) => y.vat_code && Math.abs(Number(y.vat_amount)) > 0.004)) { // negative on a credit note
      const c = codes.get(l.vat_code) || { vat_code: l.vat_code, account_code: l.account_code, net: 0, vat: 0 };
      c.net += Number(l.net_amount); c.vat += Number(l.vat_amount); codes.set(l.vat_code, c);
    }
  }
  return { total: r4(total), codes: [...codes.values()].filter((c) => c.vat > 0.004) };
}

/**
 * What is left of an invoice the customer will never pay: a loss, and in
 * countries that allow it the VAT on it is taken back, on the day it is
 * confirmed. Cash method: never booked, so nothing to take back.
 */
async function badDebt(ctx) {
  const { companyId, body } = ctx, dryRun = !!body.dryRun, date = await theDay(body.date), home = await homeOf(companyId), rules = await badDebtRules(companyId), limits = await require('./bills').getWriteOffThreshold(companyId);
  const reason = String(body.reason || '').trim().slice(0, 200);
  if (!dryRun && !reason) throw fail(new Error('Write what shows that the customer can’t pay'), 'INVALID_INPUT');
  const out = await withTransaction(async (db) => {
    const d = await load(db, companyId, body.invoiceId), left = openOf(d);
    if (!isInvoice(d)) throw fail(new Error('This is a credit, not an invoice'));
    if (d.status !== 'issued' || !(left > 0.005)) throw fail(new Error('There is nothing open to write off'), 'INVALID_STATUS');
    if (date < String(d.date).slice(0, 10)) throw fail(new Error('The date is before the invoice or the credit itself'));
    const v = settlement({ db, companyId, home, date, source: 'invoice.bad_debt', by: ctx.userEmail || null, text: [t('Bad debt'), d.partner_name, nameOf(d), reason].filter(Boolean).join(' / ') });
    const never = unbooked(d), amount = await v.take(d, left, never ? Number(d.fx_rate) || 1 : 1, { row: { reference: reason || null } });
    let vat = 0;
    if (never) v.lines.length = 0;
    else {
      if (rules.vat) {
        const x = await vatOf(db, companyId, d), rate = d.currency === home ? 1 : Number(d.fx_rate) || 1, share = x.total > 0 ? Math.min(1, left / x.total) : 0;
        for (const c of x.codes) {
          const part = r2(c.vat * share * rate), net = r2(c.net * share * rate);
          vat = r2(vat + part);
          v.add(c.account_code, part, { vat_code: c.vat_code, vat_amount: -part, vat_amount_home: -part, net_amount: -net, net_amount_home: -net });
        }
      }
      v.add(dryRun ? rules.loss.account_code : await packAccount(db, companyId, rules.loss), r2(amount - vat));
    }
    const res = { amount: left, amountHome: amount, vat, loss: never ? 0 : r2(amount - vat), currency: d.currency, home, neverBooked: never, partner_name: d.partner_name };
    if (dryRun) return { ...res, dryRun, conditions: rules.conditions, small: left <= Math.max(limits.flat, limits.pct * Number(d.amount)) + 0.005, lines: v.lines.map((l) => ({ ...l, date })), journal: never ? null : await arJournal(db, companyId) };
    const [paymentId] = await v.save('bad_debt', never ? null : await arJournal(db, companyId));
    return { ...res, paymentId, batchId: never ? null : v.batchId };
  });
  if (dryRun) {
    const { lines, journal, ...rest } = out;
    return { ...rest, vouchers: await require('./voucher-preview').previewVouchers(companyId, lines.map((l) => ({ ...l, journal_id: journal })), { [rules.loss.account_code]: rules.loss.account_name }) };
  }
  await emitEvent(ctx, 'invoice.bad_debt', 'invoice', String(body.invoiceId), { amount: out.amount, currency: out.currency, vat: out.vat, batchId: out.batchId });
  return out;
}

const lostOf = async (db, companyId, id) => {
  const rows = await db.query(`SELECT method, batch_id, COALESCE(amount_foreign, amount) AS n FROM payments WHERE company_id = @companyId AND invoice_id = @id AND method IN ('bad_debt', 'recovered') AND voided_at IS NULL`, { companyId, id });
  const sum = (m) => r4(rows.filter((r) => r.method === m).reduce((s, r) => s + Number(r.n), 0));
  return { total: sum('bad_debt'), left: r4(sum('bad_debt') - sum('recovered')), batchId: (rows.find((r) => r.method === 'bad_debt') || {}).batch_id };
};
/**
 * Money after all for an invoice written off as a bad debt: income, and VAT to
 * report again for that part, on the day it came. Cash method: the sale and its
 * VAT are booked now, as for any payment.
 */
async function recoverBadDebt(ctx) {
  const { companyId, body } = ctx, date = await theDay(body.date), home = await homeOf(companyId), rules = await badDebtRules(companyId), amount = r4(Number(body.amount));
  if (!(amount > 0)) throw fail(new Error('The payment must be above zero'), 'INVALID_INPUT');
  await bankAccountOk(companyId, body.bankAccount);
  const d0 = await load({ query }, companyId, body.invoiceId), rate = await rateOn(d0.currency, home, date, body.fxRate);
  const out = await withTransaction(async (db) => {
    const d = await load(db, companyId, body.invoiceId), lost = await lostOf(db, companyId, d.invoice_id);
    if (!(lost.left > 0.005)) throw fail(new Error('Nothing of this invoice is written off as a bad debt'), 'INVALID_STATUS');
    if (amount > lost.left + 0.005) throw fail(te('{amount} is more than the {left} {currency} written off', { amount: amount.toFixed(2), left: lost.left.toFixed(2), currency: d.currency }));
    const [last] = await db.query(`SELECT CAST(MAX(date) AS VARCHAR) AS day FROM payments WHERE company_id = @companyId AND invoice_id = @id AND method = 'bad_debt' AND voided_at IS NULL`, { companyId, id: d.invoice_id });
    if (date < last.day) throw fail(te('The date is before the invoice was written off ({date})', { date: last.day }));
    const v = settlement({ db, companyId, home, date, source: 'invoice.bad_debt.recovered', by: ctx.userEmail || null, text: [t('Paid after a bad debt'), d.partner_name, nameOf(d)].join(' / ') });
    const bank = r2(amount * rate);
    v.add(body.bankAccount, bank);
    let vat = 0;
    if (unbooked(d)) {
      const prev = r4(Number(d.amount) - lost.left);
      for (const { wht_code, wht_amount, wht_amount_home, ...l } of cashShareLines(d, prev, r4(prev + amount), rate, bank, -1)) {
        v.add(l.account_code, r2(l.debit_home - l.credit_home), { ...l, currency: d.currency, foreign: Math.abs(l.debit - l.credit) });
        vat = r2(vat + (l.vat_amount_home || 0));
      }
    } else {
      const share = amount / lost.total;
      for (const l of await db.query(`SELECT account_code, vat_code, vat_amount_home, net_amount_home FROM journal_entries WHERE company_id = @companyId AND batch_id = @b AND vat_code IS NOT NULL`, { companyId, b: lost.batchId })) {
        const part = r2(-Number(l.vat_amount_home) * share), net = r2(-Number(l.net_amount_home) * share);
        vat = r2(vat + part);
        v.add(l.account_code, -part, { vat_code: l.vat_code, vat_amount: part, vat_amount_home: part, net_amount: net, net_amount_home: net });
      }
      v.add(await packAccount(db, companyId, rules.recovered), -r2(bank - vat));
    }
    const journal_id = await bankJournal(db, companyId);
    await db.bulkInsert('journal_entries', v.lines.map((l) => ({ ...l, journal_id })));
    const payment_id = uuid();
    await db.bulkInsert('payments', [{ company_id: companyId, payment_id, bill_id: null, invoice_id: d.invoice_id, batch_id: v.batchId, date, method: 'recovered', created_at: new Date().toISOString(), amount: bank, amount_foreign: d.currency === home ? null : amount, direction: 'in', reference: body.reference ? String(body.reference).trim().slice(0, 200) || null : null }]);
    return { batchId: v.batchId, paymentId: payment_id, amount, vat, currency: d.currency, left: r4(lost.left - amount) };
  });
  await emitEvent(ctx, 'payment.recorded', 'payment', out.paymentId, { invoices: [Number(d0.invoice_number)], amount, currency: out.currency, method: 'recovered', date, direction: 'in' });
  return out;
}

/** payment.void: the voucher is reversed and everything it settled is open again. */
async function undoReceipt(ctx, payment) {
  const { companyId } = ctx, batchId = payment.batch_id;
  const rows = await query(`SELECT p.payment_id, p.invoice_id, p.method, p.amount, p.amount_foreign, CAST(p.date AS VARCHAR) AS date, i.doc_type, i.amount_paid, i.invoice_number, i.booked_at, i.cash_lines,
      EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id = p.company_id AND j.batch_id = p.batch_id AND j.invoice_id = p.invoice_id AND j.account_code = i.ar_account) AS settled
    FROM payments p JOIN invoices i ON i.company_id = p.company_id AND i.invoice_id = p.invoice_id WHERE p.company_id = @companyId AND p.batch_id = @batchId AND p.voided_at IS NULL`, { companyId, batchId });
  for (const r of rows) {
    if (r.method === 'overpayment' && Number(r.amount_paid) > 0.005) throw fail(new Error('The overpayment in this payment has been used or refunded: undo that first'), 'CONFLICT');
    if (r.method === 'bad_debt' && (await lostOf({ query }, companyId, r.invoice_id)).left < Number(r.amount_foreign != null ? r.amount_foreign : r.amount) - 0.005) throw fail(new Error('The customer has paid after this was written off: undo that payment first'), 'CONFLICT');
    // Cash method: its share was booked as paid, and only the rest at the year end.
    if (!['overpayment', 'recovered'].includes(r.method) && r.cash_lines && r.booked_at && !r.settled) {
      throw fail(te('Invoice {number} was booked as open at the year end, after this payment: the payment can’t be undone any more. Record a correction instead.', { number: Number(r.invoice_number) }), 'CONFLICT');
    }
  }
  const restore = async (db) => {
    for (const r of rows) {
      if (r.method === 'overpayment') await db.exec(`UPDATE invoices SET status = 'void' WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: r.invoice_id });
      else if (r.method !== 'recovered') await db.exec(`UPDATE invoices SET amount_paid = GREATEST(0, amount_paid - @n), status = 'issued' WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: r.invoice_id, n: Number(r.amount_foreign != null ? r.amount_foreign : r.amount) });
    }
    await db.exec(`UPDATE payments SET voided_at = NOW(), voided_by = @by WHERE company_id = @companyId AND batch_id = @batchId AND voided_at IS NULL`, { companyId, batchId, by: ctx.userEmail || 'user' });
  };
  const [booked] = await query(`SELECT 1 AS x FROM vouchers WHERE company_id = @companyId AND batch_id = @batchId`, { companyId, batchId });
  if (booked) await require('./journal').handleJournal({ ...ctx, _fromInvoice: true, _alongside: restore, body: { batchId } }, 'journal.reverse');
  else await withTransaction(restore); // a write-off under the cash method books nothing
  await emitEvent(ctx, 'payment.voided', 'payment', payment.payment_id, { invoices: rows.map((r) => (r.invoice_number == null ? null : Number(r.invoice_number))).filter(Boolean), amount: Number(payment.amount_foreign != null ? payment.amount_foreign : payment.amount) });
  return { voided: true, paymentId: payment.payment_id, paymentIds: rows.map((r) => r.payment_id) };
}

/** Cash method: what is still open at the year end is booked on its last day, with its VAT. */
async function openToBook(companyId, asOf) {
  return query(`SELECT * FROM invoices WHERE company_id = @companyId AND status = 'issued' AND booked_at IS NULL AND cash_lines IS NOT NULL AND date <= CAST(@asOf AS DATE) AND amount - amount_paid > 0.005 ORDER BY date, invoice_number`, { companyId, asOf });
}
async function bookOpen(ctx) {
  const { companyId, body } = ctx, asOf = String(body.asOf || '').slice(0, 10), dryRun = !!body.dryRun;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw fail(new Error('asOf (the fiscal year’s last day) required'), 'INVALID_INPUT');
  const home = await homeOf(companyId), docs = await openToBook(companyId, asOf);
  const list = docs.map((d) => ({ invoiceId: d.invoice_id, docType: d.doc_type, invoice_number: Number(d.invoice_number), partner_name: d.partner_name, date: String(d.date).slice(0, 10), currency: d.currency, remaining: openOf(d) }));
  if (!docs.length) return { asOf, dryRun, invoices: list, booked: [], vouchers: [] };
  const planned = [];
  const booked = await withTransaction(async (db) => {
    const journal_id = await arJournal(db, companyId), out = [];
    for (const d of docs) {
      const rate = d.currency === home ? 1 : Number(d.fx_rate) || 1, left = openOf(d), side = isInvoice(d) ? 1 : -1, amount = r2(left * rate);
      const v = settlement({ db, companyId, home, date: asOf, source: 'invoice.book_open', by: ctx.userEmail || null, text: [t('Open at year end'), d.partner_name, nameOf(d)].join(' / ') });
      v.add(d.ar_account, side * amount, { foreign: left, currency: d.currency, invoice_id: d.invoice_id });
      await v.take({ ...d }, left, rate); // its share of sales and VAT; only the lines are used
      if (dryRun) { planned.push(...v.lines.map((l) => ({ ...l, journal_id }))); continue; }
      await db.bulkInsert('journal_entries', v.lines.map((l) => ({ ...l, journal_id })));
      await db.exec(`UPDATE invoices SET booked_at = CAST(@asOf AS DATE) WHERE company_id = @companyId AND invoice_id = @id`, { companyId, id: d.invoice_id, asOf });
      out.push({ invoiceId: d.invoice_id, batchId: v.batchId, remaining: left });
    }
    return out;
  });
  if (dryRun) return { asOf, dryRun, invoices: list, booked: [], vouchers: await require('./voucher-preview').previewVouchers(companyId, planned) };
  await emitEvent(ctx, 'invoice.year_end_booked', 'company', companyId, { asOf, count: booked.length });
  return { asOf, dryRun: false, invoices: list, booked };
}

module.exports = { recordReceipt, applyCredit, useCredit, refundCredit, writeOff, badDebt, recoverBadDebt, undoReceipt, bookOpen, openToBook, openOf };
