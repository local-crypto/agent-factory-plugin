'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modelCandidates, completeWithFallback } = require('../lib/model-router.cjs');

const config = { agents: { defaults: { model: { primary: 'xai/grok-4.5', fallbacks: ['openai/gpt-6-luna', 'ollama/qwen3.5:4b'] } } } };

test('model candidates preserve configured primary/fallback order and deduplicate', () => {
  assert.deepEqual(modelCandidates(config), ['xai/grok-4.5', 'openai/gpt-6-luna', 'ollama/qwen3.5:4b']);
  const override = { agents: { entries: { main: { model: { primary: 'openai/gpt-6-luna', fallbacks: ['openai/gpt-6-luna', 'ollama/qwen3.5:4b'] } } }, defaults: config.agents.defaults } };
  assert.deepEqual(modelCandidates(override), ['openai/gpt-6-luna', 'ollama/qwen3.5:4b']);
  assert.deepEqual(modelCandidates({ agents: { defaults: { model: 'ollama/qwen3.5:4b' } } }), ['ollama/qwen3.5:4b']);
});

test('completion falls through unavailable providers and stopReason=error in configured order', async () => {
  const calls = [];
  const result = await completeWithFallback({ config, request: { messages: [{ role: 'user', content: 'x' }] }, purpose: 'test', invoke: async params => {
    calls.push(params);
    if (params.model === 'xai/grok-4.5') throw new Error('auth unavailable');
    if (params.model === 'openai/gpt-6-luna') return { text: '', stopReason: 'error' };
    return { text: 'ok', stopReason: 'stop' };
  } });
  assert.deepEqual(calls.map(call => call.model), ['xai/grok-4.5', 'openai/gpt-6-luna', 'ollama/qwen3.5:4b']);
  assert.ok(calls.every(call => call.purpose === 'test'));
  assert.equal(result.text, 'ok');
});

test('regression: denied model override fails fast with the missing scoped-policy setting', async () => {
  let calls = 0;
  await assert.rejects(completeWithFallback({ config, request: {}, invoke: async () => {
    calls += 1;
    throw new Error('Plugin LLM completion cannot override the target model');
  } }), /Gateway plugin LLM policy.*allowModelOverride/);
  assert.equal(calls, 1, 'do not retry the same authorization denial against every model');
});

test('completion fails clearly after all configured models and preserves aborts', async () => {
  await assert.rejects(completeWithFallback({ config, request: {}, invoke: async () => { throw new Error('offline'); } }), /All configured Factory models failed.*offline/);
  const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' });
  await assert.rejects(completeWithFallback({ config, request: { signal: { aborted: true } }, invoke: async () => { throw aborted; } }), /cancelled/);
});
