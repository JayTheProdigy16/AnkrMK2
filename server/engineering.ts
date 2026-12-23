/** Targeted tools for coding workers. Commands share the shell's permission and timeout policy. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { inside, fn, runCommand, refusal, type ToolEnv } from './tools.ts';
import type { IsolatedTree } from './teams.ts';

const string = { type: 'string' }, number = { type: 'integer' }, path = string;
const edit = { path, old: string, replacement: string };
export const engineeringTools = [
  fn('edit_file', 'Replace text in an existing file. Copy old text exactly from read_file output, without the `N<tab>` prefix. Fails if it is missing or appears more than once; then re-read those lines.', edit, Object.keys(edit)),
  fn('apply_patch', 'Apply exact replacements in order across files. All matches are checked before writing.', {
    edits: { type: 'array', items: { type: 'object', properties: edit, required: Object.keys(edit) } },
  }, ['edits']),
  fn('search_code', 'Search workspace code for a literal query with ripgrep.', { query: string, path }, ['query']),
  fn('find_symbol', 'Locate code declarations by name.', { query: string, path }, ['query']),
  fn('git_status', 'List changed paths in the repository.', {}),
  fn('git_diff', 'View uncommitted changes against HEAD.', { path }),
  fn('run_tests', 'Run a test or build command and summarize diagnostics.', { command: string, timeout: number }, ['command']),
  fn('validate_file', 'Check a nonempty file. Parse JSON, JSONL and JS/TS syntax by extension. Optional expected text must match exactly.', { path, expected: string }, ['path']),
  fn('start_process', 'Start a command or bash session and return its id. Stopped when this run ends. Timeout in seconds, max 600.', { command: string, timeout: number }, ['command']),
  fn('read_process', 'Read new output and exit state. Optional character offset for replay. If idle, wait for output or exit (wait_ms defaults to 2000, max 30000, 0 to return immediately).', { id: string, offset: number, wait_ms: number }, ['id']),
  fn('send_input', 'Send exact text including a newline when required. Set eof to close input.', { id: string, text: string, eof: { type: 'boolean' } }, ['id', 'text']),
  fn('stop_process', 'Stop a background command and release its handle.', { id: string }, ['id']),
];
export const engineeringNames = new Set(engineeringTools.map(t => t.function.name));

// Aliases through a directory symlink refer to the same file. Canonicalize the
// parent first. Editing or replacing a symlink itself is deliberately refused.
async function identity(root: string, path: string) {
  const target = await inside(root, path);
  const parent = await realpath(dirname(target)).catch(() => dirname(target));
  return join(parent, basename(target));
}

const locked = new Set<string>();
export async function withPaths<T>(root: string, paths: string[], work: () => Promise<T>) {
  const keys = await Promise.all(paths.map(p => identity(root, p)));
  if (keys.some(k => locked.has(k))) throw new Error('Another worker is editing this path. Re-read before retrying.');
  keys.forEach(k => locked.add(k));
  try { return await work(); } finally { keys.forEach(k => locked.delete(k)); }
}

interface Edit { path: string; old: string; replacement: string }
interface Staged { original: string; next: string; temp: string; mode: number; version: string }
const MAX_FILE = 16 << 20;
async function snapshot(target: string) {
  const s = await lstat(target, { bigint: true });
  if (!s.isFile() || s.size > MAX_FILE) throw new Error('Expected a regular file up to 16 MiB');
  return { version: [s.dev, s.ino, s.ctimeNs, s.size].join('/'), mode: Number(s.mode) & 0o777 };
}

async function stage(file: Staged, content: string) {
  await writeFile(file.temp, content, { flag: 'wx', mode: 0o600 });
  await chmod(file.temp, file.mode);
}

/** Why old text did not match once: missing (with a hint when it carries read_file's line numbers) or ambiguous. */
function matchError(path: string, old: string, count: number) {
  if (count > 1) return `Ambiguous: the old text appears ${count} times in ${path}. Include more surrounding lines so it matches exactly once.`;
  const numbered = /^\s*\d+\t/m.test(old);
  return `Missing: the old text is not in ${path}${numbered ? ' (it includes read_file line-number prefixes; leave out the "N<tab>")' : ''}. Re-read those lines and copy the text exactly.`;
}

