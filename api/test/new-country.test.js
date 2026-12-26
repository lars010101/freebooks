'use strict';
/**
 * A country is a pack, nothing else (2026-12-26): a made-up one, copied from
 * _template into a folder of its own, is offered, books a year, makes its VAT
 * file with its own writer and closes. No other country is there to fall
 * back on.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startTestServer, api, sql } = require('../test-utils/helpers');

const TEMPLATE = path.join(__dirname, '../../db/jurisdictions/_template');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-packs-'));
const y = new Date().getUTCFullYear() - 1;   // a year that is over
let srv;
before(async () => {
  fs.cpSync(TEMPLATE, path.join(dir, 'QZ'), { recursive: true });
  for (const f of ['jurisdiction.json', 'manifest.json']) {
    const p = path.join(dir, 'QZ', f);
    const o = JSON.parse(fs.readFileSync(p, 'utf8').replaceAll('"XXX"', '"NZD"').replaceAll('"XX"', '"QZ"').replaceAll('Country Name', 'Quizland'));
    if (o.schema) o.numberLocale = 'de-DE'; else o.vat_label = 'GST';
    fs.writeFileSync(p, JSON.stringify(o));
  }
  srv = await startTestServer({ withAdminToken: true, env: { FREEBOOKS_PACKS_DIR: dir } });
});
after(async () => { if (srv) await srv.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = async (action, body = {}, status = 200) => {
  const r = await api(srv.baseUrl, action, { companyId: 'QZCO', ...body });
  assert.equal(r.status, status, `${action}: ${JSON.stringify(r.body)}`);
  return status === 200 ? r.body.data : r.body.error.message;
};
const page = async (p) => { const r = await fetch(srv.baseUrl + p, { headers: { Accept: 'text/html', Authorization: 'Bearer ' + srv.adminToken } }); assert.equal(r.status, 200, p); return r.text(); };

test('the pack checker accepts it, and names what is wrong', () => {
  const linter = path.join(__dirname, '../../tests/jurisdiction-packs.mjs');
  const run = (d) => execFileSync(process.execPath, [linter], { env: { ...process.env, FREEBOOKS_PACKS_DIR: d }, stdio: 'pipe' }).toString();
  assert.match(run(dir), /OK {3}QZ/);
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-badpack-'));
  try {
    fs.cpSync(path.join(dir, 'QZ'), path.join(bad, 'QZ'), { recursive: true });
    fs.rmSync(path.join(bad, 'QZ', 'emitters'), { recursive: true });
    assert.throws(() => run(bad), (e) => /emitter 'vatCsv' not found/.test(String(e.stderr)));
  } finally { fs.rmSync(bad, { recursive: true, force: true }); }
});

test('a company needs an installed country; the rest comes from its pack', async () => {
  const company = { company_id: 'QZCO', company_name: 'Quiz Ltd', vat_registered: true, tax_id: '12345678', fy_start: `${y}-01-01`, fy_end: `${y}-12-31` };
  for (const jurisdiction of [undefined, 'SE', '../QZ', '_template']) assert.match(await call('setup.add_company', { company: { ...company, jurisdiction } }, 400), /Choose the company’s country\. Available: QZ \(Quizland\)/);
  await call('setup.add_company', { firstPeriod: true, company: { ...company, jurisdiction: 'QZ' } });
  const attrs = Object.fromEntries((await call('company.attr.list')).map((a) => [a.key, a]));
  assert.equal(attrs.currency.value, 'NZD');
  assert.equal(attrs.reporting_standard.value, 'STANDARD');
  assert.deepEqual(attrs.jurisdiction.editor.options, [{ value: 'QZ', label: 'QZ — Quizland' }]);
  assert.equal(attrs.accounting_method.display, 'Invoice method', 'no Swedish terms');
  assert.doesNotMatch(JSON.stringify(Object.values(attrs)), /Skatteverket|SEK|K2|Singapore/);
  assert.match(await call('company.attr.save', { key: 'jurisdiction', value: 'SE' }, 400), /one of: QZ/);
});

test('its year: bookings, own tax word and number form, VAT file, tax and closing', async () => {
  const post = (lines) => call('journal.post', { description: 'x', lines: lines.map(([account_code, debit, credit, vat_code]) => ({ date: `${y}-03-10`, account_code, debit, credit, description: 'x', ...(vat_code ? { vat_code } : {}) })) });
  await post([['1000', 11000, 0], ['4000', 0, 10000, 'XX_STD']]);
  await post([['6000', 4000, 0, 'XX_STD'], ['1000', 0, 4400]]);
  assert.match(await page('/QZCO/bill/new'), /TAX_LABEL = "GST"/);
  assert.match(await page('/QZCO/bank'), /"numberLocale":"de-DE"/);
  assert.match(await page(`/api/QZCO/report?type=pl&start=${y}-01-01&end=${y}-12-31`), /10\.000,00/);

  const { reminders } = await call('reminder.list');
  const vat = reminders.find((r) => r.artifacts.some((a) => a.href.includes('/vat/file')));
  assert.ok(vat, JSON.stringify(reminders).slice(0, 500));
  const file = await fetch(`${srv.baseUrl}/api/QZCO/vat/file?start=${y}-01-01&end=${y}-03-31`, { headers: { Authorization: 'Bearer ' + srv.adminToken } });
  assert.equal(file.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(file.headers.get('content-disposition'), new RegExp(`vat-${y}-03\\.csv`));
  assert.equal(await file.text(), `CompanyNumber;12345678\nPeriodEnd;${y}-03-31\nSales;10000\nOutputVat;1000\nInputVat;400\nPayable;600\n`);
  const ink2 = await fetch(`${srv.baseUrl}/api/QZCO/sru/ink2?year=${y}&check=1`, { headers: { Authorization: 'Bearer ' + srv.adminToken } });
  assert.notEqual(ink2.status, 200, 'no Swedish return');
  assert.ok(!reminders.some((r) => /sru/i.test(JSON.stringify(r.artifacts))));

  const [p] = await sql(srv.baseUrl, srv.adminToken, `SELECT period_name FROM periods WHERE company_id = 'QZCO'`);
  const check = JSON.stringify(await call('period.close_check', { periodId: p.period_name }));
  assert.match(check, /1\.200,00/, 'tax suggested on the result: 20 % of 6 000');
  await call('period.book_tax', { periodId: p.period_name, amount: 1200 });
  await call('period.close', { periodId: p.period_name });
  const [r] = await sql(srv.baseUrl, srv.adminToken, `SELECT SUM(credit_home - debit_home) AS n FROM journal_entries WHERE company_id = 'QZCO' AND account_code = '3200'`);
  assert.equal(Number(r.n), 4800);
});
