/**
 * Shared file snapshots are immutable. Every hit still opens the requested file under the
 * caller's own root and compares the opened inode. Visibility of earlier tool results is
 * per run, so a sibling gets the actual text even when it uses the same snapshot.
 */
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { sep } from 'node:path';
import { RESULT_INLINE_MAX, inside } from './tools.ts';

const CACHE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RANGES = 128;
/** One read_file result at most: inside the tool-output limit, with room for its notes. */
const INLINE_CHARS = RESULT_INLINE_MAX - 2_000;
interface Page { lines: string[]; first: number; more: boolean }
interface Snapshot extends Page { version: string; bytes: number }
interface Range { version: string; from: number; to: number; callId: string }
const cache = new Map<string, Snapshot>();
let bytes = 0;
const ranges = new WeakMap<object, Range[]>();

/** A large tool log may be much larger than the daemon's heap. Skip earlier lines
 * in bounded chunks, retaining at most the requested page and one clipped line. */
async function readPage(file: FileHandle, first: number, limit: number, signal?: AbortSignal): Promise<Page> {
  const lines: string[] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf8', { ignoreBOM: true });
  let row = 1, line = '', kept = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer);
    const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: bytesRead > 0 });
    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      if (row >= first) {
        // Keep one character beyond the budget to distinguish a partial line.
        line = (line + text.slice(start, end === -1 ? undefined : end)).slice(0, INLINE_CHARS + 1);
        if (end !== -1 || !bytesRead) {
          lines.push(line);
          kept += line.length + 1;
          line = '';
          if (end !== -1 && (lines.length >= limit || kept >= INLINE_CHARS))
            return { lines, first, more: true };
        }
      }
      if (end === -1) break;
      row++;
      start = end + 1;
    }
    if (!bytesRead) return { lines, first, more: false };
  }
}

async function snapshot(root: string, path: string, first: number, limit: number, signal?: AbortSignal): Promise<Snapshot> {
  signal?.throwIfAborted();
  const target = await inside(root, path);
  const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
    // The inode pins the version across renames. A same-length rewrite also updates ctime.
    const physicalRoot = await realpath(root);
    if (process.platform === 'linux') {
      // Check the descriptor again after open in case a link was changed during path resolution.
      const opened = await realpath('/proc/self/fd/' + file.fd);
      if (!opened.startsWith(physicalRoot + sep)) throw new Error('path escapes the workspace: ' + path);
    }
    const key = physicalRoot + '\0' + info.dev + '/' + info.ino;
    const versionOf = (s: typeof info) => key + '/' + [s.size, s.ctimeNs, s.mtimeNs].join('/');
    const version = versionOf(info);
    const hit = cache.get(key);
    if (hit?.version === version) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const large = info.size > BigInt(MAX_FILE_BYTES);
    const page = large ? await readPage(file, first, limit, signal) :
      { lines: (await file.readFile({ encoding: 'utf8', signal })).split('\n'), first: 1, more: false };
    const after = await file.stat({ bigint: true });
    if (versionOf(after) !== version) throw new Error('File changed while reading, retry: ' + path);
    const entry = { version, ...page, bytes: Number(info.size) * 2 + page.lines.length * 24 + key.length * 2 + 128 };
    if (!large && entry.bytes <= MAX_FILE_BYTES) {
      // Concurrent readers may have already replaced the entry while readFile was pending.
      bytes -= cache.get(key)?.bytes ?? 0;
      cache.delete(key);
      cache.set(key, entry);
      bytes += entry.bytes;
      while (bytes > CACHE_BYTES) {
        const first = cache.keys().next().value!;
        bytes -= cache.get(first)!.bytes;
        cache.delete(first);
      }
    }
    return entry;
  } finally { await file.close(); }
}

export async function readContextFile(
  run: object, root: string, args: Record<string, unknown>, callId: string, visible: (id: string) => boolean,
  signal?: AbortSignal,
) {
  const path = String(args.path ?? '');
  const from = Math.max(1, Math.trunc(Number(args.offset)) || 1);
  const limit = Math.max(1, Math.min(2000, Math.trunc(Number(args.limit)) || 2000));
  const { lines, version, first, more } = await snapshot(root, path, from, limit, signal);
  const lastLine = first + lines.length - 1;
  const to = Math.min(lastLine, from + limit - 1);
  if (from > to) return '(end of file)';
  const history = ranges.get(run) ?? [];
  const shared = history.filter(r => r.version === version && r.from <= to && r.to >= from && visible(r.callId));
  const missing: Array<[number, number]> = [];
  let next = from;
  for (const r of shared.sort((a, b) => a.from - b.from)) {
    if (r.from > next) missing.push([next, r.from - 1]);
    next = Math.max(next, r.to + 1);
  }
  if (next <= to) missing.push([next, to]);
  if (!missing.length) return 'File unchanged since you read it earlier in this task (that result is still above): ' + path +
    (more ? '. Continue with read_file offset=' + (to + 1) + '.' : '. Use it instead of reading it again.');

  // Fill holes on both sides of an earlier read. Only suppress lines actually shown.
  // A clipped very long line is never claimed as complete.
  let body = '';
  const listed: Range[] = [];
  let continuation = to + 1;
  let partial = '';
  for (const [start, end] of missing) {
    let line = start;
    for (; line <= end; line++) {
      const nextLine = (body ? '\n' : '') + line + '\t' + lines[line - first];
      if (body.length + nextLine.length > INLINE_CHARS) {
        continuation = line;
        if (!body) {
          body = nextLine.slice(0, INLINE_CHARS);
          partial = '\n… [line ' + line + ' truncated; use a targeted search for more]';
          continuation++;
        }
        break;
      }
      body += nextLine;
    }
    if (line > start) listed.push({ version, from: start, to: line - 1, callId });
    if (line <= end) break;
  }
  ranges.set(run, [...history, ...listed].slice(-MAX_RANGES));
  const note = shared.length ? '[Previously shown lines omitted. Use the earlier results above.]\n' : '';
  const suffix = more || continuation <= lastLine ?
    '\n… [lines ' + from + '–' + (continuation - 1) + (more ? '' : ' of ' + lastLine) + '; continue with read_file offset=' + continuation + ']' : '';
  return note + body + partial + suffix;
}
