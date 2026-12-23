/**
 * Agentic Mode: a second view of the same chats and runs. Its layout is inspired by Veda's Agentic
 * Mode (github.com/vahmoh/Veda); this is new code, and none of Veda's code is reused.
 *
 * In Desktop Mode you arrange panes. In Agentic Mode the screen shows the conversation: one chat as
 * a thread of what you said, each tool call as a step, and the answers. Around it are the
 * applications the agent works in (its workers, the files it wrote, the commands it runs) on a
 * stage, with everything open on a shelf. Everything here is derived from the store, so switching
 * modes changes nothing about the runs.
 */
import { isBusy, type Message, type Pane, type State, type ToolCall, type Workspace } from './store';
import type { DesktopWindow } from '../../server/types';

export type Mode = 'desktop' | 'agentic';

/** What the workspace shows: nothing said yet, a conversation, or a conversation with work beside it. */
export type Composition = 'quiet' | 'talking' | 'working';

/** The part of Ankr that does a step (shown as the step's "application"). */
export type StepApp = 'Desktop' | 'Files' | 'Editor' | 'Terminal' | 'Web' | 'Code' | 'Git' | 'Workers' | 'Tasks' | 'Reports' | 'Memory' | 'SSH' | 'Tests' | 'Skills' | 'Chats' | 'Schedule' | 'Ankr';

export interface Step { app: StepApp; action: string; target: string }

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};
const quoted = (s: string) => (s ? `“${clip(s, 64)}”` : '');
const host = (url: string) => {
  try { const u = new URL(url); return clip(u.host.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname), 64); } catch { return clip(url, 64); }
};
/** write_file's summary is "path (N chars)"; the path is the part worth showing. */
const pathOf = (arg: string) => clip(arg.replace(/\s+\(\d+ chars\)$/, ''), 72);

