// What a run reports while it happens.

import type { AttachmentRef, HookToolCall, Message, ProviderUsage, ThreadStatus, ToolResult } from '@cintelisai/agent-spec';

export type RuntimeEvent =
  /** The next piece of an answer, as the model writes it. */
  | { type: 'message_chunk'; message_id: string; depth: number; chunk: string }
  /** The next piece of the model's reasoning. */
  | { type: 'reasoning_chunk'; message_id: string; depth: number; chunk: string }
  /** A message was stored in the thread. */
  | { type: 'message'; message: Message }
  | { type: 'tool_call_started'; toolCall: HookToolCall; progress?: string; depth: number }
  | { type: 'tool_call_done'; toolCall: HookToolCall; result: ToolResult; attachments: AttachmentRef[]; depth: number }
  /** One request to a model finished. */
  | { type: 'usage'; model: string; provider: string; usage: ProviderUsage }
  | { type: 'thread_status'; status: ThreadStatus }
  /** An event an agent sent with `state.emit()`. */
  | { type: 'custom'; event: string; data: unknown }
  /** Something that happened in a thread this one started. */
  | { type: 'child'; threadId: string; agent: string; event: RuntimeEvent };

/** How a run ended. */
export interface RunResult {
  /** The messages the run added to the thread, oldest first. */
  messages: Message[];
  /** The last thing the agent said to the person, if it said anything. */
  text: string | null;
  /** The files the run's tools attached. */
  attachments: AttachmentRef[];
  /** Set when a side ended the session with its stop or fail tool, or with `stopSession()`. */
  session: { outcome: 'stopped' | 'failed'; message: string | null } | null;
  /** The value a side's `stopTool` ended its turn with, if one did. */
  stopResult?: unknown;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; cost: number | null; requests: number };
}

/** A run in progress. Read its events with `for await`, or wait for `done`. */
export interface Run extends AsyncIterable<RuntimeEvent> {
  readonly done: Promise<RunResult>;
  /** Stops the run. `done` then rejects. */
  abort(reason?: string): void;
}
