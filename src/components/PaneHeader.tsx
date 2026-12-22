import { useState } from 'react';
import { useDispatch, isBusy, type Pane } from '../lib/store';
import { closePane, deleteChat } from '../lib/agent';
import { newChat } from './PaneArea';
import * as I from './Icons';

const LABEL: Record<Pane['status'], string> = {
  idle: 'idle', queued: 'queued', thinking: 'thinking', streaming: 'streaming', waiting: 'waiting', asking: 'needs your answer', done: 'done', error: 'error',
};

export function StatusPill({ pane }: { pane: Pane }) {
  return (
    <span className={`pill s-${pane.status}`}>
      <span className="dot" />
      {pane.note && isBusy(pane.status) ? pane.note : LABEL[pane.status]}
    </span>
  );
}

export function PaneHeader({ pane, parentTitle, maximized, children }: {
  pane: Pane; parentTitle?: string; maximized: boolean; children?: React.ReactNode;
}) {
  const d = useDispatch();
  const [editing, setEditing] = useState(false);
  const stop = (f: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); f(); };
  const rename = (v: string) => { setEditing(false); if (v.trim() && v.trim() !== pane.title) d({ type: 'patchPane', id: pane.id, patch: { title: v.trim().slice(0, 60) } }); };
  return (
    <header className="pane-head">
      <span className="agent-mark">{pane.kind === 'memory' ? <I.Memory /> : pane.kind === 'artifacts' ? <I.Folder /> : pane.kind === 'report' ? <I.Doc /> : pane.kind === 'tasks' ? <I.Check /> : pane.kind === 'resources' ? <I.Cpu /> : pane.parentId ? <I.Branch /> : <I.Chat />}</span>
      <div className="pane-title">
        {editing
          ? <input className="name-edit" autoFocus defaultValue={pane.title} onMouseDown={(e) => e.stopPropagation()} onBlur={(e) => rename(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') rename(e.currentTarget.value); else if (e.key === 'Escape') setEditing(false); }} />
          : <span className="name" title={pane.kind === 'chat' ? 'Double-click to rename' : undefined} onDoubleClick={() => pane.kind === 'chat' && setEditing(true)}>{pane.title}</span>}
        {pane.parentId && (
          <button
            className="lineage"
            onClick={stop(() => d({ type: 'focus', id: pane.parentId! }))}
            title="Focus parent agent"
          >
            ↳ {parentTitle ?? 'closed'}
          </button>
        )}
      </div>
      {pane.model && pane.kind !== 'artifacts' && pane.kind !== 'tasks' && pane.kind !== 'resources' && pane.kind !== 'memory' && <span className="model" title={pane.engine ? `served by ${pane.engine}` : undefined}>{pane.model}</span>}
      {pane.status !== 'idle' && pane.kind !== 'resources' && pane.kind !== 'artifacts' && pane.kind !== 'tasks' && pane.kind !== 'memory' && <StatusPill pane={pane} />}
      {children}
      <div className="pane-tools">
        <button className="icon-btn" title="New chat to the right" onClick={stop(() => newChat(d, pane.ws, pane.id, 'row'))}><I.SplitRight /></button>
        <button className="icon-btn" title="New chat below" onClick={stop(() => newChat(d, pane.ws, pane.id, 'col'))}><I.SplitDown /></button>
        <button
          className="icon-btn"
          title={maximized ? "Restore layout" : "Maximize"}
          onClick={stop(() => { d({ type: 'focus', id: pane.id }); d({ type: 'toggleMax' }); })}
        >
          {maximized ? <I.Minimize /> : <I.Maximize />}
        </button>
        <button className="icon-btn danger" title={pane.kind === 'chat' && !pane.parentId ? `${pane.runId ? 'Stop and close (the chat stays in History)' : 'Close (the chat stays in History)'} · Shift+click: delete for good` : 'Close'} onClick={(e) => { e.stopPropagation(); if (e.shiftKey) deleteChat(d, pane); else closePane(d, pane); }}><I.Close /></button>
      </div>
    </header>
  );
}
