'use strict';
const { J } = require('../html');
/**
 * freeBooks — New Payment (bill-post-payment-consolidation-spec.md §3)
 *
 * Single surface for every human-recorded bill payment — single, partial, or
 * multi-bill alike. Replaces payables-bills.js's retired inline pay-row
 * (P1-9) and multi-pay panel (P1-9b). Reachable from the top-bar `+` New menu
 * (unscoped — pick the vendor, then the bill(s)) or from `y` on a
 * posted/partial Bills row (?billId=… — pre-scoped to that one bill, with
 * the option to add more of the same vendor+currency's open bills before
 * submitting).
 *
 * A customer's payment is the same form (?invoiceId=… or ?from=customer): open
 * invoices instead of bills, and more than what is open can be kept as the
 * customer's credit. `IN` marks what differs.
 *
 * No new backend surface: payment.record already branches on whether
 * `allocations` is present (bills.js handleBills) — this page is a pure UI
 * consolidation onto that existing, unmodified contract.
 */
const { t, current: currentLang } = require('../i18n');   // #333
const { CUSTOMER_CREDIT_JS } = require('./customer-credit');
const { makeQuery, reqStar, commonStyle, navBar, layoutEnd, getRelevanceFlags, flagsBootstrapJson } = require('./common');

async function handlePaymentNewPage(req, res) {
  const { company } = req.params;
  try {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const flags = await getRelevanceFlags(company);
    const incoming = !!(req.query.invoiceId || req.query.from === 'customer');
    if (incoming && !require('../invoicing').invoicingOn(company)) return res.redirect(302, '/' + encodeURIComponent(company) + '/receivables');
    res.send(buildPaymentNewPage(company, (incoming ? req.query.invoiceId : req.query.billId) || null, flags, incoming));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function buildPaymentNewPage(company, billId, flags, incoming) {
  const heading = incoming ? t('Payment from Customer') : t('New Payment');
  const fxOn = !flags || flags.fxTracking !== 'off';
  const baseCcy = (flags && flags.baseCurrency) || '';
  const flagsJson = flagsBootstrapJson(flags);
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${heading} - freeBooks</title>
${commonStyle()}
<style>
  .pn-header { display:grid; grid-template-columns: repeat(4, 1fr); gap:10px; align-items:end; margin-bottom:16px; }
  .pn-header label { display:flex; flex-direction:column; gap:3px; font-weight:600; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); }
  .pn-header input { padding:4px 6px; border:1px solid var(--border); border-radius:4px; font-size:0.8125rem; height:32px; box-sizing:border-box; background:var(--surface); color:var(--text); }
  .pn-bills { border:1px solid var(--border); border-radius:4px; margin-bottom:12px; }
  .pn-bill-row, .pn-bill-head { display:grid; grid-template-columns: 28px 90px 1fr 90px 60px 110px; gap:8px; align-items:center; padding:6px 10px; border-bottom:1px solid var(--border); }
  .pn-bill-head { font-weight:600; font-size:0.6875rem; text-transform:uppercase; color:var(--text-muted); letter-spacing:.03em; background:var(--bg); border-radius:4px 4px 0 0; }
  .pn-bill-row:last-child { border-bottom:none; }
  .pn-bill-row.pn-off { opacity:0.45; }
  .pn-bill-row.pn-currency-locked { opacity:0.3; }
  .pn-bill-row input[type="checkbox"] { width:16px; height:16px; }
  .pn-bill-row input[type="number"], .pn-bill-row input[data-amt] { width:100%; padding:4px 6px; border:1px solid var(--border); border-radius:3px; text-align:right; box-sizing:border-box; }
  .pn-outstanding { color:var(--text-muted); font-variant-numeric:tabular-nums; text-align:right; }
  /* Write-off (2026-09-16) — icon, not a text label: reuses the app's
     shared .chip (common.css), plain/uncolored since it's a third, neutral
     kind of action (neither the forward-action chip-ok nor a cancel/reject
     chip-cancel) — same glyph payables-bills.js's row action uses,
     and as quiet until the row is hovered. */
  .pn-bill-row .chip.row-afford { display:inline-block; margin-left:4px; vertical-align:1px; opacity:.45; }
  .pn-bill-row:hover .chip.row-afford { opacity:1; }
  .pn-bill-ccy { display:inline-block; padding:1px 7px; border-radius:10px; background:var(--chip-bg); color:var(--chip-text); font-size:0.6875rem; font-weight:600; }
  .pn-total-row { display:flex; gap:12px; align-items:center; margin-bottom:16px; }
  .pn-total-row output { font-weight:600; font-variant-numeric:tabular-nums; margin-left:6px; }
  .pn-credits { margin:0 0 12px; padding:8px 12px; border:1px solid var(--warning); border-radius:4px; font-size:0.8125rem; }
  .pn-credits a { color:var(--accent-text); }
  .pn-msg { min-height:1em; font-size:0.8125rem; }
  .pn-msg.err { color:var(--danger); } .pn-msg.ok { color:var(--success); }
</style>
</head>
<body>${navBar(company, incoming ? 'receivables' : 'payables')}
<div class="page">
  <div class="header" style="display:flex;align-items:baseline;gap:14px"><h1>${heading}</h1><span id="pn-dirty" role="status" hidden style="color:var(--warning);font-size:0.8125rem;font-weight:600">● ${t('Unsaved changes')}</span></div>

  <div class="pn-header">
    <label><span>${incoming ? t('Customer') : t('Partner')} ${reqStar()}</span> <input id="pn-partner" data-hint="partner" autocomplete="off" placeholder="${t('start typing…')}"></label>
    <label><span>${t('Date')} ${reqStar()}</span> <input id="pn-date" type="date"></label>
    <label><span>${t('Bank/cash account')} ${reqStar()}</span> <input id="pn-acct" data-hint="account" autocomplete="off" placeholder="${t('pick an account')}"></label>
    <label>${t('Reference')} <input id="pn-ref" autocomplete="off" placeholder="${t('optional')}"></label>
  </div>

  <!-- All of a partner's open bills, any currency — each row prints its own
       currency (multi-currency companies only). No currency to pick up
       front: the selection itself decides it (checking a bill of a given
       currency locks the rest to that currency, mirroring the existing
       backend guard against a mixed-currency multi-bill payment).
       Columns: Due date · Reference · Amount owed · Currency · Pay (the one
       editable cell — everything else here is the bill's own data, not
       something to enter). Total below is a pure computed sum of Pay, never
       a second place to type an amount. -->
  <div class="pn-bill-head">
    <span></span><span>${t('Due')}</span><span>${incoming ? t('Invoice') : t('Reference')}</span><span style="text-align:right">${t('Amount')}</span><span>${t('Ccy')}</span><span style="text-align:right">${incoming ? t('Paid') : t('Pay')}</span>
  </div>
  <div class="pn-bills" id="pn-bills"><div style="padding:12px;color:var(--text-muted)">${incoming ? t('Pick a customer to see open invoices.') : t('Pick a partner to see open bills.')}</div></div>

  <div class="pn-credits" id="pn-credits" hidden></div>

  <div class="pn-total-row">
    <span>${t('Total')} <output id="pn-total">—</output></span>
    <span id="pn-total-ccy" style="color:var(--text-muted)"></span>
  </div>

  <!-- FX rate is the LAST input step, after the total is known — not a
       currency-selection artifact. Appears only once the selected bills'
       currency differs from home, and shows the translated home-currency
       equivalent live as either the total or the rate changes. -->
  <div class="pn-header" id="pn-fx-row" style="display:none">
    <label>${t('FX rate')} <input id="pn-fx" type="number" step="0.0001" min="0" placeholder="${t('e.g. 1.35')}"></label>
    <span id="pn-home-equiv" style="color:var(--text-muted);align-self:center"></span>
  </div>

  <div style="display:flex;gap:12px;align-items:center">
    <button class="btn-primary" id="pn-save" type="button">${t('Record payment')}</button>
    <button class="btn-sm" id="pn-back" type="button">${t('Back')}</button>
    <span class="pn-msg" id="pn-msg"></span>
  </div>
</div>
<script>
(function () {
'use strict';
window.__fbFlags = ${flagsJson};
const COMPANY = ${J(company)}, IN = ${incoming ? 'true' : 'false'}; // IN: from a customer
const FX_ON = ${fxOn ? 'true' : 'false'};
const BASE_CCY = ${J(baseCcy)};
const presetBillId = ${J(billId)};

${incoming ? CUSTOMER_CREDIT_JS : ''}
const S = { partners: [], openForPartner: [], currency: BASE_CCY, saving: false, loadedPartner: null, lastFxCurrency: null };

function msg(text, cls) {
  const el = document.getElementById('pn-msg');
  el.textContent = text || '';
  el.className = 'pn-msg' + (cls ? ' ' + cls : '');
}
function apiAction(action, payload) {
  return fetch('/api/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ action, companyId: COMPANY }, payload || {})),
  }).then(r => r.json()).then(res => {
    if (res && res.ok === false) { const i = res.errorInfo || {}, e = new Error(res.error); e.code = i.code; e.details = i.details; throw e; }
    return res.data !== undefined ? res.data : res;
  });
}

document.getElementById('pn-date').value = FB.util.today();
document.getElementById('pn-back').onclick = () => back();
document.getElementById('pn-save').onclick = () => submit();

// ── Bank account dropdown (cash accounts only — cf_category='Cash') ────────
let accounts = [];
// Starts with the account used last, else the company's Default "Cash" account.
apiAction('coa.list').then(rows => {
  if (!document.getElementById('pn-acct')) return;   // the page was left meanwhile
  accounts = rows || [];
  const cash = accounts.filter(a => a.cf_category === 'Cash' && a.is_active !== false);
  const el = document.getElementById('pn-acct');
  if (el.value && el.value === savedAcct && !cash.some(a => a.account_code === savedAcct)) el.value = '';
  const usual = cash.find(a => a.default_role === 'Cash') || (cash.length === 1 ? cash[0] : null);
  if (!el.value && usual && document.activeElement !== el) el.value = usual.account_code;
  // Filled in here, not by the person: part of how the page opened.
  if (document.activeElement !== el) { const h = OPENED.head.split('|'); h[1] = el.value; OPENED.head = h.join('|'); }
  UNSAVED.refresh();
});
FB.dropdown.attach(document.getElementById('pn-acct'), {
  keys: true,   // arrows, Enter, Tab, Esc: this page has no FB.form
  source: q => {
    q = (q || '').toLowerCase();
    return accounts.filter(a => a.cf_category === 'Cash' && a.is_active !== false)
      .filter(a => !q || a.account_code.toLowerCase().includes(q) || (a.account_name || '').toLowerCase().includes(q))
      .map(a => ({ primary: a.account_code, secondary: a.account_name || '', data: a }));
  },
  onPick: (it, inp) => { inp.value = it.primary; },
});
const savedAcct = localStorage.getItem('fb.payAccount.' + COMPANY);
if (savedAcct) document.getElementById('pn-acct').value = savedAcct;

// ── Partner picker (skipped straight past when a billId pre-scopes the page) ──
// Bills fully support a free-text partner_name with no partners-table row at
// all (partner_id null — tested, deliberate: "allows bill.create with
// partner_id=null"). So a vendor that was only ever typed on a bill, never
// set up as a real Partner record, has open bills but no dropdown suggestion
// unless we also source suggestions from bills themselves — hence fetching
// the full bill list up front (once, like accounts/partners already are)
// instead of lazily inside loadQualifying(): it now doubles as both the
// free-text autocomplete source and loadQualifying's own data, with no
// per-pick round-trip.
apiAction('partner.list', { partner_type: IN ? 'customer' : 'vendor' }).then(d => { S.partners = d || []; });
let allBills = [];
// Kept as its own promise (not just the allBills assignment) — the
// pre-scope-from-a-bill-row path below must not call loadQualifying() before
// this resolves, or it filters against the still-empty [] and reports "no
// open bills" for a partner that plainly has one (the bill it was opened
// from). bill.get (a single-row lookup) reliably beats this fetch of
// potentially thousands of rows, so the race was real, not theoretical.
const asBill = i => Object.assign(i, { bill_id: i.invoice_id, vendor_ref: i.invoice_number == null ? '' : String(i.invoice_number), doc_type: i.doc_type === 'invoice' ? 'bill' : 'credit_note', overpaid: i.doc_type === 'overpayment', status: i.status === 'issued' ? 'posted' : i.status });
const allBillsLoaded = apiAction(IN ? 'invoice.list' : 'bill.list', { threshold: 100000 }).then(result => {
  // bill.list's own handler shape ({data, total}, or {data:[], total,
  // tooMany:true} over threshold) — apiAction only unwraps the outer
  // {ok, data} envelope, not this inner one too.
  allBills = (result && result.data) || [];
  if (IN) allBills.forEach(asBill);
});
FB.dropdown.attach(document.getElementById('pn-partner'), {
  keys: true,   // arrows, Enter, Tab, Esc: this page has no FB.form
  minWidth: 260,
  source: q => {
    q = (q || '').toLowerCase();
    const seen = {};
    const out = [];
    S.partners.forEach(v => {
      const key = (v.name || '').toLowerCase();
      if (q && !key.includes(q)) return;
      seen[key] = true;
      out.push({ primary: v.name, secondary: v.default_currency || '', data: v });
    });
    // Free-text names (bills with no matching partners row) — deduped
    // against real partners above, and against each other (one suggestion
    // per distinct name, however many bills carry it).
    allBills.forEach(b => {
      const name = b.partner_name;
      if (!name) return;
      const key = name.toLowerCase();
      if (seen[key]) return;
      if (q && !key.includes(q)) return;
      seen[key] = true;
      out.push({ primary: name, secondary: 'free-text', data: null });
    });
    return out;
  },
  onPick: (it, inp) => { inp.value = it.primary; loadQualifying(it.primary); },
});
document.getElementById('pn-partner').addEventListener('blur', () => {
  // 220ms: FB.dropdown's own blur-close runs a 150ms setTimeout first — if
  // this blur was actually a click on a suggestion, onPick (and its
  // loadQualifying call, which sets S.loadedPartner) has already run by then.
  setTimeout(() => {
    if (!document.getElementById('pn-partner')) return;   // the page was left meanwhile
    const typed = document.getElementById('pn-partner').value.trim();
    if (!typed || typed === S.loadedPartner) return;
    loadQualifying(typed);
  }, 220);
});

// ── Load this partner's open (posted, outstanding>0) bills —
// mirrors payables-bills.js's retired openMultiPayPanel query, now a filter
// over the up-front bill fetch instead of a DOM scan or a per-pick round
// trip. preselectId (if given) starts checked; the rest start unchecked —
// the operator opts more bills into the same payment.
//
// All open bills show at once, any currency — nothing to pick up front.
// One payment is still one bank transaction in one currency (a real
// constraint — matches the existing backend guard rejecting a mixed-
// currency multi-bill payment), but that only matters once the operator
// actually starts checking boxes; see onSelectionChanged() below, which
// locks further selection to whichever currency was checked first instead
// of asking the question before there's anything to answer. ──
function loadQualifying(partnerName, preselectId) {
  document.getElementById('pn-partner').value = partnerName;
  S.loadedPartner = partnerName;
  const pn = (partnerName || '').toLowerCase();
  S.openForPartner = allBills.filter(b =>
    (b.doc_type || 'bill') === 'bill' && // credit notes are applied, not paid
    (b.partner_name || '').toLowerCase() === pn &&
    b.status === 'posted' &&
    (Number(b.amount) || 0) - (Number(b.amount_paid) || 0) > (IN ? 0.005 : 0)
  );
  if (IN) S.openForPartner.sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)) || a.invoice_number - b.invoice_number); // oldest first
  // An open credit note is worth using before paying in full.
  const credits = allBills.filter(b => b.doc_type === 'credit_note' && b.status === 'posted' &&
    (b.partner_name || '').toLowerCase() === pn && (Number(b.amount) || 0) - (Number(b.amount_paid) || 0) > 0.005);
  const box = document.getElementById('pn-credits');
  box.hidden = !credits.length;
  if (IN) box.innerHTML = credits.map(b => '<div>' + esc(b.overpaid ? fbT('The customer has {amount} to their credit, paid too much {date}.', { amount: FB.util.fmtAmt(b.amount - b.amount_paid) + ' ' + b.currency, date: FB.util.fmtDate(b.date) })
      : fbT('The customer has {amount} to their credit on credit note {number}.', { amount: FB.util.fmtAmt(b.amount - b.amount_paid) + ' ' + b.currency, number: b.vendor_ref }))
    + ' <button type="button" class="btn-sm pn-use-credit" data-credit="' + esc(b.bill_id) + '">' + esc(fbT('Use it first')) + '</button></div>').join('');
  else box.innerHTML = credits.map(b => '<div>' + esc(fbT('This supplier has an open credit note: {ref}, {amount}.', { ref: b.vendor_ref || '—', amount: FB.util.fmtAmt((Number(b.amount) || 0) - (Number(b.amount_paid) || 0)) + ' ' + (b.currency || BASE_CCY) }))
    + ' <a class="ref-link" href="/' + COMPANY + '/bill/' + encodeURIComponent(b.bill_id) + '?apply=1">' + esc(fbT('Use it on a bill first')) + '</a></div>').join('');
  box.querySelectorAll('.pn-use-credit').forEach(el => { el.onclick = () => {
    const c = credits.find(b => b.bill_id === el.dataset.credit);
    useCustomerCredit({ id: c.bill_id, credit: true, partner_id: c.partner_id, partner_name: c.partner_name, currency: c.currency, open: Math.round((c.amount - c.amount_paid) * 100) / 100, label: c.overpaid ? fbT('Paid too much {date}', { date: FB.util.fmtDate(c.date) }) : fbT('Credit note {number}', { number: c.vendor_ref }) },
      text => { apiAction('invoice.list', { threshold: 100000 }).then(r => { allBills = r.data || []; allBills.forEach(asBill); loadQualifying(partnerName); msg(text, 'ok'); }); }, text => msg(text, 'err'));
  }; });
  S.lastFxCurrency = null; // forces a fresh fx.rates.get once a foreign bill is checked
  renderBills(preselectId);
}

