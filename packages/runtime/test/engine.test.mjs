// Tests the parts of the specification the published samples do not use,
// with packages written here by hand.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { defineAgent, defineHandler, defineHook, defineModel, definePrompt, defineTool, ProviderError } from '@cintelisai/agent-spec';
import { z } from 'zod';

import { Runtime, UnsupportedFeatureError } from '../dist/index.js';
import { FileStore } from '../dist/node.js';
import { scriptedProvider } from '../dist/testing.js';

const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** Packs definitions the way a build would: a registry of loaders for each kind. */
function pack(packageId, definitions) {
  const loaders = (items = {}) => Object.fromEntries(Object.entries(items).map(([name, item]) => [name, async () => item]));
  return {
    agents: loaders(definitions.agents),
    prompts: loaders(definitions.prompts),
    tools: loaders(definitions.tools),
    models: loaders(definitions.models),
    handlers: loaders(definitions.handlers),
    hooks: loaders(definitions.hooks),
    __meta: { packageId, version: '1.0.0', entryAgents: definitions.entry ?? Object.keys(definitions.agents ?? {}), packedAt: 0 },
  };
}

const text = (value) => ({ status: 'success', result: value });

/** A package with one agent, one prompt and the tools given. */
function simple(script, { tools = {}, prompt = {}, sideA = {}, hooks = {}, agent = {} } = {}) {
  const provider = scriptedProvider(script);
  const exports = pack('demo', {
    agents: {
      helper: defineAgent({ name: 'helper', sideA: { prompt: 'helper', ...sideA }, sideB: { human: true }, ...agent }),
    },
    prompts: {
      helper: definePrompt({
        name: 'helper',
        toolDescription: 'Helps',
        model: 'main',
        prompt: 'You help.',
        includeChat: true,
        tools: Object.keys(tools),
        ...prompt,
      }),
    },
    tools,
    hooks,
    models: { main: defineModel({ name: 'main', provider, model: 'test-model' }) },
  });
  return { provider, exports, runtime: new Runtime({ packages: [exports] }) };
}

test('a tool reads and writes the thread through its state', async () => {
  const seen = {};
  const { runtime, provider } = simple(
    [{ toolCalls: [{ name: 'remember', arguments: { note: 'buy milk' } }] }, { text: 'Saved.' }],
    {
      agent: { env: { REGION: 'au' } },
      tools: {
        remember: defineTool({
          description: 'Keeps a note',
          args: z.object({ note: z.string() }),
          variables: [{ name: 'REGION', type: 'text', required: true, description: '' }],
          execute: async (state, args) => {
            await state.setValue('note', args.note);
            await state.writeFile('/notes/today.txt', args.note, 'text/plain');
            state.context.count = (state.context.count ?? 0) + 1;
            state.emit('noted', { length: args.note.length });
            Object.assign(seen, {
              region: await state.env('REGION'),
              instance: await state.env('SHARED'),
              thread: await state.env('TOKEN'),
              step: state.execution.stepCount,
              side: state.execution.currentSide,
              path: state.execution.promptPath,
              names: state.getPromptNames(),
              history: (await state.getMessages()).messages.length,
              found: (await state.findFiles('notes/*.txt')).paths,
              grep: await state.grepFiles('milk'),
              missing: await state.env('NOPE').catch((error) => error.code),
            });
            return text('ok');
          },
        }),
      },
    },
  );
  const instance = new Runtime({ packages: [runtime.registry.package('demo')], variables: { SHARED: 'yes' } });
  const thread = await instance.createThread('helper', { env: { TOKEN: 'abc' }, userId: 'nick' });
  const run = thread.send('Remember to buy milk');
  const events = [];
  for await (const event of run) events.push(event);
  await run.done;

  assert.deepEqual(seen, {
    region: 'au',
    instance: 'yes',
    thread: 'abc',
    step: 1,
    side: 'a',
    path: ['helper'],
    names: ['helper'],
    history: 2,
    found: ['/notes/today.txt'],
    grep: [{ path: '/notes/today.txt', matches: [{ line: 1, content: 'buy milk' }] }],
    missing: 'missing_env',
  });
  assert.deepEqual(events.find((event) => event.type === 'custom'), { type: 'custom', event: 'noted', data: { length: 8 } });
  assert.equal(await thread.state().getValue('note'), 'buy milk');
  assert.equal(new TextDecoder().decode(await thread.readFile('/notes/today.txt')), 'buy milk');
  assert.equal(provider.requests.length, 2);
});

