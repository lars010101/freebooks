'use strict';
/**
 * freeBooks — cost and profit centers.
 *
 * Settings → Bookkeeping → "Cost and profit centers" (`centers_enabled`, off
 * by default) is the single switch. Off: no screen shows centers, centers
 * can't be set up, and a center sent with a voucher or bill is left out with
 * a warning (a refusal would trap drafts and proposals written while it was
 * on). Nothing already posted is touched, so turning it back on shows it all.
 *
 * On: a cost center linked to a profit center always fills in that profit
 * center. An unlinked cost center posts without one.
 *
 * Reversals copy the original's centers as they are and don't come here.
 */

const { t, te } = require('./i18n');   // #333: messages in the reader's language
const { query, exec, bulkInsert } = require('./db');

/** Read per request: an owner can turn it on or off at any time. */
async function centersEnabled(companyId) {
  const [row] = await query(
    `SELECT value FROM settings WHERE company_id = @companyId AND key = 'centers_enabled'`,
    { companyId }
  );
  return row?.value === 'true';
}

/** The Settings switch, for an import the user asked to bring centers in. */
async function turnOnCenters(companyId) {
  await exec(`DELETE FROM settings WHERE company_id = @companyId AND key = 'centers_enabled'`, { companyId });
  await bulkInsert('settings', [{ company_id: companyId, key: 'centers_enabled', value: 'true', updated_at: new Date().toISOString() }]);
}

const invalid = (err) => Object.assign(err, { code: 'INVALID_INPUT' });

function checkRef(byId, centerId, expectedType) {
  if (!centerId) return null;
  const center = byId.get(centerId);
  if (!center) {
    throw invalid(expectedType === 'Cost'
      ? te('Unknown cost center: {centerId}', { centerId })
      : te('Unknown profit center: {centerId}', { centerId }));
  }
  if (center.center_type !== expectedType) {
    throw invalid(te('{centerId} is not a {expectedType} center', { centerId, expectedType }));
  }
  if (!center.is_active) {
    throw invalid(te('{expectedType} center {centerId} is inactive', { expectedType, centerId }));
  }
  return center;
}

/**
 * Check and complete `cost_center` / `profit_center` on each item (voucher
 * lines, a bill and its lines), in place. Throws INVALID_INPUT for a center
 * that doesn't exist, is of the wrong type or is inactive.
 *
 * @returns {Promise<string[]>} warnings
 */
async function resolveCenters(companyId, items) {
  const tagged = items.filter((i) => i && (i.cost_center || i.profit_center));
  if (!tagged.length) return [];
  if (!(await centersEnabled(companyId))) {
    for (const i of tagged) { i.cost_center = null; i.profit_center = null; }
    return [t('Cost and profit centers are turned off in Settings, so the center was left out.')];
  }
  const rows = await query(
    `SELECT center_id, center_type, profit_center_id, is_active FROM centers WHERE company_id = @companyId`,
    { companyId }
  );
  const byId = new Map(rows.map((c) => [c.center_id, c]));
  for (const i of tagged) {
    const cost = checkRef(byId, i.cost_center, 'Cost');
    if (cost && cost.profit_center_id) i.profit_center = cost.profit_center_id;
    else checkRef(byId, i.profit_center, 'Profit');
  }
  return [];
}

/**
 * Bill lines with the bill's own center filled in where a line has none. A
 * line with its own cost center doesn't take the bill's profit center: that
 * one belongs to the bill's cost center.
 */
function inheritCenters(bill, lines) {
  return lines.map((l) => ({
    ...l,
    cost_center: l.cost_center || (l.profit_center ? null : bill.cost_center) || null,
    profit_center: l.profit_center || (l.cost_center ? null : bill.profit_center) || null,
  }));
}

/**
 * Check the centers chosen for something that fills them in later (a supplier,
 * a booking rule). One that was already there is left alone, so a center made
 * inactive since doesn't stop other edits.
 */
async function checkChosenCenters(companyId, next, prev = {}) {
  const changed = {};
  for (const k of ['cost_center', 'profit_center']) if (next[k] && next[k] !== prev[k]) changed[k] = next[k];
  await resolveCenters(companyId, [changed]);
}

/**
 * The centers a rule or supplier can fill in now. An inactive or deleted one
 * is left out (named in `leftOut`), since booking on it would be refused.
 */
async function usableCenters(companyId, { cost_center, profit_center }) {
  const out = { cost_center: null, profit_center: null, leftOut: [] };
  if (!cost_center && !profit_center) return out;
  if (!(await centersEnabled(companyId))) return out;
  const rows = await query(
    `SELECT center_id, center_type FROM centers WHERE company_id = @companyId AND is_active = TRUE`, { companyId });
  const usable = (id, type) => rows.some((c) => c.center_id === id && c.center_type === type);
  for (const [k, id, type] of [['cost_center', cost_center, 'Cost'], ['profit_center', profit_center, 'Profit']]) {
    if (!id) continue;
    if (usable(id, type)) out[k] = id; else out.leftOut.push(id);
  }
  return out;
}

module.exports = { centersEnabled, turnOnCenters, resolveCenters, inheritCenters, checkChosenCenters, usableCenters };
