'use strict';
/**
 * freeBooks — the VAT in vouchers imported from another program (SIE).
 *
 * A SIE file has no VAT codes, so the VAT return left those vouchers out and
 * came out empty for a company's first year here (2026-12-28). Their VAT is
 * read from the VAT accounts instead, through the company's own VAT codes:
 * 2641 is the input account of SE25, so it goes where SE25's purchase VAT goes.
 * Nothing is written to the vouchers.
 *
 * Where the codes don't settle it, the country pack does, jurisdiction.json
 * `imported_vat`: accounts no code uses (2610, 2640: BAS' group accounts), or
 * several with different boxes (2614):
 *   codes       account → { code, side }: the VAT code it stands for
 *   range       [from, to]: VAT accounts; one here that reaches no box is named
 *   settlement  accounts the VAT is moved to when a period is settled
 *
 * What can't be told from the accounts is said, not guessed: the value of a
 * reverse-charge purchase (several boxes share the account), sales without VAT.
 */
const { query } = require('./db');
const { t, tn } = require('./i18n');
const { readPackJson } = require('./jurisdiction-packs');
const r2 = (n) => Math.round(n * 100) / 100;

/** → { rows (as generateVatReturn's, one per account), vouchers, warnings } */
async function importedVat(companyId, from, to, parseReportBox) {
  // Also a reversal of an imported voucher: it must take its VAT back out.
  const lines = await query(
    `SELECT je.batch_id, ANY_VALUE(je.reference) AS reference, je.account_code, ANY_VALUE(a.account_type) AS type, ANY_VALUE(a.account_subtype) AS subtype,
       ANY_VALUE(a.cf_category) AS cf, SUM(je.debit_home - je.credit_home) AS amount
     FROM journal_entries je LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
     WHERE je.company_id = @companyId AND je.date BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE) AND je.vat_code IS NULL AND je.reference IS DISTINCT FROM 'SIE OB'
       AND (je.source = 'sie_import' OR je.reverses IN (SELECT batch_id FROM vouchers WHERE company_id = @companyId AND source = 'sie_import'))
     GROUP BY je.batch_id, je.account_code ORDER BY 2, 1, 3`, { companyId, from, to });
  const none = { rows: [], vouchers: 0, warnings: [], perVoucher: new Map() };
  if (!lines.length) return none;

  const [co] = await query(`SELECT jurisdiction FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
  const pack = ((readPackJson(co && co.jurisdiction, 'jurisdiction.json') || {}).imported_vat) || {}, range = pack.range || [], settlement = pack.settlement || [];
  const codes = await query(`SELECT vat_code, description, report_box, rate, is_reverse_charge, vat_account_input, vat_account_output FROM vat_codes WHERE company_id = @companyId ORDER BY vat_code`, { companyId });

  /** account → { row, netKnown }: where its VAT goes, or null. */
  const where = new Map();
  const place = (account) => {
    if (where.has(account)) return where.get(account);
    const named = (pack.codes || {})[account]; // { code, side }
    let sales = !!named && named.side === 'sales', list = named ? codes.filter((c) => c.vat_code === named.code) : [];
    if (!list.length) { sales = true; list = codes.filter((c) => c.vat_account_output === account); }
    if (!list.length) { sales = false; list = codes.filter((c) => c.vat_account_input === account); }
    const box = (c) => { const b = parseReportBox(c.report_box); return { vat: sales ? b.salesVat : b.purchVat, net: sales ? (c.is_reverse_charge ? null : b.salesNet) : [b.purchNet, c.is_reverse_charge ? b.salesNet : null].filter(Boolean).join('+') || null }; };
    // An ordinary code before a reverse-charge one on the same account (SG).
    const plain = list.filter((c) => !c.is_reverse_charge); if (plain.length) list = plain;
    let hit = null;
    if (list.length && new Set(list.map((c) => box(c).vat)).size === 1 && box(list[0]).vat) {
      const same = new Set(list.map((c) => box(c).net + '|' + Number(c.rate))).size === 1;
      // Ordinary sales on one account differ only in the box for the value
      // (05, or 08 for let premises): the first code, the ordinary one.
      hit = { code: list[0], sales, netKnown: same || !list[0].is_reverse_charge, hasNet: list.some((c) => box(c).net) };
    }
    where.set(account, hit);
    return hit;
  };

  const vouchers = new Map();
  for (const l of lines) { l.amount = r2(Number(l.amount) || 0); if (!vouchers.has(l.batch_id)) vouchers.set(l.batch_id, []); vouchers.get(l.batch_id).push(l); }
  const totals = new Map(), used = new Set(), perVoucher = new Map(), mixed = [], unknown = new Set(), noValue = new Set();
  let untaxed = 0;
  const isPl = (l) => ['Revenue', 'Expense', 'Cost of Sales'].includes(l.type);
  for (const [batch, ls] of vouchers) {
    const inRange = (l) => range.length === 2 && l.account_code >= range[0] && l.account_code <= range[1] && l.account_code.length === range[0].length;
    const vat = ls.filter((l) => l.amount && (place(l.account_code) || inRange(l)));
    // A voucher that only empties the VAT accounts has no income, cost or
    // purchase in it; one that does both can't be split.
    const trade = ls.some((l) => !vat.includes(l) && Math.abs(l.amount) >= 1 && (isPl(l) || (l.type === 'Asset' && !['Tax', 'Cash'].includes(l.cf) && !settlement.includes(l.account_code))));
    const sales = ls.filter((l) => l.type === 'Revenue' && l.subtype !== 'Financial Items');
    if (!vat.length) { untaxed += sales.reduce((x, l) => x - l.amount, 0); continue; }
    if (!trade) continue;
    if (ls.some((l) => settlement.includes(l.account_code))) { mixed.push(ls[0].reference); continue; }
    const outputs = vat.filter((l) => (place(l.account_code) || {}).sales && !place(l.account_code).code.is_reverse_charge);
    const net = r2(sales.reduce((x, l) => x - l.amount, 0));
    if (!outputs.length && vat.every((l) => place(l.account_code))) untaxed += net; // an unknown account is named instead
    for (const l of vat) {
      const p = place(l.account_code);
      if (!p) { unknown.add(l.account_code); continue; }
      const rate = Number(p.code.rate) || 0, amount = p.sales ? -l.amount : l.amount;
      const row = totals.get(l.account_code) || { ...p.code, vat_description: p.code.description, direction: p.sales ? 'sales' : 'purchases', total_net: 0, total_vat: 0, imported: true, account: l.account_code };
      row.total_vat = r2(row.total_vat + amount);
      if (p.hasNet && !p.netKnown) noValue.add(ls[0].reference);
      else if (p.hasNet && rate) {
        // The sale as booked, when it is this VAT's alone; else from the rate.
        const own = outputs.length === 1 && outputs[0] === l && Math.abs(net * rate - amount) <= 1;
        row.total_net = r2(row.total_net + (own ? net : amount / rate));
      }
      totals.set(l.account_code, row); used.add(batch);
      perVoucher.set(batch, r2((perVoucher.get(batch) || 0) - l.amount)); // + is VAT to pay
    }
  }

  const refs = (list) => [...list].slice(0, 10).map((x) => x || '?').join(', ') + ([...list].length > 10 ? ' …' : ''), warnings = [];
  if (used.size) warnings.push(tn('{n} imported voucher has no VAT code: its VAT is read from the VAT accounts. Compare with the program it came from.|{n} imported vouchers have no VAT codes: their VAT is read from the VAT accounts. Compare with the program they came from.', used.size));
  if (unknown.size) warnings.push(t('VAT in imported vouchers on these accounts is not in the return, because it isn’t clear which box they belong in: {list}', { list: refs(unknown) }));
  if (mixed.length) warnings.push(t('These imported vouchers both book and settle VAT, and are not in the return: {list}', { list: refs(mixed) }));
  if (noValue.size) warnings.push(t('The value of reverse-charge purchases in imported vouchers is not in the return; add it yourself. Vouchers: {list}', { list: refs(noValue) }));
  if (Math.abs(untaxed) >= 1) warnings.push(t('Imported sales without VAT, {amount}, are not in the return. If they belong in a box, add them yourself.', { amount: r2(untaxed).toFixed(2) }));
  // No net to report: only the VAT (rows without a box for it add nothing).
  return { rows: [...totals.values()].filter((r) => Math.abs(r.total_vat) >= 0.005 || Math.abs(r.total_net) >= 0.005), vouchers: used.size, warnings, perVoucher };
}

module.exports = { importedVat };
