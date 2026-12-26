'use strict';
// Today is the date where the server runs, not in UTC (2026-12-27): a date
// typed just after midnight was refused as "in the future". One of the two
// time zones below always has another date than UTC.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api } = require('../test-utils/helpers');
const { today } = require('../src/dates');

test('today() is the local calendar date', () => {
  assert.equal(today(new Date(2026, 0, 5, 0, 1)), '2026-01-05');
  assert.equal(today(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
});

for (const TZ of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
  test(`${TZ}: today is accepted, tomorrow refused`, async () => {
    const srv = await startTestServer({ env: { TZ } });
    try {
      const at = (days) => new Date(Date.now() + days * 864e5).toLocaleDateString('sv-SE', { timeZone: TZ });
      const y = Number(at(0).slice(0, 4)), companyId = 'TZT';
      const call = async (action, body) => (await api(srv.baseUrl, action, { companyId, ...body })).body;
      await call('setup.add_company', { company: { company_id: companyId, company_name: 'T', jurisdiction: 'SE', vat_registered: true, fy_start: `${y}-01-01`, fy_end: `${y}-12-31` } });
      for (const n of [y - 1, y, y + 1]) await call('period.upsert', { period: { period_id: `FY${n}`, start_date: `${n}-01-01`, end_date: `${n}-12-31` } });
      const posted = await call('journal.post', { lines: [{ date: at(-2), account_code: '1930', debit: 1, credit: 0 }, { date: at(-2), account_code: '2081', debit: 0, credit: 1 }] });
      assert.ok(posted.ok, JSON.stringify(posted));
      const reverse = (reversalDate) => call('journal.reverse', { batchId: posted.data.batchId, reversalDate });
      assert.match(JSON.stringify(await reverse(at(1))), /in the future/);
      const done = await reverse(at(0));
      assert.ok(done.ok, JSON.stringify(done));
    } finally { await srv.cleanup(); }
  });
}
