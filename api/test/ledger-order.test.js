'use strict';
/** The General Ledger lists a day's entries as they were booked, line by line,
 *  so its running balance is the same every time (2026-12-26). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();
let srv;
before(async () => { srv = await startTestServer({ withAdminToken: true }); });
after(async () => { await srv.cleanup(); });

test('one day: vouchers in the order booked, each with its lines as entered', async () => {
  const call = async (action, body) => { const r = await api(srv.baseUrl, action, { companyId: 'ORD', ...body }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.data; };
  await call('setup.add_company', { company: { company_id: 'ORD', company_name: 'Ordning AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  await call('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  const want = [];
  const post = async (n, date) => {
    const own = [30, 10, 20].map((x) => n * 100 + x);   // three lines on the bank account, not sorted by amount
    want.push(...own);
    await call('journal.post', { description: `V${n}`, lines: [
      ...own.map((a) => ({ date, account_code: '1930', debit: a, credit: 0, description: 'in' })),
      { date, account_code: '3010', debit: 0, credit: own.reduce((x, y) => x + y), description: 'ut' }] });
  };
  for (let n = 1; n <= 12; n++) await post(n, TD.day20);
  const ledger = async () => (await sql(srv.baseUrl, srv.adminToken, `SELECT debit_home FROM gl('ORD', '${TD.startDate}', '${TD.endDate}') WHERE account_code = '1930' AND batch_id <> 'Opening Balance'`)).map((r) => Number(r.debit_home));
  for (let i = 0; i < 5; i++) assert.deepEqual(await ledger(), want);
  const cols = Object.keys((await sql(srv.baseUrl, srv.adminToken, `SELECT * FROM gl('ORD', '${TD.startDate}', '${TD.endDate}') LIMIT 1`))[0]);
  assert.ok(!cols.includes('line_no') && !cols.includes('booked_at'));
  const page = async () => (await (await fetch(`${srv.baseUrl}/api/ORD/report?type=gl&start=${TD.startDate}&end=${TD.endDate}`)).text()).replace(/nonce="[^"]*"/g, '');
  const first = await page();
  for (let i = 0; i < 5; i++) assert.equal(await page(), first);
});
