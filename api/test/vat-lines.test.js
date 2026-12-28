'use strict';
/** VAT entered straight on a VAT account: its code, when it must be chosen, and what is asked first. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), CO = 'VLINE';
let srv, month = 0;
const call = (action, body) => api(srv.baseUrl, action, { companyId: CO, ...body });
const boxesOn = async (day) => {
  const out = {};
  for (const l of (await (await fetch(`${srv.baseUrl}/api/${CO}/report?type=vat-return&start=${day}&end=${day}&format=csv`)).text()).trim().split('\n').slice(1)) { const c = l.split(','); out[c[0]] = (out[c[0]] || 0) + Number(c[c.length - 1]); }
  return out;
};
/** Posts in a month of its own → { status, body, boxes, lines }. */
const post = async (lines, more = {}) => {
  const m = String(++month).padStart(2, '0'), date = `${Y}-${m}-10`;
  const r = await call('journal.post', { lines: lines.map(([account_code, amount, vat_code]) => ({ date, account_code, debit: Math.max(amount, 0), credit: Math.max(-amount, 0), ...(vat_code ? { vat_code } : {}) })), ...more });
  const v = r.status === 200 ? await boxesOn(date) : null;
  const q = await sql(srv.baseUrl, srv.adminToken, `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = '${CO}' AND date = '${date}'`);
  return { status: r.status, ...r.body, n: Number((q.rows || q.body?.rows || q)[0].n), boxes: v && v };
};
before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  const r = await call('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempel AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: true, fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});
after(async () => { await srv.cleanup(); });

test('a correction on the input VAT account gets the code itself, and nothing is added', async () => {
  const r = await post([['6540', 77.6], ['2641', -77.6]]);
  assert.equal(r.status, 200, JSON.stringify(r)); assert.deepEqual([r.n, r.boxes], [2, { 48: -77.6 }]);
  const own = await post([['6540', 100], ['2641', 25, 'SE25'], ['1930', -125]]);
  assert.deepEqual([own.status, own.n, own.boxes], [200, 3, { 48: 25 }]);
});
test('output VAT: 25 % can be two boxes, so it is chosen; then the value goes with it', async () => {
  const no = await post([['1930', 1250], ['3040', -1000], ['2611', -250]]);
  assert.equal(no.status, 400); assert.match(JSON.stringify(no), /VAT_CODE_NEEDED/); assert.match(JSON.stringify(no), /Line 3: choose a VAT code.*SE25, SERENT/); assert.equal(no.n, 0);
  assert.deepEqual((await post([['1930', 1250], ['3040', -1000], ['2611', -250, 'SE25']])).boxes, { '05': 1000, 10: 250 });
  assert.deepEqual((await post([['3040', 26], ['2611', -26, 'SE25']])).boxes, { '05': -26, 10: 26 }, 'moved between the sale and its VAT');
  const wrong = await post([['6540', 100], ['2641', 25, 'SE12'], ['1930', -125]]);
  assert.equal(wrong.status, 400); assert.match(JSON.stringify(wrong), /doesn’t use account 2641/);
});
test('buying equipment counts too; moving VAT needs no code', async () => {
  assert.deepEqual((await post([['1220', 1000], ['2641', 250], ['1930', -1250]])).boxes, { 48: 250 });
  const r = await post([['2611', 250], ['2641', -100], ['2650', -150]], { askFirst: true });
  assert.deepEqual([r.status, r.data.posted, r.boxes], [200, true, {}]);
});
test('a cost against the settlement account is asked about first, and can be posted', async () => {
  const asked = await post([['6540', 77.6], ['1650', -77.6]], { askFirst: true });
  assert.deepEqual([asked.data.posted, asked.n], [false, 0]); assert.match(asked.data.ask[0], /1650 won’t reach the VAT return.*use 2641/);
  const r = await post([['6540', 77.6], ['1650', -77.6]]);
  assert.equal(r.data.posted, true); assert.ok(r.data.warnings.some((w) => /1650 won’t reach/.test(w)));
  for (const lines of [[['1930', 100], ['1650', -100.4], ['3740', 0.4]], [['1930', 110], ['1650', -100], ['8314', -10]]]) assert.equal((await post(lines, { askFirst: true })).data.posted, true, 'a refund');
});
