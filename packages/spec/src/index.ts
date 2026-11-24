// The Open Agent format: what an agent package contains, and what a runtime
// gives its code.
//
// A package is an ordinary JavaScript module. It exports one registry for
// each kind of definition (agents, prompts, tools, models, handlers, hooks)
// and a `__meta` that names it. Each registry entry is a function that
// returns a promise, so a runtime can list a package and load only what a
// conversation uses.
//
// This file is the whole format. It describes what Open Agent Runtime
// implements, and nothing it does not.

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** A file kept in a thread, as a message or a tool result refers to it. */
export interface AttachmentRef {
  id: string;
  type: 'file';
  /** Where the file is in the thread's file system, such as `/attachments/chart.svg`. */
  path: string;
  name: string;
  mimeType: string;
  /** In bytes. */
  size: number;
  /** For a picture, in pixels. */
  width?: number;
  height?: number;
}

/** A file a tool hands back with its result. The runtime stores it and keeps a reference. */
export interface ToolAttachment {
  name: string;
  mimeType: string;
  /** The bytes, in base64. */
  data: string;
  width?: number;
  height?: number;
}

/** One tool call a model made, as it is stored and as hooks see it. */
export interface HookToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    /** The arguments, as JSON text. */
    arguments: string;
  };
  /** Anything a provider needs to see again when the call is sent back to it. */
  extra_content?: Record<string, unknown>;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** A message as a thread stores it. */
export interface Message {
  id: string;
  role: MessageRole;
  content: string | null;
  /** Microseconds since the epoch. No two messages of a thread share a value, so it orders them. */
  created_at: number;
  /** 0 for the thread's own messages; one more for each prompt called as a tool below it. */
  depth?: number;
  /** The tool call a sub-prompt's message belongs to. */
  parent_id?: string | null;
  status?: 'pending' | 'completed' | 'failed';
  /** The prompt that was in use when the message was written. */
  prompt?: string | null;
  /** A tool result: the name of the tool. */
  name?: string | null;
  /** The tool calls in an assistant message: a JSON array of {@link HookToolCall}. */
  tool_calls?: string | null;
  /** A tool result: the call it answers. */
  tool_call_id?: string | null;
  tool_status?: 'success' | 'error' | null;
  /** What the model thought before it answered, when the model says. */
  reasoning_content?: string | null;
  /** A provider's own record of its reasoning, as JSON, sent back to it unchanged. */
  reasoning_details?: string | null;
  attachments?: AttachmentRef[];
  /** Kept in the thread and not shown to a person. */
  silent?: boolean;
  /** `side` is always set: the side, 'a' or 'b', that wrote the message. */
  metadata?: Record<string, unknown>;
}

/** Part of a message sent to a model: text, or a picture. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mediaType: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'file'; data: string; mediaType: string; filename?: string };

/** A message as the `prefilter_llm_history` hook sees it, just before it goes to a provider. */
export interface LLMMessage {
  role: MessageRole;
  content: string | ContentPart[] | null;
  tool_calls?: HookToolCall[];
  tool_call_id?: string;
  name?: string;
  tool_status?: 'success' | 'error';
  reasoning_content?: string;
  reasoning_details?: unknown;
}

export interface GetMessagesOptions {
  limit?: number;
  offset?: number;
  /** 'asc' is oldest first, and the default. */
  order?: 'asc' | 'desc';
  includeSilent?: boolean;
  /** How far below the thread's own messages to look. 0, the default, is the thread's own only. */
  maxDepth?: number;
}

export interface MessagesResult {
  messages: Message[];
  total: number;
  hasMore: boolean;
}

export interface InjectMessageInput {
  role: MessageRole;
  content: string;
  silent?: boolean;
  metadata?: Record<string, unknown>;
}

/** A message added in the middle of a run. `user` speaks for side B, `assistant` for side A. */
export interface QueueMessageInput {
  role: 'user' | 'assistant';
  content: string;
  attachments?: Array<ToolAttachment | AttachmentRef>;
  silent?: boolean;
  metadata?: Record<string, unknown>;
}

