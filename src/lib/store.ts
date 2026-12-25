import { createContext, useContext, type Dispatch } from 'react';
import { attach, place, rebalance, removePane, setRatio, paneIds, type Layout, type Dir } from './layout';
import type { Notice, RunMetrics, WorkerResult, Task } from '../../server/types';

let seq = 0;
export const uid = (p = 'x') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

export type PaneKind = 'chat' | 'report' | 'resources' | 'artifacts' | 'tasks' | 'memory';
export type PaneStatus = 'idle' | 'queued' | 'thinking' | 'streaming' | 'waiting' | 'asking' | 'done' | 'error';

export interface ToolCall {
  name: string;
  arg: string;
  state: 'running' | 'done' | 'error' | 'unknown';
  result?: string;
  ms?: number;
  /** Output so far while the command runs (live view). Cleared when the result arrives. */
  live?: string;
}

export interface Message {
  id: string;
  role: 'user' | 'agent' | 'system';
  text: string;
  tool?: ToolCall;
  reasoning?: string;
  streaming?: boolean;
  /** An agent's question (ask_user). `from`: the subagent that asked, when shown in its parent's pane. */
  ask?: Question;
  /** A spawn_subagent row: the subagent run it started, so its conversation can be opened again. */
  subRunId?: string;
  /** Which engine and model produced this reply (from the run's start event). */
  by?: { engine: string; model?: string; fallback?: boolean };
  /** Ankr wrote this on its own (reach_out, a check-in, a reminder): where it came from. */
  outreach?: string;
  ts: number;
}

export interface Question {
  runId: string;
  id: string;
  question: string;
  options?: string[];
  multiSelect?: boolean;
  /** Keep answers separate from the message being composed when the question arrived. */
  draft?: { text: string; choices: string[]; multiple: boolean };
  context?: string;
  from?: string;
  /** Set once answered; '' with skipped = left to the agent. */
  answer?: string;
  skipped?: boolean;
  /** The run ended before an answer. */
  expired?: boolean;
  /** Questions in this chat queued behind this one when it was shown (they show after it, one at a time). */
  waiting?: number;
}

/** One row per native worker or lead run. Reviewer counters stay separate from its worker. */
export interface RunRecord {
  id: string;
  /** A worker's last event reflected in the parent, for following it without an open worker pane. */
  seen?: number;
  title: string;
  profile?: string;
  worker?: boolean;
  deadline?: number;
  metrics?: RunMetrics;
  reviewers?: Record<string, RunMetrics>;
  state?: 'queued' | 'running' | 'paused';
  priority?: number;
  result?: WorkerResult;
  review?: 'accept' | 'revise' | 'error';
  ended?: boolean;
}

export interface Pane {
  activity?: RunRecord[];
  /** Detached report sent only with the first message of a new independent chat. */
  workerEvidence?: string;
  /** Queued by an explicit user action. Cleared when the next request is sent. */
  resumeWorker?: string;
  id: string;
  ws: string;
  kind: PaneKind;
  title: string;
  model: string;
  /** Where it actually ran: "node · engine", once a real engine served it. */
  engine?: string;
  /** A scheduled job's chat: the start time of the newest run shown in it. */
  schedShown?: number;
  /** Local-model tokens of the chat's latest request (with its subagents): sent, received, time, peak rate. */
  usage?: { sent: number; received: number; ms: number; peak: number; cached?: number };
  /** Node holding this pane's conversation history; later messages go to the same node. */
  node?: string;
  /** Agent run in progress (for the stop button). */
  runId?: string;
  parentId?: string;
  hue: number;
  messages: Message[];
  status: PaneStatus;
  note?: string;
  doc?: string;
  /** Artifacts pane: the file being previewed. */
  file?: string;
  /** Tasks pane: the orchestrator's task list (parentId is the chat pane it belongs to). */
  tasks?: Task[];
  /** Chat pane: the user closed its tasks pane, so updates don't reopen it. */
  tasksClosed?: boolean;
  draft: string;
  tokens: number;
  createdAt: number;
  /** A pane showing a past run's conversation (a reopened subagent), by run id. */
  viewRun?: string;
  /** Run events this pane has applied, saved together with the visible messages. */
  runSeen?: number;
}

/** A closed chat, kept so it can be reopened (its history also stays on the node). */
export interface Archived { pane: Pane; closedAt: number }