// Columns, in order: checkbox · Due date · Reference · Amount owed ·
// Currency · Pay (the only editable cell — everything else is the bill's
// own data, read-only). Pay defaults to the full outstanding amount and is
// editable down for a partial payment.
function renderBills(preselectId) {
  const host = document.getElementById('pn-bills');
  if (!S.openForPartner.length) { host.innerHTML = '<div style="padding:12px;color:var(--text-muted)">' + esc(IN ? fbT('No open invoices to this customer.') : fbT('No open bills for this partner.')) + '</div>'; onSelectionChanged(); return; }
  host.innerHTML = S.openForPartner.map(b => {
    const out = Math.max(0, Math.round(((Number(b.amount) || 0) - (Number(b.amount_paid) || 0)) * 100) / 100);
    const checked = preselectId ? (b.bill_id === preselectId) : false;
    const ccy = b.currency || BASE_CCY;
    const due = b.due_date ? FB.util.fmtDate(b.due_date) : '—';
    return '<div class="pn-bill-row' + (checked ? '' : ' pn-off') + '" data-bill-id="' + b.bill_id + '" data-currency="' + FB.util.escAttr(ccy) + '" data-outstanding="' + out + '">'
      + '<input type="checkbox" class="pn-check"' + (checked ? ' checked' : '') + '>'
      + '<span>' + FB.util.esc(due) + '</span>'
      + '<span>' + FB.util.esc(b.vendor_ref || '—') + '</span>'
      + '<span class="pn-outstanding">' + FB.util.fmtAmt(out)
        + '<a class="chip row-afford" title="' + esc(fbT('Write off remaining balance')) + '" data-onclick="event.stopPropagation();_writeOffFromPayment(\\'' + b.bill_id + '\\')">&#8776;</a></span>'
      + (FX_ON ? '<span class="pn-bill-ccy" data-hint="currency">' + FB.util.esc(ccy) + '</span>' : '<span></span>')
      + '<input type="number" class="pn-alloc" step="0.01" min="0" value="' + (checked ? out.toFixed(2) : '') + '"' + (checked ? '' : ' disabled') + '>'
      + '</div>';
  }).join('');
  host.querySelectorAll('.pn-bill-row').forEach(row => {
    const cb = row.querySelector('.pn-check');
    const alloc = row.querySelector('.pn-alloc');
    cb.addEventListener('change', () => {
      row.classList.toggle('pn-off', !cb.checked);
      alloc.disabled = !cb.checked;
      if (cb.checked && !alloc.value) alloc.value = row.dataset.outstanding;
      onSelectionChanged();
    });
    alloc.addEventListener('input', () => { updateTotal(); updateHomeEquiv(); });
  });
  onSelectionChanged();
}