export interface MessageUpdates {
  content?: string | null;
  /** Merged into the message's metadata. */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** A file or a folder in a thread's file system. */
export interface FileRecord {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  isDirectory: boolean;
  /** Where the bytes are kept. */
  storage: string;
  metadata?: Record<string, unknown>;
  width?: number;
  height?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WriteFileOptions {
  metadata?: Record<string, unknown>;
  width?: number;
  height?: number;
}

export interface FileChunk {
  data: Uint8Array;
  index: number;
  totalChunks: number;
  isLast: boolean;
}

export interface ReaddirResult {
  entries: FileRecord[];
}

export interface FileStats {
  fileCount: number;
  directoryCount: number;
  totalSize: number;
}

export interface GrepResult {
  path: string;
  matches: Array<{ line: number; content: string }>;
}

export interface FindResult {
  paths: string[];
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

/** What a thread is doing. */
export interface ThreadStatus {
  state: 'idle' | 'running' | 'failed' | 'aborted';
  /** Microseconds since the epoch. */
  since: number;
  reason?: string;
}

/** Whether a variable's value may be shown. */
export type EnvValueType = 'secret' | 'text';

export interface SetEnvOptions {
  type?: EnvValueType;
}

export interface StopSessionOptions {
  /** What the session came to. It becomes the run's session message. */
  result?: string;
  /** Used as the result when `result` is not given. */
  notifyParent?: string;
  /** A last status line, sent as a `session_status` event. */
  status?: string;
}

/** The run in progress, as tools and hooks can see and steer it. */
export interface ExecutionState {
  readonly flowId: string;
  readonly currentSide: 'a' | 'b';
  readonly stepCount: number;
  readonly sideAStepCount: number;
  readonly sideBStepCount: number;
  readonly stopped: boolean;
  readonly stoppedBy: 'a' | 'b' | undefined;
  /** The thread's own messages, oldest first. */
  readonly messageHistory: Message[];
  /** Makes the given side take the next turn. */
  forceTurn(side: 'a' | 'b'): void;
  /** Ends the run after the step in progress. */
  stop(): void;
  readonly abortSignal: AbortSignal;
  /** The prompts in use, outermost first. */
  readonly promptPath: string[];
}

/**
 * What a tool, a hook or a handler is given: one thread, and what may be
 * done with it. A member marked "not in this version" throws when called.
 */
export interface ThreadState {
  readonly threadId: string;
  /** The agent's name, without its package. */
  readonly agentId: string;
  readonly userId: string | null;
  readonly createdAt: number;
  readonly terminated: number | null;
  /** What the thread was started with. `{{name}}` in a prompt reads from here. */
  readonly arguments: Record<string, unknown>;

  // Messages
  getMessages(options?: GetMessagesOptions): Promise<MessagesResult>;
  getMessage(messageId: string): Promise<Message | null>;
  /** Adds a message without starting a turn. */
  injectMessage(input: InjectMessageInput): Promise<Message>;
  updateMessage(messageId: string, updates: MessageUpdates): Promise<Message>;
  deleteMessage(messageId: string): Promise<boolean>;
  /** Adds a message to the run in progress, as one of the two sides. */
  queueMessage(input: QueueMessageInput): Promise<void>;

  // Definitions, from the package the running code belongs to
  loadModel(name: string): Promise<ModelDefinition>;
  loadPrompt(name: string): Promise<PromptDefinition>;
  loadAgent(name: string): Promise<AgentDefinition>;
  getPromptNames(): string[];
  getAgentNames(): string[];
  getModelNames(): string[];

  // Other threads
  /** A thread this one started by calling an agent as a tool. */
  getChildThread(threadId: string): Promise<ThreadState | null>;
  getParentThread(): Promise<ThreadState | null>;

  // Variables
  /**
   * A variable's value. Looked for in the thread, the agent, the prompt's
   * setting for the running tool, the prompt, the user, then the runtime.
   * Throws when it is in none of them.
   */
  env(name: string): Promise<string>;
  /** A variable of the runtime itself, or undefined. */
  instanceEnv(name: string): Promise<string | undefined>;
  envType(name: string): Promise<EnvValueType>;
  setEnv(name: string, value: string, options?: SetEnvOptions): Promise<void>;

