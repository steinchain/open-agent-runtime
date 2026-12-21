// Tests the provider against a stand-in for Bedrock's Converse API. The
// stand-in is the `fetch` the specification lets a runtime give a provider,
// so these tests also show that the provider sends every request through it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';

import { ProviderError } from '@cintelisai/agent-spec';
import { Runtime } from '@cintelisai/agent-runtime';
import { loadPackage } from '@cintelisai/agent-runtime/node';

import { bedrock } from '../dist/index.js';

const from = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const GLM = 'global.zai.glm-5.3';

/** One message of an AWS event stream: a length, headers, a payload, and two checksums. */
function frame(headers, payload) {
  const head = Buffer.concat(
    Object.entries(headers).map(([name, value]) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(Buffer.byteLength(value));
      return Buffer.concat([Buffer.from([Buffer.byteLength(name)]), Buffer.from(name), Buffer.from([7]), length, Buffer.from(value)]);
    }),
  );
  const body = Buffer.from(payload);
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(16 + head.length + body.length, 0);
  prelude.writeUInt32BE(head.length, 4);
  const preludeSum = Buffer.alloc(4);
  preludeSum.writeUInt32BE(crc32(prelude));
  const most = Buffer.concat([prelude, preludeSum, head, body]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(most));
  return Buffer.concat([most, sum]);
}

const event = (type, data) => frame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, JSON.stringify(data));

/** The events the API streams for an answer made of these blocks. */
function stream(blocks, { stop = 'end_turn', usage = { inputTokens: 100, outputTokens: 20 } } = {}) {
  const events = [event('messageStart', { role: 'assistant' })];
  const halves = (text) => [text.slice(0, Math.ceil(text.length / 2)), text.slice(Math.ceil(text.length / 2))].filter(Boolean);
  blocks.forEach((block, contentBlockIndex) => {
    if (block.text !== undefined) {
      for (const text of halves(block.text)) events.push(event('contentBlockDelta', { contentBlockIndex, delta: { text } }));
    } else if (block.reasoning !== undefined) {
      events.push(event('contentBlockDelta', { contentBlockIndex, delta: { reasoningContent: { text: block.reasoning } } }));
      if (block.signature) events.push(event('contentBlockDelta', { contentBlockIndex, delta: { reasoningContent: { signature: block.signature } } }));
    } else {
      events.push(event('contentBlockStart', { contentBlockIndex, start: { toolUse: { toolUseId: block.id, name: block.name } } }));
      for (const input of halves(block.partial ?? JSON.stringify(block.input))) events.push(event('contentBlockDelta', { contentBlockIndex, delta: { toolUse: { input } } }));
    }
    events.push(event('contentBlockStop', { contentBlockIndex }));
  });
  events.push(event('messageStop', { stopReason: stop }));
  events.push(event('metadata', { usage: { ...usage, totalTokens: 0 }, metrics: { latencyMs: 1 } }));
  return Buffer.concat(events);
}

/** A `fetch` that answers from a list and keeps what it was sent. */
function fakeApi(answers) {
  const calls = [];
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.json() });
    const answer = answers[calls.length - 1];
    if (!answer) return new Response(JSON.stringify({ message: 'no more answers' }), { status: 500, headers: { 'x-amzn-errortype': 'InternalServerException' } });
    if (answer.status) {
      return new Response(JSON.stringify({ message: answer.message }), {
        status: answer.status,
        headers: { 'content-type': 'application/json', 'x-amzn-errortype': answer.name, ...answer.headers },
      });
    }
    return new Response(answer, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  };
  return { fetch, calls };
}

const keys = { region: 'us-west-2', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'session' };
const provider = (api, more = {}) => bedrock({ apiKey: '', ...keys, fetch: api.fetch, ...more });

async function chunksOf(made, request) {
  const chunks = [];
  for await (const chunk of await made.stream(request)) chunks.push(chunk);
  return chunks;
}

