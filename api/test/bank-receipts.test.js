'use strict';
/**
 * freeBooks — customer payments from the bank file, stage 5 of #1: which
 * invoice a line is matched to, when nothing is guessed, and that approving
 * books the same as recording the payment by hand.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates(), Y = TD.fyStart.slice(0, 4), D = (md) => `${Y}-${md}`;

let srv, base, n = 0;
const call = (co, action, body = {}) => api(base, action, { companyId: co, ...body });
const good = async (co, action, body) => { const r = await call(co, action, body); assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`); return r.body.data; };
const rows = async (s) => { const r = await sql(base, srv.adminToken, s); return r.rows || r.body?.rows || r; };
const sides = (lines) => lines.map((l) => `${l.account_code} ${Math.round((Number(l.debit_home) - Number(l.credit_home)) * 100) / 100}`).sort();
const booked = async (co, batch) => sides(await rows(`SELECT account_code, debit_home, credit_home FROM journal_entries WHERE company_id = '${co}' AND batch_id = '${batch}'`));
const left = async (co, id) => { const i = await good(co, 'invoice.get', { invoiceId: id }); return [i.status, Math.round((i.amount - i.amount_paid) * 100) / 100]; };
const credits = async (co) => (await good(co, 'invoice.list', { threshold: 1000 })).data.filter((i) => i.doc_type === 'overpayment' && i.status !== 'void').map((i) => Math.round((i.amount - i.amount_paid) * 100) / 100);
/** A company of its own per test, so nothing else is open. */
const company = async (more = {}) => {
  const co = 'BR' + (++n), P = {};
  await good(co, 'setup.add_company', { firstPeriod: true, company: { company_id: co, company_name: 'Säljaren AB', jurisdiction: 'SE', currency: 'SEK', tax_id: '556016-0680', fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: true, ...more } });
  await good(co, 'posting_rules.attr.save', { key: 'invoicing_enabled', value: true });
  for (const [key, value] of [['contact_address', 'Storgatan 1'], ['contact_postnr', '111 22'], ['contact_postort', 'Orten']]) await good(co, 'company.attr.save', { key, value });
  await good(co, 'invoicing.attr.save', { key: 'registered_office', value: 'Orten' });
  const c = { co,
    customer: async (name) => { await good(co, 'partner.upsert', { partner: { name, is_customer: true, is_vendor: false, address: 'Gatan 1\n111 22 Orten' } }); P[name] = (await good(co, 'partner.list', { partner_type: 'customer' })).find((p) => p.name === name).partner_id; },
    invoice: async (name, net, x = {}) => {
      if (!P[name]) await c.customer(name);
      const r = await good(co, 'invoice.issue', { invoiceId: (await good(co, 'invoice.draft.save', { invoice: { partner_id: P[name], date: D('02-10'), due_date: D('03-10'), lines: [{ description: 'Arbete', quantity: 1, unit_price: net, vat_code: 'SE25' }], ...x } })).invoiceId });
      return { id: r.invoiceId, number: r.invoice_number, ocr: r.payment_reference };
    },
    match: (description, amount, x = {}) => good(co, 'bank.match', { bankAccount: '1930', line: { date: D('03-01'), description, amount, ...x } }),
    propose: async (m, x = {}) => (await good(co, 'journal.propose', { lines: m.lines, description: 'rad', _match_meta: { statement_account: '1930', evidence: m.evidence, settlement: m.settlement, receipt: m.receipt, tier: m.tier, source_type: m.source_type, suggested_dimensions: m.suggested_dimensions }, ...x })).proposalId,
    approve: (proposalId, x = {}) => good(co, 'journal.approve', { proposalId, ...x }),
    paid: (m) => m.receipt.body.allocations.map((a) => a.invoiceId) };
  return c;
};
before(async () => { srv = await startTestServer({ withAdminToken: true }); base = srv.baseUrl; });
after(async () => { await srv.cleanup(); });