export interface Workspace {
  id: string;
  name: string;
  /** Folder on the node its agents work in (under workspaceRoot). Set once: renaming keeps it. */
  folder?: string;
  layout: Layout | null;
  focus: string | null;
  max: string | null;
  tabs?: boolean;
  recent?: string[];
  /** Agentic Mode: the chat its conversation shows (otherwise the focused or newest one); '' = a new one, not yet started. */
  agent?: string | null;
  /** Agentic Mode: the pane in front on the stage, if any. */
  front?: string | null;
}

export interface State {
  panes: Record<string, Pane>;
  workspaces: Workspace[];
  activeWs: string;
  palette: boolean;
  sidebar: boolean;
  /** Closed chats, newest first. */
  archive: Archived[];
  /** Scheduled jobs: the time of the newest run the user has seen, per job id (for unread badges). */
  schedSeen?: Record<string, number>;
  /** Ankr's messages (inbox notices) already put into chats here, by notice id. */
  outreachSeen?: string[];
  /** Desktop Mode (panes you arrange) or Agentic Mode (the conversation has the screen). A view only. */
  mode?: 'desktop' | 'agentic';
}

export type Action =
  /** dir: only when the user picked a side (Alt+\\ right, Alt+- below); otherwise Ankr finds room. */
  | { type: 'addPanes'; panes: Pane[]; target?: string; dir?: Dir; focus?: boolean; place?: boolean }
  /** Put already-added panes into the layout (used to group subagents spawned together). */
  | { type: 'place'; ids: string[]; target?: string; dir?: Dir; focus?: boolean; fallback?: string }
  /**
   * Put already-added panes in `parent`'s companion column (right of it, shared by everything its
   * agent opens). `top`: above what's there. Falls back to beside the focused pane if the parent is gone.
   */
  | { type: 'attach'; ids: string[]; parent: string; top?: boolean; focus?: boolean }
  | { type: 'closePane'; id: string; auto?: boolean }
  /** Show a workspace file in the workspace's artifacts pane, opening one if needed. */
  | { type: 'openArtifacts'; ws: string; file?: string; target?: string }
  | { type: 'focus'; id: string }
  | { type: 'ratio'; id: string; ratio: number }
  | { type: 'pushMsg'; pane: string; msg: Message }
  | { type: 'patchMsg'; pane: string; id: string; patch: Partial<Message> }
  /** Update a question card (answered), wherever it is shown in this pane. */
  | { type: 'draftAnswer'; pane: string; runId: string; id: string; draft: Question['draft'] }
  | { type: 'patchAsk'; pane: string; runId: string; id: string; patch: Partial<Question> }
  /** A run ended: its unanswered questions can't be answered any more. */
  | { type: 'expireAsks'; pane: string; runId: string; settleTools?: boolean }
  | { type: 'appendStream'; pane: string; id: string; text: string; reasoning: string; runId?: string; seen?: number }
  /** Live output of a running command, appended to its tool row (keeps the last 200k characters). */
  | { type: 'appendToolOutput'; pane: string; id: string; text: string }
  /** A chat pane's agent replaced its task list: update its tasks pane, opening one if needed. */
  | { type: 'tasks'; parent: string; tasks: Task[] }
  /** The parent's run ended: close its tasks pane if every task is settled and no new run started.
   *  Unlike closing it by hand, this doesn't stop the next run's task list from reopening it. */
  | { type: 'tidyTasks'; parent: string }
  | { type: 'activity'; pane: string; row: RunRecord; reviewerId?: string }
  | { type: 'patchPane'; id: string; patch: Partial<Pane> }
  /** A run's own status: applied only while the pane still belongs to that run (or to none), so a
   *  finished or replayed run never clears the run the pane has moved on to. */
  | { type: 'patchRun'; id: string; runId?: string; patch: Partial<Pane> }
  | { type: 'runSeen'; pane: string; runId: string; seen: number }
  | { type: 'toggleMax' }
  | { type: 'toggleTabs' }
  | { type: 'palette'; open?: boolean }
  | { type: 'switchWs'; id: string }
  | { type: 'newWs'; name: string }
  | { type: 'renameWs'; id: string; name: string }
  /** Close a workspace: its chats go to history. Refused for the last one. */
  | { type: 'closeWs'; id: string }
  | { type: 'sidebar' }
  /** Replace everything with saved state (startup). */
  | { type: 'hydrate'; state: State }
  /** Reopen a closed chat in the active workspace. */
  | { type: 'reopen'; id: string }
  | { type: 'forgetArchived'; id: string }
  | { type: 'schedSeen'; job: string; at: number }
  /** Ankr spoke first: its message goes into that chat (reopened from History, or a new one, not placed). Once per notice. */
  | { type: 'outreach'; node: string; notice: Notice }
  /** Bring a chat into view: focus it, placing it first if it isn't in its workspace's layout. */
  | { type: 'show'; id: string }
  /** Switch between Desktop Mode and Agentic Mode (toggles without `mode`). */
  | { type: 'mode'; mode?: 'desktop' | 'agentic' }
  /** Agentic Mode: bring a pane in front on the stage, or send the one in front back (null). */
  | { type: 'front'; id: string | null }
  /** Agentic Mode: show this chat as the conversation (null: the next message starts a new one). */
  | { type: 'agentChat'; id: string | null };

