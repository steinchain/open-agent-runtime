// The `agent` command: talk to a Standard Agent package in a terminal.
//
//   agent chat <package>             a conversation
//   agent run <package> "message"    one message, then exit
//   agent inspect <package>          what the package holds
//
// <package> is the name of an installed package, or a path to one.

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { anthropic } from '@cintelisai/agent-anthropic';
import { Runtime, RuntimeError, type RunResult, type RuntimeEvent, type Thread } from '@cintelisai/agent-runtime';
import { FileStore, loadPackage } from '@cintelisai/agent-runtime/node';
import type { PackedExports, ProviderFactory } from '@standardagents/spec';

export interface Io {
  write(text: string): void;
  error(text: string): void;
  /** Reads one line from the person. Null at the end of input. */
  prompt?(question: string): Promise<string | null>;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Provider factories to use in place of the built-in ones. For tests. */
  providers?: Record<string, ProviderFactory>;
}

const HELP = `Usage:
  agent chat <package> [options]              Talk to an agent
  agent run <package> "<message>" [options]   Send one message and print the answer
  agent inspect <package>                     Show what a package holds

<package> is an installed package name, or a path to a package folder.

Options:
  --agent <name>      The agent to talk to, when the package has more than one
  --out <folder>      Where to save the files the agent makes (default: ./agent-files)
  --model <id>        Use this model in place of the ones the package names
  --var <NAME=value>  A value the agent can read. Repeat for more
  --threads <folder>  Keep conversations in this folder, so they can be resumed
  --thread <id>       Resume a conversation kept with --threads
  --env-file <file>   Read environment variables, such as API keys, from a file
  --thinking          Show the model's reasoning
  --json              With run: print the result as JSON
  --help              Show this help

The model's API key is read from the environment: ANTHROPIC_API_KEY for Claude.`;

interface Options {
  agent?: string;
  out: string;
  model?: string;
  var: string[];
  threads?: string;
  thread?: string;
  'env-file'?: string;
  thinking: boolean;
  json: boolean;
  help: boolean;
}

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

/** Replaces the model every model definition in a package names. */
function withModel(exports: PackedExports, model: string): PackedExports {
  const models = Object.fromEntries(
    Object.entries(exports.models).map(([name, load]) => [name, async () => ({ ...(await load()), model, fallbacks: [] })]),
  );
  return { ...exports, models };
}

async function inspect(exports: PackedExports, io: Io): Promise<void> {
  const meta = exports.__meta;
  io.write(`${meta.packageId} ${meta.version}\n`);
  if (meta.description) io.write(`${meta.description}\n`);
  for (const name of Object.keys(exports.agents)) {
    const agent = await exports.agents[name]!();
    const side = (config: typeof agent.sideA) => ('human' in config && config.human ? 'a person' : 'prompt' in config && config.prompt ? `prompt ${config.prompt}` : `handler ${(config as { handler: string }).handler}`);
    io.write(`\nAgent ${name}${meta.entryAgents.includes(name) ? ' (entry)' : ''}: ${agent.title ?? ''}\n`);
    if (agent.description) io.write(`  ${agent.description}\n`);
    io.write(`  Side A: ${side(agent.sideA)}\n  Side B: ${side(agent.sideB)}\n`);
  }
  for (const name of Object.keys(exports.prompts)) {
    const prompt = await exports.prompts[name]!();
    const tools = (prompt.tools ?? []).map((tool) => (typeof tool === 'string' ? tool : tool.name));
    io.write(`\nPrompt ${name}: model ${prompt.model}${tools.length ? `, tools ${tools.join(', ')}` : ''}\n`);
  }
  for (const name of Object.keys(exports.models)) {
    const model = await exports.models[name]!();
    io.write(`Model ${name}: ${model.model}\n`);
  }
  for (const name of Object.keys(exports.tools)) {
    const tool = await exports.tools[name]!();
    io.write(`Tool ${name}: ${tool.description.split('\n')[0]}\n`);
  }
  const others = ['handlers', 'hooks'] as const;
  for (const kind of others) {
    const names = Object.keys(exports[kind]);
    if (names.length) io.write(`${kind[0]!.toUpperCase()}${kind.slice(1)}: ${names.join(', ')}\n`);
  }
}

/** Prints a run as it happens, and saves the files it makes. Returns how it ended. */
async function follow(thread: Thread, message: string, options: Options, io: Io, quiet = false): Promise<RunResult> {
  const run = thread.send(message);
  let open: 'text' | 'thinking' | null = null;
  const close = () => {
    if (open) io.write(open === 'thinking' ? `${RESET}\n` : '\n');
    open = null;
  };
  const show = (event: RuntimeEvent, indent: string): void => {
    if (event.type === 'child') return show(event.event, `${indent}  `);
    if (quiet) return;
    if (event.type === 'message_chunk' && event.depth === 0 && !indent) {
      if (open !== 'text') close();
      open = 'text';
      io.write(event.chunk);
    } else if (event.type === 'reasoning_chunk' && options.thinking) {
      if (open !== 'thinking') (close(), io.write(DIM));
      open = 'thinking';
      io.write(event.chunk);
    } else if (event.type === 'tool_call_started') {
      close();
      io.write(`${DIM}${indent}  → ${event.toolCall.function.name}${event.progress ? `: ${event.progress}` : ''}${RESET}\n`);
    } else if (event.type === 'tool_call_done' && event.result.status === 'error') {
      io.write(`${DIM}${indent}  ✗ ${event.toolCall.function.name}: ${(event.result.error ?? '').split('\n')[0]}${RESET}\n`);
    }
  };
  for await (const event of run) show(event, '');
  close();
  const result = await run.done;

  const folder = resolve(io.cwd, options.out);
  for (const file of result.attachments) {
    const bytes = await thread.readFile(file.path);
    if (!bytes) continue;
    await mkdir(folder, { recursive: true });
    const path = join(folder, file.name);
    await writeFile(path, bytes);
    if (!quiet) io.write(`${DIM}  Saved ${path}${RESET}\n`);
  }
  if (!quiet && result.session) {
    io.write(`${DIM}  The agent ${result.session.outcome === 'failed' ? 'gave up' : 'finished'}${result.session.message ? `: ${result.session.message}` : '.'}${RESET}\n`);
  }
  if (!quiet && result.usage.requests > 0) {
    const cost = result.usage.cost === null ? '' : `, about $${result.usage.cost.toFixed(4)}`;
    io.write(`${DIM}  ${result.usage.totalTokens} tokens in ${result.usage.requests} request${result.usage.requests === 1 ? '' : 's'}${cost}${RESET}\n`);
  }
  return result;
}

