/**
 * Agent runtime glue. A message starts an agent run on a node (tools, subagents and reports all
 * happen there) and this file renders its events into panes. Runs outlive the tab: after a reload
 * the UI resumes following them (resumeRuns).
 */
import type { Dispatch } from 'react';
import { currentState, makePane, uid, wsFolder, type Action, type Pane, type RunRecord, type Question, type State } from './store';
import { speakable, speaker, takeSpoken, voiceSettings } from './voice';
import { startRun, followRun, follow, stopRun, steerRun, isFollowing, forgetThread, hasNode, memoryCommand, nodeFor, runLog } from './nodes';
import type { Job, JobRun, RunEvent } from '../../server/types';
import { notifyMemory } from './memoryNotice';
import { discardMemoryDraft } from './memoryDraft';

type D = Dispatch<Action>;

const sys = (d: D, pane: string, text: string) =>
  d({ type: 'pushMsg', pane, msg: { id: uid('m'), role: 'system', text, ts: Date.now() } });

/** Finished subagents clean up after themselves; their result lives on in the parent's tool row. */
const SUBAGENT_LINGER_MS = 2500;
function closeSoon(d: D, id: string) {
  setTimeout(() => d({ type: 'closePane', id }), SUBAGENT_LINGER_MS);
}
/** A finished run's task list stays up long enough to read, then goes (only if every task is settled). */
const TASKS_LINGER_MS = 4000;
function tidyTasksSoon(d: D, parent: string) {
  setTimeout(() => d({ type: 'tidyTasks', parent }), TASKS_LINGER_MS);
}

/** Handle a message typed into a chat pane. `workspace` names the folder agent tools work in. */
export function run(d: D, pane: Pane, input: string, workspace = 'default') {
  const text = input.trim();
  const [cmd, ...rest] = text.split(/\s+/);
  const arg = rest.join(' ').trim();
  if (MEMORY_COMMANDS.has(cmd)) {
    memoryCmd(d, pane, cmd.slice(1), arg);
    return;
  }
  if ((cmd === '/research' || cmd === '/report' || cmd === '/spawn') && !arg) {
    sys(d, pane.id, cmd === '/spawn' ? 'Usage: /spawn <task for the subagent>' : `Usage: ${cmd} <topic>`);
    return;
  }
  const message = cmd === '/research' || cmd === '/report' ? RESEARCH(arg) : cmd === '/spawn' ? SPAWN(arg) : text;
  realRun(d, pane, message, workspace);
}

/** Memory commands, handled by the node rather than sent to the agent. */
const MEMORY_COMMANDS = new Set(['/memory', '/compact', '/dream', '/dream-log', '/dream-restore', '/dream-prompt']);
export const isMemoryCommand = (text: string) => MEMORY_COMMANDS.has(text.trim().split(/\s+/)[0]);
const MEMORY_BUSY: Record<string, string> = {
  dream: 'Dream is reviewing recent conversations and updating memory… (this can take a few minutes)',
  compact: 'Compacting this chat…',
};

/** Run a memory command on the chat's node and show the result (Markdown) in the pane. */
function memoryCmd(d: D, pane: Pane, op: string, arg: string) {
  if (MEMORY_BUSY[op]) sys(d, pane.id, MEMORY_BUSY[op]);
  memoryCommand(op, arg, pane.id, pane.node)
    .then((text) => d({ type: 'pushMsg', pane: pane.id, msg: { id: uid('m'), role: 'agent', text: text || '(no output)', ts: Date.now() } }))
    .catch((e) => sys(d, pane.id, `/${op} failed: ${(e as Error).message}`));
}

// ───────────────────────── Real runtime: agent runs on the node ─────────────────────────

