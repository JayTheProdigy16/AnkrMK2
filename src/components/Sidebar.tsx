import { useEffect, useRef, useState } from 'react';
import { useDispatch, isBusy, wsFolder, type Pane, type State } from '../lib/store';
import { forgetChat, openScheduled } from '../lib/agent';
import { useSchedules, schedOp } from '../lib/nodes';
import type { Job } from '../../server/types';
import { openMemory, openResources } from './PaneArea';
import { InboxButton, useUnreadChats } from './Inbox';
import * as I from './Icons';

/** "in 12 min", "in 3h 5m", "Fri 08:00": when a scheduled job runs next. */
function until(t: number) {
  const m = Math.round((t - Date.now()) / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `in ${m} min`;
  if (m < 24 * 60) return `in ${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

/** The Scheduled section: jobs and the heartbeat, with next run, last result and unread runs. */
function Scheduled({ seen }: { seen: Record<string, number> }) {
  const d = useDispatch();
  const all = useSchedules();
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);
  const jobs = Object.entries(all).flatMap(([node, js]) => js.map((job) => ({ node, job })));
  if (!jobs.length) return null;
  const op = (e: React.MouseEvent, node: string, o: 'pause' | 'resume' | 'run' | 'delete', job: Job) => {
    e.stopPropagation();
    if (o === 'delete' && !e.shiftKey && !confirm(`Delete the scheduled job “${job.title}”?`)) return;
    schedOp(node, o, job.id).catch((err) => alert(`${job.title}: ${(err as Error).message}`));
  };
  return (
    <details className="side-fold">
      <summary>Scheduled <span className="side-count">{jobs.length}</span>
        {jobs.some(({ job }) => job.runs.some(r => r.at > (seen[job.id] ?? 0) && ['ok', 'attention', 'error'].includes(r.status))) && <span className="status-dot s-asking" />}</summary>
      {jobs.map(({ node, job }) => {
        const last = job.runs[job.runs.length - 1];
        const running = last?.status === 'running';
        const unread = job.runs.filter((r) => r.at > (seen[job.id] ?? 0) && (r.status === 'ok' || r.status === 'attention' || r.status === 'error')).length;
        const dot = running ? 's-streaming' : last?.status === 'error' ? 's-error' : last?.status === 'attention' ? 's-waiting' : last ? 's-done' : 's-idle';
        const meta = job.paused ? 'paused' : running ? 'running' : job.when.kind === 'manual' ? (job.queue?.length ? `${job.queue.length} queued` : 'on trigger') : job.nextRun ? until(job.nextRun) : 'done';
        const tip = [
          job.builtin === 'heartbeat' ? 'Heartbeat: the standing checks in HEARTBEAT.md' : job.builtin === 'checkin' ? 'Check-in: Ankr looks over recent chats and memory for something worth bringing up, and starts a chat about it if there is (proactive in node.json)' : job.prompt.slice(0, 300),
          last ? `Last run ${new Date(last.at).toLocaleString()}: ${last.status}${last.summary ? ` · ${last.summary}` : ''}` : 'Not run yet',
          job.nextRun && !job.paused ? `Next: ${new Date(job.nextRun).toLocaleString()}` : '',
        ].filter(Boolean).join('\n');
        return (
          <button key={`${node}:${job.id}`} className={`tree-row sched-row${job.paused ? ' paused' : ''}`} onClick={() => void openScheduled(d, node, job)} title={tip}>
            <span className={`status-dot ${dot}`} />
            <span className="tree-name">{job.builtin === 'heartbeat' ? 'Heartbeat' : job.title}</span>
            {unread > 0 && <span className="sched-badge" title={`${unread} new result${unread === 1 ? '' : 's'}`}>{unread}</span>}
            <span className="tree-meta">{meta}</span>
            {!running && <span className="row-x" role="button" title="Run now" onClick={(e) => op(e, node, 'run', job)}>▶</span>}
            <span className="row-x" role="button" title={job.paused ? 'Resume' : 'Pause'} onClick={(e) => op(e, node, job.paused ? 'resume' : 'pause', job)}>{job.paused ? '↻' : 'Ⅱ'}</span>
            {!job.builtin && <span className="row-x" role="button" title="Delete this job (Shift+click: no confirmation)" onClick={(e) => op(e, node, 'delete', job)}><I.Close /></span>}
          </button>
        );
      })}
    </details>
  );
}

function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 60 * 24 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

/** The Agents section's tree for a workspace: its panes oldest first, the top-level rows, and each row's children. */
function agentTree(state: State, wsId: string) {
  const panes = Object.values(state.panes).filter((p) => p.ws === wsId).sort((a, b) => a.createdAt - b.createdAt);
  const roots = panes.filter(p => !['resources','memory','artifacts'].includes(p.kind)).filter((p) => !p.parentId || !state.panes[p.parentId]);
  const kids = (id: string) => panes.filter((p) => p.parentId === id);
  return { panes, roots, kids };
}

/** The active workspace's chats in the order the sidebar lists them (each followed by its subagents). */
export function chatOrder(state: State): string[] {
  const { roots, kids } = agentTree(state, state.activeWs);
  const out: string[] = [];
  const walk = (p: Pane) => { if (p.kind === 'chat') out.push(p.id); kids(p.id).forEach(walk); };
  roots.forEach(walk);
  return out;
}

export function Sidebar({ state, resize }: { state: State; resize: (width: number) => void }) {
  const d = useDispatch();
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const { panes, roots, kids } = agentTree(state, ws.id);
  const chats = panes.filter(p => p.kind === 'chat');
  const unread = useUnreadChats();
  const scroll = useRef<HTMLDivElement>(null);
  // Keep the selected chat in view (arrow-key swapping can move it off screen).
  useEffect(() => {
    if (ws.focus) scroll.current?.querySelector(`[data-chat-row="${CSS.escape(ws.focus)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [ws.focus]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Closed chats from this workspace, plus any whose workspace is gone.
  const history = state.archive.filter((x) => x.pane.ws === ws.id || !state.workspaces.some((w) => w.id === x.pane.ws));
  const wsNameOf = (id: string) => wsFolder(state.workspaces.find((w) => w.id === id) ?? ws);

  const row = (p: Pane, depth: number): React.ReactNode => (
    <div key={p.id}>
      <button
        title={p.title}
        data-chat-row={p.id}
        className={`tree-row${ws.focus === p.id ? ' active' : ''}${p.kind !== 'chat' ? '' : p.parentId ? ' sub' : ' pilot'}`}
        style={{ paddingLeft: 10 + depth * 14, '--h': p.hue } as React.CSSProperties}
        onClick={() => d({ type: 'show', id: p.id })}
      >
        {depth > 0 && <span className="tree-elbow" />}
        {p.kind === 'report' ? <I.Doc /> : p.status === 'idle' ? (p.parentId ? <I.Branch /> : <I.Chat />) : <span className={'status-dot s-' + p.status} />}
        <span className="tree-name">{p.title}</span>
        {unread[p.id] > 0 && <span className="sched-badge" title={`${unread[p.id]} unread in the inbox`}>{unread[p.id]}</span>}
        <span className="tree-meta">{p.kind === 'report' ? 'doc' : p.kind === 'resources' ? 'mon' : p.kind === 'tasks' ? `${p.tasks?.filter((t) => t.status === 'done').length ?? 0}/${p.tasks?.length ?? 0}` : p.status === 'asking' ? 'reply' : p.status === 'error' ? 'failed' : isBusy(p.status) ? p.status : ''}</span>
      </button>
      {kids(p.id).map(k => row(k, depth + 1))}
    </div>
  );

  return (
    <aside className="sidebar">
      <div className="brand">
        <I.Anchor width={18} height={18} />
        <span>Ankr</span>
        <InboxButton />
      </div>
      <div className="side-scroll" ref={scroll}>
        <details className="side-fold" open>
          <summary>Workspaces</summary>
          {state.workspaces.map((w) => {
            const n = Object.values(state.panes).filter((p) => p.ws === w.id);
            const running = n.filter((p) => p.kind === 'chat' && isBusy(p.status)).length;
            const asking = n.some(p => p.status === 'asking');
            if (renaming === w.id) {
              const done = (v: string) => { setRenaming(null); d({ type: 'renameWs', id: w.id, name: v }); };
              return <input key={w.id} className="ws-edit" autoFocus defaultValue={w.name} onBlur={(e) => done(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') done(e.currentTarget.value); else if (e.key === 'Escape') setRenaming(null); }} />;
            }
            return (
              <button key={w.id} className={`ws-row${w.id === ws.id ? ' active' : ''}`} onClick={() => d({ type: 'switchWs', id: w.id })} onDoubleClick={() => setRenaming(w.id)} title="Double-click to rename">
                <span className="tree-name">{w.name}</span>
                {asking ? <span className="badge reply">Reply</span> : running > 0 ? <span className="badge live">{running}</span> : <span className="tree-meta">{n.filter(p => p.kind === 'chat').length || ''}</span>}
                {state.workspaces.length > 1 && running === 0 && (
                  <span className="row-x" role="button" title="Close workspace (its chats go to History)" onClick={(e) => { e.stopPropagation(); d({ type: 'closeWs', id: w.id }); }}><I.Close /></span>
                )}
              </button>
            );
          })}
          <button className="ws-row add" onClick={() => d({ type: 'newWs', name: `Workspace ${state.workspaces.length + 1}` })}>
            <I.Plus /> <span className="tree-name">New workspace</span>
          </button>
        </details>
        <details className="side-fold" open>
          <summary>Agents <span className="side-count">{chats.length || ''}</span></summary>
          {roots.length === 0 && <div className="side-empty">No open chats</div>}
          {roots.map(p => row(p, 0))}
        </details>
        <Scheduled seen={state.schedSeen ?? {}} />
        {history.length > 0 && (
          <details className="side-fold">
            <summary>History <span className="side-count">{history.length}</span></summary>
            {history.slice(0, showAll ? undefined : 8).map(({ pane: p, closedAt }) => (
              <button key={p.id} className="tree-row hist-row" style={{ '--h': p.hue } as React.CSSProperties} onClick={() => d({ type: 'reopen', id: p.id })} title={`Reopen · closed ${new Date(closedAt).toLocaleString()}`}>
                <span className="status-dot s-idle" />
                <span className="tree-name">{p.title}</span>
                <span className="tree-meta">{ago(closedAt)}</span>
                <span className="row-x" role="button" title="Delete this chat for good (here and its history on the node) · Shift+click: no confirmation" onClick={(e) => { e.stopPropagation(); if (e.shiftKey || confirm(`Delete “${p.title}” for good?`)) forgetChat(d, p, wsNameOf(p.ws)); }}><I.Close /></span>
              </button>
            ))}
            {history.length > 8 && <button className="ws-row add" onClick={() => setShowAll(!showAll)}><span className="tree-name">{showAll ? 'Show fewer' : `Show all ${history.length}`}</span></button>}
          </details>
        )}
      </div>

      <nav className="side-tools" aria-label="Workspace tools">
        <button className="ws-row" title="Artifacts" aria-pressed={state.panes[ws.focus ?? '']?.kind === 'artifacts'} onClick={() => d({ type:'openArtifacts', ws:ws.id, target:ws.focus ?? undefined })}><I.Folder /> Artifacts</button>
        <button className="ws-row" title="Memory" aria-pressed={state.panes[ws.focus ?? '']?.kind === 'memory'} onClick={() => openMemory(d, state)}><I.Memory /> Memory</button>
        <button className="ws-row" title="Resources" aria-pressed={state.panes[ws.focus ?? '']?.kind === 'resources'} onClick={() => openResources(d, state)}><I.Cpu /> Resources</button>
      </nav>
      <div className="sidebar-grip" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" tabIndex={0}
        onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX); }}
        onDoubleClick={() => resize(232)}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            resize(e.currentTarget.parentElement!.offsetWidth + (e.key === 'ArrowLeft' ? -16 : 16));
          }
        }} />
    </aside>
  );
}
