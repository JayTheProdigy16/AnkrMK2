/**
 * ankrd: the Ankr node daemon. One per machine that has compute. It reports the machine's
 * resources and inference engines, and is the only path agents use to reach those engines,
 * so its scheduler can keep the machine responsive.
 *
 *   GET  /api/node        identity + capabilities
 *   GET  /api/snapshot    host, engines, jobs, policy (JSON)
 *   GET  /api/events      the same as SSE, every second
 *   POST /api/chat        scheduled, streamed chat completion (SSE of ChatEvent)
 *   PUT  /api/policy      update scheduling policy (persisted)
 *   GET/PUT /api/uistate  the UI's saved workspace (panes, chats), shared by the browser and desktop app
 *   GET  /*               the built UI (dist/), so a window can load the whole app from the node
 *   WS   /api/ws          everything above multiplexed on one socket (what the UI uses: browsers
 *                         cap HTTP/1.1 at 6 connections per host, and Ankr streams many panes at once)
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { hostname, platform } from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { loadConfig, saveConfig, isLoopback, ANKR_HOME, CONFIG_PATH, DEFAULT_POLICY } from './config.ts';
import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, watch, watchFile, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { HostMonitor } from './host.ts';
import { EngineRegistry } from './engines.ts';
import { Scheduler } from './scheduler.ts';
import { Agents } from './agents.ts';
import { listWorkspace, readWorkspaceFile } from './workspace.ts';
import { Notices, inQuiet } from './notices.ts';
import { nodeSearch } from './websearch.ts';
import { Desktop, Viewers, setNodeDesktop, setViewers } from './desktop.ts';
import { transcribe, whisperUp, whisperUrl, WhisperLine, type ClipKind } from './voice.ts';
import type { ChatEvent, ChatRequest, ClientMsg, HostInfo, Policy, RunEvent, ServerMsg, Snapshot } from './types.ts';

const VERSION = '0.1.0';
const cfg = loadConfig();
const host = new HostMonitor();
const engines = new EngineRegistry(cfg.engines, cfg.scanPorts, host);
let lastHost: HostInfo | null = null;
const scheduler = new Scheduler(engines, cfg.policy, () => lastHost);

// The trigger API's token: made once and kept in node.json.
if (!cfg.triggers?.token) {
  cfg.triggers = { ...cfg.triggers, token: randomBytes(18).toString('base64url') };
  saveConfig({ triggers: cfg.triggers });
}

/** Connected UIs. Declared before the agents, whose scheduler broadcasts as soon as it loads. */
/** Connected, signed-in windows: each one's send, and its socket. */
const sessions = new Map<(m: ServerMsg) => void, WebSocket>();
/** To every window, serialized once. Snapshots skip a window that is not keeping up (a half-open
 *  remote connection would otherwise buffer them until TCP gives up). */
function broadcast(m: ServerMsg) {
  if (!sessions.size) return;
  const text = JSON.stringify(m);
  for (const ws of sessions.values()) if (ws.readyState === ws.OPEN && (m.t !== 'snap' || ws.bufferedAmount < 1 << 20)) ws.send(text);
}

/** When someone was last at each window (presence): pushes to the phone wait for "away". */
const presence = new Map<(m: ServerMsg) => void, number>();
const AWAY_MS = 5 * 60_000;

/** Where a push's link opens Ankr: notify.link, else this node's own UI on this machine. */
function noticeLink(threadId?: string): string | undefined {
  const base = cfg.notify?.link?.replace(/\/+$/, '') || (uiBuild() ? `http://${isLoopback(cfg.host) || cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host}:${cfg.port}` : undefined);
  return base ? `${base}/#${threadId ? `open=${encodeURIComponent(threadId)}` : 'inbox'}` : undefined;
}

/** The inbox: every notice, kept for every window, and pushed beyond them (notices.ts has the rules). */
const notices = new Notices(join(ANKR_HOME, 'notices.json'), {
  cfg: () => cfg.notify,
  windows: () => ({ connected: sessions.size, active: [...presence.values()].some((t) => Date.now() - t < AWAY_MS) }),
  link: noticeLink,
  added: (item) => broadcast({ t: 'notice', item }),
  changed: (items) => broadcast({ t: 'notices', items }),
});
notices.start();

/** Fallback mode: a pool (pilot / capable / light) had none of its engines up and another stood in. One urgent alert
 *  per episode (a desktop popup even with a window open, plus ntfy / webhook when configured), and one when a pool
 *  engine is back up. */
