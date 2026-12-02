'use strict';
/**
 * freeBooks — duplicate check for bills you enter yourself (2026-12-02).
 *
 * Exact (same vendor + invoice number + document type, not void) blocks
 * posting; drafts are allowed. Similar (same vendor, same net amount within
 * 7 days, different number) is reported by bill.duplicates as a warning.
 * Follows the dedup preference: exact blocks, fuzzy warns.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'DUP';
const OWNER = 'owner@dup';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'DUP Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.nextMonthId, start_date: TD.nextMonthStart, end_date: TD.nextMonthEnd } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const bill = (ref, amount, extra = {}) => ({
  partner_name: 'Acme AB', vendor_ref: ref, date: TD.day20, due_date: TD.day25, currency: 'SEK',
  ap_account: '2440', lines: [{ expense_account: '4010', amount }], ...extra,
});

test('posting the same vendor + invoice number twice is blocked; voiding the first allows it', async () => {
  const first = await call('bill.create', { bill: bill('INV-100', 500) });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await call('bill.create', { bill: bill(' inv-100 ', 700) });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.match(again.body.error.message, /already recorded/);
  // Another vendor may use the same number.
  const other = await call('bill.create', { bill: bill('INV-100', 500, { partner_name: 'Other AB' }) });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  // A credit note may carry the invoice's number (different document type).
  const cn = await call('bill.create', { bill: bill('INV-100', 100, { doc_type: 'credit_note' }) });
  assert.equal(cn.status, 200, JSON.stringify(cn.body));
  const v = await call('bill.void', { billId: first.body.data.billId });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const after = await call('bill.create', { bill: bill('INV-100', 700) });
  assert.equal(after.status, 200, 'allowed once the first is void: ' + JSON.stringify(after.body));
});

test('a duplicate draft can be saved, but not posted', async () => {
  await call('bill.create', { bill: bill('INV-200', 300) });
  const d = await call('bill.draft.save', { bill: bill('INV-200', 300) });
  assert.equal(d.status, 200, 'drafts are not blocked: ' + JSON.stringify(d.body));
  const pv = await call('bill.draft.preview', { billId: d.body.data.billId });
  assert.equal(pv.status, 200);
  assert.ok(pv.body.data.warnings.some((w) => /already recorded/.test(w)), 'preview warns: ' + JSON.stringify(pv.body.data.warnings));
  const p = await call('bill.draft.post', { billId: d.body.data.billId });
  assert.equal(p.status, 409, JSON.stringify(p.body));
});

test('bill.duplicates reports exact and similar matches', async () => {
  await call('bill.create', { bill: bill('INV-300', 1234.5) });
  const exact = await call('bill.duplicates', { bill: { partner_name: 'acme ab', vendor_ref: 'INV-300', net_amount: 1, date: TD.day20 } });
  assert.equal(exact.status, 200);
  assert.equal(exact.body.data.exact.length, 1);
  const similar = await call('bill.duplicates', { bill: { partner_name: 'Acme AB', vendor_ref: 'INV-301', net_amount: 1234.5, date: TD.day22 } });
  assert.equal(similar.body.data.exact.length, 0);
  assert.equal(similar.body.data.similar.length, 1, JSON.stringify(similar.body.data));
  assert.equal(similar.body.data.similar[0].vendor_ref, 'INV-300');
  const farOff = await call('bill.duplicates', { bill: { partner_name: 'Acme AB', vendor_ref: 'INV-302', net_amount: 1234.5, date: TD.nextMonthEnd } });
  assert.equal(farOff.body.data.similar.length, 0, 'outside 7 days: not similar');
  const otherAmount = await call('bill.duplicates', { bill: { partner_name: 'Acme AB', vendor_ref: 'INV-303', net_amount: 999, date: TD.day20 } });
  assert.equal(otherAmount.body.data.similar.length, 0);
});
