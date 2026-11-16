// Runs two published Standard Agent packages on this runtime, with a script
// in place of the model. Everything but the model is real: the packages as
// they are on npm, their prompts, their tools, and the WebAssembly in one.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Runtime, RuntimeError } from '../dist/index.js';
import { loadPackage } from '../dist/node.js';
import { scriptedProvider } from '../dist/testing.js';

const here = new URL('.', import.meta.url);
const from = new URL('..', here).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const ball = {
  name: 'ball',
  title: 'A ball crossing and coming back',
  width: 200,
  height: 100,
  shapes: [{ id: 'b', type: 'circle', x: 40, y: 50, r: 10 }],
  steps: [
    { targets: ['b'], to: { x: 160 }, duration: 600, ease: 'outBounce' },
    { targets: ['b'], to: { x: 40 }, duration: 600 },
  ],
};

const flow = {
  name: 'checkout',
  title: 'Checkout',
  layout: 'auto',
  nodes: [
    { id: 'shop', label: 'Shopper', kind: 'actor' },
    { id: 'api', label: 'Orders API', kind: 'service' },
  ],
  edges: [{ from: 'shop', to: 'api', label: 'POST /orders' }],
};

async function collect(run) {
  const events = [];
  for await (const event of run) events.push(event);
  return { events, result: await run.done };
}

test('the motion agent runs a whole conversation', async () => {
  const motion = await loadPackage('@cintelisai/motion-agent', from);
  const model = scriptedProvider([
    { toolCalls: [{ name: 'motion_reference', arguments: {} }] },
    { text: 'Building it now.', toolCalls: [{ name: 'create_animation', arguments: ball }] },
    { text: 'Here is your bouncing ball.' },
    { text: 'It is 1.2 seconds long.' },
  ]);
  // The package names the `anthropic` provider. The script stands in for it.
  const runtime = new Runtime({ packages: [motion], providers: { anthropic: model } });
  const thread = await runtime.createThread('motion_designer');

  const { events, result } = await collect(thread.send('A ball that crosses and comes back'));

  assert.equal(result.text, 'Here is your bouncing ball.');
  assert.equal(result.usage.requests, 3);
  assert.equal(result.attachments.length, 1);
  const [file] = result.attachments;
  assert.match(file.path, /^\/attachments\/[0-9a-f]{8}-ball\.svg$/);
  assert.equal(file.mimeType, 'image/svg+xml');
  const svg = new TextDecoder().decode(await thread.readFile(file.path));
  assert.match(svg, /^<svg xmlns=/);
  assert.equal(svg.length, file.size);

  // The model was sent the package's own prompt and tools.
  const prompt = await motion.prompts.motion_designer();
  const [first, second, third] = model.requests;
  assert.deepEqual(first.messages[0], { role: 'system', content: prompt.prompt });
  assert.deepEqual(first.messages[1], { role: 'user', content: 'A ball that crosses and comes back' });
  assert.equal(first.model, (await motion.models.designer_model()).model);
  assert.deepEqual(first.tools.map((tool) => tool.function.name).sort(), ['create_animation', 'motion_reference']);
  assert.deepEqual(first.tools.find((tool) => tool.function.name === 'create_animation').function.parameters.required, ['name', 'title', 'shapes']);

  // Each tool result went back to the model in the next request.
  assert.deepEqual(second.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool']);
  assert.match(second.messages[3].content, /spec_format/);
  const built = third.messages.at(-1);
  assert.equal(built.role, 'tool');
  assert.equal(JSON.parse(built.content.split('\n[Attached file')[0]).check.errors, 0);
  assert.match(built.content, /\[Attached file: \/attachments\/[0-9a-f]{8}-ball\.svg \(image\/svg\+xml, \d+ bytes\)\]/);

  // The run reported what happened as it happened.
  const kinds = events.map((event) => event.type);
  assert.deepEqual(kinds.slice(0, 2), ['thread_status', 'message']);
  assert.equal(kinds.at(-1), 'thread_status');
  assert.equal(events.filter((event) => event.type === 'tool_call_done').length, 2);
  assert.equal(events.filter((event) => event.type === 'message_chunk').map((event) => event.chunk).join(''), 'Building it now.Here is your bouncing ball.');
  assert.deepEqual(thread.messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.equal(thread.status.state, 'idle');

  // A second message continues the same conversation.
  const next = await thread.send('How long is it?').done;
  assert.equal(next.text, 'It is 1.2 seconds long.');
  const users = model.requests[3].messages.filter((message) => message.role === 'user');
  assert.deepEqual(users.map((message) => message.content), ['A ball that crosses and comes back', 'How long is it?']);
});

test('the diagram agent runs, with its WebAssembly', async () => {
  const diagram = await loadPackage('@cintelisai/diagram-agent', from);
  const model = scriptedProvider([
    { toolCalls: [{ name: 'create_diagram', arguments: { ...flow, edges: [{ from: 'shop', to: 'nowhere' }] } }] },
    { toolCalls: [{ name: 'create_diagram', arguments: flow }] },
    { text: 'Done.' },
  ]);
  const runtime = new Runtime({ packages: [diagram], providers: { anthropic: model } });
  const thread = await runtime.createThread('@cintelisai/diagram-agent/diagram_designer');
  const result = await thread.send('Draw the checkout').done;

  // The first try had a mistake. The model was told, and fixed it.
  const failed = model.requests[1].messages.at(-1);
  assert.equal(failed.content.type, 'error');
  assert.match(failed.content.error, /no node, zone, entity or text has id 'nowhere'/);
  assert.equal(result.text, 'Done.');
  assert.equal(result.attachments.length, 1);
  assert.match(result.attachments[0].name, /^[0-9a-f]{8}-checkout\.drawio\.svg$/);
  assert.match(new TextDecoder().decode(await thread.readFile(result.attachments[0].path)), /<svg/);
});

test('two packages load side by side, and a plain name finds its package', async () => {
  const packages = [await loadPackage('@cintelisai/motion-agent', from), await loadPackage('@cintelisai/diagram-agent', from)];
  const runtime = new Runtime({ packages, providers: { anthropic: scriptedProvider([{ text: 'Hello.' }]) } });
  const thread = await runtime.createThread('diagram_designer');
  assert.equal(thread.data.packageId, '@cintelisai/diagram-agent');
  assert.equal((await thread.send('Hi').done).text, 'Hello.');
  await assert.rejects(runtime.createThread('nobody'), /No loaded package has an agent named 'nobody'/);
});

test('without a key, the run says which variable to set', async () => {
  const motion = await loadPackage('@cintelisai/motion-agent', from);
  const runtime = new Runtime({ packages: [motion], env: {} });
  const thread = await runtime.createThread('motion_designer');
  await assert.rejects(thread.send('Hi').done, (error) => {
    assert.ok(error instanceof RuntimeError);
    assert.equal(error.code, 'missing_api_key');
    assert.match(error.message, /ANTHROPIC_API_KEY/);
    return true;
  });
  assert.equal(thread.status.state, 'failed');
});

test('something that is not a package is refused', async () => {
  assert.throws(() => new Runtime({ packages: [{}] }), /not a packed Standard Agent package/);
  await assert.rejects(loadPackage('@cintelisai/not-installed', from), /is not installed/);
});
