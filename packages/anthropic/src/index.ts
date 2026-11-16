// An Anthropic provider for Standard Agents, on the official Anthropic SDK.
//
// A model definition names a provider factory. This is one for Claude:
//
//   import { anthropic } from '@cintelisai/agent-anthropic';
//   export default defineModel({ name: 'main', provider: anthropic, model: 'claude-opus-5-5' });
//
// A runtime can also put it in the place of another `anthropic` provider
// that a package was written with.

import Anthropic from '@anthropic-ai/sdk';
import { ProviderError } from '@standardagents/spec';
import type {
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderFinishReason,
  ProviderInstance,
  ProviderModelInfo,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderToolCallPart,
  ProviderUsage,
  ToolDefinition,
} from '@standardagents/spec';
import { z } from 'zod';

import { buildRequest, RAW_FORMAT, SERVER_TOOLS, type ApiMessage, type Block } from './convert.js';
import { costOf } from './models.js';

export type { AnthropicOptions } from './convert.js';

const ORIGIN = 'provider:anthropic' as const;

/** The options a model or a prompt can set for this provider under `providerOptions`. */
export const anthropicProviderOptions = z.looseObject({
  fallbacks: z.union([z.boolean(), z.literal('default'), z.array(z.object({ model: z.string() }))]).optional(),
  dropMismatchedThinking: z.boolean().optional(),
  showThinking: z.boolean().optional(),
  eagerInputStreaming: z.boolean().optional(),
  cache: z.boolean().optional(),
  betas: z.array(z.string()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
});

interface ApiUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

function toUsage(model: string, usage: ApiUsage): ProviderUsage {
  const tokens = {
    input: usage.input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
  };
  const promptTokens = tokens.input + tokens.cacheWrite + tokens.cacheRead;
  const result: ProviderUsage = {
    promptTokens,
    completionTokens: tokens.output,
    totalTokens: promptTokens + tokens.output,
    cachedTokens: tokens.cacheRead,
    provider: 'anthropic',
  };
  const price = costOf(model, tokens);
  if (price) {
    const { cost, ...pricing } = price;
    result.cost = cost;
    result.pricing = pricing;
  }
  return result;
}

function finishReason(stop: string | null | undefined, hasToolCalls: boolean): ProviderFinishReason {
  if (stop === 'refusal') return 'content_filter';
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return 'length';
  if (hasToolCalls) return 'tool_calls';
  return 'stop';
}

/** Turns an SDK error into the specification's provider error. */
function toProviderError(error: unknown): unknown {
  if (error instanceof ProviderError || error instanceof Anthropic.APIUserAbortError) return error;
  const options = { cause: error, origin: ORIGIN };
  if (error instanceof Anthropic.RateLimitError) {
    const after = Number(error.headers?.get('retry-after'));
    return new ProviderError(error.message, 'rate_limit', 429, Number.isFinite(after) && after > 0 ? after : undefined, options);
  }
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(error.message, 'auth_error', error.status, undefined, options);
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError(error.message, 'timeout', undefined, undefined, options);
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError(error.message, 'server_error', undefined, undefined, options);
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    return new ProviderError(error.message, status >= 500 ? 'server_error' : 'invalid_request', status || undefined, undefined, options);
  }
  return error;
}

function refusal(details: unknown): ProviderError {
  const info = (details ?? {}) as { category?: string | null; explanation?: string | null };
  const about = info.category ? ` (category: ${info.category})` : '';
  return new ProviderError(
    `The model declined this request${about}.${info.explanation ? ` ${info.explanation}` : ''}`,
    'invalid_request',
    undefined,
    undefined,
    { origin: ORIGIN },
  );
}

/** What a finished answer holds, in the specification's terms. */
function readMessage(message: { content: Block[]; stop_reason?: string | null; stop_details?: unknown; usage: ApiUsage; model: string }) {
  const text = message.content.filter((block) => block.type === 'text').map((block) => block.text as string).join('');
  const reasoning = message.content.filter((block) => block.type === 'thinking').map((block) => block.thinking as string).filter(Boolean).join('\n\n');
  // A tool call cut off by the token limit has arguments that cannot be trusted.
  const complete = message.stop_reason !== 'max_tokens' && message.stop_reason !== 'refusal';
  const toolCalls: ProviderToolCallPart[] = complete
    ? message.content
        .filter((block) => block.type === 'tool_use')
        .map((block) => ({ id: block.id as string, name: block.name as string, arguments: (block.input ?? {}) as Record<string, unknown> }))
    : [];
  if (message.stop_reason === 'refusal' && !text) throw refusal(message.stop_details);
  return {
    text,
    reasoning,
    toolCalls,
    finishReason: finishReason(message.stop_reason, toolCalls.length > 0),
    usage: toUsage(message.model, message.usage),
    // The turn's own blocks, kept so that the next request can send them back unchanged.
    reasoningDetails: [{ type: 'encrypted' as const, format: RAW_FORMAT, data: JSON.stringify(message.content) }],
  };
}

