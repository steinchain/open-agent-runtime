// Turns the provider factory in a model definition into a provider that is
// ready to call, with its key and other settings filled in from the
// runtime's environment.

import type {
  FetchLike,
  ModelDefinition,
  ProviderFactory,
  ProviderFactoryConfig,
  ProviderInstance,
  ThreadState,
} from '@standardagents/spec';

import { RuntimeError } from './errors.js';
import { isRecord } from './util.js';

type ProviderConfigEntry = NonNullable<NonNullable<ProviderFactory['providerDefinition']>['config']>[string];

export type Env = Record<string, string | undefined>;

export interface ProviderSettings {
  /** The runtime's own environment: where keys come from. */
  env: Env;
  /**
   * Factories to use in place of the ones in model definitions, by provider
   * name. A package written with one vendor's provider package can then run
   * on another implementation of the same provider.
   */
  providers?: Record<string, ProviderFactory>;
  /** The transport every provider is told to use. */
  fetch?: FetchLike;
}

const probed = new WeakMap<ProviderFactory, string>();

/**
 * The name a factory goes by: the one given to defineProvider(), the
 * function's own, or the one a provider it makes reports. A factory has no
 * name of its own in the specification, so the last is often the only way.
 */
export function providerName(factory: ProviderFactory): string {
  const declared = factory.providerDefinition?.name || (factory as { name?: string }).name;
  if (declared) return declared;
  let name = probed.get(factory);
  if (name === undefined) {
    try {
      name = factory({ apiKey: '' }).name;
    } catch {
      name = '';
    }
    probed.set(factory, name);
  }
  return name;
}

function conventionalKeyName(name: string): string {
  return `${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

/** Works out one entry of a defineProvider() config. Returns undefined for an optional value that is not set. */
function resolveEntry(entry: ProviderConfigEntry, env: Env, slot: string): unknown {
  if (!isRecord(entry)) return entry;
  if (entry.type === 'const' && 'value' in entry) return entry.value;
  if (entry.type === 'env' && typeof entry.name === 'string') {
    const value = env[entry.name] ?? entry.default;
    if (value === undefined && entry.required) {
      throw new RuntimeError('missing_env', `The provider setting '${slot}' needs the environment variable ${entry.name}.`);
    }
    return value;
  }
  const nested: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    const resolved = resolveEntry(value as ProviderConfigEntry, env, `${slot}.${key}`);
    if (resolved !== undefined) nested[key] = resolved;
  }
  return nested;
}

export class Providers {
  private readonly cache = new Map<ProviderFactory, ProviderInstance>();

  constructor(private readonly settings: ProviderSettings) {}

  private config(factory: ProviderFactory, name: string): ProviderFactoryConfig {
    const { env } = this.settings;
    const config: Record<string, unknown> = {};

    // A sub-provider made with defineProvider() says where its values come from.
    for (const [slot, entry] of Object.entries(factory.providerDefinition?.config ?? {})) {
      if (entry === undefined) continue;
      const value = resolveEntry(entry, env, slot);
      if (value !== undefined) config[slot] = value;
    }
    // A factory can declare its settings and the variables they usually come from.
    for (const [slot, declared] of Object.entries(factory.configSlots ?? {})) {
      if (config[slot] !== undefined) continue;
      const value = (declared.defaultEnv ? env[declared.defaultEnv] : undefined) ?? declared.default;
      if (value !== undefined) config[slot] = value;
    }
    // Otherwise the key is looked for under the usual name: ANTHROPIC_API_KEY for `anthropic`.
    if (config.apiKey === undefined) {
      const baseName = factory.providerDefinition ? providerName(factory.providerDefinition.baseProvider) : name;
      const candidates = [...new Set([conventionalKeyName(name), conventionalKeyName(baseName)])];
      const found = candidates.find((candidate) => env[candidate]);
      // A provider that can find a key by itself says so, by not requiring one.
      const optional = factory.configSlots?.apiKey?.required === false;
      if (!found && name !== 'test' && !optional) {
        throw new RuntimeError(
          'missing_api_key',
          name
            ? `The provider '${name}' has no API key. Set the environment variable ${candidates[0]}.`
            : 'A model uses a provider that does not say its name, so its API key cannot be found. Give the runtime a factory for it under `providers`.',
        );
      }
      config.apiKey = found ? env[found] : '';
    }
    if (this.settings.fetch) config.fetch = this.settings.fetch;
    return config as ProviderFactoryConfig;
  }

  /** The provider for a model, built once and kept, unless it makes its own transport for each request. */
  resolve(model: ModelDefinition, state: ThreadState): ProviderInstance {
    const declared = model.provider as ProviderFactory;
    if (typeof declared !== 'function') {
      throw new RuntimeError('bad_model', `The model '${model.name}' has no provider factory.`);
    }
    // A factory given to the runtime under the declared provider's name takes its place.
    const factory = this.settings.providers?.[providerName(declared)] ?? declared;
    const name = providerName(factory);

    const definition = factory.providerDefinition;
    if (definition?.createFetch) {
      const config = this.config(factory, name);
      config.fetch = definition.createFetch({ providerName: name, config, state });
      return factory(config, { state });
    }
    let provider = this.cache.get(factory);
    if (!provider) {
      provider = factory(this.config(factory, name), { state });
      this.cache.set(factory, provider);
    }
    return provider;
  }
}
