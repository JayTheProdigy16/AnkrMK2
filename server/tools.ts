/**
 * Agent tools, executed on the node. Files and commands are confined to the run's workspace
 * folder; commands run in a bubblewrap sandbox (when available) that hides the rest of $HOME.
 */
import { spawn, execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { nodeSearch, type SearchConfig } from './websearch.ts';

export interface ToolEnv {
  /** Absolute workspace folder (created on demand). */
  root: string;
  /** SearXNG base URLs, tried in order. */
  searxng: string[];
  /** Built-in metasearch settings (node.json "search"). Unset: the default engines, SearXNG as fallback. */
  search?: SearchConfig;
  signal: AbortSignal;
  /** Let run_command use the network. Off by default: with it on, commands can also reach this
   *  machine's own services (the node API, engines) and the LAN, which fetch_url refuses. */
  commandNetwork?: boolean;
  /** "off": run_command runs directly on this machine as the user (sudo, real home). Default: the bubblewrap sandbox. */
  sandbox?: 'workspace' | 'off';
  /** Never fall back to the host if a task requires offline execution. */
  requireSandbox?: boolean;
  /** Pinned parent Git directory for a managed worktree's status/diff invocation only. */
  gitMetadataFd?: number;
  /** Receives command output as it arrives (the live view of a running command). */
  onOutput?: (text: string) => void;
  owner?: string;
  interactive?: (input: import('node:stream').Writable) => void;
}

const CAP = 15_000;
const cap = (s: string, n = CAP) => (s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s);

export const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const str = (description?: string) => description ? { type: 'string', description } : { type: 'string' };
const int = (description: string) => ({ type: 'integer', description });
const bool = (description: string) => ({ type: 'boolean', description });
const STATUS = { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'failed'] };

export const BASE_TOOLS = [
  fn('web_search', 'Search the web for titles, URLs and snippets.', { query: str(), count: int('Results, default 8') }, ['query']),
  fn('fetch_url', 'Read a public HTTP(S) page or file in 12k-character pages. Private addresses blocked.', { url: str(), offset: int('Character offset, default 0') }, ['url']),
  fn('list_files', 'List workspace files up to three levels deep.', { path: str('Folder, default "."') }),
  fn('read_file', 'Read workspace text as N<tab>line. Follow the continuation offset for long files.', { path: str(), offset: int('First line, 1-based'), limit: int('Lines, default and max 2000') }, ['path']),
  fn('write_file', 'Create or overwrite a workspace file, creating missing folders. Split large writes into chunks.', { path: str(), content: str(), append: bool('Append subsequent chunks, default false') }, ['path', 'content']),
  fn('run_command', 'Run bash from the workspace under the stated host and network limits.', { command: str(), timeout: int('Seconds, default 60, max 600') }, ['command']),
];

/** Agents (orchestrator and subagents) can ask the user; reviewers can't. */
export const ASK_TOOL = fn('ask_user', 'Ask one specific question for a blocking decision, missing information or a requested questionnaire. Do not reconfirm authorized work. If skipped, state your assumption and proceed.', {
  question: str('Short, specific question'),
  options: { type: 'array', items: { type: 'string' }, description: '2-5 choices. Omit for free text.' },
  multi_select: bool('True for compatible choices, false for mutually exclusive ones'),
  context: str('Why the choice matters'),
}, ['question']);

// Keep the advertised limits in sync with dispatch.
export const SUB_DEFAULT_STEPS = 12;
export const SUB_MAX_STEPS = 40;
export const BRIEF_MAX = 6000;