// Write off (2026-09-15) — the alternative to actually paying: closes a
// small remaining balance with no real payment (DR AP / CR the company's
// Write-off account). Client only checks the obvious precondition (some
// outstanding, implicit in the row existing at all); the materiality
// threshold is enforced server-side (bills.js writeOffBill) and its
// rejection message — apiAction already unwraps it to a plain Error, no
// {code,message}-object display bug to repeat here — is shown verbatim.
function _writeOffFromPayment(billId) {
  const bill = S.openForPartner.find(b => b.bill_id === billId);
  if (!bill) return;
  const out = Math.max(0, Math.round(((Number(bill.amount) || 0) - (Number(bill.amount_paid) || 0)) * 100) / 100);
  FB.modal.open({
    title: IN ? fbT('Write off the remainder?') : fbT('Write off this bill?'),
    body: IN ? FB.util.esc(fbT('Invoice {number}: {amount} is booked as a rounding loss and the invoice is closed as paid. VAT is not changed.', { number: bill.vendor_ref, amount: FB.util.fmtAmt(out) + ' ' + (bill.currency || '') })) : FB.util.esc(fbT('Close the remaining {amount} outstanding on bill "{bill}" with no real payment — posts a journal entry to the Write-off account. This cannot be undone.', { amount: FB.util.fmtAmt(out) + ' ' + (bill.currency || ''), bill: bill.vendor_ref || bill.bill_id })),
    buttons: [
      { label: fbT('Cancel'), onClick: (api) => api.close() },
      { label: fbT('Write off'), danger: true, onClick: (api) => {
          api.close();
          apiAction(IN ? 'invoice.write_off' : 'bill.write_off', IN ? { invoiceId: billId } : { billId })
            .then(() => {
              msg(IN ? fbT('Written off') : fbT('Bill written off'), 'ok');
              // Drop it from both the partner-filtered view and the
              // up-front fetch it was derived from — it's no longer open.
              S.openForPartner = S.openForPartner.filter((b) => b.bill_id !== billId);
              allBills = allBills.filter((b) => b.bill_id !== billId);
              renderBills();
            })
            .catch((e) => msg(fbT('Write-off failed: {error}', { error: e.message }), 'err'));
        } }
    ]
  });
}