  // The session
  notifyParent(content: string): Promise<void>;
  setStatus(status: string): Promise<void>;
  stopSession(options?: StopSessionOptions): Promise<void>;
  /** Runs a tool after the step's own calls. The name must be in the tool's `uses`. */
  queueTool(name: string, args: Record<string, unknown>): void;
  /** Runs a tool now and returns its result. The name must be in the tool's `uses`. */
  invokeTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  terminate(): Promise<void>;
  /** Sends an event to whoever is reading the run. */
  emit(event: string, data?: unknown): void;
  /** Shared by the tools and hooks of one run, and gone when it ends. */
  context: Record<string, unknown>;

  // Values, kept with the thread or with its user
  getValue<T = unknown>(key: string): Promise<T | null>;
  /** `null` or `undefined` deletes the value. */
  setValue(key: string, value: unknown): Promise<void>;
  getUserValue<T = unknown>(key: string): Promise<T | null>;
  setUserValue(key: string, value: unknown): Promise<void>;
  listUserValues(options?: { prefix?: string; limit?: number }): Promise<Array<{ key: string; value: unknown }>>;

  // Files
  writeFile(path: string, data: ArrayBuffer | string, mimeType: string, options?: WriteFileOptions): Promise<FileRecord>;
  readFile(path: string): Promise<ArrayBuffer | null>;
  readFileStream(path: string, options?: { signal?: AbortSignal }): Promise<AsyncIterable<FileChunk> | null>;
  statFile(path: string): Promise<FileRecord | null>;
  readdirFile(path: string): Promise<ReaddirResult>;
  unlinkFile(path: string): Promise<void>;
  mkdirFile(path: string): Promise<FileRecord>;
  rmdirFile(path: string): Promise<void>;
  moveFile(source: string, destination: string): Promise<FileRecord>;
  renameFile(path: string, newName: string): Promise<FileRecord>;
  getFileStats(): Promise<FileStats>;
  /** Lines of the thread's text files that match a regular expression. */
  grepFiles(pattern: string): Promise<GrepResult[]>;
  /** Paths that match a glob with `*`, `**` and `?`. */
  findFiles(pattern: string): Promise<FindResult>;

  // The run
  status(): Promise<ThreadStatus>;
  /** The run in progress, or null when the thread is idle. */
  readonly execution: ExecutionState | null;

