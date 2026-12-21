// An Amazon Bedrock provider for Open Agent Runtime, on the official AWS SDK.
//
// It calls Bedrock's Converse API, which is the same for every model Bedrock
// hosts. It was written first for Z.AI's GLM 5.3:
//
//   import { bedrock } from '@cintelisai/agent-bedrock';
//   export default defineModel({ name: 'main', provider: bedrock, model: 'global.zai.glm-5.3' });
//
// Requests are signed with AWS credentials, found the way the AWS SDK finds
// them: the environment, a profile from `aws sso login`, or the role of the
// machine the runtime is on.

import { Readable } from 'node:stream';

import { BedrockRuntimeClient, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { ProviderError } from '@cintelisai/agent-spec';
import type {
  FetchLike,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderFinishReason,
  ProviderInstance,
  ProviderReasoningDetail,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderToolCallPart,
  ProviderUsage,
} from '@cintelisai/agent-spec';
import { z } from 'zod';

import { buildRequest, modelBehind, RAW_FORMAT, type Block } from './convert.js';
import { costOf } from './models.js';

export type { BedrockOptions } from './convert.js';

const ORIGIN = 'provider:bedrock' as const;

/** The options a model or a prompt can set for this provider under `providerOptions`. */
export const bedrockProviderOptions = z.looseObject({
  baseModel: z.string().optional(),
  cache: z.boolean().optional(),
  forceToolChoice: z.boolean().optional(),
  additionalModelRequestFields: z.record(z.string(), z.unknown()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
});

interface ApiUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

function toUsage(model: string, usage: ApiUsage): ProviderUsage {
  const tokens = {
    input: usage.inputTokens ?? 0,
    cacheWrite: usage.cacheWriteInputTokens ?? 0,
    cacheRead: usage.cacheReadInputTokens ?? 0,
    output: usage.outputTokens ?? 0,
  };
  const promptTokens = tokens.input + tokens.cacheWrite + tokens.cacheRead;
  const result: ProviderUsage = {
    promptTokens,
    completionTokens: tokens.output,
    totalTokens: promptTokens + tokens.output,
    cachedTokens: tokens.cacheRead,
    provider: 'bedrock',
  };
  const price = costOf(model, tokens);
  if (price) {
    const { cost, ...pricing } = price;
    result.cost = cost;
    result.pricing = pricing;
  }
  return result;
}

/** Stop reasons after which a tool call's arguments cannot be trusted. */
const CUT_SHORT = new Set(['max_tokens', 'model_context_window_exceeded', 'content_filtered', 'guardrail_intervened', 'malformed_tool_use', 'malformed_model_output']);

function finishReason(stop: string, hasToolCalls: boolean, malformed: boolean): ProviderFinishReason {
  if (stop === 'content_filtered' || stop === 'guardrail_intervened') return 'content_filter';
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return 'length';
  if (malformed || stop === 'malformed_tool_use' || stop === 'malformed_model_output') return 'error';
  if (hasToolCalls) return 'tool_calls';
  return 'stop';
}

interface SdkError {
  name?: string;
  message?: string;
  $metadata?: { httpStatusCode?: number };
  $response?: { headers?: Record<string, string> };
}

const AUTH = new Set(['AccessDeniedException', 'UnrecognizedClientException', 'ExpiredTokenException', 'InvalidSignatureException', 'CredentialsProviderError', 'TokenProviderError']);
const SERVER = new Set(['InternalServerException', 'ServiceUnavailableException', 'ModelStreamErrorException', 'ModelErrorException', 'ModelNotReadyException']);

/** Turns an SDK error into the format's provider error. */
function toProviderError(error: unknown, stopped = false): unknown {
  if (error instanceof ProviderError) return error;
  const info = (error ?? {}) as SdkError;
  const name = info.name ?? '';
  // A request the caller stopped is passed on as it is.
  if (name === 'AbortError' || stopped) return error;
  const message = info.message || name || 'The request to Bedrock failed.';
  const status = info.$metadata?.httpStatusCode;
  const options = { cause: error, origin: ORIGIN };
  if (name === 'ThrottlingException' || status === 429) {
    const after = Number(info.$response?.headers?.['retry-after']);
    return new ProviderError(message, 'rate_limit', status ?? 429, Number.isFinite(after) && after > 0 ? after : undefined, options);
  }
  if (AUTH.has(name) || status === 401 || status === 403) return new ProviderError(message, 'auth_error', status, undefined, options);
  if (name === 'ModelTimeoutException' || name === 'TimeoutError' || status === 408) return new ProviderError(message, 'timeout', status, undefined, options);
  if (SERVER.has(name) || (status !== undefined && status >= 500)) return new ProviderError(message, 'server_error', status, undefined, options);
  if (status !== undefined) return new ProviderError(message, 'invalid_request', status, undefined, options);
  // A failure Bedrock names, with no status: one that arrived part of the way through an answer.
  // The ones another try may pass are caught above. The rest are the request's own fault.
  if (name.endsWith('Exception')) return new ProviderError(message, 'invalid_request', undefined, undefined, options);
  // No answer at all: the network, or the transport.
  if (error instanceof Error) return new ProviderError(message, 'server_error', undefined, undefined, options);
  return error;
}

/** A request as the AWS SDK hands it to its transport. */
interface SdkRequest {
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  query?: Record<string, string | string[] | null>;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** The SDK's transport, on `fetch`: the runtime's own when it gives one. */
function fetchHandler(config: ProviderFactoryConfig) {
  const send = (config.fetch ?? (fetch as FetchLike)) as FetchLike;
  return {
    metadata: { handlerProtocol: 'http/1.1' },
    async handle(request: SdkRequest, { abortSignal }: { abortSignal?: AbortSignal } = {}) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(request.query ?? {})) {
        for (const item of Array.isArray(value) ? value : [value ?? '']) query.append(key, item);
      }
      const search = query.toString();
      const url = `${request.protocol}//${request.hostname}${request.port ? `:${request.port}` : ''}${request.path}${search ? `?${search}` : ''}`;
      // `fetch` works these two out for itself.
      const { host: _host, 'content-length': _length, ...headers } = request.headers;
      // The timeout is on the wait for the answer to start. A long answer that is arriving is not cut off.
      const waiting = config.timeout ? new AbortController() : null;
      const timer = waiting ? setTimeout(() => waiting.abort(new DOMException('Bedrock did not answer in time.', 'TimeoutError')), config.timeout) : null;
      const signals = [abortSignal, waiting?.signal].filter((signal) => signal instanceof AbortSignal);
      let response: Response;
      try {
        response = await send(url, {
          method: request.method,
          // The signed headers win: a default header cannot replace the signature.
          headers: { ...config.defaultHeaders, ...headers },
          ...(request.body === undefined ? {} : { body: request.body as BodyInit }),
          ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
      return {
        response: {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body: response.body ? Readable.fromWeb(response.body as never) : undefined,
        },
      };
    },
    updateHttpClientConfig() {},
    httpHandlerConfigs: () => ({}),
    destroy() {},
  };
}

function base64(data: Uint8Array): string {
  let text = '';
  for (const byte of data) text += String.fromCharCode(byte);
  return btoa(text);
}

/** One block of an answer, as it builds up from the stream. */
interface Building {
  kind: 'text' | 'reasoning' | 'tool';
  text: string;
  signature?: string;
  hidden?: Uint8Array;
  id?: string;
  name?: string;
}

type StreamItem = Record<string, Record<string, unknown> | undefined>;

function createProvider(config: ProviderFactoryConfig): ProviderInstance {
  let client: BedrockRuntimeClient | null = null;
  const sdk = () => {
    if (client) return client;
    const settings: Record<string, unknown> = {
      requestHandler: fetchHandler(config),
      // The runtime decides when to try again.
      maxAttempts: 1,
    };
    if (config.region) settings.region = config.region;
    if (config.baseUrl) settings.endpoint = config.baseUrl;
    if (config.credentials) {
      settings.credentials = config.credentials;
    } else if (config.accessKeyId && config.secretAccessKey) {
      settings.credentials = {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
      };
    } else if (config.apiKey) {
      settings.token = { token: config.apiKey };
      settings.authSchemePreference = ['httpBearerAuth'];
    } else if (config.profile) {
      settings.profile = config.profile;
    }
    // With none of these, the SDK looks for credentials itself.
    client = new BedrockRuntimeClient(settings as never);
    return client;
  };

  /** Sends one request, and gives the answer as chunks. The last chunk is the `finish`. */
  const run = async function* (request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    let input: Record<string, unknown>;
    try {
      input = buildRequest(request);
    } catch (error) {
      // Nothing was sent. The request cannot be built, so another try would fail the same way.
      throw new ProviderError(error instanceof Error ? error.message : 'The request could not be built.', 'invalid_request', undefined, undefined, { cause: error, origin: ORIGIN });
    }
    const output = await sdk().send(new ConverseStreamCommand(input as never), request.signal ? { abortSignal: request.signal } : {});

    const blocks = new Map<number, Building>();
    const at = (index: number, kind: Building['kind']): Building => {
      let block = blocks.get(index);
      if (!block) blocks.set(index, (block = { kind, text: '' }));
      return block;
    };
    let stop: string | null = null;
    let usage: ApiUsage = {};

    for await (const item of (output.stream ?? []) as AsyncIterable<StreamItem>) {
      if (item.contentBlockStart) {
        const tool = (item.contentBlockStart.start as { toolUse?: { toolUseId: string; name: string } } | undefined)?.toolUse;
        if (tool) {
          Object.assign(at(item.contentBlockStart.contentBlockIndex as number, 'tool'), { id: tool.toolUseId, name: tool.name });
          yield { type: 'tool-call-start', id: tool.toolUseId, name: tool.name };
        }
      } else if (item.contentBlockDelta) {
        const index = item.contentBlockDelta.contentBlockIndex as number;
        const delta = (item.contentBlockDelta.delta ?? {}) as {
          text?: string;
          reasoningContent?: { text?: string; signature?: string; redactedContent?: Uint8Array };
          toolUse?: { input?: string };
        };
        if (typeof delta.text === 'string') {
          at(index, 'text').text += delta.text;
          if (delta.text) yield { type: 'content-delta', delta: delta.text };
        } else if (delta.reasoningContent) {
          const block = at(index, 'reasoning');
          const part = delta.reasoningContent;
          if (typeof part.text === 'string') {
            block.text += part.text;
            if (part.text) yield { type: 'reasoning-delta', delta: part.text };
          } else if (typeof part.signature === 'string') {
            block.signature = (block.signature ?? '') + part.signature;
          } else if (part.redactedContent) {
            block.hidden = part.redactedContent;
          }
        } else if (delta.toolUse) {
          const block = at(index, 'tool');
          const more = delta.toolUse.input ?? '';
          block.text += more;
          if (more && block.id) yield { type: 'tool-call-delta', id: block.id, argumentsDelta: more };
        }
      } else if (item.contentBlockStop) {
        const block = blocks.get(item.contentBlockStop.contentBlockIndex as number);
        // GLM sends a text block with nothing in it beside a tool call. It is not reported.
        if (block?.kind === 'text' && block.text) yield { type: 'content-done' };
        else if (block?.kind === 'reasoning' && block.text) yield { type: 'reasoning-done' };
      } else if (item.messageStop) {
        stop = (item.messageStop.stopReason as string | undefined) ?? 'end_turn';
      } else if (item.metadata) {
        usage = (item.metadata.usage ?? {}) as ApiUsage;
      } else {
        // A failure part of the way through arrives as an event named for it.
        const failure = Object.keys(item).find((key) => key.endsWith('Exception'));
        if (failure) {
          const name = failure.charAt(0).toUpperCase() + failure.slice(1);
          throw Object.assign(new Error(String(item[failure]?.message ?? name)), { name, ...(item[failure] ?? {}) });
        }
      }
    }
    if (stop === null) {
      throw new ProviderError('The answer stopped before it was finished.', 'server_error', undefined, undefined, { origin: ORIGIN });
    }

    const ordered = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
    const text = ordered.filter((block) => block.kind === 'text').map((block) => block.text).join('');
    if ((stop === 'content_filtered' || stop === 'guardrail_intervened') && !text) {
      throw new ProviderError(
        stop === 'guardrail_intervened' ? 'A guardrail blocked this request.' : 'The model declined this request.',
        'invalid_request',
        undefined,
        undefined,
        { origin: ORIGIN },
      );
    }

    // A tool call cut off part of the way through has arguments that cannot be
    // trusted. Nor does one whose arguments are not JSON. Neither is run.
    const calls: ProviderToolCallPart[] = [];
    let malformed = false;
    if (!CUT_SHORT.has(stop)) {
      for (const block of ordered) {
        if (block.kind !== 'tool' || !block.id || !block.name) continue;
        try {
          const parsed: unknown = block.text ? JSON.parse(block.text) : {};
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
          calls.push({ id: block.id, name: block.name, arguments: parsed as Record<string, unknown> });
        } catch {
          malformed = true;
        }
      }
      if (malformed) calls.length = 0;
    }

    // The turn's own blocks, kept so that the next request can send them back unchanged.
    const raw: Block[] = [];
    for (const block of ordered) {
      if (block.kind === 'text') {
        if (block.text) raw.push({ text: block.text });
      } else if (block.kind === 'reasoning') {
        if (block.hidden) raw.push({ reasoningContent: { redactedContent: base64(block.hidden) } });
        else if (block.text) raw.push({ reasoningContent: { reasoningText: { text: block.text, ...(block.signature ? { signature: block.signature } : {}) } } });
      } else {
        const call = calls.find((item) => item.id === block.id);
        if (call) raw.push({ toolUse: { toolUseId: call.id, name: call.name, input: call.arguments } });
      }
    }
    const reasoningDetails: ProviderReasoningDetail[] = [{ type: 'encrypted', format: RAW_FORMAT, data: JSON.stringify(raw) }];

    for (const call of calls) yield { type: 'tool-call-done', id: call.id, arguments: call.arguments };
    yield { type: 'finish', finishReason: finishReason(stop, calls.length > 0, malformed), usage: toUsage(modelBehind(request), usage), reasoningDetails };
  };

  /** Errors come out in the format's form, wherever in the stream they happen. */
  const chunksOf = (request: ProviderRequest): AsyncIterable<ProviderStreamChunk> => {
    const chunks = run(request);
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => chunks.next().catch((error) => Promise.reject(toProviderError(error, request.signal?.aborted === true))),
        return: (value?: unknown) => chunks.return(value as never),
      }),
    } as AsyncIterable<ProviderStreamChunk>;
  };

  return {
    name: 'bedrock',
    specificationVersion: '1',

    // A Bedrock model id names its maker, such as `global.zai.glm-5.3`, or is the ARN of a model or an inference profile.
    supportsModel: (model) => model.startsWith('arn:aws') || /^[a-z0-9-]+\.[a-z0-9]/.test(model),

    async generate(request): Promise<ProviderResponse> {
      // Streamed all the same: a long answer would otherwise run into a timeout.
      let content = '';
      let reasoning = '';
      const toolCalls: ProviderToolCallPart[] = [];
      const names = new Map<string, string>();
      for await (const chunk of chunksOf(request)) {
        if (chunk.type === 'content-delta') content += chunk.delta;
        else if (chunk.type === 'reasoning-delta') reasoning += chunk.delta;
        else if (chunk.type === 'tool-call-start') names.set(chunk.id, chunk.name);
        else if (chunk.type === 'tool-call-done') toolCalls.push({ id: chunk.id, name: names.get(chunk.id) ?? '', arguments: chunk.arguments });
        else if (chunk.type === 'finish') {
          return {
            content: content || null,
            ...(reasoning ? { reasoning } : {}),
            ...(chunk.reasoningDetails ? { reasoningDetails: chunk.reasoningDetails } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            finishReason: chunk.finishReason,
            usage: chunk.usage,
            metadata: { model: request.model },
          };
        }
      }
      throw new ProviderError('The answer stopped before it was finished.', 'server_error', undefined, undefined, { origin: ORIGIN });
    },

    async stream(request): Promise<AsyncIterable<ProviderStreamChunk>> {
      return chunksOf(request);
    },
  };
}

/** The provider factory. Give it to `defineModel({ provider: bedrock, ... })`. */
export const bedrock: ProviderFactoryWithOptions<typeof bedrockProviderOptions> = Object.assign(
  function bedrock(config: ProviderFactoryConfig): ProviderInstance {
    return createProvider(config);
  },
  {
    providerOptions: bedrockProviderOptions,
    configSlots: {
      region: { type: 'text' as const, required: false, defaultEnv: 'AWS_REGION', description: 'The AWS region to call Bedrock in. Without one, the SDK uses the region of the profile.' },
      profile: { type: 'text' as const, required: false, defaultEnv: 'AWS_PROFILE', description: 'A profile from the AWS config files, such as one signed in with `aws sso login`.' },
      accessKeyId: { type: 'secret' as const, required: false, defaultEnv: 'AWS_ACCESS_KEY_ID', description: 'An AWS access key id. Without one, the SDK looks for credentials itself.' },
      secretAccessKey: { type: 'secret' as const, required: false, defaultEnv: 'AWS_SECRET_ACCESS_KEY', description: 'The secret for the access key id.' },
      sessionToken: { type: 'secret' as const, required: false, defaultEnv: 'AWS_SESSION_TOKEN', description: 'The session token of temporary credentials.' },
      apiKey: {
        type: 'secret' as const,
        required: false,
        defaultEnv: 'AWS_BEARER_TOKEN_BEDROCK',
        description: 'A Bedrock API key, sent as a bearer token. Not needed: AWS credentials are used without one.',
      },
      baseUrl: { type: 'url' as const, required: false, defaultEnv: 'AWS_ENDPOINT_URL_BEDROCK_RUNTIME', description: 'Another address for the API, such as a VPC endpoint.' },
    },
  },
);

export default bedrock;
