// What differs between Claude models, as far as a request is concerned.
//
// These are rules about model names. A name this file does not know is
// treated as a current model, which is the safer guess for a new one.

/** Models that take a thinking budget in tokens, and no `adaptive` setting. */
const BUDGET_THINKING = /^claude-(3|haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|opus-4-0|sonnet-4-0|opus-4-2025|sonnet-4-2025)/;

/** Models where thinking is off unless a request turns it on. */
const OPTIONAL_THINKING = /^claude-(opus-4-[678]|sonnet-4-6|sonnet-5)(?!-5)/;

/** Models that refuse a forced tool choice (`any`, or a named tool). */
const NO_FORCED_TOOL = /^claude-((fable|mythos)-5-[1-9]|opus-5-5|sonnet-5-5)/;

/** Models the API can retry on another model after a safety refusal. */
const SERVER_FALLBACK = /^claude-(fable-5|opus-5|sonnet-5-5)/;

export type ThinkingStyle = 'budget' | 'optional' | 'always';

export function thinkingStyle(model: string): ThinkingStyle {
  if (BUDGET_THINKING.test(model)) return 'budget';
  if (OPTIONAL_THINKING.test(model)) return 'optional';
  return 'always';
}

export function rejectsForcedTool(model: string): boolean {
  return NO_FORCED_TOOL.test(model);
}

export function hasServerFallback(model: string): boolean {
  return SERVER_FALLBACK.test(model);
}

/** Prices in US dollars for a million tokens, where they are known. */
const PRICES: Array<[RegExp, { input: number; output: number; cacheRead?: number }]> = [
  [/^claude-(fable|mythos)-5-2/, { input: 8, output: 40, cacheRead: 0.2 }],
  [/^claude-(fable|mythos)-5/, { input: 10, output: 50 }],
  [/^claude-opus-5-5/, { input: 4, output: 20, cacheRead: 0.2 }],
  [/^claude-opus-(5|4-[678])/, { input: 5, output: 25 }],
  [/^claude-sonnet-5-5/, { input: 2, output: 10, cacheRead: 0.1 }],
  [/^claude-sonnet-5/, { input: 2, output: 10 }],
  [/^claude-sonnet-4-6/, { input: 3, output: 15 }],
  [/^claude-haiku-5-5/, { input: 0.1, output: 0.5 }],
  [/^claude-haiku-4-5/, { input: 1, output: 5 }],
];

export interface TokenCounts {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** What a request cost, or undefined for a model with no known price. */
export function costOf(model: string, tokens: TokenCounts): { cost: number; inputPerMillion: number; outputPerMillion: number; cachedInputPerMillion: number } | undefined {
  const price = PRICES.find(([pattern]) => pattern.test(model))?.[1];
  if (!price) return undefined;
  const cacheRead = price.cacheRead ?? price.input * 0.1;
  const cost =
    (tokens.input * price.input + tokens.cacheWrite * price.input * 1.25 + tokens.cacheRead * cacheRead + tokens.output * price.output) / 1_000_000;
  return { cost, inputPerMillion: price.input, outputPerMillion: price.output, cachedInputPerMillion: cacheRead };
}
