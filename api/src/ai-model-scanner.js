'use strict';
/**
 * AI model check (#329, 2026-12-10): a company's chosen AI models can be
 * withdrawn or retired by the provider, and a statement then fails months
 * later. Once a week per company, check the main and vision models against
 * the provider's live list (ai-models.js) and raise a notification (bell)
 * when one is no longer offered, or has a retirement date within 60 days.
 *
 * Runs daily (and at start) but checks a company only when its last check is
 * a week old (settings ai_model_checked_at) — server restarts don't turn into
 * a network call each. Nothing is checked for a company without an endpoint.
 */
const { query, exec, bulkInsert } = require('./db');
const { raiseNotification, nt } = require('./notifications');
const { listModels, modelStatus } = require('./ai-models');

const SCAN_MS = parseInt(process.env.FREEBOOKS_AI_MODEL_SCAN_MS || (24 * 60 * 60 * 1000), 10);
const CHECK_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const RETIRING_DAYS = 60;

async function runAiModelScan() {
  try {
    const companies = await query(`SELECT company_id FROM v_companies_latest ORDER BY company_id`);
    let notified = 0;
    for (const co of companies) {
      try { notified += await scanCompany(co.company_id); }
      catch (e) { console.error(`AI model check error for ${co.company_id}:`, e.message); }
    }
    return { scanned: companies.length, notified };
  } catch (e) {
    console.error('AI model check failed:', e.message);
    return { error: e.message };
  }
}

async function scanCompany(companyId, { force = false } = {}) {
  const rows = await query(`SELECT key, value FROM settings WHERE company_id = @cid AND key IN ('llm_endpoint_url', 'llm_api_key', 'llm_model', 'llm_vision_model', 'ai_model_checked_at')`, { cid: companyId });
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (!s.llm_endpoint_url) return 0;
  if (!force && s.ai_model_checked_at && Date.now() - Date.parse(s.ai_model_checked_at) < CHECK_EVERY_MS) return 0;

  const list = await listModels({ endpoint: s.llm_endpoint_url, apiKey: s.llm_api_key || '' });
  if (list.source !== 'live' || !list.models.length) return 0;   // can't tell — try next week

  const now = new Date().toISOString();
  await exec(`DELETE FROM settings WHERE company_id = @cid AND key = 'ai_model_checked_at'`, { cid: companyId });
  await bulkInsert('settings', [{ company_id: companyId, key: 'ai_model_checked_at', value: now, updated_at: now }]);

  let notified = 0;
  const link = `/${companyId}/settings?tab=ai`;
  for (const [role, id] of [['model', s.llm_model], ['vision model', s.llm_vision_model]]) {
    if (!id) continue;
    const st = modelStatus(list, id);
    if (!st.known) continue;
    if (!st.listed) {
      if (await raiseNotification(companyId, 'ai-model', role === 'model' ? nt('The AI model {id} is no longer offered by the provider — choose another in Settings → AI (Choose models…)', { id }) : nt('The AI vision model {id} is no longer offered by the provider — choose another in Settings → AI (Choose models…)', { id }), `ai-model-gone:${companyId}:${id}`, link)) notified++;
    } else if (st.expires) {
      const days = Math.round((Date.parse(st.expires) - Date.now()) / 86400000);
      if (days <= RETIRING_DAYS) {
        if (await raiseNotification(companyId, 'ai-model', role === 'model' ? nt('The AI model {id} is being retired on {date} — choose another in Settings → AI (Choose models…)', { id, date: String(st.expires).slice(0, 10) }) : nt('The AI vision model {id} is being retired on {date} — choose another in Settings → AI (Choose models…)', { id, date: String(st.expires).slice(0, 10) }), `ai-model-retiring:${companyId}:${id}`, link)) notified++;
      }
    }
  }
  return notified;
}

module.exports = { runAiModelScan, scanCompany, SCAN_MS };
