'use strict';
/**
 * Example of a file writer: the VAT return as "name;amount" lines. Replace it
 * with the format your tax authority accepts. It only writes: which amounts go
 * in, and whether the return may be filed at all, is decided before this runs.
 *
 *   orgNumber  the company's tax ID        end      last day of the period
 *   boxes      [{ box, tag, amount }]      payable  { box, tag, amount }
 */
function emitVatFile({ orgNumber, end, boxes, payable }) {
  return [['CompanyNumber', orgNumber], ['PeriodEnd', end], ...boxes.map((b) => [b.tag, b.amount]), [payable.tag, payable.amount]]
    .map((r) => r.join(';')).join('\n') + '\n';
}
module.exports = { emitVatFile, extension: 'csv', contentType: 'text/csv; charset=utf-8', encoding: 'utf8' };
