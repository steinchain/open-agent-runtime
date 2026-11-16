// The packages a runtime has loaded, and how a name is found in them.
//
// Each package is its own namespace. A name written inside a package means a
// definition in that package. To reach into another package, a name is
// written `package/agent`, and only that package's entry agents can be
// reached that way.

import { parseQualifiedName } from '@standardagents/spec';
import type {
  AgentDefinition,
  HandlerDefinition,
  HookDefinitionResult,
  HookName,
  ModelDefinition,
  PackedExports,
  PromptDefinition,
  ToolDefinition,
} from '@standardagents/spec';

import { RuntimeError } from './errors.js';

export type AnyTool = ToolDefinition<unknown, any, any>;
export type AnyHook = HookDefinitionResult<HookName>;

type Kind = 'agents' | 'prompts' | 'tools' | 'models' | 'handlers' | 'hooks';
interface Kinds {
  agents: AgentDefinition;
  prompts: PromptDefinition;
  tools: AnyTool;
  models: ModelDefinition;
  handlers: HandlerDefinition;
  hooks: AnyHook;
}

/** Something a prompt can list under `tools`. */
export type Callable =
  | { kind: 'tool'; packageId: string; name: string; tool: AnyTool }
  | { kind: 'prompt'; packageId: string; name: string; prompt: PromptDefinition }
  | { kind: 'agent'; packageId: string; name: string; agent: AgentDefinition };

const REGISTRIES: Kind[] = ['agents', 'prompts', 'tools', 'models', 'handlers', 'hooks'];

/** Checks that a module has the shape of a packed Standard Agent package. */
export function assertPackedExports(value: unknown, from = 'The package'): asserts value is PackedExports {
  const exports = value as Partial<PackedExports> | null;
  const meta = exports?.__meta;
  if (!meta || typeof meta.packageId !== 'string' || !Array.isArray(meta.entryAgents)) {
    throw new RuntimeError(
      'not_a_package',
      `${from} is not a packed Standard Agent package: it has no __meta with a packageId and entryAgents.`,
    );
  }
  for (const kind of REGISTRIES) {
    if (typeof exports?.[kind] !== 'object' || exports[kind] === null) {
      throw new RuntimeError('not_a_package', `${from} is not a packed Standard Agent package: it has no '${kind}' registry.`);
    }
  }
}

export class Registry {
  private readonly packages = new Map<string, PackedExports>();
  private readonly loaded = new Map<string, Promise<unknown>>();
  private readonly hookIds = new Map<string, Promise<Map<string, AnyHook>>>();

  constructor(packages: readonly unknown[]) {
    for (const exports of packages) {
      assertPackedExports(exports);
      const id = exports.__meta.packageId;
      if (this.packages.has(id)) throw new RuntimeError('duplicate_package', `The package '${id}' was given twice.`);
      this.packages.set(id, exports);
    }
  }

  packageIds(): string[] {
    return [...this.packages.keys()];
  }

  package(id: string): PackedExports {
    const found = this.packages.get(id);
    if (!found) throw new RuntimeError('unknown_package', `No package '${id}' is loaded.`);
    return found;
  }

  names(kind: Kind, packageId: string): string[] {
    return Object.keys(this.package(packageId)[kind]);
  }

  /** Loads a definition by its plain name from one package, or returns null. */
  async find<K extends Kind>(kind: K, packageId: string, name: string): Promise<Kinds[K] | null> {
    const registry = this.package(packageId)[kind] as Record<string, () => Promise<Kinds[K]>>;
    if (!Object.hasOwn(registry, name)) return null;
    const key = `${kind}\n${packageId}\n${name}`;
    let loading = this.loaded.get(key) as Promise<Kinds[K]> | undefined;
    if (!loading) {
      loading = registry[name]!();
      this.loaded.set(key, loading);
    }
    return loading;
  }

  async get<K extends Kind>(kind: K, packageId: string, name: string): Promise<Kinds[K]> {
    const found = await this.find(kind, packageId, name);
    if (!found) {
      throw new RuntimeError('unknown_definition', `The package '${packageId}' has no ${kind.slice(0, -1)} named '${name}'.`);
    }
    return found;
  }

  /**
   * Finds the agent to start a thread with. The name is `agent` or
   * `package/agent`. A plain name must match in one package only.
   */
  async resolveEntryAgent(name: string): Promise<{ packageId: string; name: string; agent: AgentDefinition }> {
    const [qualifier, plain] = parseQualifiedName(name);
    if (qualifier) {
      return { packageId: qualifier, name: plain, agent: await this.get('agents', qualifier, plain) };
    }
    const owners = this.packageIds().filter((id) => Object.hasOwn(this.package(id).agents, plain));
    if (owners.length === 0) {
      const known = this.packageIds().flatMap((id) => this.names('agents', id).map((agent) => `${id}/${agent}`));
      throw new RuntimeError('unknown_agent', `No loaded package has an agent named '${plain}'. Loaded agents: ${known.join(', ') || 'none'}.`);
    }
    if (owners.length > 1) {
      throw new RuntimeError('ambiguous_agent', `More than one package has an agent named '${plain}'. Write it as one of: ${owners.map((id) => `${id}/${plain}`).join(', ')}.`);
    }
    return { packageId: owners[0]!, name: plain, agent: await this.get('agents', owners[0]!, plain) };
  }

  /** Finds what a name under a prompt's `tools` means, seen from one package. */
  async resolveCallable(fromPackage: string, name: string): Promise<Callable | null> {
    const [qualifier, plain] = parseQualifiedName(name);
    if (qualifier && qualifier !== fromPackage) {
      // Across packages, only an entry agent is visible.
      if (!this.packages.has(qualifier)) return null;
      if (!this.package(qualifier).__meta.entryAgents.includes(plain)) return null;
      const agent = await this.find('agents', qualifier, plain);
      return agent ? { kind: 'agent', packageId: qualifier, name: plain, agent } : null;
    }
    const tool = await this.find('tools', fromPackage, plain);
    if (tool) return { kind: 'tool', packageId: fromPackage, name: plain, tool };
    const prompt = await this.find('prompts', fromPackage, plain);
    if (prompt) return { kind: 'prompt', packageId: fromPackage, name: plain, prompt };
    const agent = await this.find('agents', fromPackage, plain);
    if (agent) return { kind: 'agent', packageId: fromPackage, name: plain, agent };
    return null;
  }

  /** Finds hooks by the `id` given to defineHook(), which is how definitions refer to them. */
  async hooksById(packageId: string, ids: readonly string[]): Promise<AnyHook[]> {
    if (ids.length === 0) return [];
    let index = this.hookIds.get(packageId);
    if (!index) {
      index = (async () => {
        const byId = new Map<string, AnyHook>();
        for (const name of this.names('hooks', packageId)) {
          const hook = await this.get('hooks', packageId, name);
          byId.set(hook.id, hook);
          if (!byId.has(name)) byId.set(name, hook);
        }
        return byId;
      })();
      this.hookIds.set(packageId, index);
    }
    const byId = await index;
    return ids.map((id) => {
      const hook = byId.get(id);
      if (!hook) throw new RuntimeError('unknown_definition', `The package '${packageId}' has no hook with the id '${id}'.`);
      return hook;
    });
  }
}