// Selected bills decide the payment's currency — not an upfront picker.
// Locks other-currency checkboxes once any box is checked (client-side
// mirror of the backend's own mixed-currency guard, before a doomed submit
// rather than after), shows the FX row only once that currency differs
// from home, and keeps the total's currency tag + home-equivalent readout
// current. Runs on every check/uncheck.
function onSelectionChanged() {
  const rows = selectedRows();
  const ccy = rows.length ? rows[0].dataset.currency : null;
  S.currency = ccy || BASE_CCY;

  document.querySelectorAll('.pn-bill-row').forEach(row => {
    const isOther = !!ccy && row.dataset.currency !== ccy;
    const cb = row.querySelector('.pn-check');
    if (!cb.checked) cb.disabled = isOther;
    row.classList.toggle('pn-currency-locked', isOther && !cb.checked);
  });

  document.getElementById('pn-total-ccy').textContent = (FX_ON && ccy) ? ccy : '';

  const showFx = FX_ON && !!ccy && ccy !== BASE_CCY;
  document.getElementById('pn-fx-row').style.display = showFx ? '' : 'none';
  if (showFx && ccy !== S.lastFxCurrency) {
    S.lastFxCurrency = ccy;
    apiAction('fx.rates.get', { fromCurrency: ccy, toCurrency: BASE_CCY, date: document.getElementById('pn-date').value })
      .then(d => { const el = document.getElementById('pn-fx'); if (d && d.rate != null) el.value = d.rate; updateHomeEquiv(); })
      .catch(() => {});
  }
  updateTotal();
  updateHomeEquiv();
}

