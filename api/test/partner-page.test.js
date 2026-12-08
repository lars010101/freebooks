'use strict';
/**
 * freeBooks — partner page and its save rules (2026-12-08).
 *
 *   - /partner/new and /partner/:id serve the page;
 *   - partner.upsert stores the new fields (org number, address, email,
 *     notes, revenue/AR accounts) and keeps optional fields a partial update
 *     doesn't send (the Vendors list's active toggle);
 *   - it refuses unknown accounts and currencies, odd terms and a bad email,
 *     and warns (never blocks) on a duplicate org number or similar name;
 *   - partner.get returns the partner with its bill counts;
 *   - a partner with bills can't be deleted.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'PPT';
const OWNER = 'owner@ppt';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'PPT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const full = {
  name: 'Kund & Leverantör AB', tax_id: '556677-8899', address: 'Storgatan 1\n111 22 Stockholm', email: 'ekonomi@kund.se',
  notes: 'Pays late in summer', default_currency: 'sek', payment_terms_days: 20,
  default_expense_account: '5010', default_ap_account: '2440', default_revenue_account: '3040', default_ar_account: '1510',
  bankgiro: '5050-1055', is_vendor: true, is_customer: true, is_active: true,
};

test('the page is served', async () => {
  const r = await fetch(`${baseUrl}/${CO}/partner/new`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /New partner/);
});

test('partner.upsert stores every field; a partial update keeps the optional ones', async () => {
  const s = await call('partner.upsert', { partner: full });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const id = s.body.data.partnerId;
  const g = await call('partner.get', { partnerId: id });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  const p = g.body.data;
  assert.equal(p.tax_id, '556677-8899');
  assert.equal(p.address, 'Storgatan 1\n111 22 Stockholm');
  assert.equal(p.email, 'ekonomi@kund.se');
  assert.equal(p.notes, 'Pays late in summer');
  assert.equal(p.default_currency, 'SEK', 'upper-cased');
  assert.equal(Number(p.payment_terms_days), 20);
  assert.equal(p.default_revenue_account, '3040');
  assert.equal(p.default_ar_account, '1510');
  assert.equal(p.bankgiro, '50501055');
  assert.equal(p.is_customer, true);
  assert.equal(Number(p.bill_count), 0);

  // The list's active toggle sends only the core fields.
  const t = await call('partner.upsert', { partner: { partner_id: id, name: full.name, default_currency: 'SEK', payment_terms_days: 20,
    default_expense_account: '5010', default_ap_account: '2440', is_vendor: true, is_customer: true, is_active: false } });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  const p2 = (await call('partner.get', { partnerId: id })).body.data;
  assert.equal(p2.is_active, false);
  assert.equal(p2.email, 'ekonomi@kund.se', 'kept');
  assert.equal(p2.address, full.address, 'kept');
  assert.equal(p2.default_revenue_account, '3040', 'kept');
  assert.equal(p2.bankgiro, '50501055', 'kept');
});

test('bad values are refused; duplicates warn', async () => {
  const bad = async (over) => (await call('partner.upsert', { partner: { name: 'X AB', ...over } })).status;
  assert.equal(await bad({ default_expense_account: '9999' }), 400, 'unknown account');
  assert.equal(await bad({ default_currency: 'XXX' }), 400, 'unknown currency');
  assert.equal(await bad({ payment_terms_days: 400 }), 400, 'terms');
  assert.equal(await bad({ payment_terms_days: 2.5 }), 400, 'whole days');
  assert.equal(await bad({ email: 'nope' }), 400, 'email');
  assert.equal(await bad({ bankgiro: '1234-5678' }), 400, 'bankgiro check digit');

  const dup = await call('partner.upsert', { partner: { name: 'Kund och Leverantör AB', tax_id: '5566778899' } });
  assert.equal(dup.status, 200, 'warns, never blocks');
  assert.ok(dup.body.data.warnings.some((w) => /same org\/VAT number/.test(w)), JSON.stringify(dup.body.data.warnings));
});

test('a partner with bills is kept', async () => {
  const s = await call('partner.upsert', { partner: { name: 'Billed Vendor AB' } });
  const id = s.body.data.partnerId;
  const b = await call('bill.create', { bill: { partner_name: 'Billed Vendor AB', partner_id: id, vendor_ref: 'PPT-1', date: TD.day20, due_date: TD.day25,
    currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '5010', amount: 100 }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const linked = await sql(baseUrl, srv.adminToken, `SELECT partner_id FROM bills WHERE company_id = '${CO}' AND bill_id = '${b.body.data.billId}'`);
  if (linked[0].partner_id !== id) await sql(baseUrl, srv.adminToken, `UPDATE bills SET partner_id = '${id}' WHERE company_id = '${CO}' AND bill_id = '${b.body.data.billId}'`);
  const g = await call('partner.get', { partnerId: id });
  assert.equal(Number(g.body.data.bill_count), 1);
  const d = await call('partner.delete', { partnerId: id });
  assert.notEqual(d.status, 200, JSON.stringify(d.body));
  assert.match(d.body.error.message, /deactivate/);
  const gone = await call('partner.upsert', { partner: { name: 'Unused Vendor AB' } });
  assert.equal((await call('partner.delete', { partnerId: gone.body.data.partnerId })).status, 200, 'an unused partner is deleted');
});
