'use strict';
/**
 * freeBooks — periods and the Close Checklist (calendar review, 2026-12-07).
 *
 *   - period.upsert refuses a start after the end, an overlap, new dates on
 *     a locked period, and dates that leave entries outside every period; a
 *     request without a lock state keeps the current one;
 *   - period.save (bulk replace) is refused once a company has periods;
 *   - the closing-entry item fails when the result changed after closing,
 *     and closing again posts the adjustment;
 *   - the checklist has an Integrity item;
 *   - the VAT item passes only when the year's VAT returns are marked done;
 *   - the inbox item ignores suggestions dated after the year.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'CIT';
const OWNER = 'owner@cit';
const Y = String(Number(TD.fyStart.slice(0, 4)) - 1);
const FS = `${Y}-01-01`;
const FE = `${Y}-12-31`;
const NY = TD.fyStart.slice(0, 4);

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'CIT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: FS, fy_end: FE, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
  for (const [id, s, e] of [['FY' + Y, FS, FE], ['FY' + NY, TD.fyStart, TD.fyEnd]]) {
    const r = await api(baseUrl, 'period.upsert', { companyId: CO, userEmail: OWNER, period: { period_id: id, start_date: s, end_date: e } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const upsert = (period) => call('period.upsert', { period });
const check = async () => {
  const r = await call('period.close_check', { periodId: 'FY' + Y });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Object.fromEntries(r.body.data.items.map((i) => [i.id, i]));
};

test('period dates: the server refuses changes that break the books', async () => {
  const p = await call('journal.post', { lines: [
    { date: `${Y}-12-15`, account_code: '1930', debit: 100, credit: 0, description: 'CIT december' },
    { date: `${Y}-12-15`, account_code: '3040', debit: 0, credit: 100, description: 'CIT december' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));

  assert.equal((await upsert({ period_id: 'BAD', start_date: '2001-05-01', end_date: '2001-04-01' })).status, 400, 'start after end');
  const ov = await upsert({ period_id: 'OVL', start_date: `${Y}-06-01`, end_date: `${NY}-01-31` });
  assert.equal(ov.status, 409, 'overlap: ' + JSON.stringify(ov.body));
  const shrink = await upsert({ period_id: 'FY' + Y, start_date: FS, end_date: `${Y}-11-30` });
  assert.equal(shrink.status, 409, 'the December entry would fall outside every period');
  assert.match(shrink.body.error.message, /outside every period/);

  assert.equal((await upsert({ period_id: 'FY' + Y, start_date: FS, end_date: FE, locked: true })).status, 200);
  const moveLocked = await upsert({ period_id: 'FY' + Y, start_date: FS, end_date: `${Y}-12-30`, locked: true });
  assert.notEqual(moveLocked.status, 200, 'dates of a locked period');
  // No lock state in the request: the lock stays.
  assert.equal((await upsert({ period_id: 'FY' + Y, start_date: FS, end_date: FE })).status, 200);
  const st = await sql(baseUrl, srv.adminToken, `SELECT locked FROM periods WHERE company_id = '${CO}' AND period_name = 'FY${Y}'`);
  assert.equal(st[0].locked, true, 'still locked');
  assert.equal((await upsert({ period_id: 'FY' + Y, start_date: FS, end_date: FE, locked: false })).status, 200);

  const bulk = await call('period.save', { periods: [{ period_id: 'X', start_date: FS, end_date: FE }] });
  assert.equal(bulk.status, 409, 'bulk replace refused once periods exist');
  const n = await sql(baseUrl, srv.adminToken, `SELECT COUNT(*) AS n FROM periods WHERE company_id = '${CO}'`);
  assert.equal(Number(n[0].n), 2);
});

test('closing entry item: fails when the result changes after closing; closing again adjusts', async () => {
  let items = await check();
  assert.ok(items.integrity_ok, 'Integrity item present');
  assert.equal(items.integrity_ok.pass, true, items.integrity_ok.detail);
  assert.equal(items.year_closed.pass, false);

  const c1 = await call('period.close', { periodId: 'FY' + Y });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  items = await check();
  assert.equal(items.year_closed.pass, true, items.year_closed.detail);

  const late = await call('journal.post', { lines: [
    { date: `${Y}-12-20`, account_code: '5010', debit: 30, credit: 0, description: 'CIT late cost' },
    { date: `${Y}-12-20`, account_code: '1930', debit: 0, credit: 30, description: 'CIT late cost' },
  ] });
  assert.equal(late.status, 200, JSON.stringify(late.body));
  items = await check();
  assert.equal(items.year_closed.pass, false, 'result changed after closing');
  assert.match(items.year_closed.detail, /-30\.00 left to close/);
  assert.equal(items.year_closed.action && items.year_closed.action.key, 'close_year');

  const c2 = await call('period.close', { periodId: 'FY' + Y });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));
  assert.ok(!c2.body.data.already, 'an adjustment was posted');
  const adj = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, debit_home, credit_home, description FROM journal_entries WHERE company_id = '${CO}' AND batch_id = '${c2.body.data.batchId}' ORDER BY account_code`);
  assert.match(adj[0].description, /adjustment/);
  assert.equal(Number(adj.find((l) => l.account_code === '2099').debit_home), 30, 'the 30 loss moves to 2099');
  items = await check();
  assert.equal(items.year_closed.pass, true, items.year_closed.detail);
  const c3 = await call('period.close', { periodId: 'FY' + Y });
  assert.equal(c3.body.data.already, true);
});

test('VAT item: passes only when the year\'s VAT returns are marked done', async () => {
  let items = await check();
  assert.equal(items.vat_return_done.pass, false, items.vat_return_done.detail);
  const rem = await call('reminder.list', {});
  const vat = rem.body.data.reminders.filter((r) => r.period_id === 'FY' + Y && /^vat-return@/.test(r.reminder_id));
  assert.ok(vat.length > 0, 'VAT-return reminders for the year');
  for (const r of vat) {
    const d = await call('reminder.set_done', { reminderId: r.reminder_id, done: true });
    assert.equal(d.status, 200, JSON.stringify(d.body));
  }
  items = await check();
  assert.equal(items.vat_return_done.pass, true, items.vat_return_done.detail);
});

test('inbox item ignores suggestions dated after the year', async () => {
  const p = await call('journal.propose', { description: 'CIT next year', lines: [
    { date: `${NY}-01-10`, account_code: '5010', debit: 10, credit: 0, description: 'CIT next year' },
    { date: `${NY}-01-10`, account_code: '1930', debit: 0, credit: 10, description: 'CIT next year' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const items = await check();
  assert.equal(items.inbox_empty.pass, true, items.inbox_empty.detail);
});