/** One line of a tool call's arguments for the pane: the field that says what it did. */
function argSummary(name: string, raw: string) {
  try {
    const a = JSON.parse(raw || '{}');
    const v = a.query ?? a.url ?? a.command ?? a.path ?? a.title ?? '';
    if (name === 'ssh_command') return `${a.host ?? '?'}: ${a.command ?? ''}`;
    if (name === 'desktop') return a.op === 'open' ? [a.op, a.url ?? a.app].filter(Boolean).join(' ') : [a.op, a.action, a.text ?? a.key ?? (Array.isArray(a.keys) ? a.keys.join('+') : a.direction) ?? a.query].filter(Boolean).join(' ');
    return name === 'write_file' ? `${a.path ?? ''} (${String(a.content ?? '').length} chars)` : String(v);
  } catch {
    return raw.slice(0, 120);
  }
}

type RunEventHandler = (e: RunEvent, seen?: number, history?: boolean) => void;

/**
 * Render a run's events into a pane. Subagents the run spawns get their own panes, bound the same
 * way; reports open as report panes.
 */
function bind(d: D, pane: Pane, root: boolean, replay = false): RunEventHandler {
  const runId = pane.runId ?? pane.viewRun;
  const parent = !root && !replay ? pane.parentId : undefined;
  let cursor: number | undefined;
  const resumed = pane.runSeen ? pane.messages.find((m) => m.streaming) : undefined;
  let msg = resumed?.id ?? null;
  // The engine serving the current step, and whether routing had to fall back to it.
  let by = resumed?.by;
  let fellBack = !!by?.fallback;
  const ensureMsg = () => {
    if (!msg) {
      msg = uid('m');
      d({ type: 'pushMsg', pane: pane.id, msg: { id: msg, role: 'agent', text: '', streaming: true, ts: Date.now(), ...(by ? { by } : {}) } });
    }
    return msg;
  };
  // Tokens arrive one per event; apply them at most once per frame, not once per token.
  let pendText = '', pendReasoning = '';
  let frame = 0;
  let pendingSeen: number | undefined;
  const checkpoint = (seen?: number) => {
    if (pane.runId && seen !== undefined) d({ type: 'runSeen', pane: pane.id, runId: pane.runId, seen });
  };
  const flush = () => {
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    if (pendText || pendReasoning) {
      const id = ensureMsg();
      d({ type: 'appendStream', pane: pane.id, id, text: pendText, reasoning: pendReasoning, runId: pane.runId, seen: pendingSeen });
      pendText = pendReasoning = '';
    } else checkpoint(pendingSeen);
    pendingSeen = undefined;
  };
  const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; flush(); }); };
  // The reply being written, for speaking it when the run ends (speakReplies).
  let said = '';
  const closeMsg = () => {
    flush();
    if (msg) d({ type: 'patchMsg', pane: pane.id, id: msg, patch: { streaming: false } });
    msg = null;
  };
  const status = (patch: Partial<Pane>) => d({ type: 'patchRun', id: pane.id, runId, patch });
  let handoffStatus = pane.activity?.find(row => row.id === runId)?.result?.status;
  const record = (patch: Partial<RunRecord>, reviewerId?: string) => {
    if (!runId) return;
    const row = { id: runId, title: pane.title, worker: !root, ...patch, ...(cursor !== undefined ? { seen: cursor } : {}) };
    d({ type: 'activity', pane: pane.id, row, reviewerId });
    if (parent && cursor !== undefined) d({ type: 'activity', pane: parent, row, reviewerId });
  };
  const expire = () => {
    if (!runId) return;
    d({ type: 'expireAsks', pane: pane.id, runId, settleTools: true });
    if (parent) d({ type: 'expireAsks', pane: parent, runId });
  };
  const batch: string[] = [];
  let placing: ReturnType<typeof setTimeout> | undefined;

  return (e, seen, history = false) => {
    cursor = history ? undefined : seen;
    if (e.type === 'token' || e.type === 'reasoning') {
      if (e.type === 'token') { pendText += e.text; if (!history) said += e.text; }
      else pendReasoning += e.text;
      pendingSeen = seen;
      later();
      return;
    }
    flush();
    if (e.type === 'tool') said = '';
    switch (e.type) {
      case 'metrics':
        record({ metrics: e.stats }, e.kind === 'reviewer' ? e.runId : undefined);
        break;
      case 'workerState':
        record({ state: e.state, priority: e.priority });
        if (e.state === 'paused') status({ status: 'waiting', note: 'Pause requested for the next step' });
        else if (e.state === 'queued') status({ status: 'queued', note: 'waiting for a worker slot' });
        else if (e.state === 'running') status({ status: 'thinking', note: 'running' });
        break;
      case 'handoff':
        handoffStatus = e.result.status;
        record({ result: e.result });
        if (e.result.status !== 'completed') {
          closeMsg();
          sys(d, pane.id, [e.result.status, e.result.unresolved.filter(Boolean).join(' · '), ...e.result.nextSteps].filter(Boolean).join(' · '));
        }
        break;
      case 'queued':
        status({ status: 'queued', note: `#${e.position} · ${e.reason ?? 'queued'}` });
        break;
      case 'start':
        closeMsg();
        by = { engine: e.engine, model: e.model, ...(fellBack ? { fallback: true } : {}) };
        status({ status: 'thinking', note: 'prefill', model: e.model ?? pane.model, engine: e.engine });
        break;
      case 'tool': {
        closeMsg();
        if (e.name === 'ask_user') break; // shown as a question card instead
        const id = `tool-${e.callId}`;
        if (e.state === 'running') {
          d({ type: 'pushMsg', pane: pane.id, msg: { id, role: 'agent', text: '', tool: { name: e.name, arg: argSummary(e.name, e.args), state: 'running' }, ts: Date.now() } });
          status({ status: 'thinking', note: e.name });
        } else {
          if (!history && !replay) notifyMemory(pane.id, e);
          d({ type: 'patchMsg', pane: pane.id, id, patch: { tool: { name: e.name, arg: argSummary(e.name, e.args), state: e.state, result: e.result.slice(0, 6000), ms: e.ms } } });
        }
        break;
      }
      case 'toolOutput':
        d({ type: 'appendToolOutput', pane: pane.id, id: `tool-${e.callId}`, text: e.text });
        break;
      case 'waiting':
        closeMsg();
        status({ status: 'waiting', note: e.text });
        break;
      case 'spawn': {
        // Link the spawn_subagent row to the run, so its conversation can be opened again later.
        if (e.callId) d({ type: 'patchMsg', pane: pane.id, id: `tool-${e.callId}`, patch: { subRunId: e.runId } });
        // Replaying a finished run: link only; its subagents' panes are opened on demand.
        if (replay) break;
        // Register now (its events follow immediately), then place the batch: subagents spawned in
        // the same turn go together into the parent's companion column (see layout.attach).
        const sub = makePane({ ws: pane.ws, title: e.title, model: pane.model, engine: pane.engine, parentId: pane.id, hue: pane.hue, node: pane.node, runId: e.runId, viewRun: e.runId, status: 'queued' });
        d({ type: 'addPanes', panes: [sub], dir: 'row', place: false });
        const row: RunRecord = { id: e.runId, title: e.title, profile: e.profile, worker: true, deadline: e.deadline };
        d({ type: 'activity', pane: sub.id, row });
        d({ type: 'activity', pane: pane.id, row });
        batch.push(sub.id);
        clearTimeout(placing);
        placing = setTimeout(() => {
          // Into this agent's companion column, below its task list and earlier batches.
          d({ type: 'attach', ids: batch.splice(0), parent: pane.id });
        }, 40);
        sys(d, sub.id, `Spawned by ${pane.title} · task: ${e.task.length > 220 ? `${e.task.slice(0, 220)}…` : e.task}`);
        followRun(e.runId, pane.runId ?? '', bind(d, sub, false));
        if (root && !e.background) status({ status: 'waiting', note: 'waiting on subagents' });
        break;
      }
      case 'report': {
        const rep = makePane({ ws: pane.ws, kind: 'report', title: e.title, parentId: pane.id, hue: pane.hue, model: pane.model, doc: e.markdown, status: 'done' });
        d({ type: 'addPanes', panes: [rep], dir: 'col', place: false });
        d({ type: 'attach', ids: [rep.id], parent: pane.id });
        break;
      }
      case 'tasks':
        d({ type: 'tasks', parent: pane.id, tasks: e.tasks });
        break;
      case 'review':
        closeMsg();
        if (e.state === 'running') {
          sys(d, pane.id, 'QC: a reviewer is checking this answer against the task…');
          status({ status: 'thinking', note: 'QC review' });
        } else {
          record({ review: e.verdict });
          const head = e.verdict === 'accept' ? 'QC accepted' : e.verdict === 'revise' ? `QC found problems${e.round === 1 ? ' · revising' : ' · returned with notes'}` : 'QC review failed · result unchecked';
          sys(d, pane.id, e.notes ? `${head}: ${e.notes.length > 600 ? `${e.notes.slice(0, 600)}…` : e.notes}` : head);
        }
        break;
      case 'question': {
        closeMsg();
        const q: Question = { runId: runId!, id: e.id, question: e.question, options: e.options, multiSelect: e.multiSelect, context: e.context, waiting: e.waiting, expired: replay };
        d({ type: 'pushMsg', pane: pane.id, msg: { id: `ask-${q.runId}-${q.id}`, role: 'agent', text: '', ask: q, ts: Date.now() } });
        status({ status: 'asking', note: undefined });
        // A subagent's question also shows in its parent's pane, which is where the user is looking.
        if (parent && !history) {
          d({ type: 'pushMsg', pane: parent, msg: { id: `ask-${q.runId}-${q.id}-p`, role: 'agent', text: '', ask: { ...q, from: pane.title }, ts: Date.now() } });
          record({});
        }
        break;
      }
      case 'answered': {
        const patch = { answer: e.answer, skipped: e.skipped, draft: undefined };
        d({ type: 'patchAsk', pane: pane.id, runId: runId!, id: e.id, patch });
        if (parent && !history) {
          d({ type: 'patchAsk', pane: parent, runId: runId!, id: e.id, patch });
          record({});
        }
        status({ status: 'thinking', note: 'answer received' });
        break;
      }
      case 'notice':
        // The memory tool row already contains this version receipt, even after the popup fades.
        if (/^Memory (updated|deleted) .+; saved as version [a-f0-9]+\.$/i.test(e.text)) break;
        closeMsg();
        if (/ is not up; using /.test(e.text)) fellBack = true;
        sys(d, pane.id, e.text);
        break;
      case 'steered':
        closeMsg();
        sys(d, pane.id, `Delivered to the agent${e.skipped ? ` · ${e.skipped} pending tool call${e.skipped === 1 ? '' : 's'} skipped` : ''}.`);
        break;
      case 'compacting':
        closeMsg();
        status({ status: 'thinking', note: 'compacting context' });
        break;
      case 'compacted': {
        const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
        if (e.error) sys(d, pane.id, `Context compaction failed: ${e.error}`);
        else if (e.summarized) sys(d, pane.id, `Context compacted · ${e.summarized} messages summarized, ${e.kept} kept · ~${k(e.tokensBefore)} → ~${k(e.tokensAfter)} tokens`);
        break;
      }
      case 'usage':
        if (root) status({ usage: { sent: e.sent, cached: e.cached, received: e.received, ms: e.ms, peak: e.peak } });
        break;
      case 'done':
        record({ ended: true });
        closeMsg();
        expire();
        // A replayed (reopened) conversation stays open until the user closes it.
        if (replay) { status({ status: 'done', note: 'finished', runId: undefined }); break; }
        status({ status: root ? 'idle' : 'done', note: root ? undefined : 'returned to parent', runId: undefined, runSeen: undefined });
        if (root) sendAfterRun(d, pane, runId);
        if (root && !history && said.trim()) {
          const spoken = takeSpoken(pane.id);
          const v = voiceSettings();
          if (v.speakReplies || (spoken && v.speakSpoken)) speaker.say(speakable(said));
        }
        if (parent && handoffStatus === 'cancelled') d({ type: 'closePane', id: pane.id, auto: true });
        else if (!root) closeSoon(d, pane.id);
        else tidyTasksSoon(d, pane.id);
        break;
      case 'error':
        // A restart can end a worker before it emits its report. Keep its ID available for
        // explicit continuation, and never infer successful effects from interrupted calls.
        record({ ended: true, ...(!handoffStatus && !root ? { result: {
          status: e.message === 'stopped' ? 'cancelled' : /restart|interrupt/i.test(e.message) ? 'interrupted' : 'failed',
          summary: e.message, filesChanged: [], checksPerformed: [], findings: [], unresolved: [e.message],
          nextSteps: ['Verify unfinished actions before continuing.'], tokensUsed: 0, elapsedMs: 0,
        } as const } : {}) });
        closeMsg();
        expire();
        // Only a live worker closes on cancellation. Its parent keeps the result and
        // the user can still open the stopped transcript from Activity.
        if (parent && (handoffStatus === 'cancelled' || e.message === 'stopped')) {
          d({ type: 'closePane', id: pane.id, auto: true });
          break;
        }
        sys(d, pane.id, e.message === 'stopped' ? 'Stopped.' : `Error: ${e.message}`);
        const stopped = e.message === 'stopped';
        status({ status: stopped ? (replay ? 'done' : 'idle') : 'error', note: undefined, runId: undefined, runSeen: undefined });
        if (root && !replay) sendAfterRun(d, pane, runId);
        if (root) tidyTasksSoon(d, pane.id);
        break;
    }
    checkpoint(seen);
  };
}

