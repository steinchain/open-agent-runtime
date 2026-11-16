// The `state` object that tools, hooks and handlers receive: the
// specification's ThreadState, for one thread.
//
// Every member of ThreadState is here. The ones this runtime does not
// implement yet throw an UnsupportedFeatureError that names them.

import type {
  EnvValueType,
  ExecutionState,
  GetMessagesOptions,
  InjectMessageInput,
  Message,
  MessageUpdates,
  MessagesResult,
  QueueMessageInput,
  SetEnvOptions,
  StopSessionOptions,
  ThreadState,
  ThreadStatus,
  ToolResult,
  WriteFileOptions,
} from '@standardagents/spec';

import type { Execution, Scope } from './engine.js';
import { RuntimeError, UnsupportedFeatureError } from './errors.js';
import { ThreadFiles } from './files.js';
import type { Runtime } from './runtime.js';
import type { ThreadData } from './store.js';
import { newId, nowMicros } from './util.js';

const IDLE_SCOPE = (thread: ThreadData): Scope => ({ packageId: thread.packageId, prompt: null, side: 'a', depth: 0, parentId: null });

function unsupported(feature: string): never {
  throw new UnsupportedFeatureError(feature);
}

/**
 * Makes the state for a thread. `execution` is the run in progress, or null
 * when the thread is idle and something reads it from outside a run.
 */
