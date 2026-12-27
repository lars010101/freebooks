'use strict';
/**
 * freeBooks — FX rate service
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const fs = require('fs');
const path = require('path');
const { randomUUID: uuid } = require('crypto');
const { query, exec, bulkInsert } = require('./db');
const { fxRevaluationConfigFor } = require('./jurisdiction-packs');

const PROVIDERS_DIR = path.join(__dirname, 'fxProviders');

// FX provider config is PER-COMPANY (fx-automation-spec rev. 3, 2026-07-27 —
// supersedes the install-level era): each company chooses a provider or
// 'manual' (no automatic download). The rate table stays global; fetches are
// idempotent per date+source (delete-then-insert), so two companies sharing a
// provider cannot corrupt each other's rows.
const INSTALL_COMPANY_ID = '__install__'; // legacy scope — adopted + deleted on first read
const MANUAL_PROVIDER = 'manual';

function providerExists(name) {
  return fs.existsSync(path.join(PROVIDERS_DIR, name + '.js'));
}

function listProviderIds() {
  return fs.readdirSync(PROVIDERS_DIR)
    .filter((f) => f.endsWith('.js'))
    .map((f) => f.slice(0, -3));
}

// loadProviderConfig — per-company settings rows (fx_provider,
// fx_provider_api_key). One-time upgrade from the install-level era: when the
// company has no row yet but a legacy `__install__` config exists, the company
// ADOPTS it (copied down, install rows deleted). Default when nothing is
// configured anywhere: 'manual' — no surprise network calls; the company opts
// into a real provider explicitly.
async function loadProviderConfig(companyId) {
  let rows = await query(
    `SELECT key, value FROM settings WHERE company_id = @companyId AND key IN ('fx_provider', 'fx_provider_api_key')`,
    { companyId }
  );
  if (rows.length === 0) {
    const installRows = await query(
      `SELECT key, value FROM settings WHERE company_id = @installId AND key IN ('fx_provider', 'fx_provider_api_key')`,
      { installId: INSTALL_COMPANY_ID }
    );
    if (installRows.length > 0) {
      const now = new Date().toISOString();
      for (const r of installRows) {
        await bulkInsert('settings', [{ company_id: companyId, key: r.key, value: require('./secrets').forStore(r.key, r.value), updated_at: now }]);
      }
      await exec(
        `DELETE FROM settings WHERE company_id = @installId AND key IN ('fx_provider', 'fx_provider_api_key')`,
        { installId: INSTALL_COMPANY_ID }
      );
      rows = installRows;
    }
  }
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return {
    providerName: map.fx_provider || MANUAL_PROVIDER,
    apiKey: map.fx_provider_api_key || null,
    source: 'company'
  };
}

async function handleFx(ctx, action) {
  switch (action) {
    case 'fx.fetch_rates':          return fetchRates(ctx);
    case 'fx.exposed_currencies':   return exposedCurrenciesAction(ctx);
    case 'fx.revaluation_preview':  return revaluationPreview(ctx);
    case 'fx.revaluation_post':     return revaluationPost(ctx);
    case 'fx.rates.list':           return listRates(ctx);
    case 'fx.rates.save':           return saveRates(ctx);
    case 'fx.rates.delete':         return deleteRate(ctx);
    case 'fx.rates.get':            return getEffectiveRate(ctx);
    case 'fx.coverage':             return coverageAction(ctx);
    default:
      throw Object.assign(te('Unknown FX action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

async function fetchRates(ctx) {
  const { companyId, body } = ctx;

  const companies = await query(
    `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });

  const baseCurrency = body.baseCurrency || companies[0].currency;
  const date = body.date || 'latest';

  // Load provider config — per-company (fx-automation-spec rev 3): 'manual'
  // means no automatic download for this company.
  const { providerName, apiKey } = await loadProviderConfig(companyId);
  if (providerName === MANUAL_PROVIDER) {
    throw Object.assign(
      new Error('Exchange rates are entered by hand for this company, so they can’t be downloaded. Change it in Settings → Bookkeeping → Exchange rates from.'),
      { code: 'INVALID_STATE' }
    );
  }

  const providerPath = path.join(PROVIDERS_DIR, providerName + '.js');
  if (!fs.existsSync(providerPath)) throw Object.assign(te('FX provider not found: {providerName}', { providerName }), { code: 'NOT_FOUND' });
  const provider = require(providerPath);

  const rows = await provider.fetchRates(baseCurrency, date, apiKey);

  // Delete existing rows for this date+source
  const rateDate = rows[0]?.date || date;
  const source = rows[0]?.source || providerName;
  await exec(
    `DELETE FROM fx_rates WHERE date = @rateDate AND source = @source AND (from_currency = @base OR to_currency = @base)`,
    { rateDate, source, base: baseCurrency }
  );

  if (rows.length > 0) await bulkInsert('fx_rates', rows);

  return { date: rateDate, baseCurrency, rateCount: rows.length / 2, provider: providerName };
}

async function getRate(fromCurrency, toCurrency, date) {
  if (fromCurrency === toCurrency) return 1.0;

  // --- Forward direction: from -> to ---
  const exact = await query(
    `SELECT rate FROM fx_rates WHERE from_currency = @from AND to_currency = @to AND date = @date ORDER BY source = 'manual' DESC, fetched_at DESC LIMIT 1`,
    { from: fromCurrency, to: toCurrency, date }
  );
  if (exact.length > 0) return Number(exact[0].rate);

  // --- Reverse direction: to -> from (invert the rate) ---
  // If USD->SGD is not found, try SGD->USD and return 1 / rate.
  const exactReverse = await query(
    `SELECT rate FROM fx_rates WHERE from_currency = @to AND to_currency = @from AND date = @date ORDER BY source = 'manual' DESC, fetched_at DESC LIMIT 1`,
    { from: fromCurrency, to: toCurrency, date }
  );
  if (exactReverse.length > 0) return 1.0 / Number(exactReverse[0].rate);

  return null;
}

async function listRates(ctx) {
  const { companyId, body } = ctx;
  const baseCurrency = body.baseCurrency || null;
  const foreignCurrency = body.foreignCurrency;
  const { dateFrom, dateTo, threshold } = body;

  if (!foreignCurrency) {
    throw Object.assign(new Error('foreignCurrency required'), { code: 'INVALID_INPUT' });
  }
  if (threshold == null) {
    throw Object.assign(new Error('threshold required'), { code: 'INVALID_INPUT' });
  }

  let where = ` WHERE from_currency != to_currency`;
  const params = {};

  // Company scoping (loose — fx_rates has no company_id column; see schema.sql)
  if (baseCurrency) {
    where += ` AND (from_currency = @base OR to_currency = @base)`;
    params.base = baseCurrency;
  }

  // §5a: mandatory, exactly one foreign currency
  where += ` AND (from_currency = @fc OR to_currency = @fc)`;
  params.fc = foreignCurrency;

  if (dateFrom) { where += ` AND date >= @dateFrom`; params.dateFrom = dateFrom; }
  if (dateTo) { where += ` AND date <= @dateTo`; params.dateTo = dateTo; }

  // Step 1: cheap COUNT
  const countRow = await query(`SELECT COUNT(*) AS _total FROM fx_rates` + where, params);
  const total = countRow[0]._total;

  if (total > threshold) {
    return { data: [], total, tooMany: true };
  }

  // Step 2: fetch rows only when under threshold — no LIMIT
  const rows = await query(
    `SELECT date, from_currency, to_currency, rate, source, fetched_at FROM fx_rates` + where + ` ORDER BY date DESC, from_currency, to_currency`,
    params
  );
  return { data: rows, total };
}

async function saveRates(ctx) {
  const { companyId, body } = ctx;
  const { rates } = body;

  if (!rates || !Array.isArray(rates)) {
    throw Object.assign(new Error('rates array required'), { code: 'INVALID_INPUT' });
  }

  const now = new Date().toISOString();

  for (const rate of rates) {
    const { date, from_currency, to_currency, rate: rateValue, original } = rate;
    if (!date || !from_currency || !to_currency || rateValue === undefined) {
      throw Object.assign(new Error('date, from_currency, to_currency, and rate required'), { code: 'INVALID_INPUT' });
    }

    if (original && original.date && original.from_currency && original.to_currency && original.source) {
      // User edited an existing register row: replace the ORIGINAL row (any
      // source, e.g. ecb) — the write flips it to 'manual' instead of leaving
      // a duplicate alongside the provider-sourced one (2026-07-23).
      await exec(
        `DELETE FROM fx_rates WHERE date = @d AND from_currency = @f AND to_currency = @t AND source = @s`,
        { d: original.date, f: original.from_currency, t: original.to_currency, s: original.source }
      );
    } else {
      // Delete existing manual rates with same key
      await exec(
        `DELETE FROM fx_rates WHERE date = @date AND from_currency = @from AND to_currency = @to AND source = 'manual'`,
        { date, from: from_currency, to: to_currency }
      );
    }

    // Insert new manual rate
    await bulkInsert('fx_rates', [{
      date,
      from_currency,
      to_currency,
      rate: Number(rateValue),
      source: 'manual',
      fetched_at: now,
    }]);
  }

  return { saved: rates.length };
}

async function deleteRate(ctx) {
  const { companyId, body } = ctx;
  const { date, from_currency, to_currency, source } = body;

  if (!date || !from_currency || !to_currency || !source) {
    throw Object.assign(new Error('date, from_currency, to_currency, and source required'), { code: 'INVALID_INPUT' });
  }

  await exec(
    `DELETE FROM fx_rates WHERE date = @date AND from_currency = @from AND to_currency = @to AND source = @source`,
    { date, from: from_currency, to: to_currency, source }
  );

  return { deleted: true };
}

async function getEffectiveRate(ctx) {
  const { body } = ctx;
  const { fromCurrency, toCurrency, date } = body;

  if (!fromCurrency || !toCurrency || !date) {
    throw Object.assign(new Error('fromCurrency, toCurrency, and date required'), { code: 'INVALID_INPUT' });
  }

  const rate = await getRate(fromCurrency, toCurrency, date);
  if (rate === null) {
    return { rate: null, source: null, rateDate: null, direction: null };
  }

  // Find the actual row to get source and date — exact date only.
  let rows = await query(
    `SELECT rate, source, date FROM fx_rates WHERE from_currency = @from AND to_currency = @to AND date = @date ORDER BY source = 'manual' DESC, fetched_at DESC LIMIT 1`,
    { from: fromCurrency, to: toCurrency, date }
  );
  let direction = 'direct';
  if (rows.length === 0) {
    rows = await query(
      `SELECT rate, source, date FROM fx_rates WHERE from_currency = @to AND to_currency = @from AND date = @date ORDER BY source = 'manual' DESC, fetched_at DESC LIMIT 1`,
      { from: fromCurrency, to: toCurrency, date }
    );
    direction = 'inverted';
  }

  if (rows.length === 0) {
    return { rate: null, source: null, rateDate: null, direction: null };
  }

  return { rate, source: rows[0].source, rateDate: rows[0].date, direction };
}

// ── getExposedCurrencies (fx-tracked-currency-scoping-spec §4) ──────────────
// "Which currencies does this company need rates for" — a currency once used on
// a balance-sheet account counts, even when all of it is settled (what is
// actually open on a day: foreignPositions below).  Non-zero balance-sheet exposure on monetary (Asset/Liability) accounts,
// per IAS 21.  Netting happens per (currency, account_code) — NOT per currency
// alone — so a EUR receivable at +1,000 and a EUR payable at −1,000 both
// remain exposed (each needs its own closing rate).  Equity is excluded
// (monetary items only).
//
// Called by:
//   - fx-scanner.js scanCompany() — to scope which rate rows to persist
//   - fx.exposed_currencies action — for the frontend currency picker
async function getExposedCurrencies(companyId, homeCurrency, jurisdiction, asOfDate) {
  const fxConfig = fxRevaluationConfigFor(jurisdiction);
  const monetaryTypes = (fxConfig && fxConfig.monetaryTypes) || ['Asset', 'Liability'];

  const typeParams = {};
  const inClause = monetaryTypes.map((t, i) => {
    typeParams[`mt${i}`] = t;
    return `@mt${i}`;
  }).join(', ');

  const rows = await query(
    `SELECT DISTINCT currency FROM (
       SELECT je.currency, je.account_code
       FROM journal_entries je
       JOIN accounts a ON je.company_id = a.company_id AND je.account_code = a.account_code
       WHERE je.company_id = @companyId AND je.date <= @asOfDate
         AND je.currency != @homeCurrency AND a.account_type IN (${inClause})
       GROUP BY je.currency, je.account_code
       HAVING SUM(je.debit - je.credit) != 0
     ) exposed`,
    { companyId, homeCurrency, asOfDate, ...typeParams }
  );
  return rows.map(r => r.currency);
}

// ── fx.exposed_currencies action (fx-tracked-currency-scoping-spec §6) ──────
// Thin wrapper around getExposedCurrencies for the frontend currency picker.
// Returns { currencies: ['EUR', 'USD', ...] } sorted A→Z.
async function exposedCurrenciesAction(ctx) {
  const { companyId } = ctx;

  const companies = await query(
    `SELECT currency, jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });

  const homeCurrency = companies[0].currency;
  const jurisdiction = companies[0].jurisdiction;
  const today = require('./dates').today();

  const currencies = await getExposedCurrencies(companyId, homeCurrency, jurisdiction, today);
  currencies.sort();
  return { currencies };
}

async function revaluationPreview(ctx) {
  const { companyId, body } = ctx;
  const { revalDate } = body;
  if (!revalDate) throw Object.assign(new Error('revalDate required'), { code: 'INVALID_INPUT' });

  const companies = await query(`SELECT currency, jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const homeCurrency = companies[0].currency;
  const jurisdiction = companies[0].jurisdiction;

  const adjustments = [];
  for (const p of await foreignPositions(companyId, homeCurrency, jurisdiction, revalDate)) {
    const base = { accountCode: p.accountCode, accountName: p.accountName, currency: p.currency, foreignBalance: p.foreignBalance };
    // Everything settled: only what earlier revaluations left behind goes.
    const closingRate = p.foreignBalance ? await getRate(p.currency, homeCurrency, revalDate) : 0;
    if (closingRate === null) {
      adjustments.push({ ...base, error: `No closing rate for ${p.currency}→${homeCurrency} on ${revalDate}` });
      continue;
    }
    // Per bill on a payables account, so each bill carries its own part and
    // gives it back when it is paid (settlement.js revaluationReleaseLines).
    const parts = p.parts.map((x) => ({ billId: x.billId, invoiceId: x.invoiceId, fxGainLoss: r2((x.foreign ? x.foreign * closingRate : 0) - x.home) }))
      .filter((x) => Math.abs(x.fxGainLoss) > 0.01);
    if (!parts.length) continue;
    const currentHome = r2(p.parts.reduce((t, x) => t + x.home, 0));
    const fxGainLoss = r2(parts.reduce((t, x) => t + x.fxGainLoss, 0));
    adjustments.push({ ...base, closingRate: closingRate || null, currentHomeBalance: currentHome, revaluedHomeBalance: r2(currentHome + fxGainLoss), fxGainLoss, parts });
  }

  return { revalDate, homeCurrency, adjustments, totalGainLoss: r2(adjustments.reduce((t, a) => t + (a.fxGainLoss || 0), 0)) };
}

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * What the company holds or owes in foreign currency on a day, per account and
 * currency, in parts:
 *   - payables: one part per bill or credit note that was open on that day
 *     (bills_open_at), and per customer invoice (invoices_open_at). Payments are booked in home currency, so the ledger's
 *     own currency column can't tell what is still open;
 *   - other balance-sheet accounts (a currency bank account, a loan): the
 *     lines booked in that currency. A bill's other lines (its VAT, equipment,
 *     the bank it was paid from) are home amounts by then and don't count, nor
 *     do VAT accounts and the pack's non-monetary accounts (IAS 21).
 * `home` is the balance now, earlier revaluations included. Those are booked
 * in home currency and known by "FX revaluation: <account> <currency>" in the
 * description. A position that is gone but still carries a revaluation is
 * returned with foreign 0, so that it is taken back.
 */