// Rename is atomic per file. On a late failure, revert only the files we
// published, and never overwrite a concurrent change made after our rename.
async function patch(env: ToolEnv, edits: Edit[]) {
  const files = new Map<string, Staged>();
  const applied: string[] = [];
  let size = 0;
  try {
    for (const e of edits) {
      env.signal.throwIfAborted();
      const target = await identity(env.root, e.path);
      if (!files.has(target)) {
        const meta = await snapshot(target);
        const bytes = await readFile(target);
        if ((size += bytes.length) > 64 << 20) throw new Error('Patch exceeds 64 MiB');
        const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (original.includes('\0')) throw new Error('Expected text');
        files.set(target, { original, next: original, temp: join(dirname(target), '.ankr-' + randomUUID()), ...meta });
      }
      const f = files.get(target)!;
      if (!e.old) throw new Error('Missing old text for ' + e.path);
      const count = f.next.split(e.old).length - 1;
      if (count !== 1) throw new Error(matchError(e.path, e.old, count));
      f.next = f.next.replace(e.old, () => e.replacement);
      if (Buffer.byteLength(f.next) > MAX_FILE) throw new Error('Result exceeds 16 MiB');
    }
    for (const f of files.values()) await stage(f, f.next);
    for (const [target, f] of files) {
      env.signal.throwIfAborted();
      if ((await snapshot(target)).version !== f.version) throw new Error('File changed while editing ' + target);
      await rename(f.temp, target);
      applied.push(target);
    }
    return 'Updated ' + [...new Set(edits.map(e => e.path))].join(', ');
  } catch (e) {
    const skipped = [];
    for (const target of applied.reverse()) {
      const f = files.get(target)!;
      try {
        if (!(await lstat(target)).isFile() || await readFile(target, 'utf8') !== f.next) {
          skipped.push(target);
          continue;
        }
        await stage(f, f.original);
        await rename(f.temp, target);
      } catch { skipped.push(target); }
    }
    if (skipped.length) throw new Error('Patch interrupted. Inspect these files before retrying: ' + skipped.join(', '), { cause: e });
    throw e;
  } finally {
    await Promise.all([...files.values()].map(f => rm(f.temp, { force: true })));
  }
}

export async function validateFile(root: string, path: string, expected?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const p = await inside(root, path);
  const info = await stat(p, { bigint: true });
  if (!info.isFile() || !info.size) throw new Error(path + ' missing or empty');
  if ((expected !== undefined || /\.(?:jsonl?|[cm]?[jt]s)$/i.test(p)) && info.size > 32 << 20)
    throw new Error(path + ' too large for inline validation');
  const bytes = expected !== undefined || /\.jsonl?$/i.test(p) ? await readFile(p, { signal }) : undefined;
  if (expected !== undefined && !bytes!.equals(Buffer.from(expected))) throw new Error(path + ' differs from the expected output');
  if (/\.jsonl?$/i.test(p)) {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/\.jsonl$/i.test(p)) {
      if (!s.trim()) throw new Error('Empty JSONL');
      s.split('\n').forEach((line, i) => {
        if (!line.trim()) return;
        try { JSON.parse(line); } catch (e) { throw new Error(`line ${i + 1}: ${(e as Error).message}`); }
      });
    } else JSON.parse(s);
  } else if (/\.[cm]?[jt]s$/i.test(p)) {
    // Node's --check parses .ts files as JavaScript. Use its TypeScript parser
    // in a bounded subprocess. Neither syntax check executes the file.
    const args = /\.([cm]?ts)$/i.test(p)
      ? ['-e', "require('node:module').stripTypeScriptTypes(require('node:fs').readFileSync(process.argv[1], 'utf8'), { mode: 'transform' })", p]
      : ['--check', p];
    await promisify(execFile)(process.execPath, args, { signal, timeout: 10000, maxBuffer: 65536, env: {} });
  }
  const after = await stat(await inside(root, path), { bigint: true });
  if (info.dev !== after.dev || info.ino !== after.ino || info.ctimeNs !== after.ctimeNs || info.size !== after.size)
    throw new Error(path + ' changed while validating. Check it again.');
  return path + ' valid (' + info.size + ' bytes)';
}

