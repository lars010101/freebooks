'use strict';
/**
 * freeBooks — Getting started (#330, 2026-12-11).
 *
 *   - a new company sees the checklist with only "Company created" done;
 *   - steps tick themselves off from data (opening balances → books and bank,
 *     an AI endpoint → ai);
 *   - skip / undo skip / hide; a required step can't be skipped;
 *   - when every step is done or skipped the list stops showing for good;
 *   - the Inbox embeds the status, and lists carry an empty-state message.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv;
let baseUrl;
const CO = 'ONB';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'Onboarding AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await api(baseUrl, 'period.upsert', { companyId: CO, period: { period_id: 'FY' + TD.fyStart.slice(0, 4), start_date: TD.fyStart, end_date: TD.fyEnd } });
});
after(async () => { await srv.cleanup(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, ...body });
const status = async () => (await call('onboarding.status', {})).body.data;
const step = (s, id) => s.steps.find((x) => x.id === id);

test('a new company sees the checklist with only the company done', async () => {
  const s = await status();
  assert.equal(s.show, true);
  assert.deepEqual(s.steps.map((x) => x.id), ['company', 'books', 'bank', 'ai', 'statement', 'approved']);
  assert.deepEqual(s.steps.filter((x) => x.done).map((x) => x.id), ['company']);
  assert.match(step(s, 'bank').hint, /1930/, 'names the pack\'s bank account');
  assert.equal(step(s, 'books').href, `/${CO}/start`);
});

test('steps tick themselves off from the company\'s data', async () => {
  const r = await call('journal.post', { description: 'Opening balances', lines: [
    { date: TD.fyStart, account_code: '1930', debit: 1000, credit: 0, description: 'Opening balance' },
    { date: TD.fyStart, account_code: '2081', debit: 0, credit: 1000, description: 'Opening balance' },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await call('ai.attr.save', { key: 'llm_endpoint_url', value: 'http://127.0.0.1:9/v1' });
  const s = await status();
  assert.equal(step(s, 'books').done, true);
  assert.equal(step(s, 'bank').done, true);
  assert.equal(step(s, 'ai').done, true);
  assert.equal(step(s, 'statement').done, false);
  assert.equal(s.doneCount, 4);
});

test('skip, undo, hide; a required step cannot be skipped; done for good', async () => {
  assert.equal((await call('onboarding.set', { skip: 'company' })).status, 400);
  let s = (await call('onboarding.set', { skip: 'statement' })).body.data;
  assert.equal(step(s, 'statement').skipped, true);
  s = (await call('onboarding.set', { unskip: 'statement' })).body.data;
  assert.equal(step(s, 'statement').skipped, false);

  s = (await call('onboarding.set', { hidden: true })).body.data;
  assert.equal(s.show, false);
  s = (await call('onboarding.set', { hidden: false })).body.data;
  assert.equal(s.show, true);

  await call('onboarding.set', { skip: 'statement' });
  s = (await call('onboarding.set', { skip: 'approved' })).body.data;
  assert.equal(s.remaining, 0);
  assert.equal(s.show, false, 'all done or skipped');
  await call('ai.attr.save', { key: 'llm_endpoint_url', value: '' });
  assert.equal((await status()).show, false, 'stays done when something later changes');
});

test('the Inbox embeds the status and the lists say what to do when empty', async () => {
  await call('onboarding.set', { hidden: false });
  await call('onboarding.set', { unskip: 'approved' });
  const html = await (await fetch(`${baseUrl}/${CO}/inbox`)).text();
  const m = html.match(/var GS = (.*?);\n/);
  assert.ok(m, 'status embedded');
  assert.equal(JSON.parse(m[1]).show, true);
  assert.match(html, /id="gs-panel"/);
  assert.match(html, /empty: 'No proposals waiting/);
});

test('Settings → Company shows the list and brings it back after Hide', async () => {
  await call('onboarding.set', { hidden: true });
  let row = (await call('company.attr.list', {})).body.data.find((x) => x.key === 'getting_started');
  assert.equal(row.value, false);
  assert.equal(row.display, 'Hidden');
  assert.equal((await call('company.attr.save', { key: 'getting_started', value: true })).status, 200);
  row = (await call('company.attr.list', {})).body.data.find((x) => x.key === 'getting_started');
  assert.equal(row.value, true);
  assert.equal(row.display, 'Shown on the Inbox');
  assert.equal((await status()).show, true);
});
