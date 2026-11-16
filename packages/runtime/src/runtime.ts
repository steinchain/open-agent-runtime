// The public face of the runtime: load packages, start threads, send messages.

import type { AttachmentRef, FetchLike, Message, ProviderFactory, ThreadState, ThreadStatus, ToolAttachment } from '@standardagents/spec';

import { Execution } from './engine.js';
import { RuntimeError } from './errors.js';
import type { Run, RunResult, RuntimeEvent } from './events.js';
import { ThreadFiles } from './files.js';
import type { Side } from './history.js';
import { Providers, type Env } from './providers.js';
import { Registry } from './registry.js';
import { createState } from './state.js';
import { MemoryStore, type ThreadData, type ThreadStore } from './store.js';
import { EventQueue, newId, nowMicros } from './util.js';

export interface RuntimeOptions {
  /** Packed Standard Agent packages: the modules themselves, as `import()` gives them. */
  packages: readonly unknown[];
  /** Where threads are kept. In memory when not given. */
  store?: ThreadStore;
  /**
   * The runtime's own environment, where provider keys such as
   * ANTHROPIC_API_KEY are read from. Agents cannot read it.
   */
  env?: Env;
  /** Values that agents can read with `state.env()`, below a thread's own. */
  variables?: Record<string, string>;
  /** Provider factories to use in place of the ones in model definitions, by provider name. */
  providers?: Record<string, ProviderFactory>;
  /** The transport providers are told to use. */
  fetch?: FetchLike;
  /** The most requests to a model in one turn, for a side that sets no `maxSteps`. 50 when not given. */
  maxSteps?: number;
  /** The most turns in one run, for an agent that sets no `maxSessionTurns`. 40 when not given. */
  maxSessionTurns?: number;
}

export interface CreateThreadOptions {
  userId?: string | null;
  /** Values this thread's agent can read with `state.env()`. */
  env?: Record<string, string>;
  /** The arguments the thread was started with, for prompt text such as `{{name}}`. */
  arguments?: Record<string, unknown>;
  parentId?: string | null;
}

export interface SendOptions {
  attachments?: Array<ToolAttachment | AttachmentRef>;
  /** Which side is speaking. The human side when not given. */
  side?: Side;
  silent?: boolean;
  metadata?: Record<string, unknown>;
}

export class Thread {
  private active: Execution | null = null;

  /** @internal */
  constructor(
    private readonly runtime: Runtime,
    /** @internal The thread's record. Read it, and leave changes to the runtime. */
    readonly data: ThreadData,
  ) {}

  get id(): string {
    return this.data.id;
  }

  get agent(): string {
    return this.data.agent;
  }

  get messages(): readonly Message[] {
    return this.data.messages;
  }

  get status(): ThreadStatus {
    return this.data.status;
  }

  get running(): boolean {
    return this.active !== null;
  }

  /** The specification's ThreadState for this thread, as a tool would see it. */
  state(): ThreadState {
    return createState(this.runtime, this.data, this.active);
  }

  async readFile(path: string): Promise<Uint8Array | null> {
    return new ThreadFiles(this.data).readBytes(path);
  }

  private setStatus(state: ThreadStatus['state'], emit: (event: RuntimeEvent) => void, reason?: string): void {
    this.data.status = { state, since: nowMicros(), ...(reason ? { reason } : {}) };
    emit({ type: 'thread_status', status: this.data.status });
  }

