'use strict';
/**
 * freeBooks — accounting setup rules and voucher numbering
 * (accounting setup review, 2026-12-07).
 *
 *   - VAT/WHT rates are fractions; VAT accounts must exist; a VAT code with
 *     posted lines keeps its rate, accounts, report box and reverse-charge
 *     flag; a used VAT code, account or center can't be deleted;
 *   - account type and cash flow category take only known values; an
 *     account with entries keeps its type and can't start after its first
 *     entry; a new account starts with the first period;
 *   - MISC, BANK and AP can't be deactivated;
 *   - every voucher is numbered: with no MISC journal a posting is refused;
 *     Integrity reports "Voucher Numbering".
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'SIT';
const OWNER = 'owner@sit';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'SIT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
  const p = await api(baseUrl, 'journal.post', { companyId: CO, userEmail: OWNER, lines: [
    { date: TD.day20, account_code: '5010', debit: 100, credit: 0, vat_code: 'SE25', description: 'SIT rent' },
    { date: TD.day20, account_code: '1930', debit: 0, credit: 125, description: 'SIT rent' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const vatRow = async (code) => (await sql(baseUrl, srv.adminToken, `SELECT * FROM vat_codes WHERE company_id = '${CO}' AND vat_code = '${code}'`))[0];
const vatBody = (v, over) => ({ vatCode: { vat_code: v.vat_code, description: v.description, rate: Number(v.rate), input_account: v.vat_account_input,
  output_account: v.vat_account_output, report_box: v.report_box, is_reverse_charge: v.is_reverse_charge, is_active: v.is_active, ...over } });

test('VAT and WHT codes: rates, accounts, used codes keep their history', async () => {
  assert.equal((await call('vat.codes.upsert', { vatCode: { vat_code: 'SITX', rate: 25, description: 'x' } })).status, 400, 'rate 25 means 2,500 %');
  assert.equal((await call('vat.codes.upsert', { vatCode: { vat_code: 'SITX', rate: 0.25, input_account: '9999', description: 'x' } })).status, 400, 'unknown account');
  assert.equal((await call('wht.codes.upsert', { whtCode: { wht_code: 'SITW', rate: 15 } })).status, 400, 'WHT rate 15');

  const se25 = await vatRow('SE25');
  const box = await call('vat.codes.upsert', vatBody(se25, { report_box: '05,10/,49' }));
  assert.notEqual(box.status, 200, 'report box of a used code: ' + JSON.stringify(box.body));
  assert.match(box.body.error.message, /report box/);
  const desc = await call('vat.codes.upsert', vatBody(se25, { description: 'Standard 25 % (renamed)' }));
  assert.equal(desc.status, 200, JSON.stringify(desc.body));
  assert.notEqual((await call('vat.codes.delete', { vatCode: 'SE25' })).status, 200, 'a used code is not deleted');
  assert.ok(await vatRow('SE25'));

  assert.equal((await call('vat.codes.upsert', { vatCode: { vat_code: 'SITX', rate: 0.1, description: 'unused' } })).status, 200);
  assert.equal((await call('vat.codes.delete', { vatCode: 'SITX' })).status, 200, 'an unused code is deleted');
});

test('accounts: known types, history-safe edits, first-period start, used accounts kept', async () => {
  assert.equal((await call('coa.upsert', { account: { account_code: '3999', account_name: 'X', account_type: 'Income' } })).status, 400, 'unknown type');
  assert.equal((await call('coa.upsert', { account: { account_code: '3999', account_name: 'X', account_type: 'Revenue', cf_category: 'Ops' } })).status, 400, 'unknown cash flow category');

  const t = await call('coa.upsert', { account: { account_code: '5010', account_name: 'Lokalhyra', account_type: 'Asset' } });
  assert.notEqual(t.status, 200, 'type of an account with entries: ' + JSON.stringify(t.body));
  const late = await call('coa.upsert', { account: { account_code: '5010', account_name: 'Lokalhyra', account_type: 'Expense', effective_from: TD.day25 } });
  assert.equal(late.status, 400, 'start after the first entry');
  const ren = await call('coa.upsert', { account: { account_code: '5010', account_name: 'Lokalhyra (renamed)', account_type: 'Expense' } });
  assert.equal(ren.status, 200, JSON.stringify(ren.body));

  assert.equal((await call('coa.upsert', { account: { account_code: '3999', account_name: 'SIT new revenue', account_type: 'Revenue' } })).status, 200);
  const na = await sql(baseUrl, srv.adminToken, `SELECT effective_from::VARCHAR AS d FROM accounts WHERE company_id = '${CO}' AND account_code = '3999'`);
  const fp = await sql(baseUrl, srv.adminToken, `SELECT MIN(start_date)::VARCHAR AS d FROM periods WHERE company_id = '${CO}'`);
  assert.equal(String(na[0].d).slice(0, 10), String(fp[0].d).slice(0, 10), 'a new account starts with the first period');

  const se25 = await vatRow('SE25');
  const del = await call('coa.delete', { accountCode: se25.vat_account_input });
  assert.notEqual(del.status, 200, 'an account a VAT code uses is kept');
  assert.match(del.body.error.message, /VAT code/);
  assert.equal((await call('coa.delete', { accountCode: '3999' })).status, 200, 'an unused account is deleted');
});

test('centers in use are kept; MISC, BANK and AP stay active', async () => {
  assert.equal((await call('posting_rules.attr.save', { key: 'centers_enabled', value: true })).status, 200);
  assert.equal((await call('center.upsert', { center: { center_id: 'SIT-P', center_type: 'Profit', name: 'Profit' } })).status, 200);
  assert.equal((await call('center.upsert', { center: { center_id: 'SIT-C', center_type: 'Cost', name: 'Cost', profit_center_id: 'SIT-P' } })).status, 200);
  assert.notEqual((await call('center.delete', { centerId: 'SIT-P' })).status, 200, 'a profit center with cost centers under it');
  assert.equal((await call('center.delete', { centerId: 'SIT-C' })).status, 200);

  const j = await sql(baseUrl, srv.adminToken, `SELECT journal_id, code FROM journals WHERE company_id = '${CO}' AND code IN ('MISC', 'BANK', 'AP')`);
  assert.equal(j.length, 3);
  for (const r of j) assert.notEqual((await call('journals.delete', { journalId: r.journal_id })).status, 200, r.code + ' stays active');
});

test('every voucher is numbered; Integrity reports voucher numbering', async () => {
  const r = await fetch(`${baseUrl}/api/${CO}/report?type=integrity&start=${TD.startDate}&end=${TD.endDate}&format=csv`);
  const vn = (await r.text()).split('\n').find((l) => l.startsWith('Voucher Numbering'));
  assert.ok(vn, 'check present');
  assert.match(vn, /^Voucher Numbering,OK/);

  await sql(baseUrl, srv.adminToken, `UPDATE journals SET active = false WHERE company_id = '${CO}' AND code = 'MISC'`);
  try {
    const p = await call('journal.post', { lines: [
      { date: TD.day21, account_code: '5010', debit: 10, credit: 0, description: 'SIT no MISC' },
      { date: TD.day21, account_code: '1930', debit: 0, credit: 10, description: 'SIT no MISC' },
    ] });
    assert.notEqual(p.status, 200, 'refused without a journal to number it: ' + JSON.stringify(p.body));
    assert.match(p.body.error.message, /MISC/);
  } finally {
    await sql(baseUrl, srv.adminToken, `UPDATE journals SET active = true WHERE company_id = '${CO}' AND code = 'MISC'`);
  }
});

// #317 (2026-12-10): one row per account code — a second one would double
// that account in every report. The database refuses it (migration 013);
// saving an existing code updates it; Integrity reports the check.
test('an account code exists once: duplicates are refused; Integrity reports it', async () => {
  const again = await call('coa.upsert', { account: { account_code: '1930', account_name: 'Företagskonto (renamed)', account_type: 'Asset', cf_category: 'Cash' } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const n = await sql(baseUrl, srv.adminToken, `SELECT count(*) AS n FROM accounts WHERE company_id = '${CO}' AND account_code = '1930'`);
  assert.equal(Number(n[0].n), 1, 'saving an existing code updates it');

  const dup = await sql(baseUrl, srv.adminToken,
    `INSERT INTO accounts (company_id, account_code, account_name, account_type, is_active, effective_from, created_at)
     VALUES ('${CO}', '1930', 'Duplicate', 'Asset', true, '2020-01-01', now())`).catch((e) => ({ error: e.message }));
  const after = await sql(baseUrl, srv.adminToken, `SELECT count(*) AS n FROM accounts WHERE company_id = '${CO}' AND account_code = '1930'`);
  assert.equal(Number(after[0].n), 1, 'the database refuses a duplicate row — ' + JSON.stringify(dup));

  const r = await fetch(`${baseUrl}/api/${CO}/report?type=integrity&start=${TD.startDate}&end=${TD.endDate}&format=csv`);
  const line = (await r.text()).split('\n').find((l) => l.startsWith('Duplicate Account Codes'));
  assert.ok(line, 'check present');
  assert.match(line, /^Duplicate Account Codes,OK/);
});

// #316 (2026-12-10): the General Ledger opens a P&L account with the fiscal
// year to date, like the Trial Balance — not at 0.
test('General Ledger opens P&L accounts with the year to date, like the Trial Balance', async () => {
  const p = await call('journal.post', { lines: [
    { date: TD.day20, account_code: '5010', debit: 250, credit: 0, description: 'SIT earlier rent' },
    { date: TD.day20, account_code: '1930', debit: 0, credit: 250, description: 'SIT earlier rent' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const q = await call('journal.post', { lines: [
    { date: TD.day22, account_code: '5010', debit: 40, credit: 0, description: 'SIT later rent' },
    { date: TD.day22, account_code: '1930', debit: 0, credit: 40, description: 'SIT later rent' },
  ] });
  assert.equal(q.status, 200, JSON.stringify(q.body));

  const open = async (acct) => {
    const r = await sql(baseUrl, srv.adminToken,
      `SELECT COALESCE(SUM(debit_home - credit_home), 0) AS o FROM gl('${CO}', '${TD.day21}', '${TD.day22}') WHERE batch_id = 'Opening Balance' AND account_code = '${acct}'`);
    return Number(r[0].o);
  };
  const tbOpen = async (acct) => {
    const r = await sql(baseUrl, srv.adminToken, `SELECT opening_balance AS o FROM tb('${CO}', '${TD.day21}', '${TD.day22}') WHERE account_code = '${acct}'`);
    return r.length ? Number(r[0].o) : 0;
  };
  const glExp = await open('5010');
  assert.ok(glExp >= 250, 'expense opens with the year to date, not 0 — got ' + glExp);
  assert.equal(glExp, await tbOpen('5010'), 'GL and Trial Balance open alike (expense)');
  assert.equal(await open('1930'), await tbOpen('1930'), 'GL and Trial Balance open alike (bank)');
});

// 2026-12-10: Balance Sheet / P&L hide accounts that are zero (in every
// period shown); ?all=1 lists every account of the chart.
test('statements hide zero accounts; all=1 shows the whole chart; comparatives check every period', async () => {
  // 1940 goes in and back out: zero at the end, but it has entries.
  for (const [d, dr, cr] of [[TD.day20, '1940', '1930'], [TD.day22, '1930', '1940']]) {
    const r = await call('journal.post', { lines: [
      { date: d, account_code: dr, debit: 77, credit: 0, description: 'SIT round trip' },
      { date: d, account_code: cr, debit: 0, credit: 77, description: 'SIT round trip' },
    ] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const bsCsv = async (extra) => (await (await fetch(`${baseUrl}/api/${CO}/report?type=bs&start=${TD.startDate}&end=${TD.endDate}&format=csv${extra}`)).text());
  const codes = (csv) => csv.split('\n').filter((l) => l.startsWith('account,')).map((l) => l.split(',')[3]);
  const def = codes(await bsCsv(''));
  assert.ok(!def.includes('1940'), 'a zero account is hidden by default — ' + def.join(' '));
  assert.ok(def.includes('1930'), 'an account with a balance shows');
  const all = codes(await bsCsv('&all=1'));
  assert.ok(all.includes('1940') && all.includes('1910'), 'all=1: zero and never-used accounts too');

  const { _hideZeroRows } = require('../../reports/render');
  const kept = _hideZeroRows([
    { row: { row_type: 'account', account_type: 'Asset', bs_category: 'Current', account_code: '1680' }, values: [1234.56, 0] },
    { row: { row_type: 'account', account_type: 'Asset', bs_category: 'Current', account_code: '1910' }, values: [0, null] },
    { row: { row_type: 'subtotal', account_type: 'Asset', bs_category: 'Current' }, values: [1234.56, 0] },
    { row: { row_type: 'account', account_type: 'Liability', bs_category: 'Other', account_code: '2490' }, values: [0, 0] },
    { row: { row_type: 'subtotal', account_type: 'Liability', bs_category: 'Other' }, values: [0, 0] },
    { row: { row_type: 'type_total', account_type: 'Liability', bs_category: 'Liability' }, values: [0, 0] },
  ], 'bs_category').map((x) => x.row.account_code || x.row.row_type + ':' + x.row.account_type);
  assert.deepEqual(kept, ['1680', 'subtotal:Asset', 'type_total:Liability'],
    'non-zero in any period stays; an all-zero section subtotal goes; type totals stay');
});