export const ORCHESTRATOR_TOOLS = [
  ...BASE_TOOLS,
  ASK_TOOL,
  fn('spawn_subagent', 'Delegate a self-contained task and receive a report. Batch independent calls for parallel work. Workers cannot delegate.', {
    profile: { type: 'string', enum: ['explorer', 'researcher', 'implementer', 'debugger', 'tester', 'reviewer', 'operator'], description: 'Explorer, researcher and reviewer are read-only.' },
    context: { type: 'string', enum: ['fresh', 'selective', 'fork'], description: 'Omit to reuse unchanged file reads. Choose fresh, recent tool excerpts (selective), or parent history (fork).' },
    deliverables: { type: 'array', items: { type: 'string' }, description: 'Required output paths relative to worker directory. One owner per path. Checked before acceptance.' },
    isolated: bool('Native team mode only. Use a clean detached Git worktree for later integration.'),
    title: str('2-5 words'),
    task: str(`Goal, relevant hosts/paths, constraints, output and proof of completion. Keep under ${BRIEF_MAX} characters.`),
    background: bool('Default true. Set false only if the reply depends entirely on this result.'),
    steps: int(`Step budget, default ${SUB_DEFAULT_STEPS}, max ${SUB_MAX_STEPS}`),
    task_id: str('Link to this task-list item for automatic status updates'),
    review: bool('QC with one revision round. Defaults on except adaptive explorer/researcher without review criteria.'),
    review_criteria: str('Reviewer-only checks such as expected values or hidden tests'),
    worker: { type: 'string', enum: ['ankr', 'claude', 'codex'], description: 'Default ankr (local). Paid claude or codex ONLY when the user explicitly asked for that worker by name in this conversation.' },
    cwd: str('Absolute or workspace-relative directory. Defaults to workspace.'),
    tier: { type: 'string', enum: ['light', 'capable'], description: 'Native engine tier. Default light unless routing overrides it.' },
    resume: str('Finished worker id. Continue its session with task as follow-up. Retains worker, tier and directory.'),
  }, ['title', 'task']),
  fn('set_tasks', 'Replace the entire persistent task list.', {
    tasks: { type: 'array', items: { type: 'object', properties: { id: str('Short stable id'), title: str('One-line outcome'), status: STATUS, priority: int('-10 to 10, higher starts first'), note: str('Owner, blocker or result'), after: { type: 'array', items: { type: 'string' }, description: 'Prerequisite task ids' } }, required: ['title'] } },
  }, ['tasks']),
  fn('add_tasks', 'Append tasks without changing existing ones.', {
    tasks: { type: 'array', items: { type: 'object', properties: { id: str('New stable id'), title: str('One-line outcome'), priority: int('-10 to 10'), note: str(), after: { type: 'array', items: { type: 'string' }, description: 'Prerequisite task ids' } }, required: ['title'] } },
  }, ['tasks']),
  fn('update_task', 'Update one task. Mark done only after verification.', { id: str(), status: STATUS, priority: int('-10 to 10'), note: str('Progress or blocker'), title: str() }, ['id']),
  fn('publish_report', 'Show a finished Markdown report beside chat and save it under reports/.', { title: str(), markdown: str('Full report') }, ['title', 'markdown']),
];

/** This machine's desktop, through the node's Cua Driver session (offered only when node.json has a desktop block). */
export const DESKTOP_TOOL = fn('desktop', "See and use this machine's real application windows, the way a person does: look at a window (you get its screenshot and its controls), act once (click, type, key, hotkey, scroll, drag), and every act returns the window as it is afterwards, so check it did what you meant before the next one. Keys first: when a keyboard shortcut does the step (close a tab ctrl+w, address bar ctrl+l, save ctrl+s), use hotkey, not a click. To click, prefer element_token from the latest look (look with query finds a control by name in the whole window). Else x/y in the latest screenshot, in the units its heading states; for a small target (a tab's ×, an icon) zoom on it first and click with zoomed: true. open starts an app or opens a URL. show decides where the user watches: on Ankr's stage (inside its fullscreen, the default) or out on the real desktop. status says what works; if it or act says input is unavailable, stop and tell the user; never work around it.", {
  op: { type: 'string', enum: ['status', 'windows', 'look', 'zoom', 'act', 'screen', 'open', 'show'], description: 'windows lists windows; look shows one (screenshot + controls); zoom magnifies a region of its latest screenshot (x, y to to_x, to_y) for aiming; act sends one input and shows the result; screen shows the whole display; open launches app or url; show puts the user where they should watch (where)' },
  window: str('"pid:window_id" from op windows (look, act; show: the window to put in front, default the last one you used)'),
  where: { type: 'string', enum: ['stage', 'desktop'], description: 'show: "desktop" takes the user out of Ankr\'s fullscreen to the real desktop, the window in front; "stage" brings them back into Ankr with the window on its stage' },
  query: str('look: only controls matching this text'),
  action: { type: 'string', enum: ['click', 'type', 'key', 'hotkey', 'scroll', 'drag'], description: 'act only' },
  element_token: str('act: a control from the latest look, "<snapshot>:<row>" (preferred over x/y)'),
  x: int('act: x in the latest screenshot of the window, in the units its heading states (or in the zoom picture with zoomed); zoom: left of the region'), y: int('act: y in it; zoom: top of the region'),
  to_x: int('act drag: end x; zoom: right of the region'), to_y: int('act drag: end y; zoom: bottom of the region'),
  zoomed: { type: 'boolean', description: 'act click/type: x/y are pixels in the latest zoom picture of this window' },
  button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'act click: default left' },
  count: int('act click: 2 for a double click, 3 to select a paragraph'),
  text: str('act type: the text (clicks element_token or x/y first when given)'),
  enter: { type: 'boolean', description: 'act type: press Return after typing' },
  replace: { type: 'boolean', description: 'act type: replace the current text of the field instead of inserting at the cursor' },
  key: str('act key: e.g. Return, Escape, Tab, Down, or a chord like ctrl+l'),
  keys: { type: 'array', items: { type: 'string' }, description: 'act hotkey: e.g. ["ctrl","t"]' },
  direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: int('act scroll: notches (default 5)'),
  app: str('open: an app name or command, e.g. "kcalc", "dolphin"'), url: str('open: a URL for the default browser'),
}, ['op']);

/** Tools a QC reviewer gets: inspect and run, nothing that publishes or delegates. */
export const REVIEW_TOOLS = BASE_TOOLS.filter((t) => ['list_files', 'read_file', 'run_command', 'fetch_url'].includes(t.function.name));

