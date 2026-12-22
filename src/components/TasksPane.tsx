import { useDispatch, type Pane } from '../lib/store';
import type { TaskStatus } from '../../server/types';
import { PaneHeader } from './PaneHeader';

interface Props { pane: Pane; parentTitle?: string; focused: boolean; maximized: boolean }

const LABEL: Record<TaskStatus, string> = { pending: 'pending', in_progress: 'in progress', done: 'done', blocked: 'blocked', failed: 'failed' };

/** The orchestrator's task list (set_tasks / update_task), live. Read-only: the agent owns it. */
export function TasksPane({ pane, parentTitle, focused, maximized }: Props) {
  const d = useDispatch();
  const tasks = pane.tasks ?? [];
  const done = tasks.filter((t) => t.status === 'done').length;
  return (
    <section
      className={`pane tasks${focused ? ' focused' : ''}`}
      style={{ '--h': pane.hue } as React.CSSProperties}
      data-pane={pane.id}
      tabIndex={-1}
      onMouseDown={() => !focused && d({ type: 'focus', id: pane.id })}
    >
      <PaneHeader pane={pane} parentTitle={parentTitle} maximized={maximized}>
        <span className="model">{done}/{tasks.length} done</span>
      </PaneHeader>
      <div className="task-progress"><span style={{ width: `${tasks.length ? (done / tasks.length) * 100 : 0}%` }} /></div>
      <ol className="task-list">
        {tasks.length === 0 && <li className="task-empty">No tasks yet.</li>}
        {tasks.map((t) => (
          <li key={t.id} className={`task t-${t.status}`}>
            <span className="task-box" aria-label={LABEL[t.status]}>{t.status === 'done' ? '✓' : t.status === 'failed' ? '✗' : t.status === 'blocked' ? '!' : ''}</span>
            <div className="task-body">
              <div className="task-title"><span className="task-id">{t.id}</span>{t.title}</div>
              {t.note && <div className="task-note">{t.note}</div>}
            </div>
            <span className="task-status">{LABEL[t.status]}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
