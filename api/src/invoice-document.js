'use strict';
/**
 * freeBooks — the printed invoice (receivables-spec §4.5, stage 3 of #1): one
 * A4 layout for every country; what differs (title, texts the law asks for,
 * VAT in the company's own currency, QR code) comes from the pack.
 *
 * The result is a piece of HTML that needs nothing else: its own styles, the
 * logo and the QR code are inside. It is kept as it was when the invoice was
 * issued (invoice_documents) and shown by pages/invoice-print.js, which prints
 * it with the browser.
 */
const { t, tn } = require('./i18n');
const { E } = require('./html');
const { r2 } = require('./home-amounts');
const { readPackJson, packManifest, numberLocaleFor, taxLabelFor } = require('./jurisdiction-packs');
const { qrText, qrSvg } = require('./payment-qr');
const pay = require('./paydetails');

/** The country's own language to a customer at home, English to one abroad. */
const isAbroad = (b) => !!b.customerCountry && b.customerCountry !== b.co.jurisdiction;
const languageOf = (b) => (isAbroad(b) ? 'en' : b.co.rules.language || 'en');
/** A pack's text: one string, or one per language. A legal text sent abroad
 *  keeps the law's own words beside the English ones. */
function packText(x, lang, home) {
  if (!x || typeof x === 'string') return x || '';
  const own = x[home], here = x[lang] || x.en || own || '';
  return own && own !== here ? `${here} / ${own}` : here;
}

// OCR is a field of its own for bankgiro and plusgiro; to an IBAN the same number is a plain reference.
const isCredit = (b) => b.head.doc_type === 'credit_note';
const isOcr = (b) => !isCredit(b) && b.co.rules.paymentReference === 'ocr' && !isAbroad(b) && !!(b.co.methods.bankgiro || b.co.methods.plusgiro);
// Only bank apps at home read the country's QR code.
const qrFor = (b, reference) => (!isCredit(b) && b.co.paymentQr && !isAbroad(b) ? qrText(b.co.rules.paymentQr, { name: b.co.name, taxId: b.co.taxId, town: b.co.town, methods: b.co.methods,
  currency: b.head.currency, amount: b.head.amount, date: b.head.date, dueDate: b.head.due_date, reference }) : null);

const CSS = `
.inv, .inv * { box-sizing:border-box; }
.inv { color:#111; background:#fff; font:10pt/1.45 -apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif; width:210mm; }
.inv table { border-collapse:collapse; width:100%; }
.inv td, .inv th { padding:0; text-align:left; vertical-align:top; font-weight:normal; }
.inv .edge { height:13mm; }
.inv .edge.id { vertical-align:middle; text-align:right; font-size:8pt; color:#777; padding-right:16mm; }
.inv .page { padding:0 16mm; }
.inv .fill { min-height:266mm; display:flex; flex-direction:column; }
.inv .top { display:flex; justify-content:space-between; align-items:flex-start; gap:10mm; min-height:20mm; }
.inv .logo { max-width:70mm; max-height:22mm; display:block; }
.inv .name { font-size:15pt; font-weight:600; }
.inv h1 { font-size:20pt; font-weight:600; margin:0; line-height:1.1; text-align:right; }
.inv .band { border:1.5pt solid #b00020; color:#b00020; font-weight:600; text-align:center; padding:1.5mm; margin-bottom:5mm; }
.inv .about { display:flex; justify-content:space-between; gap:12mm; margin:9mm 0 9mm; }
.inv .about > div { flex:1 1 0; min-width:0; }
.inv .to { white-space:pre-line; overflow-wrap:anywhere; }
.inv .facts th { color:#555; padding-right:5mm; white-space:nowrap; width:1%; }
.inv .facts td { overflow-wrap:anywhere; }
.inv .lines th { color:#555; font-size:8.5pt; border-bottom:0.75pt solid #111; padding:1.2mm 0; }
.inv .lines td { border-bottom:0.5pt solid #ddd; padding:1.6mm 0; }
.inv .lines tr { break-inside:avoid; }
.inv .lines th + th, .inv .lines td + td { padding-left:4mm; }
.inv .n { text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }
.inv .lines .n { width:1%; }
.inv .text { white-space:pre-line; overflow-wrap:anywhere; }
.inv .end { break-inside:avoid; }
.inv .sums { width:auto; min-width:86mm; margin:4mm 0 0 auto; }
.inv .sums td { padding:0.8mm 0; }
.inv .sums td + td { padding-left:8mm; }
.inv .sums .pay td { font-size:12.5pt; font-weight:600; border-top:0.75pt solid #111; padding-top:1.8mm; }
.inv .sums .home td { color:#333; font-size:9pt; }
.inv .sums .first td { padding-top:3mm; }
.inv .legal { margin-top:5mm; }
.inv .legal p { margin:0 0 1mm; }
.inv .paybox { display:flex; justify-content:space-between; align-items:center; gap:8mm; border:0.75pt solid #999; padding:4mm 5mm; margin-top:7mm; break-inside:avoid; }
.inv .paybox table { width:auto; }
.inv .paybox td { font-weight:600; font-variant-numeric:tabular-nums; }
.inv .qr { width:34mm; flex:none; text-align:center; font-size:7.5pt; color:#555; }
.inv .qr svg { width:34mm; height:34mm; display:block; }
.inv .late { margin-top:3mm; font-size:9pt; white-space:pre-line; }
.inv .foot { margin-top:auto; padding-top:8mm; break-inside:avoid; }
.inv .foot > div { border-top:0.5pt solid #999; padding-top:2.5mm; display:flex; flex-wrap:wrap; gap:1mm 9mm; font-size:8.5pt; color:#333; }
.inv .foot b { display:block; font-weight:600; color:#555; font-size:7.5pt; }
.inv .foot p { margin:2.5mm 0 0; font-size:8.5pt; white-space:pre-line; color:#333; }
`;