const STEPS: Record<string, (arg: string) => Step> = {
  read_file: (a) => ({ app: 'Files', action: 'Read', target: pathOf(a) }),
  list_files: (a) => ({ app: 'Files', action: 'List', target: a.trim() && a.trim() !== '.' && a.trim() !== './' ? pathOf(a) : 'the workspace' }),
  write_file: (a) => ({ app: 'Files', action: 'Write', target: pathOf(a) }),
  validate_file: (a) => ({ app: 'Files', action: 'Check', target: pathOf(a) }),
  edit_file: (a) => ({ app: 'Editor', action: 'Edit', target: pathOf(a) }),
  apply_patch: (a) => ({ app: 'Editor', action: 'Apply a patch', target: pathOf(a) }),
  edit: (a) => ({ app: 'Editor', action: 'Edit', target: pathOf(a) }),
  run_command: (a) => ({ app: 'Terminal', action: 'Run', target: clip(a, 72) }),
  shell: (a) => ({ app: 'Terminal', action: 'Run', target: clip(a, 72) }),
  start_process: (a) => ({ app: 'Terminal', action: 'Start', target: clip(a, 72) }),
  read_process: () => ({ app: 'Terminal', action: 'Read output', target: '' }),
  send_input: () => ({ app: 'Terminal', action: 'Send input', target: '' }),
  stop_process: () => ({ app: 'Terminal', action: 'Stop a process', target: '' }),
  run_tests: (a) => ({ app: 'Tests', action: 'Run', target: clip(a, 72) }),
  web_search: (a) => ({ app: 'Web', action: 'Search', target: quoted(a) }),
  fetch_url: (a) => ({ app: 'Web', action: 'Read', target: host(a) }),
  search_code: (a) => ({ app: 'Code', action: 'Search', target: quoted(a) }),
  find_symbol: (a) => ({ app: 'Code', action: 'Find', target: quoted(a) }),
  git_status: () => ({ app: 'Git', action: 'Status', target: '' }),
  git_diff: (a) => ({ app: 'Git', action: 'Diff', target: pathOf(a) }),
  // The worker's title is its own line ("Workers · Write the word counter").
  spawn_subagent: (a) => ({ app: 'Workers', action: clip(a, 64) || 'Start a worker', target: '' }),
  manage_subagents: () => ({ app: 'Workers', action: 'Manage', target: '' }),
  message_worker: () => ({ app: 'Workers', action: 'Message a worker', target: '' }),
  claim_task: (a) => ({ app: 'Tasks', action: 'Claim', target: clip(a, 64) }),
  set_tasks: () => ({ app: 'Tasks', action: 'Plan', target: '' }),
  add_tasks: () => ({ app: 'Tasks', action: 'Add', target: '' }),
  update_task: (a) => ({ app: 'Tasks', action: 'Update', target: clip(a, 64) }),
  publish_report: (a) => ({ app: 'Reports', action: 'Publish', target: clip(a, 64) }),
  memory_read: (a) => ({ app: 'Memory', action: 'Read', target: clip(a, 64) }),
  memory_search: (a) => ({ app: 'Memory', action: 'Search', target: quoted(a) }),
  memory_edit: (a) => ({ app: 'Memory', action: 'Remember', target: clip(a, 64) }),
  ssh_command: (a) => {
    const [h, ...cmd] = a.split(': ');
    return { app: 'SSH', action: h || 'Run', target: clip(cmd.join(': '), 64) };
  },
  ssh_fanout: (a) => ({ app: 'SSH', action: 'Run on several machines', target: clip(a, 64) }),
  run_skill: (a) => ({ app: 'Skills', action: 'Run', target: clip(a, 64) }),
  chats_search: (a) => ({ app: 'Chats', action: 'Search', target: quoted(a) }),
  chat_read: (a) => ({ app: 'Chats', action: 'Read', target: clip(a, 64) }),
  workspace_history: () => ({ app: 'Chats', action: 'Look back', target: '' }),
  schedule: (a) => ({ app: 'Schedule', action: 'Schedule', target: clip(a, 64) }),
  ankr_info: () => ({ app: 'Ankr', action: 'About this node', target: '' }),
  desktop: (a) => {
    const [op, action, ...rest] = a.split(' ');
    const what = rest.join(' ');
    if (op === 'status') return { app: 'Desktop', action: 'Check what works', target: '' };
    if (op === 'windows') return { app: 'Desktop', action: 'List windows', target: '' };
    if (op === 'look') return { app: 'Desktop', action: 'Look at a window', target: action ? quoted([action, what].filter(Boolean).join(' ')) : '' };
    if (op === 'capture') return { app: 'Desktop', action: 'Picture a window', target: '' };
    if (op === 'screen') return { app: 'Desktop', action: 'Look at the screen', target: '' };
    if (op === 'open') return { app: 'Desktop', action: 'Open', target: clip([action, what].filter(Boolean).join(' '), 64) };
    const verb = { click: 'Click', type: 'Type', key: 'Press', hotkey: 'Press', scroll: 'Scroll', drag: 'Drag' }[action ?? ''] ?? 'Act';
    return { app: 'Desktop', action: verb, target: action === 'type' ? quoted(what) : clip(what, 64) };
  },
  restart_ankr: () => ({ app: 'Ankr', action: 'Restart', target: '' }),
};

/** A tool call as one line of a list: "Files · Write notes/plan.md". The target is the call's own
 *  argument, kept to one short line, so nothing a call carries can pass for more than a name. */
export function describeStep(tool: Pick<ToolCall, 'name' | 'arg'>): Step {
  const known = STEPS[tool.name];
  if (known) return known(tool.arg ?? '');
  const words = tool.name.replace(/_/g, ' ');
  return { app: 'Ankr', action: words.charAt(0).toUpperCase() + words.slice(1), target: clip(tool.arg ?? '', 64) };
}

/** Calls the thread doesn't show as steps: a question shows as its card instead. */
export const HIDDEN_STEPS = new Set(['ask_user']);

/** The chat the workspace's conversation shows: the one chosen for it, else the focused chat (or a
 *  focused worker's parent), else the newest conversation in the workspace. */
export function agentChat(s: State, ws: Workspace): Pane | undefined {
  if (ws.agent === '') return undefined; // a new conversation, started by the next message
  const top = (id?: string | null) => {
    const p = id ? s.panes[id] : undefined;
    const chat = p?.parentId ? s.panes[p.parentId] : p;
    return chat && chat.kind === 'chat' && !chat.parentId && chat.ws === ws.id ? chat : undefined;
  };
  return top(ws.agent) ?? top(ws.focus) ?? Object.values(s.panes)
    .filter((p) => p.ws === ws.id && p.kind === 'chat' && !p.parentId)
    .sort((a, b) => (lastAt(b) - lastAt(a)) || (b.createdAt - a.createdAt))[0];
}

