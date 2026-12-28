'use strict';
/**
 * freeBooks — Generic filing engine + SRU/INK2 route handlers.
 *
 * Splits the former hand-coded `api/src/sru.js` per the jurisdiction-pack spec
 * (docs/jurisdiction-pack.md §3/§7) into:
 *   - DATA  : db/jurisdictions/SE/filings/ink2.json   (the descriptor)
 *   - ENGINE: this file (api/src/filings.js)          (computeFiling + routes)
 *   - FORMAT: db/jurisdictions/SE/emitters/sruLines.js (#UPPGIFT line emitter)
 *
 * Routes (unchanged, byte-compatible):
 *   GET /api/:company/sru/ink2?period=FY2024/25&loss_cf=N[&check=1]   (or ?year=YYYY)
 *   GET /api/:company/sru/info?period=FY2024/25&kontakt=&telefon=&email=
 *
 * The golden test (tests/sru-golden-2024.mjs) is the acceptance contract:
 * generated blanketter.sru must stay byte-identical to the filed reference.
 */

const { t, te } = require('./i18n');   // #333: messages in the reader's language
const { queryPositional } = require('./db');
const { contactAttributesFor, readPackJson, packFile, packEmitter, taxIdProblem } = require('./jurisdiction-packs');

// ── Descriptor + emitter loading ─────────────────────────────────────────────
function loadDescriptor(jurisdiction) {
  let desc = null;
  try { desc = readPackJson(jurisdiction, 'filings', 'ink2.json'); } catch (e) {
    throw Object.assign(te('Invalid filing descriptor at {file}: {message}', { file: `${jurisdiction}/filings/ink2.json`, message: e.message }), { code: 'INVALID_INPUT' });
  }
  if (!desc) throw Object.assign(te('There is no income tax return file for this country.'), { code: 'INVALID_INPUT' });
  return desc;
}

function loadEmitter(desc, jurisdiction) {
  const emitter = packEmitter(jurisdiction, desc.emitter);
  if (!emitter) {
    const err = te('Invalid emitter name \'{emitter}\'', { emitter: desc.emitter });
    err.code = 'INVALID_INPUT';
    throw err;
  }
  return emitter;
}

// Which form a fiscal year goes on: code ('2025P3': the year it ends in, and the
// part of the year), and the edition of that form, by the year it came out.
function formOf(descriptor, period) {
  const end = String(period.end_date).slice(0, 10), year = Number(end.slice(0, 4)), month = Number(end.slice(5, 7));
  const forms = descriptor.forms;
  if (!forms) return { code: String(year), edition: year };
  const part = forms.parts.find((p) => month <= p.through).code;
  return { code: year + part, edition: part === forms.newEdition ? year : year - 1 };
}