const RESEARCH = (topic: string) =>
  `Research: ${topic}

Plan it with set_tasks: 2-4 independent tracks, one task each. Spawn one subagent per track in the same turn (pass task_id) so they run in parallel; each should search the web and read primary sources. When they return, combine the findings into one report and publish it with publish_report, then summarize it in two or three lines here.`;
const SPAWN = (task: string) => `Hand this task to one subagent with spawn_subagent, then tell me briefly what it found:\n\n${task}`;

function realRun(d: D, pane: Pane, message: string, workspace: string) {
  const runId = uid('r');
  const p = { ...pane, runId, runSeen: undefined };
  d({ type: 'patchPane', id: pane.id, patch: { runId, runSeen: undefined, status: 'queued', note: 'sending' } });
  const node = startRun({ runId, threadId: pane.id, workspace, message, title: pane.title, priority: 'interactive',
    ...(pane.workerEvidence ? { workerEvidence: pane.workerEvidence } : {}),
    ...(pane.resumeWorker ? { resumeWorker: pane.resumeWorker } : {}),
  }, bind(d, p, true), pane.node);
  if (node) {
    // The first request picks a node after bind() is created. Its workers must inherit that node.
    p.node = node;
    if (pane.workerEvidence || pane.resumeWorker) d({ type: 'patchPane', id: pane.id, patch: { workerEvidence: undefined, resumeWorker: undefined } });
    if (node !== pane.node) d({ type: 'patchPane', id: pane.id, patch: { node } });
  } else {
    sys(d, pane.id, pane.node ? 'The node holding this conversation is offline. Your message was not sent.' : hasNode() ? 'No node can take this right now.' : 'No node connected: start ankrd (npm run dev) or add a node in the resource monitor.');
    d({ type: 'patchPane', id: pane.id, patch: { status: 'error', note: undefined, runId: undefined } });
  }
}

