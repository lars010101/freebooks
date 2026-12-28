'use strict';
/**
 * freeBooks — a customer invoice (/:company/invoice/new and /invoice/:id),
 * laid out like the bill form (bill-edit.js, styles in doc-shared.js).
 *
 * `w` / Issue shows what will happen first (number, VAT, voucher, warnings);
 * the invoice is issued when that is confirmed. `W` saves a draft. An issued
 * invoice is locked: only the due date, the references and your own note change.
 * A credit note is the same page (?credits=<invoice>, or doc_type credit_note):
 * its lines start as the invoice's, and customer and currency are given.
 * The server works out all amounts; the ones shown here are the same sums.
 */
const { J } = require('../html');
const { t, current: currentLang } = require('../i18n');
const { taxLabelFor } = require('../jurisdiction-packs');
const { reqStar, commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');
const { DOC_FORM_CSS, PARTNER_LINK_JS } = require('./doc-shared');
const { CUSTOMER_CREDIT_JS } = require('./customer-credit');
const { invoicingOn, companyInvoiceDetails } = require('../invoicing');

async function handleInvoicePage(req, res) {
  const { company, id } = req.params;
  if (!invoicingOn(company)) return res.redirect(302, '/' + encodeURIComponent(company) + '/receivables');
  const flags = await getRelevanceFlags(company), co = await companyInvoiceDetails(company);
  const vatOn = co.vatRegistered, fxOn = flags.fxTracking !== 'off';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Invoice')} — freeBooks</title>
${commonStyle()}
<style>
${DOC_FORM_CSS}
  .be-gh-number { width:120px; }
  .be-gh-number output, .be-gh-ocr output { display:block; padding:4px 6px; border:1px solid transparent; font-size:0.8125rem; line-height:normal; color:var(--text); font-variant-numeric:tabular-nums; }
  #iv-customer .iv-address { display:block; white-space:pre-line; line-height:1.4; }
  #iv-customer { font-size:0.8125rem; color:var(--text); padding-left:7px; margin:-4px 0 12px; min-height:1.2em; }
  .bl-header .bl-qty, .bl-header .bl-price, .bl-header .bl-disc { justify-content:flex-end; padding-left:6px; padding-right:13px; }
  .bl-cell input.bl-qty, .bl-cell input.bl-price, .bl-cell input.bl-disc { text-align:right; font-variant-numeric:tabular-nums; }
  .iv-preview { width:100%; border-collapse:collapse; font-size:0.8125rem; margin-top:10px; }
  .iv-preview td, .iv-preview th { padding:3px 6px; border-bottom:1px solid var(--border); text-align:left; }
  .iv-preview .amt { text-align:right; }
  .iv-preview tr.total td { font-weight:600; }
  #iv-settled { max-width:760px; margin-top:12px; }
  #iv-settled .iv-undo { opacity:.6; } #iv-settled tr:hover .iv-undo, #iv-settled .iv-undo:focus { opacity:1; }
</style>
</head>
<body>${navBar(company, 'receivables')}
<div class="page page-wide">
  <div class="header">
    <div style="display:flex;align-items:baseline;gap:10px">
      <h1 id="iv-title">${id ? t('Invoice') : t('New Invoice')}</h1>
      <span id="iv-dirty" role="status" hidden style="color:var(--warning);font-size:0.8125rem;font-weight:600">● ${t('Unsaved changes')}</span>
      <span id="iv-voucher" style="font-size:0.75rem"></span>
    </div>
    <button id="iv-delete" class="btn-sm danger" type="button" style="display:none">${t('Delete draft')}</button>
  </div>
  <div class="be-grid-header">
    <div class="be-gh-row">
      <label class="be-gh-partner"><span class="be-gh-cap">${t('Customer')} ${reqStar()}</span><input id="iv-partner" aria-required="true" data-hint="partner" autocomplete="off"></label>
      <label class="be-gh-date"><span class="be-gh-cap">${t('Date')} ${reqStar()}</span><input id="iv-date" aria-required="true" type="date"></label>
      <label class="be-gh-due" id="iv-due-field"><span class="be-gh-cap">${t('Due')} ${reqStar()}</span><input id="iv-due" aria-required="true" type="date"></label>
      <label class="be-gh-number"><span class="be-gh-cap">${t('Number')}</span><output id="iv-number" title="${t('Given when the invoice is issued')}">—</output></label>
      <label class="be-gh-amount"><span class="be-gh-cap be-gh-cap-right">${t('Amount')}</span><output id="iv-amount" title="${t('The sum of the lines and VAT')}">0.00</output></label>
      ${fxOn ? `<label class="be-gh-ccy"><span class="be-gh-cap">${t('CCY')}</span><input id="iv-ccy" data-hint="currency" maxlength="3" autocomplete="off" style="text-transform:uppercase"></label>` : `<input id="iv-ccy" type="hidden">`}
      <div class="be-gh-status"><label style="margin-bottom:0">${t('Status')}</label><span id="iv-status"></span></div>
    </div>
    <div id="iv-customer"></div>
    <div class="be-gh-row">
      <label class="be-gh-date" title="${t('Only when the goods or services were delivered on another day than the invoice date')}"><span class="be-gh-cap">${t('Delivered')}</span><input id="iv-delivery" type="date"></label>
      <label class="be-gh-ref"><span class="be-gh-cap">${t('Customer’s reference')}</span><input id="iv-yourref" autocomplete="off" title="${t('The customer’s contact or order number: “Your reference” on the invoice')}"></label>
      <label class="be-gh-ref"><span class="be-gh-cap">${t('Our reference')}</span><input id="iv-ourref" autocomplete="off"></label>
      <label class="be-gh-memo"><span class="be-gh-cap">${t('Memo')}</span><input id="iv-memo" autocomplete="off" title="${t('Your own note: not on the invoice')}"></label>
      <label class="be-gh-ocr" id="iv-ocr-field" style="display:none"><span class="be-gh-cap" id="iv-ocr-label">${t('Payment ref')}</span><output id="iv-ocr"></output></label>
    </div>
  </div>
  <div class="be-lines-wrap" id="iv-lines-wrap">
    <div class="bl-header" id="iv-lines-header"></div>
    <div id="be-lines-body"></div>
  </div>
  <div style="margin-top:6px"><button class="btn-sm" id="iv-add" type="button">+ ${t('Add Line')}</button></div>
  <div id="iv-paid-cards" class="be-amount-cards" style="display:none">
    <div><span id="iv-paid-label">${t('Amount Paid')}</span> <b id="iv-paid">0.00</b></div>
    <div><span id="iv-open-label">${t('Amount Due')}</span> <b id="iv-open">0.00</b></div>
  </div>
  <div id="iv-settled"></div>
  <div style="margin-top:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <button class="btn-primary" id="iv-issue" type="button">${t('Issue…')}</button>
    <button class="btn-sm" id="iv-save" type="button">${t('Save draft')}</button>
    <button class="btn-primary" id="iv-pay" type="button" style="display:none">${t('Record payment')}</button>
    <button class="btn-sm" id="iv-refund" type="button" style="display:none">${t('Record refund')}</button>
    <button class="btn-sm" id="iv-writeoff" type="button" style="display:none">${t('Write off')}</button>
    <button class="btn-sm" id="iv-recover" type="button" style="display:none">${t('The customer paid after all')}</button>
    <button class="btn-sm" id="iv-credit" type="button" style="display:none">${t('Credit…')}</button>
    <button class="btn-sm" id="iv-print" type="button">${t('Preview')}</button>
    <button class="btn-sm" id="iv-back" type="button">${t('Back')}</button>
    <span class="be-msg" id="iv-msg" role="status"></span>
  </div>
</div>
<script>
(function () {
'use strict';
window.__fbFlags = ${flagsBootstrapJson(flags)};
const COMPANY = ${J(company)}, EDIT_ID = ${J(id || null)}, WANT_ISSUE = ${req.query.issue === '1' ? 'true' : 'false'}, CREDITS = ${J(!id && req.query.credits ? String(req.query.credits) : null)};
const VAT_ON = ${vatOn ? 'true' : 'false'}, FX_ON = ${fxOn ? 'true' : 'false'}, CENTERS_ON = ${flags.centersEnabled ? 'true' : 'false'};
const BASE_CCY = ${J(co.currency)}, TERMS = ${J(co.terms)}, DEFAULT_VAT = ${J(co.rules.defaultVatCode || '')};
${CUSTOMER_CREDIT_JS}
${PARTNER_LINK_JS}const $ = id => document.getElementById(id), esc = FB.util.esc, attr = FB.util.escAttr;
const S = { id: EDIT_ID, status: 'draft', locked: false, partnerId: null, partners: [], accounts: [], vatCodes: [], centers: [], currencies: [], busy: false, snapshot: null, inv: null, credits: null }; // credits: the invoice this credit note credits
const here = () => !!$('iv-lines-wrap');
const r2 = n => Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7) / 100;

function msg(text, cls) { const el = $('iv-msg'); if (!el) return; el.textContent = text || ''; el.className = 'be-msg' + (cls ? ' ' + cls : ''); }
function api(action, payload) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ action, companyId: COMPANY }, payload || {})) })
    .then(r => r.json()).then(res => { if (res && res.ok === false) throw new Error(res.error); return res.data !== undefined ? res.data : res; });
}

