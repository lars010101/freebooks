'use strict';
/**
 * freeBooks — Bill payment settlement core (P1-9)
 *
 * Single settlement path shared by bank-import approve (method 'bank_match')
 * and manual pay-on-bill (method 'manual'). Posts the settlement journal
 * (2-line DR AP / CR bank, or 3-line with FX gain/loss split under the
 * booking-rate method — IAS 21), updates bills.amount_paid + status, and
 * writes the payments subledger row.
 *
 * Extracted from approveBankEntries (bank.js) — import outcomes are mirrored
 * branch-for-branch; do not diverge the two paths.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { r2: homeR2 } = require('./home-amounts');
const { query, exec, bulkInsert, withTransaction } = require('./db');
const { getNextReference } = require('./journal');
const { emitEvent } = require('./events');
const { getRate } = require('./fx');

// A foreign bill paid at a different rate than it was booked at leaves an FX
// difference that must go to the FX gain/loss account. Without one, the
// payment is refused, the same as bank matching refuses it
// (bank.js buildFxSettlementLines). Before (bank review, 2026-12-07), a
// single manual payment cleared payables at the bank amount and left the
// difference on payables, and a multi-bill payment posted an unbalanced
// voucher.
const fxAccountMissing = () => Object.assign(new Error('No account is set for exchange differences. In Accounting → Chart of Accounts, set Default to ‘FX Gain/Loss’ on an account before paying a foreign-currency bill at a different rate than it was booked at.'), { code: 'VALIDATION' });

const round4 = (n) => Math.round(n * 10000) / 10000;

/**
 * applyBillSettlement — the non-journal-posting tail shared by every
 * settlement path (bank-match-bill-settlement-spec.md §3): apply an
 * already-computed amount_paid/status to `bills`, and insert the matching
 * `payments` subledger row. Never touches `journal_entries` and never
 * emits events — callers own their own journal-posting and event-emission
 * exactly as before (see the deadlock note on `settleMultiBillPayment`:
 * emitEvent must not run inside a withTransaction connection).
 *
 * Deliberately takes `newAmountPaid`/`newStatus` as inputs rather than
 * deriving them: the three existing call sites this replaces use three
 * subtly different threshold formulas (bill.amount vs bill.amount_home,
 * with/without a 0.005 epsilon) — pre-existing, not something this
 * extraction should silently unify. Each caller keeps computing its own
 * threshold exactly as before; this helper only applies the result.
 *
 * @param {object} opts
 * @param {string} opts.companyId
 * @param {string} opts.billId
 * @param {number} opts.newAmountPaid
 * @param {string} opts.newStatus        - 'paid' | 'posted'
 * @param {number} opts.bankAmount       - payments.amount (home/bank currency)
 * @param {number|null} [opts.amountForeign] - payments.amount_foreign (null for home-currency bills)
 * @param {string} opts.batchId
 * @param {string} opts.date
 * @param {string} opts.method           - 'manual' | 'bank_match'
 * @param {string|null} [opts.paymentReference]
 * @param {string} [opts.paymentId]      - reuse a pre-generated id (single-bill path); generated if omitted
 * @param {{exec:Function, bulkInsert:Function}} [opts.db] - defaults to the ambient module-level exec/bulkInsert; pass {exec: tx.exec, bulkInsert: tx.bulkInsert} to run inside settleMultiBillPayment's transaction
 * @returns {{paymentId, newStatus, amountPaid}}
 */
async function applyBillSettlement(opts) {
  const {
    companyId, billId, newAmountPaid, newStatus, bankAmount,
    amountForeign = null, batchId, date, method, paymentReference = null,
    direction = 'out', // 'in' for money received back (credit-note refund)
  } = opts;
  const db = opts.db || { exec, bulkInsert };
  const paymentId = opts.paymentId || uuid();
  const now = new Date().toISOString();

  // The part of a year-end revaluation carried on what is settled now leaves
  // payables with it, in the same voucher. deferRelease: the caller hasn't
  // written the voucher yet and adds the lines itself.
  const bq = db.query || query;
  const [before] = await bq(`SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`, { companyId, billId });
  const wasOpen = before ? Number(before.amount) - Number(before.amount_paid) : 0;
  const share = newStatus === 'paid' || !(wasOpen > 0) ? 1 : Math.min(1, (newAmountPaid - Number(before.amount_paid)) / wasOpen);
  const release = before ? await revaluationReleaseLines({ companyId, bill: before, share, q: bq }) : [];
  if (release.length && !opts.deferRelease) await insertReleaseLines({ companyId, batchId, date, lines: release });

  await db.exec(
    `UPDATE bills SET amount_paid = @newAmountPaid, status = @newStatus WHERE company_id = @companyId AND bill_id = @billId`,
    { companyId, billId, newAmountPaid, newStatus }
  );
  await db.bulkInsert('payments', [{
    company_id: companyId, payment_id: paymentId, bill_id: billId,
    batch_id: batchId, amount: bankAmount, amount_foreign: amountForeign,
    date, method, reference: paymentReference, created_at: now, direction,
  }]);

  return { paymentId, newStatus, amountPaid: newAmountPaid, release };
}

