// Turns the format's request to a model into a request to the Messages API.

import type { ContentPart, ProviderAssistantMessage, ProviderRequest, ProviderTool } from '@cintelisai/agent-spec';
import { mapReasoningLevel } from '@cintelisai/agent-spec';

import { hasServerFallback, rejectsForcedTool, thinkingStyle } from './models.js';

/** A content block as the API sends and takes it. Kept loose: the blocks a model returns go back as they came. */
export type Block = { type: string } & Record<string, unknown>;
export interface ApiMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

/** How an assistant turn's own blocks are kept in a thread, so that they can go back unchanged. */
export const RAW_FORMAT = 'anthropic-messages-v1';

/** Options for this provider, from a model's or a prompt's `providerOptions`. */
export interface AnthropicOptions {
  /** Retry on another model when a safety check declines a request. On by default where the API offers it. */
  fallbacks?: boolean | 'default' | Array<{ model: string }>;
  /** Let the API drop reasoning blocks that an edited history no longer matches, in place of failing. On by default. */
  dropMismatchedThinking?: boolean;
  /** Show a summary of the model's reasoning. On by default. */
  showThinking?: boolean;
  /** Stream each tool's arguments as the model writes them. On by default. */
  eagerInputStreaming?: boolean;
  /** Cache the start of each request. On by default. */
  cache?: boolean;
  /** Extra beta names to send. */
  betas?: string[];
  /** Fields to add to the request body as they are. */
  body?: Record<string, unknown>;
}

/** Tools the API runs itself. A prompt lists one by this name, and its model allows it under `providerTools`. */
export const SERVER_TOOLS: Record<string, { type: string; description: string }> = {
  web_search: { type: 'web_search_20260209', description: 'Searches the web.' },
  web_fetch: { type: 'web_fetch_20260209', description: 'Reads a web page that the conversation names.' },
  code_execution: { type: 'code_execution_20260521', description: 'Runs code in a sandbox at the provider.' },
};

const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function partToBlock(part: ContentPart): Block {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'image') {
    return IMAGES.has(part.mediaType)
      ? { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } }
      : { type: 'text', text: `[An image of a type the model cannot read: ${part.mediaType}]` };
  }
  if (part.type === 'image_url') return { type: 'image', source: { type: 'url', url: part.image_url.url } };
  if (part.mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part.data } };
  }
  if (part.mediaType.startsWith('text/')) {
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: atob(part.data) }, ...(part.filename ? { title: part.filename } : {}) };
  }
  return { type: 'text', text: `[A file the model cannot read: ${part.filename ?? 'file'} (${part.mediaType})]` };
}

function contentToBlocks(content: string | ContentPart[]): Block[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  // Images and documents go before the text that talks about them.
  const blocks = content.map(partToBlock).filter((block) => block.type !== 'text' || block.text);
  return [...blocks.filter((block) => block.type !== 'text'), ...blocks.filter((block) => block.type === 'text')];
}

function sameJson(a: unknown, b: unknown): boolean {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : 1)).map(([key, item]) => [key, sorted(item)]))
        : value;
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

/**
 * The blocks of an earlier assistant turn. When the turn is as the model
 * wrote it, its own blocks go back unchanged, reasoning and all: the API
 * checks that. When something changed the turn since, such as a hook, it is
 * built again from its text and tool calls, without the reasoning.
 */
function assistantBlocks(message: ProviderAssistantMessage): Block[] {
  const calls = message.toolCalls ?? [];
  const rebuilt: Block[] = [
    ...(message.content ? [{ type: 'text', text: message.content }] : []),
    ...calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })),
  ];

  const kept = message.reasoningDetails?.find((detail) => detail.format === RAW_FORMAT)?.data;
  if (!kept) return rebuilt;
  let raw: Block[];
  try {
    raw = JSON.parse(kept) as Block[];
  } catch {
    return rebuilt;
  }
  const text = raw.filter((block) => block.type === 'text').map((block) => block.text).join('');
  const uses = raw.filter((block) => block.type === 'tool_use');
  const unchanged =
    text === (message.content ?? '') &&
    uses.length === calls.length &&
    uses.every((use, at) => use.id === calls[at]!.id && use.name === calls[at]!.name && sameJson(use.input, calls[at]!.arguments));
  if (!unchanged) return rebuilt;

  // After the API moved a turn to another model part of the way through,
  // what the first model reasoned and called before the switch stays out.
  const boundary = raw.findLastIndex((block) => block.type === 'fallback');
  if (boundary === -1) return raw;
  const results = new Set(raw.map((block) => block.tool_use_id));
  return raw.filter((block, at) => {
    if (at >= boundary) return true;
    if (block.type === 'text') return true;
    if (block.type === 'server_tool_use') return results.has(block.id);
    return block.type.endsWith('_tool_result');
  });
}

function toApiTool(tool: ProviderTool, eager: boolean): Block | null {
  const name = tool.function.name;
  if (tool.executionMode === 'provider') {
    const server = SERVER_TOOLS[name];
    return server ? { type: server.type, name } : null;
  }
  return {
    type: 'custom',
    name,
    description: tool.function.description,
    input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
    ...(eager ? { eager_input_streaming: true } : {}),
  } as Block;
}

