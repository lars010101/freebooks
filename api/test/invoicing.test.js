'use strict';
/**
 * freeBooks — customer invoices, stage 1 of #1: the switch, the company's
 * invoice settings, the logo, a customer's VAT code and the invoice tables.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();

let srv, base;
const SE = 'INVSE', SG = 'INVSG';
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const bad = async (co, action, body, re) => { const r = await call(co, action, body); assert.notEqual(r.status, 200, `${action} ${JSON.stringify(body)} was accepted`); assert.match(JSON.stringify(r.body), re); };
const q = (s) => sql(base, srv.adminToken, s);
const rows = async (s) => { const r = await q(s); return r.rows || r.body?.rows || r; };
const page = async (path) => { const r = await fetch(base + path); return { status: r.status, text: await r.text() }; };
const attrs = async (co) => Object.fromEntries((await good(co, 'invoicing.attr.list')).map((a) => [a.key, a]));
const set = (co, key, value) => call(co, 'invoicing.attr.save', { key, value });

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const [id, jurisdiction, currency, tax_id] of [[SE, 'SE', 'SEK', '556016-0680'], [SG, 'SG', 'SGD', '']]) {
    await good(id, 'setup.add_company', { company: { company_id: id, company_name: id + ' Test', jurisdiction, currency, tax_id, fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true } });
  }
});
after(async () => { await srv.cleanup(); });

test('off by default: no menu entry, no Settings tab, and the page says how to turn it on', async () => {
  const p = await page(`/${SE}/receivables`);
  assert.equal(p.status, 200);
  assert.match(p.text, /turned off/); assert.doesNotMatch(p.text, /customers-table/);
  assert.doesNotMatch(p.text, /"key":"receivables"/);
  assert.doesNotMatch((await page(`/${SE}/settings`)).text, /tab-invoicing/);
});

test('turning it on gives a company set up earlier its default accounts and VAT number', async () => {
  // As such a company is: no Default on the accounts, and 3040 missing.
  await q(`UPDATE accounts SET default_role = NULL WHERE company_id = '${SE}' AND default_role IN ('AR', 'Sales')`);
  await q(`DELETE FROM accounts WHERE company_id = '${SE}' AND account_code = '3040'`);
  await good(SE, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  const r = await rows(`SELECT account_code, default_role FROM accounts WHERE company_id = '${SE}' AND default_role IN ('AR', 'Sales') ORDER BY account_code`);
  assert.deepEqual(r.map((x) => [x.account_code, x.default_role]), [['1510', 'AR'], ['3040', 'Sales']]);
  assert.equal((await attrs(SE)).vat_number.value, 'SE556016068001');
  const p = await page(`/${SE}/receivables`);
  assert.match(p.text, /customers-table/); assert.match(p.text, /"key":"receivables"/);
  assert.match((await page(`/${SE}/settings`)).text, /tab-invoicing/);
  assert.doesNotMatch((await page(`/${SG}/payables`)).text, /"key":"receivables"/, 'another company is not affected');
});

test('a default the company chose itself is kept', async () => {
  await good(SE, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: false });
  await q(`UPDATE accounts SET default_role = NULL WHERE company_id = '${SE}' AND default_role = 'Sales'`);
  await q(`UPDATE accounts SET default_role = 'Sales' WHERE company_id = '${SE}' AND account_code = '3010'`);
  await good(SE, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  const r = await rows(`SELECT account_code FROM accounts WHERE company_id = '${SE}' AND default_role = 'Sales'`);
  assert.deepEqual(r.map((x) => x.account_code), ['3010']);
});

test('Sweden: values are checked and stored in one form', async () => {
  for (const [k, v, shown] of [['vat_number', 'se 556016-068001', 'SE556016068001'], ['bankgiro', '50501055', '5050-1055'], ['iban', 'SE45 5000 0000 0583 9825 7466', 'SE45 5000 0000 0583 9825 7466'], ['f_tax', true, 'Yes'], ['terms_days', '20', '20'], ['footer', 'Tack!', 'Tack!']]) {
    const r = await set(SE, k, v); assert.equal(r.status, 200, k + JSON.stringify(r.body));
    assert.equal((await attrs(SE))[k].display, shown);
  }
  for (const [k, v, re] of [['vat_number', 'SE123', /12 digits/], ['bankgiro', '5050-1056', /./], ['iban', 'SE00', /./], ['terms_days', '-1', /0 to 365/], ['terms_days', '', /0 to 365/], ['terms_days', '1.5', /0 to 365/], ['footer', 'x'.repeat(501), /500/], ['bank_account', '1', /Unknown/], ['nope', '1', /Unknown/]]) await bad(SE, 'invoicing.attr.save', { key: k, value: v }, re);
  assert.equal((await attrs(SE)).bankgiro.display, '5050-1055', 'a refused value changes nothing');
});

test('Singapore asks for its own things', async () => {
  const a = await attrs(SG);
  assert.equal(a.vat_number.label, 'GST registration number');
  assert.ok(a.bank_account && !a.bankgiro && !a.f_tax);
});

test('the number series can be set until it is used', async () => {
  assert.equal((await attrs(SE)).next_number.value, 1);
  await good(SE, 'invoicing.attr.save', { key: 'next_number', value: 1042 });
  await good(SE, 'invoicing.attr.save', { key: 'next_number', value: 1043 });
  assert.equal((await attrs(SE)).next_number.value, 1043);
  await bad(SE, 'invoicing.attr.save', { key: 'next_number', value: 0 }, /whole number/);
  const ins = (id, n) => q(`INSERT INTO invoices (company_id, invoice_id, partner_name, date, currency, invoice_number) VALUES ('${SE}', '${id}', 'Kund', '${TD.startDate}', 'SEK', ${n})`);
  await ins('d1', 'NULL'); await ins('d2', 'NULL');   // drafts have no number
  await good(SE, 'invoicing.attr.save', { key: 'next_number', value: 1042 });
  await ins('i1', 1042);
  const twice = await ins('i2', 1042).then((r) => JSON.stringify(r), (e) => String(e));
  assert.match(twice, /[Cc]onstraint|[Dd]uplicate/, 'one invoice per number');
  await bad(SE, 'invoicing.attr.save', { key: 'next_number', value: 2000 }, /can’t be changed/);
  assert.equal((await attrs(SE)).next_number.readonly, true);
});

test('logo: PNG or JPEG only, replaced and removed', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await good(SE, 'invoicing.logo.save', { logo: png });
  await good(SE, 'invoicing.logo.save', { logo: png });
  assert.equal((await good(SE, 'invoicing.logo.get')).logo, png);
  assert.equal((await good(SG, 'invoicing.logo.get')).logo, null);
  for (const x of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,PHN2Zz48L3N2Zz4=', 'https://example.com/a.png', 'data:image/png;base64,iVBORw0K"><script>']) await bad(SE, 'invoicing.logo.save', { logo: x }, /PNG or JPEG/);
  await bad(SE, 'invoicing.logo.save', { logo: 'data:image/png;base64,iVBORw0K' + 'A'.repeat(700000) }, /too large/);
  await good(SE, 'invoicing.logo.save', { logo: null });
  assert.equal((await good(SE, 'invoicing.logo.get')).logo, null);
});

test('a customer’s VAT code: a sales code, kept by an update that doesn’t send it', async () => {
  const c = { name: 'Kund AB', is_vendor: false, is_customer: true };
  await bad(SE, 'partner.upsert', { partner: { ...c, default_sales_vat_code: 'NOPE' } }, /Unknown VAT code/);
  await bad(SE, 'partner.upsert', { partner: { ...c, default_sales_vat_code: 'SERC' } }, /for purchases/);
  const { partnerId } = await good(SE, 'partner.upsert', { partner: { ...c, default_sales_vat_code: 'SE25' } });
  await good(SE, 'partner.upsert', { partner: { ...c, partner_id: partnerId, is_active: false } });
  const [p] = await good(SE, 'partner.list', { partner_type: 'customer' });
  assert.equal(p.default_sales_vat_code, 'SE25'); assert.equal(p.is_active, false);
  // With an invoice it stays.
  await q(`INSERT INTO invoices (company_id, invoice_id, partner_id, partner_name, date, currency) VALUES ('${SE}', 'p1', '${partnerId}', 'Kund AB', '${TD.startDate}', 'SEK')`);
  await bad(SE, 'partner.delete', { partnerId }, /deactivate/);
  assert.equal((await good(SE, 'partner.get', { partnerId })).invoice_count, 1);
});

test('deleting a company takes its invoices, series and logo with it', async () => {
  await good(SG, 'invoicing.attr.save', { key: 'next_number', value: 5 });
  await good(SG, 'company.delete');
  for (const x of ['invoices', 'invoice_lines', 'invoice_sequences', 'company_logos']) assert.equal(Number((await rows(`SELECT count(*) AS n FROM ${x} WHERE company_id = '${SG}'`))[0].n), 0, x);
});
