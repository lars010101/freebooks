'use strict';
const { PARTNER_CELL_JS } = require('./doc-shared');
const { CUSTOMER_CREDIT_JS } = require('./customer-credit');

/**
 * Receivables → Invoices: the Bills list (payables-bills.js) for customer
 * invoices, with the invoice's number where a bill has the supplier's
 * reference. Read-only: Enter opens the invoice's page, Space unfolds its
 * lines, n makes a new one. Credit notes and overpayments stand here too, with
 * a minus: money the customer has coming.
 */
function invoicesTabJS() {
  return `
var today = FB.util.today();
var in7days = FB.util.isoDay(new Date(Date.now() + 7*24*3600*1000));
${PARTNER_CELL_JS}
${CUSTOMER_CREDIT_JS}
var fmtDateShort = FB.util.fmtDateShort;
function openInvoice(id, issue) { fbNavigate('/' + COMPANY + '/invoice/' + encodeURIComponent(id) + (issue ? '?issue=1' : '')); }
function isCredit(r) { return !!r && !!r.doc_type && r.doc_type !== 'invoice'; }
function hasOpen(r) { return r.status === 'issued' && r.outstanding > 0.005; }
function docLabel(r) { return r.doc_type === 'overpayment' ? fbT('Paid too much {date}', { date: FB.util.fmtDate(r.date) }) : r.doc_type === 'credit_note' ? fbT('Credit note {number}', { number: r.invoice_number }) : fbT('Invoice {number}', { number: r.invoice_number }); }
// What the dialogs need to know about a row.
function asDoc(r) { return { id: r._key, credit: isCredit(r), partner_id: r.partner_id, partner_name: r.partner_name, currency: r.currency, open: Math.round(r.outstanding * 100) / 100, label: docLabel(r) }; }
function afterCredit(text) { FB.status.show(text, false); invoiceLines = {}; invoicesList.load(); }
function useCreditOf(r) { useCustomerCredit(asDoc(r), afterCredit, function (e) { FB.status.show(e, true); }); }
function receivePayment(r) { fbNavigate('/' + COMPANY + '/payment/new?invoiceId=' + encodeURIComponent(r._key)); }
function rowOf(btn) { var tr = btn.closest('tr'); return tr && invoicesList.rowByKey(String(tr.dataset.key)); }
function _payClick(btn) { var r = rowOf(btn); if (r) { if (isCredit(r)) useCreditOf(r); else receivePayment(r); } }
function _writeOffClick(btn) { var r = rowOf(btn); if (r) writeOffCustomer(asDoc(r), afterCredit); }
function invoiceOverdue(r) { return !isCredit(r) && r.status === 'issued' && !!r.due_date && String(r.due_date).slice(0, 10) < today; }
function invoiceBadge(r) {
  if (r.status === 'draft') return '<span class="badge badge-neutral">' + esc(fbT('Draft')) + '</span>';
  if (isCredit(r)) return '<span class="badge ' + (hasOpen(r) ? 'badge-info' : 'badge-neutral') + '">' + esc(r.doc_type === 'overpayment' ? fbT('Overpaid') : fbT('Credit note')) + '</span>';
  if (invoiceOverdue(r)) return '<span class="badge badge-danger">🔒 ' + esc(fbT('Overdue')) + '</span>';
  if (r.bad_debt > 0.005) return '<span class="badge badge-warning">🔒 ' + esc(fbT('Bad debt')) + '</span>';
  if (r.status === 'paid') return '<span class="badge badge-success">🔒 ' + esc(fbT('Paid')) + '</span>';
  return '<span class="badge badge-info">🔒 ' + esc(fbT('Open')) + '</span>';
}
function invoiceStatusHint(r) {
  if (r.status === 'draft') return fbT('Not issued yet: no number and nothing booked.');
  if (isCredit(r)) return r.status === 'paid' ? fbT('Fully used.') : fbT('The customer’s credit: use it on an invoice, or pay it back (P).');
  if (invoiceOverdue(r)) return fbTn('{n} day overdue (due {date})|{n} days overdue (due {date})', Math.round((Date.parse(today) - Date.parse(String(r.due_date).slice(0, 10))) / 86400000), { date: FB.util.fmtDate(r.due_date) });
  if (r.bad_debt > 0.005) return fbT('{amount} written off as a bad debt.', { amount: FB.util.fmtAmt(r.bad_debt) + ' ' + r.currency });
  if (r.status === 'paid') return fbT('Fully settled.');
  return r.booked_at ? fbT('Issued and booked: waiting for payment.') : fbT('Issued, not booked yet (cash method): booked when it is paid.');
}
// What customers still owe, in the company's currency at each invoice's own rate.
function invoiceKpis(rows) {
  var sum = { outstanding: 0, overdue: 0, upcoming: 0 };
  rows.forEach(function (r) {
    if (!hasOpen(r)) return;
    var open = r.outstanding * (Number(r.fx_rate) || 1), due = String(r.due_date || '').slice(0, 10);
    if (isCredit(r)) { sum.outstanding -= open; return; }
    sum.outstanding += open;
    if (invoiceOverdue(r)) sum.overdue += open; else if (due && due <= in7days) sum.upcoming += open;
  });
  Object.keys(sum).forEach(function (k) { var el = document.getElementById('kpi-' + k); if (el) el.textContent = FB.util.fmtAmt(sum[k]); });
}

// The lines and VAT of an unfolded invoice, fetched the first time.
var invoiceLines = {};
function invoiceChildren(row) {
  var c = invoiceLines[row._key];
  if (c) return c;
  if (row.doc_type === 'overpayment') return (invoiceLines[row._key] = [{ _kind: 'note', description: fbT('Paid more than what was open. Not a document: it goes away if the payment is undone (Bank → Payments).') }]);
  invoiceLines[row._key] = [];
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'invoice.get', companyId: COMPANY, invoiceId: row._key }) })
    .then(function (r) { return r.json(); })
    .then(function (res) {
      var inv = res.data || {}, lines = inv.lines || [], vat = inv.vat || [];
      var mixed = lines.some(function (l) { return (l.vat_code || '') !== (lines[0].vat_code || ''); });
      invoiceLines[row._key] = lines.map(function (l) {
        var hasRow = vat.some(function (v) { return v.vat_code === l.vat_code; });
        return { _kind: 'line', description: l.description || '', amount: Number(l.amount) || 0, account: l.revenue_account || '', vat_code: l.vat_code || '', show_code: !!l.vat_code && (mixed || !hasRow) };
      }).concat(vat.map(function (v) { return { _kind: 'vat', vat_code: v.vat_code, amount: v.amount, description: v.vat_code + (v.description ? ': ' + v.description : '') }; }));
      if (!lines.length) invoiceLines[row._key] = [{ _kind: 'empty' }];
      if (document.getElementById('invoices-tbody')) invoicesList.render();
    }).catch(function () { delete invoiceLines[row._key]; });
  return invoiceLines[row._key];
}
function invoiceChildHtml(parent, c) {
  if (c._kind === 'note') return '<td colspan="9" class="child-desc" style="color:var(--text-muted)">' + esc(c.description) + '</td>';
  if (c._kind === 'empty') return '<td colspan="9" class="child-desc" style="color:var(--text-faint);font-style:italic">' + esc(fbT('No line items')) + '</td>';
  var vat = c._kind === 'vat', a = vat ? '' : FB.hint.account(c.account);
  var hint = vat ? FB.hint.vat(c.vat_code, 'sales') || c.description : c.description + (a ? '\\n' + fbT('Account {code}', { code: a }) : '');
  return '<td colspan="4" class="child-desc"' + (vat ? ' style="color:var(--text-muted);font-style:italic"' : '') + ' title="' + esc(hint) + '">' + esc(c.description)
    + (c.show_code ? '<span class="line-vat" style="color:var(--text-muted)" title="' + esc(FB.hint.vat(c.vat_code, 'sales')) + '">' + (c.description ? ' \\u00b7 ' : '') + esc(c.vat_code) + '</span>' : '') + '</td>'
    + '<td class="amt"' + (vat ? ' style="color:var(--text-muted)"' : '') + '>' + (c.amount || vat ? FB.util.fmtAmt((isCredit(parent) ? -1 : 1) * c.amount) : '') + '</td><td></td><td></td><td></td><td></td>';
}
function printInvoice(id) { fbNavigate('/' + COMPANY + '/invoice/' + encodeURIComponent(id) + '/print?back=list'); }
function _issueClick(btn) { var tr = btn.closest('tr'); if (tr && tr.dataset.key) openInvoice(tr.dataset.key, true); }

var _oneCcy = false;
function _applyCcy() {
  var tbl = document.getElementById('invoices-table');
  if (tbl) tbl.classList.toggle('single-ccy', _oneCcy && !(window.invoicesList && invoicesList.anyFilterActive && invoicesList.anyFilterActive()));
}

// From Aging and Control: exactly those invoices, whatever the period chosen.
var onlyInvoices = (new URLSearchParams(window.location.search).get('invoiceIds') || '').split(',').filter(Boolean);

var invoicesList = FB.list.create({
  keysId: 'invoices',
  empty: function () { return esc(fbT('No invoices here.')) + ' <a href="/' + COMPANY + '/invoice/new">' + esc(fbT('New invoice')) + '</a> ' + esc(fbT('(or press n)')); },
  active: function () { var el = document.getElementById('invoices-tbody'); return !!el && el.offsetParent !== null; },
  tbody: 'invoices-tbody',
  companyId: function () { return COMPANY; },
  onFocus: function () {},
  tree: true,
  columns: [
    { field: 'partner_name', type: 'text', sortable: true, filterType: 'text', hint: 'partner', cut: false, label: 'Customer', display: function (v, r) { return partnerCell(v || '', r.partner_id && partnerHref(r.partner_id, 'receivables?tab=invoices', true)); } },
    { field: 'date', type: 'date', sortable: true, filterType: 'date', display: function (v) { return '<span style="white-space:nowrap" title="' + esc(String(v || '').slice(0, 10)) + '">' + fmtDateShort(v) + '</span>'; } },
    { field: 'due_date', type: 'date', sortable: true, filterType: 'date', display: function (v, r) {
        var due = v ? String(v).slice(0, 10) : '', late = invoiceOverdue(r);
        return '<span style="white-space:nowrap" title="' + esc(late ? invoiceStatusHint(r) : due) + '"' + (late ? ' class="overdue-date"' : '') + '>' + fmtDateShort(due) + '</span>'; } },
    { field: 'invoice_number', type: 'text', sortable: true, filterType: 'text', label: 'Number', display: function (v, r) {
        if (r.doc_type === 'overpayment') return '<span class="pe-ro">—</span>';
        return '<a href="/' + esc(COMPANY) + '/invoice/' + esc(encodeURIComponent(r._key)) + '" class="ref-link" data-onclick="event.stopPropagation()">' + esc(v || '') + '</a>'; } },
    { field: 'amount', type: 'number', ro: 'always', sortable: true, filterType: 'amount', align: 'right', display: function (v, r) {
        var h = r.currency !== BASE_CURRENCY && Number(r.amount_home) ? FB.hint.money(Number(r.amount_home), r.fx_rate, BASE_CURRENCY) : '';
        return '<span class="amt"' + (h ? ' title="' + esc(h) + '"' : '') + '>' + FB.util.fmtAmt((isCredit(r) ? -1 : 1) * (v || 0)) + '</span>'; } },
    { field: 'outstanding', type: 'number', ro: 'always', sortable: true, filterType: 'amount', align: 'right', label: 'Balance', display: function (v, r) {
        return r.status === 'issued' ? '<span class="amt" title="' + esc(fbT(isCredit(r) ? 'Used {paid} of {amount}' : 'Paid {paid} of {amount}', { paid: FB.util.fmtAmt(r.amount_paid), amount: FB.util.fmtAmt(r.amount) })) + '">' + FB.util.fmtAmt((isCredit(r) ? -1 : 1) * (v || 0)) + '</span>' : '<span class="pe-ro">—</span>'; } },
    { field: 'currency', type: 'text', ro: 'always', sortable: true, filterType: 'list', hint: 'currency', display: function (v) { return '<span class="ccy-cell" style="font-size:0.75rem;color:var(--text-muted)">' + esc(v) + '</span>'; } },
    { field: 'status', type: 'text', ro: 'always', sortable: true, filterType: 'list', display: function (v, r) { return '<span title="' + esc(invoiceStatusHint(r)) + '">' + invoiceBadge(r) + '</span>'; } }
  ],
  rowAffordances: function (r) { return r.status === 'draft' ? '<a class="chip chip-ok row-afford" title="' + esc(fbT('Issue: see it first, then confirm')) + '" data-onclick="event.stopPropagation();_issueClick(this)">&#10003;</a>'
    : !hasOpen(r) ? '' : '<a class="chip chip-ok row-afford" title="' + esc(isCredit(r) ? fbT('Use the credit or pay it back') : fbT('Record payment')) + '" data-onclick="event.stopPropagation();_payClick(this)">&#10003;</a>'
      + (r.amount_paid > 0.005 || r.doc_type === 'overpayment' ? '<a class="chip row-afford" title="' + esc(fbT('Write off the remainder')) + '" data-onclick="event.stopPropagation();_writeOffClick(this)">&#8776;</a>' : ''); },
  rowVerbs: [{ key: 'o', label: 'printed invoice', when: function (r) { return !r._childOf && r.status !== 'draft' && r.doc_type !== 'overpayment'; },
    affordance: function () { return '<a class="chip" title="' + esc(fbT('Open the printed invoice')) + '" aria-label="' + esc(fbT('Open the printed invoice')) + '" data-act="verb:o">&#9113;</a>'; },
    run: function (api, r) { printInvoice(r._key); } }],
  newHint: 'new invoice',
  list: { action: 'invoice.list',
    body: function () { if (onlyInvoices.length) return { invoiceIds: onlyInvoices, threshold: FB.list.threshold }; var st = FB.period.get(); return { dateFrom: st.start || '', dateTo: st.end || '', threshold: FB.list.threshold }; },
    tooManyMessage: function (total) { return fbT('{n} invoices — narrow the date range above to see this list.', { n: total.toLocaleString() }); },
    map: function (i) {
      return { _key: i.invoice_id, partner_name: i.partner_name || '', date: i.date || '', due_date: i.due_date || '', invoice_number: i.invoice_number == null ? '' : String(i.invoice_number),
        amount: Number(i.amount) || 0, amount_paid: Number(i.amount_paid) || 0, outstanding: (Number(i.amount) || 0) - (Number(i.amount_paid) || 0), currency: i.currency || BASE_CURRENCY,
        doc_type: i.doc_type || 'invoice', status: i.status || '', amount_home: i.amount_home || 0, fx_rate: i.fx_rate || 0, booked_at: i.booked_at || null, bad_debt: Number(i.bad_debt) || 0, partner_id: i.partner_id || '' };
    } },
  children: invoiceChildren,
  childRowHtml: invoiceChildHtml,
  onLoaded: function (rows) {
    var ccys = {}; rows.forEach(function (r) { ccys[r.currency] = 1; });
    _oneCcy = rows.length > 0 && Object.keys(ccys).length === 1;
    _applyCcy(); invoiceKpis(rows);
  },
  onChrome: _applyCcy,
  extraBindings: function (api) {
    var row = function () { var r = api.focusedRow(); return r && r._childOf ? invoicesList.rowByKey(r._childOf) : r; };
    return [
      { key: 'P', mode: 'NORMAL', hint: 'record payment', when: function () { var r = row(); return !!r && hasOpen(r) && !isCredit(r); }, run: function () { receivePayment(row()); } },
      { key: 'P', mode: 'NORMAL', hint: 'use credit', when: function () { var r = row(); return !!r && hasOpen(r) && isCredit(r); }, run: function () { useCreditOf(row()); } },
      { key: 'x', mode: 'NORMAL', hint: 'credit', when: function () { var r = row(); return !!r && r.doc_type === 'invoice' && r.status !== 'draft'; }, run: function () { fbNavigate('/' + COMPANY + '/invoice/new?credits=' + encodeURIComponent(row()._key)); } },
      { key: 'W', mode: 'NORMAL', hint: 'write off', when: function () { var r = row(); return !!r && hasOpen(r); }, run: function () { writeOffCustomer(asDoc(row()), afterCredit); } }
    ];
  },
  onNew: function () { fbNavigate('/' + COMPANY + '/invoice/new'); },
  del: { action: 'invoice.draft.delete', body: function (r) { return { invoiceId: r._key }; },
    confirm: function (r) { return fbT('Delete the draft invoice to “{customer}”?', { customer: r.partner_name || '?' }); }, deleted: function () { return fbT('Draft deleted'); } },
  editable: function () { return false; },
  deletable: function (r) { return r.status === 'draft'; },
  openRow: function (r) {
    var d = r._childOf ? invoicesList.rowByKey(r._childOf) : r;
    if (!d || d.doc_type !== 'overpayment') openInvoice(r._childOf || r._key);
    else if (hasOpen(d)) useCreditOf(d);
    else FB.status.show(fbT('Fully used.'), false);
  }
});
FB.hint.load('account'); FB.hint.load('vat');
FB.hint.onReady(function (kind) { if ((kind === 'account' || kind === 'vat') && document.getElementById('invoices-tbody')) invoicesList.render(); });
FB.period.onChange(function () { if (document.getElementById('invoices-tbody')) { invoiceLines = {}; invoicesList.load(); } });
`;
}

module.exports = { invoicesTabJS };