const HUES = [62, 190, 290, 145, 15, 240, 330, 100];
let hueIdx = 0;
export const nextHue = () => HUES[hueIdx++ % HUES.length];

export function makePane(p: Partial<Pane> & { ws: string; title: string }): Pane {
  return {
    id: uid('p'),
    kind: 'chat',
    model: '',
    hue: nextHue(),
    messages: [],
    status: 'idle',
    draft: '',
    tokens: 0,
    createdAt: Date.now(),
    ...p,
  };
}

export const isBusy = (s: PaneStatus) => s === 'queued' || s === 'thinking' || s === 'streaming' || s === 'waiting' || s === 'asking';

const mapWs = (s: State, id: string, f: (w: Workspace) => Workspace): State => ({
  ...s,
  workspaces: s.workspaces.map((w) => (w.id === id ? f(w) : w)),
});

/** Remember which tab to show in a compact group when focus moves elsewhere. */
function selectPane(w: Workspace, id: string): Workspace {
  const recent = [id, ...(w.recent ?? []).filter(p => p !== id)];
  return { ...w, focus: id, recent, max: w.max ? id : null };
}

const mapPane = (s: State, id: string, f: (p: Pane) => Pane): State =>
  s.panes[id] ? { ...s, panes: { ...s.panes, [id]: f(s.panes[id]) } } : s;

const mapMsg = (s: State, pane: string, id: string, f: (m: Message) => Message) =>
  mapPane(s, pane, (p) => ({ ...p, messages: p.messages.map((m) => (m.id === id ? f(m) : m)) }));

/** An interrupted command might already have taken effect. Preserve its output without claiming success or failure. */
function settleMessage(m: Message, runId?: string, settleTools = true): Message {
  if (m.ask && (!runId || m.ask.runId === runId) && m.ask.answer === undefined && !m.ask.expired)
    return { ...m, ask: { ...m.ask, expired: true, draft: undefined } };
  if (!settleTools) return m;
  if (m.tool?.state === 'running') {
    const { live, ...tool } = m.tool;
    const result = 'Outcome unknown. Check before retrying.' + (live ? '\n' + live : '');
    return { ...m, tool: { ...tool, state: 'unknown', result } };
  }
  return m.streaming ? { ...m, streaming: false } : m;
}

/**
 * Put new top-level panes into their workspace's layout as a block beside `target`'s group (or
 * wherever there is room, see layout.place). `dir` only when the user chose a side.
 */
function placeIds(s: State, ids: string[], target: string | undefined, dir: Dir | undefined, focus?: boolean): State {
  if (!ids.length) return s;
  const wsId = s.panes[ids[0]].ws;
  return mapWs(s, wsId, (w) => {
    const t = target && w.layout && paneIds(w.layout).includes(target) ? target : w.focus ?? undefined;
    const next = { ...w, layout: place(w.layout ?? null, ids, t, dir), tabs: dir ? false : w.tabs, max: null };
    return focus === false && w.focus ? next : selectPane(next, ids[0]);
  });
}

/** Height share in a companion column: a task list needs little, a report a lot. */
const weightOf = (s: State) => (id: string) => {
  const k = s.panes[id]?.kind;
  return k === 'tasks' ? 0.7 : k === 'report' ? 2 : 1;
};

