# How this runtime reads the specification

The specification is a set of TypeScript types with comments. In some places
it does not say exactly what a runtime does. This page lists the readings this
runtime made, so that an agent's author can tell what to expect.

## Names

- **A name inside a package** means a definition in that package.
- **`package/name`** reaches an entry agent of another package. Nothing else
  in another package can be reached.
- **A name under a prompt's `tools`** is looked for as a tool, then a prompt,
  then an agent. A model's `providerTools` are checked last.
- **`runtime.createThread('agent')`** looks in every loaded package. If two
  packages have an agent with that name, write `package/agent`.

## Sides and messages

- Every stored message records the side that wrote it, in `metadata.side`.
- A model sees its own side's messages as `assistant` and the other side's as
  `user`. It sees only its own side's tool calls.
- Side B's answers are stored with the role `user`, as the specification's
  `queueMessage` describes. Side B's tool calls are stored as silent messages.
- A run goes on, side after side, until a person is next, a session tool ends
  it, or the turn limit is reached.

## What a prompt sees

- **`includeChat: false`** (the default): only the messages of the turn in
  progress, starting with the message that began it.
- **`includePastTools: false`** (the default): tool calls and results from
  earlier turns are left out. What the model said in those turns stays.
- **`historyLimit`**: the newest messages, at least that many and fewer than
  twice that many. The cut moves `historyLimit` messages at a time.
- **A call with no result**, left by a run that was stopped, is left out.
- **Files attached to a message** are named in its text. An image is also sent
  as an image when it is PNG, JPEG, GIF or WebP, the message is among the
  newest `recentImageThreshold`, and the model reads images. An SVG is not
  sent as an image.
- **`{{name}}` in a prompt** is replaced with the thread's argument of that
  name. A name with no argument is left as written.

## Limits

The specification names these limits and gives no default for them.

| Limit | Default here | Change it with |
|---|---|---|
| Requests to a model in one turn | 50 | `maxSteps` on the side, or on the runtime |
| Turns in one run | 40 | `maxSessionTurns` on the agent, or on the runtime |
| Prompts calling prompts, in depth | 8 | Not changeable |
| Tries of one request | 3, for errors a provider marks as retryable | Not changeable |

A request is tried again only if none of its answer has been received.

## Tools

- **Tool calls in one step run one after another**, in the order the model
  made them.
- **Arguments are checked** with the tool's schema before it runs. A failure
  goes back to the model as an error result.
- **A required variable that is not set** stops the tool from running. The
  model gets an error result with the code `env_required`.
- **`uses`**: a tool that lists what it calls may call only those. A tool with
  no list may call nothing with `queueTool` or `invokeTool`.
- **`queueTool`** runs the tool after the step's own calls. It is stored as a
  silent tool call, so the model sees the result in its next step.
- **A tool's files** are stored under `/attachments/` in the thread. A second
  file with the same name and different content gets a number.
- **A prompt called as a tool** has a conversation of its own, one level
  down. Its result is its answer, then the results of the tools it called.
- **An agent called as a tool** runs in a thread of its own until it answers.
  The files it made are copied to the calling thread.

## Environment values

`state.env(name)` looks in this order: the thread, the agent, the prompt's
setting for the tool that is running, the prompt, the user, and the runtime's
`variables`. It throws when the name is in none of them.

The runtime's `env` option is separate. It is where provider keys such as
`ANTHROPIC_API_KEY` are read from, and agents cannot read it.

## Provider keys

A model definition holds a provider factory, and the specification gives a
factory no name. The runtime finds the name from `defineProvider()`, from the
function, or by making a provider and reading the name it reports. The key is
then read from the factory's declared setting, or from `<NAME>_API_KEY`.

## Reasoning blocks and edited history

Current Claude models check that the reasoning they produced comes back in
the conversation that produced it. A Standard Agent may change that
conversation: `includePastTools: false` does, and so can a hook. The Anthropic
provider therefore asks the API to drop reasoning blocks that no longer
match, in place of failing the request. Set `dropMismatchedThinking: false`
in `providerOptions` to turn that off.