/**
 * A message typed while the pane's agent is working: hand it to the running agent. If the run
 * finished meanwhile, a chat pane sends it as a normal message; a subagent pane can't continue.
 */
export async function steer(d: D, pane: Pane, text: string, workspace = 'default') {
  // Accepted: the agent reads it at its next step, and a 'steered' event confirms delivery.
  if (pane.runId && (await steerRun(pane.runId, text))) return;
  if (pane.parentId) { sys(d, pane.id, 'This subagent can no longer take messages: it is finishing or under review.'); return; }
  // The run is still going but between the points where it reads messages (starting up, or giving
  // its answer): a second run in the same chat would race it, so the message waits for it to end.
  if (pane.runId && isFollowing(pane.runId)) {
    const q = afterRun.get(pane.runId) ?? { texts: [], workspace };
    q.texts.push(text);
    afterRun.set(pane.runId, q);
    sys(d, pane.id, 'The agent is finishing up: your message goes to it as soon as it is done.');
    return;
  }
  run(d, pane, text, workspace);
}

/** Messages typed while a run could not take them (see steer), sent as one message when it ends. */
const afterRun = new Map<string, { texts: string[]; workspace: string }>();
function sendAfterRun(d: D, pane: Pane, runId: string | undefined) {
  const q = runId && afterRun.get(runId);
  if (!q) return;
  afterRun.delete(runId);
  setTimeout(() => run(d, { ...pane, runId: undefined }, q.texts.join('\n\n'), q.workspace), 0);
}

