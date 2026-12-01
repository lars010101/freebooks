'use strict';
/**
 * freeBooks — reversals cancel their VAT in the VAT return (2026-12-01).
 *
 * generateVatReturn sums vat_amount_home / net_amount_home per VAT code, so
 * those fields are signed. reverseEntry used to copy them unchanged, so
 * voiding a bill (or reversing a journal entry) with VAT doubled it in the
 * return instead of cancelling it: 1,000 + 250 VAT posted then voided gave
 * 500 VAT and 2,000 net. Fixed in journal.js reverseEntry; migration 003
 * flips rows written before. docs/ap-credit-notes-spec.md §1.
 *
 * Black-box over the action API on a throwaway server + DuckDB.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'VRS';
const OWNER = 'owner@vrs';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'VRS Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  // The test month, plus the current month (voids and reversals are dated today).
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.nextMonthId, start_date: TD.nextMonthStart, end_date: TD.nextMonthEnd } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

// VAT return totals for one code across the fiscal year, read the same way
// the report does (vat.js), via the admin query so it runs on the test DB.
async function returnFor(code) {
  const rows = await sql(baseUrl, srv.adminToken,
    `SELECT COALESCE(SUM(net_amount_home), 0) AS net, COALESCE(SUM(vat_amount_home), 0) AS vat
     FROM journal_entries WHERE company_id = '${CO}' AND vat_code = '${code}'
       AND date >= '${TD.fyStart}' AND date <= '${TD.fyEnd}'`);
  return { net: Number(rows[0].net), vat: Number(rows[0].vat) };
}

test('voiding a bill with VAT nets its VAT and net to zero in the return', async () => {
  const b = await api(baseUrl, 'bill.create', { companyId: CO, userEmail: OWNER, bill: {
    partner_name: 'Acme AB', vendor_ref: 'VRS-1', date: TD.day20, due_date: TD.day25, currency: 'SEK',
    ap_account: '2440', lines: [{ expense_account: '4010', amount: 1000, vat_code: 'SE25' }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.deepEqual(await returnFor('SE25'), { net: 1000, vat: 250 }, 'before void');
  const v = await api(baseUrl, 'bill.void', { companyId: CO, userEmail: OWNER, billId: b.body.data.billId });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.deepEqual(await returnFor('SE25'), { net: 0, vat: 0 }, 'after void (was 2000 / 500)');
});

test('reversing a journal entry with VAT nets to zero; the reversal rows are negative', async () => {
  const before = await returnFor('SE25');
  const p = await api(baseUrl, 'journal.post', { companyId: CO, userEmail: OWNER, lines: [
    { date: TD.day21, account_code: '4010', debit: 400, credit: 0, vat_code: 'SE25', description: 'VRS JE' },
    { date: TD.day21, account_code: '2440', debit: 0, credit: 500, description: 'VRS JE' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const mid = await returnFor('SE25');
  // Net reaches the base box too (journal VAT lines carried net 0 until
  // 2026-12-01, so journal-posted VAT filled only the VAT box).
  assert.deepEqual({ net: mid.net - before.net, vat: mid.vat - before.vat }, { net: 400, vat: 100 });
  const r = await api(baseUrl, 'journal.reverse', { companyId: CO, userEmail: OWNER, batchId: p.body.data.batchId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await returnFor('SE25'), before, 'reversal cancels the entry');
  const rev = await sql(baseUrl, srv.adminToken,
    `SELECT vat_amount_home, net_amount_home FROM journal_entries
     WHERE company_id = '${CO}' AND source = 'reversal' AND vat_code = 'SE25' AND reverses = '${p.body.data.batchId}'`);
  assert.equal(rev.length, 1);
  assert.equal(Number(rev[0].vat_amount_home), -100);
  assert.equal(Number(rev[0].net_amount_home), -400);
});

test('a journal-posted sale fills both the base box and the VAT box', async () => {
  const before = await returnFor('SE25');
  const p = await api(baseUrl, 'journal.post', { companyId: CO, userEmail: OWNER, lines: [
    { date: TD.day22, account_code: '1930', debit: 1250, credit: 0, description: 'VRS sale' },
    { date: TD.day22, account_code: '3010', debit: 0, credit: 1000, vat_code: 'SE25', description: 'VRS sale' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const after = await returnFor('SE25');
  assert.deepEqual({ net: after.net - before.net, vat: after.vat - before.vat }, { net: 1000, vat: 250 });
});
