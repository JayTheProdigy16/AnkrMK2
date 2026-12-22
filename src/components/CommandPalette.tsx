import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, makePane, type State } from '../lib/store';
import { closePane } from '../lib/agent';
import { newChat, openMemory, openResources } from './PaneArea';
import * as I from './Icons';

interface Cmd { id: string; label: string; group: string; icon: React.ReactNode; keys?: string[]; run: () => void; hue?: number }

export function CommandPalette({ state }: { state: State }) {
  const d = useDispatch();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const target = ws.focus ?? undefined;
  const desktop = /\bElectron\//.test(navigator.userAgent);
  const mod = desktop ? 'Ctrl' : 'Alt';

  const cmds = useMemo<Cmd[]>(() => {
    const list: Cmd[] = [
      { id: 'mode', keys: ['Alt', 'A'], group: 'View', label: state.mode === 'agentic' ? 'Switch to Desktop Mode' : 'Switch to Agentic Mode', icon: state.mode === 'agentic' ? <I.Monitor /> : <I.Ring />, run: () => d({ type: 'mode' }) },
      ...(state.mode === 'agentic' ? [{ id: 'conv-new', group: 'Agents', label: 'New conversation', icon: <I.Plus />, run: () => d({ type: 'agentChat', id: null }) }] : []),
      { id: 'chat-r', keys: desktop ? ['Ctrl','T'] : ['Alt','N'], group: 'Panes', label: 'New chat', icon: <I.Plus />, run: () => newChat(d, ws.id, target) },
      { id: 'right', keys: ['Alt','\\'], group: 'Panes', label: 'New chat to the right', icon: <I.SplitRight />, run: () => newChat(d, ws.id, target, 'row') },
      { id: 'chat-d', keys: ['Alt','-'], group: 'Panes', label: 'New chat below', icon: <I.SplitDown />, run: () => newChat(d, ws.id, target, 'col') },
      { id: 'max', keys: [mod, 'M'], group: 'Panes', label: ws.max ? 'Restore layout' : 'Maximize focused pane', icon: <I.Maximize />, run: () => d({ type: 'toggleMax' }) },
      ...(target ? [{ id: 'close', keys: [mod, 'W'], group: 'Panes', label: 'Close focused pane', icon: <I.Close />, run: () => closePane(d, state.panes[target]) }] : []),
      { id: 'tabs', keys: ['Alt','T'], group: 'Panes', label: ws.tabs ? 'Use split layout' : 'Use tabs', icon: <I.Tabs />, run: () => d({type:'toggleTabs'}) },
      { id: 'research', group: 'Agents', label: 'Start research agent…', icon: <I.Telescope />,
        run: () => d({ type: 'addPanes', panes: [makePane({ ws: ws.id, title: 'Research', draft: '/research ' })], target }) },
      { id: 'art', group: 'View', label: 'Open artifacts (workspace files)', icon: <I.Folder />, run: () => d({ type: 'openArtifacts', ws: ws.id, target }) },
      { id: 'res', keys: ['Alt','R'], group: 'View', label: 'Open resource monitor', icon: <I.Cpu />, run: () => openResources(d, state) },
      { id: 'mem', group: 'View', label: 'Manage memory and versions', icon: <I.Memory />, run: () => openMemory(d, state) },
      { id: 'side', keys: [mod,'B'], group: 'View', label: 'Toggle sidebar', icon: <I.Sidebar />, run: () => d({ type: 'sidebar' }) },
      { id: 'ws-new', group: 'Workspaces', label: 'New workspace', icon: <I.Plus />, run: () => d({ type: 'newWs', name: `Workspace ${state.workspaces.length + 1}` }) },
      ...state.workspaces.map((w, i) => ({
        keys: i < 9 ? [mod, String(i + 1)] : undefined,
        id: `ws-${w.id}`, group: 'Workspaces', label: `Switch to ${w.name}`, icon: <I.Anchor />,
        run: () => d({ type: 'switchWs', id: w.id }),
      })),
      ...Object.values(state.panes).map((p) => ({
        id: `go-${p.id}`, group: 'Open panes', hue: p.hue,
        label: `${p.title}  ·  ${state.workspaces.find((w) => w.id === p.ws)?.name}`,
        icon: p.kind === 'memory' ? <I.Memory /> : p.kind === 'artifacts' ? <I.Folder /> : p.kind === 'report' ? <I.Doc /> : p.kind === 'tasks' ? <I.Check /> : p.kind === 'resources' ? <I.Cpu /> : p.parentId ? <I.Branch /> : <I.Chat />,
        run: () => d({ type: 'focus', id: p.id }),
      })),
      ...state.archive.map((x,i) => ({
        keys: desktop && !i ? [mod, 'Shift', 'T'] : undefined,
        id: `re-${x.pane.id}`, group: 'History', hue: x.pane.hue,
        label: `Reopen ${x.pane.title}`, icon: <I.Chat />,
        run: () => d({ type: 'reopen', id: x.pane.id }),
      })),
    ];
    return list;
  }, [state, d, ws, target, desktop, mod]);

  const filtered = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    return cmds.filter((c) => terms.every((t) => `${c.group} ${c.label}`.toLowerCase().includes(t)));
  }, [cmds, q]);

  useEffect(() => setSel(0), [q]);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    inputRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll: true});
    };
  }, []);

  const close = () => d({ type: 'palette', open: false });
  const exec = (c?: Cmd) => { if (!c) return; close(); c.run(); };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Tab') { e.preventDefault(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(filtered.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); exec(filtered[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };

  let lastGroup = '';
  return (
    <div className="palette-backdrop" onMouseDown={close}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Commands" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <div className="palette-input">
          <I.Search />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search commands, chats and workspaces…" />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list">
          {filtered.length === 0 && <div className="palette-empty">No matches</div>}
          {filtered.map((c, i) => {
            const header = c.group !== lastGroup ? (lastGroup = c.group) : null;
            return (
              <div key={c.id}>
                {header && <div className="palette-group">{header}</div>}
                <div
                  className={`palette-row${i === sel ? ' active' : ''}`}
                  style={c.hue != null ? ({ '--h': c.hue } as React.CSSProperties) : undefined}
                  onMouseMove={() => setSel(i)}
                  onClick={() => exec(c)}
                  ref={i === sel ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                >
                  <span className={`palette-ico${c.hue != null ? ' hued' : ''}`}>{c.icon}</span>
                  <span className="palette-label">{c.label}</span>
                  {c.keys && <span className="palette-keys">{c.keys.map((k) => <kbd key={k}>{k}</kbd>)}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