// ── Core generator ───────────────────────────────────────────────────────────
// `query` is a positional-params runner (queryPositional) so the engine stays
// decoupled from any per-handler query factory. `overrides` = { loss_cf } where
// loss_cf is the raw query-param string or null. `period`: the fiscal year.
async function computeFiling(query, companyId, period, overrides) {
  overrides = overrides || {};
  const warnings = [];

  // ── 1. Company ─────────────────────────────────────────────────────────────
  const coRows = await query(
    `SELECT company_id, company_name, tax_id, jurisdiction FROM companies
     WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`,
    [companyId]
  );
  if (coRows.length === 0) {
    const err = new Error('Company not found'); err.code = 'NOT_FOUND'; throw err;
  }
  const company = coRows[0];
  const jurisdiction = company.jurisdiction;

  // ── 2. Descriptor + emitter ─────────────────────────────────────────────────
  const descriptor = loadDescriptor(jurisdiction);
  const emitter = loadEmitter(descriptor, jurisdiction);
  const roundHalfUp = emitter.roundHalfUp; // single shared impl (emitter module)

  // ── 3. Period (+ tax_attrs) and the form it goes on ─────────────────────────
  const form = formOf(descriptor, period);
  const startYmd = emitter.ymd(period.start_date);
  const endYmd = emitter.ymd(period.end_date);

  let periodAttrs = {};
  try {
    if (period.tax_attrs) periodAttrs = JSON.parse(period.tax_attrs);
  } catch (e) { /* malformed tax_attrs — treat as empty */ }
  if (!periodAttrs || typeof periodAttrs !== 'object') periodAttrs = {};

  // What the company answered in the tax return dialog (Calendar → the INK2
  // file), kept with the period: { purchases, adjust: { field: amount } }.
  const answers = (periodAttrs.ink2 && typeof periodAttrs.ink2 === 'object') ? periodAttrs.ink2 : {};
  const adjust = answers.adjust && typeof answers.adjust === 'object' ? answers.adjust : {};
  // An answer about the business itself holds until it is changed: a year
  // without one uses the latest earlier year's.
  async function answerFor(attr) {
    if (answers[attr]) return answers[attr];
    const rows = await query(
      `SELECT tax_attrs FROM periods WHERE company_id = ? AND start_date < ? AND tax_attrs IS NOT NULL ORDER BY start_date DESC`,
      [companyId, period.start_date]);
    for (const r of rows) {
      try { const v = (JSON.parse(r.tax_attrs).ink2 || {})[attr]; if (v) return v; } catch (e) { /* malformed: skip */ }
    }
    // Last year beside this year (the review page): the later answer, so that
    // the same purchases are on the same row in both.
    return (overrides.answers || {})[attr] || null;
  }

  // ── 4. Amounts per account (debit positive): year, year end, year start ────
  const acctRows = await query(
    `SELECT je.account_code, MAX(a.account_name) AS account_name, MAX(a.account_type) AS account_type,
            SUM(CASE WHEN je.date >= ? THEN je.debit_home - je.credit_home ELSE 0 END) AS year,
            SUM(je.debit_home - je.credit_home) AS yearend,
            SUM(CASE WHEN je.date < ? THEN je.debit_home - je.credit_home ELSE 0 END) AS opening
     FROM journal_entries je
     LEFT JOIN (SELECT account_code, ANY_VALUE(account_name) AS account_name, ANY_VALUE(account_type) AS account_type
                FROM accounts WHERE company_id = ? GROUP BY account_code) a ON a.account_code = je.account_code
     WHERE je.company_id = ? AND je.date <= ?
     GROUP BY je.account_code ORDER BY je.account_code`,
    [period.start_date, period.start_date, companyId, companyId, period.end_date]);
  const accts = acctRows.map((r) => ({
    code: String(r.account_code), name: r.account_name, type: r.account_type,
    year: Number(r.year) || 0, yearend: Number(r.yearend) || 0, opening: Number(r.opening) || 0,
  }));
  const inRanges = (code, ranges) => {
    const n = /^\d{4}/.test(code) ? Number(code.slice(0, 4)) : NaN;
    return (ranges || []).some((r) => { const [a, b] = r.split('-').map(Number); return n >= a && n <= b; });
  };
  const sumOf = (ranges, scope) => accts.reduce((t, a) => (inRanges(a.code, ranges) ? t + a[scope] : t), 0);
  const isResult = (a) => a.type === 'Revenue' || a.type === 'Expense';

  // ── 5. Field maps + 7011/7012 injected into every blanket ───────────────────
  const blanketts = descriptor.blanketts || ['INK2', 'INK2R', 'INK2S'];
  const fields = {};
  for (const b of blanketts) fields[b] = { 7011: startYmd, 7012: endYmd };
  const descFields = descriptor.fields || {};
  const fieldVal = (code) => { const def = descFields[code]; return def ? fields[def.blankett][code] : undefined; };

  // ── 6. Rows filled from the accounts ───────────────────────────────────────
  // Results not yet moved to equity (the year isn't closed): the balance
  // sheet in the return includes them, as the report on screen does.
  const unclosed = -accts.reduce((t, a) => (isResult(a) || a.type === 'Closing' ? t + a.yearend : t), 0);
  const missing = [];       // questions that must be answered first
  const auto = {};          // field → amount from the accounts, before rounding
  const statementTotal = { asset: 0, funding: 0, result: 0 };
  for (const [code, spec] of Object.entries(descFields)) {
    if (!spec.kind) continue;
    const scope = (spec.kind === 'cost' || spec.kind === 'income') ? 'year' : 'yearend';
    const sign = (spec.kind === 'cost' || spec.kind === 'asset') ? 1 : -1;
    let raw = sign * sumOf(spec.ranges, scope);
    if (spec.netRanges) raw += Math.max(0, sign * sumOf(spec.netRanges, scope));
    if (spec.choice) {
      const amount = sumOf(spec.choice.ranges, scope);
      const hasAny = accts.some((a) => inRanges(a.code, spec.choice.ranges) && Math.abs(a[scope]) > 0.005);
      const answer = hasAny ? await answerFor(spec.choice.attr) : null;
      if (hasAny && !answer && !missing.includes(spec.choice.attr)) { missing.push(spec.choice.attr); statementTotal.result -= amount; }
      if (answer === spec.choice.value) raw += sign * amount;
    }
    if (spec.unclosedResult) raw += unclosed;
    auto[code] = raw;
    if (spec.input === undefined) {
      if (spec.kind === 'asset') statementTotal.asset += raw;
      else if (scope === 'yearend') statementTotal.funding += raw;
      else statementTotal.result += -sign * raw;
      // These fields (Skatteverket's type Numeriskt_A) take a minus sign: free
      // equity after a loss, an overpaid supplier.
      const val = Math.sign(raw) * roundHalfUp(raw);
      if (val) fields[spec.blankett][code] = val;
    }
  }

  // ── 7. The book result, and the taxable result after the adjustments ───────
  const bookResult = -accts.reduce((t, a) => (isResult(a) ? t + a.year : t), 0);
  const bookWhole = Math.sign(bookResult) * roundHalfUp(bookResult);
  for (const [code, spec] of Object.entries(descFields)) {
    if (spec.source !== 'book_result') continue;
    if (spec.op === 'sign_split_profit' && bookWhole >= 0) fields[spec.blankett][code] = bookWhole;
    if (spec.op === 'sign_split_loss' && bookWhole < 0) fields[spec.blankett][code] = -bookWhole;
  }

  let taxResult = bookWhole;   // before older losses
  let lossReduction = 0;
  const adjustments = [];      // every row an amount can be entered on, for the dialog
  for (const [code, spec] of Object.entries(descFields)) {
    if (spec.input === undefined) continue;
    const own = auto[code] ? Math.sign(auto[code]) * roundHalfUp(auto[code]) : 0;
    const entered = Math.round(Number(adjust[code]) || 0);
    const val = own + entered;
    if (val) fields[spec.blankett][code] = val;
    if (spec.ofLoss) lossReduction += val; else taxResult += spec.input * val;
    const because = spec.remind ? accts.filter((a) => inRanges(a.code, spec.remind) && Math.abs(a[spec.remindAt || 'year']) > 0.005).map((a) => a.code) : [];
    adjustments.push({ code, row: spec.row, label: spec.label, hint: spec.hint, sign: spec.ofLoss ? 1 : spec.input, auto: own, entered, min: spec.min, because });
  }

  // As on the form: numbers as keys come sorted by field number.
  const rowAt = (x) => { const b = descFields[x.code].blankett; return blanketts.indexOf(b) * 1000 + descriptor.order[b].indexOf(x.code); };
  adjustments.sort((a, b) => rowAt(a) - rowAt(b));

  // Older losses (7763), then what is left to tax or to carry forward: one of
  // the two, never both.
  let openingLoss = 0;
  for (const [code, spec] of Object.entries(descFields)) {
    if (spec.op !== 'tax_attr') continue;
    const value = overrides[spec.attr] != null
      ? Number(overrides[spec.attr])
      : (periodAttrs[spec.attr] != null ? Number(periodAttrs[spec.attr]) : null);
    if (value == null) {
      warnings.push(`${spec.attr} not given`);
      if (spec.emitZero) fields[spec.blankett][code] = 0;
    } else {
      fields[spec.blankett][code] = value > 0 ? roundHalfUp(value) : 0;
    }
    if (spec.attr === 'loss_cf') openingLoss = fields[spec.blankett][code] || 0;
  }
  const finalResult = taxResult - openingLoss + lossReduction;
  for (const [code, spec] of Object.entries(descFields)) {
    if (spec.op === 'final_surplus' && finalResult >= 0) fields[spec.blankett][code] = finalResult;
    if (spec.op === 'final_deficit' && finalResult < 0) fields[spec.blankett][code] = -finalResult;
  }
  for (const [code, spec] of Object.entries(descFields)) {
    if (spec.op === 'copy' && fieldVal(spec.source)) fields[spec.blankett][code] = fieldVal(spec.source);
    if (spec.op === 'flag' && Boolean(periodAttrs[spec.attr]) === spec.emitWhen) fields[spec.blankett][code] = spec.value;
  }

  // ── 8. What would make the return incomplete or wrong ──────────────────────
  // Accounts the file would leave out: a year-end balance on a balance-sheet
  // account, or a result on an income or cost account, with no field for it.
  const formRanges = Object.values(descFields).filter((f) => f.input === undefined)
    .flatMap((f) => [...(f.ranges || []), ...(f.netRanges || []), ...((f.choice && f.choice.ranges) || [])]);
  const uncovered = accts.filter((a) => a.type !== 'Closing' && !inRanges(a.code, formRanges))
    .map((a) => ({ account_code: a.code, account_name: a.name, amount: isResult(a) ? a.year : a.yearend }))
    .filter((a) => Math.abs(a.amount) > 0.005);
  for (const a of uncovered) warnings.push(`Account ${a.account_code} has an amount but no field in the return`);

  // The rows must add up: assets to funding, and the rows of the result to
  // the result. They don't when an account's type contradicts its number.
  const unbalanced = !uncovered.length
    && (Math.abs(statementTotal.asset - statementTotal.funding) > 0.01 || Math.abs(statementTotal.result - bookResult) > 0.01);
  if (unbalanced) warnings.push('The rows of the return do not add up to the books');

  // Checked against Skatteverket's field lists for these years only.
  const years = descriptor.years || {};
  const unchecked = (years.from && form.edition < years.from) || (years.to && form.edition > years.to);
  if (unchecked) warnings.push(`The form for ${form.code} has not been checked`);

  return {
    fields, warnings, uncovered, missing, unbalanced, unchecked, form, adjustments, period, company, bookResult, taxResult, finalResult, descriptor, emitter,
    choices: { purchases: await answerFor('purchases'), purchasesUsed: accts.some((a) => inRanges(a.code, ['4000-4799']) && Math.abs(a.year) > 0.005) },
    attrs: { loss_cf: periodAttrs.loss_cf == null ? null : Number(periodAttrs.loss_cf), consultant: Boolean(periodAttrs.consultant), audited: Boolean(periodAttrs.audited) },
  };
}