  /**
   * Says something to the thread and runs it until a person is next. Returns
   * at once: read the events with `for await`, or wait for `done`.
   */
  send(content: string, options: SendOptions = {}): Run {
    const queue = new EventQueue<RuntimeEvent>();
    const emit = (event: RuntimeEvent) => queue.push(event);
    let execution: Execution | null = null;
    let aborted: RuntimeError | null = null;

    const done = (async (): Promise<RunResult> => {
      try {
        if (this.data.terminated) throw new RuntimeError('terminated', `The thread ${this.id} is terminated.`);
        if (this.active) throw new RuntimeError('busy', `The thread ${this.id} is already running.`);
        const agent = await this.runtime.registry.get('agents', this.data.packageId, this.data.agent);
        const humanSide: Side = 'human' in agent.sideA && agent.sideA.human ? 'a' : 'b';
        const side = options.side ?? humanSide;

        execution = new Execution(this.runtime, this.data, agent, emit);
        this.active = execution;
        if (aborted) execution.controller.abort(aborted);
        this.setStatus('running', emit);

        await execution.createMessage(
          { packageId: this.data.packageId, prompt: null, side, depth: 0, parentId: null },
          {
            role: side === 'b' ? 'user' : 'assistant',
            content,
            attachments: execution.storeAttachments(options.attachments),
            ...(options.silent !== undefined ? { silent: options.silent } : {}),
            metadata: { ...options.metadata, side },
          },
        );
        const result = await execution.run(side === 'a' ? 'b' : 'a');
        this.setStatus('idle', emit);
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (execution) this.setStatus(execution.controller.signal.aborted ? 'idle' : 'failed', emit, reason);
        throw error;
      } finally {
        if (execution) {
          this.active = null;
          await this.runtime.store.put(this.data);
        }
        queue.close();
      }
    })();
    // A caller that only reads the events still learns of a failure from them ending.
    done.catch(() => {});

    return {
      done,
      abort: (reason = 'The run was stopped.') => {
        aborted = new RuntimeError('aborted', reason);
        execution?.controller.abort(aborted);
      },
      [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
    };
  }
}

export class Runtime {
  readonly registry: Registry;
  readonly providers: Providers;
  readonly store: ThreadStore;
  readonly variables: Record<string, string>;
  readonly maxSteps: number;
  readonly maxSessionTurns: number;
  /** How many prompts may call each other as tools, one inside the next. */
  readonly maxDepth = 8;
  private readonly threads = new Map<string, Thread>();

  constructor(options: RuntimeOptions) {
    this.registry = new Registry(options.packages);
    this.store = options.store ?? new MemoryStore();
    this.variables = { ...options.variables };
    this.maxSteps = options.maxSteps ?? 50;
    this.maxSessionTurns = options.maxSessionTurns ?? 40;
    this.providers = new Providers({
      env: options.env ?? {},
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  /** Starts a thread with an agent. The name is `agent`, or `package/agent`. */
  async createThread(agentName: string, options: CreateThreadOptions = {}): Promise<Thread> {
    const { packageId, name, agent } = await this.registry.resolveEntryAgent(agentName);
    const now = nowMicros();
    const data: ThreadData = {
      id: newId(),
      agent: name,
      packageId,
      userId: options.userId ?? null,
      createdAt: now,
      terminated: null,
      parentId: options.parentId ?? null,
      arguments: { ...options.arguments },
      env: Object.fromEntries(Object.entries(options.env ?? {}).map(([key, value]) => [key, { value, type: 'secret' as const }])),
      values: {},
      messages: [],
      files: {},
      status: { state: 'idle', since: now },
    };
    const thread = new Thread(this, data);
    this.threads.set(data.id, thread);

    const state = thread.state();
    for (const hook of await this.registry.hooksById(packageId, agent.hooks ?? [])) {
      if (hook.hook !== 'after_thread_created') continue;
      await (hook.execute as (...args: unknown[]) => Promise<void>)(state, { source: { kind: 'agent', agentName: name } });
    }
    await this.store.put(data);
    return thread;
  }

  /** Finds a thread that is open, or reads it from the store. */
  async getThread(id: string): Promise<Thread | null> {
    const open = this.threads.get(id);
    if (open) return open;
    const data = await this.store.get(id);
    if (!data) return null;
    this.registry.package(data.packageId);
    const thread = new Thread(this, data);
    this.threads.set(id, thread);
    return thread;
  }

  async deleteThread(id: string): Promise<void> {
    const thread = this.threads.get(id);
    if (thread?.running) throw new RuntimeError('busy', `The thread ${id} is running.`);
    this.threads.delete(id);
    await this.store.delete(id);
  }
}
