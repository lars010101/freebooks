'use strict';
/**
 * AI connection presets (#329, 2026-12-10): choosing a provider in Settings →
 * Extensions fills in its endpoint and the recommended models, so a new user
 * picks a provider and pastes one key instead of finding URLs and model names.
 *
 * The models are not kept here: they come from db/ai-recommendations.json
 * (downloaded from the freeBooks repository, the bundled copy as fallback),
 * checked against the provider's live model list (ai-models.js).
 */
const PRESETS = [
  { id: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1',
    needsKey: true,
    keyHint: 'Create a key at openrouter.ai/keys — one key covers both models' },
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1',
    needsKey: true,
    keyHint: 'Create a key at platform.openai.com; enter a model your account has (Test connection checks it)' },
  { id: 'ollama', label: 'Local (Ollama)', endpoint: 'http://localhost:11434/v1',
    needsKey: false,
    keyHint: 'Runs on this computer, no key needed; enter a model you have pulled (ollama pull …)' },
];

function presetById(id) { return PRESETS.find((p) => p.id === id) || null; }

/** Which preset the saved endpoint belongs to, or 'custom' / '' (not set). */
function presetForEndpoint(url) {
  const u = String(url || '').replace(/\/+$/, '');
  if (!u) return '';
  const p = PRESETS.find((x) => x.endpoint.replace(/\/+$/, '') === u);
  return p ? p.id : 'custom';
}

module.exports = { PRESETS, presetById, presetForEndpoint };
