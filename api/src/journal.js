'use strict';
/**
 * freeBooks — Journal entry service
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 *
 * Key DuckDB simplifications:
 * - No streaming buffer — UPDATE/DELETE work immediately
 * - reversed_by is written directly on the original batch via UPDATE
 * - No QUALIFY workaround needed for latest-row patterns (or use ROW_NUMBER subquery)
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { roundHomeAmounts } = require('./home-amounts');
const { query, exec, bulkInsert, withTransaction, nextNumbers, numberYearOf } = require('./db');
const { validateJournalBatch } = require('./validation');
// P2-4a: journal entries are tax-exclusive — the entered debit/credit IS the net.
// VAT is computed on top (amount × rate) and posted as separate per-code GL
// lines, mirroring bills.js:396-414. computeVatSplit (now computeVatSplitGross)
// is no longer used here — it remains for bank import (tax-INCLUSIVE) only.
const { auditLog } = require('./audit');
const { emitEvent } = require('./events');
const { normalizeDescription } = require('./mapping-utils');
const { resolveCenters } = require('./centers');
const { getRate } = require('./fx');

async function handleJournal(ctx, action) {
  switch (action) {
    case 'journal.post':    return postEntry(ctx);
    case 'journal.reverse': return reverseEntry(ctx);
    case 'journal.list':    return listEntries(ctx);
    case 'journal.import':  return importEntries(ctx);
    case 'journal.search':  return searchEntries(ctx);
    case 'journal.get':     return getEntry(ctx);
    case 'journal.account_lines':   return accountLines(ctx);
    case 'journal.account_balance': return accountBalance(ctx);
    case 'journal.entry.update': return updateEntryDescription(ctx);
    // A3j (§4.3): journal proposal prepare/approve flow.
    case 'journal.propose':       return proposeEntry(ctx);
    case 'journal.approve':       return approveProposal(ctx);
    case 'journal.reject':        return rejectProposal(ctx);
    case 'journal.proposal.list': return listProposals(ctx);
    case 'journal.proposal.get':  return getProposal(ctx);
    case 'journal.proposal.correct': return recordProposalCorrection(ctx);
    default:
      throw Object.assign(te('Unknown journal action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

// ── A3j (§4.3): shared enrichment + validation, and shared post core ───────
// Both journal.post and journal.approve call these so there is ONE posting
// path — no divergent logic. enrichAndValidate does VAT split, FX, balance
// check, and account/period/window validation (exactly today's journal.post
// machinery). postJournalBatch inserts journal_entries rows, generates the
// reference, and emits journal.posted (the A2 emit moved here so BOTH
// journal.post and the post inside journal.approve emit it, per §3.2).

/**
 * Enrich and validate a set of journal lines for a company.
 * Returns { enrichedLines, warnings, validation } where validation is the
 * raw { valid, errors, warnings } from validateJournalBatch. Callers decide
 * how to surface failures (throwValidation maps period-locked → PERIOD_LOCKED).
 */
