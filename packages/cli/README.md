# @cintelisai/agent-cli

Talk to a [Standard Agent](https://standardagentspec.com) package in a
terminal, on an [open runtime](https://github.com/cintelis/open-agent-runtime).

```bash
npm install -g @cintelisai/agent-cli
npm install @cintelisai/motion-agent

export ANTHROPIC_API_KEY=...
agent chat @cintelisai/motion-agent
```

## Commands

| Command | What it does |
|---|---|
| `agent chat <package>` | A conversation with the agent |
| `agent run <package> "<message>"` | Sends one message, prints the answer, and exits |
| `agent inspect <package>` | Shows the agents, prompts, models and tools in a package. Needs no API key |

`<package>` is the name of a package installed where you run the command, or
a path to a package folder.

## Options

| Option | What it does |
|---|---|
| `--agent <name>` | The agent to talk to, when the package has more than one |
| `--out <folder>` | Where to save the files the agent makes. `./agent-files` when not given |
| `--model <id>` | Use this model in place of the ones the package names |
| `--var <NAME=value>` | A value the agent can read. Repeat for more |
| `--threads <folder>` | Keep conversations in this folder |
| `--thread <id>` | Resume a conversation kept with `--threads` |
| `--env-file <file>` | Read environment variables, such as the API key, from a file |
| `--thinking` | Show the model's reasoning |
| `--json` | With `run`: print the result as JSON |

## Examples

```bash
# What is in a package
agent inspect @cintelisai/diagram-agent

# One request, on a cheaper model, with the files in ./out
agent run @cintelisai/diagram-agent "The architecture of a web shop" --model claude-haiku-5-5 --out out

# A conversation you can come back to
agent chat @cintelisai/motion-agent --threads .threads
agent chat @cintelisai/motion-agent --threads .threads --thread <id>
```

Packages that name an `anthropic` provider run on
[`@cintelisai/agent-anthropic`](https://www.npmjs.com/package/@cintelisai/agent-anthropic).
Other providers are not built in yet.

## Licence

MIT. Not affiliated with Standard Agents or FormKit Inc.