async function foreignPositions(companyId, homeCurrency, jurisdiction, asOfDate) {
  const fxConfig = fxRevaluationConfigFor(jurisdiction) || {};
  const monetaryTypes = fxConfig.monetaryTypes || ['Asset', 'Liability'];
  const accounts = new Map((await query(
    `SELECT account_code, account_name, account_type, account_subtype FROM accounts WHERE company_id = @companyId`, { companyId }))
    .map((a) => [a.account_code, a]));
  const vat = new Set((await query(`SELECT vat_account_input, vat_account_output FROM vat_codes WHERE company_id = @companyId`, { companyId }))
    .flatMap((v) => [v.vat_account_input, v.vat_account_output]));
  const isMonetary = (code) => {
    const a = accounts.get(code);
    return !!a && monetaryTypes.includes(a.account_type) && !vat.has(code)
      && !(fxConfig.nonMonetarySubtypes || []).includes(a.account_subtype) && !(fxConfig.nonMonetaryAccounts || []).includes(code);
  };

  const positions = new Map();
  const add = (accountCode, currency, part) => {
    const key = accountCode + ' ' + currency;
    if (!positions.has(key)) positions.set(key, { accountCode, accountName: (accounts.get(accountCode) || {}).account_name, currency, parts: [] });
    positions.get(key).parts.push(part);
  };

  const bills = await query(
    `SELECT b.bill_id, b.ap_account, b.currency, COALESCE(b.doc_type, 'bill') AS doc_type, COALESCE(o.open_amount, 0) AS open_amount,
            SUM(je.debit_home - je.credit_home) AS home,
            COALESCE(SUM(je.debit_home - je.credit_home) FILTER (WHERE je.description LIKE '%FX revaluation: %'), 0) AS revalued
     FROM bills b
     JOIN journal_entries je ON je.company_id = b.company_id AND je.bill_id = b.bill_id AND je.account_code = b.ap_account
     LEFT JOIN bills_open_at(@companyId, @asOfDate) o ON o.bill_id = b.bill_id
     WHERE b.company_id = @companyId AND b.currency <> @homeCurrency AND je.date <= CAST(@asOfDate AS DATE)
     GROUP BY ALL`,
    { companyId, homeCurrency, asOfDate });
  for (const b of bills) {
    const open = Number(b.open_amount);
    if (Math.abs(open) > 0.005) add(b.ap_account, b.currency, { billId: b.bill_id, foreign: b.doc_type === 'credit_note' ? open : -open, home: Number(b.home) });
    else if (Math.abs(Number(b.revalued)) > 0.01) add(b.ap_account, b.currency, { billId: b.bill_id, foreign: 0, home: Number(b.revalued) });
  }

  // Receivables the same way: one part per invoice, credit note or overpayment.
  const invoices = await query(
    `SELECT i.invoice_id, i.ar_account, i.currency, i.doc_type, COALESCE(o.open_amount, 0) AS open_amount,
            SUM(je.debit_home - je.credit_home) AS home,
            COALESCE(SUM(je.debit_home - je.credit_home) FILTER (WHERE je.description LIKE '%FX revaluation: %'), 0) AS revalued
     FROM invoices i
     JOIN journal_entries je ON je.company_id = i.company_id AND je.invoice_id = i.invoice_id AND je.account_code = i.ar_account
     LEFT JOIN invoices_open_at(@companyId, @asOfDate) o ON o.invoice_id = i.invoice_id
     WHERE i.company_id = @companyId AND i.currency <> @homeCurrency AND je.date <= CAST(@asOfDate AS DATE)
     GROUP BY ALL`,
    { companyId, homeCurrency, asOfDate });
  for (const i of invoices) {
    const open = Number(i.open_amount);
    if (Math.abs(open) > 0.005) add(i.ar_account, i.currency, { invoiceId: i.invoice_id, foreign: i.doc_type === 'invoice' ? open : -open, home: Number(i.home) });
    else if (Math.abs(Number(i.revalued)) > 0.01) add(i.ar_account, i.currency, { invoiceId: i.invoice_id, foreign: 0, home: Number(i.revalued) });
  }

  const direct = new Map();
  for (const r of await query(
    `SELECT account_code, currency, SUM(debit - credit) AS foreign_balance, SUM(debit_home - credit_home) AS home
     FROM journal_entries
     WHERE company_id = @companyId AND date <= CAST(@asOfDate AS DATE) AND currency <> @homeCurrency AND bill_id IS NULL AND invoice_id IS NULL
     GROUP BY ALL`, { companyId, homeCurrency, asOfDate })) {
    if (isMonetary(r.account_code)) direct.set(r.account_code + ' ' + r.currency, { foreign: Number(r.foreign_balance), home: Number(r.home), revalued: 0 });
  }
  for (const r of await query(
    `SELECT account_code, regexp_extract(description, 'FX revaluation: \\S+ (\\S+)', 1) AS currency, SUM(debit_home - credit_home) AS home
     FROM journal_entries
     WHERE company_id = @companyId AND date <= CAST(@asOfDate AS DATE) AND bill_id IS NULL AND invoice_id IS NULL AND description LIKE '%FX revaluation: %'
     GROUP BY ALL`, { companyId, asOfDate })) {
    if (!r.currency) continue;
    const key = r.account_code + ' ' + r.currency;
    if (!direct.has(key)) direct.set(key, { foreign: 0, home: 0, revalued: 0 });
    direct.get(key).revalued += Number(r.home);
  }
  for (const [key, x] of direct) {
    const [accountCode, currency] = key.split(' ');
    if (Math.abs(x.foreign) > 0.005) add(accountCode, currency, { billId: null, foreign: x.foreign, home: x.home + x.revalued });
    else if (Math.abs(x.revalued) > 0.01) add(accountCode, currency, { billId: null, foreign: 0, home: x.revalued });
  }

  return [...positions.values()].map((p) => ({ ...p, foreignBalance: r2(p.parts.reduce((t, x) => t + x.foreign, 0)) }))
    .sort((a, b) => (a.accountCode + a.currency).localeCompare(b.accountCode + b.currency));
}

