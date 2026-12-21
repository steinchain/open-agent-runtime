// Turns the format's request to a model into a request to Bedrock's Converse API.

import type { ContentPart, ProviderAssistantMessage, ProviderRequest } from '@cintelisai/agent-spec';
import { mapReasoningLevel } from '@cintelisai/agent-spec';

import { defaultMaxTokens, effortField, textOnly } from './models.js';

/** A content block as the API sends and takes it: an object with one key, such as `text` or `toolUse`. */
export type Block = Record<string, unknown>;
export interface ApiMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

/** How an assistant turn's own blocks are kept in a thread, so that they can go back unchanged. */
export const RAW_FORMAT = 'bedrock-converse-v1';

/** Options for this provider, from a model's or a prompt's `providerOptions`. */
export interface BedrockOptions {
  /**
   * The model behind an application inference profile, such as `global.zai.glm-5.3`. A profile's ARN does
   * not name its model, so this says which model's settings and prices apply to it.
   */
  baseModel?: string;
  /** Mark the system prompt as a cache point. Off by default: not every model caches on this API. */
  cache?: boolean;
  /** Send a forced tool choice as it is asked for. On by default. Turn off for a model that refuses one: it is then sent as `auto`. */
  forceToolChoice?: boolean;
  /** Fields for the model itself, added to `additionalModelRequestFields`. */
  additionalModelRequestFields?: Record<string, unknown>;
  /** Fields to add to the request as they are, such as `guardrailConfig` or `serviceTier`. */
  body?: Record<string, unknown>;
}

const IMAGES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };

function bytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function partToBlock(part: ContentPart, noImages: boolean): Block {
  if (part.type === 'text') return { text: part.text };
  if (part.type === 'image') {
    const format = IMAGES[part.mediaType];
    return format && !noImages ? { image: { format, source: { bytes: bytes(part.data) } } } : { text: `[An image the model cannot read: ${part.mediaType}]` };
  }
  // The API takes a picture's bytes, and no address to fetch one from.
  if (part.type === 'image_url') return { text: '[An image given as a link, which the model cannot read]' };
  if (part.mediaType.startsWith('text/')) {
    return { text: `${part.filename ? `${part.filename}:\n` : ''}${new TextDecoder().decode(bytes(part.data))}` };
  }
  return { text: `[A file the model cannot read: ${part.filename ?? 'file'} (${part.mediaType})]` };
}

