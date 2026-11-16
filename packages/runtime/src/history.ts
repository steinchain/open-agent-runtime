// Turns the messages stored in a thread into the messages a model is sent.
//
// A thread has two sides, A and B. Each message records which side wrote it.
// A model on one side sees its own words as `assistant` and the other side's
// as `user`, and sees only its own tool calls.

import type {
  AttachmentRef,
  ContentPart,
  HookToolCall,
  LLMMessage,
  Message,
  PromptDefinition,
  ProviderMessage,
  ProviderReasoningDetail,
  ProviderToolCallPart,
} from '@standardagents/spec';

import type { ThreadFiles } from './files.js';
import { isRecord, parseJson, toBase64 } from './util.js';

export type Side = 'a' | 'b';

/** The image types every provider's model can read. An SVG is text to a model, not a picture. */
const MODEL_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The side that wrote a message. */
export function authorOf(message: Message): Side {
  const side = message.metadata?.side;
  if (side === 'a' || side === 'b') return side;
  return message.role === 'user' ? 'b' : 'a';
}

export function toolCallsOf(message: Message): HookToolCall[] {
  const calls = parseJson<unknown>(message.tool_calls, []);
  return Array.isArray(calls) ? (calls as HookToolCall[]) : [];
}

/**
 * The newest part of a history that a prompt's `historyLimit` allows: at
 * least `limit` messages and fewer than twice that. The cut moves `limit`
 * messages at a time, so the start of what a model is sent stays the same
 * between requests and a provider's cache stays warm.
 */
export function historyWindow<T>(messages: T[], limit: number | undefined): T[] {
  if (!limit || limit < 1 || messages.length < limit * 2) return messages;
  return messages.slice(messages.length - (limit + (messages.length % limit)));
}

function describe(ref: AttachmentRef): string {
  return `[Attached file: ${ref.path} (${ref.mimeType}, ${ref.size} bytes)]`;
}

export interface HistoryOptions {
  side: Side;
  prompt: PromptDefinition;
  /** Messages stored at or after this time belong to the turn in progress. */
  turnStartAt: number;
  files: ThreadFiles;
  /** False when the model cannot read images. */
  images: boolean;
}

/**
 * Picks the stored messages a prompt is allowed to see, in order. This is the
 * list the `filter_messages` hook receives.
 */
export function selectMessages(source: Message[], options: Pick<HistoryOptions, 'side' | 'prompt' | 'turnStartAt'>): Message[] {
  const { side, prompt, turnStartAt } = options;
  const selected: Message[] = [];
  for (const message of historyWindow(source, prompt.historyLimit)) {
    const current = message.created_at >= turnStartAt;
    const toolTraffic = message.role === 'tool' || toolCallsOf(message).length > 0;
    // The other side's tool calls are its own business.
    if (toolTraffic && authorOf(message) !== side) continue;
    if (!current && !prompt.includeChat) continue;
    if (!current && toolTraffic && !prompt.includePastTools) {
      // Keep what was said, and leave out the calls.
      if (message.role === 'tool' || !message.content) continue;
      selected.push({ ...message, tool_calls: null });
      continue;
    }
    selected.push(message);
  }
  return selected;
}

/** Turns selected messages into the form the `prefilter_llm_history` hook receives. */
export function toLlmMessages(messages: Message[], options: HistoryOptions): LLMMessage[] {
  const { side, prompt, files, images } = options;
  const recent = new Set(messages.slice(-(prompt.recentImageThreshold ?? 10)).map((message) => message.id));
  const withReasoning = prompt.reasoning?.include !== false;

  // A call with no result, or a result with no call, makes a request invalid.
  // That happens when a run was stopped part of the way through.
  const answered = new Set(messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id));
  const asked = new Set(messages.flatMap((message) => toolCallsOf(message).map((call) => call.id)));

  const result: LLMMessage[] = [];
  for (const message of messages) {
    const refs = message.attachments ?? [];
    const parts: ContentPart[] = [];
    const notes: string[] = [];
    for (const ref of refs) {
      const bytes = images && recent.has(message.id) && MODEL_IMAGES.has(ref.mimeType) ? files.readBytes(ref.path) : null;
      if (bytes) parts.push({ type: 'image', data: toBase64(bytes), mediaType: ref.mimeType });
      notes.push(describe(ref));
    }
    const text = [message.content ?? '', ...notes].filter(Boolean).join('\n');
    const content = parts.length > 0 ? [{ type: 'text' as const, text }, ...parts] : text;

    if (message.role === 'system') {
      result.push({ role: 'system', content: text });
    } else if (message.role === 'tool') {
      if (!message.tool_call_id || !asked.has(message.tool_call_id)) continue;
      result.push({
        role: 'tool',
        content,
        tool_call_id: message.tool_call_id,
        name: message.name ?? '',
        tool_status: message.tool_status ?? 'success',
      });
    } else if (authorOf(message) === side) {
      const calls = toolCallsOf(message).filter((call) => answered.has(call.id));
      if (!text && calls.length === 0) continue;
      const llm: LLMMessage = { role: 'assistant', content: text || null };
      if (calls.length > 0) llm.tool_calls = calls;
      if (withReasoning && message.reasoning_content) llm.reasoning_content = message.reasoning_content;
      if (withReasoning && message.reasoning_details) llm.reasoning_details = parseJson<unknown>(message.reasoning_details, undefined);
      result.push(llm);
    } else {
      if (!text && parts.length === 0) continue;
      result.push({ role: 'user', content });
    }
  }
  return result;
}

function asContent(content: unknown): string | ContentPart[] {
  if (Array.isArray(content)) return content as ContentPart[];
  return typeof content === 'string' ? content : '';
}

/** Turns hook-facing messages into the specification's provider messages. */
export function toProviderMessages(messages: LLMMessage[]): ProviderMessage[] {
  const result: ProviderMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      result.push({ role: 'system', content: typeof message.content === 'string' ? message.content : '' });
    } else if (message.role === 'user') {
      result.push({ role: 'user', content: asContent(message.content) });
    } else if (message.role === 'tool') {
      const content = asContent(message.content);
      result.push({
        role: 'tool',
        toolCallId: String(message.tool_call_id ?? ''),
        toolName: String(message.name ?? ''),
        content:
          message.tool_status === 'error'
            ? { type: 'error', error: typeof content === 'string' ? content : JSON.stringify(content) }
            : content,
      });
    } else if (message.role === 'assistant') {
      const calls = Array.isArray(message.tool_calls) ? (message.tool_calls as HookToolCall[]) : [];
      const toolCalls: ProviderToolCallPart[] = calls.map((call) => {
        const args = parseJson<unknown>(call.function.arguments, {});
        const part: ProviderToolCallPart = { id: call.id, name: call.function.name, arguments: isRecord(args) ? args : {} };
        const extra = (call as { extra_content?: unknown }).extra_content;
        if (isRecord(extra)) part.extraContent = extra;
        return part;
      });
      result.push({
        role: 'assistant',
        content: typeof message.content === 'string' ? message.content : null,
        ...(typeof message.reasoning_content === 'string' ? { reasoning: message.reasoning_content } : {}),
        ...(Array.isArray(message.reasoning_details)
          ? { reasoningDetails: message.reasoning_details as ProviderReasoningDetail[] }
          : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    }
  }
  return result;
}
