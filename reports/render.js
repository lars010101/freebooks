'use strict';
/**
 * freeBooks — Shared Report Render Module
 *
 * Exports renderReport() and renderComparative() for use by both:
 *   - generate.js (CLI)
 *   - api/src/reports.js (Express HTTP)
 *
 * The `query` parameter is an async function: (sql, posParams[]) => rows[]
 */

// ── Asset versioning ─────────────────────────────────────────────────────────
// Mirrors api/src/pages/common.js's assetV(): ?v= tracks the file's own mtime,
// so the buster changes exactly when the file does, letting the browser's
// normal HTTP cache (maxAge:0+etag on /public, see api/src/index.js) actually
// work between loads instead of a Date.now() buster forcing a full re-fetch
// and re-parse of common.css/fb-core.js/fb-list.js on every single iframe
// report load (root cause of Journal's "Transactions/Line items/GL render
// slowly" report — confirmed live, see ia-restructure-3-spec.md §6 changelog).
// Duplicated rather than imported: this module is also used standalone by
// generate.js (CLI), so it can't depend on api/src/pages/common.js.
const _fs = require('fs');
// Language packs (#333): the person's language, from the request.
const { t: T, tn: Tn, current: _lang } = require('../api/src/i18n');
// Everything from the books or the address goes into a page through E(), and
// into a <script> block through J() (api/src/html.js).
const { E, J } = require('../api/src/html');
// Labels computed in SQL (db/macros.sql), translated, as HTML: section and
// total names (a section can be the chart's own subtype). Account names come
// from the chart untranslated: E().
function L(s) { return E(_label(s)); }
function _label(s) {
  if (s == null) return '';
  const str = String(s);
  let m;
  if ((m = /^Total (.+)$/.exec(str))) return T('Total {name}', { name: T(m[1]) });
  if ((m = /^TOTAL ([A-Z]+)$/.exec(str))) return T('Total {name}', { name: T(m[1].charAt(0) + m[1].slice(1).toLowerCase()) }).toUpperCase();
  return T(str);
}
// Integrity details (db/macros.sql integrity / integrity_extended): parts
// joined by ' | ', each a fixed sentence or "label: value".
const DETAIL = [
  [/^All batches balance$/, () => T('All batches balance')],
  [/^No orphan accounts$/, () => T('No orphan accounts')],
  [/^No zero lines$/, () => T('No zero lines')],
  [/^Every account code is unique$/, () => T('Every account code is unique')],
  [/^Every voucher number is used once$/, () => T('Every voucher number is used once')],
  [/^Used by more than one voucher: (.*)$/, (m) => T('Used by more than one voucher: {list}', { list: m[1] })],
  [/^All BS accounts have CF category$/, () => T('All balance-sheet accounts have a cash flow category')],
  [/^Every voucher numbered, no number reused, no gaps$/, () => T('Every voucher numbered, no number reused, no gaps')],
  [/^No payables$/, () => T('No payables')],
  [/^Assets: (\S+)$/, (m) => T('Assets: {amount}', { amount: m[1] })],
  [/^Liab\+Equity: (\S+) \(incl\. result not closed: (\S+)\)$/, (m) => T('Liabilities + equity: {amount} (incl. result not closed: {result})', { amount: m[1], result: m[2] })],
  [/^Liab\+Equity: (\S+)$/, (m) => T('Liabilities + equity: {amount}', { amount: m[1] })],
  [/^Unbalanced batches: (.*)$/, (m) => T('Unbalanced vouchers: {list}', { list: m[1] })],
  [/^(\d+) orphan code\(s\): (.*)$/, (m) => Tn('{n} unknown account code: {list}|{n} unknown account codes: {list}', +m[1], { list: m[2] })],
  [/^(\d+) zero-line\(s\) found$/, (m) => Tn('{n} zero line found|{n} zero lines found', +m[1])],
  [/^Defined more than once: (.*)$/, (m) => T('Defined more than once: {list}', { list: m[1] })],
  [/^Debits: (\S+)$/, (m) => T('Debits: {amount}', { amount: m[1] })],
  [/^Credits: (\S+)$/, (m) => T('Credits: {amount}', { amount: m[1] })],
  [/^Diff: (\S+)$/, (m) => T('Diff: {amount}', { amount: m[1] })],
  [/^(\d+) account\(s\) with entries in the period have no CF category \(shown as Unclassified in the cash flow\): (.*)$/, (m) => Tn('{n} account with entries in the period has no cash flow category (shown as Unclassified in the cash flow): {list}|{n} accounts with entries in the period have no cash flow category (shown as Unclassified in the cash flow): {list}', +m[1], { list: m[2] })],
  [/^(\d+) account\(s\) missing CF category: (.*)$/, (m) => Tn('{n} account has no cash flow category: {list}|{n} accounts have no cash flow category: {list}', +m[1], { list: m[2] })],
  [/^P&L net: (\S+)$/, (m) => T('P&L net: {amount}', { amount: m[1] })],
  [/^Closing entry: (\S+)$/, (m) => T('Closing entry: {amount}', { amount: m[1] })],
  [/^Net change: (\S+)$/, (m) => T('Net change: {amount}', { amount: m[1] })],
  [/^Cash end − start: (\S+)$/, (m) => T('Cash end − start: {amount}', { amount: m[1] })],
  [/^Excluded accounts that moved: (.*)$/, (m) => T('Excluded accounts that moved: {list}', { list: m[1] })],
  [/^(\d+) voucher\(s\) without a number$/, (m) => Tn('{n} voucher without a number|{n} vouchers without a number', +m[1])],
  [/^(\d+) number\(s\) used twice: (.*)$/, (m) => Tn('{n} number used twice: {list}|{n} numbers used twice: {list}', +m[1], { list: m[2] })],
  [/^(\d+) gap\(s\): (.*)$/, (m) => Tn('{n} gap: {list}|{n} gaps: {list}', +m[1], { list: m[2] })],
  [/^GL: (\S+)$/, (m) => T('GL: {amount}', { amount: m[1] })],
  [/^Subledger: (\S+)$/, (m) => T('Subledger: {amount}', { amount: m[1] })],
  [/^Booked without an invoice: (\S+)$/, (m) => T('Booked without an invoice: {amount}', { amount: m[1] })],
];
const UNPOSTED = ' — unallocated, closing entry not yet posted';
function D(detail) { return E(_detail(detail)); }
function _detail(detail) {
  if (detail == null) return '';
  let d = String(detail), tail = '';
  if (d.endsWith(UNPOSTED)) { d = d.slice(0, -UNPOSTED.length); tail = ' — ' + T('unallocated, closing entry not yet posted'); }
  return d.split(' | ').map((part) => {
    for (const [re, fn] of DETAIL) { const m = re.exec(part); if (m) return fn(m); }
    return part;
  }).join(' | ') + tail;
}
// The fixed labels the SQL produces, listed so the coverage check finds them.
// eslint-disable-next-line no-unused-vars
function _sqlLabels() {
  return [T('NET PROFIT'), T('NET LOSS'), T('NET PROFIT / (LOSS)'), T('Net'), T('Unallocated net income / (loss)'), T('Net Income'),
    T('Operating'), T('Investing'), T('Financing'), T('Net Change'), T('Net Change in Cash'), T('Cash'),
    T('Cash at Beginning of Period'), T('Cash at End of Period'), T('Opening Balance'), T('Closing Balance'),
    T('BS Balance'), T('Journal Balance'), T('Orphan Accounts'), T('Zero Lines'), T('Voucher Lines'), T('Duplicate Account Codes'), T('Voucher Numbers'),
    T('P&L vs Closing Entry'), T('Trial Balance'), T('Uncategorised CF Accounts'), T('Cash Flow'), T('Voucher Numbering'), T('AP Subledger vs GL'), T('AR Subledger vs GL')];
}
const _path = require('path');
function _assetV(file) {
  try { return _fs.statSync(_path.join(__dirname, '..', 'api', 'public', file)).mtimeMs; }
  catch (e) { return Date.now(); }
}

// ── Number formatting ─────────────────────────────────────────────────────────
// Jurisdiction-aware, mirroring api/public/fb-core.js's FB.util.fmtAmt exactly
// (found 2026-09-15: this file's own fmt() was the fixed-en-US, parentheses-
// for-negative convention fmtAmt's own 2026-09-06 comment names as the thing
// it was deliberately changed AWAY from — parentheses reads as a distinctly
// Anglo-American accounting convention in several locales this app serves.
// fmt() itself was just never brought in line with that decision). A plain
// minus sign (sv-SE's is Unicode U+2212, not the ASCII hyphen en-SG uses —
// by design, from toLocaleString itself) replaces the old Math.abs+wrap-in-
// parens logic entirely; toLocaleString already produces the correct sign,
// thousands-separator, and decimal-separator together for a given locale.
// _fmt/_fmtDC take an explicit locale — callers get a jurisdiction-bound
// fmt/fmtDC shadowing these names, declared once near the top of whichever
// build*() function has the company's jurisdiction on hand (see
// localeFor()), so every existing bare fmt(x)/fmtDC(x) call site keeps
// working unchanged while resolving to the right locale.
const { numberLocaleFor: localeFor } = require('../api/src/jurisdiction-packs');
function _fmt(n, locale) {
  if (n === null || n === undefined) return '';
  const num = parseFloat(n);
  if (isNaN(num)) return '';
  return num.toLocaleString(locale || 'en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Debit/Credit cells specifically (Trial Balance, General Ledger): a zero
// value renders blank, not "0.00" — unlike fmt(), used everywhere else
// (PL/BS/CF/Net/Balance columns included) where a genuine zero is still
// shown as a number.
function _fmtDC(n, locale) {
  const num = parseFloat(n);
  if (isNaN(num) || num === 0) return '';
  return _fmt(n, locale);
}
// Module-level fallback for any caller that hasn't fetched a jurisdiction
// (currently none — every build*() below declares its own locale-bound
// shadow — kept only so a future caller fails safe to en-SG, not a crash).
function fmt(n) { return _fmt(n, 'en-SG'); }
// Hover text on an account link: "4010 Revenue — Services" (docs/UI.md — Hover hints).
function acctTitle(code, name) {
  return E(String(code || '') + (name ? ' ' + name : ''));
}
function fmtDC(n) { return _fmtDC(n, 'en-SG'); }

// ── HTML page wrapper ─────────────────────────────────────────────────────────
// Dates go out as <time datetime>; fb-core rewrites the text in the viewer's
// date style (docs/UI.md — Dates). Without script they read as ISO.
function dt(d) {
  if (!d) return '';
  const s = (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `<time datetime="${s}">${s}</time>` : E(d);
}
function dtRange(a, b) { return `${dt(a)} – ${dt(b)}`; }

function htmlPage(title, company, period, tableHtml, opts = {}) {
  return `<!DOCTYPE html>
<html lang="${_lang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📒</text></svg>">
<style>
  html { caret-color: transparent; } /* no text caret in a read-only report (common.css) */
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* White "paper" card on a gray page — the QBO/Xero convention for
     rendered financial statements (owner, 2026-09-17: "go towards the
     industry standard, benchmark QBO/Xero"), not the flat-gray-everywhere
     treatment tried first. Print/PDF export (window.open of this exact
     URL, @media print below) drops the card chrome (shadow/radius/gray
     margin) — none of which belongs on a printed page — but keeps the
     same white/row-shading look, since screen and print now agree. */
  body { font-family: 'Helvetica Neue', Arial, sans-serif; font-size: 11pt; color: #1a1a1a; background: #f2f4f7; padding: 24px; }
  .page { max-width: 900px; margin: 0; padding: 32px 40px; background: #fff; border-radius: 8px; box-shadow: 0 1px 3px rgba(16,24,40,.1); }
  .page.wide { max-width: none; margin: 0; padding: 24px 32px; }
  .page.wide .table-wrap { overflow-x: auto; }
  .page.wide th { white-space: nowrap; }
  .page.wide td:nth-child(2) { min-width: 160px; }
  .header { border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 24px; }
  .company { font-size: 16pt; font-weight: 700; }
  .report-title { font-size: 13pt; color: #444; margin-top: 4px; }
  .period { font-size: 10pt; color: #666; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th { text-align: left; font-size: 9pt; text-transform: uppercase; letter-spacing: 0.05em;
       color: #555; border-bottom: 1px solid #ccc; padding: 6px 8px; }
  th.num { text-align: right; }
  td { padding: 5px 8px; border-bottom: 1px solid #f0f0f0; vertical-align: top; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.subtotal td { font-weight: 600; border-top: 1px solid #aaa; border-bottom: 2px solid #aaa; background: #f8f8f8; }
  tr.type_total td { font-weight: 700; border-top: 1px solid #999; background: #efefef; }
  tr.total td { font-weight: 700; font-size: 11pt; border-top: 3px solid #1a1a1a;
                border-bottom: 3px double #1a1a1a; background: #f0f0f0; }
  tr.section-header td { font-weight: 700; font-size: 10pt; text-transform: uppercase;
                          letter-spacing: 0.05em; color: #444; padding-top: 16px; border-bottom: none;
                          background: none; }
  tr.section-header.sub td { text-transform: none; letter-spacing: 0; font-size: 11pt; color: #1a1a1a; }
  tr.line-total td { font-weight: 600; border-top: 1px solid #aaa; border-bottom: none; }
  tr.line-sum td { border-top: 1px solid #aaa; border-bottom: none; }
  tr.result td { border-top: 1px solid #1a1a1a; border-bottom: 1px solid #1a1a1a; background: #efefef; }
  tr.line-sum td.num, tr.result td.num { font-weight: 700; }
  tr.line-header td { font-weight: 600; padding-top: 10px; border-bottom: none; }
  tr.zero td.num { color: #bbb; }
  /* Account-hierarchy indentation (PL/BS, 2026-09-14) — individual line items
     nest visually under their section/category header instead of sitting
     flush with it (the industry-standard QBO/Xero convention this app's own
     PL/BS previously lacked — see docs/UI.md). Two steps: a leaf account row
     (tr.indent) sits one step in; a category-level subtotal that itself
     rolls up several such rows (tr.indent-sub — BS's "Total <bs_category>"
     line, one level above the accounts it sums but still below its own
     account_type header) sits half a step in. A section header and the
     total/type_total row that closes it out both stay flush at the base
     margin — the visual "staircase" reads header (flush) > accounts
     (indented) > subtotal (half-indented) > closing total (flush, bold). */
  tr.indent td:nth-child(2) { padding-left: 24px; }
  tr.indent-sub td:nth-child(2) { padding-left: 12px; }
  /* Reference link (2026-09-15) — same quiet recipe as GL/Journal/Voucher
     Register's own .doc-link (each carries its own copy, this being a
     separate standalone-document style block): account-code links here
     were previously unstyled, computing the browser's plain default blue.
     One reference-link color/treatment everywhere a report shows one. */
  .doc-link { color: #18293f; text-decoration: none; font-weight: 500; }
  .doc-link:hover { text-decoration: underline; }
  .footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd;
            font-size: 9pt; color: #888; }
  @media print {
    body { font-size: 10pt; background: #fff; padding: 0; }
    .page { padding: 0; max-width: 100%; box-shadow: none; border-radius: 0; }
    @page { margin: 20mm; size: A4; }
  }
</style>
</head>
<body>
<div class="page${opts.wide ? ' wide' : ''}">
  <div class="header">
    <div class="company">${E(company)}</div>
    <div class="report-title">${title}</div>
    <div class="period">${period}</div>
  </div>
  ${opts.wide ? '<div class="table-wrap">' + tableHtml + '</div>' : tableHtml}
  <div class="footer">${T('Generated: {date}', { date: dt(new Date()) })} · freeBooks</div>
</div>
</body>
</html>`;
}

// ── CSV ───────────────────────────────────────────────────────────────────────
function toCSV(rows) {
  if (!rows || !rows.length) return '';
  const headers = Object.keys(rows[0]);
  const escape = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...rows.map(r => headers.map(h => escape(r[h])).join(','))].join('\n');
}

// ── Report table generators ───────────────────────────────────────────────────

// ── Zero rows and the full chart (Balance Sheet, P&L — 2026-12-10) ─────────
// Default: an account row that is zero (in every period shown, for a
// comparative) is left out, and so is a section subtotal left with no
// account and no amount; type totals and the result stay. "Show all
// accounts" (?all=1) instead adds every active account of the statement's
// types from the chart, at 0, under its section — the structural check that
// nothing is missing or misclassified.
const ZERO_EPS = 0.005;
const isZeroVal = (v) => Math.abs(parseFloat(v || 0)) < ZERO_EPS;

async function addChartAccounts(query, company, type, rows) {
  const isBs = type === 'bs';
  const types = isBs ? ['Asset', 'Liability', 'Equity'] : ['Revenue', 'Expense'];
  const catKey = isBs ? 'bs_category' : 'section';
  const valKey = isBs ? 'balance' : 'amount';
  const accts = await query(
    `SELECT account_code, account_name, account_type, COALESCE(account_subtype, account_type) AS cat
     FROM accounts WHERE company_id = ? AND account_type IN (${types.map(() => '?').join(', ')}) AND is_active = true
     ORDER BY account_code`, [company, ...types]);
  const have = new Set(rows.filter((r) => r.row_type === 'account' && r.account_code).map((r) => String(r.account_code)));
  const haveSub = new Set(rows.filter((r) => r.row_type === 'subtotal').map((r) => r.account_type + '|' + r[catKey]));
  const haveType = new Set(rows.filter((r) => r.row_type === 'type_total').map((r) => r.account_type));
  const out = rows.slice();
  for (const a of accts) {
    if (have.has(String(a.account_code))) continue;
    const sort1 = a.account_type === 'Revenue' ? 1 : 2;
    const row = { row_type: 'account', account_type: a.account_type, account_code: a.account_code, account_name: a.account_name, [catKey]: a.cat, [valKey]: 0 };
    if (!isBs) Object.assign(row, { sort1, sort2: 1 });
    out.push(row);
    const sk = a.account_type + '|' + a.cat;
    if (!haveSub.has(sk)) {
      haveSub.add(sk);
      const st = { row_type: 'subtotal', account_type: a.account_type, account_code: null, account_name: 'Total ' + a.cat, [catKey]: a.cat, [valKey]: 0 };
      if (!isBs) Object.assign(st, { sort1, sort2: 2 });
      out.push(st);
    }
    if (isBs && !haveType.has(a.account_type)) {
      haveType.add(a.account_type);
      out.push({ row_type: 'type_total', account_type: a.account_type, bs_category: a.account_type, account_code: null, account_name: 'TOTAL ' + a.account_type.toUpperCase(), balance: 0 });
    }
  }
  if (!isBs) {
    // pl()'s own order: sort1, section, sort2, account_code (nulls last)
    out.sort((x, y) => (x.sort1 - y.sort1) || String(x.section).localeCompare(String(y.section))
      || (x.sort2 - y.sort2) || String(x.account_code || '￿').localeCompare(String(y.account_code || '￿')));
  }
  return out;
}

// items: [{ row, values: [..] }] — drop zero account rows (zero in every
// value), then subtotals whose section kept no account and are zero.
function hideZeroRows(items, catKey) {
  const kept = items.filter(({ row, values }) => !(row.row_type === 'account' && values.every(isZeroVal)));
  const liveCats = new Set(kept.filter(({ row }) => row.row_type === 'account').map(({ row }) => row.account_type + '|' + row[catKey]));
  return kept.filter(({ row, values }) => !(row.row_type === 'subtotal' && !liveCats.has(row.account_type + '|' + row[catKey]) && values.every(isZeroVal)));
}
function applyZeroRule(rows, type, opts) {
  const valKey = type === 'bs' ? 'balance' : 'amount';
  const catKey = type === 'bs' ? 'bs_category' : 'section';
  return hideZeroRows(rows.map((row) => ({ row, values: [row[valKey]] })), catKey).map(({ row }) => row);
}

// ── A country's own statement (statements.json in its pack) ─────────────────
const { layoutFor, statementRows } = require('./statement-layout');
/** pl() / bs() account rows of each period as one list, one value per period. */
async function statementItems(query, company, type, periods, allAccounts) {
  const items = new Map();
  for (let i = 0; i < periods.length; i++) {
    let rows = type === 'bs' ? await query(`SELECT * FROM bs(?, ?)`, [company, periods[i].end]) : await query(`SELECT * FROM pl(?, ?, ?)`, [company, periods[i].start, periods[i].end]);
    if (allAccounts) rows = await addChartAccounts(query, company, type, rows);
    for (const r of rows) {
      if (r.row_type !== 'account') continue;
      const key = r.account_code == null ? '' : String(r.account_code);
      if (!items.has(key)) items.set(key, { code: key || null, name: r.account_name, type: r.account_type, values: periods.map(() => 0) });
      const v = Number(r.amount ?? r.balance ?? 0);
      items.get(key).values[i] = type === 'bs' ? (r.account_type === 'Asset' ? v : -v) : (r.account_type === 'Revenue' ? v : -v);
    }
  }
  return [...items.values()];
}
const ROW_CLASS = { account: 'account indent', subtotal: 'line-total', sum: 'line-sum', result: 'result', total: 'total' };
const rowName = (r) => (r.kind === 'account' ? (r.code ? E(r.name) : `<em>${L(r.name)}</em>`)
  : r.kind === 'subtotal' ? E(T('Total {name}', { name: r.label })) : `<strong>${E(r.label)}</strong>`);
/** The body of the table; code(row) and cell(row, column) write what differs. */
function statementBody(rows, columns, { code, cell }) {
  // One account on a line: its amount is the line's, so no total under it.
  const count = {}; for (const r of rows) if (r.kind === 'account') count[r.id] = (count[r.id] || 0) + 1;
  return rows.filter((r) => r.kind !== 'subtotal' || count[r.id] > 1).map((r) => {
    if (r.kind === 'heading') return `<tr class="section-header${r.level === 2 ? ' sub' : ''}"><td></td><td colspan="${1 + columns}">${E(r.label)}</td></tr>`;
    if (r.kind === 'line') return `<tr class="line-header"><td></td><td colspan="${1 + columns}">${E(r.label)}</td></tr>`;
    return `<tr class="${ROW_CLASS[r.kind]}${r.kind === 'account' && r.values.every(isZeroVal) ? ' zero' : ''}"><td>${r.code ? code(r) : ''}</td><td>${rowName(r)}</td>`
      + r.values.map((v, i) => cell(r, i)).join('') + '</tr>';
  }).join('');
}
const glLink = (company, start, end, r) => `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(r.code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(r.code, r.name)}">${E(r.code)}</a>`;
/** Rows with figures, for the CSV file. */
const statementCsv = (rows, more) => rows.filter((r) => r.values).map((r) => ({
  row_type: r.kind, line: r.id, section: r.label, account_code: r.code || '',
  account_name: r.kind === 'account' ? (r.code ? r.name : T(r.name)) : r.kind === 'subtotal' ? T('Total {name}', { name: r.label }) : r.label, ...more(r) }));
async function buildOwnStatement(query, company, type, layout, start, end, opts, fmt) {
  const items = await statementItems(query, company, type, [{ start, end }], opts.allAccounts);
  const rows = statementRows(layout, type, items, { lang: _lang(), columns: 1, showZero: opts.allAccounts });
  const body = statementBody(rows, 1, { code: (r) => glLink(company, start, end, r), cell: (r) => `<td class="num">${fmt(r.values[0])}</td>` });
  const value = type === 'bs' ? 'balance' : 'amount';
  return {
    tableHtml: `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th><th class="num">${type === 'bs' ? T('Balance') : T('Amount')}</th></tr></thead>
    <tbody>${body}</tbody>
  </table>`,
    rows: statementCsv(rows, (r) => ({ [value]: Math.round(r.values[0] * 100) / 100 })),
  };
}

async function buildPL(query, company, start, end, opts = {}) {
  let jurisdiction = '';
  try {
    const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) jurisdiction = co.jurisdiction || '';
  } catch (_) {}
  const locale = localeFor(jurisdiction);
  const fmt = (n) => _fmt(n, locale);
  const own = layoutFor(jurisdiction, 'pl');
  if (own) return buildOwnStatement(query, company, 'pl', own, start, end, opts, fmt);
  let rows = await query(`SELECT * FROM pl(?, ?, ?)`, [company, start, end]);
  // Zero rows hidden unless all accounts are asked for; a comparative applies
  // the rule itself, across every period (renderComparative).
  if (opts.allAccounts) rows = await addChartAccounts(query, company, 'pl', rows);
  else if (!opts.comparative) rows = applyZeroRule(rows, 'pl');
  let lastSection = null;
  let tableRows = '';
  for (const r of rows) {
    if (r.row_type === 'account' && r.section !== lastSection) {
      tableRows += `<tr class="section-header"><td colspan="3">${L(r.section)}</td></tr>`;
      lastSection = r.section;
    }
    const cls = r.row_type + (r.amount == 0 && r.row_type === 'account' ? ' zero' : '')
      + (r.row_type === 'account' ? ' indent' : '');
    const code = r.account_code || '';
    const name = r.row_type === 'total' ? `<strong>${L(r.account_name)}</strong>` : (r.account_code ? E(r.account_name) : L(r.account_name));
    const codeCell = code
      ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, r.account_name)}">${E(code)}</a>`
      : code;
    tableRows += `<tr class="${cls}"><td>${codeCell}</td><td>${name}</td><td class="num">${fmt(r.amount)}</td></tr>`;
  }
  const tableHtml = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th><th class="num">${T('Amount')}</th></tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;
  return { tableHtml, rows };
}

