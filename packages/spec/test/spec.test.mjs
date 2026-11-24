// Tests the functions of the format. The types are checked by compiling the
// runtime, the provider and the command-line tool against them.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  defineAgent,
  defineHandler,
  defineHook,
  defineModel,
  definePrompt,
  defineTool,
  mapReasoningLevel,
  namedProvider,
  parseQualifiedName,
  ProviderError,
} from '../dist/index.js';

test('defineTool fills in what was left out', () => {
  const tool = defineTool({
    description: 'Does a thing',
    execute: async () => 'done',
    variables: [{ name: 'KEY', type: 'secret', required: true }, { name: 'NOTE', type: 'other' }],
  });
  assert.equal(tool.args, null);
  assert.deepEqual(tool.variables, [
    { name: 'KEY', type: 'secret', required: true, description: '' },
    { name: 'NOTE', type: 'text', required: false, description: '' },
  ]);
  assert.throws(() => defineTool({ description: '', execute: async () => '' }), /needs a description/);
  assert.throws(() => defineTool({ description: 'x' }), /needs an execute function/);
});

test('definePrompt and defineAgent refuse what cannot run', () => {
  const prompt = { name: 'p', toolDescription: 'Helps', model: 'm', prompt: 'You help.' };
  assert.equal(definePrompt(prompt), prompt);
  assert.throws(() => definePrompt({ ...prompt, name: 'a/b' }), /has a '\/'/);
  assert.throws(() => definePrompt({ ...prompt, model: '' }), /needs a model/);
  assert.throws(() => definePrompt({ ...prompt, toolChoice: 'always' }), /auto, none, required/);

  const agent = { name: 'a', sideA: { prompt: 'p' }, sideB: { human: true } };
  assert.equal(defineAgent(agent), agent);
  assert.throws(() => defineAgent({ name: 'a', sideA: { prompt: 'p' } }), /needs sideB/);
  assert.throws(() => defineAgent({ ...agent, sideB: { human: true, prompt: 'p' } }), /exactly one of/);
  assert.throws(() => defineAgent({ ...agent, sideB: {} }), /exactly one of/);
});

test('defineModel, defineHandler and defineHook check their parts', () => {
  const provider = namedProvider('anthropic');
  assert.equal(defineModel({ name: 'm', provider, model: 'x' }).provider, provider);
  assert.throws(() => defineModel({ name: 'm', provider: 'anthropic', model: 'x' }), /needs a provider/);
  assert.throws(() => defineHandler({}), /needs an execute function/);
  assert.throws(() => defineHook({ hook: 'tool_call_done', execute: () => {} }), /needs an id/);
  assert.equal(defineHook({ hook: 'tool_call_done', id: 'watch', execute: () => {} }).id, 'watch');
});

test('a named provider has a name and nothing else', () => {
  const provider = namedProvider('anthropic');
  assert.equal(provider.name, 'anthropic');
  assert.throws(() => provider({ apiKey: '' }), /no provider named 'anthropic'/);
  assert.throws(() => namedProvider(''), /needs the name/);
});

test('a provider error says whether to try again', () => {
  const busy = new ProviderError('busy', 'rate_limit', 429, 2, { origin: 'provider:test' });
  assert.ok(busy instanceof Error);
  assert.equal(busy.name, 'ProviderError');
  assert.deepEqual([busy.code, busy.statusCode, busy.retryAfter, busy.origin, busy.isRetryable], ['rate_limit', 429, 2, 'provider:test', true]);
  assert.equal(new ProviderError('down', 'server_error').isRetryable, true);
  assert.equal(new ProviderError('slow', 'timeout').isRetryable, true);
  assert.equal(new ProviderError('bad key', 'auth_error', 401).isRetryable, false);
  assert.equal(new ProviderError('bad request', 'invalid_request').isRetryable, false);
  assert.equal(new ProviderError('what').code, 'unknown');
});

test('a reasoning level maps to the highest step at or below it', () => {
  const levels = { 0: null, 10: 'low', 40: 'medium', 70: 'high' };
  assert.equal(mapReasoningLevel(0, levels), null);
  assert.equal(mapReasoningLevel(10, levels), 'low');
  assert.equal(mapReasoningLevel(69, levels), 'medium');
  assert.equal(mapReasoningLevel(100, levels), 'high');
  assert.equal(mapReasoningLevel(5, { 20: 'low' }), 'low');
  assert.equal(mapReasoningLevel(50, {}), null);
});

test('a qualified name splits at its last slash', () => {
  assert.deepEqual(parseQualifiedName('helper'), [null, 'helper']);
  assert.deepEqual(parseQualifiedName('tools/helper'), ['tools', 'helper']);
  assert.deepEqual(parseQualifiedName('@scope/package/helper'), ['@scope/package', 'helper']);
});
