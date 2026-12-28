'use strict';
/** Reports year over year: the company's own fiscal years, by name and dates. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api } = require('../test-utils/helpers');
const CO = 'YCOL';
let srv;
const act = async (action, body) => { const r = await api(srv.baseUrl, action, { companyId: CO, ...body }); assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`); return r.body.data; };
const heads = async (type, start, end) => { const r = await fetch(`${srv.baseUrl}/api/${CO}/report?type=${type}&start=${start}&end=${end}&step=yoy`), html = await r.text(); assert.equal(r.status, 200, html.slice(0, 200)); return [...html.matchAll(/<th class="num">(.*?)<\/th>/g)].map((m) => m[1]); };
const amounts = async (start, end) => { const t = await (await fetch(`${srv.baseUrl}/api/${CO}/report?type=bs&start=${start}&end=${end}&step=yoy&format=csv`)).text(), [h, ...ls] = t.trim().split('\n').map((l) => l.split(',')); const c = (n) => h.indexOf(n); return ls.filter((l) => l[c('account_code')] === '1930').map((l) => [l[c('period')], l[c('period_end')], Number(l[c('value')])]); };

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await act('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Brutet AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', vat_registered: false, fy_start: '2022-05-01', fy_end: '2023-02-28' } });
  for (const [period_id, start_date, end_date] of [['FY2023/24', '2023-03-01', '2024-02-29'], ['FY2024/25', '2024-03-01', '2025-02-28']]) await act('period.upsert', { period: { period_id, start_date, end_date } });
  for (const [date, n] of [['2022-06-01', 100], ['2024-02-29', 10], ['2025-02-28', 1]]) await act('journal.post', { lines: [{ date, account_code: '1930', debit: n, credit: 0 }, { date, account_code: '2081', debit: 0, credit: n }] });
});
after(async () => { await srv.cleanup(); });

test('the columns are the company’s years, by its own names, a short first year too', async () => {
  const first = (await act('period.list')).find((p) => String(p.start_date).startsWith('2022')).period_name || (await act('period.list')).find((p) => String(p.start_date).startsWith('2022')).period_id;
  for (const type of ['bs', 'pl', 'cf']) assert.deepEqual(await heads(type, '2024-03-01', '2025-02-28'), [first, 'FY2023/24', 'FY2024/25'], type);
  assert.deepEqual(await amounts('2024-03-01', '2025-02-28'), [[first, '2023-02-28', 100], ['FY2023/24', '2024-02-29', 110], ['FY2024/25', '2025-02-28', 111]]);
  assert.deepEqual(await heads('bs', '2023-03-01', '2024-02-29'), [first, 'FY2023/24'], 'up to the year shown');
});
test('other dates: the same days in the years before, named by them', async () => {
  assert.deepEqual((await heads('bs', '2024-01-01', '2024-12-31')), ['2020', '2021', '2022', '2023', '2024']);
  assert.deepEqual((await heads('bs', '2023-06-01', '2024-05-31')).slice(-1), ['2023-06-01 – 2024-05-31']);
});
