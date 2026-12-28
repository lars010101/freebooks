'use strict';
/** The VAT return as a file (Skatteverket's eSKDUpload 6.0), and what stops it. */
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert');
const { startTestServer, api, sql } = require('../test-utils/helpers');
const { emitVatFile } = require('../../db/jurisdictions/SE/emitters/eskd');

const CO = 'MOMS_AB';
let srv;
const act = async (action, body) => { const r = await api(srv.baseUrl, action, { companyId: CO, ...body }); assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`); return r.body.data; };
const get = (q, more = '') => fetch(`${srv.baseUrl}/api/${CO}/vat/file?${q}${more}`);
const Q1 = 'start=2025-01-01&end=2025-03-31', Q2 = 'start=2025-04-01&end=2025-06-30', Q3 = 'start=2025-07-01&end=2025-09-30';
const bill = (vendor_ref, date, amount, vat_code) => act('bill.create', { bill: { partner_name: 'Lev', vendor_ref, date, due_date: date, currency: 'SEK', ap_account: '2440', lines: [{ expense_account: '6540', amount, vat_code }] } });
const post = (date, lines) => act('journal.post', { lines: lines.map(([account_code, debit, credit, vat_code]) => ({ date, account_code, debit, credit, ...(vat_code ? { vat_code } : {}) })) });

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  await act('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempelbolaget AB', tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, vat_frequency: 'quarterly', fy_start: '2025-01-01', fy_end: '2025-12-31' } });
});
after(async () => { await srv.cleanup(); });

test('the file has the boxes of the return on screen, in whole kronor, and its own total', async () => {
  await post('2025-01-10', [['1930', 1563.74, 0], ['3040', 0, 1250.99, 'SE25']]);
  await bill('A1', '2025-02-01', 100.5, 'SE25');
  await bill('A2', '2025-02-02', 400, 'SERC');
  const onScreen = {};
  for (const l of (await (await fetch(`${srv.baseUrl}/api/${CO}/report?type=vat-return&${Q1}&format=csv`)).text()).trim().split('\n').slice(1)) { const c = l.split(','); onScreen[c[0]] = (onScreen[c[0]] || 0) + Number(c[c.length - 1]); }
  const r = await get(Q1);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /moms-2025-03\.xml/);
  const text = Buffer.from(await r.arrayBuffer()).toString('latin1');
  const value = (tag) => Number((text.match(new RegExp(`<${tag}>(-?\\d+)</${tag}>`)) || [])[1]);
  for (const [box, tag] of [['05', 'ForsMomsEjAnnan'], ['10', 'MomsUtgHog'], ['21', 'InkopTjanstAnnatEg'], ['30', 'MomsInkopUtgHog'], ['48', 'MomsIngAvdr']]) assert.equal(value(tag), Math.trunc(Math.round(onScreen[box] * 100) / 100), `box ${box}`);
  assert.equal(value('MomsBetala'), value('MomsUtgHog') + value('MomsInkopUtgHog') - value('MomsIngAvdr'));
  assert.ok(text.includes('<OrgNr>556677-8899</OrgNr>') && text.includes('<Period>202503</Period>'), text);
  assert.ok(!/ForsOvrigt|>-?\d+\.\d/.test(text), 'empty boxes are left out, no decimals');
});

test('laid out like Skatteverket’s own example', () => {
  const f = emitVatFile({ orgNumber: '5560000175', end: '2024-01-31', payable: { tag: 'MomsBetala', amount: -30000 },
    boxes: [{ tag: 'ForsMomsEjAnnan', amount: 100000 }, { tag: 'MomsUtgHog', amount: 25000 }, { tag: 'MomsIngAvdr', amount: 55000 }] });
  assert.equal(f.replace(/\r\n/g, '\n'), `<?xml version="1.0" encoding="ISO-8859-1"?>
<eSKDUpload Version="6.0">
<OrgNr>556000-0175</OrgNr>
<Moms>
<Period>202401</Period>
<ForsMomsEjAnnan>100000</ForsMomsEjAnnan>
<MomsUtgHog>25000</MomsUtgHog>
<MomsIngAvdr>55000</MomsIngAvdr>
<MomsBetala>-30000</MomsBetala>
</Moms>
</eSKDUpload>
`);
});

test('a period with nothing in it gives a file with 0', async () => {
  const text = await (await get(Q3)).text();
  assert.match(text, /<Period>202509<\/Period>\s*<MomsBetala>0<\/MomsBetala>/);
  assert.deepEqual((await (await get(Q3, '&check=1')).json()).warnings, []);
  await post('2025-08-01', [['6570', 50, 0], ['1930', 0, 50]]);
  assert.match((await (await get(Q3, '&check=1')).json()).warnings[0], /return is empty, but 1 voucher/);
});

test('VAT the return doesn’t have is shown against the books; emptying the VAT accounts is not', async () => {
  const warnings = async () => (await (await get(Q2, '&check=1')).json()).warnings;
  await post('2025-06-30', [['2611', 250, 0], ['2650', 0, 250]]);
  assert.deepEqual(await warnings(), []);
  // As posted before codes were asked for: put there without one.
  const v = await post('2025-05-05', [['6540', 100, 0], ['2641', 25, 0], ['1930', 0, 125]]);
  await sql(srv.baseUrl, srv.adminToken, `UPDATE voucher_lines SET vat_code = NULL, vat_amount = 0, vat_amount_home = 0 WHERE batch_id = '${v.batchId}'`);
  await post('2025-06-30', [['6540', 77.6, 0], ['1650', 0, 77.6]]);
  await post('2025-06-30', [['1930', 5935, 0], ['1650', 0, 5925], ['8314', 0, 10]]); // a refund with interest is no difference
  const { compare: c } = await (await get(Q2, '&check=1')).json();
  assert.deepEqual([c.returned, c.books, c.difference], [0, 52.6, 52.6]);
  assert.deepEqual(c.vouchers.map((x) => [x.date, x.amount]), [['2025-05-05', -25], ['2025-06-30', 77.6]]);
  assert.match(c.vouchers[0].voucher, /^MISC \d{5}$/);
});

test('refused in words: period not over, no box, no organisation number', async () => {
  const no = async (q) => { const r = await get(q); assert.equal(r.status, 409); return JSON.stringify(await r.json()); };
  const y = new Date().getUTCFullYear() + 1;
  assert.match(await no(`start=${y}-01-01&end=${y}-12-31`), /PERIOD_NOT_OVER/);
  await sql(srv.baseUrl, srv.adminToken, `UPDATE vat_codes SET report_box = '05/,48' WHERE company_id = '${CO}' AND vat_code = 'SE25'`);
  assert.match(await no(Q1), /NO_BOX/);
  await sql(srv.baseUrl, srv.adminToken, `UPDATE vat_codes SET report_box = '05,99/,48' WHERE company_id = '${CO}' AND vat_code = 'SE25'`);
  assert.match(await no(Q1), /SE25/);
  await sql(srv.baseUrl, srv.adminToken, `UPDATE companies SET tax_id = NULL WHERE company_id = '${CO}'`);
  assert.match(await no(Q1), /ORG_NUMBER/);
});