const weather = { type: 'function', function: { name: 'weather', description: 'Gets the weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
const weatherSpec = { toolSpec: { name: 'weather', description: 'Gets the weather', inputSchema: { json: weather.function.parameters } } };

test('a request becomes a Converse request, signed with AWS credentials', async () => {
  const api = fakeApi([stream([{ text: 'Hi.' }])]);
  await chunksOf(provider(api, { defaultHeaders: { 'x-team': 'agents' } }), {
    model: GLM,
    messages: [
      { role: 'system', content: 'You help.' },
      { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }] },
      { role: 'assistant', content: 'Let me check.', toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }, { id: 't2', name: 'weather', arguments: { city: 'Perth' } }] },
      { role: 'tool', toolCallId: 't1', toolName: 'weather', content: 'Sunny' },
      { role: 'tool', toolCallId: 't2', toolName: 'weather', content: { type: 'error', error: 'No such city' } },
      { role: 'system', content: 'Be brief now.' },
      { role: 'user', content: 'And tomorrow?' },
    ],
    tools: [weather, { type: 'function', function: { name: 'web_search', description: '' }, executionMode: 'provider' }],
    toolChoice: 'required',
    reasoning: { level: 66 },
    temperature: 0.2,
    stopSequences: ['END'],
    responseFormat: { type: 'json', schema: { type: 'object' }, name: 'verdict' },
  });

  const [{ url, headers, body }] = api.calls;
  assert.equal(url, `https://bedrock-runtime.us-west-2.amazonaws.com/model/${GLM}/converse-stream`);
  assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-west-2\/bedrock\/aws4_request/);
  assert.equal(headers['x-amz-security-token'], 'session');
  assert.equal(headers['x-team'], 'agents');
  assert.deepEqual(body.system, [{ text: 'You help.' }]);
  assert.deepEqual(body.messages, [
    // This model reads text only, so the picture becomes a note.
    { role: 'user', content: [{ text: 'What is this?' }, { text: '[An image the model cannot read: image/png]' }] },
    { role: 'assistant', content: [{ text: 'Let me check.' }, { toolUse: { toolUseId: 't1', name: 'weather', input: { city: 'Sydney' } } }, { toolUse: { toolUseId: 't2', name: 'weather', input: { city: 'Perth' } } }] },
    {
      role: 'user',
      // Both results in one message, before anything else in it.
      content: [
        { toolResult: { toolUseId: 't1', content: [{ text: 'Sunny' }], status: 'success' } },
        { toolResult: { toolUseId: 't2', content: [{ text: 'No such city' }], status: 'error' } },
        { text: '<system>\nBe brief now.\n</system>' },
        { text: 'And tomorrow?' },
      ],
    },
  ]);
  // Bedrock runs no tools of its own, so only the agent's tool is listed.
  assert.deepEqual(body.toolConfig, { tools: [weatherSpec], toolChoice: { any: {} } });
  assert.deepEqual(body.inferenceConfig, { maxTokens: 32000, temperature: 0.2, stopSequences: ['END'] });
  assert.deepEqual(body.additionalModelRequestFields, { reasoning_effort: 'high' });
  assert.deepEqual(body.outputConfig, { textFormat: { type: 'json_schema', structure: { jsonSchema: { schema: '{"type":"object"}', name: 'verdict' } } } });
});

