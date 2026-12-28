// tests/full-year.mjs — a whole year of bookkeeping, checked against books
// kept by hand. For each event this file says what must be posted (account,
// amount, day, VAT boxes); the ledger and every report are then compared with
// that, never with the app's own ledger. Runs for a company on the invoice
// method and one on the cash method, over a fiscal year, its close and the
// start of the next.
//   Run: node tests/full-year.mjs        ONLY=cash … one of them
import { startServer } from './lib/test-server.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log('  ✓', name); return true; }
  fail++; console.log('  ✗ FAIL:', name, detail === undefined ? '' : '— ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))); return false;
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const near = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.0101;

// Two finished years: closing entries are dated at year end, and future dates are refused.
const Y0 = new Date().getUTCFullYear() - 2, Y1 = Y0 + 1, NOW = Y0 + 2;
const d = (md, y = Y0) => `${y}-${md}`;

/** Differences between two {key: amount} maps, as text; '' when equal. */
export const diff = (want, got) => [...new Set([...Object.keys(want), ...Object.keys(got)])].sort()
  .filter((k) => !near(want[k], got[k])).map((k) => `${k}: expected ${r2(want[k])}, got ${r2(got[k])}`).join('; ');

async function year(srv, method) {
  const cash = method === 'cash', CO = cash ? 'FYC' : 'FYA', tag = cash ? 'Cash method' : 'Invoice method';
  const call = async (action, body = {}) => {
    const r = await fetch(`${srv.baseUrl}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) });
    const j = await r.json(); if (j.ok === false) throw new Error(`${action}: ${JSON.stringify(j.error)}`); return j.data;
  };
  const sql = async (q) => {
    const r = await fetch(`${srv.baseUrl}/api/admin/query`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv.adminToken}` }, body: JSON.stringify({ sql: q }) });
    const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j.rows || [];
  };

  // ── The books kept by hand ──
  const book = [];      // { date, acct, amt (debit +), cc, pc }
  const boxes = [];     // { date, box, amt }
  const seen = new Set();
  /** Run one event, then compare what it posted with what it must post. */
  const event = async (name, date, run, want, vat = {}, centers = {}) => {
    let out;
    try { out = await run(); } catch (e) { ok(`${tag}: ${name}`, false, e.message); }
    const rows = (await sql(`SELECT batch_id, CAST(date AS VARCHAR) AS date, account_code, debit_home, credit_home FROM journal_entries WHERE company_id='${CO}'`)).filter((r) => !seen.has(r.batch_id));
    rows.forEach((r) => seen.add(r.batch_id));
    const got = {}, expected = {};
    for (const r of rows) { const k = `${r.date.slice(0, 10)} ${r.account_code}`; got[k] = (got[k] || 0) + Number(r.debit_home) - Number(r.credit_home); }
    for (const [a, v] of Object.entries(want)) {
      const [acct, day] = a.split('@'); const on = day || date;
      expected[`${on} ${acct}`] = v;
    }
    for (const [box, amt] of Object.entries(vat)) boxes.push({ date, box, amt });
    // The reports are compared with what was really posted, so that an event
    // booked wrongly is reported once, here, and not again by every report.
    for (const r of rows) book.push({ batch: r.batch_id, date: r.date.slice(0, 10), acct: r.account_code, dr: Number(r.debit_home), cr: Number(r.credit_home), amt: Number(r.debit_home) - Number(r.credit_home), ...(centers[`${r.account_code} ${Number(r.debit_home) - Number(r.credit_home)}`] || centers[r.account_code] || {}) });
    const x = diff(expected, got); ok(`${tag}: ${name}`, !x, x);
    return out || {};
  };

  await call('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: `Helår ${CO} AB`, tax_id: '556677-8899', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, accounting_method: cash ? 'cash' : 'accrual', fy_start: d('01-01'), fy_end: d('12-31') } });
  for (const y of [Y1, NOW]) await call('period.upsert', { period: { period_id: `FY${y}`, start_date: `${y}-01-01`, end_date: `${y}-12-31` } });
  for (const key of ['centers_enabled', 'multi_currency']) await call('posting_rules.attr.save', { key, value: true });
  for (const [id, type] of [['CA', 'Cost'], ['PA', 'Profit']]) await call('center.upsert', { center: { center_id: id, center_type: type, name: 'Center ' + id } });
  const rnd = (await call('coa.list')).find((a) => a.account_code === '3740');
  await call('coa.upsert', { account: { ...rnd, default_role: 'Write-off' } });
  await call('fx.rates.save', { rates: [['04-02', 'USD', 10], ['04-20', 'USD', 10.5], ['04-25', 'EUR', 11.2345], ['05-02', 'EUR', 11.1], ['11-20', 'USD', 10.8], ['12-31', 'USD', 11.2]].map(([md, c, rate]) => ({ date: d(md), from_currency: c, to_currency: 'SEK', rate })).concat({ date: d('01-20', Y1), from_currency: 'USD', to_currency: 'SEK', rate: 11 }) });

  const bill = (partner, ref, date, lines, extra = {}) => call('bill.create', { bill: { partner_name: partner, vendor_ref: ref, date, due_date: date, currency: 'SEK', ap_account: '2440', ...extra,
    lines: lines.map(([expense_account, amount, vat_code, cost_center]) => ({ expense_account, amount, vat_code, cost_center, description: ref })) } });
  const pay = (id, amount, date, extra = {}) => call('payment.record', { billId: id, amount, date, bankAccount: '1930', ...extra });
  const voucher = (date, text, lines) => call('journal.post', { description: text, lines: lines.map(([account_code, amt, vat_code, profit_center]) => ({ date, account_code, debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0, vat_code, profit_center, description: text })) });
  await call('posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Stockholm']]) await call('company.attr.save', { key, value });
  await call('invoicing.attr.save', { key: 'registered_office', value: 'Stockholm' });
  for (const [name, country, more] of [['Kund AB', 'SE'], ['Konkurs AB', 'SE'], ['Kunde GmbH', 'DE', { tax_id: 'DE123456789' }]]) await call('partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1', postal_code: '222 33', city: 'Byn', country, ...more } });
  const customers = Object.fromEntries((await call('partner.list', { partner_type: 'customer' })).map((p) => [p.name, p.partner_id]));
  const issue = async (head, date, lines) => call('invoice.issue', { invoiceId: (await call('invoice.draft.save', { invoice: { date, ...(head.credits_invoice_id ? {} : { due_date: date }), ...head,
    lines: lines.map(([revenue_account, unit_price, vat_code, profit_center]) => ({ description: 'Arbete', quantity: 1, unit_price, vat_code, revenue_account, profit_center })) } })).invoiceId });
  const invoice = (customer, date, lines, more = {}) => issue({ partner_id: customers[customer], ...more }, date, lines);
  const receive = (id, amount, date, extra = {}) => call('payment.record', { invoiceId: id, amount, date, bankAccount: '1930', ...extra });
  const paid = (amount, sale, share = 1) => (cash ? { 1930: amount, ...Object.fromEntries(Object.entries(sale).map(([a, v]) => [a, v * share])) } : { 1930: amount, 1510: -amount });
  // On the cash method a bill's cost and VAT are booked when it is paid.
  const onBill = (x) => (cash ? {} : x), CA = { cc: 'CA' };
  const settle = (paid, cost, share = 1) => (cash ? { 1930: -paid, ...Object.fromEntries(Object.entries(cost).map(([a, v]) => [a, v * share])) } : { 1930: -paid, 2440: paid });
  const vatOn = (when, x, share = 1) => ((when === 'pay') === cash ? Object.fromEntries(Object.entries(x).map(([b, v]) => [b, v * share])) : {});

  // ── The year ──
  await event('share capital', d('01-02'), () => voucher(d('01-02'), 'Aktiekapital', [['1930', 50000], ['2081', -50000]]), { 1930: 50000, 2081: -50000 });
  await event('bank loan', d('01-03'), () => voucher(d('01-03'), 'Lån', [['1930', 200000], ['2310', -200000]]), { 1930: 200000, 2310: -200000 });
  const c1 = { 5010: 8000, 4010: 1000, 2641: 2000, 2642: 120 };
  const b1 = await event('bill with 25 % and 12 % VAT', d('01-10'), () => bill('Alfa AB', 'A1', d('01-10'), [['5010', 8000, 'SE25', 'CA'], ['4010', 1000, 'SE12']]), onBill({ ...c1, 2440: -11120 }), vatOn('bill', { 48: 2120 }), { 5010: CA });
  await event('sale with 25 % VAT', d('01-15'), () => voucher(d('01-15'), 'Faktura 1', [['1930', 50000], ['3040', -40000, 'SE25', 'PA']]), { 1930: 50000, 3040: -40000, 2611: -10000 }, { '05': 40000, 10: 10000 }, { 3040: { pc: 'PA' } });
  await event('bill paid in full', d('02-05'), () => pay(b1.billId, 11120, d('02-05')), settle(11120, c1), vatOn('pay', { 48: 2120 }), cash ? { 5010: CA } : {});
  await event('sales with 12 % and 6 % VAT', d('02-10'), () => voucher(d('02-10'), 'Försäljning', [['1930', 3240], ['3010', -1000, 'SE12'], ['3040', -2000, 'SE6']]), { 1930: 3240, 3010: -1000, 3040: -2000, 2612: -120, 2613: -120 }, { '05': 3000, 11: 120, 12: 120 });
  const c2 = { 5410: 99.99, 2641: 24.99 };   // VAT is rounded line by line: 3 × 8.33
  const b2 = await event('bill with three lines that round', d('02-12'), () => bill('Alfa AB', 'A2', d('02-12'), [1, 2, 3].map(() => ['5410', 33.33, 'SE25'])), onBill({ ...c2, 2440: -124.98 }), vatOn('bill', { 48: 24.99 }));
  await event('… paid', d('02-20'), () => pay(b2.billId, 124.98, d('02-20')), settle(124.98, c2), vatOn('pay', { 48: 24.99 }));
  const c3 = { 5460: 10000, 2641: 2500 };
  const b3 = await event('bill to pay in parts', d('02-15'), () => bill('Beta AB', 'B1', d('02-15'), [['5460', 10000, 'SE25']]), onBill({ ...c3, 2440: -12500 }), vatOn('bill', { 48: 2500 }));
  await event('… first part', d('03-05'), () => pay(b3.billId, 5000, d('03-05')), settle(5000, c3, 0.4), vatOn('pay', { 48: 2500 }, 0.4));
  await event('… the rest, next quarter', d('04-05'), () => pay(b3.billId, 7500, d('04-05')), settle(7500, c3, 0.6), vatOn('pay', { 48: 2500 }, 0.6));
  const b4 = await event('bill, later cancelled', d('03-01'), () => bill('Beta AB', 'B2', d('03-01'), [['5460', 1000, 'SE25']]), onBill({ 5460: 1000, 2641: 250, 2440: -1250 }), vatOn('bill', { 48: 250 }));
  const today = new Date().toLocaleDateString('sv-SE');
  await event('… cancelled', today, () => call('bill.void', { billId: b4.billId }), onBill({ 5460: -1000, 2641: -250, 2440: 1250 }), vatOn('bill', { 48: -250 }));
  const c5 = { 5460: 2000, 2641: 500 };
  const b5 = await event('bill that gets a credit note', d('03-10'), () => bill('Beta AB', 'B3', d('03-10'), [['5460', 2000, 'SE25']]), onBill({ ...c5, 2440: -2500 }), vatOn('bill', { 48: 500 }));
  await event('… the credit note, set off', d('03-12'), () => bill('Beta AB', 'K1', d('03-12'), [['5460', 500, 'SE25']], { doc_type: 'credit_note', credits_bill_id: b5.billId }), onBill({ 5460: -500, 2641: -125, 2440: 625 }), vatOn('bill', { 48: -125 }));
  await event('… the rest paid', d('03-28'), () => pay(b5.billId, 1875, d('03-28')), settle(1875, c5, 0.75), vatOn('pay', { 48: 500 }, 0.75));
  const c6 = { 5460: -400, 2641: -100 };
  const b6 = await event('credit note without a bill', d('03-20'), () => bill('Alfa AB', 'K2', d('03-20'), [['5460', 400, 'SE25']], { doc_type: 'credit_note' }), onBill({ ...c6, 2440: 500 }), vatOn('bill', { 48: -100 }));
  await event('… refunded to the bank', d('03-25'), () => call('bill.credit.refund', { creditNoteId: b6.billId, date: d('03-25'), bankAccount: '1930', amount: 500 }), settle(-500, c6), vatOn('pay', { 48: -100 }));
  const b7 = await event('dollar bill, reverse charge outside the EU', d('04-02'), () => bill('Cloud Inc', 'C1', d('04-02'), [['6540', 1000, 'SERCX', 'CA']], { currency: 'USD' }), onBill({ 6540: 10000, 2645: 2500, 2614: -2500, 2440: -10000 }), vatOn('bill', { 22: 10000, 30: 2500, 48: 2500 }), { 6540: CA });
  await event('… paid at a higher rate', d('04-20'), () => pay(b7.billId, 1000, d('04-20'), { fxRate: 10.5 }), cash ? { 1930: -10500, 6540: 10500, 2645: 2625, 2614: -2625 } : { 1930: -10500, 2440: 10000, 7960: 500 }, vatOn('pay', { 22: 10500, 30: 2625, 48: 2625 }), cash ? { 6540: CA } : {});
  const b8 = await event('euro bill, reverse charge in the EU, uneven rate', d('04-25'), () => bill('Dienst GmbH', 'D1', d('04-25'), [['6540', 200, 'SERC']], { currency: 'EUR' }), onBill({ 6540: 2246.9, 2645: 561.725, 2614: -561.725, 2440: -2246.9 }), vatOn('bill', { 21: 2246.9, 30: 561.725, 48: 561.725 }));
  await event('… paid at a lower rate', d('05-02'), () => pay(b8.billId, 200, d('05-02'), { fxRate: 11.1 }), cash ? { 1930: -2220, 6540: 2220, 2645: 555, 2614: -555 } : { 1930: -2220, 2440: 2246.9, 7960: -26.9 }, vatOn('pay', { 21: 2220, 30: 555, 48: 555 }));
  const b9 = await event('two bills from one supplier (1)', d('05-03'), () => bill('Alfa AB', 'A3', d('05-03'), [['6110', 300, 'SE25']]), onBill({ 6110: 300, 2641: 75, 2440: -375 }), vatOn('bill', { 48: 75 }));
  const b10 = await event('two bills from one supplier (2)', d('05-04'), () => bill('Alfa AB', 'A4', d('05-04'), [['5800', 700, 'SE6']]), onBill({ 5800: 700, 2643: 42, 2440: -742 }), vatOn('bill', { 48: 42 }));
  await event('… paid together, one of them in part', d('05-20'), () => call('payment.record', { date: d('05-20'), bankAccount: '1930', allocations: [{ billId: b9.billId, amount: 375 }, { billId: b10.billId, amount: 371 }] }),
    cash ? { 1930: -746, 6110: 300, 2641: 75, 5800: 350, 2643: 21 } : { 1930: -746, 2440: 746 }, vatOn('pay', { 48: 96 }));
  const half = cash ? { 1930: -371, 5800: 350, 2643: 21 } : { 1930: -371, 2440: 371 };
  const p1 = await event('… the rest', d('06-01'), () => pay(b10.billId, 371, d('06-01')), half, vatOn('pay', { 48: 21 }));
  await event('… that payment undone', today, () => call('payment.void', { paymentId: p1.paymentId }), Object.fromEntries(Object.entries(half).map(([a, v]) => [a, -v])), vatOn('pay', { 48: -21 }));
  await event('… and made again', d('06-10'), () => pay(b10.billId, 371, d('06-10')), half, vatOn('pay', { 48: 21 }));
  await event('VAT for the first quarter moved to the VAT account', d('05-12'), () => voucher(d('05-12'), 'Moms Q1', [['2611', 10000], ['2650', -10000]]), { 2611: 10000, 2650: -10000 });
  const b11 = await event('bill without VAT', d('06-12'), () => bill('Gamma AB', 'G1', d('06-12'), [['5900', 100, 'SE0']]), onBill({ 5900: 100, 2440: -100 }));
  await event('… paid 0.50 short', d('06-15'), () => pay(b11.billId, 99.5, d('06-15')), cash ? { 1930: -99.5, 5900: 99.5 } : { 1930: -99.5, 2440: 99.5 });
  await event('… the 0.50 written off', d('06-20'), () => call('bill.write_off', { billId: b11.billId, date: d('06-20') }), onBill({ 2440: 0.5, 3740: -0.5 }));
  const v1 = await event('voucher by mistake', d('07-01'), () => voucher(d('07-01'), 'Fel', [['5010', 100], ['1930', -100]]), { 5010: 100, 1930: -100 });
  await event('… reversed a month later', d('08-05'), () => call('journal.reverse', { batchId: v1.batchId, reversalDate: d('08-05') }), { 5010: -100, 1930: 100 });
  const c12 = { 1250: 20000, 2641: 5000 };
  const b12 = await event('computer bought', d('07-10'), () => bill('Dator AB', 'E1', d('07-10'), [['1250', 20000, 'SE25']]), onBill({ ...c12, 2440: -25000 }), vatOn('bill', { 48: 5000 }));
  await event('… paid', d('07-31'), () => pay(b12.billId, 25000, d('07-31')), settle(25000, c12), vatOn('pay', { 48: 5000 }));
  await event('salary', d('08-25'), () => voucher(d('08-25'), 'Lön', [['7010', 30000], ['2710', -9000], ['1930', -21000], ['7510', 9426], ['2730', -9426]]), { 7010: 30000, 2710: -9000, 1930: -21000, 7510: 9426, 2730: -9426 });
  await event('tax and fees on it paid', d('09-12'), () => voucher(d('09-12'), 'Skatt', [['2710', 9000], ['2730', 9426], ['1930', -18426]]), { 2710: 9000, 2730: 9426, 1930: -18426 });
  await event('sales without VAT: EU services, export, EU goods, exempt', d('09-05'), () => voucher(d('09-05'), 'Utland', [['1930', 12000], ['3040', -5000, 'SEEUS'], ['3010', -3000, 'SEEXP'], ['3010', -2500, 'SEEUG'], ['3040', -1500, 'SE0']]), { 1930: 12000, 3040: -6500, 3010: -5500 }, { 39: 5000, 36: 3000, 35: 2500, 42: 1500 });
  await event('sale credited', d('09-20'), () => voucher(d('09-20'), 'Kreditfaktura', [['3040', 800, 'SE25', 'PA'], ['1930', -1000]]), { 3040: 800, 2611: 200, 1930: -1000 }, { '05': -800, 10: -200 }, { 3040: { pc: 'PA' } });
  await event('purchase credited by voucher', d('09-25'), () => voucher(d('09-25'), 'Retur', [['1930', 125], ['5460', -100, 'SE25']]), { 1930: 125, 5460: -100, 2641: -25 }, { 48: -25 });
  await event('loan repaid in part, with interest', d('10-01'), () => voucher(d('10-01'), 'Amortering', [['2310', 10000], ['8410', 1500], ['1930', -11500]]), { 2310: 10000, 8410: 1500, 1930: -11500 });
  await event('interest received', d('10-31'), () => voucher(d('10-31'), 'Ränta', [['1930', 200], ['8310', -200]]), { 1930: 200, 8310: -200 });
  const b13 = await event('dollar bill left open over year end', d('11-20'), () => bill('Cloud Inc', 'C2', d('11-20'), [['6540', 500]], { currency: 'USD' }), onBill({ 6540: 5400, 2440: -5400 }));
  const b14 = await event('bill left open over year end', d('11-25'), () => bill('Beta AB', 'B4', d('11-25'), [['5460', 1000, 'SE25']]), onBill({ 5460: 1000, 2641: 250, 2440: -1250 }), vatOn('bill', { 48: 250 }));
  // Customer invoices: booked when issued, on the cash method when paid.
  const PA = { 3040: { pc: 'PA' } }, s1 = { 3040: -10000, 3010: -1000, 2611: -2500, 2612: -120 }, x1 = { '05': 11000, 10: 2500, 11: 120 };
  const i1 = await event('invoice with 25 % and 12 % VAT', d('02-03'), () => invoice('Kund AB', d('02-03'), [['3040', 10000, 'SE25', 'PA'], ['3010', 1000, 'SE12']]), onBill({ ...s1, 1510: 13620 }), vatOn('bill', x1), cash ? {} : PA);
  await event('… half of it paid', d('03-03'), () => receive(i1.invoiceId, 6810, d('03-03')), paid(6810, s1, 0.5), vatOn('pay', x1, 0.5), cash ? PA : {});
  await event('… the rest, next quarter', d('04-10'), () => receive(i1.invoiceId, 6810, d('04-10')), paid(6810, s1, 0.5), vatOn('pay', x1, 0.5), cash ? PA : {});
  const s2 = { 3040: -4000, 2611: -1000 }, i2 = await event('invoice that gets a credit note', d('04-15'), () => invoice('Kund AB', d('04-15'), [['3040', 4000, 'SE25']]), onBill({ ...s2, 1510: 5000 }), vatOn('bill', { '05': 4000, 10: 1000 }));
  await event('… credited in part', d('04-22'), () => issue({ doc_type: 'credit_note', credits_invoice_id: i2.invoiceId }, d('04-22'), [['3040', 800, 'SE25']]), onBill({ 3040: 800, 2611: 200, 1510: -1000 }), vatOn('bill', { '05': -800, 10: -200 }));
  await event('… 100 too much paid', d('05-06'), () => receive(i2.invoiceId, 4100, d('05-06'), { keepExcess: true }), cash ? { 1930: 4100, 3040: -3200, 2611: -800, 1510: -100 } : { 1930: 4100, 1510: -4100 }, vatOn('pay', { '05': 3200, 10: 800 }));
  const over = (await call('invoice.list', { threshold: 100 })).data.find((x) => x.doc_type === 'overpayment');
  await event('… and paid back', d('05-15'), () => call('invoice.credit.refund', { creditId: over.invoice_id, date: d('05-15'), bankAccount: '1930', amount: 100 }), { 1930: -100, 1510: 100 });
  const i3 = await event('euro invoice for services in the EU', d('04-25'), () => invoice('Kunde GmbH', d('04-25'), [['3040', 1000, 'SEEUS']], { currency: 'EUR' }), onBill({ 3040: -11234.5, 1510: 11234.5 }), vatOn('bill', { 39: 11234.5 }));
  await event('… paid at a lower rate', d('05-02'), () => receive(i3.invoiceId, 1000, d('05-02'), { fxRate: 11.1 }), cash ? { 1930: 11100, 3040: -11100 } : { 1930: 11100, 1510: -11234.5, 7960: 134.5 }, vatOn('pay', { 39: 11100 }));
  await event('goods to the EU', d('08-10'), () => invoice('Kunde GmbH', d('08-10'), [['3010', 700, 'SEEUG']]), onBill({ 3010: -700, 1510: 700 }), vatOn('bill', { 35: 700 }));
  const s5 = { 3040: -8000, 2611: -2000 }, i5 = await event('invoice to a customer who goes bankrupt', d('06-08'), () => invoice('Konkurs AB', d('06-08'), [['3040', 8000, 'SE25']]), onBill({ ...s5, 1510: 10000 }), vatOn('bill', { '05': 8000, 10: 2000 }));
  await event('… a quarter of it paid', d('07-08'), () => receive(i5.invoiceId, 2500, d('07-08')), paid(2500, s5, 0.25), vatOn('pay', { '05': 8000, 10: 2000 }, 0.25));
  await event('… the rest a bad debt, its VAT taken back', d('10-20'), () => call('invoice.bad_debt', { invoiceId: i5.invoiceId, date: d('10-20'), reason: 'Konkurs' }), onBill({ 6351: 6000, 2611: 1500, 1510: -7500 }), vatOn('bill', { '05': -6000, 10: -1500 }));
  const i6 = await event('invoice left open over year end', d('12-05'), () => invoice('Kund AB', d('12-05'), [['3040', 2000, 'SE25', 'PA']]), onBill({ 3040: -2000, 2611: -500, 1510: 2500 }), vatOn('bill', { '05': 2000, 10: 500 }), cash ? {} : PA);
  const i7 = await event('dollar invoice left open over year end', d('11-20'), () => invoice('Kunde GmbH', d('11-20'), [['3040', 300, 'SEEXS']], { currency: 'USD' }), onBill({ 3040: -3240, 1510: 3240 }), vatOn('bill', { 40: 3240 }));
  await event('depreciation', d('12-31'), () => voucher(d('12-31'), 'Avskrivning', [['7830', 5000], ['1250', -5000]]), { 7830: 5000, 1250: -5000 });
  if (cash) await event('open bills booked at year end', d('12-31'), () => call('bill.book_open', { asOf: d('12-31') }), { 6540: 5400, 5460: 1000, 2641: 250, 2440: -6650 }, { 48: 250 });
  if (cash) await event('open invoices booked at year end', d('12-31'), () => call('invoice.book_open', { asOf: d('12-31') }), { 1510: 6440, 3010: -700, 3040: -5240, 2611: -500 }, { '05': 2000, 10: 500, 35: 700, 40: 3240 }, { '3040 -2000': { pc: 'PA' } });
  await event('open dollar bill and invoice revalued', d('12-31'), () => call('fx.revaluation_post', { revalDate: d('12-31') }), { 7960: 80, 2440: -200, 1510: 120 });

  const result = (from, to) => -book.filter((x) => /^[3-7]|^8[0-8]|^89[0-8]|^891/.test(x.acct) && x.date >= from && x.date <= to).reduce((s, x) => s + x.amt, 0);
  const net = result(d('01-01'), d('12-31'));
  const periodId = (await call('period.list')).find((p) => String(p.start_date).startsWith(String(Y0))).period_id;
  await event('the year closed', d('12-31'), () => call('period.close', { periodId }), { 8999: net, 2099: -net });
  await event('a late bank fee', d('12-31'), () => voucher(d('12-31'), 'Bankavgift', [['6570', 45], ['1930', -45]]), { 6570: 45, 1930: -45 });
  await event('closed again: only the difference', d('12-31'), () => call('period.close', { periodId }), { 8999: -45, 2099: 45 });

  const booked = -book.filter((x) => x.acct === '2099').reduce((s, x) => s + x.amt, 0);

  // ── The next year ──
  await event('last year’s result carried forward', d('01-02', Y1), () => voucher(d('01-02', Y1), 'Omföring', [['2099', r2(booked)], ['2091', -r2(booked)]]), { 2099: r2(booked), 2091: -r2(booked) });
  await event('the open bill paid', d('01-10', Y1), () => pay(b14.billId, 1250, d('01-10', Y1)), { 1930: -1250, 2440: 1250 });
  await event('the open dollar bill paid', d('01-20', Y1), () => pay(b13.billId, 500, d('01-20', Y1), { fxRate: 11 }), { 1930: -5500, 2440: 5600, 7960: -100 });
  await event('the open invoice paid', d('01-12', Y1), () => receive(i6.invoiceId, 2500, d('01-12', Y1)), { 1930: 2500, 1510: -2500 });
  await event('the open dollar invoice paid', d('01-20', Y1), () => receive(i7.invoiceId, 300, d('01-20', Y1), { fxRate: 11 }), { 1930: 3300, 1510: -3360, 7960: 60 });
  const goods = (await call('invoice.list', { threshold: 100 })).data.find((x) => Number(x.amount) === 700);
  await event('the goods to the EU paid', d('01-22', Y1), () => receive(goods.invoice_id, 700, d('01-22', Y1)), { 1930: 700, 1510: -700 });
  await event('part of the bad debt paid after all', d('02-05', Y1), () => call('invoice.bad_debt.recover', { invoiceId: i5.invoiceId, amount: 3750, date: d('02-05', Y1), bankAccount: '1930' }), cash ? { 1930: 3750, 3040: -3000, 2611: -750 } : { 1930: 3750, 3950: -3000, 2611: -750 }, { '05': 3000, 10: 750 });
  await event('a sale in the new year', d('02-10', Y1), () => voucher(d('02-10', Y1), 'Faktura 2', [['1930', 5000], ['3040', -4000, 'SE25', 'PA']]), { 1930: 5000, 3040: -4000, 2611: -1000 }, { '05': 4000, 10: 1000 }, { 3040: { pc: 'PA' } });

  await call('fx.rates.save', { rates: [{ date: d('12-31', Y1), from_currency: 'USD', to_currency: 'SEK', rate: 12 }, { date: d('12-31', Y1), from_currency: 'EUR', to_currency: 'SEK', rate: 12 }] });
  await event('nothing in foreign currency is open: revaluing changes nothing', d('12-31', Y1), () => call('fx.revaluation_post', { revalDate: d('12-31', Y1) }), {});
  const ap = book.filter((x) => x.acct === '2440').reduce((t, x) => t + x.amt, 0);
  ok(`${tag}: every bill is settled, so payables are zero`, near(ap, 0), r2(ap));

  const ar = book.filter((x) => x.acct === '1510').reduce((t, x) => t + x.amt, 0);
  ok(`${tag}: every invoice is settled, so receivables are zero`, near(ar, 0), r2(ar));

  return { CO, tag, cash, call, sql, book, boxes, today };
}

