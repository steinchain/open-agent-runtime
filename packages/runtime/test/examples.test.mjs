// Runs the two example agent packages on this runtime, loaded by name the way
// an installed package is, with a script in place of the model. Everything
// but the model is real: the packages, their prompts and their tools.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Runtime } from '../dist/index.js';
import { loadPackage } from '../dist/node.js';
import { scriptedProvider } from '../dist/testing.js';

const here = new URL('.', import.meta.url);
const from = new URL('..', here).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const ball = {
  name: 'ball',
  title: 'A ball and a box',
  width: 200,
  height: 100,
  shapes: [
    { id: 'b', type: 'circle', x: 40, y: 50, r: 10 },
    { id: 'box', type: 'rect', x: 120, y: 30, w: 40, h: 40 },
  ],
};

const joined = {
  name: 'checkout',
  title: 'A shopper and an API',
  shapes: [
    { id: 'shop', type: 'circle', x: 60, y: 60, r: 20 },
    { id: 'api', type: 'rect', x: 300, y: 40, w: 80, h: 40 },
    { id: 'call', type: 'line', from: 'shop', to: 'api' },
  ],
};

async function collect(run) {
  const events = [];
  for await (const event of run) events.push(event);
  return { events, result: await run.done };
}

test('the sketch agent runs a whole conversation', async () => {
  const sketch = await loadPackage('@cintelisai/sketch-agent', from);
  const model = scriptedProvider([
    { toolCalls: [{ name: 'sketch_reference', arguments: {} }] },
    { text: 'Drawing it now.', toolCalls: [{ name: 'draw_sketch', arguments: ball }] },
    { text: 'Here is your ball.' },
    { text: 'It has two shapes.' },
  ]);
  // The package names the `anthropic` provider and carries none. The script takes its place.
  const runtime = new Runtime({ packages: [sketch], providers: { anthropic: model } });
  const thread = await runtime.createThread('sketcher');

  const { events, result } = await collect(thread.send('A ball beside a box'));

  assert.equal(result.text, 'Here is your ball.');
  assert.equal(result.usage.requests, 3);
  assert.equal(result.attachments.length, 1);
  const [file] = result.attachments;
  assert.match(file.path, /^\/attachments\/[0-9a-f]{8}-ball\.svg$/);
  assert.equal(file.mimeType, 'image/svg+xml');
  const svg = new TextDecoder().decode(await thread.readFile(file.path));
  assert.match(svg, /^<svg xmlns=/);
  assert.equal(svg.length, file.size);

  // The model was sent the package's own prompt and tools.
  const prompt = await sketch.prompts.sketcher();
  const [first, second, third] = model.requests;
  assert.deepEqual(first.messages[0], { role: 'system', content: prompt.prompt });
  assert.deepEqual(first.messages[1], { role: 'user', content: 'A ball beside a box' });
  assert.equal(first.model, (await sketch.models.sketcher_model()).model);
  assert.deepEqual(first.tools.map((tool) => tool.function.name).sort(), ['draw_sketch', 'sketch_reference']);
  assert.deepEqual(first.tools.find((tool) => tool.function.name === 'draw_sketch').function.parameters.required, ['name', 'title', 'shapes']);

  // Each tool result went back to the model in the next request.
  assert.deepEqual(second.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool']);
  assert.match(second.messages[3].content, /sketch_format/);
  const built = third.messages.at(-1);
  assert.equal(built.role, 'tool');
  assert.equal(JSON.parse(built.content.split('\n[Attached file')[0]).check.errors, 0);
  assert.match(built.content, /\[Attached file: \/attachments\/[0-9a-f]{8}-ball\.svg \(image\/svg\+xml, \d+ bytes\)\]/);

  // The run reported what happened as it happened.
  const kinds = events.map((event) => event.type);
  assert.deepEqual(kinds.slice(0, 2), ['thread_status', 'message']);
  assert.equal(kinds.at(-1), 'thread_status');
  assert.equal(events.filter((event) => event.type === 'tool_call_done').length, 2);
  assert.equal(events.filter((event) => event.type === 'message_chunk').map((event) => event.chunk).join(''), 'Drawing it now.Here is your ball.');
  assert.deepEqual(thread.messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.equal(thread.status.state, 'idle');

  // A second message continues the same conversation.
  const next = await thread.send('How many shapes?').done;
  assert.equal(next.text, 'It has two shapes.');
  const users = model.requests[3].messages.filter((message) => message.role === 'user');
  assert.deepEqual(users.map((message) => message.content), ['A ball beside a box', 'How many shapes?']);
});

test("a tool's failure goes back to the model, which fixes it", async () => {
  const sketch = await loadPackage('@cintelisai/sketch-agent', from);
  const broken = { ...joined, shapes: [...joined.shapes.slice(0, 2), { id: 'call', type: 'line', from: 'shop', to: 'nowhere' }] };
  const model = scriptedProvider([
    { toolCalls: [{ name: 'draw_sketch', arguments: broken }] },
    { toolCalls: [{ name: 'draw_sketch', arguments: joined }] },
    { text: 'Done.' },
  ]);
  const runtime = new Runtime({ packages: [sketch], providers: { anthropic: model } });
  const thread = await runtime.createThread('@cintelisai/sketch-agent/sketcher');
  const result = await thread.send('Draw the checkout').done;

  const failed = model.requests[1].messages.at(-1);
  assert.equal(failed.content.type, 'error');
  assert.match(failed.content.error, /joins 'nowhere', and no shape has that id/);
  assert.equal(result.text, 'Done.');
  assert.equal(result.attachments.length, 1);
  assert.match(result.attachments[0].name, /^[0-9a-f]{8}-checkout\.svg$/);
  assert.match(new TextDecoder().decode(await thread.readFile(result.attachments[0].path)), /<line /);
});

test('a tool can keep a file in the thread', async () => {
  const notes = await loadPackage('@cintelisai/notes-agent', from);
  const model = scriptedProvider([{ toolCalls: [{ name: 'save_note', arguments: { title: 'Door code', text: 'It is on the fridge.' } }] }, { text: 'Saved.' }]);
  const thread = await new Runtime({ packages: [notes], providers: { anthropic: model } }).createThread('note_taker');
  await thread.send('Remember where the door code is').done;
  assert.equal(new TextDecoder().decode(await thread.readFile('/notes/door-code.md')), '# Door code\n\nIt is on the fridge.\n');
});

test('two packages load side by side, and a plain name finds its package', async () => {
  const packages = [await loadPackage('@cintelisai/sketch-agent', from), await loadPackage('@cintelisai/notes-agent', from)];
  const runtime = new Runtime({ packages, providers: { anthropic: scriptedProvider([{ text: 'Hello.' }]) } });
  const thread = await runtime.createThread('note_taker');
  assert.equal(thread.data.packageId, '@cintelisai/notes-agent');
  assert.equal((await thread.send('Hi').done).text, 'Hello.');
  await assert.rejects(runtime.createThread('nobody'), /No loaded package has an agent named 'nobody'/);
});

test('without a provider of the name a package asks for, the run says so', async () => {
  const sketch = await loadPackage('@cintelisai/sketch-agent', from);
  const runtime = new Runtime({ packages: [sketch], env: {} });
  const thread = await runtime.createThread('sketcher');
  await assert.rejects(thread.send('Hi').done, /no provider named 'anthropic'/);
  assert.equal(thread.status.state, 'failed');
});

test('something that is not a package is refused', async () => {
  assert.throws(() => new Runtime({ packages: [{}] }), /is not an agent package/);
  await assert.rejects(loadPackage('@cintelisai/not-installed', from), /is not installed/);
});
