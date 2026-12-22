import { memo, useMemo, useState, useRef, useEffect } from 'react';
import type { RunMetrics, Task, TaskStatus } from '../../server/types';
import { useDispatch, type Pane, type RunRecord } from '../lib/store';
import { openSubagent, promoteWorker } from '../lib/agent';
import { controlWorker, stopRun } from '../lib/nodes';

const count = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's');
const secs = (ms: number) => (ms / 1000).toFixed(1) + 's';
const rate = (m: RunMetrics) => m.generationMs ? (m.output * 1000 / m.generationMs).toFixed(1) + ' tok/s' : '—';
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function Metrics({ stats: m, review = false }: { stats: RunMetrics; review?: boolean }) {
  return <div className="run-stats">
    <span>{review ? 'Review · ' : ''}{m.engine} · {count(m.turns, 'turn')}</span>
    <span>{m.prompt.toLocaleString()} in · {m.output.toLocaleString()} out</span>
    <span>{rate(m)}</span>
    <span>{m.prompt ? Math.round(m.cached * 100 / m.prompt) : 0}% cached</span>
    <span>{secs(m.queueMs)} queued</span>
    <span>{secs(m.generationMs)} generating</span>
    {m.turns > 0 && <span>{secs(m.firstTokenMs / m.turns)} to first token (avg)</span>}
    {m.firstEditMs !== undefined && <span>First edit {secs(m.firstEditMs)}</span>}
    {m.firstCheckMs !== undefined && <span>First check {secs(m.firstCheckMs)}</span>}
    {m.firstArtifactMs !== undefined && <span>First output {secs(m.firstArtifactMs)}</span>}
    <span>{count(m.tools, 'call')} · {m.failures} failed · {m.redundant} redundant</span>
    {!!m.migrations && <span>{count(m.migrations, 'migration')}</span>}
  </div>;
}

function ActivityRow({ row, pane }: { row: RunRecord; pane: Pane }) {
  const d = useDispatch();
  const [offline, setOffline] = useState(false);
  const { result, metrics } = row;
  const paused = row.state === 'paused';
  const control = (action: 'pause' | 'resume' | 'priority', priority?: number) =>
    setOffline(!controlWorker(row.id, action, priority));
  const editable = !!row.worker && !row.ended && !!row.state;
  return <section className="run-row">
    <div className="run-line">
      <strong title={row.title}>{row.worker ? row.title : 'Lead'}{row.profile && ' · ' + row.profile}</strong>
      {metrics && <time title={new Date(metrics.started).toLocaleString()}>{clock(metrics.started)}</time>}
      {row.deadline && !row.ended && <span>Due {clock(row.deadline)}</span>}
      {row.review && <span>QC {row.review}</span>}
      <span className={result && result.status !== 'completed' ? 'needs-check' : ''}>{result?.status ?? (row.ended ? 'ended' : row.state ?? 'working')}</span>
    </div>
    {metrics && <Metrics stats={metrics} />}
    {Object.entries(row.reviewers ?? {}).map(([id, m]) => <Metrics key={id} stats={m} review />)}
    {result && <details className="run-result">
      <summary>{secs(result.elapsedMs)} · {count(result.filesChanged.length, 'file')} · {count(result.checksPerformed.length, 'check')}</summary>
      <div>{[result.summary, ...result.filesChanged, ...result.findings, ...result.checksPerformed, ...result.unresolved, ...result.nextSteps].filter(Boolean).join('\n')}</div>
    </details>}
    <div className="run-actions">
      {editable && <>
        <button onClick={() => control(paused ? 'resume' : 'pause')} title="Takes effect between steps">{paused ? 'Resume' : 'Pause'}</button>
        <label>Queue priority <select value={row.priority ?? 0} onChange={(e) => control('priority', Number(e.target.value))}>
          {row.priority !== undefined && ![-5, 0, 5].includes(row.priority) && <option value={row.priority}>{row.priority}</option>}
          <option value={-5}>Low</option><option value={0}>Normal</option><option value={5}>High</option>
        </select></label>
      </>}
      {row.worker && !row.ended && <button onClick={() => setOffline(!stopRun(row.id))}>Stop</button>}
      {row.worker && !pane.parentId && <button onClick={() => void openSubagent(d, pane.id, row.id, row.title)}>Open worker</button>}
      {row.worker && row.ended && result && <>
        {!pane.parentId && !pane.runId && <button onClick={() => d({ type: 'patchPane', id: pane.id, patch: { resumeWorker: row.id } })} title="Send the next message to this worker in the original conversation">Follow up</button>}
        <button onClick={() => promoteWorker(d, pane, row)} title="Copy this report into a new chat without sending a message">New chat from report</button>
      </>}
      {offline && !row.ended && <span role="status">Command not sent. Retry when the node reconnects.</span>}
    </div>
  </section>;
}

