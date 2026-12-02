'use strict';
/**
 * freeBooks — VAT return boxes per direction (receivables-spec §2, 2026-12-02).
 *
 * Sales and purchases under the same code go to different boxes: SE25 sales
 * net 05 / VAT 10, purchase VAT 48. Reverse charge on EU services: net 21,
 * self-assessed VAT 30, input VAT 48. Zero-rate sales (export) report their
 * net (36). 12 % sales net goes to 05 too. Payable = sales VAT − purchase VAT.
 *
 * Black-box over the action API and the report route on a throwaway server.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'VRB';
const OWNER = 'owner@vrb';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'VRB Test AB', jurisdiction: 'SE', currency: 'SEK',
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

async function vatReturn() {
  const r = await fetch(`${baseUrl}/api/${CO}/report?type=vat-return&start=${TD.startDate}&end=${TD.endDate}&format=csv`);
  assert.equal(r.status, 200);
  const text = await r.text();
  const boxes = {};
  for (const line of text.trim().split('\n').slice(1)) {
    const cols = line.split(',');
    const box = cols[0];
    const amount = Number(cols[cols.length - 1]);
    boxes[box] = Math.round(((boxes[box] || 0) + amount) * 100) / 100;
  }
  return boxes;
}

test('the SE pack has the new box maps and sales codes', async () => {
  const rows = await sql(baseUrl, srv.adminToken, `SELECT vat_code, report_box FROM vat_codes WHERE company_id = '${CO}'`);
  const m = Object.fromEntries(rows.map((r) => [r.vat_code, r.report_box]));
  assert.equal(m.SE25, '05,10/,48');
  assert.equal(m.SE12, '05,11/,48');
  assert.equal(m.SERC, ',30/21,48');
  assert.equal(m.SEEXP, '36/');
  assert.equal(m.SEEUS, '39/');
});

test('sales and purchases under one code land in their own boxes; RC and export too', async () => {
  // A bill: 1000 net SE25 → purchase VAT 250 in box 48 (not 05/10).
  const b = await call('bill.create', { bill: { partner_name: 'Acme AB', vendor_ref: 'VRB-1', date: TD.day20, due_date: TD.day25,
    currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '4010', amount: 1000, vat_code: 'SE25' }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  // A sale: 2000 net SE25 → 05: 2000, 10: 500.
  const s = await call('journal.post', { lines: [
    { date: TD.day21, account_code: '1510', debit: 2500, credit: 0, description: 'VRB sale' },
    { date: TD.day21, account_code: '3010', debit: 0, credit: 2000, vat_code: 'SE25', description: 'VRB sale' },
  ] });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  // A 12 % sale: 100 net → 05: +100, 11: 12.
  const s12 = await call('journal.post', { lines: [
    { date: TD.day21, account_code: '1510', debit: 112, credit: 0, description: 'VRB food' },
    { date: TD.day21, account_code: '3010', debit: 0, credit: 100, vat_code: 'SE12', description: 'VRB food' },
  ] });
  assert.equal(s12.status, 200, JSON.stringify(s12.body));
  // Export: 300 net, zero rate → 36: 300.
  const ex = await call('journal.post', { lines: [
    { date: TD.day22, account_code: '1510', debit: 300, credit: 0, description: 'VRB export' },
    { date: TD.day22, account_code: '3010', debit: 0, credit: 300, vat_code: 'SEEXP', description: 'VRB export' },
  ] });
  assert.equal(ex.status, 200, JSON.stringify(ex.body));
  // RC bill, EU services: 400 net → 21: 400, 30: 100, 48: +100.
  const rc = await call('bill.create', { bill: { partner_name: 'EU Soft GmbH', vendor_ref: 'VRB-RC', date: TD.day22, due_date: TD.day25,
    currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '4010', amount: 400, vat_code: 'SERC' }] } });
  assert.equal(rc.status, 200, JSON.stringify(rc.body));

  const boxes = await vatReturn();
  assert.equal(boxes['05'], 2100, JSON.stringify(boxes));
  assert.equal(boxes['10'], 500);
  assert.equal(boxes['11'], 12);
  assert.equal(boxes['36'], 300);
  assert.equal(boxes['21'], 400);
  assert.equal(boxes['30'], 100);
  assert.equal(boxes['48'], 350);
  assert.equal(boxes['UNASSIGNED'], undefined);

  // Voiding the bill takes its 250 out of 48 again.
  const v = await call('bill.void', { billId: b.body.data.billId });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  // The void is dated today; read the return over a range that includes it.
  const r = await fetch(`${baseUrl}/api/${CO}/report?type=vat-return&start=${TD.fyStart}&end=${TD.fyEnd}&format=csv`);
  const t = await r.text();
  const b48 = t.trim().split('\n').slice(1).filter((l) => l.startsWith('48,')).reduce((s, l) => s + Number(l.split(',').pop()), 0);
  assert.equal(Math.round(b48 * 100) / 100, 100, 'only the RC input VAT remains');
});
