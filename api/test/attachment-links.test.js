'use strict';
/**
 * freeBooks — one source document for many entries (2026-12-08).
 *
 * A bank statement is the source document of every proposal made from its
 * lines: journal.propose with source_attachment_id links it (no copy), the
 * proposal counts it, attachment.list shows it, approval moves the link to
 * the posted batch, and the statement is then kept (underlag).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'ALT';
const OWNER = 'owner@alt';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'ALT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });

test('a statement linked to its lines\' proposals and vouchers, listed once, then kept', async () => {
  const up = await call('attachment.upload', { entityType: 'bank_statement', entityId: 'alt-stmt-1', filename: 'skattekonto.pdf',
    contentBase64: Buffer.from('%PDF-1.4 statement').toString('base64'), contentType: 'application/pdf', statementAccount: '1630' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const statementId = up.body.data.attachment_id;

  const ids = [];
  for (const [d, amt] of [[TD.day20, 3], [TD.day21, 4]]) {
    const p = await call('journal.propose', { description: 'Intäktsränta', source_attachment_id: statementId, lines: [
      { date: d, account_code: '1630', debit: amt, credit: 0, description: 'Intäktsränta' },
      { date: d, account_code: '8314', debit: 0, credit: amt, description: 'Intäktsränta' },
    ] });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.data.attachment_count, 1, 'the statement counts as its source document');
    assert.ok(!p.body.data.warnings.includes('no_underlag'));
    ids.push(p.body.data.proposalId);
  }

  const list = await call('attachment.list', { entityType: 'journal_proposal', entityId: ids[0] });
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].attachment_id, statementId);
  assert.equal(list.body.data[0].linked, true);
  const docs = await call('attachment.list', {});
  assert.equal(docs.body.data.filter((a) => a.attachment_id === statementId).length, 1, 'Documents lists it once');

  const a = await call('journal.approve', { proposalId: ids[0] });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const v = await call('attachment.list', { entityType: 'journal', entityId: a.body.data.batchId });
  assert.equal(v.body.data.length, 1, 'the voucher shows the statement');
  assert.equal(v.body.data[0].attachment_id, statementId);

  const del = await call('attachment.delete', { attachmentId: statementId });
  assert.equal(del.status, 409, 'kept: underlag of a posted voucher — ' + JSON.stringify(del.body));
});

test('approval takes a journal; a statement line\'s choice is remembered for its account', async () => {
  const js = (await call('journals.list', {})).body.data;
  const bank = js.find((j) => j.code === 'BANK');
  const misc = js.find((j) => j.code === 'MISC');
  assert.ok(bank && misc, 'SE pack has BANK and MISC');
  const p = await call('journal.propose', { description: 'Ränta', _match_meta: { statement_account: '1630', tier: 4 }, journalId: bank.journal_id, lines: [
    { date: TD.day22, account_code: '1630', debit: 5, credit: 0, description: 'Ränta' },
    { date: TD.day22, account_code: '8314', debit: 0, credit: 5, description: 'Ränta' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal((await call('journal.approve', { proposalId: p.body.data.proposalId, journalId: 'nope' })).status, 400, 'unknown journal');
  const a = await call('journal.approve', { proposalId: p.body.data.proposalId, journalId: misc.journal_id });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const je = await sql(baseUrl, srv.adminToken, `SELECT DISTINCT journal_id FROM journal_entries WHERE company_id = '${CO}' AND batch_id = '${a.body.data.batchId}'`);
  assert.deepEqual(je.map((r) => r.journal_id), [misc.journal_id], 'numbered in the chosen journal');
  const st = await sql(baseUrl, srv.adminToken, `SELECT "value" AS v FROM settings WHERE company_id = '${CO}' AND "key" = 'statement_journal:1630'`);
  assert.equal(st[0].v, misc.journal_id, 'remembered for 1630');
});
