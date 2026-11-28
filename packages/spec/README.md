# @cintelisai/agent-spec

The Open Agent format: the types of an agent package, and the functions that
define its parts. It is what an agent package depends on, and all it depends
on. [Open Agent Runtime](https://github.com/steinchain/open-agent-runtime) runs
the packages.

```bash
npm install @cintelisai/agent-spec zod
```

## A package

An agent package is a JavaScript module that exports six registries and a
`__meta`:

```js
export const agents = { helper: async () => helperAgent };
export const prompts = { helper: async () => helperPrompt };
export const tools = { lookup: async () => lookupTool };
export const models = { main: async () => mainModel };
export const handlers = {};
export const hooks = {};
export const __meta = { packageId: 'helper-agent', version: '0.1.0', entryAgents: ['helper'] };
```

Each entry is a function that returns a promise, so a runtime can list a
package and load only what a conversation uses.

## The parts

| Function | Defines |
|---|---|
| `defineAgent` | Two sides that take turns: a prompt, a person, or a handler on each |
| `definePrompt` | Instructions for a model, the model's name, and the tools it may call |
| `defineTool` | Code a model can call, with a schema for its arguments |
| `defineModel` | A model at a provider, under a name prompts refer to |
| `defineHandler` | Code that takes a side's turn in place of a model |
| `defineHook` | Code that steps in at a named moment of a run |
| `namedProvider` | A provider by name only: the runtime supplies the real one |

A tool is given `state`, the thread it runs in: its messages, files, values
and variables. `ThreadState` in [`src/index.ts`](src/index.ts) lists all of it.

## Providers

A provider connects a runtime to one company's models. It implements
`ProviderInstance`: `generate`, `stream`, and optionally `getModels` and
`getTools`. `ProviderError` is how it reports a failure, with a code that
tells the runtime whether to try again.

## Licence

MIT.