test('options, tool choices and other models change the request', async () => {
  const sent = async (request, more) => {
    const api = fakeApi([stream([{ text: 'Hi.' }])]);
    await chunksOf(provider(api, more), { model: GLM, messages: [{ role: 'user', content: 'Hi' }], ...request });
    return api.calls[0];
  };

  // With no effort asked for, none is sent, and the model uses its own.
  const plain = await sent({});
  assert.equal(plain.body.additionalModelRequestFields, undefined);
  assert.equal(plain.body.toolConfig, undefined);

  const named = await sent({ tools: [weather], toolChoice: { name: 'weather' } });
  assert.deepEqual(named.body.toolConfig.toolChoice, { tool: { name: 'weather' } });
  const loose = await sent({ tools: [weather], toolChoice: 'required', providerOptions: { forceToolChoice: false } });
  assert.equal(loose.body.toolConfig.toolChoice, undefined);

  // The API cannot forbid tools. A conversation without tool calls lists none.
  assert.equal((await sent({ tools: [weather], toolChoice: 'none' })).body.toolConfig, undefined);
  // One with tool calls must list them, so the model is told not to call any.
  const used = await sent({
    tools: [weather],
    toolChoice: 'none',
    messages: [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: null, toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }] },
      { role: 'tool', toolCallId: 't1', toolName: 'weather', content: '' },
    ],
  });
  assert.deepEqual(used.body.toolConfig, { tools: [weatherSpec] });
  assert.deepEqual(used.body.system, [{ text: 'Do not call any tool in this turn. Answer in text.' }]);
  assert.deepEqual(used.body.messages[2].content, [{ toolResult: { toolUseId: 't1', content: [{ text: '(no output)' }], status: 'success' } }]);

  const tuned = await sent({
    messages: [{ role: 'system', content: 'You help.' }, { role: 'user', content: 'Hi' }],
    reasoning: { level: 10 },
    providerOptions: { cache: true, additionalModelRequestFields: { seed: 7 }, body: { serviceTier: { type: 'flex' } } },
  });
  assert.deepEqual(tuned.body.system, [{ text: 'You help.' }, { cachePoint: { type: 'default' } }]);
  assert.deepEqual(tuned.body.additionalModelRequestFields, { reasoning_effort: 'low', seed: 7 });
  assert.deepEqual(tuned.body.serviceTier, { type: 'flex' });

  // Another model on Bedrock gets pictures, and none of GLM's own settings.
  const other = await sent({ model: 'us.example.vision-1', reasoning: { level: 66 }, messages: [{ role: 'user', content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }] }] });
  assert.deepEqual(other.body.messages[0].content, [{ image: { format: 'png', source: { bytes: 'AAAA' } } }]);
  assert.equal(other.body.additionalModelRequestFields, undefined);
  assert.equal(other.body.inferenceConfig, undefined);

  // An application inference profile's ARN does not name its model. With the model
  // behind it given, the request goes to the profile under that model's rules.
  const profile = 'arn:aws:bedrock:ap-southeast-2:111122223333:application-inference-profile/abc123def456';
  const pictured = { model: profile, reasoning: { level: 66 }, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }] }] };
  const tagged = await sent({ ...pictured, providerOptions: { baseModel: GLM } });
  assert.equal(decodeURIComponent(new URL(tagged.url).pathname), `/model/${profile}/converse-stream`);
  assert.deepEqual(tagged.body.additionalModelRequestFields, { reasoning_effort: 'high' });
  assert.deepEqual(tagged.body.inferenceConfig, { maxTokens: 32000 });
  assert.deepEqual(tagged.body.messages[0].content, [{ text: 'Hi' }, { text: '[An image the model cannot read: image/png]' }]);
  // Without it, the profile is called as a model this provider knows nothing about.
  const untold = await sent(pictured);
  assert.equal(untold.body.additionalModelRequestFields, undefined);
  assert.equal(untold.body.messages[0].content[1].image.format, 'png');

  // A Bedrock API key goes as a bearer token, and another address is used when given.
  const keyed = fakeApi([stream([{ text: 'Hi.' }])]);
  await chunksOf(bedrock({ apiKey: 'bedrock-key', region: 'us-west-2', baseUrl: 'https://vpce.example.com', fetch: keyed.fetch }), { model: GLM, messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(keyed.calls[0].headers.authorization, 'Bearer bedrock-key');
  assert.equal(keyed.calls[0].url, `https://vpce.example.com/model/${GLM}/converse-stream`);
});