const lastAt = (p: Pane) => p.messages.at(-1)?.ts ?? p.createdAt;

export type StageItem =
  | { kind: 'worker'; key: string; title: string; paneId?: string; status: 'running' | 'done' | 'failed' | 'queued'; doing: string; tail: string; at: number; steps: { text: string; state: ToolCall['state'] }[] }
  | { kind: 'file'; key: string; title: string; path: string; action: string; at: number }
  | { kind: 'terminal'; key: string; title: string; entries: TermEntry[]; at: number; running: boolean }
  | { kind: 'pane'; key: string; title: string; paneId: string; paneKind: Pane['kind']; busy: boolean; at: number };

/** One command in the stage's terminal: what was run, what it printed, how it ended. */
export interface TermEntry { id: string; prompt: string; command: string; output: string; code?: string; running: boolean; ms?: number }

/** The steps that show in the terminal, as a session's scrollback. */
const TERM_TOOLS = /^(run_command|shell|start_process|read_process|send_input|stop_process|run_tests|ssh_command)$/;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** A terminal step as a scrollback entry. Its output is live while it runs, then its result
 *  ("exit N" then the output). */
export function termEntry(m: Message): TermEntry {
  const t = m.tool!;
  const running = t.state === 'running';
  let prompt = '$', command = (t.arg ?? '').trim();
  if (t.name === 'ssh_command') {
    const [h, ...rest] = command.split(': ');
    prompt = (h || 'ssh') + ' $'; command = rest.join(': ');
  } else if (!/^(run_command|shell|start_process|run_tests)$/.test(t.name)) {
    prompt = '#'; command = describeStep(t).action.toLowerCase() + (command ? ' ' + command : '');
  }
  let output = (running ? t.live : t.result) ?? '';
  let code: string | undefined;
  const exit = running ? null : output.match(/^exit (\S+)\n?/);
  if (exit) { code = exit[1]; output = output.slice(exit[0].length); }
  else if (!running && t.state === 'error') code = 'error';
  output = output.replace(ANSI, '').replace(/\r(?!\n)/g, '\n').trimEnd();
  if (output === '(no output)') output = '';
  return { id: m.id, prompt, command, output, code, running, ms: t.ms };
}

/** The last thing a pane is doing or did, as a step line. */
function doing(p: Pane): string {
  for (let i = p.messages.length - 1; i >= 0; i--) {
    const m = p.messages[i];
    if (m.tool && !HIDDEN_STEPS.has(m.tool.name)) {
      const s = describeStep(m.tool);
      return [s.action, s.target].filter(Boolean).join(' ');
    }
    if (m.role === 'agent' && m.text.trim()) return m.streaming ? 'Writing its answer' : 'Answered';
  }
  return p.status === 'queued' ? 'Waiting for an engine' : 'Starting';
}

/** The end of what a pane last wrote or printed, for a live preview. */
function tail(text: string, n = 220) {
  const t = text.trim();
  return t.length > n ? '…' + t.slice(-n) : t;
}

function lastText(p: Pane) {
  for (let i = p.messages.length - 1; i >= 0; i--) {
    const m = p.messages[i];
    if (m.tool?.live) return tail(m.tool.live);
    if (m.role === 'agent' && !m.tool && m.text.trim()) return tail(m.text);
  }
  return '';
}

/** Up to `max` pieces of work for the stage, the most recent first: the chat's workers (live or
 *  just finished), the files its steps wrote, the commands still running, its reports. */
