'use strict';
/**
 * freeBooks — VAT booked straight on a VAT account, and the VAT return against
 * the books.
 *
 * The return adds up lines with a VAT code. VAT entered by hand on 2641 or 2611
 * had none and was left out; a correction against the settlement account (1650)
 * was left out without a word (2026-12-28). So, when a voucher is posted:
 *   - a line on a VAT account in a voucher with a sale, cost or purchase gets
 *     the code its account stands for, or one must be chosen when the
 *     account's codes lead to different boxes. The line is the VAT itself:
 *     nothing is added on top of it;
 *   - a cost or income against a settlement account is asked about, not
 *     refused: rounding and interest are booked that way.
 * A voucher that only moves VAT needs no code. Imported vouchers don't come
 * here (vat-imported.js reads those).
 */
const { query } = require('./db');
const { t, te } = require('./i18n');
const { readPackJson } = require('./jurisdiction-packs');
const r2 = (n) => Math.round(n * 100) / 100;
const PL = ['Revenue', 'Expense', 'Cost of Sales'];

async function setup(companyId) {
  const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @companyId LIMIT 1`, { companyId });
  const pack = (readPackJson(co && co.jurisdiction, 'jurisdiction.json') || {}).imported_vat || {}, range = pack.range || [];
  const codes = await query(`SELECT vat_code, rate, report_box, is_reverse_charge, vat_account_input, vat_account_output, is_active FROM vat_codes WHERE company_id = @companyId ORDER BY is_reverse_charge, rate DESC, vat_code`, { companyId });
  const accounts = new Map((await query(`SELECT account_code, account_type, cf_category FROM accounts WHERE company_id = @companyId`, { companyId })).map((a) => [a.account_code, a]));
  const settlement = new Set(pack.settlement || []), used = new Set(codes.flatMap((c) => [c.vat_account_input, c.vat_account_output]).filter(Boolean));
  const isVat = (a) => !settlement.has(a) && (used.has(a) || (range.length === 2 && String(a).length === range[0].length && a >= range[0] && a <= range[1]));
  const type = (a) => (accounts.get(a) || {}).account_type, cf = (a) => (accounts.get(a) || {}).cf_category;
  return { codes, used, settlement, isVat, type,
    isPl: (a) => PL.includes(type(a)),
    /** Something bought or owed by a customer: an asset, but not money, tax or VAT. */
    isTrade: (a) => type(a) === 'Asset' && !['Tax', 'Cash'].includes(cf(a)) && !settlement.has(a) && !isVat(a),
    /** The bank or the tax account: then it is a payment, not a correction. */
    isMoney: (a) => ['Tax', 'Cash'].includes(cf(a)) && !settlement.has(a) && !isVat(a) };
}
const big = (n) => Math.abs(n) >= 1; // below: rounding

/** The box or boxes a code's VAT and value go in from this account. */
function boxOf(code, side) {
  const b = require('./vat').parseReportBox(code.report_box);
  return side === 'sales' ? `${b.salesVat}|${code.is_reverse_charge ? '' : b.salesNet || ''}` : `${b.purchVat}|${b.purchNet || ''}|${code.is_reverse_charge ? b.salesNet || '' : ''}`;
}

/**
 * Lines as entered (debit and credit in the voucher's currency) → the same,
 * VAT lines marked with their code (`vat_adjust`, journal.js), and `ask`: what
 * the user should confirm. Throws when a code has to be chosen.
 */
async function codeVatLines(companyId, lines) {
  const s = await setup(companyId), ask = [], amount = (l) => (Number(l.debit) || 0) - (Number(l.credit) || 0);
  const vat = lines.map((l, i) => ({ l, i })).filter(({ l }) => l && s.isVat(l.account_code) && !l.vat_adjust && amount(l));
  const pl = lines.filter((l) => l && s.isPl(l.account_code)), plSum = pl.reduce((x, l) => x + Math.abs(amount(l)), 0);
  const settle = lines.filter((l) => l && s.settlement.has(l.account_code) && amount(l));
  const trade = big(plSum) || lines.some((l) => l && s.isTrade(l.account_code) && big(amount(l)));
  if (settle.length && big(plSum) && !vat.length && !lines.some((l) => l && s.isMoney(l.account_code))) {
    const sales = !pl.some((l) => s.type(l.account_code) !== 'Revenue'), own = s.codes.find((c) => c.is_active !== false && !c.is_reverse_charge && (sales ? c.vat_account_output : c.vat_account_input));
    const p = { account: [...new Set(settle.map((l) => l.account_code))].join(', '), other: own ? (sales ? own.vat_account_output : own.vat_account_input) : '' };
    ask.push(own ? t('What is booked on {account} won’t reach the VAT return. If this corrects VAT, use {other} instead.', p) : t('What is booked on {account} won’t reach the VAT return.', p));
  }
  if (!vat.length) return { lines, ask };
  const out = lines.slice(), choose = [], plain = pl.filter((l) => !l.vat_code);
  for (const { l, i } of vat) {
    const side = s.codes.some((c) => c.vat_account_output === l.account_code) ? 'sales' : 'purchases', on = side === 'sales' ? 'vat_account_output' : 'vat_account_input';
    const fits = s.codes.filter((c) => c[on] === l.account_code && c.is_active !== false);
    let code = null;
    if (l.vat_code) {
      code = s.codes.find((c) => c.vat_code === l.vat_code && c[on] === l.account_code);
      if (!code) throw Object.assign(te('Line {n}: VAT code {code} doesn’t use account {account}. Codes that do: {codes}', { n: i + 1, code: l.vat_code, account: l.account_code, codes: fits.map((c) => c.vat_code).join(', ') || '–' }), { code: 'VALIDATION' });
    } else {
      if (!trade) continue;
      if (settle.length) { ask.push(t('This voucher both books VAT and moves it, so what is on {account} won’t reach the VAT return. Make it two vouchers.', { account: l.account_code })); continue; }
      if (!fits.length) { ask.push(t('No VAT code uses account {account}, so what is booked there won’t reach the VAT return.', { account: l.account_code })); continue; }
      if (new Set(fits.map((c) => boxOf(c, side))).size > 1) { choose.push({ line: i + 1, account: l.account_code, codes: fits.map((c) => c.vat_code) }); continue; }
      code = fits[0];
    }
    const value = r2(side === 'sales' ? -amount(l) : amount(l)), rate = Number(code.rate) || 0;
    // Its sale or purchase: from the rate, unless the voucher moves an amount
    // between the VAT and its sale or cost. Then the value changed by just that.
    const own = r2(plain.filter((x) => (s.type(x.account_code) === 'Revenue') === (side === 'sales')).reduce((x, y) => x + (side === 'sales' ? -amount(y) : amount(y)), 0));
    const net = side === 'sales' && code.is_reverse_charge ? 0 : own && Math.sign(own) !== Math.sign(value) ? own : Math.abs(own * rate - value) <= 1 && own ? own : rate ? r2(value / rate) : 0;
    out[i] = { ...l, vat_code: code.vat_code, vat_adjust: { vat_code: code.vat_code, vat_amount: value, net_amount: net } };
  }
  if (choose.length) {
    const c = choose[0];
    throw Object.assign(te('Line {n}: choose a VAT code for account {account}, so that its VAT reaches the right box in the VAT return. It can be: {codes}', { n: c.line, account: c.account, codes: c.codes.join(', ') }), { code: 'VAT_CODE_NEEDED', details: { lines: choose } });
  }
  return { lines: out, ask };
}

/**
 * The return against the books, voucher by voucher: VAT accounts as they were
 * booked (moving VAT to the settlement account doesn't count) and what of it
 * the return has. + is VAT to pay. null when they agree.
 */
async function compareWithBooks(companyId, from, to, returned) {
  const s = await setup(companyId);
  const rows = await query(
    `SELECT je.batch_id, ANY_VALUE(je.reference) AS reference, ANY_VALUE(j.code) AS journal, CAST(MIN(je.date) AS VARCHAR) AS date, je.account_code, ANY_VALUE(je.reverses) AS reverses,
       SUM(je.debit_home - je.credit_home) AS amount, SUM(CASE WHEN vc.vat_code IS NULL THEN 0 ELSE je.vat_amount_home END) AS vat, ANY_VALUE(vc.vat_account_output) AS out_account, ANY_VALUE(vc.vat_account_input) AS in_account, je.vat_code
     FROM journal_entries je LEFT JOIN journals j ON j.company_id = je.company_id AND j.journal_id = je.journal_id LEFT JOIN vat_codes vc ON vc.company_id = je.company_id AND vc.vat_code = je.vat_code
     WHERE je.company_id = @companyId AND je.date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE) AND je.reference IS DISTINCT FROM 'SIE OB' GROUP BY je.batch_id, je.account_code, je.vat_code`, { companyId, from, to });
  const { perVoucher } = await require('./vat-imported').importedVat(companyId, from, to, require('./vat').parseReportBox);
  const vouchers = new Map();
  for (const r of rows) { if (!vouchers.has(r.batch_id)) vouchers.set(r.batch_id, []); vouchers.get(r.batch_id).push({ ...r, amount: Number(r.amount) || 0, vat: Number(r.vat) || 0 }); }
  const undone = new Set();
  for (const [id, ls] of vouchers) if (ls[0].reverses && vouchers.has(ls[0].reverses)) { undone.add(id); undone.add(ls[0].reverses); }
  const list = [];
  for (const [id, ls] of vouchers) {
    if (undone.has(id)) continue;
    const sum = (f) => ls.filter((l) => f(l.account_code)).reduce((x, l) => x + l.amount, 0);
    const pl = big(ls.filter((l) => s.isPl(l.account_code)).reduce((x, l) => x + Math.abs(l.amount), 0)), trade = pl || ls.some((l) => s.isTrade(l.account_code) && big(l.amount)), money = ls.some((l) => s.isMoney(l.account_code));
    const coded = ls.reduce((x, l) => x + (!l.vat ? 0 : l.account_code === l.out_account || (l.account_code !== l.in_account && s.type(l.account_code) === 'Revenue') ? l.vat : -l.vat), 0);
    const inReturn = coded + (perVoucher.get(id) || 0), books = trade || inReturn ? -sum(s.isVat) - (pl && !money ? sum((a) => s.settlement.has(a)) : 0) : 0, diff = r2(books - inReturn);
    if (Math.abs(diff) >= 0.5) list.push({ voucher: [ls[0].journal, ls[0].reference].filter(Boolean).join(' ') || '?', date: ls[0].date.slice(0, 10), amount: diff });
  }
  if (!list.length) return null;
  const difference = r2(list.reduce((x, v) => x + v.amount, 0));
  return { returned, books: r2(returned + difference), difference, vouchers: list.sort((a, b) => a.date.localeCompare(b.date) || a.voucher.localeCompare(b.voucher)) };
}

module.exports = { codeVatLines, compareWithBooks };
