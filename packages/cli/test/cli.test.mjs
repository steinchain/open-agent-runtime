// Tests the `agent` command on the published samples, with a script in place
// of the model.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { scriptedProvider } from '@cintelisai/agent-runtime/testing';

import { main } from '../dist/main.js';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const bin = fileURLToPath(new URL('../bin/agent.mjs', import.meta.url));
const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));
const temp = () => {
  const folder = mkdtempSync(join(tmpdir(), 'agent-cli-'));
  folders.push(folder);
  return folder;
};

const ball = {
  name: 'ball',
  title: 'A ball',
  width: 200,
  height: 100,
  shapes: [{ id: 'b', type: 'circle', x: 40, y: 50, r: 10 }],
  steps: [{ targets: ['b'], to: { x: 160 }, duration: 600 }],
};

/** Runs the command and collects what it printed. */
async function agent(args, { script = [], lines = [], env = {} } = {}) {
  let out = '';
  let err = '';
  const provider = scriptedProvider(script);
  const code = await main(args, {
    write: (text) => (out += text),
    error: (text) => (err += text),
    prompt: async () => lines.shift() ?? null,
    env,
    cwd,
    providers: { anthropic: provider },
  });
  // Without the colour codes.
  return { code, out: out.replace(/\x1b\[\d+m/g, ''), err, provider };
}

test('inspect shows what a package holds', async () => {
  const { code, out } = await agent(['inspect', '@cintelisai/motion-agent']);
  assert.equal(code, 0);
  assert.match(out, /^@cintelisai\/motion-agent 0\.2\.0\n/);
  assert.match(out, /Agent motion_designer \(entry\): Motion Designer/);
  assert.match(out, /Side A: prompt motion_designer\n  Side B: a person/);
  assert.match(out, /Prompt motion_designer: model designer_model, tools motion_reference, create_animation/);
  assert.match(out, /Model designer_model: claude-fable-5-2/);
  assert.match(out, /Tool create_animation: /);
});

test('run sends one message, prints the answer and saves the file', async () => {
  const folder = temp();
  const { code, out, provider } = await agent(['run', '@cintelisai/motion-agent', 'A', 'moving', 'ball', '--out', folder, '--model', 'claude-haiku-5-5'], {
    script: [{ text: 'On it.', toolCalls: [{ name: 'create_animation', arguments: ball }] }, { text: 'Here it is.' }],
  });
  assert.equal(code, 0);
  const [file] = readdirSync(folder);
  assert.match(file, /^[0-9a-f]{8}-ball\.svg$/);
  assert.match(readFileSync(join(folder, file), 'utf8'), /^<svg xmlns=/);
  assert.equal(out, `On it.\n  → create_animation\nHere it is.\n  Saved ${join(folder, file)}\n  0 tokens in 2 requests\n`);
  assert.equal(provider.requests[0].messages[1].content, 'A moving ball');
  // --model replaced the model the package names.
  assert.equal(provider.requests[0].model, 'claude-haiku-5-5');
});

test('run --json prints the result for a program to read', async () => {
  const folder = temp();
  const { out } = await agent(['run', '@cintelisai/diagram-agent', 'Hello', '--json', '--out', folder], { script: [{ text: 'Hi.' }] });
  const result = JSON.parse(out);
  assert.equal(result.text, 'Hi.');
  assert.deepEqual(result.files, []);
  assert.equal(result.usage.requests, 1);
  assert.match(result.thread, /^[0-9a-f-]{36}$/);
});

test('chat keeps a conversation going, and can be resumed', async () => {
  const threads = temp();
  const first = await agent(['chat', '@cintelisai/motion-agent', '--threads', threads], {
    script: [{ text: 'Hello.' }, { text: 'A ball, then.' }],
    lines: ['Hi', '', 'Make a ball', '/exit', 'never sent'],
  });
  assert.equal(first.code, 0);
  assert.match(first.out, /^Motion Designer - Designs animated SVG pictures/);
  assert.match(first.out, /\nHello\.\n[\s\S]*\nA ball, then\.\n/);
  assert.equal(first.provider.requests.length, 2);
  const id = first.out.match(/This conversation is ([0-9a-f-]{36})\./)[1];

  const second = await agent(['chat', '@cintelisai/motion-agent', '--threads', threads, '--thread', id], { script: [{ text: 'Yes.' }], lines: ['Still there?'] });
  const users = second.provider.requests[0].messages.filter((message) => message.role === 'user').map((message) => message.content);
  assert.deepEqual(users, ['Hi', 'Make a ball', 'Still there?']);
});

test('mistakes are explained, with an exit code', async () => {
  const none = await agent([]);
  assert.equal(none.code, 2);
  assert.match(none.out, /^Usage:/);
  assert.equal((await agent(['--help'])).code, 0);

  const missing = await agent(['run', '@cintelisai/nothing-here', 'Hi']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /is not installed where .* can find it\. Install it with: npm install @cintelisai\/nothing-here/);

  const variable = await agent(['run', '@cintelisai/motion-agent', 'Hi', '--var', 'oops']);
  assert.match(variable.err, /--var takes NAME=value/);

  assert.match((await agent(['run', '@cintelisai/motion-agent'])).err, /run takes a message/);
  assert.match((await agent(['chat', '@cintelisai/motion-agent', '--bogus'])).err, /Unknown option '--bogus'/);
});

test('the command runs as a program', () => {
  const out = execFileSync(process.execPath, [bin, 'inspect', '@cintelisai/diagram-agent'], { cwd, encoding: 'utf8' });
  assert.match(out, /^@cintelisai\/diagram-agent 0\.2\.0\n/);
  assert.match(readFileSync(bin, 'utf8'), /^#!\/usr\/bin\/env node\n/);
});