// P&L by center: pl()'s rows with one column per center, one for what has no
// center, and the total. opts.by: 'profit' (default) or 'cost'. Only centers
// with an amount in the period get a column.
async function buildPLCenters(query, company, start, end, opts = {}) {
  const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
  const locale = localeFor((co && co.jurisdiction) || '');
  const by = opts.by === 'cost' ? 'cost_center' : 'profit_center';
  const NONE = '';
  const names = new Map((await query(`SELECT center_id, name FROM centers WHERE company_id = ?`, [company])).map((c) => [String(c.center_id), c.name]));

  // Whole cents throughout, so columns, sections and the result add up exactly.
  const cells = new Map();   // account_code -> { row, cents: Map(center -> cents) }
  for (const r of await query(`SELECT * FROM pl_centers(?, ?, ?)`, [company, start, end])) {
    const code = String(r.account_code);
    if (!cells.has(code)) cells.set(code, { row: r, cents: new Map() });
    const m = cells.get(code).cents, c = r[by] ? String(r[by]) : NONE;
    m.set(c, (m.get(c) || 0) + Number(r.amount || 0) * 100);
  }
  for (const { cents } of cells.values()) for (const [c, v] of cents) cents.set(c, Math.round(v));
  const used = new Set();
  for (const { cents } of cells.values()) for (const [c, v] of cents) if (v && c !== NONE) used.add(c);
  const cols = [...used].sort((a, b) => a.localeCompare(b)).concat(NONE);
  const noneLabel = by === 'cost_center' ? T('No cost center') : T('No profit center');
  const colName = (c) => (c === NONE ? noneLabel : c + (names.get(c) ? ' \u2014 ' + names.get(c) : ''));

  const money = (cents) => (cents ? _fmt(cents / 100, locale) : '');
  const amountCell = (code, v, i) => `<td class="num">${v && code
    ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&center=${encodeURIComponent((by === 'cost_center' ? 'cost:' : 'profit:') + cols[i])}" target="_parent" title="${E(colName(cols[i]))}">${money(v)}</a>`
    : money(v)}</td>`;
  const head = () => `<thead><tr><th>${T('Code')}</th><th>${T('Description')}</th>${cols.map((c) => `<th class="num">${E(colName(c))}</th>`).join('')}<th class="num">${T('Total')}</th></tr></thead>`;
  // The country's own statement: the centers' columns, then the total.
  async function ownStatementByCenter(accounts) {
    const all = opts.allAccounts ? await addChartAccounts(query, company, 'pl', accounts) : accounts, n = cols.length;
    const items = all.filter((r) => r.row_type === 'account').map((r) => {
      const sign = r.account_type === 'Revenue' ? 1 : -1, v = r.values || cols.map(() => 0);
      return { code: r.account_code, name: r.account_name, type: r.account_type, values: [...v, v.reduce((a, b) => a + b, 0)].map((x) => sign * x + 0) };
    });
    const out = statementRows(own, 'pl', items, { lang: _lang(), columns: n + 1, showZero: opts.allAccounts });
    const body = statementBody(out, n + 1, { code: (r) => glLink(company, start, end, r),
      cell: (r, i) => (i < n ? amountCell(r.code, r.values[i], i) : `<td class="num"><strong>${_fmt(r.values[n] / 100, locale)}</strong></td>`) });
    return { tableHtml: `<table>${head()}<tbody>${body}</tbody></table>`, rows: statementCsv(out, (r) => {
      const o = {}; cols.forEach((c, i) => { o[colName(c)] = (r.values[i] / 100).toFixed(2); }); o[T('Total')] = (r.values[n] / 100).toFixed(2); return o;
    }) };
  }

  let rows = [...cells.values()].map(({ row, cents }) => {
    const values = cols.map((c) => cents.get(c) || 0);
    return { row_type: 'account', account_type: row.account_type, section: row.section, account_code: String(row.account_code), account_name: row.account_name,
      sort1: row.account_type === 'Revenue' ? 1 : 2, sort2: 1, values, amount: values.reduce((s, v) => s + v, 0) };
  });
  const own = layoutFor(co && co.jurisdiction, 'pl');
  if (own) return ownStatementByCenter(rows);
  const zeros = () => cols.map(() => 0);
  const addTo = (sum, r, sign = 1) => { r.values.forEach((v, i) => { sum.values[i] += sign * v; }); sum.amount += sign * r.amount; };
  const subs = new Map();
  const net = { row_type: 'total', account_type: 'ZZZ', section: 'Net', account_code: null, sort1: 3, sort2: 3, values: zeros(), amount: 0 };
  for (const r of rows) {
    const k = r.account_type + '|' + r.section;
    if (!subs.has(k)) subs.set(k, { row_type: 'subtotal', account_type: r.account_type, section: r.section, account_code: null, account_name: 'Total ' + r.section, sort1: r.sort1, sort2: 2, values: zeros(), amount: 0 });
    addTo(subs.get(k), r);
    addTo(net, r, r.account_type === 'Revenue' ? 1 : -1);
  }
  // Columns can differ in sign, so the row isn't named by the total's.
  net.account_name = 'NET PROFIT / (LOSS)';
  rows = rows.concat([...subs.values()], net);
  rows.sort((x, y) => (x.sort1 - y.sort1) || String(x.section).localeCompare(String(y.section))
    || (x.sort2 - y.sort2) || String(x.account_code || '').localeCompare(String(y.account_code || '')));
  if (opts.allAccounts) rows = (await addChartAccounts(query, company, 'pl', rows)).map((r) => (r.values ? r : { ...r, values: zeros() }));
  // A row is hidden only when it is zero in every column: +100 on one center
  // and −100 on another is worth seeing.
  else rows = hideZeroRows(rows.map((row) => ({ row, values: row.values })), 'section').map(({ row }) => row);

  let body = '', last = null;
  for (const r of rows) {
    const sec = r.account_type + '|' + r.section;
    if (r.row_type === 'account' && sec !== last) {
      body += `<tr class="section-header"><td></td><td colspan="${cols.length + 2}">${L(r.section)}</td></tr>`;
      last = sec;
    }
    const code = r.account_code || '';
    const codeCell = code
      ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, r.account_name)}">${E(code)}</a>`
      : '';
    const name = code ? E(r.account_name) : `<strong>${L(r.account_name)}</strong>`;
    body += `<tr class="${r.row_type}${r.row_type === 'account' ? ' indent' : ''}"><td>${codeCell}</td><td>${name}</td>`
      // Each amount opens the ledger with just that center's entries.
      + r.values.map((v, i) => amountCell(code, v, i)).join('')
      + `<td class="num"><strong>${_fmt(r.amount / 100, locale)}</strong></td></tr>`;
  }
  const tableHtml = `<table>
    ${head()}
    <tbody>${body}</tbody>
  </table>`;
  const csvRows = rows.map((r) => {
    const o = { row_type: r.row_type, section: r.section, account_code: r.account_code || '', account_name: r.account_name };
    cols.forEach((c, i) => { o[colName(c)] = (r.values[i] / 100).toFixed(2); });
    o[T('Total')] = (r.amount / 100).toFixed(2);
    return o;
  });
  return { tableHtml, rows: csvRows };
}

async function buildBS(query, company, start, end, opts = {}) {
  let jurisdiction = '';
  try {
    const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) jurisdiction = co.jurisdiction || '';
  } catch (_) {}
  const locale = localeFor(jurisdiction);
  const fmt = (n) => _fmt(n, locale);
  const own = layoutFor(jurisdiction, 'bs');
  if (own) return buildOwnStatement(query, company, 'bs', own, start, end, opts, fmt);
  // BS macro takes (company, end_date) — use end date
  let rows = await query(`SELECT * FROM bs(?, ?)`, [company, end]);
  if (opts.allAccounts) rows = await addChartAccounts(query, company, 'bs', rows);
  else if (!opts.comparative) rows = applyZeroRule(rows, 'bs');

  const sorted = [...rows].sort((a, b) => {
    const typeOrder = { Asset: 0, Equity: 1, Liability: 2 };
    const tA = typeOrder[a.account_type] ?? 99;
    const tB = typeOrder[b.account_type] ?? 99;
    if (tA !== tB) return tA - tB;
    // type_total always last within its group
    const totA = a.row_type === 'type_total' ? 1 : 0;
    const totB = b.row_type === 'type_total' ? 1 : 0;
    if (totA !== totB) return totA - totB;
    // subtotal after account within same bs_category
    if (a.bs_category < b.bs_category) return -1;
    if (a.bs_category > b.bs_category) return 1;
    const rtOrder = { account: 0, subtotal: 1 };
    const rt = (rtOrder[a.row_type] ?? 0) - (rtOrder[b.row_type] ?? 0);
    if (rt) return rt;
    // accounts by code; the unclosed-result row (no code) last
    return String(a.account_code || '\uffff').localeCompare(String(b.account_code || '\uffff'));
  });
  // The unclosed result arrives as its own Equity row (account_code NULL)
  // inside the macro's totals (db/macros.sql bs, 2026-12-07).
  let lastType = null;
  let tableRows = '';
  const typeTotals = {};
  for (const r of sorted) {
    if (r.row_type === 'type_total') {
      typeTotals[r.account_type] = parseFloat(r.balance || 0);
      tableRows += `<tr class="type_total"><td></td><td><strong>${L(r.account_name)}</strong></td><td class="num">${fmt(r.balance)}</td></tr>`;
      continue;
    }
    if (r.account_type !== lastType) {
      tableRows += `<tr class="section-header"><td colspan="3">${L(r.account_type)}</td></tr>`;
      lastType = r.account_type;
    }
    const cls = r.row_type + (r.balance == 0 && r.row_type === 'account' ? ' zero' : '')
      + (r.row_type === 'account' ? ' indent' : '')
      + (r.row_type === 'subtotal' ? ' indent-sub' : '');
    const code = r.account_code || '';
    const name = r.row_type === 'subtotal' || (r.row_type === 'account' && !code) ? `<em>${L(r.account_name)}</em>` : E(r.account_name);
    const codeCell = code
      ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, r.account_name)}">${E(code)}</a>`
      : code;
    tableRows += `<tr class="${cls}"><td>${codeCell}</td><td>${name}</td><td class="num">${fmt(r.balance)}</td></tr>`;
  }
  const eqLiabTotal = (typeTotals.Equity || 0) + (typeTotals.Liability || 0);
  tableRows += `<tr class="total"><td></td><td><strong>${T('TOTAL EQUITY + LIABILITIES')}</strong></td><td class="num">${fmt(eqLiabTotal)}</td></tr>`;
  const tableHtml = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th><th class="num">${T('Balance')}</th></tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;
  return { tableHtml, rows };
}

