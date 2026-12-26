'use strict';
/**
 * The Swedish and Singapore packs (2026-12-26): every tax code reaches its
 * boxes, due dates and tax follow the authority's rules, and a company created
 * before a code was added can get it.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql } = require('../test-utils/helpers');
const { dueDate } = require('../src/due-dates');

const y = new Date().getUTCFullYear() - 1, S = `${y}-01-01`, E = `${y}-12-31`;
let srv;
const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
const act = async (companyId, action, body = {}, status = 200) => {
  const r = await api(srv.baseUrl, action, { companyId, ...body });
  assert.equal(r.status, status, `${action}: ${JSON.stringify(r.body)}`);
  return status === 200 ? r.body.data : r.body.error.message;
};
const company = (id, jurisdiction, more) => act(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id, jurisdiction, vat_registered: true, fy_start: S, fy_end: E, ...more } });
const post = (co, lines) => act(co, 'journal.post', { lines: lines.map(([account_code, debit, credit, vat_code]) => ({ date: `${y}-05-10`, account_code, debit, credit, description: 'x', ...(vat_code ? { vat_code } : {}) })) });
const vatReturn = async (co) => {
  const r = await fetch(`${srv.baseUrl}/api/${co}/report?type=vat-return&start=${S}&end=${E}&format=csv`);
  const boxes = {};
  for (const line of (await r.text()).trim().split('\n').slice(1)) { const c = line.split(','); boxes[c[0]] = Math.round(((boxes[c[0]] || 0) + Number(c.at(-1))) * 100) / 100; }
  return boxes;
};
const vatFile = async (co, start, end) => (await fetch(`${srv.baseUrl}/api/${co}/vat/file?start=${start}&end=${end}&check=1`, { headers: { Authorization: 'Bearer ' + srv.adminToken } })).json();

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await company('SEAB', 'SE', { tax_id: '556677-8899' });
  await company('SGPL', 'SG', { tax_id: '201912345K' });
});
after(async () => { await srv.cleanup(); });

test('Sweden: import, domestic reverse charge, 6 % and the rarer sales reach their boxes', async () => {
  const buy = (code, net) => post('SEAB', [['4010', net, 0, code], ['1930', 0, net]]);
  await buy('SEIMP', 1000); await buy('SEIMP12', 100); await buy('SEIMP6', 50);
  await buy('SERCDG', 200); await buy('SERCDS', 400); await buy('SERC6', 300);
  await buy('SETRI', 70);
  await post('SEAB', [['1930', 80, 0], ['3010', 0, 80, 'SETRI']]);
  await post('SEAB', [['1930', 900, 0], ['3040', 0, 900, 'SESRC']]);
  await post('SEAB', [['1930', 2500, 0], ['3040', 0, 2000, 'SERENT']]);
  const b = await vatReturn('SEAB');
  assert.deepEqual(b, { '08': 2000, 10: 500, 20: 300, 23: 200, 24: 400, 30: 150, 32: 18, 37: 70, 38: 80, 41: 900, 48: 433, 50: 1150, 60: 250, 61: 12, 62: 3 });
  const file = await vatFile('SEAB', S, E);
  assert.equal(file.payable.amount, 500, JSON.stringify(file));
  assert.ok(file.warnings.some((w) => /EU sales list/.test(w)), 'box 38 also goes in the EU sales list');
});

test('Sweden: no word of the EU sales list without sales to other EU countries', async () => {
  await company('SEUT', 'SE', { tax_id: '556677-8899' });
  await post('SEUT', [['1930', 1250, 0], ['3040', 0, 1000, 'SE25']]);
  assert.deepEqual((await vatFile('SEUT', S, E)).warnings, []);
});

test('Singapore: reverse charge reaches boxes 1, 5, 6, 7 and 14, on a voucher and a bill', async () => {
  await post('SGPL', [['7090', 1000, 0, 'SGRC'], ['1020', 0, 1000]]);
  await act('SGPL', 'bill.create', { bill: { partner_name: 'Cloud Inc', vendor_ref: 'C1', date: `${y}-05-11`, due_date: `${y}-06-11`, currency: 'SGD', ap_account: '2100', lines: [{ expense_account: '7090', amount: 500, vat_code: 'SGRC' }] } });
  await post('SGPL', [['1020', 2180, 0], ['4010', 0, 2000, 'SG9']]);
  assert.deepEqual(await vatReturn('SGPL'), { 1: 3500, 5: 1500, 6: 315, 7: 135, 14: 1500 });
});

test('Singapore: due dates, also after a month of 30 days', async () => {
  const end = (f, d) => dueDate(require(`../../db/jurisdictions/SG/filings/${f}.json`).due, d);
  assert.equal(end('gst-return', '2026-06-30'), '2026-07-31');
  assert.equal(end('gst-return', '2026-12-31'), '2027-01-31');
  assert.equal(end('eci', '2025-06-30'), '2025-09-30');
  assert.equal(end('income-tax', '2025-06-30'), '2026-11-30');
  assert.equal(end('income-tax', '2025-12-31'), '2026-11-30');
  assert.equal(end('annual-report', '2025-06-30'), '2026-01-31');
  const { reminders } = await act('SGPL', 'reminder.list');
  assert.equal(reminders.filter((r) => /GST return/.test(r.label)).length, 4, 'every quarter, unless told otherwise');
  assert.equal(reminders.filter((r) => /Form C-S/.test(r.label)).length, 1);
});

test('Singapore: the tax suggested has the partial exemption', async () => {
  const [p] = await db(`SELECT period_name FROM periods WHERE company_id = 'SGPL'`);
  const book = async (profit) => { const [r] = await db(`SELECT SUM(credit_home - debit_home) AS n FROM journal_entries je JOIN accounts a USING (company_id, account_code) WHERE company_id = 'SGPL' AND a.account_type IN ('Revenue', 'Expense', 'Cost of Sales')`);
    const more = profit - Number(r.n); await post('SGPL', [['1020', more, 0], ['4010', 0, more, 'SGOSR']]); };
  const tax = async () => (await act('SGPL', 'period.close_check', { periodId: p.period_name })).items.find((i) => i.id === 'tax_booked').action;
  await book(100000);
  assert.equal((await tax()).suggested, 8075, '(100 000 − 7 500 − 45 000) × 17 % = 8 075');
  await book(300000.5);
  const a = await tax();
  assert.equal(a.suggested, 33575, '(300 000 − 102 500) × 17 %');
  assert.equal(a.percent, 11.19); assert.match(a.note, /start-up exemption/);
});

test('a company from before gets the codes the pack has gained, and only those', async () => {
  await db(`DELETE FROM vat_codes WHERE company_id = 'SEUT' AND vat_code IN ('SEIMP', 'SERCDS', 'SERC6')`);
  await db(`DELETE FROM accounts WHERE company_id = 'SEUT' AND account_code IN ('2615', '2647', '2634')`);
  await db(`INSERT INTO accounts (company_id, account_code, account_name, account_type, is_active, effective_from) VALUES ('SEUT', '2634', 'Something of ours', 'Asset', true, '${S}')`);
  await db(`UPDATE vat_codes SET description = 'Ours' WHERE company_id = 'SEUT' AND vat_code = 'SE25'`);
  const want = { codes: ['SERCDS', 'SEIMP'], accounts: ['2647', '2615'], skipped: ['SERC6'] };
  assert.deepEqual(await act('SEUT', 'vat.codes.missing'), want);
  assert.equal((await db(`SELECT count(*) AS n FROM vat_codes WHERE company_id = 'SEUT' AND vat_code = 'SEIMP'`))[0].n, 0, 'listing changes nothing');
  assert.deepEqual(await act('SEUT', 'vat.codes.add_missing'), want);
  assert.deepEqual((await act('SEUT', 'vat.codes.missing')).codes, []);
  assert.equal((await db(`SELECT description FROM vat_codes WHERE company_id = 'SEUT' AND vat_code = 'SE25'`))[0].description, 'Ours');
  await post('SEUT', [['4010', 100, 0, 'SEIMP'], ['1930', 0, 100]]);
  assert.equal((await vatReturn('SEUT'))['60'], 25);
});

test('a filing the pack has gained is not asked for in years long past', async () => {
  const old = y - 3;
  await act('SGPL', 'period.upsert', { period: { period_id: `FY${old}`, start_date: `${old}-01-01`, end_date: `${old}-12-31` } });
  await db(`INSERT INTO reminders (reminder_id, company_id, source, label, authority, due_date, period_id, done, created_at) VALUES ('annual-report@FY${old}', 'SGPL', 'system', 'Annual Report', 'ACRA', NULL, 'FY${old}', false, now())`);
  const mine = (await act('SGPL', 'reminder.list')).reminders.filter((r) => r.period_id === `FY${old}`);
  assert.deepEqual(mine.map((r) => [r.reminder_id, String(r.due_date).slice(0, 10)]), [[`annual-report@FY${old}`, `${old + 1}-07-31`]], 'the one it had gets its date');
});