// Total × FX rate = the translated home-currency amount — the whole reason
// a rate is asked for, shown as its direct consequence instead of left for
// the operator to work out by hand.
function updateHomeEquiv() {
  const el = document.getElementById('pn-home-equiv');
  if (document.getElementById('pn-fx-row').style.display === 'none') { el.textContent = ''; return; }
  const total = S.total || 0;
  const rate = parseFloat(document.getElementById('pn-fx').value) || 0;
  el.textContent = rate > 0 ? ('≈ ' + FB.util.fmtAmt(total * rate) + ' ' + BASE_CCY) : '';
}

function selectedRows() {
  return Array.from(document.querySelectorAll('.pn-bill-row')).filter(r => r.querySelector('.pn-check').checked);
}
// Total is a pure computed sum of the per-line Pay amounts — never a second
// place to type a number. There is no reverse flow (edit Total, watch it
// redistribute into lines): the operator enters amounts on each line, Total
// just reflects that (S.total for updateHomeEquiv).
function updateTotal() {
  const total = selectedRows().reduce((s, r) => s + (parseFloat(r.querySelector('.pn-alloc').value) || 0), 0);
  S.total = total;
  document.getElementById('pn-total').textContent = FB.util.fmtAmt(total);
}
document.getElementById('pn-fx').addEventListener('input', updateHomeEquiv);