/**
 * Tools that may run concurrently with their neighbours in one turn. Everything else (writes,
 * commands, task-list edits, reports) runs one at a time in the order the model called them, so
 * two writes to one path can't race. Subagents are independent by contract and run in parallel.
 */
export const CONCURRENT = new Set(['search_code', 'find_symbol', 'validate_file', 'git_status', 'git_diff', 'web_search', 'fetch_url', 'list_files', 'read_file', 'spawn_subagent', 'memory_read', 'memory_search', 'chats_search', 'chat_read']);

// ───────── paths ─────────

/** Resolve a workspace-relative path, refusing anything (including symlinks) that leaves the workspace. */
export async function inside(root: string, p = '.'): Promise<string> {
  const target = resolve(root, p);
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`path escapes the workspace: ${p}`);
  const realRoot = await realpath(root);
  // Only missing paths may fall back to an ancestor. A dangling link can create a file
  // outside the workspace if a write follows it, so never treat it as missing.
  let probe = target;
  for (;;) {
    try { await lstat(probe); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || probe === root) throw e;
      probe = dirname(probe);
    }
  }
  const physical = await realpath(probe);
  if (physical !== realRoot && !physical.startsWith(realRoot + sep)) throw new Error(`path escapes the workspace: ${p}`);
  return target;
}

// ───────── web ─────────

/** An IPv6 address as its eight 16-bit groups (an embedded dotted quad included), or undefined. */
function v6Groups(ip: string): number[] | undefined {
  let l = ip.toLowerCase().replace(/%.*$/, '');
  const quad = l.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number);
    if ([a, b, c, d].some((x) => x > 255)) return undefined;
    l = `${l.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = l.split('::');
  if (halves.length > 2) return undefined;
  const part = (h: string) => (h ? h.split(':') : []);
  const head = part(halves[0]), tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array(fill).fill('0'), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : undefined;
}

/** Not on the public internet: this machine, private networks, the tailnet, link-local, multicast,
 *  reserved ranges, and IPv4 written in IPv6 forms (mapped, compatible, NAT64, 6to4). Unparseable: private. */
function privateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const g = v6Groups(ip);
    if (!g) return true;
    const v4 = (hi: number, lo: number) => privateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
    if (zero(0, 5) && g[5] === 0xffff) return v4(g[6], g[7]); // ::ffff:a.b.c.d
    if (zero(0, 6)) return v4(g[6], g[7]); // ::a.b.c.d, ::1, ::
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4(g[6], g[7]); // NAT64
    if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4
    return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
  }
  const n = ip.split('.').map(Number);
  if (n.length !== 4 || n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = n;
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** Agents may only reach the public internet: not this machine, the LAN or the tailnet. */
async function assertPublic(url: URL) {
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http(s) URLs');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : (await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, no) => setTimeout(() => no(new Error(`DNS lookup for ${host} timed out`)), 8000).unref()),
  ])).map((a) => a.address);
  if (ips.some(privateIp)) throw new Error(`refusing to fetch a private address (${url.hostname})`);
}

/** "&#x1F600;" / "&#65;" → the character; a malformed or out-of-range one stays as written. */
function codePoint(e: string, raw: string) {
  const hex = e[1] === 'x' || e[1] === 'X';
  const n = parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10);
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : raw;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…' };

export function htmlToText(html: string) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
  const main = html.match(/<(main|article)[\s\S]*?<\/\1>/i)?.[0] ?? html;
  const text = main
    .replace(/<(script|style|noscript|svg|head|nav|footer|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(p|div|br|li|h[1-6]|tr|section|article|blockquote|pre)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) =>
      e[0] === '#' ? codePoint(e, m) : ENTITIES[e.toLowerCase()] ?? m)
    .replace(/[ \t\f\r]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
  return (title ? `# ${title}\n\n` : '') + text;
}

interface Doc { url: string; text: string; etag?: string; lastModified?: string; at: number }
/** Recently fetched documents, so paging through one (offset) doesn't refetch it. */
const docCache = new Map<string, Doc>();
const DOC_TTL_MS = 60_000;
const PAGE = 12_000;

/**
 * Fetch a document's full readable text. Fresh copies (under a minute old) come from the cache;
 * older ones are revalidated with If-None-Match / If-Modified-Since when the server gave a validator.
 */