/** Runs the command. Returns the process's exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        agent: { type: 'string' },
        out: { type: 'string', default: 'agent-files' },
        model: { type: 'string' },
        var: { type: 'string', multiple: true, default: [] },
        threads: { type: 'string' },
        thread: { type: 'string' },
        'env-file': { type: 'string' },
        thinking: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.error(`${error instanceof Error ? error.message : error}\n\n${HELP}\n`);
    return 2;
  }
  const options = parsed.values as Options;
  const [command, specifier, ...rest] = parsed.positionals;
  if (options.help || !command) {
    io.write(`${HELP}\n`);
    return options.help ? 0 : 2;
  }
  if (!['chat', 'run', 'inspect'].includes(command) || !specifier) {
    io.error(`${HELP}\n`);
    return 2;
  }

  try {
    const env = { ...io.env };
    if (options['env-file']) {
      const { parseEnv } = await import('node:util');
      const { readFile } = await import('node:fs/promises');
      // What is already set wins over the file.
      Object.assign(env, { ...parseEnv(await readFile(resolve(io.cwd, options['env-file']), 'utf8')), ...io.env });
    }

    let exports = await loadPackage(specifier, io.cwd);
    if (command === 'inspect') {
      await inspect(exports, io);
      return 0;
    }
    if (options.model) exports = withModel(exports, options.model);

    const variables: Record<string, string> = {};
    for (const pair of options.var) {
      const at = pair.indexOf('=');
      if (at < 1) throw new RuntimeError('bad_argument', `--var takes NAME=value, and got: ${pair}`);
      variables[pair.slice(0, at)] = pair.slice(at + 1);
    }

    const runtime = new Runtime({
      packages: [exports],
      env,
      variables,
      // Packages written with another `anthropic` provider run on this one.
      providers: io.providers ?? { anthropic },
      ...(options.threads ? { store: new FileStore(resolve(io.cwd, options.threads)) } : {}),
    });

    let agentName = options.agent;
    if (!agentName) {
      const entries = exports.__meta.entryAgents.length ? exports.__meta.entryAgents : Object.keys(exports.agents);
      if (entries.length !== 1) {
        throw new RuntimeError('bad_argument', `This package has ${entries.length} agents. Choose one with --agent: ${entries.join(', ')}.`);
      }
      agentName = entries[0]!;
    }

    let thread: Thread;
    if (options.thread) {
      const found = await runtime.getThread(options.thread);
      if (!found) throw new RuntimeError('unknown_thread', `No conversation ${options.thread} is kept in ${options.threads ?? '(no --threads folder given)'}.`);
      thread = found;
    } else {
      thread = await runtime.createThread(agentName);
    }

    if (command === 'run') {
      const message = rest.join(' ');
      if (!message) throw new RuntimeError('bad_argument', 'run takes a message: agent run <package> "<message>"');
      const result = await follow(thread, message, options, io, options.json);
      if (options.json) {
        io.write(`${JSON.stringify({ thread: thread.id, text: result.text, files: result.attachments.map((file) => join(resolve(io.cwd, options.out), file.name)), session: result.session, usage: result.usage }, null, 2)}\n`);
      }
      return result.session?.outcome === 'failed' ? 1 : 0;
    }

    if (!io.prompt) throw new RuntimeError('bad_argument', 'chat needs a terminal to read from.');
    const agent = await exports.agents[thread.agent]!();
    io.write(`${agent.title ?? thread.agent}${agent.description ? ` - ${agent.description}` : ''}\n`);
    io.write(`${DIM}Type a message. /exit to leave.${options.threads ? ` This conversation is ${thread.id}.` : ''}${RESET}\n`);
    for (;;) {
      const line = await io.prompt('\n> ');
      if (line === null || line.trim() === '/exit' || line.trim() === '/quit') break;
      if (!line.trim()) continue;
      io.write('\n');
      try {
        await follow(thread, line, options, io);
      } catch (error) {
        io.error(`${error instanceof Error ? error.message : error}\n`);
      }
    }
    return 0;
  } catch (error) {
    io.error(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** Runs the command with the real terminal. */
export async function runFromProcess(): Promise<void> {
  const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const lines = terminal ? null : createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const code = await main(process.argv.slice(2), {
    write: (text) => void process.stdout.write(text),
    error: (text) => void process.stderr.write(text),
    prompt: async (question) => {
      if (terminal) return terminal.question(question).catch(() => null);
      const next = await lines!.next();
      return next.done ? null : next.value;
    },
    env: process.env,
    cwd: process.cwd(),
  });
  terminal?.close();
  process.exitCode = code;
}