async function buildTB(query, company, start, end) {
  let jurisdiction = '';
  try {
    const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) jurisdiction = co.jurisdiction || '';
  } catch (_) {}
  const locale = localeFor(jurisdiction);
  const fmt = (n) => _fmt(n, locale);
  const fmtDC = (n) => _fmtDC(n, locale);
  const rows = await query(`SELECT * FROM tb(?, ?, ?)`, [company, start, end]);
  const n = (v) => parseFloat(v || 0);
  const r2z = (v) => (Math.round(v * 100) / 100) || 0; // no "-0.00" from float sums
  const link = (code, name) => `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, name)}">${E(code)}</a>`;
  const tableRows = rows.map(r => `<tr class="account">
      <td>${L(r.account_type || '')}</td><td>${link(r.account_code, r.account_name)}</td><td>${E(r.account_name)}</td>
    <td class="num">${fmt(r.opening_balance)}</td>
    <td class="num">${fmtDC(r.total_debit)}</td>
    <td class="num">${fmtDC(r.total_credit)}</td>
    <td class="num">${fmt(r.closing_balance)}</td>
  </tr>`).join('');
  const totOpen = rows.reduce((s, r) => s + n(r.opening_balance), 0);
  const totDr   = rows.reduce((s, r) => s + n(r.total_debit), 0);
  const totCr   = rows.reduce((s, r) => s + n(r.total_credit), 0);
  const totClose = rows.reduce((s, r) => s + n(r.closing_balance), 0);
  // P&L accounts open at the fiscal-year start, so a result from an earlier
  // year that was never closed to equity leaves the openings out of balance
  // by exactly that amount. Show it as its own line so the columns total 0.
  let unclosed = 0, footRows = '';
  if (Math.abs(totOpen) > 0.005) {
    unclosed = -totOpen;
    footRows += `<tr class="account"><td></td><td></td><td><em>${T("Earlier years' result, not closed to equity")}</em></td>
      <td class="num">${fmt(unclosed)}</td><td class="num"></td><td class="num"></td><td class="num">${fmt(unclosed)}</td></tr>`;
  }
  footRows += `<tr class="total"><td></td><td></td><td><strong>${T('TOTAL')}</strong></td>
    <td class="num">${fmt(r2z(totOpen + unclosed))}</td><td class="num">${fmtDC(totDr)}</td><td class="num">${fmtDC(totCr)}</td><td class="num">${fmt(r2z(totClose + unclosed))}</td>
  </tr>`;
  // The table is complete as sent (print, PDF). On the Journal page the list
  // below takes over its rows, with a filter and sort on each column; the last
  // lines are in the foot, so they stay last and always count every account.
  const listRows = rows.map((r) => ({ _key: String(r.account_code), account_type: _label(r.account_type || ''), account_code: String(r.account_code),
    account_name: r.account_name || '', opening: r2z(n(r.opening_balance)), debit: r2z(n(r.total_debit)), credit: r2z(n(r.total_credit)), closing: r2z(n(r.closing_balance)) }));
  const tableHtml = `<table class="edit-table">
    <thead><tr><th>${T('Type')}</th><th>${T('Code')}</th><th>${T('Account')}</th>
      <th class="num">${T('Opening')}</th><th class="num">${T('Debit')}</th><th class="num">${T('Credit')}</th><th class="num">${T('Closing')}</th></tr></thead>
    <tbody id="tb-body">${tableRows}</tbody>
    <tfoot>${footRows}</tfoot>
  </table>
  <script>
  (function () {
    if (!window.FB || !FB.list) return;
    window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(locale)} });
    window.TB_TABLE = document.getElementById('tb-body').closest('table').cloneNode(true); // for the CSV
    var COMPANY = ${J(company)}, ROWS = ${J(listRows)};
    function glHref(r) { return '/' + encodeURIComponent(COMPANY) + '/journal?t=gl&account=' + encodeURIComponent(r.account_code) + ${J(`&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`)}; }
    function amt(v) { return FB.util.fmtAmt(v || 0); }
    function dc(v) { return v ? amt(v) : ''; }
    function num(field, label, display) { return { field: field, label: label, type: 'number', filterType: 'amount', sortable: true, align: 'right', display: display }; }
    FB.list.create({
      keysId: 'tb',
      active: function () { var el = document.getElementById('tb-body'); return !!el && el.offsetParent !== null; },
      tbody: 'tb-body',
      companyId: function () { return COMPANY; },
      canAdd: false, noActions: true,
      editable: function () { return false; },
      same: function () { return true; },
      validate: function () { return null; },
      columns: [
        { field: 'account_type', label: fbT('Type'), type: 'text', filterType: 'list', sortable: true },
        { field: 'account_code', label: fbT('Code'), type: 'text', filterType: 'text', sortable: true, hint: 'account',
          display: function (v, r) { return '<a class="doc-link" href="' + glHref(r) + '">' + esc(v) + '</a>'; } },
        { field: 'account_name', label: fbT('Account'), type: 'text', filterType: 'text', sortable: true },
        num('opening', fbT('Opening'), amt), num('debit', fbT('Debit'), dc), num('credit', fbT('Credit'), dc), num('closing', fbT('Closing'), amt)
      ],
      list: { fetch: function () { return Promise.resolve(ROWS); }, map: function (r) { return Object.assign({}, r); } },
      openRow: function (r) { window.location.href = glHref(r); }
    }).load();
  })();
  </script>`;
  return { tableHtml, rows };
}

// ── General Ledger ────────────────────────────────────────────────────────────
// FB.list, groupKey: 'account_code' — same mechanism as Journal Line Listing
// (2026-08-30 follow-up: owner wanted the bespoke Account-code search bar
// replaced by a native column-header filter, plus persistent/sticky column
// headers). Each account's rows — Opening Balance, transactions, Closing
// Balance — form one group; filtering the Account column keeps the whole
// group together (Opening through Closing), matching what the old bespoke
// filter already did (show one account's full ledger), just via fb-list's
// native ≡ dropdown instead of a separate search box. Running balance stays
// entirely server-computed, sequential by date within each account, exactly
// as before — filtering only hides/shows groups client-side, it never
// recomputes balances. Date/Debit/Credit/Balance are deliberately NOT
// sortable: this report's balance column is only meaningful in date order,
// and fb-list's groupKey sort would reorder rows within nothing (it sorts
// which group comes first, not rows inside a group) — but making these
// columns look sortable would still invite a click that does nothing useful.
// The account section-header row folds into the Opening Balance row's own
// Description cell ("1680 — Fordringar hos kreditinstitut") — fb-list has no
// separate "group header" row type, so a standalone full-width header row
// isn't representable as one more data row the way the old hand-built table
// let it be.
// `center`: 'cost:<id>' or 'profit:<id>' — only the lines on that center, and
// balances that count only them; an empty id means the lines without one.
async function buildGL(query, company, start, end, account, center) {
  let companyName = company;
  let jurisdiction = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; }
  } catch (_) {}

  // Centers: a column and a filter, only while they're turned on in Settings.
  const [sw] = await query(`SELECT value FROM settings WHERE company_id = ? AND key = 'centers_enabled'`, [company]);
  const centersOn = !!sw && sw.value === 'true';
  const picked = centersOn ? /^(cost|profit):(.*)$/s.exec(String(center || '')) : null;
  const centers = centersOn
    ? await query(`SELECT center_id, name, center_type FROM centers WHERE company_id = ? ORDER BY center_type, center_id`, [company]) : [];
  const centerNames = {};
  for (const c of centers) centerNames[c.center_id] = c.center_id + (c.name ? ' — ' + c.name : '');
  const noCenter = { cost: T('No cost center'), profit: T('No profit center') };
  const centerChoices = centers.map((c) => ({ value: c.center_type.toLowerCase() + ':' + c.center_id,
    label: (c.center_type === 'Cost' ? T('Cost center') : T('Profit center')) + ': ' + centerNames[c.center_id] }))
    .concat(['cost', 'profit'].map((k) => ({ value: k + ':', label: noCenter[k] })));

  let rows = picked
    ? await query(`SELECT * FROM gl(?, ?, ?, ${picked[1] === 'cost' ? 'cc' : 'pc'} := ?)`, [company, start, end, picked[2]])
    : await query(`SELECT * FROM gl(?, ?, ?)`, [company, start, end]);
  // Drill-through pre-filter (TB/P&L/BS/CF account-code links carry ?account=)
  // stays server-side, unchanged from before this rewrite.
  if (account) rows = rows.filter(r => r.account_code === account);

  // The column only shows when it has something to show.
  const centerCol = centersOn && (!!picked || rows.some((r) => r.cost_center || r.profit_center));
  const rowsData = [];
  let lastAcct = null;
  let runBal = 0;
  let seq = 0;
  for (const r of rows) {
    if (r.account_code !== lastAcct) {
      if (lastAcct !== null) {
        rowsData.push({ _key: 'gl-' + (seq++), account_code: lastAcct, _kind: 'closing',
          date: '', reference: '', description: T('Closing Balance'), debit: 0, credit: 0, balance: runBal });
      }
      runBal = 0;
      lastAcct = r.account_code;
    }
    if (r.batch_id === 'Opening Balance') {
      const obAmt = parseFloat(r.debit_home || r.debit || 0) - parseFloat(r.credit_home || r.credit || 0);
      runBal = obAmt;
      rowsData.push({ _key: 'gl-' + (seq++), account_code: r.account_code, _kind: 'opening',
        account_label: r.account_code + ' — ' + (r.account_name || ''),
        date: '', reference: '', description: T('Opening Balance'), ...(centerCol ? { center: '' } : {}), debit: 0, credit: 0, balance: runBal });
    } else {
      runBal += parseFloat(r.debit_home || r.debit || 0) - parseFloat(r.credit_home || r.credit || 0);
      rowsData.push({
        _key: r.entry_id || ('gl-' + (seq++)),
        account_code: r.account_code,
        _kind: 'txn',
        batch_id: r.batch_id,
        date: new Date(r.date).toISOString().slice(0, 10),
        reference: r.reference || r.batch_id,
        description: r.description || '',
        ...(centerCol ? { center: [r.cost_center, r.profit_center].filter(Boolean).join(' / ') } : {}),
        debit: Number(r.debit_home || r.debit || 0),
        credit: Number(r.credit_home || r.credit || 0),
        balance: runBal,
        // Foreign-currency line: the original amount and rate ride along for
        // the Debit/Credit hover (docs/UI.md — Hover hints).
        currency: r.currency || '', fx_rate: Number(r.fx_rate || 0),
        fx_debit: Number(r.debit || 0), fx_credit: Number(r.credit || 0),
      });
    }
  }
  if (lastAcct !== null) {
    rowsData.push({ _key: 'gl-' + (seq++), account_code: lastAcct, _kind: 'closing',
      date: '', reference: '', description: T('Closing Balance'), debit: 0, credit: 0, balance: runBal });
  }

  const tableHtml = `<!DOCTYPE html>
<html lang="${_lang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${T('General Ledger')} — freeBooks</title>
<link rel="stylesheet" href="/public/common.css?v=${_assetV('common.css')}">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* White card on gray page, same reasoning as htmlPage()'s own copy of
     this comment above (QBO/Xero benchmark). */
  body { font-family: 'Inter', Arial, sans-serif; font-size: 10pt; color: #1a1a1a; background: var(--bg, #f2f4f7); padding: 24px; }
  /* De-iframe migration (2026-09-16): this used to fill an isolated
     iframe's own fixed-height viewport exactly (html/body height:100%,
     .page as a flex column, .table-wrap: flex:1 as the ONLY scrolling
     element) — correct for a report that WAS the entire document, wrong
     once embedded as a fragment inside a host page (payables.js/reports-
     hub.js) that has no defined height for this to be "100%" of, and that
     already owns its own page-level scroll (#page-main) same as every
     other report. Flows naturally now, same as GL's siblings (Journal,
     Voucher Register, AP Aging) always did — sticky column headers still
     work, now via the shared common.css rule (.edit-table thead th)
     instead of the flex/vh trick this page no longer needs. */
  .page { max-width: min(94vw, 1600px); margin: 0; padding: 24px 32px; background: var(--surface, #fff); border-radius: 8px; box-shadow: 0 1px 3px rgba(16,24,40,.1); }
  .header { border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 18px; }
  /* On-screen this repeats page/tab chrome the app already shows (company,
     period) — hidden here, restored for print/PDF, since PDF export opens
     this exact standalone document raw (ia-restructure-3-spec.md §6.2). */
  .header { display: none; }
  @media print {
    .header { display: block; }
    body { background: #fff; padding: 0; }
    .page { background: #fff; box-shadow: none; border-radius: 0; }
  }
  .company { font-size: 16pt; font-weight: 700; }
  .report-title { font-size: 13pt; color: #444; margin-top: 4px; }
  .period { font-size: 10pt; color: #666; margin-top: 2px; }
  .table-wrap { overflow-x: auto; }
  /* border-collapse:collapse + position:sticky on <th> is a documented
     cross-browser rendering bug: collapsed border geometry is computed
     across the whole table, not per sticky cell, so the row scrolling
     underneath can paint through/above the sticky header at the boundary
     during scroll (owner, 2026-09-17 — "data rows... scroll behind the
     column headers and become visible on the other side (above)").
     border-spacing:0 keeps cells touching exactly as collapse did; only
     the shared-border compositing that caused the bleed-through is gone. */
  table { width: 100%; border-collapse: separate; border-spacing: 0; margin-top: 6px; }
  /* Sticky column headers: common.css's shared .edit-table thead th rule
     sets background:var(--bg) (gray, correct for an ordinary gray page) —
     wrong here since this report is a white card, so the opaque backing a
     sticky header needs is re-declared to match the card instead. */
  th { text-align: left; font-size: 9pt; text-transform: uppercase; letter-spacing: 0.05em; color: #555; border-bottom: 1px solid #ccc; padding: 6px 8px; }
  /* common.css's shared sticky-header rule (.edit-table thead th) sets
     background:var(--bg) (gray — correct on an ordinary gray page) at
     specificity (0,1,2), which beats a bare 'th' selector regardless of
     source order — the background above was dead code, silently losing
     that fight. Matching the same selector ties specificity; appearing
     later in the document (this <style> follows the common.css <link>)
     wins the tie (owner, 2026-09-17 — verified via CSS specificity, not
     asserted by eye: "don't act blindly, if it should, it should"). */
  /* owner, 2026-09-17: three targeted fixes for the sticky-header
     scroll-ghosting bug (border-collapse, forced compositing layer, tr-
     level sticky in common.css) didn't resolve it, so rather than keep
     guessing at the render bug itself, physically extend the header's
     opaque area upward past wherever the ghosting appears. A solid
     (0-blur, 0-spread) box-shadow is pure paint, not layout — it can't
     push other content around, and the scroll container's own overflow
     clipping means it can never spill out above the actual visible
     scroll area, so this can only ever cover the gap, not create a new
     visual bug elsewhere. */
  .edit-table thead th { background: var(--surface, #fff); box-shadow: 0 -200px 0 0 var(--surface, #fff); }
  th.num { text-align: right; }
  td { padding: 5px 8px; border-bottom: 1px solid #f0f0f0; vertical-align: middle; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.gl-opening td, tr.gl-closing td { font-weight: 600; background: #fafafa; }
  tr.gl-opening td.account-label { font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; }
  .no-results { text-align: center; color: #888; padding: 20px; }
  .footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 9pt; color: #888; }
  /* Quiet link (2026-09-15, per owner — "underline looks ugly"): matches
     the app's own established .ref-link recipe (payables.js) — no
     underline at rest, font-weight carries the "this is interactive" cue
     instead, underline appears only on hover. */
  .doc-link { color: #18293f; text-decoration: none; font-weight: 500; }
  .doc-link:hover { text-decoration: underline; }
  .pe-ro { color: #bbb; }
  /* FB.list keyboard-focus in the iframe */
  /* 2026-09-11: converged onto the same translucent tint the app's own
     nav-row-focus uses now (common.css) — was a solid navy fill forcing
     td/link text to white just to stay legible on top of it; a tint this
     light doesn't need that, so the forced-color override is gone too. */
  tr.nav-row-focus:not(.row-editing) > td {
    background: rgba(61, 100, 148, 0.18) !important; outline: none;
  }
  /* FB.list column filter/sort UI. Used to re-declare position:sticky here
     to beat common.css's own th.fb-th-filterable { position: relative }
     (same specificity, cascade order was doing the work) — no longer
     needed (2026-09-16): common.css's .edit-table thead th rule has higher
     specificity than th.fb-th-filterable regardless of order, so it wins
     on its own. */
  th.fb-th-filterable { padding-right: 24px; }
  th .fb-filter-btn { position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
    cursor: pointer; opacity: 0.4; font-size: 14px; line-height: 1; }
  th:hover .fb-filter-btn { opacity: 1; color: #555; }
  th .fb-filter-btn.fb-filter-active { opacity: 1; color: #18293f; font-weight: 700; }
  th.fb-th-sortable { cursor: pointer; user-select: none; }
  .th-sort { font-size: 0.6875rem; color: #18293a; width: 12px; text-align: center; flex-shrink: 0; margin-left: 2px; }
  .th-sort:empty { display: none; }
  .fb-col-filter-dd { position: fixed; background: #fff; border: 1px solid #ccc; border-radius: 4px;
    box-shadow: 0 2px 12px rgba(0,0,0,.15); z-index: 9999; padding: 8px; min-width: 180px; }
  .fb-col-filter-dd .fb-cf-input, .fb-col-filter-dd .fb-cf-op {
    padding: 4px 6px; border: 1px solid #ddd; border-radius: 3px; font-size: 10pt; margin-bottom: 6px; }
  .fb-cf-list { max-height: 240px; overflow-y: auto; }
  .fb-cf-item { padding: 4px 8px; cursor: pointer; border-radius: 3px; font-size: 10pt; }
  .fb-cf-item:hover { background: #f2f4f7; }
  .fb-cf-clear { color: #6b7a95; font-style: italic; }
  td[data-field="date"], td[data-field="reference"] { white-space: nowrap; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="company">${E(companyName)}</div>
    <div class="report-title">${T('General Ledger')}</div>
    <div class="period">${dtRange(start, end)}</div>
  </div>
  ${picked ? `<p id="gl-center-note" style="margin:0 0 10px;font-size:0.8125rem">${E(T('Only {center}. Balances count only these entries.', { center: picked[2] ? (centerNames[picked[2]] || picked[2]) : noCenter[picked[1]] }))}
    <a class="doc-link" id="gl-center-clear" href="#" style="text-decoration:underline;margin-left:6px">${T('Show all')}</a></p>` : ''}

  <div class="table-wrap">
    <table class="edit-table">
      <thead>
        <tr>
          <th data-field="account_code">${T('Account')}</th>
          <th data-field="date">${T('Date')}</th>
          <th data-field="reference">${T('Doc No')}</th>
          <th data-field="description">${T('Description')}</th>
          ${centerCol ? `<th data-field="center">${T('Center')}</th>` : ''}
          <th data-field="debit" class="num">${T('Debit')}</th>
          <th data-field="credit" class="num">${T('Credit')}</th>
          <th data-field="balance" class="num">${T('Balance')}</th>
        </tr>
      </thead>
      <tbody id="gl-body"></tbody>
    </table>
  </div>

  <div class="footer">${T('Generated: {date}', { date: dt(new Date()) })} · freeBooks</div>

<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-list.js?v=${_assetV('fb-list.js')}"></script>
<script>
  var COMPANY = ${J(company)};
  // Jurisdiction-aware number formatting (docs/UI.md — negative numbers,
  // decimals, thousands separators): FB.util.fmtAmt reads this. Found
  // 2026-09-15: this page's own amtDisplay/balDisplay were hardcoded to
  // 'en-US' regardless of the company's actual jurisdiction, and balDisplay
  // specifically still wrapped negatives in parentheses — the same
  // convention render.js's server-side fmt() was fixed away from the same
  // day, just never applied to this page's own client-side formatter.
  // De-iframe migration (2026-09-16): merge, never replace — when this
  // script runs embedded in a host page (reports-hub.js/payables.js), the
  // host has already set window.__fbFlags with vatRegistered/fxTracking/
  // baseCurrency/etc; a bare replacement here wiped all of that out from
  // the moment this report loaded onward, corrupting the HOST page's own
  // VAT-column/FX-column visibility logic for the rest of the session.
  // This was the actual mechanism behind the old "confirmed: broke
  // FB.period app-wide" finding that kept these 4 reports iframe-isolated
  // — verified by reading payables.js's own window.__fbFlags assignment
  // and finding no merge anywhere in the 4 reports' scripts.
  window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(localeFor(jurisdiction))} });
  var GL_ROWS = ${J(rowsData)};
  var REPORT_START = ${J(start || '')};
  var REPORT_END = ${J(end || '')};

  function drillHref(batchId) {
    var extra = '';
    if (REPORT_START) extra += '&rpt_start=' + encodeURIComponent(REPORT_START);
    if (REPORT_END) extra += '&rpt_end=' + encodeURIComponent(REPORT_END);
    return '/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(batchId) + '&from=gl' + extra;
  }

  function amtDisplay(v) {
    var n = Number(v || 0);
    if (!n) return '';
    return FB.util.fmtAmt(n);
  }
  // "USD 100.00 at 10.5" on a foreign-currency line; blank otherwise.
  function fxHint(r, amt) {
    if (r._kind !== 'txn' || !r.currency || !r.fx_rate || r.fx_rate === 1 || !amt) return '';
    return r.currency + ' ' + FB.util.fmtAmt(amt) + ' at ' + r.fx_rate;
  }
  function balDisplay(v) {
    var n = Number(v || 0);
    return FB.util.fmtAmt(n);
  }

  // The center filter reloads the ledger: opening and running balances change
  // with it. Inside the app the Journal page does it (reports-hub.js).
  var GL_CENTER = ${J(picked ? picked[0] : '')};
  var GL_CENTERS = ${J(centerCol ? centerChoices : [])};
  var GL_CENTER_NAMES = ${J(centerCol ? centerNames : {})};
  function glSetCenter(v) {
    if (window.fbReportCenter) { window.fbReportCenter(v); return; }
    var u = new URL(window.location.href);
    if (v) u.searchParams.set('center', v); else u.searchParams.delete('center');
    window.location.href = u.href;
  }
  (function () {
    var a = document.getElementById('gl-center-clear');
    if (a) a.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); glSetCenter(''); });
  })();

  var glList = FB.list.create({
    keysId: 'gl',
    noActions: true,
    // De-iframe migration (2026-09-16): was unconditionally true, written
    // for an isolated iframe where nothing else on the page could compete
    // for dispatch. Embedded in a host page's shared FB.keys, that would
    // make this list eligible for j/k even while a completely different
    // tab is showing. offsetParent is null exactly when an ancestor is
    // display:none ("my own tab isn't the active one"). A MISSING tbody is
    // inactive too: the reports hub swaps tab content out of the DOM, and a
    // "!el ||" guard here kept every visited tab's list active, swallowing
    // j/k on the current tab (keybinding audit, 2026-11-23). The standalone
    // document always has its tbody, so it stays active there.
    active: function () { var el = document.getElementById('gl-body'); return !!el && el.offsetParent !== null; },
    tbody: 'gl-body',
    companyId: function () { return COMPANY; },
    canAdd: false,
    editable: function () { return false; },
    same: function () { return true; },
    validate: function () { return null; },
    groupKey: 'account_code',
    columns: [
      // Account only carries a value on the Opening Balance row (the account's
      // first row) — same "first row of the atomic unit only" convention as
      // Journal Line Listing's Doc No/Journal/Date.
      { field: 'account_code', label: fbT('Account'), type: 'text', filterType: 'text', sortable: true,
        display: function (v, r) {
          if (r._kind !== 'opening') return '';
          return '<span class="account-label">' + esc(r.account_label || v) + '</span>';
        } },
      { field: 'date', label: fbT('Date'), type: 'text', filterType: 'date',
        display: function (v) { return v ? '<span style="white-space:nowrap" title="' + esc(v) + '">' + esc(FB.util.fmtDate(v)) + '</span>' : ''; } },
      { field: 'reference', label: fbT('Doc No'), type: 'text', filterType: 'text',
        display: function (v, r) {
          if (!v || r._kind !== 'txn') return v ? esc(v) : '';
          return '<a class="doc-link" href="' + drillHref(r.batch_id) + '" target="_parent" onclick="event.stopPropagation()">' + esc(v) + '</a>';
        } },
      { field: 'description', label: fbT('Description'), type: 'text', filterType: 'text', sortable: true,
        display: function (v, r) { return v ? esc(v) : (r._kind === 'txn' ? '<span class="pe-ro">—</span>' : ''); } },
    ].concat(${centerCol ? 'true' : 'false'} ? [
      { field: 'center', label: fbT('Center'), type: 'text', filterType: 'screen',
        screenFilter: { choices: function () { return GL_CENTERS; }, value: function () { return GL_CENTER; }, apply: glSetCenter },
        hint: function (v) { return v ? v.split(' / ').map(function (c) { return GL_CENTER_NAMES[c] || c; }).join(' / ') : ''; },
        display: function (v) { return v ? esc(v) : ''; } },
    ] : []).concat([
      { field: 'debit', label: fbT('Debit'), type: 'number', filterType: 'amount', align: 'right',
        hint: function (v, r) { return fxHint(r, r.fx_debit); }, display: amtDisplay },
      { field: 'credit', label: fbT('Credit'), type: 'number', filterType: 'amount', align: 'right',
        hint: function (v, r) { return fxHint(r, r.fx_credit); }, display: amtDisplay },
      { field: 'balance', label: fbT('Balance'), type: 'number', filterType: null, align: 'right',
        display: balDisplay },
    ]),
    list: {
      fetch: function () { return Promise.resolve(GL_ROWS); },
      map: function (r) { return Object.assign({}, r, { _key: r._key }); }
    },
    // fb-list.js has no per-row class hook — apply the opening/closing/txn
    // style class ourselves after every render (onChrome fires post-render
    // unconditionally, per fb-list.js's syncChrome() — not just on initial
    // load, so this stays correct across filtering/sorting too, unlike a
    // one-shot post-load.then() would). data-key holds _key on every <tr>.
    onChrome: function () {
      var body = document.getElementById('gl-body');
      if (!body) return;
      body.querySelectorAll('tr[data-key]').forEach(function (tr) {
        var r = GL_ROWS_BY_KEY[tr.getAttribute('data-key')];
        if (!r) return;
        tr.classList.remove('gl-opening', 'gl-closing', 'gl-txn');
        tr.classList.add(r._kind === 'opening' ? 'gl-opening' : r._kind === 'closing' ? 'gl-closing' : 'gl-txn');
      });
    }
  });

  var GL_ROWS_BY_KEY = {};
  GL_ROWS.forEach(function (r) { GL_ROWS_BY_KEY[r._key] = r; });
  glList.load();
</script>
</div>
</body>
</html>`;
  return { tableHtml, rows };
}

