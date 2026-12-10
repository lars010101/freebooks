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
  assert.equal('5568806854'.replace(new RegExp(se.taxIdRewrite.from), se.taxIdRewrite.to), '556880-6854');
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