/**
 * b: what invoices.js build() worked out. number and reference: given or, in a
 * preview, the ones it would get. rows: its voucher lines, for the amounts in
 * the company's currency.
 */
function renderInvoice(b, { number, reference, rows, logo, preview }) {
  // A credit note shows its quantities and amounts with a minus: what is taken back.
  const credit = isCredit(b), s = credit ? -1 : 1, neg = (o, keys) => ({ ...o, ...Object.fromEntries(keys.map((k) => [k, s * o[k] || 0])) });
  const co = b.co, head = neg(b.head, ['net_amount', 'vat_amount', 'amount']), lines = b.lines.map((l) => neg(l, ['quantity', 'amount'])), vat = b.vat.map((v) => neg(v, ['net', 'amount'])), { rules } = co, home = rules.language || 'en', lang = languageOf(b), T = (k, p) => E(t(k, p, lang));
  const locale = lang === home ? numberLocaleFor(co.jurisdiction) : 'en-GB';
  const num = (n, min = 2, max = 2) => E(new Intl.NumberFormat(locale, { minimumFractionDigits: min, maximumFractionDigits: max }).format(Number(n)));
  const money = (n) => num(n), pct = (r) => num(r2(r * 100), 0, 2);
  const date = (d) => (d ? E(lang === 'sv' ? d : new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })) : '');
  const taxKey = taxLabelFor(co.jurisdiction), tax = t(taxKey, undefined, lang), ofTax = t(taxKey + ' #in a sentence', undefined, lang);
  const packCodes = new Map((readPackJson(co.jurisdiction, 'vat_codes.json') || []).map((c) => [c.vat_code, c]));
  const rates = new Map(vat.map((v) => [v.vat_code, v.rate]));
  const fact = (label, value) => (value ? `<tr><th>${label}</th><td>${value}</td></tr>` : '');

  // ── VAT: one row per rate, and per reason for charging none ──
  const sums = new Map(), texts = new Set();
  for (const v of vat) {
    const p = packCodes.get(v.vat_code) || {}, why = v.rate ? '' : packText(p.invoice_text, lang, home) || p.description || v.description || '';
    const k = v.rate + why, s = sums.get(k) || { rate: v.rate, net: 0, amount: 0, why };
    s.net = r2(s.net + v.net); s.amount = r2(s.amount + v.amount); sums.set(k, s);
  }
  // Beside its amount when there are several, otherwise in a line of its own.
  const several = sums.size > 1;
  if (!several) for (const s of sums.values()) if (s.why) texts.add(s.why);
  if (!co.vatRegistered && rules.notVatRegisteredText) texts.add(packText(rules.notVatRegisteredText, lang, home));
  const vatRows = [...sums.values()].map((s) => `<tr><td>${T('{tax} {rate} % on {net}', { tax, rate: pct(s.rate), net: money(s.net) })}${s.why && several ? `<br><small>${E(s.why)}</small>` : ''}</td><td class="n">${money(s.amount)}</td></tr>`).join('');

  // ── The company's own currency, where the invoice is in another ──
  let homeRows = '';
  if (co.vatRegistered && head.currency !== co.currency && head.vat_amount) {
    const booked = (f) => r2(rows.filter(f).reduce((s, r) => s + r.credit_home - r.debit_home, 0));
    const v = booked((r) => r.vat_amount), all = -booked((r) => r.account_code === head.ar_account), row = (label, n, cls) => `<tr class="home${cls || ''}"><td>${label}</td><td class="n">${money(n)}</td></tr>`;
    const ccy = { currency: co.currency };
    homeRows = (rules.homeCurrency === 'vat' ? row(T('{tax} in {currency}', { tax, ...ccy }), v, ' first')
      : row(T('Total excl. {tax} in {currency}', { tax: ofTax, ...ccy }), r2(all - v), ' first') + row(T('{tax} in {currency}', { tax, ...ccy }), v) + row(T('Total incl. {tax} in {currency}', { tax: ofTax, ...ccy }), all))
      + `<tr class="home"><td>${T('Exchange rate')}</td><td class="n">1 ${E(head.currency)} = ${num(head.fx_rate, 2, 6)} ${E(co.currency)}</td></tr>`;
  }

  // ── Lines ──
  const disc = lines.some((l) => l.discount_pct), unit = lines.some((l) => l.unit), cols = 4 + disc + unit + (co.vatRegistered ? 1 : 0);
  const lineRows = lines.map((l) => (!l.amount && !l.unit_price ? `<tr><td class="text" colspan="${cols}">${E(l.description || '')}</td></tr>`
    : `<tr><td class="text">${E(l.description || '')}</td><td class="n">${num(l.quantity, 0, 4)}</td>${unit ? `<td>${E(l.unit || '')}</td>` : ''}<td class="n">${num(l.unit_price, 2, 4)}</td>${disc ? `<td class="n">${l.discount_pct ? num(l.discount_pct, 0, 2) + ' %' : ''}</td>` : ''}${co.vatRegistered ? `<td class="n">${rates.has(l.vat_code) ? pct(rates.get(l.vat_code)) + ' %' : ''}</td>` : ''}<td class="n">${money(l.amount)}</td></tr>`)).join('');

  // ── How to pay ──
  const m = co.methods, ways = [
    fact(T('Bankgiro'), m.bankgiro && E(pay.fmtBankgiro(m.bankgiro))), fact(T('Plusgiro'), m.plusgiro && E(pay.fmtPlusgiro(m.plusgiro))),
    fact(T('PayNow (UEN)'), m.paynow && E(m.paynow)), fact(T('Bank account number'), E(m.bank_account || '')), fact(T('IBAN'), m.iban && E(pay.fmtIban(m.iban))), fact(T('BIC'), E(m.bic || ''))].join('');
  const qr = qrFor(b, reference);
  const days = Math.round((Date.parse(head.due_date) - Date.parse(head.date)) / 86400000);

  // ── The customer's number only where the law asks for it ──
  const theirs = head.partner_tax_id && (rules.requires.includes('customer_tax_id') || vat.some((v) => (packCodes.get(v.vat_code) || {}).customer_vat_number));
  const title = credit ? t('Credit note #document', undefined, lang) : rules.title && head.vat_amount ? packText(rules.title, lang, lang) : t('Invoice #document', undefined, lang);
  const statements = rules.statements.filter((x) => co.statements.includes(x.key)).map((x) => packText(x.text, lang, lang));
  const item = (label, value) => (value ? `<span><b>${label}</b>${value}</span>` : '');
  const idLabel = String(packManifest(co.jurisdiction).tax_id_label || 'Tax ID').replace(/ \(.*\)$/, '');

  return `<style>${CSS}</style><div class="inv" lang="${lang}"><table><thead><tr><td class="edge id">${lines.length > 12 ? `${E(co.name)} · ${E(title)} ${E(number)}` : ''}</td></tr></thead><tfoot><tr><td class="edge"></td></tr></tfoot><tbody><tr><td class="page"><div class="fill">
${preview ? `<div class="band">${credit ? T('Preview: this credit note is not issued') : T('Preview: this invoice is not issued')}</div>` : ''}
<div class="top"><div>${logo ? `<img class="logo" src="${E(logo)}" alt="${E(co.name)}">` : `<div class="name">${E(co.name)}</div>`}</div><h1>${E(title)}</h1></div>
<div class="about"><div><table class="facts">
${fact(credit ? T('Credit note number') : T('Invoice number'), E(number))}${fact(credit ? T('Credit note date') : T('Invoice date'), date(head.date))}${credit ? fact(T('Credits invoice'), `${E(b.credits.number)} (${date(b.credits.date)})`) : ''}${fact(T('Delivery date'), date(head.delivery_date))}${fact(T('Due date'), date(head.due_date))}
${head.due_date && days > 0 ? fact(T('Payment terms'), E(tn('{n} day|{n} days', days, {}, lang))) : ''}
${fact(T('Your reference'), E(head.your_reference || ''))}${fact(T('Our reference'), E(head.our_reference || ''))}${theirs ? fact(T('Your VAT number'), E(head.partner_tax_id)) : ''}
</table></div><div class="to"><b>${E(head.partner_name)}</b>\n${E(head.partner_address || '')}</div></div>
<table class="lines"><thead><tr><th>${T('Description')}</th><th class="n">${T('Quantity')}</th>${unit ? `<th>${T('Unit')}</th>` : ''}<th class="n">${T('Unit price')}</th>${disc ? `<th class="n">${T('Discount')}</th>` : ''}${co.vatRegistered ? `<th class="n">${E(tax)}</th>` : ''}<th class="n">${T('Amount')}</th></tr></thead><tbody>${lineRows}</tbody></table>
<div class="end"><table class="sums">${co.vatRegistered ? `<tr><td>${T('Total excl. {tax}', { tax: ofTax })}</td><td class="n">${money(head.net_amount)}</td></tr>${vatRows}` : ''}
<tr class="pay"><td>${credit ? T('Credited') : T('To pay')}</td><td class="n">${E(head.currency)} ${money(head.amount)}</td></tr>${homeRows}</table>
${texts.size ? `<div class="legal">${[...texts].map((x) => `<p>${E(x)}</p>`).join('')}</div>` : ''}
${credit ? `<div class="legal"><p>${T('The amount is taken off invoice {number}. What has already been paid stays to your credit.', { number: b.credits.number })}</p></div></div>` : `<div class="paybox"><div><table class="facts">${ways}${fact(isOcr(b) ? T('OCR number') : T('Payment reference'), E(reference))}${fact(T('Due date'), date(head.due_date))}${fact(T('To pay'), `${E(head.currency)} ${money(head.amount)}`)}</table>${co.interestText ? `<div class="late">${E(co.interestText)}</div>` : ''}</div>${qr ? `<div class="qr">${qrSvg(qr)}${T('Scan to pay with your bank’s app')}</div>` : ''}</div></div>`}
<div class="foot"><div>${item(E(co.name), E(co.address).replace(/\n/g, '<br>'))}${item(E(t(idLabel, undefined, lang)), E(co.taxId))}${co.vatRegistered ? item(E(t(rules.vatNumber.label, undefined, lang)), E(co.vatNumber)) : ''}${rules.registeredOffice ? item(T('Registered office'), E(co.registeredOffice)) : ''}${statements.map((x) => `<span>${E(x)}</span>`).join('')}</div>${co.footer ? `<p>${E(co.footer)}</p>` : ''}</div>
</div></td></tr></tbody></table></div>`;
}

module.exports = { renderInvoice, qrFor, isAbroad, isOcr };
