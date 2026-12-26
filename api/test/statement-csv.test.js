'use strict';
/**
 * A bank's CSV file as banks save them (2026-12-26): older Windows text,
 * title lines above the header, other date formats — and never a payment lost
 * or a column guessed. All lines are made up.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { decodeText, normalizeDate, readStatementCsv, checkCriticalData, isMetadataRow } = require('../src/statement-csv');
const SE = require('../src/jurisdiction-packs').bankStatementConfigFor('SE');
const TD = testDates();
const read = (text, cfg = SE) => readStatementCsv(text, '', cfg);
const short = (r) => r.lines.map((l) => [l.date, l.description, l.amount]);

test('text: UTF-8, Windows (Latin-1) and UTF-16', () => {
  const s = 'Kortavgift Åkes Öl';
  assert.equal(decodeText(Buffer.from(s, 'utf8')), s);
  assert.equal(decodeText(Buffer.from(s, 'latin1')), s);
  assert.equal(decodeText(Buffer.from([0xE4, 0x20, 0x80])), 'ä €', 'the Windows euro sign');
  assert.equal(decodeText(Buffer.from('\uFEFF' + s, 'utf16le')), s);
  assert.equal(read('\uFEFFDatum;Text;Belopp\n2026-12-01;Hyra;-10,00').lines.length, 1);
});

test('dates: the clear ones are converted, the ambiguous ones are not guessed', () => {
  for (const d of ['2026-12-01', '2026/12/01', '2026.12.1', '20261201', '2026-12-01 10:22', '2026-12-01T10:22:05', '01.12.2026', '1 Dec 2026', '01-December-2026']) assert.equal(normalizeDate(d), '2026-12-01', d);
  for (const d of ['01/12/2026', '2026-13-01', '2026-02-30', 'Bank', '', '12345678', null]) assert.equal(normalizeDate(d), null, String(d));
});

test('the header is found below title lines, in any order, with a comma or semicolon', () => {
  const r = read('* Transaktioner Företagskonto, hämtade 2026-12-26\nExempelbolaget AB\n\nRadnummer,Bokföringsdag,Referens,Beskrivning,Belopp,Bokfört saldo\n1,2026-12-01,x,"Hyra, lokal","-1 000,00","5 000,00"\n2,2026-12-02,y,Kund,"250,50","5 250,50"\n');
  assert.equal(r.problem, undefined);
  assert.deepEqual(short(r), [['2026-12-01', 'Hyra, lokal', '-1 000,00'], ['2026-12-02', 'Kund', '250,50']]);
  assert.deepEqual(short(read('Reskontradatum;Transaktionsdatum;Text;Belopp;Saldo\n2026/12/01;2026/11/30;Hyra;-1000,00;5000,00')), [['2026-12-01', 'Hyra', '-1000,00']], 'the booking date');
  assert.deepEqual(short(read('Datum\tBeskrivning\tBelopp\n2026-12-01\tHyra\t-1,50')), [['2026-12-01', 'Hyra', '-1,50']]);
});

test('no header: read by position only when the lines fit; a balance is not a counterparty', () => {
  const r = read('2026-12-01 ;Kortavgift ;-75,00 ;"12.345,60"\n2026-12-02 ;Hyra ;-99,00 ;"12.246,60"');
  assert.deepEqual(r.lines[0], { date: '2026-12-01', amount: '-75,00', description: 'Kortavgift' });
  assert.equal(read('2026-12-01,Hyra,-10.00,Alfa AB,T1').lines[0].counterparty, 'Alfa AB');
  assert.equal(read('2026-12-01,Hyra,-10.00,Alfa AB,T1').lines[0].transaction_id, 'T1');
  assert.equal(read('2026-12-01,Hyra,-10.00\n2026-12-02,Okänt,').lines.length, 2, 'one line without an amount does not refuse the file');
});

test('columns that are not recognised refuse the file and are named', () => {
  assert.equal(read('Journal,Date,Rows/Date,Rows/Label,Rows/Amount\nBank,2026-12-01,2026-12-01,Avgift,"-75,00"\n').problem, 'unknown_columns: Journal | Date | Rows/Date | Rows/Label | Rows/Amount');
  assert.match(read('Datum;Text;In/ut\n2026-12-01;Hyra;-10,00').problem, /^unknown_columns: Datum \| Text \| In\/ut$/, 'no amount column');
  assert.match(read('Bokförd;Valutadatum;Text;Typ\n2026-12-01;2026-12-01;Hyra;x').problem, /^unknown_columns: Bokförd/);
  assert.deepEqual(read(''), { lines: [] });
});

test('only headings and balance rows are skipped; a row with an amount never is', () => {
  const skip = (date, description, amount) => isMetadataRow({ date, description, amount }, SE);
  assert.equal(skip('Exempelbolaget AB', '556677-8899', ''), true);
  assert.equal(skip('', 'Utgående saldo', '3 533,00'), true);
  assert.equal(skip('Ingående saldo', '', '3 533,00'), true);
  assert.equal(skip('Bank', 'Avgift', '-75,00'), false);
  assert.equal(skip('01/12/2026', 'Utjämning saldo', '-75,00'), false);
  assert.equal(checkCriticalData({ date: 'Bank', description: 'Avgift', amount: '-75,00' }).reason, 'unknown_date: Bank');
  assert.equal(checkCriticalData({ date: '2026-12-01', description: 'Avgift', amount: 'x' }).reason, 'missing amount');
});

let srv;
before(async () => { srv = await startTestServer({ withAdminToken: true }); });
after(async () => { await srv.cleanup(); });

test('uploaded: a Windows file pays its bill, and every other line is accounted for in Failed Input', async () => {
  const CO = 'CSVF';
  const call = async (action, body = {}) => { const r = await api(srv.baseUrl, action, { companyId: CO, ...body }); assert.equal(r.status, 200, action + ': ' + JSON.stringify(r.body)); return r.body.data; };
  await call('setup.add_company', { company: { company_id: CO, company_name: 'Exempelbolaget AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  await call('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(srv.baseUrl, srv.adminToken, `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent@x', '${CO}', 'agent', now(), 'test')`);
  await call('ai.attr.save', { key: 'agent_poll_interval_ms', value: '300' });
  await call('ai.attr.save', { key: 'agent_enabled', value: true });
  await call('bill.create', { bill: { partner_name: 'Åkes Städ AB', vendor_ref: 'S-1', date: TD.day20, due_date: TD.day25, currency: 'SEK', ap_account: '2440', lines: [{ description: 'Städning', expense_account: '5010', amount: 500 }] } });
  const upload = (text) => call('attachment.upload', { entityType: 'bank_statement', entityId: crypto.randomUUID(), filename: 'konto.csv', contentType: 'text/csv', contentBase64: Buffer.from(text, 'latin1').toString('base64') });
  const failed = async () => (await call('inbox.list', { status: 'rejections' })).items.flatMap((i) => i.rejected_lines);
  const until = async (f) => { for (let i = 0; i < 60; i++) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); } return null; };

  await upload(`Exempelbolaget AB\nDatum;Beskrivning;Belopp\n${TD.day21};ÅKES STÄD S-1;-500,00\nBank;Avgift;-75,00\n;Utgående saldo;1 000,00\n`);
  const lines = await until(async () => { const f = await failed(); return f.length ? f : null; });
  assert.deepEqual(lines.map((l) => l.reason), ['unknown_date: Bank'], 'the odd line is shown, the balance row is not');
  const p = await until(async () => { const r = await sql(srv.baseUrl, srv.adminToken, `SELECT lines, source_transaction_id FROM journal_proposals WHERE company_id = '${CO}'`); return r.length ? r : null; });
  assert.equal(p.length, 1);
  assert.match(p[0].source_transaction_id, /ÅKES STÄD S-1/);
  assert.match(p[0].lines, /"2440"/);

  await upload('Konto;Dag;Info;Summa\n1;2026-12-01;Hyra;-10,00\n');
  assert.ok(await until(async () => (await failed()).some((l) => l.reason === 'unknown_columns: Konto | Dag | Info | Summa')), 'the refusal names the columns');
});
