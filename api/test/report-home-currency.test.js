'use strict';
/**
 * freeBooks — Journal and Voucher Register report in home currency (2026-12-04).
 *
 * A foreign-currency line's debit/credit are in its own currency; the
 * reports showed those (and the Voucher Register summed them with home
 * lines). Both now read debit_home/credit_home like the GL; the Journal
 * keeps the original amount and rate for its hover.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'RHC';
const OWNER = 'owner@rhc';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'RHC Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

function embedded(html, name) {
  const m = html.match(new RegExp('var ' + name + ' = (\\[.*?\\]);\\n'));
  assert.ok(m, name + ' not found in page');
  return JSON.parse(m[1]);
}

test('a USD line shows its SEK amount in the Journal and Voucher Register', async () => {
  const r = await api(baseUrl, 'journal.post', { companyId: CO, userEmail: OWNER, lines: [
    { date: TD.day20, account_code: '1930', debit: 100, credit: 0, currency: 'USD', fx_rate: 10.5, description: 'RHC usd receipt' },
    { date: TD.day20, account_code: '3010', debit: 0, credit: 1050, description: 'RHC usd receipt' },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const q = `start=${TD.startDate}&end=${TD.endDate}&format=html`;
  const jl = embedded(await (await fetch(`${baseUrl}/api/${CO}/report?type=journal&${q}`)).text(), 'JL_ROWS');
  const usd = jl.find((l) => l.account_code === '1930' && l.description === 'RHC usd receipt');
  assert.ok(usd, JSON.stringify(jl));
  assert.equal(usd.debit, 1050, 'home amount');
  assert.equal(usd.fx_debit, 100, 'original amount for the hover');
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.fx_rate, 10.5);

  const vr = embedded(await (await fetch(`${baseUrl}/api/${CO}/report?type=voucher-register&${q}`)).text(), 'VR_ROWS');
  const v = vr.find((b) => b.description === 'RHC usd receipt');
  assert.ok(v, JSON.stringify(vr));
  assert.equal(v.total_debit, 1050);
  assert.equal(v.total_credit, 1050);
});