// ── Journal Line Listing ──────────────────────────────────────────────────────
// Line-level detail (one row per journal_entries line), FB.list tree:true —
// the same native mechanism Bills/Inbox use to keep a group's rows together
// under any column filter/sort ("children follow their parent" — fb-list.js's
// own tree-filter/tree-sort doctrine). One batch's lines are the tree: the
// first line (by account_code) is the parent and carries Doc No; the rest are
// children with Doc No blank, so a batch reads as one atomic unit no matter
// how the list is filtered or sorted, and Doc No never repeats within it.
// Rewritten 2026-08-30 (the ia-restructure-3 spec follow-up) — was a
// bespoke fetch/sort/filter implementation with an explicit Search/Clear bar;
// now server-renders every line once (like buildVoucherRegister) and lets
// FB.list's native column-header filter/sort replace that bar entirely.
async function buildJournal(query, company, start, end) {
  let companyName = company;
  let jurisdiction = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; }
  } catch (_) {}

  const lines = await query(
    `SELECT je.entry_id, je.batch_id, je.date, je.reference, je.description,
            je.account_code, a.account_name, je.debit, je.credit,
            je.debit_home, je.credit_home, je.currency, je.fx_rate, j.code AS journal_code
     FROM journal_entries je
     LEFT JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
     LEFT JOIN journals j ON j.journal_id = je.journal_id
     WHERE je.company_id = ? AND je.date >= ? AND je.date <= ?
     ORDER BY je.date DESC, je.batch_id, je.account_code, je.entry_id`,
    [company, start, end]
  );

  // Journal/Date/Doc No carry their FULL value on every row here — never
  // blanked in the underlying data, only on screen (see the jlBlankRepeats
  // render hook below). CSV/PDF export reads this array directly, and per
  // ia-restructure-3-spec.md §6.4 must always show the complete data.
  const rowsData = lines.map((l) => ({
    _key: l.entry_id,
    batch_id: l.batch_id,
    journal: l.journal_code || '',
    date: String(l.date || '').slice(0, 10),
    reference: l.reference || '',
    account_code: l.account_code || '',
    account_name: l.account_name || '',
    description: l.description || '',
    // Home currency, like GL (a foreign line's debit/credit are in its own
    // currency; summing those mixed currencies). The original amount and
    // rate ride along for the hover.
    debit: Number(l.debit_home ?? l.debit ?? 0),
    credit: Number(l.credit_home ?? l.credit ?? 0),
    currency: l.currency || '', fx_rate: Number(l.fx_rate || 0),
    fx_debit: Number(l.debit || 0), fx_credit: Number(l.credit || 0),
  }));

  const tableHtml = `<!DOCTYPE html>
<html lang="${_lang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${T('Journal Line Listing')} — freeBooks</title>
<link rel="stylesheet" href="/public/common.css?v=${_assetV('common.css')}">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* White card on gray page, same reasoning as htmlPage()'s own copy of
     this comment above (QBO/Xero benchmark). */
  body { font-family: 'Inter', Arial, sans-serif; font-size: 10pt; color: #1a1a1a; background: var(--bg, #f2f4f7); padding: 24px; }
  .page { max-width: min(94vw, 1600px); margin: 0; padding: 24px 32px; background: var(--surface, #fff); border-radius: 8px; box-shadow: 0 1px 3px rgba(16,24,40,.1); }
  .header { border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 18px; }
  /* On-screen this repeats page/tab chrome the app already shows (company,
     period) — hidden here, restored for print/PDF, since PDF export opens
     this exact standalone document raw (ia-restructure-3-spec.md §6.2). */
  .header { display: none; }
  @media print {
    .header { display: block; }
    body { background: #fff; padding: 0; }
    .page { background: #fff; box-shadow: none; border-radius: 0; }
  }
  .company { font-size: 16pt; font-weight: 700; }
  .report-title { font-size: 13pt; color: #444; margin-top: 4px; }
  .period { font-size: 10pt; color: #666; margin-top: 2px; }
  .table-wrap { overflow-x: auto; }
  /* border-collapse:collapse + position:sticky on <th> is a documented
     cross-browser rendering bug: collapsed border geometry is computed
     across the whole table, not per sticky cell, so the row scrolling
     underneath can paint through/above the sticky header at the boundary
     during scroll (owner, 2026-09-17 — "data rows... scroll behind the
     column headers and become visible on the other side (above)").
     border-spacing:0 keeps cells touching exactly as collapse did; only
     the shared-border compositing that caused the bleed-through is gone. */
  table { width: 100%; border-collapse: separate; border-spacing: 0; margin-top: 6px; }
  /* Sticky header backing: common.css's shared rule paints it gray
     (var(--bg), correct on an ordinary gray page) — re-declared white to
     match this report's own card, same reasoning as buildGL's th rule. */
  th { text-align: left; font-size: 9pt; text-transform: uppercase; letter-spacing: 0.05em; color: #555; border-bottom: 1px solid #ccc; padding: 6px 8px; }
  /* common.css's shared sticky-header rule (.edit-table thead th) sets
     background:var(--bg) (gray — correct on an ordinary gray page) at
     specificity (0,1,2), which beats a bare 'th' selector regardless of
     source order — the background above was dead code, silently losing
     that fight. Matching the same selector ties specificity; appearing
     later in the document (this <style> follows the common.css <link>)
     wins the tie (owner, 2026-09-17 — verified via CSS specificity, not
     asserted by eye: "don't act blindly, if it should, it should"). */
  /* owner, 2026-09-17: three targeted fixes for the sticky-header
     scroll-ghosting bug (border-collapse, forced compositing layer, tr-
     level sticky in common.css) didn't resolve it, so rather than keep
     guessing at the render bug itself, physically extend the header's
     opaque area upward past wherever the ghosting appears. A solid
     (0-blur, 0-spread) box-shadow is pure paint, not layout — it can't
     push other content around, and the scroll container's own overflow
     clipping means it can never spill out above the actual visible
     scroll area, so this can only ever cover the gap, not create a new
     visual bug elsewhere. */
  .edit-table thead th { background: var(--surface, #fff); box-shadow: 0 -200px 0 0 var(--surface, #fff); }
  th.num { text-align: right; }
  td { padding: 5px 8px; border-bottom: 1px solid #f0f0f0; vertical-align: middle; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .no-results { text-align: center; color: #888; padding: 20px; }
  .footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 9pt; color: #888; }
  /* Quiet link (2026-09-15, per owner — "underline looks ugly"): matches
     the app's own established .ref-link recipe (payables.js) — no
     underline at rest, font-weight carries the "this is interactive" cue
     instead, underline appears only on hover. */
  .doc-link { color: #18293f; text-decoration: none; font-weight: 500; }
  .doc-link:hover { text-decoration: underline; }
  .pe-ro { color: #bbb; }
  /* FB.list keyboard-focus in the iframe */
  /* 2026-09-11: converged onto the same translucent tint the app's own
     nav-row-focus uses now (common.css) — was a solid navy fill forcing
     td/link text to white just to stay legible on top of it; a tint this
     light doesn't need that, so the forced-color override is gone too. */
  tr.nav-row-focus:not(.row-editing) > td {
    background: rgba(61, 100, 148, 0.18) !important; outline: none;
  }
  /* FB.list column filter/sort UI */
  th.fb-th-filterable { position: relative; padding-right: 24px; }
  th .fb-filter-btn { position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
    cursor: pointer; opacity: 0.4; font-size: 14px; line-height: 1; }
  th:hover .fb-filter-btn { opacity: 1; color: #555; }
  th .fb-filter-btn.fb-filter-active { opacity: 1; color: #18293f; font-weight: 700; }
  th.fb-th-sortable { cursor: pointer; user-select: none; }
  .th-sort { font-size: 0.6875rem; color: #18293a; width: 12px; text-align: center; flex-shrink: 0; margin-left: 2px; }
  .th-sort:empty { display: none; }
  .fb-col-filter-dd { position: fixed; background: #fff; border: 1px solid #ccc; border-radius: 4px;
    box-shadow: 0 2px 12px rgba(0,0,0,.15); z-index: 9999; padding: 8px; min-width: 180px; }
  .fb-col-filter-dd .fb-cf-input, .fb-col-filter-dd .fb-cf-op {
    padding: 4px 6px; border: 1px solid #ddd; border-radius: 3px; font-size: 10pt; margin-bottom: 6px; }
  .fb-cf-list { max-height: 240px; overflow-y: auto; }
  .fb-cf-item { padding: 4px 8px; cursor: pointer; border-radius: 3px; font-size: 10pt; }
  .fb-cf-item:hover { background: #f2f4f7; }
  .fb-cf-clear { color: #6b7a95; font-style: italic; }
  td[data-field="date"], td[data-field="reference"] { white-space: nowrap; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="company">${E(companyName)}</div>
    <div class="report-title">${T('Journal Line Listing')}</div>
    <div class="period">${dtRange(start, end)}</div>
  </div>

  <div class="table-wrap">
    <table class="edit-table">
      <thead>
        <tr>
          <th data-field="date">${T('Date')}</th>
          <th data-field="journal">${T('Journal #voucher series')}</th>
          <th data-field="reference">${T('Doc No')}</th>
          <th data-field="account_code">${T('Account')}</th>
          <th data-field="account_name">${T('Account Name')}</th>
          <th data-field="debit" class="num">${T('Debit')}</th>
          <th data-field="credit" class="num">${T('Credit')}</th>
          <th data-field="description">${T('Description')}</th>
        </tr>
      </thead>
      <tbody id="jl-body"></tbody>
    </table>
  </div>

  <div class="footer">${T('Generated: {date}', { date: dt(new Date()) })} · freeBooks</div>

<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-list.js?v=${_assetV('fb-list.js')}"></script>
<script>
  var COMPANY = ${J(company)};
  // Jurisdiction-aware number formatting (docs/UI.md — negative numbers,
  // decimals, thousands separators): FB.util.fmtAmt reads this — this
  // page's own amtDisplay was hardcoded to 'en-US' until 2026-09-15.
  // De-iframe migration (2026-09-16): merge, never replace — when this
  // script runs embedded in a host page (reports-hub.js/payables.js), the
  // host has already set window.__fbFlags with vatRegistered/fxTracking/
  // baseCurrency/etc; a bare replacement here wiped all of that out from
  // the moment this report loaded onward, corrupting the HOST page's own
  // VAT-column/FX-column visibility logic for the rest of the session.
  // This was the actual mechanism behind the old "confirmed: broke
  // FB.period app-wide" finding that kept these 4 reports iframe-isolated
  // — verified by reading payables.js's own window.__fbFlags assignment
  // and finding no merge anywhere in the 4 reports' scripts.
  window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(localeFor(jurisdiction))} });
  var JL_ROWS = ${J(rowsData)};
  var REPORT_START = ${J(start || '')};
  var REPORT_END = ${J(end || '')};

  function drillHref(batchId) {
    var extra = '';
    if (REPORT_START) extra += '&rpt_start=' + encodeURIComponent(REPORT_START);
    if (REPORT_END) extra += '&rpt_end=' + encodeURIComponent(REPORT_END);
    return '/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(batchId) + '&from=journal' + extra;
  }

  function amtDisplay(v) {
    var n = Number(v || 0);
    if (!n) return '';
    return FB.util.fmtAmt(n);
  }
  // "USD 100.00 at 10.5" on a foreign-currency line; blank otherwise.
  function fxHint(r, amt) {
    if (!r.currency || !r.fx_rate || r.fx_rate === 1 || !amt) return '';
    return r.currency + ' ' + FB.util.fmtAmt(amt) + ' at ' + r.fx_rate;
  }

  var jlList = FB.list.create({
    noActions: true,
    keysId: 'journal-lines',
    // De-iframe migration (2026-09-16) — see buildGL's identical comment.
    active: function () { var el = document.getElementById('jl-body'); return !!el && el.offsetParent !== null; },
    tbody: 'jl-body',
    companyId: function () { return COMPANY; },
    canAdd: false,
    editable: function () { return false; },
    same: function () { return true; },
    validate: function () { return null; },
    // Flat list, never foldable — Line Items exists to browse individual
    // lines, so tree mode's parent/child fold affordance (even forced open)
    // is the wrong interaction model here. groupKey: 'batch_id' is fb-list.js's
    // flat-list group-atomicity feature (2026-08-30): a filter or column
    // sort can never split one batch's lines apart, or hide any of them —
    // the group is kept/moved as a whole if ANY of its rows matches, without
    // requiring a designated parent row. See fb-list.js's groupKey comment
    // for the mechanism.
    groupKey: 'batch_id',
    columns: [
      // Journal/Date/Doc No carry their real value on every row (see the
      // row-shaping comment above) — jlBlankRepeats() below blanks them on
      // screen, past a batch's first rendered row, without touching the
      // underlying data CSV/PDF export reads.
      { field: 'date', label: fbT('Date'), type: 'text', filterType: 'date', sortable: true,
        display: function (v) { return v ? '<span style="white-space:nowrap" title="' + esc(v) + '">' + esc(FB.util.fmtDate(v)) + '</span>' : ''; } },
      { field: 'journal', label: fbT('Journal #voucher series'), type: 'text', filterType: 'text', sortable: true, hint: 'journal',
        display: function (v) { return v ? esc(v) : ''; } },
      { field: 'reference', label: fbT('Doc No'), type: 'text', filterType: 'text', sortable: true,
        display: function (v, r) {
          if (!v) return '';
          return '<a class="doc-link" href="' + drillHref(r.batch_id) + '" target="_parent" onclick="event.stopPropagation()">' + esc(v) + '</a>';
        } },
      { field: 'account_code', label: fbT('Account'), type: 'text', filterType: 'text', sortable: true, hint: 'account' },
      { field: 'account_name', label: fbT('Account Name'), type: 'text', filterType: 'text', sortable: true,
        display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
      { field: 'debit', label: fbT('Debit'), type: 'number', filterType: 'amount', sortable: true, align: 'right',
        hint: function (v, r) { return fxHint(r, r.fx_debit); }, display: amtDisplay },
      { field: 'credit', label: fbT('Credit'), type: 'number', filterType: 'amount', sortable: true, align: 'right',
        hint: function (v, r) { return fxHint(r, r.fx_credit); }, display: amtDisplay },
      { field: 'description', label: fbT('Description'), type: 'text', filterType: 'text', sortable: true,
        display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
    ],
    list: {
      fetch: function () { return Promise.resolve(JL_ROWS); },
      map: function (r) { return Object.assign({}, r, { _key: r._key }); }
    },
    // Screen-only: blanks Journal/Date/Doc No past a batch's first row in
    // CURRENT render order (works under any sort/filter, since groupKey
    // keeps a batch's rows contiguous but doesn't fix which one renders
    // first). Fires after every render — onChrome is fb-list.js's
    // per-render hook (see its own comment) — so it's re-applied on sort
    // and filter changes too, not just initial load.
    onChrome: function () { jlBlankRepeats(); }
  });

  var _jlBatchByKey = {};
  JL_ROWS.forEach(function (r) { _jlBatchByKey[String(r._key)] = r.batch_id; });

  function jlBlankRepeats() {
    var lastBatch = null;
    document.querySelectorAll('#jl-body tr[data-key]').forEach(function (tr) {
      var batch = _jlBatchByKey[tr.dataset.key];
      var repeat = batch !== undefined && batch === lastBatch;
      lastBatch = batch;
      // Every line drills to its entry on Enter (FB.list follows data-href),
      // not just the first line, which is the only one showing the Doc No link.
      if (batch) tr.setAttribute('data-href', drillHref(batch));
      if (repeat) {
        ['date', 'journal', 'reference'].forEach(function (f) {
          var td = tr.querySelector('td[data-field="' + f + '"]');
          if (td) td.innerHTML = '';
        });
      }
    });
  }

  jlList.load();
</script>
</div>
</body>
</html>`;
  return { tableHtml, rows: [] };
}