test('by OCR: approved, it is the payment recorded by hand, and it can be undone', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), b = await c.invoice('Annan AB', 1000);
  const m = await c.match(`BG INBET ${b.ocr}`, '1 250,00');
  assert.deepEqual([c.paid(m), m.settlement, sides(m.lines)], [[b.id], null, ['1510 -1250', '1930 1250']]);
  const id = await c.propose(m), item = (await good(c.co, 'inbox.list', { status: 'proposed' })).items.find((i) => i.payload_ref === id);
  assert.deepEqual([item.counterparty, item.bills.map((x) => [x.doc_type, x.vendor_ref, x.open, x.left])], ['Annan AB', [['customer_invoice', String(b.number), 1250, 0]]]);
  assert.deepEqual(await left(c.co, b.id), ['issued', 1250], 'a suggestion books nothing');
  const r = await c.approve(id);
  assert.deepEqual(await booked(c.co, r.batchId), ['1510 -1250', '1930 1250']);
  assert.ok(r.reference && r.lineCount === 2);
  assert.deepEqual([await left(c.co, b.id), await left(c.co, a.id)], [['paid', 0], ['issued', 1250]]);
  assert.equal((await rows(`SELECT COUNT(*) AS n FROM reconciliations WHERE company_id = '${c.co}' AND batch_id = '${r.batchId}' AND account_code = '1930'`))[0].n, 1, 'confirmed by the statement');
  const [p] = await rows(`SELECT payment_id, method, direction, reference FROM payments WHERE company_id = '${c.co}'`);
  assert.deepEqual([p.method, p.direction, p.reference], ['bank_match', 'in', `BG INBET ${b.ocr}`]);
  assert.notEqual((await call(c.co, 'journal.approve', { proposalId: id })).status, 200, 'once');
  await good(c.co, 'payment.void', { paymentId: p.payment_id });
  assert.deepEqual(await left(c.co, b.id), ['issued', 1250]);
});

test('the OCR comes before a rule for the bank’s text; the rule keeps the rest', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000, {});
  await good(c.co, 'mapping.upsert', { mapping: { pattern: 'INBET', debit_account: '3040' } });
  assert.deepEqual(c.paid(await c.match(`INBET ${a.ocr}`, 1250)), [a.id]);
  assert.equal((await c.match('INBET', 1250)).tier, 1);
});

test('by number and name; dates, amounts and other numbers in the text are not invoice numbers', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), b = await c.invoice('Annan AB', 1000), d = await c.invoice('Kund AB', 400);
  assert.deepEqual(c.paid(await c.match(`Faktura ${b.number}`, 1250)), [b.id]);
  assert.deepEqual(c.paid(await c.match(`KUND AB fakturor ${a.number}, ${d.number}`, 1750)), [a.id, d.id], 'both numbers, one payment');
  assert.deepEqual(c.paid(await c.match('KUND AB', 1750)), [a.id, d.id], 'they add up');
  assert.deepEqual(c.paid(await c.match('KUND AB', 500)), [d.id]);
  assert.equal((await c.match('INSÄTTNING', 1250)).matched, false, 'two customers owe that: no guess');
  assert.equal((await c.match(`Kort 2026-0${b.number}-01 0,${b.number} X${b.number}`, 1250)).matched, false);
  assert.equal((await c.match('KUND AB', 300)).matched, false, 'which of the two is part paid?');
  assert.deepEqual(c.paid(await c.match('INSÄTTNING', 500)), [d.id], 'only one owes that');
  assert.deepEqual(c.paid(await c.match('ANNAN AB', 500)), [b.id], 'names another customer: part of theirs, not the one that fits');
  assert.equal((await c.match(`Faktura ${b.number}`, -1250)).matched, false, 'money going out pays no invoice');
});

test('in part, and what is waiting in the Inbox counts as paid', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), b = await c.invoice('Kund AB', 1000);
  const one = await c.match('KUND AB', 1250), first = await c.propose(one), two = await c.match('KUND AB betalning', 1250);
  assert.deepEqual([c.paid(one), c.paid(two)], [[a.id], [b.id]], 'two equal payments, two invoices');
  await good(c.co, 'journal.reject', { proposalId: first, note: 'nej' });
  await c.approve(await c.propose(two));
  const part = await c.match('KUND AB', 400);
  assert.deepEqual([c.paid(part), part.settlement], [[a.id], null]);
  await c.approve(await c.propose(part));
  assert.deepEqual(await left(c.co, a.id), ['issued', 850]);
});