async function enrichAndValidate(companyId, lines) {
  if (!lines || !Array.isArray(lines) || lines.length === 0) {
    throw Object.assign(new Error('lines array required'), { code: 'INVALID_INPUT' });
  }

  const companies = await query(
    `SELECT currency, vat_registered FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const company = companies[0];

  const accountTypes = new Map((await query(
    `SELECT account_code, account_type FROM accounts WHERE company_id = @companyId`, { companyId }))
    .map((a) => [a.account_code, a.account_type]));

  // VAT entered on a VAT account gets its code (vat-lines.js).
  let ask = [];
  if (company.vat_registered) ({ lines, ask } = await require('./vat-lines').codeVatLines(companyId, lines));

  const enrichedLines = [];
  for (const line of lines) {
    const currency = line.currency || company.currency;
    // §1.4: explicit fx_rate if >0, else getRate fallback, else throw.
    // Mirrors bills.js:144-157 so foreign-currency manual entries never
    // silently default to fx_rate=0 (zeroing debit_home/credit_home).
    let fxRate = 1.0;
    if (currency !== company.currency) {
      if (line.fx_rate && Number(line.fx_rate) > 0) {
        fxRate = Number(line.fx_rate);
      } else {
        const resolved = await getRate(currency, company.currency, String(line.date).substring(0, 10));
        if (resolved === null) {
          throw Object.assign(
            te('No FX rate found for {currency} \u2192 {currency2} on {date}. Add the rate on the Exchange Rates page.', { currency, currency2: company.currency, date: line.date }),
            { code: 'INVALID_INPUT' }
          );
        }
        fxRate = resolved;
      }
    }
    const debit = line.debit || 0;
    const credit = line.credit || 0;

    let vatAmount = 0, vatAmountHome = 0, netAmount = 0, netAmountHome = 0;
    let vatMeta = null;
    if (line.vat_adjust) {
      // Explicit, pre-computed SIGNED VAT correction posted straight onto a
      // VAT GL line (bank-match early-payment discount, issue #303: CR input
      // VAT for the discount's VAT share). No _vatMeta, so
      // expandJournalVatLines leaves it alone; vat_amount may be negative so
      // vat.js's SUM(vat_amount_home) per code nets it against the bill's
      // original VAT line. vat_adjust stays on the enriched line so a second
      // pass through here is idempotent.
      const va = line.vat_adjust;
      const vAmt = Number(va.vat_amount) || 0;
      const nAmt = Number(va.net_amount) || 0;
      enrichedLines.push({ ...line, currency, fx_rate: fxRate, debit, credit, debit_home: debit * fxRate, credit_home: credit * fxRate,
        vat_code: va.vat_code || null, vat_amount: vAmt, vat_amount_home: vAmt * fxRate, net_amount: nAmt, net_amount_home: nAmt * fxRate, _vatMeta: null });
      continue;
    }
    if (line.vat_code && company.vat_registered) {
      const vcRows = await query(
        `SELECT rate, vat_account_input, vat_account_output, is_reverse_charge
         FROM vat_codes WHERE company_id = @companyId AND vat_code = @vatCode AND is_active = true LIMIT 1`,
        { companyId, vatCode: line.vat_code }
      );
      if (vcRows.length > 0) {
        const vc = vcRows[0];
        const rate = Number(vc.rate);
        // Sale or purchase follows from the account, not from the side: a
        // credited sale (debit on a revenue account) takes output VAT back,
        // a credited purchase takes input VAT back, both as negative
        // amounts. Other accounts (an asset bought or sold) follow the side.
        const type = accountTypes.get(line.account_code);
        const isSale = type === 'Revenue' || (type !== 'Expense' && type !== 'Cost of Sales' && !(debit > 0));
        const sign = isSale === (credit > 0 && !(debit > 0)) ? 1 : -1;
        const amount = (debit || credit) * sign;
        netAmount = amount;                                    // tax-exclusive: entered amount IS the net
        vatAmount = Math.round(amount * rate * 100) / 100;
        vatAmountHome = vatAmount * fxRate;
        netAmountHome = netAmount * fxRate;
        vatMeta = {
          rate,
          inputAccount: vc.vat_account_input,
          outputAccount: vc.vat_account_output,
          isReverseCharge: !!vc.is_reverse_charge,
          isSale,
        };
      }
    }

    enrichedLines.push({ ...line, currency, fx_rate: fxRate, debit, credit, debit_home: debit * fxRate, credit_home: credit * fxRate, vat_amount: vatAmount, vat_amount_home: vatAmountHome, net_amount: netAmount, net_amount_home: netAmountHome, _vatMeta: vatMeta });
  }

  // "No VAT code" warning — checked on the ORIGINAL user lines (pre-expansion),
  // NOT on the post-expansion lines. expandJournalVatLines deliberately nulls
  // vat_code on the original taxable line once VAT moves to a companion GL line,
  // so checking post-expansion would fire a false positive on every VAT-coded
  // entry. This mirrors the old validateJournalBatch check but runs at the right
  // point in the pipeline. Only Revenue/Expense accounts trigger the warning;
  // offset lines (Liability/Asset) legitimately carry no VAT code.
  const preExpansionWarnings = [];
  if (company.vat_registered) {
    const origAccountCodes = [...new Set(lines.map((l) => l.account_code).filter(Boolean))];
    if (origAccountCodes.length > 0) {
      const placeholders = origAccountCodes.map((_, i) => '@ac' + i).join(', ');
      const acctParams = { companyId };
      origAccountCodes.forEach((c, i) => { acctParams['ac' + i] = c; });
      const acctRows = await query(
        `SELECT account_code, account_type FROM accounts WHERE company_id = @companyId AND account_code IN (${placeholders})`,
        acctParams
      );
      const acctTypeMap = new Map(acctRows.map((a) => [a.account_code, a.account_type]));
      for (let i = 0; i < enrichedLines.length; i++) {
        const line = enrichedLines[i];
        // Only original taxable lines (_vatMeta === null means no VAT was attached;
        // lines that DO have _vatMeta had a valid vat_code that will be moved to GL).
        if (line._vatMeta) continue; // VAT was coded — will be on a GL line
        const acctType = acctTypeMap.get(line.account_code);
        if (!line.vat_code && (acctType === 'Revenue' || acctType === 'Expense')) {
          preExpansionWarnings.push(`Line ${i + 1}: No VAT code for ${acctType} account ${line.account_code}`);
        }
      }
    }
  }

  // P2-4a: expand VAT-bearing lines into separate per-code GL lines BEFORE
  // validation so the balance check sees the final balanced set (net + VAT GL
  // lines = gross offset). Mirrors bills.js:396-414. Without this the
  // tax-exclusive entry (net on the taxable line, gross on the offset) would
  // fail the pre-expansion balance check by exactly the computed VAT.
  const expandedLines = roundHomeAmounts(expandJournalVatLines(enrichedLines)); // whole öre

  // Check the centers and fill in linked profit centers (centers.js). Shared by
  // journal.post, journal.approve and bank approvals; reversals copy the
  // original's centers and don't come through here.
  const centerWarnings = await resolveCenters(companyId, expandedLines);

  const validation = await validateJournalBatch(companyId, expandedLines);
  const allWarnings = [...ask, ...preExpansionWarnings, ...centerWarnings, ...validation.warnings];
  return { enrichedLines: expandedLines, warnings: allWarnings, validation, ask };
}

/**
 * P2-4a: expand VAT-bearing enriched journal lines into separate per-code GL
 * lines, mirroring bills.js:396-414.
 *
 *  - Standard (non-RC) VAT: one GL line per VAT code and direction. Output
 *    account for sales, input account for purchases (enrichAndValidate decides
 *    by account); a credited sale or purchase carries negative amounts and
 *    lands on the opposite side of the same account.
 *  - Reverse-charge (RC) VAT: a DR input + CR output pair per code (nets to
 *    zero — self-assessed).
 *  - Original lines keep their entered debit/credit (the net); the line-level
 *    vat_code is nulled and vat_amount zeroed (the VAT lives on the GL lines).
 *
 * Lines carrying no `_vatMeta` pass through untouched. Non-VAT batches are a
 * no-op (returns the input with any stray `_vatMeta` stripped).
 */
function expandJournalVatLines(enrichedLines) {
  if (!Array.isArray(enrichedLines)) return enrichedLines;
  const hasVat = enrichedLines.some((l) => l && l._vatMeta);
  if (!hasVat) {
    // No VAT on any line — strip the (null) _vatMeta placeholder and return.
    return enrichedLines.map(({ _vatMeta, ...rest }) => rest);
  }

  // Group VAT by code. Capture a template (date/currency/fx_rate/…) from the
  // first contributing line so the generated GL lines carry valid batch fields.
  const stdByCode = {}; // code|direction -> { code, vatAccount, isSale, computed, net, rate, desc, tpl }
  const rcByCode = {};  // code -> { inputAccount, outputAccount, computed, net, rate, desc, tpl }

  for (const line of enrichedLines) {
    const meta = line._vatMeta;
    if (!meta) continue;
    const code = line.vat_code;
    const tpl = {
      date: line.date, currency: line.currency, fx_rate: line.fx_rate,
      source: line.source, cost_center: line.cost_center || null,
      profit_center: line.profit_center || null, bill_id: line.bill_id || null,
    };
    if (meta.isReverseCharge) {
      const b = rcByCode[code] || (rcByCode[code] = {
        inputAccount: meta.inputAccount, outputAccount: meta.outputAccount,
        computed: 0, net: 0, rate: meta.rate, desc: line.description || '', tpl,
      });
      b.computed += line.vat_amount;
      b.net += line.net_amount;
    } else {
      const vatAccount = meta.isSale ? meta.outputAccount : meta.inputAccount;
      const key = code + (meta.isSale ? '|sale' : '|purchase');
      const b = stdByCode[key] || (stdByCode[key] = {
        code, vatAccount, isSale: meta.isSale, computed: 0, net: 0, rate: meta.rate,
        desc: line.description || '', tpl,
      });
      b.computed += line.vat_amount;
      b.net += line.net_amount;
    }
  }

  // Original lines: zero the line-level VAT (it lives on the GL lines now);
  // net_amount = the entered amount (the net).
  const out = enrichedLines.map((line) => {
    const { _vatMeta, ...rest } = line;
    if (!_vatMeta) return rest;
    const amount = rest.debit || rest.credit || 0;
    const fx = rest.fx_rate || 1;
    // A zero-rate code (exempt, export, EU sales) has no VAT line to carry
    // it, so the line keeps its code and net: the VAT return reports the net
    // (e.g. box 35/36/39/42). receivables-spec §2.
    const zeroRate = !_vatMeta.isReverseCharge && Number(_vatMeta.rate) === 0;
    return {
      ...rest,
      vat_code: zeroRate ? rest.vat_code : null,
      vat_amount: 0,
      vat_amount_home: 0,
      net_amount: zeroRate ? rest.net_amount : amount, // signed: a credited export is negative
      net_amount_home: zeroRate ? rest.net_amount_home : amount * fx,
    };
  });

  // Standard VAT GL lines: one per code (DR for expense, CR for revenue).
  for (const b of Object.values(stdByCode)) {
    const code = b.code;
    const vatAmount = Math.round(b.computed * 100) / 100;
    if (vatAmount === 0) continue;
    const fx = b.tpl.fx_rate || 1;
    const onDebit = b.isSale ? vatAmount < 0 : vatAmount > 0;
    const debit = onDebit ? Math.abs(vatAmount) : 0;
    const credit = onDebit ? 0 : Math.abs(vatAmount);
    out.push({
      account_code: b.vatAccount,
      debit,
      credit,
      date: b.tpl.date,
      currency: b.tpl.currency,
      fx_rate: b.tpl.fx_rate,
      debit_home: debit * fx,
      credit_home: credit * fx,
      vat_code: code,
      vat_amount: vatAmount,
      vat_amount_home: vatAmount * fx,
      // The net this VAT was computed on, so the VAT return's base box (e.g.
      // SE25 → box 05/20) gets it — the same as bills.js. It was 0 until
      // 2026-12-01, so journal-posted VAT reached only the VAT box.
      net_amount: Math.round(b.net * 100) / 100,
      net_amount_home: Math.round(b.net * fx * 100) / 100,
      description: `${b.desc} (VAT ${(b.rate * 100).toFixed(0)}%)`.trim(),
      reference: null,
      source: b.tpl.source,
      cost_center: b.tpl.cost_center,
      profit_center: b.tpl.profit_center,
      bill_id: b.tpl.bill_id,
    });
  }

  // RC VAT GL lines: DR input + CR output per code (nets to zero — self-assessed),
  // matching bills.js:412-413.
  for (const code of Object.keys(rcByCode)) {
    const b = rcByCode[code];
    const vatAmount = Math.round(b.computed * 100) / 100;
    if (vatAmount === 0) continue;
    const fx = b.tpl.fx_rate || 1;
    // A credited purchase (negative) swaps the pair's sides.
    const plus = Math.max(vatAmount, 0), minus = Math.max(-vatAmount, 0);
    out.push({
      account_code: b.inputAccount,
      debit: plus, credit: minus,
      date: b.tpl.date, currency: b.tpl.currency, fx_rate: b.tpl.fx_rate,
      debit_home: plus * fx, credit_home: minus * fx,
      vat_code: code, vat_amount: vatAmount, vat_amount_home: vatAmount * fx,
      // RC base on the input line only, output line 0 (bills.js convention).
      net_amount: Math.round(b.net * 100) / 100, net_amount_home: Math.round(b.net * fx * 100) / 100,
      description: `${b.desc} (input VAT RC)`.trim(),
      reference: null, source: b.tpl.source, cost_center: b.tpl.cost_center,
      profit_center: b.tpl.profit_center, bill_id: b.tpl.bill_id,
    });
    out.push({
      account_code: b.outputAccount,
      debit: minus, credit: plus,
      date: b.tpl.date, currency: b.tpl.currency, fx_rate: b.tpl.fx_rate,
      debit_home: minus * fx, credit_home: plus * fx,
      vat_code: code, vat_amount: vatAmount, vat_amount_home: vatAmount * fx,
      net_amount: 0, net_amount_home: 0,
      description: `${b.desc} (output VAT RC)`.trim(),
      reference: null, source: b.tpl.source, cost_center: b.tpl.cost_center,
      profit_center: b.tpl.profit_center, bill_id: b.tpl.bill_id,
    });
  }

  return out;
}

/**
 * Map a validation failure to the right dispatch error code. A period-locked
 * failure surfaces PERIOD_LOCKED (the same code journal.post would give for a
 * locked-period post, per §4.3 approve-time revalidation); everything else is
 * VALIDATION. This keeps journal.post and journal.approve error codes aligned.
 */
function throwValidation(validation) {
  const errs = validation.errors || [];
  const msg = errs.join('; ');
  if (errs.some((e) => /locked period/i.test(String(e)))) {
    throw Object.assign(new Error(msg), { code: 'PERIOD_LOCKED', details: { errors: errs } });
  }
  throw Object.assign(new Error(msg), {
    code: 'VALIDATION',
    details: { errors: errs, warnings: validation.warnings },
  });
}

/**
 * Resolve the company's default journal (code 'MISC') for postings that
 * arrive without a journalId. Ratified 2026-08-02 (owner): every posted
 * batch must carry a sequential {CODE}/{YYYY}/{NNNNN} reference — a missing
 * journalId defaults to MISC (warn-not-block, surfaced via response warnings)
 * instead of leaving reference null. Returns null only when no active MISC
 * journal exists (unseeded DB) — then the historical null-reference behavior
 * is preserved.
 */
async function resolveDefaultJournalId(companyId) {
  const rows = await query(
    `SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'MISC' AND active = true LIMIT 1`,
    { companyId }
  );
  return rows.length ? rows[0].journal_id : null;
}

/**
 * Insert journal_entries rows for a set of enriched lines, generate the
 * sequential reference (if journalId), and emit journal.posted (A2 §3.2).
 * `createdByEmail` is the email stamped on created_by — for journal.post it's
 * the caller; for journal.approve it's the approving HUMAN (R5: the ledger
 * row shows the human poster; the agent origin lives on the proposal + audit).
 * Returns { batchId, reference, lineCount, rows, defaultedToMisc }.
 */
async function postJournalBatch(ctx, { enrichedLines, journalId, createdByEmail, source = 'manual', description = null }) {
  const companyId = ctx.companyId;
  const batchId = uuid();
  const now = new Date().toISOString();

  // Generate the sequential reference. No journalId → default MISC journal
  // (2026-08-02 doctrine above); defaultedToMisc lets callers warn.
  let autoReference = null;
  let effectiveJournalId = journalId || null;
  const defaultedToMisc = !effectiveJournalId;
  if (defaultedToMisc) effectiveJournalId = await resolveDefaultJournalId(companyId);
  if (effectiveJournalId) {
    // Verify the journal still exists (the old getNextReference checked this
    // implicitly via a JOIN to journals for the code prefix; without that JOIN,
    // this explicit check preserves the contract that posting to a deleted
    // journal fails).
    const jRows = await query(
      `SELECT 1 FROM journals WHERE journal_id = @journalId AND company_id = @companyId LIMIT 1`,
      { journalId: effectiveJournalId, companyId }
    );
    if (jRows.length === 0) throw new Error('Failed to generate reference: journal not found');
    autoReference = await getNextReference(companyId, effectiveJournalId, enrichedLines[0].date);
  }

  const rows = enrichedLines.map((line) => ({
    company_id: companyId,
    entry_id: uuid(),
    batch_id: batchId,
    date: line.date,
    account_code: line.account_code,
    debit: line.debit,
    credit: line.credit,
    currency: line.currency,
    fx_rate: line.fx_rate,
    debit_home: line.debit_home,
    credit_home: line.credit_home,
    vat_code: line.vat_code || null,
    vat_amount: line.vat_amount,
    vat_amount_home: line.vat_amount_home,
    net_amount: line.net_amount,
    net_amount_home: line.net_amount_home,
    description: line.description || null,
    voucher_text: (description && String(description).trim()) || null,
    reference: autoReference || line.reference || null,
    source,
    cost_center: line.cost_center || null,
    profit_center: line.profit_center || null,
    reverses: null,
    reversed_by: null,
    bill_id: line.bill_id || null,
    journal_id: effectiveJournalId || null,
    created_by: createdByEmail,
    created_at: now,
  }));

  await bulkInsert('journal_entries', rows);

  // A2 (§3.2): emit journal.posted on success. Emission lives inside
  // postJournalBatch so BOTH journal.post and the post inside journal.approve
  // emit it. R4 holds: this runs inside the handler, only on an idempotency
  // MISS — a replay short-circuits before reaching here.
  const totalDebit = rows.reduce((s, l) => s + Number(l.debit || 0), 0);
  await emitEvent(ctx, 'journal.posted', 'journal', batchId, {
    date: enrichedLines[0].date,
    reference: autoReference || rows[0].reference || null,
    description: rows[0].voucher_text || rows[0].description || null,
    lineCount: rows.length,
    totalDebit: Math.round(totalDebit * 100) / 100,
    currency: rows[0].currency,
  });

  return { batchId, reference: autoReference, lineCount: rows.length, rows, defaultedToMisc };
}

// P0-5: read-only account activity queries for the bank UI. These replace
// the frontend's former use of the (now-gated) arbitrary-SQL /api/admin/query
// endpoint. Both return arrays so existing client handlers work unchanged.
async function accountLines(ctx) {
  const { companyId, body } = ctx;
  const { account_code } = body;
  if (!account_code) throw Object.assign(new Error('account_code required'), { code: 'INVALID_INPUT' });
  return query(
    `SELECT date, debit, credit FROM journal_entries
     WHERE company_id = @companyId AND account_code = @account_code
     ORDER BY date, entry_id`,
    { companyId, account_code }
  );
}

async function accountBalance(ctx) {
  const { companyId, body } = ctx;
  const { account_code } = body;
  if (!account_code) throw Object.assign(new Error('account_code required'), { code: 'INVALID_INPUT' });
  return query(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS balance FROM journal_entries
     WHERE company_id = @companyId AND account_code = @account_code`,
    { companyId, account_code }
  );
}

async function updateEntryDescription(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { entryId, description, account_code, vat_code } = body;
  if (!entryId) throw Object.assign(new Error('entryId required'), { code: 'INVALID_INPUT' });

  // P0-3: posted-ledger integrity. Posted entries are append-only in
  // principle; the limited field edits allowed here (description, account,
  // vat code) must still respect reversal state and period locks, and must
  // never bypass the bill void workflow.
  const entryRows = await query(
    `SELECT entry_id, batch_id, date, description, account_code, vat_code, bill_id, reverses, reversed_by
     FROM journal_entries WHERE company_id = @companyId AND entry_id = @entryId LIMIT 1`,
    { companyId, entryId }
  );
  if (!entryRows.length) throw Object.assign(new Error('Journal entry not found'), { code: 'NOT_FOUND' });
  const entry = entryRows[0];
  await assertNotInvoice(companyId, entry.batch_id);

  if (entry.bill_id) {
    throw Object.assign(
      new Error('Entry belongs to a bill — void the bill instead of editing its journal lines'),
      { code: 'CONFLICT', details: { bill_id: entry.bill_id } }
    );
  }
  if (entry.reversed_by) {
    throw Object.assign(new Error('Entry has been reversed — post a new entry instead of editing'), { code: 'CONFLICT' });
  }
  if (entry.reverses) {
    throw Object.assign(new Error('Reversal entries cannot be edited'), { code: 'CONFLICT' });
  }

  const periods = await query(
    `SELECT period_name, start_date, end_date, locked FROM periods WHERE company_id = @companyId`,
    { companyId }
  );
  const entryDate = new Date(String(entry.date).substring(0, 10));
  const lockedHit = periods.find(
    (p) => p.locked && new Date(p.start_date) <= entryDate && new Date(p.end_date) >= entryDate
  );
  if (lockedHit) {
    throw Object.assign(
      te('Entry date {value} falls into a locked accounting period ({period_name})', { value: String(entry.date).substring(0, 10), period_name: lockedHit.period_name }),
      { code: 'PERIOD_LOCKED' }
    );
  }

  const setParts = [];
  const params = { companyId, entryId };
  const changes = {};

  if (description !== undefined) {
    setParts.push('description = @description');
    params.description = description || null;
    changes.description = { old: entry.description, new: params.description };
  }
  // Account and VAT code are no longer editable on a posted line (journal
  // review, 2026-12-07): changing them rewrote past reports in place, and a
  // new VAT code without recomputed VAT amounts corrupted the VAT return.
  // Bokföringslagen: a posted voucher is corrected by a new voucher — reverse
  // the entry and post it again.
  if (account_code !== undefined || vat_code !== undefined) {
    throw Object.assign(
      new Error('A posted entry\'s account and VAT code can\'t be changed — reverse the entry and post a corrected one'),
      { code: 'CONFLICT' }
    );
  }

  if (!setParts.length) return { updated: false };

  await exec(
    `UPDATE voucher_lines SET ${setParts.join(', ')} WHERE company_id = @companyId AND entry_id = @entryId`,
    params
  );
  await auditLog(companyId, 'journal_entries', entryId, 'update', userEmail || 'unknown', changes);
  return { updated: true, entryId };
}