// ── Columns ─────────────────────────────────────────────────────────────────
// The amount is worked out from quantity, price and discount, and stands where
// it is booked: sales in Credit, a deduction (negative) in Debit.
const COLUMNS = [
  { id: 'desc', label: fbT('Line Item Description'), w: 'minmax(180px,2.4fr)', tier: 1, req: true },
  { id: 'qty', label: fbT('Qty'), w: 'minmax(64px,.5fr)', tier: 1 },
  { id: 'unit', label: fbT('Unit'), w: 'minmax(60px,.5fr)', tier: 1 },
  { id: 'price', label: fbT('Price'), w: 'minmax(92px,.8fr)', tier: 1, req: true },
  { id: 'disc', label: fbT('Disc. %'), w: 'minmax(72px,.5fr)', tier: 1 },
  { id: 'debit', label: fbT('Debit'), w: 'minmax(84px,.7fr)', tier: 1 },
  { id: 'credit', label: fbT('Credit'), w: 'minmax(92px,.8fr)', tier: 1 },
  { id: 'vat', label: fbT('{tax} code', { tax: ${J(t(taxLabelFor(flags.jurisdiction)))} }), w: 'minmax(90px,.7fr)', tier: 2, req: true, off: !VAT_ON },
  { id: 'acct', label: fbT('Account'), w: 'minmax(100px,.8fr)', tier: 2, req: true },
  { id: 'cc', label: fbT('Cost center'), w: 'minmax(110px,.8fr)', tier: 2, off: !CENTERS_ON },
  { id: 'del', label: '', w: '32px', tier: 2 },
].filter(c => !c.off);
$('iv-lines-wrap').style.setProperty('--bl-cols', COLUMNS.map(c => c.w).join(' '));
const header = locked => { $('iv-lines-header').innerHTML = COLUMNS.map(c => '<div class="bl-cell' + (c.id === 'del' ? '' : ' bl-' + c.id) + '">' + esc(c.label) + (c.req && !locked ? '&nbsp;' + FB.util.reqStar() : '') + '</div>').join(''); };
header();

