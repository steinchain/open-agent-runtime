// Tests the provider against a stand-in for the Messages API. The stand-in is
// the `fetch` the specification lets a runtime give a provider, so these
// tests also show that the provider sends every request through it.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ProviderError } from '@standardagents/spec';
import { Runtime } from '@cintelisai/agent-runtime';
import { loadPackage } from '@cintelisai/agent-runtime/node';

import { anthropic } from '../dist/index.js';

const from = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** The events the API streams for an answer made of these blocks. */
function sse(blocks, { model = 'claude-fable-5-2', stop = 'end_turn', usage = { input_tokens: 100, output_tokens: 20 }, details } = {}) {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      const half = Math.ceil(block.text.length / 2);
      for (const text of [block.text.slice(0, half), block.text.slice(half)]) {
        if (text) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
      }
    } else if (block.type === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
    } else if (block.type === 'tool_use') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      const json = block.partial ?? JSON.stringify(block.input);
      const half = Math.ceil(json.length / 2);
      for (const partial_json of [json.slice(0, half), json.slice(half)]) {
        events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } });
      }
    } else {
      events.push({ type: 'content_block_start', index, content_block: block });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...(details ? { stop_details: details } : {}) }, usage: { output_tokens: usage.output_tokens } });
  events.push({ type: 'message_stop' });
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

/** A `fetch` that answers from a list and keeps what it was sent. */
function fakeApi(answers) {
  const calls = [];
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.json() });
    const answer = answers[calls.length - 1];
    if (!answer) return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'no more answers' } }), { status: 500 });
    if (answer.status) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'error', message: answer.message } }), {
        status: answer.status,
        headers: { 'content-type': 'application/json', ...answer.headers },
      });
    }
    return new Response(answer, { headers: { 'content-type': 'text/event-stream' } });
  };
  return { fetch, calls };
}

async function chunksOf(provider, request) {
  const chunks = [];
  for await (const chunk of await provider.stream(request)) chunks.push(chunk);
  return chunks;
}

const weather = { type: 'function', function: { name: 'weather', description: 'Gets the weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };

test('a request becomes a Messages API request', async () => {
  const api = fakeApi([sse([{ type: 'text', text: 'Hi.' }])]);
  const provider = anthropic({ apiKey: 'sk-ant-api03-test', fetch: api.fetch, defaultHeaders: { 'x-team': 'agents' } });
  await chunksOf(provider, {
    model: 'claude-fable-5-2',
    messages: [
      { role: 'system', content: 'You help.' },
      { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }] },
      { role: 'assistant', content: 'Let me check.', toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }, { id: 't2', name: 'weather', arguments: { city: 'Perth' } }] },
      { role: 'tool', toolCallId: 't1', toolName: 'weather', content: 'Sunny' },
      { role: 'tool', toolCallId: 't2', toolName: 'weather', content: { type: 'error', error: 'No such city' } },
      { role: 'system', content: 'Be brief now.' },
      { role: 'user', content: 'And tomorrow?' },
    ],
    tools: [weather],
    toolChoice: 'required',
    parallelToolCalls: false,
    reasoning: { level: 66 },
  });

  const [{ url, headers, body }] = api.calls;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers.authorization, 'Bearer sk-ant-api03-test');
  assert.equal(headers['x-team'], 'agents');
  assert.deepEqual(headers['anthropic-beta'].split(',').sort(), ['server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01']);
  assert.equal(body.stream, true);
  assert.equal(body.system, 'You help.');
  assert.equal(body.max_tokens, 64000);
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'What is this?' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 't1', name: 'weather', input: { city: 'Sydney' } }, { type: 'tool_use', id: 't2', name: 'weather', input: { city: 'Perth' } }] },
    {
      role: 'user',
      // Both results in one message, before anything else in it.
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'Sunny' },
        { type: 'tool_result', tool_use_id: 't2', content: 'No such city', is_error: true },
        { type: 'text', text: '<system>\nBe brief now.\n</system>' },
        { type: 'text', text: 'And tomorrow?' },
      ],
    },
  ]);
  assert.deepEqual(body.tools, [{ type: 'custom', name: 'weather', description: 'Gets the weather', input_schema: weather.function.parameters, eager_input_streaming: true }]);
  // This model refuses a forced tool choice, so `required` is sent as `auto`.
  assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.deepEqual(body.output_config, { effort: 'high' });
  assert.equal(body.fallbacks, 'default');
});