async function searchEntries(ctx) {
  const { companyId, body } = ctx;
  const { q } = body;
  if (!q || q.trim().length < 1) return [];
  const rows = await query(
    `SELECT batch_id, MIN(date) AS date, MAX(reference) AS reference, COALESCE(MAX(voucher_text), MAX(description)) AS description
     FROM journal_entries
     WHERE company_id = @companyId
       AND reversed_by IS NULL
       AND (reference ILIKE @q OR description ILIKE @q OR voucher_text ILIKE @q OR batch_id ILIKE @q OR CAST(date AS TEXT) ILIKE @q)
     GROUP BY batch_id
     ORDER BY MIN(date) DESC
     LIMIT 20`,
    { companyId, q: `%${q.trim()}%` }
  );
  return rows;
}

async function getEntry(ctx) {
  const { companyId, body } = ctx;
  const { batchId } = body;
  if (!batchId) throw Object.assign(new Error('batchId required'), { code: 'INVALID_INPUT' });
  const rows = await query(
    `SELECT * FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId ORDER BY account_code`,
    { companyId, batchId }
  );
  if (rows.length) {
    const origin = await entryOrigin(companyId, batchId, rows[0]);
    rows.forEach((r) => { r._origin = origin; });
  }
  return rows;
}

/** An issued invoice and its voucher belong together: corrected with a credit note, not here. */
async function assertNotInvoice(companyId, batchId) {
  const [inv] = await query(`SELECT invoice_id, invoice_number FROM invoices WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`, { companyId, batchId });
  if (inv && inv.invoice_number != null) throw Object.assign(te('This voucher belongs to invoice {number}: an issued invoice is corrected with a credit note', { number: Number(inv.invoice_number) }), { code: 'CONFLICT', details: { invoice_id: inv.invoice_id } });
  // A revaluation is a voucher of its own, though its lines name the invoice.
  const [line] = await query(`SELECT invoice_id FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId AND invoice_id IS NOT NULL AND source <> 'fx_revaluation' LIMIT 1`, { companyId, batchId });
  if (line) throw Object.assign(new Error('This voucher belongs to a customer’s payment or credit: undo that on the invoice’s page instead'), { code: 'CONFLICT', details: { invoice_id: line.invoice_id } });
}

/**
 * Where a voucher came from (2026-12-10), for the voucher page's origin
 * line: the origin (entry-origin.js) plus what explains it — the approved
 * suggestion (who proposed it, when it was approved), the bank statement
 * it was read from, or the voucher it reverses.
 */
async function entryOrigin(companyId, batchId, first) {
  const { ORIGINS, originOf, importLabel, originMarkHtml } = require('./entry-origin');
  const props = await query(
    `SELECT proposal_id, source, created_by, reviewed_by, reviewed_at::VARCHAR AS reviewed_at
     FROM journal_proposals WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`, { companyId, batchId });
  const prop = props[0] || null;
  const key = originOf({ source: first.source, billId: first.bill_id, reverses: first.reverses, proposalSource: prop && prop.source });
  const out = { key, label: ORIGINS[key].label, glyph: ORIGINS[key].glyph || null, code: ORIGINS[key].code || null,
    markHtml: originMarkHtml(ORIGINS[key]), source: first.source || null,
    importLabel: importLabel(first.source), createdBy: first.created_by || null, billId: first.bill_id || null };
  if (key === 'receivables') {
    const [inv] = await query(`SELECT invoice_id, invoice_number FROM invoices WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`, { companyId, batchId });
    if (inv && inv.invoice_number != null) Object.assign(out, { invoiceId: inv.invoice_id, invoiceNumber: Number(inv.invoice_number), ownDocument: true });
    // A payment or a credit: the invoices it settled.
    else out.invoices = (await query(`SELECT DISTINCT i.invoice_id, i.invoice_number, i.doc_type FROM voucher_lines l JOIN invoices i ON i.company_id = l.company_id AND i.invoice_id = l.invoice_id
      WHERE l.company_id = @companyId AND l.batch_id = @batchId AND i.invoice_number IS NOT NULL ORDER BY i.invoice_number`, { companyId, batchId })).map((i) => ({ invoiceId: i.invoice_id, invoiceNumber: Number(i.invoice_number), docType: i.doc_type }));
  }
  if (prop) Object.assign(out, { proposalId: prop.proposal_id, proposedBy: prop.created_by, reviewedBy: prop.reviewed_by, reviewedAt: prop.reviewed_at });
  const st = await query(
    `SELECT a.attachment_id, a.filename FROM attachment_links l
       JOIN attachments a ON a.company_id = l.company_id AND a.attachment_id = l.attachment_id
     WHERE l.company_id = @companyId AND l.entity_type = 'journal' AND l.entity_id = @batchId AND a.entity_type = 'bank_statement' LIMIT 1`,
    { companyId, batchId });
  if (st.length) out.statement = { attachmentId: st[0].attachment_id, filename: st[0].filename };
  if (first.reverses) {
    const o = await query(`SELECT MIN(reference) AS reference FROM journal_entries WHERE company_id = @companyId AND batch_id = @b`, { companyId, b: first.reverses });
    out.reverses = { batchId: first.reverses, reference: (o[0] && o[0].reference) || null };
  }
  return out;
}

/**
 * Generate the next sequential reference for a journal.
 * Format: NNNNN (zero-padded to 5 digits, scoped per journal per year).
 * The next voucher number in a journal, for the fiscal year of the date (db.js nextNumbers).
 */
async function getNextReference(companyId, journalId, date) {
  return (await nextNumbers({ query, exec }, companyId, journalId, date))[0];
}

async function postEntry(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { lines, source = 'manual', journalId, description } = body;

  // A3j (§4.3): enrichment + validation is shared with journal.propose/approve.
  const { enrichedLines, warnings, validation, ask } = await enrichAndValidate(companyId, lines);
  if (!validation.valid) throwValidation(validation);
  if (body.askFirst && ask.length) return { posted: false, ask };

  // A3j (§4.3): the insert core is shared with journal.approve. created_by is
  // the caller (journal.post) — for approve it's the approving human instead.
  const { batchId, reference, lineCount, defaultedToMisc } = await postJournalBatch(ctx, {
    enrichedLines, journalId, createdByEmail: userEmail, source, description,
  });

  // 2026-08-02 doctrine: no journalId → defaulted to MISC — warn, never block.
  const outWarnings = (warnings || []).concat(
    defaultedToMisc ? [`No journalId supplied — posted under default journal MISC (reference ${reference})`] : []
  );
  return { posted: true, batchId, reference, lineCount, warnings: outWarnings };
}
async function reverseEntry(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { batchId, reversalDate } = body;

  if (!batchId) throw Object.assign(new Error('batchId required'), { code: 'INVALID_INPUT' });

  const original = await query(
    `SELECT * FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId`,
    { companyId, batchId }
  );
  if (original.length === 0) throw Object.assign(new Error('Entry not found'), { code: 'NOT_FOUND' });

  // A bill's or a payment's lines are reversed by voiding the bill or the
  // payment, which also resets the bill's status and amount paid. Reversing
  // them here left the bill posted/paid with its ledger lines cancelled, so
  // payables no longer matched (journal review, 2026-12-07). bills.js passes
  // _fromBill (server-side only, never from the request body).
  // A revaluation is a voucher of its own, though its lines name the bill.
  if (!ctx._fromBill && original[0].source !== 'fx_revaluation' && original.some((l) => l.bill_id)) {
    throw Object.assign(
      new Error('This entry belongs to a bill or a bill payment — void the bill or the payment instead'),
      { code: 'CONFLICT', details: { bill_id: original.find((l) => l.bill_id).bill_id } }
    );
  }

  if (!ctx._fromInvoice) await assertNotInvoice(companyId, batchId);

  const existing = original[0];
  if (existing.reversed_by) throw Object.assign(new Error('Entry already reversed'), { code: 'ALREADY_REVERSED' });

  const existingReversals = await query(
    `SELECT batch_id FROM journal_entries WHERE company_id = @companyId AND reverses = @batchId LIMIT 1`,
    { companyId, batchId }
  );
  if (existingReversals.length > 0) throw Object.assign(new Error('Entry already reversed'), { code: 'ALREADY_REVERSED' });

  const rDate = (reversalDate && /^\d{4}-\d{2}-\d{2}/.test(reversalDate)) ? String(reversalDate).slice(0, 10) : require('./dates').today();
  if (rDate > require('./dates').today()) {
    throw Object.assign(te('Date {rDate} is in the future', { rDate }), { code: 'VALIDATION' });
  }
  const origDate = String(existing.date instanceof Date ? existing.date.toISOString() : existing.date).slice(0, 10);
  if (rDate < origDate) {
    throw Object.assign(te('A reversal can\'t be dated before the entry it reverses ({origDate})', { origDate }), { code: 'VALIDATION' });
  }
  // Period defined and unlocked: the ledger guard (db.js) enforces it on insert.

  // The reversal is a voucher of its own: the next number in the original's
  // journal (MISC if the original had none) for the reversal's year — not
  // "REV-<reference>" outside any journal (Swedish vouchers need a running
  // number). Its description names what it reverses.
  const journalId = existing.journal_id || await resolveDefaultJournalId(companyId);
  const reference = journalId ? await getNextReference(companyId, journalId, rDate) : `REV-${existing.reference || batchId}`;
  const origRef = existing.reference || batchId;

  const newBatchId = uuid();
  const now = new Date().toISOString();

  const reversalRows = original.map((line) => ({
    company_id: companyId,
    entry_id: uuid(),
    batch_id: newBatchId,
    date: rDate,
    account_code: line.account_code,
    debit: line.credit,
    credit: line.debit,
    currency: line.currency,
    fx_rate: line.fx_rate,
    debit_home: line.credit_home,
    credit_home: line.debit_home,
    vat_code: line.vat_code,
    // Signed, so the reversal cancels the original in the VAT return, which
    // sums these per code (vat.js). Copying them unchanged doubled the VAT
    // of every voided bill / reversed entry until 2026-12-01 (migration 003
    // flipped the rows written before).
    vat_amount: -(Number(line.vat_amount) || 0),
    vat_amount_home: -(Number(line.vat_amount_home) || 0),
    net_amount: -(Number(line.net_amount) || 0),
    net_amount_home: -(Number(line.net_amount_home) || 0),
    description: `Reversal of ${origRef}${line.description ? ': ' + line.description : ''}`,
    voucher_text: line.voucher_text ? `Reversal of ${origRef}: ${line.voucher_text}` : null,
    reference,
    source: 'reversal',
    cost_center: line.cost_center,
    profit_center: line.profit_center,
    reverses: batchId,
    reversed_by: null,
    bill_id: line.bill_id,
    invoice_id: line.invoice_id || null,
    journal_id: journalId || null,
    created_by: userEmail,
    created_at: now,
  }));

  // One transaction: the reversal and the original's reversed_by mark land
  // together or not at all.
  await withTransaction(async (tx) => {
    await tx.bulkInsert('journal_entries', reversalRows);
    await tx.exec(
      `UPDATE vouchers SET reversed_by = @newBatchId WHERE company_id = @companyId AND batch_id = @batchId`,
      { companyId, batchId, newBatchId }
    );
    // Undone: no statement confirms it any more. Kept as cleared, the line
    // counted twice in the cleared balance once it was booked anew.
    await tx.exec(`DELETE FROM reconciliations WHERE company_id = @companyId AND batch_id = @batchId`, { companyId, batchId });
    // What must be undone together with the voucher (receipts.js; server-side only).
    if (ctx._alongside) await ctx._alongside(tx);
  });

  return { reversed: true, originalBatchId: batchId, reversalBatchId: newBatchId, reference, lineCount: reversalRows.length };
}

