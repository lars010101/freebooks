'use strict';
/**
 * freeBooks — Bank statement processing
 * Ported from BigQuery Cloud Function to DuckDB/Express.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { query, exec } = require('./db');
const { usableCenters } = require('./centers');
const { amountSignMatches, normalizeDescription, parseAmount, partnerNameMatch } = require('./mapping-utils');
const { buildAllocationLines } = require('./settlement');
const { getRate } = require('./fx');
const bankReceipts = require('./bank-receipts');

async function handleBank(ctx, action) {
  switch (action) {
    case 'bank.reconcile.list':  return listReconcile(ctx);
    case 'bank.reconcile.clear': return clearReconcile(ctx);
    case 'bank.reconcile.balance': return saveStatementBalance(ctx);
    case 'bank.uncleared.list':  return listAllUncleared(ctx);
    case 'bank.match':           return matchLine(ctx);
    case 'bank.match.toggleSettlement': return toggleSettlement(ctx);
    default:
      throw Object.assign(te('Unknown bank action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

// ── §6: specificity scoring (longest-match-wins) + §5.3 amount_sign filter ─
// Collect ALL matching rules, sort by pattern length descending (most specific
// first), then by priority ASC as tiebreaker. Return the first match whose
// amount_sign is compatible with the line's direction (§6.4).
function matchMapping(mappings, description, amount) {
  if (!description) return null;
  const desc = description.toUpperCase();
  const matches = [];
  for (const m of mappings) {
    const pattern = m.pattern.toUpperCase();
    let matched = false;
    switch (m.match_type) {
      case 'exact':        matched = (desc === pattern); break;
      case 'starts_with':  matched = desc.startsWith(pattern.replace(/\*$/, '')); break;
      case 'contains':     matched = desc.includes(pattern.replace(/\*/g, '')); break;
      case 'regex':
        try { matched = new RegExp(m.pattern, 'i').test(description); } catch { /* invalid regex */ }
        break;
    }
    if (matched) matches.push(m);
  }
  if (matches.length === 0) return null;
  // A rule for the statement's own account before a general one (#326 —
  // callers pass only those two kinds), then pattern length descending (most
  // specific first), then priority ASC.
  matches.sort((a, b) => {
    const acctDiff = (b.statement_account ? 1 : 0) - (a.statement_account ? 1 : 0);
    if (acctDiff !== 0) return acctDiff;
    const lenDiff = (b.pattern || '').length - (a.pattern || '').length;
    if (lenDiff !== 0) return lenDiff;
    return (a.priority || 100) - (b.priority || 100);
  });
  // §6.4: iterate sorted matches, return first with compatible amount_sign.
  if (amount !== undefined && amount !== null) {
    for (const m of matches) {
      if (amountSignMatches(m.amount_sign, amount)) return m;
    }
    // Pattern matched but no amount_sign-compatible rule → no match
    return null;
  }
  return matches[0];
}

/**
 * B4 (bank-matching-spec §4.1) — richer open-item amount matcher with
 * discrepancy classification. Reused by matchLine (tier 2) so the per-line API
 * returns the structured { bill, discrepancy_type, delta, confidence } shape
 * the agent expects, rather than matchBillRow's flat tier strings.
 *
 * Discrepancy types (§4.1):
 *   open_item_exact            — |delta| < 0.01                  conf 1.00
 *   early_payment_discount    — 1-2% below invoice               conf 0.85
 *   bank_fee_netted           — small fixed delta 5..50          conf 0.70
 *   bank_fee_added            — paid up to 50 above, bill named  conf 0.75
 *   fx_rounding               — cross-currency (bill≠bank)       conf 0.65
 *   partial_payment           — amount < invoice (>2% below)     conf 0.50
 *
 * Partner name / vendor_ref corroboration (mirrors matchBillRow) promotes
 * lower-confidence tolerance matches to 'high'.
 * Returns null if no open bill is a plausible amount match.
 */
// bank-matching-spec.md §4.3: corroborate via vendor_ref (word-boundary
// regex, strong signal) or the partner's name. The name check is the shared
// partnerNameMatch (mapping-utils.js, #305) — the same matcher tier 3 uses —
// which handles truncation ("NORTHST") and abbreviation ("NSTAR") of a
// registered name like "NorthStar Pte Ltd". Returns 'ref' | 'name' | null;
// ref is the stronger of the two and is returned in preference to name.
function corroborate(desc, partner, ref) {
  if (ref) {
    const token = new RegExp('(^|[^A-Z0-9])' + ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Z0-9]|$)');
    if (token.test(desc)) return 'ref';
  }
  if (partner && partnerNameMatch(desc, partner)) return 'name';
  if (ref && desc.includes(ref)) return 'ref';
  return null;
}

/** The text names this bill: its supplier, or its number (3+ characters) as a whole word. */
function namesBill(description, bill) {
  const desc = String(description || '').toUpperCase();
  const ref = String(bill.vendor_ref || '').trim().toUpperCase();
  if (corroborate(desc, String(bill.partner_name || '').toUpperCase(), '')) return true;
  return ref.length >= 3 && new RegExp('(^|[^A-Z0-9])' + ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Z0-9]|$)').test(desc);
}

/** The bank account when none is chosen: the setting, else the account whose Default is ‘Cash’ in the chart. */
async function defaultBankAccount(companyId, setting) {
  if (setting === undefined) {
    const s = await query(`SELECT value FROM settings WHERE company_id = @companyId AND key = 'default_bank_account'`, { companyId });
    setting = s.length ? s[0].value : '';
  }
  if (setting) return setting;
  const a = await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'Cash' AND is_active = TRUE ORDER BY account_code LIMIT 1`, { companyId });
  return a.length ? a[0].account_code : '';
}

/**
 * buildFxSettlementLines — the proper booking-rate/FX-gain-loss entry for
 * settling a foreign-currency bill via bank-match, for an EXPLICIT mode
 * ('full' | 'partial'). Shared by matchLine's initial (default) proposal
 * and the bank.match.toggleSettlement action (human override). Returns
 * {blocked:true, blockedReason} when the entry can't be safely built —
 * never falls back to an imprecise/unbalanced entry (bank-match-bill-
 * settlement-spec.md: approval must be refused, not silently degraded).
 *
 * @param {string} companyId
 * @param {object} bill        - needs ap_account, fx_rate, currency, amount, amount_paid
 * @param {number} bankAmount  - the observed bank-side amount (home currency, positive)
 * @param {'full'|'partial'} mode
 * @param {string} homeCurrency
 * @returns {Promise<{blocked:boolean, blockedReason?:string, apLine?, fxLine?, bankShare?, settledForeign?}>}
 */
async function buildFxSettlementLines(companyId, bill, bankAmount, mode, homeCurrency) {
  const bookingRate = Number(bill.fx_rate) || 0;
  if (!(bookingRate > 0)) {
    return { blocked: true, blockedReason: `Bill ${bill.bill_id} has no valid booking FX rate — cannot settle via bank-match. Check the bill's stored FX rate.` };
  }
  const outstandingForeign = Number(bill.amount) - Number(bill.amount_paid);
  let settledForeign, bankRate;
  if (mode === 'full') {
    // Closing payment — settle the FULL remaining foreign balance. The
    // booking-rate method clears AP at the ORIGINAL booking rate regardless
    // of what actually happened; back out the implied actual rate from what
    // the bank paid so the FX gain/loss line absorbs exactly the difference.
    settledForeign = outstandingForeign;
    bankRate = settledForeign > 0 ? (bankAmount / settledForeign) : bookingRate;
  } else {
    // partial: one bank-side number can't independently separate "how much
    // was paid" from "what rate applied" — assume the booking rate (no FX
    // difference on a still-open bill), producing a clean 2-line entry.
    settledForeign = bankAmount / bookingRate;
    bankRate = bookingRate;
  }
  const fxRows = await query(
    `SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = 'FX Gain/Loss' AND is_active = true LIMIT 1`,
    { companyId }
  );
  const fxAccount = fxRows[0]?.account_code || null;
  const alloc = buildAllocationLines({ bill, allocAmount: settledForeign, bankRate, fxAccount, homeCurrency });
  if (!alloc.fxLine && Math.abs(alloc.fxDiff) > 0.005) {
    // Real drift, no FX Gain/Loss account to absorb it. Posting AP at the
    // booking rate against the bank line at the bank rate would be an
    // UNBALANCED entry; posting AP at the bank rate instead (settleBillPayment's
    // own manual-payment fallback) would break approve-time settlement's
    // assumption that the AP line's debit IS the booking-rate amount.
    // Refuse rather than guess.
    return { blocked: true, blockedReason: te('No account is set for exchange differences. In Accounting → Chart of Accounts, set Default to ‘FX Gain/Loss’ on an account before approving this foreign-currency settlement.').message };
  }
  return { blocked: false, apLine: alloc.apLine, fxLine: alloc.fxLine, bankShare: alloc.bankShare, settledForeign };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}

// Issue #303: Tier 2 shortfall types the vendor treats as FINAL settlement —
// the bank paid less than the outstanding balance and no further payment is
// coming. Each maps to the account role that absorbs the shortfall.
const SHORTFALL_ROLES = {
  early_payment_discount: 'Discount received',
  bank_fee_netted: 'Bank charges',
  bank_fee_added: 'Bank charges', // paid more than the bill: the fee on top
};

/**
 * The account for a Default: the one set in the chart, else the account the
 * jurisdiction's standard chart uses for it, when the company has that one
 * (charts made before the standard chart named it). `standard` is that
 * account, for telling the user what to add.
 */