// Lines of a revaluation are known by their description (fx.js writes it).
const REVALUATION = '%FX revaluation: %';

/**
 * What revaluations have added to payables for this bill and nothing has taken
 * back yet, times `share`: two lines moving it from the payables account back
 * to exchange differences. Empty when the bill was never revalued.
 * key 'invoice_id': the same for a customer invoice and receivables.
 */
async function revaluationReleaseLines({ companyId, bill, share, q = query, key = 'bill_id' }) {
  const account = key === 'invoice_id' ? bill.ar_account : bill.ap_account;
  const [r] = await q(
    `SELECT COALESCE(SUM(credit_home - debit_home), 0) AS carried FROM journal_entries
     WHERE company_id = @companyId AND ${key} = @billId AND account_code = @ap AND description LIKE @mark`,
    { companyId, billId: bill[key], ap: account, mark: REVALUATION });
  const amount = Math.round(Number(r.carried) * share * 100) / 100;
  if (Math.abs(amount) < 0.005) return [];
  const [role] = await q(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`, { companyId });
  let fxAccount = role && role.account_code;
  if (!fxAccount) {
    const [co] = await q(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
    fxAccount = (require('./jurisdiction-packs').fxRevaluationConfigFor(co && co.jurisdiction) || {}).gainLossAccount;
  }
  if (!fxAccount) throw fxAccountMissing();
  const up = Math.max(amount, 0), down = Math.max(-amount, 0);
  return [
    { account_code: account, debit: up, credit: down, [key]: bill[key], description: `FX revaluation: ${account} ${bill.currency}` },
    { account_code: fxAccount, debit: down, credit: up, [key]: bill[key], description: `FX revaluation taken back: ${bill.vendor_ref || bill.invoice_number || bill.partner_name || ''} ${bill.currency}` },
  ];
}

/** Add release lines to a voucher already in the ledger (or start one). */
async function insertReleaseLines({ companyId, batchId, date, lines, userEmail = null }) {
  const [home] = await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const [first] = await query(
    `SELECT source, reference, journal_id, voucher_text, created_by FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`, { companyId, batchId });
  const now = new Date().toISOString();
  await bulkInsert('journal_entries', lines.map((l) => ({
    company_id: companyId, entry_id: uuid(), batch_id: batchId, date, ...l,
    currency: home.currency, fx_rate: 1, debit_home: l.debit, credit_home: l.credit,
    vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0,
    reference: first ? first.reference : null, journal_id: first ? first.journal_id : null,
    source: first ? first.source : 'fx_revaluation', voucher_text: first ? first.voucher_text : null,
    cost_center: null, profit_center: null, reverses: null, reversed_by: null,
    created_by: first ? first.created_by : userEmail, created_at: now,
  })));
}

/** The same as a voucher of its own, today: for a cancelled bill. */
async function postRevaluationRelease({ companyId, userEmail, bill, share }) {
  const lines = await revaluationReleaseLines({ companyId, bill, share });
  if (lines.length) await insertReleaseLines({ companyId, batchId: uuid(), date: require('./dates').today(), lines, userEmail });
}

/**
 * cashShareLines — cash method (docs/cash-method-spec.md §4): the cost lines
 * a payment books for an unbooked bill. The bill's approved lines (stored in
 * bills.cash_lines, without the AP line) are booked in proportion to what is
 * paid. Each amount books round(total × paidAfter/amount) − round(total ×
 * paidBefore/amount), so the shares of all payments add up to the bill
 * exactly. Accounts, VAT codes and cost/profit centers are kept per line.
 *
 * @param bill       row with amount, cash_lines, currency
 * @param prevPaid   amount_paid before this payment (bill currency)
 * @param newPaid    amount_paid after it (bill currency)
 * @param rate       payment-date rate bill currency → home (1 at home)
 * @param bankHome   the payment in home currency; home amounts are adjusted
 *                   to it by the cent on the largest cost line
 * @param sign       1 for a bill (cost lines net to a debit), −1 for a
 *                   credit note (its stored lines are mirrored: they net to a
 *                   credit of the same size; cash-method spec §7)
 * @returns lines {account_code, debit, credit, debit_home, credit_home,
 *          vat_code, vat_amount(_home), net_amount(_home), wht_code,
 *          wht_amount(_home), cost_center, profit_center, description}
 */
function cashShareLines(bill, prevPaid, newPaid, rate, bankHome, sign = 1) {
  let stored = [];
  try { stored = JSON.parse(bill.cash_lines || '[]'); } catch (e) { stored = []; }
  const A = Number(bill.amount);
  if (!(A > 0)) return [];
  const r2 = (n) => Math.round(n * 100) / 100;
  const f0 = Math.min(1, Math.max(0, prevPaid / A));
  const f1 = Math.min(1, Math.max(0, newPaid / A));
  const part = (v) => r2(r2((Number(v) || 0) * f1) - r2((Number(v) || 0) * f0));
  const out = stored.filter((l) => !l.is_ap && !l.is_ar).map((l) => ({
    account_code: l.account_code,
    debit: part(l.debit), credit: part(l.credit),
    vat_code: l.vat_code || null, vat_amount: part(l.vat_amount), net_amount: part(l.net_amount),
    wht_code: l.wht_code || null, wht_amount: part(l.wht_amount),
    cost_center: l.cost_center || null, profit_center: l.profit_center || null,
    description: l.description,
  })).filter((l) => l.debit || l.credit || l.vat_amount || l.net_amount);
  if (!out.length) return out;
  // Balance in bill currency: cost lines (debit − credit) = sign × paid. The
  // cent goes on the largest non-VAT line on the document's own side.
  const net = (ls, d, c) => r2(ls.reduce((t, l) => t + (Number(l[d]) || 0) - (Number(l[c]) || 0), 0));
  const side = sign < 0 ? 'credit' : 'debit';
  const sideHome = side + '_home';
  const biggest = out.filter((l) => l[side] > 0 && !(l.vat_code && Number(l.vat_amount) !== 0)).sort((a, b) => b[side] - a[side])[0] || out[0];
  const diff = r2(sign * r2(newPaid - prevPaid) - net(out, 'debit', 'credit'));
  if (Math.abs(diff) >= 0.005) biggest[side] = r2(biggest[side] + (sign < 0 ? -diff : diff));
  for (const l of out) {
    l.debit_home = r2(l.debit * rate); l.credit_home = r2(l.credit * rate);
    l.vat_amount_home = r2(l.vat_amount * rate); l.net_amount_home = r2(l.net_amount * rate);
    l.wht_amount_home = r2(l.wht_amount * rate);
  }
  const diffHome = r2(sign * Number(bankHome) - net(out, 'debit_home', 'credit_home'));
  if (Math.abs(diffHome) >= 0.005) biggest[sideHome] = r2(biggest[sideHome] + (sign < 0 ? -diffHome : diffHome));
  return out;
}

/**
 * buildAllocationLines — shared per-bill FX line builder for the single-bill
 * (settleBillPayment) and multi-bill (settleMultiBillPayment) settlement
 * paths. Computes the AP debit line (at the bill's booking rate), the
 * optional FX gain/loss line, and the bank-currency share for this
 * allocation under the booking-rate method (IAS 21).
 *
 * @param {object} opts
 * @param {object} opts.bill           - bill row (needs ap_account, fx_rate, currency)
 * @param {number} opts.allocAmount    - amount in BILL currency
 * @param {number} opts.bankRate       - payment-date rate (bill ccy → home)
 * @param {string|null} opts.fxAccount - FX gain/loss account code (null = no FX line)
 * @param {string} opts.homeCurrency
 * @returns {{apLine, fxLine|null, bankShare, fxDiff, settledForeign, settledBooked}}
 */
function buildAllocationLines({ bill, allocAmount, bankRate, fxAccount, homeCurrency, bookingRateOverride }) {
  const settledForeign = Number(allocAmount);
  const isForeign = !!(bill.currency && bill.currency !== homeCurrency);
  const bookingRate = isForeign
    ? (bookingRateOverride != null ? Number(bookingRateOverride) : (Number(bill.fx_rate) || 1))
    : 1;
  // Whole öre for a foreign bill (home-amounts.js). The payment that closes it
  // takes what is left of the bill's own rounded amount.
  const cents = isForeign ? homeR2 : round4;
  const prev = Number(bill.amount_paid) || 0;
  const closes = isForeign && prev > 0 && Math.abs(prev + settledForeign - Number(bill.amount)) < 0.005;
  const settledBooked = closes ? cents(cents(Number(bill.amount) * bookingRate) - cents(prev * bookingRate)) : cents(settledForeign * bookingRate);
  const bankShare = cents(settledForeign * Number(bankRate));
  const fxDiff = round4(bankShare - settledBooked);

  const apLine = isForeign
    ? { account_code: bill.ap_account, debit: settledBooked, credit: 0 }
    : { account_code: bill.ap_account, debit: allocAmount, credit: 0 };

  let fxLine = null;
  if (fxAccount && Math.abs(fxDiff) > 0.005) {
    fxLine = {
      account_code: fxAccount,
      debit: fxDiff > 0 ? fxDiff : 0,
      credit: fxDiff < 0 ? Math.abs(fxDiff) : 0,
      description: 'FX ' + (fxDiff > 0 ? 'loss' : 'gain') + ': ' + bill.currency + ' payment',
    };
  }

  return { apLine, fxLine, bankShare, fxDiff, settledForeign, settledBooked };
}

/**
 * @param {object} opts
 * @param {string} opts.companyId
 * @param {string} [opts.userEmail]
 * @param {string} opts.billId
 * @param {string} opts.bankAccount        - bank/cash account code (credit leg for outflows)
 * @param {string} opts.homeCurrency
 * @param {number} opts.bankAmount         - amount in HOME currency that hit the bank
 * @param {string} opts.date               - payment date (YYYY-MM-DD)
 * @param {string|null} [opts.reference]   - pre-allocated journal reference (import batch allocation)
 * @param {string} [opts.description]
 * @param {number|null} [opts.settledForeign] - amount in BILL currency (foreign bills; null = home bill)
 * @param {number|null} [opts.billPayRate] - booking-rate override (mirrors import's entry.billPayRate)
 * @param {string} opts.method             - 'bank_match' | 'manual'
 * @param {string} opts.source             - journal source tag: 'bank_import' | 'manual_payment'
 * @param {string|null} [opts.journalId]   - BANK journal id (used to allocate a reference when reference is null)
 * @param {string|null} [opts.paymentReference] - user-supplied payment reference (payments.reference)
 * @param {string} [opts.currency]         - journal currency for the plain 2-line path (mirrors import's entry.currency; default home)
 * @param {number} [opts.fxRate]           - journal fx_rate for the plain 2-line path (mirrors import's entry.fxRate; default 1.0)
 * @returns {Promise<{batchId, paymentId, newStatus, fxDiff?, settledForeign?, settledBooked?, warning?}>}
 */
async function settleBillPayment(opts) {
  const {
    ctx, companyId, userEmail, billId, bankAccount, homeCurrency,
    date, description = '', method, source, journalId = null,
    paymentReference = null,
  } = opts;
  const bankAmount = Math.abs(Number(opts.bankAmount));
  const batchId = uuid();
  const paymentId = uuid();
  const now = new Date().toISOString();

  const billRows = await query(
    `SELECT amount, amount_home, amount_paid, currency, fx_rate, ap_account, booked_at, cash_lines FROM bills
     WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId }
  );
  const bill = billRows[0];
  if (!bill) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });

  // Journal reference: use the pre-allocated one, else allocate from the BANK journal
  // Journal reference: the pre-allocated one, else the next BANK number —
  // allocated only once the payment is sure to post (allocRef() right before
  // each insert), so a refused payment doesn't leave a gap in the numbers.
  let reference = opts.reference || null;
  const allocRef = async () => {
    if (!reference && journalId) {
      reference = await getNextReference(companyId, journalId, parseInt(String(date).substring(0, 4), 10));
    }
  };

  // FX gain/loss account (default_role on accounts, mirrors bank.js)
  const fxRows = await query(
    `SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`,
    { companyId }
  );
  const fxAccount = fxRows[0]?.account_code || null;

  const mkRow = (line) => ({
    company_id: companyId,
    entry_id: uuid(),
    batch_id: batchId,
    date,
    account_code: line.account_code,
    debit: line.debit || 0,
    credit: line.credit || 0,
    currency: line.currency,
    fx_rate: line.fx_rate,
    debit_home: line.debit_home,
    credit_home: line.credit_home,
    vat_code: null,
    vat_amount: 0,
    vat_amount_home: 0,
    net_amount: 0,
    net_amount_home: 0,
    description: line.description || description,
    reference,
    source,
    cost_center: null,
    profit_center: null,
    reverses: null,
    reversed_by: null,
    bill_id: billId,
    journal_id: journalId || null,
    created_by: userEmail,
    created_at: now,
  });

  const result = { batchId, paymentId };
  const isForeign = bill.currency && bill.currency !== homeCurrency && opts.settledForeign != null;

  // Cash method, unbooked bill: book this payment's share of the bill's cost
  // (expense, VAT, WHT) against the bank, at the payment-date rate. No AP
  // line and no FX gain/loss (cash-method spec §4).
  if (!bill.booked_at && bill.cash_lines) {
    const settled = isForeign ? Number(opts.settledForeign) : bankAmount;
    const rate = isForeign && settled > 0 ? bankAmount / settled : 1;
    const prev = Number(bill.amount_paid) || 0;
    const share = cashShareLines(bill, prev, prev + settled, rate, bankAmount);
    const rows = share.map((l) => ({
      ...mkRow({ account_code: l.account_code, debit: l.debit, credit: l.credit, currency: bill.currency || homeCurrency,
        fx_rate: rate, debit_home: l.debit_home, credit_home: l.credit_home }),
      vat_code: l.vat_code, vat_amount: l.vat_amount, vat_amount_home: l.vat_amount_home,
      net_amount: l.net_amount, net_amount_home: l.net_amount_home,
      cost_center: l.cost_center, profit_center: l.profit_center, description: l.description || description,
    }));
    rows.push(mkRow({ account_code: bankAccount, debit: 0, credit: isForeign ? settled : bankAmount, currency: bill.currency || homeCurrency,
      fx_rate: rate, debit_home: 0, credit_home: bankAmount, description }));
    await allocRef();
    await bulkInsert('journal_entries', rows.map((r) => ({ ...r, reference })));
    const newAmountPaid = Math.round((prev + settled) * 10000) / 10000;
    const newStatus = newAmountPaid >= Number(bill.amount) - 0.005 ? 'paid' : 'posted';
    await applyBillSettlement({
      companyId, billId, newAmountPaid, newStatus, bankAmount,
      amountForeign: isForeign ? settled : null, batchId, date, method, paymentReference, paymentId,
    });
    result.newStatus = newStatus;
    result.cashMethod = true;
    await emitEvent(ctx, 'payment.recorded', 'payment', paymentId, {
      billId, amount: settled, currency: bill.currency, method, date, status: newStatus,
    });
    return result;
  }

  if (isForeign) {
    // Booking-rate method (IAS 21): AP cleared at the bill's booked rate;
    // FX gain/loss absorbs the remainder. amount_paid tracked in foreign currency.
    const settledForeign = Number(opts.settledForeign);
    const bankRate = settledForeign > 0 ? (bankAmount / settledForeign) : 1;
    const alloc = buildAllocationLines({
      bill, allocAmount: settledForeign, bankRate, fxAccount, homeCurrency,
      bookingRateOverride: opts.billPayRate,
    });
    const { settledBooked, fxDiff } = alloc;

    if (alloc.fxLine) {
      // 3-line FX journal — all home currency (mirrors import's replacement journal)
      const fxLines = [
        { ...alloc.apLine, description },
        alloc.fxLine,
        { account_code: bankAccount, debit: 0, credit: bankAmount, description },
      ];
      await allocRef();
      await bulkInsert('journal_entries', fxLines.map((l) => mkRow({
        ...l, currency: homeCurrency, fx_rate: 1.0, debit_home: l.debit, credit_home: l.credit,
      })));
    } else {
      if (!fxAccount && Math.abs(fxDiff) > 0.005) {
        throw fxAccountMissing();
      }
      // Negligible diff: plain 2-line at the bank amount.
      await allocRef();
      await bulkInsert('journal_entries', [
        mkRow({ account_code: bill.ap_account, debit: bankAmount, credit: 0, currency: opts.currency || homeCurrency, fx_rate: opts.fxRate || 1.0, debit_home: bankAmount * (opts.fxRate || 1.0), credit_home: 0, description }),
        mkRow({ account_code: bankAccount, debit: 0, credit: bankAmount, currency: opts.currency || homeCurrency, fx_rate: opts.fxRate || 1.0, debit_home: 0, credit_home: bankAmount * (opts.fxRate || 1.0), description }),
      ]);
    }

    const newAmountPaid = Number(bill.amount_paid) + settledForeign;
    // 'partial' is no longer a stored status (2026-09-15) — a partly-settled
    // bill stays 'posted'; amount_paid carries the outstanding amount.
    const newStatus = newAmountPaid >= Number(bill.amount) - 0.005 ? 'paid' : 'posted';
    await applyBillSettlement({
      companyId, billId, newAmountPaid, newStatus, bankAmount,
      amountForeign: settledForeign, batchId, date, method, paymentReference, paymentId,
    });

    result.newStatus = newStatus;
    result.fxDiff = fxDiff;
    result.settledForeign = settledForeign;
    result.settledBooked = settledBooked;
    // A2 (§3.2): emit payment.recorded. Covers the foreign-currency
    // settlement path (manual pay-on-bill + bank import approve share this
    // core — P1-9 dual path, do not diverge).
    await emitEvent(ctx, 'payment.recorded', 'payment', paymentId, {
      billId, amount: settledForeign, currency: bill.currency,
      method, date, status: newStatus, fxRate: opts.billPayRate ? Number(opts.billPayRate) : (Number(bill.fx_rate) || 1),
    });
    return result;
  }

  // Home-currency bill — plain 2-line settlement
  await allocRef();
  await bulkInsert('journal_entries', [
    mkRow({ account_code: bill.ap_account, debit: bankAmount, credit: 0, currency: opts.currency || homeCurrency, fx_rate: opts.fxRate || 1.0, debit_home: bankAmount * (opts.fxRate || 1.0), credit_home: 0, description }),
    mkRow({ account_code: bankAccount, debit: 0, credit: bankAmount, currency: opts.currency || homeCurrency, fx_rate: opts.fxRate || 1.0, debit_home: 0, credit_home: bankAmount * (opts.fxRate || 1.0), description }),
  ]);

  const newAmountPaid = Number(bill.amount_paid) + bankAmount;
  // 'partial' is no longer a stored status (2026-09-15) — a partly-settled
  // bill stays 'posted'; amount_paid carries the outstanding amount.
  const newStatus = newAmountPaid >= Number(bill.amount_home) - 0.005 ? 'paid' : 'posted';
  await applyBillSettlement({
    companyId, billId, newAmountPaid, newStatus, bankAmount,
    amountForeign: null, batchId, date, method, paymentReference, paymentId,
  });

  result.newStatus = newStatus;
  // A2 (§3.2): emit payment.recorded. Home-currency settlement path
  // (manual pay-on-bill + bank import approve share this core).
  await emitEvent(ctx, 'payment.recorded', 'payment', paymentId, {
    billId, amount: bankAmount, currency: bill.currency,
    method, date, status: newStatus,
  });
  return result;
}