function attachIds(s: State, ids: string[], parent: string, top?: boolean, focus?: boolean): State {
  const live = ids.filter((id) => s.panes[id]);
  if (!live.length) return s;
  const wsId = s.panes[live[0]].ws;
  const w = s.workspaces.find((x) => x.id === wsId);
  const attached = w?.layout ? attach(w.layout, parent, live, top) : null;
  if (!attached) return placeIds(s, live, undefined, undefined, focus);
  return mapWs(s, wsId, (x) => {
    const next = { ...x, layout: rebalance(attached, weightOf(s)) };
    return focus || !x.focus ? selectPane(next, live[0]) : next;
  });
}

export function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'addPanes': {
      if (!a.panes.length) return s;
      const panes = { ...s.panes };
      for (const p of a.panes) panes[p.id] = p;
      const next = { ...s, panes };
      const placed = a.place === false ? next : placeIds(next, a.panes.map((p) => p.id), a.target, a.dir, a.focus);
      // Opened on purpose (a past subagent, a report from the palette): in Agentic Mode it is shown.
      const first = a.panes[0];
      return a.focus ? mapWs(placed, first.ws, (w) => agenticFocus(placed, first, w)) : placed;
    }
    case 'place':
      // If the target already closed (an earlier subagent batch finished), go beside the fallback instead.
      return a.target && !s.panes[a.target] && a.fallback
        ? placeIds(s, a.ids.filter((id) => s.panes[id]), a.fallback, undefined, a.focus)
        : placeIds(s, a.ids.filter((id) => s.panes[id]), a.target, a.dir, a.focus);
    case 'attach':
      return attachIds(s, a.ids, a.parent, a.top, a.focus);
    case 'openArtifacts': {
      const existing = Object.values(s.panes).find((p) => p.ws === a.ws && p.kind === 'artifacts');
      // In Agentic Mode the files come in front on the stage.
      const front = (id: string) => (w: Workspace) => (s.mode === 'agentic' ? { ...w, front: id } : w);
      if (existing) {
        const next = mapPane(s, existing.id, (p) => ({ ...p, file: a.file ?? p.file }));
        return { ...mapWs(next, a.ws, (w) => front(existing.id)(selectPane(w, existing.id))), activeWs: a.ws };
      }
      const p = makePane({ ws: a.ws, kind: 'artifacts', title: 'Artifacts', model: 'workspace', file: a.file });
      return mapWs(placeIds({ ...s, panes: { ...s.panes, [p.id]: p } }, [p.id], a.target, undefined), a.ws, front(p.id));
    }
    case 'tasks': {
      // The task list lives in its chat (a strip at the top), not in a pane of its own. A task
      // pane left from before is closed the first time the list changes.
      const parent = s.panes[a.parent];
      if (!parent) return s;
      const legacy = Object.values(s.panes).find((p) => p.kind === 'tasks' && p.parentId === a.parent);
      const next = legacy ? reducer(s, { type: 'closePane', id: legacy.id, auto: true }) : s;
      return mapPane(next, a.parent, (p) => ({ ...p, tasks: a.tasks }));
    }
    case 'tidyTasks': {
      // Only legacy task panes need tidying; the in-chat list stays (it collapses when all is done).
      const parent = s.panes[a.parent];
      const tp = Object.values(s.panes).find((p) => p.kind === 'tasks' && p.parentId === a.parent);
      if (!tp) return s;
      if (parent?.runId) return s;
      if ((tp.tasks ?? []).some((t) => t.status === 'pending' || t.status === 'in_progress' || t.status === 'blocked')) return s;
      return reducer(s, { type: 'closePane', id: tp.id, auto: true });
    }
    case 'closePane': {
      const p = s.panes[a.id];
      if (!p) return s;
      // A conversation goes to history (reopenable); helpers (subagents, tasks, reports) just close.
      if (p.kind === 'chat' && !p.parentId && p.messages.length) {
        const kept: Pane = { ...p, messages: p.messages.map(m => settleMessage(m)), activity: p.activity?.map(r => r.ended ? r : { ...r, ended: true }), status: p.status === 'error' ? 'error' : 'idle', note: undefined, runId: undefined, runSeen: undefined, draft: p.draft, tasksClosed: undefined };
        s = { ...s, archive: [{ pane: kept, closedAt: Date.now() }, ...s.archive.filter((x) => x.pane.id !== p.id)].slice(0, ARCHIVE_MAX) };
      }
      if (p.kind === 'tasks' && !a.auto && p.parentId && s.panes[p.parentId]) s = mapPane(s, p.parentId, (q) => ({ ...q, tasksClosed: true }));
      // What the pane opened (subagent views, reports, a task list) goes with it: they belong together.
      const gone = new Set([a.id, ...Object.values(s.panes).filter((q) => q.parentId === a.id).map((q) => q.id)]);
      const panes = Object.fromEntries(Object.entries(s.panes).filter(([id]) => !gone.has(id)));
      return mapWs({ ...s, panes }, p.ws, (w) => {
        let removed: Layout | null = w.layout;
        for (const id of gone) removed = removed && removePane(removed, id);
        const layout = removed && rebalance(removed, weightOf(s));
        const remaining = layout ? paneIds(layout) : [];
        const focus =
          w.focus && !gone.has(w.focus) ? w.focus : p.parentId && remaining.includes(p.parentId) ? p.parentId : w.recent?.find(id => remaining.includes(id)) ?? remaining[0] ?? null;
        return { ...w, layout, focus, recent: w.recent?.filter(id => !gone.has(id)), max: w.max && gone.has(w.max) ? null : w.max,
          front: w.front && gone.has(w.front) ? null : w.front, agent: w.agent && gone.has(w.agent) ? null : w.agent };
      });
    }
    case 'focus': {
      const p = s.panes[a.id];
      if (!p) return s;
      return { ...mapWs(s, p.ws, (w) => agenticFocus(s, p, selectPane(w, a.id))), activeWs: p.ws };
    }
    case 'ratio':
      return mapWs(s, s.activeWs, (w) => ({ ...w, layout: w.layout && setRatio(w.layout, a.id, a.ratio) }));
    case 'pushMsg':
      // Reopening a live worker may replay a question already shown in its parent's chat.
      if (a.msg.ask && s.panes[a.pane]?.messages.some(m => m.id === a.msg.id)) return s;
      return mapPane(s, a.pane, (p) => ({ ...p, messages: [...p.messages, a.msg] }));
    case 'patchMsg':
      return mapMsg(s, a.pane, a.id, (m) => ({ ...m, ...a.patch }));
    case 'draftAnswer': {
      // The same question can be open in a worker and its parent. Keep the two views in sync.
      const source = s.panes[a.pane];
      if (!source) return s;
      const root = source.parentId ?? source.id;
      for (const p of Object.values(s.panes)) {
        if (p.id !== root && p.runId !== a.runId) continue;
        if (!p.messages.some(m => m.ask?.runId === a.runId && m.ask.id === a.id && m.ask.answer === undefined && !m.ask.expired)) continue;
        s = reducer(s, { type: 'patchAsk', pane: p.id, id: a.id, runId: a.runId, patch: { draft: a.draft } });
      }
      return s;
    }
    case 'patchAsk':
      return mapPane(s, a.pane, (p) => ({ ...p, messages: p.messages.map((m) => (m.ask?.runId === a.runId && m.ask.id === a.id ? { ...m, ask: { ...m.ask, ...a.patch } } : m)) }));
    case 'expireAsks':
      return mapPane(s, a.pane, (p) => ({ ...p, messages: p.messages.map(m => settleMessage(m, a.runId, !!a.settleTools)) }));
    case 'appendStream': {
      if (a.runId && s.panes[a.pane]?.runId !== a.runId) return s;
      return mapPane(s, a.pane, (p) => ({
        ...p,
        messages: p.messages.map((m) => m.id === a.id ? {
          ...m,
          text: m.text + a.text,
          reasoning: a.reasoning ? (m.reasoning ?? '') + a.reasoning : m.reasoning,
        } : m),
        tokens: p.tokens + Math.ceil(a.text.length / 4),
        status: a.text ? 'streaming' : 'thinking',
        note: a.text ? undefined : 'reasoning',
        runSeen: a.runId ? a.seen ?? p.runSeen : p.runSeen,
      }));
    }
    case 'appendToolOutput':
      return mapMsg(s, a.pane, a.id, (m) => (m.tool ? { ...m, tool: { ...m.tool, live: ((m.tool.live ?? '') + a.text).slice(-200_000) } } : m));
    case 'activity':
      return mapPane(s, a.pane, (p) => {
        const rows = p.activity ?? [];
        const previous = rows.find((r) => r.id === a.row.id);
        const next = a.reviewerId
          ? { ...(previous ?? { id: a.row.id, title: a.row.title }), reviewers: { ...previous?.reviewers, [a.reviewerId]: a.row.metrics! } }
          : { ...previous, ...a.row };
        // Keep all live work, plus the most recent 40 completed runs in this conversation.
        let finished = 0;
        return { ...p, activity: (previous ? rows.map((r) => r.id === next.id ? next : r) : [next, ...rows])
          .filter((r) => !r.ended || ++finished <= 40) };
      });
    case 'patchPane':
      return mapPane(s, a.id, (p) => ({ ...p, ...a.patch }));
    case 'patchRun':
      if (a.runId && s.panes[a.id]?.runId && s.panes[a.id].runId !== a.runId) return s;
      return mapPane(s, a.id, (p) => ({ ...p, ...a.patch }));
    case 'runSeen':
      if (s.panes[a.pane]?.runId !== a.runId || (s.panes[a.pane].runSeen ?? 0) >= a.seen) return s;
      return mapPane(s, a.pane, (p) => ({ ...p, runSeen: a.seen }));
    case 'toggleTabs':
      return mapWs(s, s.activeWs, (w) => ({ ...w, tabs: !w.tabs, max: null }));
    case 'toggleMax':
      return mapWs(s, s.activeWs, (w) => ({ ...w, max: w.max ? null : w.focus }));
    case 'palette':
      return { ...s, palette: a.open ?? !s.palette };
    case 'switchWs':
      return s.workspaces.some((w) => w.id === a.id) ? { ...s, activeWs: a.id } : s;
    case 'newWs': {
      const w: Workspace = { id: uid('w'), name: a.name, folder: freeFolder(s, a.name), layout: null, focus: null, max: null };
      return { ...s, workspaces: [...s.workspaces, w], activeWs: w.id };
    }
    case 'renameWs':
      return a.name.trim() ? mapWs(s, a.id, (w) => ({ ...w, name: a.name.trim() })) : s;
    case 'closeWs': {
      if (s.workspaces.length < 2 || !s.workspaces.some((w) => w.id === a.id)) return s;
      let n = s;
      for (const p of Object.values(s.panes)) if (p.ws === a.id && !p.parentId) n = reducer(n, { type: 'closePane', id: p.id });
      const panes = Object.fromEntries(Object.entries(n.panes).filter(([, p]) => p.ws !== a.id));
      const workspaces = n.workspaces.filter((w) => w.id !== a.id);
      return { ...n, panes, workspaces, activeWs: n.activeWs === a.id ? workspaces[0].id : n.activeWs };
    }
    case 'sidebar':
      return { ...s, sidebar: !s.sidebar };
    case 'hydrate':
      return a.state;
    case 'reopen': {
      const item = s.archive.find((x) => x.pane.id === a.id);
      if (!item) return s;
      const ws = s.workspaces.find((w) => w.id === item.pane.ws) ? item.pane.ws : s.activeWs;
      const pane: Pane = { ...item.pane, ws, createdAt: Date.now() };
      const next = { ...s, activeWs: ws, archive: s.archive.filter((x) => x !== item), panes: { ...s.panes, [pane.id]: pane } };
      const w = next.workspaces.find((x) => x.id === ws)!;
      const placed = placeIds(next, [pane.id], w.focus ?? undefined, undefined, true);
      return mapWs(placed, ws, (x) => agenticFocus(placed, pane, x));
    }
    case 'outreach': {
      const n = a.notice;
      if (n.kind !== 'message' || !n.threadId || !n.text || s.outreachSeen?.includes(n.id)) return s;
      const outreachSeen = [...(s.outreachSeen ?? []), n.id].slice(-300);
      const msg: Message = { id: `o-${n.id}`, role: 'agent', text: n.text, outreach: n.source ?? 'Ankr', ts: n.at };
      const add = (p: Pane): Pane => ({ ...p, messages: [...p.messages, msg] });
      if (s.panes[n.threadId]) return { ...mapPane(s, n.threadId, (p) => (p.messages.some((m) => m.id === msg.id) ? p : add(p))), outreachSeen };
      const archived = s.archive.find((x) => x.pane.id === n.threadId);
      if (archived) {
        const ws = s.workspaces.some((w) => w.id === archived.pane.ws) ? archived.pane.ws : s.activeWs;
        const pane: Pane = { ...add(archived.pane), ws, status: 'idle', note: undefined, createdAt: Date.now() };
        return { ...s, archive: s.archive.filter((x) => x !== archived), panes: { ...s.panes, [pane.id]: pane }, outreachSeen };
      }
      const ws = s.workspaces.find((w) => wsFolder(w) === n.workspace) ?? s.workspaces.find((w) => w.id === s.activeWs) ?? s.workspaces[0];
      const pane = makePane({ id: n.threadId, ws: ws.id, title: n.chat ?? n.title, node: a.node, model: 'ankr', messages: [msg], createdAt: n.at });
      return { ...s, panes: { ...s.panes, [pane.id]: pane }, outreachSeen };
    }
    case 'show': {
      const p = s.panes[a.id];
      if (!p) return s;
      const w = s.workspaces.find((x) => x.id === p.ws);
      const next = w?.layout && paneIds(w.layout).includes(a.id) ? mapWs(s, p.ws, (x) => selectPane(x, a.id)) : placeIds(s, [a.id], undefined, undefined, true);
      return { ...mapWs(next, p.ws, (x) => agenticFocus(next, p, x)), activeWs: p.ws };
    }
    case 'schedSeen':
      return { ...s, schedSeen: { ...(s.schedSeen ?? {}), [a.job]: Math.max(a.at, s.schedSeen?.[a.job] ?? 0) } };
    case 'forgetArchived':
      return { ...s, archive: s.archive.filter((x) => x.pane.id !== a.id) };
    case 'mode': {
      const mode = a.mode ?? (s.mode === 'agentic' ? 'desktop' : 'agentic');
      // What was in front on the stage goes back to waiting as the mode goes; the desktop keeps its own layout.
      return { ...s, mode, workspaces: mode === 'desktop' ? s.workspaces.map((w) => (w.front ? { ...w, front: null } : w)) : s.workspaces };
    }
    case 'front': {
      if (a.id === null) return mapWs(s, s.activeWs, (w) => ({ ...w, front: null }));
      const id = a.id;
      const p = s.panes[id];
      if (!p) return s;
      return { ...mapWs(s, p.ws, (w) => ({ ...selectPane(w, id), front: id })), activeWs: p.ws };
    }
    case 'agentChat': {
      if (a.id === null) return mapWs(s, s.activeWs, (w) => ({ ...w, agent: '', front: null }));
      const p = s.panes[a.id];
      if (!p || p.kind !== 'chat') return s;
      const chat = p.parentId && s.panes[p.parentId] ? s.panes[p.parentId] : p;
      return { ...mapWs(s, chat.ws, (w) => ({ ...selectPane(w, chat.id), agent: chat.id, front: w.front === chat.id ? null : w.front })), activeWs: chat.ws };
    }
  }
}