// ── Voucher Register ─────────────────────────────────────────────────────────
// Batch-grouped posted register (the former Journal sidebar page), now rendered
// as a report inside the Reports hub iframe. Surfaces the journal.reverse verb
// on each non-reversed voucher row, and shows reversal-chain badges
// (Reversed / Reversal) when applicable. Step 3 (2026-08-03).
async function buildVoucherRegister(query, company, start, end) {
  let companyName = company;
  let jurisdiction = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; }
  } catch (_) {}

  // Group journal_entries by batch_id, server-side. One row per posted batch.
  // reverses/reversed_by are per-row but constant within a batch (the reversal
  // action writes them uniformly), so MIN/MAX is a safe representative.
  // journal_code comes via LEFT JOIN on journal_id (may be NULL for legacy rows).
  const batches = await query(
    `SELECT b.*, j.code AS journal_code, jp.source AS proposal_source,
            rv.reference AS reverses_ref, rb.reference AS reversed_by_ref
     FROM (
       SELECT
         batch_id,
         MIN(date)                                   AS date,
         MIN(reference)                              AS reference,
         COALESCE(MIN(voucher_text), MIN(description)) AS description,
         MIN(source)                                 AS source,
         MIN(journal_id)                             AS journal_id,
         SUM(COALESCE(debit_home, debit))            AS total_debit,   -- home currency (lines may differ)
         SUM(COALESCE(credit_home, credit))          AS total_credit,
         COUNT(*)                                    AS line_count,
         MIN(reverses)                               AS reverses,
         MIN(reversed_by)                            AS reversed_by,
         MAX(bill_id)                                AS bill_id
       FROM journal_entries
       WHERE company_id = ?
         AND date >= ?
         AND date <= ?
       GROUP BY batch_id
     ) b
     LEFT JOIN journals j ON j.journal_id = b.journal_id
     LEFT JOIN journal_proposals jp ON jp.company_id = ? AND jp.batch_id = b.batch_id
     -- the voucher numbers of the other half of a reversal pair (2026-12-10:
     -- the links showed fragments of internal batch ids)
     LEFT JOIN (SELECT batch_id, MIN(reference) AS reference FROM journal_entries WHERE company_id = ? GROUP BY batch_id) rv ON rv.batch_id = b.reverses
     LEFT JOIN (SELECT batch_id, MIN(reference) AS reference FROM journal_entries WHERE company_id = ? GROUP BY batch_id) rb ON rb.batch_id = b.reversed_by
     ORDER BY b.date DESC, b.batch_id`,
    [company, start, end, company, company, company]
  );

  // Origin per voucher (2026-12-10): manual, agent, import, … — see entry-origin.js.
  const { ORIGINS, originOf, originMarkHtml } = require('../api/src/entry-origin');
  const rowsData = batches.map(b => ({
    batch_id: b.batch_id,
    date: String(b.date || '').slice(0, 10),
    journal: b.journal_code || '',
    reference: b.reference || '',
    description: b.description || '',
    total_debit: Number(b.total_debit || 0),
    total_credit: Number(b.total_credit || 0),
    line_count: b.line_count,
    reverses: b.reverses || null,
    reversed_by: b.reversed_by || null,
    reverses_ref: b.reverses_ref || null,
    reversed_by_ref: b.reversed_by_ref || null,
    bill_id: b.bill_id || null,
    status: b.reverses ? T('Reversal') : (b.reversed_by ? T('Reversed') : T('Posted')),
    origin: T(ORIGINS[originOf({ source: b.source, billId: b.bill_id, reverses: b.reverses, proposalSource: b.proposal_source })].label),
  }));
  // Related column (2026-12-10): the other half of a reversal pair, with the
  // direction in words — a reversal is numbered in its journal's ordinary
  // sequence, so the number alone doesn't say which side is which.
  rowsData.forEach((r) => {
    r.related = r.reverses ? T('Reverses {ref}', { ref: r.reverses_ref || T('the original') })
      : (r.reversed_by ? T('Reversed by {ref}', { ref: r.reversed_by_ref || T('its reversal') }) : '');
  });
  const hasStatus = rowsData.some((r) => r.related);
  const originGlyphs = {};
  Object.values(ORIGINS).forEach((o) => { originGlyphs[T(o.label)] = originMarkHtml(o); });

  const tableHtml = `<!DOCTYPE html>
<html lang="${_lang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${T('Transaction Register')} — freeBooks</title>
<link rel="stylesheet" href="/public/common.css?v=${_assetV('common.css')}">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* White card on gray page, same reasoning as htmlPage()'s own copy of
     this comment above (QBO/Xero benchmark). */
  body { font-family: 'Inter', Arial, sans-serif; font-size: 10pt; color: #1a1a1a; background: var(--bg, #f2f4f7); padding: 24px; }
  .page { max-width: min(94vw, 1600px); margin: 0; padding: 24px 32px; background: var(--surface, #fff); border-radius: 8px; box-shadow: 0 1px 3px rgba(16,24,40,.1); }
  .header { border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 18px; }
  /* On-screen this repeats page/tab chrome the app already shows (company,
     period) — hidden here, restored for print/PDF, since PDF export opens
     this exact standalone document raw (ia-restructure-3-spec.md §6.2). */
  .header { display: none; }
  @media print {
    .header { display: block; }
    body { background: #fff; padding: 0; }
    .page { background: #fff; box-shadow: none; border-radius: 0; }
  }
  .company { font-size: 16pt; font-weight: 700; }
  .report-title { font-size: 13pt; color: #444; margin-top: 4px; }
  .period { font-size: 10pt; color: #666; margin-top: 2px; }
  .table-wrap { overflow-x: auto; }
  /* border-collapse:collapse + position:sticky on <th> is a documented
     cross-browser rendering bug: collapsed border geometry is computed
     across the whole table, not per sticky cell, so the row scrolling
     underneath can paint through/above the sticky header at the boundary
     during scroll (owner, 2026-09-17 — "data rows... scroll behind the
     column headers and become visible on the other side (above)").
     border-spacing:0 keeps cells touching exactly as collapse did; only
     the shared-border compositing that caused the bleed-through is gone. */
  table { width: 100%; border-collapse: separate; border-spacing: 0; margin-top: 6px; }
  /* Sticky header backing: common.css's shared rule paints it gray
     (var(--bg), correct on an ordinary gray page) — re-declared white to
     match this report's own card, same reasoning as buildGL's th rule. */
  th { text-align: left; font-size: 9pt; text-transform: uppercase; letter-spacing: 0.05em; color: #555; border-bottom: 1px solid #ccc; padding: 6px 8px; }
  /* common.css's shared sticky-header rule (.edit-table thead th) sets
     background:var(--bg) (gray — correct on an ordinary gray page) at
     specificity (0,1,2), which beats a bare 'th' selector regardless of
     source order — the background above was dead code, silently losing
     that fight. Matching the same selector ties specificity; appearing
     later in the document (this <style> follows the common.css <link>)
     wins the tie (owner, 2026-09-17 — verified via CSS specificity, not
     asserted by eye: "don't act blindly, if it should, it should"). */
  /* owner, 2026-09-17: three targeted fixes for the sticky-header
     scroll-ghosting bug (border-collapse, forced compositing layer, tr-
     level sticky in common.css) didn't resolve it, so rather than keep
     guessing at the render bug itself, physically extend the header's
     opaque area upward past wherever the ghosting appears. A solid
     (0-blur, 0-spread) box-shadow is pure paint, not layout — it can't
     push other content around, and the scroll container's own overflow
     clipping means it can never spill out above the actual visible
     scroll area, so this can only ever cover the gap, not create a new
     visual bug elsewhere. */
  .edit-table thead th { background: var(--surface, #fff); box-shadow: 0 -200px 0 0 var(--surface, #fff); }
  th.num { text-align: right; }
  td { padding: 5px 8px; border-bottom: 1px solid #f0f0f0; vertical-align: middle; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr[data-href], #vr-body tr[data-key] { cursor: pointer; }
  tr[data-href]:hover td, #vr-body tr[data-key]:hover td { background: #f0f4ff; }
  .no-results { text-align: center; color: #888; padding: 20px; }
  .footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 9pt; color: #888; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 9px; font-size: 8.5pt; font-weight: 600; text-transform: uppercase; letter-spacing: .02em; }
  .rev-link { color: #e65100; text-decoration: none; font-weight: 500; font-size: 9pt; }
  .rev-link:hover { text-decoration: underline; }
  .pe-ro { color: #bbb; }
  /* FB.list keyboard-focus in the iframe */
  /* 2026-09-11: converged onto the same translucent tint the app's own
     nav-row-focus uses now (common.css) — was a solid navy fill forcing
     td/link text to white just to stay legible on top of it; a tint this
     light doesn't need that, so the forced-color override is gone too. */
  tr.nav-row-focus:not(.row-editing) > td {
    background: rgba(61, 100, 148, 0.18) !important; outline: none;
  }
  /* FB.list column filter/sort UI */
  th.fb-th-filterable { position: relative; padding-right: 24px; }
  /* Right-aligned filterable column (Amount): td must match the th padding-right
     so values align with the header text, not the filter button. */
  td[data-field="total_debit"] { padding-right: 24px; }
  th .fb-filter-btn { position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
    cursor: pointer; opacity: 0.4; font-size: 14px; line-height: 1; }
  th:hover .fb-filter-btn { opacity: 1; color: #555; }
  th .fb-filter-btn.fb-filter-active { opacity: 1; color: #18293f; font-weight: 700; }
  th.fb-th-sortable { cursor: pointer; user-select: none; }
  .th-sort { font-size: 0.6875rem; color: #18293a; width: 12px; text-align: center; flex-shrink: 0; margin-left: 2px; }
  .th-sort:empty { display: none; }
  .fb-col-filter-dd { position: fixed; background: #fff; border: 1px solid #ccc; border-radius: 4px;
    box-shadow: 0 2px 12px rgba(0,0,0,.15); z-index: 9999; padding: 8px; min-width: 180px; }
  .fb-col-filter-dd .fb-cf-input, .fb-col-filter-dd .fb-cf-op {
    padding: 4px 6px; border: 1px solid #ddd; border-radius: 3px; font-size: 10pt; margin-bottom: 6px; }
  .fb-cf-list { max-height: 240px; overflow-y: auto; }
  .fb-cf-item { padding: 4px 8px; cursor: pointer; border-radius: 3px; font-size: 10pt; }
  .fb-cf-item:hover { background: #f2f4f7; }
  .fb-cf-clear { color: #6b7a95; font-style: italic; }
  .row-actions { white-space: nowrap; text-align: right; }
  td[data-field="date"] { white-space: nowrap; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="company">${E(companyName)}</div>
    <div class="report-title">${T('Transaction Register')}</div>
    <div class="period">${dtRange(start, end)}</div>
  </div>

  <div class="table-wrap">
    <table class="edit-table">
      <thead>
        <tr>
          <th data-field="date">${T('Date')}</th>
          <th data-field="journal">${T('Journal #voucher series')}</th>
          <th data-field="reference">${T('Doc No')}</th>
          <th data-field="description">${T('Description')}</th>
          <th data-field="total_debit" class="num">${T('Amount')}</th>
          ${hasStatus ? '<th data-field="related">' + T('Related') + '</th>' : ''}
          <th data-field="origin">${T('Origin')}</th>
        </tr>
      </thead>
      <tbody id="vr-body"></tbody>
    </table>
  </div>

  <div class="footer">${T('Generated: {date}', { date: dt(new Date()) })} · freeBooks</div>

<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-list.js?v=${_assetV('fb-list.js')}"></script>
<script>
  var COMPANY = ${J(company)};
  // Jurisdiction-aware number formatting (docs/UI.md — negative numbers,
  // decimals, thousands separators): FB.util.fmtAmt reads this — this
  // page's own amtDisplay was hardcoded to 'en-US' until 2026-09-15.
  // De-iframe migration (2026-09-16): merge, never replace — when this
  // script runs embedded in a host page (reports-hub.js/payables.js), the
  // host has already set window.__fbFlags with vatRegistered/fxTracking/
  // baseCurrency/etc; a bare replacement here wiped all of that out from
  // the moment this report loaded onward, corrupting the HOST page's own
  // VAT-column/FX-column visibility logic for the rest of the session.
  // This was the actual mechanism behind the old "confirmed: broke
  // FB.period app-wide" finding that kept these 4 reports iframe-isolated
  // — verified by reading payables.js's own window.__fbFlags assignment
  // and finding no merge anywhere in the 4 reports' scripts.
  window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(localeFor(jurisdiction))} });
  var VR_ROWS = ${J(rowsData)};
  var VR_ORIGIN_GLYPHS = ${J(originGlyphs)};
  var VR_HAS_STATUS = ${hasStatus ? 'true' : 'false'};
  var REPORT_START = ${J(start || '')};
  var REPORT_END = ${J(end || '')};

  function drillHref(b) {
    var extra = '';
    if (REPORT_START) extra += '&rpt_start=' + encodeURIComponent(REPORT_START);
    if (REPORT_END) extra += '&rpt_end=' + encodeURIComponent(REPORT_END);
    if (b.bill_id) {
      return '/' + COMPANY + '/bill/' + encodeURIComponent(b.bill_id) + '?from=voucher-register' + extra;
    }
    return '/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(b.batch_id) + '&from=voucher-register' + extra;
  }

  // Related (2026-12-10, replaces Status): only the other voucher's number
  // of a reversal pair, as a link; the direction ("Reverses 00014" /
  // "Reversed by 00016") is the cell's hover text (the field value — the
  // list's cut wrapper titles the cell with it). No reversal in range → no
  // column (VR_HAS_STATUS).
  function relatedDisplay(v, row) {
    var id = row.reverses || row.reversed_by;
    if (!id) return '';
    var ref = row.reverses ? (row.reverses_ref || fbT('the original')) : (row.reversed_by_ref || fbT('its reversal'));
    return '<a class="rev-link" href="/' + COMPANY + '/journal/voucher?batch=' + encodeURIComponent(id) + '&from=voucher-register" target="_parent">' + esc(ref) + '</a>';
  }

  function amtDisplay(v) {
    var n = Number(v || 0);
    if (!n) return '';
    return FB.util.fmtAmt(n);
  }

  var vrList = FB.list.create({
    keysId: 'voucher-register',
    noActions: true,
    // De-iframe migration (2026-09-16) — see buildGL's identical comment.
    active: function () { var el = document.getElementById('vr-body'); return !!el && el.offsetParent !== null; },
    tbody: 'vr-body',
    companyId: function () { return COMPANY; },
    canAdd: false,
    editable: function () { return false; },
    same: function () { return true; },
    validate: function () { return null; },
    columns: [
      { field: 'date', label: fbT('Date'), type: 'text', filterType: 'date', sortable: true,
        display: function (v) { return v ? '<span style="white-space:nowrap" title="' + esc(v) + '">' + esc(FB.util.fmtDate(v)) + '</span>' : '<span class="pe-ro">—</span>'; } },
      { field: 'journal', label: fbT('Journal #voucher series'), type: 'text', filterType: 'text', sortable: true, hint: 'journal' },
      { field: 'reference', label: fbT('Doc No'), type: 'text', filterType: 'text', sortable: true },
      { field: 'description', label: fbT('Description'), type: 'text', filterType: 'text', sortable: true,
        display: function (v) { return v ? esc(v) : '<span class="pe-ro">—</span>'; } },
      { field: 'total_debit', label: fbT('Amount'), type: 'number', filterType: 'amount', sortable: true, align: 'right',
        display: amtDisplay },
    ].concat(VR_HAS_STATUS ? [
      { field: 'related', label: fbT('Related'), type: 'text', filterType: 'text', sortable: true, cut: true,
        display: relatedDisplay },
    ] : []).concat([
      // Where the voucher came from (2026-12-10): filter on it to see, e.g.,
      // everything the agent proposed.
      { field: 'origin', label: fbT('Origin'), type: 'text', filterType: 'list', sortable: true,
        // Icon only; the origin's name on hover (2026-12-10).
        display: function (v) { return v ? '<span title="' + esc(v) + '" aria-label="' + esc(v) + '">' + (VR_ORIGIN_GLYPHS[v] || esc(v)) + '</span>' : ''; } },
    ]),
    list: {
      fetch: function () { return Promise.resolve(VR_ROWS); },
      map: function (r) { return Object.assign({}, r, { _key: r.batch_id }); }
    },
    // Enter opens the entry (2026-12-09). The old wiring set data-href on
    // the rows once after load and listened for Enter on the tbody; the
    // list re-renders its rows (so the links were gone) and its cursor is
    // not DOM focus (so Enter never reached the tbody) — no row opened.
    openRow: function (row) { vrGo(drillHref(row)); },
    onChrome: function () {}
  });
  function vrGo(href) { if (window.fbNavigate) fbNavigate(href); else window.location.href = href; }
  function vrRowOf(tr) { var key = tr && tr.getAttribute('data-key'); return VR_ROWS.filter(function (r) { return String(r.batch_id) === key; })[0]; }

  vrList.load().then(function () {
    var body = document.getElementById('vr-body');
    if (!body) return;
    // Click on a row opens it (mouse parity) — resolved at click time, so
    // it survives sorting and filtering.
    body.addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-key]');
      if (!tr || e.target.closest('a') || e.target.closest('.fb-filter-btn')) return; // rev-links work as links
      var row = vrRowOf(tr);
      if (row) { e.preventDefault(); vrGo(drillHref(row)); }
    });
  });
</script>
</div>
</body>
</html>`;
  return { tableHtml, rows: batches };
}