async function fetchDoc(raw: string, signal: AbortSignal): Promise<Doc | string> {
  const key = new URL(raw).href;
  const old = docCache.get(key);
  if (old && Date.now() - old.at < DOC_TTL_MS) return old;
  let url = new URL(raw);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(url);
    const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Ankr agent)' };
    if (hop === 0 && old?.etag) headers['If-None-Match'] = old.etag;
    else if (hop === 0 && old?.lastModified) headers['If-Modified-Since'] = old.lastModified;
    const once = () => fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), headers });
    // One retry for a dropped connection or a timeout (not for the caller stopping).
    const r = await once().catch(async (e) => {
      if (signal.aborted) throw e;
      await new Promise((ok) => setTimeout(ok, 1500));
      return once();
    });
    if (r.status === 304 && old) { await r.body?.cancel(); old.at = Date.now(); return old; }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { await r.body?.cancel(); url = new URL(r.headers.get('location')!, url); continue; }
    const type = r.headers.get('content-type') ?? '';
    // Not text: said from the headers, without downloading it (a PDF or an archive can be large).
    if (r.ok && type && !/text|json|xml|javascript/.test(type)) {
      await r.body?.cancel();
      const length = r.headers.get('content-length');
      return `${url} is ${type}${length ? ` (${length} bytes)` : ''}; not text.`;
    }
    // An error page is only quoted in part, so only a part of it is read.
    const limit = r.ok ? 3 << 20 : 64 << 10;
    const reader = r.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0, truncated = false;
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      chunks.push(value);
      if (size > limit) { truncated = true; await reader.cancel(); break; }
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if (!r.ok) return `HTTP ${r.status} from ${url}\n${cap(body, 500)}`;
    const text = /html/.test(type) ? htmlToText(body) : body;
    const doc: Doc = {
      url: url.href, text: truncated ? `${text}\n\n[Only the first 3 MB of this document were downloaded; the rest is not here.]` : text, at: Date.now(),
      etag: r.headers.get('etag') ?? undefined, lastModified: r.headers.get('last-modified') ?? undefined,
    };
    docCache.delete(key);
    docCache.set(key, doc);
    while (docCache.size > 16) docCache.delete(docCache.keys().next().value!);
    return doc;
  }
  throw new Error('too many redirects');
}

async function fetchUrl(raw: string, signal: AbortSignal, offset = 0) {
  const doc = await fetchDoc(raw, signal);
  if (typeof doc === 'string') return doc;
  const total = doc.text.length;
  const from = Math.max(0, Math.min(offset, total));
  // End the page at a paragraph or line break when one is near, so pages don't cut mid-sentence.
  let to = Math.min(total, from + PAGE);
  if (to < total) {
    const brk = Math.max(doc.text.lastIndexOf('\n\n', to), doc.text.lastIndexOf('\n', to));
    if (brk > from + PAGE * 0.7) to = brk;
  }
  const page = doc.text.slice(from, to);
  if (from === 0 && to === total) return page || '(empty document)';
  const more = to < total ? `; for more, call fetch_url with offset=${to}` : '; end of document';
  return `[${doc.url} · characters ${from}–${to} of ${total}${more}]\n\n${page}`;
}

/**
 * web_search: the node's built-in metasearch (websearch.ts) over several keyless engines, with
 * SearXNG as an extra source or fallback. Degradation is reported, never hidden: the result says
 * which engines answered and why the others didn't.
 */
function webSearch(env: ToolEnv, query: string, count = 8) {
  return nodeSearch.search(query, count, env.signal, { ...env.search, searxngUrls: env.searxng });
}

// ───────── files ─────────

async function listFiles(root: string, p = '.') {
  const base = await inside(root, p);
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules').sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= 300) return;
      const full = join(dir, e.name);
      const rel = relative(root, full);
      if (e.isDirectory()) { out.push(`${rel}/`); if (depth < 3) await walk(full, depth + 1); }
      else {
        const st = await inside(root, full).then(file => stat(file)).catch(() => null);
        out.push(st ? `${rel}  (${st.size} B)` : `${rel}  (unreadable: broken link or no permission)`);
      }
    }
  };
  await walk(base, 1);
  return out.length ? out.join('\n') : '(empty)';
}

async function readText(root: string, p: string, offset = 1, limit = 400) {
  const lines = (await readFile(await inside(root, p), 'utf8')).split('\n');
  return formatReadLines(lines, offset, limit);
}

export function formatReadLines(lines: string[], offset = 1, limit = 400) {
  const start = Math.max(1, offset);
  const slice = lines.slice(start - 1, start - 1 + Math.min(limit, 2000));
  const end = start - 1 + slice.length;
  let body = slice.map((l, i) => `${start + i}\t${l}`).join('\n');
  let shownTo = end;
  if (body.length > CAP) {
    // Cut at a line boundary, so the continuation offset is exact.
    const cut = body.lastIndexOf('\n', CAP);
    body = body.slice(0, cut > 0 ? cut : CAP);
    shownTo = start - 1 + body.split('\n').length;
  }
  return shownTo < lines.length ? `${body}\n… [lines ${start}–${shownTo} of ${lines.length}; continue with read_file offset=${shownTo + 1}]` : body;
}

