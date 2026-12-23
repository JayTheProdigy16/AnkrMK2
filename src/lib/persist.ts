/**
 * UI state across reloads: workspaces, panes, their messages, and closed chats, in IndexedDB
 * (localStorage's ~5 MB is too small for long tool-heavy chats). The model-side history lives on
 * the node (threads/<pane id>.json), so a restored chat continues where it left off.
 *
 * A copy also goes to the local node (/api/uistate), so the browser UI and the desktop app (which
 * have separate storage) open the same workspace: whichever saved last wins on load.
 */
import { isBusy, reducer, type Pane, type State } from './store';
import { paneIds } from './layout';

const DB = 'ankr';
const STORE = 'kv';
const KEY = 'state';
const VERSION = 1;
const SAVE_DELAY_MS = 500;
/** Synchronous copy written as the page goes away: an IndexedDB write started then may never land. */
const BACKUP = 'ankr.state.backup';
/** When the backup was saved, kept beside it so it can be compared without parsing megabytes. */
function backupAt(): number {
  try {
    const at = localStorage.getItem(`${BACKUP}.at`);
    if (at !== null) return Number(at) || 0;
    return JSON.parse(localStorage.getItem(BACKUP) ?? 'null')?.at ?? 0; // saved before the time was kept beside it
  } catch { return 0; }
}
function dropBackup() { try { localStorage.removeItem(BACKUP); localStorage.removeItem(`${BACKUP}.at`); } catch { /* no storage */ } }

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  return (db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}

// Alternative front ends still exchange version-1 snapshots with the node. IndexedDB uses an
// atomic manifest plus separately keyed layout, pane metadata and message pages. Updating a
// streaming pane only clones changed pages and its cursor. The old snapshot migrates on first save.
const PAGE = 32;
const LAYOUT = 'layout';
interface Manifest { v: 2; at: number; revision: string; pages: Record<string, number> }
interface LayoutRecord extends Omit<State, 'panes' | 'archive'> {
  paneIds: string[];
  archive: { id: string; closedAt: number }[];
}
const paneKey = (id: string) => 'pane/' + encodeURIComponent(id);
const pageKey = (id: string, page: number) => paneKey(id) + '/' + page;
const sessionId = Math.random().toString(36).slice(2);
let revision = 0;
let committed: { revision: string; panes: Map<string, Pane>; layout: string } | undefined;

async function readLocal(): Promise<Saved | undefined> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    // Older embedded IndexedDB implementations can continue using the existing single key.
    if (!store.getAll) {
      const req = store.get(KEY);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
      return;
    }
    const head: IDBRequest<Manifest | Saved | undefined> = store.get(KEY);
    let layout: IDBRequest<LayoutRecord>;
    const reads = new Map<string, { pane: IDBRequest<Pane>; chunks: IDBRequest<Pane['messages']>[] }>();
    head.onsuccess = () => {
      const index = head.result;
      if (!index || index.v !== 2 || !('pages' in index)) return;
      layout = store.get(LAYOUT);
      for (const [id, count] of Object.entries(index.pages)) {
        reads.set(id, { pane: store.get(paneKey(id)), chunks: Array.from({ length: count }, (_, j) => store.get(pageKey(id, j))) });
      }
    };
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => {
      const index = head.result;
      if (!index || 'state' in index) return resolve(index);
      try {
        const { paneIds, archive, ...rest } = layout.result;
        const panes = new Map<string, Pane>();
        for (const [id, pending] of reads) {
          const messages = pending.chunks.flatMap(r => {
            if (!Array.isArray(r.result)) throw new Error('Missing message page');
            return r.result;
          });
          if (pending.pane.result?.id !== id) throw new Error('Missing pane');
          panes.set(id, { ...pending.pane.result, messages });
        }
        const getPane = (id: string) => {
          const pane = panes.get(id);
          if (!pane) throw new Error('Incomplete saved layout');
          return pane;
        };
        const state = { ...rest, panes: Object.fromEntries(paneIds.map(id => [id, getPane(id)])),
          archive: archive.map(({ id, closedAt }) => ({ pane: getPane(id), closedAt })) };
        committed = { revision: index.revision, panes, layout: JSON.stringify(layout.result) };
        resolve({ v: VERSION, at: index.at, state });
      } catch (e) { reject(e); }
    };
  });
}