// ── Mandatory contact validation (shared by info + ink2) ────────────────────
// Walks the pack's required contact attributes for the company's jurisdiction
// and returns an array of human-readable problem strings. Blank required
// values are flagged; postnr (the only format-bearing field today) is also
// format-checked when non-empty. Never throws — callers decide what to do.
function validateSruContact(company, contact) {
  const problems = [];
  if (needsOrgNumber(company)) problems.push(company.tax_id ? 'Organisation number is not valid; a digit is probably mistyped' : 'Organisation number (10 digits) is required for SRU filing');
  for (const attr of contactAttributesFor(company.jurisdiction)) {
    if (!attr.required) continue;
    const v = contact[attr.key];
    if (!v || !String(v).trim()) {
      problems.push(`${attr.label} is required for SRU filing`);
    } else if (attr.format && !new RegExp(attr.format).test(String(v).trim())) {
      // Format owner today is postnr; message names the 5-digit expectation.
      problems.push('Postal code must be a valid Swedish zip code (5 digits)');
    }
  }
  return problems;
}

// The file names the company by its number only, so it must be right. What a
// right one looks like is the pack's (taxIdCheck).
function needsOrgNumber(company) { return taxIdProblem(company.jurisdiction, company.tax_id); }

// The same things as rows, for the dialog to ask for.
function missingContact(company, contact) {
  const org = needsOrgNumber(company) ? [{ key: 'tax_id', label: 'Organisation number', value: company.tax_id || '' }] : [];
  return org.concat(contactAttributesFor(company.jurisdiction)
    .filter((a) => a.required && (!String(contact[a.key] || '').trim() || (a.format && !new RegExp(a.format).test(String(contact[a.key]).trim()))))
    .map((a) => ({ key: 'contact_' + a.key, label: a.label, value: contact[a.key] || '' })));
}