interface Job {
  owner: string;
  ctl: AbortController;
  input?: Writable;
  text: string;
  base: number;
  cursor: number;
  readers: Set<() => void>;
  done?: string;
}
const jobs = new Map<string, Job>();
function notifyReaders(job: Job) {
  for (const reader of job.readers) reader();
}

async function waitForOutput(job: Job, ms: number, signal: AbortSignal) {
  await new Promise<void>(resolve => {
    const wake = () => {
      clearTimeout(timer);
      job.readers.delete(wake);
      signal.removeEventListener('abort', wake);
      job.ctl.signal.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    job.readers.add(wake);
    signal.addEventListener('abort', wake, { once: true });
    job.ctl.signal.addEventListener('abort', wake, { once: true });
  });
  signal.throwIfAborted();
  job.ctl.signal.throwIfAborted();
}

export function closeProcesses(owner: string) {
  for (const [id, j] of jobs) if (j.owner === owner) { j.ctl.abort(); jobs.delete(id); }
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const successful = (result: string) => {
  if (!result.startsWith('exit 0\n')) throw new Error(result.slice(0, 2000));
  return result.slice(7);
};

async function startProcess(owner: string, command: string, timeout: number, env: ToolEnv) {
  // Only processes still running count: an exited one's handle is kept so its output can be read.
  if ([...jobs.values()].filter(j => j.owner === owner && !j.done).length >= 12)
    throw new Error('Process limit reached: 12 are running. Stop one with stop_process.');
  const id = randomUUID(), ctl = new AbortController();
  const j: Job = { owner, ctl, text: '', cursor: 0, base: 0, readers: new Set() };
  jobs.set(id, j);
  let resolve!: (id: string) => void, reject!: (reason: Error) => void;
  const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  const finish = (state: string) => {
    j.done = state;
    notifyReaders(j);
    if (!j.input) {
      jobs.delete(id);
      reject(new Error(state));
    }
  };
  void runCommand({
    ...env,
    signal: AbortSignal.any([env.signal, ctl.signal]),
    interactive: w => { j.input = w; resolve(id); },
    onOutput: s => {
      j.text += s;
      if (j.text.length > 256000) {
        j.base += j.text.length - 256000;
        j.text = j.text.slice(-256000);
      }
      notifyReaders(j);
    },
  }, command, timeout).then(r => finish(r.split('\n')[0]), e => finish('error: ' + e.message));
  return promise;
}

export async function engineering(name: string, a: Record<string, any>, env: ToolEnv & { tree?: IsolatedTree }): Promise<string> {
  env.signal.throwIfAborted();
  if (name === 'validate_file') return validateFile(env.root, a.path, a.expected, env.signal);
  if (name === 'edit_file' || name === 'apply_patch') {
    const edits: Edit[] = name === 'edit_file' ? [a as Edit] : a.edits;
    if (!edits.length || edits.length > 100) throw new Error('Expected 1–100 edits');
    return withPaths(env.root, edits.map(e => e.path), () => patch(env, edits));
  }
  const scoped = { ...env, requireSandbox: env.requireSandbox || env.sandbox !== 'off' };
  if (name === 'git_status' || name === 'git_diff') {
    await lstat(await inside(env.root, '.git')).catch(() => {
      throw new Error('no git repository at the workspace root. For a repository in a subfolder, use run_command with git -C <folder>.');
    });
    const git = 'git --no-optional-locks --literal-pathspecs -c core.fsmonitor=false -c core.untrackedCache=false ';
    const p = relative(env.root, await inside(env.root, a.path ?? '.')) || '.';
    const cmd = name === 'git_status' ? 'status --short' : 'diff --no-ext-diff --no-textconv HEAD -- ' + quote(p);
    if (env.tree && scoped.requireSandbox) {
      // The worker's .git file points into a hidden checkout. Derive the bind
      // only from the daemon's worktree record, never from .git or tool input.
      // Pin the directory across sandbox startup, then close it on every exit.
      const id = basename(env.tree.path);
      const meta = join(env.tree.base, '.git');
      if (env.tree.path !== env.root || !/^[a-f0-9-]{36}$/.test(id) || await realpath(env.root) !== env.root)
        throw new Error('Invalid worker tree');
      const handle = await open(meta, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (await realpath('/proc/self/fd/' + handle.fd) !== meta) throw new Error('Invalid worktree metadata path');
        const args = '--git-dir=/tmp/ankr-git/worktrees/' + id + ' --work-tree=. ';
        return successful(await runCommand({ ...scoped, gitMetadataFd: handle.fd }, git + args + cmd));
      } finally { await handle.close(); }
    }
    return successful(await runCommand(scoped, git + cmd));
  }
  if (name === 'search_code' || name === 'find_symbol') {
    const p = relative(env.root, await inside(env.root, a.path ?? '.')) || '.';
    const sym = name === 'find_symbol';
    if (sym && !/^[a-zA-Z_$][\w$]*$/.test(a.query)) throw new Error('Expected a symbol name');
    const q = sym ? '(class|function|def|const|let|interface|type|fn|enum|struct|func)\\s+' + a.query.replaceAll('$', '\\$') + '\\b' : a.query;
    // The desktop launcher may have a narrower PATH than the terminal.
    const args = '-- ' + quote(q) + ' ' + quote(p);
    const cmd = 'if command -v rg >/dev/null; then rg --no-config --no-follow --max-columns 500 --max-count 60 -n '
      + (sym ? '' : '-F ') + args + '; else grep -rInH --exclude-dir=.git --exclude-dir=.ankr --exclude-dir=node_modules -m 60 '
      + (sym ? '-E ' : '-F ') + args + '; fi';
    const r = await runCommand(scoped, cmd);
    return r.startsWith('exit 1\n') ? 'No matches' : successful(r);
  }
  if (name === 'run_tests') {
    const r = await runCommand(scoped, a.command, a.timeout ?? 120);
    const lines = r.split('\n');
    const errors = lines.filter(l => /error|failed|^not ok|:\d+:\d+/i.test(l)).slice(0, 12).map(l => l.slice(0, 512));
    return errors.length ? lines[0] + '\n' + JSON.stringify({ diagnostics: errors }) + '\n' + lines.slice(1).join('\n') : r;
  }
  const owner = env.owner;
  if (!owner) throw new Error('Missing process owner');
  if (name === 'start_process') return startProcess(owner, a.command, a.timeout ?? 300, scoped);
  const j = jobs.get(a.id);
  if (!j || j.owner !== owner) throw new Error('Unknown process');
  if (name === 'stop_process') { j.ctl.abort(); jobs.delete(a.id); return 'Stopped'; }
  if (name === 'send_input') {
    if (!j.input?.writable || j.done) throw new Error('Process input closed');
    if (env.sandbox === 'off' && refusal(a.text)) throw new Error('Refused input');
    if (j.input.writableLength + Buffer.byteLength(a.text) > 256000) throw new Error('Process input buffer full');
    j.input.write(a.text);
    if (a.eof) j.input.end();
    return 'Sent';
  }
  if (name !== 'read_process') throw new Error('Unknown process action');
  const at = Math.min(j.base + j.text.length, Math.max(0, a.offset ?? j.cursor));
  const wait = Math.min(30000, Math.max(0, a.wait_ms ?? 2000));
  if (wait && !j.done && at === j.base + j.text.length) await waitForOutput(j, wait, env.signal);
  const begin = Math.min(j.text.length, Math.max(0, at - j.base));
  const out = j.text.slice(begin, begin + 12000);
  j.cursor = j.base + begin + out.length;
  return JSON.stringify({ state: j.done ?? 'running', offset: j.cursor, dropped: Math.max(0, j.base - at), more: begin + out.length < j.text.length, output: out });
}
