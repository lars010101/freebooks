'use strict';
/**
 * freeBooks — reading a bank's CSV file (2026-12-26).
 *
 * Banks save these files in different text encodings, with title lines above
 * the header, and with their own column names and date formats. Columns are
 * taken from the header line, wherever it is; a file without one is read as
 * date, description, amount only when its lines really look like that.
 * Otherwise the file is refused (`problem`), never guessed at.
 */
const { parseAmount } = require('./mapping-utils');

/** The file's text: UTF-8 or UTF-16, else Windows-1252 (Latin-1), which is
 *  what older bank and Excel exports use for å, ä and ö. */
function decodeText(buffer) {
  const b = Buffer.from(buffer);
  if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch (e) { return new TextDecoder('windows-1252').decode(b); }
}

function splitRows(text, delimiter) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = false;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

/** Semicolon (Swedish and European exports), tab or comma: the first one
 *  found in at least half of the first lines. A comma is also a decimal
 *  comma, so it comes last. */
function delimiterOf(text) {
  const sample = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 30);
  for (const d of [';', '\t']) if (sample.filter((l) => l.includes(d)).length * 2 >= sample.length && sample.length) return d;
  return ',';
}
function parseCsvRows(text) { return splitRows(text, delimiterOf(text)); }

// Generic (English) CSV headers. A jurisdiction pack adds its own words via
// bankStatement.headerAliases (SE: datum, belopp, beskrivning, …) — #324.
const GENERIC_HEADER_ALIASES = {
  date: ['date'], amount: ['amount'], description: ['description', 'text'],
  counterparty: ['counterparty'], transaction_id: ['transaction_id'],
};

function headerAliasMap(bsCfg) {
  const map = {};
  for (const aliases of [GENERIC_HEADER_ALIASES, (bsCfg && bsCfg.headerAliases) || {}]) {
    for (const field of Object.keys(aliases)) for (const h of aliases[field] || []) map[String(h).trim().toLowerCase()] = field;
  }
  return map;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A date as YYYY-MM-DD, or null. Year first in any usual form, 31.12.2026
 *  and 31 Dec 2026. Not 01/12/2026: that is a different day in different
 *  countries. */
function normalizeDate(value) {
  const s = String(value == null ? '' : value).trim();
  let y, m, d, x;
  if ((x = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[T ]\d{1,2}[:.]\d{2}.*)?$/.exec(s))) [y, m, d] = [x[1], x[3], x[4]];
  else if ((x = /^((?:19|20)\d{2})(\d{2})(\d{2})$/.exec(s))) [y, m, d] = [x[1], x[2], x[3]];
  else if ((x = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s))) [d, m, y] = [x[1], x[2], x[3]];
  else if ((x = /^(\d{1,2})[ -]([A-Za-z]{3})[a-z]*[ -](\d{4})$/.exec(s))) [d, m, y] = [x[1], MONTHS.indexOf(x[2].toLowerCase()) + 1, x[3]];
  else return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(iso + 'T00:00:00Z');
  return !isNaN(t) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

const blank = (c) => String(c == null ? '' : c).trim() === '';