test('each family of models gets the reasoning settings it takes', async () => {
  const bodyFor = async (model, extra = {}) => {
    const api = fakeApi([sse([{ type: 'text', text: 'Hi.' }], { model })]);
    await chunksOf(anthropic({ apiKey: 'k', fetch: api.fetch }), { model, messages: [{ role: 'user', content: 'Hi' }], tools: [weather], toolChoice: 'required', ...extra });
    return api.calls[0];
  };

  const older = await bodyFor('claude-opus-4-8');
  assert.equal(older.body.thinking, undefined);
  assert.equal(older.body.fallbacks, undefined);
  assert.equal(older.headers['anthropic-beta'], undefined);
  assert.deepEqual(older.body.tool_choice, { type: 'any' });
  assert.equal((await bodyFor('claude-opus-4-8', { reasoning: { level: 100 } })).body.output_config.effort, 'max');

  const budget = await bodyFor('claude-haiku-4-5', { reasoning: { maxTokens: 4000 } });
  assert.deepEqual(budget.body.thinking, { type: 'enabled', budget_tokens: 4000 });
  assert.equal((await bodyFor('claude-haiku-4-5')).body.thinking, undefined);

  const current = await bodyFor('claude-opus-5-5', { providerOptions: { fallbacks: false, showThinking: false, cache: false, body: { speed: 'fast' } } });
  assert.deepEqual(current.body.thinking, { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.equal(current.body.fallbacks, undefined);
  assert.equal(current.body.cache_control, undefined);
  assert.equal(current.body.speed, 'fast');
  assert.deepEqual(current.body.tool_choice, { type: 'auto' });
});

test('a streamed answer comes out as chunks, with what it cost', async () => {
  const blocks = [
    { type: 'thinking', thinking: 'They want the weather.', signature: 'sig-1' },
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', id: 't1', name: 'weather', input: { city: 'Sydney' } },
  ];
  const api = fakeApi([sse(blocks, { stop: 'tool_use', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 500 } })]);
  const chunks = await chunksOf(anthropic({ apiKey: 'k', fetch: api.fetch }), { model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'Weather?' }], tools: [weather] });

  assert.deepEqual(chunks.slice(0, -1), [
    { type: 'reasoning-delta', delta: 'They want the weather.' },
    { type: 'reasoning-done' },
    { type: 'content-delta', delta: 'Check' },
    { type: 'content-delta', delta: 'ing.' },
    { type: 'content-done' },
    { type: 'tool-call-start', id: 't1', name: 'weather' },
    { type: 'tool-call-delta', id: 't1', argumentsDelta: '{"city":"' },
    { type: 'tool-call-delta', id: 't1', argumentsDelta: 'Sydney"}' },
    { type: 'tool-call-done', id: 't1', arguments: { city: 'Sydney' } },
  ]);
  const finish = chunks.at(-1);
  assert.equal(finish.finishReason, 'tool_calls');
  assert.deepEqual(finish.usage, {
    promptTokens: 5000,
    completionTokens: 500,
    totalTokens: 5500,
    cachedTokens: 4000,
    provider: 'anthropic',
    // 1000 at $8, 4000 cached at $0.20, and 500 out at $40, for each million.
    cost: (1000 * 8 + 4000 * 0.2 + 500 * 40) / 1e6,
    pricing: { inputPerMillion: 8, outputPerMillion: 40, cachedInputPerMillion: 0.2 },
  });
  // The turn's own blocks are kept, signature and all.
  assert.equal(finish.reasoningDetails[0].format, 'anthropic-messages-v1');
  assert.deepEqual(JSON.parse(finish.reasoningDetails[0].data), blocks);

  const again = fakeApi([sse(blocks, { stop: 'tool_use' })]);
  const response = await anthropic({ apiKey: 'k', fetch: again.fetch }).generate({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'Weather?' }], tools: [weather] });
  assert.equal(response.content, 'Checking.');
  assert.equal(response.reasoning, 'They want the weather.');
  assert.deepEqual(response.toolCalls, [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }]);
  assert.equal(again.calls[0].body.max_tokens, 16000);
  assert.equal(again.calls[0].body.tools[0].eager_input_streaming, undefined);
});

