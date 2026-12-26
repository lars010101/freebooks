'use strict';
/**
 * freeBooks — the new-company wizard in plain questions (#328, 2026-12-10).
 *
 *   - the page lists the installed jurisdiction packs with what each asks
 *     (VAT name and periods, methods, standards, preview) — from the packs;
 *   - setup.add_company stores the VAT period (vat_frequency) for a VAT-
 *     registered company, and none otherwise, plus the accounting method and
 *     reporting standard chosen.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
});
after(async () => { await srv.cleanup(); });

test('the wizard lists the packs and what each asks', async () => {
  const html = await (await fetch(`${baseUrl}/setup/new-company`)).text();
  const m = html.match(/var PACKS = (\[.*?\]);\n/);
  assert.ok(m, 'packs embedded');
  const packs = JSON.parse(m[1]);
  const se = packs.find((p) => p.code === 'SE');
  const sg = packs.find((p) => p.code === 'SG');
  assert.equal(se.vatName, 'Moms');
  assert.deepEqual(se.accountingMethods, ['accrual', 'cash']);
  assert.ok(se.vatPeriods.includes('quarterly') && se.vatPeriods.includes('annual'));
  assert.equal(se.preview, false);
  assert.equal(sg.vatName, 'GST');
  assert.deepEqual(sg.accountingMethods, ['accrual'], 'no method question for SG');
  assert.equal(sg.preview, true);
  assert.doesNotMatch(html, /JURISDICTION_DEFAULTS/, 'no jurisdiction table written into the page');
  // Tax-ID wording and tidy-up are the pack's.
  assert.equal(se.taxIdLabel, 'Organisation number');
  assert.equal('5566778899'.replace(new RegExp(se.taxIdRewrite.from), se.taxIdRewrite.to), '556677-8899');
  assert.equal(sg.taxIdLabel, 'UEN (Unique Entity Number)');
  assert.equal(sg.taxIdRewrite, null);
});

test('setup stores the VAT period, method and standard chosen', async () => {
  const company = (id, extra) => ({ company_id: id, company_name: id + ' AB', jurisdiction: 'SE', currency: 'SEK',
    fy_start: TD.fyStart, fy_end: TD.fyEnd, ...extra });
  const a = await api(baseUrl, 'setup.add_company', { company: company('WIZ_A', { vat_registered: true, vat_frequency: 'quarterly', accounting_method: 'cash', reporting_standard: 'K3' }) });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await api(baseUrl, 'setup.add_company', { company: company('WIZ_B', { vat_registered: false, vat_frequency: 'monthly' }) });
  assert.equal(b.status, 200, JSON.stringify(b.body));

  const s = await sql(baseUrl, srv.adminToken, `SELECT company_id, value FROM settings WHERE key = 'vat_frequency' AND company_id IN ('WIZ_A', 'WIZ_B')`);
  assert.deepEqual(s.map((r) => [r.company_id, r.value]), [['WIZ_A', 'quarterly']], 'only for a VAT-registered company');
  const c = await sql(baseUrl, srv.adminToken, `SELECT accounting_method, reporting_standard FROM companies WHERE company_id = 'WIZ_A'`);
  assert.equal(c[0].accounting_method, 'cash');
  assert.equal(c[0].reporting_standard, 'K3');
});

const se = (id, extra) => ({ company_id: id, company_name: id + ' AB', jurisdiction: 'SE', currency: 'SEK', fy_start: '2026-01-01', fy_end: '2026-12-31', ...extra });
const count = async (table, id) => Number((await sql(baseUrl, srv.adminToken, `SELECT count(*) AS n FROM ${table} WHERE company_id = '${id}'`))[0].n);

test('a company that fails on the way is not created at all', async () => {
  // The second account has no name: the insert fails after the company row.
  const r = await api(baseUrl, 'setup.add_company', { firstPeriod: true, company: se('WIZ_HALF'),
    coaTemplate: [{ account_code: '1930', account_name: 'Bank', account_type: 'Asset' }, { account_code: '2081', account_type: 'Equity' }] });
  assert.notEqual(r.status, 200, 'the broken chart is refused');
  for (const table of ['companies', 'accounts', 'settings', 'journals', 'periods', 'user_permissions']) {
    assert.equal(await count(table, 'WIZ_HALF'), 0, `nothing left in ${table}`);
  }
  // …and the same ID can be used right away.
  const again = await api(baseUrl, 'setup.add_company', { firstPeriod: true, company: se('WIZ_HALF') });
  assert.equal(again.status, 200, JSON.stringify(again.body));
});

test('firstPeriod creates the fiscal year, and checks its length', async () => {
  const add = (id, s, e) => api(baseUrl, 'setup.add_company', { firstPeriod: true, company: se(id, { fy_start: s, fy_end: e }) });
  const periods = (id) => sql(baseUrl, srv.adminToken, `SELECT period_name, CAST(start_date AS VARCHAR) AS s, CAST(end_date AS VARCHAR) AS e FROM periods WHERE company_id = '${id}'`);

  assert.equal((await add('WIZ_FY1', '2026-01-01', '2026-12-31')).status, 200);
  assert.deepEqual(await periods('WIZ_FY1'), [{ period_name: 'FY2026', s: '2026-01-01', e: '2026-12-31' }]);
  // Sweden: at most 18 months. The longest one is fine, one day more is not.
  assert.equal((await add('WIZ_FY2', '2026-07-01', '2027-12-31')).status, 200);
  assert.equal((await periods('WIZ_FY2'))[0].period_name, 'FY2026/27');
  const long = await add('WIZ_FY3', '2026-07-01', '2028-01-01');
  assert.equal(long.status, 400);
  assert.match(long.body.error.message, /at most 18 months/);
  assert.equal(await count('companies', 'WIZ_FY3'), 0);
  for (const [s, e] of [['2026-12-31', '2026-01-01'], ['2026-02-30', '2026-12-31'], ['', '2026-12-31']]) {
    assert.equal((await add('WIZ_FY4', s, e)).status, 400, `${s} – ${e} is refused`);
  }
});

test('VAT registration turned on later brings the VAT codes', async () => {
  await api(baseUrl, 'setup.add_company', { company: se('WIZ_LATE', { vat_registered: false }) });
  await api(baseUrl, 'setup.add_company', { company: se('WIZ_START', { vat_registered: true }) });
  assert.equal(await count('vat_codes', 'WIZ_LATE'), 0);
  const set = (value) => api(baseUrl, 'company.attr.save', { companyId: 'WIZ_LATE', key: 'vat_registered', value });
  const r = await set(true);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const codes = (id) => sql(baseUrl, srv.adminToken, `SELECT * EXCLUDE (company_id) FROM vat_codes WHERE company_id = '${id}' ORDER BY vat_code`);
  const late = await codes('WIZ_LATE');
  assert.ok(late.length > 0);
  assert.deepEqual(late, await codes('WIZ_START'), 'the same codes as a company registered from the start');
  // Off and on again adds nothing twice.
  await set(false); await set(true);
  assert.equal(await count('vat_codes', 'WIZ_LATE'), late.length);
});
