# Open Agent Runtime

An open-source runtime for [Standard Agents](https://standardagentspec.com). It
loads a packed agent package and runs it: on your laptop, on a server, or
anywhere Node runs.

The [Standard Agent Specification](https://www.npmjs.com/package/@standardagents/spec)
is MIT licensed, and anyone can publish an agent package that follows it. The
runtime that the specification's authors publish is licensed for their own
hosting. This project is a second runtime, under the MIT licence, so that an
agent package can run wherever you want it to.

```bash
npm install -g @cintelisai/agent-cli
npm install @cintelisai/motion-agent

export ANTHROPIC_API_KEY=...
agent chat @cintelisai/motion-agent
```

```text
Motion Designer - Designs animated SVG pictures that play without script...

> A loading indicator with three dots

  → motion_reference
  → create_animation
Here is a three-dot loading indicator...
  Saved ./agent-files/3f9c2a1b-loading-dots.svg
```

## The packages

| Package | What it is |
|---|---|
| [`@cintelisai/agent-runtime`](packages/runtime) | The runtime: loads packages, keeps threads, runs the loop of model requests and tool calls |
| [`@cintelisai/agent-anthropic`](packages/anthropic) | A provider for Claude, on the official Anthropic SDK |
| [`@cintelisai/agent-cli`](packages/cli) | The `agent` command: chat with an agent in a terminal |

## Use it from code

```js
import { Runtime } from '@cintelisai/agent-runtime';
import { loadPackage } from '@cintelisai/agent-runtime/node';
import { anthropic } from '@cintelisai/agent-anthropic';

const runtime = new Runtime({
  packages: [await loadPackage('@cintelisai/motion-agent')],
  env: process.env, // where the provider's API key is read from
  providers: { anthropic }, // use this provider for models that name `anthropic`
});

const thread = await runtime.createThread('motion_designer');
const run = thread.send('A loading indicator with three dots');

for await (const event of run) {
  if (event.type === 'message_chunk') process.stdout.write(event.chunk);
}
const result = await run.done;

for (const file of result.attachments) {
  const bytes = await thread.readFile(file.path);
  // ... save it, send it, show it
}
```

## What it supports

The runtime implements the specification's types as published in
`@standardagents/spec` 0.45.

| Part of the specification | Supported |
|---|---|
| Packed packages, with a namespace for each | Yes |
| Agents with a person on one side and a prompt on the other | Yes |
| Agents with a prompt on both sides | Yes |
| Handlers | Yes |
| Tools, with argument checks, variables and attachments | Yes |
| A prompt called as a tool | Yes |
| An agent called as a tool, in a thread of its own | Yes |
| Hooks on messages, tool calls and the system prompt | Yes |
| `stopTool`, `sessionStop`, `sessionFail`, `maxSteps`, `maxSessionTurns` | Yes |
| Model fallbacks, and retries of errors that may pass | Yes |
| Streaming, reasoning, and images sent to a model | Yes |
| Thread files, values, and environment values | Yes |
| Threads kept in memory or as files | Yes |
| Tools run by the provider, such as web search | Yes, with the Anthropic provider |
| Subagent relationships (`subagents` on a side) | Not yet |
| Scheduled effects | Not yet |
| Code execution (`runCode`) | Not yet |
| Decisions (`decide`), skills, users, rooms, endpoints | Not yet |

An agent that uses a part marked "Not yet" fails with an error that names the
part. Nothing is skipped quietly.

## What it has been tested with

- **Two published packages**, as they are on npm:
  [`@cintelisai/diagram-agent`](https://www.npmjs.com/package/@cintelisai/diagram-agent)
  (which runs WebAssembly) and
  [`@cintelisai/motion-agent`](https://www.npmjs.com/package/@cintelisai/motion-agent).
- **A scripted model.** The tests put a script in the model's place and run
  whole conversations through the real runtime and the real tools.
- **A stand-in for the Anthropic API.** The provider's tests check every
  request it sends and every answer it reads.

It has **not** yet been run against the live Anthropic API by this project's
tests, because they use no API key. Try it, and
[open an issue](https://github.com/cintelis/open-agent-runtime/issues) with
what you find.

## How it was written

From the specification: the types and the documentation comments in
`@standardagents/spec`, which is MIT licensed. No code was taken from, and
nobody read the source of, the specification authors' own runtime, provider,
command-line or client packages, which have a different licence.

Where the specification leaves something open, this runtime picks a reading
and says so in a comment at that place in the code. The readings that matter
most are listed in [docs/behaviour.md](docs/behaviour.md).

## Develop

```bash
pnpm install
pnpm test     # builds every package, then runs its tests
```

Each package is in `packages/`. The tests need no API key and no network.

## Licence

MIT. See [LICENSE](LICENSE).

This project is not affiliated with Standard Agents or FormKit Inc. "Standard
Agents" names the specification this runtime implements.
