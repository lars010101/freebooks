'use strict';
/**
 * freeBooks — Accounts Payable (A/P)
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 *
 * DuckDB simplifications:
 * - Status updates use UPDATE directly (no insert-then-QUALIFY workaround)
 * - No QUALIFY needed — bills table uses direct UPDATE
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const { roundHomeAmounts, r2: homeR2 } = require('./home-amounts');
const { query, exec, bulkInsert } = require('./db');
const { getNextReference } = require('./journal');
const { validateBill } = require('./validation');
const { settleBillPayment, settleMultiBillPayment, applyBillSettlement } = require('./settlement');
const { getRate } = require('./fx');
const { emitEvent } = require('./events');
const { resolveCenters, inheritCenters } = require('./centers');
const { isCashMethod } = require('./accounting-method');
// computeVatSplit removed — bills now use tax-exclusive direct VAT lookup

// Read company-level default AP and expense account codes from the accounts
// table via the account-level Default flag (default_role column) — the
// successor to the legacy default_ap_account / default_expense_account
// settings keys (settings-ux-spec §7 item 1). Returns { ap: '', expense: '' }
// when no account is flagged (blank fallback). db/schema.sql backfills the
// flag from the legacy settings rows for existing companies.
async function getCompanyDefaultAccounts(companyId) {
  const rows = await query(
    `SELECT default_role, account_code
     FROM accounts
     WHERE company_id = @companyId AND default_role IN ('AP', 'Expense')`,
    { companyId }
  );
  const out = { ap: '', expense: '' };
  for (const r of rows) {
    if (r.default_role === 'AP') out.ap = (r.account_code || '').trim();
    if (r.default_role === 'Expense') out.expense = (r.account_code || '').trim();
  }
  return out;
}

// Apply company defaults as fallbacks for bill-level ap_account/expense_account
// and per-line expense_account. Values that are already set are preserved; the
// result may still be blank ('') when neither the bill nor the company specifies
// a value (validation surfaces a clear "required" error in that case).
function applyCompanyDefaults(bill, defaults) {
  if (!bill) return bill;
  if (!bill.ap_account) bill.ap_account = defaults.ap || '';
  if (!bill.expense_account) bill.expense_account = defaults.expense || '';
  if (Array.isArray(bill.lines)) {
    bill.lines.forEach(function (l) {
      if (l && !l.expense_account) l.expense_account = defaults.expense || '';
    });
  }
  return bill;
}

// Read VAT tolerance settings for a company. Returns { flat, pct } where:
//   flat = flat amount in home currency (default 0.50)
//   pct  = percentage of computed VAT, 0.01 = 1% (default 0.01)
// The bill-level stated VAT total is always accepted; a warning is emitted when
// |stated - computed| > max(flat, pct * computed), computed = Σ over standard
// (non-reverse-charge) lines. Redesign 2026-07-26.
async function getVatTolerance(companyId) {
  const rows = await query(
    `SELECT key, value FROM settings WHERE company_id = @companyId AND key IN ('vat_tolerance', 'vat_tolerance_pct')`,
    { companyId }
  );
  let flat = 0.50;
  let pct = 0.01;
  for (const r of rows) {
    const v = parseFloat(r.value);
    if (isNaN(v)) continue;
    if (r.key === 'vat_tolerance') flat = v;
    else if (r.key === 'vat_tolerance_pct') pct = v;
  }
  return { flat, pct };
}

// Shared stated-vs-computed VAT check: createBill (posting) and the Inbox's
// bill-draft items (draftVatWarnings) both use it, so the rule and the
// message live in one place. `code` is set for the per-code surface.
// Returns the warning text, or null when within max(flat, pct × computed).
function statedVatWarning(stated, computed, tolerance, code) {
  const diff = Math.abs(stated - computed);
  if (diff <= Math.max(tolerance.flat, computed * tolerance.pct)) return null;
  return `Stated VAT${code ? ' for ' + code : ''} ${stated.toFixed(2)} differs from computed ${computed.toFixed(2)} by ${diff.toFixed(2)} — verify supplier invoice`;
}

// Stated-VAT warning for saved DRAFT bills (Inbox review queue). Drafts keep
// the stated total in bills.vat_amount (0 = none) and the per-code override
// map in draft_lines JSON (see saveDraftBill). Recomputes the standard
// (non-reverse-charge) VAT from the lines' codes and compares, mirroring
// createBill's two surfaces. Returns Map<bill_id, warning text> holding only
// the drafts that exceed tolerance.
async function draftVatWarnings(companyId, drafts) {
  const out = new Map();
  const parsed = [];
  const codes = new Set();
  for (const d of drafts) {
    let dl = null;
    try { dl = d.draft_lines ? JSON.parse(d.draft_lines) : null; } catch (e) { /* malformed → skip */ }
    const lines = dl ? (Array.isArray(dl) ? dl : (dl.lines || [])) : [];
    const perCode = (dl && !Array.isArray(dl) && dl.vatAmountsStated && typeof dl.vatAmountsStated === 'object') ? dl.vatAmountsStated : {};
    const hasPerCode = Object.keys(perCode).length > 0;
    if (!lines.length || (!hasPerCode && !(Number(d.vat_amount) > 0))) continue;
    lines.forEach(l => { if (l && l.vat_code) codes.add(String(l.vat_code).trim()); });
    parsed.push({ d, lines, perCode, hasPerCode });
  }
  if (!parsed.length || !codes.size) return out;

  const list = Array.from(codes);
  const params = { companyId };
  list.forEach((c, i) => { params[`vc${i}`] = c; });
  const rows = await query(
    `SELECT vat_code, rate, is_reverse_charge FROM vat_codes WHERE company_id = @companyId AND vat_code IN (${list.map((_, i) => `@vc${i}`).join(',')}) AND is_active = true`,
    params
  );
  const info = {};
  for (const r of rows) info[r.vat_code] = { rate: Number(r.rate), rc: !!r.is_reverse_charge };
  const tolerance = await getVatTolerance(companyId);

  for (const { d, lines, perCode, hasPerCode } of parsed) {
    const byCode = {};
    for (const l of lines) {
      const code = l && l.vat_code ? String(l.vat_code).trim() : '';
      const i = code ? info[code] : undefined;
      if (!i || i.rc) continue;   // RC is self-assessed, never stated
      byCode[code] = (byCode[code] || 0) + Math.round(Number(l.amount || 0) * i.rate * 100) / 100;
    }
    const total = Math.round(Object.values(byCode).reduce((a, b) => a + b, 0) * 100) / 100;
    if (total <= 0) continue;     // no taxable lines — stated VAT is ignored at post time too
    let warning = null;
    if (hasPerCode) {
      for (const code of Object.keys(perCode)) {
        if (byCode[code] === undefined || isNaN(Number(perCode[code]))) continue;
        warning = statedVatWarning(Number(perCode[code]), Math.round(byCode[code] * 100) / 100, tolerance, code);
        if (warning) break;
      }
    } else {
      warning = statedVatWarning(Number(d.vat_amount), total, tolerance);
    }
    if (warning) out.set(d.bill_id, warning);
  }
  return out;
}