test('a streamed answer comes out as chunks, with what it cost', async () => {
  const blocks = [
    { reasoning: 'They want the weather.' },
    { text: 'Checking.' },
    { id: 't1', name: 'weather', input: { city: 'Sydney' } },
  ];
  const kept = [
    { reasoningContent: { reasoningText: { text: 'They want the weather.' } } },
    { text: 'Checking.' },
    { toolUse: { toolUseId: 't1', name: 'weather', input: { city: 'Sydney' } } },
  ];
  const api = fakeApi([stream(blocks, { stop: 'tool_use', usage: { inputTokens: 1000, cacheReadInputTokens: 4000, outputTokens: 500 } })]);
  const chunks = await chunksOf(provider(api), { model: GLM, messages: [{ role: 'user', content: 'Weather?' }], tools: [weather] });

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
    provider: 'bedrock',
    // 1000 at $1.68, 4000 cached at $0.312, and 500 out at $5.28, for each million.
    cost: (1000 * 1.68 + 4000 * 0.312 + 500 * 5.28) / 1e6,
    pricing: { inputPerMillion: 1.68, outputPerMillion: 5.28, cachedInputPerMillion: 0.312 },
  });
  // The turn's own blocks are kept, reasoning and all.
  assert.equal(finish.reasoningDetails[0].format, 'bedrock-converse-v1');
  assert.deepEqual(JSON.parse(finish.reasoningDetails[0].data), kept);

  const again = fakeApi([stream(blocks, { stop: 'tool_use' })]);
  const response = await provider(again).generate({ model: GLM, messages: [{ role: 'user', content: 'Weather?' }], tools: [weather] });
  assert.equal(response.content, 'Checking.');
  assert.equal(response.reasoning, 'They want the weather.');
  assert.deepEqual(response.toolCalls, [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }]);
  assert.equal(response.finishReason, 'tool_calls');

  // A call through an application inference profile is priced as the model behind it.
  const profiled = fakeApi([stream([{ text: 'Hi.' }], { usage: { inputTokens: 1000, outputTokens: 500 } })]);
  const viaProfile = (await chunksOf(provider(profiled), {
    model: 'arn:aws:bedrock:ap-southeast-2:111122223333:application-inference-profile/abc123def456',
    messages: [{ role: 'user', content: 'Hi' }],
    providerOptions: { baseModel: GLM },
  })).at(-1);
  assert.equal(viaProfile.usage.cost, (1000 * 1.68 + 500 * 5.28) / 1e6);

  // A model with no known price reports no cost.
  const unpriced = fakeApi([stream([{ text: 'Hi.' }])]);
  const last = (await chunksOf(provider(unpriced), { model: 'us.example.vision-1', messages: [{ role: 'user', content: 'Hi' }] })).at(-1);
  assert.equal(last.usage.cost, undefined);
  assert.equal(last.finishReason, 'stop');
});

test('an earlier turn goes back as the model wrote it, unless something changed it', async () => {
  const raw = [
    { reasoningContent: { reasoningText: { text: 'Hm.', signature: 'sig-1' } } },
    { text: 'Checking.' },
    { toolUse: { toolUseId: 't1', name: 'weather', input: { city: 'Sydney' } } },
  ];
  const sent = async (assistant) => {
    const api = fakeApi([stream([{ text: 'Sunny.' }])]);
    await chunksOf(provider(api), {
      model: GLM,
      messages: [{ role: 'user', content: 'Weather?' }, assistant, { role: 'tool', toolCallId: 't1', toolName: 'weather', content: 'Sunny' }],
      tools: [weather],
    });
    return api.calls[0].body.messages[1].content;
  };
  const turn = {
    role: 'assistant',
    content: 'Checking.',
    reasoningDetails: [{ type: 'encrypted', format: 'bedrock-converse-v1', data: JSON.stringify(raw) }],
    toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }],
  };

  assert.deepEqual(await sent(turn), raw);
  // A hook changed the text, so the reasoning that went with the old text is left out.
  assert.deepEqual(await sent({ ...turn, content: 'Looking.' }), [{ text: 'Looking.' }, raw[2]]);
  // A turn another provider wrote is built from its text and tool calls.
  assert.deepEqual(await sent({ ...turn, reasoningDetails: [{ type: 'encrypted', format: 'anthropic-messages-v1', data: '[]' }] }), [raw[1], raw[2]]);
});

