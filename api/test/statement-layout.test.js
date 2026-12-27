'use strict';
/** The country's own Profit & Loss and Balance Sheet (reports/statement-layout.js, SE/statements.json). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api } = require('../test-utils/helpers');
const { layoutFor, statementRows, inRanges } = require('../../reports/statement-layout');
const Y = new Date().getUTCFullYear() - 1, CO = 'LAYSE';
let srv, base;
const good = async (action, body) => { const r = await api(base, action, { companyId: CO, ...body }); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const post = (day, lines) => good('journal.post', { lines: lines.map(([account_code, n]) => ({ date: `${Y}-${day}`, account_code, debit: n > 0 ? n : 0, credit: n < 0 ? -n : 0 })) });
const report = async (type, more = '', headers = {}) => (await fetch(`${base}/api/${CO}/report?type=${type}&start=${Y}-01-01&end=${Y}-12-31${more}`, { headers })).text();
const csv = async (type, more = '') => { const [h, ...rows] = (await report(type, '&format=csv' + more)).trim().split('\n').map((l) => l.split(',')); return rows.map((r) => Object.fromEntries(h.map((k, i) => [k.replace(/^\ufeff/, ''), r[i]]))); };

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  await good('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempel AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  // As an import leaves them: no subtype, and 2093 as a debt.
  for (const [account_code, account_type] of [['2093', 'Liability'], ['2123', 'Liability'], ['8811', 'Expense'], ['3990', 'Revenue'], ['9999', 'Expense']]) await good('coa.upsert', { account: { account_code, account_name: 'K' + account_code, account_type } });
  await post('01-10', [['1930', 50000], ['2081', -25000], ['2093', -25000]]);
  await post('02-10', [['1930', 1250], ['3040', -1000], ['2611', -250]]);
  await post('02-11', [['4010', 300], ['5010', 200], ['7010', 100], ['7830', 50], ['7960', 10], ['2641', 75], ['1930', -735]]);
  await post('02-12', [['1930', 40], ['8310', -40]]); await post('02-13', [['8410', 20], ['1930', -20]]);
  await post('12-31', [['8811', 60], ['2123', -60]]); await post('12-31', [['8910', 40], ['2510', -40]]);
  await post('12-31', [['9999', 5], ['1930', -5]]);
});
after(async () => { await srv.cleanup(); });

test('Profit & Loss: the Swedish lines in order, costs minus, each result the sum of what is above', async () => {
  const rows = await csv('pl'), sums = rows.filter((r) => ['sum', 'result', 'total'].includes(r.row_type)).map((r) => [r.line, Number(r.amount)]);
  assert.deepEqual(sums, [['income', 1000], ['gross', 700], ['costs', -600], ['before_depreciation', 400], ['after_depreciation', 350], ['operating', 340], ['financial', 20], ['after_financial', 360], ['appropriations', -60], ['before_tax', 300], ['result', 255]]);
  const line = (c) => rows.find((r) => r.account_code === c).line;
  assert.deepEqual(['7960', '8811', '9999'].map(line), ['other_costs', 'tax_reserves', 'unplaced'], 'by account number; what fits nowhere is still in the result');
  assert.ok(!rows.some((r) => r.line === 'own_work'), 'a line without entries is left out');
});

test('Balance Sheet: an imported equity account is equity, input VAT lowers the debts, both sides equal', async () => {
  const rows = await csv('bs'), v = (id) => Number(rows.find((r) => r.line === id && r.row_type !== 'account').balance);
  assert.equal(rows.find((r) => r.account_code === '2093').line, 'retained');
  assert.deepEqual([v('restricted'), v('retained'), v('year_result'), v('equity')], [25000, 25000, 255, 50255]);
  assert.equal(Number(rows.find((r) => r.account_code === '2641').balance), -75); assert.equal(v('untaxed'), 60);
  assert.equal(v('assets'), 50530); assert.equal(v('equity_liabilities'), 50530);
});

test('comparison, every account, and Swedish names', async () => {
  const mom = (await csv('pl', '&step=mom')).filter((r) => r.row_type === 'total');
  assert.equal(mom.length, 12); assert.equal(mom.reduce((s, r) => s + Number(r.value), 0), 255);
  const all = await csv('pl', '&all=1'); assert.ok(all.some((r) => r.account_code === '6110' && Number(r.amount) === 0)); assert.equal(Number(all.at(-1).amount), 255);
  const sv = await report('pl', '', { Cookie: 'fb_lang=sv' }), at = ['Rörelsens intäkter', 'Bruttovinst', 'Rörelseresultat före avskrivningar', 'Resultat efter finansiella poster', 'Bokslutsdispositioner', 'Resultat före skatt', 'Årets resultat'].map((x) => sv.indexOf(x));
  assert.ok(at.every((x, i) => x > (i ? at[i - 1] : 0)), at.join()); assert.ok(!/Operating|Net sales/.test(sv.replace(/<style[\s\S]*?<\/style>/g, '')));
});

test('a country without a layout keeps the general statement; sub-accounts go with their account', () => {
  assert.equal(layoutFor('SG', 'pl'), null); assert.equal(layoutFor('XX9', 'bs'), null);
  assert.ok(inRanges('19301', ['1900-1999'])); assert.ok(!inRanges('ABC', ['1900-1999']));
  const rows = statementRows(layoutFor('SE', 'bs'), 'bs', [{ code: 'X1', name: 'x', type: 'Asset', values: [5] }, { code: 'X2', name: 'y', type: 'Liability', values: [-5] }], { lang: 'sv', columns: 1 });
  assert.deepEqual(rows.filter((r) => r.kind === 'total').map((r) => r.values[0]), [5, 5]);
});