async function listEntries(ctx) {
  const { companyId, body } = ctx;
  const { dateFrom, dateTo, accountCode, source, journalId, billId, sortBy = 'date', sortDir = 'DESC', limit = 500 } = body;

  let sql = `SELECT * FROM journal_entries WHERE company_id = @companyId`;
  const params = { companyId };

  if (dateFrom) { sql += ` AND date >= @dateFrom`; params.dateFrom = dateFrom; }
  if (dateTo) { sql += ` AND date <= @dateTo`; params.dateTo = dateTo; }
  if (accountCode) { sql += ` AND account_code = @accountCode`; params.accountCode = accountCode; }
  if (source) { sql += ` AND source = @source`; params.source = source; }
  if (journalId) { sql += ` AND journal_id = @journalId`; params.journalId = journalId; }
  if (billId) { sql += ` AND bill_id = @billId`; params.billId = billId; }

  const validSortCols = { date: 'date', reference: 'reference', account_code: 'account_code', debit: 'debit', credit: 'credit' };
  const sortCol = validSortCols[sortBy] || 'date';
  const dir = sortDir === 'ASC' ? 'ASC' : 'DESC';
  sql += ` ORDER BY ${sortCol} ${dir}, batch_id, account_code LIMIT @lim`;
  params.lim = Math.min(Number(limit) || 500, 2000);

  return query(sql, params);
}