function cell(c, d) {
  const text = (v, more) => '<input class="bl-' + c.id + '" value="' + attr(v == null ? '' : v) + '" autocomplete="off"' + (more || '') + '>';
  const num = (v, more) => text(v == null || v === '' ? '' : String(Number(v)), ' type="number" step="0.01"' + (more || ''));
  const inner = {
    desc: () => text(d.description), qty: () => num(d.quantity, ' data-plain placeholder="1"'), unit: () => text(d.unit, ' maxlength="20"'), price: () => num(d.unit_price),
    disc: () => num(Number(d.discount_pct) ? d.discount_pct : '', ' data-plain min="0" max="100"'), debit: () => text('', ' disabled tabindex="-1"'), credit: () => text('', ' disabled tabindex="-1"'),
    vat: () => text(d.vat_code, ' data-hint="vat" data-hint-dir="sales" placeholder="—"'), acct: () => text(d.revenue_account, ' data-hint="account"'), cc: () => text(d.cost_center, ' data-hint="center"'),
    del: () => '<button class="be-line-x" type="button" title="' + attr(fbT('Delete line')) + '" aria-label="' + attr(fbT('Delete line')) + '">×</button>',
  }[c.id]();
  return '<div class="bl-cell">' + inner + '</div>';
}
const groups = f => '<div class="bl-group">' + COLUMNS.filter(c => c.tier === 1).map(f).join('') + '</div><div class="bl-group">' + COLUMNS.filter(c => c.tier === 2).map(f).join('') + '</div>';
const rows = () => Array.from(document.querySelectorAll('#be-lines-body .bl-row:not(.bl-auto)'));
const val = (row, c) => { const i = row.querySelector('.bl-' + c); return i ? i.value.trim() : ''; };
const amountOf = row => r2((val(row, 'qty') === '' ? 1 : Number(val(row, 'qty'))) * Number(val(row, 'price')) * (1 - Number(val(row, 'disc')) / 100)) || 0;
const used = row => !!(val(row, 'desc') || Number(val(row, 'price')));

function addLine(d) {
  const body = $('be-lines-body'), row = document.createElement('div');
  row.className = 'bl-row';
  // A profit center has no field here: kept while the cost center is as it was.
  row.dataset.pc = d.profit_center || ''; row.dataset.pcFor = d.cost_center || '';
  row.innerHTML = groups(c => cell(c, d));
  body.insertBefore(row, body.querySelector('.bl-auto'));
  const has = (q, xs) => xs.some(x => String(x || '').toLowerCase().includes((q || '').toLowerCase()));
  const pick = (sel, width, source) => { const i = row.querySelector(sel); if (i) FB.dropdown.attach(i, { minWidth: width, source, onPick: (it, inp) => { inp.value = it.value !== undefined ? it.value : it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); } }); };
  pick('.bl-acct', 280, q => S.accounts.filter(a => a.is_active !== false && has(q, [a.account_code, a.account_name])).sort((a, b) => (b.account_type === 'Revenue') - (a.account_type === 'Revenue')).map(a => ({ primary: a.account_code, secondary: a.account_name })));
  pick('.bl-vat', 260, q => S.vatCodes.filter(v => has(q, [v.vat_code, v.description])).map(v => ({ primary: v.vat_code, secondary: v.description || '' })));
  pick('.bl-cc', 180, q => S.centers.filter(c => c.center_type === 'Cost' && c.is_active !== false && has(q, [c.center_id, c.name])).map(c => ({ primary: c.center_id, secondary: c.name })));
  row.querySelector('.be-line-x').onclick = () => { if (!S.locked) { row.remove(); if (!rows().length) addEmptyLine(); totals(); } };
  row.addEventListener('input', totals);
  return row;
}
function addEmptyLine() { const row = addLine({}); fillDefaults(); totals(); return row; }

// ── What follows from the customer ──────────────────────────────────────────
const customer = () => S.partners.find(p => p.partner_id === S.partnerId);
const code = c => (S.vatCodes.some(v => v.vat_code === c) ? c : '');
const account = c => (S.accounts.some(a => a.account_code === c && a.is_active !== false) ? c : '');
// Fills what is empty or was filled in by itself; what the user typed stays.
function auto(i, v) { if (i && !i.disabled && (!i.value.trim() || i.value === i.dataset.auto)) { i.value = v; i.dataset.auto = v; } }
// A credit note's new line takes account and VAT code from the line above.
function fillCredit() {
  if (S.locked) return;
  const all = rows(), first = all[0];
  all.slice(1).forEach(row => ['vat', 'acct'].forEach(c => { const i = row.querySelector('.bl-' + c); if (i && first) auto(i, val(first, c)); }));
}
function fillDefaults() {
  if (S.locked || S.credits) return fillCredit();
  const p = customer() || {}, sales = S.accounts.find(a => a.default_role === 'Sales' && a.is_active !== false) || {};
  rows().forEach(row => {
    auto(row.querySelector('.bl-vat'), code(p.default_sales_vat_code) || code(DEFAULT_VAT));
    auto(row.querySelector('.bl-acct'), account(p.default_revenue_account) || sales.account_code || '');
  });
  if (FX_ON) auto($('iv-ccy'), p.default_currency || BASE_CCY); else $('iv-ccy').value = BASE_CCY;
  const date = $('iv-date').value, terms = p.payment_terms_days == null ? TERMS : Number(p.payment_terms_days);
  if (date) { const d = new Date(date); if (!isNaN(d)) { d.setUTCDate(d.getUTCDate() + terms); auto($('iv-due'), d.toISOString().slice(0, 10)); } }
}
// The address that goes on the invoice, line by line, or that the card lacks it.
function showCustomer() {
  const p = S.locked ? { name: S.inv.partner_name, postal_address: S.inv.partner_address, address_missing: [], partner_id: S.inv.partner_id } : customer(), el = $('iv-customer');
  if (!p) {
    const typed = $('iv-partner').value.trim();
    el.innerHTML = typed ? esc(fbT('Not one of your customers.')) + ' <a class="be-journal-ref-link" href="/' + esc(COMPANY) + '/partner/new?role=customer&name=' + encodeURIComponent(typed) + '">' + esc(fbT('Add “{name}”', { name: typed })) + '</a>' : '';
    return;
  }
  const lacks = p.address_missing || [], parts = [];
  const address = p.postal_address ? '<span class="iv-address">' + esc(p.postal_address) + '</span>' : '';
  if (lacks.length) parts.push('<span style="color:var(--warning)">' + esc(address ? fbT('The address lacks: {parts}', { parts: lacks.join(', ') }) : fbT('No address')) + '</span>');
  // Issued: the name itself is the link (lock()). Here a click on it edits it.
  if (!S.locked && !S.credits) parts.push('<a class="be-journal-ref-link" href="' + esc(partnerHref(p.partner_id, 'invoice/' + (S.id || 'new'), true)) + '">' + esc(fbT('Open customer')) + '</a>');
  el.innerHTML = address + parts.join(' · ');
}

