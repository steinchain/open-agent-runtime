// What differs between Bedrock models, as far as a request is concerned.
//
// These are rules about model ids. Bedrock's Converse API is the same for
// every model, so an id this file does not know still works: it only gets
// none of the model's own settings.

/** Z.AI's GLM models, under any inference profile: `global.zai.glm-5.3`, `us.zai.glm-5.3`, or an ARN. */
const GLM = /(^|[.:/])zai\.glm-/;

/** Models that read text only. A picture sent to one becomes a note in its place. */
export function textOnly(model: string): boolean {
  return GLM.test(model);
}

/**
 * The field a model takes its reasoning effort in, under
 * `additionalModelRequestFields`. GLM takes `low` to `max`, reasons on every
 * request, and uses `max` when no effort is sent.
 */
export function effortField(model: string): string | null {
  return GLM.test(model) ? 'reasoning_effort' : null;
}

/** The answer length asked for when a request names none, for a model whose limit is known. */
export function defaultMaxTokens(model: string): number | undefined {
  return GLM.test(model) ? 32_000 : undefined;
}

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Prices in US dollars for a million tokens, on-demand and standard tier, as
 * Amazon Bedrock listed them in December 2026. A model with no entry here
 * reports no cost.
 */
const PRICES: Array<[RegExp, Price]> = [
  [/(^|\/)global\.zai\.glm-5\.3($|:)/, { input: 1.68, output: 5.28, cacheRead: 0.312, cacheWrite: 2.1 }],
  [/(^|\/)us\.zai\.glm-5\.3($|:)/, { input: 1.848, output: 5.808, cacheRead: 0.3432, cacheWrite: 2.31 }],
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
  const cost =
    (tokens.input * price.input + tokens.cacheWrite * price.cacheWrite + tokens.cacheRead * price.cacheRead + tokens.output * price.output) / 1_000_000;
  return { cost, inputPerMillion: price.input, outputPerMillion: price.output, cachedInputPerMillion: price.cacheRead };
}