test('an earlier turn goes back as the model wrote it, unless something changed it', async () => {
  const raw = [
    { type: 'thinking', thinking: 'Hm.', signature: 'sig-1' },
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', id: 't1', name: 'weather', input: { city: 'Sydney' } },
  ];
  const details = [{ type: 'encrypted', format: 'anthropic-messages-v1', data: JSON.stringify(raw) }];
  const sent = async (assistant) => {
    const api = fakeApi([sse([{ type: 'text', text: 'Sunny.' }])]);
    await chunksOf(anthropic({ apiKey: 'k', fetch: api.fetch }), {
      model: 'claude-fable-5-2',
      messages: [{ role: 'user', content: 'Weather?' }, assistant, { role: 'tool', toolCallId: 't1', toolName: 'weather', content: 'Sunny' }],
      tools: [weather],
    });
    return api.calls[0].body.messages[1].content;
  };
  const turn = { role: 'assistant', content: 'Checking.', reasoningDetails: details, toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }] };

  assert.deepEqual(await sent(turn), raw);
  // A hook changed the text, so the reasoning that went with the old text is left out.
  assert.deepEqual(await sent({ ...turn, content: 'Looking.' }), [{ type: 'text', text: 'Looking.' }, raw[2]]);

  // After a switch to another model part of the way through a turn, the first
  // model's reasoning and calls stay out, and the marker of the switch stays in.
  const switched = [raw[0], { type: 'text', text: 'Check' }, { type: 'fallback', from: { model: 'claude-fable-5-2' }, to: { model: 'claude-opus-4-8' } }, { type: 'text', text: 'ing.' }, raw[2]];
  const moved = await sent({ ...turn, reasoningDetails: [{ type: 'encrypted', format: 'anthropic-messages-v1', data: JSON.stringify(switched) }] });
  assert.deepEqual(moved, switched.slice(1));
});

test('a refusal, a cut-off tool call, and a pause are each handled', async () => {
  const request = { model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'Go' }], tools: [weather] };

  const declined = fakeApi([sse([], { stop: 'refusal', details: { type: 'refusal', category: 'cyber', explanation: 'Not allowed.' } })]);
  await assert.rejects(chunksOf(anthropic({ apiKey: 'k', fetch: declined.fetch }), request), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.message, 'The model declined this request (category: cyber). Not allowed.');
    assert.equal(error.isRetryable, false);
    return true;
  });

  // A tool call that the token limit cut short is not run.
  const cut = fakeApi([sse([{ type: 'text', text: 'Here goes.' }, { type: 'tool_use', id: 't1', name: 'weather', input: {}, partial: '{"city":"Syd' }], { stop: 'max_tokens' })]);
  const chunks = await chunksOf(anthropic({ apiKey: 'k', fetch: cut.fetch }), request);
  assert.equal(chunks.some((chunk) => chunk.type === 'tool-call-done'), false);
  assert.equal(chunks.at(-1).finishReason, 'length');

  // A turn that pauses is sent back as it is, and carries on.
  const search = { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'weather' } };
  const paused = fakeApi([sse([search], { stop: 'pause_turn' }), sse([{ type: 'text', text: 'Sunny.' }])]);
  const resumed = await chunksOf(anthropic({ apiKey: 'k', fetch: paused.fetch }), {
    ...request,
    tools: [{ type: 'function', function: { name: 'web_search', description: '' }, executionMode: 'provider' }],
  });
  assert.deepEqual(paused.calls[0].body.tools, [{ type: 'web_search_20260209', name: 'web_search' }]);
  assert.deepEqual(paused.calls[1].body.messages.at(-1), { role: 'assistant', content: [search] });
  assert.deepEqual(resumed.map((chunk) => chunk.type), ['provider-tool-done', 'content-delta', 'content-delta', 'content-done', 'finish']);
});