async function writeLocal(snap: Saved): Promise<void> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => resolve();
    if (!store.getAll) { store.put(snap, KEY); return; }
    const head: IDBRequest<Manifest | Saved | undefined> = store.get(KEY);
    head.onsuccess = () => {
      const index = head.result;
      if ((index?.at ?? 0) > (snap.at ?? 0)) return;
      const previous = index && 'pages' in index ? index : undefined;
      // Another window can modify this DB between saves. Never reuse a cache from a different revision.
      const cache = previous && previous.revision === committed?.revision ? committed : undefined;
      const { panes: live, archive, ...rest } = snap.state;
      const layout: LayoutRecord = { ...rest, paneIds: Object.keys(live),
        archive: archive.map(({ pane, closedAt }) => ({ id: pane.id, closedAt })) };
      const serialized = JSON.stringify(layout);
      if (cache?.layout !== serialized) store.put(layout, LAYOUT);
      const panes = new Map([...archive.map(x => x.pane), ...Object.values(live)].map(p => [p.id, p]));
      const pages: Record<string, number> = Object.create(null);
      for (const [id, pane] of panes) {
        const old = cache?.panes.get(id);
        const { messages, ...metadata } = pane;
        pages[id] = Math.ceil(messages.length / PAGE);
        if (pane === old) continue;
        store.put(metadata, paneKey(id));
        if (messages === old?.messages) continue;
        for (let j = 0; j < pages[id]; ++j) {
          const start = j * PAGE, end = Math.min(start + PAGE, messages.length);
          let dirty = !old || end !== Math.min(start + PAGE, old.messages.length);
          for (let i = start; !dirty && i < end; i++) dirty = messages[i] !== old!.messages[i];
          if (dirty) store.put(messages.slice(start, end), pageKey(id, j));
        }
      }
      for (const [id, count] of Object.entries(previous?.pages ?? {})) {
        if (!panes.has(id)) store.delete(paneKey(id));
        for (let j = pages[id] ?? 0; j < count; ++j) store.delete(pageKey(id, j));
      }
      const stamp = sessionId + '-' + ++revision;
      store.put({ v: 2, at: snap.at!, revision: stamp, pages } satisfies Manifest, KEY);
      tx.oncomplete = () => { committed = { revision: stamp, panes, layout: serialized }; resolve(); };
    };
  });
}

const NODE_STATE = '/api/uistate';
/** The node's copy (shared with the desktop app) is the whole workspace, megabytes once there is
 *  history: pushed at most every 30 s while things change, and at once when the page is hidden.
 *  IndexedDB, written every few seconds, covers the time in between on this machine. */
const NODE_SAVE_DELAY_MS = 30_000;

async function fromNode(): Promise<Saved | undefined> {
  try {
    // Leave room for IndexedDB and the backup to win before App's 3s startup timeout.
    const r = await fetch(NODE_STATE, { cache: 'no-store', signal: AbortSignal.timeout(2000) });
    return r.status === 200 ? await r.json() : undefined;
  } catch { return undefined; /* no local node (or an old one): local storage only */ }
}

/** A workspace with nothing in it (a fresh install): never pushed, and never preferred over a real one. */
const blank = (s?: State) => !s || (!Object.values(s.panes ?? {}).some((p) => p.messages?.length) && !s.archive?.length);

let nodeTimer: ReturnType<typeof setTimeout> | undefined;
let nodeLatest: Saved | null = null;
function toNode(snap: Saved) {
  if (blank(snap.state)) return;
  nodeLatest = snap;
  nodeTimer ??= setTimeout(() => {
    nodeTimer = undefined;
    const body = JSON.stringify(nodeLatest);
    nodeLatest = null;
    fetch(NODE_STATE, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body }).catch(() => { /* node down: next save retries */ });
  }, NODE_SAVE_DELAY_MS);
}

