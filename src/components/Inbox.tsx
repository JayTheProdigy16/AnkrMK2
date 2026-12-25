/**
 * The inbox: what Ankr told you (messages it started, scheduled results, questions waiting for you,
 * alerts about the node), the same in every window. The bell opens it; new notices also show as a
 * toast while this window is in front, and as a system notification while it is not.
 */
import { useEffect, useRef, useState, type Dispatch } from 'react';
import type { Notice } from '../../server/types';
import { currentState, useDispatch, type Action } from '../lib/store';
import { markRead, onNotice, schedulesNow, useNotices } from '../lib/nodes';
import { openScheduled } from '../lib/agent';
import { shell } from '../lib/desktop';
import * as I from './Icons';

export interface Located { node: string; n: Notice }

/** Every node's notices, newest first. */
export function flatten(inbox: Record<string, Notice[]>): Located[] {
  return Object.entries(inbox).flatMap(([node, ns]) => ns.map((n) => ({ node, n }))).sort((a, b) => b.n.at - a.n.at);
}

/** Unread notices per chat (thread id), for the sidebar's badges. */
export function useUnreadChats(): Record<string, number> {
  const inbox = useNotices();
  const out: Record<string, number> = {};
  for (const ns of Object.values(inbox)) for (const n of ns) if (!n.read && n.threadId) out[n.threadId] = (out[n.threadId] ?? 0) + 1;
  return out;
}

export const unreadCount = (inbox: Record<string, Notice[]>) => Object.values(inbox).reduce((k, ns) => k + ns.filter((n) => !n.read).length, 0);

/** Open what a notice is about (its chat, or the job's chat) and mark it read. */
export function openNotice(d: Dispatch<Action>, node: string, n: Notice) {
  markRead(node, n.threadId ? { threadId: n.threadId } : { ids: [n.id] });
  const s = currentState();
  if (!s) return;
  const job = n.jobId ? schedulesNow()[node]?.find((j) => j.id === n.jobId) : undefined;
  if (n.kind === 'result' && job) { void openScheduled(d, node, job); return; }
  if (!n.threadId) return;
  if (!s.panes[n.threadId] && s.archive.some((x) => x.pane.id === n.threadId)) { d({ type: 'reopen', id: n.threadId }); return; }
  if (!s.panes[n.threadId] && n.kind === 'message') d({ type: 'outreach', node, notice: n });
  d({ type: 'show', id: n.threadId });
}

const KIND: Record<Notice['kind'], { label: string; Icon: (p: React.SVGProps<SVGSVGElement>) => React.ReactElement }> = {
  message: { label: 'Ankr reached out', Icon: I.Chat },
  result: { label: 'Scheduled', Icon: I.Clock },
  question: { label: 'Waiting for you', Icon: I.Bell },
  alert: { label: 'Node', Icon: I.Bolt },
};

function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 60 * 24 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

function Row({ x, onOpen }: { x: Located; onOpen: () => void }) {
  const { n } = x;
  const k = KIND[n.kind] ?? KIND.alert;
  return (
    <button className={`inbox-row k-${n.kind}${n.read ? '' : ' unread'}${n.urgent ? ' urgent' : ''}`} onClick={onOpen} title={n.body}>
      <span className="inbox-ico"><k.Icon /></span>
      <span className="inbox-main">
        <span className="inbox-title">{n.title}</span>
        <span className="inbox-body">{n.body}</span>
        <span className="inbox-meta">{k.label}{n.source && n.source !== n.title ? ` · ${n.source}` : ''} · {ago(n.at)}{n.held ? ' · held for quiet hours' : ''}</span>
      </span>
      {!n.read && <span className="inbox-dot" />}
    </button>
  );
}