/** Keep each dependency visible, including prerequisites that are already complete. */
function DependencyMap({ tasks }: { tasks: Task[] }) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  return <div className="run-graph" aria-label="Task dependencies">
    {tasks.filter(t => t.after?.length).map(t => <div className="run-edge" key={t.id}>
      <div>{t.after!.map(id => <span key={id} className={'step-' + (byId.get(id)?.status ?? 'unknown')} title={byId.get(id)?.title}>{id}{byId.get(id) ? ' · ' + byId.get(id)!.title : ''}</span>)}</div>
      <b aria-label="required by">→</b>
      <span className={'step-' + t.status}>{t.id} · {t.title}</span>
    </div>)}
  </div>;
}

export const RunActivity = memo(function RunActivity({ pane }: { pane: Pane }) {
  const [open, setOpen] = useState(false);
  const d = useDispatch();
  const ref = useRef<HTMLDivElement>(null);
  const rows = pane.activity ?? [];
  const graph = pane.tasks?.some(t => t.after?.length);
  const counts = useMemo(() => {
    const finished = rows.filter(r => r.worker && r.result);
    return { active: rows.filter(r => r.worker && !r.ended).length, completed: finished.filter(r => r.result?.status === 'completed').length, total: finished.length };
  }, [rows]);
  const tasks = pane.tasks ?? [];
  const done = tasks.filter(t => t.status === 'done').length;
  const blocked = tasks.filter(t => t.status === 'blocked' || t.status === 'failed').length;
  const visible = !!(rows.length || tasks.length);
  useEffect(() => {
    const pane = ref.current?.parentElement;
    if (!pane) return;
    let height = pane.clientHeight;
    const ro = new ResizeObserver(() => {
      if (height > 450 && pane.clientHeight <= 450) setOpen(false);
      height = pane.clientHeight;
    });
    ro.observe(pane);
    return () => ro.disconnect();
  }, [visible]);
  if (!visible) return null;
  const recent = rows.find(r => !r.ended && r.metrics) ?? rows.find(r => r.metrics);
  const resume = rows.find(r => r.id === pane.resumeWorker);
  return <div ref={ref} className="run-activity">
    <button className="activity-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span>{open ? '▾' : '▸'} Activity</span>
      {!!tasks.length && <span>{done}/{tasks.length} tasks</span>}
      {!!blocked && <span className="needs-check">{blocked} blocked</span>}
      {!!counts.active && <span>{count(counts.active, 'worker')}</span>}
      {!counts.active && !!counts.total && <span>{counts.completed}/{counts.total} workers done</span>}
      {recent?.metrics && <span className="activity-speed">{rate(recent.metrics)}</span>}
    </button>
    {open && <div className="activity-body">
      <TaskList paneId={pane.id} tasks={tasks} />
      {graph && <DependencyMap tasks={pane.tasks!} />}
      {rows.map(row => <ActivityRow key={row.id} row={row} pane={pane} />)}
    </div>}
    {resume && <div className="run-actions resume-target">Next message to {resume.title}
      <button onClick={() => d({ type: 'patchPane', id: pane.id, patch: { resumeWorker: undefined } })}>Cancel</button>
    </div>}
  </div>;
}, ({ pane: a }, { pane: b }) =>
  // Streaming text and draft changes leave the activity model untouched.
  a.id === b.id && a.parentId === b.parentId && a.runId === b.runId && a.model === b.model &&
  a.node === b.node && a.ws === b.ws && a.tasks === b.tasks && a.activity === b.activity &&
  a.resumeWorker === b.resumeWorker);

const TASK_LABEL: Record<TaskStatus, string> = { pending: 'pending', in_progress: 'in progress', done: 'done', blocked: 'blocked', failed: 'failed' };

function TaskList({ paneId, tasks }: { paneId: string; tasks: Task[] }) {
  const d = useDispatch();
  if (!tasks.length) return null;
  return (
    <ol className="task-list strip">
      {tasks.map((t) => (
        <li key={t.id} className={`task t-${t.status}`}>
          <span className="task-box" aria-label={TASK_LABEL[t.status]}>{t.status === 'done' ? '✓' : t.status === 'failed' ? '✗' : t.status === 'blocked' ? '!' : t.status === 'in_progress' ? <span className="spin" /> : ''}</span>
          <div className="task-body">
            <div className="task-title"><span className="task-id">{t.id}</span>{t.title}</div>
            {t.note && <div className="task-note">{t.note}</div>}
            {t.status === 'pending' && !!t.after?.length && (() => {
              const w = t.after.filter((id) => tasks.some((x) => x.id === id && x.status !== 'done'));
              return w.length ? <div className="task-note">waiting on {w.join(', ')}</div> : null;
            })()}
          </div>
          {t.runId && (
            <button className="tool-open" title="Open the subagent's conversation for this task" onClick={() => void openSubagent(d, paneId, t.runId!, t.title)}>conversation ↗</button>
          )}
          <span className="task-status">{TASK_LABEL[t.status]}</span>
        </li>
      ))}
    </ol>
  );
}