/** Restore the workspace and mark live panes for replay from their last applied event. */
export async function loadState(): Promise<State | null> {
  let saved: Saved | undefined;
  const node = fromNode();
  try { saved = await readLocal(); } catch { /* fall back to the backup */ }
  try {
    const b: Saved = JSON.parse(localStorage.getItem(BACKUP) ?? 'null');
    if (b && (!saved || (b.at ?? 0) > (saved.at ?? 0))) saved = b;
  } catch { /* corrupt backup */ }
  const n = await node;
  const nodeOk = n?.v === VERSION && !!n.state?.workspaces?.length && !blank(n.state);
  if (nodeOk && (!saved || blank(saved.state) || (n!.at ?? 0) > (saved.at ?? 0))) saved = n;
  // This copy is the newest real one: hand it to the node so the other clients get it.
  else if (saved && !blank(saved.state) && (!nodeOk || (n!.at ?? 0) < (saved.at ?? 0))) toNode({ ...saved, at: saved.at ?? Date.now() });
  if (!saved || saved.v !== VERSION || !saved.state?.workspaces?.length) return null;
  const s = saved.state;
  const panes: Record<string, Pane> = {};
  for (const p of Object.values(s.panes ?? {})) {
    const node = p.node ?? (p.parentId ? s.panes[p.parentId]?.node : undefined);
    const live = !!p.runId && !!node;
    panes[p.id] = {
      ...p,
      node,
      messages: live ? p.messages : p.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
      ...(live ? { note: 'reconnecting' } : isBusy(p.status) ? { status: 'idle', note: undefined, runId: undefined } : {}),
    };
  }
  const ids = new Set(Object.keys(panes));
  const workspaces = s.workspaces.map((w) => ({ ...w, focus: w.focus && ids.has(w.focus) ? w.focus : null, max: w.max && ids.has(w.max) ? w.max : null }));
  let restored: State = {
    ...s,
    panes,
    workspaces,
    activeWs: workspaces.some((w) => w.id === s.activeWs) ? s.activeWs : workspaces[0].id,
    palette: false,
    archive: s.archive ?? [],
  };
  // The page may have closed during the short delay that groups a batch of subagent panes.
  const placed = new Set(workspaces.flatMap((w) => w.layout ? paneIds(w.layout) : []));
  const unplaced = new Map<string, string[]>();
  for (const p of Object.values(panes)) {
    if (!p.parentId || !panes[p.parentId] || placed.has(p.id)) continue;
    unplaced.set(p.parentId, [...(unplaced.get(p.parentId) ?? []), p.id]);
  }
  for (const [parent, ids] of unplaced) restored = reducer(restored, { type: 'attach', parent, ids });
  return restored;
}

interface Saved { v: number; at?: number; state: State }

let timer: ReturnType<typeof setTimeout> | undefined;
let latest: Saved | null = null;

let last: Saved | null = null;
const write = () => {
  timer = undefined;
  if (!latest) return;
  const snap = latest;
  last = snap;
  latest = null;
  toNode(snap);
  writeLocal(snap)
    .then(() => {
      // IndexedDB now has this state: drop the backup unless it holds something newer.
      if (backupAt() <= (snap.at ?? 0)) dropBackup();
    })
    .catch((e) => console.warn('ankr: saving UI state failed', e));
};

/** Save soon (coalesces bursts like streaming). */
export function saveState(s: State) {
  // Timestamp the change itself. A background tab can resume and flush long after another
  // window has saved a newer conversation.
  latest = { v: VERSION, at: Date.now(), state: { ...s, palette: false } };
  timer ??= setTimeout(write, SAVE_DELAY_MS);
}

let backedUpAt = 0;

/** Save now: the page is going away (or hidden, and may be killed). */
export function flushState() {
  if (timer) { clearTimeout(timer); write(); }
  if (nodeTimer && nodeLatest) {
    clearTimeout(nodeTimer);
    nodeTimer = undefined;
    const body = JSON.stringify(nodeLatest);
    nodeLatest = null;
    fetch(NODE_STATE, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive: body.length < 60_000 }).catch(() => {});
  }
  // Also synchronously, in case the IndexedDB write doesn't finish before the page dies.
  // Only when something changed since the last backup, and only while it fits: localStorage holds
  // about 5 MB, and serializing a larger workspace on every hide is work that can only fail.
  // Another window may have backed up something newer: its time is kept beside the backup (small,
  // so it is cheap to read).
  if (last && (last.at ?? 0) > backedUpAt) {
    backedUpAt = last.at ?? 0;
    const body = backupAt() <= backedUpAt ? JSON.stringify(last) : '';
    if (body && body.length < 4_000_000) try { localStorage.setItem(BACKUP, body); localStorage.setItem(`${BACKUP}.at`, String(backedUpAt)); } catch { /* over quota: IndexedDB only */ }
  }
}
