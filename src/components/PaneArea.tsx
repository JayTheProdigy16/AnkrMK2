import { memo, useCallback, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { displayLayout, paneIds, setViewport, TAB_H, type DividerRect, type Dir } from '../lib/layout';
import { makePane, useDispatch, wsFolder, type Pane, type State, type Action } from '../lib/store';
import type { Dispatch } from 'react';
import { ChatPane } from './ChatPane';
import { ReportPane } from './ReportPane';
import { ResourcesPane } from './ResourcesPane';
import { ArtifactsPane } from './ArtifactsPane';
import { TasksPane } from './TasksPane';
import { MemoryPane } from './MemoryPane';
import * as I from './Icons';

/** Open (or focus) the workspace's one pane of a kind. In Agentic Mode it comes in front on the stage. */
function openSingle(d: Dispatch<Action>, state: State, kind: 'memory' | 'resources', title: string, model: string) {
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const existing = Object.values(state.panes).find((p) => p.ws === ws.id && p.kind === kind);
  const pane = existing ?? makePane({ ws: ws.id, kind, title, model });
  if (existing) d({ type: 'focus', id: existing.id });
  else d({ type: 'addPanes', panes: [pane], target: ws.focus ?? undefined });
  if (state.mode === 'agentic') d({ type: 'front', id: pane.id });
}

/** Open (or focus) the Memory pane of the active workspace. */
export const openMemory = (d: Dispatch<Action>, state: State) => openSingle(d, state, 'memory', 'Memory', 'memory');
export const openResources = (d: Dispatch<Action>, state: State) => openSingle(d, state, 'resources', 'Resources', 'ankrd');

/** The component that shows a pane, by its kind (shared by Desktop Mode's layout and Agentic Mode's stage). */
export function PaneBody(props: { pane: Pane; parentTitle?: string; parentBusy: boolean; focused: boolean; maximized: boolean; wsName: string; wsNode?: string }) {
  const k = props.pane.kind;
  return k === 'report' ? <ReportPane {...props} /> : k === 'resources' ? <ResourcesPane {...props} /> : k === 'artifacts' ? <ArtifactsPane {...props} /> : k === 'tasks' ? <TasksPane {...props} /> : k === 'memory' ? <MemoryPane {...props} /> : <ChatPane {...props} />;
}

/** A new chat beside `target`: on the side `dir` when the user picked one, else wherever there is room. */
export function newChat(d: Dispatch<Action>, ws: string, target: string | undefined, dir?: Dir) {
  d({ type: 'addPanes', panes: [makePane({ ws, title: 'New chat' })], target, dir });
}

export function PaneArea({ state }: { state: State }) {
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const ref = useRef<HTMLDivElement>(null);
  const d = useDispatch();
  // Placement decisions (where a new pane goes, which way to split) use the real size in pixels.
  const hasLayout = !!ws.layout;
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setViewport(el.clientWidth, el.clientHeight);
      setSize({ w: el.clientWidth, h: el.clientHeight });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasLayout]);

  const revealTab = useCallback((el: HTMLButtonElement | null) => {
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);
  const layout = useMemo(() => ws.layout && displayLayout(ws.layout, ws.focus, ws.tabs, ws.recent, size), [ws, size]);
  if (!ws.layout || !layout) return <EmptyWorkspace wsId={ws.id} name={ws.name} />;

  const { panes: rects, dividers, groups } = layout;
  const ids = paneIds(ws.layout).sort(); // stable DOM order → no remounts when the tree reshapes
  // The node holding this workspace's files: wherever its agents ran.
  const wsNode = Object.values(state.panes).find((p) => p.ws === ws.id && p.node)?.node;

  return (
    <div className="pane-area" ref={ref}>
      {ids.map((id) => {
        const pane = state.panes[id];
        if (!pane) return null;
        const hidden = ws.max ? ws.max !== id : !rects[id];
        const r = ws.max || hidden ? { x: 0, y: 0, w: 1, h: 1 } : rects[id];
        const parent = pane.parentId ? state.panes[pane.parentId] : undefined;
        return (
          <PaneSlot
            key={id}
            pane={pane}
            parentTitle={parent?.title}
            parentBusy={!!parent?.runId}
            wsName={wsFolder(ws)}
            wsNode={wsNode}
            focused={ws.focus === id}
            maximized={ws.max === id}
            hidden={hidden}
            tabbed={!ws.max && !!groups[id]}
            x={r.x} y={r.y} w={r.w} h={r.h}
          />
        );
      })}
      {!ws.max && Object.entries(groups).map(([active, group]) => {
        const r = rects[active];
        return <div className="pane-tabs" key={'tabs-' + group[0]} role="group" aria-label="Open panes"
          onWheel={e => { if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY; }}
          style={{ left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%' }}>
          {group.map(id => {
            const p = state.panes[id];
            return p && <button key={id} aria-pressed={id === active} title={p.title}
              ref={id === active ? revealTab : undefined}
              onClick={() => d({type:'focus', id})}>
              <span className={'status-dot s-' + p.status} /><span className="tree-name">{p.title}</span>
            </button>;
          })}
        </div>;
      })}
      {!ws.max && dividers.map((dv) => <Divider key={dv.id} dv={dv} area={ref} dispatch={d} />)}
    </div>
  );
}

const PaneSlot = memo(function PaneSlot(props: {
  wsName: string;
  wsNode?: string;
  pane: Pane; parentTitle?: string; parentBusy: boolean; focused: boolean; maximized: boolean; hidden: boolean; tabbed: boolean;
  x: number; y: number; w: number; h: number;
}) {
  const { pane, x, y, w, h, hidden } = props;
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (props.focused && !hidden && pane.kind !== 'chat' && !slot.current?.contains(document.activeElement)) {
      slot.current?.querySelector<HTMLElement>('.pane')?.focus({ preventScroll: true });
    }
  }, [props.focused, hidden, pane.kind]);
  const offset = props.tabbed ? TAB_H : 0;
  const fresh = Date.now() - pane.createdAt < 800;
  return (
    <div
      ref={slot}
      inert={hidden}
      className={`pane-slot${hidden ? ' hidden' : ''}${fresh ? ' enter' : ''}`}
      style={{
        left: `calc(${x * 100}% + 3px)`, top: `calc(${y * 100}% + ${3 + offset}px)`,
        width: `calc(${w * 100}% - 6px)`, height: `calc(${h * 100}% - ${6 + offset}px)`,
      }}
    >
      <PaneBody {...props} />
    </div>
  );
});

