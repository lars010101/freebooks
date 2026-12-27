'use strict';
/**
 * Partners' addresses: the parts each country uses and how they are written.
 * The partner's own country decides, not the company's.
 */
const { t } = require('./i18n');

const COUNTRIES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ '
  + 'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ '
  + 'LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');
const KNOWN = new Set(COUNTRIES);

// after: what follows the street address. A part not in it is hidden on the
// partner's page. needs: without these the address isn't complete.
const COMMON = { after: '{postal_code} {city}', needs: ['postal_code', 'city'] };
const OTHER = { after: '{postal_code} {city}\n{state}', needs: ['city'] };
const FORMATS = {
  ...Object.fromEntries('SE NO DK FI IS DE FR NL BE AT ES PL PT'.split(' ').map((c) => [c, COMMON])),
  IT: { after: '{postal_code} {city} {state}', needs: ['postal_code', 'city'] },
  IE: { after: '{city}\n{postal_code}', needs: ['city'] },
  GB: { after: '{city}\n{postal_code}', needs: ['postal_code', 'city'] },
  US: { after: '{city}, {state} {postal_code}', needs: ['postal_code', 'city', 'state'] },
  CA: { after: '{city} {state} {postal_code}', needs: ['postal_code', 'city', 'state'] },
  AU: { after: '{city} {state} {postal_code}', needs: ['postal_code', 'city', 'state'] },
  MY: { after: '{postal_code} {city}\n{state}', needs: ['postal_code', 'city'] },
  SG: { after: 'Singapore {postal_code}', needs: ['postal_code'], named: true },
  HK: { after: '{city}', needs: [] },
};
const PARTS = ['postal_code', 'city', 'state'];
const LABELS = { address: () => t('street address'), postal_code: () => t('postal code'), city: () => t('city'), state: () => t('state / province'), country: () => t('country') };
const formatOf = (country) => FORMATS[country] || OTHER;
const text = (v) => String(v || '').trim();
/** Entered in parts, or the whole address in one box as before 2026-12-27. */
const inParts = (p) => [...PARTS, 'country'].some((k) => text(p[k]));

/** The address as it is written, line by line. The country only when it isn't
 *  the company's own (`home`), in English for the postal services. */
function formatAddress(p, home) {
  const street = text(p.address);
  if (!inParts(p)) return street;
  const f = formatOf(p.country), used = PARTS.some((k) => f.after.includes(`{${k}}`) && text(p[k]));
  if (!street && !used) return '';
  const after = used ? f.after.replace(/\{(\w+)\}/g, (_, k) => text(p[k])).split('\n').map((l) => l.replace(/\s+/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '').replace(/ ,/g, ',')) : [];
  const abroad = p.country && p.country !== home && !(f.named && used);
  return [street, ...after, abroad ? countryName(p.country, 'en') : ''].filter(Boolean).join('\n');
}

/** What an invoice's address still lacks, in words. */
function addressMissing(p) {
  const need = inParts(p) ? ['address', ...formatOf(p.country).needs, 'country'] : ['address'];
  return need.filter((k) => !text(p[k])).map((k) => LABELS[k]());
}

function countryName(code, lang) {
  try { return new Intl.DisplayNames([lang || 'en'], { type: 'region' }).of(code) || code; } catch { return code; }
}
/** [code, name] in the given language, in its alphabetical order. */
const countryList = (lang) => COUNTRIES.map((c) => [c, countryName(c, lang)]).sort((a, b) => a[1].localeCompare(b[1], lang || 'en'));
/** For the page: the parts to hide per country; any other country shows all. */
const hiddenParts = () => Object.fromEntries(Object.entries(FORMATS).map(([c, f]) => [c, PARTS.filter((k) => !f.after.includes(`{${k}}`))]));
const isCountry = (c) => KNOWN.has(c);

module.exports = { formatAddress, addressMissing, countryList, hiddenParts, isCountry };
