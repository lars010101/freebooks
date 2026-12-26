'use strict';

// ── SIE 4 export (Standard Import Export, SIE-gruppen spec v4) ───────────────
// Emits a complete ledger extract: chart of accounts, fiscal years, opening and
// closing balances, result balances, and all vouchers as #VER/#TRANS blocks.
// Encoding: code page 437 (PC8) per spec — Swedish chars mapped explicitly.
//
// Conventions:
//   - Amounts are debit-positive (credits negative), decimal point, 2 decimals.
//   - Account classes: Revenue/Expense → #RES (year movement); all others → #IB/#UB.
//   - 'Closing' accounts (e.g. 8999) appear in vouchers but carry no balance tags.
//   - Vouchers are numbered sequentially per year in serie "A" (freebooks manual
//     entries don't persist a journal series on the lines).
//   - Cost centers are SIE dimension 1 (Kostnadsställe). SIE has no number of
//     its own for profit centers, so they get 20, the first one free to use,
//     named Resultatenhet; the import finds them by that name. Only while
//     centers are turned on in Settings: otherwise no #DIM/#OBJEKT and every
//     object list is empty, as before.

const DIM_COST = 1;
const DIM_PROFIT = 20;

function shiftYear(d, delta) {
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y + delta, m - 1, day));
  return dt.toISOString().slice(0, 10);
}

const CP437 = { 'å': 134, 'ä': 132, 'ö': 148, 'Å': 143, 'Ä': 142, 'Ö': 153, 'é': 130, 'É': 144, 'ü': 129, 'Ü': 154, '§': 21, '°': 248, '–': 45, '—': 45, '"': 34 };
function pc8(str) {
  const out = [];
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp < 128) out.push(cp);
    else if (CP437[ch] !== undefined) out.push(CP437[ch]);
    else out.push(63); // '?'
  }
  return Buffer.from(out);
}

// A line break inside a text would end the record.
const q = (s) => `"${String(s == null ? '' : s).replace(/"/g, "'").replace(/[\x00-\x1f\x7f]+/g, ' ')}"`;
const amt = (v) => (Math.round((Number(v) || 0) * 100) / 100).toFixed(2);
const ymd = (d) => String(d).slice(0, 10).replace(/-/g, '');

