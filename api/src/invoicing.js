'use strict';
/**
 * freeBooks — customer invoices: the switch and the company's invoice settings
 * (receivables-spec §4.6, stage 1 of #1).
 *
 * Settings → Bookkeeping → "Customer invoices" (`invoicing_enabled`, off by
 * default) is the single switch: off, there is no Receivables page and no
 * Settings → Invoicing. Turning it off hides them; nothing is deleted.
 *
 * What a country asks of an invoice comes from its pack (`invoicing` in
 * jurisdiction.json): the VAT number's form, the ways to be paid, statements
 * such as Sweden's F-tax. docs/jurisdiction-pack.md.
 */
const { t, te } = require('./i18n');
const { query, exec, withTransaction } = require('./db');
const { formatAddress } = require('./addresses');
const { getJurisdictionPack, contactAttributesFor, readPackJson } = require('./jurisdiction-packs');

const invalid = (m) => Object.assign(m instanceof Error ? m : new Error(m), { code: 'INVALID_INPUT' });
const DASH = '—';
/** A pack without its own section: nobody has checked its invoice rules. */
const GENERIC = { support: { level: 'unchecked' }, requires: ['company_address', 'company_vat_number', 'customer_address'],
  vatNumber: { label: 'VAT number' }, paymentMethods: ['bank_account', 'iban', 'bic'], statements: [], homeCurrency: 'all' };

function packInvoicing(code) {
  const own = (getJurisdictionPack(code) || {}).invoicing || {};
  return { ...GENERIC, ...own, vatNumber: { ...GENERIC.vatNumber, ...own.vatNumber } };
}

/**
 * How far the invoice rules of a country are covered: `checked`; `unchecked`
 * (usable, but the user is told to check them); or `blocked`, where an invoice
 * from freeBooks would not be valid (approved software, mandatory e-invoices).
 */
function countrySupport(rules) {
  const { level, note } = rules.support, more = note ? ' ' + t(note) : '';
  if (level === 'checked') return { level, label: t('Checked'), text: t('freeBooks checks that an invoice has what the law asks for before it is issued.') + more };
  if (level === 'blocked') return { level, label: t('Not possible'), text: t('Customer invoices can’t be made with freeBooks in this country.') + more };
  return { level: 'unchecked', label: t('Not checked'), text: t('freeBooks has not checked this country’s rules for invoices. Check yourself what an invoice must contain and how it may be sent.') + more };
}
function assertCountryAllows(rules) {
  const s = countrySupport(rules);
  if (s.level === 'blocked') throw Object.assign(new Error(s.text), { code: 'NOT_AVAILABLE' });
}

/**
 * The journal customer invoices are numbered in. Made when it is first needed,
 * so companies without invoices don't get an empty one.
 */
async function arJournal(db, companyId) {
  const [j] = await db.query(`SELECT journal_id, active FROM journals WHERE company_id = @companyId AND code = 'AR' LIMIT 1`, { companyId });
  if (j) {
    if (j.active === false) await db.exec(`UPDATE journals SET active = true WHERE company_id = @companyId AND journal_id = @id`, { companyId, id: j.journal_id });
    return j.journal_id;
  }
  const id = `${companyId}_ar`;
  await db.bulkInsert('journals', [{ journal_id: id, company_id: companyId, code: 'AR', name: 'Accounts Receivable', active: true }]);
  return id;
}

// ── The switch ───────────────────────────────────────────────────────────────
// The menu is built without waiting for the database, so the answer is kept;
// refreshSwitch runs before every page of a company.
const on = new Set();
async function refreshSwitch(companyId) {
  const [r] = await query(`SELECT value FROM settings WHERE company_id = @companyId AND key = 'invoicing_enabled'`, { companyId });
  if (r && r.value === 'true') on.add(companyId); else on.delete(companyId);
  return on.has(companyId);
}
const invoicingOn = (companyId) => on.has(companyId);

