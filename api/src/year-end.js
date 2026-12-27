'use strict';
/**
 * freeBooks — the year-end steps of the Close Checklist that need figures:
 * currency revaluation, tax on the year's result, and moving last year's result
 * out of the "result for the year" account. What a country does comes from its
 * pack (`fxRevaluation`, `closing.incomeTax`, `closing.resultTransfer`); a step
 * the pack doesn't declare is not shown.
 *
 *   period.book_tax     { periodId, amount } — amount is the tax for the whole
 *                       year, approved by the user; the difference to what is
 *                       booked already is posted on the year's last day.
 *   period.move_result  { periodId } — the opening balance of the result
 *                       account goes to retained earnings on the first day.
 */
const { te } = require('./i18n');
const { query } = require('./db');
const { closingConfigFor, fxRevaluationConfigFor } = require('./jurisdiction-packs');
const { addDays } = require('./due-dates');

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const day = (v) => String(v || '').slice(0, 10);
const spanDays = (p) => (new Date(day(p.end_date)) - new Date(day(p.start_date))) / 86400000;

async function loadPeriods(companyId) {
  return (await query(
    `SELECT period_name, start_date, end_date, locked, tax_attrs FROM (
       SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
       FROM periods WHERE company_id = @companyId
     ) WHERE rn = 1 ORDER BY start_date`, { companyId }))
    .map((p) => ({ ...p, start_date: day(p.start_date), end_date: day(p.end_date) }));
}

/** A fiscal year, not a month or a quarter. A company's first year can be
 *  short: the first period, named by its year, that ends with the fiscal year. */
function isFiscalYear(period, periods, fyEnd) {
  if (spanDays(period) >= 300) return true;
  const i = periods.findIndex((p) => p.period_name === period.period_name);
  if (i !== 0 || day(fyEnd).slice(5) !== period.end_date.slice(5)) return false;
  if (/\d/.test(String(period.period_name).replace(/\d{4}/, ''))) return false;
  return !periods[1] || spanDays(periods[1]) >= 300;
}

/** The period to suggest after the last one. Also runs in the browser
 *  (pages/periods-grid.js embeds its source): plain old JavaScript only. */
function nextPeriodAfter(periods) {
  var last = null;
  periods.forEach(function (p) { if (p.end_date && (!last || p.end_date > last.end_date)) last = p; });
  if (!last) return null;
  var s = last.start_date.split('-').map(Number), e = last.end_date.split('-').map(Number);
  var months = (e[0] - s[0]) * 12 + e[1] - s[1] + 1;
  var name = String(last.period_name || '');
  var yearly = months > 3 || !/[0-9]/.test(name.replace(/[0-9]{4}/, ''));
  var iso = function (y, m, d) { return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10); };
  var start = iso(e[0], e[1] - 1, e[2] + 1), n = start.split('-').map(Number);
  var next = yearly ? name.replace(/[0-9]{4}/g, function (y) { return String(Number(y) + 1); }) : '';
  if (periods.some(function (p) { return p.period_name === next; })) next = '';
  return { period_name: next, start_date: start, end_date: iso(n[0], n[1] - 1 + (yearly ? 12 : months), n[2] - 1) };
}

// ── Currency revaluation ─────────────────────────────────────────────────────
/** null when the year has nothing in foreign currency to revalue. */
async function revaluationState(companyId, jurisdiction, e) {
  if (!fxRevaluationConfigFor(jurisdiction)) return null;
  const { handleFx } = require('./fx');
  const { adjustments } = await handleFx({ companyId, body: { revalDate: e } }, 'fx.revaluation_preview');
  const done = await query(
    `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND date = CAST(@e AS DATE) AND source = 'fx_revaluation'`, { companyId, e });
  if (!adjustments.length && !Number(done[0].n)) return null;
  const ready = adjustments.filter((a) => !a.error);
  return { pending: adjustments.length, noRate: [...new Set(adjustments.filter((a) => a.error).map((a) => a.currency))],
    ready: ready.length, total: r2(ready.reduce((t, a) => t + a.fxGainLoss, 0)) };
}

/** Rounded down, income to roundIncomeTo (10), tax to roundTaxTo (1). A rate is
 *  one percent, or bands: [{ upTo, percent }, …, { percent }]. */
function taxOn(base, rate, cfg) {
  const down = (n, step) => Number((Math.floor(Number((n / step).toFixed(4))) * step).toFixed(2));
  const income = down(base, cfg.roundIncomeTo || 10);
  let from = 0, tax = 0;
  for (const b of rate.bands || [rate]) {
    tax += Math.max(0, Math.min(income, b.upTo || Infinity) - from) * b.percent / 100;
    from = b.upTo || Infinity;
  }
  return down(tax, cfg.roundTaxTo || 1);
}