async function buildCF(query, company, start, end) {
  let jurisdiction = '';
  try {
    const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) jurisdiction = co.jurisdiction || '';
  } catch (_) {}
  const locale = localeFor(jurisdiction);
  const fmt = (n) => _fmt(n, locale);
  const rows = await query(`SELECT * FROM cf(?, ?, ?)`, [company, start, end]);
  let lastSection = null;
  let tableRows = '';
  for (const r of rows) {
    if (r.row_type === 'account' && r.section !== lastSection) {
      const sectionLabel = r.section === 'NonCash' ? T('Non-cash Activities (IAS 7.43)') : r.section === 'Unclassified' ? T('Unclassified: set a cash flow category (Accounting → Chart of Accounts)') : L(r.section);
      tableRows += `<tr class="section-header"><td colspan="3">${sectionLabel}</td></tr>`;
      lastSection = r.section;
    }
    const cls = r.row_type + (r.amount == 0 && r.row_type === 'account' ? ' zero' : '');
    const code = r.account_code || '';
    const name = r.row_type === 'total' ? `<strong>${L(r.account_name)}</strong>` : (r.account_code ? E(r.account_name) : L(r.account_name));
    const codeCell = code
      ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, r.account_name)}">${E(code)}</a>`
      : code;
    tableRows += `<tr class="${cls}"><td>${codeCell}</td><td>${name}</td><td class="num">${fmt(r.amount)}</td></tr>`;
  }
  const tableHtml = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th><th class="num">${T('Amount')}</th></tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;
  return { tableHtml, rows };
}

async function buildSCE(query, company, start, end) {
  let jurisdiction = '';
  try {
    const [co] = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) jurisdiction = co.jurisdiction || '';
  } catch (_) {}
  const locale = localeFor(jurisdiction);
  const fmt = (n) => _fmt(n, locale);
  const rows = await query(`SELECT * FROM sce(?, ?, ?)`, [company, start, end]);
  let tableRows = rows.map(r => `<tr class="account">
    <td>${r.account_code ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(r.account_code)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(r.account_code, r.account_name)}">${E(r.account_code)}</a>` : ''}</td><td>${E(r.account_name)}</td>
    <td class="num">${fmt(r.opening_balance)}</td>
    <td class="num">${fmt(r.movements)}</td>
    <td class="num">${fmt(r.closing_balance)}</td>
  </tr>`).join('');
  const totOpen  = rows.reduce((s, r) => s + parseFloat(r.opening_balance || 0), 0);
  const totMvt   = rows.reduce((s, r) => s + parseFloat(r.movements       || 0), 0);
  const totClose = rows.reduce((s, r) => s + parseFloat(r.closing_balance || 0), 0);
  tableRows += `<tr class="total"><td></td><td><strong>${T('TOTAL')}</strong></td>
    <td class="num">${fmt(totOpen)}</td>
    <td class="num">${fmt(totMvt)}</td>
    <td class="num">${fmt(totClose)}</td>
  </tr>`;
  const tableHtml = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Account')}</th>
      <th class="num">${T('Opening')}</th><th class="num">${T('Movements')}</th><th class="num">${T('Closing')}</th></tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;
  return { tableHtml, rows };
}

async function buildIntegrity(query, company, start, end) {
  // P2-1: Resolve closing + RE accounts from jurisdiction pack, fallback to COA.
  let closingAccount = null;
  let reAccount = null;
  let jurisdiction = '';
  try {
    const coRows = await query(
      `SELECT jurisdiction FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn FROM companies WHERE company_id = ?) WHERE rn = 1`,
      [company]
    );
    if (coRows.length) {
      jurisdiction = coRows[0].jurisdiction || '';
      const { closingConfigFor } = require('../api/src/jurisdiction-packs');
      const cfg = closingConfigFor(coRows[0].jurisdiction);
      if (cfg) { closingAccount = cfg.closingAccount; reAccount = cfg.retainedEarningsAccount; }
    }
  } catch (e) { /* require may not resolve in all contexts — fallback below */ }
  const fmt = (n) => _fmt(n, localeFor(jurisdiction));
  // Fallback: discover closing account from COA
  if (!closingAccount) {
    const acctRows = await query(`SELECT account_code FROM accounts WHERE company_id = ? AND account_type = 'Closing' LIMIT 1`, [company]);
    if (acctRows.length) closingAccount = acctRows[0].account_code;
  }
  // Fallback: discover RE account from COA (Equity, not share capital)
  if (!reAccount) {
    const reRows2 = await query(`SELECT account_code FROM accounts WHERE company_id = ? AND account_type = 'Equity' AND account_subtype = 'Equity' AND account_name NOT LIKE '%Share Capital%' ORDER BY account_code LIMIT 1`, [company]);
    if (reRows2.length) reAccount = reRows2[0].account_code;
  }

  const rows1 = await query(`SELECT * FROM integrity(?, ?, ?)`, [company, start, end]);
  const rows2 = await query(`SELECT * FROM integrity_extended(?, ?, ?, ?)`, [company, start, end, closingAccount]);
  const allChecks = [...rows1, ...rows2];

  // The result not yet closed to equity (db/macros.sql unclosed_result) —
  // the BS Balance check includes it in SQL now; an open year's P&L vs
  // Closing Entry mismatch is expected until the closing entry is posted.
  const [niRow] = await query(`SELECT unclosed_result(?, ?) AS ni`, [company, end]).catch(() => [{ ni: 0 }]);
  const netIncome = Number(niRow?.ni || 0);
  for (const check of allChecks) {
    if (check.check_name === 'P&L vs Closing Entry' && check.status === 'FAIL' && Math.abs(netIncome) > 0.005) {
      check.status = 'WARN';
      check.detail = check.detail + ' — unallocated, closing entry not yet posted';
    }
  }

  const statusColor = s => s === 'OK' ? '#2d8a2d' : s === 'WARN' ? '#cc7700' : '#cc2222';
  let tableRows = allChecks.map(r =>
    `<tr class="account">
      <td>${L(r.check_name)}</td>
      <td style="color:${statusColor(r.status)};font-weight:700">${r.status}</td>
      <td>${D(r.detail)}</td>
    </tr>`
  ).join('');

  const reRows = await query(`SELECT * FROM re_rollforward(?, ?, ?)`, [company, closingAccount, reAccount]);
  let reTable = '';
  if (reRows.length) {
    const dateStr = d => new Date(d).toISOString().slice(0, 10);
    const reHtml = reRows.map(r => {
      const contColor = r.pl_close_status === 'OK' ? '#2d8a2d' : '#cc2222';
      return `<tr class="account">
        <td>${E(r.period_name)}</td>
        <td style="white-space:nowrap">${dtRange(dateStr(r.start_date), dateStr(r.end_date))}</td>
        <td class="num">${fmt(r.opening_re)}</td>
        <td class="num">${fmt(r.pl_net)}</td>
        <td class="num">${fmt(r.closing_entry)}</td>
        <td class="num">${r.noncash_adj ? fmt(r.noncash_adj) : '—'}</td>
        <td class="num">${fmt(r.closing_re)}</td>
        <td style="color:${contColor};font-weight:700;text-align:center">${r.pl_close_status}</td>
      </tr>`;
    }).join('');
    reTable = `
      <h3 style="margin:24px 0 8px;font-size:11pt">${T('Retained Earnings Roll-Forward')}</h3>
      <table>
        <thead><tr><th>${T('Period')}</th><th>${T('Dates')}</th>
          <th class="num">${T('Opening RE')}</th><th class="num">${T('P&L Net')}</th>
          <th class="num">${T('Closing Entry')}</th><th class="num">${T('Non-cash Adj')}</th><th class="num">${T('Closing RE')}</th>
          <th style="text-align:center">${T('Status')}</th></tr></thead>
        <tbody>${reHtml}</tbody>
      </table>`;
  }

  const tableHtml = `
    <table>
      <thead><tr><th>${T('Check')}</th><th>${T('Status')}</th><th>${T('Detail')}</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
    ${reTable}`;

  return { tableHtml, rows: allChecks };
}

/** Payables → Aging, and Receivables → Aging with `customers`: the same table over the other side's documents. */
async function buildAging(query, company, end, { customers = false } = {}) {
  const title = customers ? T('AR Aging') : T('AP Aging'), who = customers ? T('Customer') : T('Vendor');
  let companyName = company;
  let jurisdiction = '';
  let homeCurrency = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction, currency FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; homeCurrency = co.currency || ''; }
  } catch (_) {}

  const asOf = end;
  const tableHtml = `<!DOCTYPE html>
