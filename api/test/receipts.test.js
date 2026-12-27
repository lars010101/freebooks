'use strict';
/**
 * freeBooks — customer payments, credit notes and refunds, stage 4 of #1:
 * what each books, what is left open, that it can be undone, exchange rates,
 * the cash method and its year end, and what is refused.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates, previewThenPost } = require('../test-utils/helpers');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), D = (md) => `${Y}-${md}`;

let srv, base;
const SE = 'RCSE', CASH = 'RCCASH', BANK = '1930', P = {};
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const bad = async (co, action, body, re) => { const r = await call(co, action, body); assert.notEqual(r.status, 200, `${action} ${JSON.stringify(body)} was accepted`); assert.match(JSON.stringify(r.body), re); };
const rows = async (s) => { const r = await sql(base, srv.adminToken, s); return r.rows || r.body?.rows || r; };
/** A voucher as "account amount" in home currency, + debit, − credit. */
const booked = async (co, batch) => (await rows(`SELECT account_code AS a, SUM(debit_home - credit_home) AS n FROM journal_entries WHERE company_id = '${co}' AND batch_id = '${batch}' GROUP BY 1 HAVING ABS(SUM(debit_home - credit_home)) > 0.001 ORDER BY 1`)).map((r) => `${r.a} ${Number(r.n)}`);
const balance = async (co, account, day = '2999-12-31') => Number((await rows(`SELECT COALESCE(SUM(debit_home - credit_home), 0) AS n FROM journal_entries WHERE company_id = '${co}' AND account_code = '${account}' AND date <= '${day}'`))[0].n);
const vatSum = async (co) => (await rows(`SELECT ROUND(SUM(net_amount_home), 2) AS net, ROUND(SUM(vat_amount_home), 2) AS vat FROM journal_entries WHERE company_id = '${co}' AND vat_code = 'SE25' AND vat_amount <> 0`)).map((r) => [Number(r.net), Number(r.vat)])[0];
const get = (co, id) => good(co, 'invoice.get', { invoiceId: id });
const left = async (co, id) => { const i = await get(co, id); return [i.status, Math.round((i.amount - i.amount_paid) * 100) / 100]; };
const customer = async (co, name, more = {}) => {
  await good(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1\n111 22 Orten', payment_terms_days: 20, ...more } });
  P[co + name] = (await good(co, 'partner.list', { partner_type: 'customer' })).find((p) => p.name === name).partner_id;
};
const issue = async (co, unit_price, more = {}) => (await good(co, 'invoice.issue', { invoiceId: (await good(co, 'invoice.draft.save', { invoice: { partner_id: P[co + 'Kund AB'], date: D('02-10'), due_date: D('03-10'), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }], ...more } })).invoiceId })).invoiceId;
const creditDraft = async (co, id, unit_price, more = {}) => (await good(co, 'invoice.draft.save', { invoice: { doc_type: 'credit_note', credits_invoice_id: id, date: D('02-20'), lines: [{ description: 'Arbete', quantity: 1, unit_price, vat_code: 'SE25' }], ...more } })).invoiceId;
const credit = async (co, id, unit_price, more) => good(co, 'invoice.issue', { invoiceId: await creditDraft(co, id, unit_price, more) });
const pay = (co, body) => good(co, 'payment.record', { date: D('03-01'), bankAccount: BANK, ...body });
const creditsOf = async (co) => (await good(co, 'invoice.list', { threshold: 1000 })).data.filter((i) => i.doc_type === 'overpayment');