test('too much: the rest is the customer’s credit, only when the invoice is certain', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000);
  assert.equal((await c.match('KUND AB', 1400)).matched, false);
  const m = await c.match(`KUND AB faktura ${a.number}`, 1400), id = await c.propose(m);
  assert.equal((await good(c.co, 'inbox.list', { status: 'proposed' })).items.find((i) => i.payload_ref === id).bills[0].credit, 150);
  const r = await c.approve(id);
  assert.deepEqual(await booked(c.co, r.batchId), ['1510 -1250', '1510 -150', '1930 1400']);
  assert.deepEqual([await left(c.co, a.id), await credits(c.co)], [['paid', 0], [150]]);
  // …and paid back from the bank.
  assert.equal((await c.match('NÅGON', -150)).matched, false, 'the text must name the customer');
  assert.equal((await c.match('KUND AB', -100)).matched, false, 'the whole credit');
  const back = await c.approve(await c.propose(await c.match('KUND AB', -150)));
  assert.deepEqual([await booked(c.co, back.batchId), await credits(c.co)], [['1510 150', '1930 -150'], [0]]);
});

test('a little short: written off in the same voucher, or left open with ~; undone together', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000);
  const m = await c.match('KUND AB', '1249,50');
  assert.deepEqual([sides(m.lines), m.settlement.mode], [['1510 -0.5', '1510 -1249.5', '1930 1249.5', '3740 0.5'], 'full']);
  const id = await c.propose(m), toggle = async () => (await good(c.co, 'bank.match.toggleSettlement', { proposalId: id })).mode;
  assert.deepEqual([await toggle(), await toggle()], ['partial', 'full']);
  const r = await c.approve(id);
  assert.deepEqual(await left(c.co, a.id), ['paid', 0]);
  const pays = await rows(`SELECT payment_id, method, amount FROM payments WHERE company_id = '${c.co}' ORDER BY amount`);
  assert.deepEqual(pays.map((p) => [p.method, Number(p.amount)]), [['write_off', 0.5], ['bank_match', 1249.5]]);
  await good(c.co, 'payment.void', { paymentId: pays[1].payment_id });
  assert.deepEqual(await left(c.co, a.id), ['issued', 1250]);
  assert.ok(r.batchId);
  const more = await c.match('KUND AB', 1240);
  assert.equal(more.settlement.mode, 'partial', 'ten kronor short: left open unless ~ says otherwise');
});

test('refused at approval when the invoice was paid meanwhile, and nothing is left behind', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), id = await c.propose(await c.match('KUND AB', 1250));
  await good(c.co, 'payment.record', { invoiceId: a.id, amount: 1250, date: D('02-20'), bankAccount: '1930' });
  const r = await call(c.co, 'journal.approve', { proposalId: id });
  assert.notEqual(r.status, 200); assert.match(JSON.stringify(r.body), /already paid/);
  const [p] = await rows(`SELECT status, batch_id FROM journal_proposals WHERE proposal_id = '${id}'`);
  assert.deepEqual([p.status, p.batch_id], ['proposed', null]);
  assert.equal(Number((await rows(`SELECT COUNT(*) AS n FROM payments WHERE company_id = '${c.co}'`))[0].n), 1);
});

test('rejected: the line is matched to something else; undone: to the same again', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), line = { source_tx_id: 'rad-1' };
  const id = await c.propose(await c.match('KUND AB', 1250, line), { source_transaction_id: 'rad-1' });
  assert.equal((await c.match('KUND AB', 1250, line)).reason, 'duplicate');
  await c.approve(id);
  assert.equal((await c.match('KUND AB', 1250, line)).reason, 'duplicate');
  const [p] = await rows(`SELECT payment_id FROM payments WHERE company_id = '${c.co}'`);
  await good(c.co, 'payment.void', { paymentId: p.payment_id });
  const again = await c.match('KUND AB', 1250, line);
  assert.deepEqual(c.paid(again), [a.id]);
  await good(c.co, 'journal.reject', { proposalId: await c.propose(again, { source_transaction_id: 'rad-1' }), note: 'fel' });
  assert.equal((await c.match('KUND AB', 1250, line)).matched, false);
});