const fallbacks = new Map<string, { want: string[]; wantLabels: string; since: number }>();
function fallbackAlert(f: { pool: string; want: string[]; wantLabels: string; used: string; title: string }) {
  if (fallbacks.has(f.pool)) return;
  fallbacks.set(f.pool, { want: f.want, wantLabels: f.wantLabels, since: Date.now() });
  console.log(`[ankrd] fallback: the ${f.pool} engine (${f.wantLabels}) is not up; ${f.used} stands in`);
  notices.add({
    kind: 'alert', urgent: true, title: `${f.pool} fallback`,
    body: `The ${f.pool} engine (${f.wantLabels || 'none configured'}) is not up; "${f.title}" is running on ${f.used}.`,
  });
}
setInterval(() => {
  for (const [pool, f] of fallbacks) {
    const back = engines.statuses().filter((e) => f.want.includes(e.id) && e.state === 'up');
    if (!back.length) continue;
    fallbacks.delete(pool);
    const mins = Math.round((Date.now() - f.since) / 60000);
    console.log(`[ankrd] fallback over: ${back.map((e) => e.label).join(', ')} is up again`);
    notices.add({
      kind: 'alert', title: `${pool} engine back`,
      body: `${back.map((e) => e.label).join(', ')} is up again${mins ? ` after ${mins} min` : ''}; new ${pool} work runs there.`,
    });
  }
}, 15_000).unref();

// Whisper for dictation and the transcribe tool: asked at start, then every 5 minutes while it
// answers and every 20 seconds while it does not (it is a separate server, maybe on another
// machine, that may start after ankrd; the tool is offered only while it answers). A clip that
// could not reach it asks again at once.
let whisper = false;
const checkWhisper = async () => { const up = await whisperUp(cfg.voice); if (up !== whisper) console.log(`[ankrd] Whisper at ${whisperUrl(cfg.voice)} ${up ? 'answers: dictation and the transcribe tool are on' : 'is not answering'}`); whisper = up; };
let whisperAsked = 0;
const askWhisper = () => { whisperAsked = Date.now(); void checkWhisper(); };
askWhisper();
setInterval(() => { if (Date.now() - whisperAsked >= (whisper ? 300_000 : 20_000)) askWhisper(); }, 5_000).unref();
// Dictation's clips, one at a time, the ones the windows dropped left out (WhisperLine).
const whisperLine = new WhisperLine((audio, signal, kind) => transcribe(audio, { cfg: cfg.voice, signal, kind }).then(
  (text) => { if (!whisper) askWhisper(); return text; },
  (e) => { if (/^no Whisper server/.test((e as Error)?.message ?? '')) askWhisper(); throw e; }));

const agents = new Agents(scheduler, {
  voice: { cfg: cfg.voice, up: () => whisper, speak: (r) => { broadcast({ t: 'speak', ...r }); return sessions.size; } },
  performance: cfg.performance, workspaceRoot: cfg.workspaceRoot, searxng: cfg.searxng, search: cfg.search, commandNetwork: cfg.commandNetwork, memory: cfg.memory, delegation: cfg.delegation, sandbox: cfg.sandbox,
  nodeInfo: () => nodeState(), requestRestart: (reason) => requestRestart(reason), workers: cfg.workers,
  heartbeatMin: cfg.heartbeatMin,
  routing: () => cfg.routing,
  hooks: () => cfg.hooks,
  thinking: () => cfg.thinking,
  onTasks: (threadId, tasks) => broadcast({ t: 'tasks', threadId, tasks }),
  alerts: () => (lastHost?.disks ?? []).filter((d) => d.usedPct >= (cfg.policy.diskWarnPct ?? 90)).map((d) => `Disk ${d.mount} on this machine is ${d.usedPct}% full (${d.usedGiB} of ${d.totalGiB} GiB).`),
  engines: () => engines.statuses(),
  onFallback: (f) => fallbackAlert(f),
  proactive: {
    checkInMin: cfg.proactive?.checkInMin ?? 180,
    maxPerDay: () => cfg.proactive?.maxPerDay,
    // Check-ins keep to the quiet hours, or to the night when none are set: nobody wants a nudge at 3 a.m.
    quiet: () => inQuiet(cfg.notify?.quietHours ?? '22:00-08:00'),
    log: () => notices.list(),
    reached: (o) => {
      notices.add({
        kind: 'message', title: o.chat, body: o.message.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim(), urgent: o.urgent,
        threadId: o.threadId, jobId: o.jobId, source: o.source, text: o.message, chat: o.chat, workspace: o.workspace, fresh: o.fresh,
      });
    },
  },
  questions: {
    asked: (q) => {
      // Once per question, while it is unanswered.
      if (notices.unread().some((n) => n.kind === 'question' && n.threadId === q.threadId && n.body === q.question.slice(0, 600))) return;
      notices.add({ kind: 'question', title: `${q.chat} is waiting for your answer`, body: q.question, threadId: q.threadId, source: q.chat });
    },
    settled: (threadId) => { notices.read({ threadId, kind: 'question' }); },
  },
  scheduleHooks: {
    changed: (jobs) => broadcast({ t: 'schedules', jobs }),
    began: (job, run) => broadcast({ t: 'schedRun', job, run }),
    ended: (job, run) => {
      broadcast({ t: 'schedDone', job, run });
      // Into the inbox, and beyond it (phone, webhook, a desktop popup). A run that reached out has
      // already said its piece; a check-in only ever speaks by reaching out.
      if (run.status === 'quiet' || agents.reachedOut(run.runId) || job.builtin === 'checkin') return;
      const title = run.status === 'error' ? `${job.title} failed` : run.status === 'attention' ? `${job.title} needs you` : job.title;
      notices.add({ kind: 'result', title, body: run.summary || (run.status === 'error' ? 'The run failed.' : 'Finished.'), urgent: run.status !== 'ok', threadId: job.threadId, jobId: job.id, source: job.title }, { run: run.runId, status: run.status });
    },
  },
  slots: () => engines.statuses().filter((e) => e.state === 'up').reduce((a, e) => ({ total: a.total + e.limit, busy: a.busy + e.slots.busy }), { total: 0, busy: 0 }),
});

