'use strict';
/**
 * From a bank file to a paid bill, the way it is used (2026-12-25): amounts as
 * Swedish banks print them, the right supplier's bill, nothing suggested for
 * unrelated lines, a wrong match redone, the bank account of a new company,
 * and the agent switched on without a restart.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { parseAmount, partnerNameMatch } = require('../src/mapping-utils');
const { _matchOpenItem } = require('../src/bank');
const TD = testDates();
const CO = 'BIMP';
let srv;

const call = async (action, body = {}) => {
  const r = await api(srv.baseUrl, action, { companyId: CO, ...body });
  assert.equal(r.status, 200, action + ': ' + JSON.stringify(r.body));
  return r.body.data;
};
const db = (q) => sql(srv.baseUrl, srv.adminToken, q);
const until = async (f, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); }
  return null;
};
const bill = async (partner, ref, amount, due = TD.day25) => (await call('bill.create', { bill: {
  partner_name: partner, vendor_ref: ref, date: TD.day20, due_date: due, currency: 'SEK', ap_account: '2440',
  lines: [{ description: 'Varor', expense_account: '4010', amount }] } })).billId;
const match = (description, amount, extra = {}) => call('bank.match', { line: { date: TD.day21, description, amount, ...extra } });
const suggest = async (m, src) => (await call('journal.propose', { userEmail: 'agent@bimp', lines: m.lines, source_transaction_id: src,
  _match_meta: { statement_account: '1930', evidence: m.evidence, settlement: m.settlement } })).proposalId;
const inboxRow = async (id) => (await call('inbox.list', { status: 'proposed' })).items.find((i) => i.payload_ref === id);

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await call('setup.add_company', { company: { company_id: CO, company_name: 'Exempelbolaget AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true } });
  await call('period.upsert', { period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  // This month too: undoing a payment is dated today.
  const today = new Date(), month = today.toISOString().slice(0, 7);
  await call('period.upsert', { period: { period_id: month, start_date: month + '-01',
    end_date: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).toISOString().slice(0, 10) } });
  await db(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent@bimp', '${CO}', 'agent', now(), 'test')`);
});
after(async () => { await srv.cleanup(); });

test('amounts as banks print them', () => {
  for (const s of ['-1250,00', '-1 250,00', '-1\u00a0250,00', '-1.250,00', '-1,250.00', '-1250.00', '\u22121 250,00', -1250]) assert.equal(parseAmount(s), -1250, String(s));
  for (const s of ['', 'abc', null]) assert.equal(parseAmount(s), null);
});

test('supplier names without the dots and rings', () => {
  assert.equal(partnerNameMatch('GAMMA STAD', 'Gamma Städ AB'), 'name');
  assert.equal(partnerNameMatch('GAMMA STÄD', 'Gamma Stad AB'), 'name');
});

test('which bill: the supplier the text names, else no guess', () => {
  const b = (id, partner, amount, ref) => ({ bill_id: id, partner_name: partner, vendor_ref: ref || id, amount, amount_home: amount, amount_paid: 0, outstanding: amount, currency: 'SEK' });
  const pick = (bills, amount, text) => { const m = _matchOpenItem(bills, amount, text, 'SEK', TD.day21, 0.15, null); return m && (m.bills || [m.bill]).map((x) => x.bill_id).join('+'); };
  const equal = [b('O-1', 'Omega Hyra AB', 8750), b('S-1', 'Sigma Hyra AB', 8750)];
  assert.equal(pick(equal, -8750, 'SIGMA HYRA'), 'S-1');
  assert.equal(pick(equal, -8750, 'BG 5050-1055'), null, 'named by neither');
  assert.equal(pick([b('S-1', 'Sigma AB', 500), b('S-2', 'Sigma AB', 500)], -500, 'BG 1'), 'S-1', 'one supplier: the one due first');
  assert.equal(pick([b('Z-9', 'Zeta AB', 2500), b('G-1', 'Gamma AB', 1000), b('G-2', 'Gamma AB', 1500)], -2500, 'GAMMA'), 'G-1+G-2', 'not the equal bill of another supplier');
  assert.equal(pick([b('K-1', 'Kappa AB', 1000), b('K-2', 'Kappa AB', 1500), b('K-3', 'Kappa AB', 9000)], -2500, 'KAPPA'), 'K-1+K-2', 'an exact sum before a part payment');
  const big = [b('X-1', 'Stor Leverans AB', 62500)];
  assert.equal(pick(big, -31000, 'LONER DECEMBER'), null);
  assert.equal(pick(big, -31000, 'STOR LEVERANS'), 'X-1', 'a part payment that names the supplier');
  assert.equal(pick([b('L-1', 'Liten AB', 60)], -20, 'KORTKOP'), null, '40 of 60 is no bank fee');
});

test('a comma amount matches through the API, on the chart’s bank account; money in pays no bill', async () => {
  await bill('Alfa Kontor AB', 'A-1001', 1250);
  const m = await match('ALFA KONTOR A-1001', '-1 250,00');
  assert.equal(m.matched, true, JSON.stringify(m));
  assert.deepEqual(m.lines.map((l) => [l.account_code, l.debit, l.credit]), [['2440', 1250, 0], ['1930', 0, 1250]]);
  assert.equal((await match('INBETALNING KUND', 1250)).matched, false);
  assert.equal((await match('ALFA KONTOR', '1250,00')).tier === 2, false, 'nor when it names the supplier');
});

test('the Inbox says which bill; a rejected or undone match can be suggested again', async () => {
  const wrong = await bill('Omega Hyra AB', 'O-1', 8750);
  const right = await bill('Sigma Hyra AB', 'S-1', 8750);
  const src = 'line-1';
  const again = () => match('HYRA O-1 S-1', -8750, { source_tx_id: src });
  const first = await again();
  assert.equal(first.evidence[0].bill_id, wrong);
  const p1 = await suggest(first, src);
  const row = await inboxRow(p1);
  assert.equal(row.counterparty, 'Omega Hyra AB');
  assert.deepEqual(row.bills.map((b) => [b.vendor_ref, b.open]), [['O-1', 8750]]);
  assert.equal((await again()).reason, 'duplicate', 'still waiting: not twice');

  await call('journal.reject', { proposalId: p1, note: 'wrong bill' });
  const second = await again();
  assert.equal(second.evidence[0].bill_id, right, 'not the rejected bill again');
  const p2 = await suggest(second, src);
  await call('journal.approve', { proposalId: p2 });
  assert.equal((await again()).reason, 'duplicate', 'posted: not twice');

  const [pay] = await db(`SELECT payment_id FROM payments WHERE company_id = '${CO}' AND bill_id = '${right}'`);
  await call('payment.void', { paymentId: pay.payment_id });
  const third = await again();
  assert.equal(third.evidence[0].bill_id, right, 'the only one left that was not rejected');
  await call('journal.approve', { proposalId: await suggest(third, src) });
  const { rows } = await call('bank.reconcile.list', { accountCode: '1930' });
  const cleared = rows.filter((r) => r.cleared).reduce((t, r) => t + Number(r.debit) - Number(r.credit), 0);
  assert.equal(cleared, -8750, 'the undone payment no longer counts as cleared');
  assert.equal((await call('bank.uncleared.list', { accountCode: '1930' })).rows.length, 0, 'an undone entry and its reversal are nothing to follow up');
});

test('switching the agent on processes an uploaded file at once; off stops it', async () => {
  await bill('Beta El AB', 'B-2002', 5000);
  await call('ai.attr.save', { key: 'agent_poll_interval_ms', value: '300' });
  await call('attachment.upload', { entityType: 'bank_statement', entityId: 'st-1', filename: 'dec.csv', contentType: 'text/csv',
    contentBase64: Buffer.from(`Datum;Beskrivning;Belopp;Saldo\n${TD.day21};BETA EL B-2002;-5000,00;1,00\n`).toString('base64') });
  await call('ai.attr.save', { key: 'agent_enabled', value: true });
  assert.equal((await call('agent.status')).running, true);
  const found = await until(async () => (await db(`SELECT lines FROM journal_proposals WHERE company_id = '${CO}' AND description LIKE 'BETA EL%'`))[0]);
  assert.ok(found, 'suggested without a restart');
  assert.match(found.lines, /"1930"/);
  await call('ai.attr.save', { key: 'agent_enabled', value: false });
  assert.equal((await call('agent.status')).running, false);
});

test('no bank account at all: the file is refused with what to do', async () => {
  await db(`UPDATE accounts SET default_role = NULL WHERE company_id = '${CO}' AND default_role = 'Cash'`);
  await call('attachment.upload', { entityType: 'bank_statement', entityId: 'st-2', filename: 'jan.csv', contentType: 'text/csv',
    contentBase64: Buffer.from(`Datum;Beskrivning;Belopp\n${TD.day21};X;-1,00\n`).toString('base64') });
  await call('ai.attr.save', { key: 'agent_enabled', value: true });
  const r = await until(async () => (await db(`SELECT rejected_lines AS x FROM input_rejections WHERE company_id = '${CO}'`)).find((q) => /no_bank_account/.test(q.x)));
  assert.ok(r, 'in Failed Input');
});
