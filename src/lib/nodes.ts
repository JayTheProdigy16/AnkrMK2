/**
 * Connections to Ankr nodes (ankrd instances). The UI can talk to many: the local one through the
 * dev proxy, and remote ones (e.g. a GPU workstation over Tailscale) by URL + token.
 * Exposed as an external store so only the components that show live stats re-render each second.
 */
import { useSyncExternalStore } from 'react';
import type { MemoryChange, ChatRequest, ClientMsg, FileContent, FileEntry, Job, JobRun, Notice, Policy, RunEvent, RunRequest, ServerMsg, Snapshot, Task } from '../../server/types';

export interface NodeConn {
  id: string;
  /** '' = same origin (the dev proxy to the local ankrd). */
  url: string;
  token?: string;
  name: string;
  state: 'connecting' | 'online' | 'offline';
  error?: string;
  snap?: Snapshot;
  /** What the node offers (from its ready message), e.g. 'desktop' when it owns a display. */
  capabilities?: string[];
  /** Rolling history for sparklines: [cpu%, ...gpu util%] per second. */
  history: { cpu: number[]; gpu: Record<string, number[]> };
}

interface Saved { id: string; url: string; token?: string; name?: string }
const KEY = 'ankr.nodes';
const HISTORY = 60;

let nodes: NodeConn[] = [];
const listeners = new Set<() => void>();
/** Live socket per node, and the chat listeners waiting on it. */
const sockets = new Map<string, WebSocket>();
const stopped = new Set<string>();

/** Live delivery uses a socket cursor. The pane records its own cursor as it applies those events. */
type RunListener = (e: RunEvent, seen: number) => void;
interface Follow { node: string; seen: number; on: RunListener }
const follows = new Map<string, Follow>();

/** Request/response calls (file listing and reading), keyed by request id. */
const pending = new Map<string, { node: string; done: (m: ServerMsg) => void }>();

/** Bumped whenever an agent may have changed workspace files, so the artifacts pane refreshes. */
let filesVersion = 0;
const fileListeners = new Set<() => void>();
const FILE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'run_command', 'run_tests', 'start_process', 'read_process', 'stop_process', 'publish_report']);

/** This page's own build (its entry script); undefined under the dev server, which serves sources. */
const OWN_BUILD = typeof document === 'undefined' ? undefined : document.querySelector<HTMLScriptElement>('script[type=module][src*="/assets/index-"]')?.src.match(/(index-[\w-]+\.js)/)?.[1];

const emit = () => { nodes = [...nodes]; listeners.forEach((l) => l()); };
const patch = (id: string, p: Partial<NodeConn>) => {
  nodes = nodes.map((n) => (n.id === id ? { ...n, ...p } : n));
  emit();
};

function persist() {
  localStorage.setItem(KEY, JSON.stringify(nodes.map(({ id, url, token, name }) => ({ id, url, token, name }))));
}