host.start();
engines.start();

// node.json edited while running (by the user or an agent): apply engines and policy at once, so
// nobody has to restart the node, least of all an agent running inside it.
// node.json edits apply live. fs.watch on its folder reports a save at once (the file itself is
// replaced on every atomic save, which would end a watch on the file); a slow stat poll is the
// fallback for filesystems without change events. Either way a change is applied once per mtime.
let configMtime = (() => { try { return statSync(CONFIG_PATH).mtimeMs; } catch { return 0; } })();
let configTimer: NodeJS.Timeout | undefined;
const configChanged = () => {
  clearTimeout(configTimer);
  configTimer = setTimeout(reloadConfig, 150); // an editor writes in several steps
};
try {
  watch(dirname(CONFIG_PATH), (_ev, name) => { if (!name || name === basename(CONFIG_PATH)) configChanged(); }).on('error', () => {});
} catch { /* no change events here: the poll below covers it */ }
watchFile(CONFIG_PATH, { interval: 10_000 }, configChanged);
function reloadConfig() {
  let mtime = 0;
  try { mtime = statSync(CONFIG_PATH).mtimeMs; } catch { return; }
  if (mtime === configMtime) return;
  configMtime = mtime;
  try {
    const next = loadConfig();
    const changed = engines.reconfigure(next.engines);
    Object.assign(cfg.policy, next.policy);
    cfg.routing = next.routing;
    cfg.notify = next.notify;
    cfg.proactive = { ...next.proactive, checkInMin: cfg.proactive?.checkInMin };
    cfg.hooks = next.hooks;
    cfg.thinking = next.thinking;
    // Voice in place: dictation and the transcribe tool hold this object (a prompt or language
    // edited is used from the next clip). Only when it was there at start, else on restart.
    if (cfg.voice) { for (const k of Object.keys(cfg.voice)) delete cfg.voice[k as keyof typeof cfg.voice]; Object.assign(cfg.voice, next.voice); }
    scheduler.tick();
    console.log(`[ankrd] ${CONFIG_PATH} changed${changed ? `: engines ${changed}` : ''}; engines, policy, routing, thinking, hooks, voice and notifications applied (other settings apply on restart)`);
  } catch (e) {
    console.error(`[ankrd] ${CONFIG_PATH} changed but could not be read: ${(e as Error).message}`);
  }
}

function refresh() {
  const busyGpus = new Set(engines.statuses().filter((e) => e.slots.busy > 0 || e.tps > 0).flatMap((e) => e.gpus));
  lastHost = host.snapshot(cfg.policy.gpuBusyPct, busyGpus);
  scheduler.tick();
}
setInterval(refresh, 1000);
setTimeout(refresh, 300);

const snapshot = (): Snapshot => ({
  host: lastHost, engines: engines.statuses(), jobs: scheduler.jobs(), policy: cfg.policy, pressure: scheduler.pressure(),
});

// ───────── HTTP plumbing ─────────

