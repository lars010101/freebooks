'use strict';
/** Voucher numbers run per fiscal year; VAT of vouchers imported from SIE is in the VAT return. */
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert');
const { startTestServer, api, sql } = require('../test-utils/helpers');

const CO = 'BRUTET_AB', CAL = 'KALENDER_AB', OLD = 'GAMMAL_AB';
let srv;
const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
const act = async (co, action, body = {}) => { const r = await api(srv.baseUrl, action, { companyId: co, ...body }); assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`); return r.body.data; };
const post = (co, date, amount = 100) => act(co, 'journal.post', { lines: [{ date, account_code: '6570', debit: amount, credit: 0 }, { date, account_code: '1930', debit: 0, credit: amount }] });
const nrs = async (co, code = 'MISC') => (await db(`SELECT v.reference, CAST(v.date AS VARCHAR) AS d, v.number_year AS y FROM vouchers v JOIN journals j ON j.company_id = v.company_id AND j.journal_id = v.journal_id WHERE v.company_id = '${co}' AND j.code = '${code}' ORDER BY v.created_at, v.reference`)).map((r) => `${r.d.slice(0, 7)} ${r.reference}`);
const check = async (co, name, from, to) => (await db(`SELECT status, detail FROM integrity('${co}', '${from}', '${to}') WHERE check_name = '${name}' UNION ALL SELECT status, detail FROM integrity_extended('${co}', DATE '${from}', DATE '${to}', '8999') WHERE check_name = '${name}'`))[0];
const company = (id, s, e) => act(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id, tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, vat_frequency: 'annual', fy_start: s, fy_end: e } });
const addYear = (co, name, s, e) => db(`INSERT INTO periods (company_id, period_name, start_date, end_date) VALUES ('${co}', '${name}', '${s}', '${e}')`);

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await company(CO, '2023-09-01', '2024-08-31'); await company(CAL, '2024-01-01', '2024-12-31'); await company(OLD, '2023-09-01', '2024-08-31');
  await addYear(CO, 'FY2024/25', '2024-09-01', '2025-08-31'); await addYear(CAL, 'FY2025', '2025-01-01', '2025-12-31'); await addYear(OLD, 'FY2024/25', '2024-09-01', '2025-08-31');
});
after(async () => { await srv.cleanup(); });

test('a year from September to August has one series; the next year starts over', async () => {
  for (const d of ['2023-10-01', '2023-12-31', '2024-01-01', '2024-08-31', '2024-09-01', '2025-01-15', '2024-03-01']) await post(CO, d);
  assert.deepEqual(await nrs(CO), ['2023-10 00001', '2023-12 00002', '2024-01 00003', '2024-08 00004', '2024-09 00001', '2025-01 00002', '2024-03 00005']);
  for (const [a, b] of [['2023-09-01', '2024-08-31'], ['2024-09-01', '2025-08-31']]) for (const c of ['Voucher Numbering', 'Voucher Numbers']) assert.equal((await check(CO, c, a, b)).status, 'OK');
});

test('every way of posting uses it: bills, payments of one and of several, imports', async () => {
  const bill = (ref, date) => act(CO, 'bill.create', { bill: { partner_name: 'Lev', vendor_ref: ref, date, due_date: date, currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '6540', amount: 100 }] } });
  const a = await bill('A', '2023-11-01'), b = await bill('B', '2024-02-01'), c = await bill('C', '2024-10-01');
  assert.deepEqual(await nrs(CO, 'AP'), ['2023-11 00001', '2024-02 00002', '2024-10 00001']);
  await act(CO, 'payment.record', { date: '2023-12-01', bankAccount: '1930', allocations: [{ billId: a.billId, amount: 50 }] });
  await act(CO, 'payment.record', { date: '2024-03-01', bankAccount: '1930', allocations: [{ billId: a.billId, amount: 50 }, { billId: b.billId, amount: 50 }] });
  await act(CO, 'payment.record', { date: '2024-11-01', bankAccount: '1930', allocations: [{ billId: c.billId, amount: 100 }] });
  assert.deepEqual(await nrs(CO, 'BANK'), ['2023-12 00001', '2024-03 00002', '2024-11 00001']);
  await act(CO, 'journal.import', { entries: ['2023-12-05', '2024-01-05', '2024-12-05'].map((date) => ({ lines: [{ date, account_code: '6570', debit: 1, credit: 0 }, { date, account_code: '1930', debit: 0, credit: 1 }] })) });
  assert.deepEqual((await nrs(CO)).slice(-3).sort(), ['2023-12 00006', '2024-01 00007', '2024-12 00003']);
});

test('calendar years are as before', async () => {
  for (const d of ['2024-05-01', '2024-12-31', '2025-01-01']) await post(CAL, d);
  assert.deepEqual(await nrs(CAL), ['2024-05 00001', '2024-12 00002', '2025-01 00001']);
  assert.deepEqual((await db(`SELECT DISTINCT number_year AS y FROM vouchers WHERE company_id = '${CAL}' ORDER BY 1`)).map((r) => Number(r.y)), [2024, 2025]);
});

test('books numbered per calendar year keep their numbers; the next follows the highest, and Integrity says so', async () => {
  for (const d of ['2023-10-01', '2023-11-01', '2024-01-01']) await post(OLD, d);
  // As it was before: 1 and 2 in 2023, 1 again in 2024.
  await db(`UPDATE vouchers SET number_year = year(date) WHERE company_id = '${OLD}'`);
  await db(`UPDATE vouchers SET reference = '00001' WHERE company_id = '${OLD}' AND date = '2024-01-01'`);
  await db(`DELETE FROM journal_sequences WHERE company_id = '${OLD}'`);
  await post(OLD, '2024-02-01'); await post(OLD, '2024-09-01');
  assert.deepEqual((await nrs(OLD)).sort(), ['2023-10 00001', '2023-11 00002', '2024-01 00001', '2024-02 00003', '2024-09 00001']);
  const r = await check(OLD, 'Voucher Numbering', '2023-09-01', '2024-08-31');
  assert.equal(r.status, 'WARN'); assert.match(r.detail, /^Twice in the fiscal year.*MISC 00001$/);
  assert.equal((await check(OLD, 'Voucher Numbering', '2024-09-01', '2025-08-31')).status, 'OK');
});

// ── VAT of imported vouchers ────────────────────────────────────────────────
const V = 'IMPORT_AB';
const ver = (n, date, rows) => `#VER "A" "${n}" ${date} "V${n}"\n{\n${rows.map(([a, x]) => `#TRANS ${a} {} ${x}`).join('\n')}\n}\n`;
const accounts = { 1220: 'Inventarier', 1650: 'Momsfordran', 1930: 'Bank', 2610: 'Utgående moms', 2611: 'Utg 25', 2614: 'Utg omv', 2621: 'Utg moms 12', 2641: 'Ing moms', 2645: 'Ing utl', 2650: 'Redovisning', 3001: 'Försäljning', 3004: 'Momsfri', 6540: 'IT', 2640: 'Ing moms' };
const boxesOf = async (q) => { const r = await (await fetch(`${srv.baseUrl}/api/${V}/vat/file?${q}&check=1`)).json(); assert.ok(r.boxes, JSON.stringify(r)); return { ...r, by: Object.fromEntries(r.boxes.map((b) => [b.box, b.amount])) }; };

test('the VAT return reads imported vouchers from the VAT accounts, and says what it can’t tell', async () => {
  await company(V, '2024-01-01', '2024-12-31');
  const content = `#FLAGGA 0\n#SIETYP 4\n#FNAMN "Import AB"\n#RAR 0 20240101 20241231\n` + Object.entries(accounts).map(([c, n]) => `#KONTO ${c} "${n}"`).join('\n') + `\n#IB 0 2641 777\n#IB 0 1220 1000\n#IB 0 1930 -1777\n`
    + ver(1, '20240110', [[1930, 1250.5], [3001, -1000.4], [2611, -250.1]])        // sale
    + ver(2, '20240111', [[6540, 400], [2641, 100], [1930, -500]])                 // cost
    + ver(3, '20240112', [[1220, 8000], [2641, 2000], [1930, -10000]])             // a machine: no cost in it
    + ver(4, '20240113', [[1930, 250], [3001, -200], [2610, -50]])                 // BAS' group accounts
    + ver(5, '20240114', [[6540, 40], [2640, 10], [1930, -50]])
    + ver(6, '20240331', [[2611, 250.1], [2641, -2100], [1650, 1849.9]])           // settled: not a second time
    + ver(7, '20240701', [[6540, 1000], [2645, 250], [2614, -250], [1930, -1000]]) // reverse charge
    + ver(8, '20240702', [[1930, 500], [3004, -500]])                              // no VAT
    + ver(9, '20240703', [[1930, 112], [3001, -100], [2621, -12]]);                // an account no code uses
  const r = await act(V, 'sie.import', { content, dryRun: false }); assert.equal((r.failedVouchers || []).length, 0, JSON.stringify(r).slice(0, 600));

  const q1 = await boxesOf('start=2024-01-01&end=2024-03-31');
  assert.deepEqual(q1.by, { '05': 1200, 10: 300, 48: 2110 }); assert.equal(q1.payable.amount, -1810);
  assert.equal(q1.warnings.length, 1); assert.match(q1.warnings[0], /^5 imported vouchers have no VAT codes/);

  const q3 = await boxesOf('start=2024-07-01&end=2024-09-30'), all = q3.warnings.join('\n');
  assert.deepEqual(q3.by, { 30: 250, 48: 250 });
  assert.match(all, /which box they belong in: 2621/); assert.match(all, /reverse-charge purchases.*SIE A 7/); assert.match(all, /Imported sales without VAT, 500\.00/);

  const screen = await (await fetch(`${srv.baseUrl}/api/${V}/report?type=vat-return&start=2024-01-01&end=2024-03-31&format=csv`)).text();
  assert.match(screen, /48,imported 2641,.*2100\.00/);
});

test('a reversed import takes its VAT back out, and one booked here adds its own once', async () => {
  const [v] = await db(`SELECT batch_id FROM vouchers WHERE company_id = '${V}' AND reference = 'SIE A 2'`);
  await act(V, 'journal.reverse', { batchId: v.batch_id, reversalDate: '2024-02-01' });
  await act(V, 'journal.post', { lines: [{ date: '2024-02-01', account_code: '6540', debit: 300, credit: 0, vat_code: 'SE25' }, { date: '2024-02-01', account_code: '1930', debit: 0, credit: 375 }] });
  const r = await boxesOf('start=2024-01-01&end=2024-03-31');
  assert.equal(r.by[48], 2110 - 100 + 75);
  assert.equal(r.warnings.length, 1, r.warnings.join('\n'));
});