/** Stop a pane's run. With no connection to its node nothing can be sent, and the pane says so. */
export function stop(pane: Pane, d?: D) {
  if (pane.runId && !stopRun(pane.runId) && d) sys(d, pane.id, 'The node is offline, so the stop was not sent. Press Stop again once it reconnects.');
}

/** Close a pane. Closing a conversation stops its run (the chat itself goes to history). */
export function closePane(d: D, pane: Pane | undefined) {
  if (pane?.kind === 'memory' && !discardMemoryDraft(pane.id)) return;
  if (!pane) return;
  if (!pane.parentId && pane.kind === 'chat') stop(pane);
  d({ type: 'closePane', id: pane.id });
}

/** Close a chat and delete it for good at once (Shift+click on close): no History entry, no confirmation. */
export function deleteChat(d: D, pane: Pane | undefined) {
  if (!pane) return;
  closePane(d, pane);
  if (pane.parentId || pane.kind !== 'chat') return; // helpers (subagent views, tasks) just close
  const s = currentState();
  const w = s?.workspaces.find((x) => x.id === pane.ws);
  forgetChat(d, pane, w ? wsFolder(w) : 'default');
}

/** Delete a closed chat for good, here and on the node that holds its history. */
export function forgetChat(d: D, pane: Pane, workspace: string) {
  if (pane.node) forgetThread(pane.node, pane.id, workspace);
  d({ type: 'forgetArchived', id: pane.id });
}