async function writeText(root: string, p: string, content: string, append = false) {
  const target = await inside(root, p);
  await mkdir(dirname(target), { recursive: true });
  // Validate the opened file before truncating it. O_NOFOLLOW protects a final
  // symlink swapped in between validation and open. Never mutate a shared inode.
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(target, append ? flags | constants.O_APPEND : flags);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1) throw new Error('Expected a regular file without hard links');
    // A folder on the way may have been swapped for a symlink after inside() checked the path (a
    // racing process): check where the opened file really is before writing to it.
    if (process.platform === 'linux') {
      const realRoot = await realpath(root), opened = await realpath(`/proc/self/fd/${file.fd}`);
      if (opened !== realRoot && !opened.startsWith(realRoot + sep)) throw new Error(`path escapes the workspace: ${p}`);
    }
    if (!append) await file.truncate(0);
    await file.writeFile(content);
    if (append) return `appended ${Buffer.byteLength(content)} bytes to ${relative(root, target)} (now ${(await file.stat()).size} bytes)`;
  } finally {
    await file.close();
  }
  return `wrote ${relative(root, target)} (${Buffer.byteLength(content)} bytes)`;
}

/** Content hash of a workspace file, or null if it can't be read (missing, a folder, outside). */
export async function fileDigest(root: string, p: string): Promise<string | null> {
  try {
    return createHash('sha1').update(await readFile(await inside(root, p))).digest('hex');
  } catch {
    return null;
  }
}

// ───────── oversized results ─────────

/** Results longer than this are saved to a file; the model gets the path and a preview. */
export const RESULT_INLINE_MAX = 30_000;
const PREVIEW = 20_000;
const RESULTS_KEEP_MS = 7 * 24 * 3600_000;
const swept = new Map<string, number>();

/** Delete result folders older than a week (at most once an hour per store). */
async function sweepResults(store: string) {
  if (Date.now() - (swept.get(store) ?? 0) < 3600_000) return;
  swept.set(store, Date.now());
  const dir = store;
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, e.name);
    const st = await lstat(full).catch(() => null);
    if (st && Date.now() - st.mtimeMs > RESULTS_KEEP_MS) await rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64) || 'result';

/**
 * Keep a long tool result out of the context without losing it: the full text goes to
 * <store>/<bucket>/ (Ankr's tool-results folder, outside every workspace, so nothing lands in the
 * user's files), and the model gets its absolute path, which read_file accepts, plus the start and
 * end (`headShare` of the preview from the start; command output keeps more of the end, where errors
 * are). Short results come back unchanged. If saving fails, the result is cut to a preview anyway.
 */
