'use strict';
/**
 * freeBooks — bank-statement wording lives in the jurisdiction pack (#324,
 * 2026-12-10).
 *
 * The app's statement parser knows only generic English headers and balance
 * rows; Swedish column names (Datum, Belopp, Beskrivning, …) and "saldo"
 * rows come from db/jurisdictions/SE (bankStatement), and the agent's prompt
 * names the company's country from its pack instead of "Swedish" for all.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseBankStatementCsv, isMetadataRow, buildTier4Prompt } = require('../src/agent-loop');
const { bankStatementConfigFor, jurisdictionNameFor } = require('../src/jurisdiction-packs');

const SE = bankStatementConfigFor('SE');
const SG = bankStatementConfigFor('SG');

test('the SE pack carries the Swedish wording; SG has none', () => {
  assert.deepEqual(SE.headerAliases.amount, ['belopp', 'belop']);
  assert.ok(SE.balanceRowWords.includes('saldo'));
  assert.deepEqual(SG, {});
  assert.equal(jurisdictionNameFor('SE'), 'Sweden');
});

test('Swedish headers are read with the SE pack, generic English ones without', () => {
  const sv = 'Datum;Beskrivning;Belopp\n2026-01-04;Intäktsränta;3,00\n';
  const withPack = parseBankStatementCsv(sv, '', SE);
  assert.equal(withPack.length, 1);
  assert.equal(withPack[0].date, '2026-01-04');
  assert.equal(withPack[0].description, 'Intäktsränta');

  const en = 'Date,Description,Amount\n2026-01-04,Interest,3.00\n';
  const generic = parseBankStatementCsv(en, '', SG);
  assert.equal(generic.length, 1);
  assert.equal(generic[0].description, 'Interest');

  // Without the SE pack the Swedish header row isn't recognised as one.
  const noPack = parseBankStatementCsv(sv, '', {});
  assert.equal(noPack.length, 2, 'header read as a data row');
});

test('balance rows: "saldo" with the SE pack, "opening balance" always; a name in the date column', () => {
  assert.equal(isMetadataRow({ date: '', description: 'Ingående saldo' }, SE), true);
  assert.equal(isMetadataRow({ date: '', description: 'Ingående saldo' }, {}), false, 'Swedish word needs the pack');
  assert.equal(isMetadataRow({ date: '', description: 'Opening balance' }, {}), true);
  assert.equal(isMetadataRow({ date: 'Magnus Davidson Utveckling AB', description: '' }, {}), true);
  assert.equal(isMetadataRow({ date: 'Ödmjuk Ä', description: '' }, {}), true, 'any letter, any language');
  assert.equal(isMetadataRow({ date: '2026-01-04', description: 'saldo' }, SE), false, 'a dated row is a transaction');
});

test('the agent prompt names the company\'s country, not "Swedish" for all', () => {
  assert.match(buildTier4Prompt({ jurisdictionName: 'Singapore' }), /for a company in Singapore\./);
  assert.match(buildTier4Prompt({ jurisdictionName: null }), /for a company\./);
  assert.doesNotMatch(buildTier4Prompt({ jurisdictionName: 'Singapore' }), /Swedish|BANKGIRO/);
  assert.match(buildTier4Prompt({ jurisdictionName: 'Sweden', statementHint: SE.promptHint }), /BANKGIRO/, 'the SE hint comes from the pack');
});

test('the agent prompt names the statement account (#326)', () => {
  const p = buildTier4Prompt({ jurisdictionName: 'Sweden', statementAccount: { code: '1630', name: 'Skattekonto' } });
  assert.match(p, /statement of account 1630 Skattekonto: one side of every proposal is that account/);
  assert.doesNotMatch(buildTier4Prompt({ jurisdictionName: 'Sweden' }), /statement of account/);
});