/** The bell and its panel (also opened by a push's link: #inbox). */
export function InboxButton() {
  const d = useDispatch();
  const inbox = useNotices();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const items = flatten(inbox);
  const unread = items.filter((x) => !x.n.read).length;
  const shown = all ? items : items.filter((x) => !x.n.read || Date.now() - x.n.at < 3 * 86_400_000).slice(0, 40);

  useEffect(() => {
    const fromLink = () => { if (location.hash === '#inbox') { setOpen(true); history.replaceState(null, '', location.pathname + location.search); } };
    fromLink();
    window.addEventListener('hashchange', fromLink);
    return () => window.removeEventListener('hashchange', fromLink);
  }, []);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', away);
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('pointerdown', away); window.removeEventListener('keydown', esc); };
  }, [open]);

  return (
    <div className="inbox-wrap" ref={box}>
      <button className={`inbox-btn${unread ? ' has' : ''}`} title={unread ? `Inbox: ${unread} unread` : 'Inbox'} aria-expanded={open} onClick={() => setOpen(!open)}>
        <I.Bell width={15} height={15} />
        {unread > 0 && <span className="inbox-count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="inbox-panel" role="dialog" aria-label="Inbox">
          <div className="inbox-head">
            <span>Inbox</span>
            {unread > 0 && <button className="inbox-link" onClick={() => Object.keys(inbox).forEach((node) => markRead(node, { all: true }))}>Mark all read</button>}
          </div>
          <div className="inbox-list">
            {shown.length === 0 && <div className="inbox-empty">Nothing yet. What Ankr brings up on its own, scheduled results and questions waiting for you show up here.</div>}
            {shown.map((x) => <Row key={`${x.node}:${x.n.id}`} x={x} onOpen={() => { setOpen(false); openNotice(d, x.node, x.n); }} />)}
          </div>
          {items.length > shown.length && <button className="inbox-link more" onClick={() => setAll(true)}>Show all {items.length}</button>}
        </div>
      )}
    </div>
  );
}

const TOAST_MS = 9000;

/**
 * New notices as they arrive: a toast while this window is in front (none for the chat you are
 * looking at: that one is marked read), a system notification while it is not.
 */
export function Toasts() {
  const d = useDispatch();
  const [toasts, setToasts] = useState<Located[]>([]);
  useEffect(() => onNotice((node, n) => {
    const s = currentState();
    const ws = s?.workspaces.find((w) => w.id === s.activeWs);
    const looking = document.visibilityState === 'visible' && !!n.threadId && (ws?.focus === n.threadId || (s?.mode === 'agentic' && ws?.agent === n.threadId));
    if (looking && n.kind !== 'alert') { markRead(node, { ids: [n.id] }); return; }
    if (document.visibilityState === 'visible') {
      setToasts((t) => [...t.filter((x) => x.n.id !== n.id), { node, n }].slice(-3));
      setTimeout(() => setToasts((t) => t.filter((x) => x.n.id !== n.id)), n.urgent ? TOAST_MS * 2 : TOAST_MS);
      return;
    }
    shell()?.attention?.();
    // The node pops alerts up itself; the window does the rest (one per notice, across windows: the tag).
    if (n.kind === 'alert' || !('Notification' in window) || Notification.permission !== 'granted') return;
    const pop = new Notification(n.title, { body: n.body.slice(0, 300), tag: `ankr-${n.id}`, requireInteraction: !!n.urgent || n.kind === 'question' });
    pop.onclick = () => { window.focus(); shell()?.focus?.(); openNotice(d, node, n); pop.close(); };
  }), [d]);
  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((x) => {
        const k = KIND[x.n.kind] ?? KIND.alert;
        return (
          <div key={x.n.id} className={`toast k-${x.n.kind}${x.n.urgent ? ' urgent' : ''}`}>
            <button className="toast-main" onClick={() => { setToasts((t) => t.filter((y) => y !== x)); openNotice(d, x.node, x.n); }}>
              <span className="inbox-ico"><k.Icon /></span>
              <span className="inbox-main">
                <span className="inbox-title">{x.n.title}</span>
                <span className="inbox-body">{x.n.body}</span>
                <span className="inbox-meta">{k.label}{x.n.source && x.n.source !== x.n.title ? ` · ${x.n.source}` : ''}</span>
              </span>
            </button>
            <button className="toast-x" title="Dismiss" onClick={() => setToasts((t) => t.filter((y) => y !== x))}><I.Close /></button>
          </div>
        );
      })}
    </div>
  );
}
