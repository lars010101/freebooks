#!/usr/bin/env node
'use strict';

// Pack linter (docs/jurisdiction-pack.md §6): validates every jurisdiction pack
// under db/jurisdictions/. Exit 1 on any failure, naming the file and key.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dueDates from '../api/src/due-dates.js';
const { dueDate, RULES } = dueDates;

const DIR = process.env.FREEBOOKS_PACKS_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'jurisdictions');
let failures = 0;
const fail = (pack, msg) => { failures++; console.error(`FAIL [${pack}] ${msg}`); };

for (const entry of fs.readdirSync(DIR, { withFileTypes: true })) {
  // _template is what a new country starts from, so it must be valid too (as XX).
  if (!entry.isDirectory() || (entry.name.startsWith('_') && entry.name !== '_template')) continue;
  const code = entry.name === '_template' ? 'XX' : entry.name;
  const dir = path.join(DIR, entry.name);
  const before = failures;

  // manifest
  const mPath = path.join(dir, 'jurisdiction.json');
  let manifest = null;
  if (!fs.existsSync(mPath)) fail(code, 'missing jurisdiction.json');
  else {
    try { manifest = JSON.parse(fs.readFileSync(mPath, 'utf8')); }
    catch (e) { fail(code, `jurisdiction.json does not parse: ${e.message}`); }
  }
  if (manifest) {
    if (manifest.schema !== 1) fail(code, `jurisdiction.json schema must be 1 (got ${manifest.schema})`);
    if (manifest.code !== code) fail(code, `manifest code '${manifest.code}' != directory '${code}'`);
    if (!Array.isArray(manifest.reportingStandards) || manifest.reportingStandards.length === 0)
      fail(code, 'reportingStandards must be a non-empty array');
    if (!/^[A-Z]{3}$/.test(manifest.currency || '')) fail(code, 'currency must be a 3-letter code');
    if (manifest.taxIdFormat) try { new RegExp(manifest.taxIdFormat); } catch (e) { fail(code, `taxIdFormat: ${e.message}`); }
    if (manifest.taxIdCheck && !(manifest.taxIdCheck.digits > 0)) fail(code, 'taxIdCheck needs a number of digits');
    if (manifest.numberLocale) try { new Intl.NumberFormat(manifest.numberLocale); } catch (e) { fail(code, `numberLocale '${manifest.numberLocale}' is not a locale`); }
    const keys = (manifest.taxAttributes || []).map((a) => a.key);
    if (new Set(keys).size !== keys.length) fail(code, 'duplicate taxAttributes keys');

    // closeChecklist (IA-spec step 4, §5.10): validated closed op vocabulary so a
    // typo'd op can't silently neuter a close-check item. Allowed ops:
    //   vat_return_done | contact_attrs_complete | tax_attr_set | manual
    // tax_attr_set requires a sibling `attr` naming a declared taxAttribute.
    const CLOSE_OPS = new Set(['vat_return_done', 'contact_attrs_complete', 'tax_attr_set', 'manual']);
    const taxAttrKeys = new Set((manifest.taxAttributes || []).map((a) => a.key));
    for (const item of (manifest.closeChecklist || [])) {
      if (!item.id) fail(code, `closeChecklist item missing id`);
      if (item.when && !['before_close', 'after_close'].includes(item.when)) fail(code, `closeChecklist item '${item.id}': unknown when '${item.when}'`);
      if (!CLOSE_OPS.has(item.op)) fail(code, `closeChecklist item '${item.id}': unknown op '${item.op}' (allowed: ${[...CLOSE_OPS].join(', ')})`);
      if (item.op === 'tax_attr_set') {
        if (!item.attr) fail(code, `closeChecklist item '${item.id}': tax_attr_set requires an 'attr'`);
        else if (!taxAttrKeys.has(item.attr)) fail(code, `closeChecklist item '${item.id}': attr '${item.attr}' is not a declared taxAttribute`);
      }
    }
  }

  // coa
  const coaPath = path.join(dir, 'coa.json');
  let coa = null;
  if (!fs.existsSync(coaPath)) fail(code, 'missing coa.json');
  else {
    try { coa = JSON.parse(fs.readFileSync(coaPath, 'utf8')); }
    catch (e) { fail(code, `coa.json does not parse: ${e.message}`); }
  }
  const codes = new Set((coa || []).map((a) => a.account_code));
  // default_role: the account a new company uses for this unless told otherwise.
  // One account per role, and every pack names its payables account.
  const ROLES = new Set(['AP', 'Expense', 'FX Gain/Loss', 'Cash', 'Write-off', 'Discount received', 'Bank charges', 'AR', 'Sales']);
  const roles = (coa || []).map((a) => a.default_role).filter(Boolean);
  for (const x of roles) if (!ROLES.has(x)) fail(code, `coa.json: unknown default_role '${x}'`);
  if (new Set(roles).size !== roles.length) fail(code, 'coa.json: a default_role is set on more than one account');
  if (coa && !roles.includes('AP')) fail(code, "coa.json: no account has default_role 'AP' (accounts payable)");
  const subtypes = new Set((coa || []).map((a) => a.account_subtype).filter(Boolean));

  // imported_vat: what a VAT account in an imported voucher stands for (api/src/vat-imported.js).
  if (manifest && manifest.imported_vat) {
    const iv = manifest.imported_vat, codes = new Map(JSON.parse(fs.readFileSync(path.join(dir, 'vat_codes.json'), 'utf8')).map((c) => [c.vat_code, c]));
    for (const [account, c] of Object.entries(iv.codes || {})) {
      if (!codes.has(c.code)) fail(code, `imported_vat.codes.${account}: no VAT code ${c.code}`);
      if (!['sales', 'purchases'].includes(c.side)) fail(code, `imported_vat.codes.${account}: side must be sales or purchases`);
    }
    if (iv.range && (iv.range.length !== 2 || iv.range[0] > iv.range[1])) fail(code, 'imported_vat.range must be [from, to]');
  }

  // closing (P2-1): when present, validate structure + account existence.
  // Must run after `coa` and `codes` are loaded. The `manifest` guard mirrors
  // the closeChecklist block above (both live inside `if (manifest)`).
  if (manifest && manifest.closing) {
    const c = manifest.closing;
    if (typeof c.required !== 'boolean') fail(code, 'closing.required must be boolean');
    if (c.required === true) {
      if (!c.retainedEarningsAccount) fail(code, 'closing.retainedEarningsAccount required when closing.required is true');
      if (!c.closingAccount) fail(code, 'closing.closingAccount required when closing.required is true');
      // Check accounts exist in COA
      if (c.closingAccount && !codes.has(c.closingAccount)) fail(code, `closing.closingAccount '${c.closingAccount}' not found in COA`);
      if (c.retainedEarningsAccount && !codes.has(c.retainedEarningsAccount)) fail(code, `closing.retainedEarningsAccount '${c.retainedEarningsAccount}' not found in COA`);
      const typeOf = (acct) => ((coa || []).find((a) => a.account_code === acct) || {}).account_type;
      if (c.resultTransfer && typeOf(c.resultTransfer.toAccount) !== 'Equity') fail(code, 'closing.resultTransfer.toAccount must be an Equity account in the COA');
      if (c.vatSettlement) {
        const v = c.vatSettlement;
        if (typeOf(v.receivableAccount) !== 'Asset') fail(code, 'closing.vatSettlement.receivableAccount must be an Asset account in the COA');
        if (typeOf(v.payableAccount) !== 'Liability') fail(code, 'closing.vatSettlement.payableAccount must be a Liability account in the COA');
        if (!Array.isArray(v.range) || v.range.length !== 2 || v.range[0] > v.range[1]) fail(code, 'closing.vatSettlement.range must be [from, to]');
        else if ([v.receivableAccount, v.payableAccount].some((a) => a >= v.range[0] && a <= v.range[1])) fail(code, 'closing.vatSettlement: its accounts must be outside range');
      }
      if (c.incomeTax) {
        if (typeOf(c.incomeTax.expenseAccount) !== 'Expense') fail(code, 'closing.incomeTax.expenseAccount must be an Expense account in the COA');
        if (typeOf(c.incomeTax.liabilityAccount) !== 'Liability') fail(code, 'closing.incomeTax.liabilityAccount must be a Liability account in the COA');
        if (!(c.incomeTax.rates || []).length || c.incomeTax.rates.some((r) => !/^\d{4}-\d{2}-\d{2}$/.test(r.from) || !(r.bands || [r]).every((b) => b.percent >= 0 && b.percent < 100) || (r.bands && !r.bands.every((b, i) => (i === r.bands.length - 1 ? b.upTo === undefined : b.upTo > (i ? r.bands[i - 1].upTo : 0)))))) fail(code, 'closing.incomeTax.rates: each needs a from date and a percent, or bands with rising upTo and a last one without');
      }
      // Check account types
      if (coa) {
        const closeAcct = coa.find(a => a.account_code === c.closingAccount);
        if (closeAcct && closeAcct.account_type !== 'Closing') fail(code, `closing.closingAccount '${c.closingAccount}' must have account_type 'Closing' (got '${closeAcct.account_type}')`);
        const reAcct = coa.find(a => a.account_code === c.retainedEarningsAccount);
        if (reAcct && reAcct.account_type !== 'Equity') fail(code, `closing.retainedEarningsAccount '${c.retainedEarningsAccount}' must have account_type 'Equity' (got '${reAcct.account_type}')`);
      }
    }
  }

  // statements.json (docs/jurisdiction-pack.md §4b): the country's own Profit & Loss and Balance Sheet.
  const stPath = path.join(dir, 'statements.json');
  if (fs.existsSync(stPath)) {
    let st = null;
    try { st = JSON.parse(fs.readFileSync(stPath, 'utf8')); } catch (e) { fail(code, `statements.json does not parse: ${e.message}`); }
    for (const type of st ? ['pl', 'bs'] : []) {
      const lines = st[type]; if (!lines) continue;
      const at = `statements.json ${type}`, ids = new Set(), groups = lines.filter((l) => l.ranges || l.rest), spans = [];
      for (const l of lines) {
        const name = l.heading || l.label;
        if (!name || !name.en) fail(code, `${at}: every line needs an English name (${l.id || JSON.stringify(l)})`);
        if (l.heading) continue;
        if (!l.id || ids.has(l.id)) fail(code, `${at}: id missing or used twice (${l.id})`);
        ids.add(l.id);
        if ([l.ranges, l.rest, l.sum].filter(Boolean).length !== 1) fail(code, `${at} '${l.id}': exactly one of ranges, rest and sum`);
        if (type === 'bs' && (l.ranges || l.rest || l.sum === 'above') && !['asset', 'credit'].includes(l.side)) fail(code, `${at} '${l.id}': side must be asset or credit`);
        if (Array.isArray(l.sum)) for (const x of l.sum) if (!groups.some((g) => g.id === x)) fail(code, `${at} '${l.id}': sums '${x}', which has no accounts of its own`);
        for (const r of l.ranges || []) {
          const [a, b] = /^\d{4}-\d{4}$/.test(r) ? r.split('-').map(Number) : [1, 0];
          if (a > b) fail(code, `${at} '${l.id}': range '${r}'`);
          for (const s of spans) if (a <= s.b && b >= s.a) fail(code, `${at}: '${r}' of ${l.id} overlaps ${s.id}`);
          spans.push({ a, b, id: l.id });
        }
      }
      // Nothing may fall outside the totals.
      for (const side of type === 'bs' ? ['asset', 'credit'] : [undefined]) {
        const mine = lines.filter((l) => l.side === side && !l.heading), last = mine[mine.length - 1] || {};
        if (mine.filter((l) => l.rest).length !== 1) fail(code, `${at}: one 'rest' line${side ? ' on the ' + side + ' side' : ''}, for accounts without a place`);
        if (!last.final || last.sum !== 'above') fail(code, `${at}: the last line${side ? ' on the ' + side + ' side' : ''} must be final, with sum 'above'`);
      }
      if (type === 'bs' && lines.filter((l) => l.unclosedResult).length !== 1) fail(code, `${at}: one line has unclosedResult`);
      for (const a of (coa || []).filter((x) => (type === 'pl' ? ['Revenue', 'Expense'] : ['Asset', 'Liability', 'Equity']).includes(x.account_type)))
        if (!spans.some((s) => Number(a.account_code) >= s.a && Number(a.account_code) <= s.b)) fail(code, `${at}: account ${a.account_code} of coa.json has no line`);
    }
  }

  // account-defaults.json (§4c): subtype and cash flow category by account number. The first range decides.
  const adPath = path.join(dir, 'account-defaults.json');
  if (fs.existsSync(adPath)) {
    let ad = null;
    try { ad = JSON.parse(fs.readFileSync(adPath, 'utf8')); } catch (e) { fail(code, `account-defaults.json does not parse: ${e.message}`); }
    const has = (x, n) => (x.ranges || []).some((r) => Number(n) >= Number(r.slice(0, 4)) && Number(n) <= Number(r.slice(5)));
    for (const x of ad ? [...(ad.cashFlow || []), ...(ad.subtype || [])] : []) for (const r of x.ranges || ['none'])
      if (!/^\d{4}-\d{4}$/.test(r) || Number(r.slice(0, 4)) > Number(r.slice(5))) fail(code, `account-defaults.json: range '${r}'`);
    for (const x of (ad && ad.cashFlow) || []) if (!['Cash', 'Op-WC', 'Operating', 'Tax', 'Investing', 'Financing', 'NonCash', 'Excluded'].includes(x.category)) fail(code, `account-defaults.json: unknown category '${x.category}'`);
    for (const x of (ad && ad.subtype) || []) if (!subtypes.has(x.subtype)) fail(code, `account-defaults.json: subtype '${x.subtype}' is not in coa.json`);
    // The chart itself must say the same.
    for (const a of ad ? (coa || []).filter((x) => ['Asset', 'Liability', 'Equity'].includes(x.account_type)) : []) {
      const x = (ad.cashFlow || []).find((c) => has(c, a.account_code));
      if (!x || x.category !== a.cf_category) fail(code, `account-defaults.json: ${a.account_code} is ${x ? x.category : 'without a category'}, but ${a.cf_category} in coa.json`);
    }
  }

  // invoicing (#1): what an invoice from this country carries (docs/jurisdiction-pack.md).
  if (manifest && manifest.invoicing) {
    const inv = manifest.invoicing, v = inv.vatNumber || {};
    const sup = inv.support || {}, REQ = ['company_address', 'company_tax_id', 'company_vat_number', 'company_registered_office', 'customer_address', 'customer_tax_id'];
    if (!['checked', 'unchecked', 'blocked'].includes(sup.level)) fail(code, 'invoicing.support.level must be checked, unchecked or blocked');
    if (sup.level === 'blocked' && !sup.note) fail(code, 'invoicing.support.note must say why invoices are not possible');
    for (const x of inv.requires || []) if (!REQ.includes(x)) fail(code, `invoicing.requires: unknown '${x}'`);
    if (sup.level === 'checked' && !(inv.requires || []).length) fail(code, 'invoicing.requires: needed when the rules are checked');
    if (inv.paymentReference && inv.paymentReference !== 'ocr') fail(code, "invoicing.paymentReference: only 'ocr'");
    if (inv.defaultVatCode && !JSON.parse(fs.readFileSync(path.join(dir, 'vat_codes.json'), 'utf8')).some((c) => c.vat_code === inv.defaultVatCode && !c.is_reverse_charge)) fail(code, `invoicing.defaultVatCode: '${inv.defaultVatCode}' is not a sales code in vat_codes.json`);
    for (const m of inv.paymentMethods || []) if (!['bankgiro', 'plusgiro', 'iban', 'bic', 'bank_account', 'paynow'].includes(m)) fail(code, `invoicing.paymentMethods: unknown '${m}'`);
    if (!(inv.paymentMethods || []).length) fail(code, 'invoicing.paymentMethods: at least one way to be paid');
    if (v.format) { try { new RegExp(v.format); } catch (e) { fail(code, `invoicing.vatNumber.format: ${e.message}`); } if (!v.formatHint) fail(code, 'invoicing.vatNumber.formatHint required with format'); }
    if (v.fromTaxId && !(v.fromTaxId.digits > 0 && typeof v.fromTaxId.prefix === 'string' && typeof v.fromTaxId.suffix === 'string')) fail(code, 'invoicing.vatNumber.fromTaxId needs digits, prefix and suffix');
    for (const x of inv.statements || []) if (!/^[a-z_]+$/.test(x.key || '') || !x.label || !x.text || !x.text.en) fail(code, 'invoicing.statements: each needs a key, a label and a text with en');
    if (inv.badDebt) {
      const b = inv.badDebt, chart = JSON.parse(fs.readFileSync(path.join(dir, 'coa.json'), 'utf8')), type = (c) => (chart.find((a) => a.account_code === c) || {}).account_type;
      if (type(b.account) !== 'Expense' || type(b.recoveredAccount) !== 'Revenue') fail(code, 'invoicing.badDebt: account must be an expense and recoveredAccount an income account in coa.json');
      if (b.vat && !(b.source && b.conditions && b.conditions.en)) fail(code, 'invoicing.badDebt: vat needs a source and conditions with en');
    }
    if (inv.homeCurrency && !['vat', 'all'].includes(inv.homeCurrency)) fail(code, "invoicing.homeCurrency must be 'vat' or 'all'");
    if (inv.paymentQr && !['usingqr', 'paynow'].includes(inv.paymentQr)) fail(code, `invoicing.paymentQr: unknown '${inv.paymentQr}'`);
    if (inv.language && inv.language !== 'en' && !fs.existsSync(path.join(dir, '..', '..', '..', 'locales', inv.language + '.json'))) fail(code, `invoicing.language: no locales/${inv.language}.json`);
    if ((inv.requires || []).includes('company_registered_office') !== !!inv.registeredOffice) fail(code, 'invoicing.registeredOffice and requires company_registered_office go together');
    if (inv.registeredOffice && !inv.registeredOffice.hint) fail(code, 'invoicing.registeredOffice.hint must say why it is asked for');
    for (const k of ['title', 'notVatRegisteredText']) if (inv[k] && !inv[k].en) fail(code, `invoicing.${k} needs en`);
    // Why no VAT is charged must be on the invoice, in the country's language and in English.
    for (const v of JSON.parse(fs.readFileSync(path.join(dir, 'vat_codes.json'), 'utf8'))) {
      if (v.is_reverse_charge || v.rate) continue;
      const x = v.invoice_text || {};
      if (!x.en || (inv.language && !x[inv.language])) fail(code, `vat_codes.json: ${v.vat_code} charges no VAT, so invoice_text must say why (en${inv.language ? ', ' + inv.language : ''})`);
    }
    for (const r of ['AR', 'Sales']) if (coa && !roles.includes(r)) fail(code, `coa.json: no account has default_role '${r}' (needed for invoices)`);
  }

  // fxRevaluation (P2-2): when present, validate structure + account existence.
  // monetaryTypes must be a non-empty array; gainLossAccount must exist in COA
  // and have account_type 'Expense' (it's a P&L account).
  if (manifest && manifest.fxRevaluation) {
    const fx = manifest.fxRevaluation;
    if (!Array.isArray(fx.monetaryTypes) || fx.monetaryTypes.length === 0)
      fail(code, 'fxRevaluation.monetaryTypes must be a non-empty array');
    if (!fx.gainLossAccount)
      fail(code, 'fxRevaluation.gainLossAccount required');
    if (fx.gainLossAccount && !codes.has(fx.gainLossAccount))
      fail(code, `fxRevaluation.gainLossAccount '${fx.gainLossAccount}' not found in COA`);
    if (fx.gainLossAccount && coa) {
      const fxAcct = coa.find(a => a.account_code === fx.gainLossAccount);
      if (fxAcct && fxAcct.account_type !== 'Expense')
        fail(code, `fxRevaluation.gainLossAccount '${fx.gainLossAccount}' must have account_type 'Expense' (got '${fxAcct.account_type}')`);
    }
  }

  // descriptors
  const filingsDir = path.join(dir, 'filings');
  if (fs.existsSync(filingsDir)) {
    for (const f of fs.readdirSync(filingsDir).filter((x) => x.endsWith('.json'))) {
      let desc = null;
      try { desc = JSON.parse(fs.readFileSync(path.join(filingsDir, f), 'utf8')); }
      catch (e) { fail(code, `filings/${f} does not parse: ${e.message}`); continue; }
      if (desc.schema !== 1) fail(code, `filings/${f}: schema must be 1`);
      // due block (IA-spec step 4, §5.10): rule must be one of the closed set
      // the engine knows how to compute. nth_day_after_period_end requires a
      // numeric `day`; fy_end_plus_months requires a numeric `months`.
      const DUE_RULES = new Set(RULES);
      if (desc.due) {
        if (!DUE_RULES.has(desc.due.rule)) fail(code, `filings/${f}: unknown due.rule '${desc.due.rule}' (allowed: ${[...DUE_RULES].join(', ')})`);
        if (desc.due.rule === 'fy_end_plus_months' && !(Number.isFinite(desc.due.months) && desc.due.months > 0))
          fail(code, `filings/${f}: due.rule fy_end_plus_months requires a positive numeric 'months'`);
        if (desc.due.rule === 'date_in_later_year' && !(desc.due.yearsAfter > 0 && desc.due.month && desc.due.day))
          fail(code, `filings/${f}: due.rule date_in_later_year requires yearsAfter, month and day`);
        if (desc.due.rule === 'nth_day_after_period_end' && !(Number.isFinite(desc.due.day) && desc.due.day > 0))
          fail(code, `filings/${f}: due.rule nth_day_after_period_end requires a positive numeric 'day'`);
        // Every month a period can end in must give a real date.
        for (let m = 1; m <= 12; m++) {
          const end = new Date(Date.UTC(2026, m, 0)).toISOString().slice(0, 10);
          for (const facts of [{ frequency: 'annual' }, { frequency: 'annual', euTrade: true }, { frequency: 'quarterly' }, { frequency: 'monthly' }, { frequency: 'monthly', turnover: 1e12 }]) {
            const due = dueDate(desc.due, end, facts);
            if (!due || Number.isNaN(Date.parse(due)) || new Date(due).toISOString().slice(0, 10) !== due || due <= end) fail(code, `filings/${f}: no valid due date for a period ending ${end} (${JSON.stringify(facts)}: ${due})`);
          }
        }
      }
      // period_kind is optional but, when present, must be a known kind so the
      // filing.list engine can route interval generation correctly.
      const PERIOD_KINDS = new Set(['fiscal_year', 'vat_period', 'sales_list']);
      if (desc.period_kind && !PERIOD_KINDS.has(desc.period_kind))
        fail(code, `filings/${f}: unknown period_kind '${desc.period_kind}' (allowed: ${[...PERIOD_KINDS].join(', ')})`);
      // A return filed as a file with one amount per box (vat: 1 adds to what
      // is to be paid, -1 is deducted). Every box the VAT codes use needs one.
      if (desc.file) {
        const boxes = desc.file.fields.map((x) => x.box), tags = desc.file.fields.map((x) => x.tag).concat(desc.file.payable.tag);
        if (new Set(boxes).size !== boxes.length || new Set(tags).size !== tags.length) fail(code, `filings/${f}: a box or tag appears twice`);
        for (const x of desc.file.fields) if (!/^[A-Za-z0-9]+$/.test(x.tag) || (x.vat !== undefined && ![1, -1].includes(x.vat)) || !x.label || !x.label.en) fail(code, `filings/${f}: field for box ${x.box} is not valid`);
        const vatCodes = JSON.parse(fs.readFileSync(path.join(dir, 'vat_codes.json'), 'utf8'));
        for (const v of vatCodes) for (const box of String(v.report_box || '').split(/[,/+]/).filter(Boolean)) if (!boxes.includes(box)) fail(code, `filings/${f}: no field for box ${box} (VAT code ${v.vat_code})`);
      }
      // The EU sales list: kinds of sales by the box their VAT codes fill.
      if ((desc.period_kind === 'sales_list') !== !!desc.list) fail(code, `filings/${f}: period_kind sales_list and list go together`);
      if (desc.list) {
        const used = JSON.parse(fs.readFileSync(path.join(dir, 'vat_codes.json'), 'utf8')).map((v) => String(v.report_box || '').split('/')[0].split(',')[0]), { boxes = {}, countries } = desc.list;
        for (const [k, box] of Object.entries(boxes)) if (!['goods', 'triangular', 'services'].includes(k) || !/^\w+$/.test(box)) fail(code, `filings/${f}: list.boxes.${k} is not valid`);
        if (!Object.values(boxes).some((b) => used.includes(b))) fail(code, `filings/${f}: no VAT code fills any of list.boxes`);
        if (!Array.isArray(countries) || !countries.every((c) => /^[A-Z]{2}$/.test(c)) || countries.includes(code)) fail(code, `filings/${f}: list.countries must be the other countries, two letters each`);
        if (!desc.emitter || !desc.due) fail(code, `filings/${f}: a sales list needs an emitter and a due date`);
      }
      if (desc.emitter) {
        const ePath = path.join(dir, 'emitters', desc.emitter + '.js');
        if (!fs.existsSync(ePath)) fail(code, `filings/${f}: emitter '${desc.emitter}' not found in the pack's emitters folder`);
      }

      const checkRefs = (obj, where) => {
        if (obj.accounts) for (const a of obj.accounts) {
          if (!codes.has(a)) fail(code, `filings/${f} ${where}: unknown account '${a}'`);
        }
        if (obj.subtypes) for (const s of obj.subtypes) {
          if (!subtypes.has(s)) fail(code, `filings/${f} ${where}: unknown subtype '${s}'`);
        }
      };

      if (desc.fields) for (const [field, def] of Object.entries(desc.fields)) checkRefs(def, `field ${field}`);
      // Account ranges (ink2): well-formed; no account on two rows, except the
      // plus/minus rows and the ones a choice decides; every account in the
      // pack's own chart has a row, and every field a place in the file.
      if (desc.order) {
        const span = (r) => r.split('-').map(Number), hit = (rs, n) => (rs || []).some((r) => { const [a, b] = span(r); return n >= a && n <= b; });
        const defs = Object.entries(desc.fields), rows = defs.filter(([, d]) => d.kind && d.input === undefined);
        for (const [c, d] of defs) {
          for (const r of [...(d.ranges || []), ...(d.netRanges || []), ...((d.choice && d.choice.ranges) || [])]) if (!/^\d{4}-\d{4}$/.test(r) || span(r)[0] > span(r)[1]) fail(code, `filings/${f} field ${c}: bad range '${r}'`);
          if (!(desc.order[d.blankett] || []).includes(c)) fail(code, `filings/${f}: field ${c} is not in order.${d.blankett}`);
        }
        for (let n = 1000; n < 8990; n++) {
          const plain = rows.filter(([, d]) => hit(d.ranges, n)), net = rows.filter(([, d]) => hit(d.netRanges, n)), pick = rows.filter(([, d]) => d.choice && hit(d.choice.ranges, n));
          if (plain.length > 1 || (plain.length && (net.length || pick.length)) || (net.length && (net.length !== 2 || net[0][1].kind === net[1][1].kind)) || pick.length === 1) fail(code, `filings/${f}: account ${n} is on rows ${[...plain, ...net, ...pick].map(([c]) => c)}`);
          if (!plain.length && !net.length && !pick.length && codes.has(String(n))) fail(code, `filings/${f}: account ${n} has no row`);
        }
      }
      if (desc.variants) {
        const vks = Object.keys(desc.variants);
        if (!vks.length) fail(code, `filings/${f}: variants must be non-empty`);
        for (const [vk, v] of Object.entries(desc.variants)) {
          if (!Array.isArray(v.statements) || !v.statements.length)
            fail(code, `filings/${f} variant ${vk}: needs >= 1 statement`);
          for (const st of v.statements || []) {
            const ids = new Set(st.lines.map((l) => l.id));
            for (const l of st.lines) {
              checkRefs(l, `statement ${st.id} line ${l.id}`);
              if (l.sum) for (const ref of l.sum) {
                if (!ids.has(ref)) fail(code, `filings/${f} ${st.id}.${l.id}: sum references unknown line '${ref}'`);
              }
            }
          }
        }
      }
    }
  }
  if (failures === before) console.log(`OK   ${code}${entry.name === '_template' ? ' (_template)' : ''}`);
}

if (failures) { console.error(`\n${failures} pack validation failure(s).`); process.exit(1); }
console.log('\nAll jurisdiction packs valid.');