// ── Every report, for many periods, against the postings added up here ──
const parse = (text) => {
  const [head, ...rows] = text.trim().split('\n'); const cols = head.split(',');
  return rows.map((l) => { const v = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')); return Object.fromEntries(cols.map((c, i) => [c, v[i]])); });
};
const TYPE = (a) => (/^8999/.test(a) ? 'Closing' : /^1|^264/.test(a) ? 'Asset' : /^20/.test(a) ? 'Equity' : /^2/.test(a) ? 'Liability' : /^3|^83/.test(a) ? 'Revenue' : 'Expense');
const sum = (rows, f = (x) => x.amt) => rows.reduce((t, x) => t + f(x), 0);
const by = (rows, key, f = (x) => x.amt) => rows.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + f(x); return m; }, {});
const dayBefore = (x) => new Date(Date.parse(x) - 864e5).toISOString().slice(0, 10);

async function reports(srv, y) {
  const { CO, tag, book, boxes, cash } = y;
  const raw = async (type, from, to, extra = '&format=csv') => { const r = await fetch(`${srv.baseUrl}/api/${CO}/report?type=${type}&start=${from}&end=${to}${extra}`); if (!r.ok) throw new Error(`${type} ${from}–${to}: ${r.status} ${(await r.text()).slice(0, 200)}`); return r.text(); };
  const get = async (...a) => parse(await raw(...a));
  const last = (yy, m) => new Date(Date.UTC(yy, m, 0)).toISOString().slice(0, 10);
  const ranges = [];
  for (let m = 1; m <= 12; m++) ranges.push([`${Y0}-${String(m).padStart(2, '0')}-01`, last(Y0, m)]);
  for (const m of [1, 4, 7, 10]) ranges.push([`${Y0}-${String(m).padStart(2, '0')}-01`, last(Y0, m + 2)]);
  ranges.push([d('01-01'), d('12-31')], [d('02-10'), d('09-05')], [d('01-01', Y1), last(Y1, 1)], [d('01-01', Y1), d('12-31', Y1)], [d('02-01', Y1), last(Y1, 2)], [d('01-01'), d('12-31', Y1)]);
  const isPl = (x) => ['Revenue', 'Expense'].includes(TYPE(x.acct)), bsType = (t) => ['Asset', 'Liability', 'Equity'].includes(t);
  const months = {};

  const check = async ([from, to]) => {
    const when = `${tag}, ${from} – ${to}`;
    const inP = book.filter((x) => x.date >= from && x.date <= to), upTo = book.filter((x) => x.date <= to), before = book.filter((x) => x.date < from);
    const same = (name, want, got) => { const x = diff(want, got); return ok(`${when}: ${name}`, !x, x); };
    const acct = (rows, val) => by(rows.filter((r) => r.row_type === 'account'), (r) => r.account_code || 'result', (r) => Number(r[val]));
    const [pl, bs, tb, cf, sce, gl, vr, integ, vat] = await Promise.all(['pl', 'bs', 'tb', 'cf', 'sce', 'gl', 'voucher-register', 'integrity', 'vat-return'].map((t) => get(t, from, to)));

    // Profit and loss
    const plWant = by(inP.filter(isPl), (x) => x.acct, (x) => -x.amt), net = -sum(inP.filter(isPl));
    same('profit and loss, by account', plWant, acct(pl, 'amount'));
    ok(`${when}: … its result`, near(net, (pl.find((r) => r.row_type === 'total') || {}).amount), [net, pl.find((r) => r.row_type === 'total')]);
    ok(`${when}: … its subtotals`, near(net, sum(pl.filter((r) => r.row_type === 'subtotal'), (r) => Number(r.amount))));
    if (from.slice(0, 7) === to.slice(0, 7)) months[from.slice(0, 7)] = plWant;

    // Balance sheet
    const sign = (x) => (/^1/.test(x.acct) ? x.amt : -x.amt), open = -sum(upTo.filter((x) => !bsType(TYPE(x.acct))));
    same('balance sheet, by account', { ...by(upTo.filter((x) => bsType(TYPE(x.acct))), (x) => x.acct, sign), result: open }, acct(bs, 'balance'));
    const tot = Object.fromEntries([['Asset', 'assets'], ['Equity', 'equity'], ['Both', 'equity_liabilities']].map(([k, id]) => [k, Number((bs.find((r) => r.line === id && r.row_type !== 'account') || {}).balance || 0)]));
    ok(`${when}: … assets = liabilities + equity`, near(tot.Asset, tot.Both), tot);

    // Trial balance: a P&L account opens with its fiscal year to date
    const fy = from.slice(0, 4) + '-01-01', opening = before.filter((x) => bsType(TYPE(x.acct)) || x.date >= fy);
    same('trial balance, opening', by(opening, (x) => x.acct), by(tb, (r) => r.account_code, (r) => Number(r.opening_balance)));
    same('trial balance, debit', by(inP, (x) => x.acct, (x) => x.dr), by(tb, (r) => r.account_code, (r) => Number(r.total_debit)));
    same('trial balance, credit', by(inP, (x) => x.acct, (x) => x.cr), by(tb, (r) => r.account_code, (r) => Number(r.total_credit)));
    same('trial balance, closing', by([...opening, ...inP], (x) => x.acct), by(tb, (r) => r.account_code, (r) => Number(r.closing_balance)));

    // General ledger
    const glOpen = gl.filter((r) => r.batch_id === 'Opening Balance'), glLines = gl.filter((r) => r.batch_id !== 'Opening Balance');
    const moved = new Set(inP.map((x) => x.acct));
    same('general ledger, opening', by(opening.filter((x) => moved.has(x.acct)), (x) => x.acct), by(glOpen.filter((r) => moved.has(r.account_code)), (r) => r.account_code, (r) => Number(r.debit_home) - Number(r.credit_home)));
    same('general ledger, lines', by(inP, (x) => `${x.date} ${x.acct} ${x.batch}`), by(glLines, (r) => `${r.date.slice(0, 10)} ${r.account_code} ${r.batch_id}`, (r) => Number(r.debit_home) - Number(r.credit_home)));

    // Cash flow
    const cash0 = sum(before.filter((x) => /^19[1-4]/.test(x.acct))), cash1 = sum(upTo.filter((x) => /^19[1-4]/.test(x.acct))), line = (n) => Number((cf.find((r) => r.account_name === n) || {}).amount);
    same('cash flow', { start: cash0, end: cash1, change: cash1 - cash0, net }, { start: line('Cash at Beginning of Period'), end: line('Cash at End of Period'), change: line('Net Change in Cash'), net: line('Net Income') });

    // Changes in equity
    ok(`${when}: equity statement closes at the balance sheet's equity`, near(sum(sce, (r) => Number(r.closing_balance)), tot.Equity) && near(sum(sce, (r) => Number(r.opening_balance) + Number(r.movements)), tot.Equity), [sce, tot.Equity]);

    // Vouchers
    same('transactions, debit per voucher', by(inP, (x) => x.batch, (x) => x.dr), by(vr, (r) => r.batch_id, (r) => Number(r.total_debit)));
    for (const r of integ) if (!(/Closing Entry/.test(r.check_name) && from.slice(5) + to.slice(5) !== '01-0112-31')) if (!(/Closing Entry/.test(r.check_name) && from.startsWith(Y1))) ok(`${when}: integrity — ${r.check_name}`, r.status !== 'FAIL', r.detail);

    // VAT return, against the boxes kept by hand
    same('VAT return', by(boxes.filter((x) => x.date >= from && x.date <= to), (x) => 'box ' + x.box), by(vat, (r) => 'box ' + r.box, (r) => Number(r.amount)));

    // … and what its dialog says of the return against the books: nothing
    if (to < y.today) { const f = await (await fetch(`${srv.baseUrl}/api/${CO}/vat/file?start=${from}&end=${to}&check=1`)).json(); ok(`${when}: the VAT return agrees with the VAT accounts`, f.compare === null, f.compare || f); }

    // By center
    const cen = await get('pl-centers', from, to), plc = Object.fromEntries(cen.filter((r) => r.row_type === 'account').map((r) => [r.account_code, Number(r.Total)]));
    if (inP.some(isPl)) same('by center: totals are the profit and loss', plWant, plc);
    const pa = by(inP.filter((x) => isPl(x) && x.pc === 'PA'), (x) => x.acct, (x) => -x.amt);
    if (Object.keys(pa).length) same('by center: PA', pa, Object.fromEntries(cen.filter((r) => r.row_type === 'account').map((r) => [r.account_code, Number(r['PA — Center PA'])]).filter(([, v]) => v)));

    // Ageing: what is open on that day (unbooked bills on the cash method aren't in the ledger)
    if (!cash) {
      const owed = sum(await y.call('bill.aging', { asOfDate: to }), (r) => Number(r.balance_due_home));
      ok(`${when}: ageing adds up to payables`, near(owed, -sum(upTo.filter((x) => x.acct === '2440'))), { ageing: owed, ledger: -sum(upTo.filter((x) => x.acct === '2440')) });
    }
    if (!cash) {
      const owed = sum(await y.call('invoice.aging', { asOfDate: to }), (r) => Number(r.balance_due_home));
      ok(`${when}: ageing adds up to receivables`, near(owed, sum(upTo.filter((x) => x.acct === '1510'))), { ageing: owed, ledger: sum(upTo.filter((x) => x.acct === '1510')) });
    }
    for (const r of await get('ar-control', from, to)) {
      ok(`${when}: receivables control, ledger side`, near(r.gl_balance, sum(upTo.filter((x) => x.acct === r.ar_account))), r);
      ok(`${when}: receivables control, open invoices = ledger`, near(r.difference, 0) && r.status === 'OK', r);
    }
    // Payables: the ledger against the open bills
    for (const r of await get('ap-control', from, to)) {
      ok(`${when}: payables control, ledger side`, near(r.gl_balance, -sum(upTo.filter((x) => x.acct === r.ap_account))), r);
      ok(`${when}: payables control, open bills = ledger`, near(r.difference, 0), { ledger: r.gl_balance, bills: r.subledger_balance });
    }
  };
  for (let i = 0; i < ranges.length; i += 4) await Promise.all(ranges.slice(i, i + 4).map((x) => check(x).catch((e) => ok(`${tag}, ${x.join(' – ')}: ran to the end`, false, e.message))));

  // Side by side: each month's column is that month
  const mom = await get('pl', d('01-01'), d('12-31'), '&step=mom&format=csv');
  for (const [m, want] of Object.entries(months).filter(([m]) => m.startsWith(Y0))) { const x = diff(want, by(mom.filter((r) => r.row_type === 'account' && r.period_start.slice(0, 7) === m), (r) => r.account_code, (r) => Number(r.value))); ok(`${tag}: month by month, ${m}`, !x, x); }
  const bsm = await get('bs', d('01-01'), d('12-31'), '&step=mom&format=csv');
  for (const e of [...new Set(bsm.map((r) => r.period_end))]) { const x = diff(by(book.filter((b) => b.date <= e && bsType(TYPE(b.acct))), (b) => b.acct, (b) => (/^1/.test(b.acct) ? b.amt : -b.amt)), by(bsm.filter((r) => r.period_end === e && r.row_type === 'account' && r.account_code), (r) => r.account_code, (r) => Number(r.value))); ok(`${tag}: balance sheet month by month, ${e}`, !x, x); }

  // What is on screen is what is in the file
  for (const t of ['pl', 'bs']) {
    const html = await raw(t, d('01-01'), d('12-31'), ''), csv = await get(t, d('01-01'), d('12-31'));
    const shown = {}; for (const m of html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) { const c = [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((x) => x[1].replace(/<[^>]+>/g, '').replace(/&nbsp;|\u00a0|\u202f|\s/g, '').trim()); if (/^\d{4}$/.test(c[0])) { const v = c[c.length - 1]; const neg = /^[(−-]/.test(v); let n = v.replace(/[()−-]/g, ''); n = /,\d{2}$/.test(n) ? n.replace(/\./g, '').replace(',', '.') : n.replace(/,/g, ''); shown[c[0]] = (neg ? -1 : 1) * (Number(n) || 0); } }
    const x = diff(by(csv.filter((r) => r.row_type === 'account' && r.account_code), (r) => r.account_code, (r) => Number(r.amount ?? r.balance)), shown); ok(`${tag}: ${t} on screen = in the file`, !x, x);
  }

  // Tax return (INK2): asks what the purchases are, then holds the whole
  // books: assets = funding, the rows add up to the result, the tax is added back.
  const p0 = (await y.call('period.list')).find((p) => String(p.start_date).startsWith(String(Y0)));
  const lockY0 = (tax_attrs) => y.call('period.upsert', { period: { ...p0, start_date: d('01-01'), end_date: d('12-31'), locked: true, ...(tax_attrs ? { tax_attrs } : {}) } });
  await lockY0();
  for (const [key, value] of [['contact_postnr', '11122'], ['contact_postort', 'Stockholm']]) await y.call('company.attr.save', { key, value });
  const sru = async (extra) => { const r = await fetch(`${srv.baseUrl}/api/${CO}/sru/ink2?year=${Y0}&loss_cf=1000${extra}`); const t = await r.text(); let b = {}; try { b = JSON.parse(t); } catch {} return { status: r.status, body: b, text: t }; };
  const inYear = book.filter((x) => x.date >= d('01-01') && x.date <= d('12-31')), toEnd = book.filter((x) => x.date <= d('12-31'));
  const buys = inYear.some((x) => /^4[0-7]/.test(x.acct));
  if (buys) { const r = await sru(''); ok(`${tag}: the tax return asks what the purchases are`, r.status === 409 && r.body.error.code === 'CHOICE_NEEDED', r.text.slice(0, 200)); }
  await lockY0({ ink2: { purchases: 'goods', adjust: { 7764: 300 } } });
  const ink = (await sru('&check=1')).body, file = await sru('');
  ok(`${tag}: the tax return file is created`, file.status === 200 && /#FIL_SLUT/.test(file.text), file.text.slice(0, 300));
  const R = ink.fields.INK2R, S = ink.fields.INK2S, rows = Object.entries(R).filter(([c]) => !/^701/.test(c)).map(([c, v]) => [Number(c), Number(v)]);
  const slack = 0.5 * rows.length, part = (lo, hi) => sum(rows.filter(([c]) => c >= lo && c <= hi), ([, v]) => v);
  const result = -sum(inYear.filter((x) => /^[3-8]/.test(x.acct) && !/^8999/.test(x.acct)));
  ok(`${tag}: tax return, assets = equity and debts`, Math.abs(part(7200, 7299) - part(7300, 7399)) <= slack, { assets: part(7200, 7299), funding: part(7300, 7399) });
  ok(`${tag}: tax return, the rows add up to the result`, Math.abs(part(7410, 7449) - part(7510, 7549) - result) <= slack, { rows: part(7410, 7449) - part(7510, 7549), result: r2(result) });
  ok(`${tag}: tax return, assets are the ledger's`, Math.abs(part(7200, 7299) - sum(toEnd.filter((x) => /^1/.test(x.acct)))) <= slack);
  ok(`${tag}: tax return, sales and payables`, near(R[7410] || 0, Math.round(-sum(inYear.filter((x) => /^3[0-7]/.test(x.acct))))) && near(R[7365] || 0, Math.round(-sum(toEnd.filter((x) => /^244/.test(x.acct))))), R);
  const tax = Math.round(sum(inYear.filter((x) => /^89[0-8]/.test(x.acct)))), free = Math.round(-sum(inYear.filter((x) => x.acct === '8314')));
  const nd = Math.round(sum(inYear.filter((x) => ['5982', '6072', '6342', '6392', '6982', '7622', '7623', '7632', '8423'].includes(x.acct))));
  const toTax = Math.round(result) + tax + nd - free - 300 - 1000;
  ok(`${tag}: tax return, result to tax`, Math.abs((S[7670] || 0) - (S[7770] || 0) - toTax) <= 1 && !(S[7670] && S[7770]), { S, toTax });

  // SIE: the balances and vouchers in the file, and again after importing it
  for (const yy of [Y0, Y1]) {
    const [from, to] = [`${yy}-01-01`, `${yy}-12-31`], buf = Buffer.from(await (await fetch(`${srv.baseUrl}/api/${CO}/report?type=sie&start=${from}&end=${to}`)).arrayBuffer()), text = buf.toString('latin1');
    const tagv = (t) => Object.fromEntries([...text.matchAll(new RegExp(`^#${t} 0 (\\d+) (-?[\\d.]+)`, 'gm'))].map((m) => [m[1], Number(m[2])])), bsOnly = (rows) => by(rows.filter((x) => bsType(TYPE(x.acct))), (x) => x.acct);
    let x = diff(bsOnly(book.filter((b) => b.date < from)), tagv('IB')); ok(`${tag}: SIE ${yy}, opening balances`, !x, x);
    x = diff(bsOnly(book.filter((b) => b.date <= to)), tagv('UB')); ok(`${tag}: SIE ${yy}, closing balances`, !x, x);
    const inY = book.filter((b) => b.date >= from && b.date <= to); x = diff(by(inY.filter((b) => !bsType(TYPE(b.acct))), (b) => b.acct), tagv('RES')); ok(`${tag}: SIE ${yy}, results`, !x, x);
    const trans = [...text.matchAll(/^#TRANS (\d+) \{[^}]*\} (-?[\d.]+)/gm)]; x = diff(by(inY, (b) => b.acct), by(trans, (m) => m[1], (m) => Number(m[2]))); ok(`${tag}: SIE ${yy}, vouchers`, !x, x);
    const vers = text.split(/^#VER /m).slice(1).map((v) => [...v.matchAll(/^#TRANS \d+ \{[^}]*\} (-?[\d.]+)/gm)].reduce((t, m) => t + Math.round(Number(m[1]) * 100), 0)); ok(`${tag}: SIE ${yy}, every voucher balances to the öre`, vers.length > 0 && vers.every((v) => v === 0), vers.filter(Boolean));
    if (yy === Y0) {
      const co2 = CO + 'IMP', act = async (action, body) => { const r = await fetch(`${srv.baseUrl}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: co2, action, ...body }) }); const j = await r.json(); if (j.ok === false) throw new Error(action + JSON.stringify(j.error)); return j.data; };
      await act('setup.add_company', { firstPeriod: true, company: { company_id: co2, company_name: 'Import AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: from, fy_end: to } });
      await act('sie.import', { contentBase64: buf.toString('base64'), dryRun: false, importOpeningBalances: true, importCenters: false });
      const tb2 = parse(await (await fetch(`${srv.baseUrl}/api/${co2}/report?type=tb&start=${from}&end=${to}&format=csv`)).text());
      x = diff(by(inY, (b) => b.acct), by(tb2, (r) => r.account_code, (r) => Number(r.closing_balance))); ok(`${tag}: SIE imported into a new company gives the same trial balance`, !x, x);
    }
  }
}

const srv = await startServer();
try {
  const only = process.env.ONLY;
  const all = [];
  for (const m of ['accrual', 'cash']) if (!only || only === m) all.push(await year(srv, m));
  for (const y of all) await reports(srv, y);
} finally { await srv.cleanup(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
