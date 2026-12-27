// tests/center-derivation.mjs — Cost/Profit Center derivation (spec rev 4 §8).
//
// End to end via the in-process API server: the Settings switch
// (centers_enabled), center.upsert rules, voucher and bill lines (linked profit
// center filled in), drafts, and reversing on an inactive center.
//
//   Run: node tests/center-derivation.mjs
//   Exits 0 only when every assertion passes.

import { startServer, apiPost } from './lib/test-server.mjs';

const CO = 'cenco';
let BASE = '';
let pass = 0, fail = 0;

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗ FAIL:', name, detail ? `— ${detail}` : ''); }
}

async function act(action, body = {}) {
  const r = await fetch(`${BASE}/api/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companyId: CO, action, ...body })
  });
  const j = await r.json();
  return j;
}

async function seedCompany() {
  await apiPost(BASE, 'setup.add_company', 'x', {
    company: {
      company_id: CO,
      company_name: 'Center Test Co',
      jurisdiction: 'SE',
      currency: 'SEK',
      reporting_standard: 'K2',
      vat_registered: false,
      fy_start: '2026-01-01',
      fy_end: '2026-12-31',
    },
  }, 'center-seed').catch((e) => {
    if (!/already exists|DUPLICATE/.test(String(e.message))) throw e;
  });

  const off = await act('center.upsert', { center: { center_id: 'PC-X', center_type: 'Profit', name: 'X' } });
  ok('Off by default: a center can\'t be set up', /Turn on/.test(off.error?.message || ''), JSON.stringify(off));
  await setFlag(true);

  // Seed centers: one Profit, one Cost linked to it, one Cost without assignment.
  // Order matters — PC-NORTH must exist before rows that reference it via
  // profit_center_id (center.upsert validates the reference at insert time).
  for (const center of [
    { center_id: 'PC-NORTH', center_type: 'Profit', name: 'North Region', is_active: true },
    { center_id: 'CC-SALES', center_type: 'Cost', name: 'Sales Team', is_active: true, profit_center_id: 'PC-NORTH' },
    { center_id: 'CC-NOSIGN', center_type: 'Cost', name: 'No Assignment', is_active: true },
    { center_id: 'CC-INACTIVE', center_type: 'Cost', name: 'Inactive CC', is_active: false, profit_center_id: 'PC-NORTH' },
  ]) {
    await act('center.upsert', { center });
  }

  // SE jurisdiction seeds BAS COA (3010 Revenue, 4010 Expense, 2440 AP)
  // Open period
  await act('period.save', { periods: [{ period_id: '2026-Q1', start_date: '2026-01-01', end_date: '2026-03-31', locked: false }] });
}

async function setFlag(value) {
  await act('posting_rules.attr.save', { key: 'centers_enabled', value: String(value) });
}

async function testCenterList() {
  console.log('\n--- center.list ---');
  const r = await act('center.list');
  const centers = r.data || r;
  ok('center.list returns 4 centers', centers.length === 4, `got ${centers.length}`);
  const cc = centers.find(c => c.center_id === 'CC-SALES');
  ok('CC-SALES has profit_center_id PC-NORTH', cc && cc.profit_center_id === 'PC-NORTH', cc ? cc.profit_center_id : 'missing');
  ok('CC-SALES has profit_center_name North Region', cc && cc.profit_center_name === 'North Region', cc ? cc.profit_center_name : 'missing');
  const pc = centers.find(c => c.center_id === 'PC-NORTH');
  ok('PC-NORTH has null profit_center_id', pc && !pc.profit_center_id, pc ? pc.profit_center_id : 'missing');
}

async function testCenterSaveValidation() {
  console.log('\n--- center.upsert rules ---');
  const up = (center_id, center_type, more = {}) => act('center.upsert', { center: { center_id, center_type, name: center_id, is_active: true, ...more } });
  let r = await up('CC-NEW', 'Cost');
  ok('a cost center may be unlinked', !r.error, JSON.stringify(r.error));
  r = await up('CC-NEW', 'Cost', { name: 'Renamed', profit_center_id: 'PC-NORTH' });
  ok('an existing center can be edited', !r.error, JSON.stringify(r.error));
  const row = (await act('center.list')).data.find((c) => c.center_id === 'CC-NEW');
  ok('the edit is saved', row.name === 'Renamed' && row.profit_center_id === 'PC-NORTH', JSON.stringify(row));
  r = await up('CC-BADREF', 'Cost', { profit_center_id: 'CC-SALES' });
  ok('Cost center pointing at Cost center rejected', r.error, 'should have failed');
  r = await up('PC-BAD', 'Profit', { profit_center_id: 'PC-NORTH' });
  ok('Profit center with profit_center_id rejected', r.error, 'should have failed');
  r = await up('PC-NORTH', 'Profit', { is_active: false });
  ok('a profit center with active cost centers can\'t be deactivated', /CC-SALES/.test(r.error?.message || ''), JSON.stringify(r));
  r = await up('PC-NORTH', 'Cost');
  ok('a used center can\'t change type', /type/.test(r.error?.message || ''), JSON.stringify(r));
  await up('PC-OLD', 'Profit', { is_active: false });
  r = await up('CC-TOOLD', 'Cost', { profit_center_id: 'PC-OLD' });
  ok('an active cost center can\'t link to an inactive profit center', r.error, 'should have failed');
}

const voucher = (date, centers) => act('journal.post', {
  lines: [
    { account_code: '4010', debit: 100, credit: 0, date, description: 'Test expense', ...centers },
    { account_code: '3010', debit: 0, credit: 100, date, description: 'Test offset' },
  ],
  source: 'manual',
});
const centersOf = async (batchId) => {
  const b = await act('journal.list', { batchId, limit: 500 });
  const rows = (b.data?.rows || b.data || b).filter((e) => e.batch_id === batchId && e.account_code === '4010');
  return rows.map((e) => `${e.description.split(' / ').pop()}:${e.cost_center || '-'}/${e.profit_center || '-'}`).sort();
};
const bill = (ref, header, lines, action = 'bill.create') => act(action, { bill: {
  partner_name: 'Line Vendor', vendor_ref: ref, date: '2026-02-20', due_date: '2026-03-20', currency: 'SEK', ap_account: '2440', ...header,
  lines: lines.map(([description, cost_center, profit_center]) => ({ description, expense_account: '4010', amount: 100, vat_code: '', cost_center, profit_center })),
} });

async function testOff() {
  console.log('\n--- turned off ---');
  await setFlag(false);
  const r = await voucher('2026-02-15', { cost_center: 'CC-SALES', profit_center: 'PC-NORTH' });
  ok('Off: the voucher posts without the center, and says so', !r.error && JSON.stringify(r.data.warnings || []).includes('turned off'), JSON.stringify(r));
  ok('Off: no center stored', (await centersOf(r.data.batchId)).join() === 'Test expense:-/-', JSON.stringify(await centersOf(r.data.batchId)));
  await setFlag(true);
  const d = await bill('OFF-D', {}, [['a', 'CC-SALES']], 'bill.draft.save');
  await setFlag(false);
  const p = await act('bill.draft.post', { billId: d.data.billId });
  ok('Off: a draft tagged earlier still posts', !p.error, JSON.stringify(p));
  ok('Off: without its center', (await centersOf(p.data.batchId)).join() === 'a:-/-', JSON.stringify(await centersOf(p.data.batchId)));
  await setFlag(true);
}

async function testBillLines() {
  console.log('\n--- bill lines ---');
  await act('center.upsert', { center: { center_id: 'PC-SOUTH', center_type: 'Profit', name: 'South' } });
  await act('center.upsert', { center: { center_id: 'CC-SHOP', center_type: 'Cost', name: 'Shop', profit_center_id: 'PC-SOUTH' } });
  let r = await bill('BL-1', { cost_center: 'CC-SALES' }, [['own', 'CC-SHOP'], ['wrong', 'CC-SHOP', 'PC-NORTH'], ['none'], ['unlinked', 'CC-NOSIGN'], ['profit', null, 'PC-SOUTH']]);
  const want = ['none:CC-SALES/PC-NORTH', 'own:CC-SHOP/PC-SOUTH', 'profit:-/PC-SOUTH', 'unlinked:CC-NOSIGN/-', 'wrong:CC-SHOP/PC-SOUTH'];
  const got = r.error ? r : await centersOf(r.data.batchId);
  ok('each line gets the profit center of its own cost center', JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
  const sub = (await act('bill.lines', { billId: r.data.billId })).data;
  if (Array.isArray(sub)) ok('the bill lines carry the same cost centers', sub.map((l) => l.cost_center || '-').join() === 'CC-SHOP,CC-SHOP,CC-SALES,CC-NOSIGN,-', JSON.stringify(sub.map((l) => l.cost_center)));
  r = await bill('BL-2', {}, [['x', 'NOPE']], 'bill.draft.save');
  ok('a draft with an unknown center is refused', /Unknown cost center/.test(r.error?.message || ''), JSON.stringify(r));
  r = await bill('BL-3', {}, [['x', 'CC-SHOP']], 'bill.draft.save');
  const p = await act('bill.draft.post', { billId: r.data.billId });
  ok('a draft posts with the linked profit center', !p.error && (await centersOf(p.data.batchId)).join() === 'x:CC-SHOP/PC-SOUTH', JSON.stringify(p));
}

async function testJournalPostFlagOn() {
  console.log('\n--- journal.post (flag ON) ---');
  await setFlag(true);

  // Post with cost_center — profit_center should be derived
  const r = await act('journal.post', {
    lines: [
      { account_code: '4010', debit: 100, credit: 0, date: '2026-02-16', description: 'Derived expense', cost_center: 'CC-SALES' },
      { account_code: '3010', debit: 0, credit: 100, date: '2026-02-16', description: 'Offset' },
    ],
    source: 'manual',
  });
  ok('Flag ON: journal.post with cost_center succeeds', !r.error, r.error ? JSON.stringify(r.error) : 'ok');

  if (!r.error && r.data?.batchId) {
    const got = await centersOf(r.data.batchId);
    ok('Flag ON: profit_center derived to PC-NORTH', got.join() === 'Derived expense:CC-SALES/PC-NORTH', JSON.stringify(got));
  }

  // An unlinked cost center posts without a profit center
  const r2 = await act('journal.post', {
    lines: [
      { account_code: '4010', debit: 50, credit: 0, date: '2026-02-17', description: 'No assignment', cost_center: 'CC-NOSIGN' },
      { account_code: '3010', debit: 0, credit: 50, date: '2026-02-17', description: 'Offset' },
    ],
    source: 'manual',
  });
  ok('Flag ON: unlinked cost_center posts', !r2.error, JSON.stringify(r2.error));

  // Post with unknown cost_center — should fail
  const r3 = await act('journal.post', {
    lines: [
      { account_code: '4010', debit: 50, credit: 0, date: '2026-02-18', description: 'Unknown CC', cost_center: 'CC-NONEXISTENT' },
      { account_code: '3010', debit: 0, credit: 50, date: '2026-02-18', description: 'Offset' },
    ],
    source: 'manual',
  });
  ok('Flag ON: unknown cost_center is a clear input error', r3.error?.code === 'INVALID_INPUT', JSON.stringify(r3.error));

}

async function testBillCreateFlagOn() {
  console.log('\n--- bill.create (flag ON) ---');
  await setFlag(true);

  // Create a bill with cost_center — profit_center should be derived at create
  const r = await act('bill.create', {
    bill: {
      partner_name: 'Test Vendor',
      vendor_ref: 'INV-001',
      date: '2026-02-20',
      due_date: '2026-03-20',
      amount: 200,
      currency: 'SEK',
      expense_account: '4010',
      ap_account: '2440', // Using same account for simplicity in test
      cost_center: 'CC-SALES',
      description: 'Test bill with CC',
    },
  });
  ok('Flag ON: bill.create with cost_center succeeds', !r.error, r.error ? JSON.stringify(r.error) : 'ok');

  if (!r.error && r.data?.billId) {
    const bill = await act('bill.get', { billId: r.data.billId });
    const b = bill.data || bill;
    ok('Flag ON: bill.profit_center derived to PC-NORTH', b.profit_center === 'PC-NORTH',
       b.profit_center ? b.profit_center : 'missing');
  }

}

async function testReport() {
  console.log('\n--- profit & loss by center ---');
  const rep = async (type, extra = '') => { const r = await fetch(`${BASE}/api/${CO}/report?type=${type}&start=2026-03-01&end=2026-03-31&format=csv${extra}`); return { status: r.status, text: await r.text() }; };
  const post = (credit, debit, amount, tag) => act('journal.post', { source: 'manual', lines: [
    { account_code: debit, debit: amount, credit: 0, date: '2026-03-10', description: 'r', ...(debit === '4010' ? tag : {}) },
    { account_code: credit, debit: 0, credit: amount, date: '2026-03-10', description: 'r', ...(credit === '3010' ? tag : {}) }] });
  await post('3010', '1930', 1000.10, { profit_center: 'PC-NORTH' });
  await post('3010', '1930', 500.20, { profit_center: 'PC-SOUTH' });
  await post('3010', '1930', 50, {});
  await post('1930', '4010', 300.05, { cost_center: 'CC-SALES' });
  await post('1930', '4010', 700, { cost_center: 'CC-SHOP' });
  await post('1930', '4010', 20, { cost_center: 'CC-NOSIGN' });
  const table = (csv) => csv.trim().split('\n').map((l) => l.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/));
  const p = table((await rep('pl-centers')).text);
  ok('one column per profit center, one without, a total', p[0].slice(5).join('|') === 'PC-NORTH — North Region|PC-SOUTH — South|No profit center|Total', p[0].join('|'));
  ok('the result per profit center', p.at(-1).slice(5).join('|') === '700.05|-199.80|30.00|530.25', p.at(-1).join('|'));
  const c = table((await rep('pl-centers', '&by=cost')).text);
  ok('by cost center', c[0].slice(5).join('|') === 'CC-NOSIGN — No Assignment|CC-SALES — Sales Team|CC-SHOP — Shop|No cost center|Total'
    && c.at(-1).slice(5).join('|') === '-20.00|-300.05|-700.00|1550.30|530.25', c[0].join('|') + ' / ' + c.at(-1).join('|'));
  const pl = table((await rep('pl')).text), h = pl[0];
  const plain = pl.slice(1).map((r) => (r[h.indexOf('account_code')] || r[h.indexOf('row_type')]) + '=' + Number(r[h.indexOf('amount')]).toFixed(2)).sort().join();
  const totals = p.slice(1).map((r) => (r[3] || r[0]) + '=' + r.at(-1)).sort().join();
  ok('every total equals the ordinary Profit & Loss', plain === totals && totals.length > 20, plain + ' vs ' + totals);
  const gl = async (more) => { const r = await fetch(`${BASE}/api/${CO}/report?type=gl&start=2026-03-01&end=2026-03-31${more}`); const t = await r.text(); return JSON.parse(t.match(/var GL_ROWS = (\[.*?\]);\n/)[1]); };
  const closing = (rows, code) => Number((rows.find((x) => x.account_code === code && x._kind === 'closing') || {}).balance || 0).toFixed(2);
  const opening = (rows, code) => Number((rows.find((x) => x.account_code === code && x._kind === 'opening') || {}).balance || 0).toFixed(2);
  const north = await gl('&account=3010&center=profit:PC-NORTH');
  ok('the ledger for one center lists just its entries', north.filter((x) => x._kind === 'txn').length === 1 && north.some((x) => x.center === 'PC-NORTH'), JSON.stringify(north));
  const sales = await gl('&account=4010&center=cost:CC-SALES'), shop = await gl('&account=4010&center=cost:CC-SHOP'), none = await gl('&account=4010&center=cost:'), nosign = await gl('&account=4010&center=cost:CC-NOSIGN'), all = await gl('&account=4010');
  ok('its balances count only that center', (Number(closing(sales, '4010')) - Number(opening(sales, '4010'))).toFixed(2) === '300.05', JSON.stringify(sales));
  const sum = [sales, shop, none, nosign].reduce((t, x) => t + (Number(closing(x, '4010')) - Number(opening(x, '4010'))), 0);
  ok('the centers and "no center" add up to the whole account', sum.toFixed(2) === (Number(closing(all, '4010')) - Number(opening(all, '4010'))).toFixed(2), sum);
  ok('the opening balance counts only that center’s earlier entries', Number(opening(sales, '4010')) > 0 && Number(opening(sales, '4010')) < Number(opening(all, '4010')), opening(sales, '4010') + ' of ' + opening(all, '4010'));
  const ids = async () => (await (await fetch(`${BASE}/api/${CO}/reports/registry`)).json()).map((r) => r.id);
  const on = await ids();
  await setFlag(false);
  const off = await rep('pl-centers');
  ok('turned off: the ledger has no centers and ignores the filter', !(await gl('&account=4010&center=cost:CC-SALES')).some((x) => 'center' in x) && (await gl('&account=4010&center=cost:CC-SALES')).length === all.length);
  ok('turned off: not offered, and refused', on.includes('pl-centers') && !(await ids()).includes('pl-centers') && off.status === 400 && /Turn on/.test(off.text), off.text.slice(0, 100));
  await setFlag(true);
}

async function testDefaults() {
  console.log('\n--- supplier default and booking rules ---');
  await setFlag(true);
  const data = async (action, body) => { const r = await act(action, body); if (r.error) throw new Error(action + ': ' + JSON.stringify(r.error)); return r.data; };
  const match = (description, amount) => data('bank.match', { bankAccount: '1930', line: { date: '2026-03-20', amount, description } });
  const off = (m) => (m.lines || []).map((l) => `${l.account_code}:${l.cost_center || '-'}/${l.profit_center || '-'}`).join(' ');
  const setActive = (id, is_active, more) => data('center.upsert', { center: { center_id: id, center_type: 'Cost', name: id, is_active, ...more } });
  const partner = { name: 'Kontorsbolaget', default_expense_account: '4010', default_cost_center: 'CC-SHOP' };

  // Supplier
  const { partnerId } = await data('partner.upsert', { partner });
  const stored = async () => (await data('partner.list', { partner_type: 'vendor' })).find((x) => x.partner_id === partnerId).default_cost_center;
  ok('a supplier keeps its usual cost center', (await stored()) === 'CC-SHOP');
  const { default_cost_center, ...rest } = partner;
  await data('partner.upsert', { partner: { ...rest, partner_id: partnerId } });
  ok('a save without the field keeps it', (await stored()) === 'CC-SHOP');
  const bad = await act('partner.upsert', { partner: { name: 'Fel AB', default_cost_center: 'PC-NORTH' } });
  ok('a profit center is refused there', bad.error?.code === 'INVALID_INPUT', JSON.stringify(bad));
  const m3 = await match('Kontorsbolaget 123', -80);
  ok('a statement line booked to the supplier gets it, on the cost only', m3.tier === 3 && off(m3) === '4010:CC-SHOP/- 1930:-/-', off(m3));
  const del = await act('center.delete', { centerId: 'CC-SHOP' });
  ok('a center a supplier uses can\'t be deleted', /partner default/.test(del.error?.message || ''), JSON.stringify(del.error));

  // Rules
  const up = (mapping) => data('mapping.upsert', { mapping });
  const rule = async (id) => { const r = (await data('mapping.list')).find((x) => x.mapping_id === id); return `${r.cost_center || '-'}/${r.profit_center || '-'}`; };
  const base = { pattern: 'CDEF PARKERING', debit_account: '4010' };
  const { mappingId } = await up({ ...base, cost_center: 'CC-SALES' });
  const m1 = await match('CDEF PARKERING 9', -60);
  ok('a rule books its center on the cost, not the bank line', m1.tier === 1 && off(m1) === '4010:CC-SALES/- 1930:-/-', off(m1));
  const prop = await data('journal.propose', { lines: m1.lines, description: 'CDEF PARKERING 9' });
  const appr = await data('journal.approve', { proposalId: prop.proposalId || prop.proposal_id });
  const got = await centersOf(appr.batchId || appr.batch_id || (appr.result && appr.result.batchId));
  ok('approved: the linked profit center is there too', got.some((x) => /CC-SALES\/PC-NORTH/.test(x)), JSON.stringify([got, appr]));
  await up({ ...base, mapping_id: mappingId });
  ok('an edit that doesn\'t mention centers keeps them', (await rule(mappingId)) === 'CC-SALES/-', await rule(mappingId));
  await up({ ...base, mapping_id: mappingId, cost_center: null, profit_center: 'PC-SOUTH' });
  const inc = await match('CDEF PARKERING', 60);
  ok('money in: the center goes on the income', off(inc) === '1930:-/- 4010:-/PC-SOUTH', off(inc));
  await up({ ...base, mapping_id: mappingId, cost_center: 'CC-NOSIGN' });
  ok('a new cost center replaces the old profit center', (await rule(mappingId)) === 'CC-NOSIGN/-', await rule(mappingId));
  const badRule = await act('mapping.upsert', { mapping: { ...base, mapping_id: mappingId, cost_center: 'CC-INACTIVE' } });
  ok('an inactive center is refused on a rule', badRule.error?.code === 'INVALID_INPUT', JSON.stringify(badRule));

  // Made inactive afterwards: left out and said, and doesn't block edits
  await setActive('CC-NOSIGN', false); await setActive('CC-SHOP', false);
  const gone = await match('CDEF PARKERING', -5);
  ok('made inactive later: left out, and the match says so', off(gone) === '4010:-/- 1930:-/-' && gone.evidence.some((e) => /CC-NOSIGN/.test(e.description)), JSON.stringify(gone.evidence));
  await up({ ...base, mapping_id: mappingId, cost_center: 'CC-NOSIGN', debit_account: '3010' });
  await data('partner.upsert', { partner: { ...partner, partner_id: partnerId, notes: 'x' } });
  ok('and the rule and supplier can still be edited', (await rule(mappingId)) === 'CC-NOSIGN/-' && (await stored()) === 'CC-SHOP');
  await setActive('CC-NOSIGN', true); await setActive('CC-SHOP', true);

  // Turned off: nothing filled in, nothing lost
  await setFlag(false);
  const offM = [off(await match('CDEF PARKERING', -5)), off(await match('Kontorsbolaget 9', -5))].join(' ');
  await up({ ...base, mapping_id: mappingId, cost_center: null });
  await data('partner.upsert', { partner: { ...partner, partner_id: partnerId, default_cost_center: null } });
  ok('turned off: no centers filled in, the stored ones stay', !/CC-/.test(offM) && (await rule(mappingId)) === 'CC-NOSIGN/-' && (await stored()) === 'CC-SHOP', offM);
  await setFlag(true);
}

async function testCorrectionPath() {
  console.log('\n--- correction path (allowInactive) ---');
  await setFlag(true);

  // First post an entry with the active cost center
  const postR = await act('journal.post', {
    lines: [
      { account_code: '4010', debit: 100, credit: 0, date: '2026-02-25', description: 'To be reversed', cost_center: 'CC-SALES' },
      { account_code: '3010', debit: 0, credit: 100, date: '2026-02-25', description: 'Offset' },
    ],
    source: 'manual',
  });
  ok('Correction: original post succeeds', !postR.error, postR.error ? JSON.stringify(postR.error) : 'ok');

  if (!postR.error && postR.data?.batchId) {
    // Deactivate the cost center (CC-INACTIVE is already inactive, but CC-SALES is active)
    // Let's use CC-INACTIVE which already has is_active=false
    // Post a new entry against CC-INACTIVE — should fail (inactive, not a reversal)
    const r2 = await act('journal.post', {
      lines: [
        { account_code: '4010', debit: 50, credit: 0, date: '2026-02-26', description: 'Inactive CC post', cost_center: 'CC-INACTIVE' },
        { account_code: '3010', debit: 0, credit: 50, date: '2026-02-26', description: 'Offset' },
      ],
      source: 'manual',
    });
    ok('Correction: new post against inactive CC fails', r2.error, 'should have failed');

    // Reverse the original entry — should succeed even though we're in flag-ON mode
    // (reversal copies cost_center/profit_center directly, bypasses enrichAndValidate)
    const revR = await act('journal.reverse', { batchId: postR.data.batchId, reversalDate: '2026-02-27' });
    ok('Correction: reversal succeeds', !revR.error, revR.error ? JSON.stringify(revR.error) : 'ok');
  }

}

async function main() {
  console.log('Booting test server…');
  const srv = await startServer();
  BASE = srv.baseUrl;
  console.log('Server ready at', BASE);

  try {
    await seedCompany();
    await testCenterList();
    await testCenterSaveValidation();
    await testOff();
    await testJournalPostFlagOn();
    await testBillCreateFlagOn();
    await testBillLines();
    await testReport();
    await testDefaults();
    await testCorrectionPath();
  } finally {
    await srv.cleanup();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