<html lang="${_lang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — freeBooks</title>
<link rel="stylesheet" href="/public/common.css?v=${_assetV('common.css')}">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* White card on gray page, same reasoning as htmlPage()'s own copy of
     this comment above (QBO/Xero benchmark). */
  body { font-family: 'Inter', Arial, sans-serif; font-size: 10pt; color: #1a1a1a; background: var(--bg, #f2f4f7); padding: 24px; }
  .page { max-width: min(94vw, 1600px); margin: 0; padding: 24px 32px; background: var(--surface, #fff); border-radius: 8px; box-shadow: 0 1px 3px rgba(16,24,40,.1); }
  .header { border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 24px; }
  /* On-screen this repeats page/tab chrome the app already shows (company,
     period) — hidden here, restored for print/PDF, since PDF export opens
     this exact standalone document raw (ia-restructure-3-spec.md §6.2). */
  .header { display: none; }
  @media print {
    .header { display: block; }
    body { background: #fff; padding: 0; }
    .page { background: #fff; box-shadow: none; border-radius: 0; }
  }
  .company { font-size: 16pt; font-weight: 700; }
  .report-title { font-size: 13pt; color: #444; margin-top: 4px; }
  .period { font-size: 10pt; color: #666; margin-top: 2px; }
  /* Same sticky/border-collapse bug fix as buildGL's identical comment. */
  table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 10pt; margin-top: 4px; }
  /* Sticky header backing: common.css's shared rule paints it gray
     (var(--bg), correct on an ordinary gray page) — re-declared white to
     match this report's own card, same reasoning as buildGL's th rule. */
  th { text-align: right; font-size: 9pt; color: #555; text-transform: uppercase; border-bottom: 2px solid #ccc; padding: 6px 8px; }
  /* Same specificity fix as buildGL's identical comment — a bare 'th'
     selector can't beat common.css's .edit-table thead th (0,1,2). */
  /* owner, 2026-09-17: three targeted fixes for the sticky-header
     scroll-ghosting bug (border-collapse, forced compositing layer, tr-
     level sticky in common.css) didn't resolve it, so rather than keep
     guessing at the render bug itself, physically extend the header's
     opaque area upward past wherever the ghosting appears. A solid
     (0-blur, 0-spread) box-shadow is pure paint, not layout — it can't
     push other content around, and the scroll container's own overflow
     clipping means it can never spill out above the actual visible
     scroll area, so this can only ever cover the gap, not create a new
     visual bug elsewhere. */
  .edit-table thead th { background: var(--surface, #fff); box-shadow: 0 -200px 0 0 var(--surface, #fff); }
  th:first-child { text-align: left; }
  td { padding: 6px 8px; border-bottom: 1px solid #f0f0f0; text-align: right; }
  td:first-child { text-align: left; }
  tr.total-row td { font-weight: 700; border-top: 3px solid #1a1a1a; background: #f8f8f8; }
  .col-90plus { color: #cc2222; font-weight: 600; }
  /* Child rows: bill detail under a vendor */
  tr[data-child-of] td { font-size: 9pt; color: #555; background: #fafafa; padding: 4px 8px; }
  tr[data-child-of] td:first-child { padding-left: 24px; text-align: left; }
  tr[data-child-of][data-href] { cursor: pointer; }
  tr[data-child-of][data-href]:hover td { background: #f0f4ff; }
  tr[data-child-of] td.col-90plus { color: #cc2222; }
  /* FB.list keyboard-focus in the iframe (2026-09-11: converged onto the
     same translucent tint as the rest of the app, common.css — was a solid
     navy fill forcing td text to white, plus a lightened pink variant of
     .col-90plus's red just to stay legible on top of it; a tint this light
     needs neither, .col-90plus's normal red already reads fine underneath). */
  tr.nav-row-focus:not(.row-editing) > td {
    background: rgba(61, 100, 148, 0.18) !important; outline: none;
  }
  /* FB.list fold caret */
  .fb-fold { display: inline-block; width: 14px; cursor: pointer; opacity: 0.6; font-size: 11px; }
  .fb-fold:hover { opacity: 1; }
  .footer { margin-top: 24px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 9pt; color: #888; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="company">${E(companyName)}</div>
    <div class="report-title">${title}</div>
    <div class="period">${T('As of {date}', { date: dt(asOf) })}</div>
  </div>
  <div class="table-wrap">
    <table class="edit-table">
      <thead>
        <tr>
          <th data-field="partner_name" style="text-align:left">${who}</th>
          <th data-field="current" class="num">${T('Current')}</th>
          <th data-field="1_30" class="num">${T('1–30 days')}</th>
          <th data-field="31_60" class="num">${T('31–60 days')}</th>
          <th data-field="61_90" class="num">${T('61–90 days')}</th>
          <th data-field="90plus" class="num col-90plus">${T('90+ days')}</th>
          <th data-field="total" class="num">${T('Total')}</th>
        </tr>
      </thead>
      <tbody id="ap-body"></tbody>
      <tfoot id="ap-foot"></tfoot>
    </table>
  </div>
  <div class="footer">${T('Generated: {date}', { date: dt(new Date()) })} · freeBooks</div>
<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-list.js?v=${_assetV('fb-list.js')}"></script>
<script>
  var COMPANY = ${J(company)};
  // Jurisdiction-aware number formatting (docs/UI.md — negative numbers,
  // decimals, thousands separators): FB.util.fmtAmt reads this — this
  // page's own fmt() was hardcoded to 'en-US' until 2026-09-15.
  // De-iframe migration (2026-09-16): merge, never replace — when this
  // script runs embedded in a host page (reports-hub.js/payables.js), the
  // host has already set window.__fbFlags with vatRegistered/fxTracking/
  // baseCurrency/etc; a bare replacement here wiped all of that out from
  // the moment this report loaded onward, corrupting the HOST page's own
  // VAT-column/FX-column visibility logic for the rest of the session.
  // This was the actual mechanism behind the old "confirmed: broke
  // FB.period app-wide" finding that kept these 4 reports iframe-isolated
  // — verified by reading payables.js's own window.__fbFlags assignment
  // and finding no merge anywhere in the 4 reports' scripts.
  window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(localeFor(jurisdiction))} });
  var AS_OF   = ${J(asOf)};
  var HOME    = ${J(homeCurrency)};
  var DOC_PAGE = '/' + COMPANY + '/${customers ? 'invoice' : 'bill'}/', FROM = '?from=${customers ? 'ar' : 'ap'}-aging';
  var DOC_LIST = '/' + COMPANY + '/${customers ? 'receivables?tab=invoices&invoiceIds=' : 'payables?tab=bills&billIds='}';

  function fmt(n) {
    if (!n || n === 0) return '';
    return FB.util.fmtAmt(Number(n));
  }

  // Group rows into vendor parents with bills as children.
  // Each vendor row carries computed bucket totals + _bills array.
  function groupByVendor(rows) {
    var vendors = {};
    var order = [];
    rows.forEach(function(r) {
      var name = r.partner_name || '(unknown)';
      if (!vendors[name]) {
        vendors[name] = {
          _key: name, _bills: [],
          partner_name: name,
          current: 0, '1_30': 0, '31_60': 0, '61_90': 0, '90plus': 0, total: 0
        };
        order.push(name);
      }
      var v = vendors[name];
      // Company currency: a supplier's bills can be in several.
      var bal = Number(r.balance_due_home || 0);
      v[r.bucket] = (v[r.bucket] || 0) + bal;
      v.total += bal;
      v._bills.push(r);
    });
    return order.sort().map(function(name) { return vendors[name]; });
  }

  // childRowHtml: one <td> per parent column, same order (7 columns).
  // Child rows get no fold caret (framework only prepends it to parent
  // rows). The first cell carries a padding-left nesting cue.
  function childRowHtml(parent, bill, idx) {
    var label = bill.vendor_ref || (bill.date ? FB.util.fmtDate(bill.date) : '') || String(bill.bill_id || '').slice(0, 8);
    if (bill.doc_type === 'credit_note') label = fbT('Credit note {ref}', { ref: label });
    if (bill.doc_type === 'invoice') label = fbT('Invoice {number}', { number: label });
    if (bill.doc_type === 'overpayment') label = fbT('Paid too much {date}', { date: FB.util.fmtDate(bill.date) });
    var bal = Number(bill.balance_due_home || 0);
    // A bill in another currency also shows its own open amount.
    if (bill.currency && bill.currency !== HOME) label += ' · ' + fmt(bill.balance_due) + ' ' + bill.currency;
    var html = '<td data-doc="' + esc(bill.doc_type === 'overpayment' ? '' : bill.bill_id || '') + '">' + esc(label) + '</td>';
    html += '<td>' + (bill.bucket === 'current' ? fmt(bal) : '') + '</td>';
    html += '<td>' + (bill.bucket === '1_30'    ? fmt(bal) : '') + '</td>';
    html += '<td>' + (bill.bucket === '31_60'   ? fmt(bal) : '') + '</td>';
    html += '<td>' + (bill.bucket === '61_90'   ? fmt(bal) : '') + '</td>';
    html += '<td' + (bill.bucket === '90plus' ? ' class="col-90plus"' : '') + '>' + (bill.bucket === '90plus' ? fmt(bal) : '') + '</td>';
    html += '<td>' + fmt(bal) + '</td>';
    return html;
  }

  var vendorRows = [];

  var agingList = FB.list.create({
    noActions: true,
    keysId: '${customers ? 'ar' : 'ap'}-aging',
    // De-iframe migration (2026-09-16) — see buildGL's identical comment.
    active: function () { var el = document.getElementById('ap-body'); return !!el && el.offsetParent !== null; },
    tbody: 'ap-body',
    companyId: function () { return COMPANY; },
    canAdd: false,
    editable: function () { return false; },
    deletable: function () { return false; },
    same: function () { return true; },
    validate: function () { return null; },
    tree: true,
    // Enter on a vendor row opens Payables → Bills pinned to that vendor's
    // aged bills (same billIds drill-through as AP Control); Space folds.
    // Bill (child) rows keep their own Enter → bill page (extraBindings).
    canOpen: function (vendorRow) { var b = vendorRow._bills || []; return b.length > 0 && b.length <= 300; },
    openRow: function (vendorRow) {
      var ids = (vendorRow._bills || []).map(function (b) { return b.bill_id; }).filter(Boolean);
      window.location.href = DOC_LIST + encodeURIComponent(ids.join(','));
    },
    children: function (vendorRow) { return vendorRow._bills; },
    foldKey: function (row) { return row._key; },
    columns: [
      { field: 'partner_name', label: ${J(who)}, type: 'text', filterType: 'text', sortable: true, hint: 'partner',
        display: function (v) { return v ? esc(v) : ''; } },
      { field: 'current', label: fbT('Current'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
      { field: '1_30', label: fbT('1–30 days'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
      { field: '31_60', label: fbT('31–60 days'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
      { field: '61_90', label: fbT('61–90 days'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
      { field: '90plus', label: fbT('90+ days'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
      { field: 'total', label: fbT('Total'), type: 'number', align: 'right', sortable: true,
        display: function (v) { return fmt(Number(v || 0)); } },
    ],
    childRowHtml: childRowHtml,
    list: {
      fetch: function () {
        return fetch('/api/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: '${customers ? 'invoice' : 'bill'}.aging', companyId: COMPANY, asOfDate: AS_OF })
        }).then(function(r) { return r.json(); }).then(function(res) {
          var rows = res.data || res || [];
          if (!Array.isArray(rows)) rows = [];
          vendorRows = groupByVendor(rows);
          return vendorRows;
        });
      },
      map: function (r) { return Object.assign({}, r, { _key: r._key }); }
    },
    onChrome: function () {},
    // Enter on child rows drills through to the bill. extraBindings prepend
    // to built-ins, so this Enter wins when the focused row is a child
    // (when-guard declines on parent rows → built-in Enter → openRow above).
    extraBindings: function (api) {
      return [
        { key: 'Enter', mode: 'NORMAL', ${customers ? "hint: 'open invoice'" : "hint: 'open bill'"},
          when: function () {
            var d = api.focusedRow();
            return !!(d && d._childOf && d.bill_id && d.doc_type !== 'overpayment');
          },
          run: function () {
            var d = api.focusedRow();
            if (!d || !d.bill_id) return;
            window.location.href = DOC_PAGE + encodeURIComponent(d.bill_id) + FROM;
          }
        }
      ];
    }
  });

  agingList.load().then(function () {
    var body = document.getElementById('ap-body');
    if (!body) return;

    // Render totals row in tfoot
    var totals = { current: 0, '1_30': 0, '31_60': 0, '61_90': 0, '90plus': 0, total: 0 };
    vendorRows.forEach(function(v) {
      ['current','1_30','31_60','61_90','90plus','total'].forEach(function(k) {
        totals[k] += Number(v[k] || 0);
      });
    });
    var footHtml = '<tr class="total-row"><td>' + esc(fbT('Total')) + '</td>'
      + '<td style="text-align:right">' + fmt(totals.current) + '</td>'
      + '<td style="text-align:right">' + fmt(totals['1_30']) + '</td>'
      + '<td style="text-align:right">' + fmt(totals['31_60']) + '</td>'
      + '<td style="text-align:right">' + fmt(totals['61_90']) + '</td>'
      + '<td class="col-90plus" style="text-align:right">' + fmt(totals['90plus']) + '</td>'
      + '<td style="text-align:right">' + fmt(totals.total) + '</td></tr>';
    var foot = document.getElementById('ap-foot');
    if (foot) foot.innerHTML = footHtml;

    // Click on a child row → drill through (mouse parity for the Enter
    // binding above). Delegated on tbody so it survives re-renders. The
    // framework's own click handler sets focus (nav.set) before returning
    // for read-only child rows — no conflict. Fold-caret clicks are
    // stopPropagation'd by the framework, so they don't reach here.
    body.addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-child-of]');
      if (!tr) return;
      if (e.target.closest('.fb-fold')) return;
      var cell = tr.querySelector('td[data-doc]'), docId = cell && cell.getAttribute('data-doc');
      if (docId) { e.preventDefault(); window.location.href = DOC_PAGE + encodeURIComponent(docId) + FROM; }
    });
  }).catch(function(e) {
    var area = document.getElementById('ap-body');
    if (area) area.innerHTML = '<tr><td colspan="7" style="color:#cc2222">' + esc(fbT('Error: {error}', { error: e.message })) + '</td></tr>';
  });
</script>
</div>
</body>
</html>`;
  return { tableHtml, rows: [] };
}

// ── AP Control Reconciliation (P2-3) ────────────────────────────────────────
async function buildApControl(query, company, _start, end) {
  let companyName = company;
  let jurisdiction = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; }
  } catch (_) {}
  const fmt = (n) => _fmt(n, localeFor(jurisdiction));

  let rows = [];
  try {
    rows = await query(`SELECT * FROM ap_control(?, ?)`, [company, end]);
  } catch (_) {
    // macro not available — render zero state
  }

  // Zero rows stay permanent: render one row with all zeros and status OK
  if (!rows || rows.length === 0) {
    rows = [{
      ap_account: '',
      account_name: '',
      gl_balance: 0,
      subledger_balance: 0,
      difference: 0,
      status: 'OK',
      bill_count: 0,
      posted_total: 0,
      paid_total: 0,
    }];
  }

  // Bills backing bill_count/posted_total/paid_total, per account — same
  // WHERE clause as ap_control()'s subledger_side CTE (db/macros.sql), so
  // "Bills (N)" / "Posted" / "Paid" can drill through to exactly the bills
  // each number was built from, not just a same-shaped re-query that could
  // drift from the macro over time.
  const billIdsByAccount = {};
  try {
    const billRows = await query(
      `SELECT ap_account, bill_id FROM bills_open_at(?, ?)`,
      [company, end]
    );
    for (const b of billRows) {
      (billIdsByAccount[b.ap_account] || (billIdsByAccount[b.ap_account] = [])).push(b.bill_id);
    }
  } catch (_) {}

  // Capped defensively — an id-per-bill URL stops being a reasonable link
  // long before any real account gets here; falls back to a plain number.
  const MAX_DRILL_BILLS = 300;
  function drillLink(basePathAndQuery, account, label) {
    const ids = billIdsByAccount[account] || [];
    if (!ids.length || ids.length > MAX_DRILL_BILLS) return label;
    const href = `${basePathAndQuery}&billIds=${encodeURIComponent(ids.join(','))}`;
    return `<a class="doc-link" href="${href}" target="_parent">${label}</a>`;
  }
  // Bills/Posted are the bill records themselves; Paid is a sum of payment
  // amounts, so it drills to the Bank page's Payments tab (the record it was
  // actually built from) rather than to Bills.
  function billsLink(account, label) { return drillLink(`/${encodeURIComponent(company)}/payables?tab=bills`, account, label); }
  function paidLink(account, label) { return drillLink(`/${encodeURIComponent(company)}/bank?tab=payments`, account, label); }

  const statusColor = { OK: '#2d8a2d', WARN: '#cc7700', FAIL: '#cc2222' };

  const tableRows = rows.map((r) => {
    const status = r.status || 'OK';
    const color = statusColor[status] || '#1a1a1a';
    const code = r.ap_account || '';
    const acctOpenTag = code
      ? `<a class="doc-link" href="/${encodeURIComponent(company)}/journal?t=gl&account=${encodeURIComponent(code)}&end=${encodeURIComponent(end)}" target="_parent" title="${acctTitle(code, r.account_name)}">`
      : '';
    const codeCell = code ? `${acctOpenTag}${E(code)}</a>` : '';
    const nameCell = (code && r.account_name) ? `${acctOpenTag}${E(r.account_name)}</a>` : E(r.account_name);
    return `<tr>
      <td>${codeCell}</td>
      <td>${nameCell}</td>
      <td class="num">${fmt(Math.round(Number(r.gl_balance || 0)))}</td>
      <td class="num">${fmt(Math.round(Number(r.subledger_balance || 0)))}</td>
      <td class="num">${fmt(Math.round(Number(r.difference || 0)))}</td>
      <td style="color:${color};font-weight:600">${status}</td>
      <td class="num">${billsLink(code, Number(r.bill_count || 0))}</td>
      <td class="num">${billsLink(code, fmt(Math.round(Number(r.posted_total || 0))))}</td>
      <td class="num">${paidLink(code, fmt(Math.round(Number(r.paid_total || 0))))}</td>
    </tr>`;
  }).join('');

  // Cash method (cash-method spec §9): approved bills not booked yet are not
  // in the GL, so they're not in the comparison — listed under the table.
  const unbookedCount = rows.reduce((t, r) => t + Number(r.unbooked_count || 0), 0);
  const unbookedTotal = rows.reduce((t, r) => t + Number(r.unbooked_total || 0), 0);
  let tableHtml = `<table id="ap-control-table">
    <thead><tr>
      <th>${T('AP Account')}</th><th>${T('Account Name')}</th>
      <th class="num">${T('GL Balance')}</th><th class="num">${T('Subledger')}</th>
      <th class="num">${T('Diff')}</th><th>${T('Status')}</th>
      <th class="num">${T('Bills')}</th><th class="num">${T('Posted')}</th><th class="num">${T('Paid')}</th>
    </tr></thead>
    <tbody>${tableRows}</tbody>
  </table>` + (unbookedCount ? `<p class="ap-unbooked" style="margin-top:10px;font-size:0.8125rem">${Tn('Not yet booked (cash method): {n} bill, {amount} — booked when paid, or at year end.|Not yet booked (cash method): {n} bills, {amount} — booked when paid, or at year end.', unbookedCount, { amount: fmt(Math.round(unbookedTotal)) })}</p>` : '');

  // Cellular keyboard nav (2026-09-16): j/k move between AP accounts, h/l
  // move between a row's drill-through links (account code/name → GL,
  // Bills/Posted → Bills, Paid → Bank Payments), Enter/i activates whichever
  // link is under the cursor — mouse-click parity per cell, not just per
  // row. FB.form (not FB.list) because the unit of navigation here is the
  // individual <a>, not the row as a whole — a row can carry up to 5
  // independent destinations. Appended into tableHtml (not htmlPage's own
  // template) so these <script> tags land inside the '.page' div either way
  // this renders — standalone (/report?type=ap-control) or embedded in
  // Payables' Control tab (payables.js's loadReportEmbed keeps the '.page'
  // wrapper via pageEl.outerHTML) — '.page' is what gets extracted/executed
  // in both cases (reports/render.js's de-iframe migration, 2026-09-16).
  tableHtml += `
<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-form.js?v=${_assetV('fb-form.js')}"></script>
<script>
  window.__fbFlags = Object.assign(window.__fbFlags || {}, { jurisdiction: ${J(jurisdiction)}, numberLocale: ${J(localeFor(jurisdiction))} });
  var apControlForm = FB.form.create({
    formId: 'ap-control',
    readOnly: true, // no edit verbs; the link underline cursor is per cell now (fb-form.js)
    active: function () {
      var el = document.getElementById('ap-control-table');
      return !!el && el.offsetParent !== null;
    },
    // Payables' own Bills/Vendors/Aging/Control tab strip would otherwise
    // make fb-form.js's blanket "tabbed page → h/l belongs to the tabs"
    // rule strip these bindings outright — but Control's whole point here
    // is per-cell h/l between its drill-through links, so it opts out.
    cellNavOwnsHL: true,
    zones: [{
      id: 'rows',
      rows: function () {
        var t = document.getElementById('ap-control-table');
        return t ? Array.prototype.slice.call(t.querySelectorAll('tbody tr')) : [];
      },
      cells: function (rowEl) { return Array.prototype.slice.call(rowEl.querySelectorAll('a.doc-link')); }
    }]
  });
</script>`;

  const html = htmlPage(T('AP Control Reconciliation'), companyName, T('As of {date}', { date: dt(end) }), tableHtml, { wide: true });
  return { tableHtml: html, rows };
}

// ── AR Control: open customer invoices against the receivables accounts ─────
async function buildArControl(query, company, end) {
  const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
  const fmt = (n) => _fmt(Number(n || 0), localeFor((co && co.jurisdiction) || '')), here = `/${encodeURIComponent(company)}`;
  const rows = await query(`SELECT * FROM ar_control(?, ?)`, [company, end]), ids = {};
  for (const o of await query(`SELECT o.ar_account, o.invoice_id FROM invoices_open_at(?, ?) o JOIN invoices i ON i.invoice_id = o.invoice_id WHERE i.company_id = ? AND i.booked_at <= CAST(? AS DATE)`, [company, end, company, end])) (ids[o.ar_account] = ids[o.ar_account] || []).push(o.invoice_id);
  const color = { OK: '#2d8a2d', WARN: '#cc7700', FAIL: '#cc2222' };
  const link = (href, text, title) => `<a class="doc-link" href="${E(href)}" target="_parent"${title ? ` title="${title}"` : ''}>${text}</a>`;
  const body = rows.map((r) => {
    const code = r.ar_account || '', gl = `${here}/journal?t=gl&account=${encodeURIComponent(code)}&end=${encodeURIComponent(end)}`, own = ids[code] || [], n = Number(r.invoice_count);
    return `<tr><td>${link(gl, E(code), acctTitle(code, r.account_name))}</td><td>${E(r.account_name)}</td>
      <td class="num">${fmt(r.gl_balance)}</td><td class="num">${fmt(r.subledger_balance)}</td><td class="num">${fmt(r.difference)}</td>
      <td style="color:${color[r.status]};font-weight:600">${r.status}</td>
      <td class="num">${own.length && own.length <= 300 ? link(`${here}/receivables?tab=invoices&invoiceIds=${encodeURIComponent(own.join(','))}`, n) : n}</td>
      <td class="num">${fmt(r.without_invoice)}</td></tr>`;
  }).join('') || `<tr><td colspan="8">${T('No invoices have been issued.')}</td></tr>`;
  const note = (text) => `<p style="margin-top:10px;font-size:0.8125rem">${text}</p>`;
  const waiting = rows.reduce((x, r) => x + Number(r.unbooked_count), 0), waitingSum = rows.reduce((x, r) => x + Number(r.unbooked_total), 0);
  const notes = [];
  if (rows.some((r) => r.status === 'WARN')) notes.push(T('The difference was brought in with a SIE file, for invoices made in another program. It goes away as those are paid and booked on the same account.'));
  if (rows.some((r) => r.status === 'FAIL')) notes.push(T('Something is booked on the account without an invoice, often a customer’s payment entered as a voucher. Open the account to find it; undo it and record the payment on the invoice.'));
  if (waiting) notes.push(Tn('Not yet booked (cash method): {n} invoice, {amount} — booked when paid, or at year end.|Not yet booked (cash method): {n} invoices, {amount} — booked when paid, or at year end.', waiting, { amount: fmt(waitingSum) }));
  const table = `<table id="ar-control-table"><thead><tr><th>${T('AR Account')}</th><th>${T('Account Name')}</th><th class="num">${T('GL Balance')}</th><th class="num">${T('Open invoices')}</th>
    <th class="num">${T('Diff')}</th><th>${T('Status')}</th><th class="num">${T('Invoices')}</th><th class="num">${T('Without an invoice')}</th></tr></thead><tbody>${body}</tbody></table>${notes.map(note).join('')}${controlKeys('ar-control')}`;
  return { tableHtml: htmlPage(T('AR Control Reconciliation'), (co && co.company_name) || company, T('As of {date}', { date: dt(end) }), table, { wide: true }), rows };
}
/** The keys on a control table: j/k between accounts, h/l between a row's links, Enter opens. */
function controlKeys(id) {
  return `
<script src="/locales/active.js"></script>
<script src="/public/fb-core.js?v=${_assetV('fb-core.js')}"></script>
<script src="/public/fb-form.js?v=${_assetV('fb-form.js')}"></script>
<script>
  FB.form.create({
    formId: '${id}', readOnly: true, cellNavOwnsHL: true,
    active: function () { var el = document.getElementById('${id}-table'); return !!el && el.offsetParent !== null; },
    zones: [{ id: 'rows',
      rows: function () { var t = document.getElementById('${id}-table'); return t ? Array.prototype.slice.call(t.querySelectorAll('tbody tr')) : []; },
      cells: function (rowEl) { return Array.prototype.slice.call(rowEl.querySelectorAll('a.doc-link')); } }]
  });
</script>`;
}

// ── Report type dispatch ──────────────────────────────────────────────────────
const REPORT_TITLES = {
  pl: 'Profit & Loss',
  'pl-centers': 'Profit & Loss by center',
  bs: 'Balance Sheet',
  tb: 'Trial Balance',
  gl: 'General Ledger',
  journal: 'Journal',
  'voucher-register': 'Voucher Register',
  cf: 'Cash Flow Statement',
  sce: 'Statement of Changes in Equity',
  integrity: 'Integrity Checks',
  'ap-control': 'AP Control Reconciliation',
  'ar-control': 'AR Control Reconciliation',
};

async function buildReport(query, company, reportType, startDate, endDate, opts = {}) {
  switch (reportType) {
    case 'pl':        return buildPL(query, company, startDate, endDate, opts);
    case 'pl-centers': return buildPLCenters(query, company, startDate, endDate, opts);
    case 'bs':        return buildBS(query, company, startDate, endDate, opts);
    case 'tb':        return buildTB(query, company, startDate, endDate);
    case 'gl':        return buildGL(query, company, startDate, endDate, opts.account, opts.center);
    case 'journal':          return buildJournal(query, company, startDate, endDate);
    case 'voucher-register': return buildVoucherRegister(query, company, startDate, endDate);
    case 'cf':        return buildCF(query, company, startDate, endDate);
    case 'sce':       return buildSCE(query, company, startDate, endDate);
    case 'integrity': return buildIntegrity(query, company, startDate, endDate);
    case 'ap-aging':  return buildAging(query, company, endDate);
    case 'ar-aging':  return buildAging(query, company, endDate, { customers: true });
    case 'ap-control': return buildApControl(query, company, startDate, endDate);
    case 'ar-control': return buildArControl(query, company, endDate);
    default:          throw new Error(`Unknown report type: ${reportType}`);
  }
}

// ── renderReport ──────────────────────────────────────────────────────────────
/**
 * Render a single-period report.
 *
 * @param {Function} query  async (sql, params[]) => rows[]
 * @param {string}   company
 * @param {string}   reportType  pl|bs|tb|gl|journal|cf|sce|integrity
 * @param {string}   startDate   YYYY-MM-DD
 * @param {string}   endDate     YYYY-MM-DD
 * @returns {{ html: string, csv: string, filename: string }}
 */
async function renderReport(query, company, reportType, startDate, endDate, opts = {}) {
  const title = T(REPORT_TITLES[reportType] || reportType);
  const { tableHtml, rows } = await buildReport(query, company, reportType, startDate, endDate, opts);

  // If builder returned a full self-contained page, use it directly (skip htmlPage wrapper)
  if (tableHtml && tableHtml.trimStart().startsWith('<!DOCTYPE')) {
    const csvOut = rows && rows.length ? toCSV(rows) : '';
    const filename = `${reportType}_${startDate}_${endDate}`;
    return { html: tableHtml, csv: csvOut, filename };
  }

  // Get company name
  let companyName = company;
  try {
    // companies is append-versioned (api/src/index.js mergeCompanyRow: a
    // settings edit INSERTs a fresh row, never UPDATEs in place) — without
    // ORDER BY + LIMIT 1, a renamed company silently reads back whichever
    // row the engine happens to return first, not necessarily the current
    // name (found 2026-09-15 fixing the same bare-subquery shape in
    // db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name FROM companies WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`, [company]);
    if (co) companyName = co.company_name;
  } catch (_) {}

  const period = reportType === 'bs' ? T('As at {date}', { date: dt(endDate) }) : dtRange(startDate, endDate);
  // PL/BS/CF/SCE stay reading-width — a handful of narrow amount columns,
  // same convention as printed financial statements in other accounting
  // software (QBO/Xero keep these narrower even where their own transaction
  // lists/registers go full-width). TB, wider (6 columns incl. a long
  // Account-name one), also shares a tab strip with GL/Journal/Voucher
  // Register on the Journal hub page — all of which go wide below — so it
  // goes wide too, for a consistent width across that one tab group.
  const htmlOut = htmlPage(title, companyName, period, tableHtml, { wide: ['integrity', 'tb', 'pl-centers'].includes(reportType) });
  const csvOut  = toCSV(rows);
  const filename = `${reportType}_${startDate}_${endDate}`;

  return { html: htmlOut, csv: csvOut, filename };
}

// ── Date range helpers ────────────────────────────────────────────────────────
/**
 * Generate periods between start and end, stepping by month or year.
 * @param {string} start YYYY-MM-DD
 * @param {string} end   YYYY-MM-DD
 * @param {string} step  'month' | 'year'
 * @returns {{ start: string, end: string, label: string }[]}
 */
function generatePeriods(start, end, step) {
  const periods = [];
  let cur = new Date(start + 'T00:00:00Z');
  const endD = new Date(end + 'T00:00:00Z');

  while (cur <= endD) {
    let periodEnd;
    if (step === 'month') {
      // End of this month
      periodEnd = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 0));
      if (periodEnd > endD) periodEnd = endD;
    } else {
      // End of this year or the provided end
      periodEnd = new Date(Date.UTC(cur.getUTCFullYear(), 11, 31));
      if (periodEnd > endD) periodEnd = endD;
    }

    const pStart = cur.toISOString().slice(0, 10);
    const pEnd   = periodEnd.toISOString().slice(0, 10);
    const label  = step === 'month'
      ? cur.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
      : String(cur.getUTCFullYear());

    periods.push({ start: pStart, end: pEnd, label });

    // Advance cursor
    if (step === 'month') {
      cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
    } else {
      cur = new Date(Date.UTC(cur.getUTCFullYear() + 1, 0, 1));
    }
  }

  return periods;
}

/** A year that isn't one of the company's own (yearColumns, api/src/reports.js) and the four before it. */
function generateYoYPeriods(start, end) {
  const startD = new Date(start + 'T00:00:00Z');
  const endD   = new Date(end   + 'T00:00:00Z');
  const diffDays = (endD - startD) / (864e5);
  if (diffDays < 364 || diffDays > 366) return null; // must be ~1 year

  const periods = [];
  // 5 columns: [current-4, current-3, current-2, current-1, current]
  for (let i = 4; i >= 0; i--) {
    const s = new Date(Date.UTC(startD.getUTCFullYear() - i, startD.getUTCMonth(), startD.getUTCDate()));
    // The last day of a month stays that: 28 or 29 February.
    const last = new Date(+endD + 864e5).getUTCDate() === 1;
    const e = last ? new Date(Date.UTC(endD.getUTCFullYear() - i, endD.getUTCMonth() + 1, 0)) : new Date(Date.UTC(endD.getUTCFullYear() - i, endD.getUTCMonth(), endD.getUTCDate()));
    const from = s.toISOString().slice(0, 10), to = e.toISOString().slice(0, 10);
    periods.push({
      start: from, end: to,
      label: from.slice(5) === '01-01' && to.slice(5) === '12-31' ? to.slice(0, 4) : `${from} – ${to}`,
    });
  }
  return periods;
}

// ── renderComparative ─────────────────────────────────────────────────────────
/**
 * Render a multi-period (comparative) report.
 *
 * @param {Function} query
 * @param {string}   company
 * @param {string}   reportType
 * @param {{ start: string, end: string, label: string }[]} periods
 * @returns {{ html: string, csv: string, filename: string }}
 */
async function renderComparative(query, company, reportType, periods, opts = {}) {
  if (!periods || periods.length === 0) throw new Error('No periods provided for comparative report');

  const title = T(REPORT_TITLES[reportType] || reportType);
  let companyName = company;
  let jurisdiction = '';
  try {
    // v_companies_latest, not the raw table — companies is append-versioned
    // (api/src/index.js mergeCompanyRow: a settings edit INSERTs a fresh
    // row, never UPDATEs in place) — without it, a renamed company silently
    // reads back whichever row the engine happens to return first, not
    // necessarily the current name (found 2026-09-15 fixing the same
    // bare-subquery shape in db/macros.sql's ap_control()).
    const [co] = await query(`SELECT company_name, jurisdiction FROM v_companies_latest WHERE company_id = ?`, [company]);
    if (co) { companyName = co.company_name; jurisdiction = co.jurisdiction || ''; }
  } catch (_) {}
  const fmt = (n) => _fmt(n, localeFor(jurisdiction));

  // Only PL, BS, TB support sensible comparative pivots; others fall back to single period
  const PIVOT_SUPPORTED = ['pl', 'bs', 'cf'];

  if (!PIVOT_SUPPORTED.includes(reportType)) {
    // For GL, journal, cf, sce, integrity: just render the full range
    const startDate = periods[0].start;
    const endDate   = periods[periods.length - 1].end;
    return renderReport(query, company, reportType, startDate, endDate);
  }

  const own = (reportType === 'pl' || reportType === 'bs') && layoutFor(jurisdiction, reportType);
  if (own) {
    const items = await statementItems(query, company, reportType, periods, !!opts.allAccounts);
    const rows = statementRows(own, reportType, items, { lang: _lang(), columns: periods.length, showZero: !!opts.allAccounts });
    const body = statementBody(rows, periods.length, { code: (r) => E(r.code), cell: (r, i) => `<td class="num">${fmt(r.values[i])}</td>` });
    const table = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th>${periods.map((p) => `<th class="num">${E(p.label)}</th>`).join('')}</tr></thead>
    <tbody>${body}</tbody>
  </table>`;
    const csvRows = periods.flatMap((p, i) => statementCsv(rows, (r) => ({ value: Math.round(r.values[i] * 100) / 100 }))
      .map((r) => ({ period: p.label, period_start: p.start, period_end: p.end, account_code: r.account_code, account_name: r.account_name, row_type: r.row_type, value: r.value, line: r.line })));
    return { html: htmlPage(title, companyName, dtRange(periods[0].start, periods[periods.length - 1].end), table, { wide: true }), csv: toCSV(csvRows),
      filename: `${reportType}_${periods[0].start}_${periods[periods.length - 1].end}` };
  }

  // Fetch data for each period
  const periodData = await Promise.all(periods.map(p => buildReport(query, company, reportType, p.start, p.end,
    { allAccounts: !!opts.allAccounts, comparative: true })));

  // Pivot: gather all unique row keys
  // Key = account_code + account_name (or section/row_type for summary rows)
  const valueField = reportType === 'tb' ? 'net_balance'
                   : reportType === 'bs' ? 'balance'
                   : 'amount'; // pl, cf, sce

  // Build a map of rowKey -> { meta, periodValues }
  const rowMap = new Map();

  for (let pi = 0; pi < periodData.length; pi++) {
    const { rows } = periodData[pi];
    for (const r of rows) {
      // The P&L bottom line is named NET PROFIT or NET LOSS by sign: one row
      // across periods, not one per name (2026-12-07; a month with a loss
      // showed its result on a separate row from the profitable months).
      const isNet = reportType === 'pl' && r.row_type === 'total';
      const key = isNet ? 'total||net' : `${r.row_type}||${r.account_code || ''}||${r.account_name || ''}`;
      if (!rowMap.has(key)) {
        rowMap.set(key, { meta: isNet ? { ...r, account_name: 'NET PROFIT / (LOSS)' } : r, values: new Array(periods.length).fill(null) });
      }
      rowMap.get(key).values[pi] = r[valueField];
    }
  }

  // Render comparative HTML table
  const periodHeaders = periods.map(p => `<th class="num">${E(p.label)}</th>`).join('');
  let tableRows = '';
  let lastSection = null;

  let entries = [...rowMap.entries()];
  // Zero rows (BS, P&L): hidden only when zero in EVERY period shown — a
  // row that is zero now but not in an earlier column stays.
  if ((reportType === 'bs' || reportType === 'pl') && !opts.allAccounts) {
    const catKey = reportType === 'bs' ? 'bs_category' : 'section';
    const keep = new Set(hideZeroRows(entries.map(([k, v]) => ({ key: k, row: v.meta, values: v.values })), catKey).map((x) => x.key));
    entries = entries.filter(([k]) => keep.has(k));
    for (const k of [...rowMap.keys()]) if (!keep.has(k)) rowMap.delete(k);   // CSV follows the screen
  }
  if (reportType === 'pl' || reportType === 'cf') {
    entries.sort(([, a], [, b]) => {
      const s1 = (a.meta.sort1 ?? 99) - (b.meta.sort1 ?? 99);
      if (s1 !== 0) return s1;
      return (a.meta.sort2 ?? 99) - (b.meta.sort2 ?? 99);
    });
  }
  if (reportType === 'bs') {
    const typeOrder = { Asset: 0, Equity: 1, Liability: 2 };
    entries.sort(([, a], [, b]) => {
      const tA = typeOrder[a.meta.account_type] ?? 99;
      const tB = typeOrder[b.meta.account_type] ?? 99;
      if (tA !== tB) return tA - tB;
      const totA = a.meta.row_type === 'type_total' ? 1 : 0;
      const totB = b.meta.row_type === 'type_total' ? 1 : 0;
      if (totA !== totB) return totA - totB;
      const catA = a.meta.bs_category || '';
      const catB = b.meta.bs_category || '';
      if (catA < catB) return -1;
      if (catA > catB) return 1;
      const rtOrder = { account: 0, subtotal: 1 };
      const rt = (rtOrder[a.meta.row_type] ?? 0) - (rtOrder[b.meta.row_type] ?? 0);
      if (rt) return rt;
      return String(a.meta.account_code || '\uffff').localeCompare(String(b.meta.account_code || '\uffff'));
    });
  }

  for (const [, { meta: r, values }] of entries) {
    // Section header for PL
    if (reportType === 'pl' && r.row_type === 'account' && r.section !== lastSection) {
      tableRows += `<tr class="section-header"><td></td><td colspan="${1 + periods.length}">${L(r.section)}</td></tr>`;
      lastSection = r.section;
    }
    if (reportType === 'bs' && r.row_type !== 'type_total' && r.account_type !== lastSection) {
      tableRows += `<tr class="section-header"><td></td><td colspan="${1 + periods.length}">${L(r.account_type)}</td></tr>`;
      lastSection = r.account_type;
    }
    if (reportType === 'cf' && r.row_type === 'account' && r.section !== lastSection && !['Net Change','Cash'].includes(r.section)) {
      const cfSecLabel = r.section === 'NonCash' ? T('Non-cash Activities (IAS 7.43)') : r.section === 'Unclassified' ? T('Unclassified: set a cash flow category') : L(r.section);
      tableRows += `<tr class="section-header"><td></td><td colspan="${1 + periods.length}">${cfSecLabel}</td></tr>`;
      lastSection = r.section;
    }

    const cls = r.row_type;
    const code = r.account_code || '';
    const name = (r.row_type === 'total' || r.row_type === 'subtotal' || r.row_type === 'type_total')
      ? `<strong>${L(r.account_name)}</strong>`
      : (code ? E(r.account_name) : L(r.account_name));

    const valCells = values.map(v => `<td class="num">${fmt(v)}</td>`).join('');
    tableRows += `<tr class="${cls}"><td>${E(code)}</td><td>${name}</td>${valCells}</tr>`;
  }

  // BS: append TOTAL EQUITY + LIABILITIES footer row
  if (reportType === 'bs') {
    const eqLiabEntries = entries.filter(([, { meta: r }]) =>
      r.row_type === 'type_total' && /equity|liabilit/i.test(r.account_name));
    const footerCells = periods.map((_, pi) => {
      const sum = eqLiabEntries.reduce((s, [, { values }]) => s + parseFloat(values[pi] || 0), 0);
      return `<td class="num">${fmt(sum)}</td>`;
    }).join('');
    tableRows += `<tr class="total"><td></td><td><strong>${T('TOTAL EQUITY + LIABILITIES')}</strong></td>${footerCells}</tr>`;
  }

  const tableHtml = `<table>
    <thead><tr><th>${T('Code')}</th><th>${T('Description')}</th>${periodHeaders}</tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;

  const periodLabel = dtRange(periods[0].start, periods[periods.length - 1].end);
  const html = htmlPage(title, companyName, periodLabel, tableHtml, { wide: true });

  // CSV: flatten with a Period column
  const csvRows = [];
  for (const [, { meta: r, values }] of rowMap) {
    for (let pi = 0; pi < periods.length; pi++) {
      csvRows.push({
        period: periods[pi].label,
        period_start: periods[pi].start,
        period_end: periods[pi].end,
        account_code: r.account_code || '',
        account_name: r.account_name || '',
        row_type: r.row_type,
        value: values[pi],
      });
    }
  }
  const csv = toCSV(csvRows);
  const filename = `${reportType}_${periods[0].start}_${periods[periods.length - 1].end}`;

  return { html, csv, filename };
}

async function generateFiscalPeriods(query, company) {
  const rows = await query(
    `SELECT period_name, start_date, end_date FROM periods WHERE company_id = ? ORDER BY start_date ASC`,
    [company]
  );
  const toYMD = d => { if (!d) return ''; const dt = (d instanceof Date) ? d : new Date(d); return dt.toISOString().slice(0, 10); };
  return rows.map(p => ({ start: toYMD(p.start_date), end: toYMD(p.end_date), label: p.period_name }));
}

module.exports = { renderReport, renderComparative, generatePeriods, generateYoYPeriods, generateFiscalPeriods, REPORT_TITLES, toCSV, htmlPage, _hideZeroRows: hideZeroRows };