function Divider({ dv, area, dispatch }: { dv: DividerRect; area: React.RefObject<HTMLDivElement | null>; dispatch: Dispatch<Action> }) {
  const row = dv.dir === 'row';
  const style = row
    ? { left: `calc(${dv.pos * 100}% - 4px)`, top: `${dv.y * 100}%`, height: `${dv.h * 100}%`, width: 8 }
    : { top: `calc(${dv.pos * 100}% - 4px)`, left: `${dv.x * 100}%`, width: `${dv.w * 100}%`, height: 8 };

  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    const box = area.current!.getBoundingClientRect();
    document.body.classList.add('resizing', row ? 'resizing-row' : 'resizing-col');
    const move = (ev: PointerEvent) => {
      const f = row ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
      const start = row ? dv.x : dv.y;
      const size = row ? dv.w : dv.h;
      dispatch({ type: 'ratio', id: dv.id, ratio: Math.min(0.88, Math.max(0.12, (f - start) / size)) });
    };
    const up = () => {
      document.body.classList.remove('resizing', 'resizing-row', 'resizing-col');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div
      className={`divider ${dv.dir}`}
      style={style}
      onPointerDown={onDown}
      onDoubleClick={() => dispatch({ type: 'ratio', id: dv.id, ratio: 0.5 })}
      title="Drag to resize · double-click to even out"
    />
  );
}

function EmptyWorkspace({ wsId, name }: { wsId: string; name: string }) {
  const d = useDispatch();
  const start = (title: string, draft = '') =>
    d({ type: 'addPanes', panes: [makePane({ ws: wsId, title, draft })] });
  return (
    <div className="empty">
      <div className="empty-card">
        <I.Anchor width={28} height={28} className="empty-mark" />
        <h2>{name}</h2>
        <p>Nothing running in this workspace yet.</p>
        <div className="empty-actions">
          <button className="btn primary" onClick={() => start('New chat')}>
            <I.Chat /> New chat
          </button>
          <button className="btn" onClick={() => start('Research', '/research ')}>
            <I.Telescope /> Start research
          </button>
        </div>
      </div>
    </div>
  );
}