test('in another currency: full with the exchange difference, or in part at the day’s rate', async () => {
  const c = await company();
  await good(c.co, 'fx.rates.save', { rates: [{ from_currency: 'EUR', to_currency: 'SEK', date: D('02-10'), rate: 11 }] });
  const a = await c.invoice('Kund AB', 100, { currency: 'EUR' });
  assert.equal((await c.match('INSÄTTNING', 1400)).matched, false, 'the amount alone says nothing here');
  const m = await c.match('KUND AB', 1400);
  assert.deepEqual([sides(m.lines), m.settlement], [['1510 -1375', '1930 1400', '7960 -25'], null]);
  const r = await c.approve(await c.propose(m));
  assert.deepEqual([await booked(c.co, r.batchId), await left(c.co, a.id)], [['1510 -1375', '1930 1400', '7960 -25'], ['paid', 0]]);
  const b = await c.invoice('Kund AB', 100, { currency: 'EUR' }), part = await c.match('KUND AB', 550);
  assert.equal(part.settlement.mode, 'partial');
  await c.approve(await c.propose(part));
  assert.deepEqual(await left(c.co, b.id), ['issued', 75]);
  assert.equal((await c.match('KUND AB', 5000)).matched, false, 'far too much');
});

test('cash method: approving books the sale and its VAT', async () => {
  const c = await company({ accounting_method: 'cash' }), a = await c.invoice('Kund AB', 1000);
  const m = await c.match('KUND AB', 625);
  assert.deepEqual(sides(m.lines).filter((x) => /^(1930|2611)/.test(x)), ['1930 625', '2611 -125']);
  await c.approve(await c.propose(m));
  const rest = await c.approve(await c.propose(await c.match('KUND AB', '624,60')));
  assert.deepEqual(await left(c.co, a.id), ['paid', 0]);
  const net = (await booked(c.co, rest.batchId)).reduce((s, x) => s + Number(x.split(' ')[1]), 0);
  assert.ok(Math.abs(net) < 0.005, 'balanced; what was never paid is never booked');
  const [v] = await rows(`SELECT ROUND(SUM(vat_amount_home), 2) AS vat, ROUND(SUM(net_amount_home), 2) AS net FROM journal_entries WHERE company_id = '${c.co}' AND vat_amount <> 0`);
  assert.ok(Math.abs(Number(v.vat) - 249.92) < 0.011 && Math.abs(Number(v.net) - 999.68) < 0.011, JSON.stringify(v));
});

test('a customer’s payment does not teach the matcher to use receivables without an invoice', async () => {
  const c = await company(); await c.invoice('Kund AB', 1000);
  await c.approve(await c.propose(await c.match('KUND AB', 1250), { description: 'KUND AB' }));
  assert.equal((await c.match('KUND AB', 1250)).matched, false);
});

test('a whole bank file: each line is suggested with its plan, and importing it again adds nothing', async () => {
  const c = await company(), a = await c.invoice('Kund AB', 1000), b = await c.invoice('Annan AB', 800);
  const loop = require('../src/agent-loop');
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'text/csv', filename: 'a.csv', text: `Datum;Beskrivning;Belopp\n${D('03-01')};BG ${a.ocr};1 250,00\n${D('03-02')};ANNAN AB;1000,00\n` }),
    dispatchAction: async (action, params) => { const r = await call(c.co, action, params); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return r.body.data; },
  });
  const read = () => loop.processBankStatement({ entity_id: 'x', payload: JSON.stringify({ statementAccount: '1930' }) }, c.co, 'agent@x', {});
  try { await read(); await read(); } finally { loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null }); }
  const items = (await good(c.co, 'inbox.list', { status: 'proposed' })).items.filter((i) => i.type === 'journal_proposal');
  assert.deepEqual(items.map((i) => [i.date.slice(0, 10), i.counterparty, i.bills[0].invoice_id]).sort(), [[D('03-01'), 'Kund AB', a.id], [D('03-02'), 'Annan AB', b.id]]);
  for (const i of items) await c.approve(i.payload_ref);
  assert.deepEqual([await left(c.co, a.id), await left(c.co, b.id)], [['paid', 0], ['paid', 0]]);
});
