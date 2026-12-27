'use strict';
/**
 * freeBooks — a country's own Profit & Loss and Balance Sheet.
 *
 * The country pack says which lines the statement has, in which order, and
 * which accounts go on each (statements.json, docs/jurisdiction-pack.md §4b).
 * Accounts are placed by number, not by type or subtype, so imported accounts
 * land right too. An account that fits no line goes on the `rest` line: the
 * totals always hold every account. A pack without the file keeps the general
 * statements in render.js.
 *
 * Signs: in the P&L income is plus and costs are minus, so that every result
 * is the sum of what stands above it. In the balance sheet both sides are plus.
 */
const { readPackJson } = require('../api/src/jurisdiction-packs');

function layoutFor(jurisdiction, type) {
  let file = null;
  try { file = readPackJson(jurisdiction, 'statements.json'); } catch (e) { return null; } // the pack linter reports it
  return (file && file[type === 'bs' ? 'bs' : 'pl']) || null;
}

/** "3000-3799": compared by the first four digits, so 19301 goes with 1930. */
function inRanges(code, ranges) {
  const m = /^\d{4}/.exec(String(code || ''));
  return !!m && (ranges || []).some((r) => { const [a, b] = r.split('-').map(Number); return Number(m[0]) >= a && Number(m[0]) <= b; });
}

/**
 * items: [{ code, name, type, values: [number…] }], one value per column;
 * credit minus debit for 'pl', debit minus credit for 'bs'. code null: the
 * result not yet closed. Returns the statement's rows in order:
 * { kind: 'heading'|'line'|'account'|'subtotal'|'result'|'total', id, label, code, name, values, level }
 */
function statementRows(layout, type, items, { lang, columns, showZero }) {
  const say = (x) => (x && (x[lang] || x.en)) || '';
  const zero = (v) => v.every((n) => Math.abs(n) < 0.005);
  const blank = () => new Array(columns).fill(0);
  const add = (a, b) => a.map((n, i) => n + b[i]);
  const isAsset = (x) => x.type === 'Asset';
  const placed = new Map(), groups = layout.filter((l) => l.ranges || l.rest);
  for (const item of items) {
    const line = groups.find((l) => (item.code ? inRanges(item.code, l.ranges) : l.unclosedResult))
      || groups.find((l) => l.rest && (type === 'pl' || (l.side === 'asset') === isAsset(item)));
    if (!placed.has(line.id)) placed.set(line.id, []);
    placed.get(line.id).push(item);
  }
  const sums = new Map(), shown = new Set(), rows = [];
  for (const l of groups) {
    const sign = type === 'bs' && l.side !== 'asset' ? -1 : 1;
    const list = (placed.get(l.id) || []).map((x) => ({ ...x, values: x.values.map((v) => sign * v + 0) }))
      .filter((x) => showZero || !zero(x.values)).sort((a, b) => String(a.code || '\uffff').localeCompare(String(b.code || '\uffff')));
    placed.set(l.id, list);
    sums.set(l.id, list.reduce((s, x) => add(s, x.values), blank()));
    if (list.length) shown.add(l.id);
  }
  layout.forEach((l, at) => {
    if (l.heading) {
      // Only over something: up to the next heading of its own level or above.
      const level = l.level || 1, rest = layout.slice(at + 1), end = rest.findIndex((x) => x.heading && (x.level || 1) <= level);
      if ((end < 0 ? rest : rest.slice(0, end)).some((x) => shown.has(x.id))) rows.push({ kind: 'heading', label: say(l.heading), level });
    } else if (l.sum) {
      const of = l.sum === 'above' ? layout.slice(0, at).filter((x) => (x.ranges || x.rest) && x.side === l.side).map((x) => x.id) : l.sum;
      if (l.sum !== 'above' && !of.some((id) => shown.has(id))) return;
      rows.push({ kind: l.final ? 'total' : l.sum === 'above' ? 'result' : 'sum', id: l.id, label: say(l.label), values: of.reduce((s, id) => add(s, sums.get(id)), blank()) });
    } else if (shown.has(l.id)) {
      rows.push({ kind: 'line', id: l.id, label: say(l.label) });
      for (const x of placed.get(l.id)) rows.push({ kind: 'account', id: l.id, label: say(l.label), code: x.code, name: x.name, values: x.values });
      rows.push({ kind: 'subtotal', id: l.id, label: say(l.label), values: sums.get(l.id) });
    }
  });
  return rows;
}

module.exports = { layoutFor, inRanges, statementRows };
