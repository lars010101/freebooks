'use strict';
/**
 * The dialogs for a customer's credit (a credit note, or what was paid too
 * much) and for closing a small remainder: the same on the invoice's page and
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

/** Money paid back to the customer. */
function refundCustomerCredit(d, done, note) {
  var e = FB.util.esc, star = ' ' + FB.util.reqStar();
  ccApi('coa.list', {}).then(function (accounts) {
    var banks = (accounts || []).filter(function (a) { return a.cf_category === 'Cash' && a.is_active !== false; }), usual = null;
    try { usual = localStorage.getItem('fb.payAccount.' + COMPANY); } catch (x) {}
    if (!banks.some(function (a) { return a.account_code === usual; })) usual = (banks.filter(function (a) { return a.default_role === 'Cash'; })[0] || banks[0] || {}).account_code;
    FB.modal.open({
      title: fbT('Pay back the customer’s credit'),
      body: (note ? '<p>' + e(note) + '</p>' : '') + '<p>' + e(d.label) + ': <b>' + e(ccMoney(d.open, d)) + '</b></p><p>' + e(fbT('Records money you have paid back from the bank. freeBooks does not make the payment.')) + '</p>'
        + '<div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">'
        + '<label for="cr-date">' + e(fbT('Date')) + star + '</label><input type="date" id="cr-date" value="' + FB.util.today() + '">'
        + '<label for="cr-bank">' + e(fbT('Bank account')) + star + '</label><select id="cr-bank">' + banks.map(function (a) { return '<option value="' + e(a.account_code) + '"' + (a.account_code === usual ? ' selected' : '') + '>' + e(a.account_code + ' ' + (a.account_name || '')) + '</option>'; }).join('') + '</select>'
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

/** A small remainder closed without money. The limit is checked by the server. */
function writeOffCustomer(d, done) {
  FB.modal.open({
    title: fbT('Write off the remainder?'),
    body: FB.util.esc(d.label) + ': <b>' + FB.util.esc(ccMoney(d.open, d)) + '</b><p>' + FB.util.esc(d.credit ? fbT('Booked as rounding income: the customer’s credit is closed.') : fbT('Booked as a rounding loss: the invoice is closed as paid. VAT is not changed.')) + '</p>',
    buttons: [
      { label: fbT('Cancel'), onClick: function (m) { m.close(); } },
      { label: fbT('Write off'), danger: true, onClick: function (m) { ccRun(m, 'invoice.write_off', { invoiceId: d.id }, done, function (r) { return fbT('{amount} written off.', { amount: ccMoney(r.amount, d) }); }); } }
    ]
  });
}
`;
module.exports = { CUSTOMER_CREDIT_JS };
