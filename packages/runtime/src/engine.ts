// One run of a thread: the sides take their turns until a person is next.
//
// A prompt side's turn is a loop of steps. A step is one request to a model.
// If the model calls tools, the tools run and their results go into the next
// step. The turn ends when the model answers without calling a tool, or when
// one of the side's stop tools is called.

import { ProviderError } from '@cintelisai/agent-spec';
import type {
  AgentDefinition,
  AttachmentRef,
  HandlerSide,
  HookExecutionContext,
  HookToolCall,
  LLMMessage,
  Message,
  ModelDefinition,
  PromptDefinition,
  PromptSide,
  PromptToolConfig,
  ProviderRequest,
  ProviderTool,
  ProviderUsage,
  SubpromptConfig,
  ToolAttachment,
  ToolResult,
} from '@cintelisai/agent-spec';
import { z } from 'zod';

import { RuntimeError, UnsupportedFeatureError } from './errors.js';
import type { RunResult, RuntimeEvent } from './events.js';
import { ThreadFiles } from './files.js';
import { authorOf, selectMessages, toLlmMessages, toProviderMessages, toolCallsOf, type Side } from './history.js';
import { providerName } from './providers.js';
import type { AnyHook, AnyTool, Callable } from './registry.js';
import type { Runtime } from './runtime.js';
import { createState } from './state.js';
import type { ThreadData } from './store.js';
import { errorMessage, fromBase64, isRecord, newId, nowMicros, parseJson, toBase64 } from './util.js';

/** Where in a run something is happening: which package, prompt, side and depth. */
export interface Scope {
  packageId: string;
  /** The prompt in use, or null in a handler's turn. */
  prompt: PromptDefinition | null;
  side: Side;
  /** 0 for the thread's own messages. One more for each sub-prompt below. */
  depth: number;
  /** The tool call message a sub-prompt's messages belong to. */
  parentId: string | null;
  /** The tool whose code is running, and the names it said it calls. */
  uses?: readonly string[] | undefined;
  /** Values a prompt gave to the tool that is running. */
  toolEnv?: Record<string, string> | undefined;
}

interface ActiveTool {
  /** The name the model sees. */
  exposed: string;
  description: string;
  parameters: Record<string, unknown>;
  callable: Callable | null;
  /** The prompt's settings for this tool. */
  config: Partial<SubpromptConfig & PromptToolConfig>;
  /** Run by the model's provider, and not here. */
  byProvider?: string;
}

interface StepCall {
  id: string;
  name: string;
  argumentsText: string;
  /** The provider finished the call. One that was only started is not run. */
  done?: boolean;
  arguments?: Record<string, unknown>;
  extraContent?: Record<string, unknown>;
}

interface LoopOutcome {
  text: string | null;
  stopResult?: unknown;
}

const MESSAGE_ARGUMENT = {
  type: 'object',
  properties: { message: { type: 'string', description: 'What to ask for, in plain words.' } },
  required: ['message'],
};

function jsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema) return { type: 'object', properties: {} };
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema as z.ZodType) as Record<string, unknown>;
  return rest;
}

function exposedName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function isToolResult(value: unknown): value is ToolResult {
  return isRecord(value) && (value.status === 'success' || value.status === 'error');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}

export class Execution {
  readonly flowId = newId();
  readonly controller = new AbortController();
  readonly files: ThreadFiles;
  /** Shared by the tools and hooks of this run, and gone when it ends. */
  context: Record<string, unknown> = {};
  currentSide: Side = 'a';
  stepCount = 0;
  readonly sideSteps: Record<Side, number> = { a: 0, b: 0 };
  stopped = false;
  stoppedBy: Side | undefined;
  forced: Side | null = null;
  promptPath: string[] = [];
  session: RunResult['session'] = null;