const wsUrl = (n: { url: string }) => {
  if (!n.url) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`;
  return `${n.url.replace(/\/+$/, '').replace(/^http/, 'ws')}/api/ws`;
};

function connect(id: string, delay = 1000) {
  const n = nodes.find((x) => x.id === id);
  if (!n || stopped.has(id)) return;
  let ws: WebSocket;
  // A malformed saved address throws here; it must not stop the app from loading.
  try { ws = new WebSocket(wsUrl(n)); } catch (e) { patch(id, { state: 'offline', error: (e as Error).message }); return; }
  sockets.set(id, ws);
  const send = (m: ClientMsg) => ws.send(JSON.stringify(m));
  ws.onopen = () => { send({ t: 'hello', token: n.token }); send({ t: 'presence', active: present() }); };
  ws.onmessage = (ev) => {
    const m: ServerMsg = JSON.parse(ev.data);
    if (m.t === 'ready') {
      delay = 1000;
      patch(id, { state: 'online', error: undefined, name: nodes.find((x) => x.id === id)?.name || m.node.name, capabilities: m.node.capabilities });
      // Back after a disconnect: ask for whatever the node's runs did meanwhile.
      const runs: Record<string, number> = {};
      for (const [runId, f] of follows) if (f.node === id) runs[runId] = f.seen;
      if (Object.keys(runs).length) send({ t: 'resume', runs });
      readyHandlers.forEach((h) => h(id));
      // The node that served this page now serves a newer build (it was rebuilt and restarted): reload onto it.
      if (!n.url && m.node.ui && OWN_BUILD && m.node.ui !== OWN_BUILD) window.dispatchEvent(new CustomEvent('ankr:ui-update', { detail: m.node.ui }));
    } else if (m.t === 'snap') {
      const cur = nodes.find((x) => x.id === id);
      if (!cur) return;
      const push = (arr: number[] = [], v: number) => [...arr.slice(-(HISTORY - 1)), v];
      const gpu = { ...cur.history.gpu };
      for (const g of m.snap.host?.gpus ?? []) gpu[g.id] = push(gpu[g.id], g.util);
      patch(id, { snap: m.snap, history: { cpu: push(cur.history.cpu, m.snap.host?.cpu.util ?? 0), gpu } });
    } else if (m.t === 'run') {
      const f = follows.get(m.runId);
      // A live event may arrive before a requested replay. Only consume the next event in order.
      if (!f || f.node !== id || m.seq !== f.seen) return;
      f.seen = m.seq + 1;
      f.on(m.ev, f.seen);
      // Finished: stop tracking it (a subagent's 'done' comes before its parent's, so this is safe).
      if (m.ev.type === 'done' || m.ev.type === 'error') follows.delete(m.runId);
      if (m.ev.type === 'tool' && m.ev.state !== 'running' && FILE_TOOLS.has(m.ev.name)) { filesVersion++; fileListeners.forEach((l) => l()); }
    } else if (m.t === 'speak') {
      speakHandlers.forEach((h) => h(m));
    } else if (m.t === 'present') {
      if (id === desktopNode()) presentHandlers.forEach((h) => h(m));
    } else if (m.t === 'tasks') {
      taskHandlers.forEach((h) => h(m.threadId, m.tasks));
    } else if (m.t === 'schedules') {
      schedules = { ...schedules, [id]: m.jobs };
      schedListeners.forEach((l) => l());
    } else if (m.t === 'schedRun' || m.t === 'schedDone') {
      schedHandlers.forEach((h) => h(id, m.t === 'schedRun' ? 'began' : 'ended', m.job, m.run));
    } else if (m.t === 'notices') {
      setNotices(id, m.items);
    } else if (m.t === 'notice') {
      setNotices(id, [...(inbox[id] ?? []).filter((x) => x.id !== m.item.id), m.item]);
      noticeHandlers.forEach((h) => h(id, m.item));
    } else if (m.t === 'files' || m.t === 'file' || m.t === 'steer' || m.t === 'answer' || m.t === 'memory' || m.t === 'runlog' || m.t === 'schedOp' || m.t === 'mem' || m.t === 'tasksFor' || m.t === 'desktop' || m.t === 'transcribe') {
      pending.get(m.id)?.done(m);
    }
  };
  ws.onclose = (ev) => {
    if (sockets.get(id) !== ws) return;
    sockets.delete(id);
    // Requests in flight on this socket are gone (the node frees their slots); tell their panes.
    for (const p of pending.values()) if (p.node === id) p.done({ t: 'error', message: 'connection to node lost' });
    if (stopped.has(id)) return;
    patch(id, { state: 'offline', error: ev.reason || (ev.code === 1006 ? 'unreachable' : `closed (${ev.code})`) });
    setTimeout(() => connect(id, Math.min(delay * 2, 15_000)), delay);
  };
}

export function initNodes() {
  if (nodes.length) return;
  let saved: Saved[] = [];
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { /* corrupt: start fresh */ }
  if (!saved.length) saved = [{ id: 'local', url: '', name: '' }];
  nodes = saved.map((s) => ({ ...s, name: s.name ?? '', state: 'connecting', history: { cpu: [], gpu: {} } }));
  emit();
  nodes.forEach((n) => connect(n.id));
}

/** A node address as typed ("workstation:7420", "http://10.0.0.5:7420/") made a URL, or an error. */
export function nodeUrl(raw: string): { url: string } | { error: string } {
  let text = raw.trim().replace(/\/+$/, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  try {
    const u = new URL(text);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'use an http:// or https:// address' };
    return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
  } catch { return { error: `not an address: ${raw.trim()}` }; }
}

/** Add a node; an address that can't be a URL is refused (saved, it would fail on every load). */
export function addNode(raw: string, token?: string, name?: string): string | undefined {
  const parsed = nodeUrl(raw);
  if ('error' in parsed) return parsed.error;
  const id = `n${Date.now().toString(36)}`;
  nodes = [...nodes, { id, url: parsed.url, token: token?.trim() || undefined, name: name?.trim() ?? '', state: 'connecting', history: { cpu: [], gpu: {} } }];
  persist();
  emit();
  connect(id);
  return undefined;
}

export function removeNode(id: string) {
  stopped.add(id);
  sockets.get(id)?.close();
  sockets.delete(id);
  // The socket's close handler sees it is no longer current and does nothing, so whatever was
  // waiting on this node is told here instead of waiting out its timeout (or for good).
  for (const p of pending.values()) if (p.node === id) p.done({ t: 'error', message: 'node removed' });
  for (const [runId, f] of follows) if (f.node === id) { follows.delete(runId); f.on({ type: 'error', message: 'node removed' }, f.seen); }
  nodes = nodes.filter((n) => n.id !== id);
  persist();
  emit();
}

export function setPolicy(id: string, patch: Partial<Policy>) {
  const ws = sockets.get(id);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'policy', patch } satisfies ClientMsg));
}

export const getNodes = () => nodes;
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
/** A stable boolean snapshot keeps telemetry ticks from rendering every composer. */
export function useConnected(node?: string) {
  return useSyncExternalStore(subscribe, () => nodes.some(n => (!node || n.id === node) && n.state === 'online' && sockets.get(n.id)?.readyState === WebSocket.OPEN));
}

export const useNodes = () => useSyncExternalStore(subscribe, getNodes);
/** One plain value picked from the nodes: re-renders only when it changes, not on every stats tick. */
export const useNodeValue = <T extends string | number | boolean | undefined>(pick: (list: NodeConn[]) => T): T => useSyncExternalStore(subscribe, () => pick(nodes));

export const hasNode = () => nodes.some((n) => n.state === 'online');

/**
 * Pick a node for a request: online, with an engine up, least loaded, and preferring nodes without
 * resource pressure for background work. Node-level schedulers do the fine-grained admission.
 */
function pickNode(priority: ChatRequest['priority']): NodeConn | undefined {
  const score = (n: NodeConn) => {
    const up = n.snap!.engines.filter((e) => e.state === 'up');
    const limit = up.reduce((s, e) => s + e.limit, 0);
    const busy = up.reduce((s, e) => s + e.slots.busy, 0) + n.snap!.jobs.filter((j) => j.state === 'queued').length;
    const pressure = priority !== 'interactive' && n.snap!.pressure.length ? 1 : 0;
    return pressure * 10 + busy / Math.max(1, limit);
  };
  const ready = nodes.filter((n) => n.state === 'online' && n.snap?.engines.some((e) => e.state === 'up'));
  if (ready.length) return ready.sort((a, b) => score(a) - score(b))[0];
  // No engine up anywhere: send it to a node whose engine is starting (or any online node). Its
  // scheduler queues the run ("no engine running") and starts it when an engine comes up.
  const online = nodes.filter((n) => n.state === 'online');
  return online.find((n) => n.snap?.engines.some((e) => e.state === 'loading')) ?? online[0];
}

/**
 * Start an agent run on a node. Runs live on the node: they keep going if this tab disconnects,
 * and the UI catches up on reconnect. Pass `node` to continue a conversation where its history is.
 * Returns the node id used, or null if none could take it.
 */
export function startRun(req: RunRequest, on: RunListener, node?: string): string | null {
  const n = node ? nodes.find((x) => x.id === node && x.state === 'online') : pickNode(req.priority);
  const ws = n && sockets.get(n.id);
  if (!n || ws?.readyState !== WebSocket.OPEN) return null;
  follows.set(req.runId, { node: n.id, seen: 0, on });
  ws.send(JSON.stringify({ t: 'run', req } satisfies ClientMsg));
  return n.id;
}

/**
 * Follow a run this UI was showing before a reload, from event `seen` on. If the socket is already
 * up, ask for the missed events now; otherwise the 'ready' handler does.
 */
export function follow(runId: string, node: string, seen: number, on: RunListener) {
  follows.set(runId, { node, seen, on });
  const ws = sockets.get(node);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'resume', runs: { [runId]: seen } } satisfies ClientMsg));
}

/** Drop a deleted chat's history on its node (best effort: an offline node keeps it). */
export function forgetThread(node: string, threadId: string, workspace?: string) {
  const ws = sockets.get(node);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'forget', threadId, workspace } satisfies ClientMsg));
}

/** Follow a run the node started on its own (a subagent), on the same node as its parent. */
/** Whether this window is still receiving a run's events (it has not ended). */
export const isFollowing = (runId: string) => follows.has(runId);

export function followRun(runId: string, parentRunId: string, on: RunListener) {
  const parent = follows.get(parentRunId);
  if (parent) follow(runId, parent.node, 0, on);
}

export function controlWorker(runId: string, action: 'pause' | 'resume' | 'priority', priority?: number) {
  const f = follows.get(runId);
  const ws = f && sockets.get(f.node);
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ t: 'control', runId, action, priority } satisfies ClientMsg));
  return true;
}

export function stopRun(runId: string) {
  const f = follows.get(runId);
  const ws = f && sockets.get(f.node);
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ t: 'stop', runId } satisfies ClientMsg));
  return true;
}

// ───────── workspace files (artifacts pane) ─────────

function request<T>(node: string, msg: ClientMsg & { id: string }, pick: (m: ServerMsg) => T, timeoutMs = 15_000): Promise<T> {
  const ws = sockets.get(node);
  if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('node offline'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(msg.id); reject(new Error('node did not answer')); }, timeoutMs);
    pending.set(msg.id, {
      node,
      done: (m) => {
        clearTimeout(timer);
        pending.delete(msg.id);
        if (m.t === 'error') reject(new Error(m.message));
        else if ('error' in m && m.error) reject(new Error(m.error));
        else resolve(pick(m));
      },
    });
    ws.send(JSON.stringify(msg));
  });
}

let reqSeq = 0;
export const listWorkspace = (node: string, workspace: string) =>
  request(node, { t: 'files', id: `f${++reqSeq}`, workspace }, (m) => (m.t === 'files' ? m.files ?? [] : []) as FileEntry[]);
export const readWorkspaceFile = (node: string, workspace: string, path: string) =>
  request(node, { t: 'file', id: `f${++reqSeq}`, workspace, path }, (m) => (m.t === 'file' ? m.file : undefined) as FileContent);

/**
 * Add direction to a running agent. Resolves false when the run can no longer take it (it already
 * finished): send the text as a new message instead.
 */
export function steerRun(runId: string, message: string): Promise<boolean> {
  const f = follows.get(runId);
  if (!f) return Promise.resolve(false);
  return request(f.node, { t: 'steer', id: `s${++reqSeq}`, runId, message }, (m) => m.t === 'steer' && m.ok).catch(() => false);
}

/** Answer an agent's question. Empty answer = leave it to the agent. False if it was no longer waiting. */
export function answerQuestion(runId: string, questionId: string, answer: string): Promise<boolean> {
  const f = follows.get(runId);
  if (!f) return Promise.resolve(false);
  return request(f.node, { t: 'answer', id: `a${++reqSeq}`, runId, questionId, answer }, (m) => m.t === 'answer' && m.ok).catch(() => false);
}

/** Changes when agents may have written files; use as an effect dependency to refetch. */
export function useFilesVersion() {
  return useSyncExternalStore((l) => { fileListeners.add(l); return () => fileListeners.delete(l); }, () => filesVersion);
}

/**
 * Run a memory command (/memory, /compact, /dream, …) on the node holding this chat, or the best
 * available one (memory is per node). Resolves with Markdown to show. Dream can take minutes.
 */
export function memoryCommand(op: string, arg: string, threadId: string, node?: string): Promise<string> {
  const n = node ? nodes.find((x) => x.id === node && x.state === 'online') : pickNode('interactive') ?? nodes.find((x) => x.state === 'online');
  if (!n) return Promise.reject(new Error(node ? 'the node holding this chat is offline' : 'no node connected'));
  return request(n.id, { t: 'memory', id: `m${++reqSeq}`, op, arg, threadId }, (m) => (m.t === 'memory' ? m.text ?? '' : ''), op === 'dream' || op === 'compact' ? 30 * 60_000 : 30_000);
}

/** A run's events (a subagent's conversation), from the node's memory or its saved log. */
export function runLog(node: string, runId: string): Promise<{ events: RunEvent[]; title: string; live: boolean; seq: number }> {
  return request(node, { t: 'runlog', id: `l${++reqSeq}`, runId }, (m) => {
    if (m.t !== 'runlog') return { events: [], title: '', live: false, seq: 0 };
    return { events: m.events ?? [], title: m.title ?? 'Subagent', live: !!m.live, seq: m.seq ?? 0 };
  }, 30_000);
}

/** Only a new chat may move to a different node. Worker logs belong to the original node. */
export function nodeFor(node?: string): string | undefined {
  if (node) return nodes.find((x) => x.id === node && x.state === 'online')?.id;
  return (pickNode('interactive') ?? nodes.find((x) => x.state === 'online'))?.id;
}

// ───────── scheduled work ─────────

/** Scheduled jobs per node (the node sends the whole list on connect and on every change). */
let schedules: Record<string, Job[]> = {};
const schedListeners = new Set<() => void>();
const schedHandlers = new Set<(node: string, kind: 'began' | 'ended', job: Job, run: JobRun) => void>();
export const schedulesNow = () => schedules;
export const useSchedules = () => useSyncExternalStore((l) => { schedListeners.add(l); return () => schedListeners.delete(l); }, () => schedules);
/** Scheduled runs starting and finishing, on any node (App wires this to panes and notifications). */
export function onScheduled(h: (node: string, kind: 'began' | 'ended', job: Job, run: JobRun) => void) {
  schedHandlers.add(h);
  return () => { schedHandlers.delete(h); };
}
export function schedOp(node: string, op: 'pause' | 'resume' | 'run' | 'delete', jobId: string): Promise<void> {
  return request(node, { t: 'schedOp', id: `j${++reqSeq}`, op, jobId }, () => undefined);
}

// ───────── the inbox ─────────

/** Notices per node, newest last (the node sends the list on connect and when read state changes). */
let inbox: Record<string, Notice[]> = {};
const inboxListeners = new Set<() => void>();
const noticeHandlers = new Set<(node: string, n: Notice) => void>();
function setNotices(node: string, items: Notice[]) {
  inbox = { ...inbox, [node]: items };
  inboxListeners.forEach((l) => l());
}
export const useNotices = () => useSyncExternalStore((l) => { inboxListeners.add(l); return () => inboxListeners.delete(l); }, () => inbox);
export const noticesNow = () => inbox;
/** A new notice arrived live (not the list sent on connect): App toasts or pops it up. */
export function onNotice(h: (node: string, n: Notice) => void) { noticeHandlers.add(h); return () => { noticeHandlers.delete(h); }; }
/** Mark notices read on their node (every window follows). Applied here at once. */
export function markRead(node: string, sel: { ids?: string[]; threadId?: string; all?: boolean }) {
  const items = inbox[node];
  if (!items) return;
  const hit = (x: Notice) => !x.read && (sel.all || sel.ids?.includes(x.id) || (!!sel.threadId && x.threadId === sel.threadId));
  if (!items.some(hit)) return;
  setNotices(node, items.map((x) => (hit(x) ? { ...x, read: Date.now(), held: undefined } : x)));
  const ws = sockets.get(node);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'noticeRead', ...sel } satisfies ClientMsg));
}

/** Is someone at this window: visible, with input in the last two minutes? */
let lastInput = Date.now();
const present = () => typeof document !== 'undefined' && document.visibilityState === 'visible' && Date.now() - lastInput < 120_000;
let told: boolean | undefined;
let toldAt = 0;
/** Tell every node when that changes (and once a minute while it holds), so pushes to the phone wait while you're here. */
function sayPresence(force = false) {
  const now = present();
  if (!force && now === told && (!now || Date.now() - toldAt < 60_000)) return;
  told = now;
  toldAt = Date.now();
  for (const ws of sockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'presence', active: now } satisfies ClientMsg));
}
if (typeof window !== 'undefined') {
  const input = () => { lastInput = Date.now(); sayPresence(); };
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'pointermove']) window.addEventListener(ev, input, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') lastInput = Date.now(); sayPresence(true); });
  setInterval(() => sayPresence(), 30_000);
}

/** Memory pane requests (see MemoryPane). */
export function memoryOp<T>(node: string, op: 'browse' | 'view' | 'diff' | 'restore', arg?: string): Promise<T> {
  return request(node, { t: 'mem', id: `y${++reqSeq}`, op, arg }, (m) => (m.t === 'mem' ? m.data : undefined) as T, 30_000);
}

export function changeMemory(node: string, change: MemoryChange): Promise<string> {
  return request(node, { t: 'mem', id: `y${++reqSeq}`, op: 'change', change }, (m) => (m.t === 'mem' ? String(m.data) : ''), 30_000);
}

// ───────── task lists ─────────

const taskHandlers = new Set<(threadId: string, tasks: Task[]) => void>();
const readyHandlers = new Set<(node: string) => void>();
/** A chat's task list changed on a node (whichever run changed it). */
export function onTaskList(h: (threadId: string, tasks: Task[]) => void) { taskHandlers.add(h); return () => { taskHandlers.delete(h); }; }
/** A node (re)connected: catch up on what changed meanwhile. */
export function onNodeReady(h: (node: string) => void) { readyHandlers.add(h); return () => { readyHandlers.delete(h); }; }
export function fetchTaskLists(node: string, chats: { threadId: string; workspace: string }[]): Promise<Record<string, Task[]>> {
  return request(node, { t: 'getTasks', id: `k${++reqSeq}`, chats }, (m) => (m.t === 'tasksFor' ? m.lists : {}), 20_000);
}

// ───────── the desktop (Agentic Mode's real windows) ─────────

type DesktopMsg = Extract<ClientMsg, { t: 'desktop' }>;
export type DesktopReply = Extract<ServerMsg, { t: 'desktop' }>;

/** The node that owns this screen's desktop: the local one (same origin) when it offers it. */
export function desktopNode(): string | undefined {
  const online = nodes.filter((n) => n.state === 'online' && n.capabilities?.includes('desktop'));
  return (online.find((n) => !n.url) ?? online[0])?.id;
}

/** Ask the desktop node; resolves with its reply (ok false and an error when it can't). */
export function desktopRequest(op: DesktopMsg['op'], args: Omit<DesktopMsg, 't' | 'id' | 'op'> = {}, timeoutMs = 12_000): Promise<DesktopReply> {
  const node = desktopNode();
  if (!node) return Promise.resolve({ t: 'desktop', id: '', ok: false, error: 'no desktop' });
  return request(node, { t: 'desktop', id: `d${++reqSeq}`, op, ...args }, (m) => m as DesktopReply, timeoutMs)
    .catch((e: Error) => ({ t: 'desktop' as const, id: '', ok: false, error: e.message }));
}

// ───────── voice ─────────

type SpeakMsg = Extract<ServerMsg, { t: 'speak' }>;
const speakHandlers = new Set<(m: SpeakMsg) => void>();
/** An agent's speak tool, on any node: say this or play this. */
export function onSpeak(h: (m: SpeakMsg) => void) { speakHandlers.add(h); return () => { speakHandlers.delete(h); }; }

export type PresentMsg = Extract<ServerMsg, { t: 'present' }>;
const presentHandlers = new Set<(m: PresentMsg) => void>();
/** The desktop node asks where the user should watch the agent's computer use (desktop.ts). */
export function onPresent(h: (m: PresentMsg) => void) { presentHandlers.add(h); return () => { presentHandlers.delete(h); }; }

/** A WAV clip (base64) to text, by the node's Whisper server. An aborted request is not waited for. */
export function transcribeAudio(node: string | undefined, audio: string, signal?: AbortSignal, kind: 'final' | 'early' | 'partial' = 'final'): Promise<string> {
  const id = nodeFor(node) ?? nodes.find((n) => n.state === 'online')?.id;
  if (!id) return Promise.reject(new Error('no node connected'));
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  const reqId = `v${++reqSeq}`;
  // 30 s with Whisper, and time waiting behind the clips ahead of it.
  const answer = request(id, { t: 'transcribe', id: reqId, audio, kind }, (m) => {
    if (m.t !== 'transcribe') throw new Error('unexpected reply');
    if (m.error) throw new Error(m.error);
    return m.text ?? '';
  }, 60_000);
  if (!signal) return answer;
  return new Promise((resolve, reject) => {
    const abort = () => {
      // Not wanted any more: the node drops it, so Whisper is not kept busy with it.
      pending.delete(reqId);
      const ws = sockets.get(id);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'transcribe', id: reqId, cancel: true }));
      reject(new DOMException('aborted', 'AbortError'));
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