const allowedHosts = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`, `[::1]:${cfg.port}`]);
/** The UI served by this node calls it from its own origin. */
const ownOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
const originOk = (o: string) => cfg.allowOrigins.includes(o) || ownOrigins.has(o);

const tokenOk = (given: string) => {
  if (!cfg.token) return true;
  const a = Buffer.from(given), b = Buffer.from(cfg.token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Origin/Host gate shared by HTTP and WebSocket upgrades. Returns an error string or null. */
function gate(req: IncomingMessage): string | null {
  const origin = req.headers.origin;
  if (origin && !cfg.token && !originOk(origin)) return `origin ${origin} not allowed; add it to allowOrigins in ${CONFIG_PATH}`;
  if (!cfg.token && !allowedHosts.has(req.headers.host ?? '')) return 'unexpected Host header'; // DNS-rebinding guard
  return null;
}

const nodeInfo = () => ({ name: cfg.name, hostname: hostname(), platform: platform(), version: VERSION, ui: uiBuild(), capabilities: ['resources', 'engines', 'chat', 'agents', 'tools', ...(desktop ? ['desktop'] : []), ...(whisper ? ['transcribe'] : [])] });

/** Which UI build this node serves (its entry script's hashed name), so an open window on an older
 *  build reloads itself after the node is rebuilt and restarted. */
let uiBuildCache: { mtime: number; id?: string } | undefined;
function uiBuild(): string | undefined {
  try {
    const index = join(UI_DIR, 'index.html');
    const mtime = statSync(index).mtimeMs;
    if (uiBuildCache?.mtime !== mtime) uiBuildCache = { mtime, id: readFileSync(index, 'utf8').match(/assets\/(index-[\w-]+\.js)/)?.[1] };
    return uiBuildCache.id;
  } catch { return undefined; }
}

/** The display this node owns, when configured (real windows for Agentic Mode). */
const desktop = Desktop.fromConfig(cfg.desktop);
setNodeDesktop(desktop); // the agents' desktop tool shares this session
/** The Ankr windows on this machine and their modes: the agent's windows go on the stage of one in
 *  Agentic Mode, and the agent can take the user out of fullscreen (desktop op show). */
const viewers = new Viewers((to, m) => (to as (m: ServerMsg) => void)(m));
setViewers(desktop ? viewers : undefined);

/** Desktop requests from a UI: list, picture, bring forward, put on the stage, give back. Only
 *  UIs on this machine may use it unless desktop.remote is set: these are the user's own windows. */
async function desktopOp(m: Extract<ClientMsg, { t: 'desktop' }>, local: boolean, session: (m: ServerMsg) => void): Promise<Extract<ServerMsg, { t: 'desktop' }>> {
  const base = { t: 'desktop' as const, id: m.id };
  if (!desktop) return { ...base, ok: false, error: 'this node has no desktop configured (add "desktop": {} to node.json)' };
  if (!local && !cfg.desktop?.remote) return { ...base, ok: false, error: 'the desktop is only shown to UIs on this machine (desktop.remote in node.json)' };
  const pid = Number(m.pid), id = Number(m.window);
  switch (m.op) {
    case 'windows': {
      const windows = await desktop.windows();
      return { ...base, ok: !desktop.lastError, windows, ...(desktop.lastError ? { error: desktop.lastError } : {}) };
    }
    case 'shot': { const image = await desktop.shot(pid, id, Number(m.max) || 480); return { ...base, ok: !!image, image }; }
    case 'screen': { const image = await desktop.screen(Number(m.max) || 1280); return { ...base, ok: !!image, image }; }
    case 'front': { const error = await desktop.front(pid, id); return { ...base, ok: !error, error }; }
    case 'stage': {
      if (!m.rect) return { ...base, ok: false, error: 'stage needs rect' };
      const error = await desktop.stage(pid, id, m.rect, { view: m.view, activate: !!m.activate });
      return { ...base, ok: !error, error };
    }
    case 'mode': viewers.mode(session, m.mode === 'agentic' ? 'agentic' : 'desktop'); return { ...base, ok: true };
    case 'presented': viewers.presented(String(m.ref), { ok: !!m.ok, error: m.error ? String(m.error) : undefined }); return { ...base, ok: true };
    case 'restore': { const errors = await desktop.restore(); return { ...base, ok: !errors.length, ...(errors.length ? { error: errors.join('; ') } : {}) }; }
  }
  return { ...base, ok: false, error: 'unknown desktop op' };
}

function applyPolicy(patch: Partial<Policy>) {
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!Object.hasOwn(DEFAULT_POLICY, k) || typeof v !== typeof (DEFAULT_POLICY as any)[k]) continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) continue;
      const pct = k.endsWith('Pct');
      if (pct ? v < 0 || v > 100 : v < (k === 'interactiveReserve' ? 0 : 1)) continue;
    }
    (cfg.policy as any)[k] = v;
  }
  saveConfig({ policy: cfg.policy });
  scheduler.tick();
}

/** Run one scheduled chat request, emitting ChatEvents until done, error or abort. */
async function runChat(r: ChatRequest, emit: (e: ChatEvent) => void, signal: AbortSignal) {
  if (!Array.isArray(r?.messages) || !r.messages.length) return emit({ type: 'error', message: 'messages required' });
  let slot;
  try {
    slot = await scheduler.acquire(r, signal, (position, reason) => emit({ type: 'queued', position, reason }));
  } catch (e) {
    if (!signal.aborted) emit({ type: 'error', message: (e as Error).message });
    return; // aborted while queued, or the request could not be scheduled
  }
  const t0 = Date.now();
  let tokens = 0;
  try {
    emit({ type: 'start', engine: slot.engine.status.id, model: slot.engine.status.model });
    for await (const d of slot.engine.chat(r, signal)) {
      tokens++;
      scheduler.addTokens(slot.job.id, 1);
      if (d.text) emit({ type: 'token', text: d.text });
      if (d.reasoning) emit({ type: 'reasoning', text: d.reasoning });
    }
    emit({ type: 'done', tokens, ms: Date.now() - t0 });
  } catch (e) {
    if (!signal.aborted) emit({ type: 'error', message: (e as Error).message });
  } finally {
    slot.release();
  }
}

function checkAccess(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = req.headers.origin;
  // With a token, any UI origin may call (the token is the credential); without one, only listed origins.
  if (origin && (cfg.token || originOk(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  }
  const err = gate(req);
  if (err) { send(res, 403, { error: err }); return false; }
  if (req.method !== 'OPTIONS' && !tokenOk((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))) {
    send(res, 401, { error: 'missing or wrong token' });
    return false;
  }
  return true;
}

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function body<T>(req: IncomingMessage, limit = 4 << 20): Promise<T> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

function sse(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  return (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// ───────── Routes ─────────

/**
 * POST /api/trigger {prompt, name?, workspace?, notify?}: start an automated run from outside
 * (cron, CI, a monitoring alert, Home Assistant). Needs "Authorization: Bearer <triggers.token>".
 * The run happens in the chat `name` (default "Inbox", listed under Scheduled); if that chat is busy
 * the prompt queues. The result is notified like a scheduled job's.
 */
async function trigger(req: IncomingMessage, res: ServerResponse) {
  const err = gate(req);
  if (err) return send(res, 403, { error: err });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST {"prompt": "…", "name": "…"} with Authorization: Bearer <triggers.token from node.json>' });
  const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(cfg.triggers?.token ?? '');
  if (!want.length || given.length !== want.length || !timingSafeEqual(given, want)) return send(res, 401, { error: 'missing or wrong trigger token (triggers.token in node.json)' });
  const b = await body<{ prompt?: string; name?: string; workspace?: string; notify?: string }>(req);
  try {
    const { job, queued } = agents.schedules.trigger({
      prompt: String(b.prompt ?? ''), name: String(b.name ?? 'Inbox'), workspace: String(b.workspace ?? 'main'),
      notify: b.notify === 'problems' ? 'problems' : b.notify === 'always' ? 'always' : undefined,
    });
    send(res, 202, { ok: true, job: job.id, chat: job.title, queued });
  } catch (e) {
    send(res, 400, { error: (e as Error).message });
  }
}

const UI_DIR = resolve(process.env.ANKR_UI_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist'));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json',
};

/** Serve the built UI. Unknown paths get index.html (the app routes itself). False if there is no build. */
function serveUi(path: string, res: ServerResponse): boolean {
  let file = normalize(join(UI_DIR, decodeURIComponent(path)));
  if (!file.startsWith(UI_DIR + sep) && file !== UI_DIR) return false;
  if (!existsSync(file) || !statSync(file).isFile()) file = join(UI_DIR, 'index.html');
  if (!existsSync(file)) return false;
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' });
  res.end(readFileSync(file));
  return true;
}

const UI_STATE = join(dirname(cfg.workspaceRoot ?? join(ANKR_HOME, 'workspaces')), 'ui-state.json');
let uiStateAt: number | undefined;

function lastUiStateAt(): number {
  if (uiStateAt !== undefined) return uiStateAt;
  try {
    const saved: { at?: unknown } | null = JSON.parse(readFileSync(UI_STATE, 'utf8'));
    if (typeof saved?.at === 'number' && Number.isFinite(saved.at)) return (uiStateAt = saved.at);
  } catch { /* missing or corrupt state can be replaced */ }
  return (uiStateAt = 0);
}

async function chat(req: IncomingMessage, res: ServerResponse) {
  const r = await body<ChatRequest>(req);
  const emit = sse(res) as (e: ChatEvent) => void;
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  await runChat(r, emit, ctl.signal);
  res.end();
}

const server = createServer(async (req, res) => {
  try {
    const url = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && !url.startsWith('/api/')) {
      const err = gate(req);
      if (err) return send(res, 403, { error: err });
      if (serveUi(url, res)) return;
      return send(res, 404, { error: `no UI build at ${UI_DIR} (run: vite build)` });
    }
    if (url === '/api/trigger') return await trigger(req, res);
    if (!checkAccess(req, res)) return;
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const path = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && path === '/api/node') {
      return send(res, 200, nodeInfo());
    }
    if (path === '/api/uistate') {
      if (req.method === 'GET') {
        if (!existsSync(UI_STATE)) { res.writeHead(204); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(readFileSync(UI_STATE));
      }
      if (req.method === 'PUT') {
        const saved = await body<{ v?: number; at?: number; state?: unknown }>(req, 64 << 20);
        if (!saved || typeof saved.at !== 'number' || !Number.isFinite(saved.at) || !saved.state) return send(res, 400, { error: 'expected {v, at, state}' });
        const previous = lastUiStateAt();
        if (saved.at <= previous) return send(res, 200, { at: previous });
        writeFileSync(`${UI_STATE}.tmp`, JSON.stringify(saved));
        renameSync(`${UI_STATE}.tmp`, UI_STATE);
        uiStateAt = saved.at;
        return send(res, 200, { at: saved.at });
      }
    }
    if (req.method === 'GET' && path === '/api/snapshot') return send(res, 200, snapshot());
    if (req.method === 'GET' && path === '/api/events') {
      const push = sse(res);
      push(snapshot());
      const t = setInterval(() => push(snapshot()), 1000);
      res.on('close', () => clearInterval(t));
      return;
    }
    if (req.method === 'POST' && path === '/api/chat') return await chat(req, res);
    if (req.method === 'PUT' && path === '/api/policy') {
      applyPolicy(await body<Partial<Policy>>(req));
      return send(res, 200, cfg.policy);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: (e as Error).message });
    else res.end();
  }
});

// ───────── WebSocket ─────────

const wss = new WebSocketServer({ noServer: true, maxPayload: 8 << 20 });

server.on('upgrade', (req, socket, head) => {
  const err = (req.url ?? '').split('?')[0] === '/api/ws' ? gate(req) : 'not found';
  if (err) {
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${err}`);
    return;
  }
  const from = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  wss.handleUpgrade(req, socket, head, (ws) => session(ws, isLoopback(from)));
});