  private readonly newMessages: Message[] = [];
  private readonly attachments: AttachmentRef[] = [];
  private readonly queued: Array<{ name: string; args: Record<string, unknown>; scope: Scope }> = [];
  private readonly usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: null as number | null, requests: 0 };
  private stopResult: unknown;

  constructor(
    readonly runtime: Runtime,
    readonly thread: ThreadData,
    readonly agent: AgentDefinition,
    readonly emit: (event: RuntimeEvent) => void,
  ) {
    this.files = new ThreadFiles(thread);
  }

  /** The thread's own messages, without those of sub-prompts. */
  get topLevel(): Message[] {
    return this.thread.messages.filter((message) => (message.depth ?? 0) === 0);
  }

  stop(by?: Side): void {
    this.stopped = true;
    this.stoppedBy = by ?? this.currentSide;
  }

  endSession(outcome: 'stopped' | 'failed', message: string | null): void {
    this.session = { outcome, message };
    this.stop();
  }

  queueTool(name: string, args: Record<string, unknown>, scope: Scope): void {
    this.queued.push({ name, args, scope });
  }

  // ------------------------------------------------------------------ hooks

  private async hooks(scope: Scope): Promise<{ hooks: AnyHook[]; context: HookExecutionContext }> {
    if (scope.prompt?.hooks) {
      return {
        hooks: await this.runtime.registry.hooksById(scope.packageId, scope.prompt.hooks),
        context: { source: { kind: 'prompt', promptName: scope.prompt.name } },
      };
    }
    return {
      hooks: await this.runtime.registry.hooksById(this.thread.packageId, this.agent.hooks ?? []),
      context: { source: { kind: 'agent', agentName: this.agent.name } },
    };
  }

  /** Runs every hook of one kind, in order. A hook that returns a value replaces the one passed on. */
  private async hook<T>(scope: Scope, name: string, value: T, ...before: unknown[]): Promise<T> {
    const { hooks, context } = await this.hooks(scope);
    const state = createState(this.runtime, this.thread, this, scope);
    for (const hook of hooks) {
      if (hook.hook !== name) continue;
      try {
        const run = hook.execute as (...args: unknown[]) => unknown;
        const returned = await (value === undefined ? run(state, ...before, context) : run(state, ...before, value, context));
        if (returned !== undefined && returned !== null) value = returned as T;
      } catch (error) {
        throw new RuntimeError('hook_failed', `The hook '${hook.id}' (${name}) failed: ${errorMessage(error)}`, { cause: error });
      }
    }
    return value;
  }

  // --------------------------------------------------------------- messages

  async createMessage(scope: Scope, fields: Partial<Message> & Pick<Message, 'role' | 'content'>): Promise<Message> {
    let message: Message = {
      id: newId(),
      created_at: nowMicros(),
      depth: scope.depth,
      parent_id: scope.parentId,
      status: 'completed',
      prompt: scope.prompt?.name ?? null,
      ...fields,
      metadata: { side: scope.side, ...fields.metadata },
    };
    message = await this.hook(scope, 'before_create_message', message);
    this.thread.messages.push(message);
    this.newMessages.push(message);
    this.emit({ type: 'message', message });
    await this.hook(scope, 'after_create_message', undefined, message);
    return message;
  }

  /** Stores the files a tool or a person attached, and returns references to them. */
  storeAttachments(attachments: ReadonlyArray<ToolAttachment | AttachmentRef> | undefined): AttachmentRef[] {
    const refs: AttachmentRef[] = [];
    for (const attachment of attachments ?? []) {
      if ('path' in attachment && !('data' in attachment)) {
        refs.push(attachment);
        continue;
      }
      const bytes = fromBase64((attachment as ToolAttachment).data);
      const data = (attachment as ToolAttachment).data;
      const safe = attachment.name.replaceAll('\\', '/').split('/').pop() || 'file';
      let path = `/attachments/${safe}`;
      // A second file with the same name and other bytes gets a number.
      for (let n = 2; ; n += 1) {
        const existing = this.files.readBytes(path);
        if (!existing || toBase64(existing) === data) break;
        const dot = safe.indexOf('.');
        path = `/attachments/${dot > 0 ? `${safe.slice(0, dot)}-${n}${safe.slice(dot)}` : `${safe}-${n}`}`;
      }
      const options: { width?: number; height?: number } = {};
      if (attachment.width !== undefined) options.width = attachment.width;
      if (attachment.height !== undefined) options.height = attachment.height;
      const record = this.files.write(path, bytes, attachment.mimeType, options);
      refs.push({ id: newId(), type: 'file', path, name: record.name, mimeType: record.mimeType, size: record.size, ...options });
    }
    return refs;
  }

  // ----------------------------------------------------------------- prompts

  private async renderPrompt(scope: Scope, prompt: PromptDefinition, seen: string[] = []): Promise<string> {
    if (seen.includes(prompt.name)) {
      throw new RuntimeError('prompt_cycle', `The prompts include each other in a circle: ${[...seen, prompt.name].join(' > ')}.`);
    }
    const args = this.thread.arguments;
    const fill = (text: string) =>
      text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, key: string) => (Object.hasOwn(args, key) ? String(args[key]) : whole));
    if (typeof prompt.prompt === 'string') return fill(prompt.prompt);

    let text = '';
    for (const part of prompt.prompt) {
      if (part.type === 'text') text += fill(part.content);
      else if (part.type === 'include') {
        const included = await this.runtime.registry.get('prompts', scope.packageId, part.prompt);
        text += await this.renderPrompt(scope, included, [...seen, prompt.name]);
      } else if (part.type === 'env') {
        text += await createState(this.runtime, this.thread, this, scope).env(part.property);
      }
    }
    return text;
  }

  private async toolsFor(scope: Scope, prompt: PromptDefinition, side: PromptSide | null, model: ModelDefinition): Promise<ActiveTool[]> {
    const listed: Array<Partial<SubpromptConfig & PromptToolConfig> & { name: string }> = (prompt.tools ?? []).map((entry) =>
      typeof entry === 'string' ? { name: entry } : (entry as { name: string }),
    );
    // A side's lifecycle tools are part of what its prompt can call.
    for (const name of [side?.stopTool, side?.sessionStop?.name, side?.sessionFail?.name, side?.sessionStatus?.name]) {
      if (name && !listed.some((entry) => entry.name === name)) listed.push({ name });
    }

    const tools: ActiveTool[] = [];
    for (const config of listed) {
      const callable = await this.runtime.registry.resolveCallable(scope.packageId, config.name);
      const exposed = exposedName(callable?.name ?? config.name);
      if (!callable) {
        if (!model.providerTools?.includes(config.name)) {
          throw new RuntimeError(
            'unknown_tool',
            `The prompt '${prompt.name}' lists '${config.name}', and the package '${scope.packageId}' has no tool, prompt or agent with that name.`,
          );
        }
        // A tool the model's provider runs itself, such as a web search.
        const provider = this.runtime.providers.resolve(model, createState(this.runtime, this.thread, this, scope));
        const offered = (await provider.getTools?.(model.model))?.[config.name];
        tools.push({
          exposed: config.name,
          description: offered?.description ?? '',
          parameters: jsonSchema(offered?.args),
          callable: null,
          config,
          byProvider: provider.name,
        });
      } else if (callable.kind === 'tool') {
        const tool: ActiveTool = {
          exposed,
          description: callable.tool.description,
          parameters: jsonSchema(callable.tool.args),
          callable,
          config,
        };
        if (callable.tool.executionMode === 'provider') tool.byProvider = callable.tool.executionProvider ?? 'provider';
        tools.push(tool);
      } else if (callable.kind === 'prompt') {
        tools.push({
          exposed,
          description: callable.prompt.toolDescription,
          parameters: callable.prompt.requiredSchema ? jsonSchema(callable.prompt.requiredSchema) : MESSAGE_ARGUMENT,
          callable,
          config,
        });
      } else {
        const side = callable.agent.sideA;
        const first = 'prompt' in side && side.prompt ? await this.runtime.registry.get('prompts', callable.packageId, side.prompt) : null;
        tools.push({
          exposed,
          description: callable.agent.toolDescription ?? callable.agent.description ?? first?.toolDescription ?? '',
          parameters: first?.requiredSchema ? jsonSchema(first.requiredSchema) : MESSAGE_ARGUMENT,
          callable,
          config,
        });
      }
    }
    const names = tools.map((tool) => tool.exposed);
    const twice = names.find((name, at) => names.indexOf(name) !== at);
    if (twice) throw new RuntimeError('duplicate_tool', `The prompt '${prompt.name}' has two tools the model would both see as '${twice}'.`);
    return tools;
  }

  // ------------------------------------------------------------------- model

  /** One request to a model, streamed. Returns the stored answer and the tool calls in it. */
  private async modelStep(
    scope: Scope,
    prompt: PromptDefinition,
    tools: ActiveTool[],
    history: Message[],
    turnStartAt: number,
  ): Promise<{ message: Message; calls: HookToolCall[] }> {
    const registry = this.runtime.registry;
    const state = createState(this.runtime, this.thread, this, scope);

    let system = await this.renderPrompt(scope, prompt);
    system = await this.hook(scope, 'after_system_message', system);

    const first = await registry.get('models', scope.packageId, prompt.model);
    const options = { side: scope.side, prompt, turnStartAt, files: this.files, images: first.capabilities?.supportsImages !== false };
    const selected = await this.hook(scope, 'filter_messages', selectMessages(history, options));
    const llm: LLMMessage[] = await this.hook(scope, 'prefilter_llm_history', toLlmMessages(selected, options));

    const providerTools: ProviderTool[] = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.exposed, description: tool.description, parameters: tool.parameters },
      ...(tool.byProvider ? { executionMode: 'provider' as const, executionProvider: tool.byProvider } : {}),
    }));

    // The model, then its fallbacks. Each gets a few tries at an error that may pass.
    const candidates = [first.name, ...(first.fallbacks ?? [])];
    let lastError: unknown;
    for (const name of candidates) {
      const model = name === first.name ? first : await registry.get('models', scope.packageId, name);
      const provider = this.runtime.providers.resolve(model, state);
      const request: ProviderRequest = {
        model: model.model,
        messages: [{ role: 'system', content: system }, ...toProviderMessages(llm)],
        signal: this.controller.signal,
        user: this.thread.id,
      };
      if (providerTools.length > 0) {
        request.tools = providerTools;
        request.toolChoice = prompt.toolChoice ?? 'auto';
        if (prompt.parallelToolCalls !== undefined) request.parallelToolCalls = prompt.parallelToolCalls;
      }
      if (prompt.reasoning) {
        const { include: _include, ...reasoning } = prompt.reasoning;
        request.reasoning = { ...reasoning };
        if (model.capabilities?.reasoningLevels) request.reasoning.levels = model.capabilities.reasoningLevels;
      }
      const providerOptions = { ...(model.providerOptions as Record<string, unknown> | undefined), ...prompt.providerOptions };
      if (Object.keys(providerOptions).length > 0) request.providerOptions = providerOptions;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const id = newId();
        let started = false;
        try {
          let content = '';
          let reasoning = '';
          const calls = new Map<string, StepCall>();
          let finish: { finishReason: string; usage: ProviderUsage; reasoningDetails?: unknown } | null = null;

          if (model.capabilities?.supportsStreaming === false) {
            const response = await provider.generate(request);
            content = response.content ?? '';
            reasoning = response.reasoning ?? '';
            for (const call of response.toolCalls ?? []) {
              calls.set(call.id, { id: call.id, name: call.name, argumentsText: '', arguments: call.arguments, done: true, ...(call.extraContent ? { extraContent: call.extraContent } : {}) });
            }
            finish = { finishReason: response.finishReason, usage: response.usage, reasoningDetails: response.reasoningDetails };
            if (content) this.emit({ type: 'message_chunk', message_id: id, depth: scope.depth, chunk: content });
          } else {
            for await (const chunk of await provider.stream(request)) {
              started = true;
              if (chunk.type === 'content-delta') {
                content += chunk.delta;
                this.emit({ type: 'message_chunk', message_id: id, depth: scope.depth, chunk: chunk.delta });
              } else if (chunk.type === 'reasoning-delta') {
                reasoning += chunk.delta;
                this.emit({ type: 'reasoning_chunk', message_id: id, depth: scope.depth, chunk: chunk.delta });
              } else if (chunk.type === 'tool-call-start') {
                calls.set(chunk.id, { id: chunk.id, name: chunk.name, argumentsText: '', ...(chunk.extraContent ? { extraContent: chunk.extraContent } : {}) });
              } else if (chunk.type === 'tool-call-delta') {
                const call = calls.get(chunk.id);
                if (call) call.argumentsText += chunk.argumentsDelta;
              } else if (chunk.type === 'tool-call-done') {
                const call = calls.get(chunk.id);
                if (call) {
                  call.arguments = chunk.arguments;
                  call.done = true;
                  if (chunk.extraContent) call.extraContent = chunk.extraContent;
                }
              } else if (chunk.type === 'finish') {
                finish = chunk;
              } else if (chunk.type === 'error') {
                throw new ProviderError(chunk.error, 'unknown', undefined, undefined, { origin: `provider:${provider.name}` });
              }
            }
          }
          if (!finish) throw new ProviderError('The provider ended its answer without a finish.', 'unknown');

          this.usage.requests += 1;
          this.usage.promptTokens += finish.usage.promptTokens;
          this.usage.completionTokens += finish.usage.completionTokens;
          this.usage.totalTokens += finish.usage.totalTokens;
          if (typeof finish.usage.cost === 'number') this.usage.cost = (this.usage.cost ?? 0) + finish.usage.cost;
          this.emit({ type: 'usage', model: model.model, provider: provider.name, usage: finish.usage });

          // A provider ends each call it trusts with `tool-call-done`. One it only started was cut
          // off, by a token limit or a filter, or had arguments that are not JSON: it is not run.
          const toolCalls: HookToolCall[] = [...calls.values()].filter((call) => call.done).map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments ?? parseJson(call.argumentsText, {})) },
            ...(call.extraContent ? { extra_content: call.extraContent } : {}),
          }));
          // Side B speaks as `user`. Its tool calls stay out of side A's view.
          const speaksAsUser = scope.side === 'b' && scope.depth === 0 && toolCalls.length === 0;
          const message = await this.createMessage(scope, {
            id,
            role: speaksAsUser ? 'user' : 'assistant',
            content: content || null,
            tool_calls: toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
            reasoning_content: reasoning || null,
            reasoning_details: finish.reasoningDetails ? JSON.stringify(finish.reasoningDetails) : null,
            ...(scope.side === 'b' && toolCalls.length > 0 ? { silent: true } : {}),
            metadata: { model: model.model, provider: provider.name, finish_reason: finish.finishReason, usage: finish.usage },
          });
          return { message, calls: toolCalls };
        } catch (error) {
          if (this.controller.signal.aborted) throw error;
          lastError = error;
          // Once part of an answer is out, a second try would repeat it.
          const retry = error instanceof ProviderError && error.isRetryable && !started && attempt < 2;
          if (!retry) break;
          await sleep(Math.min((error.retryAfter ?? 0) * 1000 || 500 * 2 ** attempt, 20_000), this.controller.signal);
        }
      }
    }
    throw lastError;
  }

  // ------------------------------------------------------------------- tools

  /** Runs something a prompt or a tool can call, and returns its result. */
  async invoke(scope: Scope, callable: Callable, args: Record<string, unknown>, tool: Partial<ActiveTool> = {}): Promise<ToolResult> {
    try {
      if (callable.kind === 'tool') return await this.invokeTool(scope, callable.tool, callable.name, args, tool);
      if (callable.kind === 'prompt') return await this.invokePrompt(scope, callable.prompt, callable.packageId, args, tool);
      return await this.invokeAgent(scope, callable, args, tool);
    } catch (error) {
      if (this.controller.signal.aborted) throw error;
      const result: ToolResult = { status: 'error', error: errorMessage(error) };
      if (error instanceof Error && error.stack) result.stack = error.stack;
      if (error instanceof RuntimeError) result.error_code = error.code;
      return result;
    }
  }

  private async invokeTool(scope: Scope, tool: AnyTool, name: string, args: Record<string, unknown>, active: Partial<ActiveTool>): Promise<ToolResult> {
    const toolEnv = active.config?.env;
    const state = createState(this.runtime, this.thread, this, { ...scope, uses: tool.uses ?? [], toolEnv });

    const missing: string[] = [];
    for (const variable of tool.variables ?? []) {
      if (!variable.required) continue;
      await state.env(variable.name).catch(() => missing.push(variable.name));
    }
    if (missing.length > 0) {
      return {
        status: 'error',
        error: `The tool '${name}' needs these variables, and they are not set: ${missing.join(', ')}.`,
        error_code: 'env_required',
        error_data: { variables: missing },
      };
    }

    let parsed: unknown = {};
    if (tool.args) {
      const checked = (tool.args as z.ZodType).safeParse(args);
      if (!checked.success) {
        const problems = checked.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`);
        return { status: 'error', error: `The arguments do not match the tool's schema:\n${problems.join('\n')}`, error_code: 'invalid_arguments' };
      }
      parsed = checked.data;
    }
    const returned: unknown = await (tool.execute as (state: unknown, args: unknown) => Promise<unknown>)(state, parsed);
    if (isToolResult(returned)) return returned;
    if (typeof returned === 'string') return { status: 'success', result: returned };
    return { status: 'success', result: returned === undefined ? '' : JSON.stringify(returned) };
  }

  /** A prompt called as a tool: a loop of its own, one level down. */
  private async invokePrompt(scope: Scope, prompt: PromptDefinition, packageId: string, args: Record<string, unknown>, active: Partial<ActiveTool>): Promise<ToolResult> {
    if (scope.depth >= this.runtime.maxDepth) {
      return { status: 'error', error: `Prompts called each other more than ${this.runtime.maxDepth} levels deep.`, error_code: 'too_deep' };
    }
    const config = active.config ?? {};
    const nested: Scope = { packageId, prompt, side: scope.side, depth: scope.depth + 1, parentId: scope.parentId };
    const local: Message[] = [];
    const startedAt = nowMicros();
    const firstNew = this.newMessages.length;
    const attachedBefore = this.attachments.length;

    const key = config.initUserMessageProperty as string | undefined;
    const text = key
      ? String(args[key] ?? '')
      : typeof args.message === 'string' && Object.keys(args).length === 1
        ? args.message
        : JSON.stringify(args);
    const paths = config.initAttachmentsProperty ? [args[config.initAttachmentsProperty as string]].flat() : [];
    const attachments = paths.flatMap((path) => {
      const record = typeof path === 'string' ? this.files.stat(path) : null;
      return record ? [{ id: newId(), type: 'file' as const, path: record.path, name: record.name, mimeType: record.mimeType, size: record.size }] : [];
    });
    local.push(await this.createMessage(nested, { role: 'user', content: text, attachments, metadata: { side: scope.side === 'a' ? 'b' : 'a' } }));

    this.promptPath.push(prompt.name);
    let outcome: LoopOutcome;
    try {
      outcome = await this.promptLoop(nested, prompt, null, startedAt, local);
    } finally {
      this.promptPath.pop();
    }

    const parts: string[] = [];
    if (config.includeTextResponse !== false && outcome.text) parts.push(outcome.text);
    const made = this.newMessages.slice(firstNew).filter((message) => message.role === 'tool');
    if (config.includeToolCalls !== false) {
      for (const message of made.filter((message) => message.tool_status !== 'error')) {
        parts.push(`[${message.name}] ${(message.content ?? '').slice(0, 4000)}`);
      }
    }
    if (config.includeErrors !== false) {
      for (const message of made.filter((message) => message.tool_status === 'error')) {
        parts.push(`[${message.name} failed] ${(message.content ?? '').slice(0, 4000)}`);
      }
    }
    return { status: 'success', result: parts.join('\n\n'), attachments: this.attachments.splice(attachedBefore) };
  }

  /** An agent called as a tool: a thread of its own, run until it answers. */
  private async invokeAgent(scope: Scope, callable: Extract<Callable, { kind: 'agent' }>, args: Record<string, unknown>, active: Partial<ActiveTool>): Promise<ToolResult> {
    const key = active.config?.initUserMessageProperty as string | undefined;
    const text = key
      ? String(args[key] ?? '')
      : typeof args.message === 'string' && Object.keys(args).length === 1
        ? args.message
        : JSON.stringify(args);
    const child = await this.runtime.createThread(`${callable.packageId}/${callable.name}`, {
      parentId: this.thread.id,
      userId: this.thread.userId,
      arguments: args,
      env: Object.fromEntries(Object.entries(this.thread.env).map(([name, entry]) => [name, entry.value])),
    });
    const run = child.send(text);
    const abort = () => run.abort('The calling thread stopped.');
    this.controller.signal.addEventListener('abort', abort, { once: true });
    try {
      for await (const event of run) this.emit({ type: 'child', threadId: child.id, agent: callable.name, event });
      const result = await run.done;
      const attachments: ToolAttachment[] = [];
      for (const ref of result.attachments) {
        const bytes = await child.readFile(ref.path);
        if (bytes) attachments.push({ name: ref.name, mimeType: ref.mimeType, data: toBase64(bytes) });
      }
      if (result.session?.outcome === 'failed') {
        return { status: 'error', error: result.session.message ?? result.text ?? 'The agent failed.', attachments };
      }
      return { status: 'success', result: result.session?.message ?? result.text ?? '', attachments };
    } finally {
      this.controller.signal.removeEventListener('abort', abort);
    }
  }

  /** Runs one tool call a model made: hooks, the tool, and the stored result. */
  private async runCall(scope: Scope, tools: ActiveTool[], call: HookToolCall, local: Message[] | null): Promise<{ tool: ActiveTool | undefined; args: Record<string, unknown>; result: ToolResult }> {
    const tool = tools.find((candidate) => candidate.exposed === call.function.name);
    const parsedArgs = parseJson<unknown>(call.function.arguments, {});
    const args = isRecord(parsedArgs) ? parsedArgs : {};
    const progressKey = tool?.callable?.kind === 'tool' ? tool.callable.tool.progressArgument : undefined;
    const progress = progressKey && typeof args[progressKey] === 'string' ? (args[progressKey] as string) : undefined;

    this.emit({ type: 'tool_call_started', toolCall: call, depth: scope.depth, ...(progress !== undefined ? { progress } : {}) });
    await this.hook(scope, 'tool_call_started', undefined, call, progress);

    let result: ToolResult;
    if (!tool) result = { status: 'error', error: `There is no tool named '${call.function.name}'.`, error_code: 'unknown_tool' };
    else if (!tool.callable) result = { status: 'error', error: `'${tool.exposed}' is run by the model's provider, and was called here.` };
    else result = await this.invoke(scope, tool.callable, args, tool);

    result = await this.hook(scope, result.status === 'success' ? 'after_tool_call_success' : 'after_tool_call_failure', result, call);
    result = await this.hook(scope, 'before_store_tool_result', result, call);

    const refs = this.storeAttachments(result.attachments);
    this.attachments.push(...refs);
    const metadata: Record<string, unknown> = {};
    if (result.error_code) metadata.error_code = result.error_code;
    if (result.error_data) metadata.error_data = result.error_data;
    const message = await this.createMessage(scope, {
      role: 'tool',
      content: result.status === 'success' ? (result.result ?? '') : (result.error ?? 'The tool failed.'),
      name: call.function.name,
      tool_call_id: call.id,
      tool_status: result.status,
      attachments: refs,
      metadata,
      ...(scope.side === 'b' ? { silent: true } : {}),
    });
    local?.push(message);

    await this.hook(scope, 'tool_call_done', undefined, call, result);
    this.emit({ type: 'tool_call_done', toolCall: call, result, attachments: refs, depth: scope.depth });
    return { tool, args, result };
  }

  // -------------------------------------------------------------------- loop

  /**
   * A prompt's turn. `side` holds the stop rules of an agent's side, and is
   * null for a prompt called as a tool. `local` is the history of a prompt
   * called as a tool, which sees only its own messages.
   */
  private async promptLoop(scope: Scope, prompt: PromptDefinition, side: PromptSide | null, turnStartAt: number, local: Message[] | null): Promise<LoopOutcome> {
    const model = await this.runtime.registry.get('models', scope.packageId, prompt.model);
    const tools = await this.toolsFor(scope, prompt, side, model);
    const maxSteps = side?.maxSteps ?? this.runtime.maxSteps;
    let text: string | null = null;

    for (let step = 0; step < maxSteps; step += 1) {
      this.controller.signal.throwIfAborted();
      if (this.stopped) break;

      const { message, calls } = await this.modelStep(scope, prompt, tools, local ?? this.topLevel, turnStartAt);
      local?.push(message);
      this.stepCount += 1;
      this.sideSteps[scope.side] += 1;
      if (message.content) text = message.content;

      if (calls.length === 0) {
        if (side?.stopOnResponse === false) continue;
        return { text };
      }

      let stopResult: { value: unknown } | null = null;
      const run = async (call: HookToolCall) => {
        const { tool, args, result } = await this.runCall(scope, tools, call, local);
        const name = tool?.callable?.name ?? tool?.exposed;
        const said = (binding: { messageProperty?: string } | undefined) =>
          binding?.messageProperty && typeof args[binding.messageProperty] === 'string'
            ? (args[binding.messageProperty] as string)
            : (result.result ?? result.error ?? null);
        if (!side || !name) return;
        if (name === side.stopTool) {
          const parsed = parseJson<unknown>(result.result, null);
          const key = side.stopToolResponseProperty;
          stopResult = { value: key && isRecord(parsed) ? parsed[key] : (result.result ?? null) };
        }
        if (name === side.sessionStop?.name) this.endSession('stopped', said(side.sessionStop));
        if (name === side.sessionFail?.name) this.endSession('failed', said(side.sessionFail));
        if (name === side.sessionStatus?.name) this.emit({ type: 'custom', event: 'session_status', data: { status: said(side.sessionStatus) } });
      };

      for (const call of calls) {
        this.controller.signal.throwIfAborted();
        await run(call);
      }
      // Tools that tools asked for with queueTool(), in the order they asked.
      while (this.queued.length > 0) {
        const next = this.queued.shift()!;
        const call: HookToolCall = { id: `queued_${newId()}`, type: 'function', function: { name: exposedName(next.name), arguments: JSON.stringify(next.args) } };
        const asked = await this.createMessage(scope, { role: 'assistant', content: null, tool_calls: JSON.stringify([call]), silent: true, metadata: { queued: true } });
        local?.push(asked);
        await run(call);
      }
      await this.runtime.store.put(this.thread);

      if (stopResult) return { text, stopResult: (stopResult as { value: unknown }).value };
      if (this.session || this.stopped) return { text };
    }
    return { text };
  }

  /** Runs the thread from the side whose turn it is, until a person is next. */
  async run(firstSide: Side): Promise<RunResult> {
    const registry = this.runtime.registry;
    const packageId = this.thread.packageId;
    const maxTurns = this.agent.maxSessionTurns ?? this.runtime.maxSessionTurns;
    let side = firstSide;

    for (let turn = 0; turn < maxTurns; turn += 1) {
      const config = side === 'a' ? this.agent.sideA : this.agent.sideB;
      if ('human' in config && config.human) break;
      if (config.subagents?.length) {
        throw new UnsupportedFeatureError('subagent relationships (`subagents` on a side)', `The agent '${this.agent.name}' declares them.`);
      }
      this.currentSide = side;
      const other = this.topLevel.findLast((message) => authorOf(message) !== side && message.role !== 'tool' && toolCallsOf(message).length === 0);
      const scope: Scope = { packageId, prompt: null, side, depth: 0, parentId: null };

      if ('handler' in config && config.handler) {
        const handler = await registry.get('handlers', packageId, (config as HandlerSide).handler);
        await handler.execute(createState(this.runtime, this.thread, this, scope), other as Message);
      } else {
        const promptSide = config as PromptSide;
        const prompt = await registry.get('prompts', packageId, promptSide.prompt);
        this.promptPath = [prompt.name];
        const outcome = await this.promptLoop({ ...scope, prompt }, prompt, promptSide, other?.created_at ?? nowMicros(), null);
        if ('stopResult' in outcome) this.stopResult = outcome.stopResult;
      }
      if (this.session || this.stopped) break;
      side = this.forced ?? (side === 'a' ? 'b' : 'a');
      this.forced = null;
    }

    const human: Side | null = 'human' in this.agent.sideB && this.agent.sideB.human ? 'b' : 'human' in this.agent.sideA && this.agent.sideA.human ? 'a' : null;
    const said = this.newMessages.findLast(
      (message) => (message.depth ?? 0) === 0 && message.role !== 'tool' && Boolean(message.content) && authorOf(message) !== human,
    );
    const result: RunResult = {
      messages: [...this.newMessages],
      text: said?.content ?? null,
      attachments: [...this.attachments],
      session: this.session,
      usage: { ...this.usage },
    };
    if (this.stopResult !== undefined) result.stopResult = this.stopResult;
    return result;
  }
}