// Why this return can't be made at all, whatever is answered in the dialog;
// null when it can. A return with part of the books missing must not be filed.
function refusalOf(computed) {
  if (computed.unchecked) {
    return { code: 'YEAR_NOT_CHECKED', message: te('The INK2 file was not created: freeBooks has not been checked against Skatteverket’s form for {year} yet. Update freeBooks, or file the return on Skatteverket’s website.', { year: computed.form.code }).message };
  }
  if (computed.uncovered.length) {
    return { code: 'INCOMPLETE_MAPPING', accounts: computed.uncovered,
      message: te('The INK2 file was not created: it would leave out {count} accounts that have no field in the tax return yet: {accounts}. File the return another way, for example on Skatteverket’s website with figures from the reports.',
        { count: computed.uncovered.length, accounts: computed.uncovered.map((a) => a.account_code).join(', ') }).message };
  }
  if (computed.unbalanced) {
    return { code: 'UNBALANCED', message: te('The INK2 file was not created: its rows do not add up to the books. An account’s type probably does not fit its number; check the types in the chart of accounts.').message };
  }
  return null;
}

// The fiscal year a file is asked for: ?period=FY2024/25, or ?year=2025 for the
// one that covers that calendar year.
async function filingPeriod(companyId, { period, year }) {
  const periods = await require('./year-end').loadPeriods(companyId);
  const found = period ? periods.find((p) => p.period_name === String(period))
    : periods.find((p) => p.start_date <= `${year}-01-01` && p.end_date >= `${year}-12-31`);
  if (found) return found;
  throw Object.assign(period ? te('Period \'{periodId}\' not found', { periodId: String(period) }) : te('No period covers year {year}', { year }), { code: 'INVALID_INPUT' });
}
const notLocked = (period) => ({ ok: false, error: { code: 'PERIOD_NOT_LOCKED', message: te('Lock {period} before creating the tax return files: Calendar → Periods.', { period: period.period_name }).message } });