/** Every authenticated UI connection gets every run's events (UIs ignore runs they don't show). */
agents.onEvent((runId, seq, ev) => broadcast({ t: 'run', runId, seq, ev }));
// One snapshot a second for all windows; and a ping every 30 s, so a connection that stopped
// answering is closed instead of kept (and buffered for) indefinitely.
setInterval(() => { if (sessions.size) broadcast({ t: 'snap', snap: snapshot() }); }, 1000).unref();
const alive = new WeakSet<WebSocket>();
setInterval(() => {
  for (const ws of sessions.values()) {
    if (!alive.has(ws)) { ws.terminate(); continue; }
    alive.delete(ws);
    ws.ping();
  }
}, 30_000).unref();

/** One UI connection: authenticate with the first message, then stream snapshots, chats and runs. */
function session(ws: WebSocket, local = false) {
  const send = (m: ServerMsg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  const chats = new Map<string, AbortController>();
  /** This window's dictation clips with Whisper, by request id. */
  const clips = new Map<string, AbortController>();
  let authed = false;
  const authTimeout = setTimeout(() => !authed && ws.close(4001, 'auth timeout'), 5000);

  ws.on('pong', () => alive.add(ws));
  ws.on('message', (raw) => {
    let m: ClientMsg;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (!m || typeof m !== 'object') return;
    // An exception in a 'message' listener stops ws reading this socket for good (the window would
    // look connected but nothing it sends would arrive): answer with the error instead.
    try { handle(m); } catch (e) {
      console.error(`[ankrd] ${(m as { t?: string }).t ?? '?'} message: ${(e as Error).stack ?? e}`);
      send({ t: 'error', message: (e as Error).message });
    }
  });
  function handle(m: ClientMsg) {
    if (!authed) {
      if (m.t !== 'hello' || !tokenOk(m.token ?? '')) { ws.close(4001, 'missing or wrong token'); return; }
      authed = true;
      clearTimeout(authTimeout);
      sessions.set(send, ws);
      presence.set(send, Date.now());
      alive.add(ws);
      send({ t: 'ready', node: nodeInfo() });
      send({ t: 'snap', snap: snapshot() });
      send({ t: 'schedules', jobs: agents.schedules.list() });
      send({ t: 'notices', items: notices.list() });
      return;
    }
    if (m.t === 'presence') { presence.set(send, m.active ? Date.now() : 0); return; }
    if (m.t === 'noticeRead') {
      notices.read({ ids: Array.isArray(m.ids) ? m.ids.map(String) : undefined, threadId: m.threadId ? String(m.threadId) : undefined, all: m.all === true });
      return;
    }
    if (m.t === 'chat' && typeof m.id === 'string' && !chats.has(m.id)) {
      const ctl = new AbortController();
      chats.set(m.id, ctl);
      runChat(m.req, (ev) => send({ t: 'chat', id: m.id, ev }), ctl.signal).finally(() => chats.delete(m.id));
    } else if (m.t === 'cancel') {
      chats.get(m.id)?.abort();
    } else if (m.t === 'run') {
      try { agents.start(m.req); }
      catch (e) { send({ t: 'run', runId: m.req?.runId, seq: 0, ev: { type: 'error', message: (e as Error).message } }); }
    } else if (m.t === 'control') {
      agents.control(m.runId,m.action,m.priority);
    } else if (m.t === 'stop') {
      agents.stop(m.runId);
    } else if (m.t === 'steer') {
      send({ t: 'steer', id: m.id, ok: agents.steer(String(m.runId), String(m.message ?? '')) });
    } else if (m.t === 'resume') {
      for (const [runId, seen] of Object.entries(m.runs ?? {})) {
        if (!agents.has(runId)) {
          const cursor = Math.max(0,Number(seen)||0);
          void agents.recover(runId,cursor).catch((e)=>{ console.error(`[ankrd] recover ${runId}: ${(e as Error).message}`); return [] as RunEvent[]; }).then(events=>{
            if(!events.length) events.push({type:'error',message:'Run no longer available. The chat history is kept.'});
            events.forEach((ev,i)=>send({t:'run',runId,seq:cursor+i,ev}));
          });
          continue;
        }
        for (const { seq, ev } of agents.replay(runId, Math.max(0, Number(seen) || 0))) send({ t: 'run', runId, seq, ev });
      }
    } else if (m.t === 'answer') {
      send({ t: 'answer', id: m.id, ok: agents.answer(String(m.runId), String(m.questionId), String(m.answer ?? '')) });
    } else if (m.t === 'forget') {
      void agents.forget(String(m.threadId), m.workspace ? String(m.workspace) : undefined);
    } else if (m.t === 'files') {
      listWorkspace(agents.workspaceDir(String(m.workspace)))
        .then((files) => send({ t: 'files', id: m.id, files }), (e) => send({ t: 'files', id: m.id, error: (e as Error).message }));
    } else if (m.t === 'file') {
      readWorkspaceFile(agents.workspaceDir(String(m.workspace)), String(m.path))
        .then((file) => send({ t: 'file', id: m.id, file }), (e) => send({ t: 'file', id: m.id, error: (e as Error).message }));
    } else if (m.t === 'getTasks') {
      agents.taskLists(Array.isArray(m.chats) ? m.chats.map((c) => ({ threadId: String(c.threadId), workspace: String(c.workspace) })) : [])
        .then((lists) => send({ t: 'tasksFor', id: m.id, lists }), () => send({ t: 'tasksFor', id: m.id, lists: {} }));
    } else if (m.t === 'mem') {
      (m.op === 'change' ? agents.memory.change(m.change) : agents.memoryPane(String(m.op), m.arg ? String(m.arg) : ''))
        .then((data) => send({ t: 'mem', id: m.id, data }), (e) => send({ t: 'mem', id: m.id, error: (e as Error).message }));
    } else if (m.t === 'schedOp') {
      try {
        const S = agents.schedules;
        const id = String(m.jobId);
        if (m.op === 'pause' || m.op === 'resume') S.update(id, { paused: m.op === 'pause' });
        else if (m.op === 'delete') S.delete(id);
        else if (m.op === 'run') {
          const j = S.get(id);
          if (!j) throw new Error('no such job');
          if (S.isRunning(j)) throw new Error('it is already running');
          void S.run(j).catch(() => {});
        } else throw new Error('unknown op');
        send({ t: 'schedOp', id: m.id, ok: true });
      } catch (e) { send({ t: 'schedOp', id: m.id, ok: false, error: (e as Error).message }); }
    } else if (m.t === 'runlog') {
      agents.runLog(String(m.runId))
        .then((r) => send({ t: 'runlog', id: m.id, ...r }), (e) => send({ t: 'runlog', id: m.id, error: (e as Error).message }));
    } else if (m.t === 'memory') {
      agents.memoryCommand(String(m.op), m.arg ? String(m.arg) : '', m.threadId ? String(m.threadId) : undefined)
        .then((text) => send({ t: 'memory', id: m.id, text }), (e) => send({ t: 'memory', id: m.id, error: (e as Error).message }));
    } else if (m.t === 'policy') {
      applyPolicy(m.patch);
      send({ t: 'snap', snap: snapshot() });
    } else if (m.t === 'desktop') {
      desktopOp(m, local, send).then(send, (e) => send({ t: 'desktop', id: m.id, ok: false, error: (e as Error).message }));
    } else if (m.t === 'transcribe') {
      // A dictation clip, or (cancel) one the window no longer wants: dropped if it has not started.
      const id = String(m.id);
      if (m.cancel) { clips.get(id)?.abort(); clips.delete(id); return; }
      const audio = Buffer.from(String(m.audio ?? ''), 'base64');
      const kind: ClipKind = m.kind === 'partial' || m.kind === 'early' ? m.kind : 'final';
      const ctl = new AbortController();
      clips.get(id)?.abort();
      clips.set(id, ctl);
      whisperLine.submit(audio, { kind, owner: send, signal: ctl.signal })
        .then((text) => send({ t: 'transcribe', id, text }), (e) => { if (!ctl.signal.aborted) send({ t: 'transcribe', id, error: (e as Error).message }); })
        .finally(() => { if (clips.get(id) === ctl) clips.delete(id); });
    }
  }
  ws.on('close', () => {
    sessions.delete(send);
    presence.delete(send);
    viewers.gone(send);
    clearTimeout(authTimeout);
    chats.forEach((c) => c.abort()); // raw chats die with the UI; agent runs keep going
    clips.forEach((c) => c.abort());
  });
}

// Never vanish silently: log what went wrong. A rejected promise nobody handled is logged and the
// node keeps serving; an uncaught exception is logged with its stack before the process carries on.
process.on('unhandledRejection', (e) => console.error(`[ankrd] unhandled rejection: ${(e as Error)?.stack ?? e}`));
process.on('uncaughtException', (e) => console.error(`[ankrd] uncaught exception: ${e.stack ?? e}`));

// The port can still be held for a moment (a restart: the old node is closing its connections).
let listenTries = 0;
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && listenTries++ < 30) {
    if (listenTries === 1) console.log(`[ankrd] port ${cfg.port} busy; retrying for up to 15 s`);
    setTimeout(() => server.listen(cfg.port, cfg.host), 500);
    return;
  }
  console.error(`[ankrd] cannot listen on ${cfg.host}:${cfg.port}: ${e.message}`);
  process.exit(1);
});
server.listen(cfg.port, cfg.host, () => {
  console.log(`[ankrd] ${cfg.name} on http://${cfg.host}:${cfg.port}${cfg.token ? ' (token required)' : ''} · config ${CONFIG_PATH}`);
  if (!isLoopback(cfg.host)) console.log('[ankrd] reachable from the network: clients must send the token from the config file');
});

