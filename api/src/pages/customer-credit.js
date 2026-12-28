'use strict';
/**
 * The dialogs for a customer's credit (a credit note, or what was paid too
 * much), for closing a small remainder and for bad debts: the same on the invoice's page and
 * in the Receivables list. `d` is {id, credit, partner_id, partner_name,
 * currency, open, label}; `done(message)` runs when something was booked.
 */
const CUSTOMER_CREDIT_JS = `
function ccApi(action, payload) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, payload)) })
    .then(function (r) { return r.json(); }).then(function (res) { if (res && res.ok === false) throw new Error(res.error); return res.data !== undefined ? res.data : res; });
}
function ccMoney(n, d) { return FB.util.fmtAmt(n) + ' ' + d.currency; }
// Books it and closes the dialog; a refusal is shown in the dialog.
function ccRun(m, action, body, done, say) {
  if (m.busy) return; m.busy = true;
  ccApi(action, body).then(function (r) { m.close(); done(say(r)); }).catch(function (e) { m.busy = false; m.error(e.message); });
}
var ccLeft = function (r, d) { return r.openCredit > 0.005 ? ' ' + fbT('{amount} is left.', { amount: ccMoney(r.openCredit, d) }) : ''; };

/** Use the credit on the customer's open invoices, oldest due date first. */
function useCustomerCredit(d, done, failed) {
  var e = FB.util.esc;
  ccApi('invoice.list', { partnerId: d.partner_id, status: 'issued', threshold: 5000 }).then(function (r) {
    var list = (r.data || []).filter(function (i) { return i.doc_type === 'invoice' && i.currency === d.currency && i.amount - i.amount_paid > 0.005; })
      .sort(function (a, b) { return String(a.due_date).localeCompare(String(b.due_date)); });
    if (!list.length) { refundCustomerCredit(d, done, fbT('{customer} has no open invoice in {currency} to use it on.', { customer: d.partner_name, currency: d.currency })); return; }
    var left = d.open;
    FB.modal.open({
      title: fbT('Use the customer’s credit'),
      body: '<p>' + e(d.label) + ': <b>' + e(ccMoney(d.open, d)) + '</b></p><style>.cc-table { width:100%; border-collapse:collapse; } .cc-table th, .cc-table td { padding:4px 6px; border-bottom:1px solid var(--border); text-align:left; } .cc-table .amt { text-align:right; } .cc-table input { width:110px; text-align:right; padding:4px 6px; border:1px solid var(--border); border-radius:3px; background:var(--surface); color:var(--text); font:inherit; }</style><table class="cc-table"><thead><tr><th>' + e(fbT('Invoice')) + '</th><th>' + e(fbT('Due')) + '</th><th class="amt">' + e(fbT('Balance')) + '</th><th class="amt">' + e(fbT('Use')) + '</th></tr></thead><tbody>'
        + list.map(function (i) {
          var open = Math.round((i.amount - i.amount_paid) * 100) / 100, use = Math.min(open, left); left = Math.round((left - use) * 100) / 100;
          return '<tr><td>' + e(i.invoice_number) + '</td><td>' + e(FB.util.fmtDate(i.due_date)) + '</td><td class="amt">' + FB.util.fmtAmt(open) + '</td><td class="amt"><input type="number" step="0.01" min="0" class="cc-use" data-invoice="' + e(i.invoice_id) + '" aria-label="' + e(fbT('Use on invoice {number}', { number: i.invoice_number })) + '" value="' + (use > 0 ? use.toFixed(2) : '') + '"></td></tr>';
        }).join('') + '</tbody></table>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
        { label: fbT('Pay it back instead…'), onClick: function (m) { m.close(); refundCustomerCredit(d, done); } },
        { label: fbT('Use credit'), primary: true, onClick: function (m) {
          var a = Array.prototype.map.call(document.querySelectorAll('.cc-use'), function (i) { return { invoiceId: i.dataset.invoice, amount: Number(i.value) || 0 }; }).filter(function (x) { return x.amount > 0; });
          if (!a.length) { m.error(fbT('Enter an amount on at least one invoice.')); return; }
          ccRun(m, 'invoice.credit.apply', { creditId: d.id, allocations: a }, done, function (r) { return fbT('{amount} used.', { amount: ccMoney(r.applied, d) }) + ccLeft(r, d); });
        } }
      ]
    });
  }).catch(function (x) { failed(x.message); });
}

/** The bank accounts as options, the one last used chosen. */
function ccBanks(then) {
  var e = FB.util.esc;
  ccApi('coa.list', {}).then(function (accounts) {
    var banks = (accounts || []).filter(function (a) { return a.cf_category === 'Cash' && a.is_active !== false; }), usual = null;
    try { usual = localStorage.getItem('fb.payAccount.' + COMPANY); } catch (x) {}
    if (!banks.some(function (a) { return a.account_code === usual; })) usual = (banks.filter(function (a) { return a.default_role === 'Cash'; })[0] || banks[0] || {}).account_code;
    then(banks.map(function (a) { return '<option value="' + e(a.account_code) + '"' + (a.account_code === usual ? ' selected' : '') + '>' + e(a.account_code + ' ' + (a.account_name || '')) + '</option>'; }).join(''));
  });
}

/** Money paid back to the customer. */
function refundCustomerCredit(d, done, note) {
  var e = FB.util.esc, star = ' ' + FB.util.reqStar();
  ccBanks(function (options) {
    FB.modal.open({
      title: fbT('Pay back the customer’s credit'),
      body: (note ? '<p>' + e(note) + '</p>' : '') + '<p>' + e(d.label) + ': <b>' + e(ccMoney(d.open, d)) + '</b></p><p>' + e(fbT('Records money you have paid back from the bank. freeBooks does not make the payment.')) + '</p>'
        + '<div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">'
        + '<label for="cr-date">' + e(fbT('Date')) + star + '</label><input type="date" id="cr-date" value="' + FB.util.today() + '">'
        + '<label for="cr-bank">' + e(fbT('Bank account')) + star + '</label><select id="cr-bank">' + options + '</select>'
        + '<label for="cr-amount">' + e(fbT('Amount ({ccy})', { ccy: d.currency })) + star + '</label><input type="number" step="0.01" min="0" id="cr-amount" value="' + d.open.toFixed(2) + '"></div>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
        { label: fbT('Record refund'), primary: true, onClick: function (m) {
          var v = function (id) { return document.getElementById(id).value; }, body = { creditId: d.id, date: v('cr-date'), bankAccount: v('cr-bank'), amount: Number(v('cr-amount')) || 0 };
          if (!body.date || !body.bankAccount || !(body.amount > 0)) { m.error(fbT('Enter a date, a bank account and an amount above zero.')); return; }
          ccRun(m, 'invoice.credit.refund', body, done, function (r) { return fbT('Refund of {amount} recorded.', { amount: ccMoney(r.refunded, d) }) + ccLeft(r, d); });
        } }
      ]
    });
  });
}

/** What is left won't be paid: a small remainder is rounding, more is a bad debt. */
function writeOffCustomer(d, done, failed) {
  if (d.credit) { writeOffRest(d, done); return; }
  ccApi('invoice.bad_debt', { invoiceId: d.id, dryRun: true }).then(function (r) { if (r.small) writeOffRest(d, done, r); else badDebtDialog(d, done, r); })
    .catch(function (e) { (failed || function (m) { FB.status.show(m, true); })(e.message); });
}
/** A small remainder closed without money. The limit is checked by the server. */
function writeOffRest(d, done, bad) {
  FB.modal.open({
    title: fbT('Write off the remainder?'),
    body: FB.util.esc(d.label) + ': <b>' + FB.util.esc(ccMoney(d.open, d)) + '</b><p>' + FB.util.esc(d.credit ? fbT('Booked as rounding income: the customer’s credit is closed.') : fbT('Booked as a rounding loss: the invoice is closed as paid. VAT is not changed.')) + '</p>',
    buttons: [{ label: fbT('Cancel'), onClick: function (m) { m.close(); } }]
      .concat(bad ? [{ label: fbT('The customer can’t pay…'), onClick: function (m) { m.close(); badDebtDialog(d, done, bad); } }] : [])
      .concat([{ label: fbT('Write off'), danger: true, onClick: function (m) { ccRun(m, 'invoice.write_off', { invoiceId: d.id }, done, function (r) { return fbT('{amount} written off.', { amount: ccMoney(r.amount, d) }); }); } }])
  });
}
/** An invoice the customer will never pay. r: what it would book, and the country's conditions. */
function badDebtDialog(d, done, r) {
  var e = FB.util.esc, star = ' ' + FB.util.reqStar(), home = { currency: r.home };
  FB.modal.open({
    title: fbT('Write off as a bad debt'),
    body: '<p>' + e(d.label) + ': <b>' + e(ccMoney(d.open, d)) + '</b></p>'
      + (r.neverBooked ? '<p>' + e(fbT('Cash method: the unpaid part was never booked as a sale and no VAT was reported on it. The invoice is closed and nothing is booked.')) + '</p>'
        : (r.conditions ? '<p><small>' + e(r.conditions) + '</small></p>' : ''))
      + '<div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">'
      + '<label for="bd-date">' + e(fbT('Loss confirmed on')) + star + '</label><input type="date" id="bd-date" value="' + FB.util.today() + '">'
      + '<label for="bd-reason">' + e(fbT('What shows it')) + star + '</label><input type="text" id="bd-reason" maxlength="200" placeholder="' + e(fbT('e.g. bankruptcy, decision and date')) + '"></div>'
      + (r.neverBooked ? '' : '<div id="bd-voucher">' + FB.util.voucherTables(r.vouchers) + '</div>' + (r.vat ? '<p><small>' + e(fbT('VAT of {amount} is taken back in the VAT return for that day.', { amount: ccMoney(r.vat, home) })) + '</small></p>' : '')),
    buttons: [
      { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
      { label: fbT('Write off'), danger: true, onClick: function (m) {
        var body = { invoiceId: d.id, date: document.getElementById('bd-date').value, reason: document.getElementById('bd-reason').value.trim() };
        if (!body.date || !body.reason) { m.error(fbT('Enter the date and what shows that the customer can’t pay.')); return; }
        ccRun(m, 'invoice.bad_debt', body, done, function (x) { return fbT('{amount} written off as a bad debt.', { amount: ccMoney(x.amount, d) }); });
      } }
    ]
  });
  var f = document.getElementById('bd-reason'); if (f) f.focus();
  // The voucher shown has the date above it.
  var day = document.getElementById('bd-date');
  day.addEventListener('change', function () {
    var box = document.getElementById('bd-voucher'), asked = day.value;
    if (!box || !asked) return;
    ccApi('invoice.bad_debt', { invoiceId: d.id, date: asked, dryRun: true }).then(function (x) { if (day.value === asked) box.innerHTML = FB.util.voucherTables(x.vouchers); })
      .catch(function (e) { box.textContent = e.message; });
  });
}
/** Money after all for an invoice written off as a bad debt. d.lost: what is left of it. */
function recoverBadDebt(d, done) {
  var e = FB.util.esc, star = ' ' + FB.util.reqStar();
  ccBanks(function (options) {
    FB.modal.open({
      title: fbT('The customer paid after all'),
      body: '<p>' + e(d.label) + ': <b>' + e(ccMoney(d.lost, d)) + '</b> ' + e(fbT('written off as a bad debt')) + '</p><p>' + e(fbT('Booked as income, and VAT that was taken back is reported again for the part that is paid.')) + '</p>'
        + '<div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">'
        + '<label for="cr-date">' + e(fbT('Date')) + star + '</label><input type="date" id="cr-date" value="' + FB.util.today() + '">'
        + '<label for="cr-bank">' + e(fbT('Bank account')) + star + '</label><select id="cr-bank">' + options + '</select>'
        + '<label for="cr-amount">' + e(fbT('Amount ({ccy})', { ccy: d.currency })) + star + '</label><input type="number" step="0.01" min="0" id="cr-amount" value="' + d.lost.toFixed(2) + '"></div>',
      buttons: [
        { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
        { label: fbT('Record payment'), primary: true, onClick: function (m) {
          var v = function (id) { return document.getElementById(id).value; }, body = { invoiceId: d.id, date: v('cr-date'), bankAccount: v('cr-bank'), amount: Number(v('cr-amount')) || 0 };
          if (!body.date || !body.bankAccount || !(body.amount > 0)) { m.error(fbT('Enter a date, a bank account and an amount above zero.')); return; }
          ccRun(m, 'invoice.bad_debt.recover', body, done, function (r) { return fbT('Payment of {amount} recorded.', { amount: ccMoney(r.amount, d) }); });
        } }
      ]
    });
  });
}
`;
module.exports = { CUSTOMER_CREDIT_JS };
