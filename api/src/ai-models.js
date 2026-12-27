'use strict';
/**
 * Live AI model lists and recommendations (#329, 2026-12-10).
 *
 * Model names go stale, so the app doesn't keep them:
 *   - listModels(): the provider's own list. OpenRouter publishes its full
 *     catalogue without a key, with what each model accepts (images?), what
 *     it supports (JSON output?), price, context size and retirement date.
 *     Other OpenAI-compatible endpoints (OpenAI, Ollama, custom) list names
 *     only, with the stored key. Cached for a few hours per endpoint.
 *   - recommendations(): db/ai-recommendations.json, downloaded from the
 *     freeBooks repository (main) so it changes without a release; the
 *     bundled copy is the fallback (offline, or download turned off with
 *     FREEBOOKS_AI_RECOMMENDATIONS_URL=off).
 *   - pickRecommended(): the first recommended candidate the live list still
 *     offers.
 *
 * Privacy: these are plain GETs of public lists (OpenRouter's catalogue, a
 * file on GitHub) — nothing about the user or company is sent. The provider's
 * own list for other endpoints is fetched with the stored API key, like any
 * call to that provider. Fetched only when Settings asks (picker, Test
 * connection, choosing a provider) and by the weekly model check.
 */
const { te, t } = require('./i18n');   // #333: messages in the reader's language
const fs = require('fs');
const path = require('path');

// Both overridable (tests point them at a fake; 'off' = never fetch).
const OPENROUTER_CATALOGUE = process.env.FREEBOOKS_AI_CATALOGUE_URL || 'https://openrouter.ai/api/v1/models';
// Whether a key works: OpenRouter gives its model list to anyone, so that says nothing.
const OPENROUTER_KEY = process.env.FREEBOOKS_AI_KEY_URL || 'https://openrouter.ai/api/v1/key';
const RECO_URL = process.env.FREEBOOKS_AI_RECOMMENDATIONS_URL
  || 'https://raw.githubusercontent.com/lars010101/freebooks/main/db/ai-recommendations.json';
const RECO_LOCAL = path.resolve(__dirname, '../../db/ai-recommendations.json');
const LIST_TTL = 3 * 60 * 60 * 1000;
const RECO_TTL = 24 * 60 * 60 * 1000;
const cache = new Map();

async function getJson(url, headers = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'freeBooks', ...headers }, signal: ctrl.signal });
    if (!r.ok) throw te('HTTP {status}', { status: r.status });
    return await r.json();
  } finally { clearTimeout(timer); }
}

function isOpenRouter(endpoint) { return /(^|\/\/)([a-z0-9.-]*\.)?openrouter\.ai(\/|$)/i.test(String(endpoint || '')); }
function base(endpoint) { return String(endpoint || '').replace(/\/+$/, '').replace(/\/v1$/, ''); }

/** OpenRouter catalogue entry → the app's model shape. */
function fromOpenRouter(m) {
  const arch = m.architecture || {};
  const params = m.supported_parameters || [];
  const perM = (x) => (x == null || x === '' || isNaN(Number(x)) ? null : Math.round(Number(x) * 1e6 * 100) / 100);
  return {
    id: m.id, name: m.name || m.id,
    vision: (arch.input_modalities || []).includes('image'),
    json: params.includes('response_format') || params.includes('structured_outputs'),
    priceIn: perM(m.pricing && m.pricing.prompt), priceOut: perM(m.pricing && m.pricing.completion),
    context: m.context_length || null,
    expires: m.expiration_date || null,
  };
}

/**
 * The provider's model list for an endpoint: { source: 'live'|'unavailable',
 * detailed: bool (capabilities known), models: [...], error }.
 */
