// The parts that need Node: threads kept as files, and packages loaded from
// node_modules or from a folder. Everything else in this package uses
// web-standard APIs only.

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PackedExports } from '@standardagents/spec';

import { RuntimeError } from './errors.js';
import { assertPackedExports } from './registry.js';
import type { ThreadData, ThreadStore } from './store.js';

/** Keeps each thread as one JSON file in a folder. */
export class FileStore implements ThreadStore {
  constructor(private readonly folder: string) {}

  private path(kind: 'threads' | 'users', id: string): string {
    if (!/^[\w.@-]+$/.test(id)) throw new RuntimeError('bad_id', `Not a usable id: ${id}`);
    return join(this.folder, kind, `${id}.json`);
  }

  private async readJson<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  }

  get(id: string): Promise<ThreadData | null> {
    return this.readJson<ThreadData>(this.path('threads', id));
  }

  put(thread: ThreadData): Promise<void> {
    return this.writeJson(this.path('threads', thread.id), thread);
  }

  async delete(id: string): Promise<void> {
    await rm(this.path('threads', id), { force: true });
  }

  async list(): Promise<string[]> {
    try {
      const names = await readdir(join(this.folder, 'threads'));
      return names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
    } catch {
      return [];
    }
  }

  async getUserValue(userId: string, key: string): Promise<unknown> {
    return (await this.readJson<Record<string, unknown>>(this.path('users', userId)))?.[key] ?? null;
  }

  async setUserValue(userId: string, key: string, value: unknown): Promise<void> {
    const values = (await this.readJson<Record<string, unknown>>(this.path('users', userId))) ?? {};
    if (value === null || value === undefined) delete values[key];
    else values[key] = value;
    await this.writeJson(this.path('users', userId), values);
  }

  async listUserValues(userId: string): Promise<Array<{ key: string; value: unknown }>> {
    const values = (await this.readJson<Record<string, unknown>>(this.path('users', userId))) ?? {};
    return Object.entries(values).map(([key, value]) => ({ key, value }));
  }
}

/** The file a package folder's package.json names as its entry for `import`. */
async function entryOfFolder(folder: string): Promise<string | null> {
  let manifest: { exports?: unknown; module?: string; main?: string };
  try {
    manifest = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || value === null) return null;
    const conditions = value as Record<string, unknown>;
    for (const key of ['.', 'node', 'import', 'default']) {
      const found = pick(conditions[key]);
      if (found) return found;
    }
    return null;
  };
  return join(folder, pick(manifest.exports) ?? manifest.module ?? manifest.main ?? 'index.js');
}

async function entryOfPath(path: string): Promise<string | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return null;
  return info.isDirectory() ? entryOfFolder(path) : path;
}

/** Looks in each node_modules folder from `from` upwards, as Node does. */
async function entryOfPackage(name: string, from: string): Promise<string | null> {
  for (let folder = from; ; folder = dirname(folder)) {
    const entry = await entryOfFolder(join(folder, 'node_modules', name));
    if (entry) return entry;
    if (dirname(folder) === folder) return null;
  }
}

/**
 * Loads a packed Standard Agent package. `specifier` is a package name, found
 * from `from` the way Node finds any package, or a path to a package folder
 * or to its entry file.
 */
export async function loadPackage(specifier: string, from: string = process.cwd()): Promise<PackedExports> {
  const looksLikePath = specifier.startsWith('.') || isAbsolute(specifier);
  const entry = looksLikePath ? await entryOfPath(resolve(from, specifier)) : await entryOfPackage(specifier, resolve(from));
  if (!entry) {
    throw new RuntimeError(
      'package_not_found',
      looksLikePath
        ? `There is no package at ${resolve(from, specifier)}.`
        : `The package '${specifier}' is not installed where ${resolve(from)} can find it. Install it with: npm install ${specifier}`,
    );
  }
  const module: unknown = await import(pathToFileURL(entry).href);
  assertPackedExports(module, `'${specifier}'`);
  return module;
}