// ── Sums ────────────────────────────────────────────────────────────────────
function show(i, n) { if (i) i.value = n ? FB.util.fmtAmt(n) : ''; }
// Sales in Credit; on a credit note in Debit.
function stand(row, a) { const n = S.credits ? -a : a; show(row.querySelector('.bl-debit'), n < 0 ? -n : 0); show(row.querySelector('.bl-credit'), n > 0 ? n : 0); }
function vatRows() {
  if (S.locked) return S.inv.vat || [];
  const net = {};
  rows().forEach(row => { const c = val(row, 'vat'); if (VAT_ON && c) net[c] = r2((net[c] || 0) + amountOf(row)); });
  return Object.keys(net).map(c => { const v = S.vatCodes.find(x => x.vat_code === c); return { vat_code: c, description: v && v.description, amount: v ? r2(net[c] * Number(v.rate)) : 0 }; }).filter(v => v.amount);
}
function totals() {
  if (!here()) return;
  let sum = 0;
  rows().forEach(row => { const a = amountOf(row); sum += a; stand(row, a); });
  document.querySelectorAll('#be-lines-body .bl-auto').forEach(el => el.remove());
  vatRows().forEach(v => {
    sum += v.amount;
    const row = document.createElement('div'), info = S.vatCodes.find(x => x.vat_code === v.vat_code) || {};
    row.className = 'bl-row bl-auto';
    row.innerHTML = groups(c => '<div class="bl-cell">' + (c.id === 'desc' ? '<span class="bl-auto-label">' + esc(v.vat_code + (v.description ? ': ' + v.description : '')) + '</span>'
      : ['debit', 'credit', 'acct'].includes(c.id) ? '<input class="bl-' + c.id + '" disabled tabindex="-1" value="' + attr(c.id === 'acct' ? info.vat_account_output || '' : '') + '">' : '') + '</div>');
    stand(row, v.amount);
    $('be-lines-body').appendChild(row);
  });
  $('iv-amount').value = FB.util.fmtAmt(S.locked ? Number(S.inv.amount) : r2(sum));
  const last = rows()[rows().length - 1];
  $('iv-add').disabled = !last || !used(last);
}

// ── Load ────────────────────────────────────────────────────────────────────
Promise.all([
  api('partner.list', { partner_type: 'customer' }).then(d => { S.partners = d || []; }),
  api('coa.list').then(d => { S.accounts = d || []; }),
  VAT_ON ? api('vat.codes.list').then(d => { S.vatCodes = (d || []).filter(v => !v.is_reverse_charge && v.is_active !== false); }) : null,
  CENTERS_ON ? api('center.list').then(d => { S.centers = d || []; }) : null,
  fetch('/db/currencies.json').then(r => r.json()).then(d => { S.currencies = d || []; }),
  EDIT_ID ? api('invoice.get', { invoiceId: EDIT_ID }).then(d => { S.inv = d; S.credits = d.credits || null; }) : null,
  CREDITS ? api('invoice.get', { invoiceId: CREDITS }).then(d => { S.from = d; S.credits = { invoiceId: d.invoice_id, number: d.invoice_number, date: d.date, left: d.left_to_credit }; }) : null,
]).then(() => {
  if (!here()) return;
  const d = S.inv;
  if (d) {
    S.status = d.status; S.partnerId = d.partner_id;
    const v = { partner: d.partner_name, date: d.date, due: d.due_date, delivery: d.delivery_date, ccy: d.currency, yourref: d.your_reference, ourref: d.our_reference, memo: d.memo };
    Object.keys(v).forEach(k => { $('iv-' + k).value = v[k] || ''; });
    (d.lines || []).forEach(l => addLine(l));
    if (FB.search && FB.search.pushRecent) FB.search.pushRecent({ type: 'invoice', id: d.invoice_id, label: (d.invoice_number || fbT('Draft')) + ' ' + d.partner_name, route: '/invoice/' + encodeURIComponent(d.invoice_id) });
  } else if (S.from) {
    // A credit note starts as its invoice: take away what isn't credited.
    const o = S.from;
    S.partnerId = o.partner_id; $('iv-partner').value = o.partner_name; $('iv-ccy').value = o.currency; $('iv-date').value = FB.util.today();
    $('iv-yourref').value = o.your_reference || ''; $('iv-ourref').value = o.our_reference || '';
    o.lines.forEach(l => addLine(l));
  } else {
    $('iv-date').value = FB.util.today();
    const want = new URLSearchParams(window.location.search).get('partner'), p = want && S.partners.find(x => x.partner_id === want);
    if (p) { S.partnerId = p.partner_id; $('iv-partner').value = p.name; }
  }
  if (S.status !== 'draft') lock();
  else { if (!rows().length) addLine({}); if (!S.credits) wire(); fillDefaults(); }
  if (S.credits) creditForm();
  badge(); showCustomer(); totals(); snapshot();
  if (S.from && S.from.left_to_credit <= 0.005) msg(fbT('Invoice {number} is already credited in full.', { number: S.credits.number }), 'err');
  else if (S.from && S.from.left_to_credit < S.from.amount - 0.005) msg(fbT('{amount} of invoice {number} is left to credit.', { amount: FB.util.fmtAmt(S.from.left_to_credit) + ' ' + S.from.currency, number: S.credits.number }));
  if (WANT_ISSUE && !S.locked) issue();
}).catch(e => msg(fbT('Load error: {error}', { error: e.message }), 'err')).finally(() => { if (here()) form.refresh(); });