async function revaluationPost(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { revalDate } = body;
  if (!revalDate) {
    throw Object.assign(new Error('revalDate required'), { code: 'INVALID_INPUT' });
  }
  // The amounts are computed here, the same way the preview computes them —
  // never taken from the caller (journal review, 2026-12-07: any amounts sent
  // used to be posted as they came). Lines without a closing rate are skipped.
  const preview = await revaluationPreview(ctx);
  const adjustments = preview.adjustments.filter((a) => !a.error);

  const companies = await query(`SELECT currency, jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const homeCurrency = companies[0].currency;
  const jurisdiction = companies[0].jurisdiction;

  // Pack-driven default gain/loss account (P2-2): if the caller doesn't pass
  // fxGainLossAccount, fall back to the jurisdiction pack's configured account.
  const fxConfig = fxRevaluationConfigFor(jurisdiction);
  const gainLossAccount = body.fxGainLossAccount || (fxConfig && fxConfig.gainLossAccount);
  if (!gainLossAccount) {
    throw Object.assign(new Error('fxGainLossAccount required (or set fxRevaluation.gainLossAccount in the jurisdiction pack)'), { code: 'INVALID_INPUT' });
  }

  const batchId = uuid();
  const now = new Date().toISOString();
  const lines = [];

  for (const adj of adjustments) {
    const base = { company_id: companyId, batch_id: batchId, date: revalDate, currency: homeCurrency, fx_rate: 1.0, vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0, source: 'fx_revaluation', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: null, invoice_id: null, created_by: userEmail, created_at: now, reference: null };
    const line = (account, amount, more) => {
      const debit = Math.max(amount, 0), credit = Math.max(-amount, 0);
      return { ...base, entry_id: uuid(), account_code: account, debit, credit, debit_home: debit, credit_home: credit, ...more };
    };
    for (const p of adj.parts) {
      lines.push(line(adj.accountCode, p.fxGainLoss, { bill_id: p.billId || null, invoice_id: p.invoiceId || null, description: `FX revaluation: ${adj.accountCode} ${adj.currency}` }));
    }
    lines.push(line(gainLossAccount, -adj.fxGainLoss, { description: `FX ${adj.fxGainLoss > 0 ? 'gain' : 'loss'}: ${adj.accountCode} ${adj.currency}` }));
  }

  if (body.dryRun) return { ...preview, dryRun: true, vouchers: await require('./voucher-preview').previewVouchers(companyId, lines) };

  // reference null: the ledger guard numbers the voucher in MISC (it was
  // "FXREVAL-<date>", outside any journal's running numbers).
  if (lines.length > 0) await bulkInsert('journal_entries', lines);

  return { posted: true, batchId, lineCount: lines.length, totalGainLoss: adjustments.reduce((s, a) => s + (a.fxGainLoss || 0), 0) };
}

// ── fx.coverage (fx-automation-spec §3) ─────────────────────────────────────
// Coverage = stored days vs the provider's actual publication days — never
// naive weekdays. Returns per-period: { status, missing, publicationDays }.
async function coverageAction(ctx) {
  const { companyId, body } = ctx;
  const { startDate, endDate } = body;
  if (!startDate || !endDate) {
    throw Object.assign(new Error('startDate and endDate required'), { code: 'INVALID_INPUT' });
  }

  const companies = await query(
    `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const baseCurrency = companies[0].currency;

  const { providerName, apiKey } = await loadProviderConfig(companyId);

  // If tracking is off or provider is manual → na
  const trackingRows = await query(
    `SELECT value FROM settings WHERE company_id = @companyId AND key = 'fx_tracking'`,
    { companyId }
  );
  const tracking = trackingRows.length > 0 ? trackingRows[0].value : 'false';
  if (tracking !== 'true' || providerName === MANUAL_PROVIDER) {
    return { status: 'na', missing: [], reason: 'FX tracking off or provider is manual' };
  }

  if (!providerExists(providerName)) {
    return { status: 'na', missing: [], reason: `Provider not found: ${providerName}` };
  }

  const provider = require(path.join(PROVIDERS_DIR, providerName + '.js'));
  const { computeCoverage } = require('./fx-coverage');

  const today = require('./dates').today();
  const effectiveEnd = endDate < today ? endDate : today;

  const result = await computeCoverage(companyId, baseCurrency, startDate, effectiveEnd, provider, providerName, apiKey);
  // `rows` (the fetched rate data) is for the scanner's internal use only —
  // never expose it to clients via the fx.coverage API.
  const { rows, ...coverage } = result;
  return coverage;
}

// ── Period hook backfill (fx-automation-spec §4) ────────────────────────────
// Called after period.upsert when fx_tracking='true' and provider is real.
// Fire-and-forget: the caller (period.upsert) never waits on this.
async function backfillPeriod(companyId, periodStart, periodEnd) {
  try {
    const { providerName, apiKey } = await loadProviderConfig(companyId);
    if (providerName === MANUAL_PROVIDER || !providerExists(providerName)) return;

    const trackingRows = await query(
      `SELECT value FROM settings WHERE company_id = @companyId AND key = 'fx_tracking'`,
      { companyId }
    );
    const tracking = trackingRows.length > 0 ? trackingRows[0].value : 'false';
    if (tracking !== 'true') return;

    const companies = await query(
      `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
      { companyId }
    );
    if (companies.length === 0) return;
    const baseCurrency = companies[0].currency;

    const provider = require(path.join(PROVIDERS_DIR, providerName + '.js'));
    const { fetchRange: doFetchRange } = require('./fx-coverage');

    const today = require('./dates').today();
    const effectiveEnd = periodEnd < today ? periodEnd : today;

    if (periodStart > today) return; // future period

    const allRows = await doFetchRange(provider, baseCurrency, periodStart, effectiveEnd, apiKey);
    if (allRows && allRows.length > 0) {
      // §5a: scope persisted rows to currencies with non-zero balance-sheet
      // exposure, identical to scanCompany's filter (fx-tracked-currency-scoping-
      // spec §5a).  getExposedCurrencies is defined in this module.
      const coRows = await query(
        `SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
        { companyId }
      );
      const jurisdiction = coRows.length > 0 ? coRows[0].jurisdiction : null;
      const exposed = await getExposedCurrencies(companyId, baseCurrency, jurisdiction, effectiveEnd);
      const exposedSet = new Set(exposed.map(c => c.toUpperCase()));

      const rowsToInsert = allRows.filter(r =>
        exposedSet.has((r.from_currency || '').toUpperCase()) ||
        exposedSet.has((r.to_currency || '').toUpperCase())
      );

      if (rowsToInsert.length === 0) return; // no exposed currencies — store nothing

      const source = rowsToInsert[0].source || providerName;
      const dates = [...new Set(rowsToInsert.map(r => r.date))];
      for (const d of dates) {
        await exec(
          `DELETE FROM fx_rates WHERE date = @date AND source = @source AND (from_currency = @base OR to_currency = @base)`,
          { date: d, source, base: baseCurrency }
        );
      }
      await bulkInsert('fx_rates', rowsToInsert);
    }
  } catch (e) {
    // Fire-and-forget: never throw to the caller
    console.error(`FX period backfill failed for ${companyId}:`, e.message);
  }
}

module.exports = { handleFx, getRate, listRates, saveRates, deleteRate, getEffectiveRate, loadProviderConfig, providerExists, listProviderIds, MANUAL_PROVIDER, backfillPeriod, getExposedCurrencies };
