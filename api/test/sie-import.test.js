'use strict';

/**
 * freeBooks — SIE import contract tests
 *
 * Black-box tests over the action API (sie.import) plus a direct unit check of
 * decodeBuffer. Mirrors api/test/contract.test.js: throwaway server + DB,
 * companies seeded through the public action API. Assertions are entity-scoped
 * (WHERE reference / company), never global row counts.
 *
 * Run: npm test  (in api/)
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, seedCompany, testDates } = require('../test-utils/helpers');
const TD = testDates();
const { decodeBuffer } = require('../src/sie-import');

let srv;
let baseUrl;

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
});

after(async () => { await srv.cleanup(); });

// ── 1. decodeBuffer ───────────────────────────────────────────────────────────

test('decodeBuffer: CP437 byte 0x86 decodes to å; valid UTF-8 decodes as UTF-8', () => {
  // 0x86 is not a valid UTF-8 lead byte → falls back to CP437, where 0x86 = 'å'.
  const cp437 = decodeBuffer(Buffer.from([0x86]));
  assert.equal(cp437, 'å', 'CP437 0x86 → å');

  // A valid UTF-8 buffer decodes via the UTF-8 path.
  const utf8 = decodeBuffer(Buffer.from('Café åäö', 'utf-8'));
  assert.equal(utf8, 'Café åäö', 'UTF-8 buffer preserved');
});

// ── 2. Round-trip: export company A → import into company B ───────────────────

const A = 'SIE_A';
const B = 'SIE_B';

// Shared across the round-trip tests (2 & 3): primed by the first round-trip
// test, reused by the dryRun:false import + duplicate re-import. node:test runs
// tests sequentially within a file.
let sharedBase64 = null;

test('round-trip: A posts entries, export SIE, dryRun import into B writes nothing', async () => {
  const sa = await seedCompany(baseUrl, A, { jurisdiction: 'SE', currency: 'SEK' });
  const sb = await seedCompany(baseUrl, B, { jurisdiction: 'SE', currency: 'SEK' });
  // seedCompany's AP heuristic matches /payable/i — English-only. SE BAS 2440 is
  // "Leverantörsskulder", so pick accounts from the returned list directly.
  sa.AP = sa.accounts.find((a) => a.account_code === '2440')?.account_code
    || sa.accounts.find((a) => a.account_type === 'Liability')?.account_code;
  sa.EXP = sa.EXP || sa.accounts.find((a) => a.account_type === 'Expense')?.account_code;
  assert.ok(sa.EXP && sa.AP, 'SE BAS template yields AP + Expense accounts');

  // SE template accounts are effective_from the company FY start,
  // so entries must post inside the FY; seedCompany already created the current month period.
  // Post 3 balanced entries in A (2026-07-15, inside the seeded period).
  for (const amt of [100, 50, 25]) {
    const r = await api(baseUrl, 'journal.post', {
      companyId: A,
      lines: [
        { account_code: sa.EXP, debit: amt, date: TD.day15, description: `entry ${amt}` },
        { account_code: sa.AP, credit: amt, date: TD.day15, description: `entry ${amt}` },
      ],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  // Export A as SIE 4 for FY2026.
  const sieRes = await fetch(`${baseUrl}/api/${A}/report?type=sie&start=${TD.fyStart}&end=${TD.fyEnd}`);
  assert.equal(sieRes.status, 200);
  const sieBuf = Buffer.from(await sieRes.arrayBuffer());
  assert.ok(sieBuf.length > 0, 'SIE export non-empty');
  const contentBase64 = sieBuf.toString('base64');
  sharedBase64 = contentBase64;

  // dryRun defaults to true → B must have ZERO journal entries afterwards.
  const dry = await api(baseUrl, 'sie.import', { companyId: B, contentBase64 });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.data.dryRun, true, 'dryRun defaults true');
  assert.equal(dry.body.data.vouchers.imported, 3, '3 vouchers would be imported (hypothetical)');

  const bCount = await sql(baseUrl, srv.adminToken,
    `SELECT COUNT(*) c FROM journal_entries WHERE company_id='${B}'`);
  assert.equal(Number(bCount[0].c), 0, 'dryRun writes no journal entries to B');
});

test('round-trip: dryRun:false import → B balances equal A; reconciliation clean', async () => {
  assert.ok(sharedBase64, 'sharedBase64 primed by the dryRun test');
  const real = await api(baseUrl, 'sie.import', { companyId: B, contentBase64: sharedBase64, dryRun: false });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.equal(real.body.data.dryRun, false);
  assert.equal(real.body.data.vouchers.imported, 3, '3 vouchers imported');
  assert.equal(real.body.data.vouchers.failed.length, 0, 'no failed vouchers');
  assert.deepEqual(real.body.data.reconciliation.diffs, [], 'reconciliation has no diffs');

  // Per-account balances in B must equal A's for the period.
  const balA = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, ROUND(SUM(debit_home - credit_home), 2) bal
     FROM journal_entries WHERE company_id='${A}' GROUP BY account_code`);
  const balB = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, ROUND(SUM(debit_home - credit_home), 2) bal
     FROM journal_entries WHERE company_id='${B}' GROUP BY account_code`);
  const mapA = Object.fromEntries(balA.map((r) => [r.account_code, Number(r.bal)]));
  const mapB = Object.fromEntries(balB.map((r) => [r.account_code, Number(r.bal)]));
  assert.deepEqual(mapB, mapA, 'B per-account balances match A');
});

// ── 3. Duplicate re-import ────────────────────────────────────────────────────

test('duplicate re-import: imported 0, skippedDuplicate === all', async () => {
  const again = await api(baseUrl, 'sie.import', { companyId: B, contentBase64: sharedBase64, dryRun: false });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.vouchers.imported, 0, 're-import imports nothing');
  assert.equal(again.body.data.vouchers.skippedDuplicate, 3, 'all 3 skipped as duplicates');
});

// ── 2b. Jurisdiction gating (integrations.sie in the pack) ───────────────────

test('jurisdiction gating: sie.import + SIE export reject non-SE companies', async () => {
  const SG = 'SIE_SG';
  await seedCompany(baseUrl, SG, { jurisdiction: 'SG', currency: 'SGD' });

  const imp = await api(baseUrl, 'sie.import', { companyId: SG, content: '#SIETYP 4\n', dryRun: false });
  assert.equal(imp.status, 400, JSON.stringify(imp.body));
  assert.match(imp.body.error.message, /SIE import not available for jurisdiction SG/);

  const exp = await fetch(`${baseUrl}/api/${SG}/report?type=sie&start=${TD.fyStart}&end=${TD.fyEnd}`);
  assert.equal(exp.status, 400);
  const expBody = await exp.json();
  assert.match(expBody.error, /SIE export not available for jurisdiction SG/);

  // SE stays allowed (pack declares integrations.sie) — dryRun parse of a
  // minimal file reaches the normal response shape, not a gate rejection.
  const SE1 = 'SIE_SE1';
  await seedCompany(baseUrl, SE1, { jurisdiction: 'SE', currency: 'SEK' });
  const okImp = await api(baseUrl, 'sie.import', { companyId: SE1, content: `#SIETYP 4\n#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}\n` });
  assert.equal(okImp.status, 200, JSON.stringify(okImp.body));
});

// ── 4. Unbalanced #VER fails, balanced imports ───────────────────────────────

test('unbalanced #VER is failed, balanced #VER imports', async () => {
  const C = 'SIE_C';
  await seedCompany(baseUrl, C, { jurisdiction: 'SE', currency: 'SEK' });

  const sie = [
    '#FLAGGA 0',
    '#PROGRAM "test" "1"',
    '#FORMAT PC8',
    '#SIETYP 4',
    `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`,
    '#KONTO 1910 "Bank"',
    '#KONTO 2440 "AP"',
    `#VER A 1 ${TD.sieDay15} "balanced"`,
    '{',
    `#TRANS 1910 {} 50 ${TD.sieDay15}`,
    `#TRANS 2440 {} -50 ${TD.sieDay15}`,
    '}',
    `#VER A 2 ${TD.sieDay15} "unbalanced"`,
    '{',
    `#TRANS 1910 {} 30 ${TD.sieDay15}`,
    `#TRANS 2440 {} -10 ${TD.sieDay15}`,
    '}',
    '',
  ].join('\r\n');

  const r = await api(baseUrl, 'sie.import', { companyId: C, content: sie, dryRun: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.vouchers.imported, 1, 'balanced voucher imported');
  assert.equal(r.body.data.vouchers.failed.length, 1, 'unbalanced voucher failed');
  assert.equal(r.body.data.vouchers.failed[0].ref, 'SIE A 2');
  assert.ok(/Unbalanced/.test(r.body.data.vouchers.failed[0].errors.join('; ')));

  // Entity-scoped: only the balanced voucher's lines reached the ledger.
  const rows = await sql(baseUrl, srv.adminToken,
    `SELECT reference, COUNT(*) n FROM journal_entries
     WHERE company_id='${C}' AND source='sie_import' GROUP BY reference`);
  const byRef = Object.fromEntries(rows.map((x) => [x.reference, Number(x.n)]));
  assert.equal(byRef['SIE A 1'], 2, 'balanced voucher has 2 lines');
  assert.equal(byRef['SIE A 2'], undefined, 'unbalanced voucher wrote nothing');
});

// ── 5. #RTRANS excluded / #BTRANS included ────────────────────────────────────

test('#RTRANS excluded, #BTRANS included — imported lines reflect TRANS+BTRANS only', async () => {
  const D = 'SIE_D';
  await seedCompany(baseUrl, D, { jurisdiction: 'SE', currency: 'SEK' });

  const sie = [
    '#FLAGGA 0',
    '#PROGRAM "test" "1"',
    '#FORMAT PC8',
    '#SIETYP 4',
    `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`,
    '#KONTO 1910 "Bank"',
    '#KONTO 2440 "AP"',
    `#VER A 1 ${TD.sieDay15} "mixed"`,
    '{',
    `#TRANS 1910 {} 100 ${TD.sieDay15}`,
    `#RTRANS 1910 {} -50 ${TD.sieDay15}`,
    `#BTRANS 2440 {} -100 ${TD.sieDay15}`,
    '}',
    '',
  ].join('\r\n');

  const r = await api(baseUrl, 'sie.import', { companyId: D, content: sie, dryRun: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.vouchers.imported, 1, 'voucher imported (TRANS+BTRANS balance)');
  assert.equal(r.body.data.dimsDiscarded, 0, 'empty {} lists lose nothing');

  // 1910 net = +100 (the -50 RTRANS must NOT be counted); 2440 = -100.
  const bal = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, ROUND(SUM(debit_home - credit_home), 2) bal
     FROM journal_entries WHERE company_id='${D}' AND reference='SIE A 1' GROUP BY account_code`);
  const map = Object.fromEntries(bal.map((x) => [x.account_code, Number(x.bal)]));
  assert.equal(map['1910'], 100, '1910 = +100 (RTRANS -50 excluded)');
  assert.equal(map['2440'], -100, '2440 = -100 (BTRANS included)');
  assert.equal(Object.keys(map).length, 2, 'exactly 2 account lines');
});

// ── 6. SIE type 1: only #KONTO + #RAR + #IB (summing to 0) ────────────────────

test('SIE type 1: opening balances posted, no vouchers', async () => {
  const E = 'SIE_E';
  await seedCompany(baseUrl, E, { jurisdiction: 'SE', currency: 'SEK' });

  const sie = [
    '#FLAGGA 0',
    '#PROGRAM "test" "1"',
    '#FORMAT PC8',
    '#SIETYP 1',
    `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`,
    '#KONTO 1910 "Bank"',
    '#KONTO 2010 "Equity"',
    '#IB 0 1910 100',
    '#IB 0 2010 -100',
    '',
  ].join('\r\n');

  const r = await api(baseUrl, 'sie.import', { companyId: E, content: sie, dryRun: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.vouchers.inFile, 0, 'no vouchers in file');
  assert.equal(r.body.data.vouchers.imported, 0);
  assert.ok(r.body.data.openingBalance.posted, 'opening balance posted');
  assert.equal(r.body.data.openingBalance.inFile, 2, '2 #IB rows');

  // The OB batch exists, balanced, scoped to company + reference.
  const ob = await sql(baseUrl, srv.adminToken,
    `SELECT ROUND(SUM(debit_home),2) dr, ROUND(SUM(credit_home),2) cr, COUNT(*) n
     FROM journal_entries WHERE company_id='${E}' AND reference='SIE OB'`);
  assert.equal(Number(ob[0].n), 2, '2 OB lines posted');
  assert.equal(Number(ob[0].dr), Number(ob[0].cr), 'OB balanced');
  assert.equal(Number(ob[0].dr), 100);

  // No voucher-sourced rows.
  const v = await sql(baseUrl, srv.adminToken,
    `SELECT COUNT(*) c FROM journal_entries WHERE company_id='${E}' AND source='sie_import' AND reference <> 'SIE OB'`);
  assert.equal(Number(v[0].c), 0, 'no voucher rows');
});

// ── 2026-12-10 (#327): the reconciliation counts the opening balance once ──────
// With #IB rows, the check against the file's own #UB/#RES reported every
// account with an opening balance as "ending differently": it started from
// the file's #IB and then added the opening voucher it had just posted.

test('reconciliation against #UB/#RES counts the opening balance once', async () => {
  const E = 'SIE_REC';
  await seedCompany(baseUrl, E, { jurisdiction: 'SE', currency: 'SEK' });
  const sie = [
    '#FLAGGA 0',
    '#PROGRAM "test" "1"',
    '#FORMAT PC8',
    '#SIETYP 4',
    `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`,
    '#KONTO 1910 "Kassa"',
    '#KONTO 2081 "Aktiekapital"',
    '#KONTO 3010 "Försäljning"',
    '#IB 0 1910 1000.00',
    '#IB 0 2081 -1000.00',
    `#VER A 1 ${TD.sieDay15} "sale"`,
    '{',
    `#TRANS 1910 {} 100 ${TD.sieDay15}`,
    `#TRANS 3010 {} -100 ${TD.sieDay15}`,
    '}',
    '#UB 0 1910 1100.00',
    '#UB 0 2081 -1000.00',
    '#RES 0 3010 -100.00',
    '',
  ].join('\r\n');
  for (const dryRun of [true, false]) {
    const r = await api(baseUrl, 'sie.import', { companyId: E, content: sie, dryRun });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.data.reconciliation.checked >= 3);
    assert.deepEqual(r.body.data.reconciliation.diffs, [], (dryRun ? 'dry run' : 'import') + ': ' + JSON.stringify(r.body.data.reconciliation.diffs));
  }
  const bal = await sql(baseUrl, srv.adminToken,
    `SELECT account_code, ROUND(SUM(debit_home - credit_home), 2) AS bal FROM journal_entries WHERE company_id='${E}' GROUP BY account_code ORDER BY 1`);
  assert.deepEqual(bal.map((x) => [x.account_code, Number(x.bal)]), [['1910', 1100], ['2081', -1000], ['3010', -100]]);
});

test('the Get-your-books-in page is served, with the SIE card for a Swedish company', async () => {
  const r = await fetch(`${baseUrl}/SIE_REC/start`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Get your books in/);
  assert.match(html, /Moving from another program/);
  assert.match(html, /SIE 4 file from your current program \(Fortnox/, 'wording from the SE pack (bookImport)');
  assert.match(html, /already has \d+ voucher/, 'a company with vouchers gets the note');

  // A jurisdiction whose pack declares no import: opening balances only.
  await seedCompany(baseUrl, 'BOOKS_START_SG', { jurisdiction: 'SG', currency: 'SGD' });
  const sg = await (await fetch(`${baseUrl}/BOOKS_START_SG/start`)).text();
  assert.doesNotMatch(sg, /Moving from another program/);
  const m = sg.match(/.{0,80}SIE.{0,40}/);
  assert.equal(m, null, 'no SIE wording for a non-SIE jurisdiction: ' + (m && m[0]));
  assert.match(sg, /Opening balances/);
});

// 2026-12-10: the download menu's ledger exports come from the pack.
test('ledger exports: the SE pack offers SIE, with its wording; SG offers none', async () => {
  const se = await (await fetch(`${baseUrl}/api/SIE_REC/ledger-exports`)).json();
  assert.deepEqual(se.exports.map((x) => [x.type, x.label]), [['sie', 'SIE']]);
  assert.match(se.exports[0].title, /SIE 4/);
  const sg = await (await fetch(`${baseUrl}/api/BOOKS_START_SG/ledger-exports`)).json();
  assert.deepEqual(sg.exports, []);
});

// ── 2026-12-25: cost and profit centers ──────────────────────────────────────
// Dimension 1 is SIE's own Kostnadsställe; profit centers travel as a dimension
// named Resultatenhet. Anything else (projects…) is left out and said so.

const centerRows = (cid) => sql(baseUrl, srv.adminToken,
  `SELECT account_code, cost_center, profit_center, ROUND(SUM(debit_home - credit_home), 2) bal
   FROM journal_entries WHERE company_id='${cid}' GROUP BY ALL ORDER BY 1, 2, 3`);
const setCenters = (cid, value) => api(baseUrl, 'posting_rules.attr.save', { companyId: cid, key: 'centers_enabled', value });
const listCenters = async (cid) => (await api(baseUrl, 'center.list', { companyId: cid })).body.data
  .map((c) => [c.center_id, c.center_type, c.name]).sort();
const exportSie = async (cid) => Buffer.from(await (await fetch(`${baseUrl}/api/${cid}/report?type=sie&start=${TD.fyStart}&end=${TD.fyEnd}`)).arrayBuffer());

test('centers: export and import into another company keep them on every line', async () => {
  const [X, Y] = ['SIE_CX', 'SIE_CY'];
  for (const c of [X, Y]) await seedCompany(baseUrl, c, { jurisdiction: 'SE', currency: 'SEK' });
  await setCenters(X, true);
  for (const center of [
    { center_id: 'PN', center_type: 'Profit', name: 'Norr' },
    { center_id: 'C S', center_type: 'Cost', name: 'Sälj "A"', profit_center_id: 'PN' },
    { center_id: 'HK', center_type: 'Cost', name: 'Kontor' },
    { center_id: 'OLD', center_type: 'Cost', name: 'Never used', is_active: false },
  ]) assert.equal((await api(baseUrl, 'center.upsert', { companyId: X, center })).status, 200);
  const post = await api(baseUrl, 'journal.post', { companyId: X, lines: [
    { account_code: '5010', debit: 70, date: TD.day15, description: 'rent', cost_center: 'C S' },
    { account_code: '5010', debit: 30, date: TD.day15, description: 'rent', cost_center: 'HK' },
    { account_code: '2440', credit: 100, date: TD.day15, description: 'rent' },
  ] });
  assert.equal(post.status, 200, JSON.stringify(post.body));

  const buf = await exportSie(X);
  const text = decodeBuffer(buf);
  assert.match(text, /#DIM 1 "Kostnadsställe"\r\n#DIM 20 "Resultatenhet"\r\n/);
  assert.match(text, /#OBJEKT 1 "C S" "Sälj 'A'"/);
  assert.match(text, /#OBJEKT 20 "PN" "Norr"/);
  assert.doesNotMatch(text, /OLD/, 'an unused inactive center stays out');
  assert.match(text, /#TRANS 5010 \{1 "C S" 20 "PN"\} 70\.00/);
  assert.match(text, /#TRANS 5010 \{1 "HK"\} 30\.00/);
  assert.match(text, /#TRANS 2440 \{\} -100\.00/);
  const contentBase64 = buf.toString('base64');

  // Off in Y and not asked for: left out, and the dry run says so.
  const dry = (await api(baseUrl, 'sie.import', { companyId: Y, contentBase64 })).body.data;
  assert.deepEqual([dry.centers.inFile, dry.centers.enabled, dry.centers.broughtIn, dry.centers.mayTurnOn, dry.dimsDiscarded], [3, false, false, true, 2]);
  // Asked for, dry run: nothing written.
  const dry2 = (await api(baseUrl, 'sie.import', { companyId: Y, contentBase64, importCenters: true })).body.data;
  assert.deepEqual([dry2.centers.created.length, dry2.dimsDiscarded], [3, 0]);
  assert.deepEqual(await listCenters(Y), []);
  const flag = () => sql(baseUrl, srv.adminToken, `SELECT value FROM settings WHERE company_id='${Y}' AND key='centers_enabled'`);
  assert.notEqual((await flag())[0]?.value, 'true');

  const real = await api(baseUrl, 'sie.import', { companyId: Y, contentBase64, importCenters: true, dryRun: false });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.deepEqual((await flag()).map((r) => r.value), ['true'], 'turned on, one row');
  assert.deepEqual(await listCenters(Y), [['C S', 'Cost', "Sälj 'A'"], ['HK', 'Cost', 'Kontor'], ['PN', 'Profit', 'Norr']]);
  assert.deepEqual(await centerRows(Y), await centerRows(X));

  // Turned off: the file is as it was before centers existed.
  await setCenters(X, false);
  const off = decodeBuffer(await exportSie(X));
  assert.doesNotMatch(off, /#DIM|#OBJEKT|\{\d/);
});

test('centers: a file from another program — projects left out, undeclared centers kept, codes already taken', async () => {
  const Z = 'SIE_CZ';
  await seedCompany(baseUrl, Z, { jurisdiction: 'SE', currency: 'SEK' });
  await setCenters(Z, true);
  await api(baseUrl, 'center.upsert', { companyId: Z, center: { center_id: 'P1', center_type: 'Profit', name: 'Mine' } });
  await api(baseUrl, 'center.upsert', { companyId: Z, center: { center_id: '10', center_type: 'Cost', name: 'My name', profit_center_id: 'P1' } });
  const content = [
    '#SIETYP 4', `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`, '#KONTO 1910 "Kassa"', '#KONTO 5010 "Lokalhyra"',
    '#DIM 1 "Kostnadsställe"', '#DIM 6 "Projekt"', '#OBJEKT 1 10 "File name"', '#OBJEKT 1 P1 "Clash"', '#OBJEKT 6 "A" "Bygget"',
    `#VER A 1 ${TD.sieDay15} "x"`, '{',
    `#TRANS 5010 {1 10 6 A} 1 ${TD.sieDay15}`,
    `#TRANS 5010 {"1" "77"} 2 ${TD.sieDay15}`,
    `#TRANS 5010 {1 P1} 4 ${TD.sieDay15}`,
    `#TRANS 1910 {} -7 ${TD.sieDay15}`,
    '}', ''].join('\r\n');
  const r = (await api(baseUrl, 'sie.import', { companyId: Z, content, dryRun: false })).body.data;
  assert.deepEqual(r.centers.created, ['77']);
  assert.equal(r.dimsDiscarded, 2);
  assert.deepEqual(r.warnings.filter((w) => /center|dimension/.test(w.code)), [
    { code: 'center_type_conflict', center: 'P1', type: 'Cost' },
    { code: 'dimension_left_out', dimension: 'Projekt', lines: 1 },
  ]);
  assert.deepEqual(await listCenters(Z), [['10', 'Cost', 'My name'], ['77', 'Cost', '77'], ['P1', 'Profit', 'Mine']]);
  const rows = (await centerRows(Z)).map((x) => [Number(x.bal), x.cost_center, x.profit_center]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(rows, [[-7, null, null], [1, '10', 'P1'], [2, '77', null], [4, null, null]]);
});

test('centers: only an owner can have an import turn them on', async () => {
  const W = 'SIE_CW';
  await seedCompany(baseUrl, W, { jurisdiction: 'SE', currency: 'SEK' });
  const clerk = 'clerk@example.com';
  assert.equal((await api(baseUrl, 'permissions.upsert', { companyId: W, email: 'owner@example.com', role: 'owner' })).status, 200);
  assert.equal((await api(baseUrl, 'permissions.upsert', { companyId: W, email: clerk, role: 'data_entry' })).status, 200);
  const content = ['#SIETYP 4', `#RAR 0 ${TD.sieFYStart} ${TD.sieFYEnd}`, '#OBJEKT 1 "S" "Shop"', ''].join('\r\n');
  const dry = await api(baseUrl, 'sie.import', { companyId: W, userEmail: clerk, content });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.data.centers.mayTurnOn, false);
  const no = await api(baseUrl, 'sie.import', { companyId: W, userEmail: clerk, content, importCenters: true, dryRun: false });
  assert.equal(no.status, 403, JSON.stringify(no.body));
  assert.deepEqual(await listCenters(W), []);
});

// ── One file per year ────────────────────────────────────────────────────────

test('two yearly files, oldest first: numbers that start again are not duplicates, balances end as in the last file', async () => {
  const CO = 'SIE_YEARS', y1 = Number(TD.fyStart.slice(0, 4)) - 1, y2 = y1 + 1;
  const made = await api(baseUrl, 'setup.add_company', { companyId: CO, firstPeriod: true, company: { company_id: CO, company_name: 'Exempel AB', jurisdiction: 'SE', currency: 'SEK', fy_start: `${y1}-01-01`, fy_end: `${y1}-12-31` } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const v = (no, date, lines) => `#VER A ${no} ${date} "Verifikat"\n{\n${lines.map(([a, n]) => `#TRANS ${a} {} ${n}`).join('\n')}\n}\n`;
  const file = (y, ib, ub, res, vers) => Buffer.from(`#FLAGGA 0\n#FORMAT PC8\n#SIETYP 4\n#FNAMN "Exempel AB"\n#RAR 0 ${y}0101 ${y}1231\n#RAR -1 ${y - 1}0101 ${y - 1}1231\n#KONTO 1930 "Bank"\n#KONTO 2081 "Aktiekapital"\n#KONTO 2099 "Resultat"\n#KONTO 3040 "Tjanster"\n#KONTO 8999 "Arets resultat"\n`
    + ib.map(([a, n]) => `#IB 0 ${a} ${n}\n`).join('') + ub.map(([a, n]) => `#UB 0 ${a} ${n}\n`).join('') + res.map(([a, n]) => `#RES 0 ${a} ${n}\n`).join('') + vers).toString('base64');
  const first = file(y1, [[1930, 500], [2081, -500]], [[1930, 600], [2081, -500], [2099, -100]], [[3040, -100], [8999, 100]],
    v(1, `${y1}0301`, [[1930, 100], [3040, -100]]) + v(2, `${y1}1231`, [[8999, 100], [2099, -100]]));
  const second = file(y2, [[1930, 600], [2081, -500], [2099, -100]], [[1930, 670], [2081, -500], [2099, -100]], [[3040, -70]],
    v(1, `${y2}0301`, [[1930, 50], [3040, -50]]) + v(2, `${y2}0401`, [[1930, 20], [3040, -20]]));
  const run = async (contentBase64, dryRun = false) => { const r = await api(baseUrl, 'sie.import', { companyId: CO, contentBase64, dryRun }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.data; };
  assert.equal((await run(first)).vouchers.imported, 2);
  const check = await run(second, true);
  assert.equal(check.vouchers.imported, 2, 'the check says the same');
  assert.deepEqual([check.file.yearStart, check.file.yearEnd, check.periodsAdded, check.vouchers.firstDate, check.vouchers.lastDate, check.vouchers.lines, check.vouchers.debit],
    [`${y2}-01-01`, `${y2}-12-31`, [String(y2)], `${y2}-03-01`, `${y2}-04-01`, 4, 70], 'and what is in the file');
  const two = await run(second);
  assert.deepEqual([two.vouchers.imported, two.vouchers.skippedDuplicate, two.openingBalance.skipped], [2, 0, true]);
  const again = await run(second); assert.deepEqual([again.vouchers.imported, again.vouchers.skippedDuplicate], [0, 2], 'the same file again adds nothing');
  assert.equal((await run(first)).vouchers.imported, 0);
  const bal = await sql(baseUrl, srv.adminToken, `SELECT account_code AS a, CAST(SUM(debit - credit) AS DOUBLE) AS n FROM journal_entries WHERE company_id = '${CO}' AND account_code IN ('1930', '2081', '2099') GROUP BY 1 ORDER BY 1`);
  assert.deepEqual(bal.map((r) => [r.a, Number(r.n)]), [['1930', 670], ['2081', -500], ['2099', -100]]);
});

test('an equity account the file calls S (skuld) becomes equity; other S accounts are debts', async () => {
  const CO = 'SIE_KTYP'; await seedCompany(baseUrl, CO, { jurisdiction: 'SE', currency: 'SEK' });
  const r = await api(baseUrl, 'sie.import', { companyId: CO, dryRun: false, content: `#FLAGGA 0\n#SIETYP 4\n#FNAMN "Exempel AB"\n#RAR 0 ${TD.fyStart.replace(/-/g, '')} ${TD.fyEnd.replace(/-/g, '')}\n#KONTO 2093 "Aktieagartillskott"\n#KTYP 2093 S\n#KONTO 2393 "Lan fran agare"\n#KTYP 2393 S\n` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const got = await sql(baseUrl, srv.adminToken, `SELECT account_code AS a, account_type AS t FROM accounts WHERE company_id = '${CO}' AND account_code IN ('2093', '2393') ORDER BY 1`);
  assert.deepEqual(got.map((x) => [x.a, x.t]), [['2093', 'Equity'], ['2393', 'Liability']]);
  // One brought in wrong can be put right, also with entries; other types can't change.
  const post = await api(baseUrl, 'journal.post', { companyId: CO, lines: [{ account_code: '1930', debit: 10, date: TD.day15 }, { account_code: '2393', credit: 10, date: TD.day15 }] });
  assert.equal(post.status, 200, JSON.stringify(post.body));
  const as = (account_type) => api(baseUrl, 'coa.upsert', { companyId: CO, account: { account_code: '2393', account_name: 'Lan', account_type, cf_category: 'Financing' } });
  assert.equal((await as('Equity')).status, 200); assert.equal((await as('Liability')).status, 200);
  assert.ok((await as('Revenue')).status >= 400);
});

test('imported and new accounts get subtype and cash flow category by number; blanks already there are filled on request, choices kept', async () => {
  const CO = 'SIE_CF'; await seedCompany(baseUrl, CO, { jurisdiction: 'SE', currency: 'SEK' });
  const acct = async () => Object.fromEntries((await sql(baseUrl, srv.adminToken, `SELECT account_code AS a, account_subtype AS s, cf_category AS c FROM accounts WHERE company_id = '${CO}'`)).map((x) => [x.a, [x.s, x.c]]));
  const r = await api(baseUrl, 'sie.import', { companyId: CO, dryRun: false, content: `#FLAGGA 0\n#SIETYP 4\n#FNAMN "Exempel AB"\n#RAR 0 ${TD.fyStart.replace(/-/g, '')} ${TD.fyEnd.replace(/-/g, '')}\n` + [['1219', 'T'], ['1941', 'T'], ['2093', 'S'], ['2123', 'S'], ['2893', 'S'], ['2393', 'S'], ['6540', 'K'], ['6991', 'K'], ['8811', 'K']].map(([a, k]) => `#KONTO ${a} "K${a}"\n#KTYP ${a} ${k}\n`).join('') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let a = await acct();
  assert.deepEqual(['1219', '1941', '2093', '2123', '2893', '2393', '6991', '8811'].map((c) => a[c]), [['Tangible Assets', 'NonCash'], ['Cash and Equivalents', 'Cash'], ['Equity', 'Financing'], ['Non-current Liabilities', 'NonCash'], ['Current Liabilities', 'Financing'], ['Non-current Liabilities', 'Financing'], ['Operating Expenses', null], [null, null]]);
  assert.equal((await api(baseUrl, 'coa.upsert', { companyId: CO, account: { account_code: '1511', account_name: 'Kund', account_type: 'Asset' } })).status, 200);
  assert.deepEqual((await acct())['1511'], ['Current Assets', 'Op-WC']);
  // As an earlier import left them; one with a category someone chose.
  const save = (account_code, more) => api(baseUrl, 'coa.upsert', { companyId: CO, account: { account_code, account_name: 'K' + account_code, account_type: 'Liability', ...more } });
  assert.equal((await save('2393', {})).status, 200); assert.equal((await save('2893', { cf_category: 'Op-WC' })).status, 200);
  const miss = (await api(baseUrl, 'coa.defaults.missing', { companyId: CO })).body.data.accounts;
  assert.deepEqual(miss.map((x) => [x.account_code, x.account_subtype, x.cf_category]), [['2393', 'Non-current Liabilities', 'Financing'], ['2893', 'Current Liabilities', undefined]]);
  assert.equal((await api(baseUrl, 'coa.defaults.fill', { companyId: CO })).body.data.accounts.length, 2);
  a = await acct(); assert.deepEqual([a['2393'], a['2893']], [['Non-current Liabilities', 'Financing'], ['Current Liabilities', 'Op-WC']]);
  assert.equal((await api(baseUrl, 'coa.defaults.missing', { companyId: CO })).body.data.accounts.length, 0);
});
