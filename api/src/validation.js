'use strict';
/**
 * freeBooks — Validation engine
 */

const { query } = require('./db');
const { deriveProfitCenter } = require('./centers');

async function validateJournalBatch(companyId, lines) {
  const errors = [];
  const warnings = [];

  if (!lines || lines.length === 0) {
    errors.push('No journal entry lines provided');
    return { valid: false, errors, warnings };
  }

  const companies = await query(
    `SELECT * FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  if (companies.length === 0) {
    errors.push(`Company not found: ${companyId}`);
    return { valid: false, errors, warnings };
  }
  const company = companies[0];

  const accounts = await query(
    `SELECT account_code, account_name, account_type, effective_from, effective_to, is_active
     FROM accounts WHERE company_id = @companyId`,
    { companyId }
  );
  const accountMap = new Map(accounts.map((a) => [a.account_code, a]));

  const periods = await query(
    `SELECT period_name, start_date, end_date, locked
     FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
           FROM periods WHERE company_id = @companyId) WHERE rn = 1`,
    { companyId }
  );

  const vatCodes = await query(
    `SELECT vat_code, effective_from, effective_to FROM vat_codes WHERE company_id = @companyId AND is_active = TRUE`,
    { companyId }
  );
  const vatCodeMap = new Map(vatCodes.map((v) => [v.vat_code, v]));

  const centers = await query(
    `SELECT center_id FROM centers WHERE company_id = @companyId AND is_active = TRUE`,
    { companyId }
  );
  const centerSet = new Set(centers.map((c) => c.center_id));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineLabel = `Line ${i + 1}`;

    const account = accountMap.get(line.account_code);
    if (!account) {
      errors.push(`${lineLabel}: Account ${line.account_code} does not exist in COA`);
      continue;
    }

    if (!account.is_active) errors.push(`${lineLabel}: Account ${line.account_code} is inactive`);

    const entryDate = new Date(line.date);
    if (account.effective_from && entryDate < new Date(account.effective_from)) {
      errors.push(`${lineLabel}: Account ${line.account_code} not active on ${line.date}`);
    }
    if (account.effective_to && entryDate > new Date(account.effective_to)) {
      errors.push(`${lineLabel}: Account ${line.account_code} not active on ${line.date}`);
    }

    const entryDateOnly = new Date(String(line.date).substring(0, 10));
    const coveringPeriods = periods.filter((p) => new Date(p.start_date) <= entryDateOnly && new Date(p.end_date) >= entryDateOnly);
    if (coveringPeriods.length === 0) {
      errors.push(`${lineLabel}: Date ${line.date} does not fall within any defined period`);
    } else if (coveringPeriods.some((p) => p.locked)) {
      errors.push(`${lineLabel}: Date ${line.date} falls into a locked period`);
    }

    const today = new Date();
    today.setHours(23, 59, 59, 999);
    if (entryDate > today) errors.push(`${lineLabel}: Date ${line.date} is in the future`);

    if (line.currency && line.currency !== company.currency) {
      if (!line.fx_rate || line.fx_rate <= 0) {
        errors.push(`${lineLabel}: Exchange rate required for foreign currency (${line.currency})`);
      }
    }

    if (line.vat_code) {
      const vc = vatCodeMap.get(line.vat_code);
      if (!vc) {
        errors.push(`${lineLabel}: VAT code ${line.vat_code} does not exist or is inactive`);
      } else {
        if (vc.effective_from && entryDate < new Date(vc.effective_from)) errors.push(`${lineLabel}: VAT code ${line.vat_code} not valid on ${line.date}`);
        if (vc.effective_to && entryDate > new Date(vc.effective_to)) errors.push(`${lineLabel}: VAT code ${line.vat_code} not valid on ${line.date}`);
      }
    }

    // "No VAT code" check lives in enrichAndValidate (pre-expansion), NOT here.
    // validateJournalBatch runs on POST-expansion lines, where the original taxable
    // line's vat_code is deliberately nulled (expandJournalVatLines moves VAT to a
    // separate GL line). Checking here would fire a false positive on every VAT-coded
    // journal entry. enrichAndValidate checks the ORIGINAL user lines before expansion.

    if (line.cost_center && !centerSet.has(line.cost_center)) errors.push(`${lineLabel}: Cost center ${line.cost_center} does not exist`);
    if (line.profit_center && !centerSet.has(line.profit_center)) errors.push(`${lineLabel}: Profit center ${line.profit_center} does not exist`);

    if ((line.debit || 0) > 0 && (line.credit || 0) > 0) errors.push(`${lineLabel}: Cannot have both debit and credit on the same line`);
    if ((line.debit || 0) === 0 && (line.credit || 0) === 0) errors.push(`${lineLabel}: Debit and credit are both zero`);
  }

  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of lines) {
    const rate = line.fx_rate || 1.0;
    totalDebit += (line.debit || 0) * rate;
    totalCredit += (line.credit || 0) * rate;
  }
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    errors.push(`Entry does not balance: DR ${totalDebit.toFixed(2)} ≠ CR ${totalCredit.toFixed(2)}`);
  }

  return { valid: errors.length === 0, errors, warnings };
}

async function validateBill(companyId, bill) {
  const errors = [];
  const warnings = [];

  if (!bill.partner_name || bill.partner_name.trim() === '') errors.push('Partner name required');
  if (!bill.vendor_ref || bill.vendor_ref.trim() === '') errors.push('Invoice Ref is required');
  if (!bill.amount || bill.amount <= 0) errors.push(bill.doc_type === 'credit_note' ? 'Credit note amount must be positive' : 'Bill amount must be positive');
  // Line amounts are positive on both document types: a credit note's type
  // carries the sign (docs/ap-credit-notes-spec.md §8).
  if (Array.isArray(bill.lines) && bill.lines.some((l) => Number(l && l.amount) < 0)) {
    errors.push('Line amounts must be positive' + (bill.doc_type === 'credit_note' ? ' (the credit note type already reverses them)' : ' (use a credit note for a credit)'));
  }
  if (bill.doc_type === 'credit_note' && bill.credits_bill_id) {
    const cb = await query(`SELECT doc_type FROM bills WHERE company_id = @companyId AND bill_id = @id LIMIT 1`, { companyId, id: bill.credits_bill_id });
    if (!cb.length) errors.push('The bill this credit note refers to was not found');
    else if ((cb[0].doc_type || 'bill') !== 'bill') errors.push('A credit note can only refer to a bill');
  }
  // bills.due_date is NOT NULL in the schema — fail with a clear 400 here
  // instead of a DB constraint 500 at insert time.
  if (!bill.due_date) errors.push('Due date is required');

  // Blank account codes are reported as "required" rather than running a COA
  // lookup that would produce a confusing "account undefined does not exist"
  // message. Company defaults are applied upstream (bills.js) so by the time we
  // reach here a blank code genuinely means nothing was configured.
  const expenseAcct = bill.expense_account ? String(bill.expense_account).trim() : '';
  const apAcct = bill.ap_account ? String(bill.ap_account).trim() : '';
  if (!expenseAcct) errors.push('Expense account is required');
  if (!apAcct) errors.push('AP account is required');

  let foundCodes = new Set();
  if (expenseAcct || apAcct) {
    // Pass only the non-empty codes to the IN (...) list to avoid DuckDB
    // treating an empty string as a real (missing) account code.
    const codes = [];
    if (expenseAcct) codes.push(expenseAcct);
    if (apAcct) codes.push(apAcct);
    // Deduplicate so a single empty-side scenario doesn't double-bind params.
    const uniqCodes = Array.from(new Set(codes));
    const placeholders = uniqCodes.map((_, i) => '@code' + i).join(', ');
    const params = { companyId };
    uniqCodes.forEach((c, i) => { params['code' + i] = c; });
    const accounts = await query(
      `SELECT account_code FROM accounts WHERE company_id = @companyId AND account_code IN (${placeholders})`,
      params
    );
    foundCodes = new Set(accounts.map((a) => a.account_code));
  }

  if (expenseAcct && !foundCodes.has(expenseAcct)) errors.push(`Expense account ${expenseAcct} does not exist in COA`);
  if (apAcct && !foundCodes.has(apAcct)) errors.push(`AP account ${apAcct} does not exist in COA`);

  // WHT: every line's wht_code must exist, be active, and have a payable
  // account configured — otherwise posting either silently under-books a real
  // tax liability or crashes on the NOT NULL constraint.
  const whtCodesUsed = Array.from(new Set(
    (Array.isArray(bill.lines) ? bill.lines : [])
      .map(l => (l && l.wht_code ? String(l.wht_code).trim() : ''))
      .filter(Boolean)
  ));
  if (whtCodesUsed.length) {
    const wPlaceholders = whtCodesUsed.map((_, i) => '@wc' + i).join(', ');
    const wParams = { companyId };
    whtCodesUsed.forEach((c, i) => { wParams['wc' + i] = c; });
    const whtRows = await query(
      `SELECT wht_code, wht_account, is_active FROM wht_codes WHERE company_id = @companyId AND wht_code IN (${wPlaceholders})`,
      wParams
    );
    const whtFound = {};
    whtRows.forEach((r) => { whtFound[r.wht_code] = r; });
    whtCodesUsed.forEach((code) => {
      const row = whtFound[code];
      if (!row || row.is_active === false) errors.push(`WHT code ${code} does not exist or is inactive`);
      else if (!row.wht_account) errors.push(`WHT code ${code} has no payable account configured — set it in Settings → WHT Codes`);
    });
  }

  if (bill.due_date && bill.date && new Date(bill.due_date) < new Date(bill.date)) {
    warnings.push('Due date is before bill date');
  }

  // --- Fetch company currency (needed for FX rate validation, 1c) ---
  const companies = await query(
    `SELECT currency FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`,
    { companyId }
  );
  const companyCurrency = companies.length > 0 ? companies[0].currency : null;

  // --- 1b: Future-date guard (configurable; defaults to warning) ---
  // Setting key 'future_date_warning' may be set to 'warning' (default), 'error', or 'none'.
  // Some businesses pre-date bills legitimately, so we warn by default rather than block.
  const settingsRows = await query(
    `SELECT value FROM settings WHERE company_id = @companyId AND key = 'future_date_warning'`,
    { companyId }
  );
  const futureDateMode = (settingsRows.length > 0 && settingsRows[0].value) || 'warning';

  if (bill.date && futureDateMode !== 'none') {
    const today = new Date();
    today.setHours(23, 59, 59, 999);
    const billDate = new Date(String(bill.date).substring(0, 10));
    if (billDate > today) {
      const msg = `Bill date ${bill.date} is in the future`;
      if (futureDateMode === 'error') {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  // --- 1c: FX rate validation for foreign-currency bills ---
  // A foreign-currency bill without a valid FX rate is a real error (not a warning),
  // because amount_home would be computed incorrectly. Mirrors the FX check in
  // validateJournalBatch() (validation.js lines ~85-89).
  const billCurrency = bill.currency || companyCurrency;
  if (companyCurrency && billCurrency && billCurrency !== companyCurrency) {
    if (!bill.fx_rate || Number(bill.fx_rate) <= 0) {
      errors.push(`Exchange rate required for foreign currency (${billCurrency} \u2192 ${companyCurrency})`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

module.exports = { validateJournalBatch, validateBill, validateCenterConsistency };

/**
 * Defense-in-depth center consistency check (spec §4d).
 *
 * Fires whenever cost_center is present: validates that profit_center matches
 * the derived value, and backfills it if missing. Every line leaving this
 * function has a correct profit_center or none at all.
 *
 * MUST only be called from inside an isDerivationEnabled-gated branch — this
 * function has no flag check of its own, by design, so it stays a pure
 * consistency check usable from any already-gated caller.
 *
 * allowInactive threads through to deriveProfitCenter for reversal/correction
 * paths (journal.reverse re-posts against possibly-deactivated cost centers).
 */
async function validateCenterConsistency(companyId, lines, { allowInactive = false } = {}) {
  for (const line of lines) {
    if (line.cost_center) {
      const expected = await deriveProfitCenter(companyId, line.cost_center, { allowInactive });
      if (line.profit_center && line.profit_center !== expected) {
        throw new Error(
          `Line cost_center ${line.cost_center} belongs to profit_center ` +
          `${expected}, but ${line.profit_center} was supplied`
        );
      }
      line.profit_center = expected; // backfill if the write path omitted it
    }
  }
}