// Load the company's contact_* settings into a plain object keyed by the
// attribute name (prefix stripped). Positional query style matches the rest
// of this module.
async function loadContact(query, companyId) {
  const rows = await query(`SELECT key, value FROM settings WHERE company_id = ?`, [companyId]);
  const contact = {};
  for (const r of rows) {
    if (String(r.key).startsWith('contact_')) contact[String(r.key).slice('contact_'.length)] = r.value;
  }
  return contact;
}

// ── The review page ──────────────────────────────────────────────────────────
/**
 * Every row of the return as the file has it, with the row's name on the form
 * and last year's amount: what pages/tax-return.js shows. The figures are the
 * ones emitSru writes (`fields`, in `order`), so the two can't differ.
 *   parts   [{ code, title, rows: [{ code, row, name, heading, sign, value, last }] }]
 *   sums    the rounded rows added up, [{ name, total, last, against: what they should come to }]
 *   message why the file can't be made yet; the page is shown all the same
 */
async function reviewOf(companyId, periodName) {
  const [co] = await queryPositional(`SELECT company_id, company_name, tax_id, jurisdiction, fy_end FROM companies WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`, [companyId]);
  if (!co) throw Object.assign(te('Company not found'), { code: 'NOT_FOUND' });
  const { review } = loadDescriptor(co.jurisdiction), yearEnd = require('./year-end');
  const period = await filingPeriod(companyId, { period: periodName });
  const compute = async (p, answers) => computeFiling(queryPositional, companyId, p, { loss_cf: (await yearEnd.earlierLoss(companyId, co.jurisdiction, p)).amount, answers });
  const now = await compute(period), d = now.descriptor;
  const periods = await yearEnd.loadPeriods(companyId);
  const before = periods.find((p) => yearEnd.addDays(p.end_date, 1) === period.start_date && yearEnd.isFiscalYear(p, periods, co.fy_end));
  const last = before ? await compute(before, now.choices) : null;

  // The part with the income and cost rows, and the two rows its result goes on.
  const all = Object.entries(d.fields), resultPart = all.find(([, f]) => f.kind === 'income' && f.input === undefined)[1].blankett;
  const signOf = (f) => {
    if (f.input !== undefined) return f.ofLoss || f.input > 0 ? '+' : f.input < 0 ? '−' : '';
    if (f.kind) return f.kind === 'income' ? '+' : f.kind === 'cost' ? '−' : '';
    if (f.blankett === resultPart || f.op === 'final_surplus' || f.op === 'final_deficit') return '=';
    return f.op === 'sign_split_profit' ? '+' : f.op === 'sign_split_loss' || f.op === 'tax_attr' ? '−' : '';
  };
  const parts = d.blanketts.map((b) => {
    let heading = null;
    return { code: b, title: review.parts[b], rows: d.order[b].map((code) => {
      const f = d.fields[code];
      heading = review.headings[code] || heading;
      return { code, row: (f.row || '').replace(/ [+−]$/, ''), name: f.label ? f.label.sv : review.names[code], heading, sign: signOf(f),
        value: now.fields[b][code] == null ? null : now.fields[b][code], last: last && last.fields[b][code] != null ? last.fields[b][code] : null };
    }) };
  });

  // Whole kronor row by row: added up they can miss the total by a krona or two.
  const add = (c, weight) => all.reduce((t, [code, f]) => {
    const w = f.input === undefined && weight[f.kind || (f.blankett === resultPart && f.op)];
    return w ? t + w * (c.fields[f.blankett][code] || 0) : t;
  }, 0);
  const sum = (name, weight, against) => ({ name, total: add(now, weight), last: last && add(last, weight), against: against && add(now, against) });
  const sums = [
    sum(t('Assets'), { asset: 1 }),
    sum(t('Equity and liabilities'), { equity: 1, liability: 1 }, { asset: 1 }),
    sum(t('Income less costs'), { income: 1, cost: -1 }, { sign_split_profit: 1, sign_split_loss: -1 }),
  ];
  const no = !period.locked ? notLocked(period).error : refusalOf(now)
    || (now.missing.length ? { message: te('Choose first whether the purchases are goods for resale or raw materials: open blanketter.sru under Calendar → Reminders.').message } : null);
  return { company: co, period, before: before || null, form: now.form.code, parts, sums, message: no && no.message };
}