test('a blocked answer, a cut-off tool call, and a broken one are each handled', async () => {
  const request = { model: GLM, messages: [{ role: 'user', content: 'Go' }], tools: [weather] };
  const call = { id: 't1', name: 'weather', input: {}, partial: '{"city":"Syd' };

  for (const [stop, message] of [['content_filtered', 'The model declined this request.'], ['guardrail_intervened', 'A guardrail blocked this request.']]) {
    await assert.rejects(chunksOf(provider(fakeApi([stream([], { stop })])), request), (error) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message, message);
      assert.equal(error.isRetryable, false);
      return true;
    });
  }

  // A tool call that the token limit cut short is not run.
  const cut = await chunksOf(provider(fakeApi([stream([{ text: 'Here goes.' }, call], { stop: 'max_tokens' })])), request);
  assert.equal(cut.some((chunk) => chunk.type === 'tool-call-done'), false);
  assert.equal(cut.at(-1).finishReason, 'length');
  assert.deepEqual(JSON.parse(cut.at(-1).reasoningDetails[0].data), [{ text: 'Here goes.' }]);

  // Nor is one whose arguments are not JSON, even when the model says it finished.
  const broken = await chunksOf(provider(fakeApi([stream([call], { stop: 'tool_use' })])), request);
  assert.equal(broken.some((chunk) => chunk.type === 'tool-call-done'), false);
  assert.equal(broken.at(-1).finishReason, 'error');

  // A tool that takes nothing is called with nothing.
  const empty = await chunksOf(provider(fakeApi([stream([{ id: 't1', name: 'weather', partial: '' }], { stop: 'tool_use' })])), request);
  assert.deepEqual(empty.at(-2), { type: 'tool-call-done', id: 't1', arguments: {} });

  // An empty text block, which GLM sends beside a tool call, is not reported as text.
  const hollow = Buffer.concat([
    event('messageStart', { role: 'assistant' }),
    event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: '' } }),
    event('contentBlockStop', { contentBlockIndex: 0 }),
    event('messageStop', { stopReason: 'end_turn' }),
    event('metadata', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
  ]);
  assert.deepEqual((await chunksOf(provider(fakeApi([hollow])), request)).map((chunk) => chunk.type), ['finish']);

  // A stream that ends with no stop reason is a failure that may pass on another try.
  const short = Buffer.concat([event('messageStart', { role: 'assistant' }), event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } })]);
  await assert.rejects(chunksOf(provider(fakeApi([short])), request), (error) => error instanceof ProviderError && error.code === 'server_error' && error.isRetryable);
});