/**
 * settleMultiBillPayment — settle one bank payment across N bills from the
 * same vendor in the same currency, atomically (issue #131). Runs inside a
 * withTransaction wrapper so a validation failure on any bill rolls back all
 * bill updates, journal entries, and payments rows.
 *
 * Same-currency + same-vendor only (Phase 1, server-validated). Each bill's
 * FX gain/loss is computed independently via buildAllocationLines (each bill
 * has its own booking rate from bill.fx_rate). One journal batch, N
 * payments rows sharing a batch_id, one CR Bank line for the total.
 *
 * Events (payment.recorded) are emitted AFTER the transaction commits —
 * emitEvent uses the ambient shared connection and must not run inside the
 * dedicated transaction connection (DuckDB single-writer would deadlock).
 */
async function settleMultiBillPayment(opts) {
  const {
    ctx, companyId, userEmail, date, bankAccount, homeCurrency,
    reference, allocations, fxRate, paymentReference, journalId,
  } = opts;

  if (!Array.isArray(allocations) || allocations.length === 0) {
    throw Object.assign(new Error('allocations must be a non-empty array'), { code: 'VALIDATION' });
  }
  for (const a of allocations) {
    if (!a.billId || !(Number(a.amount) > 0)) {
      throw Object.assign(new Error('each allocation needs billId and amount > 0'), { code: 'VALIDATION' });
    }
  }

  const batchId = uuid();
  const now = new Date().toISOString();
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const payDate = String(date).substring(0, 10);

  // The journal reference is allocated INSIDE the transaction, on its own
  // connection, once every check has passed: a refused payment rolls the
  // sequence back with everything else, so it leaves no gap in the numbers
  // (bank review, 2026-12-07). getNextReference itself can't be used here —
  // it runs on the shared connection and would deadlock against the
  // transaction's (DuckDB single-writer).
  let ref = reference || null;

  // Resolve the payment-date FX rate OUTSIDE the transaction (getRate uses the
  // ambient connection). Load the first bill's currency to know if this is foreign.
  const firstBillRows = await query(
    `SELECT currency FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId: allocations[0].billId }
  );
  const billCurrency = (firstBillRows[0] && firstBillRows[0].currency) || homeCurrency;
  const isForeign = billCurrency !== homeCurrency;
  let bankRate = 1;
  if (isForeign) {
    bankRate = fxRate != null ? Number(fxRate) : await getRate(billCurrency, homeCurrency, payDate);
    if (bankRate == null) {
      throw Object.assign(te('No FX rate for {billCurrency} on {payDate} — add it on the Exchange Rates page', { billCurrency, payDate }), { code: 'VALIDATION' });
    }
  }

  // Lazy require to avoid circular dependency (bills.js → settlement.js → bills.js).
  const { validateBillForPayment } = require('./bills');

  // ── Transaction: all writes + atomicity-critical reads ──
  const txResult = await withTransaction(async (tx) => {
    ref = reference || null;   // a second attempt must not keep the undone one's number
    // Load FX gain/loss account (scoped read)
    const fxRows = await tx.query(
      `SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`,
      { companyId }
    );
    const fxAccount = (fxRows[0] && fxRows[0].account_code) || null;

    // Bank account validity (scoped read, done once)
    const acct = await tx.query(
      `SELECT account_code, cf_category FROM accounts WHERE company_id = @companyId AND account_code = @bankAccount AND is_active = true LIMIT 1`,
      { companyId, bankAccount }
    );
    if (!acct.length) throw Object.assign(te('Unknown or inactive account: {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
    if (acct[0].cf_category !== 'Cash') {
      throw Object.assign(te('Not a cash/bank account (cf_category must be \'Cash\'): {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
    }

    // Period lock (scoped read, done once)
    const periods = await tx.query(
      `SELECT period_name, start_date, end_date, locked
       FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
             FROM periods WHERE company_id = @companyId) WHERE rn = 1`,
      { companyId }
    );
    const payDateObj = new Date(payDate);
    const covering = periods.filter((p) => new Date(p.start_date) <= payDateObj && new Date(p.end_date) >= payDateObj);
    if (covering.length === 0) {
      throw Object.assign(te('Payment date {date} does not fall within any defined accounting period', { date }), { code: 'VALIDATION' });
    }
    const lockedPeriods = covering.filter((p) => p.locked);
    if (lockedPeriods.length > 0) {
      throw Object.assign(te('Payment date {date} falls into a locked accounting period ({value})', { date, value: lockedPeriods.map((p) => p.period_name).join(', ') }), { code: 'PERIOD_LOCKED' });
    }

    // Per-allocation validation (scoped query — atomicity-critical)
    const validated = [];
    for (const alloc of allocations) {
      const v = await validateBillForPayment(companyId, alloc.billId, alloc.amount, tx.query, homeCurrency);
      validated.push({ bill: v.bill, outstanding: v.outstanding, alloc });
    }

    // All bills same currency
    const currencies = new Set(validated.map((v) => v.bill.currency));
    if (currencies.size > 1) {
      throw Object.assign(new Error('All bills in a multi-bill payment must be the same currency'), { code: 'VALIDATION' });
    }
    // All bills same vendor (case-insensitive)
    const partners = new Set(validated.map((v) => (v.bill.partner_name || '').toLowerCase()));
    if (partners.size > 1) {
      throw Object.assign(new Error('All bills in a multi-bill payment must be from the same vendor'), { code: 'VALIDATION' });
    }

    // ── Build journal lines ──
    const mkRow = (line) => ({
      company_id: companyId,
      entry_id: uuid(),
      batch_id: batchId,
      date: payDate,
      account_code: line.account_code,
      debit: line.debit || 0,
      credit: line.credit || 0,
      currency: line.currency,
      fx_rate: line.fx_rate,
      debit_home: line.debit_home,
      credit_home: line.credit_home,
      vat_code: null,
      vat_amount: 0,
      vat_amount_home: 0,
      net_amount: 0,
      net_amount_home: 0,
      description: line.description || `Multi-bill payment: ${validated[0].bill.partner_name || ''}`,
      reference: ref,
      source: 'manual_payment',
      cost_center: null,
      profit_center: null,
      reverses: null,
      reversed_by: null,
      bill_id: line.bill_id || null,
      journal_id: journalId || null,
      created_by: userEmail,
      created_at: now,
    });

    const journalLines = [];
    const results = [];
    const paymentIds = [];
    let totalBankShare = 0;

    for (const { bill, alloc } of validated) {
      // Cash method, unbooked bill: book its share of the cost instead of an
      // AP debit (cash-method spec §4).
      if (!bill.booked_at && bill.cash_lines) {
        const prevPaid = Number(bill.amount_paid) || 0;
        const amt = round4(Number(alloc.amount));
        const bankShare = round4(amt * bankRate);
        totalBankShare = round4(totalBankShare + bankShare);
        for (const l of cashShareLines(bill, prevPaid, prevPaid + amt, bankRate, bankShare)) {
          journalLines.push({
            ...mkRow({ account_code: l.account_code, debit: l.debit, credit: l.credit, currency: bill.currency,
              fx_rate: bankRate, debit_home: l.debit_home, credit_home: l.credit_home, bill_id: bill.bill_id, description: l.description }),
            vat_code: l.vat_code, vat_amount: l.vat_amount, vat_amount_home: l.vat_amount_home,
            net_amount: l.net_amount, net_amount_home: l.net_amount_home,
            cost_center: l.cost_center, profit_center: l.profit_center,
          });
        }
        const newAmountPaidC = round4(prevPaid + amt);
        const newStatusC = newAmountPaidC >= Number(bill.amount) - 0.005 ? 'paid' : 'posted';
        const settledC = await applyBillSettlement({
          companyId, billId: bill.bill_id, newAmountPaid: newAmountPaidC, newStatus: newStatusC,
          bankAmount: bankShare, amountForeign: isForeign ? amt : null,
          batchId, date: payDate, method: 'manual', paymentReference,
          db: { exec: tx.exec, bulkInsert: tx.bulkInsert, query: tx.query }, deferRelease: true,
        });
        paymentIds.push(settledC.paymentId);
        results.push({ billId: bill.bill_id, newStatus: newStatusC, amountPaid: newAmountPaidC, outstanding: round4(Number(bill.amount) - newAmountPaidC) });
        continue;
      }
      const allocResult = buildAllocationLines({
        bill, allocAmount: alloc.amount, bankRate, fxAccount, homeCurrency,
      });
      if (!allocResult.fxLine && Math.abs(allocResult.fxDiff) > 0.005) {
        throw fxAccountMissing();
      }
      totalBankShare = round4(totalBankShare + allocResult.bankShare);

      // AP debit line (tagged with bill_id)
      journalLines.push(mkRow({
        ...allocResult.apLine,
        bill_id: bill.bill_id,
        currency: isForeign ? homeCurrency : bill.currency,
        fx_rate: 1.0,
        debit_home: allocResult.apLine.debit,
        credit_home: allocResult.apLine.credit,
      }));

      // FX gain/loss line (tagged with bill_id)
      if (allocResult.fxLine) {
        journalLines.push(mkRow({
          ...allocResult.fxLine,
          bill_id: bill.bill_id,
          currency: homeCurrency,
          fx_rate: 1.0,
          debit_home: allocResult.fxLine.debit,
          credit_home: allocResult.fxLine.credit,
        }));
      }

      // Update bill amount_paid + status, insert payments (scoped to
      // the transaction's own connection via tx.exec/tx.bulkInsert).
      const newAmountPaid = round4(Number(bill.amount_paid) + allocResult.settledForeign);
      // 'partial' is no longer a stored status (2026-09-15) — a partly-settled
      // bill stays 'posted'; amount_paid carries the outstanding amount.
      const newStatus = newAmountPaid >= Number(bill.amount) - 0.005 ? 'paid' : 'posted';
      const settled = await applyBillSettlement({
        companyId, billId: bill.bill_id, newAmountPaid, newStatus,
        bankAmount: allocResult.bankShare, amountForeign: isForeign ? allocResult.settledForeign : null,
        batchId, date: payDate, method: 'manual', paymentReference,
        db: { exec: tx.exec, bulkInsert: tx.bulkInsert, query: tx.query }, deferRelease: true,
      });
      paymentIds.push(settled.paymentId);
      for (const l of settled.release) {
        journalLines.push(mkRow({ ...l, currency: homeCurrency, fx_rate: 1.0, debit_home: l.debit, credit_home: l.credit }));
      }

      results.push({
        billId: bill.bill_id,
        newStatus,
        amountPaid: newAmountPaid,
        outstanding: round4(Number(bill.amount) - newAmountPaid),
      });
    }

    // One CR Bank line for the total (bill_id = null)
    journalLines.push(mkRow({
      account_code: bankAccount,
      debit: 0,
      credit: totalBankShare,
      bill_id: null,
      currency: isForeign ? homeCurrency : billCurrency,
      fx_rate: 1.0,
      debit_home: 0,
      credit_home: totalBankShare,
    }));

    if (!ref && journalId) {
      const yr = parseInt(payDate.substring(0, 4), 10);
      const seq = { companyId, journalId, year: yr };
      await tx.exec(`INSERT INTO journal_sequences (company_id, journal_id, year, last_seq) VALUES (@companyId, @journalId, @year, 0) ON CONFLICT DO NOTHING`, seq);
      await tx.exec(`UPDATE journal_sequences SET last_seq = last_seq + 1 WHERE company_id = @companyId AND journal_id = @journalId AND year = @year`, seq);
      const r = await tx.query(`SELECT last_seq FROM journal_sequences WHERE company_id = @companyId AND journal_id = @journalId AND year = @year`, seq);
      ref = String(r[0].last_seq).padStart(5, '0');
    }
    for (const l of journalLines) l.reference = ref;

    // Insert journal entries (payments rows were already inserted
    // per-bill above, via applyBillSettlement).
    await tx.bulkInsert('journal_entries', journalLines);

    return { results, paymentIds, validatedBills: validated.map((v) => v.bill) };
  });

  // ── Emit events AFTER the transaction commits ──
  // emitEvent writes via the ambient shared connection — must not run inside
  // the dedicated transaction connection (DuckDB single-writer would deadlock).
  const { results, paymentIds, validatedBills } = txResult;
  for (let i = 0; i < results.length; i++) {
    await emitEvent(ctx, 'payment.recorded', 'payment', paymentIds[i], {
      billId: results[i].billId,
      amount: Number(allocations[i].amount),
      currency: validatedBills[i].currency,
      method: 'manual',
      date: payDate,
      status: results[i].newStatus,
    });
  }

  return { batchId, paymentIds, results };
}

module.exports = { postRevaluationRelease, revaluationReleaseLines, settleBillPayment, settleMultiBillPayment, buildAllocationLines, applyBillSettlement, cashShareLines };
