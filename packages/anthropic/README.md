# @cintelisai/agent-anthropic

An open-source Anthropic provider for [Standard Agents](https://standardagentspec.com),
built on the official Anthropic SDK. It runs a Standard Agent's models on
Claude, under the MIT licence.

```bash
npm install @cintelisai/agent-anthropic
```

In a model definition:

```ts
import { defineModel } from '@standardagents/spec';
import { anthropic } from '@cintelisai/agent-anthropic';

export default defineModel({
  name: 'main',
  provider: anthropic,
  model: 'claude-opus-5-5',
});
```

Or in a runtime, in the place of another `anthropic` provider that a package
was written with:

```js
new Runtime({ packages, env: process.env, providers: { anthropic } });
```

The API key is read from `ANTHROPIC_API_KEY`. With no key, the SDK uses
`ANTHROPIC_AUTH_TOKEN` or a profile from `ant auth login`.

## What it does

- **Streams** text, reasoning and tool calls.
- **Sends earlier turns back as the model wrote them**, reasoning blocks and
  signatures included, which current Claude models require.
- **Picks the reasoning settings each model takes**: an effort level for
  current models, a token budget for older ones.
- **Retries a declined request on another model**, where the API offers that.
  This is on by default for the models that support it, and uses the beta
  `server-side-fallback-2026-07-01`.
- **Caches the start of each request**, which lowers the cost of a long
  conversation.
- **Reports what each request cost**, for models whose price it knows.
- **Runs the API's own tools**: `web_search`, `web_fetch` and
  `code_execution`, for a model that lists them under `providerTools`.
- **Sends every request through the `fetch` a runtime gives it**, as the
  specification asks.

## Options

Set these under `providerOptions`, on a model or on a prompt.

| Option | Default | What it does |
|---|---|---|
| `fallbacks` | On, where supported | `false` turns off the retry on another model. An array names the models to try |
| `dropMismatchedThinking` | `true` | Lets the API drop reasoning blocks that an edited history no longer matches, in place of failing the request |
| `showThinking` | `true` | Asks for a summary of the model's reasoning |
| `eagerInputStreaming` | `true` | Streams a tool's arguments as the model writes them |
| `cache` | `true` | Caches the start of each request |
| `betas` | None | More beta names to send |
| `body` | None | Fields to add to the request as they are, such as `{ speed: 'fast' }` |

Two of the defaults use beta features of the Anthropic API. If you send
requests to an address that does not accept them, set `fallbacks: false` and
`dropMismatchedThinking: false`.

## Tested with

A stand-in for the API that checks each request and plays back answers. This
package's tests use no API key, so they do not call the live API.

## Licence

MIT. Not affiliated with Anthropic, Standard Agents or FormKit Inc.
