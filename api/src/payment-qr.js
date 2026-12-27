'use strict';
/**
 * freeBooks — payment QR codes on customer invoices (#1). Which one a country
 * uses is in its pack (`invoicing.paymentQr`).
 *
 *   usingqr — Sweden: "UsingQR Format specification", revision 2 (JSON with
 *             the amount, due date, reference and bankgiro/plusgiro/IBAN).
 *   paynow  — Singapore: an EMVCo merchant code with PayNow's own part in
 *             field 26 (proxy type 2 = UEN), amount fixed.
 *
 * Each returns the text of the code, or null when it can't be made: another
 * currency, or the payment details are missing.
 */
const pay = require('./paydetails');

const ymd = (d) => String(d).replace(/-/g, '');
/** The format asks for UTF-8 with a marker many encoders lack: written in plain ASCII it is the same JSON either way. */
const asciiJson = (o) => JSON.stringify(o).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

function usingqr(d) {
  if (d.currency !== 'SEK' || !d.taxId || !d.dueDate) return null;
  const m = d.methods;
  const to = m.bankgiro ? { pt: 'BG', acc: pay.fmtBankgiro(m.bankgiro) } : m.plusgiro ? { pt: 'PG', acc: pay.fmtPlusgiro(m.plusgiro) }
    : m.iban && m.bic ? { cc: 'SE', pt: 'IBAN', acc: m.iban, bc: m.bic, adr: d.town } : null;
  return to && asciiJson({ uqr: 1, tp: 1, nme: d.name, cid: d.taxId, iref: d.reference, idt: ymd(d.date), ddt: ymd(d.dueDate), due: d.amount, ...to });
}

/** CRC-16/CCITT: polynomial 1021, start FFFF. */
function crc16(s) {
  let crc = 0xffff;
  for (const b of Buffer.from(s, 'latin1')) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
const ascii = (s, max) => String(s).normalize('NFD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, max);

function paynow(d) {
  if (d.currency !== 'SGD' || !d.methods.paynow) return null;
  const f = (id, v) => id + String(v.length).padStart(2, '0') + v;
  const text = f('00', '01') + f('01', '12') + f('26', f('00', 'SG.PAYNOW') + f('01', '2') + f('02', d.methods.paynow) + f('03', '0')) + f('52', '0000') + f('53', '702') + f('54', d.amount.toFixed(2))
    + f('58', 'SG') + f('59', ascii(d.name, 25) || 'NA') + f('60', 'Singapore') + f('62', f('01', ascii(d.reference, 25))) + '6304';
  return text + crc16(text);
}

const KINDS = { usingqr, paynow };
const qrText = (kind, d) => (KINDS[kind] ? KINDS[kind](d) : null);

function qrSvg(text) {
  const q = require('qrcode-generator')(0, 'M');
  q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
}

module.exports = { KINDS: Object.keys(KINDS), qrText, qrSvg, crc16 };
