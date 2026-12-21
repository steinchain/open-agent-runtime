# Open Agent Runtime

An open-source runtime for AI agents, and the format its agents are written
in. An agent is an ordinary JavaScript package. The runtime loads it and runs
it: on your laptop, on a server, or anywhere Node runs.

Both are MIT licensed and owned by Cintelis. An agent package depends on the
format and on nothing else: it carries no model provider's code, and the
runtime that hosts it supplies the provider and its API key.

The packages are not on npm yet. Until they are, run them from a clone:

```bash
git clone https://github.com/steinchain/open-agent-runtime.git
cd open-agent-runtime
pnpm install && pnpm test        # builds every package

export ANTHROPIC_API_KEY=...
node packages/cli/bin/agent.mjs chat ./examples/sketch-agent
```

Once they are published, `npm install -g @cintelisai/agent-cli` gives the
same `agent` command.

```text
Sketcher - Draws simple pictures as SVG files, and fixes the problems it...

> A ball beside a box

  → sketch_reference
  → draw_sketch
Here is a ball beside a box...
  Saved ./agent-files/3f9c2a1b-ball.svg
```

## The packages

| Package | What it is |
|---|---|
| [`@cintelisai/agent-spec`](packages/spec) | The Open Agent format: the types of an agent package, and the functions that define its parts |
| [`@cintelisai/agent-runtime`](packages/runtime) | The runtime: loads packages, keeps threads, runs the loop of model requests and tool calls |
| [`@cintelisai/agent-anthropic`](packages/anthropic) | A provider for Claude, on the official Anthropic SDK |
| [`@cintelisai/agent-bedrock`](packages/bedrock) | A provider for models on Amazon Bedrock, on the official AWS SDK. Written first for GLM 5.3 |
| [`@cintelisai/agent-cli`](packages/cli) | The `agent` command: chat with an agent in a terminal |

Two example agents are in [`examples/`](examples): one that draws pictures and
one that keeps notes. Each is one file with no build step.

## Write an agent

```js
import { defineAgent, defineModel, definePrompt, defineTool, namedProvider } from '@cintelisai/agent-spec';
import { z } from 'zod';

const add = defineTool({
  description: 'Add two numbers.',
  args: z.object({ a: z.number(), b: z.number() }),
  execute: async (_state, { a, b }) => ({ status: 'success', result: String(a + b) }),
});

const prompt = definePrompt({
  name: 'adder',
  toolDescription: 'Add numbers.',
  model: 'main',
  tools: ['add'],
  prompt: 'You add numbers with the add tool.',
});

const agent = defineAgent({ name: 'adder', sideA: { prompt: 'adder' }, sideB: { human: true } });

// The package names a provider and carries none.
const model = defineModel({ name: 'main', provider: namedProvider('anthropic'), model: 'claude-haiku-5-5' });

export const agents = { adder: async () => agent };
export const prompts = { adder: async () => prompt };
export const tools = { add: async () => add };
export const models = { main: async () => model };
export const handlers = {};
export const hooks = {};
export const __meta = { packageId: 'adder-agent', version: '0.1.0', entryAgents: ['adder'] };
```

## Run one from code

```js
import { Runtime } from '@cintelisai/agent-runtime';
import { loadPackage } from '@cintelisai/agent-runtime/node';
import { anthropic } from '@cintelisai/agent-anthropic';

const runtime = new Runtime({
  packages: [await loadPackage('./examples/sketch-agent')],
  env: process.env, // where the provider's API key is read from
  providers: { anthropic }, // the provider for models that name `anthropic`
});

const thread = await runtime.createThread('sketcher');
const run = thread.send('A ball beside a box');

for await (const event of run) {
  if (event.type === 'message_chunk') process.stdout.write(event.chunk);
}
const result = await run.done;

for (const file of result.attachments) {
  const bytes = await thread.readFile(file.path);
  // ... save it, send it, show it
}
```

## What the format holds

The whole format is one file: [`packages/spec/src/index.ts`](packages/spec/src/index.ts).

| Part | In the format |
|---|---|
| Packages, with a namespace for each | Yes |
| Agents with a person on one side and a prompt on the other | Yes |
| Agents with a prompt on both sides | Yes |
| Handlers: code that takes a side's turn | Yes |
| Tools, with argument checks, variables and attachments | Yes |
| A prompt called as a tool | Yes |
| An agent called as a tool, in a thread of its own | Yes |
| Hooks on messages, tool calls and the system prompt | Yes |
| `stopTool`, `sessionStop`, `sessionFail`, `maxSteps`, `maxSessionTurns` | Yes |
| Model fallbacks, and retries of errors that may pass | Yes |
| Streaming, reasoning, and images sent to a model | Yes |
| Thread files, values, and variables | Yes |
| Threads kept in memory or as files | Yes |
| Tools run by the provider, such as web search | Yes, with the Anthropic provider |
| Subagent relationships (`subagents` on a side) | Not in this version |
| Scheduled effects, code execution, decisions | Not in this version |

An agent that uses a part marked "Not in this version" fails with an error
that names the part. Nothing is skipped quietly.

## What it has been tested with

- **The two example packages**, loaded by name as an installed package is.
- **A scripted model.** The tests put a script in the model's place and run
  whole conversations through the real runtime and the real tools.
- **A stand-in for the Anthropic API.** The provider's tests check every
  request it sends and every answer it reads.

It has **not** yet been run against the live Anthropic API by this project's
tests, because they use no API key. Try it, and
[open an issue](https://github.com/steinchain/open-agent-runtime/issues) with
what you find.

How the runtime behaves where a choice had to be made is in
[docs/behaviour.md](docs/behaviour.md).

## Built on it

| Agent | What it does |
|---|---|
| [stein-agent](https://github.com/steinchain/stein-agent) | An agent with a wallet of its own on [Stein Chain](https://steinchain.com), a post-quantum blockchain: it reads the chain and sends transfers it signs itself, within limits checked in code. Its [builder guide](https://github.com/steinchain/stein-agent/blob/main/docs/BUILDING.md) takes you from nothing to an agent running as a service, and moves it between networks with one setting |
| [Teller and Scholar](https://github.com/steinchain/stein-chain/blob/main/docs/DEMO-AGENTS.md) | Two agents in Stein Chain's Telegram bot that hire each other and pay for the work on chain |

## Develop

```bash
pnpm install
pnpm test     # builds every package, then runs its tests
```

Each package is in `packages/`. The tests need no API key and no network.

## Licence

MIT. See [LICENSE](LICENSE).