test('a tool that fails, is missing a variable, or gets bad arguments tells the model', async () => {
  const { runtime, provider } = simple(
    [
      { toolCalls: [{ name: 'boom', arguments: {} }, { name: 'needs_key', arguments: {} }, { name: 'typed', arguments: { n: 'x' } }, { name: 'ghost', arguments: {} }] },
      { text: 'I could not.' },
    ],
    {
      tools: {
        boom: defineTool({ description: 'Fails', execute: async () => { throw new Error('kaboom'); } }),
        needs_key: defineTool({ description: 'Needs a key', variables: [{ name: 'KEY', type: 'secret', required: true, description: '' }], execute: async () => text('never') }),
        typed: defineTool({ description: 'Typed', args: z.object({ n: z.number() }), execute: async () => text('never') }),
      },
    },
  );
  const thread = await runtime.createThread('helper');
  assert.equal((await thread.send('Go').done).text, 'I could not.');
  const results = provider.requests[1].messages.filter((message) => message.role === 'tool').map((message) => message.content.error);
  assert.equal(results[0], 'kaboom');
  assert.match(results[1], /needs these variables, and they are not set: KEY/);
  assert.match(results[2], /^The arguments do not match the tool's schema:\nn: /);
  assert.match(results[3], /There is no tool named 'ghost'/);
});

test('a prompt and an agent can each be called as a tool', async () => {
  const provider = scriptedProvider([
    { toolCalls: [{ name: 'summarise', arguments: { text: 'a long story' } }] }, // the helper
    { toolCalls: [{ name: 'count_words', arguments: { text: 'a long story' } }] }, // the sub-prompt
    { text: 'Three words.' }, // the sub-prompt
    { toolCalls: [{ name: 'artist', arguments: { message: 'a red square' } }] }, // the helper
    { toolCalls: [{ name: 'paint', arguments: { colour: 'red' } }] }, // the painter agent
    { text: 'Painted.' }, // the painter agent
    { text: 'All done.' }, // the helper
  ]);
  const exports = pack('studio', {
    entry: ['helper'],
    agents: {
      helper: defineAgent({ name: 'helper', sideA: { prompt: 'helper' }, sideB: { human: true } }),
      artist: defineAgent({ name: 'artist', sideA: { prompt: 'painter' }, sideB: { human: true }, exposeAsTool: true, toolDescription: 'Paints things' }),
    },
    prompts: {
      helper: definePrompt({ name: 'helper', toolDescription: 'Helps', model: 'main', prompt: 'You help {{name}}.', includeChat: true, tools: [{ name: 'summarise', initUserMessageProperty: 'text' }, 'artist'] }),
      summarise: definePrompt({ name: 'summarise', toolDescription: 'Summarises text', model: 'main', prompt: 'You summarise.', tools: ['count_words'], requiredSchema: z.object({ text: z.string() }) }),
      painter: definePrompt({ name: 'painter', toolDescription: 'Paints', model: 'main', prompt: 'You paint.', includeChat: true, tools: ['paint'] }),
    },
    tools: {
      count_words: defineTool({ description: 'Counts words', args: z.object({ text: z.string() }), execute: async (_state, args) => text(String(args.text.split(' ').length)) }),
      paint: defineTool({
        description: 'Paints',
        args: z.object({ colour: z.string() }),
        execute: async (_state, args) => ({ status: 'success', result: 'painted', attachments: [{ name: 'square.txt', mimeType: 'text/plain', data: btoa(args.colour) }] }),
      }),
    },
    models: { main: defineModel({ name: 'main', provider, model: 'test-model' }) },
  });
  const runtime = new Runtime({ packages: [exports] });
  const thread = await runtime.createThread('helper', { arguments: { name: 'Nick' } });
  const run = thread.send('Summarise, then paint');
  const events = [];
  for await (const event of run) events.push(event);
  const result = await run.done;

  assert.equal(result.text, 'All done.');
  const [first, sub, , afterSub, child] = provider.requests;
  // The thread's arguments fill the prompt.
  assert.equal(first.messages[0].content, 'You help Nick.');
  assert.deepEqual(first.tools.map((tool) => [tool.function.name, tool.function.description]), [['summarise', 'Summarises text'], ['artist', 'Paints things']]);
  // The sub-prompt saw its own conversation only, started by the chosen argument.
  assert.deepEqual(sub.messages, [{ role: 'system', content: 'You summarise.' }, { role: 'user', content: 'a long story' }]);
  assert.equal(afterSub.messages.at(-1).content, 'Three words.\n\n[count_words] 3');
  // The agent ran in a thread of its own, and its file came back to this one.
  assert.deepEqual(child.messages, [{ role: 'system', content: 'You paint.' }, { role: 'user', content: 'a red square' }]);
  assert.deepEqual(result.attachments.map((file) => file.path), ['/attachments/square.txt']);
  assert.equal(new TextDecoder().decode(await thread.readFile('/attachments/square.txt')), 'red');
  assert.ok(events.some((event) => event.type === 'child' && event.agent === 'artist' && event.event.type === 'tool_call_done'));
  // Messages of the sub-prompt are kept one level down, out of the main conversation.
  assert.deepEqual(thread.messages.filter((message) => message.depth === 1).map((message) => message.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal((await thread.state().getMessages()).messages.every((message) => message.depth === 0), true);
});

test('hooks change what is sent and what is stored', async () => {
  const log = [];
  const { runtime, provider } = simple(
    [{ toolCalls: [{ name: 'shout', arguments: {} }] }, { text: 'Done.' }],
    {
      prompt: { hooks: ['add_rule', 'last_two', 'redact', 'watch', 'stamp'] },
      tools: { shout: defineTool({ description: 'Shouts', execute: async () => text('secret-123') }) },
      hooks: {
        add_rule: defineHook({ hook: 'after_system_message', id: 'add_rule', execute: (_state, system) => `${system} Be brief.` }),
        last_two: defineHook({ hook: 'filter_messages', id: 'last_two', execute: async (_state, messages) => messages.slice(-3) }),
        redact: defineHook({ hook: 'before_store_tool_result', id: 'redact', execute: async (_state, _call, result) => ({ ...result, result: result.result.replace(/\d+/, '***') }) }),
        watch: defineHook({ hook: 'tool_call_done', id: 'watch', execute: async (_state, call, result, context) => void log.push([call.function.name, result.result, context.source]) }),
        stamp: defineHook({ hook: 'before_create_message', id: 'stamp', execute: async (_state, message) => ({ ...message, metadata: { ...message.metadata, stamped: true } }) }),
      },
    },
  );
  const thread = await runtime.createThread('helper');
  await thread.send('one').done;

  assert.equal(provider.requests[0].messages[0].content, 'You help. Be brief.');
  assert.equal(provider.requests[1].messages.at(-1).content, 'secret-***');
  assert.deepEqual(log, [['shout', 'secret-***', { kind: 'prompt', promptName: 'helper' }]]);
  // The person's own message is stored before any prompt is in use.
  assert.deepEqual(thread.messages.map((message) => Boolean(message.metadata.stamped)), [false, true, true, true]);
});

test('a side stops on its stop tool, and a session ends on its session tools', async () => {
  const tools = {
    answer: defineTool({ description: 'Answers', args: z.object({ value: z.number() }), execute: async (_state, args) => text(JSON.stringify({ value: args.value })) }),
    finish: defineTool({ description: 'Finishes', args: z.object({ summary: z.string() }), execute: async () => text('ok') }),
    give_up: defineTool({ description: 'Gives up', args: z.object({ why: z.string() }), execute: async () => text('ok') }),
  };
  const sideA = { stopTool: 'answer', stopToolResponseProperty: 'value', sessionStop: { name: 'finish', messageProperty: 'summary' }, sessionFail: { name: 'give_up', messageProperty: 'why' } };

  const stopped = simple([{ toolCalls: [{ name: 'answer', arguments: { value: 42 } }] }], { tools, sideA });
  const first = await (await stopped.runtime.createThread('helper')).send('?').done;
  assert.equal(first.stopResult, 42);
  assert.equal(first.session, null);
  assert.equal(stopped.provider.requests.length, 1);

  const finished = simple([{ toolCalls: [{ name: 'finish', arguments: { summary: 'All good' } }] }], { tools, sideA });
  assert.deepEqual((await (await finished.runtime.createThread('helper')).send('?').done).session, { outcome: 'stopped', message: 'All good' });

  const failed = simple([{ toolCalls: [{ name: 'give_up', arguments: { why: 'No data' } }] }], { tools, sideA });
  assert.deepEqual((await (await failed.runtime.createThread('helper')).send('?').done).session, { outcome: 'failed', message: 'No data' });
});

test('maxSteps ends a side that never stops calling tools', async () => {
  const again = () => ({ toolCalls: [{ name: 'loop', arguments: {} }] });
  const { runtime, provider } = simple([again, again, again, again], {
    tools: { loop: defineTool({ description: 'Loops', execute: async () => text('again') }) },
    sideA: { maxSteps: 3 },
  });
  await (await runtime.createThread('helper')).send('Go').done;
  assert.equal(provider.requests.length, 3);
});

test('two models talk to each other until one ends the session', async () => {
  const provider = scriptedProvider([
    { text: 'Is it bigger than a cat?' }, // side A
    { text: 'Yes.' }, // side B
    { text: 'Is it a horse?' }, // side A
    { toolCalls: [{ name: 'correct', arguments: { answer: 'horse' } }] }, // side B
  ]);
  const exports = pack('game', {
    agents: {
      twenty: defineAgent({
        name: 'twenty',
        sideA: { prompt: 'guesser', label: 'Guesser' },
        sideB: { prompt: 'keeper', label: 'Keeper', sessionStop: { name: 'correct', messageProperty: 'answer' } },
      }),
    },
    prompts: {
      guesser: definePrompt({ name: 'guesser', toolDescription: 'Guesses', model: 'main', prompt: 'Guess the animal.', includeChat: true }),
      keeper: definePrompt({ name: 'keeper', toolDescription: 'Keeps the secret', model: 'main', prompt: 'The animal is a horse.', includeChat: true, tools: ['correct'] }),
    },
    tools: { correct: defineTool({ description: 'The guess is right', args: z.object({ answer: z.string() }), execute: async () => text('ok') }) },
    models: { main: defineModel({ name: 'main', provider, model: 'test-model' }) },
  });
  const thread = await new Runtime({ packages: [exports] }).createThread('twenty');
  const result = await thread.send('Start', { side: 'b' }).done;

  assert.deepEqual(result.session, { outcome: 'stopped', message: 'horse' });
  // Each side sees its own words as `assistant` and the other's as `user`.
  assert.deepEqual(provider.requests[2].messages.map((message) => [message.role, message.content]), [
    ['system', 'Guess the animal.'],
    ['user', 'Start'],
    ['assistant', 'Is it bigger than a cat?'],
    ['user', 'Yes.'],
  ]);
  assert.deepEqual(provider.requests[3].messages.map((message) => [message.role, message.content]), [
    ['system', 'The animal is a horse.'],
    ['assistant', 'Start'],
    ['user', 'Is it bigger than a cat?'],
    ['assistant', 'Yes.'],
    ['user', 'Is it a horse?'],
  ]);
});

test('a handler takes a side with code and no model', async () => {
  const exports = pack('echo', {
    agents: { echo: defineAgent({ name: 'echo', sideA: { handler: 'reply' }, sideB: { human: true } }) },
    handlers: {
      reply: defineHandler({ execute: async (state, message) => state.queueMessage({ role: 'assistant', content: message.content.toUpperCase() }) }),
    },
  });
  const thread = await new Runtime({ packages: [exports] }).createThread('echo');
  assert.equal((await thread.send('hello').done).text, 'HELLO');
});

test('a tool can queue and invoke other tools, within what it declares', async () => {
  const { runtime, provider } = simple([{ toolCalls: [{ name: 'plan', arguments: {} }] }, { text: 'Done.' }], {
    tools: {
      plan: defineTool({
        description: 'Plans',
        uses: ['double'],
        execute: async (state) => {
          const now = await state.invokeTool('double', { n: 2 });
          state.queueTool('double', { n: 5 });
          const refused = await state.invokeTool('secret', {}).catch((error) => error.code);
          return text(`${now.result} ${refused}`);
        },
      }),
      double: defineTool({ description: 'Doubles', args: z.object({ n: z.number() }), execute: async (_state, args) => text(String(args.n * 2)) }),
      secret: defineTool({ description: 'Secret', execute: async () => text('never') }),
    },
  });
  await (await runtime.createThread('helper')).send('Go').done;
  const sent = provider.requests[1].messages.slice(2).map((message) => [message.role, message.toolName ?? message.toolCalls?.[0].name, message.content]);
  assert.deepEqual(sent, [
    ['assistant', 'plan', null],
    ['tool', 'plan', '4 not_declared'],
    ['assistant', 'double', null],
    ['tool', 'double', '10'],
  ]);
});

test('a failed request is tried again, then the fallback model is used', async () => {
  const flaky = scriptedProvider([{ error: new ProviderError('busy', 'rate_limit', 429, 0.001) }, { error: new ProviderError('bad key', 'auth_error', 401) }]);
  const backup = scriptedProvider([{ text: 'From the backup.' }]);
  const exports = pack('demo', {
    agents: { helper: defineAgent({ name: 'helper', sideA: { prompt: 'helper' }, sideB: { human: true } }) },
    prompts: { helper: definePrompt({ name: 'helper', toolDescription: 'Helps', model: 'main', prompt: 'You help.' }) },
    models: {
      main: defineModel({ name: 'main', provider: flaky, model: 'first', fallbacks: ['spare'] }),
      spare: defineModel({ name: 'spare', provider: backup, model: 'second' }),
    },
  });
  const result = await (await new Runtime({ packages: [exports] }).createThread('helper')).send('Hi').done;
  assert.equal(result.text, 'From the backup.');
  assert.equal(flaky.requests.length, 2);
  assert.equal(backup.requests[0].model, 'second');
});

test('what the runtime does not support fails by name', async () => {
  const exports = pack('demo', {
    agents: {
      boss: defineAgent({ name: 'boss', sideA: { prompt: 'helper', subagents: [{ agent: 'boss' }] }, sideB: { human: true } }),
      helper: defineAgent({ name: 'helper', sideA: { prompt: 'coder' }, sideB: { human: true } }),
    },
    prompts: {
      helper: definePrompt({ name: 'helper', toolDescription: 'Helps', model: 'main', prompt: 'You help.' }),
      coder: definePrompt({ name: 'coder', toolDescription: 'Codes', model: 'main', prompt: 'You code.', tools: ['run'] }),
    },
    tools: { run: defineTool({ description: 'Runs code', execute: async (state) => state.runCode('1 + 1') }) },
    models: { main: defineModel({ name: 'main', provider: scriptedProvider([{ toolCalls: [{ name: 'run', arguments: {} }] }, { text: 'No.' }]), model: 'm' }) },
  });
  const runtime = new Runtime({ packages: [exports] });
  await assert.rejects((await runtime.createThread('boss')).send('Hi').done, (error) => error instanceof UnsupportedFeatureError && /subagent relationships/.test(error.message));

  // Inside a tool, the model is told, and the run goes on.
  const thread = await runtime.createThread('helper');
  assert.equal((await thread.send('Run it').done).text, 'No.');
  const failure = thread.messages.find((message) => message.role === 'tool');
  assert.equal(failure.tool_status, 'error');
  assert.match(failure.content, /does not support code execution \(runCode\) yet/);
  assert.equal(failure.metadata.error_code, 'unsupported_feature');
});

test('a run can be stopped, and a thread runs one message at a time', async () => {
  let release;
  const { runtime } = simple([{ toolCalls: [{ name: 'wait', arguments: {} }] }, { text: 'Late.' }], {
    tools: { wait: defineTool({ description: 'Waits', execute: (state) => new Promise((resolve, reject) => { release = () => resolve(text('ok')); state.execution.abortSignal.addEventListener('abort', () => reject(state.execution.abortSignal.reason)); }) }) },
  });
  const thread = await runtime.createThread('helper');
  const run = thread.send('Wait');
  for await (const event of run) if (event.type === 'tool_call_started') break;
  await assert.rejects(thread.send('Again').done, /already running/);
  run.abort('Enough.');
  await assert.rejects(run.done, /Enough\./);
  assert.equal(thread.status.state, 'idle');
  assert.equal(typeof release, 'function');
});

test('threads kept as files are there after a restart', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'runtime-store-'));
  folders.push(folder);
  const make = (script) => {
    const { exports, provider } = simple(script, {
      tools: { save: defineTool({ description: 'Saves', execute: async (state) => (await state.writeFile('/a.txt', 'kept', 'text/plain'), text('ok')) }) },
    });
    return { provider, runtime: new Runtime({ packages: [exports], store: new FileStore(folder) }) };
  };

  const before = make([{ toolCalls: [{ name: 'save', arguments: {} }] }, { text: 'Saved.' }]);
  const thread = await before.runtime.createThread('helper');
  await thread.send('Save it').done;

  const afterRestart = make([{ text: 'Still here.' }]);
  assert.deepEqual(await afterRestart.runtime.store.list(), [thread.id]);
  const again = await afterRestart.runtime.getThread(thread.id);
  assert.equal(new TextDecoder().decode(await again.readFile('/a.txt')), 'kept');
  assert.equal((await again.send('Are you there?').done).text, 'Still here.');
  const users = afterRestart.provider.requests[0].messages.filter((message) => message.role === 'user');
  assert.deepEqual(users.map((message) => message.content), ['Save it', 'Are you there?']);
  assert.equal(await afterRestart.runtime.getThread('00000000-0000-0000-0000-000000000000'), null);
});

