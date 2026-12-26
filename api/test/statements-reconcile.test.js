'use strict';
/**
 * freeBooks — financial statements reconcile (reports review, 2026-12-07).
 *
 * One Swedish company, one year: a share-capital injection in cash, a bonus
 * issue from retained earnings (no cash), a sale, a cost, a dividend paid,
 * and the year-end closing entry (8999 ↔ 2099). Then:
 *   - the pack's bank account is a Cash account (the Bank page lists it);
 *   - the cash flow statement reconciles: Net Change = Cash End − Cash Start,
 *     the closing entry is left out, the bonus issue shows as a non-cash pair,
 *     and Financing carries only the cash part of the share capital;
 *   - with the year still open, the balance sheet carries the unclosed result
 *     as an Equity row and balances (screen and CSV), the equity statement
 *     closes at the balance sheet's Total Equity, and Integrity passes;
 *   - the trial balance shows opening, movement and closing; a March trial
 *     balance opens P&L accounts with January–February.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'SRC';
const OWNER = 'owner@src';
// Last year: the closing entry is dated at year end, and future dates are refused.
const Y = String(Number(TD.fyStart.slice(0, 4)) - 1);
const FS = `${Y}-01-01`;
const FE = `${Y}-12-31`;

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'SRC Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: FS, fy_end: FE, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + Y, start_date: FS, end_date: FE } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const post = async (date, lines, description) => {
  const r = await api(baseUrl, 'journal.post', { companyId: CO, userEmail: OWNER,
    lines: lines.map(([account_code, debit, credit]) => ({ date, account_code, debit, credit, description })) });
  assert.equal(r.status, 200, description + ': ' + JSON.stringify(r.body));
};
const report = async (type, start, end, extra = '') => {
  const r = await fetch(`${baseUrl}/api/${CO}/report?type=${type}&start=${start}&end=${end}&format=csv${extra}`);
  assert.equal(r.status, 200, type);
  const [head, ...rows] = (await r.text()).trim().split('\n');
  const cols = head.split(',');
  return rows.map((line) => {
    const v = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, ''));
    return Object.fromEntries(cols.map((c, i) => [c, v[i]]));
  });
};
const num = (x) => Math.round(Number(x || 0) * 100) / 100;

test('the SE pack bank account is a Cash account', async () => {
  const r = await api(baseUrl, 'view.bank', { companyId: CO, userEmail: OWNER, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const codes = r.body.data.accounts.map((a) => a.account_code);
  assert.ok(codes.includes('1930'), 'Bank page lists 1930: ' + codes);
});

test('the year: statements reconcile', async () => {
  await post(`${Y}-01-15`, [['1930', 50000, 0], ['2081', 0, 50000]], 'SRC share capital paid in');
  await post(`${Y}-02-10`, [['1930', 20000, 0], ['3040', 0, 20000]], 'SRC sale');
  await post(`${Y}-02-20`, [['5010', 8000, 0], ['1930', 0, 8000]], 'SRC rent');
  await post(`${Y}-03-01`, [['2091', 10000, 0], ['2081', 0, 10000]], 'SRC bonus issue');
  await post(`${Y}-03-05`, [['5010', 2000, 0], ['1930', 0, 2000]], 'SRC rent march');

  // Open year: unclosed result 20000 − 10000 = 10000.
  const bs = await report('bs', FS, FE);
  const tot = (t) => num((bs.find((r) => r.row_type === 'type_total' && r.account_type === t) || {}).balance);
  const ni = bs.find((r) => r.account_name === 'Unallocated net income / (loss)');
  assert.ok(ni, 'unclosed result row in the CSV');
  assert.equal(num(ni.balance), 10000);
  assert.equal(tot('Asset'), num(tot('Liability') + tot('Equity')), 'balance sheet balances');

  const sce = await report('sce', FS, FE);
  assert.equal(num(sce.reduce((s, r) => s + Number(r.closing_balance), 0)), tot('Equity'), 'equity statement = Total Equity');

  const integ = await report('integrity', FS, FE);
  const st = (n) => (integ.find((r) => r.check_name === n) || {}).status;
  assert.equal(st('BS Balance'), 'OK');
  assert.equal(st('Cash Flow'), 'OK');

  // Trial balance from March: P&L opens with Jan–Feb, the bank with its balance.
  const tb = await report('tb', `${Y}-03-01`, FE);
  const row = (c) => tb.find((r) => r.account_code === c);
  assert.equal(num(row('1930').opening_balance), 62000);
  assert.equal(num(row('1930').closing_balance), 60000);
  assert.equal(num(row('5010').opening_balance), 8000, 'expense opens with the year to date');
  assert.equal(num(row('5010').closing_balance), 10000);
  assert.equal(num(row('3040').opening_balance), -20000);

  // Dividend paid, then the year-end closing entry (profit 10000).
  await post(`${Y}-06-01`, [['2091', 5000, 0], ['1930', 0, 5000]], 'SRC dividend');
  await post(FE, [['8999', 10000, 0], ['2099', 0, 10000]], 'SRC closing entry');

  const cf = await report('cf', FS, FE);
  const line = (sec, code) => cf.find((r) => r.section === sec && r.account_code === code);
  const named = (n) => num((cf.find((r) => r.account_name === n) || {}).amount);
  assert.equal(named('Net Income'), 10000, 'net income before the closing entry');
  assert.equal(named('Net Change in Cash'), num(named('Cash at End of Period') - named('Cash at Beginning of Period')), 'reconciles');
  assert.equal(named('Net Change in Cash'), 55000);
  assert.equal(num(line('Financing', '2081').amount), 50000, 'only the cash part of share capital is financing');
  assert.equal(num(line('Financing', '2091').amount), -5000, 'dividend paid');
  assert.equal(num(line('NonCash', '2081').amount), 10000, 'bonus issue, non-cash');
  assert.equal(num(line('NonCash', '2091').amount), -10000);
  assert.ok(!cf.some((r) => r.account_code === '2099' || r.account_code === '8999'), 'closing entry left out');

  // Closed year: no unclosed row, still balances.
  const bs2 = await report('bs', FS, FE);
  assert.ok(!bs2.some((r) => r.account_name === 'Unallocated net income / (loss)'));
  const tot2 = (t) => num((bs2.find((r) => r.row_type === 'type_total' && r.account_type === t) || {}).balance);
  assert.equal(tot2('Asset'), num(tot2('Liability') + tot2('Equity')));
});

test('a comparative P&L keeps one bottom line across profit and loss months', async () => {
  const rows = await report('pl', FS, `${Y}-03-31`, '&step=mom');
  const net = rows.filter((r) => r.row_type === 'total');
  assert.deepEqual([...new Set(net.map((r) => r.account_name))], ['NET PROFIT / (LOSS)']);
  assert.equal(num(net.find((r) => r.period_start === `${Y}-03-01`).value), -2000, 'March is a loss');
  assert.equal(num(net.find((r) => r.period_start === `${Y}-02-01`).value), 12000);
});

test('an account with no cash flow category is shown as Unclassified and fails Integrity', async () => {
  await sql(baseUrl, srv.adminToken, `UPDATE accounts SET cf_category = NULL WHERE company_id = '${CO}' AND account_code = '2091'`);
  try {
    const cf = await report('cf', FS, FE);
    const un = cf.find((r) => r.section === 'Unclassified' && r.account_code === '2091');
    assert.ok(un, 'dividend from 2091 lands in Unclassified, not a guessed section');
    assert.equal(num(un.amount), -5000);
    assert.ok(!cf.some((r) => r.section === 'Financing' && r.account_code === '2091'));
    const named = (n) => num((cf.find((r) => r.account_name === n) || {}).amount);
    assert.equal(named('Net Change in Cash'), num(named('Cash at End of Period') - named('Cash at Beginning of Period')), 'still adds up');
    const integ = await report('integrity', FS, FE);
    const u = integ.find((r) => r.check_name === 'Uncategorised CF Accounts');
    assert.equal(u.status, 'FAIL');
    assert.match(u.detail, /2091/);
  } finally {
    await sql(baseUrl, srv.adminToken, `UPDATE accounts SET cf_category = 'Financing' WHERE company_id = '${CO}' AND account_code = '2091'`);
  }
});
