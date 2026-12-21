# @cintelisai/agent-bedrock

An open-source Amazon Bedrock provider for
[Open Agent Runtime](https://github.com/steinchain/open-agent-runtime), built on
the official AWS SDK. It runs an agent's models on Bedrock's Converse API,
under the MIT licence. It was written first for Z.AI's GLM 5.3.

```bash
npm install @cintelisai/agent-bedrock
```

In a model definition:

```ts
import { defineModel } from '@cintelisai/agent-spec';
import { bedrock } from '@cintelisai/agent-bedrock';

export default defineModel({
  name: 'main',
  provider: bedrock,
  model: 'global.zai.glm-5.3',
});
```

Or in a runtime, for models that name a `bedrock` provider:

```js
new Runtime({ packages, env: process.env, providers: { bedrock } });
```

## Signing in

Requests are signed with AWS credentials. The provider needs no key of its
own: it finds credentials the way the AWS SDK does.

| Where | How |
|---|---|
| A developer's machine | `aws sso login --profile <name>`, then set `AWS_PROFILE` |
| ECS, EKS, Lambda, EC2 | The role of the task, pod, function or instance. Nothing to set |
| Anywhere else | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for temporary credentials, `AWS_SESSION_TOKEN` |

Set the region with `AWS_REGION`. The role needs `bedrock:InvokeModelWithResponseStream`
on the model or inference profile.

A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK` also works, and is sent as a
bearer token. Prefer credentials tied to a person or a role: a long-lived key
is shared by everyone who holds it.

When more than one is set, the first of these is used: an access key and
secret, then a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`, or
`BEDROCK_API_KEY`), then `AWS_PROFILE`, then whatever the AWS SDK finds. So a
Bedrock API key left in the environment is used in place of a profile.

## GLM 5.3

- **Model ids:** `global.zai.glm-5.3` and `us.zai.glm-5.3`. Bedrock offers the
  model through cross-Region inference only. From a region outside the United
  States, only the global profile is offered, and Bedrock may then run a request
  in any region. Check that this suits the data an agent handles.
- **Reasoning is always on.** The format's reasoning level becomes
  `reasoning_effort`: `low`, `medium`, `high`, `xhigh` or `max`. With no level
  set, none is sent, and the model uses `max`.
- **Text only.** A picture in a message becomes a short note in its place.
- **Answer length:** 32,000 tokens unless a request sets `maxOutputTokens`.
- **Cost:** reported for both profiles, from Bedrock's on-demand prices of
  December 2026.

Other models on Bedrock work through the same API. They get pictures, and none
of GLM's own settings: pass theirs under `additionalModelRequestFields`.

## Application inference profiles

An application inference profile is a profile of your own over a model. Calls
through it carry its tags, so their cost is billed to one team or project. Give
its ARN as the model. The ARN does not name the model behind it, so say which
that is: the provider then applies that model's settings and prices.

```ts
export default defineModel({
  name: 'main',
  provider: bedrock,
  model: 'arn:aws:bedrock:ap-southeast-2:111122223333:application-inference-profile/abc123def456',
  providerOptions: { baseModel: 'global.zai.glm-5.3' },
});
```

Without `baseModel` the profile still works, as a model the provider knows
nothing about: no reasoning effort is sent, pictures are not replaced, and no
cost is reported. The role needs `bedrock:InvokeModelWithResponseStream` on the
profile.

## What it does

- **Streams** text, reasoning and tool calls.
- **Sends earlier turns back as the model wrote them**, reasoning included.
  A turn that something changed since, such as a hook, is built again from its
  text and tool calls.
- **Finishes no tool call it cannot trust**: one cut off by the token limit or
  a content filter, or one whose arguments are not JSON, gets no
  `tool-call-done`, and the runtime does not run a call without one.
- **Asks for structured output** when a request gives a JSON schema.
- **Reports what each request cost**, for models whose price it knows.
- **Sends every request through the `fetch` a runtime gives it**.
- **Leaves retries to the runtime.** Throttling, timeouts and server errors come
  out as provider errors that say they may pass on another try.

Bedrock runs no tools of its own for these models, so a tool marked as run by
the provider is left out of the request. The Converse API has no way to forbid
tools: for a tool choice of `none`, tools are left out, or the model is told not
to call any when the conversation already used them.

## Options

Set these under `providerOptions`, on a model or on a prompt.

| Option | Default | What it does |
|---|---|---|
| `baseModel` | none | The model behind an application inference profile, such as `global.zai.glm-5.3`. See below |
| `cache` | `false` | Marks the system prompt as a cache point. Off by default: not every model caches on this API |
| `forceToolChoice` | `true` | Sends a forced tool choice as asked. Set `false` for a model that refuses one: it is then sent as `auto` |
| `additionalModelRequestFields` | none | Fields for the model itself |
| `body` | none | Fields added to the request as they are, such as `guardrailConfig` or `serviceTier` |

## Settings

| Setting | Environment variable |
|---|---|
| `region` | `AWS_REGION` |
| `profile` | `AWS_PROFILE` |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` |
| `apiKey` | `AWS_BEARER_TOKEN_BEDROCK` |
| `baseUrl` | `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` |

## Tests

```bash
pnpm --filter @cintelisai/agent-bedrock test
```

The tests run against a stand-in for the Converse API and call no AWS service.