/** Which column holds what: { columns, headerRows } or { problem }. */
function resolveColumns(rows, csvColumnsCfg, bsCfg) {
  if (csvColumnsCfg) {
    const columns = {};
    csvColumnsCfg.split(',').map((s) => s.trim()).filter(Boolean).forEach((n, i) => { columns[n] = i; });
    return { columns, headerRows: 0 };
  }
  const aliasOf = headerAliasMap(bsCfg);
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const columns = {};
    rows[r].forEach((c, i) => {
      const field = aliasOf[String(c).replace(/^\uFEFF/, '').trim().toLowerCase()];
      if (field && columns[field] === undefined) columns[field] = i;
    });
    if (Object.keys(columns).length < 2) continue;
    const enough = columns.date !== undefined && columns.amount !== undefined && (columns.description !== undefined || columns.counterparty !== undefined);
    return enough ? { columns, headerRows: r + 1 } : { problem: unknownColumns(rows[r]) };
  }
  const data = rows.filter((row) => row.some((c) => !blank(c)));
  if (!data.length) return { columns: { date: 0, description: 1, amount: 2 }, headerRows: 0 };
  // No header: date, description, amount — if at least one line is that.
  const fits = data.filter((row) => row.length >= 3 && normalizeDate(row[0]) && parseAmount(row[1]) === null && parseAmount(row[2]) !== null);
  if (!fits.length) return { problem: unknownColumns(data.find((row) => row.length >= 3) || data[0]) };
  const columns = { date: 0, description: 1, amount: 2 };
  // Then the counterparty and the bank's id — but a number there is the balance.
  if (fits.every((row) => blank(row[3]) || parseAmount(row[3]) === null)) {
    if (fits.some((row) => row.length >= 4)) columns.counterparty = 3;
    if (fits.some((row) => row.length >= 5)) columns.transaction_id = 4;
  }
  return { columns, headerRows: 0 };
}
function unknownColumns(row) {
  return 'unknown_columns: ' + row.map((c) => String(c).trim()).filter(Boolean).join(' | ').slice(0, 300);
}

/** { lines: [{date, amount, description, counterparty?, transaction_id?}], problem? } */
function readStatementCsv(text, csvColumnsCfg, bsCfg) {
  const rows = parseCsvRows(String(text || '').replace(/^\uFEFF/, ''));
  if (!rows.length) return { lines: [] };
  const { columns, headerRows, problem } = resolveColumns(rows, csvColumnsCfg, bsCfg);
  if (problem) return { lines: [], problem };
  const at = (row, name, fallback) => String(row[columns[name] !== undefined ? columns[name] : fallback] || '').trim();
  const lines = [];
  for (const row of rows.slice(headerRows)) {
    if (row.every(blank)) continue;
    const date = at(row, 'date', 0);
    const line = { date: normalizeDate(date) || date, amount: at(row, 'amount', 2), description: at(row, 'description', 1) };
    for (const f of ['counterparty', 'transaction_id']) if (columns[f] !== undefined) line[f] = at(row, f);
    lines.push(line);
  }
  return { lines };
}
const parseBankStatementCsv = (text, csvColumnsCfg, bsCfg) => readStatementCsv(text, csvColumnsCfg, bsCfg).lines;

function checkCriticalData(line) {
  if (!line.date) return { rejected: true, reason: 'missing date' };
  if (!normalizeDate(line.date)) return { rejected: true, reason: `unknown_date: ${line.date}` };
  if (parseAmount(line.amount) === null) return { rejected: true, reason: 'missing amount' };
  if (!line.description && !line.counterparty) return { rejected: true, reason: 'missing description and no counterparty' };
  return { rejected: false };
}

// Words marking a balance/summary row; packs add their own (SE: saldo).
const GENERIC_BALANCE_WORDS = ['opening balance', 'closing balance'];

/**
 * Rows that are not transactions, skipped without a word: an opening or
 * closing balance (a balance word and no date), and a heading such as the
 * company's name (text instead of a date, and no amount). A row with an
 * amount is otherwise never skipped: it goes to Failed Input when its date
 * can't be read.
 */
function isMetadataRow(line, bsCfg) {
  const date = String(line.date || '').trim();
  if (normalizeDate(date)) return false;
  const words = GENERIC_BALANCE_WORDS.concat((bsCfg && bsCfg.balanceRowWords) || []).map((w) => String(w).toLowerCase());
  const says = (s) => words.some((w) => String(s || '').toLowerCase().includes(w));
  if (says(date) || (!date && says(line.description))) return true;
  return /\p{L}/u.test(date) && parseAmount(line.amount) === null;
}

module.exports = { decodeText, parseCsvRows, normalizeDate, resolveColumns, readStatementCsv, parseBankStatementCsv, checkCriticalData, isMetadataRow };