export function createState(runtime: Runtime, thread: ThreadData, execution: Execution | null, scope: Scope = IDLE_SCOPE(thread)): ThreadState {
  const files = execution?.files ?? new ThreadFiles(thread);
  const save = () => runtime.store.put(thread);

  const running = (what: string): Execution => {
    if (!execution) throw new RuntimeError('not_running', `${what} needs a run in progress.`);
    return execution;
  };
  const alive = () => {
    if (thread.terminated) throw new RuntimeError('terminated', `The thread ${thread.id} is terminated.`);
  };
  /** A tool that says what it calls may call nothing else. */
  const allowed = (name: string) => {
    if (scope.uses && !scope.uses.includes(name)) {
      throw new RuntimeError('not_declared', `This tool called '${name}', which is not in its \`uses\` list.`);
    }
  };

  const resolveEnv = async (name: string): Promise<{ value: string; type: EnvValueType } | null> => {
    const own = thread.env[name];
    if (own) return own;
    const agent = await runtime.registry.find('agents', thread.packageId, thread.agent);
    const layers = [agent?.env, scope.toolEnv, scope.prompt?.env];
    for (const layer of layers) {
      if (layer && Object.hasOwn(layer, name)) return { value: String(layer[name]), type: 'secret' };
    }
    if (thread.userId) {
      const value = await runtime.store.getUserValue(thread.userId, `env:${name}`);
      if (typeof value === 'string') return { value, type: 'secret' };
    }
    const instance = runtime.variables[name];
    return instance === undefined ? null : { value: instance, type: 'secret' };
  };

  const executionState = (run: Execution): ExecutionState => ({
    get flowId() {
      return run.flowId;
    },
    get currentSide() {
      return run.currentSide;
    },
    get stepCount() {
      return run.stepCount;
    },
    get sideAStepCount() {
      return run.sideSteps.a;
    },
    get sideBStepCount() {
      return run.sideSteps.b;
    },
    get stopped() {
      return run.stopped;
    },
    get stoppedBy() {
      return run.stoppedBy;
    },
    get messageHistory() {
      return run.topLevel;
    },
    forceTurn(side) {
      run.forced = side;
    },
    stop() {
      run.stop();
    },
    get abortSignal() {
      return run.controller.signal;
    },
    get promptPath() {
      return [...run.promptPath];
    },
  });

  const state = {
    threadId: thread.id,
    agentId: thread.agent,
    userId: thread.userId,
    createdAt: thread.createdAt,
    children: [],
    get terminated() {
      return thread.terminated;
    },
    arguments: thread.arguments,

    // ------------------------------------------------------------- messages
    async getMessages(options: GetMessagesOptions = {}): Promise<MessagesResult> {
      let messages = thread.messages.filter(
        (message) => (options.includeSilent || !message.silent) && (message.depth ?? 0) <= (options.maxDepth ?? 0),
      );
      if (options.order === 'desc') messages = messages.reverse();
      const total = messages.length;
      const offset = options.offset ?? 0;
      const page = messages.slice(offset, options.limit === undefined ? undefined : offset + options.limit);
      return { messages: page, total, hasMore: offset + page.length < total };
    },
    async getMessage(messageId: string): Promise<Message | null> {
      return thread.messages.find((message) => message.id === messageId) ?? null;
    },
    async injectMessage(input: InjectMessageInput): Promise<Message> {
      alive();
      const fields = {
        role: input.role,
        content: input.content,
        ...(input.silent !== undefined ? { silent: input.silent } : {}),
        metadata: { ...input.metadata, side: input.role === 'user' ? 'b' : 'a', injected: true },
      };
      if (execution) return execution.createMessage({ ...scope, depth: 0, parentId: null }, fields);
      const message: Message = { id: newId(), created_at: nowMicros(), depth: 0, parent_id: null, status: 'completed', ...fields };
      thread.messages.push(message);
      await save();
      return message;
    },
    async updateMessage(messageId: string, updates: MessageUpdates): Promise<Message> {
      const message = thread.messages.find((candidate) => candidate.id === messageId);
      if (!message) throw new RuntimeError('unknown_message', `The thread has no message ${messageId}.`);
      if (updates.content !== undefined) message.content = updates.content;
      if (updates.metadata) message.metadata = { ...message.metadata, ...updates.metadata };
      await save();
      return message;
    },
    async deleteMessage(messageId: string): Promise<boolean> {
      const at = thread.messages.findIndex((message) => message.id === messageId);
      if (at === -1) return false;
      thread.messages.splice(at, 1);
      await save();
      return true;
    },
    async queueMessage(input: QueueMessageInput): Promise<void> {
      alive();
      // `user` speaks for side B, `assistant` for side A.
      const side = input.role === 'user' ? 'b' : 'a';
      const run = running('queueMessage()');
      await run.createMessage(
        { ...scope, side, depth: 0, parentId: null },
        {
          role: input.role,
          content: input.content,
          attachments: run.storeAttachments(input.attachments),
          ...(input.silent !== undefined ? { silent: input.silent } : {}),
          metadata: { ...input.metadata, side },
        },
      );
    },

    // ---------------------------------------------------------- definitions
    loadModel: (name: string) => runtime.registry.get('models', scope.packageId, name),
    loadPrompt: (name: string) => runtime.registry.get('prompts', scope.packageId, name),
    loadAgent: (name: string) => runtime.registry.get('agents', scope.packageId, name),
    getPromptNames: () => runtime.registry.names('prompts', scope.packageId),
    getAgentNames: () => runtime.registry.names('agents', scope.packageId),
    getModelNames: () => runtime.registry.names('models', scope.packageId),

    // -------------------------------------------------------------- threads
    async getChildThread(referenceId: string): Promise<ThreadState | null> {
      const child = await runtime.getThread(referenceId);
      return child && child.data.parentId === thread.id ? child.state() : null;
    },
    async getParentThread(): Promise<ThreadState | null> {
      const parent = thread.parentId ? await runtime.getThread(thread.parentId) : null;
      return parent ? parent.state() : null;
    },

    // ------------------------------------------------------------------ env
    async env(name: string): Promise<string> {
      const found = await resolveEnv(name);
      if (!found) throw new RuntimeError('missing_env', `The variable '${name}' is not set for this thread.`);
      return found.value;
    },
    async instanceEnv(name: string): Promise<string | undefined> {
      return runtime.variables[name];
    },
    async envType(name: string): Promise<EnvValueType> {
      return (await resolveEnv(name))?.type ?? 'secret';
    },
    async setEnv(name: string, value: string, options?: SetEnvOptions): Promise<void> {
      alive();
      thread.env[name] = { value, type: options?.type ?? thread.env[name]?.type ?? 'secret' };
      await save();
    },

    // -------------------------------------------------------------- session
    async notifyParent(content: string): Promise<void> {
      if (!content) throw new RuntimeError('bad_argument', 'notifyParent() needs content.');
      running('notifyParent()').emit({ type: 'custom', event: 'notify_parent', data: { content } });
    },
    async setStatus(status: string): Promise<void> {
      if (!status) throw new RuntimeError('bad_argument', 'setStatus() needs a status.');
      execution?.emit({ type: 'custom', event: 'session_status', data: { status } });
    },
    async stopSession(options?: StopSessionOptions): Promise<void> {
      const run = running('stopSession()');
      if (options?.status) run.emit({ type: 'custom', event: 'session_status', data: { status: options.status } });
      run.endSession('stopped', options?.result ?? options?.notifyParent ?? null);
    },
    queueTool(name: string, args: Record<string, unknown>): void {
      allowed(name);
      running('queueTool()').queueTool(name, args, scope);
    },
    async invokeTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      allowed(name);
      const run = running('invokeTool()');
      const callable = await runtime.registry.resolveCallable(scope.packageId, name);
      if (!callable) throw new RuntimeError('unknown_tool', `The package '${scope.packageId}' has nothing callable named '${name}'.`);
      return run.invoke({ ...scope, uses: undefined, toolEnv: undefined }, callable, args);
    },
    scheduleEffect: () => unsupported('scheduled effects (scheduleEffect)'),
    getScheduledEffects: async () => [],
    removeScheduledEffect: async () => false,
    runAgent: () => unsupported('runAgent()'),
    async terminate(): Promise<void> {
      thread.terminated = nowMicros();
      execution?.controller.abort(new RuntimeError('terminated', 'The thread was terminated.'));
      await save();
    },
    emit(event: string, data: unknown): void {
      execution?.emit({ type: 'custom', event, data: data === undefined ? null : data });
    },
    get context() {
      return execution ? execution.context : {};
    },
    set context(value: Record<string, unknown>) {
      if (execution) execution.context = value;
    },

    // --------------------------------------------------------------- values
    async getValue(key: string) {
      return (thread.values[key] ?? null) as never;
    },
    async setValue(key: string, value: unknown): Promise<void> {
      if (value === null || value === undefined) delete thread.values[key];
      else thread.values[key] = value;
      await save();
    },
    async getUserValue(key: string) {
      return (thread.userId ? await runtime.store.getUserValue(thread.userId, key) : null) as never;
    },
    async setUserValue(key: string, value: unknown): Promise<void> {
      if (!thread.userId) throw new RuntimeError('no_user', 'This thread has no user to keep a value for.');
      await runtime.store.setUserValue(thread.userId, key, value);
    },
    async listUserValues(options?: { prefix?: string; limit?: number }) {
      const all = thread.userId ? await runtime.store.listUserValues(thread.userId) : [];
      const matching = all.filter((entry) => !options?.prefix || entry.key.startsWith(options.prefix));
      return matching.slice(0, options?.limit ?? matching.length) as never;
    },
    user: async () => null,
    get skills(): never {
      return unsupported('skills');
    },

    // ---------------------------------------------------------------- files
    async writeFile(path: string, data: ArrayBuffer | string, mimeType: string, options?: WriteFileOptions) {
      alive();
      const record = files.write(path, data, mimeType, options);
      await save();
      return record;
    },
    readFile: async (path: string) => files.read(path),
    readFileStream: async (path: string, options?: { signal?: AbortSignal }) =>
      files.stat(path) && !files.stat(path)!.isDirectory ? files.readStream(path, options?.signal) : null,
    statFile: async (path: string) => files.stat(path),
    readdirFile: async (path: string) => files.readdir(path),
    async unlinkFile(path: string) {
      files.unlink(path);
      await save();
    },
    async mkdirFile(path: string) {
      const record = files.mkdir(path);
      await save();
      return record;
    },
    async rmdirFile(path: string) {
      files.rmdir(path);
      await save();
    },
    async moveFile(source: string, destination: string) {
      const record = files.move(source, destination);
      await save();
      return record;
    },
    async renameFile(path: string, newName: string) {
      const record = files.rename(path, newName);
      await save();
      return record;
    },
    getFileStats: async () => files.stats(),
    grepFiles: async (pattern: string) => files.grep(pattern),
    findFiles: async (pattern: string) => files.find(pattern),
    getFileThumbnail: async () => null,

    // ------------------------------------------------------------ execution
    status: async (): Promise<ThreadStatus> => thread.status,
    decide: () => unsupported('decisions (decide)'),
    get execution() {
      return execution ? executionState(execution) : null;
    },
    runCode: () => unsupported('code execution (runCode)'),
  };

  // Fails to compile if the specification's ThreadState gains a member that
  // is not handled above. Optional members are left out on purpose.
  type Missing = Exclude<keyof ThreadState, keyof typeof state | 'runtimeStreams' | '_notPackableRuntimeContext'>;
  const complete: [Missing] extends [never] ? true : Missing = true;
  void complete;

  return state as unknown as ThreadState;
}