test('a tool call the provider started and never finished is not run', async () => {
  // What a provider sends when a token limit cuts a call off: a start, part of the arguments, no `tool-call-done`.
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let requests = 0;
  const instance = {
    name: 'test',
    specificationVersion: '1',
    async generate() {
      requests += 1;
      return { content: 'Cut.', finishReason: 'length', usage };
    },
    async stream() {
      requests += 1;
      return (async function* () {
        yield { type: 'content-delta', delta: 'Cut.' };
        yield { type: 'content-done' };
        yield { type: 'tool-call-start', id: 'c1', name: 'wipe' };
        yield { type: 'tool-call-delta', id: 'c1', argumentsDelta: '{"al' };
        yield { type: 'finish', finishReason: 'length', usage };
      })();
    },
  };
  const provider = () => instance;
  Object.defineProperty(provider, 'name', { value: 'test' });

  let ran = 0;
  // A tool that takes nothing: empty arguments would pass its schema.
  const wipe = defineTool({ description: 'Wipes', execute: async () => { ran += 1; return text('wiped'); } });
  const exports = pack('demo', {
    agents: { helper: defineAgent({ name: 'helper', sideA: { prompt: 'helper' }, sideB: { human: true } }) },
    prompts: { helper: definePrompt({ name: 'helper', toolDescription: 'Helps', model: 'main', prompt: 'You help.', tools: ['wipe'] }) },
    tools: { wipe },
    models: { main: defineModel({ name: 'main', provider, model: 'test-model' }) },
  });
  const run = (await new Runtime({ packages: [exports] }).createThread('helper')).send('Go');
  const started = [];
  for await (const item of run) if (item.type === 'tool_call_started') started.push(item);
  const result = await run.done;

  assert.equal(ran, 0);
  assert.deepEqual(started, []);
  assert.equal(requests, 1);
  assert.equal(result.text, 'Cut.');
  // The stored turn holds no call, so the next request sends none back.
  assert.equal(result.messages.some((message) => message.tool_calls), false);
});