async function handleBills(ctx, action) {
  switch (action) {
    case 'bill.create': return createBill(ctx);
    case 'bill.void':   return voidBill(ctx);
    case 'bill.write_off': return writeOffBill(ctx);
    case 'bill.list':   return listBills(ctx);
    case 'bill.lines':  return getBillLines(ctx);
    case 'bill.aging':  return getAgingReport(ctx);
    case 'bill.get':    return getBill(ctx);
    case 'bill.update': return updateBill(ctx);
    case 'bill.draft.save': return saveDraftBill(ctx);
    case 'bill.draft.post': return postDraftBill(ctx);
    case 'bill.credit.apply': return applyCreditAction(ctx);
    case 'bill.credit.refund': return refundCredit(ctx);
    case 'bill.duplicates': return duplicatesAction(ctx);
    case 'bill.book_open': return bookOpenBills(ctx);
    case 'bill.draft.preview': return postDraftBill({ ...ctx, body: { billId: ctx.body.billId, _preview: true } });
    case 'bill.draft.delete': return deleteDraftBill(ctx);
    case 'bill.draft.reject': return rejectDraftBill(ctx);
    case 'payment.record': if (ctx.body.invoiceId || (Array.isArray(ctx.body.allocations) && ctx.body.allocations.some((a) => a && a.invoiceId))) return require('./invoices').forCustomers(ctx, 'recordReceipt');
      return ctx.body.allocations ? recordMultiBillPayment(ctx) : recordBillPayment(ctx);
    case 'payment.void':   return voidBillPayment(ctx);
    case 'payment.list':   return listBillPayments(ctx);
    default:
      throw Object.assign(te('Unknown bill action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

async function createBill(ctx) {
  // B1 (agent-readiness-spec §4.5b): when the caller is an agent, bill.create
  // saves a DRAFT (status='draft', no journal entries) instead of posting.
  // The draft enters the inbox as a Class A item; a human posts it via
  // bill.draft.post (the "approve is the post" pattern, §4.1). An agent must
  // never post directly — the catalog role is 'agent' (1.5) and bill.create is
  // in AGENT_ALLOWED, so agents pass the dispatch guard; this handler gate
  // keeps them off the post path. Human callers are unaffected.
  if (ctx.actor && ctx.actor.actorType === 'agent' && !(ctx.body && ctx.body._preview)) {
    return saveDraftBill(ctx);
  }
  const { companyId, userEmail, body } = ctx;
  // bill.draft.preview: run everything up to the writes, then return the
  // journal lines instead of inserting them (and take no AP reference — that
  // would consume a journal sequence number).
  const preview = !!body._preview;
  // Supplier credit note (docs/ap-credit-notes-spec.md §3): the same build
  // as a bill, mirrored before anything is written or previewed. Amounts on
  // the bills row stay positive; only the journal lines carry the sign.
  const isCredit = !!(body.bill && body.bill.doc_type === 'credit_note');
  if (isCredit && body.payment_batch_id) {
    throw Object.assign(new Error('A credit note cannot be created as already paid'), { code: 'INVALID_INPUT' });
  }
  // Cash method (docs/cash-method-spec.md §3): approval builds and validates
  // the journal lines but books nothing — they're stored on the bill and
  // booked proportionally when it's paid, or at fiscal-year end. The
  // bank-batch path (already paid) books as before.
  const cashDefer = !body.payment_batch_id && await isCashMethod(ctx.companyId);
  const { bill, payment_batch_id } = body;

  // Replace draft: when _replaceDraftId is set, we promote the draft row to
  // 'posted' via an in-place UPDATE (no DELETE) so the draft's bill_id,
  // created_at, created_by, and any attachments are preserved. See below.
  const replaceDraftId = body._replaceDraftId;

  if (!bill) throw Object.assign(new Error('bill object required'), { code: 'INVALID_INPUT' });

  // ── bills-partner-fk-spec §5: vendor-type guard ──────────────────────
  // If partner_id is present, verify the partner is flagged is_vendor=TRUE.
  // NULL/absent partner_id (free-text or unmatched name) passes through unguarded.
  if (bill.partner_id) {
    const partnerRows = await query(
      `SELECT is_vendor FROM partners WHERE company_id = @companyId AND partner_id = @partnerId LIMIT 1`,
      { companyId, partnerId: bill.partner_id }
    );
    if (partnerRows.length && partnerRows[0].is_vendor === false) {
      throw Object.assign(new Error('Selected partner is not flagged as a vendor'), { code: 'INVALID_PARTNER_TYPE' });
    }
  }

  // Resolve company currency + FX rate BEFORE validation (validateBill checks bill.fx_rate)
  // v_companies_latest, not the raw table — companies is append-versioned
  // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh row,
  // never UPDATEs in place), so a bare query here could non-deterministically
  // return a stale currency for any company whose settings were ever edited
  // (same root cause as the render.js/db/macros.sql staleness found
  // 2026-09-15 — this one just went unaudited until now).
  const companies = await query(
    `SELECT currency, vat_registered FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  const company = companies[0];
  const currency = bill.currency || company.currency;

  let fxRate = 1.0;
  if (currency !== company.currency) {
    if (bill.fx_rate && Number(bill.fx_rate) > 0) {
      fxRate = Number(bill.fx_rate);
    } else {
      // Resolve from master data (exact-date-only lookup)
      const { getRate } = require('./fx');
      const resolved = await getRate(currency, company.currency, String(bill.date).substring(0, 10));
      if (resolved === null) {
        const errors = [`No FX rate found for ${currency} \u2192 ${company.currency} on ${bill.date}. Add the rate on the Exchange Rates page.`];
        throw Object.assign(new Error(errors.join('; ')), { code: 'INVALID_INPUT', details: { errors } });
      }
      fxRate = resolved;
    }
  }
  bill.fx_rate = fxRate;

  // Apply company-level default AP/expense accounts as fallbacks for any blank
  // bill-level or per-line account codes. Company defaults are themselves
  // optional (blank fallback) — validation will report a clear error if a
  // required account is still missing.
  const companyDefaults = await getCompanyDefaultAccounts(companyId);
  applyCompanyDefaults(bill, companyDefaults);

  // VAT tolerance settings (used when a bill-level stated VAT total is provided)
  const vatTolerance = await getVatTolerance(companyId);

  // Pre-resolve lines for validation (amount + expense_account needed by validateBill)
  const _preLines = (Array.isArray(bill.lines) && bill.lines.length >= 1)
    ? bill.lines
    : [{ expense_account: bill.expense_account, amount: bill.amount, vat_code: bill.vat_code, description: bill.description }];
  const _preTotal = _preLines.reduce((s, l) => s + Number(l.amount || 0), 0);
  // A credit note has no payment due date of its own; it ages from its date.
  if (isCredit && !bill.due_date) bill.due_date = bill.date;
  const billForValidation = {
    ...bill,
    amount: bill.amount || _preTotal,
    expense_account: bill.expense_account || (_preLines[0] && _preLines[0].expense_account),
  };

  const validation = await validateBill(companyId, billForValidation);
  if (!validation.valid) {
    throw Object.assign(new Error(validation.errors.join('; ')), {
      code: 'INVALID_INPUT',
      details: { errors: validation.errors, warnings: validation.warnings },
    });
  }

  // Exact duplicate (same vendor + invoice number + type, not void) blocks
  // posting; a preview only reports it as a warning. Similar matches are
  // the bill page's pre-post warning (bill.duplicates), not a server error.
  {
    const dup = await findDuplicateBills(companyId, { ...bill, doc_type: isCredit ? 'credit_note' : 'bill', exclude_bill_id: replaceDraftId || '' });
    if (dup.exact.length) {
      const e0 = dup.exact[0];
      const msg = `${isCredit ? 'Credit note' : 'Bill'} ${e0.vendor_ref} from ${bill.partner_name} is already recorded (dated ${String(e0.date).slice(0, 10)}, status ${e0.status}). Void that one first if this replaces it.`;
      if (preview) validation.warnings.push(msg);
      else throw Object.assign(new Error(msg), { code: 'CONFLICT', details: { duplicateOf: e0.bill_id } });
    }
  }

  const payInfo = await billPayInfo(companyId, bill);
  for (const w of payInfo.warnings) validation.warnings.push(w);

  // Validation passed. When replacing a draft we UPDATE the draft row in-place
  // (no DELETE) so that bill_id, created_at, created_by, and any attachments
  // linked to the draft's bill_id are preserved. See the UPDATE calls below.

  // --- 1a: Server-side period lock enforcement ---
  // The client-side openPostReviewPopup() checks allPeriods for an unlocked covering
  // period, but a direct API call bypasses that. Enforce here so that the bill date
  // must fall within an unlocked accounting period. Mirrors validateJournalBatch()
  // period logic (validation.js lines ~73-79).
  if (bill.date) {
    const periods = await query(
      `SELECT period_name, start_date, end_date, locked
       FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
             FROM periods WHERE company_id = @companyId) WHERE rn = 1`,
      { companyId }
    );
    const billDateOnly = new Date(String(bill.date).substring(0, 10));
    const coveringPeriods = periods.filter(
      (p) => new Date(p.start_date) <= billDateOnly && new Date(p.end_date) >= billDateOnly
    );
    if (coveringPeriods.length === 0) {
      const errors = [`Bill date ${bill.date} does not fall within any defined accounting period`];
      throw Object.assign(new Error(errors.join('; ')), {
        code: 'VALIDATION',
        details: { errors, warnings: validation.warnings },
      });
    }
    const lockedPeriods = coveringPeriods.filter((p) => p.locked);
    if (lockedPeriods.length > 0) {
      const errors = [`Bill date ${bill.date} falls into a locked accounting period (${lockedPeriods.map((p) => p.period_name).join(', ')})`];
      throw Object.assign(new Error(errors.join('; ')), {
        code: 'PERIOD_LOCKED',
        details: { errors, warnings: validation.warnings },
      });
    }
  }

  // Resolve expense lines: multi-line or legacy single-line
  let expenseLines = (Array.isArray(bill.lines) && bill.lines.length >= 1)
    ? bill.lines
    : [{ expense_account: bill.expense_account, amount: bill.amount, vat_code: bill.vat_code, description: bill.description }];
  // Centers per line (centers.js): the line's own, else the bill's.
  expenseLines = inheritCenters(bill, expenseLines);
  validation.warnings.push(...await resolveCenters(companyId, [bill, ...expenseLines]));
  const totalAmount = expenseLines.reduce((s, l) => s + Number(l.amount || 0), 0);

  const firstVatCode = expenseLines[0].vat_code;

  // When posting a draft, reuse the draft's bill_id (preserves attachments +
  // audit trail). Otherwise mint a fresh id for a direct create+post.
  const billId = replaceDraftId || uuid();
  const now = new Date().toISOString();

  const billRow = {
    company_id: companyId,
    bill_id: billId,
    partner_name: bill.partner_name,
    partner_id: bill.partner_id || null,
    vendor_ref: bill.vendor_ref || null,
    date: bill.date,
    due_date: bill.due_date,
    amount: totalAmount,
    currency,
    fx_rate: fxRate,
    amount_home: homeR2(totalAmount * fxRate),
    expense_account: expenseLines[0].expense_account,
    ap_account: bill.ap_account,
    vat_code: firstVatCode || null,
    vat_amount: 0,        // recalculated after journal lines are built
    net_amount: totalAmount, // recalculated after journal lines are built
    cost_center: bill.cost_center || null,
    profit_center: bill.profit_center || null,
    description: bill.description || null,
    booked_at: String(bill.date).slice(0, 10), // cash method: cleared below (booked when paid)
    created_by: userEmail,
    created_at: now,
  };

  if (payment_batch_id) {
    if (replaceDraftId) {
      // UPDATE the draft row in-place (do NOT touch bill_id/company_id/created_at/created_by)
      await exec(
        `UPDATE bills SET
           status='paid', amount_paid=@amount_paid,
           partner_name=@partner_name, vendor_ref=@vendor_ref, date=@date, due_date=@due_date,
           amount=@amount, amount_home=@amount_home, currency=@currency, fx_rate=@fx_rate,
           expense_account=@expense_account, ap_account=@ap_account,
           vat_code=@vat_code, vat_amount=@vat_amount, net_amount=@net_amount,
           wht_code=@wht_code, wht_amount=@wht_amount,
           cost_center=@cost_center, profit_center=@profit_center,
           description=@description, draft_lines=NULL
         WHERE bill_id=@bill_id AND company_id=@company_id AND status='draft'`,
        {
          company_id: companyId,
          bill_id: billId,
          partner_name: billRow.partner_name,
          vendor_ref: billRow.vendor_ref,
          date: billRow.date,
          due_date: billRow.due_date,
          amount: totalAmount,
          amount_home: homeR2(totalAmount * fxRate),
          currency: billRow.currency,
          fx_rate: billRow.fx_rate,
          expense_account: billRow.expense_account,
          ap_account: billRow.ap_account,
          vat_code: billRow.vat_code,
          vat_amount: 0,
          net_amount: totalAmount,
          wht_code: null,
          wht_amount: 0,
          cost_center: billRow.cost_center,
          profit_center: billRow.profit_center,
          description: billRow.description,
          amount_paid: totalAmount,
        }
      );
    } else {
      await bulkInsert('bills', [{ ...billRow, status: 'paid', amount_paid: totalAmount, wht_code: null, wht_amount: 0 }]);
    }
    await bulkInsert('payments', [{
      company_id: companyId,
      payment_id: uuid(),
      bill_id: billId,
      batch_id: payment_batch_id,
      amount: totalAmount,
      date: bill.date,
      method: 'bank_match',
      created_at: now,
    }]);
    // A2 (§3.2): a payments row is inserted here (settlement path) →
    // emit payment.recorded. The journal for this payment is owned by
    // the settlement core (settlement.js), not posted here.
    await emitEvent(ctx, 'payment.recorded', 'payment', billId, {
      billId,
      amount: totalAmount,
      currency,
      method: 'bank_match',
      date: bill.date,
      status: 'paid',
    });
    return { created: true, billId, status: 'paid', warnings: validation.warnings };
  }

  const batchId = uuid();
  const year = new Date(bill.date).getFullYear();
  const apJournals = await query(
    `SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'AP' AND active = true LIMIT 1`,
    { companyId }
  );
  const apJournalId = apJournals.length ? apJournals[0].journal_id : null;
  const apRef = (preview || cashDefer) ? null : apJournalId
    ? await getNextReference(companyId, apJournalId, year).catch(() => bill.vendor_ref || null)
    : (bill.vendor_ref || null);
  const lines = [];
  const desc = (isCredit ? 'Credit note / ' : '') + [bill.partner_name, bill.vendor_ref, bill.description].filter(Boolean).join(' / ');

  // One DR line per expense line. VAT is accumulated per VAT code and posted
  // as GROUPED tax lines after the loop (redesign 2026-07-26: computed-only
  // line tax, bill-level stated VAT, one tax journal line per code).
  const stdTaxByCode = {}; // standard code -> { account, computed, net }
  const rcTaxByCode = {};  // reverse-charge code -> { inputAccount, outputAccount, computed, net }
  const whtByCode = {};    // wht code -> { account, computed, net }
  for (const expLine of expenseLines) {
    const lineAmount = Number(expLine.amount || 0);
    const lineNet = lineAmount; // tax-exclusive — the user entered the net amount
    let zeroRateCode = null; // zero-rate code stays on the expense line (VAT return net, e.g. SG box 5)
    if (expLine.vat_code && company.vat_registered) {
      const vatRows = await query(
        `SELECT rate, vat_account_input, vat_account_output, is_reverse_charge
         FROM vat_codes WHERE company_id = @companyId AND vat_code = @vatCode AND is_active = true LIMIT 1`,
        { companyId, vatCode: expLine.vat_code }
      );
      if (vatRows.length > 0) {
        const vc = vatRows[0];
        const expectedVat = Math.round(lineAmount * Number(vc.rate) * 100) / 100;
        if (!vc.is_reverse_charge && Number(vc.rate) === 0) zeroRateCode = expLine.vat_code;
        if (vc.is_reverse_charge) {
          const b = rcTaxByCode[expLine.vat_code] || (rcTaxByCode[expLine.vat_code] = { inputAccount: vc.vat_account_input, outputAccount: vc.vat_account_output, computed: 0, net: 0 });
          b.computed += expectedVat;
          b.net += lineNet;
        } else {
          const b = stdTaxByCode[expLine.vat_code] || (stdTaxByCode[expLine.vat_code] = { account: vc.vat_account_input, computed: 0, net: 0 });
          b.computed += expectedVat;
          b.net += lineNet;
        }
      }
    }
    if (expLine.wht_code) {
      const whtRows = await query(
        `SELECT rate, wht_account FROM wht_codes WHERE company_id = @companyId AND wht_code = @whtCode AND is_active = true LIMIT 1`,
        { companyId, whtCode: expLine.wht_code }
      );
      if (whtRows.length > 0) {
        const wc = whtRows[0];
        const expectedWht = Math.round(lineNet * Number(wc.rate) * 100) / 100;
        const b = whtByCode[expLine.wht_code] || (whtByCode[expLine.wht_code] = { account: wc.wht_account, computed: 0, net: 0 });
        b.computed += expectedWht;
        b.net += lineNet;
      } else {
        validation.warnings.push(`WHT code ${expLine.wht_code} not found or inactive — line posted without withholding`);
      }
    }
    const lineDesc = expLine.description ? `${desc} / ${expLine.description}` : desc;
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: expLine.expense_account, debit: lineNet, credit: 0, currency, fx_rate: fxRate, debit_home: lineNet * fxRate, credit_home: 0, vat_code: zeroRateCode, vat_amount: 0, vat_amount_home: 0, net_amount: lineNet, net_amount_home: lineNet * fxRate, description: lineDesc, reference: apRef, source: 'manual', cost_center: expLine.cost_center, profit_center: expLine.profit_center, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });
  }

  // ── P2-3: write bill_lines subledger (expense lines only) ──
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const billLineRows = expenseLines.map((expLine, i) => {
    const lineAmount = Number(expLine.amount || 0);
    return {
      company_id: companyId,
      bill_id: billId,
      line_number: i + 1,
      expense_account: expLine.expense_account,
      amount: lineAmount,
      amount_home: round4(lineAmount * fxRate),
      vat_code: expLine.vat_code || null,
      description: expLine.description || null,
      cost_center: expLine.cost_center,
      profit_center: expLine.profit_center,
      wht_code: expLine.wht_code || null,
      created_at: now,
    };
  });

  // Supplier-stated VAT override. Two surfaces, mutually exclusive per request:
  // - bill.vat_amounts_stated (map, code -> amount): the bill-edit.js grid,
  //   one row per VAT code — overrides that code's computed amount directly.
  // - bill.vat_amount_stated (single number, legacy): the tree-table
  //   quick-entry (payables-bills.js) and the agent extraction pipeline
  //   (agent-loop.js), neither of which has per-code UI — the delta still
  //   lands on the largest computed standard-VAT line. RC lines never
  //   absorb either surface.
  const computedStdTotal = Math.round(Object.values(stdTaxByCode).reduce((s, b) => s + b.computed, 0) * 100) / 100;
  if (bill.vat_amounts_stated && typeof bill.vat_amounts_stated === 'object') {
    for (const code of Object.keys(bill.vat_amounts_stated)) {
      const b = stdTaxByCode[code];
      if (!b) continue; // no computed line for this code on this bill — ignore
      const stated = Number(bill.vat_amounts_stated[code]);
      if (isNaN(stated)) continue;
      const w = statedVatWarning(stated, b.computed, vatTolerance, code);
      if (w) validation.warnings.push(w);
      b.computed = stated;
    }
  } else {
    const _statedRaw = bill.vat_amount_stated;
    const statedVat = (_statedRaw !== null && _statedRaw !== undefined && _statedRaw !== '' && !isNaN(Number(_statedRaw))) ? Number(_statedRaw) : null;
    if (statedVat !== null) {
      const eligible = Object.keys(stdTaxByCode).filter((c) => stdTaxByCode[c].computed > 0);
      if (eligible.length === 0) {
        validation.warnings.push('Stated VAT ignored — no taxable (non-reverse-charge) lines on this bill; check VAT codes');
      } else {
        const w = statedVatWarning(statedVat, computedStdTotal, vatTolerance);
        if (w) validation.warnings.push(w);
        const largest = eligible.reduce((a, b) => (stdTaxByCode[a].computed >= stdTaxByCode[b].computed ? a : b));
        stdTaxByCode[largest].computed += Math.round((statedVat - computedStdTotal) * 100) / 100;
      }
    }
  }

  // Grouped tax lines: one DR per standard VAT code; RC pairs per RC code.
  // Zero-amount tax rows are not written (a zero-rated code produces no row).
  let totalStdVat = 0;
  let totalRcVat = 0;
  for (const code of Object.keys(stdTaxByCode)) {
    const b = stdTaxByCode[code];
    const amt = Math.round(b.computed * 100) / 100;
    if (amt === 0) continue;
    totalStdVat += amt;
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: b.account, debit: amt, credit: 0, currency, fx_rate: fxRate, debit_home: amt * fxRate, credit_home: 0, vat_code: code, vat_amount: amt, vat_amount_home: amt * fxRate, net_amount: b.net, net_amount_home: b.net * fxRate, description: `GST Input: ${bill.partner_name}`, reference: apRef, source: 'manual', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });
  }
  for (const code of Object.keys(rcTaxByCode)) {
    const b = rcTaxByCode[code];
    const amt = Math.round(b.computed * 100) / 100;
    if (amt === 0) continue;
    totalRcVat += amt;
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: b.inputAccount, debit: amt, credit: 0, currency, fx_rate: fxRate, debit_home: amt * fxRate, credit_home: 0, vat_code: code, vat_amount: amt, vat_amount_home: amt * fxRate, net_amount: b.net, net_amount_home: b.net * fxRate, description: `Input VAT RC: ${bill.partner_name}`, reference: apRef, source: 'manual', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: b.outputAccount, debit: 0, credit: amt, currency, fx_rate: fxRate, debit_home: 0, credit_home: amt * fxRate, vat_code: code, vat_amount: amt, vat_amount_home: amt * fxRate, net_amount: 0, net_amount_home: 0, description: `Output VAT RC: ${bill.partner_name}`, reference: apRef, source: 'manual', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });
  }

  // Totals for the AP credit and the bill record. AP owes net + standard VAT
  // only: reverse-charge VAT is self-assessed (its DR/CR pair nets to zero
  // inside the journal) and is never owed to the partner. bills.vat_amount
  // counts DR tax rows only (standard incl. stated delta + RC input).
  const totalNetAmount = lines.filter(l => l.net_amount > 0 && !(l.vat_code && Number(l.vat_amount) !== 0)).reduce((s, l) => s + Number(l.net_amount || 0), 0) || totalAmount;
  const totalVatAmount = totalStdVat + totalRcVat;
  const totalDebit = totalNetAmount + totalStdVat;

  // WHT credit lines: one CR per WHT code (mirrors the grouped VAT pattern).
  // The AP credit below is reduced by the total withheld so the journal still
  // balances: net + std VAT = DR expense/std-VAT = CR AP + CR WHT payable.
  let totalWht = 0;
  for (const code of Object.keys(whtByCode)) {
    const b = whtByCode[code];
    const amt = Math.round(b.computed * 100) / 100;
    if (amt === 0) continue;
    totalWht += amt;
    lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: b.account, debit: 0, credit: amt, currency, fx_rate: fxRate, debit_home: 0, credit_home: amt * fxRate, wht_code: code, wht_amount: amt, wht_amount_home: amt * fxRate, vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0, description: `WHT Payable: ${bill.partner_name}`, reference: apRef, source: 'manual', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });
  }

  const totalAp = totalDebit - totalWht;

  // Single CR AP line for total (net + VAT − WHT)
  lines.push({ company_id: companyId, entry_id: uuid(), batch_id: batchId, date: bill.date, account_code: bill.ap_account, debit: 0, credit: totalAp, currency, fx_rate: fxRate, debit_home: 0, credit_home: totalAp * fxRate, vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0, description: `AP: ${desc}`, reference: apRef, source: 'manual', cost_center: null, profit_center: null, reverses: null, reversed_by: null, bill_id: billId, created_by: userEmail, created_at: now });

  // Credit note: mirror every line — debit ↔ credit, and the VAT/net/WHT
  // amounts negated so the VAT return reduces its boxes (signed convention,
  // spec §1). The AP line becomes a debit tagged with this credit note's id.
  if (isCredit) {
    for (const l of lines) {
      const d = l.debit, dh = l.debit_home;
      l.debit = l.credit; l.credit = d;
      l.debit_home = l.credit_home; l.credit_home = dh;
      for (const k of ['vat_amount', 'vat_amount_home', 'net_amount', 'net_amount_home', 'wht_amount', 'wht_amount_home']) {
        if (l[k] != null) l[k] = -(Number(l[k]) || 0);
      }
    }
  }

  if (preview) {
    return {
      preview: true,
      lines: lines.map((l) => ({
        account_code: l.account_code, description: l.description, debit: l.debit, credit: l.credit,
        currency: l.currency, vat_code: l.vat_code || null, wht_code: l.wht_code || null,
        cost_center: l.cost_center || null, profit_center: l.profit_center || null,
      })),
      warnings: validation.warnings,
    };
  }
  // Cash method: book nothing now; keep the validated lines for payment time.
  // The voucher carries its journal with its AP number (bank review,
  // 2026-12-07: the number was set, the journal wasn't).
  if (apRef && apJournalId) for (const l of lines) l.journal_id = apJournalId;
  roundHomeAmounts(lines, bill.ap_account); // whole öre
  if (!cashDefer) await bulkInsert('journal_entries', lines);
  await bulkInsert('bill_lines', billLineRows);  // P2-3
  if (replaceDraftId) {
    // UPDATE the draft row in-place to 'posted'. Drafts have no journal entries,
    // so the bulkInsert above is the first time entries are written for this bill_id.
    // We do NOT touch bill_id, company_id, created_at, or created_by — those stay
    // as the original draft's values (preserves audit trail + attachments).
    // The status='draft' guard in the WHERE clause is a safety net: it ensures we
    // only ever promote a draft, never clobber a posted/paid/void row.
    await exec(
      `UPDATE bills SET
         status='posted',
         partner_name=@partner_name, vendor_ref=@vendor_ref, date=@date, due_date=@due_date,
         amount=@amount, amount_home=@amount_home, currency=@currency, fx_rate=@fx_rate,
         expense_account=@expense_account, ap_account=@ap_account,
         vat_code=@vat_code, vat_amount=@vat_amount, net_amount=@net_amount,
         wht_code=@wht_code, wht_amount=@wht_amount,
         cost_center=@cost_center, profit_center=@profit_center,
         description=@description, draft_lines=NULL, amount_paid=0
       WHERE bill_id=@bill_id AND company_id=@company_id AND status='draft'`,
      {
        company_id: companyId,
        bill_id: billId,
        partner_name: billRow.partner_name,
        vendor_ref: billRow.vendor_ref,
        date: billRow.date,
        due_date: billRow.due_date,
        amount: totalAp,
        amount_home: homeR2(totalAp * fxRate),
        currency: billRow.currency,
        fx_rate: billRow.fx_rate,
        expense_account: billRow.expense_account,
        ap_account: billRow.ap_account,
        vat_code: billRow.vat_code,
        vat_amount: totalVatAmount,
        net_amount: totalNetAmount,
        wht_code: expenseLines[0].wht_code || null,
        wht_amount: totalWht,
        cost_center: billRow.cost_center,
        profit_center: billRow.profit_center,
        description: billRow.description,
      }
    );
  } else {
    await bulkInsert('bills', [{ ...billRow, amount: totalAp, amount_home: homeR2(totalAp * fxRate), vat_amount: totalVatAmount, net_amount: totalNetAmount, wht_code: expenseLines[0].wht_code || null, wht_amount: totalWht, status: 'posted', amount_paid: 0 }]);
  }

  // A2 (§3.2): emit bill.posted on the draft→posted transition. The
  // payment_batch_id branch above creates the bill as 'paid' via an external
  // bank batch (no journal posted here) and emits payment.recorded
  // instead; this branch posts the bill's own AP journal → bill.posted.
  // doc_type / credits_bill_id: set once, after either insert path (the draft
  // row may predate them, and the UPDATE statements above list bill fields).
  await exec(
    `UPDATE bills SET doc_type = @docType, credits_bill_id = @creditsBillId, payment_reference = @payRef, pay_to = @payTo,
       booked_at = @bookedAt, cash_lines = @cashLines WHERE company_id = @companyId AND bill_id = @billId`,
    { docType: isCredit ? 'credit_note' : 'bill', creditsBillId: isCredit ? (bill.credits_bill_id || null) : null,
      payRef: payInfo.payment_reference, payTo: payInfo.pay_to,
      bookedAt: cashDefer ? null : String(bill.date).slice(0, 10),
      cashLines: cashDefer ? JSON.stringify(lines.map((l) => ({
        account_code: l.account_code, debit: l.debit, credit: l.credit, currency: l.currency, fx_rate: l.fx_rate,
        vat_code: l.vat_code || null, vat_amount: l.vat_amount || 0, net_amount: l.net_amount || 0,
        wht_code: l.wht_code || null, wht_amount: l.wht_amount || 0,
        cost_center: l.cost_center || null, profit_center: l.profit_center || null, description: l.description,
        // The payables line: CR on a bill, DR on a (mirrored) credit note.
        is_ap: l.account_code === bill.ap_account && !l.vat_code && !l.wht_code,
      }))) : null,
      companyId, billId }
  );

  await emitEvent(ctx, 'bill.posted', 'bill', billId, {
    docType: isCredit ? 'credit_note' : 'bill',
    partner_name: bill.partner_name,
    date: bill.date,
    amount: totalAp,
    currency,
    status: 'posted',
    batchId,
    lineCount: lines.length,
  });

  // Auto-apply (spec §4): a credit note that names the bill it corrects is
  // applied to it straight away, up to the smaller of the two open amounts.
  // A target that can't take it (void, other vendor/currency, already
  // settled) leaves the credit open rather than failing the post.
  let applied = null;
  if (isCredit && bill.credits_bill_id) {
    try {
      const tgt = (await query(`SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @id LIMIT 1`, { companyId, id: bill.credits_bill_id }))[0];
      const open = tgt ? Math.round((Number(tgt.amount) - Number(tgt.amount_paid)) * 10000) / 10000 : 0;
      const amt = Math.min(open, totalAp);
      if (tgt && amt > 0.005 && canApplyCredit({ ...billRow, amount: totalAp, amount_paid: 0, status: 'posted', doc_type: 'credit_note' }, tgt) === null) {
        applied = await applyCredit(ctx, billId, [{ billId: tgt.bill_id, amount: amt }], bill.date);
      }
    } catch (e) {
      validation.warnings.push('Credit note posted but not applied to the bill: ' + e.message);
    }
  }

  return { created: true, billId, batchId: cashDefer ? null : batchId, reference: apRef, status: 'posted', booked: !cashDefer, docType: isCredit ? 'credit_note' : 'bill', applied, lineCount: lines.length, warnings: validation.warnings };
}

async function voidBill(ctx) {
  const { companyId, body } = ctx;
  const { billId } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });

  const bills = await query(
    `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId ORDER BY created_at DESC LIMIT 1`,
    { companyId, billId }
  );
  if (bills.length === 0) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });

  const bill = bills[0];
  if (bill.status === 'void') throw Object.assign(new Error('Bill is already void'), { code: 'INVALID_STATUS' });
  if (bill.status === 'paid') throw Object.assign(new Error('Cannot void a paid bill — reverse the payment journal first'), { code: 'INVALID_STATUS' });
  // 'partial' is no longer a stored status (2026-09-15) — a bill with any
  // payment applied is still 'posted'; amount_paid is the source of truth
  // for how much of it has been paid. Same guard as before, driven directly
  // by the fact it protects instead of a status value that had to be kept
  // in sync with it.
  if (Number(bill.amount_paid) > 0.005) throw Object.assign(new Error('Cannot void a partially paid bill. To cancel the outstanding balance, post a credit note (DR AP account / CR expense account) for the remaining amount. Payments already made cannot be reversed.'), { code: 'INVALID_STATUS' });

  if (bill.status === 'posted') {
    const entries = await query(
      // Not the year-end revaluation: that voucher covers other bills too.
      `SELECT DISTINCT batch_id FROM journal_entries WHERE company_id = @companyId AND bill_id = @billId AND source <> 'fx_revaluation'`,
      { companyId, billId }
    );
    const { handleJournal } = require('./journal');
    for (const entry of entries) {
      try {
        await handleJournal({ ...ctx, _fromBill: true, body: { batchId: entry.batch_id } }, 'journal.reverse');
      } catch (e) {
        // Payment-void reversals share the bill_id tag: a bill whose payment
        // was voided returns to 'posted', and this loop would otherwise
        // double-reverse that batch and fail the whole void.
        if (e && e.code === 'ALREADY_REVERSED') continue;
        throw e;
      }
    }
  }

  // A cancelled bill keeps no part of an earlier revaluation.
  const { postRevaluationRelease } = require('./settlement');
  await postRevaluationRelease({ companyId, userEmail: ctx.userEmail, bill, share: 1 });

  // DuckDB: direct UPDATE (no streaming buffer workaround needed)
  await exec(
    `UPDATE bills SET status = 'void' WHERE company_id = @companyId AND bill_id = @billId`,
    { companyId, billId }
  );

  return { voided: true, billId };
}

/**
 * writeOffBill — close a posted bill's small remaining outstanding balance
 * with no real payment: DR the bill's AP account / CR a dedicated Write-off
 * account (accounts.default_role = 'Write-off', resolved the same way
 * settlement.js resolves 'FX Gain/Loss'), then marks the bill fully paid.
 *
 * Gated by a materiality threshold (settings write_off_threshold /
 * write_off_threshold_pct, max(flat, pct * bill.amount) — same shape as
 * getVatTolerance above) so this can only ever close out rounding/FX
 * residue, never stand in for skipping a real payment: a write-off with no
 * cap would be indistinguishable from "never pay this vendor," and a large
 * write-off almost always means something real (a pricing dispute, a
 * genuine vendor credit) that deserves a human decision, not a one-click
 * journal entry. See docs discussion 2026-09-15.
 */
async function getWriteOffThreshold(companyId) {
  const rows = await query(
    `SELECT key, value FROM settings WHERE company_id = @companyId AND key IN ('write_off_threshold', 'write_off_threshold_pct')`,
    { companyId }
  );
  let flat = 1.00;
  let pct = 0.01;
  for (const r of rows) {
    const v = parseFloat(r.value);
    if (isNaN(v)) continue;
    if (r.key === 'write_off_threshold') flat = v;
    else if (r.key === 'write_off_threshold_pct') pct = v;
  }
  return { flat, pct };
}

async function writeOffBill(ctx) {
  const { companyId, body, userEmail } = ctx;
  const { billId } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });

  const bills = await query(
    `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId ORDER BY created_at DESC LIMIT 1`,
    { companyId, billId }
  );
  if (bills.length === 0) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  const bill = bills[0];

  if (bill.status !== 'posted') {
    throw Object.assign(te('Only a posted bill can be written off (current status: \'{status}\')', { status: bill.status }), { code: 'INVALID_STATUS' });
  }
  if ((bill.doc_type || 'bill') !== 'bill') {
    throw Object.assign(new Error('A credit note cannot be written off; apply it to a bill instead'), { code: 'INVALID_STATUS' });
  }

  const round4 = (n) => Math.round(n * 10000) / 10000;
  const outstanding = round4(Number(bill.amount) - Number(bill.amount_paid));
  if (outstanding <= 0.005) {
    throw Object.assign(new Error('Bill has no outstanding balance to write off'), { code: 'INVALID_STATUS' });
  }

  const { flat, pct } = await getWriteOffThreshold(companyId);
  const threshold = Math.max(flat, pct * Number(bill.amount));
  if (outstanding > threshold + 0.005) {
    throw Object.assign(te('Outstanding {outstanding} {ccy} is more than the write-off limit ({limit} {ccy}) for this bill. Post a voucher for a genuine adjustment, or raise the limit in Settings → Bookkeeping if this is routine.',
      { outstanding: outstanding.toFixed(2), limit: threshold.toFixed(2), ccy: bill.currency }), { code: 'VALIDATION' });
  }

  const writeOffRows = await query(
    `SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'Write-off' AND is_active = true LIMIT 1`,
    { companyId }
  );
  const writeOffAccount = writeOffRows[0]?.account_code;
  if (!writeOffAccount) {
    throw Object.assign(new Error('No account is set for write-offs. In Accounting → Chart of Accounts, set Default to ‘Write-off’ on an account before writing off a bill.'), { code: 'VALIDATION' });
  }

  // v_companies_latest — see the comment on createBill's homeCurrency lookup
  // above for why the raw table is unsafe here.
  const companies = await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const homeCurrency = companies[0]?.currency || 'USD';
  const isForeign = !!(bill.currency && bill.currency !== homeCurrency);
  const fxRate = Number(bill.fx_rate) || 1;
  // Booked at the bill's own booking rate — the AP account already carries
  // this bill's position at that rate, so clearing it has to use the same
  // rate (matches how the bill itself, and every settlement against it,
  // books debit_home/credit_home).
  const outstandingHome = isForeign ? homeR2(outstanding * fxRate) : round4(outstanding);

  const date = (body.date && /^\d{4}-\d{2}-\d{2}/.test(body.date)) ? String(body.date).slice(0, 10) : require('./dates').today();
  // A future date is refused like any posting; the ledger guard (db.js)
  // refuses a locked or undefined period and numbers the voucher.
  if (date > require('./dates').today()) {
    throw Object.assign(te('Date {date} is in the future', { date }), { code: 'VALIDATION' });
  }
  const batchId = uuid();
  const now = new Date().toISOString();
  const description = `Write-off: remaining balance on bill ${bill.vendor_ref || bill.bill_id}`;

  const mkRow = (line) => ({
    company_id: companyId, entry_id: uuid(), batch_id: batchId, date,
    account_code: line.account_code, debit: line.debit || 0, credit: line.credit || 0,
    currency: homeCurrency, fx_rate: 1.0, debit_home: line.debit || 0, credit_home: line.credit || 0,
    vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0,
    description, reference: null, source: 'bill.write_off',
    cost_center: null, profit_center: null, reverses: null, reversed_by: null,
    bill_id: billId, created_by: userEmail, created_at: now,
  });

  // Cash method, unbooked bill: the written-off remainder was never paid, so
  // its cost is never booked — just close the bill (cash-method spec §3).
  if (bill.booked_at) {
    await bulkInsert('journal_entries', [
      mkRow({ account_code: bill.ap_account, debit: outstandingHome, credit: 0 }),
      mkRow({ account_code: writeOffAccount, debit: 0, credit: outstandingHome }),
    ]);
  }

  await applyBillSettlement({
    companyId, billId, newAmountPaid: Number(bill.amount), newStatus: 'paid',
    bankAmount: outstandingHome, amountForeign: isForeign ? outstanding : null,
    batchId, date, method: 'write_off', paymentReference: null,
  });

  await emitEvent(ctx, 'bill.written_off', 'bill', billId, {
    billId, amount: outstanding, currency: bill.currency, writeOffAccount, batchId,
  });

  return { writtenOff: true, billId, amount: outstanding, currency: bill.currency, batchId };
}

/**
 * validateBillForPayment — shared per-bill validation for the single-bill
 * (recordBillPayment) and multi-bill (settleMultiBillPayment) payment paths.
 * Loads the bill via queryFn (ambient query by default, or a transaction-
 * scoped query for the atomic multi-bill path), enforces the status/amount/
 * outstanding checks, and returns the validated bill + outstanding + isForeign
 * flag. Throws NOT_FOUND / INVALID_STATUS / VALIDATION on failure.
 *
 * homeCurrency is optional — when omitted it is resolved inside via queryFn
 * (one extra round-trip). Callers that already have it pass it in to avoid
 * the lookup (recordBillPayment resolves it once for its shared checks).
 */
async function validateBillForPayment(companyId, billId, allocAmount, queryFn, homeCurrency) {
  const q = queryFn || query;
  const billRows = await q(
    `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId }
  );
  if (!billRows || billRows.length === 0) {
    throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  }
  const bill = billRows[0];

  if (bill.status === 'draft') {
    throw Object.assign(new Error('Bill is still a draft — post it before recording a payment'), { code: 'INVALID_STATUS' });
  }
  if ((bill.doc_type || 'bill') !== 'bill') {
    throw Object.assign(new Error('A credit note is not paid; apply it to a bill instead'), { code: 'INVALID_STATUS' });
  }
  if (bill.status === 'void') {
    throw Object.assign(new Error('Bill is void'), { code: 'INVALID_STATUS' });
  }
  if (bill.status === 'paid') {
    throw Object.assign(new Error('Bill is already fully paid'), { code: 'INVALID_STATUS' });
  }

  const amt = Number(allocAmount);
  if (!(amt > 0)) {
    throw Object.assign(new Error('amount must be greater than zero'), { code: 'VALIDATION' });
  }
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const outstanding = round4(Number(bill.amount) - Number(bill.amount_paid));
  if (amt > outstanding + 0.005) {
    throw Object.assign(te('Amount {amt} exceeds outstanding {outstanding} {currency}', { amt: amt.toFixed(2), outstanding: outstanding.toFixed(2), currency: bill.currency }), { code: 'VALIDATION' });
  }

  let hc = homeCurrency;
  if (!hc) {
    // v_companies_latest — see the comment on the other homeCurrency lookup
    // above (createBill) for why the raw table is unsafe here.
    const co = await q(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
    hc = (co && co[0] && co[0].currency) || 'USD';
  }
  return { bill, outstanding, isForeign: !!(bill.currency && bill.currency !== hc) };
}

/**
 * payment.record — manual pay-on-bill (P1-9 dual path).
 * Settles through the SAME core as bank-import approve (FX split included).
 * amount is in the BILL's currency; for foreign bills the home-currency bank
 * amount is derived from fxRate (param) or the day's master-data rate.
 */
async function recordBillPayment(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { billId, date, bankAccount, amount, reference = null, fxRate = null } = body;

  // Bank account must be an active cash/bank account (cf_category='Cash' is the app-wide marker)
  const acct = await query(
    `SELECT account_code, cf_category FROM accounts WHERE company_id = @companyId AND account_code = @bankAccount AND is_active = true LIMIT 1`,
    { companyId, bankAccount }
  );
  if (acct.length === 0) throw Object.assign(te('Unknown or inactive account: {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
  if (acct[0].cf_category !== 'Cash') {
    throw Object.assign(te('Not a cash/bank account (cf_category must be \'Cash\'): {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
  }

  // Period lock — mirrors createBill's server-side enforcement
  const periods = await query(
    `SELECT period_name, start_date, end_date, locked
     FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
           FROM periods WHERE company_id = @companyId) WHERE rn = 1`,
    { companyId }
  );
  const payDate = new Date(String(date).substring(0, 10));
  const covering = periods.filter((p) => new Date(p.start_date) <= payDate && new Date(p.end_date) >= payDate);
  if (covering.length === 0) {
    throw Object.assign(te('Payment date {date} does not fall within any defined accounting period', { date }), { code: 'VALIDATION' });
  }
  const locked = covering.filter((p) => p.locked);
  if (locked.length > 0) {
    throw Object.assign(te('Payment date {date} falls into a locked accounting period ({value})', { date, value: locked.map((p) => p.period_name).join(', ') }), { code: 'PERIOD_LOCKED' });
  }

  // v_companies_latest — see the comment on createBill's homeCurrency lookup
  // above for why the raw table is unsafe here.
  const companies = await query(
    `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  const homeCurrency = companies[0]?.currency || 'USD';
  const bankJournals = await query(
    `SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'BANK' AND active = true LIMIT 1`,
    { companyId }
  );
  const journalId = bankJournals[0]?.journal_id || null;

  // Per-bill validation (shared with the multi-bill path).
  const { bill } = await validateBillForPayment(companyId, billId, amount, query, homeCurrency);
  const round4 = (n) => Math.round(n * 10000) / 10000;

  const isForeign = bill.currency && bill.currency !== homeCurrency;
  let bankAmount;
  let settledForeign = null;
  if (isForeign) {
    settledForeign = Number(amount);
    let rate = fxRate != null ? Number(fxRate) : null;
    if (rate == null) {
      rate = await getRate(bill.currency, homeCurrency, String(date).substring(0, 10));
      if (rate == null) {
        throw Object.assign(te('No FX rate for {currency} on {value} — add it on the Exchange Rates page', { currency: bill.currency, value: String(date).substring(0, 10) }), { code: 'VALIDATION' });
      }
    }
    bankAmount = homeR2(settledForeign * rate);
  } else {
    bankAmount = Number(amount);
  }

  const s = await settleBillPayment({
    ctx,
    companyId, userEmail, billId,
    bankAccount,
    homeCurrency,
    bankAmount,
    date: String(date).substring(0, 10),
    description: `Payment: ${bill.partner_name} ${bill.vendor_ref || ''}`.trim(),
    settledForeign,
    method: 'manual',
    source: 'manual_payment',
    journalId,
    paymentReference: reference,
  });

  const newPaid = round4(Number(bill.amount_paid) + (settledForeign ?? bankAmount));
  const out = {
    paymentId: s.paymentId,
    batchId: s.batchId,
    status: s.newStatus,
    amountPaid: newPaid,
    outstanding: round4(Number(bill.amount) - newPaid),
  };
  if (s.warning) out.warning = s.warning;
  return out;
}

/**
 * payment.record (multi-bill branch) — settle one bank payment across
 * N bills from the same vendor in the same currency (issue #131). Dispatched
 * from handleBills when body.allocations is present. Delegates the atomic
 * settlement to settleMultiBillPayment (settlement.js) which runs inside a
 * withTransaction wrapper. Resolves homeCurrency + journalId the same way
 * recordBillPayment does (shared pre-transaction reads).
 */
async function recordMultiBillPayment(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { date, bankAccount, allocations, reference = null, fxRate = null } = body;

  if (!Array.isArray(allocations) || allocations.length === 0) {
    throw Object.assign(new Error('allocations must be a non-empty array'), { code: 'VALIDATION' });
  }
  for (const a of allocations) {
    if (!a.billId || !(Number(a.amount) > 0)) {
      throw Object.assign(new Error('each allocation needs billId and amount > 0'), { code: 'VALIDATION' });
    }
  }

  // v_companies_latest — see the comment on createBill's homeCurrency lookup
  // above for why the raw table is unsafe here.
  const companies = await query(
    `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  const homeCurrency = companies[0]?.currency || 'USD';
  const bankJournals = await query(
    `SELECT journal_id FROM journals WHERE company_id = @companyId AND code = 'BANK' AND active = true LIMIT 1`,
    { companyId }
  );
  const journalId = bankJournals[0]?.journal_id || null;

  const result = await settleMultiBillPayment({
    ctx,
    companyId,
    userEmail,
    date: String(date).substring(0, 10),
    bankAccount,
    homeCurrency,
    allocations,
    fxRate,
    paymentReference: reference,
    journalId,
  });

  return result;
}

/**
 * payment.list (viewer) — payment history. billId present: one bill's
 * history (unchanged). billId absent: company-wide list (Bank page's
 * Payments tab, two-way-payments-prep) — see listCompanyPayments below.
 */
async function listBillPayments(ctx) {
  const { companyId, body } = ctx;
  const { billId } = body;
  if (!billId) return listCompanyPayments(ctx);
  const rows = await query(
    `SELECT payment_id, bill_id, batch_id, amount, amount_foreign, date, method, reference, voided_at
     FROM payments WHERE company_id = @companyId AND bill_id = @billId
     ORDER BY date, created_at`,
    { companyId, billId }
  );
  // Tag multi-bill payments: a batch_id shared by >1 non-voided payments row.
  const batchCounts = {};
  for (const r of rows) {
    if (r.batch_id && !r.voided_at) {
      const cnt = await query(
        `SELECT COUNT(*) AS n FROM payments
         WHERE company_id = @companyId AND batch_id = @batchId AND voided_at IS NULL`,
        { companyId, batchId: r.batch_id }
      );
      r.is_multi_bill = (cnt[0] && cnt[0].n > 1);
      batchCounts[r.batch_id] = r.is_multi_bill;
    } else if (r.batch_id && batchCounts[r.batch_id] !== undefined) {
      r.is_multi_bill = batchCounts[r.batch_id];
    } else {
      r.is_multi_bill = false;
    }
  }
  return rows;
}

/**
 * payment.list (company-wide, viewer) — Bank page's Payments tab. Same
 * cheap-COUNT-then-fetch threshold pattern as listBills() above: no server
 * pagination, the date range + threshold are the bounds. Excludes voided
 * rows by default (voided:true to include them), matching Bills' default
 * posted/partial/paid framing.
 *
 * A payment's name and reference come from the bill or the customer invoice
 * it settles.
 */
async function listCompanyPayments(ctx) {
  const { companyId, body } = ctx;
  const { direction, method, dateFrom, dateTo, voided, billIds, threshold } = body;
  if (threshold == null) {
    throw Object.assign(new Error('threshold required'), { code: 'INVALID_INPUT' });
  }

  let where = ` WHERE p.company_id = @companyId`;
  const params = { companyId };
  if (direction) { where += ` AND p.direction = @direction`; params.direction = direction; }
  if (method)    { where += ` AND p.method = @method`; params.method = method; }
  if (dateFrom)  { where += ` AND p.date >= @dateFrom`; params.dateFrom = dateFrom; }
  if (dateTo)    { where += ` AND p.date <= @dateTo`; params.dateTo = dateTo; }
  if (!voided)   { where += ` AND p.voided_at IS NULL`; }
  // Explicit bill id set — the AP Control drill-through ("Paid (126)" links
  // here instead of Bills: the number is a sum of payment amounts, so the
  // record it's built from is the payment, not the bill). Same shape as
  // listBills()'s billIds filter.
  if (Array.isArray(billIds) && billIds.length) {
    const placeholders = billIds.map((_, i) => `@bid${i}`).join(',');
    billIds.forEach((id, i) => { params[`bid${i}`] = id; });
    where += ` AND p.bill_id IN (${placeholders})`;
  }

  const countRow = await query(`SELECT COUNT(*) AS _total FROM payments p` + where, params);
  const total = countRow[0]._total;
  if (total > threshold) return { data: [], total, tooMany: true };

  const rows = await query(
    `SELECT p.payment_id, p.bill_id, p.invoice_id, p.direction, p.batch_id,
            p.amount, p.amount_foreign, p.date, p.method, p.reference, p.voided_at,
            COALESCE(b.partner_name, i.partner_name) AS partner_name, COALESCE(b.partner_id, i.partner_id) AS partner_id,
            COALESCE(b.vendor_ref, CAST(i.invoice_number AS VARCHAR)) AS vendor_ref, i.doc_type AS invoice_type
       FROM payments p
       LEFT JOIN bills b ON b.company_id = p.company_id AND b.bill_id = p.bill_id
       LEFT JOIN invoices i ON i.company_id = p.company_id AND i.invoice_id = p.invoice_id
       ${where}
      ORDER BY p.date DESC, p.created_at DESC`,
    params
  );
  return { data: rows, total };
}

/**
 * payment.void — unwind a payment (P1-9 safety valve).
 * Reverses the settlement journal batch, decrements amount_paid, restores
 * bill status, and marks the payments row voided (append-only subledger).
 */
async function voidBillPayment(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { paymentId } = body;

  const rows = await query(
    `SELECT * FROM payments WHERE company_id = @companyId AND payment_id = @paymentId LIMIT 1`,
    { companyId, paymentId }
  );
  if (rows.length === 0) throw Object.assign(new Error('Payment not found'), { code: 'NOT_FOUND' });
  const payment = rows[0];
  if (payment.voided_at) throw Object.assign(new Error('Payment already voided'), { code: 'INVALID_STATUS' });
  if (payment.invoice_id) return require('./receipts').undoReceipt(ctx, payment);

  // Detect multi-bill payment: a batch_id shared by >1 non-voided payments rows.
  const siblings = await query(
    `SELECT payment_id, bill_id, amount, amount_foreign FROM payments
     WHERE company_id = @companyId AND batch_id = @batchId AND voided_at IS NULL`,
    { companyId, batchId: payment.batch_id }
  );
  const isMulti = siblings.length > 1;

  // Cash method: this payment's share was booked as paid, and only the rest as
  // payables at the year end. Undone now, that share would be booked nowhere.
  const [late] = await query(
    `SELECT b.vendor_ref, b.partner_name FROM payments p JOIN bills b ON b.company_id = p.company_id AND b.bill_id = p.bill_id
     WHERE p.company_id = @companyId AND p.batch_id = @batchId AND p.voided_at IS NULL AND b.cash_lines IS NOT NULL AND b.booked_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.company_id = p.company_id AND j.batch_id = p.batch_id AND j.bill_id = p.bill_id AND j.account_code = b.ap_account) LIMIT 1`,
    { companyId, batchId: payment.batch_id });
  if (late) throw Object.assign(te('Bill {ref} was booked as open at the year end, after this payment: the payment can’t be undone any more. Record a correction instead.', { ref: late.vendor_ref || late.partner_name }), { code: 'CONFLICT' });

  // Reverse the settlement journal (period-lock + double-reverse guards live in journal.reverse).
  // journal.reverse is batch-level — one call reverses the entire multi-bill journal batch.
  const { handleJournal } = require('./journal');
  await handleJournal({ ...ctx, _fromBill: true, body: { batchId: payment.batch_id } }, 'journal.reverse');

  if (isMulti) {
    // Multi-bill void: reverse the whole batch, then restore every sibling bill.
    const voidedPayments = [];
    for (const sib of siblings) {
      const billRows = await query(
        `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
        { companyId, billId: sib.bill_id }
      );
      if (billRows.length === 0) continue; // bill gone — skip (best effort)
      const sibBill = billRows[0];
      // amount_paid tracked in bill currency: unwind by the foreign amount when present
      const decrement = Number(sib.amount_foreign != null ? sib.amount_foreign : sib.amount);
      const newPaid = Math.max(0, Math.round((Number(sibBill.amount_paid) - decrement) * 10000) / 10000);
      // status stays 'posted' regardless of the resulting amount_paid — it's
      // no longer a tracked distinction (2026-09-15); amount_paid alone
      // carries how much of the bill is still outstanding.
      const newStatus = 'posted';
      await exec(
        `UPDATE bills SET amount_paid = @newPaid, status = @newStatus WHERE company_id = @companyId AND bill_id = @billId`,
        { companyId, billId: sib.bill_id, newPaid, newStatus }
      );
      await exec(
        `UPDATE payments SET voided_at = NOW(), voided_by = @voidedBy WHERE company_id = @companyId AND payment_id = @paymentId`,
        { companyId, paymentId: sib.payment_id, voidedBy: userEmail || 'user' }
      );

      await emitEvent(ctx, 'payment.voided', 'payment', sib.payment_id, {
        billId: sib.bill_id,
        amount: Number(sib.amount_foreign != null ? sib.amount_foreign : sib.amount),
        newStatus,
        amountPaid: newPaid,
      });
      voidedPayments.push({ paymentId: sib.payment_id, billId: sib.bill_id, newStatus, amountPaid: newPaid });
    }
    return { voided: true, paymentIds: voidedPayments.map((v) => v.paymentId), payments: voidedPayments };
  }

  // ── Single-bill void (existing path) ──
  const billRows = await query(
    `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId: payment.bill_id }
  );
  if (billRows.length === 0) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  const bill = billRows[0];
  if (bill.status === 'void') throw Object.assign(new Error('Bill is void'), { code: 'INVALID_STATUS' });

  // amount_paid is tracked in the bill's currency: unwind by the foreign amount when present
  const decrement = Number(payment.amount_foreign != null ? payment.amount_foreign : payment.amount);
  const newPaid = Math.max(0, Math.round((Number(bill.amount_paid) - decrement) * 10000) / 10000);
  // status stays 'posted' regardless of the resulting amount_paid — no
  // longer a tracked distinction (2026-09-15); amount_paid alone carries
  // how much of the bill is still outstanding.
  const newStatus = 'posted';
  await exec(
    `UPDATE bills SET amount_paid = @newPaid, status = @newStatus WHERE company_id = @companyId AND bill_id = @billId`,
    { companyId, billId: payment.bill_id, newPaid, newStatus }
  );
  await exec(
    `UPDATE payments SET voided_at = NOW(), voided_by = @voidedBy WHERE company_id = @companyId AND payment_id = @paymentId`,
    { companyId, paymentId, voidedBy: userEmail || 'user' }
  );

  // A2 (§3.2): emit payment.voided. Reverses the settlement journal,
  // decrements amount_paid, restores bill status (all done above).
  await emitEvent(ctx, 'payment.voided', 'payment', paymentId, {
    billId: payment.bill_id,
    amount: Number(payment.amount_foreign != null ? payment.amount_foreign : payment.amount),
    newStatus,
    amountPaid: newPaid,
  });

  return { voided: true, paymentId, newStatus, amountPaid: newPaid };
}

async function listBills(ctx) {
  const { companyId, body } = ctx;
  const { status, partner_name, description, dateFrom, dateTo, billIds, threshold } = body;

  if (threshold == null) {
    throw Object.assign(new Error('threshold required'), { code: 'INVALID_INPUT' });
  }

  let where = ` WHERE company_id = @companyId`;
  const params = { companyId };

  if (status) { where += ` AND status = @status`; params.status = status; }
  if (partner_name) { where += ` AND UPPER(partner_name) LIKE '%' || UPPER(@partner_name) || '%'`; params.partner_name = partner_name; }
  if (description) { where += ` AND UPPER(description) LIKE '%' || UPPER(@description) || '%'`; params.description = description; }
  if (dateFrom) { where += ` AND date >= @dateFrom`; params.dateFrom = dateFrom; }
  if (dateTo) { where += ` AND date <= @dateTo`; params.dateTo = dateTo; }
  // Explicit id set — the AP Control drill-through (e.g. "Bills (10)" /
  // "Posted (1,077)" / "Paid (126)") pins the list to exactly the bills the
  // clicked number was computed from, independent of whatever date range the
  // global Period Selector currently has active.
  if (Array.isArray(billIds) && billIds.length) {
    const placeholders = billIds.map((_, i) => `@bid${i}`).join(',');
    billIds.forEach((id, i) => { params[`bid${i}`] = id; });
    where += ` AND bill_id IN (${placeholders})`;
  }

  // Step 1: cheap COUNT — avoids materializing the full row set on the over-threshold path
  const countRow = await query(`SELECT COUNT(*) AS _total FROM bills` + where, params);
  const total = countRow[0]._total;

  if (total > threshold) {
    return { data: [], total, tooMany: true };
  }

  // Step 2: only fetch rows when under threshold — no LIMIT, the date range + threshold are the bounds
  const rows = await query(`SELECT * FROM bills` + where + ` ORDER BY date DESC, created_at DESC`, params);
  return { data: rows, total };
}

async function getBillLines(ctx) {
  const { companyId, body } = ctx;
  const { billId } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });
  // For draft bills, return stored draft_lines JSON instead of journal entries
  const billRows = await query(`SELECT status, draft_lines FROM bills WHERE company_id=@companyId AND bill_id=@billId LIMIT 1`, { companyId, billId });
  if (billRows.length === 0) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  if (billRows[0].status === 'draft') {
    const raw = billRows[0].draft_lines;
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      // Back-compat: pre-per-code-VAT drafts stored a bare lines array;
      // current drafts wrap it as { lines, vatAmountsStated }.
      const lines = Array.isArray(parsed) ? parsed : (parsed.lines || []);
      return lines.map((l, i) => ({
        entry_id: 'draft_' + i,
        account_code: l.expense_account || '',
        account_name: '',
        description: l.description || '',
        amount: l.amount || 0,
        vat_code: l.vat_code || null,
        wht_code: l.wht_code || null,
        cost_center: l.cost_center || null,
        profit_center: l.profit_center || null,
        currency: l.currency || null,
        fx_rate: 1,
        vat_amount_override: (l.vat_amount_override !== null && l.vat_amount_override !== undefined && !isNaN(Number(l.vat_amount_override))) ? Number(l.vat_amount_override) : null,
      }));
    } catch(e) { return []; }
  }
  // Posted/partial/paid/void: read from bill_lines subledger (P2-3)
  return query(
    `SELECT
       CAST(bl.line_number AS VARCHAR) AS entry_id,
       bl.expense_account AS account_code,
       a.account_name,
       bl.description,
       bl.amount,
       bl.vat_code,
       bl.wht_code,
       bl.cost_center,
       bl.profit_center,
       b.currency,
       b.fx_rate,
       bl.amount_home
     FROM bill_lines bl
     JOIN bills b ON b.company_id = bl.company_id AND b.bill_id = bl.bill_id
     LEFT JOIN accounts a ON a.company_id = bl.company_id AND a.account_code = bl.expense_account
     WHERE bl.company_id = @companyId AND bl.bill_id = @billId
     ORDER BY bl.line_number`,
    { companyId, billId }
  );
}

async function getAgingReport(ctx) {
  const { companyId, body } = ctx;
  const { asOfDate, currency } = body;
  const asOf = asOfDate || require('./dates').today();

  // What was open on that day (bills_open_at, db/macros.sql), so last year
  // end's ageing still shows the bills paid since.
  let sql = `
    SELECT
      b.bill_id, partner_name, vendor_ref, date, due_date, amount, currency,
      status, amount - o.open_amount AS amount_paid, b.ap_account, description,
      COALESCE(doc_type, 'bill') AS doc_type,
      -- A credit note's open credit counts negative (credit-notes spec §5).
      CASE WHEN COALESCE(doc_type, 'bill') = 'credit_note' THEN -o.open_amount ELSE o.open_amount END AS balance_due,
      -- The same in the company's currency, for totals over bills in several:
      -- what payables carry for the bill that day (year-end revaluation
      -- included), so ageing adds up to the ledger. A cash-method bill not in
      -- the ledger yet: at the bill's own rate.
      COALESCE((SELECT SUM(je.credit_home - je.debit_home) FROM journal_entries je
          WHERE je.company_id = b.company_id AND je.bill_id = b.bill_id AND je.account_code = b.ap_account AND je.date <= CAST(@asOf AS DATE)),
        ROUND(CASE WHEN COALESCE(doc_type, 'bill') = 'credit_note' THEN -o.open_amount ELSE o.open_amount END * COALESCE(b.fx_rate, 1), 2)) AS balance_due_home,
      CASE
        WHEN due_date IS NULL OR due_date >= @asOf THEN 'current'
        WHEN DATEDIFF('day', due_date::DATE, @asOf::DATE) <= 30 THEN '1_30'
        WHEN DATEDIFF('day', due_date::DATE, @asOf::DATE) <= 60 THEN '31_60'
        WHEN DATEDIFF('day', due_date::DATE, @asOf::DATE) <= 90 THEN '61_90'
        ELSE '90plus'
      END AS bucket,
      CASE WHEN due_date IS NULL THEN 0 ELSE DATEDIFF('day', due_date::DATE, @asOf::DATE) END AS days_overdue
    FROM bills b
    JOIN bills_open_at(@companyId, @asOf) o ON o.bill_id = b.bill_id
    WHERE company_id = @companyId
  `;
  const params = { companyId, asOf };
  if (currency) { sql += ` AND currency = @currency`; params.currency = currency; }
  sql += ` ORDER BY partner_name, due_date`;
  return query(sql, params);
}

// VAT per code as it was booked, which differs from rate × net when the amount
// on the invoice was typed in. Only when it adds up to the bill with its lines
// (cash accounting books VAT on payment, maybe in parts): otherwise null.
async function bookedVat(companyId, bill) {
  const p = { companyId, billId: bill.bill_id };
  const rows = await query(
    `SELECT vat_code, SUM(debit) AS dr, SUM(credit) AS cr FROM journal_entries
      WHERE company_id = @companyId AND bill_id = @billId AND reverses IS NULL
        AND vat_code IS NOT NULL AND ABS(COALESCE(vat_amount, 0)) > 0.004
      GROUP BY vat_code`, p);
  const wht = (await query(`SELECT COALESCE(SUM(ABS(wht_amount)), 0) AS w FROM journal_entries WHERE company_id = @companyId AND bill_id = @billId AND reverses IS NULL AND wht_code IS NOT NULL`, p))[0];
  const net = (await query(`SELECT COALESCE(SUM(amount), 0) AS n FROM bill_lines WHERE company_id = @companyId AND bill_id = @billId`, p))[0];
  const map = {};
  let vat = 0;
  for (const r of rows) {
    const dr = Number(r.dr) || 0, cr = Number(r.cr) || 0;
    if (dr > 0.004 && cr > 0.004) continue; // reverse charge: a pair, nothing on the invoice
    map[r.vat_code] = Math.round((dr + cr) * 100) / 100;
    vat += dr + cr;
  }
  const adds = Math.abs(Number(net.n) + vat - Number(wht.w) - Number(bill.amount)) < 0.01;
  return adds && Object.keys(map).length ? map : null;
}

async function getBill(ctx) {
  const { companyId, body } = ctx;
  const { billId } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });
  const rows = await query(
    `SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId }
  );
  if (!rows.length) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  const bill = rows[0];
  // Surface the per-code stated-VAT map (bill-edit.js grid) so a reopened
  // draft restores its override rows; a posted bill shows the VAT as booked.
  if (bill.status === 'draft' && bill.draft_lines) {
    try {
      const parsed = JSON.parse(bill.draft_lines);
      if (parsed && !Array.isArray(parsed) && parsed.vatAmountsStated) bill.vat_amounts_stated = parsed.vatAmountsStated;
    } catch (e) { /* malformed draft_lines — ignore, grid falls back to computed */ }
  } else if (bill.status !== 'draft') {
    const booked = await bookedVat(companyId, bill);
    if (booked) bill.vat_amounts_stated = booked;
  }
  return bill;
}

async function updateBill(ctx) {
  const { companyId, body } = ctx;
  const { billId, vendor_ref, due_date, description, payment_reference } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT status FROM bills WHERE company_id = @companyId AND bill_id = @billId LIMIT 1`,
    { companyId, billId }
  );
  if (!rows.length) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  if (rows[0].status === 'void') throw Object.assign(new Error('Cannot edit a voided bill'), { code: 'INVALID_STATUS' });

  const setParts = [];
  const params = { companyId, billId };
  if (vendor_ref !== undefined) { setParts.push('vendor_ref = @vendor_ref'); params.vendor_ref = vendor_ref || null; }
  if (due_date !== undefined && due_date) { setParts.push('due_date = @due_date'); params.due_date = due_date; }
  if (description !== undefined) { setParts.push('description = @description'); params.description = description || null; }
  let warning = null;
  if (payment_reference !== undefined) {
    const r = require('./paydetails').checkPaymentReference(payment_reference);
    if (!r.ok) warning = r.error; // saved anyway: a warning, as on posting
    setParts.push('payment_reference = @payment_reference'); params.payment_reference = r.value || null;
  }

  if (!setParts.length) return { updated: false, message: 'No fields to update' };

  await exec(
    `UPDATE bills SET ${setParts.join(', ')} WHERE company_id = @companyId AND bill_id = @billId`,
    params
  );
  return { updated: true, billId, warning };
}

async function saveDraftBill(ctx) {
  const { companyId, body } = ctx;
  const { bill } = body;
  if (!bill) throw Object.assign(new Error('bill required'), { code: 'INVALID_INPUT' });
  // partner_name and date optional — allows skeleton draft creation on row init

  // ── bills-partner-fk-spec §5: vendor-type guard (same as createBill) ──
  if (bill.partner_id) {
    const partnerRows = await query(
      `SELECT is_vendor FROM partners WHERE company_id = @companyId AND partner_id = @partnerId LIMIT 1`,
      { companyId, partnerId: bill.partner_id }
    );
    if (partnerRows.length && partnerRows[0].is_vendor === false) {
      throw Object.assign(new Error('Selected partner is not flagged as a vendor'), { code: 'INVALID_PARTNER_TYPE' });
    }
  }

  // Apply company default accounts (same safety net as createBill) so blank
  // expense/ap accounts fall back to settings before hitting NOT NULL constraints.
  const companyDefaults = await getCompanyDefaultAccounts(companyId);
  applyCompanyDefaults(bill, companyDefaults);

  const existing = bill.bill_id
    ? await query(`SELECT bill_id FROM bills WHERE bill_id = @id AND company_id = @cid AND status = 'draft' LIMIT 1`, { id: bill.bill_id, cid: companyId })
    : [];

  const billId = (existing.length && bill.bill_id) ? bill.bill_id : uuid();
  const now = new Date().toISOString();
  // P2-4: draft totals are computed server-side from lines (editor never sends
  // bill.amount); the client value is only a fallback for line-less drafts.
  // The total is GROSS (net + VAT) so the parent row matches the live editor
  // total. VAT per line is always computed (amount × rate from vat_codes) —
  // the only override surface is the bill-level stated VAT total (redesign
  // 2026-07-26). Reverse-charge VAT is self-assessed and never owed to the
  // partner, so it is NOT part of the bill gross.
  let totalAmount;
  let statedForDraft = null;
  if (Array.isArray(bill.lines) && bill.lines.length) {
    // Build a rate/RC cache for the VAT codes referenced by the lines.
    const seenCodes = Array.from(new Set(
      bill.lines.map(l => (l && l.vat_code ? String(l.vat_code).trim() : '')).filter(Boolean)
    ));
    const rateCache = {}; // code -> { rate, rc }
    if (seenCodes.length) {
      const placeholders = seenCodes.map((_, i) => `@vc${i}`).join(',');
      const params = { companyId };
      seenCodes.forEach((c, i) => { params[`vc${i}`] = c; });
      const rateRows = await query(
        `SELECT vat_code, rate, is_reverse_charge FROM vat_codes WHERE company_id = @companyId AND vat_code IN (${placeholders}) AND is_active = true`,
        params
      );
      for (const r of rateRows) rateCache[r.vat_code] = { rate: Number(r.rate), rc: !!r.is_reverse_charge };
    }
    const seenWhtCodes = Array.from(new Set(
      bill.lines.map(l => (l && l.wht_code ? String(l.wht_code).trim() : '')).filter(Boolean)
    ));
    const whtRateCache = {};
    if (seenWhtCodes.length) {
      const wPlaceholders = seenWhtCodes.map((_, i) => `@wc${i}`).join(',');
      const wParams = { companyId };
      seenWhtCodes.forEach((c, i) => { wParams[`wc${i}`] = c; });
      const whtRateRows = await query(
        `SELECT wht_code, rate FROM wht_codes WHERE company_id = @companyId AND wht_code IN (${wPlaceholders}) AND is_active = true`,
        wParams
      );
      for (const r of whtRateRows) whtRateCache[r.wht_code] = Number(r.rate);
    }
    let netTotal = 0, stdComputed = 0, legacyStatedSum = 0, sawLegacyOverride = false, whtTotal = 0;
    const perCodeComputed = {}; // code -> Σ computed, non-RC only — for the per-code override surface
    for (const l of bill.lines) {
      const amt = Number(l.amount || 0);
      netTotal += amt;
      const wcode = (l && l.wht_code ? String(l.wht_code).trim() : '');
      if (wcode && whtRateCache[wcode] != null) {
        whtTotal += Math.round(amt * whtRateCache[wcode] * 100) / 100;
      }
      const code = (l && l.vat_code ? String(l.vat_code).trim() : '');
      const info = code ? rateCache[code] : undefined;
      const computed = info ? Math.round(amt * info.rate * 100) / 100 : 0;
      if (info && info.rc) continue; // RC: self-assessed, always computed, never stated
      stdComputed += computed;
      if (code) perCodeComputed[code] = (perCodeComputed[code] || 0) + computed;
      const ov = l.vat_amount_override;
      if (ov !== null && ov !== undefined && ov !== '' && !isNaN(Number(ov))) {
        legacyStatedSum += Number(ov);
        sawLegacyOverride = true;
      } else {
        legacyStatedSum += computed;
      }
    }
    // Bill-level stated VAT total, three surfaces in order of precedence:
    // 1. bill.vat_amounts_stated (map, code -> amount) — bill-edit.js grid's
    //    per-code override rows.
    // 2. bill.vat_amount_stated (single number) — tree-table quick-entry /
    //    agent extraction, no per-code UI.
    // 3. legacy per-line vat_amount_override — pre-2026-07-26 drafts, lifted
    //    so they are not silently lost.
    const vatAmountsStated = (bill.vat_amounts_stated && typeof bill.vat_amounts_stated === 'object') ? bill.vat_amounts_stated : null;
    const raw = bill.vat_amount_stated;
    if (vatAmountsStated && Object.keys(vatAmountsStated).length) {
      let effTotal = 0;
      for (const code of Object.keys(perCodeComputed)) {
        const ov = vatAmountsStated[code];
        effTotal += (ov !== undefined && ov !== null && ov !== '' && !isNaN(Number(ov))) ? Number(ov) : perCodeComputed[code];
      }
      statedForDraft = Math.round(effTotal * 100) / 100;
    } else if (raw !== null && raw !== undefined && raw !== '' && !isNaN(Number(raw))) {
      statedForDraft = Number(raw);
    } else if (sawLegacyOverride && Math.round((legacyStatedSum - stdComputed) * 100) / 100 !== 0) {
      statedForDraft = Math.round(legacyStatedSum * 100) / 100;
    }
    // Stated VAT only counts toward gross when taxable (non-RC) lines exist —
    // mirrors createBill, which ignores stated otherwise (with a warning).
    totalAmount = netTotal + ((statedForDraft !== null && stdComputed > 0) ? statedForDraft : stdComputed) - whtTotal;
  } else {
    totalAmount = parseFloat(bill.amount) || 0;
  }

  // An unknown center is refused here, not first when the draft is posted.
  // Lines are checked on copies: a line keeps what was typed, and its linked
  // profit center is looked up again when the draft is posted.
  const centerWarnings = await resolveCenters(companyId, [bill, ...(bill.lines || []).map((l) => ({ ...l }))]);

  const draftPay = await billPayInfo(companyId, bill);

  // draft_lines carries the per-code stated-VAT map alongside the lines so a
  // reopened draft restores the grid's override rows exactly as left.
  const draftLinesJson = bill.lines ? JSON.stringify({
    lines: bill.lines,
    vatAmountsStated: (bill.vat_amounts_stated && typeof bill.vat_amounts_stated === 'object') ? bill.vat_amounts_stated : {},
  }) : null;

  const billRow = {
    company_id: companyId,
    bill_id: billId,
    partner_name: bill.partner_name,
    partner_id: bill.partner_id || null,
    vendor_ref: bill.vendor_ref || null,
    date: bill.date,
    due_date: bill.due_date || bill.date || null,
    amount: totalAmount,
    currency: bill.currency || (await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId`, { companyId }))[0]?.currency,
    fx_rate: bill.fx_rate || 1.0,
    amount_home: totalAmount * (bill.fx_rate || 1.0),
    expense_account: (bill.lines && bill.lines[0] && bill.lines[0].expense_account) || bill.expense_account || null,
    // Drafts may legitimately have no AP account yet (3-tier defaults allow
    // blank until post). Store '' (satisfies NOT NULL) — validateBill treats
    // blank as missing at post time.
    ap_account: bill.ap_account || '',
    vat_code: null,
    vat_amount: statedForDraft !== null ? statedForDraft : 0, // drafts: holds the bill-level stated VAT total (0 = none)
    net_amount: totalAmount,
    cost_center: bill.cost_center || null,
    profit_center: bill.profit_center || null,
    description: bill.description || null,
    status: 'draft',
    amount_paid: 0,
    draft_lines: draftLinesJson,
    doc_type: bill.doc_type === 'credit_note' ? 'credit_note' : 'bill',
    credits_bill_id: bill.doc_type === 'credit_note' ? (bill.credits_bill_id || null) : null,
    payment_reference: draftPay.payment_reference,
    pay_to: draftPay.pay_to,
    created_at: now,
    created_by: ctx.userEmail || null,
  };

  if (existing.length) {
    // update existing draft
    await query(
      `UPDATE bills SET partner_name=@partner_name, partner_id=@partner_id, vendor_ref=@vendor_ref, date=@date, due_date=@due_date, amount=@amount, currency=@currency, expense_account=@expense_account, ap_account=@ap_account, vat_amount=@vat_amount, cost_center=@cost_center, profit_center=@profit_center, description=@description, draft_lines=@draft_lines, doc_type=@doc_type, credits_bill_id=@credits_bill_id, payment_reference=@payment_reference, pay_to=@pay_to WHERE bill_id=@bill_id AND company_id=@company_id AND status='draft'`,
      { doc_type: billRow.doc_type, credits_bill_id: billRow.credits_bill_id, payment_reference: billRow.payment_reference, pay_to: billRow.pay_to, partner_name: billRow.partner_name, partner_id: billRow.partner_id, vendor_ref: billRow.vendor_ref, date: billRow.date, due_date: billRow.due_date, amount: billRow.amount, currency: billRow.currency, expense_account: billRow.expense_account, ap_account: billRow.ap_account, vat_amount: billRow.vat_amount, cost_center: billRow.cost_center, profit_center: billRow.profit_center, description: billRow.description, draft_lines: draftLinesJson, bill_id: billId, company_id: companyId }
    );
  } else {
    await bulkInsert('bills', [billRow]);
  }
  return { billId, status: 'draft', warnings: [...centerWarnings, ...draftPay.warnings] };
}

// ── Cash method: year-end booking of open bills (cash-method spec §6) ──────
// Every approved, unbooked, still-open bill dated on or before the fiscal
// year's last day gets its remaining cost booked as payables on that day:
// the unpaid share of its stored lines (expense, VAT, WHT) against CR AP,
// tagged with the bill, at the bill's own booking rate. booked_at is set, so
// from then on the bill is paid like an invoice-method bill (DR AP / CR bank)
// and appears in AP Control. dryRun returns the preview without writing.
async function bookOpenBills(ctx) {
  const { companyId, userEmail, body } = ctx;
  const asOf = body && body.asOf ? String(body.asOf).slice(0, 10) : null;
  if (!asOf) throw Object.assign(new Error('asOf (the fiscal year\u2019s last day) required'), { code: 'INVALID_INPUT' });
  const dryRun = !!(body && body.dryRun);
  const { cashShareLines } = require('./settlement');
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const rows = await query(
    `SELECT * FROM bills WHERE company_id = @companyId AND status = 'posted' AND booked_at IS NULL AND cash_lines IS NOT NULL
       AND CAST(date AS DATE) <= CAST(@asOf AS DATE) ORDER BY date`,
    { companyId, asOf }
  );
  const company = (await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0] || {};
  const preview = rows.map((b) => ({ billId: b.bill_id, docType: b.doc_type || 'bill', partner_name: b.partner_name, vendor_ref: b.vendor_ref, date: String(b.date).slice(0, 10),
    currency: b.currency, remaining: round4(Number(b.amount) - Number(b.amount_paid)) })).filter((x) => x.remaining > 0.005);
  if (!preview.length) return { asOf, dryRun, bills: preview, total: 0, vouchers: [] };

  const locked = await query(
    `SELECT period_name FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn FROM periods WHERE company_id = @companyId) WHERE rn = 1
       AND start_date <= CAST(@d AS DATE) AND end_date >= CAST(@d AS DATE) AND locked = true`,
    { companyId, d: asOf });
  if (locked.length && !dryRun) throw Object.assign(te('{asOf} is in a locked period ({value})', { asOf, value: locked[0].period_name }), { code: 'PERIOD_LOCKED' });

  const now = new Date().toISOString();
  const booked = [], planned = [];
  for (const b of rows) {
    const remaining = round4(Number(b.amount) - Number(b.amount_paid));
    if (!(remaining > 0.005)) continue;
    const isForeign = !!(b.currency && b.currency !== company.currency);
    const rate = isForeign ? (Number(b.fx_rate) || 1) : 1;
    const remainingHome = Math.round(remaining * rate * 100) / 100;
    const batchId = uuid();
    const mk = (l) => ({
      company_id: companyId, entry_id: uuid(), batch_id: batchId, date: asOf,
      account_code: l.account_code, debit: l.debit || 0, credit: l.credit || 0,
      currency: b.currency || company.currency, fx_rate: rate, debit_home: l.debit_home || 0, credit_home: l.credit_home || 0,
      vat_code: l.vat_code || null, vat_amount: l.vat_amount || 0, vat_amount_home: l.vat_amount_home || 0,
      net_amount: l.net_amount || 0, net_amount_home: l.net_amount_home || 0,
      description: `Year-end booking (cash method): ${b.partner_name} ${b.vendor_ref || ''}`.trim(), reference: null, source: 'bill.book_open',
      cost_center: l.cost_center || null, profit_center: l.profit_center || null, reverses: null, reversed_by: null,
      bill_id: b.bill_id, created_by: userEmail, created_at: now,
    });
    // A credit note (cash-method spec §7) is booked mirrored: its lines are
    // credits, and the open credit is a DR on payables (owed by the supplier).
    const isCn = (b.doc_type || 'bill') === 'credit_note';
    const lines = cashShareLines(b, Number(b.amount_paid), Number(b.amount), rate, remainingHome, isCn ? -1 : 1).map(mk);
    lines.push(isCn
      ? mk({ account_code: b.ap_account, debit: remaining, credit: 0, debit_home: remainingHome, credit_home: 0 })
      : mk({ account_code: b.ap_account, debit: 0, credit: remaining, debit_home: 0, credit_home: remainingHome }));
    if (dryRun) { planned.push(...lines); continue; }
    await bulkInsert('journal_entries', lines);
    await exec(`UPDATE bills SET booked_at = CAST(@d AS DATE) WHERE company_id = @companyId AND bill_id = @id`, { companyId, id: b.bill_id, d: asOf });
    booked.push({ billId: b.bill_id, batchId, remaining });
  }
  if (dryRun) return { asOf, dryRun, bills: preview, total: round4(preview.reduce((t, x) => t + x.remaining, 0)), vouchers: await require('./voucher-preview').previewVouchers(companyId, planned) };
  await emitEvent(ctx, 'bill.year_end_booked', 'company', companyId, { asOf, count: booked.length });
  return { asOf, dryRun: false, bills: preview, booked, total: round4(booked.reduce((t, x) => t + x.remaining, 0)) };
}

// ── Payment reference and "pay to" (2026-12-02) ────────────────────────────
// The OCR/message to pay with, and the destination printed on the invoice.
// A wrong OCR check digit, or an invoice asking for payment to a bankgiro /
// plusgiro / IBAN other than the vendor's stored one, is a warning (not a
// block): the human decides. Returns the values to store.
async function billPayInfo(companyId, bill) {
  const { checkPaymentReference, payToMismatch } = require('./paydetails');
  const warnings = [];
  const ref = checkPaymentReference(bill.payment_reference);
  if (!ref.ok) warnings.push(ref.error);
  let payTo = bill.pay_to;
  if (typeof payTo === 'string') { try { payTo = JSON.parse(payTo); } catch (e) { payTo = null; } }
  const hasPayTo = !!(payTo && (payTo.bankgiro || payTo.plusgiro || payTo.iban));
  if (hasPayTo && (bill.partner_id || bill.partner_name)) {
    const v = bill.partner_id
      ? await query(`SELECT name, bankgiro, plusgiro, iban FROM partners WHERE company_id = @c AND partner_id = @id LIMIT 1`, { c: companyId, id: bill.partner_id })
      : await query(`SELECT name, bankgiro, plusgiro, iban FROM partners WHERE company_id = @c AND LOWER(TRIM(name)) = LOWER(TRIM(@n)) AND is_vendor = TRUE LIMIT 1`, { c: companyId, n: bill.partner_name });
    const w = v.length ? payToMismatch(payTo, v[0], v[0].name) : null;
    if (w) warnings.push(w);
  }
  return { payment_reference: ref.value || null, pay_to: hasPayTo ? JSON.stringify({ bankgiro: payTo.bankgiro || null, plusgiro: payTo.plusgiro || null, iban: payTo.iban || null }) : null, warnings };
}

// ── Duplicate check for bills you enter yourself (2026-12-02) ──────────────
// Same vendor (partner_id, or name when ids are missing) and document type,
// not void/rejected:
//   exact   — same invoice number (case- and space-insensitive). A supplier's
//             invoice number is unique per supplier, so posting is blocked.
//   similar — same net amount (±0.01) dated within 7 days, different or no
//             invoice number. A warning only (dedup preference: fuzzy
//             matches warn, exact ones block).
// Drafts are never blocked here; agent drafts carry their own
// possible_duplicate flag (agent-loop.js _checkDuplicate).
async function findDuplicateBills(companyId, b) {
  const docType = b.doc_type === 'credit_note' ? 'credit_note' : 'bill';
  const params = { companyId, docType, pid: b.partner_id || null, pname: String(b.partner_name || '').trim(), excl: b.exclude_bill_id || '' };
  if (!params.pid && !params.pname) return { exact: [], similar: [] };
  const vendorSql = params.pid ? 'partner_id = @pid' : 'LOWER(TRIM(partner_name)) = LOWER(@pname)';
  const base = `FROM bills WHERE company_id = @companyId AND ${vendorSql}
      AND COALESCE(doc_type, 'bill') = @docType AND status NOT IN ('void', 'rejected', 'draft') AND bill_id <> @excl`;
  const cols = 'bill_id, vendor_ref, date, amount, net_amount, currency, status';
  const ref = String(b.vendor_ref || '').trim();
  const exact = ref
    ? await query(`SELECT ${cols} ${base} AND LOWER(REPLACE(TRIM(vendor_ref), ' ', '')) = LOWER(REPLACE(@ref, ' ', '')) ORDER BY date DESC LIMIT 5`, { ...params, ref })
    : [];
  let similar = [];
  const net = Number(b.net_amount);
  if (isFinite(net) && net > 0 && b.date) {
    similar = await query(
      `SELECT ${cols} ${base} AND ABS(net_amount - @net) <= 0.01
         AND ABS(DATEDIFF('day', CAST(date AS DATE), CAST(@d AS DATE))) <= 7
         AND (@ref = '' OR LOWER(REPLACE(TRIM(COALESCE(vendor_ref, '')), ' ', '')) <> LOWER(REPLACE(@ref, ' ', '')))
       ORDER BY date DESC LIMIT 5`,
      { ...params, net, d: String(b.date).slice(0, 10), ref });
  }
  return { exact, similar };
}

async function duplicatesAction(ctx) {
  const b = (ctx.body && ctx.body.bill) || {};
  const found = await findDuplicateBills(ctx.companyId, b);
  return { ...found, warnings: (await billPayInfo(ctx.companyId, b)).warnings };
}

// ── Supplier credit notes: applying credit (docs/ap-credit-notes-spec.md §4) ──

// Why a credit note can't be applied to this bill, or null when it can.
// Same vendor (partner_id, or name when ids are missing), currency and AP
// account; both posted; the target is a bill with an open balance.
function canApplyCredit(cn, tgt) {
  if (!cn || (cn.doc_type || 'bill') !== 'credit_note') return 'Not a credit note';
  if (cn.status !== 'posted') return 'The credit note is not posted (or has no open credit)';
  if (!tgt) return 'Bill not found';
  if ((tgt.doc_type || 'bill') !== 'bill') return 'Credit can only be applied to a bill';
  if (tgt.status !== 'posted') return 'The bill is not open (status ' + tgt.status + ')';
  const samePartner = (cn.partner_id && tgt.partner_id)
    ? cn.partner_id === tgt.partner_id
    : String(cn.partner_name || '').trim().toLowerCase() === String(tgt.partner_name || '').trim().toLowerCase();
  if (!samePartner) return 'The bill is from a different vendor';
  if ((cn.currency || '') !== (tgt.currency || '')) return 'The bill is in a different currency';
  if ((cn.ap_account || '') !== (tgt.ap_account || '')) return 'The bill uses a different payables account';
  return null;
}

// Apply a credit note to one or more bills: one journal batch moving the open
// amounts between the documents on the AP account (DR AP tagged to each bill,
// CR AP tagged to the credit note, plus an FX gain/loss line when the two were
// booked at different rates), then applyBillSettlement on every document with
// that batch_id. The existing payment void (voidBillPayment's multi-document
// path) undoes it.
async function applyCredit(ctx, creditNoteId, allocations, date) {
  const { companyId, userEmail } = ctx;
  const round4 = (n) => Math.round(n * 10000) / 10000;
  if (!creditNoteId) throw Object.assign(new Error('creditNoteId required'), { code: 'INVALID_INPUT' });
  if (!Array.isArray(allocations) || !allocations.length) throw Object.assign(new Error('allocations required'), { code: 'INVALID_INPUT' });
  const cn = (await query(`SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @id LIMIT 1`, { companyId, id: creditNoteId }))[0];
  if (!cn) throw Object.assign(new Error('Credit note not found'), { code: 'NOT_FOUND' });
  let remaining = round4(Number(cn.amount) - Number(cn.amount_paid));
  const seen = new Set();
  const targets = [];
  for (const a of allocations) {
    const amt = round4(Number(a && a.amount));
    if (!(amt > 0)) throw Object.assign(new Error('Each allocation needs a positive amount'), { code: 'INVALID_INPUT' });
    if (seen.has(a.billId)) throw Object.assign(new Error('A bill appears twice in the allocations'), { code: 'INVALID_INPUT' });
    seen.add(a.billId);
    const tgt = (await query(`SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @id LIMIT 1`, { companyId, id: a.billId }))[0];
    const why = canApplyCredit(cn, tgt);
    if (why) throw Object.assign(new Error(why), { code: 'VALIDATION' });
    const open = round4(Number(tgt.amount) - Number(tgt.amount_paid));
    if (amt > open + 0.005) throw Object.assign(te('{amt} is more than the bill\'s open balance ({open} {currency})', { amt: amt.toFixed(2), open: open.toFixed(2), currency: tgt.currency }), { code: 'VALIDATION' });
    targets.push({ tgt, amt });
  }
  const total = round4(targets.reduce((s2, t) => s2 + t.amt, 0));
  if (total > remaining + 0.005) throw Object.assign(te('{total} is more than the credit note\'s open credit ({remaining} {currency})', { total: total.toFixed(2), remaining: remaining.toFixed(2), currency: cn.currency }), { code: 'VALIDATION' });

  const allocDate = (date && /^\d{4}-\d{2}-\d{2}/.test(date)) ? String(date).slice(0, 10) : require('./dates').today();
  const locked = await query(
    `SELECT period_name FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn FROM periods WHERE company_id = @companyId) WHERE rn = 1
       AND start_date <= CAST(@d AS DATE) AND end_date >= CAST(@d AS DATE) AND locked = true`,
    { companyId, d: allocDate }
  );
  if (locked.length) throw Object.assign(te('The date {allocDate} is in a locked period ({value})', { allocDate, value: locked[0].period_name }), { code: 'PERIOD_LOCKED' });

  const company = (await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0];
  const homeCurrency = company && company.currency;
  const isForeign = !!(cn.currency && cn.currency !== homeCurrency);
  const fxRows = await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`, { companyId });
  const fxAccount = fxRows[0] ? fxRows[0].account_code : null;

  const batchId = uuid();
  const now = new Date().toISOString();
  const cnRate = isForeign ? (Number(cn.fx_rate) || 1) : 1;
  const lines = [];
  const mk = (account, debitHome, creditHome, foreign, billId, description) => ({
    company_id: companyId, entry_id: uuid(), batch_id: batchId, date: allocDate,
    account_code: account,
    debit: isForeign && foreign != null ? (debitHome ? foreign : 0) : debitHome,
    credit: isForeign && foreign != null ? (creditHome ? foreign : 0) : creditHome,
    currency: isForeign && foreign != null ? cn.currency : homeCurrency,
    fx_rate: isForeign && foreign != null ? (debitHome || creditHome) / foreign : 1.0,
    debit_home: debitHome, credit_home: creditHome,
    vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0,
    description, reference: null, source: 'bill.credit.apply',
    cost_center: null, profit_center: null, reverses: null, reversed_by: null,
    bill_id: billId, created_by: userEmail, created_at: now,
  });
  // Cash method (cash-method spec §7): applying credit is a settlement. A
  // side not booked yet books its cost share for the applied amount (the
  // bill's as debits, the credit note's mirrored lines as credits), at the
  // application date's rate; a booked side moves its AP line as before.
  const unbookedDoc = (d) => !d.booked_at && !!d.cash_lines;
  const { cashShareLines } = require('./settlement');
  let payRate = 1;
  if (isForeign && (unbookedDoc(cn) || targets.some((t) => unbookedDoc(t.tgt)))) {
    payRate = await getRate(cn.currency, homeCurrency, allocDate);
    if (payRate == null) throw Object.assign(te('No FX rate for {currency} on {allocDate} — add it on the Exchange Rates page', { currency: cn.currency, allocDate }), { code: 'VALIDATION' });
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  const shareRow = (l, billId) => ({
    ...mk(l.account_code, l.debit_home, l.credit_home, isForeign ? (l.debit || l.credit) : null, billId, l.description),
    vat_code: l.vat_code || null, vat_amount: l.vat_amount || 0, vat_amount_home: l.vat_amount_home || 0,
    net_amount: l.net_amount || 0, net_amount_home: l.net_amount_home || 0,
    cost_center: l.cost_center || null, profit_center: l.profit_center || null,
  });
  let fxNet = 0;
  let cnPrev = Number(cn.amount_paid) || 0;
  for (const { tgt, amt } of targets) {
    const label = `Credit note ${cn.vendor_ref || cn.bill_id} applied to bill ${tgt.vendor_ref || tgt.bill_id}`;
    let billHome, cnHome;
    if (unbookedDoc(tgt)) {
      billHome = r2(amt * payRate);
      const prev = Number(tgt.amount_paid) || 0;
      for (const l of cashShareLines(tgt, prev, prev + amt, payRate, billHome, 1)) lines.push(shareRow(l, tgt.bill_id));
    } else {
      billHome = isForeign ? r2(amt * (Number(tgt.fx_rate) || 1)) : round4(amt);
      lines.push(mk(tgt.ap_account, billHome, 0, amt, tgt.bill_id, label));
    }
    if (unbookedDoc(cn)) {
      cnHome = r2(amt * payRate);
      for (const l of cashShareLines(cn, cnPrev, cnPrev + amt, payRate, cnHome, -1)) lines.push(shareRow(l, cn.bill_id));
    } else {
      cnHome = isForeign ? r2(amt * cnRate) : round4(amt);
      lines.push(mk(cn.ap_account, 0, cnHome, amt, cn.bill_id, label));
    }
    cnPrev = round4(cnPrev + amt);
    fxNet = round4(fxNet + (cnHome - billHome)); // > 0: more credited than debited → balancing debit
  }
  if (Math.abs(fxNet) > 0.005) {
    if (!fxAccount) throw Object.assign(new Error('The two documents were booked at different exchange rates. In Accounting → Chart of Accounts, set Default to ‘FX Gain/Loss’ on an account to apply this credit.'), { code: 'VALIDATION' });
    lines.push(mk(fxAccount, fxNet > 0 ? fxNet : 0, fxNet < 0 ? -fxNet : 0, null, null, `FX difference on credit note ${cn.vendor_ref || cn.bill_id}`));
  }
  await bulkInsert('journal_entries', lines);

  const results = [];
  for (const { tgt, amt } of targets) {
    const newPaid = round4(Number(tgt.amount_paid) + amt);
    results.push(await applyBillSettlement({
      companyId, billId: tgt.bill_id, newAmountPaid: newPaid,
      newStatus: newPaid >= Number(tgt.amount) - 0.005 ? 'paid' : 'posted',
      bankAmount: round4(isForeign ? amt * (Number(tgt.fx_rate) || 1) : amt), amountForeign: isForeign ? amt : null,
      batchId, date: allocDate, method: 'credit_note', paymentReference: cn.vendor_ref || null,
    }));
  }
  const cnPaid = round4(Number(cn.amount_paid) + total);
  await applyBillSettlement({
    companyId, billId: cn.bill_id, newAmountPaid: cnPaid,
    newStatus: cnPaid >= Number(cn.amount) - 0.005 ? 'paid' : 'posted',
    bankAmount: round4(total * cnRate), amountForeign: isForeign ? total : null,
    batchId, date: allocDate, method: 'credit_note',
    paymentReference: targets.map((t) => t.tgt.vendor_ref || t.tgt.bill_id).join(', '),
  });
  await emitEvent(ctx, 'bill.credit_applied', 'bill', cn.bill_id, {
    creditNoteId: cn.bill_id, batchId, total, currency: cn.currency,
    allocations: targets.map((t) => ({ billId: t.tgt.bill_id, amount: t.amt })),
  });
  return { batchId, applied: total, openCredit: round4(Number(cn.amount) - cnPaid), allocations: results };
}

// Supplier refund of open credit (credit-notes spec §6): money received back
// against a credit note. DR bank / CR AP tagged to the credit note (at its
// booking rate), an FX gain/loss line when the refund's rate differs, then
// applyBillSettlement on the credit note with direction 'in'. Undo with
// payment.void (the single-payment path reverses the batch and restores
// amount_paid).
async function refundCredit(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { creditNoteId, date, bankAccount, amount, fxRate = null, reference = null } = body || {};
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const r2 = (n) => Math.round(n * 100) / 100;
  if (!creditNoteId || !date || !bankAccount) throw Object.assign(new Error('creditNoteId, date and bankAccount are required'), { code: 'INVALID_INPUT' });
  const cn = (await query(`SELECT * FROM bills WHERE company_id = @companyId AND bill_id = @id LIMIT 1`, { companyId, id: creditNoteId }))[0];
  if (!cn) throw Object.assign(new Error('Credit note not found'), { code: 'NOT_FOUND' });
  if ((cn.doc_type || 'bill') !== 'credit_note') throw Object.assign(new Error('A refund is recorded against a credit note'), { code: 'VALIDATION' });
  if (cn.status !== 'posted') throw Object.assign(new Error('The credit note has no open credit (status ' + cn.status + ')'), { code: 'INVALID_STATUS' });
  const open = round4(Number(cn.amount) - Number(cn.amount_paid));
  const amt = round4(Number(amount));
  if (!(amt > 0)) throw Object.assign(new Error('Refund amount must be positive'), { code: 'INVALID_INPUT' });
  if (amt > open + 0.005) throw Object.assign(te('{amt} is more than the credit note\'s open credit ({open} {currency})', { amt: amt.toFixed(2), open: open.toFixed(2), currency: cn.currency }), { code: 'VALIDATION' });

  const acct = await query(`SELECT cf_category FROM accounts WHERE company_id = @companyId AND account_code = @a AND is_active = true LIMIT 1`, { companyId, a: bankAccount });
  if (!acct.length) throw Object.assign(te('Unknown or inactive account: {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
  if (acct[0].cf_category !== 'Cash') throw Object.assign(te('Not a cash/bank account (cf_category must be \'Cash\'): {bankAccount}', { bankAccount }), { code: 'INVALID_ACCOUNT' });
  const d = String(date).slice(0, 10);
  const per = await query(
    `SELECT period_name, locked FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn FROM periods WHERE company_id = @companyId) WHERE rn = 1
       AND start_date <= CAST(@d AS DATE) AND end_date >= CAST(@d AS DATE)`, { companyId, d });
  if (!per.length) throw Object.assign(te('Date {d} does not fall within any defined accounting period', { d }), { code: 'VALIDATION' });
  if (per.some((p) => p.locked)) throw Object.assign(te('Date {d} is in a locked period', { d }), { code: 'PERIOD_LOCKED' });

  const company = (await query(`SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId }))[0] || {};
  const home = company.currency;
  const isForeign = !!(cn.currency && cn.currency !== home);
  let rate = 1;
  if (isForeign) {
    rate = fxRate != null ? Number(fxRate) : await getRate(cn.currency, home, d);
    if (rate == null) throw Object.assign(te('No FX rate for {currency} on {d} — add it on the Exchange Rates page', { currency: cn.currency, d }), { code: 'VALIDATION' });
  }
  const bankHome = r2(amt * rate);
  const cnHome = r2(amt * (isForeign ? (Number(cn.fx_rate) || 1) : 1));
  const fxRows = await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`, { companyId });
  const fxAccount = fxRows[0] ? fxRows[0].account_code : null;
  const diff = r2(bankHome - cnHome); // > 0: received more home currency than booked → gain (credit)
  if ((cn.booked_at || !cn.cash_lines) && Math.abs(diff) > 0.005 && !fxAccount) throw Object.assign(new Error('The refund’s exchange rate differs from the credit note’s. In Accounting → Chart of Accounts, set Default to ‘FX Gain/Loss’ on an account first.'), { code: 'VALIDATION' });

  const batchId = uuid();
  const now = new Date().toISOString();
  const desc = `Refund: credit note ${cn.vendor_ref || cn.bill_id} from ${cn.partner_name}`;
  const mk = (account, dh, ch, foreign) => ({
    company_id: companyId, entry_id: uuid(), batch_id: batchId, date: d, account_code: account,
    debit: isForeign && foreign != null ? (dh ? foreign : 0) : dh, credit: isForeign && foreign != null ? (ch ? foreign : 0) : ch,
    currency: isForeign && foreign != null ? cn.currency : home, fx_rate: isForeign && foreign != null ? (dh || ch) / foreign : 1,
    debit_home: dh, credit_home: ch, vat_code: null, vat_amount: 0, vat_amount_home: 0, net_amount: 0, net_amount_home: 0,
    description: desc, reference, source: 'bill.credit.refund', cost_center: null, profit_center: null,
    reverses: null, reversed_by: null, bill_id: cn.bill_id, created_by: userEmail, created_at: now,
  });
  let lines;
  if (!cn.booked_at && cn.cash_lines) {
    // Cash method, credit note not booked yet: the refund books its share of
    // the credit note's (mirrored) lines against the bank at the refund's
    // rate — no AP line, no FX difference (cash-method spec §7).
    const { cashShareLines } = require('./settlement');
    const prev = Number(cn.amount_paid) || 0;
    lines = [mk(bankAccount, bankHome, 0, amt)].concat(cashShareLines(cn, prev, prev + amt, rate, bankHome, -1).map((l) => ({
      ...mk(l.account_code, l.debit_home, l.credit_home, isForeign ? (l.debit || l.credit) : null),
      vat_code: l.vat_code || null, vat_amount: l.vat_amount || 0, vat_amount_home: l.vat_amount_home || 0,
      net_amount: l.net_amount || 0, net_amount_home: l.net_amount_home || 0,
      cost_center: l.cost_center || null, profit_center: l.profit_center || null,
    })));
  } else lines = [mk(bankAccount, bankHome, 0, amt), mk(cn.ap_account, 0, cnHome, amt)];
  if ((cn.booked_at || !cn.cash_lines) && Math.abs(diff) > 0.005) lines.push({ ...mk(fxAccount, diff < 0 ? -diff : 0, diff > 0 ? diff : 0, null), description: `FX difference on refund of credit note ${cn.vendor_ref || cn.bill_id}` });
  await bulkInsert('journal_entries', lines);
  const newPaid = round4(Number(cn.amount_paid) + amt);
  const r = await applyBillSettlement({
    companyId, billId: cn.bill_id, newAmountPaid: newPaid, newStatus: newPaid >= Number(cn.amount) - 0.005 ? 'paid' : 'posted',
    bankAmount: bankHome, amountForeign: isForeign ? amt : null, batchId, date: d, method: 'refund', paymentReference: reference, direction: 'in',
  });
  await emitEvent(ctx, 'bill.credit_refunded', 'bill', cn.bill_id, { creditNoteId: cn.bill_id, amount: amt, currency: cn.currency, batchId });
  return { batchId, paymentId: r.paymentId, refunded: amt, openCredit: round4(Number(cn.amount) - newPaid) };
}

async function applyCreditAction(ctx) {
  const { creditNoteId, allocations, date } = ctx.body || {};
  return applyCredit(ctx, creditNoteId, allocations, date);
}

async function deleteDraftBill(ctx) {
  const { companyId, body } = ctx;
  const { billId } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });

  // Verify the bill exists and is a draft (not posted)
  const rows = await query(
    `SELECT status FROM bills WHERE company_id = @companyId AND bill_id = @billId`,
    { companyId, billId }
  );
  if (rows.length === 0) {
    throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  }
  if (rows[0].status !== 'draft') {
    throw Object.assign(new Error('Only draft bills can be deleted. Use void for posted bills.'), { code: 'INVALID_STATUS' });
  }

  // Delete the draft bill (draft_lines are stored as a column on bills, so one delete suffices)
  await exec(
    `DELETE FROM bills WHERE company_id = @companyId AND bill_id = @billId`,
    { companyId, billId }
  );

  return { deleted: true, billId };
}

/**
 * bill.draft.reject — draft→rejected (terminal, never deleted). Mirrors
 * journal.js's rejectProposal exactly: note is REQUIRED (the agent reads
 * it via event.list and re-proposes corrected), atomic claim UPDATE...
 * RETURNING is the race-decider, idempotent at dispatch level. Unlike
 * bill.draft.delete (a hard DELETE, unchanged, still used elsewhere), the
 * row stays in place with status='rejected' so it shows up on Inbox's
 * Transactions tab under the rejected filter the same way a rejected
 * journal proposal does.
 */
async function rejectDraftBill(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { billId, note } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });
  if (!note || String(note).trim() === '') {
    throw Object.assign(new Error('note is required to reject a draft bill (the agent reads the reason and re-proposes corrected)'), { code: 'INVALID_INPUT' });
  }

  const reviewer = userEmail || 'anonymous';
  const now = new Date().toISOString();
  const claim = await query(
    `UPDATE bills
     SET status='rejected', reviewed_by=@reviewedBy, reviewed_at=@now, review_note=@note
     WHERE company_id=@companyId AND bill_id=@billId AND status='draft'
     RETURNING bill_id`,
    { reviewedBy: reviewer, now, note: String(note), companyId, billId });
  if (claim.length === 0) {
    const cur = await query(`SELECT status FROM bills WHERE company_id=@companyId AND bill_id=@billId`, { companyId, billId });
    if (cur.length === 0) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
    throw Object.assign(te('Cannot reject a bill in status \'{value}\' (only \'draft\' can be rejected)', { value: cur[0].status }), { code: 'INVALID_STATUS' });
  }

  return { rejected: true, billId };
}

async function postDraftBill(ctx) {
  const { companyId, body } = ctx;
  const { billId, bill: overrides, _preview } = body;
  if (!billId) throw Object.assign(new Error('billId required'), { code: 'INVALID_INPUT' });

  // Preview (bill.draft.preview) also covers rejected drafts — Inbox shows
  // their lines too; posting stays draft-only.
  const rows = _preview
    ? await query(`SELECT * FROM bills WHERE bill_id=@id AND company_id=@cid AND status IN ('draft','rejected') LIMIT 1`, { id: billId, cid: companyId })
    : await query(`SELECT * FROM bills WHERE bill_id=@id AND company_id=@cid AND status='draft' LIMIT 1`, { id: billId, cid: companyId });
  if (!rows.length) throw Object.assign(new Error('Draft bill not found'), { code: 'NOT_FOUND' });
  const draft = rows[0];

  // Apply any overrides from the post review popup (e.g. updated account codes)
  const bill = { ...draft, ...(overrides || {}) };

  // Resolve lines: prefer stored draft_lines JSON, fall back to single-line from bill row.
  // Back-compat: pre-per-code-VAT drafts stored a bare lines array; current
  // drafts wrap it as { lines, vatAmountsStated }.
  let draftLines = null;
  let draftVatAmountsStated = null;
  if (draft.draft_lines) {
    try {
      const parsed = JSON.parse(draft.draft_lines);
      if (Array.isArray(parsed)) {
        draftLines = parsed;
      } else if (parsed && typeof parsed === 'object') {
        draftLines = Array.isArray(parsed.lines) ? parsed.lines : null;
        draftVatAmountsStated = (parsed.vatAmountsStated && typeof parsed.vatAmountsStated === 'object') ? parsed.vatAmountsStated : null;
      }
    } catch (e) { draftLines = null; }
  }
  const resolvedLines = (Array.isArray(draftLines) && draftLines.length > 0)
    ? draftLines.map(function (l) {
        return {
          expense_account: l.expense_account,
          amount: Number(l.amount),
          vat_code: l.vat_code || null,
          description: l.description || '',
          cost_center: l.cost_center || null,
          profit_center: l.profit_center || null,
          wht_code: l.wht_code || null,
        };
      })
    : [
        { expense_account: bill.expense_account, amount: bill.amount, vat_code: bill.vat_code || null, description: bill.description || '' },
      ];

  // Overrides from the post review popup (e.g. user-edited lines) take precedence
  const finalLines = (overrides && Array.isArray(overrides.lines) && overrides.lines.length > 0)
    ? overrides.lines
    : resolvedLines;

  // Per-code stated VAT (bill-edit.js grid). Precedence: explicit map from
  // the post popup → map stored on the draft row at save time. When present,
  // this wins outright over the legacy single-number surface below.
  let vatAmountsStatedForPost = null;
  if (overrides && overrides.vat_amounts_stated && typeof overrides.vat_amounts_stated === 'object') {
    vatAmountsStatedForPost = overrides.vat_amounts_stated;
  } else if (draftVatAmountsStated && Object.keys(draftVatAmountsStated).length) {
    vatAmountsStatedForPost = draftVatAmountsStated;
  }

  // Bill-level stated VAT (redesign 2026-07-26) — legacy single-number
  // surface, still used by tree-table quick-entry and the agent pipeline.
  // Precedence: explicit value from the post popup → value stored on the
  // draft row at save time (bills.vat_amount holds the stated total for
  // drafts; 0 = none) → lift legacy per-line overrides from pre-redesign
  // draft JSON so the supplier-stated total is not silently lost.
  let statedForPost = null;
  if (!vatAmountsStatedForPost) {
    const _rawStated = overrides && overrides.vat_amount_stated;
    if (_rawStated !== null && _rawStated !== undefined && _rawStated !== '' && !isNaN(Number(_rawStated))) {
      statedForPost = Number(_rawStated);
    } else if (Number(draft.vat_amount) > 0) {
      statedForPost = Number(draft.vat_amount);
    } else if (Array.isArray(draftLines) && draftLines.some(l => l && l.vat_amount_override !== null && l.vat_amount_override !== undefined && !isNaN(Number(l.vat_amount_override)))) {
      const _codes = Array.from(new Set(draftLines.map(l => (l && l.vat_code ? String(l.vat_code).trim() : '')).filter(Boolean)));
      const _info = {};
      if (_codes.length) {
        const _ph = _codes.map((_, i) => `@c${i}`).join(',');
        const _params = { companyId };
        _codes.forEach((c, i) => { _params[`c${i}`] = c; });
        const _rows = await query(`SELECT vat_code, rate, is_reverse_charge FROM vat_codes WHERE company_id = @companyId AND vat_code IN (${_ph}) AND is_active = true`, _params);
        for (const r of _rows) _info[r.vat_code] = { rate: Number(r.rate), rc: !!r.is_reverse_charge };
      }
      let _lifted = 0, _computedStd = 0;
      for (const l of draftLines) {
        const _amt = Number(l.amount || 0);
        const _ci = l.vat_code ? _info[String(l.vat_code).trim()] : undefined;
        if (_ci && _ci.rc) continue; // RC overrides were always ignored (read-only)
        const _computed = _ci ? Math.round(_amt * _ci.rate * 100) / 100 : 0;
        _computedStd += _computed;
        const _ov = l.vat_amount_override;
        _lifted += (_ov !== null && _ov !== undefined && !isNaN(Number(_ov))) ? Number(_ov) : _computed;
      }
      if (Math.round((_lifted - _computedStd) * 100) / 100 !== 0) statedForPost = Math.round(_lifted * 100) / 100;
    }
  }

  // Reuse createBill logic by delegating
  return createBill({
    ...ctx,
    body: {
      bill: {
        partner_name: bill.partner_name,
        partner_id: bill.partner_id || null,
        vendor_ref: bill.vendor_ref,
        date: bill.date,
        due_date: bill.due_date,
        // Coerce the DECIMAL-string amount from the draft row; 0 → createBill
        // derives the total from lines instead of failing positivity.
        amount: Number(bill.amount) || 0,
        currency: bill.currency,
        ap_account: bill.ap_account,
        expense_account: bill.expense_account,
        cost_center: bill.cost_center || null,
        profit_center: bill.profit_center || null,
        description: bill.description,
        fx_rate: bill.fx_rate,
        lines: finalLines,
        vat_amounts_stated: vatAmountsStatedForPost || undefined,
        vat_amount_stated: statedForPost,
        doc_type: bill.doc_type === 'credit_note' ? 'credit_note' : 'bill',
        credits_bill_id: bill.credits_bill_id || null,
        payment_reference: bill.payment_reference || null,
        pay_to: bill.pay_to || null,
      },
      _replaceDraftId: billId, // signal to createBill to UPDATE the draft row in-place
      _preview: !!_preview,
    }
  });
}


module.exports = { handleBills, getWriteOffThreshold, listBills, getBillLines, validateBillForPayment, draftVatWarnings };
