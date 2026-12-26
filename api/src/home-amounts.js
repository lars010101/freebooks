'use strict';
/**
 * roundHomeAmounts — the ledger is kept in whole öre/cents. A line in foreign
 * currency × its rate has more decimals (200 EUR × 11.2345 × 25 % = 561.725);
 * kept as they are, such amounts add up to balances that differ from the sum
 * of the vouchers (seen in the SIE file).
 *
 * Rounds the home amounts of one voucher's lines to two decimals, in place. If
 * the voucher balanced before, the öre that rounding leaves over goes on the
 * largest line that isn't VAT or on `keep` (the payables account, which must
 * equal the bill's own rounded amount). A voucher all in home currency is left
 * as entered.
 */
const r2 = (n) => Math.round((Number(n) + Math.sign(n) * 1e-9) * 100) / 100;
const FIELDS = ['debit_home', 'credit_home', 'vat_amount_home', 'net_amount_home', 'wht_amount_home'];

function roundHomeAmounts(lines, keep = null) {
  if (!lines.some((l) => Number(l.fx_rate) && Number(l.fx_rate) !== 1)) return lines;
  const net = () => lines.reduce((t, l) => t + (Number(l.debit_home) || 0) - (Number(l.credit_home) || 0), 0);
  const balanced = Math.abs(net()) < 0.005;
  for (const l of lines) for (const f of FIELDS) if (l[f] != null) l[f] = r2(l[f]);
  const rest = r2(net());
  if (!balanced || !rest) return lines;
  const size = (l) => Math.max(Number(l.debit_home) || 0, Number(l.credit_home) || 0);
  const free = lines.filter((l) => l.account_code !== keep && !Number(l.vat_amount));
  const line = (free.length ? free : lines).reduce((a, b) => (size(b) > size(a) ? b : a));
  if (Number(line.debit_home)) line.debit_home = r2(line.debit_home - rest);
  else line.credit_home = r2(line.credit_home + rest);
  return lines;
}

module.exports = { roundHomeAmounts, r2 };