function contentToBlocks(content: string | ContentPart[], noImages: boolean): Block[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  // An empty text block is refused by the API.
  return content.map((part) => partToBlock(part, noImages)).filter((block) => !('text' in block) || block.text);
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

interface ToolUse {
  toolUseId: string;
  name: string;
  input: unknown;
}

/**
 * The blocks of an earlier assistant turn. When the turn is as the model
 * wrote it, its own blocks go back unchanged, reasoning included. When
 * something changed the turn since, such as a hook, it is built again from
 * its text and tool calls, without the reasoning.
 */
function assistantBlocks(message: ProviderAssistantMessage): Block[] {
  const calls = message.toolCalls ?? [];
  const rebuilt: Block[] = [
    ...(message.content ? [{ text: message.content }] : []),
    ...calls.map((call) => ({ toolUse: { toolUseId: call.id, name: call.name, input: call.arguments } })),
  ];

  const kept = message.reasoningDetails?.find((detail) => detail.format === RAW_FORMAT)?.data;
  if (!kept) return rebuilt;
  let raw: Block[];
  try {
    raw = JSON.parse(kept) as Block[];
  } catch {
    return rebuilt;
  }
  const text = raw.filter((block) => typeof block.text === 'string').map((block) => block.text).join('');
  const uses = raw.filter((block) => block.toolUse).map((block) => block.toolUse as ToolUse);
  const unchanged =
    text === (message.content ?? '') &&
    uses.length === calls.length &&
    uses.every((use, at) => use.toolUseId === calls[at]!.id && use.name === calls[at]!.name && sameJson(use.input, calls[at]!.arguments));
  if (!unchanged) return rebuilt;

  // Reasoning the provider hid is kept as base64, and goes back as bytes.
  return raw.map((block) => {
    const hidden = (block.reasoningContent as { redactedContent?: unknown } | undefined)?.redactedContent;
    return typeof hidden === 'string' ? { reasoningContent: { redactedContent: bytes(hidden) } } : block;
  });
}

/** Maps the format's 0 to 100 reasoning level onto the model's effort levels. */
function effortFor(level: number, levels: Record<number, string | null> | undefined): string | null {
  if (levels) return mapReasoningLevel(level, levels);
  if (level <= 20) return 'low';
  if (level <= 45) return 'medium';
  if (level <= 70) return 'high';
  if (level <= 90) return 'xhigh';
  return 'max';
}

/**
 * The model whose rules and prices a request goes by: the one it names, or
 * for an application inference profile, the one its options say is behind it.
 */
export function modelBehind(request: ProviderRequest): string {
  return ((request.providerOptions ?? {}) as BedrockOptions).baseModel || request.model;
}

/** The input of a ConverseStream call. */
export function buildRequest(request: ProviderRequest): Record<string, unknown> {
  const options = (request.providerOptions ?? {}) as BedrockOptions;
  // The request is sent to the id it names. The rules come from the model behind it.
  const model = modelBehind(request);
  const noImages = textOnly(model);

  // The system prompt is the system messages at the start. One that comes
  // later goes in as a user message, marked as a note from the system.
  const system: string[] = [];
  const messages: ApiMessage[] = [];
  let usedTools = false;
  const add = (role: ApiMessage['role'], blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of request.messages) {
    if (message.role === 'system') {
      if (messages.length === 0) system.push(message.content);
      else add('user', [{ text: `<system>\n${message.content}\n</system>` }]);
    } else if (message.role === 'user') {
      add('user', contentToBlocks(message.content, noImages));
    } else if (message.role === 'assistant') {
      const blocks = assistantBlocks(message);
      usedTools ||= blocks.some((block) => block.toolUse);
      add('assistant', blocks);
    } else {
      const content = message.content;
      const failed = typeof content === 'object' && !Array.isArray(content) && content.type === 'error';
      const blocks =
        typeof content === 'string' || Array.isArray(content)
          ? contentToBlocks(content, noImages)
          : contentToBlocks(content.type === 'error' ? content.error : content.text, noImages);
      // A result has to say something.
      const result: Block = {
        toolResult: { toolUseId: message.toolCallId, content: blocks.length > 0 ? blocks : [{ text: '(no output)' }], status: failed ? 'error' : 'success' },
      };
      // Every result of one turn's tool calls goes in one user message, results first.
      const last = messages.at(-1);
      if (last?.role === 'user') {
        const at = last.content.findLastIndex((block) => block.toolResult);
        last.content.splice(at + 1, 0, result);
      } else {
        messages.push({ role: 'user', content: [result] });
      }
    }
  }
  // A conversation starts and ends with the user.
  if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: [{ text: 'Begin.' }] });
  if (messages.at(-1)?.role !== 'user') messages.push({ role: 'user', content: [{ text: 'Continue.' }] });

  const input: Record<string, unknown> = { modelId: request.model, messages };

  // Tools. Bedrock runs none of its own for these models, so only the agent's tools go.
  const tools = (request.tools ?? [])
    .filter((tool) => tool.executionMode !== 'provider')
    .map((tool) => ({
      toolSpec: {
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        inputSchema: { json: tool.function.parameters ?? { type: 'object', properties: {} } },
      },
    }));
  const choice = request.toolChoice ?? 'auto';
  // The API refuses a conversation with tool calls in it and no tools listed. When this request
  // offers none, the ones the conversation used are listed by name, and the model is told to call none.
  const offered = tools.length > 0;
  if (!offered && usedTools) {
    const names = new Set<string>();
    for (const message of messages) for (const block of message.content) if (block.toolUse) names.add((block.toolUse as { name: string }).name);
    for (const name of names) tools.push({ toolSpec: { name, inputSchema: { json: { type: 'object', properties: {} } } } });
  }
  if (tools.length > 0 && (choice !== 'none' || usedTools)) {
    const toolConfig: Record<string, unknown> = { tools };
    if (choice === 'none' || !offered) {
      // The API has no way to forbid tools, and a conversation that used them must still list them.
      system.push('Do not call any tool in this turn. Answer in text.');
    } else if (choice !== 'auto' && options.forceToolChoice !== false) {
      toolConfig.toolChoice = choice === 'required' ? { any: {} } : { tool: { name: choice.name } };
    }
    input.toolConfig = toolConfig;
  }

  if (system.length > 0) {
    input.system = [{ text: system.join('\n\n') }, ...(options.cache ? [{ cachePoint: { type: 'default' } }] : [])];
  }

  const inference: Record<string, unknown> = {};
  const maxTokens = request.maxOutputTokens ?? defaultMaxTokens(model);
  if (maxTokens !== undefined) inference.maxTokens = maxTokens;
  if (request.temperature !== undefined) inference.temperature = request.temperature;
  if (request.topP !== undefined) inference.topP = request.topP;
  if (request.stopSequences?.length) inference.stopSequences = request.stopSequences;
  if (Object.keys(inference).length > 0) input.inferenceConfig = inference;

  // Reasoning. The effort level goes in a field of the model's own.
  const extra: Record<string, unknown> = {};
  const field = effortField(model);
  const level = request.reasoning?.level;
  if (field && level !== undefined) {
    const effort = effortFor(level, request.reasoning?.levels);
    if (effort) extra[field] = effort;
  }
  Object.assign(extra, options.additionalModelRequestFields);
  if (Object.keys(extra).length > 0) input.additionalModelRequestFields = extra;

  if (request.responseFormat?.type === 'json' && request.responseFormat.schema) {
    input.outputConfig = {
      textFormat: {
        type: 'json_schema',
        structure: { jsonSchema: { schema: JSON.stringify(request.responseFormat.schema), name: request.responseFormat.name ?? 'response' } },
      },
    };
  }

  Object.assign(input, options.body);
  return input;
}
