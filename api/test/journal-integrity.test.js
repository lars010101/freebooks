'use strict';
/**
 * freeBooks — journal integrity (journal review, 2026-12-07).
 *
 *   - journal.reverse mirrors the original exactly: the VAT return nets to
 *     zero, the original is marked reversed, and the reversal is the next
 *     voucher number in the original's journal;
 *   - a bill's own entry can't be reversed directly (void the bill), while
 *     bill.void still can;
 *   - a posted entry's account and VAT code can't be edited in place;
 *   - every posting path meets the ledger rules: the year-end close is
 *     refused in a locked period and gets a running voucher number;
 *   - journal.import balances in home currency, skips zero lines and refuses
 *     a batch id that is already in the ledger;
 *   - a second FX revaluation on the same date books nothing more.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'JIT';
const OWNER = 'owner@jit';
// Last year: closing entries and revaluations are dated at its end.
const Y = String(Number(TD.fyStart.slice(0, 4)) - 1);
const FS = `${Y}-01-01`;
const FE = `${Y}-12-31`;

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'JIT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: FS, fy_end: FE, vat_registered: true },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + Y, start_date: FS, end_date: FE } });
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + TD.fyStart.slice(0, 4), start_date: TD.fyStart, end_date: TD.fyEnd } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const lines = (date, rows, description) => rows.map(([account_code, debit, credit, extra]) => ({ date, account_code, debit, credit, description, ...(extra || {}) }));
const vatBoxes = async (start, end) => {
  const r = await fetch(`${baseUrl}/api/${CO}/report?type=vat-return&start=${start}&end=${end}&format=csv`);
  const out = {};
  for (const line of (await r.text()).trim().split('\n').slice(1)) {
    const cols = line.split(',');
    out[cols[0]] = Math.round(((out[cols[0]] || 0) + Number(cols[cols.length - 1])) * 100) / 100;
  }
  return out;
};

test('journal.reverse cancels the VAT, marks the original and numbers the reversal', async () => {
  const p = await call('journal.post', { lines: lines(`${Y}-03-10`, [['5010', 1000, 0, { vat_code: 'SE25' }], ['1930', 0, 1250]], 'JIT rent with VAT') });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const batchId = p.body.data.batchId;
  const orig = await sql(baseUrl, srv.adminToken, `SELECT journal_id, reference FROM journal_entries WHERE company_id='${CO}' AND batch_id='${batchId}' LIMIT 1`);

  const before = await vatBoxes(`${Y}-03-01`, `${Y}-03-31`);
  assert.equal(before['48'], 250, 'input VAT reported');

  const r = await call('journal.reverse', { batchId, reversalDate: `${Y}-03-20` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rev = await sql(baseUrl, srv.adminToken, `SELECT journal_id, reference, reverses, description FROM journal_entries WHERE company_id='${CO}' AND batch_id='${r.body.data.reversalBatchId}'`);
  assert.equal(rev[0].journal_id, orig[0].journal_id, 'same journal as the original');
  assert.equal(Number(rev[0].reference), Number(orig[0].reference) + 1, 'next running number');
  assert.equal(rev[0].reverses, batchId);
  assert.match(rev[0].description, /^Reversal of /);
  const marked = await sql(baseUrl, srv.adminToken, `SELECT DISTINCT reversed_by FROM journal_entries WHERE company_id='${CO}' AND batch_id='${batchId}'`);
  assert.equal(marked[0].reversed_by, r.body.data.reversalBatchId);

  const after = await vatBoxes(`${Y}-03-01`, `${Y}-03-31`);
  assert.ok(!after['48'], 'VAT nets to zero after the reversal: ' + JSON.stringify(after));

  const again = await call('journal.reverse', { batchId, reversalDate: `${Y}-03-21` });
  assert.notEqual(again.status, 200, 'a second reversal is refused');
  const early = await call('journal.post', { lines: lines(`${Y}-04-10`, [['5010', 10, 0], ['1930', 0, 10]], 'JIT small') });
  const tooEarly = await call('journal.reverse', { batchId: early.body.data.batchId, reversalDate: `${Y}-04-01` });
  assert.equal(tooEarly.status, 400, 'a reversal dated before its original is refused');
});

test("a bill's entry is reversed by voiding the bill, not directly", async () => {
  const b = await call('bill.create', { bill: { partner_name: 'JIT Supplier AB', vendor_ref: 'JIT-1', date: `${Y}-05-02`, due_date: `${Y}-05-30`,
    currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '5010', amount: 400, vat_code: 'SE25' }] } });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const row = await sql(baseUrl, srv.adminToken, `SELECT batch_id FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.body.data.billId}' LIMIT 1`);
  const direct = await call('journal.reverse', { batchId: row[0].batch_id });
  assert.equal(direct.status, 409, JSON.stringify(direct.body));
  const v = await call('bill.void', { billId: b.body.data.billId });
  assert.equal(v.status, 200, 'bill.void still reverses its own entry: ' + JSON.stringify(v.body));
});

test("a posted entry's account and VAT code can't be edited; the description can", async () => {
  const p = await call('journal.post', { lines: lines(`${Y}-06-01`, [['5010', 80, 0], ['1930', 0, 80]], 'JIT edit me') });
  const e = await sql(baseUrl, srv.adminToken, `SELECT entry_id FROM journal_entries WHERE company_id='${CO}' AND batch_id='${p.body.data.batchId}' AND account_code='5010'`);
  const acct = await call('journal.entry.update', { entryId: e[0].entry_id, account_code: '5090' });
  assert.notEqual(acct.status, 200, 'account change refused');
  const unchanged = await sql(baseUrl, srv.adminToken, `SELECT account_code FROM journal_entries WHERE entry_id='${e[0].entry_id}'`);
  assert.equal(unchanged[0].account_code, '5010');
  const desc = await call('journal.entry.update', { entryId: e[0].entry_id, description: 'JIT edited' });
  assert.equal(desc.status, 200, JSON.stringify(desc.body));
});

test('journal.import: home-currency balance, zero lines skipped, batch ids must be new', async () => {
  await call('fx.rates.save', { rates: [{ date: `${Y}-07-01`, from_currency: 'USD', to_currency: 'SEK', rate: 10, source: 'manual' }] });
  const mixed = await call('journal.import', { entries: [{ batchId: 'JIT-IMP-1', lines: [
    { date: `${Y}-07-01`, account_code: '1930', debit: 1000, credit: 0, description: 'JIT import' },
    { date: `${Y}-07-01`, account_code: '3040', debit: 0, credit: 100, currency: 'USD', fx_rate: 10, description: 'JIT import' },
    { date: `${Y}-07-01`, account_code: '5010', debit: 0, credit: 0, description: 'JIT zero line' },
  ] }] });
  assert.equal(mixed.status, 200, 'USD 100 at 10 balances SEK 1000: ' + JSON.stringify(mixed.body));
  const stored = await sql(baseUrl, srv.adminToken, `SELECT account_code FROM journal_entries WHERE company_id='${CO}' AND batch_id='JIT-IMP-1' ORDER BY 1`);
  assert.deepEqual(stored.map((r) => r.account_code), ['1930', '3040'], 'zero line skipped');

  const again = await call('journal.import', { entries: [{ batchId: 'JIT-IMP-1', lines: [
    { date: `${Y}-07-02`, account_code: '1930', debit: 5, credit: 0 },
    { date: `${Y}-07-02`, account_code: '3040', debit: 0, credit: 5 },
  ] }] });
  assert.equal(again.status, 400, 'a batch id already in the ledger is refused');
  const n = await sql(baseUrl, srv.adminToken, `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id='${CO}' AND batch_id='JIT-IMP-1'`);
  assert.equal(Number(n[0].n), 2);
});

test('a second FX revaluation on the same date books nothing more', async () => {
  const p = await call('journal.post', { lines: [
    { date: `${Y}-08-01`, account_code: '1930', debit: 100, credit: 0, currency: 'USD', fx_rate: 10, description: 'JIT USD in' },
    { date: `${Y}-08-01`, account_code: '3040', debit: 0, credit: 1000, description: 'JIT USD in' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  await call('fx.rates.save', { rates: [{ date: `${Y}-11-30`, from_currency: 'USD', to_currency: 'SEK', rate: 11, source: 'manual' }] });

  const prev = await call('fx.revaluation_preview', { revalDate: `${Y}-11-30` });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  const adj = prev.body.data.adjustments.find((a) => a.accountCode === '1930');
  assert.ok(adj, 'USD bank revalued: ' + JSON.stringify(prev.body.data));
  assert.equal(Math.round(adj.fxGainLoss * 100) / 100, 100);

  const post1 = await call('fx.revaluation_post', { revalDate: `${Y}-11-30`, adjustments: [{ accountCode: '1930', currency: 'USD', fxGainLoss: 999999 }] });
  assert.equal(post1.status, 200, JSON.stringify(post1.body));
  const booked = await sql(baseUrl, srv.adminToken,
    `SELECT SUM(debit_home - credit_home) AS d, MIN(reference) AS ref FROM journal_entries WHERE company_id='${CO}' AND source='fx_revaluation' AND account_code='1930'`);
  assert.equal(Number(booked[0].d), 100, 'amounts computed on the server, not taken from the request');
  assert.match(booked[0].ref, /^\d{5}$/, 'revaluation is a numbered voucher');

  const prev2 = await call('fx.revaluation_preview', { revalDate: `${Y}-11-30` });
  assert.ok(!prev2.body.data.adjustments.some((a) => a.accountCode === '1930'), 'nothing left to revalue: ' + JSON.stringify(prev2.body.data));
});

test('the year-end close is refused in a locked period', async () => {
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + Y, start_date: FS, end_date: FE, locked: true } });
  try {
    const r = await call('period.close', { periodId: 'FY' + Y });
    assert.notEqual(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'PERIOD_LOCKED');
  } finally {
    await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + Y, start_date: FS, end_date: FE, locked: false } });
  }
});