/**
 * After a reload: keep following the runs panes were showing. Each picks up after the events it
 * had already applied; a node that no longer knows the run answers with an error, which ends it.
 */
export function resumeRuns(d: D, s: State) {
  const visible = new Set(Object.values(s.panes).map(p => p.runId));
  for (const p of Object.values(s.panes)) {
    // Older desktops left stopped workers idle in the saved layout. Explicitly
    // reopened transcripts are marked done, so they survive future reloads.
    if (p.parentId && p.viewRun && !p.runId && p.status === 'idle' && !p.draft &&
        p.activity?.some(row => row.id === p.viewRun && row.ended && row.result?.status === 'cancelled')) {
      d({ type: 'closePane', id: p.id, auto: true });
      continue;
    }
    // A finished run's task list whose close timer was lost in the reload.
    if (!p.runId && !p.parentId && p.kind === 'chat') d({ type: 'tidyTasks', parent: p.id });
    if (!p.node) continue;
    if (p.runId) follow(p.runId, p.node, p.runSeen ?? 0, bind(d, p, !p.parentId));
    // Closing a worker's pane hides its transcript but leaves the job running. The parent
    // still needs questions, controls, reviewer counters and its eventual report after reload.
    for (const row of p.activity ?? []) {
      if (!row.worker || row.ended || visible.has(row.id) || p.parentId) continue;
      const hidden = makePane({ ws: p.ws, node: p.node, title: row.title, parentId: p.id, runId: row.id, activity: [row] });
      const on = bind(d, hidden, false);
      follow(row.id, p.node, row.seen ?? 0, (ev, seen) => {
        switch (ev.type) {
          case 'metrics': case 'workerState': case 'handoff': case 'review':
          case 'question': case 'answered': case 'done': case 'error':
            on(ev, seen);
        }
      });
    }
  }
}