export function stageItems(s: State, chat: Pane | undefined, max = 5): StageItem[] {
  if (!chat) return [];
  const items: StageItem[] = [];
  const workerPanes = Object.values(s.panes).filter((p) => p.parentId === chat.id && p.kind === 'chat');
  const seenRuns = new Set<string>();
  for (const p of workerPanes) {
    const run = p.runId ?? p.viewRun;
    if (run) seenRuns.add(run);
    const row = chat.activity?.find((r) => r.id === run);
    const status = p.status === 'error' || row?.result?.status === 'failed' ? 'failed' : isBusy(p.status) ? (p.status === 'queued' ? 'queued' : 'running') : 'done';
    const steps = p.messages.filter((m) => m.tool && !HIDDEN_STEPS.has(m.tool.name)).slice(-8).map((m) => {
      const s = describeStep(m.tool!);
      return { text: [s.app, '·', s.action, s.target].filter(Boolean).join(' '), state: m.tool!.state };
    });
    items.push({ kind: 'worker', key: 'w:' + p.id, title: p.title, paneId: p.id, status, doing: doing(p), tail: lastText(p), at: lastAt(p), steps });
  }
  // Workers whose panes already closed stay for a while from the chat's activity, ticked.
  for (const r of chat.activity ?? []) {
    if (!r.worker || seenRuns.has(r.id) || !r.ended) continue;
    const failed = r.result?.status === 'failed' || r.review === 'error';
    // Its time is when it was started (its spawn_subagent step), so the stage keeps the order of the work.
    const at = chat.messages.find((m) => m.subRunId === r.id)?.ts ?? 0;
    items.push({ kind: 'worker', key: 'r:' + r.id, title: r.title, status: failed ? 'failed' : 'done', doing: failed ? 'Did not finish' : r.review === 'accept' ? 'Done · accepted' : 'Done', tail: r.result?.summary ? tail(r.result.summary) : '', at, steps: [] });
  }
  const files = new Set<string>();
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    const t = m.tool;
    if (!t) continue;
    if (t.state === 'done' && /^(write_file|edit_file|apply_patch|publish_report)$/.test(t.name)) {
      const path = t.result?.match(/wrote (\S+)/)?.[1] ?? pathOf(t.arg);
      if (!path || files.has(path)) continue;
      files.add(path);
      const step = describeStep(t);
      items.push({ kind: 'file', key: 'f:' + path, title: path.split('/').pop() || path, path, action: step.action === 'Write' ? 'Written' : step.action === 'Publish' ? 'Published' : 'Edited', at: m.ts });
    }
  }
  // This turn's commands, as one terminal: it stays when they finish, so the work stays in view.
  let since = chat.messages.length;
  while (since > 0 && chat.messages[since - 1].role !== 'user') since--;
  const ran = chat.messages.slice(since).filter((m) => m.tool && TERM_TOOLS.test(m.tool.name));
  if (ran.length) {
    const entries = ran.map(termEntry);
    items.push({ kind: 'terminal', key: 't:' + chat.id, title: 'Terminal', entries, at: ran[ran.length - 1].ts, running: entries.some((e) => e.running) });
  }
  for (const p of Object.values(s.panes)) {
    if (p.parentId === chat.id && p.kind === 'report') items.push({ kind: 'pane', key: 'p:' + p.id, title: p.title, paneId: p.id, paneKind: p.kind, busy: isBusy(p.status), at: p.createdAt });
  }
  // Live work first, then the newest. What finished before your last message is the last turn's:
  // the stage shows the work of this one.
  const live = (i: StageItem) => (i.kind === 'worker' ? i.status === 'running' || i.status === 'queued' : i.kind === 'terminal' ? i.running : i.kind === 'pane' && i.busy);
  const turn = [...chat.messages].reverse().find((m) => m.role === 'user')?.ts ?? 0;
  return items.filter((i) => live(i) || i.at >= turn).sort((a, b) => Number(live(b)) - Number(live(a)) || b.at - a.at).slice(0, max);
}

/** Which composition the workspace is in: `front` is whatever is in front on the stage (a pane or a
 *  real window), `work` how many pieces of work wait there. */
export function composition(chat: Pane | undefined, front: unknown, work: number): Composition {
  if (front || work) return 'working';
  if (chat && (chat.messages.length || isBusy(chat.status))) return 'talking';
  return 'quiet';
}

/** Everything open in the workspace, for the shelf: conversations first, then what they opened. */
export function shelfPanes(s: State, ws: Workspace): Pane[] {
  const order: Record<Pane['kind'], number> = { chat: 0, report: 1, artifacts: 2, tasks: 3, memory: 4, resources: 5 };
  return Object.values(s.panes)
    .filter((p) => p.ws === ws.id && p.kind !== 'tasks')
    .sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId) || order[a.kind] - order[b.kind] || a.createdAt - b.createdAt);
}

