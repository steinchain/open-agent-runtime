// What a thread is on disk, and where it is kept.
//
// A thread is one JSON-serialisable record. A store reads and writes whole
// records. That is simple enough to put behind any storage: memory here, a
// folder of files in ./node.ts, a Durable Object or a database later.

import type { EnvValueType, Message, ThreadStatus } from '@cintelisai/agent-spec';

/** A file or a folder in a thread's file system. */
export interface StoredFile {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  isDirectory: boolean;
  /** The bytes, in base64. Absent for a folder. */
  data?: string;
  metadata?: Record<string, unknown>;
  width?: number;
  height?: number;
  createdAt: number;
  updatedAt: number;
}

/** Everything the runtime keeps about one thread. */
export interface ThreadData {
  id: string;
  /** The agent's name, without its package. */
  agent: string;
  /** The package the agent came from. */
  packageId: string;
  userId: string | null;
  createdAt: number;
  terminated: number | null;
  /** The thread that started this one as a tool call, if any. */
  parentId: string | null;
  arguments: Record<string, unknown>;
  env: Record<string, { value: string; type: EnvValueType }>;
  values: Record<string, unknown>;
  messages: Message[];
  files: Record<string, StoredFile>;
  status: ThreadStatus;
}

export interface ThreadStore {
  get(id: string): Promise<ThreadData | null>;
  put(thread: ThreadData): Promise<void>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>;
  getUserValue(userId: string, key: string): Promise<unknown>;
  setUserValue(userId: string, key: string, value: unknown): Promise<void>;
  listUserValues(userId: string): Promise<Array<{ key: string; value: unknown }>>;
}

/** Keeps threads in memory. They are gone when the process ends. */
export class MemoryStore implements ThreadStore {
  private readonly threads = new Map<string, string>();
  private readonly users = new Map<string, Map<string, unknown>>();

  async get(id: string): Promise<ThreadData | null> {
    const found = this.threads.get(id);
    return found ? (JSON.parse(found) as ThreadData) : null;
  }

  async put(thread: ThreadData): Promise<void> {
    // Stored as text, so that a caller cannot change a stored thread by
    // holding on to the object, and so that anything not serialisable fails here.
    this.threads.set(thread.id, JSON.stringify(thread));
  }

  async delete(id: string): Promise<void> {
    this.threads.delete(id);
  }

  async list(): Promise<string[]> {
    return [...this.threads.keys()];
  }

  async getUserValue(userId: string, key: string): Promise<unknown> {
    return this.users.get(userId)?.get(key) ?? null;
  }

  async setUserValue(userId: string, key: string, value: unknown): Promise<void> {
    const values = this.users.get(userId) ?? new Map<string, unknown>();
    if (value === null || value === undefined) values.delete(key);
    else values.set(key, value);
    this.users.set(userId, values);
  }

  async listUserValues(userId: string): Promise<Array<{ key: string; value: unknown }>> {
    return [...(this.users.get(userId) ?? [])].map(([key, value]) => ({ key, value }));
  }
}
