'use strict';
/**
 * freeBooks — AI connection presets, live model lists, recommendations
 * (#329, 2026-12-10). No real provider is contacted: a fake OpenRouter-style
 * catalogue and a fake OpenAI-compatible endpoint stand in, and the
 * recommendations come from the bundled db/ai-recommendations.json.
 *
 *   - choosing a provider fills in its endpoint and the first recommended
 *     models its live list still offers (a withdrawn one is skipped), clears
 *     the separate vision endpoint/key, keeps the stored API key; Custom
 *     changes nothing; unknown → refused;
 *   - ai.models.list returns the catalogue with capabilities, the
 *     recommendation and the current choice;
 *   - Test connection says whether the models are offered and when one retires;
 *   - modelStatus / pickRecommended (used by the weekly check) on their own.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const { pickRecommended, modelStatus } = require('../src/ai-models');
const TD = testDates();

let srv;
let baseUrl;
let fake;
let fakeBase;
const CO = 'AIP';

// OpenRouter-style catalogue: the recommended text model, but NOT the first
// recommended vision model (so the second candidate is taken).
const CATALOGUE = { data: [
  { id: 'z-ai/glm-5.4', name: 'GLM', architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['response_format'],
    pricing: { prompt: '0.0000014', completion: '0.0000044' }, context_length: 1048576, expiration_date: null },
  { id: 'some/text-only', name: 'Text only', architecture: { input_modalities: ['text'] }, supported_parameters: ['response_format'],
    pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 128000, expiration_date: '2027-01-15' },
] };
// OpenAI-compatible /v1/models for the custom endpoint.
const CUSTOM = { data: [{ id: 'good-text-model' }, { id: 'retiring-vision-model', expiration_date: '2027-02-01' }] };

before(async () => {
  fake = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    // Like OpenRouter: the list is for anyone, the key check is not.
    if (req.url === '/key' && req.headers.authorization !== 'Bearer sk-good') res.statusCode = 401;
    res.end(JSON.stringify(req.url.startsWith('/catalogue') ? CATALOGUE : CUSTOM));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakeBase = `http://127.0.0.1:${fake.address().port}`;
  srv = await startTestServer({ withAdminToken: true, env: { FREEBOOKS_AI_CATALOGUE_URL: fakeBase + '/catalogue', FREEBOOKS_AI_KEY_URL: fakeBase + '/key' } });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'AIP AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
});
after(async () => { await srv.cleanup(); fake.close(); });

const call = (action, body) => api(baseUrl, action, { companyId: CO, ...body });
const settings = async () => Object.fromEntries((await sql(baseUrl, srv.adminToken,
  `SELECT key, value FROM settings WHERE company_id = '${CO}' AND key LIKE 'llm_%'`)).map((r) => [r.key, r.value]));

test('choosing a provider fills in the endpoint and the recommended models still offered', async () => {
  await call('ai.attr.save', { key: 'llm_api_key', value: 'sk-test-1234' });
  await call('ai.attr.save', { key: 'llm_vision_endpoint_url', value: 'https://elsewhere.example/v1' });
  const r = await call('ai.attr.save', { key: 'ai_provider', value: 'openrouter' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = await settings();
  assert.equal(s.llm_endpoint_url, 'https://openrouter.ai/api/v1');
  assert.equal(s.llm_model, 'z-ai/glm-5.4');
  assert.equal(s.llm_vision_model, 'z-ai/glm-5.4', 'the first vision candidate is not offered → the next one');
  assert.equal(s.llm_vision_endpoint_url, '', 'pictures reuse the main endpoint');
  // Stored encrypted (#340); it decrypts to the same key.
  process.env.FREEBOOKS_SECRET_KEY = 'test secret key';
  assert.equal(require('../src/secrets').decrypt(s.llm_api_key), 'sk-test-1234', 'the key is kept');

  const row = (await call('ai.attr.list', {})).body.data.find((x) => x.key === 'ai_provider');
  assert.equal(row.display, 'OpenRouter');

  const before = await settings();
  assert.equal((await call('ai.attr.save', { key: 'ai_provider', value: 'custom' })).status, 200);
  assert.deepEqual(await settings(), before, 'Custom changes nothing');
  assert.equal((await call('ai.attr.save', { key: 'ai_provider', value: 'nope' })).status, 400);
});

test('the picker gets the live list with capabilities, the recommendation and the current choice', async () => {
  const d = (await call('ai.models.list', {})).body.data;
  assert.equal(d.source, 'live');
  assert.equal(d.detailed, true);
  const glm = d.models.find((m) => m.id === 'z-ai/glm-5.4');
  assert.deepEqual([glm.vision, glm.json, glm.priceIn, glm.priceOut], [true, true, 1.4, 4.4]);
  assert.equal(d.models.find((m) => m.id === 'some/text-only').vision, false, 'not offered for pictures');
  assert.equal(d.recommended.model, 'z-ai/glm-5.4');
  assert.equal(d.recommendationsFrom, 'bundled', 'no download in tests');
  assert.equal(d.current.vision, 'z-ai/glm-5.4');
});

test('Test connection says whether the models are offered and when one retires', async () => {
  await call('ai.attr.save', { key: 'llm_endpoint_url', value: fakeBase + '/v1' });
  await call('ai.attr.save', { key: 'llm_model', value: 'typo-text-model' });
  await call('ai.attr.save', { key: 'llm_vision_model', value: 'retiring-vision-model' });
  const t = (await call('ai.test_connection', {})).body.data;
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.equal(t.modelFound, false, 'the mistyped model is caught');
  assert.equal(t.visionModelFound, true);
  assert.equal(t.visionModelExpires, '2027-02-01');
  assert.equal((await call('ai.attr.list', {})).body.data.find((x) => x.key === 'ai_provider').value, 'custom');
});

test('Test connection fails without a key, and with one the provider refuses, though the model list is public', async () => {
  const id = 'AIKEY', on = async (action, body) => (await api(baseUrl, action, { companyId: id, ...body })).body.data;
  await on('setup.add_company', { company: { company_id: id, company_name: 'Key AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd } });
  await on('ai.attr.save', { key: 'ai_provider', value: 'openrouter' });
  let t = await on('ai.test_connection');
  assert.deepEqual([t.ok, /key is missing/.test(t.error)], [false, true], JSON.stringify(t));
  await on('ai.attr.save', { key: 'llm_api_key', value: 'sk-wrong' });
  t = await on('ai.test_connection');
  assert.deepEqual([t.ok, /does not accept/.test(t.error)], [false, true], JSON.stringify(t));
  await on('ai.attr.save', { key: 'llm_api_key', value: 'sk-good' });
  t = await on('ai.test_connection');
  assert.deepEqual([t.ok, t.modelFound], [true, true], JSON.stringify(t));
});

test('pickRecommended and modelStatus (the weekly check)', () => {
  const list = { source: 'live', models: [{ id: 'a' }, { id: 'b', expires: '2027-01-01' }] };
  const reco = { providers: { x: { model: ['gone', 'a'], vision: ['b'] } } };
  assert.deepEqual(pickRecommended('x', list, reco), { model: 'a', vision: 'b' });
  assert.deepEqual(pickRecommended('x', { models: [] }, reco), { model: 'gone', vision: 'b' }, 'no list: first candidate');
  assert.deepEqual(modelStatus(list, 'gone'), { known: true, listed: false, expires: null });
  assert.deepEqual(modelStatus(list, 'b'), { known: true, listed: true, expires: '2027-01-01' });
  assert.deepEqual(modelStatus({ source: 'unavailable', models: [] }, 'a'), { known: false });
});
