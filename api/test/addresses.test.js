'use strict';
/** Partners' addresses: how each country writes them, and what they lack. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatAddress, addressMissing, isCountry, countryList, hiddenParts } = require('../src/addresses');
const at = (country, postal_code, city, state, address = 'Street 1') => ({ address, postal_code, city, state, country });

test('written the way each country does', () => {
  for (const [p, home, want] of [
    [at('SE', '111 22', 'Stockholm'), 'SE', 'Street 1\n111 22 Stockholm'],
    [at('SE', '111 22', 'Stockholm'), 'SG', 'Street 1\n111 22 Stockholm\nSweden'],
    [at('US', '78701', 'Austin', 'TX'), 'SE', 'Street 1\nAustin, TX 78701\nUnited States'],
    [at('AU', '2000', 'Sydney', 'NSW'), 'AU', 'Street 1\nSydney NSW 2000'],
    [at('GB', 'SW1A 1AA', 'London'), 'SE', 'Street 1\nLondon\nSW1A 1AA\nUnited Kingdom'],
    [at('MY', '50000', 'Kuala Lumpur', 'Selangor'), 'MY', 'Street 1\n50000 Kuala Lumpur\nSelangor'],
    [at('SG', '048616'), 'SG', 'Street 1\nSingapore 048616'],
    [at('SG', '048616'), 'SE', 'Street 1\nSingapore 048616'],
    [at('SG', ''), 'SE', 'Street 1\nSingapore'],
    [at('BR', '01000', 'Santos', 'SP'), 'SE', 'Street 1\n01000 Santos\nSP\nBrazil'],
    [at('US', '', 'Austin'), 'US', 'Street 1\nAustin'],
    [at('US', '78701', '', 'TX'), 'US', 'Street 1\nTX 78701'],
    [at('SE', '111 22', 'Stockholm', '', 'c/o Bo\nStreet 1'), 'SE', 'c/o Bo\nStreet 1\n111 22 Stockholm'],
  ]) assert.equal(formatAddress(p, home), want);
});

test('an address from before, whole in one box, is left as it is and is enough', () => {
  const old = { address: 'Gatan 1\n111 22 Orten' };
  assert.equal(formatAddress(old, 'SE'), old.address);
  assert.deepEqual(addressMissing(old), []);
  assert.deepEqual(addressMissing({}), ['street address']);
  assert.equal(formatAddress({ country: 'DE' }, 'SE'), '', 'a country alone is no address');
});

test('what is missing follows the country', () => {
  assert.deepEqual(addressMissing(at('SE', '', '')), ['postal code', 'city']);
  assert.deepEqual(addressMissing(at('US', '78701', 'Austin')), ['state / province']);
  assert.deepEqual(addressMissing(at('SG', '')), ['postal code']);
  assert.deepEqual(addressMissing(at('HK')), []);
  assert.deepEqual(addressMissing(at('', '111 22', 'Orten')), ['country']);
  assert.deepEqual(addressMissing(at('BR', '', 'Santos')), []);
});

test('countries', () => {
  assert.ok(isCountry('SE') && !isCountry('XX') && !isCountry('se'));
  const sv = countryList('sv');
  assert.equal(sv.length, 249);
  assert.ok(sv.some(([c, n]) => c === 'DE' && n === 'Tyskland') && sv.every(([c, n]) => n !== c));
  assert.deepEqual(hiddenParts().SE, ['state']);
  assert.deepEqual(hiddenParts().BR, undefined);
});