function creditForm() {
  ['iv-partner', 'iv-ccy'].forEach(i => { $(i).disabled = true; });
  $('iv-due-field').style.display = 'none';
  const el = document.createElement('div');
  el.id = 'iv-credits'; el.style.cssText = 'font-size:0.8125rem;margin:-4px 0 12px;padding-left:7px';
  el.innerHTML = esc(fbT('Credits')) + ' <a class="be-journal-ref-link" href="/' + esc(COMPANY) + '/invoice/' + encodeURIComponent(S.credits.invoiceId) + '">' + esc(fbT('Invoice {number}', { number: S.credits.number })) + '</a> · ' + esc(FB.util.fmtDate(S.credits.date));
  $('iv-customer').after(el);
}
function badge() {
  const s = S.status, late = s === 'issued' && !S.credits && S.inv.due_date < FB.util.today();
  $('iv-status').innerHTML = s === 'draft' ? '<span class="badge badge-neutral">' + esc(S.id ? fbT('Draft') : fbT('Unsaved')) + '</span>'
    : '<span class="badge ' + (s === 'paid' ? (S.inv.bad_debt > 0.005 ? 'badge-warning' : 'badge-success') : late ? 'badge-danger' : 'badge-info') + '">🔒 ' + esc(s === 'paid' ? (S.credits ? fbT('Used') : S.inv.bad_debt > 0.005 ? fbT('Bad debt') : fbT('Paid')) : late ? fbT('Overdue') : fbT('Open')) + '</span>';
  $('iv-title').textContent = S.credits ? (s !== 'draft' ? fbT('Credit note {number}', { number: S.inv.invoice_number }) : S.id ? fbT('Draft Credit Note') : fbT('New Credit Note')) : s !== 'draft' ? fbT('Invoice {number}', { number: S.inv.invoice_number }) : S.id ? fbT('Draft Invoice') : fbT('New Invoice');
  $('iv-print').textContent = s === 'draft' ? fbT('Preview') : S.credits ? fbT('Printed credit note') : fbT('Printed invoice');
  $('iv-print').title = s === 'draft' ? fbT('Saves the draft and shows it as it would be printed') : '';
  $('iv-delete').style.display = S.id && s === 'draft' ? '' : 'none';
}
// OCR only where the customer pays by bankgiro or plusgiro, as on the printed invoice.
const refLabel = x => (x.ocr ? fbT('Payment ref (OCR)') : fbT('Payment ref'));
function lock() {
  S.locked = true; header(true);
  const d = S.inv, paid = Number(d.amount_paid) || 0;
  document.querySelector('.be-grid-header').classList.add('fb-locked-fields');
  ['iv-partner', 'iv-date', 'iv-delivery', 'iv-ccy'].forEach(i => { $(i).disabled = true; });
  document.querySelectorAll('#be-lines-body input').forEach(i => { i.disabled = true; });
  document.querySelectorAll('.be-line-x').forEach(b => { b.disabled = true; b.style.display = 'none'; });
  ['iv-add', 'iv-issue', 'iv-save'].forEach(i => { $(i).style.display = 'none'; });
  linkPartnerField($('iv-partner'), d.partner_id, 'invoice/' + S.id, true);
  $('iv-number').value = d.invoice_number;
  $('iv-ocr-label').textContent = refLabel(d);
  $('iv-ocr').value = d.payment_reference || ''; $('iv-ocr-field').style.display = d.payment_reference ? '' : 'none';
  $('iv-paid-cards').style.display = ''; $('iv-paid').textContent = FB.util.fmtAmt(paid); $('iv-open').textContent = FB.util.fmtAmt(openLeft());
  if (S.credits) { $('iv-paid-label').textContent = fbT('Used'); $('iv-open-label').textContent = fbT('Left'); }
  settled();
  const on = (id, yes, run, label) => { $(id).style.display = yes ? '' : 'none'; $(id).onclick = run; if (label) $(id).textContent = label; }, open = openLeft() > 0.005;
  on('iv-pay', open, payOrUse, S.credits ? fbT('Use credit') : null);
  on('iv-refund', open && S.credits, () => refundCustomerCredit(asDoc(), booked));
  on('iv-writeoff', open, () => writeOffCustomer(asDoc(), booked));
  on('iv-recover', lostLeft() > 0.005, () => recoverBadDebt(asDoc(), booked));
  on('iv-credit', canCredit(), credit);
  if (d.batch_id) $('iv-voucher').innerHTML = esc(fbT('JE:')) + ' <a class="be-journal-ref-link" href="/' + esc(COMPANY) + '/journal/voucher?batch=' + encodeURIComponent(d.batch_id) + '">' + esc([d.journal_code, d.voucher_reference].filter(Boolean).join(' ')) + '</a>';
  else $('iv-voucher').textContent = S.credits ? fbT('Cash method: booked when it is used or paid back') : fbT('Cash method: booked when it is paid');
  const save = (id, field) => $(id).addEventListener('change', () => api('invoice.update', { invoiceId: S.id, [field]: $(id).value.trim() }).then(() => { d[field] = $(id).value.trim(); badge(); msg(field === 'memo' ? fbT('Saved') : fbT('Saved here. The printed invoice stays as it was issued.'), 'ok'); }).catch(e => { $(id).value = d[field] || ''; msg(e.message, 'err'); }));
  save('iv-due', 'due_date'); save('iv-yourref', 'your_reference'); save('iv-ourref', 'our_reference'); save('iv-memo', 'memo');
}