test('API errors come out as provider errors', async () => {
  const failing = async (answer) => {
    try {
      await chunksOf(provider(fakeApi([answer])), { model: GLM, messages: [{ role: 'user', content: 'Hi' }] });
    } catch (error) {
      return error;
    }
    throw new Error('expected a failure');
  };
  const limited = await failing({ status: 429, name: 'ThrottlingException', message: 'Slow down', headers: { 'retry-after': '7' } });
  assert.ok(limited instanceof ProviderError);
  assert.deepEqual([limited.code, limited.statusCode, limited.retryAfter, limited.isRetryable, limited.origin], ['rate_limit', 429, 7, true, 'provider:bedrock']);
  assert.equal(limited.message, 'Slow down');
  assert.deepEqual(
    [
      (await failing({ status: 403, name: 'AccessDeniedException', message: 'No access to this model' })).code,
      (await failing({ status: 400, name: 'ValidationException', message: 'Bad request' })).code,
      (await failing({ status: 408, name: 'ModelTimeoutException', message: 'Too slow' })).code,
      (await failing({ status: 404, name: 'ResourceNotFoundException', message: 'No such model' })).code,
    ],
    ['auth_error', 'invalid_request', 'timeout', 'invalid_request'],
  );
  const down = await failing({ status: 503, name: 'ServiceUnavailableException', message: 'Busy' });
  assert.deepEqual([down.code, down.isRetryable], ['server_error', true]);

  // A request that never gets an answer may pass on another try.
  const offline = bedrock({ apiKey: '', ...keys, fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(chunksOf(offline, { model: GLM, messages: [{ role: 'user', content: 'Hi' }] }), (error) => error instanceof ProviderError && error.code === 'server_error');

  // One the caller stopped is passed on as it is.
  const stopped = new AbortController();
  stopped.abort();
  const waiting = bedrock({ apiKey: '', ...keys, fetch: async (_url, init) => { init.signal.throwIfAborted(); } });
  await assert.rejects(chunksOf(waiting, { model: GLM, messages: [{ role: 'user', content: 'Hi' }], signal: stopped.signal }), (error) => !(error instanceof ProviderError) && error.name === 'AbortError');
});

test('a published agent runs on this provider, in this runtime', async () => {
  const ball = {
    name: 'ball',
    title: 'A ball',
    width: 200,
    height: 100,
    shapes: [{ id: 'b', type: 'circle', x: 40, y: 50, r: 10 }],
  };
  const api = fakeApi([stream([{ reasoning: 'A simple move.' }, { id: 't1', name: 'draw_sketch', input: ball }], { stop: 'tool_use' }), stream([{ text: 'Here it is.' }])]);

  const sketch = await loadPackage('@cintelisai/sketch-agent', from);
  // The package names the `anthropic` provider and carries none. This one takes
  // its place, and finds its region and credentials in the runtime's environment.
  const runtime = new Runtime({
    packages: [sketch],
    providers: { anthropic: bedrock },
    env: { AWS_REGION: 'ap-southeast-2', AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'secret' },
    fetch: api.fetch,
  });
  const thread = await runtime.createThread('sketcher');
  const run = thread.send('A ball that moves');
  const reasoning = [];
  for await (const item of run) if (item.type === 'reasoning_chunk') reasoning.push(item.chunk);
  const result = await run.done;

  assert.equal(result.text, 'Here it is.');
  assert.equal(result.attachments[0].mimeType, 'image/svg+xml');
  assert.deepEqual(reasoning, ['A simple move.']);
  assert.match(api.calls[0].url, /^https:\/\/bedrock-runtime\.ap-southeast-2\.amazonaws\.com\/model\//);
  assert.match(api.calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  assert.deepEqual(api.calls[0].body.system, [{ text: (await sketch.prompts.sketcher()).prompt }]);
  // The second request carried the first turn back exactly, then the tool's result.
  const [, assistant, results] = api.calls[1].body.messages;
  assert.deepEqual(assistant.content, [{ reasoningContent: { reasoningText: { text: 'A simple move.' } } }, { toolUse: { toolUseId: 't1', name: 'draw_sketch', input: ball } }]);
  assert.equal(results.content[0].toolResult.toolUseId, 't1');
});

test('failures that another try cannot fix are not tried again', async () => {
  const request = { model: GLM, messages: [{ role: 'user', content: 'Go' }] };

  // A failure Bedrock names part of the way through an answer.
  const failed = Buffer.concat([
    event('messageStart', { role: 'assistant' }),
    frame({ ':message-type': 'exception', ':exception-type': 'validationException', ':content-type': 'application/json' }, JSON.stringify({ message: 'The input is not valid.' })),
  ]);
  await assert.rejects(chunksOf(provider(fakeApi([failed])), request), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.isRetryable, false);
    return true;
  });

  // A request that cannot be built is never sent.
  const api = fakeApi([]);
  const picture = { model: 'us.example.vision-1', messages: [{ role: 'user', content: [{ type: 'image', data: '!!notbase64', mediaType: 'image/png' }] }] };
  await assert.rejects(chunksOf(provider(api), picture), (error) => error instanceof ProviderError && error.code === 'invalid_request' && !error.isRetryable);
  assert.equal(api.calls.length, 0);

  // A request the caller stopped comes back as the caller's own reason, whatever it is.
  const stopper = new AbortController();
  stopper.abort(new Error('user cancelled'));
  const stopped = (_input, init) => (init.signal?.aborted ? Promise.reject(init.signal.reason) : Promise.reject(new Error('The request was not stopped.')));
  await assert.rejects(chunksOf(bedrock({ apiKey: '', ...keys, fetch: stopped }), { ...request, signal: stopper.signal }), (error) => {
    assert.equal(error instanceof ProviderError, false);
    assert.equal(error.message, 'user cancelled');
    return true;
  });
});

test('prices, listed tools, the timeout and default headers', async () => {
  const cost = async (model) => {
    const answer = stream([{ text: 'Hi.' }], { usage: { inputTokens: 1000, outputTokens: 500 } });
    return (await chunksOf(provider(fakeApi([answer])), { model, messages: [{ role: 'user', content: 'Hi' }] })).at(-1).usage.cost;
  };
  // The same model is priced wherever its id sits in an ARN. A model that only starts like it is not.
  assert.equal(await cost('arn:aws:bedrock:us-west-2:111122223333:inference-profile/global.zai.glm-5.3'), (1000 * 1.68 + 500 * 5.28) / 1e6);
  assert.equal(await cost('global.zai.glm-5.35-mini'), undefined);

  // A conversation that used a tool lists it, even when this request offers none, and the model is told to call none.
  const history = {
    model: GLM,
    messages: [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: null, toolCalls: [{ id: 't1', name: 'weather', arguments: { city: 'Sydney' } }] },
      { role: 'tool', toolCallId: 't1', content: 'Sunny' },
      { role: 'user', content: 'Thanks. Sum it up.' },
    ],
  };
  const listed = fakeApi([stream([{ text: 'Sunny.' }])]);
  await chunksOf(provider(listed), history);
  assert.deepEqual(listed.calls[0].body.toolConfig, { tools: [{ toolSpec: { name: 'weather', inputSchema: { json: { type: 'object', properties: {} } } } }] });
  assert.deepEqual(listed.calls[0].body.system, [{ text: 'Do not call any tool in this turn. Answer in text.' }]);

  // The timeout is on the wait for an answer to start: an answer that arrives slowly is not cut off.
  const bytes = stream([{ text: 'Slowly.' }]);
  const slow = async () =>
    new Response(
      new ReadableStream({
        async start(controller) {
          for (const part of [bytes.subarray(0, 60), bytes.subarray(60)]) {
            await new Promise((resolve) => setTimeout(resolve, 120));
            controller.enqueue(part);
          }
          controller.close();
        },
      }),
      { headers: { 'content-type': 'application/vnd.amazon.eventstream' } },
    );
  const late = await chunksOf(bedrock({ apiKey: '', ...keys, fetch: slow, timeout: 60 }), { model: GLM, messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(late.at(-1).finishReason, 'stop');
  // One that never starts is a timeout.
  const never = (_input, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await assert.rejects(chunksOf(bedrock({ apiKey: '', ...keys, fetch: never, timeout: 30 }), { model: GLM, messages: [{ role: 'user', content: 'Hi' }] }), (error) => error instanceof ProviderError && error.code === 'timeout');

  // A default header is added, and cannot replace the signature.
  const signed = fakeApi([stream([{ text: 'Hi.' }])]);
  await chunksOf(provider(signed, { defaultHeaders: { authorization: 'Bearer other', 'x-extra': '1' } }), { model: GLM, messages: [{ role: 'user', content: 'Hi' }] });
  assert.match(signed.calls[0].headers.authorization, /^AWS4-HMAC-SHA256 /);
  assert.equal(signed.calls[0].headers['x-extra'], '1');
});