/** Copy the worker's report into a new conversation. No instruction or action runs until the user sends a message. */
export function promoteWorker(d: D, pane: Pane, row: RunRecord) {
  if (!row.result || !row.ended) return;
  const report = row.result;
  const evidence = [
    row.title + ' · ' + report.status, report.summary,
    ...report.findings, ...report.filesChanged.map((f) => 'Changed ' + f),
    ...report.checksPerformed, ...report.unresolved, ...report.nextSteps,
  ].filter(Boolean).join('\n').slice(0, 12000);
  const chat = makePane({ ws: pane.ws, title: row.title, node: pane.node, model: pane.model,
    workerEvidence: evidence, messages: [{ id: uid('m'), role: 'agent', ts: Date.now(), text: evidence }] });
  d({ type: 'addPanes', panes: [chat], target: pane.parentId ?? pane.id, focus: true });
}

/** Logs merge consecutive events. Only the end of the log has a raw stream cursor. */
function replayEvents(on: RunEventHandler, { events, seq }: { events: RunEvent[]; seq: number }) {
  events.forEach((ev, i) => on(ev, i === events.length - 1 ? seq : undefined, true));
}

/**
 * Bring a subagent's conversation back up from its spawn_subagent row: focus its pane if it is
 * open; otherwise open one beside the parent and replay the run (from the node's memory or its
 * saved log). A subagent still running is followed live from there.
 */
export async function openSubagent(d: D, parentId: string, runId: string, title: string) {
  const s = currentState();
  if (!s) return;
  const open = Object.values(s.panes).find((p) => p.runId === runId || p.viewRun === runId);
  if (open) { d({ type: 'focus', id: open.id }); return; }
  const parent = s.panes[parentId];
  if (!parent) return;
  const node = nodeFor(parent.node);
  if (!node) { sys(d, parentId, 'No node connected: start ankrd to open this subagent’s conversation.'); return; }
  const sub = makePane({ ws: parent.ws, title: title || 'Subagent', model: parent.model, parentId: parent.id, hue: parent.hue, node, status: 'thinking', note: 'loading conversation', viewRun: runId });
  d({ type: 'addPanes', panes: [sub], dir: 'row', place: false });
  d({ type: 'attach', ids: [sub.id], parent: parent.id, focus: true });
  try {
    const log = await runLog(node, runId);
    const live = log.live;
    if (live) d({ type: 'patchPane', id: sub.id, patch: { runId } });
    const on = bind(d, { ...sub, runId: live ? runId : undefined }, false, !live);
    replayEvents(on, log);
    if (live) follow(runId, node, log.seq, on);
    else if (!log.events.some((e) => e.type === 'done' || e.type === 'error')) d({ type: 'patchPane', id: sub.id, patch: { status: 'done', note: 'finished' } });
  } catch (e) {
    sys(d, sub.id, `Couldn't load this subagent's conversation: ${(e as Error).message}`);
    d({ type: 'patchPane', id: sub.id, patch: { status: 'error', note: undefined } });
  }
}