/** Maps the format's 0 to 100 reasoning level onto the API's effort levels. */
function effortFor(level: number, levels: Record<number, string | null> | undefined): string | null {
  if (levels) return mapReasoningLevel(level, levels);
  if (level <= 20) return 'low';
  if (level <= 45) return 'medium';
  if (level <= 70) return 'high';
  if (level <= 90) return 'xhigh';
  return 'max';
}

export interface BuiltRequest {
  body: Record<string, unknown>;
  betas: string[];
}

export function buildRequest(request: ProviderRequest, streaming: boolean): BuiltRequest {
  const options = (request.providerOptions ?? {}) as AnthropicOptions;
  const model = request.model;
  const style = thinkingStyle(model);
  const betas = new Set(options.betas ?? []);

  // The system prompt is the system messages at the start. One that comes
  // later goes in as a user message, marked as a note from the system.
  const system: string[] = [];
  const messages: ApiMessage[] = [];
  const add = (role: ApiMessage['role'], blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of request.messages) {
    if (message.role === 'system') {
      if (messages.length === 0) system.push(message.content);
      else add('user', [{ type: 'text', text: `<system>\n${message.content}\n</system>` }]);
    } else if (message.role === 'user') {
      add('user', contentToBlocks(message.content));
    } else if (message.role === 'assistant') {
      add('assistant', assistantBlocks(message));
    } else {
      const content = message.content;
      const failed = typeof content === 'object' && !Array.isArray(content) && content.type === 'error';
      const blocks = typeof content === 'string' ? content : Array.isArray(content) ? contentToBlocks(content) : content.type === 'error' ? content.error : content.text;
      // Every result of one turn's tool calls goes in one user message, results first.
      const result: Block = { type: 'tool_result', tool_use_id: message.toolCallId, content: blocks, ...(failed ? { is_error: true } : {}) };
      const last = messages.at(-1);
      if (last?.role === 'user') {
        const at = last.content.findLastIndex((block) => block.type === 'tool_result');
        last.content.splice(at + 1, 0, result);
      } else {
        messages.push({ role: 'user', content: [result] });
      }
    }
  }
  // A conversation starts and ends with the user.
  if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: [{ type: 'text', text: 'Begin.' }] });
  if (messages.at(-1)?.role !== 'user') messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });

  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxOutputTokens ?? (streaming ? 64_000 : 16_000),
    messages,
  };
  if (system.length > 0) body.system = system.join('\n\n');
  if (options.cache !== false) body.cache_control = { type: 'ephemeral' };
  if (request.stopSequences?.length) body.stop_sequences = request.stopSequences;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.topK !== undefined) body.top_k = request.topK;

  const tools = (request.tools ?? []).map((tool) => toApiTool(tool, streaming && options.eagerInputStreaming !== false)).filter((tool) => tool !== null);
  if (tools.length > 0) {
    body.tools = tools;
    const choice = request.toolChoice ?? 'auto';
    const single = request.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {};
    if (choice === 'none') body.tool_choice = { type: 'none' };
    else if (choice === 'auto' || rejectsForcedTool(model)) body.tool_choice = { type: 'auto', ...single };
    else if (choice === 'required') body.tool_choice = { type: 'any', ...single };
    else body.tool_choice = { type: 'tool', name: choice.name, ...single };
  }

  // Reasoning. Current models decide for themselves how much to think, and
  // take an effort level. Older ones take a budget in tokens.
  const reasoning = request.reasoning;
  const outputConfig: Record<string, unknown> = {};
  if (style === 'budget') {
    const budget = reasoning?.maxTokens ?? (reasoning?.level ? Math.round(1024 + (reasoning.level / 100) * 30_000) : 0);
    if (budget >= 1024) {
      body.thinking = { type: 'enabled', budget_tokens: Math.min(budget, (body.max_tokens as number) - 1) };
    }
  } else {
    const effort = reasoning?.level !== undefined ? effortFor(reasoning.level, reasoning.levels) : null;
    if (effort) outputConfig.effort = effort;
    if (style === 'always' || reasoning) {
      const thinking: Record<string, unknown> = { type: 'adaptive' };
      if (options.showThinking !== false && !reasoning?.exclude) thinking.display = 'summarized';
      // A runtime may leave out or change earlier messages: a prompt can ask
      // for that, and so can a hook. Reasoning blocks that no longer match
      // are then dropped by the API, and the request goes on.
      if (options.dropMismatchedThinking !== false) {
        thinking.block_binding = { prefix_mismatch_behavior: 'drop_block' };
        betas.add('thinking-binding-controls-2026-08-01');
      }
      body.thinking = thinking;
    }
  }
  if (request.responseFormat?.type === 'json' && request.responseFormat.schema) {
    outputConfig.format = { type: 'json_schema', schema: request.responseFormat.schema };
  }
  if (Object.keys(outputConfig).length > 0) body.output_config = outputConfig;

  // When a safety check declines a request, the API can run it on another model.
  const fallbacks = options.fallbacks ?? hasServerFallback(model);
  if (fallbacks) {
    body.fallbacks = fallbacks === true ? 'default' : fallbacks;
    betas.add('server-side-fallback-2026-07-01');
  }

  Object.assign(body, options.body);
  return { body, betas: [...betas] };
}
