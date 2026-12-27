'use strict';
/**
 * freeBooks — supplier payment details (2026-12-02).
 *
 * Normalise and check the identifiers that say where and how to pay:
 *   bankgiro  — 7–8 digits, last digit a mod-10 (Luhn) check digit. Shown NNN-NNNN / NNNN-NNNN.
 *   plusgiro  — 2–8 digits, mod-10 check digit. Shown NNNNNN-N.
 *   IBAN      — country + check digits + BBAN, mod-97 = 1. Shown in groups of four.
 *   BIC       — 8 or 11 characters (bank, country, location, [branch]).
 *   OCR       — 2–25 digits, last digit a mod-10 check digit (Bankgirot OCR
 *               reference). A reference that isn't all digits is a free-text
 *               message, not an OCR, and isn't checked.
 *
 * Each check returns { ok, value, error }: value is the normalised form to
 * store (digits only for bankgiro/plusgiro/OCR, upper-case without spaces for
 * IBAN/BIC), error a sentence for the user.
 */

const { t } = require('./i18n');

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const empty = (v) => v == null || String(v).trim() === '';

function checkBankgiro(v) {
  if (empty(v)) return { ok: true, value: null };
  const d = String(v).replace(/[\s-]/g, '');
  if (!/^\d{7,8}$/.test(d)) return { ok: false, value: null, error: `Bankgiro ${v} should be 7 or 8 digits` };
  if (!luhnOk(d)) return { ok: false, value: null, error: `Bankgiro ${v} has a wrong check digit` };
  return { ok: true, value: d };
}

function checkPlusgiro(v) {
  if (empty(v)) return { ok: true, value: null };
  const d = String(v).replace(/[\s-]/g, '');
  if (!/^\d{2,8}$/.test(d)) return { ok: false, value: null, error: `Plusgiro ${v} should be 2 to 8 digits` };
  if (!luhnOk(d)) return { ok: false, value: null, error: `Plusgiro ${v} has a wrong check digit` };
  return { ok: true, value: d };
}

function checkIban(v) {
  if (empty(v)) return { ok: true, value: null };
  const s = String(v).replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return { ok: false, value: null, error: `IBAN ${v} is not in IBAN format` };
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const n = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of n) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  if (rem !== 1) return { ok: false, value: null, error: `IBAN ${v} has wrong check digits` };
  return { ok: true, value: s };
}

function checkBic(v) {
  if (empty(v)) return { ok: true, value: null };
  const s = String(v).replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(s)) return { ok: false, value: null, error: `BIC ${v} should be 8 or 11 letters and digits` };
  return { ok: true, value: s };
}

// Singapore's company number (UEN): 12345678A, 201912345A or T09LL0001B, and
// up to three more characters when a company has several PayNow accounts.
function checkPaynow(v) {
  if (empty(v)) return { ok: true, value: null };
  const s = String(v).replace(/[\s-]/g, '').toUpperCase();
  if (!/^(\d{8}[A-Z]|\d{9}[A-Z]|[RST]\d{2}[A-Z]{2}\d{4}[A-Z])[A-Z0-9]{0,3}$/.test(s)) return { ok: false, value: null, error: t('PayNow needs your company’s UEN, for example 201912345A: {value} is not one', { value: String(v) }) };
  return { ok: true, value: s };
}

// OCR or free-text payment message. Digits-only (spaces/dashes ignored) is
// treated as an OCR and checked; anything else is kept as a message.
function checkPaymentReference(v) {
  if (empty(v)) return { ok: true, value: null, kind: null };
  const raw = String(v).trim();
  const d = raw.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(d)) return { ok: true, value: raw, kind: 'message' };
  if (d.length < 2 || d.length > 25) return { ok: false, value: raw, kind: 'ocr', error: t('OCR {ref} should be 2 to 25 digits', { ref: raw }) };
  if (!luhnOk(d)) return { ok: false, value: d, kind: 'ocr', error: t('OCR {ref} has a wrong check digit — check it against the invoice', { ref: raw }) };
  return { ok: true, value: d, kind: 'ocr' };
}

function fmtBankgiro(d) { return d ? d.slice(0, d.length - 4) + '-' + d.slice(-4) : ''; }
function fmtPlusgiro(d) { return d ? d.slice(0, -1) + '-' + d.slice(-1) : ''; }
function fmtIban(s) { return s ? s.replace(/(.{4})/g, '$1 ').trim() : ''; }

// "Pay to" as printed on an invoice vs the vendor's stored details. Returns
// a warning sentence when the invoice names a destination the vendor doesn't
// have on file (the usual invoice-fraud pattern), else null. Only compares
// kinds the vendor has: a vendor with no stored bankgiro can't contradict one.
function payToMismatch(payTo, vendor, vendorName) {
  if (!payTo || !vendor) return null;
  const pairs = [
    ['bankgiro', checkBankgiro(payTo.bankgiro).value, vendor.bankgiro, fmtBankgiro],
    ['plusgiro', checkPlusgiro(payTo.plusgiro).value, vendor.plusgiro, fmtPlusgiro],
    ['IBAN', checkIban(payTo.iban).value, vendor.iban, fmtIban],
  ];
  for (const [label, onInvoice, stored, fmt] of pairs) {
    if (onInvoice && stored && onInvoice !== stored) {
      return t('The invoice asks for payment to {kind} {asked}, but {vendor}’s stored {kind} is {stored}. Confirm with the supplier before paying.', { kind: label, asked: fmt(onInvoice), vendor: vendorName || t('this vendor'), stored: fmt(stored) });
    }
  }
  return null;
}

module.exports = {
  luhnOk, checkBankgiro, checkPlusgiro, checkIban, checkBic, checkPaymentReference,
  checkPaynow, fmtBankgiro, fmtPlusgiro, fmtIban, payToMismatch,
};