async function importEntries(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { entries } = body;

  if (!entries || !Array.isArray(entries) || entries.length === 0) {
    throw Object.assign(new Error('entries array required'), { code: 'INVALID_INPUT' });
  }

  const companies = await query(
    `SELECT currency, vat_registered FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const company = companies[0];

  const accounts = await query(
    `SELECT account_code, is_active FROM accounts WHERE company_id = @companyId`,
    { companyId }
  );
  const accountSet = new Set(accounts.filter((a) => a.is_active).map((a) => a.account_code));

  const periods = await query(
    `SELECT period_name, start_date, end_date, locked FROM periods WHERE company_id = @companyId`,
    { companyId }
  );

  const allRows = [];
  const allErrors = [];
  const validated = [];
  let referencesMinted = 0;
  const now = new Date().toISOString();

  // Pass 1: validate every entry BEFORE any reference is minted — a failed
  // (all-or-nothing) import must not burn journal sequence numbers.
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const { source = 'csv_import' } = entry;
    // Lines with zero debit and credit carry nothing; they're skipped rather
    // than stored (journal review, 2026-12-07 — imported zero lines were what
    // made Integrity's "Zero Lines" check fail).
    const lines = (entry.lines || []).filter((l) => (Number(l.debit) || 0) !== 0 || (Number(l.credit) || 0) !== 0);
    const batchId = entry.batchId || uuid();
    const entryErrors = [];

    if (lines.length === 0) { allErrors.push({ entry: i + 1, errors: ['Empty entry'] }); continue; }

    // A supplied batch id must be new: reusing one merged these lines into an
    // existing voucher (a re-run import doubled it).
    if (entry.batchId) {
      const clash = await query(`SELECT 1 FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`, { companyId, batchId });
      if (clash.length) entryErrors.push(`Batch ${batchId} is already in the ledger`);
    }

    for (const line of lines) {
      if (!accountSet.has(line.account_code)) entryErrors.push(`Unknown account: ${line.account_code}`);
      if (!line.date) entryErrors.push('Missing date');
    }
    if (new Set(lines.map((l) => String(l.date || '').slice(0, 10))).size > 1) entryErrors.push('All lines of a voucher must have the same date');

    // Balance in home currency: an entry may mix currencies (a USD line
    // against a SEK line), where the raw amounts never match.
    let totalDebit = 0, totalCredit = 0, rateMissing = false;
    for (const l of lines) {
      const ccy = l.currency || company.currency;
      let rate = 1;
      if (ccy !== company.currency) {
        rate = Number(l.fx_rate) > 0 ? Number(l.fx_rate) : await getRate(ccy, company.currency, String(l.date || '').substring(0, 10));
        if (!rate) { rateMissing = true; continue; }
      }
      totalDebit += (Number(l.debit) || 0) * rate;
      totalCredit += (Number(l.credit) || 0) * rate;
    }
    if (rateMissing) entryErrors.push('No FX rate for a foreign-currency line');
    else if (Math.abs(totalDebit - totalCredit) > 0.01) entryErrors.push(`Unbalanced in ${company.currency}: DR ${totalDebit.toFixed(2)} ≠ CR ${totalCredit.toFixed(2)}`);

    for (const line of lines) {
      if (line.date) {
        const d = new Date(String(line.date).substring(0, 10));
        const covering = periods.filter((p) => new Date(p.start_date) <= d && new Date(p.end_date) >= d);
        if (covering.length === 0) { entryErrors.push(`Date ${line.date} not in any period`); break; }
        if (covering.some((p) => p.locked)) { entryErrors.push(`Period locked for date: ${line.date}`); break; }
      }
    }

    if (entryErrors.length > 0) { allErrors.push({ entry: i + 1, batchId, errors: entryErrors }); continue; }
    validated.push({ entry, lines, source, batchId });
  }

  if (allErrors.length > 0) {
    // Import is all-or-nothing: any entry failure means nothing was inserted.
    const summary = allErrors.map((e) => `Entry ${e.entry}: ${e.errors.join('; ')}`).join(' | ');
    throw Object.assign(te('Import failed for {lengthCount} of {lengthCount2} entries: {summary}', { lengthCount: allErrors.length, lengthCount2: entries.length, summary }), {
      code: 'VALIDATION',
      details: { errors: allErrors, failed: allErrors.length, totalEntries: entries.length },
    });
  }

  // Pass 2: mint references + build rows. Reference doctrine (ratified
  // 2026-08-02, owner): an entry carrying NO reference on any line gets a
  // sequential one minted (entry.journalId, else the company's default MISC
  // journal) — entries that DO carry references keep them (source-system
  // voucher identity preserved on migration imports).
  //
  // References are batch-minted per journal and fiscal year — one
  // nextNumbers call per group instead of one getNextReference
  // round-trip per entry — since a bulk import can need many references in
  // the same journal/year.
  let defaultJournalId;
  const plans = [];
  const groupCounts = new Map(), groupYears = new Map(), years = new Map();
  for (const validatedEntry of validated) {
    const { entry, lines } = validatedEntry;
    let entryRef = null;
    for (const line of lines) { if (line.reference) { entryRef = line.reference; break; } }
    let groupKey = null;
    if (!entryRef) {
      let jId = entry.journalId;
      if (!jId) {
        if (defaultJournalId === undefined) defaultJournalId = await resolveDefaultJournalId(companyId);
        jId = defaultJournalId;
      }
      if (jId) {
        const date = String(lines[0].date).slice(0, 10);
        if (!years.has(date)) years.set(date, await numberYearOf({ query, exec }, companyId, date));
        groupKey = `${jId}|${years.get(date).key}`;
        groupYears.set(groupKey, { jId, year: years.get(date) });
        groupCounts.set(groupKey, (groupCounts.get(groupKey) || 0) + 1);
      }
    }
    plans.push({ ...validatedEntry, entryRef, groupKey });
  }

  const groupRefs = new Map();
  const groupCursors = new Map();
  for (const [groupKey, count] of groupCounts) {
    const { jId, year } = groupYears.get(groupKey);
    const refs = await nextNumbers({ query, exec }, companyId, jId, null, count, year);
    groupRefs.set(groupKey, refs);
    groupCursors.set(groupKey, 0);
  }

  for (const { entry, lines, source, batchId, groupKey, entryRef: explicitRef } of plans) {
    let entryRef = explicitRef;
    if (!entryRef && groupKey) {
      const cursor = groupCursors.get(groupKey);
      entryRef = groupRefs.get(groupKey)[cursor];
      groupCursors.set(groupKey, cursor + 1);
      referencesMinted++;
    }

    for (const line of lines) {
      const currency = line.currency || company.currency;
      // §1.4: explicit fx_rate if >0, else getRate fallback, else throw.
      // (Same pattern as enrichAndValidate above and bills.js:144-157.)
      let fxRate = 1.0;
      if (currency !== company.currency) {
        if (line.fx_rate && Number(line.fx_rate) > 0) {
          fxRate = Number(line.fx_rate);
        } else {
          const resolved = await getRate(currency, company.currency, String(line.date).substring(0, 10));
          if (resolved === null) {
            throw Object.assign(
              te('No FX rate found for {currency} \u2192 {currency2} on {date}. Add the rate on the Exchange Rates page.', { currency, currency2: company.currency, date: line.date }),
              { code: 'INVALID_INPUT' }
            );
          }
          fxRate = resolved;
        }
      }
      const debit = line.debit || 0;
      const credit = line.credit || 0;

      allRows.push({
        company_id: companyId,
        entry_id: uuid(),
        batch_id: batchId,
        date: line.date,
        account_code: line.account_code,
        debit,
        credit,
        currency,
        fx_rate: fxRate,
        debit_home: debit * fxRate,
        credit_home: credit * fxRate,
        vat_code: line.vat_code || null,
        vat_amount: 0,
        vat_amount_home: 0,
        net_amount: 0,
        net_amount_home: 0,
        description: line.description || null,
        reference: line.reference || entryRef || null,
        source,
        cost_center: line.cost_center || null,
        profit_center: line.profit_center || null,
        reverses: null,
        reversed_by: null,
        bill_id: line.bill_id || null,
        // Numbered here from a journal: record it. An entry that brought its
        // own reference keeps the source system's number (_externalRef, read
        // and removed by the ledger guard in db.js).
        journal_id: (!explicitRef && groupKey) ? groupKey.split('|')[0] : (entry.journalId || null),
        _externalRef: !!(line.reference || explicitRef),
        created_by: userEmail || 'import',
        created_at: now,
      });
    }
  }

  await bulkInsert('journal_entries', allRows);

  await auditLog(companyId, 'journal_entries', 'bulk', 'import', userEmail || 'import', null);

  return { imported: entries.length, failed: 0, totalEntries: entries.length, rowsInserted: allRows.length, referencesMinted, errors: [] };
}

// ── A3j (§4.3): journal proposal actions ───────────────────────────────────
// prepare/approve flow. An agent (or human) proposes; a human approves (which
// posts via postJournalBatch) or rejects (terminal). NOTHING reaches
// journal_entries from propose — only from approve (R5).

/**
 * A4 (§4.7): count attachments bound to a journal_proposal entity. Company-
 * scoped, entity_type='journal_proposal', entity_id=proposalId. Used at
 * propose time (response payload + no_underlag warning) and could be reused
 * by approve for diagnostics. Returns a non-negative integer.
 */
async function attachmentCountForProposal(companyId, proposalId) {
  const rows = await query(
    `SELECT (SELECT count(*) FROM attachments
              WHERE company_id = @companyId AND entity_type = 'journal_proposal' AND entity_id = @proposalId)
          + (SELECT count(*) FROM attachment_links
              WHERE company_id = @companyId AND entity_type = 'journal_proposal' AND entity_id = @proposalId) AS c`,
    { companyId, proposalId }
  );
  return Number(rows[0].c) || 0;
}

/**
 * Link an existing document (e.g. the bank statement a line came from) to a
 * proposal as its source document (2026-12-08). The file stays one
 * attachment, listed once in Documents; on approval the link moves to the
 * posted batch.
 */
async function linkSourceAttachment(companyId, attachmentId, proposalId) {
  if (!attachmentId) return;
  const a = await query(`SELECT 1 FROM attachments WHERE company_id = @companyId AND attachment_id = @attachmentId LIMIT 1`, { companyId, attachmentId });
  if (!a.length) return;
  await exec(
    `INSERT INTO attachment_links (company_id, attachment_id, entity_type, entity_id)
     VALUES (@companyId, @attachmentId, 'journal_proposal', @proposalId) ON CONFLICT DO NOTHING`,
    { companyId, attachmentId, proposalId });
}

/**
 * A4 (§4.7): build the propose-time warnings array. Merges the validation
 * warnings (from enrichAndValidate) with 'no_underlag' when the proposal has
 * zero bound attachments. R7: warn-not-block — the propose still succeeds
 * regardless of the underlag count.
 */
function buildProposeWarnings(validationWarnings, attachmentCount) {
  const out = Array.isArray(validationWarnings) ? [...validationWarnings] : [];
  if (attachmentCount === 0 && !out.includes('no_underlag')) {
    out.push('no_underlag');
  }
  return out;
}

/**
 * journal.propose — enrich + validate lines server-side, store a proposed row.
 * Mutating, idempotent (dispatch-level Idempotency-Key). With proposalId:
 * upsert a still-'proposed' row created by the SAME caller (extraction fixes /
 * idempotent retries) — cannot touch another actor's proposal (FORBIDDEN) nor a
 * non-proposed one (INVALID_STATUS). Emits journal.proposed ONLY on INSERT (a
 * same-proposalId upsert edit updates the row but does not re-emit; the
 * Idempotency-Key replay path is separately covered by the stored-response
 * short-circuit). Returns { proposalId, warnings }.
 */
async function proposeEntry(ctx) {
  const { companyId, userEmail, actor, requestId, body } = ctx;
  const { lines, journalId, reference, description, proposalId, source_transaction_id, _match_meta, source_attachment_id } = body;
  // Install-level trust: userEmail may be absent — the proposal's origin must
  // still be stamped (created_by is NOT NULL). House fallback, same as audit.
  const proposer = userEmail || 'anonymous';

  // Enrich + validate exactly like journal.post — but nothing reaches
  // journal_entries. The human reviews the computed results.
  // A customer's payment from the bank file: its lines are what the plan gives.
  const plan = _match_meta && _match_meta.receipt && !(_match_meta.settlement && _match_meta.settlement.blocked) ? await require('./bank-receipts').planned(ctx, _match_meta.receipt) : null;
  const { enrichedLines, warnings, validation } = plan ? { enrichedLines: plan, warnings: [], validation: await validateJournalBatch(companyId, plan) } : await enrichAndValidate(companyId, lines);
  if (!validation.valid) throwValidation(validation);

  // date = MIN(line dates) for list display + ordering
  const dates = enrichedLines.map((l) => String(l.date).substring(0, 10)).sort();
  const minDate = dates[0];
  const source = actor && actor.actorType === 'agent' ? 'agent' : 'human';
  const linesJson = JSON.stringify(enrichedLines);
  const now = new Date().toISOString();

  // UPSERT path: a proposalId was supplied (extraction fix / idempotent retry
  // with a caller-chosen id, or a re-propose with changed lines).
  // Phase A hardening — the upsert uses ONE conditional UPDATE...RETURNING:
  // WHERE status='proposed' AND created_by=@proposer is the race-decider (a
  // concurrent approve that flipped the status, or another actor's row, both
  // miss). On 0 rows we re-SELECT to distinguish not-yet-created (fall through
  // to insert), another actor's row (FORBIDDEN), or a non-proposed status
  // (INVALID_STATUS) — preserving the existing exact error messages.
  if (proposalId) {
    const upd = await query(
      `UPDATE journal_proposals
       SET lines = @lines, date = @date, reference = @ref, description = @desc,
           journal_id = @journalId, updated_at = @now,
           source_transaction_id = @sourceTxId,
           match_meta = @matchMeta
       WHERE company_id = @companyId AND proposal_id = @proposalId
         AND status = 'proposed' AND created_by = @proposer
       RETURNING proposal_id`,
      { companyId, proposalId, lines: linesJson, date: minDate, ref: reference || null, desc: description || null, journalId: journalId || null, now, proposer,
        sourceTxId: source_transaction_id || null, matchMeta: _match_meta ? JSON.stringify(_match_meta) : null }
    );
    if (upd.length > 0) {
      // UPDATE-in-place hit: replace lines/date/reference/description/journal_id.
      // created_at / created_by / request_id / source are NOT changed — the
      // origin is immutable, and a retried proposal must NOT jump the inbox
      // queue (created_at stays the original propose time). updated_at is
      // bumped to now() so the inbox ORDER BY updated_at reflects the most
      // recent touch without reordering on created_at. No journal.proposed
      // re-emit: the business fact 'a proposal exists' already happened (the
      // Idempotency-Key replay path is separately covered by the dispatch
      // stored-response short-circuit).
      //
      // A4 (§4.7): compute attachment_count + no_underlag warning on the upsert
      // path too — the caller may have uploaded underlag between the original
      // propose and this edit, so the count is freshly computed each time.
      await linkSourceAttachment(companyId, source_attachment_id, proposalId);
      const attachmentCount = await attachmentCountForProposal(companyId, proposalId);
      const upWarnings = buildProposeWarnings(warnings, attachmentCount);
      // Persist the recomputed warnings so the inbox review surface can
      // render inline warning icons without re-deriving them at read time.
      await exec(
        `UPDATE journal_proposals SET warnings = @warnings
         WHERE company_id = @companyId AND proposal_id = @proposalId`,
        { warnings: JSON.stringify(upWarnings), companyId, proposalId }
      );
      return { proposalId, warnings: upWarnings, attachment_count: attachmentCount };
    }
    // 0 rows: either no row yet, another actor's row, or a non-proposed status.
    const existing = await query(
      `SELECT status, created_by FROM journal_proposals
       WHERE company_id = @companyId AND proposal_id = @proposalId`,
      { companyId, proposalId }
    );
    if (existing.length > 0) {
      const row = existing[0];
      // Cannot touch another actor's proposal.
      if (String(row.created_by) !== String(proposer)) {
        throw Object.assign(new Error('Cannot upsert a proposal owned by another actor'), { code: 'FORBIDDEN' });
      }
      // Can only upsert a still-'proposed' row (posted/rejected are terminal).
      throw Object.assign(te('Cannot upsert a proposal in status \'{status}\' (only \'proposed\' is editable)', { status: row.status }), { code: 'INVALID_STATUS' });
    }
    // proposalId supplied but no existing row → first creation with a
    // caller-chosen id. Insert + emit (same as the no-proposalId path).
  }

  const newProposalId = proposalId || uuid();
  await linkSourceAttachment(companyId, source_attachment_id, newProposalId);
  const attachmentCount = await attachmentCountForProposal(companyId, newProposalId);
  const proposeWarnings = buildProposeWarnings(warnings, attachmentCount);
  await bulkInsert('journal_proposals', [{
    company_id: companyId,
    proposal_id: newProposalId,
    journal_id: journalId || null,
    date: minDate,
    reference: reference || null,
    description: description || null,
    source,
    lines: linesJson,
    status: 'proposed',
    batch_id: null,
    created_by: proposer,
    request_id: requestId || null,
    reviewed_by: null,
    reviewed_at: null,
    review_note: null,
    warnings: JSON.stringify(proposeWarnings),
    source_transaction_id: source_transaction_id || null,
    match_meta: _match_meta ? JSON.stringify(_match_meta) : null,
    created_at: now,
    updated_at: now,
  }]);

  // Emit journal.proposed ONLY on INSERT. Payload is a compact snapshot.
  await emitEvent(ctx, 'journal.proposed', 'proposal', newProposalId, {
    proposalId: newProposalId,
    date: minDate,
    reference: reference || null,
    description: description || null,
    lineCount: enrichedLines.length,
    totalDebit: Math.round(enrichedLines.reduce((s, l) => s + Number(l.debit || 0), 0) * 100) / 100,
    currency: enrichedLines[0].currency,
    source,
  });

  // A4 (§4.7): attachment_count + no_underlag warning already computed above
  // (before the INSERT) so the persisted warnings column is populated.
  // attachment_count is included in the response so the caller (and the
  // review surface) knows the source-document state without a second round-trip.
  return { proposalId: newProposalId, warnings: proposeWarnings, attachment_count: attachmentCount };
}

/** What goes with a suggestion to its voucher: documents, the statement's confirmation, the journal chosen. */
async function followProposal(db, { companyId, proposalId, batchId, matchMeta, lines, chosenJournalId }) {
  await db.exec(
    `UPDATE attachments SET entity_type='journal', entity_id=@batchId
     WHERE company_id=@companyId AND entity_type='journal_proposal' AND entity_id=@proposalId`,
    { batchId, companyId, proposalId }
  );
  // Linked documents (the statement a bank line came from) follow too.
  await db.exec(
    `UPDATE attachment_links SET entity_type='journal', entity_id=@batchId
     WHERE company_id=@companyId AND entity_type='journal_proposal' AND entity_id=@proposalId`,
    { batchId, companyId, proposalId }
  );

  // Transfer matching (2026-12-08): a proposal made from a bank statement
  // is confirmed by that statement — its entry is cleared on the
  // statement's account, and on any other account whose statement line was
  // linked to it (also_clears), so a later statement line can't book it
  // again.
  {
    const clearOn = Array.from(new Set([
      ...(matchMeta && matchMeta.statement_account ? [matchMeta.statement_account] : []),
      ...((matchMeta && matchMeta.also_clears) || []),
    ])).filter((a) => lines.some((l) => l.account_code === a));
    for (const account of clearOn) {
      await db.exec(
        `INSERT INTO reconciliations (company_id, batch_id, account_code, cleared_at, cleared_by)
         VALUES (@companyId, @batchId, @account, NOW(), 'statement') ON CONFLICT DO NOTHING`,
        { companyId, batchId, account });
    }
  }
  // A journal chosen for a statement line is remembered for that account:
  // the account's next statement proposes into it.
  if (chosenJournalId && matchMeta && matchMeta.statement_account) {
    const key = 'statement_journal:' + matchMeta.statement_account;
    await db.exec(`DELETE FROM settings WHERE company_id = @companyId AND "key" = @key`, { companyId, key });
    await db.exec(`INSERT INTO settings (company_id, "key", "value", updated_at) VALUES (@companyId, @key, @val, now())`,
      { companyId, key, val: chosenJournalId });
  }
}

/**
 * Approving a customer's payment or refund from the bank file: the plan is run
 * by receipts.js, and the suggestion follows in the same transaction.
 */
async function approveReceipt(ctx, { proposal, matchMeta, lines, chosenJournalId, note, reviewer }) {
  const { companyId } = ctx, proposalId = proposal.proposal_id, { run, sameVoucher } = require('./bank-receipts');
  const { batchId } = await run({ ...ctx, userEmail: reviewer }, matchMeta.receipt, {
    journalId: chosenJournalId || proposal.journal_id || null,
    expect: (now) => { if (!sameVoucher(lines, now)) throw Object.assign(new Error('What is open has changed since this was suggested. Reject it and import the bank line again.'), { code: 'CONFLICT' }); },
    alongside: async (db, batch) => {
      const claim = await db.query(`UPDATE journal_proposals SET status = 'posted', reviewed_by = @reviewer, reviewed_at = @now, review_note = @note, batch_id = @batch
        WHERE company_id = @companyId AND proposal_id = @proposalId AND status = 'proposed' RETURNING proposal_id`, { companyId, proposalId, reviewer, note: note || null, batch, now: new Date().toISOString() });
      if (!claim.length) throw Object.assign(new Error('This suggestion has just been approved or rejected'), { code: 'INVALID_STATUS' });
      await followProposal(db, { companyId, proposalId, batchId: batch, matchMeta, lines, chosenJournalId });
    },
  });
  const [v] = await query(`SELECT MAX(reference) AS reference, COUNT(*) AS n FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId`, { companyId, batchId });
  await emitEvent(ctx, 'journal.approved', 'proposal', proposalId, { proposalId, batchId, reference: v.reference, lineCount: Number(v.n), reviewedBy: reviewer });
  try { await recordMatchingOutcome(ctx, proposal, lines, 'approved_unedited'); } catch (e) { console.error(`matching_history.record failed on approve ${proposalId}: ${e.message}`); }
  return { posted: true, proposalId, batchId, reference: v.reference, lineCount: Number(v.n) };
}

/**
 * journal.approve — proposed→posted. Re-validates (period lock, account
 * windows, balance) then posts via postJournalBatch with createdByEmail = the
 * approving human (journal_entries.created_by shows the HUMAN poster). Stamps
 * reviewed_by/at/note + batch_id on the proposal. Emits journal.approved
 * (journal.posted comes from postJournalBatch). Idempotent at dispatch level.
 */
async function approveProposal(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { proposalId, note } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });
  // The journal the voucher is numbered in, chosen at approval (2026-12-08;
  // it silently defaulted to MISC). Must be an active journal of the company.
  let chosenJournalId = null;
  if (body.journalId) {
    const j = await query(`SELECT journal_id FROM journals WHERE company_id = @companyId AND journal_id = @jid AND active = true LIMIT 1`,
      { companyId, jid: body.journalId });
    if (!j.length) throw Object.assign(te('Journal {journalId} does not exist or is inactive', { journalId: body.journalId }), { code: 'INVALID_INPUT' });
    chosenJournalId = j[0].journal_id;
  }

  // Phase A hardening: the initial SELECT is kept for error fidelity (NOT_FOUND
  // / INVALID_STATUS return the EXACT same messages as before). It is NOT the
  // authorization to post — that authorization is the atomic claim below. Two
  // concurrent approves used to both pass this check and double-post; the claim
  // makes the second one lose the race and surface INVALID_STATUS instead.
  const rows = await query(
    `SELECT proposal_id, journal_id, date, reference, description, source, lines, status, created_by,
            match_meta, source_transaction_id
     FROM journal_proposals WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
  const proposal = rows[0];
  if (String(proposal.status) !== 'proposed') {
    throw Object.assign(te('Cannot approve a proposal in status \'{status}\' (only \'proposed\' can be approved)', { status: proposal.status }), { code: 'INVALID_STATUS' });
  }

  // Re-validate at approve time: period locks and account active windows can
  // shift while a proposal sits. A proposal valid Monday must not post into a
  // period locked Tuesday. Runs the validation part of enrichAndValidate on the
  // stored enriched lines; a period-locked failure surfaces PERIOD_LOCKED
  // (throwValidation), the same code journal.post would give.
  // Phase A hardening: revalidation runs BEFORE any state mutation so a
  // locked-period failure leaves zero footprint (no posted status, no batch).
  let enrichedLines;
  try { enrichedLines = JSON.parse(proposal.lines); }
  catch { throw Object.assign(new Error('Proposal lines are not valid JSON'), { code: 'CONFLICT' }); }
  const revalidation = await validateJournalBatch(companyId, enrichedLines);
  if (!revalidation.valid) throwValidation(revalidation);

  // bank-match-bill-settlement-spec.md §4.4/Thread D: a bank-match proposal
  // that tags a foreign-currency bill but is missing required FX setup (no
  // FX Gain/Loss account, or the bill has no valid booking fx_rate) must be
  // refused at approve time rather than posted incomplete or guessed at —
  // checked before any state mutation, same as the revalidation above.
  let matchMeta = null;
  try { matchMeta = proposal.match_meta ? JSON.parse(proposal.match_meta) : null; } catch (e) { matchMeta = null; }
  if (matchMeta && matchMeta.settlement && matchMeta.settlement.blocked) {
    throw Object.assign(new Error(matchMeta.settlement.blockedReason || 'Bank-match settlement is missing required FX setup — cannot approve.'), { code: 'VALIDATION' });
  }

  // A bank match suggested earlier may be stale: its bill paid manually,
  // voided, or settled by another match since. Approving it then paid the
  // bill twice (bank review, 2026-12-07). Every tagged bill must still be open
  // with enough outstanding — checked before anything is written.
  await assertTaggedBillsOpen(companyId, enrichedLines);

  // D3: same 'anonymous' fallback doctrine as proposeEntry (created_by NOT NULL
  // there; here it keeps attribution consistent under install-level trust).
  const reviewer = userEmail || 'anonymous';
  if (matchMeta && matchMeta.receipt) return approveReceipt(ctx, { proposal, matchMeta, lines: enrichedLines, chosenJournalId, note, reviewer });

  // Phase A hardening — ATOMIC CLAIM. A single UPDATE...RETURNING transitions
  // proposed→posted AND stamps the reviewer triple in one statement; the
  // WHERE status='proposed' guard is the race-decider. If 0 rows come back, we
  // lost the race (or the row vanished) — re-read for exact error fidelity.
  const now = new Date().toISOString();
  const claim = await query(
    `UPDATE journal_proposals
     SET status='posted', reviewed_by=@reviewedBy, reviewed_at=@now, review_note=@note
     WHERE company_id=@companyId AND proposal_id=@proposalId AND status='proposed'
     RETURNING proposal_id`,
    { reviewedBy: reviewer, now, note: note || null, companyId, proposalId });
  if (claim.length === 0) {
    // Lost a race between the SELECT above and the claim — re-read for error fidelity.
    const cur = await query(`SELECT status FROM journal_proposals WHERE company_id=@companyId AND proposal_id=@proposalId`, { companyId, proposalId });
    if (cur.length === 0) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
    throw Object.assign(te('Cannot approve a proposal in status \'{value}\' (only \'proposed\' can be approved)', { value: cur[0].status }), { code: 'INVALID_STATUS' });
  }

  // Post via the shared core. created_by = the approving human (R5: the ledger
  // row shows the human poster; the agent origin lives on the proposal + audit).
  // Phase A hardening: postJournalBatch is wrapped so a posting failure (e.g. a
  // reference sequence gone missing) rolls the claim back instead of leaving the
  // proposal stuck status='posted' with no batch.
  let postResult;
  const appliedSettlements = [];
  try {
    postResult = await postJournalBatch(ctx, {
      enrichedLines,
      journalId: chosenJournalId || proposal.journal_id || null,
      createdByEmail: reviewer,
      source: 'proposal',
      description: proposal.description,
    });
    // A4 (§4.7): re-point the proposal's bound attachments to the posted
    // batch — metadata only (blob storage paths do NOT move; the opaque
    // storage keys stay). Runs inside the same compensating-rollback wrapper
    // as the post so a failure here (or a post failure) rolls the claim back
    // to 'proposed' and leaves attachments bound to the proposal.
    await followProposal({ exec }, { companyId, proposalId, batchId: postResult.batchId, matchMeta, lines: enrichedLines, chosenJournalId });

    // bank-match-bill-settlement-spec.md §3/§2.3: settle any bill(s) this
    // batch's lines are tagged against (bill_id set by bank.match's Tier 2,
    // §2.1/§4.4). This is NOT a call to settleBillPayment/
    // settleMultiBillPayment — the journal entry was already posted above
    // by postJournalBatch, and calling either would post a second,
    // duplicate entry. Only applies amount_paid/status + writes
    // payments, via the same non-journal-posting helper those
    // functions use for that half of their work. Runs inside this same try
    // block so a failure here rolls back the just-posted batch too, via
    // the existing catch below.
    // Two-phase (issue #301 made 1:N settlement real): compute every bill's
    // settlement first (reads only), then apply them, recording each bill's
    // prior amount_paid/status in appliedSettlements so the catch below can
    // undo bills already written if a later write fails — the compensating
    // counterpart of the journal-batch delete. Events are emitted only once
    // every bill has been applied.
    const settledBillIds = Array.from(new Set(enrichedLines.filter((l) => l.bill_id).map((l) => l.bill_id)));
    if (settledBillIds.length) {
      const { applyBillSettlement } = require('./settlement');
      const round4 = (n) => Math.round(n * 10000) / 10000;
      const companyRows = await query(`SELECT currency FROM v_companies_latest WHERE company_id=@companyId LIMIT 1`, { companyId });
      const homeCurrency = companyRows[0]?.currency || 'USD';
      const plan = [];
      for (const settledBillId of settledBillIds) {
        const linesForBill = enrichedLines.filter((l) => l.bill_id === settledBillId);
        const billRows = await query(
          `SELECT amount, amount_home, amount_paid, status, currency, fx_rate, ap_account, booked_at, cash_lines, COALESCE(doc_type, 'bill') AS doc_type FROM bills WHERE company_id=@companyId AND bill_id=@settledBillId LIMIT 1`,
          { companyId, settledBillId }
        );
        if (!billRows.length) continue; // bill gone — best effort, matches voidBillPayment's own precedent
        const bill = billRows[0];
        // Supplier refund against a credit note (credit-notes spec §6): the
        // AP line is a credit tagged to the credit note; what was refunded
        // is that credit (home currency; refunds are matched at home only).
        if (bill.doc_type === 'credit_note') {
          const apL = linesForBill.find((l) => l.account_code === bill.ap_account);
          const refunded = apL ? round4(Number(apL.credit) - Number(apL.debit)) : 0;
          if (!(refunded > 0)) continue;
          const newPaidR = round4(Number(bill.amount_paid) + refunded);
          plan.push({ settledBillId, bill, isForeign: false, newAmountPaid: newPaidR,
            newStatus: newPaidR >= Number(bill.amount) - 0.005 ? 'paid' : 'posted',
            amountForeign: null, bankAmount: refunded, date: apL.date, direction: 'in' });
          continue;
        }
        // Cash method, unbooked bill (cash-method spec §5): the proposal
        // books the bill's cost lines, not an AP line — what was paid is the
        // sum of the lines tagged to it (home currency; phase 1 matches
        // home-currency bills only).
        if (!bill.booked_at && bill.cash_lines) {
          const paid = round4(linesForBill.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
          if (!(paid > 0)) continue;
          // A foreign bill's proposal carries the bill-currency amount it
          // settles (cash_settled_foreign, set by bank.js); home bills settle
          // what was paid.
          const foreignSettled = linesForBill.reduce((s, l) => s + (Number(l.cash_settled_foreign) || 0), 0);
          const isForeignC = !!(bill.currency && bill.currency !== homeCurrency);
          const settledC = isForeignC && foreignSettled > 0 ? round4(foreignSettled) : paid;
          const newAmountPaidC = round4(Number(bill.amount_paid) + settledC);
          plan.push({ settledBillId, bill, isForeign: isForeignC, newAmountPaid: newAmountPaidC,
            newStatus: newAmountPaidC >= Number(bill.amount) - 0.005 ? 'paid' : 'posted',
            amountForeign: isForeignC ? settledC : null, bankAmount: paid, date: linesForBill[0].date });
          continue;
        }
        // The AP-side line carries the amount at booking rate (home
        // currency) — settledBooked in buildAllocationLines terms. Any
        // sibling FX gain/loss (or #303 discount/VAT) line shares the same
        // bill_id but is not the settled amount.
        const apLineForBill = linesForBill.find((l) => l.account_code === bill.ap_account) || linesForBill[0];
        const settledBooked = round4(Number(apLineForBill.debit) - Number(apLineForBill.credit));
        if (!(settledBooked > 0)) continue; // credit-side/inflow against a bill — not modeled, leave untouched
        // payments.amount is the total bank-currency movement for this
        // bill: the sum of every line tagged to it.
        const bankAmount = round4(linesForBill.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));

        const isForeign = !!(bill.currency && bill.currency !== homeCurrency);
        let newAmountPaid, newStatus, amountForeign;
        if (isForeign) {
          const bookingRate = Number(bill.fx_rate) || 1;
          const settledForeign = round4(settledBooked / bookingRate);
          newAmountPaid = round4(Number(bill.amount_paid) + settledForeign);
          // Worked back from whole öre: a hair off the bill's amount is all of it.
          if (Math.abs(newAmountPaid - Number(bill.amount)) < 0.01) newAmountPaid = Number(bill.amount);
          // 'partial' is no longer a stored status (2026-09-15) — a
          // partly-settled bill stays 'posted'; amount_paid carries the
          // outstanding amount.
          newStatus = newAmountPaid >= Number(bill.amount) - 0.005 ? 'paid' : 'posted';
          amountForeign = settledForeign;
        } else {
          newAmountPaid = round4(Number(bill.amount_paid) + settledBooked);
          newStatus = newAmountPaid >= Number(bill.amount_home) - 0.005 ? 'paid' : 'posted';
          amountForeign = null;
        }
        plan.push({ settledBillId, bill, isForeign, newAmountPaid, newStatus, amountForeign, bankAmount, date: apLineForBill.date });
      }

      for (const p of plan) {
        appliedSettlements.push({ billId: p.settledBillId, amountPaid: p.bill.amount_paid, status: p.bill.status });
        await applyBillSettlement({
          companyId, billId: p.settledBillId, newAmountPaid: p.newAmountPaid, newStatus: p.newStatus,
          bankAmount: p.bankAmount, amountForeign: p.amountForeign,
          batchId: postResult.batchId, date: p.date, method: 'bank_match', paymentReference: null,
          direction: p.direction || 'out',
        });
      }
      for (const p of plan) {
        await emitEvent(ctx, 'payment.recorded', 'payment', p.settledBillId, {
          billId: p.settledBillId, amount: p.isForeign ? p.amountForeign : p.bankAmount, currency: p.bill.currency,
          method: 'bank_match', date: p.date, status: p.newStatus,
        });
      }
    }
  } catch (postErr) {
    // Compensating rollback. If postJournalBatch succeeded (postResult set)
    // but the A4 re-point failed, delete the just-posted ledger rows so no
    // orphan batch lingers — then restore the proposal to 'proposed'. The
    // batch_id IS NULL guard ensures we only touch rows that haven't been
    // finalized (batch_id is stamped only after this block succeeds).
    // Undo any bill settlements already applied (two-phase loop above):
    // restore each bill's prior amount_paid/status and drop this batch's
    // payment rows, so a mid-loop failure can't leave some bills paid
    // against a journal batch that is about to be deleted.
    if (postResult && appliedSettlements.length) {
      for (const a of appliedSettlements) {
        try {
          await exec(`UPDATE bills SET amount_paid=@amountPaid, status=@status WHERE company_id=@companyId AND bill_id=@billId`,
            { amountPaid: a.amountPaid, status: a.status, companyId, billId: a.billId });
        } catch (bErr) {
          console.error(`CRITICAL: approve settlement rollback failed for bill ${a.billId} (proposal ${proposalId}):`, bErr.message);
        }
      }
      try {
        await exec(`DELETE FROM payments WHERE company_id=@companyId AND batch_id=@batchId`, { companyId, batchId: postResult.batchId });
      } catch (pErr) {
        console.error(`CRITICAL: approve payments cleanup failed for batch ${postResult.batchId}:`, pErr.message);
      }
    }
    if (postResult) {
      try {
        await withTransaction(async (tx) => {
          for (const t of ['voucher_lines', 'vouchers']) {
            await tx.exec(`DELETE FROM ${t} WHERE company_id=@companyId AND batch_id=@batchId`, { companyId, batchId: postResult.batchId });
          }
        });
      } catch (delErr) {
        console.error(`CRITICAL: approve ledger cleanup failed for proposal ${proposalId} (batch ${postResult.batchId}):`, delErr.message);
      }
    }
    try {
      await exec(`UPDATE journal_proposals SET status='proposed', reviewed_by=NULL, reviewed_at=NULL, review_note=NULL WHERE company_id=@companyId AND proposal_id=@proposalId AND status='posted' AND batch_id IS NULL`, { companyId, proposalId });
    } catch (rbErr) {
      console.error(`CRITICAL: approve rollback failed for proposal ${proposalId} — row may be stuck status='posted' with batch_id NULL:`, rbErr.message);
    }
    throw postErr;
  }
  const { batchId, reference, lineCount } = postResult;

  // Finalize batch_id — the claim set status+reviewer; batch_id is stamped once
  // the post succeeded, so a rolled-back approve never carries a dangling batch_id.
  await exec(
    `UPDATE journal_proposals SET batch_id=@batchId WHERE company_id=@companyId AND proposal_id=@proposalId`,
    { batchId, companyId, proposalId }
  );

  // Emit journal.approved (journal.posted came from postJournalBatch).
  await emitEvent(ctx, 'journal.approved', 'proposal', proposalId, {
    proposalId,
    batchId,
    reference,
    lineCount,
    reviewedBy: reviewer,
  });

  // ── §1: Record outcome in matching_history ────────────────────────────────
  // Learning-store write attributed to the human who acted, same pattern as
  // retirement-on-reject (§10.5). Does not block the return on failure —
  // matching_history is a learning aid, not a ledger mutation.
  try {
    await recordMatchingOutcome(ctx, proposal, enrichedLines, 'approved_unedited');
  } catch (e) {
    console.error(`matching_history.record failed on approve ${proposalId}: ${e.message}`);
  }

  // ── §3.1: Crystallization on unedited tier-4 approval ─────────────────────
  // If this was a tier-4 (LLM) proposal approved unedited, suggest a mapping
  // rule so future occurrences match at tier 1 instead of hitting the LLM.
  try {
    await crystallizeMappingSuggestion(ctx, proposal, enrichedLines);
  } catch (e) {
    console.error(`mapping.suggest (crystallization) failed on approve ${proposalId}: ${e.message}`);
  }

  return {
    posted: true, proposalId, batchId, reference, lineCount,
    // 2026-08-02 doctrine: proposal without journal_id → defaulted to MISC — warn.
    ...(postResult.defaultedToMisc
      ? { warnings: [`Proposal had no journal — posted under default journal MISC (reference ${reference})`] }
      : {}),
  };
}

/**
 * journal.reject — proposed→rejected (terminal, never deleted). note is
 * REQUIRED (the agent reads the reason via event.list and re-proposes
 * corrected). Stamps the reviewer triple. Emits journal.rejected (payload
 * carries the note). Idempotent at dispatch level.
 */
/**
 * Refuse to approve a proposal whose tagged bills can no longer take the
 * settlement: not 'posted' any more (paid, void, rejected, draft), or the
 * amount the proposal settles exceeds what is still outstanding. Mirrors the
 * settlement plan in approveProposal (AP line at booking rate; cash-method
 * and credit-note lines only need the bill to be open).
 */
async function assertTaggedBillsOpen(companyId, lines) {
  const ids = Array.from(new Set(lines.filter((l) => l.bill_id).map((l) => l.bill_id)));
  if (!ids.length) return;
  const co = await query(`SELECT currency FROM v_companies_latest WHERE company_id=@companyId LIMIT 1`, { companyId });
  const homeCurrency = co[0]?.currency || 'USD';
  const r4 = (n) => Math.round(n * 10000) / 10000;
  for (const billId of ids) {
    const rows = await query(
      `SELECT vendor_ref, partner_name, status, amount, amount_home, amount_paid, currency, fx_rate, ap_account, booked_at, cash_lines, COALESCE(doc_type, 'bill') AS doc_type
       FROM bills WHERE company_id=@companyId AND bill_id=@billId ORDER BY created_at DESC LIMIT 1`,
      { companyId, billId });
    const label = rows.length ? `${rows[0].partner_name || ''} ${rows[0].vendor_ref || ''}`.trim() : billId;
    if (!rows.length || rows[0].status !== 'posted') {
      throw Object.assign(new Error(`Bill ${label} is ${rows.length ? (rows[0].status === 'paid' ? 'already paid' : rows[0].status) : 'gone'} — this match is out of date. Reject it and match the bank line again.`),
        { code: 'CONFLICT', details: { billId } });
    }
    const bill = rows[0];
    if (bill.doc_type === 'credit_note' || (!bill.booked_at && bill.cash_lines)) continue;
    const ap = lines.find((l) => l.bill_id === billId && l.account_code === bill.ap_account);
    if (!ap) continue;
    const booked = r4(Number(ap.debit) - Number(ap.credit));
    if (!(booked > 0)) continue;
    const isForeign = !!(bill.currency && bill.currency !== homeCurrency);
    const settles = isForeign ? r4(booked / (Number(bill.fx_rate) || 1)) : booked;
    const outstanding = r4((isForeign ? Number(bill.amount) : Number(bill.amount_home)) - Number(bill.amount_paid));
    if (settles > outstanding + 0.01) {
      throw Object.assign(te('Bill {label} has {outstanding} {currency} outstanding, but this match settles {settles} — it is out of date. Reject it and match the bank line again.', { label, outstanding: outstanding.toFixed(2), currency: bill.currency, settles: settles.toFixed(2) }),
        { code: 'CONFLICT', details: { billId, outstanding, settles } });
    }
  }
}

async function rejectProposal(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { proposalId, note } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });
  if (!note || String(note).trim() === '') {
    throw Object.assign(new Error('note is required to reject a proposal (the agent reads the reason and re-proposes corrected)'), { code: 'INVALID_INPUT' });
  }

  // Read the proposal for matching_history (§1) — the claim below is the
  // race-decider, but we need description/lines/match_meta for the learning
  // store write. If the proposal is already terminal we still surface the
  // exact error via the claim.
  const preRows = await query(
    `SELECT proposal_id, description, lines, source, match_meta
     FROM journal_proposals WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  const proposal = preRows.length > 0 ? preRows[0] : null;

  // D3: same 'anonymous' fallback doctrine as proposeEntry/approve — keeps
  // attribution consistent under install-level trust.
  const reviewer = userEmail || 'anonymous';

  // Phase A hardening — ATOMIC CLAIM. A single conditional UPDATE...RETURNING
  // transitions proposed→rejected and stamps the reviewer triple; the
  // WHERE status='proposed' guard is the race-decider. On 0 rows re-read to
  // distinguish NOT_FOUND vs INVALID_STATUS with the existing exact messages.
  const now = new Date().toISOString();
  const claim = await query(
    `UPDATE journal_proposals
     SET status='rejected', reviewed_by=@reviewedBy, reviewed_at=@now, review_note=@note
     WHERE company_id=@companyId AND proposal_id=@proposalId AND status='proposed'
     RETURNING proposal_id`,
    { reviewedBy: reviewer, now, note: String(note), companyId, proposalId });
  if (claim.length === 0) {
    const cur = await query(`SELECT status FROM journal_proposals WHERE company_id=@companyId AND proposal_id=@proposalId`, { companyId, proposalId });
    if (cur.length === 0) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
    throw Object.assign(te('Cannot reject a proposal in status \'{value}\' (only \'proposed\' can be rejected)', { value: cur[0].status }), { code: 'INVALID_STATUS' });
  }

  // Emit journal.rejected — payload carries the note so the agent reads the
  // reason via event.list and re-proposes corrected.
  await emitEvent(ctx, 'journal.rejected', 'proposal', proposalId, {
    proposalId,
    reviewedBy: reviewer,
    note: String(note),
  });

  // ── §1: Record outcome in matching_history ────────────────────────────────
  try {
    if (proposal) {
      let rejectedLines = null;
      try { rejectedLines = JSON.parse(proposal.lines); } catch { /* unparseable */ }
      await recordMatchingOutcome(ctx, proposal, rejectedLines, 'rejected');
    }
  } catch (e) {
    console.error(`matching_history.record failed on reject ${proposalId}: ${e.message}`);
  }

  return { rejected: true, proposalId };
}

/**
 * journal.proposal.correct — audit-link a rejected proposal to the batch that
 * corrected it. Correct & Resubmit does NOT revise or repost through the
 * proposal — the human enters a fresh, correct journal_entries batch via
 * journal.post (journal-voucher.js's `?correct=` mode), and this call runs
 * AFTER that post succeeds, purely to (a) stamp the audit link back onto the
 * rejected proposal and (b) feed the corrected lines into the same
 * crystallization pipeline journal.approve uses (§3.1), so a human's fix
 * teaches the mapping-suggestion learner exactly like an unedited approval
 * would. Idempotent: a retry with the same batchId is a no-op success; a
 * second distinct batchId is rejected — a rejected proposal is corrected once.
 */
async function recordProposalCorrection(ctx) {
  const { companyId, body } = ctx;
  const { proposalId, batchId } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });
  if (!batchId) throw Object.assign(new Error('batchId required'), { code: 'INVALID_INPUT' });

  // Don't trust an arbitrary batchId into the audit trail unchecked — verify
  // it actually exists (the caller only invokes this right after journal.post
  // succeeds, but the check costs nothing and closes the gap).
  const batchRows = await query(
    `SELECT 1 FROM journal_entries WHERE company_id = @companyId AND batch_id = @batchId LIMIT 1`,
    { companyId, batchId }
  );
  if (batchRows.length === 0) throw Object.assign(new Error('batch not found'), { code: 'NOT_FOUND' });

  // Atomic claim — succeeds on first correction, or a same-batch retry.
  const claim = await query(
    `UPDATE journal_proposals SET corrected_by_batch_id = @batchId
     WHERE company_id = @companyId AND proposal_id = @proposalId AND status = 'rejected'
       AND (corrected_by_batch_id IS NULL OR corrected_by_batch_id = @batchId)
     RETURNING proposal_id`,
    { companyId, proposalId, batchId }
  );
  if (claim.length === 0) {
    const cur = await query(
      `SELECT status, corrected_by_batch_id FROM journal_proposals WHERE company_id = @companyId AND proposal_id = @proposalId`,
      { companyId, proposalId }
    );
    if (cur.length === 0) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
    if (cur[0].status !== 'rejected') {
      throw Object.assign(te('Cannot correct a proposal in status \'{value}\' (only \'rejected\' can be corrected)', { value: cur[0].status }), { code: 'INVALID_STATUS' });
    }
    throw Object.assign(te('Proposal already corrected by a different batch ({value})', { value: cur[0].corrected_by_batch_id }), { code: 'INVALID_STATUS' });
  }

  // ── Crystallization, same pipeline as approve (§3.1) ──────────────────────
  // Non-fatal — a learning-store write, not a ledger mutation (same doctrine
  // as the try/catch around this call in approveProposal).
  try {
    const proposalRows = await query(
      `SELECT proposal_id, description, match_meta FROM journal_proposals
       WHERE company_id = @companyId AND proposal_id = @proposalId`,
      { companyId, proposalId }
    );
    if (proposalRows.length > 0) {
      const correctedLines = await query(
        `SELECT account_code, debit, credit, vat_code FROM journal_entries
         WHERE company_id = @companyId AND batch_id = @batchId`,
        { companyId, batchId }
      );
      await crystallizeMappingSuggestion(ctx, proposalRows[0], correctedLines);
    }
  } catch (e) {
    console.error(`mapping.suggest (crystallization) failed on correct ${proposalId}: ${e.message}`);
  }

  return { corrected: true, proposalId, batchId };
}

/**
 * journal.proposal.list — queue data for the company. Viewer, non-mutating.
 * Params: status (default 'proposed'), limit (default 100). Ordered by date
 * DESC then updated_at DESC (newest work first — updated_at, NOT created_at,
 * so an idempotent upsert/re-propose does not jump the inbox queue: created_at
 * is immutable but updated_at reflects the most recent touch).
 *
 * The SQL lives in the shared `queryProposals` helper (also used by the A5
 * inbox.list aggregator, §10.3) so there is ONE proposal-list query — no
 * duplicated SQL. `includeLines` opts into the `lines` JSON column (inbox
 * needs it to compute the item `amount` = sum of line debits); the default
 * keeps journal.proposal.list's response shape byte-identical for its
 * existing callers (no `lines` field).
 */
async function queryProposals(companyId, { status, limit, includeLines = false } = {}) {
  const baseCols = `jp.proposal_id, jp.journal_id, jp.date, jp.reference, jp.description, jp.source, jp.status,
            jp.batch_id, jp.created_by, jp.request_id, jp.reviewed_by, jp.reviewed_at, jp.review_note, jp.created_at,
            jp.updated_at,
            jp.warnings,
            COALESCE(a.cnt, 0) AS attachment_count`;
  const cols = includeLines ? baseCols + ', jp.lines, jp.match_meta' : baseCols;
  return query(
    `SELECT ${cols}
     FROM journal_proposals jp
     LEFT JOIN (
       SELECT company_id, entity_id, count(*) AS cnt FROM (
         SELECT company_id, entity_id FROM attachments WHERE entity_type = 'journal_proposal'
         UNION ALL
         -- a linked document (e.g. the bank statement the line came from)
         SELECT company_id, entity_id FROM attachment_links WHERE entity_type = 'journal_proposal'
       ) GROUP BY company_id, entity_id
     ) a ON a.company_id = jp.company_id AND a.entity_id = jp.proposal_id
     WHERE jp.company_id = @companyId AND jp.status = @status
     ORDER BY jp.date DESC, jp.updated_at DESC
     LIMIT @limit`,
    { companyId, status, limit }
  );
}

async function listProposals(ctx) {
  const { companyId, body } = ctx;
  const status = body.status && String(body.status).trim() !== '' ? String(body.status).trim() : 'proposed';
  const rawLimit = Number(body.limit);
  const limit = (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.min(Math.floor(rawLimit), 1000) : 100;

  return queryProposals(companyId, { status, limit });
}

/**
 * journal.proposal.get — one proposal incl. parsed enriched lines, proposer,
 * request_id, review triple. Viewer, non-mutating.
 */
async function getProposal(ctx) {
  const { companyId, body } = ctx;
  const { proposalId } = body;
  if (!proposalId) throw Object.assign(new Error('proposalId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT proposal_id, journal_id, date, reference, description, source, lines, status,
            batch_id, created_by, request_id, reviewed_by, reviewed_at, review_note, created_at
     FROM journal_proposals
     WHERE company_id = @companyId AND proposal_id = @proposalId`,
    { companyId, proposalId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
  const row = rows[0];
  // Parse the enriched-lines JSON for the client (the stored row shape).
  let lines = null;
  try { lines = JSON.parse(row.lines); } catch { lines = null; }
  const { lines: _omit, ...rest } = row;
  return { ...rest, lines };
}

// ── §1: matching_history.record helper ──────────────────────────────────────
// Called from approveProposal/rejectProposal. Assembles the fields from the
// stored proposal + match_meta and inserts directly into matching_history.
// This is a learning-store write, not a dispatchAction — same category as
// auditLog (a side effect of the human's action, attributed to the human).
async function recordMatchingOutcome(ctx, proposal, approvedLines, outcome) {
  const { companyId, userEmail } = ctx;

  // Parse match_meta if present
  let meta = null;
  try { meta = proposal.match_meta ? JSON.parse(proposal.match_meta) : null; }
  catch { /* unparseable — no metadata */ }

  if (!meta) return; // no match metadata → nothing to record (manual entry, etc.)

  // Normalize the description pattern (§3.3)
  const pattern = normalizeDescription(proposal.description || '');

  // Extract proposed dimensions from match_meta
  const proposedDimensions = meta.suggested_dimensions || null;

  // Extract approved dimensions from the match_meta's suggested_dimensions
  // (the agent proposed these; approve is currently unedited — no edit path).
  // Fall back to parsing the lines if suggested_dimensions is absent.
  let approvedDimensions = null;
  if (meta.suggested_dimensions) {
    approvedDimensions = meta.suggested_dimensions;
  } else if (approvedLines && Array.isArray(approvedLines)) {
    // Pick the offset account (the non-bank account) — the first line is
    // typically the bank account; the second is the offset.
    const accounts = [...new Set(approvedLines.map((l) => l.account_code).filter(Boolean))];
    // Heuristic: the offset account is the one that isn't the bank account.
    // We can't know the bank account here, so pick the account that appears
    // on the debit side of an outflow or credit side of an inflow — i.e.,
    // the non-dominant account. Simpler: pick the second unique account.
    const account = accounts.length > 1 ? accounts[1] : (accounts[0] || null);
    const vatCode = approvedLines.find((l) => l.vat_code)?.vat_code || null;
    approvedDimensions = { account, vat_code: vatCode, counterparty: null };
  }

  // Compute amount (sum of debits)
  let amount = null;
  if (approvedLines && Array.isArray(approvedLines)) {
    amount = approvedLines.reduce((s, l) => s + Number(l.debit || 0), 0);
  }

  const id = uuid();
  await exec(
    `INSERT INTO matching_history
       (id, company_id, bank_account, description_pattern, counterparty, amount,
        proposed_dimensions, approved_dimensions, source_type, confidence, evidence, outcome)
     VALUES
       (@id, @companyId, @bank_account, @description_pattern, @counterparty, @amount,
        @proposed_dimensions, @approved_dimensions, @source_type, @confidence, @evidence, @outcome)`,
    {
      id,
      companyId,
      bank_account: null,
      description_pattern: pattern || null,
      counterparty: null,
      amount,
      proposed_dimensions: proposedDimensions ? JSON.stringify(proposedDimensions) : null,
      approved_dimensions: approvedDimensions ? JSON.stringify(approvedDimensions) : null,
      source_type: meta.source_type || 'unknown',
      confidence: meta.confidence ? JSON.stringify(meta.confidence) : null,
      evidence: meta.evidence ? JSON.stringify(meta.evidence) : null,
      outcome,
    }
  );
}

// ── §3.1: Crystallization on unedited tier-4 approval ──────────────────────
// When a human approves a tier-4 (LLM) proposal unedited, call mapping.suggest
// so a rule is created for future occurrences. This is a side effect of the
// human's approval — the suggestion surfaces in the inbox as a Class B item.
async function crystallizeMappingSuggestion(ctx, proposal, approvedLines) {
  const { companyId, userEmail } = ctx;

  // Parse match_meta
  let meta = null;
  try { meta = proposal.match_meta ? JSON.parse(proposal.match_meta) : null; }
  catch { /* unparseable */ }

  if (!meta) return;

  // Only crystallize tier-4 LLM proposals (§3.1 step 1)
  if (meta.tier !== 4 && meta.source_type !== 'llm_semantic') return;

  // Determine the approved account — prefer suggested_dimensions from match_meta
  // (the agent's proposed account); fall back to the second unique account in
  // the lines (the offset, not the bank account).
  let account = null;
  if (meta.suggested_dimensions && meta.suggested_dimensions.account) {
    account = meta.suggested_dimensions.account;
  } else if (approvedLines && Array.isArray(approvedLines) && approvedLines.length > 0) {
    const accounts = [...new Set(approvedLines.map((l) => l.account_code).filter(Boolean))];
    account = accounts.length > 1 ? accounts[1] : (accounts[0] || null);
  }
  if (!account) return;

  // Determine the VAT code if present
  const vatCode = (meta.suggested_dimensions && meta.suggested_dimensions.vat_code)
    || (approvedLines && Array.isArray(approvedLines) ? approvedLines.find((l) => l.vat_code)?.vat_code : null)
    || null;

  // Normalize the pattern (§3.3)
  const pattern = normalizeDescription(proposal.description || '');
  if (!pattern) return;

  // Check whether an active rule already exists for this pattern (§3.1 step 4)
  const existingRules = await query(
    `SELECT mapping_id FROM bank_mappings
     WHERE company_id = @companyId AND is_active = true
       AND UPPER(pattern) = UPPER(@pattern)`,
    { companyId, pattern }
  );
  if (existingRules.length > 0) return; // rule exists, nothing to suggest

  // Check whether a pending suggestion already exists (§3.1 step 5)
  const existingSuggestions = await query(
    `SELECT suggestion_id FROM mapping_suggestions
     WHERE company_id = @companyId AND status = 'proposed'
       AND UPPER(description_pattern) = UPPER(@pattern)`,
    { companyId, pattern }
  );
  if (existingSuggestions.length > 0) return; // suggestion exists, don't duplicate

  // Determine the amount_sign from the approved lines (§5)
  const totalDebit = approvedLines.reduce((s, l) => s + Number(l.debit || 0), 0);
  const totalCredit = approvedLines.reduce((s, l) => s + Number(l.credit || 0), 0);
  const amountSign = totalDebit > totalCredit ? 'positive' : 'negative';

  // Insert the suggestion directly (bypasses dispatchAction — same pattern as
  // recordMatchingOutcome: a side effect of the human's action, not a separate
  // agent decision). The suggestion surfaces in the inbox for human approval.
  const suggestionId = uuid();
  const now = new Date().toISOString();
  const evidenceJson = JSON.stringify([{
    type: 'crystallization',
    description: `Tier-4 LLM proposal approved unedited — suggesting rule for future matches`,
    source_proposal_id: proposal.proposal_id,
    source_type: meta.source_type,
    approved_account: account,
  }]);

  await bulkInsert('mapping_suggestions', [{
    company_id: companyId,
    suggestion_id: suggestionId,
    bank_account: null,
    description_pattern: pattern,
    suggested_account: account,
    suggested_vat_code: vatCode,
    suggested_dimensions: null,
    suggested_amount_sign: amountSign,
    suggested_match_type: 'contains',
    evidence: evidenceJson,
    source_proposal_id: proposal.proposal_id,
    status: 'proposed',
    created_by: userEmail || 'anonymous',
    reviewed_by: null,
    reviewed_at: null,
    created_at: now,
  }]);

  // Emit mapping.suggested event so the inbox picks it up
  await emitEvent(ctx, 'mapping.suggested', 'mapping_suggestion', suggestionId, {
    description_pattern: pattern,
    suggested_account: account,
    source_proposal_id: proposal.proposal_id,
  });
}

module.exports = { handleJournal, getNextReference, enrichAndValidate, postJournalBatch, queryProposals, buildProposeWarnings, attachmentCountForProposal };
