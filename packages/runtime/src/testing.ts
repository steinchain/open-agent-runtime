// A provider that plays back a script. It lets a test, or a demonstration
// with no API key, run a whole agent: the script says what the model
// "answers" at each step, and everything else is the real runtime.

import type {
  ProviderFactory,
  ProviderInstance,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderUsage,
} from '@cintelisai/agent-spec';

/** What the model does in one step: say something, call tools, or both. */
export interface ScriptedStep {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>;
  /** Fail this step with an error, as a provider would. */
  error?: Error;
}

export type Script = Array<ScriptedStep | ((request: ProviderRequest) => ScriptedStep)>;

export interface ScriptedProvider extends ProviderFactory {
  /** Every request the runtime made, in order. */
  readonly requests: ProviderRequest[];
}

const USAGE: ProviderUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

/**
 * Makes a provider factory that answers from a script, one step for each
 * request. Give it to the runtime under the name of the provider it stands
 * in for: `providers: { anthropic: scriptedProvider([...]) }`.
 */
export function scriptedProvider(script: Script, name = 'test'): ScriptedProvider {
  const requests: ProviderRequest[] = [];
  let at = 0;

  const next = (request: ProviderRequest): ScriptedStep => {
    requests.push(request);
    const step = script[at];
    at += 1;
    if (!step) throw new Error(`The script has ${script.length} steps, and the runtime asked for step ${at}.`);
    const resolved = typeof step === 'function' ? step(request) : step;
    if (resolved.error) throw resolved.error;
    return resolved;
  };
  const callsOf = (step: ScriptedStep) =>
    (step.toolCalls ?? []).map((call, index) => ({ id: call.id ?? `call_${at}_${index}`, name: call.name, arguments: call.arguments }));

  const instance: ProviderInstance = {
    name,
    specificationVersion: '1',
    async generate(request): Promise<ProviderResponse> {
      const step = next(request);
      const toolCalls = callsOf(step);
      return {
        content: step.text ?? null,
        ...(step.reasoning ? { reasoning: step.reasoning } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
        usage: USAGE,
      };
    },
    async stream(request): Promise<AsyncIterable<ProviderStreamChunk>> {
      const step = next(request);
      const toolCalls = callsOf(step);
      return (async function* () {
        if (step.reasoning) {
          yield { type: 'reasoning-delta', delta: step.reasoning };
          yield { type: 'reasoning-done' };
        }
        // In two pieces, so that a test sees more than one chunk.
        const text = step.text ?? '';
        const half = Math.ceil(text.length / 2);
        for (const delta of [text.slice(0, half), text.slice(half)]) {
          if (delta) yield { type: 'content-delta', delta };
        }
        if (text) yield { type: 'content-done' };
        for (const call of toolCalls) {
          const json = JSON.stringify(call.arguments);
          yield { type: 'tool-call-start', id: call.id, name: call.name };
          yield { type: 'tool-call-delta', id: call.id, argumentsDelta: json };
          yield { type: 'tool-call-done', id: call.id, arguments: call.arguments };
        }
        yield { type: 'finish', finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop', usage: USAGE };
      })();
    },
  };

  const factory = (() => instance) as unknown as ScriptedProvider;
  Object.defineProperty(factory, 'name', { value: name });
  Object.defineProperty(factory, 'requests', { value: requests });
  return factory;
}