// ── Express handlers ──────────────────────────────────────────────────────────
async function handleSruInk2(req, res) {
  const { company } = req.params;
  const { year, period: periodId, loss_cf, check } = req.query;
  if (!periodId && !/^\d{4}$/.test(String(year || ''))) return res.status(400).json({ error: 'Missing ?period= (or ?year=)' });

  try {
    // Mandatory MEDIELEV contact validation (postnr/postort). Runs BEFORE
    // computeFiling so the short-circuit fires even on empty books —
    // Skatteverket rejects INFO.SRU with blank #POSTNR/#POSTORT regardless of
    // the blanket contents. With ?check=1 the problems are appended to
    // warnings and never block the check flow.
    const coRows = await queryPositional(
      `SELECT company_id, company_name, tax_id, jurisdiction FROM companies
       WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`,
      [company]
    );
    if (coRows.length === 0) {
      const err = new Error('Company not found'); err.code = 'NOT_FOUND'; throw err;
    }
    loadDescriptor(coRows[0].jurisdiction); // a country without this return says so first
    // The year must be locked first.
    const period = await filingPeriod(company, req.query);
    if (!period.locked) return res.status(409).json(notLocked(period));
    // Not given: what was entered for the year, or what last year leaves.
    const older = await require('./year-end').earlierLoss(company, coRows[0].jurisdiction, period);
    const lossCf = loss_cf != null ? loss_cf : older.amount;
    const contact = await loadContact(queryPositional, company);
    const problems = validateSruContact(coRows[0], contact);
    if (check === '1' || check === 1) {
      const computed = await computeFiling(queryPositional, company, period, { loss_cf: lossCf });
      if (problems.length) computed.warnings.push(...problems);
      // Everything that would stop the file, so that the dialog says so before
      // anything is typed in; and last year's deficit for the older loss.
      const blocked = refusalOf(computed);
      const lastYear = older.auto ? { year: older.auto.period, deficit: older.auto.amount } : null;
      return res.json({ period: period.period_name, form: computed.form.code, fields: computed.fields, warnings: computed.warnings, uncovered: computed.uncovered, missing: computed.missing,
        blocked, contactMissing: missingContact(coRows[0], contact), lastYear,
        adjustments: computed.adjustments, choices: computed.choices, attrs: computed.attrs,
        bookResult: computed.bookResult, taxResult: computed.taxResult, finalResult: computed.finalResult });
    }
    if (problems.length) {
      return res.status(400).json({ error: problems.join(' | ') + ' — set them under Settings → Company' });
    }
    const computed = await computeFiling(queryPositional, company, period, { loss_cf: lossCf });
    const no = refusalOf(computed) || (computed.missing.length
      ? { code: 'CHOICE_NEEDED', message: te('The INK2 file was not created: choose first whether the purchases are goods for resale or raw materials.').message } : null);
    if (no) return res.status(409).json({ ok: false, error: no });
    const text = computed.emitter.emitSru(computed, computed.descriptor);
    if (computed.warnings.length) {
      const header = computed.warnings.join(' | ');
      res.setHeader('X-SRU-Warnings', header.length > 400 ? header.slice(0, 397) + '...' : header);
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="blanketter.sru"`);
    return res.send(text);
  } catch (err) {
    console.error('SRU ink2 error:', err);
    const status = err.code === 'NOT_FOUND' ? 404 : (err.code === 'INVALID_INPUT' ? 400 : 500);
    return res.status(status).json({ error: err.message || 'SRU generation failed' });
  }
}

async function handleSruInfo(req, res) {
  const { company } = req.params;
  const { year, period: periodId, kontakt, telefon, email } = req.query;
  if (!periodId && !/^\d{4}$/.test(String(year || ''))) return res.status(400).json({ error: 'Missing ?period= (or ?year=)' });

  try {
    const coRows = await queryPositional(
      `SELECT company_id, company_name, tax_id, jurisdiction FROM companies
       WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`,
      [company]
    );
    if (coRows.length === 0) return res.status(404).json({ error: 'Company not found' });
    const co = coRows[0];
    const period = await filingPeriod(company, req.query);
    if (!period.locked) return res.status(409).json(notLocked(period));
    const contact = await loadContact(queryPositional, company);
    const problems = validateSruContact(co, contact);
    if (problems.length) {
      return res.status(400).json({ error: problems.join(' | ') + ' — set them under Settings → Company' });
    }
    const descriptor = loadDescriptor(co.jurisdiction);
    const emitter = loadEmitter(descriptor, co.jurisdiction);
    const text = emitter.emitInfo(co, { kontakt, telefon, email }, contact);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="INFO.SRU"`);
    return res.send(text);
  } catch (err) {
    console.error('SRU info error:', err);
    return res.status(err.code === 'INVALID_INPUT' ? 400 : 500).json({ error: err.message || 'INFO.SRU generation failed' });
  }
}

// A fiscal year as the tax return sees it: taxResult before older losses, and
// finalResult after them (minus: a deficit). Null when the country has no
// return here that adjusts the result.
async function taxableResult(companyId, jurisdiction, period, lossCf) {
  if (!packFile(jurisdiction, 'filings', 'ink2.json')) return null;
  return computeFiling(queryPositional, companyId, period, { loss_cf: lossCf || 0 });
}

module.exports = {
  handleSruInk2,
  handleSruInfo,
  reviewOf, formOf, loadDescriptor, taxableResult, needsOrgNumber, missingContact, loadContact, queryPositional,
};