// ── Payments and credit ─────────────────────────────────────────────────────
const openLeft = () => (S.inv && S.locked ? r2(Number(S.inv.amount) - Number(S.inv.amount_paid)) : 0);
const lostLeft = () => (S.inv && S.locked ? Number(S.inv.bad_debt_left) || 0 : 0); // written off, and not paid since
const canCredit = () => S.locked && !S.credits && S.inv.left_to_credit > 0.005;
const asDoc = () => ({ id: S.id, credit: !!S.credits, partner_id: S.inv.partner_id, partner_name: S.inv.partner_name, currency: S.inv.currency, open: openLeft(), lost: lostLeft(), label: $('iv-title').textContent });
function booked(text) { FB.status.show(text, false); if (here()) window.fbNavigate('/' + COMPANY + '/invoice/' + encodeURIComponent(S.id), { force: true }); }
function payOrUse() { if (S.credits) useCustomerCredit(asDoc(), booked, e => msg(e, 'err')); else window.fbNavigate('/' + COMPANY + '/payment/new?invoiceId=' + encodeURIComponent(S.id), { force: true }); }
function credit() { window.fbNavigate('/' + COMPANY + '/invoice/new?credits=' + encodeURIComponent(S.id), { force: true }); }
// What settled it, and the credit notes on it.
function settled() {
  const d = S.inv, list = d.payments || [], notes = d.credit_notes || [], link = (href, text) => '<a class="be-journal-ref-link" href="/' + esc(COMPANY) + href + '">' + esc(text) + '</a>';
  const what = p => p.method === 'refund' ? fbT('Refund') : p.method === 'write_off' ? fbT('Write-off') : p.method === 'bad_debt' ? fbT('Bad debt') : p.method === 'recovered' ? fbT('Paid after a bad debt') : p.method === 'credit_note' ? fbT('Credit used') : fbT('Payment');
  $('iv-settled').innerHTML = (notes.length ? '<p style="font-size:0.8125rem;margin:0 0 8px">' + esc(fbT('Credit notes:')) + ' ' + notes.map(c => link('/invoice/' + encodeURIComponent(c.invoice_id), c.invoice_number || fbT('Draft')) + ' (' + FB.util.fmtAmt(-c.amount) + ')').join(', ') + '</p>' : '')
    + (list.length ? '<table class="iv-preview"><thead><tr><th>' + esc(fbT('Date')) + '</th><th></th><th>' + esc(fbT('Reference')) + '</th><th class="amt">' + esc(fbT('Amount')) + '</th><th>' + esc(fbT('Voucher')) + '</th><th></th></tr></thead><tbody>'
      + list.map((p, i) => '<tr><td>' + esc(FB.util.fmtDate(p.date)) + '</td><td>' + esc(what(p)) + '</td><td>' + esc(p.reference || '') + '</td><td class="amt">' + FB.util.fmtAmt(p.amount) + '</td><td>' + (p.voucher_reference ? link('/journal/voucher?batch=' + encodeURIComponent(p.batch_id), [p.journal_code, p.voucher_reference].filter(Boolean).join(' ')) : '') + '</td>'
        + '<td style="text-align:right"><button class="btn-sm iv-undo" type="button" data-i="' + i + '">' + esc(fbT('Undo')) + '</button></td></tr>').join('') + '</tbody></table>' : '');
  $('iv-settled').querySelectorAll('.iv-undo').forEach(b => { b.onclick = () => undo(list[b.dataset.i], what(list[b.dataset.i])); });
}
function undo(p, name) {
  FB.modal.open({ title: fbT('Undo this? {what} {amount}', { what: name, amount: FB.util.fmtAmt(p.amount) + ' ' + S.inv.currency }),
    body: '<p>' + esc(p.voucher_reference ? p.method === 'recovered' ? fbT('Its voucher is reversed today.') : fbT('Its voucher is reversed today, and the amount is open again.') : fbT('The amount is open again.')) + '</p>' + (Number(p.together) > 1 ? FB.modal.warnings([fbT('It was booked together with other invoices or credit: all of it is undone.')]) : ''),
    buttons: [{ label: fbT('Cancel'), onClick: m => m.close() }, { label: fbT('Undo'), danger: true, onClick: m => ccRun(m, 'payment.void', { paymentId: p.payment_id }, booked, () => (p.method === 'recovered' ? fbT('Undone.') : fbT('Undone: the amount is open again.'))) }] });
}

function wire() {
  const name = $('iv-partner');
  const changed = () => { fillDefaults(); showCustomer(); totals(); UNSAVED.refresh(); };
  FB.dropdown.attach(name, { minWidth: 260,
    source: q => S.partners.filter(p => p.is_active !== false && String(p.name || '').toLowerCase().includes((q || '').toLowerCase())).map(p => ({ primary: p.name, secondary: p.default_currency || '', data: p })),
    onPick: (it, inp) => { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); S.partnerId = it.data.partner_id; changed(); } });
  // A name typed in full is that customer, as if picked from the list.
  name.addEventListener('input', () => { const v = name.value.trim().toLowerCase(), hits = v ? S.partners.filter(p => String(p.name || '').trim().toLowerCase() === v) : []; S.partnerId = hits.length === 1 ? hits[0].partner_id : null; });
  name.addEventListener('change', changed);
  $('iv-date').addEventListener('change', changed);
  if (FX_ON) FB.dropdown.attach($('iv-ccy'), { source: q => S.currencies.filter(c => (c.code + ' ' + (c.name || '')).toLowerCase().includes((q || '').toLowerCase())).map(c => ({ primary: c.code, secondary: c.name })),
    onPick: (it, inp) => { inp.value = it.primary; inp.dispatchEvent(new Event('input', { bubbles: true })); } });
}

