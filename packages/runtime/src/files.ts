// A thread's file system. It lives inside the thread's record, as a map from
// a path to a file, so it needs no disk and goes wherever the record goes.

import type {
  FileChunk,
  FileRecord,
  FileStats,
  FindResult,
  GrepResult,
  ReaddirResult,
  WriteFileOptions,
} from '@cintelisai/agent-spec';

import { RuntimeError } from './errors.js';
import type { StoredFile, ThreadData } from './store.js';
import { fromBase64, fromUtf8, nowMicros, toBase64, utf8 } from './util.js';

const STORAGE = 'thread';
const CHUNK_BYTES = 1024 * 1024;

/** Makes a path absolute and plain: `/a/b`. Refuses `..`. */
export function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of String(path).replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new RuntimeError('bad_path', `A path cannot contain '..': ${path}`);
    parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function parentOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at <= 0 ? '/' : path.slice(0, at);
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function toRecord(file: StoredFile): FileRecord {
  const { data: _data, ...rest } = file;
  return { ...rest, storage: STORAGE };
}

/** Turns a glob with `*`, `**` and `?` into a pattern for a whole path. */
function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at]!;
    if (char === '*') {
      if (glob[at + 1] === '*') {
        source += '.*';
        at += 1;
        if (glob[at + 1] === '/') at += 1;
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^/?${source}$`);
}

export class ThreadFiles {
  constructor(private readonly thread: ThreadData) {}

  private ensureFolders(path: string): void {
    const parent = parentOf(path);
    if (parent === '/' || this.thread.files[parent]) return;
    this.ensureFolders(parent);
    const now = nowMicros();
    this.thread.files[parent] = {
      path: parent,
      name: nameOf(parent),
      mimeType: 'inode/directory',
      size: 0,
      isDirectory: true,
      createdAt: now,
      updatedAt: now,
    };
  }

  write(path: string, data: ArrayBuffer | Uint8Array | string, mimeType: string, options: WriteFileOptions = {}): FileRecord {
    const at = normalizePath(path);
    if (at === '/') throw new RuntimeError('bad_path', 'A file needs a name.');
    if (this.thread.files[at]?.isDirectory) throw new RuntimeError('bad_path', `${at} is a folder.`);
    const bytes = typeof data === 'string' ? utf8(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
    this.ensureFolders(at);
    const now = nowMicros();
    const file: StoredFile = {
      path: at,
      name: nameOf(at),
      mimeType,
      size: bytes.length,
      isDirectory: false,
      data: toBase64(bytes),
      createdAt: this.thread.files[at]?.createdAt ?? now,
      updatedAt: now,
    };
    if (options.metadata) file.metadata = options.metadata;
    if (options.width !== undefined) file.width = options.width;
    if (options.height !== undefined) file.height = options.height;
    this.thread.files[at] = file;
    return toRecord(file);
  }

  readBytes(path: string): Uint8Array | null {
    const file = this.thread.files[normalizePath(path)];
    return file && !file.isDirectory ? fromBase64(file.data ?? '') : null;
  }

  read(path: string): ArrayBuffer | null {
    const bytes = this.readBytes(path);
    return bytes ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) : null;
  }

  async *readStream(path: string, signal?: AbortSignal): AsyncIterable<FileChunk> {
    const bytes = this.readBytes(path) ?? new Uint8Array();
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    for (let index = 0; index < total; index += 1) {
      signal?.throwIfAborted();
      yield { data: bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES), index, totalChunks: total, isLast: index === total - 1 };
    }
  }

  stat(path: string): FileRecord | null {
    const file = this.thread.files[normalizePath(path)];
    return file ? toRecord(file) : null;
  }

  readdir(path: string): ReaddirResult {
    const folder = normalizePath(path);
    const entries = Object.values(this.thread.files)
      .filter((file) => parentOf(file.path) === folder)
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(toRecord);
    return { entries };
  }

  unlink(path: string): void {
    const at = normalizePath(path);
    if (this.thread.files[at]?.isDirectory) throw new RuntimeError('bad_path', `${at} is a folder. Use rmdirFile.`);
    delete this.thread.files[at];
  }

  mkdir(path: string): FileRecord {
    const at = normalizePath(path);
    const existing = this.thread.files[at];
    if (existing && !existing.isDirectory) throw new RuntimeError('bad_path', `${at} is a file.`);
    if (!existing) this.ensureFolders(`${at}/x`);
    return toRecord(this.thread.files[at]!);
  }

  rmdir(path: string): void {
    const at = normalizePath(path);
    if (Object.keys(this.thread.files).some((other) => other.startsWith(`${at}/`))) {
      throw new RuntimeError('bad_path', `${at} is not empty.`);
    }
    delete this.thread.files[at];
  }

  move(source: string, destination: string): FileRecord {
    const from = normalizePath(source);
    const to = normalizePath(destination);
    if (!this.thread.files[from]) throw new RuntimeError('bad_path', `${from} does not exist.`);
    if (this.thread.files[to]) throw new RuntimeError('bad_path', `${to} already exists.`);
    if (to.startsWith(`${from}/`)) throw new RuntimeError('bad_path', 'A folder cannot move into itself.');
    this.ensureFolders(to);
    const now = nowMicros();
    for (const path of Object.keys(this.thread.files)) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const moved = to + path.slice(from.length);
      this.thread.files[moved] = { ...this.thread.files[path]!, path: moved, name: nameOf(moved), updatedAt: now };
      delete this.thread.files[path];
    }
    return toRecord(this.thread.files[to]!);
  }

  rename(path: string, newName: string): FileRecord {
    if (newName.includes('/') || newName.includes('\\')) throw new RuntimeError('bad_path', 'A new name cannot contain a slash.');
    const from = normalizePath(path);
    return this.move(from, `${parentOf(from) === '/' ? '' : parentOf(from)}/${newName}`);
  }

  stats(): FileStats {
    const files = Object.values(this.thread.files);
    return {
      fileCount: files.filter((file) => !file.isDirectory).length,
      directoryCount: files.filter((file) => file.isDirectory).length,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
    };
  }

  grep(pattern: string): GrepResult[] {
    const expression = new RegExp(pattern);
    const results: GrepResult[] = [];
    for (const file of Object.values(this.thread.files)) {
      if (file.isDirectory) continue;
      const textual = file.mimeType.startsWith('text/') || /json|xml|javascript|yaml|svg/.test(file.mimeType);
      if (!textual) continue;
      const matches = fromUtf8(fromBase64(file.data ?? ''))
        .split('\n')
        .map((content, index) => ({ line: index + 1, content }))
        .filter((line) => expression.test(line.content));
      if (matches.length > 0) results.push({ path: file.path, matches });
    }
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  find(pattern: string): FindResult {
    const expression = globToRegExp(pattern);
    return {
      paths: Object.keys(this.thread.files)
        .filter((path) => expression.test(path) || expression.test(path.slice(1)))
        .sort(),
    };
  }
}