async function roleAccount(companyId, role) {
  const set = await query(`SELECT account_code FROM accounts WHERE company_id = @companyId AND default_role = @role AND is_active = true LIMIT 1`, { companyId, role });
  if (set.length) return { code: set[0].account_code };
  const co = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const standard = require('./jurisdiction-packs').packAccountForRole(co.length ? co[0].jurisdiction : null, role);
  if (!standard) return { code: null };
  const has = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @code AND is_active = true LIMIT 1`, { companyId, code: standard.account_code });
  return { code: has.length ? standard.account_code : null, standard };
}

/**
 * buildShortfallSettlementLines — home-currency bill paid short by an agreed
 * discount or a netted fee (issue #303). 'full' closes the bill on approve:
 *
 *   DR AP                outstanding   (bank amount + shortfall)
 *   CR Input VAT (code)  shortfall × bill's VAT share, per standard code
 *                        (early_payment_discount only — a discount received
 *                        reduces the input VAT claimed; signed vat_adjust so
 *                        the VAT return nets it)
 *   CR Discount received / Bank charges   the rest of the shortfall
 *
 * (The bank line, CR bank amount, is built by the caller.) Every line
 * returned is tagged bill_id so journal.approve's settlement sums them back
 * to the bank amount for payments.amount, and toggleSettlement can recover
 * the bank amount from the tagged lines. 'partial' = the plain pay-down.
 *
 * @returns {Promise<{blocked:boolean, blockedReason?:string, lines?:object[]}>}
 *   lines are raw {account_code, debit, credit, vat_adjust?}; caller adds
 *   date/description/bill_id.
 */
async function buildShortfallSettlementLines(companyId, bill, bankAmount, discrepancyType, mode) {
  const outstanding = round4(Number(bill.amount_home) - Number(bill.amount_paid));
  const shortfall = round4(outstanding - bankAmount);
  const feeAdded = discrepancyType === 'bank_fee_added'; // shortfall is negative: the fee
  if (!feeAdded && (mode !== 'full' || !(shortfall > 0))) {
    return { blocked: false, lines: [{ account_code: bill.ap_account, debit: bankAmount, credit: 0 }] };
  }
  const role = SHORTFALL_ROLES[discrepancyType];
  const { code: shortfallAccount, standard } = await roleAccount(companyId, role);
  if (!shortfallAccount && feeAdded) {
    const error = te('No account is set for ‘{role}’. In Accounting → Chart of Accounts, set Default to ‘{role}’ on an account, then choose Full on this suggestion.', { role });
    return { blocked: true, blockedReason: error.message, error };
  }
  if (!shortfallAccount && standard) {
    const error = te('No account is set for ‘{role}’. Add {account} in Accounting → Chart of Accounts, then choose Full on this suggestion; or switch it to Partial to leave {amount} open.', { role, account: standard.account_code + ' ' + standard.account_name, amount: shortfall.toFixed(2) });
    return { blocked: true, blockedReason: error.message, error };
  }
  if (!shortfallAccount) {
    const error = te('No account is set for ‘{role}’. In Accounting → Chart of Accounts, set Default to ‘{role}’ on an account, or switch this match to Partial to leave {amount} open.', { role, amount: shortfall.toFixed(2) });
    return { blocked: true, blockedReason: error.message, error };
  }

  const lines = [{ account_code: bill.ap_account, debit: outstanding, credit: 0 }];
  if (feeAdded) return { blocked: false, lines: lines.concat([{ account_code: shortfallAccount, debit: round4(-shortfall), credit: 0 }]) };
  let remaining = shortfall;
  if (discrepancyType === 'early_payment_discount') {
    // The bill's own posted standard-VAT lines (DR side = the original
    // posting; reverse-charge codes are excluded — their input/output pair
    // nets to zero and a discount doesn't change that). Gross base = what
    // the vendor invoiced: AP plus any VAT-inclusive WHT withheld.
    const vatRows = await query(
      `SELECT je.account_code, je.vat_code,
              SUM(je.debit_home) AS vat, SUM(je.net_amount_home) AS net
       FROM journal_entries je
       JOIN vat_codes vc ON vc.company_id = je.company_id AND vc.vat_code = je.vat_code
       WHERE je.company_id = @companyId AND je.bill_id = @billId
         AND je.debit_home > 0 AND je.reversed_by IS NULL AND je.reverses IS NULL
         AND vc.is_reverse_charge = false
       GROUP BY je.account_code, je.vat_code
       ORDER BY je.vat_code`,
      { companyId, billId: bill.bill_id }
    );
    const gross = Number(bill.amount_home) + (Number(bill.wht_amount) || 0) * (Number(bill.fx_rate) || 1);
    if (gross > 0) {
      for (const r of vatRows) {
        const vatPart = round2(shortfall * Number(r.vat) / gross);
        if (!(vatPart > 0)) continue;
        const netPart = round2(shortfall * Number(r.net) / gross);
        lines.push({ account_code: r.account_code, debit: 0, credit: vatPart, vat_adjust: { vat_code: r.vat_code, vat_amount: -vatPart, net_amount: -netPart } });
        remaining = round4(remaining - vatPart);
      }
    }
  }
  lines.push({ account_code: shortfallAccount, debit: 0, credit: remaining });
  return { blocked: false, lines };
}

// A customer's payment (bank-receipts.js): switch to the other plan. One that
// was blocked for want of an account is tried again as it is first.
async function toggleReceipt(ctx, proposalId) {
  const { companyId } = ctx;
  const [row] = await query(`SELECT match_meta FROM journal_proposals WHERE company_id = @companyId AND proposal_id = @proposalId AND status = 'proposed'`, { companyId, proposalId });
  let meta = null;
  try { meta = row && JSON.parse(row.match_meta || 'null'); } catch (e) { meta = null; }
  if (!meta || !meta.receipt) return null;
  const { kind, mode, body, other } = meta.receipt, blocked = !!(meta.settlement && meta.settlement.blocked);
  const next = blocked || !other ? meta.receipt : { kind, mode: other.mode, body: other.body, other: { mode, body } };
  const lines = await bankReceipts.planned(ctx, next);
  meta.receipt = next;
  meta.settlement = next.other ? { mode: next.mode, blocked: false } : null;
  await exec(`UPDATE journal_proposals SET lines = @lines, match_meta = @meta, updated_at = @now WHERE company_id = @companyId AND proposal_id = @proposalId AND status = 'proposed'`,
    { companyId, proposalId, lines: JSON.stringify(lines), meta: JSON.stringify(meta), now: new Date().toISOString() });
  return { proposalId, mode: next.mode };
}

// Human-reviewer override of the §4.4 band-classification default. Flips a
// still-proposed proposal's tagged AP/FX lines between 'full' and 'partial'
// settlement of the foreign bill. The bank-side line is never touched: for
// both modes in buildFxSettlementLines, bankShare is algebraically identical
// to the bank amount actually observed on the statement line, so the
// currently-tagged lines are always enough to recover it exactly.
//
// This bypasses journal.propose's upsert path deliberately — that path is
// actor-restricted to the original proposer (created_by = @proposer), so a
// human reviewer toggling settlement (a different actor) could not use it.
async function toggleSettlement(ctx) {
  const { companyId, body } = ctx;
  const { proposalId, billId } = body;
  const receipt = proposalId && await toggleReceipt(ctx, proposalId);
  if (receipt) return receipt;
  if (!proposalId || !billId) throw Object.assign(new Error('proposalId and billId required'), { code: 'INVALID_INPUT' });

  const rows = await query(
    `SELECT lines, match_meta, status FROM journal_proposals WHERE company_id=@companyId AND proposal_id=@proposalId LIMIT 1`,
    { companyId, proposalId }
  );
  if (!rows.length) throw Object.assign(new Error('Proposal not found'), { code: 'NOT_FOUND' });
  if (rows[0].status !== 'proposed') throw Object.assign(te('Cannot change settlement on a proposal in status \'{value}\'', { value: rows[0].status }), { code: 'INVALID_STATUS' });

  let lines;
  try { lines = JSON.parse(rows[0].lines || '[]'); } catch (e) { throw Object.assign(new Error('Proposal lines are not valid JSON'), { code: 'CONFLICT' }); }
  let matchMeta = {};
  try { matchMeta = rows[0].match_meta ? JSON.parse(rows[0].match_meta) : {}; } catch (e) { matchMeta = {}; }

  const taggedLines = lines.filter((l) => l.bill_id === billId);
  if (!taggedLines.length) throw Object.assign(new Error('No lines in this proposal are tagged to that bill'), { code: 'INVALID_INPUT' });
  const otherLines = lines.filter((l) => l.bill_id !== billId);
  const bankAmount = round4(taggedLines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
  const sampleLine = taggedLines[0];

  const billRows = await query(
    `SELECT bill_id, ap_account, fx_rate, currency, amount, amount_home, amount_paid, wht_amount FROM bills WHERE company_id=@companyId AND bill_id=@billId LIMIT 1`,
    { companyId, billId }
  );
  if (!billRows.length) throw Object.assign(new Error('Bill not found'), { code: 'NOT_FOUND' });
  const bill = billRows[0];

  const companyRows = await query(`SELECT currency FROM v_companies_latest WHERE company_id=@companyId LIMIT 1`, { companyId });
  const homeCurrency = companyRows[0]?.currency || 'USD';

  const currentMode = (matchMeta.settlement && matchMeta.settlement.mode) || 'full';
  const newMode = currentMode === 'full' ? 'partial' : 'full';
  const { enrichAndValidate, buildProposeWarnings, attachmentCountForProposal } = require('./journal');
  // The lines change, so what there is to warn about does too.
  const warningsOf = async (w) => JSON.stringify(buildProposeWarnings(w, await attachmentCountForProposal(companyId, proposalId)));

  // Issue #303: home-currency discount/fee shortfall — rebuild the tagged
  // lines (AP + discount/fee + VAT share) for the new mode; bank line untouched.
  if (matchMeta.settlement && matchMeta.settlement.kind === 'shortfall') {
    const discrepancyType = matchMeta.settlement.discrepancy_type;
    // Blocked for want of an account that is there now: becomes a working
    // Full, not Partial. A fee on top has no Partial.
    let sf = matchMeta.settlement.blocked || discrepancyType === 'bank_fee_added'
      ? await buildShortfallSettlementLines(companyId, bill, bankAmount, discrepancyType, 'full') : null;
    const mode = sf && (!sf.blocked || discrepancyType === 'bank_fee_added') ? 'full' : newMode;
    if (!sf || mode !== 'full') sf = await buildShortfallSettlementLines(companyId, bill, bankAmount, discrepancyType, mode);
    if (sf.blocked) throw Object.assign(sf.error || new Error(sf.blockedReason), { code: 'VALIDATION' });
    const rawLines = otherLines.concat(sf.lines.map((l) => ({ ...l, date: sampleLine.date, description: sampleLine.description, bill_id: billId })));
    const { enrichedLines, warnings, validation } = await enrichAndValidate(companyId, rawLines);
    if (!validation.valid) {
      throw Object.assign(new Error((validation.errors || []).join('; ')), { code: 'VALIDATION', details: { errors: validation.errors, warnings: validation.warnings } });
    }
    matchMeta.settlement = { ...matchMeta.settlement, mode, blocked: false, blockedReason: undefined };
    await exec(
      `UPDATE journal_proposals SET lines=@lines, warnings=@warnings, match_meta=@matchMeta, updated_at=@now WHERE company_id=@companyId AND proposal_id=@proposalId AND status='proposed'`,
      { lines: JSON.stringify(enrichedLines), warnings: await warningsOf(warnings), matchMeta: JSON.stringify(matchMeta), now: new Date().toISOString(), companyId, proposalId }
    );
    return { proposalId, billId, mode };
  }

  const fx = await buildFxSettlementLines(companyId, bill, bankAmount, newMode, homeCurrency);
  if (fx.blocked) {
    throw Object.assign(new Error(fx.blockedReason), { code: 'VALIDATION' });
  }
  // §2.1's tagged AP/FX lines are stored fully ENRICHED (currency, fx_rate,
  // debit_home/credit_home, vat_* — postJournalBatch reads these straight off
  // the stored proposal at approve time, it does not re-derive them). Handing
  // buildAllocationLines' bare {account_code, debit, credit} straight to the
  // stored lines array would leave those columns NULL and fail postJournalBatch's
  // NOT NULL constraints. Re-run the same enrichAndValidate pipeline
  // proposeEntry uses so the toggled lines end up enriched identically —
  // otherLines pass through unchanged (already enriched; recomputing off their
  // own currency/vat_code is idempotent).
  const rawApLine ={ account_code: fx.apLine.account_code, date: sampleLine.date, description: sampleLine.description, debit: fx.apLine.debit, credit: fx.apLine.credit, bill_id: billId };
  const rawLines = otherLines.concat([rawApLine]);
  if (fx.fxLine) rawLines.push({ account_code: fx.fxLine.account_code, date: sampleLine.date, description: fx.fxLine.description || sampleLine.description, debit: fx.fxLine.debit, credit: fx.fxLine.credit, bill_id: billId });

  const { enrichedLines, warnings, validation } = await enrichAndValidate(companyId, rawLines);
  if (!validation.valid) {
    throw Object.assign(new Error((validation.errors || []).join('; ')), { code: 'VALIDATION', details: { errors: validation.errors, warnings: validation.warnings } });
  }

  matchMeta.settlement = { billId, mode: newMode, blocked: false };

  await exec(
    `UPDATE journal_proposals SET lines=@lines, warnings=@warnings, match_meta=@matchMeta, updated_at=@now WHERE company_id=@companyId AND proposal_id=@proposalId AND status='proposed'`,
    { lines: JSON.stringify(enrichedLines), warnings: await warningsOf(warnings), matchMeta: JSON.stringify(matchMeta), now: new Date().toISOString(), companyId, proposalId }
  );

  return { proposalId, billId, mode: newMode };
}

// OCR first (2026-12-02): when the bank line's text contains exactly one
// open bill's OCR reference (digits, 5+ long, as a whole number in the text),
// that bill is the candidate — the usual amount logic then classifies it
// (exact, discount, fee, partial) against that bill alone, at full
// confidence. No OCR hit, or more than one: the amount logic runs over all
// open bills as before.
function matchOpenItem(openBills, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct) {
  if (Array.isArray(openBills) && openBills.length) {
    const tokens = new Set(String(description || '').replace(/(\d)[ -](?=\d)/g, '$1').match(/\d{5,}/g) || []);
    const hits = tokens.size ? openBills.filter((b) => {
      const ocr = String(b.payment_reference || '').replace(/[\s-]/g, '');
      return /^\d{5,}$/.test(ocr) && tokens.has(ocr);
    }) : [];
    if (hits.length === 1) {
      const m = matchOpenItemByAmount(hits, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct);
      if (m) return Object.assign(m, { confidence: 1.0, matched_by: 'ocr' });
    }
    // Invoice number next (2026-12-02): exactly one open bill whose number
    // (3+ characters) stands as a whole token in the text → match against
    // that bill alone, so a smaller amount can't be read as a partial payment
    // of some other bill that happens to be bigger.
    const desc = String(description || '').toUpperCase();
    const refHits = openBills.filter((b) => {
      const ref = String(b.vendor_ref || '').trim().toUpperCase();
      return ref.length >= 3 && new RegExp('(^|[^A-Z0-9])' + ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Z0-9]|$)').test(desc);
    });
    if (refHits.length === 1) {
      const m = matchOpenItemByAmount(refHits, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct);
      if (m) return Object.assign(m, { matched_by: 'ref' });
    }
  }
  // The text names a supplier with open bills: only those are candidates, and
  // when none fits, no other supplier's bill is guessed at — an equal amount
  // elsewhere is a coincidence (2026-12-25: "SIGMA HYRA" was matched to Omega
  // Hyra, whose bill of the same amount was due first).
  const named = (openBills || []).filter((b) => namesBill(description, b));
  if (named.length) {
    const m = matchOpenItemByAmount(named, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct);
    // Several of its bills adding up exactly beat a part payment of a bigger one.
    if (m && m.discrepancy_type === 'open_item_exact') return m;
    return matchBillSum(named, amount, homeCurrency) || m;
  }
  return matchOpenItemByAmount(openBills, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct);
}

function matchOpenItemByAmount(openBills, amount, description, homeCurrency, lineDate, fxBandPct, billMatchTolerancePct) {
  const tolerancePct = billMatchTolerancePct != null && !isNaN(billMatchTolerancePct) ? billMatchTolerancePct : 0.02;
  if (!Array.isArray(openBills) || openBills.length === 0) return null;
  const desc = (description || '').toUpperCase();
  const absAmount = Math.abs(amount);
  const isForeign = (b) => !!(b.currency && b.currency !== homeCurrency);

  // 1) Exact amount match (within 0.01) — prefer partner/ref corroboration.
  // Foreign bills never reach this (§4.4): amount_home is booked at the
  // invoice-date rate, settlement happens later at a different rate, so a
  // bit-exact match against a genuinely foreign bill essentially never
  // occurs — treating it as an exact-match candidate at all is misleading.
  const exact = openBills.filter((b) => !isForeign(b) && Math.abs(Number(b.outstanding) - absAmount) < 0.01)
    .map((bill) => ({ bill, corr: corroborate(desc, (bill.partner_name || '').toUpperCase(), (bill.vendor_ref || '').toUpperCase()) }));
  if (exact.length) {
    const pick = exact.find((e) => e.corr === 'ref') || exact.find((e) => e.corr);
    // Equal bills from different suppliers and a text that names neither: no
    // guess. From one supplier: the one due first.
    const suppliers = new Set(exact.map((e) => (e.bill.partner_name || '').toUpperCase()));
    if (!pick && suppliers.size > 1) return null;
    return { bill: (pick || exact[0]).bill, discrepancy_type: 'open_item_exact', delta: 0, confidence: pick ? 1.0 : 0.95 };
  }

  // 2) Tolerance matches — classify the discrepancy (§4.1). Home-currency
  // bills only — foreign bills are handled separately in step 2b (§4.4),
  // which needs a currency-consistent band, not this generic tolerance math.
  // Candidate cardinality (§4's 2026-09-01 amendment, generalized to this
  // path by issue #133): gather every bill that satisfies some tolerance
  // band rather than returning the first hit in due_date order — a
  // same-amount coincidence against the wrong bill is a real risk once more
  // than one bill qualifies, so an ambiguous case falls through (to 1:N,
  // then tier 4) instead of silently picking whichever sorted first.
  const toleranceMatches = [];
  for (const bill of openBills) {
    if (isForeign(bill)) continue;
    const outstanding = Number(bill.outstanding);
    if (!outstanding || outstanding <= 0) continue;
    const delta = outstanding - absAmount; // positive ⇒ bank paid less than invoice
    const absDelta = Math.abs(delta);
    if (absDelta < 0.01) continue; // already handled as exact above
    // Paid up to 50 more: the bank's fee on top, when the text names the bill.
    // Any larger overpayment is left to the later steps.
    if (delta < 0) {
      if (absDelta <= 50 && namesBill(description, bill)) toleranceMatches.push({ bill, discrepancy_type: 'bank_fee_added', delta, confidence: 0.75 });
      continue;
    }

    const pct = delta / outstanding;
    let discrepancy_type = null;
    let confidence = 0.70;
    // Upper bound is the configurable bill_match_tolerance_pct (Settings →
    // Extensions, issue #133); lower bound stays a fixed 1% — the
    // commercial-terms anchor for "early payment discount" (e.g. 2/10 net 30).
    if (pct >= 0.01 && pct <= tolerancePct) {
      discrepancy_type = 'early_payment_discount';
      confidence = 0.85;
    } else if (absDelta >= 5 && absDelta <= 50) {
      discrepancy_type = 'bank_fee_netted';
      confidence = 0.70;
    } else if (absAmount < outstanding) {
      discrepancy_type = 'partial_payment';
      confidence = 0.50;
    }
    if (!discrepancy_type) continue;
    // Any smaller amount "fits" as a part payment, and 5–50 is a large share of
    // a small bill: only for a bill the text names (salaries and tax were
    // suggested as part payments of whichever big bill was open).
    if ((discrepancy_type === 'partial_payment' || (discrepancy_type === 'bank_fee_netted' && pct > 0.05))
        && !namesBill(description, bill)) continue;

    // Partner/ref corroboration promotes the match (same logic as exact path).
    const partner = (bill.partner_name || '').toUpperCase();
    const ref = (bill.vendor_ref || '').toUpperCase();
    const corrType = corroborate(desc, partner, ref);
    if (corrType) confidence = Math.min(1.0, confidence + 0.10);

    toleranceMatches.push({ bill, discrepancy_type, delta, confidence });
  }
  if (toleranceMatches.length === 1) return toleranceMatches[0];
  // A bill plus its fee, before a part payment of a bigger bill.
  const withFee = toleranceMatches.filter((t) => t.discrepancy_type === 'bank_fee_added');
  if (withFee.length === 1 && toleranceMatches.every((t) => t === withFee[0] || t.discrepancy_type === 'partial_payment')) return withFee[0];
  // 0 candidates (nothing in band) or >1 (more than one open bill fits some
  // tolerance band — genuinely ambiguous which one this is) — fall through
  // rather than guess, same discipline as the FX path below.

  // 2b) Foreign-currency bills — bounded band anchored on the bill's own
  // booking rate (bank-matching-spec §4.4), not the generic tolerance math
  // above and not matchLine's amount_home-based `outstanding` column (that
  // mixes a home-currency amount_home with a foreign-currency amount_paid
  // for any previously-partially-paid foreign bill — bank-match-bill-
  // settlement-spec.md §8). Corroboration GATES a candidate here rather
  // than just boosting confidence — the band is wide enough that amount
  // alone isn't sufficient evidence a same-amount coincidence is this bill.
  if (fxBandPct != null) {
    const candidates = [];
    for (const bill of openBills) {
      if (!isForeign(bill)) continue;
      const outstandingForeign = Number(bill.amount) - Number(bill.amount_paid);
      const rate = Number(bill.fx_rate);
      if (!(outstandingForeign > 0) || !(rate > 0)) continue;
      const expectedHome = outstandingForeign * rate;
      const expectedMax = expectedHome * (1 + fxBandPct);
      if (absAmount > expectedMax) continue; // outside the band even with the FX allowance
      const partner = (bill.partner_name || '').toUpperCase();
      const ref = (bill.vendor_ref || '').toUpperCase();
      const corrType = corroborate(desc, partner, ref);
      if (!corrType) continue; // gate: no corroboration → not a candidate at all
      // Below half the expected amount even with the FX allowance looks
      // more like a deliberate partial payment than rate drift.
      const discrepancy_type = absAmount >= expectedHome * 0.5 ? 'fx_rounding' : 'partial_payment';
      candidates.push({ bill, discrepancy_type, corrType, expectedHome });
    }
    if (candidates.length === 1) {
      const { bill, discrepancy_type, corrType, expectedHome } = candidates[0];
      let confidence = discrepancy_type === 'fx_rounding'
        ? (corrType === 'ref' ? 0.75 : 0.65)
        : (corrType === 'ref' ? 0.55 : 0.45);
      // Due-date proximity (§4.4) — a confidence modifier, not a gate: real
      // payments cluster near their due date; one far off either side is
      // weaker evidence even with amount + corroboration already in hand.
      if (lineDate && bill.due_date) {
        const days = Math.round((new Date(lineDate) - new Date(bill.due_date)) / 86400000);
        if (Math.abs(days) <= 7) confidence = Math.min(1.0, confidence + 0.05);
        else if (days > 60) confidence = Math.max(0, confidence - 0.10);
      }
      return { bill, discrepancy_type, delta: expectedHome - absAmount, confidence };
    }
    // 0 candidates (nothing both in-band and corroborated) or >1 (more than
    // one foreign bill both fits the band and corroborates — genuinely
    // ambiguous which one this is) — fall through to tier 4 rather than
    // guess. This is the same candidate-cardinality discipline §4.2 already
    // applies to N:M, just reachable here from a single bank line too.
  }

  return matchBillSum(openBills, amount, homeCurrency);
}

function matchBillSum(openBills, amount, homeCurrency) {
  const absAmount = Math.abs(amount);
  const isForeign = (b) => !!(b.currency && b.currency !== homeCurrency);
  // 1:N — one transaction settles 2-8 open bills from the same partner
  // (bank-matching-spec §4.1). Brute-force with cap N ≤ 8. Home-currency
  // only — a foreign bill's `outstanding` here is the same currency-mixing
  // column step 2b avoids; summing it into a combo would inherit the bug.
  const byVendor = new Map();
  for (const bill of openBills) {
    if (isForeign(bill)) continue;
    const v = (bill.partner_name || '').toUpperCase();
    if (!v) continue;
    if (!byVendor.has(v)) byVendor.set(v, []);
    byVendor.get(v).push(bill);
  }
  for (const [, bills] of byVendor) {
    if (bills.length < 2) continue;
    // Cap N at 8; iterate subset sizes 2..8.
    for (let n = 2; n <= Math.min(8, bills.length); n++) {
      const combos = combinations(bills, n);
      for (const combo of combos) {
        const sum = combo.reduce((s, b) => s + Number(b.outstanding), 0);
        if (Math.abs(sum - absAmount) < 0.01) {
          return {
            bill: combo[0],          // primary bill (first by due_date ordering)
            bills: combo,            // full set for the agent's evidence
            discrepancy_type: 'open_item_exact',
            delta: 0,
            confidence: 0.90,         // multi-invoice exact sum, slightly below single exact
          };
        }
      }
    }
  }

  return null;
}

// k-combinations of an array (order preserved by index, not by value).
/**
 * Transfer matching: an entry that already books this statement line.
 * Same account, same side (+ = debit the account, − = credit it — the same
 * convention bank.match books with), the same home amount, dated within
 * `transfer_match_days` (setting, default 5) of the line, not reversed, and
 * not yet confirmed by a statement for this account (reconciliations).
 * Also pending proposals made from ANOTHER account's statement. The single
 * closest candidate wins; two equally close → null (no guess; normal
 * matching runs).
 * @returns {{batchId, date, reference}|{proposalId, date, matchMeta}|null}
 */
async function findBookedTransfer(companyId, account, amount, date) {
  if (!account || !Number.isFinite(amount) || amount === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const st = await query(`SELECT value FROM settings WHERE company_id = @companyId AND key = 'transfer_match_days'`, { companyId });
  const days = Math.max(0, Math.min(31, parseInt((st[0] && st[0].value) || '5', 10) || 5));
  const side = amount > 0 ? 'debit_home' : 'credit_home';
  const abs = Math.round(Math.abs(amount) * 100) / 100;
  const shift = (n) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const from = shift(-days), to = shift(days);
  const dist = (d) => Math.abs((new Date(String(d).slice(0, 10) + 'T00:00:00Z') - new Date(date + 'T00:00:00Z')) / 86400000);

  const posted = await query(
    `SELECT je.batch_id, MIN(je.date)::VARCHAR AS d, MAX(je.reference) AS reference, SUM(je.${side}) AS amt
     FROM journal_entries je
     WHERE je.company_id = @companyId AND je.account_code = @account
       AND je.date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)
       AND je.reversed_by IS NULL AND je.reverses IS NULL
       AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.company_id = je.company_id AND r.batch_id = je.batch_id AND r.account_code = je.account_code)
     GROUP BY je.batch_id
     HAVING ABS(SUM(je.${side}) - @abs) < 0.005`,
    { companyId, account, from, to, abs });
  const cands = posted.map((r) => ({ batchId: r.batch_id, date: String(r.d).slice(0, 10), reference: r.reference, dist: dist(r.d) }));

  const pending = await query(
    `SELECT proposal_id, date::VARCHAR AS d, lines, match_meta FROM journal_proposals
     WHERE company_id = @companyId AND status = 'proposed' AND date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)`,
    { companyId, from, to });
  for (const p of pending) {
    let mm = {}; let ls = [];
    try { mm = p.match_meta ? JSON.parse(p.match_meta) : {}; } catch (e) { mm = {}; }
    try { ls = JSON.parse(p.lines || '[]'); } catch (e) { ls = []; }
    if (mm.statement_account === account) continue; // another line of this same account's statements
    if ((mm.also_clears || []).includes(account)) continue; // already claimed by a line of this account
    const key = amount > 0 ? 'debit' : 'credit';
    const sum = ls.filter((l) => l.account_code === account).reduce((t, l) => t + (Number(l[key + '_home'] != null ? l[key + '_home'] : l[key]) || 0), 0);
    if (Math.abs(sum - abs) < 0.005) cands.push({ proposalId: p.proposal_id, date: String(p.d).slice(0, 10), matchMeta: mm, dist: dist(p.d) });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.dist - b.dist);
  if (cands.length > 1 && cands[1].dist === cands[0].dist) return null; // ambiguous
  return cands[0];
}

function combinations(arr, k) {
  const out = [];
  const n = arr.length;
  if (k > n) return out;
  const idx = Array.from({ length: k }, (_, i) => i);
  while (true) {
    out.push(idx.map((i) => arr[i]));
    // find rightmost index that can advance
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i--;
    if (i < 0) break;
    idx[i]++;
    for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
  }
  return out;
}

/**
 * B4 (bank-matching-spec §8.2) — bank.match handler.
 *
 * Runs the deterministic tiers 1-3 against a single statement line and returns
 * structured match results with per-dimension confidence + evidence. The agent
 * (or human UI) then decides what to do — this action does NOT write to the
 * database (catalog mutating:false); it never proposes. Tier 4 (LLM) is the
 * caller's responsibility when this returns { matched: false, reason: 'no_match' }.
 *
 * Input line: { date, amount, description, counterparty?, transaction_id? }
 * Pre-cascade (§1.1): idempotency dedup against journal_proposals.source_transaction_id.
 *
 * Output (matched): { matched:true, tier, source_type, confidence, evidence,
 *   suggested_dimensions, lines }
 * Output (no match): { matched:false, reason:'no_match' }
 * Output (duplicate): { matched:false, reason:'duplicate', existing_proposal_id }
 */
async function matchLine(ctx) {
  const { companyId, body } = ctx;
  let line = body && body.line;
  const bankAccountParam = body && body.bankAccount;

  if (!line || typeof line !== 'object') {
    throw Object.assign(new Error('line object required'), { code: 'INVALID_INPUT' });
  }
  if (line.amount == null || line.description == null || line.date == null) {
    throw Object.assign(new Error('line requires date, amount, description'), { code: 'INVALID_INPUT' });
  }
  const printedAmount = line.amount; // part of the id below: as printed
  const parsedAmount = parseAmount(line.amount);
  if (parsedAmount === null) throw Object.assign(new Error('line.amount is not an amount'), { code: 'INVALID_INPUT' });
  line = { ...line, amount: parsedAmount };

  // Resolve bank account: explicit param → settings default.
  const bankAccount = bankAccountParam || await defaultBankAccount(companyId) || null;

  // ── Pre-cascade idempotency dedup (§1.1) ──────────────────────────────────
  // If we already have a journal_proposal for this transaction (bank-provided
  // id, or a content hash we synthesized), don't re-match — return duplicate.
  // source_tx_id: set by the statement processor, numbered for identical
  // lines in one statement (agent-loop.js processBankStatement).
  const sourceTransactionId = line.source_tx_id || line.transaction_id ||
    `${line.date}|${printedAmount}|${line.description}|${bankAccount || ''}`;
  const dupRows = await query(
    `SELECT p.proposal_id, p.status, p.lines,
            EXISTS (SELECT 1 FROM journal_entries je WHERE je.company_id = p.company_id AND je.batch_id = COALESCE(p.corrected_by_batch_id, p.batch_id) AND je.reversed_by IS NOT NULL) AS undone,
            p.corrected_by_batch_id IS NOT NULL AS corrected
     FROM journal_proposals p
     WHERE p.company_id = @companyId AND p.source_transaction_id = @sourceTransactionId`,
    { companyId, sourceTransactionId }
  );
  // A rejected suggestion, or one whose entry was undone, leaves the line
  // unbooked: importing it again suggests anew (2026-12-25; it only said
  // "duplicate", so a wrong match could never be redone from the statement).
  const live = dupRows.find((p) => (p.status !== 'rejected' || p.corrected) && !p.undone);
  if (live) return { matched: false, reason: 'duplicate', existing_proposal_id: live.proposal_id };
  // The bills it was wrongly matched to come last (undone) or not at all
  // (rejected).
  const taggedIn = (rows, key) => new Set(rows.flatMap((p) => {
    try { return JSON.parse(p.lines || '[]').map((l) => l[key]).filter(Boolean); } catch (e) { return []; }
  }));
  const billsOf = (rows) => taggedIn(rows, 'bill_id');
  const rejectedBills = billsOf(dupRows.filter((p) => p.status === 'rejected'));
  const undoneBills = billsOf(dupRows.filter((p) => p.undone));
  const rejectedInvoices = taggedIn(dupRows.filter((p) => p.status === 'rejected'), 'invoice_id');
  const undoneInvoices = taggedIn(dupRows.filter((p) => p.undone), 'invoice_id');
  // A line handled earlier by transfer matching (no proposal of its own).
  const seenRows = await query(
    `SELECT s.outcome, s.batch_id, s.proposal_id,
            (EXISTS (SELECT 1 FROM journal_entries je WHERE je.company_id = s.company_id AND je.batch_id = COALESCE(s.batch_id, p.batch_id) AND je.reversed_by IS NOT NULL)
             OR COALESCE(p.status, '') = 'rejected') AS undone
     FROM statement_lines_seen s
     LEFT JOIN journal_proposals p ON p.company_id = s.company_id AND p.proposal_id = s.proposal_id
     WHERE s.company_id = @companyId AND s.source_transaction_id = @sourceTransactionId LIMIT 1`,
    { companyId, sourceTransactionId }
  );
  if (seenRows.length > 0 && seenRows[0].undone) {
    await exec(`DELETE FROM statement_lines_seen WHERE company_id = @companyId AND source_transaction_id = @sourceTransactionId`, { companyId, sourceTransactionId });
  } else if (seenRows.length > 0) {
    return { matched: false, reason: 'duplicate', existing_proposal_id: seenRows[0].proposal_id || null, existing_batch_id: seenRows[0].batch_id || null };
  }

  // ── Transfer matching (2026-12-08) ────────────────────────────────────────
  // The transaction may already be booked from the other side: a payment
  // from the bank to the tax account is on both statements. Before any rule
  // or AI suggestion, look for an entry (or a pending proposal from another
  // statement) with the same amount on this account, on the same side,
  // within a few days, that no statement has confirmed yet.
  if (bankAccount) {
    const transfer = await findBookedTransfer(companyId, bankAccount, Number(line.amount), String(line.date).slice(0, 10));
    if (transfer && transfer.batchId) {
      await exec(
        `INSERT INTO reconciliations (company_id, batch_id, account_code, cleared_at, cleared_by)
         VALUES (@companyId, @batchId, @account, NOW(), 'statement') ON CONFLICT DO NOTHING`,
        { companyId, batchId: transfer.batchId, account: bankAccount });
      await exec(
        `INSERT INTO statement_lines_seen (company_id, account_code, source_transaction_id, outcome, batch_id)
         VALUES (@companyId, @account, @src, 'already_booked', @batchId) ON CONFLICT DO NOTHING`,
        { companyId, account: bankAccount, src: sourceTransactionId, batchId: transfer.batchId });
      return { matched: false, reason: 'already_booked', existing_batch_id: transfer.batchId, reference: transfer.reference || null,
        evidence: `Already booked: ${transfer.reference || transfer.batchId} on ${transfer.date} (${Math.abs(Number(line.amount)).toFixed(2)} on ${bankAccount})` };
    }
    if (transfer && transfer.proposalId) {
      await exec(
        `INSERT INTO statement_lines_seen (company_id, account_code, source_transaction_id, outcome, proposal_id)
         VALUES (@companyId, @account, @src, 'already_proposed', @pid) ON CONFLICT DO NOTHING`,
        { companyId, account: bankAccount, src: sourceTransactionId, pid: transfer.proposalId });
      // Approving that proposal clears it on this account too.
      const mm = transfer.matchMeta || {};
      mm.also_clears = Array.from(new Set([...(mm.also_clears || []), bankAccount]));
      await exec(`UPDATE journal_proposals SET match_meta = @mm WHERE company_id = @companyId AND proposal_id = @pid AND status = 'proposed'`,
        { companyId, pid: transfer.proposalId, mm: JSON.stringify(mm) });
      return { matched: false, reason: 'already_proposed', existing_proposal_id: transfer.proposalId,
        evidence: `Already suggested from another statement (proposal ${transfer.proposalId})` };
    }
  }

  // ── Customer invoices (#1, stage 5) ───────────────────────────────────────
  // The invoice an earlier suggestion for this line named comes last (undone)
  // or not at all (rejected), as for bills below.
  const [firm] = await query(`SELECT currency, (SELECT value FROM settings WHERE company_id = @companyId AND key = 'fx_match_band_pct') AS band FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const home = (firm && firm.currency) || 'USD', band = Number.isFinite(parseFloat(firm && firm.band)) ? parseFloat(firm.band) : 0.15;
  const documents = (await bankReceipts.openDocuments(companyId, home)).filter((d) => !rejectedInvoices.has(d.invoice_id));
  const receiptFor = async (only) => {
    const go = (docs) => bankReceipts.matchReceipt(ctx, { line, docs, bankAccount, home, band, only });
    return await go(documents.filter((d) => !undoneInvoices.has(d.invoice_id))) || (undoneInvoices.size ? go(documents) : null);
  };
  // Our own OCR says which invoice it is: before any rule for the bank's text.
  if (Number(line.amount) > 0) { const m = await receiptFor(['ocr']); if (m) return m; }

  // ── Tier 1 — learned rules (§1, source_type 'learned_rule') ───────────────
  // Rules for this statement's account, and general ones (#326).
  const mappings = await query(
    `SELECT * FROM bank_mappings
     WHERE company_id = @companyId AND is_active = TRUE
       AND (statement_account IS NULL OR statement_account = '' OR statement_account = @account)
     ORDER BY priority ASC`,
    { companyId, account: bankAccount || '' }
  );
  const mapping = matchMapping(mappings, line.description, line.amount);
  if (mapping) {
    const isInflow = Number(line.amount) > 0;
    const offsetAccount = mapping.debit_account;
    const hasExplicitCredit = mapping.credit_account && mapping.credit_account !== mapping.debit_account;
    const debitAccount = hasExplicitCredit
      ? mapping.debit_account
      : (isInflow ? bankAccount : offsetAccount);
    const creditAccount = hasExplicitCredit
      ? mapping.credit_account
      : (isInflow ? offsetAccount : bankAccount);
    const amount = Math.abs(Number(line.amount));

    // Which physical side (debit or credit) carries the vat_code + gross→net
    // conversion. Without an explicit credit_account override, that must
    // always be the OFFSET (category) account — mapping.debit_account —
    // never the bank account, regardless of which physical debit/credit slot
    // isInflow put it in. Previously vat_code always landed on the first
    // (debit-side) line: correct for outflow (offset IS the debit side), but
    // for inflow the debit side is the BANK line — that posted VAT to the
    // wrong account (input instead of output) on the wrong side (a debit
    // reducing what's owed instead of a credit increasing it), and skewed
    // both the bank and offset-account balances by the VAT amount (follow-up
    // to issue #297). An explicit credit_account override is an expert-
    // configured mapping controlling both sides directly — keep the
    // pre-existing debit-side convention there rather than guess.
    const vatOnDebit = hasExplicitCredit ? true : !isInflow;

    // The bank amount is gross (tax-inclusive — it's what actually moved).
    // journal.js's enrichAndValidate treats a line's debit/credit as the NET
    // figure and computes VAT on top (P2-4a, tax-exclusive convention), so
    // whichever side carries vat_code must be converted gross → net here, or
    // enrichAndValidate inflates it past what the fixed bank-side amount can
    // balance against (issue #297).
    let netAmount = amount;
    if (mapping.vat_code) {
      const vcRows = await query(
        `SELECT rate FROM vat_codes
         WHERE company_id = @companyId AND vat_code = @vatCode AND is_active = true LIMIT 1`,
        { companyId, vatCode: mapping.vat_code }
      );
      if (vcRows.length > 0) {
        const rate = Number(vcRows[0].rate);
        if (rate > 0) netAmount = Math.round((amount / (1 + rate)) * 100) / 100;
      }
    }
    const debitAmount = vatOnDebit ? netAmount : amount;
    const creditAmount = vatOnDebit ? amount : netAmount;
    // The rule's centers go on the same side as the VAT code: the income or
    // cost, never the bank line.
    const { leftOut, ...centers } = await usableCenters(companyId, mapping);

    return {
      matched: true,
      tier: 1,
      source_type: 'learned_rule',
      confidence: {
        account:      { value: mapping.debit_account, confidence: 0.95, derived_from: [] },
        vat_code:      { value: mapping.vat_code || null, confidence: 0.60, derived_from: ['account'] },
        counterparty:  { value: null, confidence: 0, derived_from: [] },
      },
      evidence: [{
        type: 'rule_match',
        description: `Pattern '${mapping.pattern}' → account ${mapping.debit_account}`,
        mapping_id: mapping.mapping_id,
      }, ...leftOut.map((id) => ({
        type: 'center_left_out',
        description: `Center ${id} on this rule is no longer active, so it was left out`,
      }))],
      suggested_dimensions: {
        account: mapping.debit_account,
        vat_code: mapping.vat_code || null,
        counterparty: null,
        ...centers,
      },
      lines: [
        { account_code: debitAccount,  debit: debitAmount,  credit: 0,             date: line.date, description: line.description, vat_code: vatOnDebit ? (mapping.vat_code || null) : null, ...(vatOnDebit ? centers : {}) },
        { account_code: creditAccount, debit: 0,             credit: creditAmount, date: line.date, description: line.description, vat_code: vatOnDebit ? null : (mapping.vat_code || null), ...(vatOnDebit ? {} : centers) },
      ],
    };
  }

  // ── Tier 2 — open items (§4, source_type 'open_item') ─────────────────────
  const companies = await query(
    `SELECT accounting_method, currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  const accountingMethod = companies[0]?.accounting_method;
  const homeCurrency = companies[0]?.currency || 'USD';
  // bank-matching-spec.md §4.4: fx_match_band_pct (Settings → Extensions,
  // same convention as vat_tolerance_pct — stored as a fraction, e.g. 0.15
  // for 15%). Falls back to 0.15 for companies that predate the setting.
  const fxBandRows = await query(
    `SELECT value FROM settings WHERE company_id = @companyId AND key = 'fx_match_band_pct'`,
    { companyId }
  );
  const fxBandParsed = fxBandRows.length ? parseFloat(fxBandRows[0].value) : NaN;
  const fxBandPct = isNaN(fxBandParsed) ? 0.15 : fxBandParsed;
  // bank-matching-spec.md §4.1 (issue #133): bill_match_tolerance_pct, same
  // Settings → Extensions convention. Falls back to 0.02 (2%) for companies
  // that predate the setting.
  const billToleranceRows = await query(
    `SELECT value FROM settings WHERE company_id = @companyId AND key = 'bill_match_tolerance_pct'`,
    { companyId }
  );
  const billToleranceParsed = billToleranceRows.length ? parseFloat(billToleranceRows[0].value) : NaN;
  const billMatchTolerancePct = isNaN(billToleranceParsed) ? 0.02 : billToleranceParsed;

  // Tier 2 runs for both methods (cash-method spec §5). Under the cash
  // method an unbooked bill's payment books its cost lines instead of an AP
  // debit; phase 1 covers one home-currency bill paid by one outgoing line —
  // other shapes against an unbooked bill fall through to the later tiers.
  {
    const openBillsAll = await query(
      `SELECT bill_id, partner_name, vendor_ref, amount, amount_home, amount_paid, wht_amount,
              fx_rate, ap_account, currency, (amount_home - amount_paid) AS outstanding, due_date, payment_reference,
              booked_at, cash_lines
       FROM bills
       WHERE company_id = @companyId AND status = 'posted'
         -- Bills only: a credit note is not something a bank payment settles
         -- (supplier refunds of open credit are credit-notes spec phase 2).
         AND COALESCE(doc_type, 'bill') = 'bill'
       ORDER BY due_date`,
      { companyId }
    );
    // Supplier refund (credit-notes spec §6): an incoming line equal to one
    // credit note's open credit — corroborated by vendor name or number if
    // several qualify — is proposed as that refund: DR bank / CR AP tagged
    // to the credit note. Home currency only.
    if (Number(line.amount) > 0) {
      const named = await receiptFor(['ocr', 'number', 'name']);
      if (named) return named;
      const byAmount = await receiptFor();
      const credits = await query(
        `SELECT bill_id, partner_name, vendor_ref, ap_account, currency, amount, amount_paid FROM bills
         WHERE company_id = @companyId AND status = 'posted' AND COALESCE(doc_type, 'bill') = 'credit_note'
           AND (currency = @home OR currency IS NULL) AND amount - amount_paid > 0.005`,
        { companyId, home: homeCurrency });
      const amtIn = Math.abs(Number(line.amount));
      const desc = String(line.description || '').toUpperCase();
      const cands = credits.filter((c) => Math.abs((Number(c.amount) - Number(c.amount_paid)) - amtIn) < 0.01);
      const corr = cands.filter((c) => corroborate(desc, String(c.partner_name || '').toUpperCase(), String(c.vendor_ref || '').toUpperCase()));
      const pick = corr.length === 1 ? corr[0] : (cands.length === 1 && !byAmount ? cands[0] : null);
      // A customer's invoice and a supplier's credit of the same amount, and a
      // text that names neither: no guess.
      if (!pick && byAmount && !cands.length) return byAmount;
      if (pick) {
        return {
          matched: true, tier: 2, source_type: 'open_item',
          confidence: {
            account: { value: pick.ap_account, confidence: corr.length === 1 ? 1.0 : 0.9, derived_from: ['credit_note'] },
            vat_code: { value: null, confidence: 0, derived_from: [] },
            counterparty: { value: pick.partner_name, confidence: corr.length === 1 ? 1.0 : 0.9, derived_from: ['credit_note'] },
          },
          evidence: [{ type: 'open_item_exact', description: `Refund of credit note ${pick.vendor_ref || ''} from ${pick.partner_name}`.trim(),
            bill_id: pick.bill_id, discrepancy_type: 'open_item_exact', delta: 0 }],
          suggested_dimensions: { account: pick.ap_account, vat_code: null, counterparty: pick.partner_name, cost_center: null, profit_center: null },
          lines: [
            { account_code: bankAccount, date: line.date, description: line.description, debit: amtIn, credit: 0 },
            { account_code: pick.ap_account, date: line.date, description: `${line.description} / ${pick.vendor_ref || pick.bill_id}`, debit: 0, credit: amtIn, bill_id: pick.bill_id },
          ],
          settlement: null,
        };
      }
    }
    const unbooked = (b) => !b.booked_at && !!b.cash_lines;
    // Money coming in never pays a supplier's bill (refunds of credit notes are
    // handled above): it goes on to the later steps.
    let m = null;
    if (Number(line.amount) < 0) {
      const match = (bills) => matchOpenItem(bills, line.amount, line.description, homeCurrency, line.date, fxBandPct, billMatchTolerancePct);
      const allowed = openBillsAll.filter((b) => !rejectedBills.has(b.bill_id));
      m = match(allowed.filter((b) => !undoneBills.has(b.bill_id)));
      if (!m && undoneBills.size) m = match(allowed);
      // Money back to a customer, unless the text names the bill.
      if (!m || !namesBill(line.description, m.bill)) {
        const back = await bankReceipts.matchRefund(ctx, { line, docs: documents, bankAccount });
        if (back) return back;
      }
    }
    // Cost lines for paying `amount` (home currency) of an unbooked bill, in
    // proposal form: VAT lines carry their pre-computed share as vat_adjust
    // (passes through enrichAndValidate unchanged); expense lines name the
    // bill's VAT code with zero amounts so no "missing VAT code" warning.
    // settled/rate: for a foreign bill, the bill-currency amount this payment
    // settles and the rate it implies (home ÷ foreign); home bills: amount, 1.
    const cashProposalLines = (b, amount, settled = amount, rate = 1) => {
      const { cashShareLines } = require('./settlement');
      const prev = Number(b.amount_paid) || 0;
      const share = cashShareLines(b, prev, Math.min(Number(b.amount), prev + settled), rate, amount);
      const codes = share.filter((l) => l.vat_code).map((l) => l.vat_code);
      // Proposal lines are in home currency (no currency field): use the
      // shares' home amounts — equal to the bill amounts for a home bill.
      return share.map((l) => {
        const base = { account_code: l.account_code, date: line.date, debit: l.debit_home, credit: l.credit_home,
          cost_center: l.cost_center, profit_center: l.profit_center, bill_id: b.bill_id,
          description: `${line.description} / ${b.vendor_ref || b.bill_id}` };
        if (l.vat_code) base.vat_adjust = { vat_code: l.vat_code, vat_amount: l.vat_amount_home, net_amount: l.net_amount_home };
        else if (codes.length && Number(l.debit_home) > 0) base.vat_adjust = { vat_code: codes[0], vat_amount: 0, net_amount: 0 };
        return base;
      });
    };
    // Foreign unbooked bill (cash method): how much of the bill's own currency
    // does this home-currency payment settle? The whole open balance when
    // matched as full (fx_rounding); otherwise amount ÷ the day's rate. No
    // rate for the day → not matched (falls through).
    let cashSettled = null;
    if (m && !m.bills && unbooked(m.bill) && m.bill.currency && m.bill.currency !== homeCurrency) {
      const b = m.bill;
      const openForeign = Math.round((Number(b.amount) - Number(b.amount_paid)) * 10000) / 10000;
      if (m.discrepancy_type === 'fx_rounding') cashSettled = openForeign;
      else {
        const dayRate = await getRate(b.currency, homeCurrency, String(line.date).slice(0, 10));
        cashSettled = dayRate ? Math.min(openForeign, Math.round(Math.abs(Number(line.amount)) / dayRate * 10000) / 10000) : null;
      }
      if (!(cashSettled > 0)) m = null;
    }
    // Cash method, a fee on top: the bill's cost for what was open, and the fee.
    const feeOnTop = m && m.discrepancy_type === 'bank_fee_added' && unbooked(m.bill) ? round4(-m.delta) : 0;
    const feeAccount = feeOnTop ? (await roleAccount(companyId, 'Bank charges')).code : null;
    if (feeOnTop && !feeAccount) m = null;
    if (m && !m.bills && unbooked(m.bill)) {
      const b = m.bill;
      const paid = Math.abs(Number(line.amount));
      const amount = round4(paid - feeOnTop);
      const settled = cashSettled != null ? cashSettled : amount;
      const lines = cashProposalLines(b, amount, settled, settled > 0 ? amount / settled : 1);
      // The bill-currency amount settled rides on the first tagged line, for
      // journal.approve to reduce the bill's balance in its own currency.
      if (cashSettled != null && lines.length) lines[0].cash_settled_foreign = cashSettled;
      const vatCodes = lines.filter((l) => l.vat_adjust && l.vat_adjust.vat_amount).map((l) => l.vat_adjust.vat_code);
      if (feeOnTop) lines.push({ account_code: feeAccount, date: line.date, description: line.description, debit: feeOnTop, credit: 0 });
      lines.push({ account_code: bankAccount, date: line.date, description: line.description, debit: 0, credit: paid });
      return {
        matched: true, tier: 2, source_type: 'open_item',
        confidence: {
          account: { value: null, confidence: m.confidence, derived_from: ['bill'] },
          vat_code: { value: vatCodes[0] || null, confidence: m.confidence, derived_from: ['bill'] },
          counterparty: { value: b.partner_name, confidence: m.confidence, derived_from: ['bill'] },
        },
        evidence: [{ type: m.discrepancy_type === 'open_item_exact' ? 'open_item_exact' : 'open_item_tolerance',
          description: `Cash method: pays ${b.partner_name} ${b.vendor_ref || ''} (books its cost)`,
          bill_id: b.bill_id, discrepancy_type: m.discrepancy_type, delta: m.delta }],
        suggested_dimensions: { account: null, vat_code: vatCodes[0] || null, counterparty: b.partner_name, cost_center: null, profit_center: null },
        lines,
        settlement: null,
      };
    }
    if (m) {
      const isInflow = Number(line.amount) > 0;
      const amount = Math.abs(Number(line.amount));
      const bill = m.bill;
      const apAccount = bill.ap_account || null;
      const debitAccount = isInflow ? bankAccount : apAccount;
      const creditAccount = isInflow ? apAccount : bankAccount;
      const evidenceType = m.discrepancy_type === 'open_item_exact' ? 'open_item_exact' : 'open_item_tolerance';
      const ev = {
        type: evidenceType,
        description: m.discrepancy_type === 'open_item_exact'
          ? `Exact amount match: ${bill.partner_name} ${bill.vendor_ref || ''}`
          : `${m.discrepancy_type} (delta ${m.delta.toFixed(2)}): ${bill.partner_name} ${bill.vendor_ref || ''}`,
        bill_id: bill.bill_id,
        discrepancy_type: m.discrepancy_type,
        delta: m.delta,
      };
      if (m.bills) ev.bills = m.bills.map((b) => b.bill_id);

      // bank-match-bill-settlement-spec.md §2.1/§2.3: tag the AP-side line
      // with bill_id so approval can settle the bill. A foreign bill gets
      // the proper booking-rate/FX-gain-loss entry (buildFxSettlementLines)
      // rather than a naive 2-line entry at the raw bank amount. The
      // DEFAULT mode mirrors the matcher's own classification (full for
      // fx_rounding, partial for partial_payment, per user direction) — the
      // human can override via bank.match.toggleSettlement (~ in Inbox)
      // before approving; journal.approve refuses to post at all if the
      // settlement is `blocked` (missing FX rate/account), regardless of
      // which mode. An inflow against a bill (isInflow — a credit/refund,
      // not a normal payment) isn't modeled by the settlement machinery —
      // it still posts untagged, human-reviewed.
      const tier2Result = (lines, settlement) => ({
        matched: true,
        tier: 2,
        source_type: 'open_item',
        confidence: {
          account:      { value: apAccount,    confidence: m.confidence, derived_from: ['bill'] },
          vat_code:      { value: null,         confidence: 0,           derived_from: [] },
          counterparty:  { value: bill.partner_name, confidence: m.confidence, derived_from: ['bill'] },
        },
        evidence: [ev],
        suggested_dimensions: {
          account: apAccount, vat_code: null, counterparty: bill.partner_name, cost_center: null, profit_center: null,
        },
        lines,
        settlement,
      });
      const apLineIsDebit = debitAccount === apAccount;

      // Issue #301 / settlement-spec §2.2: 1:N — one outgoing bank line pays
      // several home-currency bills (matchOpenItem step 3, exact sum only).
      // One AP debit per bill on that bill's own AP account, each tagged
      // with its bill_id so journal.approve settles every bill, plus one
      // shared bank credit. The last bill absorbs the sub-cent difference
      // the matcher's 0.01 tolerance allows, so the entry always balances
      // against the statement amount.
      if (m.bills && !isInflow && apLineIsDebit) {
        const apLines = [];
        let allocated = 0;
        m.bills.forEach((b, i) => {
          const share = i === m.bills.length - 1
            ? round4(amount - allocated)
            : round4(Number(b.outstanding));
          allocated = round4(allocated + share);
          // Cash method: an unbooked bill books its cost share instead.
          if (unbooked(b)) { for (const l of cashProposalLines(b, share)) apLines.push(l); return; }
          apLines.push({
            account_code: b.ap_account, date: line.date, debit: share, credit: 0, bill_id: b.bill_id,
            description: `${line.description} / ${b.vendor_ref || b.bill_id}`,
          });
        });
        const bankCredit = { account_code: bankAccount, date: line.date, description: line.description, debit: 0, credit: amount };
        return tier2Result(apLines.concat([bankCredit]), null);
      }
      const isForeignBill = !!(bill.currency && bill.currency !== homeCurrency);
      const singleBillPayDown = !m.bills && !isInflow && apLineIsDebit;
      const isFxSettleable = singleBillPayDown && isForeignBill
        && (m.discrepancy_type === 'fx_rounding' || m.discrepancy_type === 'partial_payment');

      let apLine, bankLine, fxLine = null;
      let fxSettled = false;
      let settlementInfo = null;
      if (isFxSettleable) {
        const settlementMode = m.discrepancy_type === 'fx_rounding' ? 'full' : 'partial';
        const fx = await buildFxSettlementLines(companyId, bill, amount, settlementMode, homeCurrency);
        if (fx.blocked) {
          settlementInfo = { billId: bill.bill_id, mode: settlementMode, blocked: true, blockedReason: fx.blockedReason };
        } else {
          apLine = { ...fx.apLine, date: line.date, description: line.description, bill_id: bill.bill_id };
          if (fx.fxLine) fxLine = { ...fx.fxLine, date: line.date, description: line.description, bill_id: bill.bill_id };
          bankLine = { account_code: bankAccount, date: line.date, description: line.description, debit: 0, credit: fx.bankShare };
          fxSettled = true;
          settlementInfo = { billId: bill.bill_id, mode: settlementMode, blocked: false };
        }
      }
      // Issue #303: a home-currency early_payment_discount / bank_fee_netted
      // match defaults to FULL settlement — the shortfall goes to Discount
      // received (with its VAT share off input VAT) or Bank charges, and the
      // bill closes on approve. ~ in Inbox flips to partial (plain pay-down).
      let shortfallLines = null;
      if (!fxSettled && singleBillPayDown && !isForeignBill && SHORTFALL_ROLES[m.discrepancy_type]) {
        const sf = await buildShortfallSettlementLines(companyId, bill, amount, m.discrepancy_type, 'full');
        settlementInfo = { billId: bill.bill_id, mode: 'full', kind: 'shortfall', discrepancy_type: m.discrepancy_type, blocked: !!sf.blocked };
        if (sf.blocked) settlementInfo.blockedReason = sf.blockedReason;
        else shortfallLines = sf.lines.map((l) => ({ ...l, date: line.date, description: line.description, bill_id: bill.bill_id }));
      }
      if (shortfallLines) {
        bankLine = { account_code: bankAccount, date: line.date, description: line.description, debit: 0, credit: amount };
        // A fee on top has nothing to choose: the bill is paid in full.
        return tier2Result(shortfallLines.concat([bankLine]), m.discrepancy_type === 'bank_fee_added' ? null : settlementInfo);
      }
      if (!fxSettled) {
        apLine = { account_code: apAccount, date: line.date, description: line.description };
        if (apLineIsDebit) { apLine.debit = amount; apLine.credit = 0; }
        else { apLine.debit = 0; apLine.credit = amount; }
        if (singleBillPayDown && !isForeignBill) apLine.bill_id = bill.bill_id;
        bankLine = {
          account_code: bankAccount, date: line.date, description: line.description,
          debit: apLineIsDebit ? 0 : amount, credit: apLineIsDebit ? amount : 0,
        };
      }

      return tier2Result(
        fxLine
          ? [apLine, fxLine, bankLine]
          : (apLineIsDebit ? [apLine, bankLine] : [bankLine, apLine]),
        settlementInfo,
      );
    }
  }

  // ── Tier 3 — master data / partners (§1, source_type 'master_data') ────────
  // The shared partnerNameMatch (#305): whole-word name, truncation or
  // abbreviation. A full-name hit beats a prefix beats an abbreviation; ties
  // go to the longest partner name (most specific).
  const partners = await query(
    `SELECT partner_id, name, default_expense_account AS expense_account, default_cost_center FROM partners WHERE company_id = @companyId AND is_vendor = TRUE`,
    { companyId }
  );
  if (partners.length > 0) {
    const RANK = { name: 3, prefix: 2, abbrev: 1 };
    let bestPartner = null, bestKind = null;
    for (const v of partners) {
      const kind = partnerNameMatch(line.description || '', v.name || '');
      if (!kind) continue;
      const better = !bestPartner || RANK[kind] > RANK[bestKind]
        || (RANK[kind] === RANK[bestKind] && (v.name || '').length > (bestPartner.name || '').length);
      if (better) { bestPartner = v; bestKind = kind; }
    }
    if (bestPartner) {
      const isInflow = Number(line.amount) > 0;
      const amount = Math.abs(Number(line.amount));
      const expenseAccount = bestPartner.expense_account || null;
      const offsetAccount = expenseAccount;
      const debitAccount = isInflow ? bankAccount : offsetAccount;
      const creditAccount = isInflow ? offsetAccount : bankAccount;
      const { cost_center } = await usableCenters(companyId, { cost_center: bestPartner.default_cost_center });
      const lines = expenseAccount
        ? [
            { account_code: debitAccount,  debit: amount, credit: 0,     date: line.date, description: line.description, ...(isInflow ? {} : { cost_center }) },
            { account_code: creditAccount, debit: 0,      credit: amount, date: line.date, description: line.description, ...(isInflow ? { cost_center } : {}) },
          ]
        : [];

      return {
        matched: true,
        tier: 3,
        source_type: 'master_data',
        confidence: {
          account:      { value: expenseAccount,           confidence: 0.50, derived_from: [] },
          vat_code:      { value: null,                    confidence: 0,    derived_from: [] },
          counterparty:  { value: bestPartner.partner_id,    confidence: 0.70, derived_from: [] },
        },
        evidence: [{
          type: 'counterparty_name_fuzzy',
          description: `Description '${line.description}' matches partner '${bestPartner.name}' (${bestKind})`,
          partner_id: bestPartner.partner_id,
        }],
        suggested_dimensions: {
          account: expenseAccount,
          vat_code: null,
          counterparty: bestPartner.partner_id,
          cost_center,
          profit_center: null,
        },
        lines,
      };
    }
  }

  // ── Tier 3.5 — Historical outcome match (§2) ──────────────────────────────
  // If tiers 1–3 didn't match, check whether this exact description was
  // approved before. Only learns from clean (approved_unedited) outcomes.
  // Uses the same normalization as matching_history.record (§3.3).
  if (line.description) {
    const normalized = normalizeDescription(line.description);
    if (normalized) {
      const historyRows = await query(
        `SELECT approved_dimensions, source_type, confidence, evidence, amount, created_at
         FROM matching_history
         WHERE company_id = @companyId
           AND description_pattern = @pattern
           AND outcome = 'approved_unedited'
         ORDER BY created_at DESC
         LIMIT 50`,
        { companyId, pattern: normalized }
      );
      if (historyRows.length > 0) {
        // Determine the modal account — most frequently approved.
        const accountCounts = {};
        for (const h of historyRows) {
          let acct = null;
          try {
            const dims = h.approved_dimensions ? JSON.parse(h.approved_dimensions) : null;
            acct = dims && dims.account ? dims.account : null;
          } catch { /* skip unparseable */ }
          if (acct) accountCounts[acct] = (accountCounts[acct] || 0) + 1;
        }
        const modalAccount = Object.entries(accountCounts).sort((a, b) => b[1] - a[1])[0];
        if (modalAccount) {
          const account = modalAccount[0];
          const approvalCount = modalAccount[1];
          const isInflow = Number(line.amount) > 0;
          const amount = Math.abs(Number(line.amount));
          const offsetAccount = account;
          const debitAccount = isInflow ? bankAccount : offsetAccount;
          const creditAccount = isInflow ? offsetAccount : bankAccount;

          // Confidence calibration (§2.3)
          let confidence;
          if (approvalCount >= 3)      confidence = 0.88;
          else if (approvalCount === 2) confidence = 0.82;
          else                          confidence = 0.75;

          // Build evidence citing the prior approvals
          const recentDates = historyRows.slice(0, 5).map((h) => {
            try { return h.created_at ? new Date(h.created_at).toISOString().substring(0, 10) : '?'; }
            catch { return '?'; }
          });

          return {
            matched: true,
            tier: 3.5,
            source_type: 'historical_match',
            confidence: {
              account:      { value: account, confidence, derived_from: ['matching_history'] },
              vat_code:     { value: null,    confidence: 0,    derived_from: [] },
              counterparty: { value: null,    confidence: 0,    derived_from: [] },
            },
            evidence: [{
              type: 'historical_outcome',
              description: `Previously approved to account ${account} ${approvalCount} time(s)`,
              approval_count: approvalCount,
              prior_dates: recentDates,
            }],
            suggested_dimensions: {
              account,
              vat_code: null,
              counterparty: null,
              cost_center: null,
              profit_center: null,
            },
            lines: [
              { account_code: debitAccount,  debit: amount,  credit: 0,       date: line.date, description: line.description },
              { account_code: creditAccount, debit: 0,       credit: amount,  date: line.date, description: line.description },
            ],
          };
        }
      }
    }
  }

  // ── No match — caller routes to tier 4 (LLM) ──────────────────────────────
  return { matched: false, reason: 'no_match' };
}

async function listReconcile(ctx) {
  const { companyId, body } = ctx;
  const { accountCode, dateFrom, dateTo } = body;
  if (!accountCode) throw Object.assign(new Error('accountCode required'), { code: 'INVALID_INPUT' });

  // Home-currency amounts throughout (bank review, 2026-12-07): debit/credit
  // are in each line's own currency, so a foreign-currency line on the
  // account mixed currencies into the balance.
  // Fetch opening balance (all activity before dateFrom)
  let openingBalance = 0;
  if (dateFrom) {
    const ob = await query(
      `SELECT COALESCE(SUM(debit_home) - SUM(credit_home), 0) AS balance
       FROM journal_entries
       WHERE company_id = @companyId AND account_code = @accountCode AND date < @dateFrom`,
      { companyId, accountCode, dateFrom }
    );
    openingBalance = ob.length > 0 ? parseFloat(ob[0].balance || 0) : 0;
  }

  const rows = await query(
    `SELECT je.batch_id, je.date, je.reference, je.description, MAX(j.code) AS journal_code,
            SUM(je.debit_home) AS debit, SUM(je.credit_home) AS credit,
            MAX(r.cleared_at) AS cleared_at
     FROM journal_entries je
     LEFT JOIN reconciliations r ON r.company_id = je.company_id AND r.batch_id = je.batch_id AND r.account_code = je.account_code
     LEFT JOIN journals j ON j.company_id = je.company_id AND j.journal_id = je.journal_id
     WHERE je.company_id = @companyId AND je.account_code = @accountCode
       ${dateFrom ? 'AND je.date >= @dateFrom' : ''}
       ${dateTo   ? 'AND je.date <= @dateTo'   : ''}
     GROUP BY je.batch_id, je.date, je.reference, je.description
     ORDER BY je.date, je.batch_id`,
    { companyId, accountCode, ...(dateFrom && { dateFrom }), ...(dateTo && { dateTo }) }
  );
  const said = dateTo ? await query(
    `SELECT balance FROM statement_balances WHERE company_id = @companyId AND account_code = @accountCode AND date = CAST(@dateTo AS DATE)`,
    { companyId, accountCode, dateTo }) : [];
  return { rows: rows.map(r => ({ ...r, cleared: !!r.cleared_at })), openingBalance, statementBalance: said.length ? Number(said[0].balance) : null };
}

/** The balance the bank states for an account on a day (the period's last); empty removes it. */
async function saveStatementBalance(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { accountCode, date } = body;
  if (!accountCode || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw Object.assign(new Error('accountCode and date (YYYY-MM-DD) required'), { code: 'INVALID_INPUT' });
  const empty = body.balance == null || String(body.balance).trim() === '';
  const balance = empty ? null : parseAmount(body.balance);
  if (!empty && balance === null) throw Object.assign(te('Not an amount: {value}', { value: String(body.balance) }), { code: 'INVALID_INPUT' });
  const known = await query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND account_code = @accountCode LIMIT 1`, { companyId, accountCode });
  if (!known.length) throw Object.assign(te('Account {code} does not exist', { code: accountCode }), { code: 'NOT_FOUND' });
  await exec(`DELETE FROM statement_balances WHERE company_id = @companyId AND account_code = @accountCode AND date = CAST(@date AS DATE)`, { companyId, accountCode, date });
  if (!empty) {
    await exec(`INSERT INTO statement_balances (company_id, account_code, date, balance, entered_by, entered_at) VALUES (@companyId, @accountCode, CAST(@date AS DATE), @balance, @by, now())`,
      { companyId, accountCode, date, balance: round2(balance), by: userEmail || 'user' });
  }
  return { saved: true, balance: empty ? null : round2(balance) };
}