export type RingState = 'asleep' | 'ready' | 'thinking' | 'working' | 'answering' | 'asking' | 'error' | 'offline';

/** The ring and the line under the agent's name, from its chat. */
export function ringState(chat: Pane | undefined, connected: boolean, asking: boolean): { ring: RingState; label: string } {
  if (!connected) return { ring: 'offline', label: 'Node offline' };
  if (asking || chat?.status === 'asking') return { ring: 'asking', label: 'Waiting for you' };
  switch (chat?.status) {
    case 'queued': return { ring: 'thinking', label: chat.note && chat.note !== 'sending' ? `Queued · ${chat.note}` : 'Queued' };
    case 'thinking': return chat.note && chat.note !== 'reasoning' ? { ring: 'working', label: 'Working' } : { ring: 'thinking', label: 'Thinking…' };
    case 'streaming': return { ring: 'answering', label: 'Answering' };
    case 'waiting': return { ring: 'working', label: chat.note ? `Working · ${chat.note}` : 'Working' };
    case 'error': return { ring: 'error', label: chat.note ? `Stopped · ${chat.note}` : 'Something went wrong' };
  }
  return chat?.messages.length ? { ring: 'asleep', label: 'Ready' } : { ring: 'ready', label: 'Ready' };
}

/** The thread's items: steps run together under the turn they belong to. */
export type ThreadItem =
  | { kind: 'user'; m: Message }
  | { kind: 'agent'; m: Message }
  | { kind: 'system'; m: Message }
  | { kind: 'ask'; m: Message }
  | { kind: 'steps'; key: string; steps: Message[] };

export function threadItems(messages: Message[]): ThreadItem[] {
  const out: ThreadItem[] = [];
  for (const m of messages) {
    if (m.ask) { out.push({ kind: 'ask', m }); continue; }
    if (m.tool) {
      if (HIDDEN_STEPS.has(m.tool.name)) continue;
      const last = out.at(-1);
      if (last?.kind === 'steps') last.steps.push(m);
      else out.push({ kind: 'steps', key: m.id, steps: [m] });
      continue;
    }
    if (m.role === 'user') out.push({ kind: 'user', m });
    else if (m.role === 'system') out.push({ kind: 'system', m });
    else if (m.text.trim() || m.streaming || m.reasoning) out.push({ kind: 'agent', m });
  }
  return out;
}

/** A greeting for the quiet workspace. */
export function greeting(now = new Date()) {
  const h = now.getHours();
  return h < 5 ? 'Working late?' : h < 12 ? 'Good morning.' : h < 18 ? 'Good afternoon.' : 'Good evening.';
}

// ───────── real windows (labels for the shelf) ─────────

/** Shelf labels: the application's name, or the window's own title where one app has several. */
export function windowLabels(ws: DesktopWindow[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const w of ws) count.set(appName(w), (count.get(appName(w)) ?? 0) + 1);
  return new Map(ws.map((w) => {
    const app = appName(w);
    if ((count.get(app) ?? 0) < 2 || !w.title) return [w.key, app];
    // "notes.md — Kate", "Page - Chromium": the part before the app's own name says which it is.
    const own = titleWithoutApp(w.title, app);
    const short = own.length > 28 ? own.slice(0, 27) + '…' : own;
    return [w.key, short || app];
  }));
}

/** "Desktop : bash — Konsole" → "Desktop : bash": drop a trailing " — App" (or " - App"). */
function titleWithoutApp(title: string, app: string) {
  const first = app.split(' ')[0].toLowerCase();
  for (const sep of [' — ', ' – ', ' - ']) {
    const i = title.lastIndexOf(sep);
    if (i > 0 && title.slice(i + sep.length).toLowerCase().includes(first)) return title.slice(0, i).trim();
  }
  return title.trim();
}

/** A short, human name for a window's application ("org.kde.konsole" → "Konsole"). */
export function appName(w: Pick<DesktopWindow, 'app' | 'title'>) {
  const tail = w.app.split(/[./]/).filter(Boolean).at(-1) ?? w.app;
  const name = tail.replace(/-browser$/, '').replace(/[-_]+/g, ' ');
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : w.title || 'Window';
}