const shutdown = () => { host.stop(); engines.stop(); desktop?.close(); server.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ───────── self-knowledge and safe restarts (ankr_info, restart_ankr) ─────────

/** Replace secret-looking values (tokens, API keys, passwords) anywhere in a config object. */
function hideSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(hideSecrets);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /token|apikey|password|secret/i.test(k) ? '[hidden]' : hideSecrets(x)]));
  }
  return v;
}

/** What ankr_info reports: live engine state and the settings file as it stands (secrets hidden). */
function nodeState(): Record<string, unknown> {
  let settings: unknown = null;
  try { settings = hideSecrets(JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))); } catch (e) { settings = `unreadable: ${(e as Error).message}`; }
  return {
    node: cfg.name, version: VERSION, pid: process.pid, ui: `http://${cfg.host}:${cfg.port}`,
    engines: engines.statuses().map((e) => ({ id: e.id, label: e.label, url: e.url, kind: e.kind, state: e.state, model: e.model, ctx: e.ctx, slots: e.slots, note: e.note, error: e.error })),
    scheduler: { jobs: scheduler.jobs().length, heldBecause: scheduler.pressure() },
    webSearch: nodeSearch.status(),
    settings,
    restartPending: pendingRestart?.reason ?? null,
  };
}

let pendingRestart: { reason: string; at: number } | null = null;