async function clearReconcile(ctx) {
  const { companyId, userEmail, body } = ctx;
  const { batchId, accountCode, cleared } = body;
  if (!batchId || !accountCode) throw Object.assign(new Error('batchId and accountCode required'), { code: 'INVALID_INPUT' });
  if (cleared) {
    await exec(
      `INSERT INTO reconciliations (company_id, batch_id, account_code, cleared_at, cleared_by)
       VALUES (@companyId, @batchId, @accountCode, NOW(), @clearedBy)
       ON CONFLICT DO NOTHING`,
      { companyId, batchId, accountCode, clearedBy: userEmail || 'user' }
    );
  } else {
    await exec(
      `DELETE FROM reconciliations WHERE company_id = @companyId AND batch_id = @batchId AND account_code = @accountCode`,
      { companyId, batchId, accountCode }
    );
  }
  return { ok: true };
}

async function listAllUncleared(ctx) {
  const { companyId } = ctx;
  const rows = await query(
    `SELECT je.batch_id, je.date, je.reference, je.description,
            a.account_code, a.account_name,
            SUM(je.debit_home) AS debit, SUM(je.credit_home) AS credit
     FROM journal_entries je
     JOIN accounts a ON a.account_code = je.account_code AND a.company_id = je.company_id
     LEFT JOIN reconciliations r
       ON r.company_id = je.company_id
       AND r.batch_id = je.batch_id
       AND r.account_code = je.account_code
     WHERE je.company_id = @companyId AND a.cf_category = 'Cash' AND r.batch_id IS NULL
       AND je.reversed_by IS NULL AND je.reverses IS NULL -- an undone entry and its reversal cancel out
     GROUP BY je.batch_id, je.date, je.reference, je.description, a.account_code, a.account_name
     ORDER BY je.date, je.batch_id`,
    { companyId }
  );
  return { rows: rows.map(r => ({ ...r, cleared: false })) };
}

module.exports = { handleBank, listReconcile, defaultBankAccount, _matchOpenItem: matchOpenItem }; // _matchOpenItem: test hook