const latestCompany = async (db, companyId) => (await db.query(`SELECT * FROM companies WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId }))[0];
async function put(db, companyId, key, value) {
  await db.exec(`DELETE FROM settings WHERE company_id = @companyId AND key = @key`, { companyId, key });
  await db.bulkInsert('settings', [{ company_id: companyId, key, value: String(value), updated_at: new Date().toISOString() }]);
}

/** The VAT number that follows from the tax ID, where the country has such a rule. */
function vatNumberFrom(rule, taxId) {
  const d = String(taxId || '').replace(/\D/g, '');
  if (!rule || d.length < rule.digits) return '';
  return rule.prefix + d.slice(-rule.digits) + rule.suffix;
}

/**
 * On: what an invoice needs that a company set up earlier lacks. The pack's
 * accounts for customers' debts and for sales get their Default, unless the
 * company has chosen one or uses that account number for something else.
 */
async function setSwitch(companyId, value) {
  const want = value === true || value === 'true';
  await withTransaction(async (db) => {
    const co = await latestCompany(db, companyId);
    if (want) assertCountryAllows(packInvoicing(co.jurisdiction));
    await put(db, companyId, 'invoicing_enabled', want ? 'true' : 'false');
    if (!want) return;
    await arJournal(db, companyId);
    for (const a of (readPackJson(co.jurisdiction, 'coa.json') || []).filter((x) => ['AR', 'Sales'].includes(x.default_role))) {
      const held = await db.query(`SELECT 1 FROM accounts WHERE company_id = @companyId AND default_role = @role LIMIT 1`, { companyId, role: a.default_role });
      if (held.length) continue;
      const [own] = await db.query(`SELECT account_type, default_role, is_active FROM accounts WHERE company_id = @companyId AND account_code = @code`, { companyId, code: a.account_code });
      if (!own) {
        await db.bulkInsert('accounts', [{ company_id: companyId, account_code: a.account_code, account_name: a.account_name, account_type: a.account_type, account_subtype: a.account_subtype || null,
          cf_category: a.cf_category || null, is_active: true, default_role: a.default_role, effective_from: String(co.fy_start).slice(0, 10), effective_to: null, created_at: new Date().toISOString() }]);
      } else if (own.account_type === a.account_type && !own.default_role && own.is_active !== false) {
        await db.exec(`UPDATE accounts SET default_role = @role WHERE company_id = @companyId AND account_code = @code`, { companyId, role: a.default_role, code: a.account_code });
      }
    }
    const [vat] = await db.query(`SELECT value FROM settings WHERE company_id = @companyId AND key = 'invoice_vat_number'`, { companyId });
    const guess = co.vat_registered === true && !vat ? vatNumberFrom(packInvoicing(co.jurisdiction).vatNumber.fromTaxId, co.tax_id) : '';
    if (guess) await put(db, companyId, 'invoice_vat_number', guess);
  });
  await refreshSwitch(companyId);
}

// ── Settings → Invoicing ─────────────────────────────────────────────────────
const METHODS = {
  bankgiro: { label: () => t('Bankgiro'), check: 'checkBankgiro', show: 'fmtBankgiro' },
  plusgiro: { label: () => t('Plusgiro'), check: 'checkPlusgiro', show: 'fmtPlusgiro' },
  iban: { label: () => t('IBAN'), check: 'checkIban', show: 'fmtIban' },
  bic: { label: () => t('BIC'), check: 'checkBic' },
  bank_account: { label: () => t('Bank account number') },
  paynow: { label: () => t('PayNow (UEN)'), check: 'checkPaynow' },
};

async function nextNumber(companyId) {
  const [s] = await query(`SELECT last_number FROM invoice_sequences WHERE company_id = @companyId`, { companyId });
  const [u] = await query(`SELECT COUNT(*) AS n FROM invoices WHERE company_id = @companyId AND invoice_number IS NOT NULL`, { companyId });
  return { next: Number(s ? s.last_number : 0) + 1, used: Number(u.n) > 0 };
}

/** Everything an invoice takes from the company, checked and in one place. */
async function companyInvoiceDetails(companyId) {
  const co = await latestCompany({ query }, companyId);
  if (!co) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const s = Object.fromEntries((await query(`SELECT key, value FROM settings WHERE company_id = @companyId AND (key LIKE 'invoice_%' OR key LIKE 'contact_%')`, { companyId })).map((r) => [r.key, r.value]));
  const rules = packInvoicing(co.jurisdiction);
  const has = new Set(contactAttributesFor(co.jurisdiction).map((a) => a.key));
  const c = (k) => (has.has(k) ? s['contact_' + k] : '') || '';
  const office = rules.registeredOffice, digits = String(co.tax_id || '').replace(/\D/g, '').slice(-10);
  // Written as the country does, like a customer's.
  const place = (address) => formatAddress({ address, postal_code: c('postnr') || c('postal_code'), city: c('postort'), country: co.jurisdiction }, co.jurisdiction);
  const town = place('');
  return {
    name: co.company_name, taxId: co.tax_id || '', currency: co.currency, jurisdiction: co.jurisdiction, vatRegistered: co.vat_registered === true, rules,
    address: place(c('address')), addressComplete: !!(c('address') && (!has.has('postort') || town)),
    vatNumber: s.invoice_vat_number || '', terms: s.invoice_terms_days ? Number(s.invoice_terms_days) : 30,
    methods: Object.fromEntries(rules.paymentMethods.map((m) => [m, s['invoice_' + m] || ''])),
    statements: rules.statements.filter((x) => s['invoice_' + x.key] === 'true').map((x) => x.key),
    // The town of the board, which the law asks some kinds of company to print.
    registeredOffice: office ? s.invoice_registered_office || '' : '', needsOffice: !!office && digits.startsWith(office.taxIdStartsWith || ''),
    town, paymentQr: !!rules.paymentQr && s.invoice_payment_qr === 'true',
    interestText: s.invoice_interest_text || '', footer: s.invoice_footer || '',
  };
}

async function attrList(companyId) {
  const d = await companyInvoiceDetails(companyId), pay = require('./paydetails'), n = await nextNumber(companyId);
  const row = (key, type, editor, label, value, display, hint, readonly) => ({ key, label, type, value, display: display || DASH, hint: hint || '', editor: { type: editor }, readonly: !!readonly });
  const text = (key, label, value, hint) => row(key, 'String', 'text', label, value, value, hint);
  const address = d.address.replace(/\n/g, ', ');
  const support = countrySupport(d.rules);
  const rows = [row('country_rules', 'String', 'text', t('Invoice rules of your country'), support.label, support.label, support.text, true),
    row('address', 'String', 'text', t('Address'), address, d.addressComplete ? address : t('Missing: fill it in on the Company tab'), t('From the Company tab. Every invoice must have it.'), true)];
  if (d.vatRegistered) rows.push(text('vat_number', t(d.rules.vatNumber.label), d.vatNumber, t('Printed on every invoice.')));
  if (d.rules.registeredOffice) rows.push(text('registered_office', t('Registered office (town)'), d.registeredOffice, t(d.rules.registeredOffice.hint)));
  for (const x of d.rules.statements) {
    const v = d.statements.includes(x.key);
    rows.push(row(x.key, 'Boolean', 'checkbox', t(x.label), v, v ? t('Yes') : t('No'), t(x.hint || '')));
  }
  for (const m of d.rules.paymentMethods) {
    // In its usual groups, also while editing; stored without.
    const v = d.methods[m], show = METHODS[m].show;
    rows.push(text(m, METHODS[m].label(), v && show ? pay[show](v) : v, t('Where customers pay you. Printed on every invoice.')));
  }
  if (d.rules.paymentQr) rows.push(row('payment_qr', 'Boolean', 'checkbox', t('Payment QR code'), d.paymentQr, d.paymentQr ? t('Yes') : t('No'),
    t('Printed with the amount and reference, for the customer’s bank app. Try it first: open a draft invoice, press o and scan the code with your own bank app, without paying. Turn it off if the app can’t read it.')));
  rows.push(row('terms_days', 'Number', 'number', t('Payment terms (days)'), d.terms, String(d.terms), t('Filled in on new customers.')));
  rows.push(row('next_number', 'Number', 'number', t('Next invoice number'), n.next, String(n.next),
    n.used ? t('Counts by itself: the series has started and may not have gaps.') : t('Can be changed until the first invoice is issued. Continue your old series if you had one.'), n.used));
  rows.push(text('interest_text', t('Late payment text'), d.interestText, t('Printed on every invoice, for example the interest charged after the due date.')));
  rows.push(text('footer', t('Footer text'), d.footer, t('Printed at the bottom of every invoice, for example your phone number and email.')));
  return rows;
}

async function attrSave(companyId, key, value) {
  const d = await companyInvoiceDetails(companyId), v = String(value == null ? '' : value).trim();
  const save = (k, x) => withTransaction((db) => put(db, companyId, 'invoice_' + k, x));
  const whole = (min, max, message) => { const n = Number(v); if (!v || !Number.isInteger(n) || n < min || n > max) throw invalid(message()); return n; };
  if (key === 'vat_number') {
    const r = d.rules.vatNumber, x = v.toUpperCase().replace(/[\s-]/g, '');
    if (x && r.format && !new RegExp(r.format).test(x)) throw invalid(te('{label} has the wrong format ({hint})', { label: t(r.label), hint: t(r.formatHint || '') }));
    await save(key, x);
  } else if (d.rules.statements.some((x) => x.key === key)) {
    await save(key, value === true || value === 'true' ? 'true' : 'false');
  } else if (key === 'payment_qr' && d.rules.paymentQr) {
    await save(key, value === true || value === 'true' ? 'true' : 'false');
  } else if (key === 'registered_office' && d.rules.registeredOffice) {
    if (v.length > 100) throw invalid(new Error('At most 100 characters'));
    await save(key, v);
  } else if (d.rules.paymentMethods.includes(key)) {
    const check = METHODS[key].check, r = check ? require('./paydetails')[check](v) : { ok: true, value: v };
    if (!r.ok) throw invalid(r.error);
    await save(key, r.value || '');
  } else if (key === 'terms_days') {
    await save(key, whole(0, 365, () => new Error('Payment terms must be whole days from 0 to 365')));
  } else if (key === 'next_number') {
    const n = whole(1, 999999999, () => new Error('The invoice number must be a whole number from 1'));
    if ((await nextNumber(companyId)).used) throw Object.assign(new Error('Invoices have been issued: the number series can’t be changed'), { code: 'CONFLICT' });
    await exec(`INSERT INTO invoice_sequences (company_id, last_number) VALUES (@companyId, @n) ON CONFLICT DO UPDATE SET last_number = EXCLUDED.last_number`, { companyId, n: n - 1 });
  } else if (key === 'interest_text' || key === 'footer') {
    if (v.length > 500) throw invalid(new Error('At most 500 characters'));
    await save(key, v);
  } else throw invalid(te('Unknown invoice setting: {key}', { key }));
  return { saved: true, key };
}

/** PNG or JPEG only: an SVG can carry a script. */
async function logoSave(companyId, dataUrl) {
  if (!dataUrl) { await exec(`DELETE FROM company_logos WHERE company_id = @companyId`, { companyId }); return { saved: true, logo: null }; }
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(String(dataUrl));
  const head = m && Buffer.from(m[2].slice(0, 16), 'base64');
  if (!m || !(m[1] === 'png' ? head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) : head[0] === 0xff && head[1] === 0xd8)) throw invalid(new Error('The logo must be a PNG or JPEG picture'));
  if (dataUrl.length > 700000) throw invalid(new Error('The logo is too large (at most 500 KB)'));
  await exec(`INSERT INTO company_logos (company_id, data_url, updated_at) VALUES (@companyId, @dataUrl, now()) ON CONFLICT DO UPDATE SET data_url = EXCLUDED.data_url, updated_at = EXCLUDED.updated_at`, { companyId, dataUrl });
  return { saved: true };
}
async function logoGet(companyId) {
  const [r] = await query(`SELECT data_url FROM company_logos WHERE company_id = @companyId`, { companyId });
  return { logo: r ? r.data_url : null };
}

async function handleInvoicing(ctx, action) {
  const { companyId, body } = ctx;
  switch (action) {
    case 'invoicing.attr.list': return attrList(companyId);
    case 'invoicing.attr.save': return attrSave(companyId, body.key, body.value);
    case 'invoicing.logo.get': return logoGet(companyId);
    case 'invoicing.logo.save': return logoSave(companyId, body.logo);
    default: throw Object.assign(te('Unknown action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

module.exports = { handleInvoicing, refreshSwitch, invoicingOn, setSwitch, companyInvoiceDetails, packInvoicing, countrySupport, assertCountryAllows, arJournal, nextNumber, latestCompany };