  // Not in this version. Each throws an error that names it.
  scheduleEffect(...args: unknown[]): never;
  runAgent(...args: unknown[]): never;
  decide(...args: unknown[]): never;
  runCode(...args: unknown[]): never;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** What a tool returns. */
export interface ToolResult {
  status: 'success' | 'error';
  /** What the model is told when the tool worked. */
  result?: string;
  /** What the model is told when it did not. */
  error?: string;
  /** A short name for the kind of failure, such as `invalid_arguments`. */
  error_code?: string;
  error_data?: Record<string, unknown>;
  stack?: string;
  /** Files to keep in the thread. */
  attachments?: Array<ToolAttachment | AttachmentRef>;
}

/** A value a tool reads with `state.env()`, and whether it must be set for the tool to run. */
export interface VariableDefinition {
  name: string;
  type: EnvValueType;
  required: boolean;
  description: string;
}

/**
 * The least a schema needs for the runtime to use it. A Zod schema fits; the
 * runtime turns it into JSON Schema for the model and checks arguments with it.
 */
export interface ArgsSchema<Output = unknown> {
  safeParse(value: unknown): { success: true; data: Output } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
}

/** The arguments a schema lets through. */
export type ArgsOf<Schema> = Schema extends ArgsSchema<infer Output> ? Output : Record<string, never>;

export interface ToolDefinition<Schema extends ArgsSchema | null = ArgsSchema | null> {
  /** What the tool does, as the model reads it. */
  description: string;
  /** The arguments, or null for a tool that takes none. */
  args: Schema;
  execute: (state: ThreadState, args: ArgsOf<Schema>) => Promise<ToolResult | string | unknown> | ToolResult | string | unknown;
  variables: VariableDefinition[];
  /** 'provider' means the model's provider runs the tool, and `execute` is not called. */
  executionMode?: 'local' | 'provider';
  executionProvider?: string;
  /**
   * What the tool may call with `queueTool()` and `invokeTool()`. A tool with
   * no list may call nothing.
   */
  uses?: readonly string[];
  /** The argument that says, in a few words, what a call is doing. Sent with `tool_call_started`. */
  progressArgument?: string;
}

export function defineTool<Schema extends ArgsSchema | null = null>(options: {
  description: string;
  args?: Schema;
  execute: ToolDefinition<Schema>['execute'];
  variables?: VariableDefinition[];
  executionMode?: 'local' | 'provider';
  executionProvider?: string;
  uses?: readonly string[];
  progressArgument?: string;
}): ToolDefinition<Schema> {
  if (!options.description) throw new Error('A tool needs a description: it is what the model reads.');
  if (typeof options.execute !== 'function') throw new Error('A tool needs an execute function.');
  const { args, variables, ...rest } = options;
  return {
    ...rest,
    args: (args ?? null) as Schema,
    variables: (variables ?? []).map((variable) => ({
      name: variable.name,
      type: variable.type === 'secret' ? 'secret' : 'text',
      required: Boolean(variable.required),
      description: variable.description ?? '',
    })),
  };
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/** How a prompt uses a tool it lists, when it needs more than the name. */
export interface PromptToolConfig {
  name: string;
  /** Values the tool can read with `state.env()` while this prompt runs it. */
  env?: Record<string, string>;
}

/** How a prompt or an agent behaves when it is called as a tool. */
export interface SubpromptConfig {
  name: string;
  /** The argument that becomes the first message. Default: `message`, or all the arguments as JSON. */
  initUserMessageProperty?: string;
  /** The argument that holds paths of thread files to attach to the first message. */
  initAttachmentsProperty?: string;
  /** Put the answer in the result. Default: true. */
  includeTextResponse?: boolean;
  /** Put the results of the tools it called in the result. Default: true. */
  includeToolCalls?: boolean;
  /** Put the failures of the tools it called in the result. Default: true. */
  includeErrors?: boolean;
}

/** A piece of a prompt that is built from parts. */
export type PromptPart =
  | { type: 'text'; content: string }
  /** The text of another prompt of the package. */
  | { type: 'include'; prompt: string }
  /** The value of a variable. */
  | { type: 'env'; property: string };

export interface ReasoningConfig {
  /** How hard the model should think, 0 to 100. */
  level?: number;
  /** A limit on thinking, in tokens, for models that take one. */
  maxTokens?: number;
  /** Send earlier reasoning back to the model. Default: true. */
  include?: boolean;
  [option: string]: unknown;
}

export interface PromptDefinition {
  name: string;
  /** What the prompt does, as a model reads it when the prompt is called as a tool. */
  toolDescription: string;
  /** The name of a model in the package. */
  model: string;
  /** The instructions. `{{name}}` is replaced with the thread's argument of that name. */
  prompt: string | PromptPart[];
  /** What the model may call: tools, prompts and agents of the package, by name. */
  tools?: Array<string | PromptToolConfig | SubpromptConfig>;
  /** The ids of the hooks that run while this prompt is in use. Default: the agent's. */
  hooks?: string[];
  /** The arguments when the prompt is called as a tool. Default: one `message`. */
  requiredSchema?: ArgsSchema;
  /** Show the model earlier turns. Default: false, the turn in progress only. */
  includeChat?: boolean;
  /** Show the model tool calls and results from earlier turns. Default: false. */
  includePastTools?: boolean;
  /** Keep the newest messages only: at least this many, fewer than twice this many. */
  historyLimit?: number;
  /** Send pictures as pictures only when they are in this many newest messages. Default: 10. */
  recentImageThreshold?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  parallelToolCalls?: boolean;
  reasoning?: ReasoningConfig;
  /** Passed to the provider as they are. */
  providerOptions?: Record<string, unknown>;
  /** Values the prompt's tools can read with `state.env()`. */
  env?: Record<string, string>;
}

export function definePrompt<P extends PromptDefinition>(options: P): P {
  if (!options.name) throw new Error('A prompt needs a name.');
  if (options.name.includes('/')) throw new Error(`The prompt name '${options.name}' has a '/', which is kept for naming a package.`);
  if (!options.toolDescription) throw new Error(`The prompt '${options.name}' needs a toolDescription.`);
  if (!options.model) throw new Error(`The prompt '${options.name}' needs a model.`);
  if (!options.prompt) throw new Error(`The prompt '${options.name}' needs its text.`);
  if (options.toolChoice && !['auto', 'none', 'required'].includes(options.toolChoice)) {
    throw new Error(`The prompt '${options.name}' has the toolChoice '${options.toolChoice}'. It is one of: auto, none, required.`);
  }
  return options;
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** A tool that ends or reports on a session when the side's model calls it. */
export interface SessionToolBinding {
  /** The tool's name. */
  name: string;
  /** The argument that holds what to say. Default: the tool's result. */
  messageProperty?: string;
}

/** A side that a model drives. */
export interface PromptSide {
  label?: string;
  /** The name of a prompt in the package. */
  prompt: string;
  /** The most requests to a model in one turn. */
  maxSteps?: number;
  /** End the turn when the model answers without calling a tool. Default: true. */
  stopOnResponse?: boolean;
  /** A tool that ends the turn when it is called. */
  stopTool?: string;
  /** The property of the stop tool's JSON result that becomes the run's `stopResult`. */
  stopToolResponseProperty?: string;
  /** A tool that ends the session as finished. */
  sessionStop?: SessionToolBinding;
  /** A tool that ends the session as failed. */
  sessionFail?: SessionToolBinding;
  /** A tool that reports the session's status and goes on. */
  sessionStatus?: SessionToolBinding;
  /** Not in this version: an agent that declares it does not run. */
  subagents?: unknown[];
}

/** A side that a person is on. A run stops when it is this side's turn. */
export interface HumanSide {
  label?: string;
  human: true;
  subagents?: unknown[];
}

/** A side that code drives. */
export interface HandlerSide {
  label?: string;
  /** The name of a handler in the package. */
  handler: string;
  subagents?: unknown[];
}

export type AgentSide = PromptSide | HumanSide | HandlerSide;

/** Two sides that take turns. Side A speaks as `assistant`, side B as `user`. */
export interface AgentDefinition {
  name: string;
  title?: string;
  description?: string;
  sideA: AgentSide;
  sideB: AgentSide;
  /** The most turns in one run. */
  maxSessionTurns?: number;
  /** The ids of the hooks that run for this agent. */
  hooks?: string[];
  /** Let agents of other packages call this one as a tool. It must also be an entry agent. */
  exposeAsTool?: boolean;
  /** What the agent does, as a model reads it when the agent is called as a tool. */
  toolDescription?: string;
  /** Values the agent's tools can read with `state.env()`. */
  env?: Record<string, string>;
}

export function defineAgent<A extends AgentDefinition>(options: A): A {
  if (!options.name) throw new Error('An agent needs a name.');
  if (options.name.includes('/')) throw new Error(`The agent name '${options.name}' has a '/', which is kept for naming a package.`);
  for (const key of ['sideA', 'sideB'] as const) {
    const side = options[key] as Partial<PromptSide & HumanSide & HandlerSide> | undefined;
    if (!side) throw new Error(`The agent '${options.name}' needs ${key}.`);
    const ways = [side.prompt, side.human, side.handler].filter(Boolean).length;
    if (ways !== 1) throw new Error(`${key} of the agent '${options.name}' needs exactly one of: prompt, human, handler.`);
  }
  return options;
}

/** Code that takes a side's turn. It is given the other side's last message. */
export interface HandlerDefinition {
  execute: (state: ThreadState, message: Message) => Promise<void> | void;
}

export function defineHandler(options: HandlerDefinition): HandlerDefinition {
  if (typeof options.execute !== 'function') throw new Error('A handler needs an execute function.');
  return options;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** Where a hook was called from. Always a hook's last argument. */
export interface HookExecutionContext {
  source: { kind: 'prompt'; promptName: string } | { kind: 'agent'; agentName: string };
}

/**
 * The moments code can step in, and what it is given after `state`. A hook
 * that returns a value replaces the one it was given, where one is listed.
 */
export interface HookSignatures {
  /** A thread was made, and nothing has been said in it yet. An agent's hooks only. */
  after_thread_created: (state: ThreadState, context: HookExecutionContext) => void | Promise<void>;
  /** The system prompt, before a request. Return another to replace it. */
  after_system_message: (state: ThreadState, system: string, context: HookExecutionContext) => string | void | Promise<string | void>;
  /** The stored messages a prompt may see. Return a list to replace it. */
  filter_messages: (state: ThreadState, messages: Message[], context: HookExecutionContext) => Message[] | void | Promise<Message[] | void>;
  /** The messages as they go to the provider. Return a list to replace it. */
  prefilter_llm_history: (state: ThreadState, messages: LLMMessage[], context: HookExecutionContext) => LLMMessage[] | void | Promise<LLMMessage[] | void>;
  /** A message, before it is stored. Return another to replace it. */
  before_create_message: (state: ThreadState, message: Message, context: HookExecutionContext) => Message | void | Promise<Message | void>;
  after_create_message: (state: ThreadState, message: Message, context: HookExecutionContext) => void | Promise<void>;
  tool_call_started: (state: ThreadState, call: HookToolCall, progress: string | undefined, context: HookExecutionContext) => void | Promise<void>;
  /** A tool's result. Return another to replace it. */
  after_tool_call_success: (state: ThreadState, call: HookToolCall, result: ToolResult, context: HookExecutionContext) => ToolResult | void | Promise<ToolResult | void>;
  after_tool_call_failure: (state: ThreadState, call: HookToolCall, result: ToolResult, context: HookExecutionContext) => ToolResult | void | Promise<ToolResult | void>;
  /** A tool's result, last of all, before it is stored. Return another to replace it. */
  before_store_tool_result: (state: ThreadState, call: HookToolCall, result: ToolResult, context: HookExecutionContext) => ToolResult | void | Promise<ToolResult | void>;
  tool_call_done: (state: ThreadState, call: HookToolCall, result: ToolResult, context: HookExecutionContext) => void | Promise<void>;
}

export type HookName = keyof HookSignatures;

export interface HookDefinitionResult<Name extends HookName = HookName> {
  hook: Name;
  /** How prompts and agents refer to the hook. */
  id: string;
  execute: HookSignatures[Name];
}

export function defineHook<Name extends HookName>(options: HookDefinitionResult<Name>): HookDefinitionResult<Name> {
  if (!options.hook) throw new Error('A hook needs the name of the moment it runs at.');
  if (!options.id) throw new Error(`The ${options.hook} hook needs an id.`);
  if (typeof options.execute !== 'function') throw new Error(`The hook '${options.id}' needs an execute function.`);
  return options;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/** The `fetch` a provider is told to use, when the runtime gives one. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** In US dollars, when the provider knows. */
  cost?: number | null;
  [detail: string]: unknown;
}

export type ProviderFinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'unknown';

/** A provider's own record of a model's reasoning, sent back to it with the next request. */
export interface ProviderReasoningDetail {
  type: string;
  format?: string;
  data?: string;
  text?: string;
  [detail: string]: unknown;
}

/** A tool call, as providers give and take it. */
export interface ProviderToolCallPart {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  extraContent?: Record<string, unknown>;
}

export interface ProviderAssistantMessage {
  role: 'assistant';
  content: string | null;
  reasoning?: string;
  reasoningDetails?: ProviderReasoningDetail[];
  toolCalls?: ProviderToolCallPart[];
}

export type ProviderMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | ProviderAssistantMessage
  | { role: 'tool'; toolCallId: string; toolName: string; content: string | ContentPart[] | { type: 'text'; text: string } | { type: 'error'; error: string } };

/** A tool, as a model is told about it. */
export interface ProviderTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    /** JSON Schema. */
    parameters?: Record<string, unknown>;
  };
  executionMode?: 'local' | 'provider';
  executionProvider?: string;
}

/** One request to a model. */
export interface ProviderRequest {
  /** The model's id at the provider. */
  model: string;
  messages: ProviderMessage[];
  tools?: ProviderTool[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  parallelToolCalls?: boolean;
  reasoning?: { level?: number; maxTokens?: number; levels?: Record<number, string | null>; [option: string]: unknown };
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  responseFormat?: { type: 'text' } | { type: 'json'; schema?: Record<string, unknown>; name?: string };
  providerOptions?: Record<string, unknown>;
  signal?: AbortSignal;
  /** Who the request is for. The runtime sends the thread's id. */
  user?: string;
}

/** A whole answer, from a provider that does not stream. */
export interface ProviderResponse {
  content: string | null;
  reasoning?: string;
  reasoningDetails?: ProviderReasoningDetail[];
  toolCalls?: ProviderToolCallPart[];
  finishReason: ProviderFinishReason;
  usage: ProviderUsage;
  /** Anything else the provider wants kept with the answer. */
  metadata?: Record<string, unknown>;
}

/** A piece of an answer, as it arrives. A stream ends with one `finish`. */
export type ProviderStreamChunk =
  | { type: 'content-delta'; delta: string }
  | { type: 'content-done' }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'reasoning-done' }
  | { type: 'tool-call-start'; id: string; name: string; extraContent?: Record<string, unknown> }
  | { type: 'tool-call-delta'; id: string; argumentsDelta: string }
  | { type: 'tool-call-done'; id: string; arguments: Record<string, unknown>; extraContent?: Record<string, unknown> }
  | { type: 'finish'; finishReason: ProviderFinishReason; usage: ProviderUsage; reasoningDetails?: ProviderReasoningDetail[] }
  /** A tool the provider ran itself has finished. */
  | { type: 'provider-tool-done'; tool: { id: string; name: string; provider: string; status: 'completed' | 'failed' } }
  | { type: 'error'; error: string };

export interface ProviderModelInfo {
  id: string;
  name: string;
  [detail: string]: unknown;
}

/** A connection to one company's models. */
export interface ProviderInstance {
  /** The provider's name, such as `anthropic`. An API key is looked for under it. */
  name: string;
  /** The version of this format the provider was written for. */
  specificationVersion: '1';
  supportsModel?(model: string): boolean;
  generate(request: ProviderRequest): Promise<ProviderResponse>;
  stream(request: ProviderRequest): Promise<AsyncIterable<ProviderStreamChunk>>;
  getModels?(filter?: string): Promise<ProviderModelInfo[]>;
  /** The tools the provider runs itself, such as a web search, by name. */
  getTools?(model?: string): Promise<Record<string, ToolDefinition>> | Record<string, ToolDefinition>;
}

/** What a factory is given to make a provider. */
export interface ProviderFactoryConfig {
  apiKey: string;
  baseUrl?: string;
  /** In milliseconds. */
  timeout?: number;
  fetch?: FetchLike;
  defaultHeaders?: Record<string, string>;
  [setting: string]: unknown;
}

/** A setting a factory takes, and the environment variable it usually comes from. */
export interface ProviderConfigSlot {
  type: 'secret' | 'text' | 'url';
  required?: boolean;
  defaultEnv?: string;
  default?: string;
  description?: string;
}

/** Where one setting of a provider built on another comes from. */
export type ProviderConfigSource =
  | { type: 'const'; value: unknown }
  | { type: 'env'; name: string; default?: string; required?: boolean }
  | { [nested: string]: ProviderConfigSource };

/** A provider that is another provider with its settings filled in. */
export interface ProviderDefinition {
  name: string;
  baseProvider: ProviderFactory;
  config?: Record<string, ProviderConfigSource | undefined>;
  /** Makes the transport for one request, when each needs its own. */
  createFetch?(context: { providerName: string; config: ProviderFactoryConfig; state: ThreadState }): FetchLike;
}

/** Makes a provider. A model definition holds one of these. */
export interface ProviderFactory {
  (config: ProviderFactoryConfig, context?: { state: ThreadState }): ProviderInstance;
  configSlots?: Record<string, ProviderConfigSlot>;
  providerDefinition?: ProviderDefinition;
}

/**
 * Names a provider without carrying one. A package's models use this, so that
 * the package depends on no provider's code: the runtime that hosts the agent
 * puts its own provider of that name in this one's place.
 */
export function namedProvider(name: string): ProviderFactory {
  if (!name) throw new Error('namedProvider() needs the name of a provider, such as "anthropic".');
  const factory = ((): ProviderInstance => {
    throw new Error(`The runtime was given no provider named '${name}'. Give it one under \`providers\`.`);
  }) as ProviderFactory;
  Object.defineProperty(factory, 'name', { value: name });
  // The key belongs to the provider that takes this one's place.
  factory.configSlots = { apiKey: { type: 'secret', required: false } };
  return factory;
}

/** A factory that also says which `providerOptions` its models take. */
export type ProviderFactoryWithOptions<Options = unknown> = ProviderFactory & { providerOptions?: Options };

export type ProviderErrorCode = 'rate_limit' | 'auth_error' | 'invalid_request' | 'server_error' | 'timeout' | 'unknown';

/** A provider's failure. The runtime tries a request again when it is one that may pass. */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  /** The HTTP status, when there was one. */
  readonly statusCode: number | undefined;
  /** Seconds the provider asked to wait. */
  readonly retryAfter: number | undefined;
  /** Where the failure came from, such as `provider:anthropic`. */
  readonly origin: string | undefined;

  constructor(message: string, code: ProviderErrorCode = 'unknown', statusCode?: number, retryAfter?: number, options?: { origin?: string; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
    this.origin = options?.origin;
  }

  /** Whether the same request might work if it is sent again. */
  get isRetryable(): boolean {
    return this.code === 'rate_limit' || this.code === 'server_error' || this.code === 'timeout';
  }
}

/**
 * Picks a model's own word for a reasoning level of 0 to 100. `levels` maps
 * the lowest level each word stands for to the word; the answer is the word
 * of the highest entry at or below `level`, or of the lowest entry.
 */
export function mapReasoningLevel(level: number, levels: Record<number, string | null>): string | null {
  const steps = Object.keys(levels)
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (steps.length === 0) return null;
  let chosen = steps[0]!;
  for (const step of steps) if (step <= level) chosen = step;
  return levels[chosen] ?? null;
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export interface ModelCapabilities {
  /** False for a model that cannot read pictures. */
  supportsImages?: boolean;
  /** False for a model whose provider must be asked for a whole answer. */
  supportsStreaming?: boolean;
  /** The model's words for reasoning levels. See {@link mapReasoningLevel}. */
  reasoningLevels?: Record<number, string | null>;
  [capability: string]: unknown;
}

export interface ModelDefinition {
  /** The name prompts refer to. */
  name: string;
  provider: ProviderFactory;
  /** The model's id at the provider. */
  model: string;
  /** Other models of the package, tried in order when this one fails. */
  fallbacks?: string[];
  capabilities?: ModelCapabilities;
  /** Names of tools the provider runs itself, which prompts may list. */
  providerTools?: string[];
  providerOptions?: Record<string, unknown>;
}

export function defineModel<M extends ModelDefinition>(options: M): M {
  if (!options.name) throw new Error('A model needs a name.');
  if (!options.model) throw new Error(`The model '${options.name}' needs the id of a model at its provider.`);
  if (typeof options.provider !== 'function') {
    throw new Error(`The model '${options.name}' needs a provider: a factory from a provider package, such as @cintelisai/agent-anthropic.`);
  }
  return options;
}

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------

/** What a runtime reads first: the package, and the agents it can start. */
export interface PackedMeta {
  /** The package's name. It is the namespace of everything in it. */
  packageId: string;
  version: string;
  /** The agents a runtime may start, and that other packages may call. */
  entryAgents: string[];
  /** When the package was built, in milliseconds since the epoch. */
  packedAt?: number;
  description?: string;
}

type Loaders<Definition> = Record<string, () => Promise<Definition>>;

/** A module that is an agent package. */
export interface PackedExports {
  agents: Loaders<AgentDefinition>;
  prompts: Loaders<PromptDefinition>;
  // A tool's argument type is its own; a registry holds tools of any.
  tools: Loaders<ToolDefinition<any>>;
  models: Loaders<ModelDefinition>;
  handlers: Loaders<HandlerDefinition>;
  hooks: Loaders<HookDefinitionResult>;
  __meta: PackedMeta;
}

/**
 * Splits `package/name` into the package and the name. A name with no slash
 * has no package: `[null, name]`. A package's own name may contain slashes,
 * as `@scope/package` does, so the split is at the last one.
 */
export function parseQualifiedName(name: string): [packageId: string | null, name: string] {
  const at = name.lastIndexOf('/');
  return at <= 0 ? [null, name] : [name.slice(0, at), name.slice(at + 1)];
}