// ── Unsaved changes ─────────────────────────────────────────────────────────
// Compared with how the page opened, so a payment opened from a bill is clean
// until something is changed. Looking up a partner alone doesn't count.
function headState() { return ['pn-date', 'pn-acct', 'pn-ref'].map(id => document.getElementById(id).value.trim()).join('|'); }
function billState() { return selectedRows().map(r => r.dataset.billId + '=' + (parseFloat(r.querySelector('.pn-alloc').value) || 0)).join('|'); }
const OPENED = { head: headState(), bills: '' };
const UNSAVED = FB.unsaved('pn-dirty', () => !S.done && (headState() !== OPENED.head || billState() !== OPENED.bills || !!S.fxTyped));
document.getElementById('pn-fx').addEventListener('input', () => { S.fxTyped = true; });
function back() {
  const leave = () => { UNSAVED.end(); window.location.href = '/' + COMPANY + (IN ? '/receivables?tab=invoices' : '/payables'); };
  if (!UNSAVED.dirty()) { leave(); return; }
  FB.askDiscard(leave);
}

// ── Submit ──────────────────────────────────────────────────────────────────
function submit() {
  if (S.saving) return;
  document.querySelectorAll('.req').forEach(el => el.classList.remove('req'));
  const date = document.getElementById('pn-date').value;
  const acct = document.getElementById('pn-acct').value.trim();
  const ref = document.getElementById('pn-ref').value.trim();
  const fxIn = document.getElementById('pn-fx');
  const fxRate = (fxIn && fxIn.value !== '') ? parseFloat(fxIn.value) : null;
  const rows = selectedRows();
  if (!date) { msg(fbT('Missing: {fields}', { fields: fbT('Date') }), 'err'); document.getElementById('pn-date').classList.add('req'); return; }
  if (!acct) { msg(fbT('Missing: {fields}', { fields: fbT('Bank/cash account') }), 'err'); document.getElementById('pn-acct').classList.add('req'); return; }
  if (!rows.length) { msg(IN ? fbT('Select at least one invoice') : fbT('Select at least one bill'), 'err'); return; }
  const allocations = rows.map(r => ({ [IN ? 'invoiceId' : 'billId']: r.dataset.billId, amount: Math.round((parseFloat(r.querySelector('.pn-alloc').value) || 0) * 100) / 100 }));
  if (allocations.some(a => !(a.amount > 0))) { msg(fbT('Each allocation must be greater than zero'), 'err'); return; }

  const excess = IN ? Math.round(rows.reduce((s, r, i) => s + Math.max(0, allocations[i].amount - Number(r.dataset.outstanding)), 0) * 100) / 100 : 0;
  const over = !IN && rows.find((r, i) => allocations[i].amount > Number(r.dataset.outstanding) + 0.005);
  if (over) {
    msg(fbT('Amount {amt} exceeds outstanding {outstanding} {currency}', { amt: FB.util.fmtAmt(over.querySelector('.pn-alloc').value), outstanding: FB.util.fmtAmt(over.dataset.outstanding), currency: over.dataset.currency }), 'err');
    over.querySelector('.pn-alloc').focus(); return;
  }

  if (excess > 0.005) {
    const left = allocations.length ? rows.some((r, i) => allocations[i].amount < Number(r.dataset.outstanding) - 0.005) : false;
    FB.modal.open({ title: fbT('Paid too much?'), body: FB.util.esc(fbT('{amount} more than what is open. It is kept as the customer’s credit, to use on another invoice or pay back.', { amount: FB.util.fmtAmt(excess) + ' ' + S.currency })) + (left ? FB.modal.warnings([fbT('Another invoice in this payment is only paid in part: check the amounts.')]) : ''),
      buttons: [{ label: fbT('Change the amount'), onClick: m => m.close() }, { label: fbT('Keep as credit'), primary: true, onClick: m => { m.close(); send({ date, acct, ref, fxRate, allocations, keepExcess: true }); } }] });
    return;
  }
  send({ date, acct, ref, fxRate, allocations });
}
function send({ date, acct, ref, fxRate, allocations, keepExcess }) {
  if (S.saving) return;
  S.saving = true;
  msg(fbT('Recording payment…'), '');
  const body = IN ? { action: 'payment.record', companyId: COMPANY, date, bankAccount: acct, allocations, keepExcess: keepExcess || undefined, reference: ref || undefined, fxRate: fxRate != null ? fxRate : undefined }
    : allocations.length === 1
    ? { action: 'payment.record', companyId: COMPANY, billId: allocations[0].billId, date, bankAccount: acct, amount: allocations[0].amount, reference: ref || undefined, fxRate: fxRate != null ? fxRate : undefined }
    : { action: 'payment.record', companyId: COMPANY, date, bankAccount: acct, allocations, reference: ref || undefined, fxRate: fxRate != null ? fxRate : undefined };
  apiAction(body.action, body).then(() => {
    localStorage.setItem('fb.payAccount.' + COMPANY, acct);
    S.done = true; UNSAVED.refresh();
    FB.status.next(IN ? fbT('Payment recorded: {amount} to {account}', { amount: FB.util.fmtAmt(S.total) + ' ' + S.currency, account: acct }) : fbT('Payment recorded: {amount} from {account}', { amount: FB.util.fmtAmt(S.total) + ' ' + S.currency, account: acct }));
    window.location.href = '/' + COMPANY + (IN ? '/receivables?tab=invoices' : '/payables?tab=bills');
  }).catch(e => { S.saving = false; msg(e.message, 'err'); });
}

