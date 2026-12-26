'use strict';
/**
 * #140 — prompt caching for document extraction: the stable system prompt
 * (chart of accounts, VAT codes, vendors) carries a cache breakpoint for the
 * models that only cache what is marked; others get it unchanged.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { systemMessage } = require('../src/agent-loop');

test('Anthropic and Gemini models get a cache_control breakpoint on the system prompt', () => {
  for (const m of ['anthropic/claude-sonnet-4.5', 'claude-3-5-haiku', 'google/gemini-2.5-pro']) {
    const msg = systemMessage(m, 'ACCOUNTS…');
    assert.equal(msg.role, 'system');
    assert.deepEqual(msg.content, [{ type: 'text', text: 'ACCOUNTS…', cache_control: { type: 'ephemeral' } }], m);
  }
});

test('other models (OpenAI, DeepSeek, local) get the plain system prompt — they cache by themselves', () => {
  for (const m of ['gpt-4o-mini', 'openai/gpt-4.1', 'deepseek/deepseek-chat', 'llama3.1:8b', '', undefined]) {
    assert.deepEqual(systemMessage(m, 'ACCOUNTS…'), { role: 'system', content: 'ACCOUNTS…' }, String(m));
  }
});
