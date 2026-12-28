'use strict';

function paymentsTabJS() {
  return `
// ========== PAYMENTS TAB — FB.list ==========
// Migrated off a hand-rolled fetch+innerHTML table (2026-09-11) — this page
// was revived after "every list in the app runs on FB.list" was already
// true everywhere else, and just never got moved onto it. Read-only
// register (payments are never hand-edited row-by-row — they're created via
// New Payment or bank-match settlement) plus one row action (void), which
// is exactly Inbox's Transactions-tab shape: editable:false + rowVerbs.
var PAYMENTS_THRESHOLD = 1000;

// AP Control drill-through ("Paid (126)" links here with ?billIds=id1,id2,...):
// read once at load so the very first paymentsList.load() below already asks
// for exactly the payments against that bill set — unconstrained by the
// global Period Selector's current date range, matching payables-bills.js's
// deepLinkBillIds for the same reason.
var deepLinkBillIds = (function () {
  try {
    var raw = new URLSearchParams(window.location.search).get('billIds');
    return raw ? raw.split(',').filter(Boolean) : null;
  } catch (e) { return null; }
})();

var paymentsList = FB.list.create({
  keysId: 'bank-payments',
  empty: function () { return esc(fbT('No payments in this period. Pay a bill from Payables or record a customer’s payment in Receivables; payments found on bank statements appear here once approved.')) + ' <a href="/' + COMPANY + '/payables">' + esc(fbT('Payables')) + ' →</a>'; },
  tbody: 'payments-tbody',
  companyId: function () { return COMPANY; },
  tree: false,
  canAdd: false,
  editable: function () { return false; },
  active: function () { var p = document.getElementById('tab-payments'); return !!(p && p.classList.contains('active')); },
  columns: [
    { field: 'date', sortable: true, filterType: 'date', label: 'Date',
      display: function (v) { return '<span style="white-space:nowrap" title="' + esc(String(v || '').slice(0, 10)) + '">' + FB.util.fmtDateShort(v) + '</span>'; } },
    { field: 'direction', sortable: true, filterType: 'list', label: 'Dir',
      display: function (v) { return '<span class="badge ' + (v === 'in' ? 'badge-success' : 'badge-warning') + '">' + esc(fbT(v === 'in' ? 'In' : 'Out')) + '</span>'; } },
    { field: 'partner_name', sortable: true, filterType: 'text', label: 'Partner', hint: 'partner',
      display: function (v, r) {
        if (!v) return '<span class="pe-ro">—</span>';
        return r.partner_id ? '<a class="ref-link" href="' + esc(partnerHref(r.partner_id, 'bank?tab=payments')) + '" data-onclick="event.stopPropagation()">' + esc(v) + '</a>' : esc(v);
      } },
    { field: 'vendor_ref', sortable: true, filterType: 'text', label: 'Bill or invoice',
      // Whole-row navigation doesn't map onto FB.list's row click (that's
      // reserved for edit-mode/fold), so this is a link-in-a-cell instead —
      // the same pattern Payables' Bills Reference column already uses to
      // reach a bill's own page.
      display: function (v, r) {
        if (!v) return '<span class="pe-ro">—</span>';
        if (r.invoice_id) return '<a href="/' + esc(COMPANY) + '/invoice/' + esc(encodeURIComponent(r.invoice_id)) + '" class="ref-link" data-onclick="event.stopPropagation()">' + esc(v) + '</a>';
        if (!r.bill_id) return esc(v);
        return '<a href="/' + esc(COMPANY) + '/bill/' + esc(r.bill_id) + '" class="ref-link" data-onclick="event.stopPropagation()">' + esc(v) + '</a>';
      } },
    { field: 'amount', sortable: true, align: 'right', filterType: 'amount', label: 'Amount',
      display: function (v, r) { return '<span class="amt"' + (r.voided ? ' style="color:var(--text-faint);text-decoration:line-through"' : '') + '>' + FB.util.fmtAmt(v) + '</span>'; } },
    { field: 'method', sortable: true, filterType: 'list', label: 'Method',
      display: function (v) {
        var cls = v === 'bank_match' ? 'badge-info' : (v === 'write_off' || v === 'bad_debt' ? 'badge-warning' : 'badge-neutral');
        var label = { bank_match: fbT('Bank Match'), write_off: fbT('Write-off'), bad_debt: fbT('Bad debt'), recovered: fbT('Paid after a bad debt'), credit_note: fbT('Credit used'), refund: fbT('Refund'), overpayment: fbT('Kept as credit') }[v] || fbT('Manual');
        return '<span class="badge ' + cls + '">' + label + '</span>';
      } },
    { field: 'reference', sortable: true, filterType: 'text', label: 'Reference',
      display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
    { field: 'status', sortable: true, filterType: 'list', label: 'Status',
      // Exceptions only (2026-12-10): a posted payment shows nothing; a
      // voided one is marked (neutral — settled history; no 🔒, since every
      // payment here is locked). The column stays: its filter is how voided
      // payments are shown.
      display: function (v) { return v === 'voided' ? '<span class="badge badge-neutral" title="' + esc(fbT('Voided — kept for the record')) + '">' + esc(fbT('Voided')) + '</span>' : ''; } },
  ],
  hint: 'Every payment and write-off, newest first. Voided payments are hidden; the Status filter (≡) shows them.',
  list: {
    action: 'payment.list',
    body: function () {
      // AP Control drill-through: pin to the explicit bill id set, no date
      // filter at all — the clicked "Paid" total's payments may fall outside
      // whatever range the global Period Selector currently has active.
      if (deepLinkBillIds) return { threshold: PAYMENTS_THRESHOLD, billIds: deepLinkBillIds, voided: true };
      var st = window.FB && FB.period ? FB.period.get() : {};
      // No page-specific Direction/Method/Voided toolbar — those columns are
      // already sortable/filterable (≡) via FB.list itself, so a bespoke
      // set of dropdowns duplicating that was redundant. voided:true always
      // fetches the full set (the server otherwise excludes voided_at rows
      // entirely); applyFilterExpr('status:posted') below hides them by
      // default client-side instead — same "hide noise by default, recover
      // via the column's own filter" doctrine as Inbox's rejected-proposals
      // default.
      return {
        threshold: PAYMENTS_THRESHOLD,
        dateFrom: st.start || '', dateTo: st.end || '',
        voided: true
      };
    },
    tooManyMessage: function (total) {
      return total.toLocaleString() + ' payments — narrow the date range above (Period Selector) or a filter to see this list.';
    },
    map: function (r) {
      return {
        _key: r.payment_id, payment_id: r.payment_id, bill_id: r.bill_id || '', invoice_id: r.invoice_id || '',
        date: r.date || '', direction: r.direction || '', partner_name: r.partner_name || '', partner_id: r.partner_id || '',
        vendor_ref: r.vendor_ref || '', amount: Number(r.amount) || 0,
        method: r.method || '', reference: r.reference || '',
        voided: !!r.voided_at, status: r.voided_at ? 'voided' : 'posted'
      };
    }
  },
  rowVerbs: [
    { key: 'x', label: 'void',
      when: function (row) { return !row.voided; },
      affordance: function () { return '<a class="chip chip-cancel" title="' + esc(fbT('Void')) + '" aria-label="' + esc(fbT('Void')) + '" data-act="verb:x">&#10005;</a>'; },
      run: function (api, row) { voidPaymentRow(row.payment_id); } }
  ]
});
// Default view: hide voided rows (same mechanism as Inbox's default
// status:proposed filter) — the Status column's own ≡ filter reveals them.
paymentsList.applyFilterExpr('status:posted');

function voidPaymentRow(paymentId) {
  FB.modal.open({
    title: fbT('Void this payment?'),
    body: fbT('A reversal journal entry will be created.'),
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: fbT('Void payment'), danger: true, onClick: function (api) {
          api.close();
          fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'payment.void', companyId: COMPANY, paymentId: paymentId }) })
            .then(function (r) { return r.json(); })
            .then(function (res) {
              var d = res.data || res;
              if (res.error || (d && d.error)) { FB.status.show(fbT('Void failed: {reason}', { reason: res.error || d.error }), true); return; }
              FB.status.show(fbT('Payment voided.'), false);
              paymentsList.load();
            })
            .catch(function (e) { FB.status.show(fbT('Error: {reason}', { reason: e.message }), true); });
        } }
    ]
  });
}
`;
}

module.exports = { paymentsTabJS };