before(async () => {
  srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl;
  for (const id of [SE, CASH]) {
    await good(id, 'setup.add_company', { firstPeriod: true, company: { company_id: id, company_name: id + ' Test', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true, ...(id === CASH ? { accounting_method: 'cash' } : {}) } });
    await good(id, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
    for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await good(id, 'company.attr.save', { key, value });
    await good(id, 'invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
    await customer(id, 'Kund AB'); await customer(id, 'Annan AB');
  }
});
after(async () => { await srv.cleanup(); });

test('a payment in two parts: bank and receivables, open until it is all paid, and undone again', async () => {
  const id = await issue(SE, 1000), a = await pay(SE, { invoiceId: id, amount: 400, reference: 'BG 1' });
  assert.deepEqual(await booked(SE, a.batchId), ['1510 -400', '1930 400']);
  assert.deepEqual(await left(SE, id), ['issued', 850]);
  const [v] = await rows(`SELECT j.code, v.voucher_text FROM vouchers v JOIN journals j ON j.company_id = v.company_id AND j.journal_id = v.journal_id WHERE v.company_id = '${SE}' AND v.batch_id = '${a.batchId}'`);
  assert.equal(v.code, 'BANK'); assert.match(v.voucher_text, /Kund AB/);
  const b = await pay(SE, { invoiceId: id, amount: 850 });
  assert.deepEqual(await left(SE, id), ['paid', 0]);
  await bad(SE, 'payment.record', { invoiceId: id, amount: 1, date: D('03-01'), bankAccount: BANK }, /already paid/);
  await bad(SE, 'journal.reverse', { batchId: b.batchId }, /undo that on the invoice/);
  const listed = (await good(SE, 'payment.list', { threshold: 1000 })).data.find((p) => p.payment_id === a.paymentId);
  assert.deepEqual([listed.partner_name, listed.vendor_ref, listed.direction, listed.reference], ['Kund AB', '1', 'in', 'BG 1']);
  assert.equal((await get(SE, id)).payments.length, 2);
  await good(SE, 'payment.void', { paymentId: b.paymentId });
  assert.deepEqual(await left(SE, id), ['issued', 850]);
  assert.equal(await balance(SE, '1510'), 850);
  await bad(SE, 'payment.void', { paymentId: b.paymentId }, /already voided/);
  await pay(SE, { invoiceId: id, amount: 850 });
  assert.equal(await balance(SE, '1510'), 0);
});

test('one payment over two invoices; too much is refused, or kept as credit and used', async () => {
  const a = await issue(SE, 100), b = await issue(SE, 200), body = { date: D('03-01'), bankAccount: BANK, allocations: [{ invoiceId: a, amount: 125 }, { invoiceId: b, amount: 300 }] };
  await bad(SE, 'payment.record', body, /50.00 SEK is more than what is open/);
  assert.deepEqual(await left(SE, a), ['issued', 125]);
  const r = await pay(SE, { ...body, keepExcess: true });
  assert.deepEqual(await booked(SE, r.batchId), ['1510 -425', '1930 425']);
  assert.deepEqual([await left(SE, a), await left(SE, b)], [['paid', 0], ['paid', 0]]);
  const [over] = await creditsOf(SE);
  assert.deepEqual([Number(over.amount), over.invoice_number, over.partner_name], [50, null, 'Kund AB']);
  const c = await issue(SE, 100), used = await good(SE, 'invoice.credit.apply', { creditId: over.invoice_id, allocations: [{ invoiceId: c, amount: 30 }], date: D('03-02') });
  assert.equal(used.openCredit, 20); assert.deepEqual(await left(SE, c), ['issued', 95]);
  await bad(SE, 'payment.void', { paymentId: r.paymentId }, /has been used/);
  await bad(SE, 'invoice.credit.apply', { creditId: over.invoice_id, allocations: [{ invoiceId: c, amount: 21 }] }, /more than what is left of the credit/);
  const other = await issue(SE, 10, { partner_id: P[SE + 'Annan AB'] });
  await bad(SE, 'invoice.credit.apply', { creditId: over.invoice_id, allocations: [{ invoiceId: other, amount: 5 }] }, /another customer/);
  await bad(SE, 'payment.record', { date: D('03-01'), bankAccount: BANK, allocations: [{ invoiceId: c, amount: 5 }, { invoiceId: other, amount: 5 }] }, /same customer/);
  // Undone in turn, everything is as it was.
  const [row] = (await get(SE, c)).payments;
  await good(SE, 'payment.void', { paymentId: row.payment_id });
  await good(SE, 'payment.void', { paymentId: r.paymentId });
  assert.equal((await creditsOf(SE)).length, 0);
  assert.deepEqual([await left(SE, a), await left(SE, b), await left(SE, c)], [['issued', 125], ['issued', 250], ['issued', 125]]);
  assert.equal(await balance(SE, '1510'), 125 + 250 + 125 + 12.5);
});

test('small differences are written off to 3740, both ways, and not above the limit', async () => {
  const id = await issue(SE, 800.32), r = await pay(SE, { invoiceId: id, amount: 1000 }), w = await good(SE, 'invoice.write_off', { invoiceId: id, date: D('03-01') });
  assert.deepEqual(await booked(SE, w.batchId), ['1510 -0.4', '3740 0.4']);
  assert.deepEqual(await left(SE, id), ['paid', 0]);
  await good(SE, 'payment.void', { paymentId: w.paymentId }); await good(SE, 'payment.void', { paymentId: r.paymentId });
  await bad(SE, 'invoice.write_off', { invoiceId: id }, /more than the write-off limit/);
  const more = await pay(SE, { invoiceId: id, amount: 1001, keepExcess: true }), [over] = await creditsOf(SE), o = await good(SE, 'invoice.write_off', { invoiceId: over.invoice_id, date: D('03-01') });
  assert.deepEqual(await booked(SE, o.batchId), ['1510 0.6', '3740 -0.6']);
  assert.ok(more.credit);
});

test('credit note: next number, booked the other way, VAT negative, taken off its invoice', async () => {
  const id = await issue(SE, 1000), n = (await get(SE, id)).invoice_number, before = await vatSum(SE);
  const p = await good(SE, 'invoice.preview', { invoice: { doc_type: 'credit_note', credits_invoice_id: id, date: D('02-20'), lines: [{ description: 'Arbete', quantity: 1, unit_price: 400, vat_code: 'SE25' }] } });
  assert.deepEqual([p.refusal, p.invoice_number, p.payment_reference, p.credits.number], [null, n + 1, null, n]);
  const r = await credit(SE, id, 400);
  assert.deepEqual([r.invoice_number, r.applied, r.openCredit], [n + 1, 500, 0]);
  assert.deepEqual(await booked(SE, r.batchId), ['1510 -500', '2611 100', '3040 400']);
  assert.deepEqual(await vatSum(SE), [before[0] - 400, before[1] - 100]);
  assert.deepEqual(await left(SE, id), ['issued', 750]);
  const cn = await get(SE, r.invoiceId);
  assert.deepEqual([cn.status, cn.credits.number, cn.vat[0].amount, cn.vat[0].net, cn.due_date], ['paid', n, 100, 400, null]);
  await bad(SE, 'invoice.issue', { invoiceId: await creditDraft(SE, id, 601) }, /Only 750.00 SEK of invoice/);
  await bad(SE, 'invoice.issue', { invoiceId: await creditDraft(SE, id, 10, { date: D('02-01') }) }, /dated before invoice/);
  await bad(SE, 'journal.reverse', { batchId: r.batchId }, /credit note/);
  await credit(SE, id, 600);
  assert.deepEqual([await left(SE, id), (await get(SE, id)).left_to_credit], [['paid', 0], 0]);
  await bad(SE, 'invoice.issue', { invoiceId: await creditDraft(SE, id, 1) }, /already credited in full/);
  await bad(SE, 'invoice.draft.save', { invoice: { doc_type: 'credit_note', credits_invoice_id: r.invoiceId, date: D('02-20'), lines: [] } }, /credits an issued invoice/);
  const doc = (await good(SE, 'invoice.document', { invoiceId: r.invoiceId })).html;
  for (const x of [/Kreditnota/, new RegExp(`Krediterar faktura.*${n}`), /[−-]500,00/]) assert.match(doc, x);
  assert.doesNotMatch(doc, /class="paybox"|class="qr"/);
});

test('credit on a paid invoice stays with the customer: refunded, used, undone', async () => {
  const id = await issue(SE, 1000); await pay(SE, { invoiceId: id, amount: 1250 });
  const c = await credit(SE, id, 400);
  assert.deepEqual([c.applied, c.openCredit], [null, 500]);
  const next = await issue(SE, 200), u = await good(SE, 'invoice.credit.apply', { creditId: c.invoiceId, allocations: [{ invoiceId: next, amount: 250 }], date: D('03-02') });
  assert.equal(u.openCredit, 250); assert.deepEqual(await left(SE, next), ['paid', 0]);
  await bad(SE, 'invoice.credit.refund', { creditId: c.invoiceId, date: D('03-03'), bankAccount: BANK, amount: 251 }, /more than what is left/);
  await bad(SE, 'invoice.credit.refund', { creditId: id, date: D('03-03'), bankAccount: BANK, amount: 1 }, /not a credit/);
  const r = await good(SE, 'invoice.credit.refund', { creditId: c.invoiceId, date: D('03-03'), bankAccount: BANK, amount: 250 });
  assert.deepEqual(await booked(SE, r.batchId), ['1510 250', '1930 -250']);
  assert.deepEqual(await left(SE, c.invoiceId), ['paid', 0]);
  await good(SE, 'payment.void', { paymentId: r.paymentId });
  assert.deepEqual(await left(SE, c.invoiceId), ['issued', 250]);
});

test('foreign currency: booked rate off receivables, the difference to exchange gain; a revaluation leaves with it', async () => {
  const rate = (date, r) => good(SE, 'fx.rates.save', { rates: [{ from_currency: 'EUR', to_currency: 'SEK', date, rate: r }] });
  await rate(D('02-10'), 11); await rate(D('02-28'), 11.5); await rate(D('03-01'), 12);
  const eur = { currency: 'EUR' }, before = await balance(SE, '1510'), id = await issue(SE, 100, eur);
  const a = await pay(SE, { invoiceId: id, amount: 25 });
  assert.deepEqual((await booked(SE, a.batchId)).filter((x) => /^1/.test(x)), ['1510 -275', '1930 300']);
  const p = await good(SE, 'fx.revaluation_preview', { revalDate: D('03-01') }), pos = p.adjustments.find((x) => x.accountCode === '1510');
  assert.deepEqual([pos.foreignBalance, pos.fxGainLoss], [100, 100]);
  await good(SE, 'fx.revaluation_post', { revalDate: D('03-01') });
  const b = await pay(SE, { invoiceId: id, amount: 100 });
  assert.deepEqual((await booked(SE, b.batchId)).filter((x) => /^1/.test(x)), ['1510 -1200', '1930 1200']);
  assert.equal(await balance(SE, '1510'), before);
  // A credit note uses the invoice's own rate, whatever today's is.
  const id2 = await issue(SE, 100, eur), c = await credit(SE, id2, 100, { date: D('02-28') });
  assert.deepEqual((await booked(SE, c.batchId)), ['1510 -1375', '2611 275', '3040 1100']);
  assert.equal(await balance(SE, '1510'), before);
  // Too much paid is kept at the payment's rate; used later, the difference is booked.
  const id3 = await issue(SE, 100, eur); await pay(SE, { invoiceId: id3, amount: 135, keepExcess: true });
  const over = (await creditsOf(SE)).find((x) => x.currency === 'EUR'), id4 = await issue(SE, 8, eur);
  const u = await good(SE, 'invoice.credit.apply', { creditId: over.invoice_id, allocations: [{ invoiceId: id4, amount: 10 }], date: D('03-01') });
  assert.deepEqual((await booked(SE, u.batchId)).filter((x) => /^1/.test(x)), ['1510 10']);
  assert.equal(await balance(SE, '1510'), before);
});

test('cash method: each payment books its share of sales and VAT; a credit note its own', async () => {
  const id = await issue(CASH, 1000), a = await pay(CASH, { invoiceId: id, amount: 500 });
  assert.deepEqual(await booked(CASH, a.batchId), ['1930 500', '2611 -100', '3040 -400']);
  const c = await credit(CASH, id, 200, { date: D('03-01') }); // off what is still open: nothing was ever paid for it
  assert.deepEqual([c.booked, c.applied], [false, 250]);
  assert.equal(await balance(CASH, '1510'), 0); assert.deepEqual(await vatSum(CASH), [400, 100]);
  await pay(CASH, { invoiceId: id, amount: 500 });
  assert.deepEqual(await vatSum(CASH), [800, 200]);
  const c2 = await credit(CASH, id, 100, { date: D('03-01') }), r = await good(CASH, 'invoice.credit.refund', { creditId: c2.invoiceId, date: D('03-05'), bankAccount: BANK, amount: 125 });
  assert.deepEqual(await booked(CASH, r.batchId), ['1930 -125', '2611 25', '3040 100']);
  assert.deepEqual(await vatSum(CASH), [700, 175]);
  const w = await issue(CASH, 0.8); await good(CASH, 'invoice.write_off', { invoiceId: w });
  assert.deepEqual(await left(CASH, w), ['paid', 0]); assert.equal(await balance(CASH, '3740'), 0);
});

test('cash method: what is open at the year end is booked, once, and paid as usual after', async () => {
  const id = await issue(CASH, 1000), a = await pay(CASH, { invoiceId: id, amount: 250 }), asOf = TD.fyEnd <= new Date().toISOString().slice(0, 10) ? TD.fyEnd : D('03-31');
  const dry = await good(CASH, 'invoice.book_open', { asOf, dryRun: true });
  assert.deepEqual(dry.invoices.map((i) => i.remaining), [1000]);
  const b = await previewThenPost(base, srv.adminToken, CASH, 'invoice.book_open', { asOf });
  assert.deepEqual(await booked(CASH, b.booked[0].batchId), ['1510 1000', '2611 -200', '3040 -800']);
  assert.equal((await good(CASH, 'invoice.book_open', { asOf })).booked.length, 0);
  await bad(CASH, 'payment.void', { paymentId: a.paymentId }, /booked as open at the year end/);
  const p = await pay(CASH, { invoiceId: id, amount: 1000, date: asOf });
  assert.deepEqual(await booked(CASH, p.batchId), ['1510 -1000', '1930 1000']);
  await good(CASH, 'payment.void', { paymentId: p.paymentId }); await pay(CASH, { invoiceId: id, amount: 1000, date: asOf });
  assert.equal(await balance(CASH, '1510'), 0);
});

test('every voucher balances, numbers have no gaps, and receivables agree with what is open', async () => {
  for (const co of [SE, CASH]) {
    assert.equal((await rows(`SELECT batch_id FROM journal_entries WHERE company_id = '${co}' GROUP BY 1 HAVING ABS(SUM(debit_home - credit_home)) > 0.001`)).length, 0);
    const [n] = await rows(`SELECT COUNT(*) AS n, MAX(invoice_number) AS m FROM invoices WHERE company_id = '${co}' AND invoice_number IS NOT NULL`); assert.equal(Number(n.n), Number(n.m));
    const [o] = await rows(`SELECT COALESCE(SUM((CASE WHEN i.doc_type = 'invoice' THEN 1 ELSE -1 END) * o.open_amount * i.fx_rate), 0) AS n FROM invoices_open_at('${co}', CURRENT_DATE) o JOIN invoices i ON i.invoice_id = o.invoice_id WHERE i.booked_at IS NOT NULL`);
    assert.ok(Math.abs(Number(o.n) - await balance(co, '1510')) < 0.01, `${co}: open ${o.n}, ledger ${await balance(co, '1510')}`);
  }
});