// ───────── scheduled jobs ─────────

const SCHED_SHOWN = 5;
const when = (t: number) => new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' });

/** Show one scheduled run in its job's chat: a header line, then its conversation (live or replayed). */
async function showRun(d: D, pane: Pane, node: string, run: JobRun) {
  sys(d, pane.id, `⏰ Scheduled run · ${when(run.at)}${run.catchUp ? ' (catch-up: it came due while the machine was asleep or Ankr was off)' : ''}`);
  try {
    const log = await runLog(node, run.runId);
    if (log.live) {
      d({ type: 'patchPane', id: pane.id, patch: { runId: run.runId, runSeen: undefined, status: 'thinking', note: 'scheduled run' } });
      const on = bind(d, { ...pane, runId: run.runId, runSeen: undefined }, true);
      replayEvents(on, log);
      follow(run.runId, node, log.seq, on);
    } else {
      const on = bind(d, { ...pane, runId: undefined, viewRun: run.runId }, true, true);
      replayEvents(on, log);
      d({ type: 'patchPane', id: pane.id, patch: { status: 'idle', note: undefined } });
    }
  } catch (e) {
    sys(d, pane.id, run.summary ? `(${run.status}) ${run.summary}` : `Couldn't load this run: ${(e as Error).message}`);
  }
}

/**
 * Open a scheduled job's chat (its own thread on the node, so replying in it continues with the
 * job's history). New runs since the pane last showed them are replayed in; a running one is followed.
 */
export async function openScheduled(d: D, node: string, job: Job) {
  const s = currentState();
  if (!s) return;
  let pane: Pane | undefined = s.panes[job.threadId];
  if (!pane) {
    const archived = s.archive.find((x) => x.pane.id === job.threadId);
    // The reducer applies this before the dispatches below, so the archived pane is the one to use.
    if (archived) { d({ type: 'reopen', id: job.threadId }); pane = archived.pane; }
  }
  if (!pane) {
    pane = makePane({ id: job.threadId, ws: s.activeWs, title: `⏰ ${job.title}`, node, model: 'scheduled' });
    d({ type: 'addPanes', panes: [pane], focus: true });
    if (job.builtin === 'heartbeat') sys(d, pane.id, 'The heartbeat: standing checks from HEARTBEAT.md, run every so often. It stays quiet unless something needs you.');
    else if (job.builtin === 'checkin') sys(d, pane.id, 'The check-in: every so often Ankr looks over recent chats and memory for one thing worth bringing up (a follow-up, a reminder, a finding). When there is one, it starts a new chat with you about it; the looks themselves show here.');
    else sys(d, pane.id, `Scheduled job · ${job.notify === 'problems' ? 'notifies only when something needs you' : 'reports every run'}. Each run is an automated run of this task:\n\n${job.prompt}`);
  } else {
    d({ type: 'focus', id: pane.id });
  }
  const shownUpTo = pane.schedShown ?? 0;
  const fresh = job.runs.filter((r) => r.at > shownUpTo).slice(-SCHED_SHOWN);
  if (fresh.length) d({ type: 'patchPane', id: pane.id, patch: { schedShown: fresh[fresh.length - 1].at } });
  for (const r of fresh) await showRun(d, pane, node, r);
  if (job.runs.length) d({ type: 'schedSeen', job: job.id, at: job.runs[job.runs.length - 1].at });
}

/** A scheduled run started: if its job's chat is open, show it there live. */
export function scheduledBegan(d: D, node: string, job: Job, run: JobRun) {
  const pane = currentState()?.panes[job.threadId];
  if (!pane) return;
  d({ type: 'patchPane', id: pane.id, patch: { schedShown: run.at } });
  void showRun(d, pane, node, run);
}