// ── Save and issue ──────────────────────────────────────────────────────────
function gather() {
  return { invoice_id: S.id || undefined, doc_type: S.credits ? 'credit_note' : undefined, credits_invoice_id: S.credits ? S.credits.invoiceId : undefined, partner_id: S.partnerId, date: $('iv-date').value, due_date: S.credits ? null : $('iv-due').value || null, delivery_date: $('iv-delivery').value || null, currency: $('iv-ccy').value.trim().toUpperCase() || undefined,
    your_reference: $('iv-yourref').value.trim() || null, our_reference: $('iv-ourref').value.trim() || null, memo: $('iv-memo').value.trim() || null,
    lines: rows().filter(used).map(row => ({ description: val(row, 'desc'), quantity: val(row, 'qty'), unit: val(row, 'unit'), unit_price: val(row, 'price'), discount_pct: val(row, 'disc'), vat_code: val(row, 'vat'), revenue_account: val(row, 'acct'),
      cost_center: val(row, 'cc') || null, profit_center: val(row, 'cc') === row.dataset.pcFor ? row.dataset.pc || null : null })) };
}
// An empty line's own VAT code and account are nothing to lose.
const state = () => JSON.stringify([gather(), $('iv-partner').value.trim()]);
function snapshot() { S.snapshot = state(); UNSAVED.refresh(); }
const isDirty = () => !S.locked && S.snapshot !== null && state() !== S.snapshot;
const UNSAVED = FB.unsaved('iv-dirty', isDirty);

function mark(id) { const el = typeof id === 'string' ? $(id) : id; if (el) el.classList.add('req'); }
// Returns the invoice, or null after saying what is missing.
function start() {
  document.querySelectorAll('.req').forEach(el => el.classList.remove('req'));
  const inv = gather(), missing = [];
  if (!inv.partner_id) { missing.push(fbT('Customer')); mark('iv-partner'); }
  if (!inv.date) { missing.push(fbT('Date')); mark('iv-date'); }
  if (missing.length) { msg(fbT('Missing: {fields}', { fields: missing.join(', ') }), 'err'); return null; }
  return inv;
}
async function saveDraft(quiet) {
  if (S.locked || (S.busy && !quiet)) return false;
  const inv = start(); if (!inv) return false;
  S.busy = true; if (!quiet) msg(fbT('Saving…'));
  try {
    const r = await api('invoice.draft.save', { invoice: inv });
    S.id = r.invoiceId;
    if (!here()) return true;
    history.replaceState(history.state, '', '/' + COMPANY + '/invoice/' + encodeURIComponent(S.id)); // reloading opens the draft
    snapshot(); badge();
    if (!quiet) msg(fbT('Draft saved'), 'ok');
    return true;
  } catch (e) { msg(e.message, 'err'); return false; } finally { if (!quiet) S.busy = false; }
}
async function issue() {
  if (S.locked || S.busy) return;
  const inv = start(); if (!inv) return;
  S.busy = true; msg('');
  let p;
  try { p = await api('invoice.preview', { invoice: inv }); } catch (e) { S.busy = false; msg(e.message, 'err'); return; }
  S.busy = false;
  if (!here()) return;
  if (p.refusal) {
    const filled = rows().filter(used), cls = { description: 'desc', unit_price: 'price', vat_code: 'vat', revenue_account: 'acct' };
    p.missing.forEach(m => { const l = /^lines\\.(\\d+)\\.(.+)$/.exec(m.field || ''); if (l) mark(((filled[l[1]] || rows()[l[1]]) || document).querySelector('.bl-' + cls[l[2]])); else if (m.field === 'due_date') mark('iv-due'); else if (m.field === 'partner') mark('iv-partner'); });
    msg(p.refusal, 'err'); return;
  }
  const amt = n => FB.util.fmtAmt(Number(n)), tr = (a, b, cls) => '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + esc(a) + '</td><td class="amt">' + esc(b) + '</td></tr>';
  FB.modal.open({
    title: S.credits ? fbT('Issue credit note {number}?', { number: p.invoice_number }) : fbT('Issue invoice {number}?', { number: p.invoice_number }),
    body: FB.modal.warnings(p.warnings) + '<table class="iv-preview">' + tr(fbT('Customer'), p.partner_name) + tr(fbT('Date'), FB.util.fmtDate(p.date)) + (S.credits ? tr(fbT('Credits'), fbT('Invoice {number}', { number: S.credits.number })) : tr(fbT('Due'), FB.util.fmtDate(p.due_date)) + tr(refLabel(p), p.payment_reference))
      + tr(VAT_ON ? fbT('Net') : fbT('Amount'), amt(p.net_amount)) + p.vat.map(v => tr(v.vat_code + ' · ' + fbT('{rate} % of {net}', { rate: r2(v.rate * 100), net: amt(v.net) }), amt(v.amount))).join('') + tr(fbT('Total'), amt(p.amount) + ' ' + p.currency, 'total') + '</table>'
      + (p.booked ? '<table class="iv-preview"><thead><tr><th>' + esc(fbT('Account')) + '</th><th class="amt">' + esc(fbT('Debit')) + '</th><th class="amt">' + esc(fbT('Credit')) + '</th></tr></thead>'
        + p.voucher.map(l => '<tr><td>' + esc(FB.hint.account(l.account_code) || l.account_code) + '</td><td class="amt">' + (l.debit ? amt(l.debit) : '') + '</td><td class="amt">' + (l.credit ? amt(l.credit) : '') + '</td></tr>').join('') + '</table>'
        : '<p>' + esc(S.credits ? fbT('Cash method: only what has been paid changes the books.') : fbT('Cash method: nothing is booked until the invoice is paid.')) + '</p>')
      + '<p style="margin-top:12px">' + esc(S.credits ? fbT('It is taken off invoice {number} at once, as far as that is open. An issued credit note can’t be changed or deleted.', { number: S.credits.number }) : fbT('An issued invoice can’t be changed or deleted, only corrected with a credit note.')) + '</p>',
    buttons: [
      { label: fbT('Cancel'), onClick: m => m.close() },
      { label: fbT('See it printed'), onClick: m => { m.close(); print(); } },
      { label: S.credits ? fbT('Issue credit note') : fbT('Issue invoice'), primary: true, onClick: m => { m.close(); issueNow(); } }
    ]
  });
}
// The draft is saved first, so nothing is lost if issuing is refused.
async function issueNow() {
  if (S.busy) return;
  S.busy = true; msg(fbT('Issuing…'));
  try {
    if (!(await saveDraft(true))) return;
    const r = await api('invoice.issue', { invoiceId: S.id });
    UNSAVED.end();
    if (window.FB && FB.status) FB.status.show(S.credits ? fbT('Credit note {number} issued.', { number: r.invoice_number }) + (r.openCredit > 0.005 ? ' ' + fbT('{amount} is the customer’s credit: use it on another invoice or pay it back.', { amount: FB.util.fmtAmt(r.openCredit) + ' ' + r.currency }) : '') : r.booked ? fbT('Invoice {number} issued and booked', { number: r.invoice_number }) : fbT('Invoice {number} issued', { number: r.invoice_number }), false);
    if (here()) window.fbNavigate('/' + COMPANY + '/invoice/' + encodeURIComponent(S.id), { force: true });
  } catch (e) { msg(e.message, 'err'); } finally { S.busy = false; }
}
// A draft is saved first: the preview shows what is saved.
async function print() {
  if (!S.locked && (isDirty() || !S.id) && !(await saveDraft())) return;
  if (here()) window.fbNavigate('/' + COMPANY + '/invoice/' + encodeURIComponent(S.id) + '/print', { force: true });
}
function deleteDraft() {
  FB.modal.open({ title: S.credits ? fbT('Delete this draft credit note?') : fbT('Delete this draft invoice?'), body: esc(fbT('It has no number and nothing is booked.')), buttons: [
    { label: fbT('Cancel'), onClick: m => m.close() },
    { label: fbT('Delete draft'), danger: true, onClick: m => { m.close(); api('invoice.draft.delete', { invoiceId: S.id }).then(() => { UNSAVED.end(); back(); }).catch(e => msg(e.message, 'err')); } }
  ] });
}
function back() { window.fbNavigate('/' + COMPANY + '/receivables?tab=' + (new URLSearchParams(window.location.search).get('from') === 'ar-aging' ? 'aging' : 'invoices'), { force: true }); }
function quit() { if (!isDirty()) { UNSAVED.end(); back(); return; } FB.askDiscard(() => { UNSAVED.end(); back(); }); }