test('API errors come out as provider errors', async () => {
  const failing = async (answer) => {
    const api = fakeApi([answer]);
    try {
      await chunksOf(anthropic({ apiKey: 'k', fetch: api.fetch }), { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Hi' }] });
    } catch (error) {
      return error;
    }
    throw new Error('expected a failure');
  };
  const limited = await failing({ status: 429, message: 'Slow down', headers: { 'retry-after': '7' } });
  assert.ok(limited instanceof ProviderError);
  assert.deepEqual([limited.code, limited.statusCode, limited.retryAfter, limited.isRetryable, limited.origin], ['rate_limit', 429, 7, true, 'provider:anthropic']);
  assert.deepEqual([(await failing({ status: 401, message: 'Bad key' })).code, (await failing({ status: 400, message: 'Bad request' })).code], ['auth_error', 'invalid_request']);
  const down = await failing({ status: 529, message: 'Overloaded' });
  assert.deepEqual([down.code, down.isRetryable], ['server_error', true]);
});

test('a published agent runs on this provider, in this runtime', async () => {
  const ball = {
    name: 'ball',
    title: 'A ball',
    width: 200,
    height: 100,
    shapes: [{ id: 'b', type: 'circle', x: 40, y: 50, r: 10 }],
    steps: [{ targets: ['b'], to: { x: 160 }, duration: 600 }],
  };
  const first = [{ type: 'thinking', thinking: 'A simple move.', signature: 'sig-1' }, { type: 'tool_use', id: 't1', name: 'create_animation', input: ball }];
  const api = fakeApi([sse(first, { stop: 'tool_use' }), sse([{ type: 'text', text: 'Here it is.' }])]);

  const motion = await loadPackage('@cintelisai/motion-agent', from);
  // The package was written with another `anthropic` provider. This one takes its place.
  const runtime = new Runtime({ packages: [motion], providers: { anthropic }, env: { ANTHROPIC_API_KEY: 'sk-ant-api03-test' }, fetch: api.fetch });
  const thread = await runtime.createThread('motion_designer');
  const run = thread.send('A ball that moves');
  const reasoning = [];
  for await (const event of run) if (event.type === 'reasoning_chunk') reasoning.push(event.chunk);
  const result = await run.done;

  assert.equal(result.text, 'Here it is.');
  assert.equal(result.attachments[0].mimeType, 'image/svg+xml');
  assert.deepEqual(reasoning, ['A simple move.']);
  assert.equal(api.calls[0].headers.authorization, 'Bearer sk-ant-api03-test');
  assert.equal(api.calls[0].body.model, 'claude-fable-5-2');
  assert.equal(api.calls[0].body.system, (await motion.prompts.motion_designer()).prompt);
  // The second request carried the first turn back exactly, then the tool's result.
  const [, assistant, results] = api.calls[1].body.messages;
  assert.deepEqual(assistant.content, first);
  assert.equal(results.content[0].type, 'tool_result');
  assert.equal(results.content[0].tool_use_id, 't1');
  assert.ok(result.usage.cost > 0);
});