/** In Agentic Mode, focusing a conversation makes it the one the workspace shows; focusing anything
 *  else (a worker, files, a report) brings it in front on the stage. Desktop Mode: unchanged. */
function agenticFocus(s: State, p: Pane, w: Workspace): Workspace {
  if (s.mode !== 'agentic') return w;
  if (p.kind === 'chat' && !p.parentId) return { ...w, agent: p.id, front: w.front === p.id ? null : w.front };
  return { ...w, front: p.id };
}

const ARCHIVE_MAX = 200;

/** The node-side folder name for a workspace (matches the node's own slugging). */
export const wsFolder = (w: Workspace) => w.folder ?? w.name;
const slug = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
function freeFolder(s: State, name: string) {
  const used = new Set(s.workspaces.map((w) => slug(wsFolder(w))));
  let f = slug(name);
  for (let i = 2; used.has(f); i++) f = `${slug(name)}-${i}`;
  return f;
}

export const DispatchCtx = createContext<Dispatch<Action>>(() => {});
export const useDispatch = () => useContext(DispatchCtx);

/** The current state, for code outside React that needs to look things up (set by App). */
let stateGetter: () => State | null = () => null;
export const bindState = (get: () => State) => { stateGetter = get; };
export const currentState = () => stateGetter();

/** Arrow-key chat swapping: the chat it selects leaves the keyboard where it was (not in its
 *  composer), so the next arrow press keeps swapping. Lasts just past the render it causes. */
let keyboardHeldUntil = 0;
export const holdKeyboard = () => { keyboardHeldUntil = Date.now() + 250; };
export const keyboardHeld = () => Date.now() < keyboardHeldUntil;