const PAGE = document.getElementById('pn-save');
document.addEventListener('keydown', function (e) {
  // Esc leaves a field first, then the page (the same as the partner page).
  if (e.key !== 'Escape' || !PAGE.isConnected || document.querySelector('.fb-modal-overlay')) return;   // this page was left
  e.preventDefault();   // else the browser's own Esc (stop loading) cancels going back
  const a = e.target;   // where it was pressed: common.js may have left the field already
  if (a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.type !== 'checkbox') { a.blur(); return; }
  back();
});
// w records the payment (2026-12-01). The button said "Save (w)" but no key
// was bound; registered with FB.keys so ? help lists it. Never while typing
// in a field (w is a letter there).
if (window.FB && FB.keys) {
  FB.keys.register('payment-new', {
    active: function () { return !!document.getElementById('pn-save'); },
    bindings: [
      { key: 'w', mode: 'NORMAL', hint: 'record payment',
        when: function () { var a = document.activeElement; return !(a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.type !== 'checkbox'); },
        run: function () { submit(); } },
    ],
  });
}

// ── Pre-scope from a bill row's y (§2) ──────────────────────────────────────
if (presetBillId) {
  Promise.all([IN ? apiAction('invoice.get', { invoiceId: presetBillId }) : apiAction('bill.get', { billId: presetBillId }), allBillsLoaded]).then(([bill]) => {
    loadQualifying(bill.partner_name, presetBillId);
    OPENED.bills = billState(); UNSAVED.refresh();
    document.getElementById('pn-save').focus(); // the bill is chosen: Tab stays in the form
  }).catch(e => msg(IN ? fbT('Load error: {error}', { error: e.message }) : fbT('Could not load bill: {error}', { error: e.message }), 'err'));
} else {
  document.getElementById('pn-partner').focus();
}
})();
<\/script>
${layoutEnd()}
</body>
</html>`;
}

module.exports = { handlePaymentNewPage };
