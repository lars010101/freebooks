'use strict';
/** Several people posting at the same moment: every voucher its own number,
 *  none lost, all balanced (2026-12-26). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();
const CO = 'TOG';
let srv;
before(async () => { srv = await startTestServer({ withAdminToken: true }); });
after(async () => { await srv.cleanup(); });

test('vouchers, bills and payments posted together', async () => {
  const raw = (action, body) => api(srv.baseUrl, action, { companyId: CO, ...body });
  const call = async (action, body) => { const r = await raw(action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
  await call('setup.add_company', { company: { company_id: CO, company_name: 'Samtidigt AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  await call('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  const voucher = (i) => call('journal.post', { description: `v${i}`, lines: [{ date: TD.day20, account_code: '5010', debit: 10, credit: 0, description: 'x' }, { date: TD.day20, account_code: '1930', debit: 0, credit: 10, description: 'x' }] });
  const bill = (i) => call('bill.create', { bill: { partner_name: `Leverantör ${i}`, vendor_ref: `F-${i}`, date: TD.day20, due_date: TD.day25, currency: 'SEK', ap_account: '2440', lines: [{ description: 'Varor', expense_account: '4010', amount: 100 + i }] } });
  const n = [...Array(12).keys()];
  const [, bills] = await Promise.all([Promise.all(n.map(voucher)), Promise.all(n.map(bill))]);
  await Promise.all([...bills.map((b, i) => call('payment.record', { date: TD.day21, bankAccount: '1930', allocations: [{ billId: b.billId, amount: 100 + i }] })), ...n.map(voucher)]);
  const rows = await sql(srv.baseUrl, srv.adminToken, `SELECT journal_id, reference, COUNT(DISTINCT batch_id)::INT AS n FROM journal_entries WHERE company_id = '${CO}' GROUP BY 1, 2`);
  assert.deepEqual(rows.filter((r) => Number(r.n) > 1), [], 'a number belongs to one voucher');
  assert.equal(rows.length, 48, 'every voucher is there');
  const seqs = await sql(srv.baseUrl, srv.adminToken, `SELECT journal_id, COUNT(DISTINCT reference)::INT AS n, MAX(last_seq)::INT AS last FROM journal_entries JOIN journal_sequences USING (company_id, journal_id) WHERE company_id = '${CO}' GROUP BY 1`);
  for (const s of seqs) assert.equal(Number(s.n), Number(s.last), 'no gaps');
});

test('the database itself refuses a second voucher with the same number', async () => {
  const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
  const [v] = await db(`SELECT batch_id, journal_id, reference FROM journal_entries WHERE company_id = '${CO}' AND reference = '00001' LIMIT 1`);
  const lines = await db(`SELECT line_no FROM journal_entries WHERE company_id = '${CO}' AND batch_id = '${v.batch_id}' ORDER BY 1`);
  assert.deepEqual(lines.map((l) => Number(l.line_no)), lines.map((_, i) => i + 1), 'lines are numbered 1, 2, …');
  const copy = (id, extra = '') => `INSERT INTO vouchers SELECT * REPLACE ('${id}' AS batch_id ${extra}) FROM vouchers WHERE batch_id = '${v.batch_id}'`;
  const copyLines = (id) => `INSERT INTO voucher_lines SELECT * REPLACE (uuid()::VARCHAR AS entry_id, '${id}' AS batch_id) FROM voucher_lines WHERE batch_id = '${v.batch_id}'`;
  const refused = await fetch(srv.baseUrl + '/api/admin/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + srv.adminToken }, body: JSON.stringify({ sql: copy('another') }) });
  assert.notEqual(refused.status, 200);
  assert.match(await refused.text(), /unique/i);
  // An imported voucher brings its own number: a used one is refused in words, a free one is counted on from.
  const bring = (reference) => api(srv.baseUrl, 'journal.import', { companyId: CO, entries: [{ journalId: v.journal_id, lines: [{ date: TD.day20, account_code: '5010', debit: 1, credit: 0, reference }, { date: TD.day20, account_code: '1930', debit: 0, credit: 1, reference }] }] });
  const no = await bring('00001');
  assert.notEqual(no.status, 200);
  assert.match(JSON.stringify(no.body), /Voucher number 00001 is already used/);
  assert.equal((await bring('00900')).status, 200);
  const [j] = await db(`SELECT code FROM journals WHERE company_id = '${CO}' AND journal_id = '${v.journal_id}'`);
  assert.equal(Number((await db(`SELECT last_seq FROM journal_sequences WHERE company_id = '${CO}' AND journal_id = '${v.journal_id}'`))[0].last_seq), 900, j.code);
  const check = async () => (await db(`SELECT status, detail FROM integrity('${CO}', '${TD.startDate}', '${TD.endDate}') WHERE check_name = 'Voucher Numbers'`))[0];
  assert.equal((await check()).status, 'OK');
  // Numbers from another program, without a journal of ours: allowed, but reported.
  for (const id of ['another', 'third']) { await db(copy(id, ', NULL AS journal_id')); await db(copyLines(id)); }
  assert.match((await check()).detail, /^Used by more than one voucher: 00001/);
});