export async function offloadResult(store: string, bucket: string, id: string, text: string, headShare = 0.4): Promise<string> {
  if (text.length <= RESULT_INLINE_MAX) return text;
  let where: string;
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    const dir = await inside(store, fileSafe(bucket).replace(/^\.+$/, 'result'));
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${Date.now().toString(36)}-${fileSafe(id)}.txt`);
    await writeFile(file, text, { flag: 'wx', mode: 0o600 });
    void sweepResults(store);
    where = `The complete output is saved at ${file}: read the parts you need with read_file and that path (offset/limit are line numbers).`;
  } catch (e) {
    where = `It could not be saved (${(e as Error).message}).`;
  }
  // Cut at line breaks near the budget, so the preview doesn't start or end mid-line.
  let headEnd = Math.floor(PREVIEW * headShare);
  const nl = text.lastIndexOf('\n', headEnd);
  if (nl > headEnd * 0.7) headEnd = nl;
  let tailStart = text.length - (PREVIEW - headEnd);
  const nl2 = text.indexOf('\n', tailStart);
  if (nl2 !== -1 && nl2 - tailStart < 0.3 * (text.length - tailStart)) tailStart = nl2 + 1;
  const lines = text.split('\n').length;
  return `[Output too long to show in full: ${text.length} characters, ${lines} lines. ${where} Preview of the start and end:]\n\n${text.slice(0, headEnd)}\n\n… [${tailStart - headEnd} characters omitted] …\n\n${text.slice(tailStart)}`;
}

// ───────── commands ─────────

const bubblewrap = process.env.ANKR_BWRAP || 'bwrap';
/** /run/user/<uid> holds the session bus, keyring, gpg and ssh agents; the Docker socket is root on
 *  this machine. Read-only binds don't stop a process connecting to a socket, so these are covered. */
const SESSION_MASKS = [
  ...(existsSync('/run/user') ? ['--tmpfs', '/run/user'] : []),
  ...['/run/docker.sock', '/run/podman/podman.sock'].filter((f) => existsSync(f)).flatMap((f) => ['--ro-bind', '/dev/null', f]),
];
/**
 * Is the bubblewrap sandbox usable? A success is kept; a failure is checked again after
 * BWRAP_RETRY_MS. A probe that failed once (it timed out while the machine was still busy starting
 * up, say) must not leave every command of every later job refused until ankrd restarts.
 */
const BWRAP_RETRY_MS = 30_000;
let bwrapOk = false;
let bwrapCheckedAt = 0;
function hasBwrap() {
  if (bwrapOk || Date.now() - bwrapCheckedAt < BWRAP_RETRY_MS) return bwrapOk;
  bwrapCheckedAt = Date.now();
  try { execFileSync(bubblewrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--', 'true'], { stdio: 'ignore', timeout: 15_000 }); bwrapOk = true; }
  catch (e) {
    bwrapOk = false;
    console.log(`[ankrd] bubblewrap sandbox check failed (${(e as Error).message.slice(0, 160)}); retrying in ${BWRAP_RETRY_MS / 1000}s`);
  }
  return bwrapOk;
}
export const sandboxed = () => hasBwrap();

/**
 * Command output, bounded: the first OUT_HEAD characters and a rolling last OUT_TAIL, so a noisy
 * command can't exhaust memory and its final lines (usually where the error is) are always kept.
 */
const OUT_HEAD = 4 << 20;
const OUT_TAIL = 1 << 20;
export class Output {
  private head = '';
  private tail: string[] = [];
  private tailLen = 0;
  private dropped = 0;
  add(s: string) {
    if (this.head.length < OUT_HEAD) {
      const room = OUT_HEAD - this.head.length;
      this.head += s.slice(0, room);
      s = s.slice(room);
      if (!s) return;
    }
    this.tail.push(s);
    this.tailLen += s.length;
    while (this.tailLen > OUT_TAIL) {
      const excess = this.tailLen - OUT_TAIL;
      const first = this.tail[0];
      if (first.length <= excess) { this.tail.shift(); this.tailLen -= first.length; this.dropped += first.length; }
      else { this.tail[0] = first.slice(excess); this.tailLen -= excess; this.dropped += excess; }
    }
  }
  text() {
    const t = this.tail.join('');
    return this.dropped ? `${this.head}\n… [${this.dropped} characters of output not kept] …\n${t}` : this.head + t;
  }
}

/**
 * The commands a shell line runs: split on ; & | and newlines outside quotes. Rough (subshells and
 * `bash -c` strings stay whole), which is fine for a safety net against accidents, not attackers.
 */
export function commandSegments(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** A segment without prefixes that don't change what runs (sudo, env, VAR=x, nohup…), and its program name. */
function program(segment: string): { head: string; rest: string } {
  const s = segment.replace(/^(\s*(sudo(\s+-[A-Za-z]+)*|doas|env(\s+-\S+)*|exec|nohup|time|command|nice(\s+-n\s*-?\d+)?|[A-Za-z_]\w*=\S*)\s+)+/, '');
  const m = s.match(/^(\S+)\s*([\s\S]*)$/);
  return { head: (m?.[1] ?? '').split('/').pop() ?? '', rest: m?.[2] ?? '' };
}


/** Programs that only look (given the per-program checks in readOnlyCommand). */
const RO_PROGRAMS = new Set([
  'ls', 'cat', 'zcat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'stat', 'file', 'df', 'du', 'free', 'uptime',
  'uname', 'ps', 'pgrep', 'who', 'w', 'id', 'whoami', 'groups', 'hostname', 'date', 'echo', 'printf', 'pwd', 'which', 'type',
  'whereis', 'wc', 'sort', 'uniq', 'cut', 'tr', 'column', 'awk', 'sed', 'jq', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum',
  'lsblk', 'lscpu', 'lsusb', 'lspci', 'lsmod', 'nproc', 'env', 'printenv', 'ip', 'ss', 'netstat', 'ping', 'dig', 'nslookup',
  'host', 'curl', 'journalctl', 'dmesg', 'test', '[', 'true', 'false', 'sleep', 'readlink', 'realpath', 'basename', 'dirname',
  'nvidia-smi', 'sensors', 'getent', 'last', 'tree', 'cd', 'systemctl', 'git', 'docker', 'nixos-version', 'locale', 'tac', 'nl',
]);
const RO_SUB: Record<string, RegExp> = {
  systemctl: /^(--\S+\s+)*(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|show|cat)\b/,
  git: /^(-C\s+\S+\s+)?(status|log|diff|show|rev-parse|ls-files|describe|blame)\b/,
  docker: /^(ps|images|logs|inspect|version|info)\b/,
};
const RO_DENY: Record<string, RegExp> = {
  // -i in any short-option cluster (-Ei), and the script's w/W (write a file) and e (run a command).
  sed: /(^|\s)(-[a-zA-Z]*i|--in-place)|[/;'"\s}][wWe]\s|\/[a-zA-Z0-9]*[we]['"\s;]/,
  find: /\s-(delete|exec|execdir|ok|okdir|fprint\S*|fls)\b/,
  curl: /(^|\s)(-[a-zA-Z]*[oOTdFcD]|--output|--remote-name\S*|--upload-file|--data\S*|--form\S*|--json|--cookie-jar|--dump-header|--trace\S*|--stderr|--etag-save|--hsts|--alt-svc|--libcurl|-[a-zA-Z]*X\s*(?!GET\b)\S+|--request\s+(?!GET\b)\S+)/,
  sort: /(^|\s)(-[a-zA-Z]*o|--output)/,
  tree: /(^|\s)-[a-zA-Z]*o\b/,
  // uniq IN OUT writes OUT.
  uniq: /^(?:-\S+\s+)*[^-\s]\S*\s+[^-\s|]/,
  git: /(^|\s)--output\b/,
  awk: /system\s*\(|\|\s*"|print[^;]*>|(^|\s)-i\s*inplace|--inplace/,
  journalctl: /--(vacuum|rotate|flush|relinquish)/,
  ip: /\b(add|del|delete|set|flush|change|replace|append)\b/,
  date: /(^|\s)(-s|--set)\b/,
  hostname: /(^|\s)[^-\s]/,
  dmesg: /(^|\s)(-c|-C|--clear|--read-clear)\b/,
};

/**
 * Does this shell command only read? Conservative: every segment must start with a known read-only
 * program (with its writing flags excluded), with no output redirection or command substitution.
 * Read-only commands may run in parallel with other reads; anything else runs alone, in order.
 */
export function readOnlyCommand(command: string): boolean {
  const c = command.replace(/\d?>&\d|&?>\s*\/dev\/null|\d>\s*\/dev\/null/g, '');
  if (/[>`]|\$\(|<\(|<</.test(c) || /\btee\b|\bxargs\b/.test(c)) return false;
  const segs = commandSegments(c);
  if (!segs.length) return false;
  return segs.every((seg) => {
    const { head, rest } = program(seg);
    if (!RO_PROGRAMS.has(head)) return false;
    if (RO_SUB[head] && !RO_SUB[head].test(rest)) return false;
    if (RO_DENY[head]?.test(rest)) return false;
    return true;
  });
}
const DISK = /\/dev\/(sd|nvme|hd|vd|xvd|mmcblk)/;
const DRIVES_DESKTOP = "runs the desktop driver directly. Use the desktop tool instead (op status says what works); the driver's daemons, permissions, grants and overrides are the user's to change, so if something is blocked, tell them the exact command to run themselves";
const STOPS_ANKR = "would stop Ankr itself, which runs this agent; changes to ~/ankr/node.json (engines, policy, SSH hosts) apply on their own, and anything else needs the user to restart Ankr";

