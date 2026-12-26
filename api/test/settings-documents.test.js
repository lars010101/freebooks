'use strict';
/**
 * freeBooks — company settings and kept documents (Inbox/Settings/Documents
 * pass, 2026-12-07).
 *
 *   - base currency and jurisdiction can change before the first entry, not
 *     after;
 *   - a wrongly formatted contact detail names the field;
 *   - the attachment of a posted voucher is kept; a standalone document can
 *     be deleted.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'SDT';
const OWNER = 'owner@sdt';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'SDT Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: TD.periodId, start_date: TD.startDate, end_date: TD.endDate } });
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, userEmail: OWNER, ...body });
const attr = (key, value) => call('company.attr.save', { key, value });

test('base currency and jurisdiction: free before the first entry, fixed after', async () => {
  assert.equal((await attr('currency', 'EUR')).status, 200, 'no entries yet');
  assert.equal((await attr('currency', 'SEK')).status, 200);

  const p = await call('journal.post', { lines: [
    { date: TD.day20, account_code: '1930', debit: 500, credit: 0, description: 'SDT in' },
    { date: TD.day20, account_code: '3040', debit: 0, credit: 500, description: 'SDT in' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));

  const ccy = await attr('currency', 'EUR');
  assert.equal(ccy.status, 409, JSON.stringify(ccy.body));
  assert.match(ccy.body.error.message, /base currency can't change/);
  assert.equal((await attr('currency', 'SEK')).status, 200, 'saving the same value is fine');
  assert.equal((await attr('jurisdiction', 'SG')).status, 409, 'jurisdiction fixed too');
  const co = await sql(baseUrl, srv.adminToken, `SELECT currency, jurisdiction FROM v_companies_latest WHERE company_id = '${CO}'`);
  assert.equal(co[0].currency, 'SEK');
  assert.equal(co[0].jurisdiction, 'SE');
});

test('a wrongly formatted contact detail names the field', async () => {
  const r = await attr('contact_postnr', '12');
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error.message, /has the wrong format/);
});

test("a posted voucher's attachment is kept; a standalone document can go", async () => {
  const p = await call('journal.post', { lines: [
    { date: TD.day21, account_code: '5010', debit: 80, credit: 0, description: 'SDT rent' },
    { date: TD.day21, account_code: '1930', debit: 0, credit: 80, description: 'SDT rent' },
  ] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const pdf = Buffer.from('%PDF-1.4\n% SDT receipt\n').toString('base64');
  const up = await call('attachment.upload', { entityType: 'journal', entityId: p.body.data.batchId,
    filename: 'kvitto.pdf', contentBase64: pdf, contentType: 'application/pdf' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const id = up.body.data.attachment_id || up.body.data.attachmentId;
  const del = await call('attachment.delete', { attachmentId: id });
  assert.equal(del.status, 409, JSON.stringify(del.body));
  assert.match(del.body.error.message, /kept/);

  const doc = await call('attachment.upload', { entityType: 'document', entityId: 'sdt-doc-1',
    filename: 'notes.pdf', contentBase64: pdf, contentType: 'application/pdf' });
  assert.equal(doc.status, 200, JSON.stringify(doc.body));
  const del2 = await call('attachment.delete', { attachmentId: doc.body.data.attachment_id || doc.body.data.attachmentId });
  assert.equal(del2.status, 200, JSON.stringify(del2.body));
});
