# @cintelisai/agent-runtime

An open-source runtime for [Standard Agents](https://standardagentspec.com).
It loads a packed agent package and runs it, under the MIT licence.

```bash
npm install @cintelisai/agent-runtime @cintelisai/agent-anthropic
```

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
const { text, attachments } = await run.done;
```

## The parts

| Import | What it has |
|---|---|
| `@cintelisai/agent-runtime` | `Runtime`, `Thread`, `MemoryStore`, the event and result types, the errors. Web-standard APIs only |
| `@cintelisai/agent-runtime/node` | `loadPackage()` to load a package by name or path, and `FileStore` to keep threads as files |
| `@cintelisai/agent-runtime/testing` | `scriptedProvider()`: a model that answers from a script, for tests and for trying an agent with no API key |

## Options

| Option | What it does |
|---|---|
| `packages` | The packed packages to load: the modules, as `import()` gives them |
| `env` | The runtime's environment, where provider keys are read from. Agents cannot read it |
| `variables` | Values agents can read with `state.env()` |
| `providers` | Provider factories to use in place of the ones in model definitions, by provider name |
| `store` | Where threads are kept. In memory when not given |
| `fetch` | The transport providers are told to use |
| `maxSteps`, `maxSessionTurns` | Limits for agents that set none. 50 and 40 |

## Events

`thread.send()` returns a run. Read its events with `for await`, and its
result from `run.done`.

| Event | When |
|---|---|
| `message_chunk`, `reasoning_chunk` | A model writes the next piece of an answer, or of its reasoning |
| `message` | A message is stored in the thread |
| `tool_call_started`, `tool_call_done` | A tool starts, and ends |
| `usage` | A request to a model ends |
| `thread_status` | The thread starts running, goes idle, or fails |
| `custom` | An agent calls `state.emit()` |
| `child` | Something happens in a thread this one started |

## Try an agent with no API key

```js
import { scriptedProvider } from '@cintelisai/agent-runtime/testing';

const model = scriptedProvider([
  { toolCalls: [{ name: 'create_animation', arguments: spec }] },
  { text: 'Here it is.' },
]);
const runtime = new Runtime({ packages: [motion], providers: { anthropic: model } });
```

What the runtime supports, what it does not yet, and how it reads the
specification are in the
[repository](https://github.com/cintelis/open-agent-runtime).

## Licence

MIT. Not affiliated with Standard Agents or FormKit Inc.