async function renderSie(query, companyId, start, end, opts = {}) {
  const companies = await query(
    // companies is append-versioned: the latest row is the current name/org nr.
    `SELECT company_name, tax_id, currency FROM companies WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`, [companyId]);
  if (!companies.length) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const company = companies[0];

  // Active accounts, plus any inactive account that still has entries: its
  // balance and vouchers are in the file, so its #KONTO and #IB/#UB/#RES must
  // be too (2026-12-07; before, an inactive account's #TRANS lines appeared
  // with no balance tags).
  const accts = await query(
    `SELECT account_code, account_name, account_type FROM accounts a
     WHERE company_id = ? AND (is_active = true OR EXISTS (
       SELECT 1 FROM journal_entries je WHERE je.company_id = a.company_id AND je.account_code = a.account_code AND je.date <= ?))
     ORDER BY account_code`, [companyId, end]);

  // The previous fiscal year is the period that ends the day before this one
  // starts (a first or changed year can be shorter or longer than twelve
  // months); twelve months back only if no such period is defined.
  const d0 = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10)) - 1));
  const prev = await query(
    `SELECT CAST(start_date AS VARCHAR) s, CAST(end_date AS VARCHAR) e FROM periods WHERE company_id = ? AND end_date = CAST(? AS DATE) ORDER BY start_date DESC LIMIT 1`,
    [companyId, d0.toISOString().slice(0, 10)]).catch(() => []);
  const priorStart = prev.length ? String(prev[0].s).slice(0, 10) : shiftYear(start, -1);
  const priorEnd = prev.length ? String(prev[0].e).slice(0, 10) : shiftYear(end, -1);
  const years = [
    { idx: 0, start, end },
    { idx: -1, start: priorStart, end: priorEnd },
  ];

  const balAt = async (upto) => {
    const rows = await query(
      `SELECT account_code, SUM(debit_home) dr, SUM(credit_home) cr FROM journal_entries
       WHERE company_id = ? AND date <= ? GROUP BY account_code`, [companyId, upto]);
    const m = {};
    for (const r of rows) m[r.account_code] = (Number(r.dr) || 0) - (Number(r.cr) || 0);
    return m;
  };
  const movement = async (from, to) => {
    const rows = await query(
      `SELECT account_code, SUM(debit_home) dr, SUM(credit_home) cr FROM journal_entries
       WHERE company_id = ? AND date >= ? AND date <= ? GROUP BY account_code`, [companyId, from, to]);
    const m = {};
    for (const r of rows) m[r.account_code] = (Number(r.dr) || 0) - (Number(r.cr) || 0);
    return m;
  };

  // Vouchers for the current year: batch_id groups a voucher's lines.
  const lines = await query(
    `SELECT batch_id, CAST(date AS VARCHAR) d, account_code, debit_home, credit_home, cost_center, profit_center,
            COALESCE(reference, description, '') AS vtext
     FROM journal_entries
     WHERE company_id = ? AND date >= ? AND date <= ?
     ORDER BY date, batch_id, account_code, line_no`, [companyId, start, end]);
  const batches = new Map();
  for (const l of lines) {
    if (!batches.has(l.batch_id)) batches.set(l.batch_id, { date: l.d, text: l.vtext, lines: [] });
    const b = batches.get(l.batch_id);
    if (l.d < b.date) b.date = l.d;
    if (!b.text && l.vtext) b.text = l.vtext;
    b.lines.push(l);
  }
  const ordered = [...batches.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  // Centers in use, and any inactive one the vouchers below refer to.
  const [on] = await query(`SELECT value FROM settings WHERE company_id = ? AND key = 'centers_enabled'`, [companyId]);
  const centersOn = on?.value === 'true';
  const objects = [];
  if (centersOn) {
    const known = new Map((await query(
      `SELECT center_id, center_type, name, is_active FROM centers WHERE company_id = ? ORDER BY center_id`, [companyId]))
      .map((c) => [c.center_id, c]));
    for (const [dim, type, col] of [[DIM_COST, 'Cost', 'cost_center'], [DIM_PROFIT, 'Profit', 'profit_center']]) {
      const used = new Set(lines.map((l) => l[col]).filter(Boolean));
      for (const c of known.values()) if (c.center_type === type && c.is_active) used.add(c.center_id);
      for (const id of [...used].sort()) objects.push({ dim, id, name: known.get(id)?.name || id });
    }
  }
  const objectList = (l) => (!centersOn ? '' : [[DIM_COST, l.cost_center], [DIM_PROFIT, l.profit_center]]
    .filter(([, id]) => id).map(([dim, id]) => `${dim} ${q(id)}`).join(' '));

  const L = [];
  L.push('#FLAGGA 0');
  L.push('#PROGRAM "freebooks" "1.0"');
  L.push('#FORMAT PC8');
  L.push(`#GEN ${ymd(new Date().toISOString().slice(0, 10))}`);
  L.push('#SIETYP 4');
  const orgnr = (company.tax_id || '').replace(/\D/g, '');
  if (orgnr) L.push(`#ORGNR ${orgnr}`);
  L.push(`#FNAMN ${q(company.company_name)}`);
  for (const y of years) L.push(`#RAR ${y.idx} ${ymd(y.start)} ${ymd(y.end)}`);
  L.push('#KPTYP BAS');
  for (const a of accts) L.push(`#KONTO ${a.account_code} ${q(a.account_name)}`);

  if (objects.some((o) => o.dim === DIM_COST)) L.push(`#DIM ${DIM_COST} "Kostnadsställe"`);
  if (objects.some((o) => o.dim === DIM_PROFIT)) L.push(`#DIM ${DIM_PROFIT} "Resultatenhet"`);
  for (const o of objects) L.push(`#OBJEKT ${o.dim} ${q(o.id)} ${q(o.name)}`);

  const isResult = (a) => a.account_type === 'Revenue' || a.account_type === 'Expense' || a.account_type === 'Closing';
  // Closing accounts (8999) MUST carry a #RES line: Gredor derives "Årets resultat"
  // in the RR from accounts 8990–8999 and warns when absent/zero (verified against
  // GredorTools/gredor-frontend sieUtils.ts). Its movement IS the year's result.

  for (const y of years) {
    const d0 = new Date(Date.UTC(Number(y.start.slice(0, 4)), Number(y.start.slice(5, 7)) - 1, Number(y.start.slice(8, 10)) - 1));
    const startM1 = d0.toISOString().slice(0, 10);
    const [open, close, mov] = [await balAt(startM1), await balAt(y.end), await movement(y.start, y.end)];
    for (const a of accts) {
      if (isResult(a)) {
        const v = mov[a.account_code] || 0;
        if (Math.abs(v) > 0.0001) L.push(`#RES ${y.idx} ${a.account_code} ${amt(v)}`);
      } else {
        const ib = open[a.account_code] || 0;
        const ub = close[a.account_code] || 0;
        if (Math.abs(ib) > 0.0001) L.push(`#IB ${y.idx} ${a.account_code} ${amt(ib)}`);
        if (Math.abs(ub) > 0.0001) L.push(`#UB ${y.idx} ${a.account_code} ${amt(ub)}`);
      }
    }
  }

  ordered.forEach((b, i) => {
    L.push(`#VER A ${i + 1} ${ymd(b.date)} ${q(b.text)}`);
    L.push('{');
    // Home amounts carry 4 decimals; rounded to 2 a voucher can miss zero by
    // a cent, which SIE readers reject. Any remainder goes on the largest line.
    const vals = b.lines.map((l) => Math.round(((Number(l.debit_home) || 0) - (Number(l.credit_home) || 0)) * 100));
    const rest = vals.reduce((a, v) => a + v, 0);
    if (rest !== 0 && vals.length) {
      let k = 0;
      vals.forEach((v, i) => { if (Math.abs(v) > Math.abs(vals[k])) k = i; });
      vals[k] -= rest;
    }
    b.lines.forEach((l, i) => L.push(`#TRANS ${l.account_code} {${objectList(l)}} ${(vals[i] / 100).toFixed(2)} ${ymd(l.d)}`));
    L.push('}');
  });

  const text = L.join('\r\n') + '\r\n';
  return {
    buffer: pc8(text),
    filename: `SIE4_${orgnr || companyId}_${ymd(start)}-${ymd(end)}.se`,
  };
}

module.exports = { renderSie };