async function listModels({ endpoint, apiKey } = {}) {
  if (!endpoint) return { source: 'unavailable', detailed: false, models: [], error: 'No endpoint set' };
  const key = (isOpenRouter(endpoint) ? 'openrouter' : base(endpoint)) + '|' + (apiKey ? 'k' : '');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.value;
  let value;
  try {
    if (isOpenRouter(endpoint)) {
      if (String(OPENROUTER_CATALOGUE).toLowerCase() === 'off') throw new Error('model list download is off');
      const d = await getJson(OPENROUTER_CATALOGUE);
      value = { source: 'live', detailed: true, models: (d.data || []).map(fromOpenRouter).sort((a, b) => a.id.localeCompare(b.id)) };
    } else {
      const d = await getJson(base(endpoint) + '/v1/models', apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
      const raw = Array.isArray(d && d.data) ? d.data : (Array.isArray(d && d.models) ? d.models : []);
      const ids = raw.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean).sort();
      value = { source: 'live', detailed: false, models: ids.map((id) => ({ id, name: id, vision: null, json: null, priceIn: null, priceOut: null, context: null, expires: null })) };
    }
  } catch (e) {
    return { source: 'unavailable', detailed: false, models: [], error: (e && e.name === 'AbortError') ? 'Timed out' : String((e && e.message) || e) };
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * Can the AI in these settings be used: { ok, error?, models?, … }. Behind the
 * Test connection button, the light on the chat button and the chat page.
 */
async function testConnection(s) {
  const url = s.llm_endpoint_url, apiKey = s.llm_api_key || '';
  if (!url) return { ok: false, error: t('No LLM endpoint URL configured') };
  const { presetById, presetForEndpoint } = require('./ai-presets');
  const preset = presetById(presetForEndpoint(url)), router = isOpenRouter(url);
  if (!apiKey && ((preset && preset.needsKey) || router)) return { ok: false, error: t('The API key is missing (Settings → AI).') };
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  const refused = (r) => r.status === 401 || r.status === 403;
  try {
    if (router) {
      const k = await fetch(OPENROUTER_KEY, { headers, signal: ctrl.signal });
      if (refused(k)) return { ok: false, error: t('The provider does not accept the API key (Settings → AI).') };
      if (!k.ok) return { ok: false, error: `LLM connection failed (HTTP ${k.status})` };
    }
    const resp = await fetch(router && String(OPENROUTER_CATALOGUE).toLowerCase() !== 'off' ? OPENROUTER_CATALOGUE : `${url.replace(/\/v1\/?$/, '')}/v1/models`, { headers, signal: ctrl.signal });
    if (refused(resp)) return { ok: false, error: apiKey ? t('The provider does not accept the API key (Settings → AI).') : t('The API key is missing (Settings → AI).') };
    if (!resp.ok) return { ok: false, error: `LLM connection failed (HTTP ${resp.status})` };
    const data = await resp.json().catch(() => ({}));
    const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean)
      : Array.isArray(data?.models) ? data.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean)
      : [];
    // #329: are the models entered actually offered? (A mistyped name
    // otherwise only shows when a statement fails.) Unknown when the
    // provider lists none.
    const have = new Set(models);
    const check = (m) => (!m ? null : (models.length ? have.has(m) : null));
    // Retirement dates, where the provider publishes them (OpenRouter).
    const expiresOf = (m) => {
      const e = Array.isArray(data?.data) ? data.data.find((x) => x && x.id === m) : null;
      return (e && e.expiration_date) || null;
    };
    return { ok: true, models, model: s.llm_model || null, modelFound: check(s.llm_model), modelExpires: expiresOf(s.llm_model),
      visionModel: s.llm_vision_model || null, visionModelFound: check(s.llm_vision_model), visionModelExpires: expiresOf(s.llm_vision_model) };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, error: 'Connection timed out (10s)' };
    return { ok: false, error: `Connection failed: ${(err && err.message) || String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

function readLocalRecommendations() {
  try { return JSON.parse(fs.readFileSync(RECO_LOCAL, 'utf8')); } catch (e) { return { providers: {} }; }
}
/** The recommendations file: the repository's current copy, else the bundled one. */
async function recommendations() {
  const hit = cache.get('reco');
  if (hit && Date.now() - hit.at < RECO_TTL) return hit.value;
  let value = null, source = 'bundled';
  if (String(RECO_URL).toLowerCase() !== 'off') {
    try {
      const d = await getJson(RECO_URL, {}, 5000);
      if (d && d.providers) { value = d; source = 'repository'; }
    } catch (e) { /* bundled copy */ }
  }
  if (!value) value = readLocalRecommendations();
  value = { ...value, _source: source };
  cache.set('reco', { at: Date.now(), value });
  return value;
}

/** The first recommended candidate the live list offers (any, if no list). */
function pickRecommended(providerId, list, reco) {
  const r = (reco && reco.providers && reco.providers[providerId]) || {};
  const ids = new Set((list && list.models || []).map((m) => m.id));
  const first = (cands) => (cands || []).find((c) => !ids.size || ids.has(c)) || null;
  return { model: first(r.model), vision: first(r.vision) };
}

/** Is `id` offered, and is it being retired? */
function modelStatus(list, id) {
  if (!id || !list || list.source !== 'live' || !list.models.length) return { known: false };
  const m = list.models.find((x) => x.id === id);
  return { known: true, listed: !!m, expires: m ? m.expires : null };
}

module.exports = { testConnection, listModels, recommendations, pickRecommended, modelStatus, isOpenRouter, _cache: cache };