function createProvider(config: ProviderFactoryConfig): ProviderInstance {
  let client: Anthropic | null = null;
  const sdk = () => {
    client ??= new Anthropic({
      // With no key given, the SDK looks for its own: ANTHROPIC_API_KEY,
      // ANTHROPIC_AUTH_TOKEN, or a profile from `ant auth login`.
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
      ...(config.timeout ? { timeout: config.timeout } : {}),
      ...(config.fetch ? { fetch: config.fetch as typeof fetch } : {}),
      ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
      // The runtime decides when to try again.
      maxRetries: 0,
    });
    return client;
  };

  /** Sends one request. Returns the SDK's stream of events. */
  const open = (request: ProviderRequest, streaming: boolean, continued: ApiMessage[] = []) => {
    const { body, betas } = buildRequest(request, streaming);
    if (continued.length > 0) body.messages = [...(body.messages as ApiMessage[]), ...continued];
    const params = (betas.length > 0 ? { ...body, betas } : body) as unknown as Parameters<Anthropic['beta']['messages']['stream']>[0];
    return sdk().beta.messages.stream(params, request.signal ? { signal: request.signal } : {});
  };

  return {
    name: 'anthropic',
    specificationVersion: '1',

    supportsModel: (model) => model.startsWith('claude-'),

    async generate(request): Promise<ProviderResponse> {
      try {
        // Streamed all the same: a long answer would otherwise run into a timeout.
        const message = await open(request, false).finalMessage();
        const read = readMessage(message as never);
        return {
          content: read.text || null,
          ...(read.reasoning ? { reasoning: read.reasoning } : {}),
          reasoningDetails: read.reasoningDetails,
          ...(read.toolCalls.length > 0 ? { toolCalls: read.toolCalls } : {}),
          finishReason: read.finishReason,
          usage: read.usage,
          metadata: { model: message.model, stop_reason: message.stop_reason },
        };
      } catch (error) {
        throw toProviderError(error);
      }
    },

    async stream(request): Promise<AsyncIterable<ProviderStreamChunk>> {
      const run = async function* (): AsyncGenerator<ProviderStreamChunk> {
        const continued: ApiMessage[] = [];
        // A turn that uses the provider's own tools can pause. It is then sent
        // back as it is, and the model carries on.
        for (let round = 0; round < 8; round += 1) {
          const stream = open(request, true, continued);
          const kinds = new Map<number, Block>();
          for await (const event of stream) {
            if (event.type === 'content_block_start') {
              const block = event.content_block as unknown as Block;
              kinds.set(event.index, block);
              if (block.type === 'tool_use') yield { type: 'tool-call-start', id: block.id as string, name: block.name as string };
            } else if (event.type === 'content_block_delta') {
              const delta = event.delta as unknown as Block;
              const block = kinds.get(event.index);
              if (delta.type === 'text_delta') yield { type: 'content-delta', delta: delta.text as string };
              else if (delta.type === 'thinking_delta') yield { type: 'reasoning-delta', delta: delta.thinking as string };
              else if (delta.type === 'input_json_delta' && block?.type === 'tool_use') {
                yield { type: 'tool-call-delta', id: block.id as string, argumentsDelta: delta.partial_json as string };
              }
            } else if (event.type === 'content_block_stop') {
              const block = kinds.get(event.index);
              if (block?.type === 'text') yield { type: 'content-done' };
              else if (block?.type === 'thinking') yield { type: 'reasoning-done' };
              else if (block?.type === 'server_tool_use') {
                yield { type: 'provider-tool-done', tool: { id: block.id as string, name: block.name as string, provider: 'anthropic', status: 'completed' } };
              }
            }
          }
          const message = await stream.finalMessage();
          if (message.stop_reason === 'pause_turn') {
            continued.push({ role: 'assistant', content: message.content as unknown as Block[] });
            continue;
          }
          const read = readMessage(message as never);
          for (const call of read.toolCalls) yield { type: 'tool-call-done', id: call.id, arguments: call.arguments };
          yield { type: 'finish', finishReason: read.finishReason, usage: read.usage, reasoningDetails: read.reasoningDetails };
          return;
        }
        throw new ProviderError('The model paused more times than this provider follows.', 'unknown', undefined, undefined, { origin: ORIGIN });
      };
      const chunks = run();
      // Errors come out in the specification's form, wherever in the stream they happen.
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => chunks.next().catch((error) => Promise.reject(toProviderError(error))),
          return: (value?: unknown) => chunks.return(value as never),
        }),
      } as AsyncIterable<ProviderStreamChunk>;
    },

    async getModels(filter): Promise<ProviderModelInfo[]> {
      const models: ProviderModelInfo[] = [];
      try {
        for await (const model of sdk().models.list()) {
          if (filter && !`${model.id} ${model.display_name}`.toLowerCase().includes(filter.toLowerCase())) continue;
          models.push({ id: model.id, name: model.display_name } as ProviderModelInfo);
        }
      } catch (error) {
        throw toProviderError(error);
      }
      return models;
    },

    getTools() {
      return Object.fromEntries(
        Object.entries(SERVER_TOOLS).map(([name, tool]) => [
          name,
          {
            description: tool.description,
            args: null,
            variables: [],
            tenvs: null,
            executionMode: 'provider',
            executionProvider: 'anthropic',
            execute: async () => ({ status: 'success', result: 'Run by the provider.' }),
          } as unknown as ToolDefinition<unknown, null, null>,
        ]),
      );
    },
  };
}

/** The provider factory. Give it to `defineModel({ provider: anthropic, ... })`. */
export const anthropic: ProviderFactoryWithOptions<typeof anthropicProviderOptions> = Object.assign(
  function anthropic(config: ProviderFactoryConfig): ProviderInstance {
    return createProvider(config);
  },
  {
    providerOptions: anthropicProviderOptions,
    configSlots: {
      apiKey: {
        type: 'secret' as const,
        required: false,
        defaultEnv: 'ANTHROPIC_API_KEY',
        description: 'An Anthropic API key. Without one, the SDK uses ANTHROPIC_AUTH_TOKEN or a profile from `ant auth login`.',
      },
      baseUrl: { type: 'url' as const, required: false, defaultEnv: 'ANTHROPIC_BASE_URL', description: 'Another address for the API.' },
    },
  },
);

export default anthropic;