/** The year's tax as booked, and the result before it. */
async function resultBeforeTax(companyId, jurisdiction, period) {
  const cfg = (closingConfigFor(jurisdiction) || {}).incomeTax || {};
  const s = period.start_date, e = period.end_date;
  const row = (await query(
    `SELECT COALESCE(SUM(je.debit_home - je.credit_home) FILTER (WHERE je.account_code = @tax), 0) AS booked,
            COALESCE(SUM(je.credit_home - je.debit_home) FILTER (WHERE je.account_code <> @tax), 0) AS before_tax
     FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
     WHERE je.company_id = @companyId AND je.date BETWEEN @s AND @e AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales')`,
    { companyId, s, e, tax: cfg.expenseAccount || '' }))[0];
  return { booked: Number(row.booked), before_tax: Number(row.before_tax) };
}

/** The unused loss from before a fiscal year: { amount, entered, auto }.
 *  auto = { period, loss, result, amount }: the older loss of the year before,
 *  less its taxable profit or plus its deficit. It needs one year where the loss
 *  was entered (0 counts); from there every year follows. What is entered for a
 *  year wins: the tax authority may have decided otherwise. */
async function earlierLoss(companyId, jurisdiction, period, attrs, periods, fyEnd) {
  if (!periods) {
    periods = await loadPeriods(companyId);
    fyEnd = ((await query(`SELECT fy_end FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId }))[0] || {}).fy_end;
  }
  if (!attrs) { try { attrs = JSON.parse(period.tax_attrs || '{}') || {}; } catch (e) { attrs = {}; } }
  const own = attrs.loss_cf == null || attrs.loss_cf === '' ? null : Math.max(0, Number(attrs.loss_cf) || 0);
  const before = periods.find((p) => addDays(p.end_date, 1) === period.start_date && isFiscalYear(p, periods, fyEnd));
  let auto = null;
  if (before) {
    const loss = (await earlierLoss(companyId, jurisdiction, before, null, periods, fyEnd)).amount;
    if (loss != null) {
      const ret = await require('./filings').taxableResult(companyId, jurisdiction, before, loss);
      const left = ret ? ret.finalResult : (await resultBeforeTax(companyId, jurisdiction, before)).before_tax - loss;
      auto = { period: before.period_name, loss, result: Math.round(left + loss), amount: Math.max(0, Math.round(-left)) };
    }
  }
  return { amount: own != null ? own : auto && auto.amount, entered: own != null, auto };
}

// ── Tax on the year's result ─────────────────────────────────────────────────
/** null when the pack has no income tax. `suggested` is null without a rate. */
async function taxState(companyId, jurisdiction, period, attrs) {
  const cfg = (closingConfigFor(jurisdiction) || {}).incomeTax;
  if (!cfg) return null;
  const s = period.start_date, row = await resultBeforeTax(companyId, jurisdiction, period);
  const booked = r2(row.booked);
  let taxable = r2(row.before_tax), adjusted = false;
  // What the tax return makes of the result (costs that can't be deducted, and so on).
  const ret = await require('./filings').taxableResult(companyId, jurisdiction, period);
  if (ret) { taxable = ret.taxResult; adjusted = Math.abs(taxable - row.before_tax) >= 1; }
  const loss = (await earlierLoss(companyId, jurisdiction, period, attrs)).amount;
  const base = Math.max(0, taxable - (loss || 0));
  const rate = (cfg.rates || []).filter((r) => r.from <= s).sort((a, b) => b.from.localeCompare(a.from))[0];
  const suggested = rate ? taxOn(base, rate, cfg) : null;
  // With bands: the average rate, for the calculation shown.
  const percent = !rate ? null : rate.bands ? (base ? r2(suggested / base * 100) : 0) : rate.percent;
  return { booked, beforeTax: r2(row.before_tax), taxable, adjusted, loss, base, percent, banded: !!(rate && rate.bands), note: cfg.note, suggested, cfg };
}

// ── VAT at the year end ──────────────────────────────────────────────────────
/**
 * What is on the VAT accounts on the year's last day, to be moved to one
 * account: the receivable one when VAT comes back, else the one for VAT to pay
 * (pack `closing.vatSettlement`). null when the pack has none.
 *   total  this year's VAT as it will stand: + to get back, − to pay
 *   lines  [{ account_code, amount (+ debit) }], empty when nothing is left
 * Run again after a correction it moves the difference, and what it moved
 * before too when a refund has become a debt, so only one account has it.
 */
async function vatState(companyId, jurisdiction, period) {
  const cfg = (closingConfigFor(jurisdiction) || {}).vatSettlement;
  if (!cfg) return null;
  const params = { companyId, e: period.end_date, from: cfg.range[0], to: cfg.range[1], len: cfg.range[0].length, back: cfg.receivableAccount, pay: cfg.payableAccount };
  const isVat = `LENGTH(je.account_code) = @len AND je.account_code BETWEEN @from AND @to`;
  // Settled in the next year, when the return was filed: already done.
  const [later] = await query(
    `SELECT 1 AS x FROM journal_entries je WHERE je.company_id = @companyId AND je.date > CAST(@e AS DATE) AND ${isVat} AND je.reversed_by IS NULL AND je.reverses IS NULL
       AND EXISTS (SELECT 1 FROM journal_entries o WHERE o.company_id = je.company_id AND o.batch_id = je.batch_id AND o.account_code IN (@back, @pay)) LIMIT 1`, params);
  if (later) return { cfg, later: true, total: 0, lines: [] };
  const left = (await query(
    `SELECT je.account_code, SUM(je.debit_home - je.credit_home) AS amount FROM journal_entries je
     WHERE je.company_id = @companyId AND je.date <= CAST(@e AS DATE) AND ${isVat} GROUP BY 1 ORDER BY 1`, params))
    .map((r) => ({ account_code: r.account_code, amount: r2(-r.amount) })).filter((r) => r.amount);
  const [was] = await query(
    `SELECT COALESCE(SUM(debit_home - credit_home) FILTER (WHERE account_code = @back), 0) AS back, COALESCE(SUM(debit_home - credit_home) FILTER (WHERE account_code = @pay), 0) AS pay
     FROM journal_entries WHERE company_id = @companyId AND source = 'period_vat' AND reversed_by IS NULL AND date BETWEEN CAST(@s AS DATE) AND CAST(@e AS DATE)`, { ...params, s: period.start_date });
  const back = r2(was.back), pay = r2(was.pay), total = r2(back + pay - left.reduce((x, l) => x + l.amount, 0));
  const lines = !left.length ? [] : [...left, { account_code: cfg.receivableAccount, amount: r2(Math.max(total, 0) - back) }, { account_code: cfg.payableAccount, amount: r2(Math.min(total, 0) - pay) }].filter((l) => l.amount);
  return { cfg, total, lines };
}

async function moveVat(ctx) {
  const { period, jurisdiction } = await yearFor(ctx);
  const st = await vatState(ctx.companyId, jurisdiction, period);
  if (!st) throw Object.assign(new Error('This country has no VAT settlement set up in freeBooks.'), { code: 'VALIDATION' });
  if (!st.lines.length) return { posted: false, vouchers: [] };
  const have = new Set((await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND is_active IS DISTINCT FROM false`, { companyId: ctx.companyId })).map((a) => a.account_code));
  const gone = st.lines.find((l) => !have.has(l.account_code));
  if (gone) throw Object.assign(te('Account {account} is missing or inactive. Add it under Accounting → Chart of Accounts first.', { account: gone.account_code }), { code: 'VALIDATION' });
  const date = period.end_date, description = `VAT ${period.period_name}`;
  if (ctx.body.dryRun) return { dryRun: true, amount: st.total, vouchers: await require('./voucher-preview').previewVouchers(ctx.companyId, st.lines.map((l) => ({ date, description, account_code: l.account_code, debit_home: Math.max(l.amount, 0), credit_home: Math.max(-l.amount, 0) }))) };
  const r = await require('./journal').handleJournal({ ...ctx, body: { source: 'period_vat', description,
    lines: st.lines.map((l) => ({ date, account_code: l.account_code, debit: Math.max(l.amount, 0), credit: Math.max(-l.amount, 0), description })) } }, 'journal.post');
  return { posted: true, amount: st.total, batchId: r.batchId, reference: r.reference };
}

// ── Last year's result ───────────────────────────────────────────────────────
/** What the result account carried into the period, less what has been moved.
 *  Closing entries (and anything touching the P&L) belong to this year. */
async function resultState(companyId, jurisdiction, period) {
  const closing = closingConfigFor(jurisdiction) || {};
  const to = closing.resultTransfer && closing.resultTransfer.toAccount;
  if (!to) return null;
  const row = (await query(
    `WITH own AS (
       SELECT DISTINCT je.batch_id FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
       WHERE je.company_id = @companyId AND je.date BETWEEN @s AND @e AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales', 'Closing'))
     SELECT COALESCE(SUM(credit_home - debit_home) FILTER (WHERE date < CAST(@s AS DATE)), 0) AS opening,
            COALESCE(SUM(credit_home - debit_home) FILTER (WHERE date >= CAST(@s AS DATE) AND batch_id NOT IN (SELECT batch_id FROM own)), 0) AS moved
     FROM journal_entries WHERE company_id = @companyId AND account_code = @acct AND date <= CAST(@e AS DATE)`,
    { companyId, s: period.start_date, e: period.end_date, acct: closing.retainedEarningsAccount }))[0];
  const opening = r2(row.opening), left = r2(Number(row.opening) + Number(row.moved));
  if (!opening && !left) return null;
  return { left, from: closing.retainedEarningsAccount, to };
}

// ── Actions ──────────────────────────────────────────────────────────────────
async function yearFor(ctx) {
  const { companyId, body } = ctx;
  if (!body.periodId) throw Object.assign(new Error('periodId required'), { code: 'INVALID_INPUT' });
  const co = (await query(`SELECT jurisdiction, fy_end FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId }))[0];
  if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const periods = await loadPeriods(companyId);
  const period = periods.find((p) => p.period_name === body.periodId);
  if (!period) throw Object.assign(te('Period \'{periodId}\' not found', { periodId: body.periodId }), { code: 'NOT_FOUND' });
  if (!isFiscalYear(period, periods, co.fy_end)) throw Object.assign(te('{period} is not a fiscal year.', { period: body.periodId }), { code: 'VALIDATION' });
  return { jurisdiction: co.jurisdiction, period };
}
/** One voucher of two lines; a negative amount swaps the sides. */
async function postPair(ctx, { date, debit, credit, amount, description, source }) {
  const { handleJournal } = require('./journal');
  const a = Math.abs(amount), [d, c] = amount > 0 ? [debit, credit] : [credit, debit];
  if (ctx.body.dryRun) return { vouchers: await require('./voucher-preview').previewVouchers(ctx.companyId, [
    { date, description, account_code: d, debit_home: a }, { date, description, account_code: c, credit_home: a }]) };
  return handleJournal({ ...ctx, body: { source, description, lines: [
    { date, account_code: d, debit: a, credit: 0, description },
    { date, account_code: c, debit: 0, credit: a, description },
  ] } }, 'journal.post');
}

async function bookTax(ctx) {
  const { period, jurisdiction } = await yearFor(ctx);
  const amount = Number(ctx.body.amount);
  if (ctx.body.amount == null || ctx.body.amount === '' || !Number.isFinite(amount) || amount < 0) throw Object.assign(new Error('Enter the tax as an amount, 0 or more.'), { code: 'INVALID_INPUT' });
  let attrs = {};
  try { attrs = JSON.parse(period.tax_attrs || '{}') || {}; } catch (e) { /* unreadable: as empty */ }
  const tax = await taxState(ctx.companyId, jurisdiction, period, attrs);
  if (!tax) throw Object.assign(new Error('This country has no income tax set up in freeBooks.'), { code: 'VALIDATION' });
  const diff = r2(amount - tax.booked);
  if (!diff) return { posted: false, tax: r2(amount), vouchers: [] };
  const r = await postPair(ctx, { date: period.end_date, debit: tax.cfg.expenseAccount, credit: tax.cfg.liabilityAccount, amount: diff, description: `Tax on the result ${period.period_name}`, source: 'period_tax' });
  if (ctx.body.dryRun) return { dryRun: true, tax: r2(amount), amount: diff, vouchers: r.vouchers };
  return { posted: true, tax: r2(amount), amount: diff, batchId: r.batchId, reference: r.reference };
}

async function moveResult(ctx) {
  const { period, jurisdiction } = await yearFor(ctx);
  const st = await resultState(ctx.companyId, jurisdiction, period);
  if (!st || !st.left) return { posted: false, vouchers: [] };
  const r = await postPair(ctx, { date: period.start_date, debit: st.from, credit: st.to, amount: st.left, description: 'Last year’s result to retained earnings', source: 'period_result' });
  if (ctx.body.dryRun) return { dryRun: true, amount: st.left, vouchers: r.vouchers };
  return { posted: true, amount: st.left, from: st.from, to: st.to, batchId: r.batchId, reference: r.reference };
}

module.exports = { loadPeriods, isFiscalYear, nextPeriodAfter, revaluationState, earlierLoss, taxState, resultState, vatState, bookTax, moveResult, moveVat, addDays };