/**
 * Why a command is refused even without the sandbox, or null. The list (like nanobot's) covers
 * what would wreck this machine or Ankr: wiping disks or whole trees, powering off or rebooting
 * this machine, a fork bomb, stopping Ankr itself, and writing Ankr's memory and chat files.
 * It judges what each segment runs, not words in it: "reboot" in a path, an echo or a grep is
 * fine, and anything sent over ssh runs on another machine.
 */
export function refusal(command: string): string | null {
  if (/:\(\)\s*\{.*\};\s*:/.test(command)) return 'is a fork bomb';
  for (const seg of commandSegments(command)) {
    const { head, rest } = program(seg);
    // Runs on another machine (rebooting a remote server is fine).
    if (head === 'ssh' || head === 'scp' || head === 'mosh' || head === 'rsync') continue;
    if (/^(reboot|poweroff|halt)$/.test(head) || (head === 'shutdown' && !/(^|\s)-c\b/.test(rest))) return 'would power off or reboot this machine (and stop Ankr with it)';
    if (head === 'systemctl' && /(^|\s)(reboot|poweroff|halt|kexec|soft-reboot|suspend|hibernate)(\s|$)/.test(rest)) return 'would power off, suspend or reboot this machine (and stop Ankr with it)';
    if ((head === 'init' || head === 'telinit') && /(^|\s)[06](\s|$)/.test(rest)) return 'would power off or reboot this machine (and stop Ankr with it)';
    if (/^mkfs(\.\w+)?$/.test(head)) return 'formats a disk';
    if (head === 'wipefs' && /(^|\s)(-a|--all|-o|--offset)\b/.test(rest)) return 'erases disk signatures';
    if (/^(fdisk|sfdisk|sgdisk|parted|cfdisk)$/.test(head) && !/(^|\s)(-l|--list|-d|--dump|-p|--print|print)(\s|$)/.test(rest)) return 'repartitions a disk';
    if (head === 'dd' && new RegExp(`\\bof=${DISK.source}`).test(rest)) return 'writes raw to a disk';
    if (new RegExp(`(^|[^>&0-9])>\\s*${DISK.source}`).test(seg)) return 'writes raw to a disk';
    if (head === 'rm' && /(^|\s)-[a-zA-Z]*[rR][a-zA-Z]*\b[\s\S]*(\s|^)(--no-preserve-root\s+)?(\/|\/\*|~|~\/|\$HOME\/?|\/home\/?|\/nix\/?|\/etc\/?|\/usr\/?|\/boot\/?)(\s|$)/.test(` ${rest}`)) return 'deletes a whole filesystem tree';
    if ((head === 'pkill' || head === 'killall') && /\b(ankrd|dist-node)\b|\bankr(\s|$)/.test(rest)) return STOPS_ANKR;
    if (head === 'kill' && (/\$\(\s*pgrep[^)]*\b(ankrd|dist-node)\b/.test(rest) || new RegExp(`(^|\\s)-?\\w*\\s*(${process.pid}|${process.ppid})(\\s|$)`).test(` ${rest}`))) return STOPS_ANKR;
    if (head === 'systemctl' && /(^|\s)(stop|restart|kill)\s+ankr/.test(rest)) return STOPS_ANKR;
    if (/\bankr\/(memory|threads)\b/.test(seg)) return "touches Ankr's own memory or chat files (use the memory tools)";
    // The desktop driver holds the user's screen and input; its daemons, grants and overrides are theirs.
    if (/(^|[\s/'"=])cua-driver(\s|$|['"])/.test(seg)) return DRIVES_DESKTOP;
  }
  return null;
}

export function runCommand(env: ToolEnv, command: string, timeoutS = 60): Promise<string> {
  if (env.signal.aborted) return Promise.resolve('error: stopped');
  const timeout = Math.min(Math.max(timeoutS, 1), 600) * 1000;
  const home = homedir();
  const sandbox = (env.requireSandbox || env.sandbox !== 'off') && hasBwrap();
  if (env.requireSandbox && !sandbox)
    return Promise.resolve('error: workspace sandbox unavailable. Install bubblewrap or set ANKR_BWRAP to its executable.');
  if (!sandbox) {
    const why = refusal(command);
    if (why) return Promise.resolve(`error: refused: this command ${why}. If the user really wants it, tell them the exact command to run themselves.`);
  }
  // Unsandboxed, commands run like the user's own shell: their environment and home (nix profile,
  // ssh agent, sudo). Sandboxed, they get a minimal environment with the workspace as home.
  const childEnv = sandbox
    ? { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'C.UTF-8', TERM: 'dumb', HOME: env.root }
    : { ...process.env, TERM: 'dumb', HOME: home };
  // Sandbox: whole filesystem read-only, $HOME replaced by an empty tmpfs (no keys, configs, other projects),
  // the user's session sockets hidden (a socket on a read-only mount still connects), the workspace
  // mounted back read-write, and no network unless the node config allows it.
  const [cmd, args] = sandbox
    ? [bubblewrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', home,
        ...SESSION_MASKS,
        '--bind', env.root, env.root, '--chdir', env.root, '--unshare-pid', '--die-with-parent', '--new-session',
        ...(env.gitMetadataFd === undefined ? [] : ['--ro-bind-fd', '3', '/tmp/ankr-git']),
        ...(env.commandNetwork ? [] : ['--unshare-net']),
        '--', 'bash', '-c', command]]
    : ['bash', ['-c', command]];
  return new Promise((done) => {
    const gitFd = sandbox && env.gitMetadataFd !== undefined ? [env.gitMetadataFd] : [];
    const p = spawn(cmd, args as string[], { cwd: env.root, env: childEnv, detached: true, stdio: [env.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe', ...gitFd] });
    const out = env.interactive ? null : new Output();
    if (p.stdin) {
      p.stdin.on('error', () => {});
      p.once('spawn', () => env.interactive?.(p.stdin!));
    }
    // One decoder per stream, so a multi-byte character split across chunks stays intact.
    const receive = (d: string) => { out?.add(d); env.onOutput?.(d); };
    p.stdout!.setEncoding('utf8').on('data', receive);
    p.stderr!.setEncoding('utf8').on('data', receive);
    const kill = () => { if (p.pid) try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { kill(); receive(`\n[killed after ${timeout / 1000}s]`); }, timeout);
    env.signal.addEventListener('abort', kill, { once: true });
    // A command that backgrounds something (`server &`) exits while its child still holds the output
    // pipes, and 'close' would wait for the timeout. Half a second after the shell exits, whatever it
    // left running is stopped: long-running work belongs in start_process.
    let closed = false;
    if (!env.interactive) p.on('exit', () => setTimeout(() => {
      if (closed) return;
      receive('\n[the command left processes running in the background; they were stopped. Use start_process for a server or watcher.]');
      kill();
    }, 500).unref());
    p.on('close', (code) => {
      closed = true;
      clearTimeout(timer);
      env.signal.removeEventListener('abort', kill);
      // Long output is saved to a file by the caller (offloadResult), not cut here.
      done(`exit ${code ?? 'killed'}\n${out?.text().trimEnd() || '(no output)'}`);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      env.signal.removeEventListener('abort', kill);
      done(`failed to start: ${e.message}`);
    });
  });
}

// ───────── dispatch ─────────

/** Run a base tool. `a` is already parsed and checked against the tool's schema (toolargs.ts). */
export async function execTool(name: string, a: Record<string, any>, env: ToolEnv): Promise<string> {
  await mkdir(env.root, { recursive: true });
  switch (name) {
    case 'web_search': return webSearch(env, String(a.query ?? ''), Number(a.count) || 8);
    case 'fetch_url': return fetchUrl(String(a.url ?? ''), env.signal, Number(a.offset) || 0);
    case 'list_files': return listFiles(env.root, a.path);
    case 'read_file': return readText(env.root, String(a.path), Number(a.offset) || 1, Number(a.limit) || 400);
    case 'write_file': return writeText(env.root, String(a.path), String(a.content ?? ''), a.append === true);
    case 'run_command': return runCommand(env, String(a.command ?? ''), Number(a.timeout) || 60);
    default: throw new Error(`unknown tool ${name}`);
  }
}

export { writeText };
