'use strict';
/**
 * Skatteverket's file for the EU sales list (periodisk sammanställning, sent
 * with Filöverföring): text, fields divided by semicolons, whole kronor.
 *   https://www.skatteverket.se/foretag/moms/deklareramoms/periodisksammanstallningforvarorochtjanster/lamnaperiodisksammanstallningmedfiloverforing.4.7eada0316ed67d72822104.html (read 2026-12-28)
 * How letters like å are to be written isn't said there, so the contact's name
 * is written without them. Amount null: nothing of that kind was sold.
 */
// Digits, a hyphen after the area code, or + first for a number abroad.
function phone(s) {
  const d = String(s || '').replace(/[^\d+-]/g, '').replace(/(?!^)\+/g, ''), at = d.indexOf('-'), one = at < 0 ? d : d.slice(0, at + 1) + d.slice(at + 1).replace(/-/g, '');
  return /^07\d{8}$/.test(one) ? one.slice(0, 3) + '-' + one.slice(3) : one;
}
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '').replace(/;/g, ',').trim();

function contactProblem(c) {
  if (!plain(c.name)) return 'name';
  const p = phone(c.phone);
  return /^\+?\d[\d-]{4,}$/.test(p) && p.length <= 17 ? null : 'phone';
}
function emitSalesList({ orgNumber, period, contact, rows }) {
  const month = period.quarter ? `${period.end.slice(2, 4)}-${period.quarter}` : period.end.slice(2, 4) + period.end.slice(5, 7);
  const cell = (n) => (n == null ? '' : String(n));
  return ['SKV574008;', [String(orgNumber).replace(/\D/g, '') + '01', month, plain(contact.name).slice(0, 35), phone(contact.phone), plain(contact.email)].join(';'),
    ...rows.map((r) => [r.vatNumber, cell(r.goods), cell(r.triangular), cell(r.services), ''].join(';')), ''].join('\r\n');
}
module.exports = { emitSalesList, contactProblem, extension: 'txt', contentType: 'text/plain; charset=us-ascii', encoding: 'latin1' };