/** restart_ankr: restart once no agent is working, so the run asking for it can finish first. */
function requestRestart(reason: string): string {
  pendingRestart = { reason, at: Date.now() };
  console.log(`[ankrd] restart requested (${reason}); waiting until no agent is working`);
  return 'Ankr will restart as soon as no agent is working (right after this reply, unless other chats are busy). The UI reconnects by itself, and this chat continues afterwards. Tell the user it is restarting and what the restart applies; do not start more work in this reply.';
}

/**
 * Restart in place: stop listening, start a fresh node with the same command line (detached, its
 * output going to ankrd.log beside the workspaces), then exit. Runs only when the node is idle.
 */
setInterval(() => {
  if (!pendingRestart || !agents.idle()) return;
  const { reason } = pendingRestart;
  pendingRestart = null;
  const logFile = join(dirname(cfg.workspaceRoot ?? join(ANKR_HOME, 'workspaces')), 'ankrd.log');
  console.log(`[ankrd] restarting (${reason}); the new node logs to ${logFile}`);
  host.stop();
  engines.stop();
  desktop?.close();
  server.close();
  setTimeout(() => {
    const fd = openSync(logFile, 'a');
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { cwd: process.cwd(), env: process.env, detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    closeSync(fd);
    setTimeout(() => process.exit(0), 100);
  }, 400);
}, 1000);
