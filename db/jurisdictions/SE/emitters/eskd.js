'use strict';
/**
 * Skatteverket's VAT return file (eSKDUpload 6.0). Whole numbers only, one tag
 * per line, no stray spaces; a box with nothing in it is left out, the total
 * never. The boxes and their order come from filings/vat-return.json.
 */
function emitVatFile({ orgNumber, end, boxes, payable }) {
  const d = String(orgNumber).replace(/\D/g, '');
  const tag = (name, value) => `<${name}>${value}</${name}>`;
  return ['<?xml version="1.0" encoding="ISO-8859-1"?>', '<eSKDUpload Version="6.0">',
    tag('OrgNr', `${d.slice(0, 6)}-${d.slice(6)}`), '<Moms>', tag('Period', end.slice(0, 4) + end.slice(5, 7)),
    ...boxes.map((b) => tag(b.tag, b.amount)), tag(payable.tag, payable.amount), '</Moms>', '</eSKDUpload>', ''].join('\r\n');
}
module.exports = { emitVatFile, extension: 'xml', contentType: 'application/xml; charset=ISO-8859-1', encoding: 'latin1' };