$('iv-add').onclick = () => { const row = addEmptyLine(); row.querySelector('.bl-desc').focus(); };
$('iv-issue').onclick = issue; $('iv-save').onclick = () => saveDraft(); $('iv-back').onclick = quit; $('iv-print').onclick = print; $('iv-delete').onclick = deleteDraft;
FB.hint.load('account');

const cells = row => Array.from(row.querySelectorAll('input,select,button')).filter(el => !el.disabled && el.type !== 'hidden');
const form = FB.form.create({
  formId: 'invoice-edit',
  zones: [
    { id: 'header', rows: () => [document.querySelector('.be-grid-header')].filter(Boolean) },
    { id: 'lines', rows: () => Array.from(document.querySelectorAll('#be-lines-body .bl-row')), cells },
    { id: 'actions', rows: () => [...document.querySelectorAll('.iv-undo'), ...['iv-add', 'iv-issue', 'iv-save', 'iv-pay', 'iv-refund', 'iv-writeoff', 'iv-recover', 'iv-credit', 'iv-print', 'iv-back'].map($)].filter(el => el && !el.disabled && el.offsetParent !== null), cells: el => [el] },
  ],
  verbs: {
    add: { key: 'n', hint: 'new line', when: () => !S.locked, run: a => { const row = addEmptyLine(); a.moveTo(1, a.zoneRows(1).indexOf(row), 0, true); } },
    delete: { key: 'x', hint: 'delete', when: a => { const c = a.cur(), row = a.zoneRows(1)[c.r]; return !S.locked && c.z === 1 && c.r > 0 && !!row && !row.classList.contains('bl-auto'); },
      run: a => { const row = a.zoneRows(1)[a.cur().r]; if (row) { row.remove(); totals(); a.refresh(); } } },
    write: { key: 'w', hint: 'issue', when: () => !S.locked, run: issue },
    quit: { hint: 'quit', run: quit }
  },
  extraBindings: a => [
    { key: 'o', mode: 'NORMAL', hint: 'printed invoice', run: print },
    { key: 'W', mode: 'NORMAL', hint: 'save draft', when: () => !S.locked, run: () => saveDraft() },
    { key: 'P', mode: 'NORMAL', hint: 'record payment', when: () => !S.credits && openLeft() > 0.005, run: payOrUse },
    { key: 'P', mode: 'NORMAL', hint: 'use credit', when: () => !!S.credits && openLeft() > 0.005, run: payOrUse },
    { key: 'P', mode: 'NORMAL', hint: 'record payment', when: () => lostLeft() > 0.005, run: () => recoverBadDebt(asDoc(), booked) },
    { key: 'W', mode: 'NORMAL', hint: 'write off', when: () => openLeft() > 0.005, run: () => writeOffCustomer(asDoc(), booked) },
    { key: 'x', mode: 'NORMAL', hint: 'credit', when: canCredit, run: credit },
    { key: 'x', mode: 'NORMAL', hint: 'delete draft', when: () => !!S.id && S.status === 'draft' && a.cur().z === 0, run: deleteDraft },
  ]
});
})();
</script>
${layoutEnd()}
</body>
</html>`);
}

module.exports = { handleInvoicePage };
