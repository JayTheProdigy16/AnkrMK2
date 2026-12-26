import { useEffect, useReducer, useRef, useState } from 'react';
import { reducer, DispatchCtx, bindState, holdKeyboard, type State, type Action } from './lib/store';
import { computeRects, displayLayout } from './lib/layout';
import { newChat, openResources } from './components/PaneArea';
import { closePane, deleteChat, scheduledBegan } from './lib/agent';
import { seed } from './lib/seed';
import { Sidebar, chatOrder } from './components/Sidebar';
import { TopBar, StatusBar } from './components/Chrome';
import { PaneArea } from './components/PaneArea';
import { initNodes, onScheduled, onTaskList, onNodeReady, fetchTaskLists, onSpeak, onPresent, desktopNode, useNotices, markRead } from './lib/nodes';
import { Toasts, flatten, openNotice, unreadCount } from './components/Inbox';
import { speaker } from './lib/voice';
import { wsFolder } from './lib/store';
import { CommandPalette } from './components/CommandPalette';
import { resumeRuns } from './lib/agent';
import { loadState, saveState, flushState } from './lib/persist';
import { AgenticWorkspace } from './components/Agentic';
import { answerPresent, askStage, enterAgentic, leaveAgentic, reportMode, shell, untilModeSettles } from './lib/desktop';

export default function App() {
  const [width, setWidth] = useState(() => Number(localStorage.getItem('ankr.sidebarWidth')) || 232);
  const resize = (px: number) => {
    const value = Math.max(184, Math.min(400, px));
    setWidth(value);
    localStorage.setItem('ankr.sidebarWidth', String(value));
  };
  const [state, dispatch] = useReducer(reducer, undefined, seed);
  const stateRef = useRef(state);
  stateRef.current = state;
  bindState(() => stateRef.current);
  // 'saved': restored (or nothing to restore), so saving is safe. 'fresh': storage didn't answer in
  // time; run on a blank session but never save it over whatever is stored.
  const [loaded, setLoaded] = useState<false | 'saved' | 'fresh'>(false);

  // Restore the last session, then resume following the runs it was showing.
  useEffect(() => {
    initNodes();
    let settled = false;
    const giveUp = setTimeout(() => { if (!settled) { settled = true; setLoaded('fresh'); } }, 3000);
    loadState().then((saved) => {
      if (settled) return;
      settled = true;
      clearTimeout(giveUp);
      if (saved) { dispatch({ type: 'hydrate', state: saved }); resumeRuns(dispatch, saved); }
      setLoaded('saved');
    });
    return () => { settled = true; clearTimeout(giveUp); };
  }, []);

  useEffect(() => { if (loaded === 'saved') saveState(state); }, [state, loaded]);
  // An agent's speak tool: this window says it (or plays the audio).
  useEffect(() => onSpeak((m) => {
    if (m.audio) void speaker.play(m.audio.format, m.audio.data).catch((e) => console.warn('ankr: could not play audio', e));
    else if (m.text) speaker.say(m.text, m.voice);
  }), []);

  // The desktop shell (desktop/main.cjs): Super+A from anywhere asks for a mode; whichever mode the
  // UI is in, the shell covers the screen for Agentic Mode and gives it back as it was for Desktop.
  useEffect(() => shell()?.onMode((m) => dispatch({ type: 'mode', mode: m === 'toggle' ? undefined : m })), []);
  const shownMode = useRef<'agentic' | 'desktop'>(undefined);
  /** The agent took the user out to the desktop: out of fullscreen altogether. */
  const windowed = useRef(false);
  useEffect(() => {
    if (!loaded) return;
    const mode = state.mode ?? 'desktop';
    if (shownMode.current === mode) return;
    const first = shownMode.current === undefined;
    shownMode.current = mode;
    if (mode === 'agentic') void enterAgentic();
    else if (first) { shell()?.setMode('desktop'); reportMode('desktop'); }
    else void leaveAgentic({ windowed: windowed.current });
    windowed.current = false;
  }, [state.mode, loaded]);
  // The desktop node learns the mode again when it (re)connects.
  useEffect(() => onNodeReady((node) => { if (node === desktopNode()) reportMode(); }), []);
  // The agent decides where the user watches its computer use: a window on the stage (Agentic
  // Mode, coming back into it if the agent took the user out), or out on the real desktop.
  useEffect(() => onPresent(async (m) => {
    const agentic = stateRef.current.mode === 'agentic';
    if (m.where === 'desktop') {
      if (agentic) { windowed.current = true; dispatch({ type: 'mode', mode: 'desktop' }); await untilModeSettles(); }
      answerPresent(m.id, true);
      return;
    }
    if (!agentic) dispatch({ type: 'mode', mode: 'agentic' });
    if (m.window) askStage(m.id, m.window); // the stage answers once it is placed
    else { if (!agentic) await untilModeSettles(); answerPresent(m.id, true); }
  }), []);

  // Task lists: every change on the node reaches the chat it belongs to, whichever run made it (a
  // background subagent often finishes after the run that started it); after (re)connecting, catch up.
  useEffect(() => {
    const offList = onTaskList((threadId, tasks) => { if (stateRef.current.panes[threadId]) dispatch({ type: 'tasks', parent: threadId, tasks }); });
    const offReady = onNodeReady((node) => {
      const s = stateRef.current;
      const chats = Object.values(s.panes).filter((p) => p.kind === 'chat' && !p.parentId && (p.node ?? 'local') === node && p.messages.length)
        .map((p) => ({ threadId: p.id, workspace: wsFolder(s.workspaces.find((w) => w.id === p.ws) ?? s.workspaces[0]) }));
      if (!chats.length) return;
      fetchTaskLists(node, chats).then((lists) => {
        for (const [threadId, tasks] of Object.entries(lists)) if (stateRef.current.panes[threadId]) dispatch({ type: 'tasks', parent: threadId, tasks });
      }).catch(() => {});
    });
    return () => { offList(); offReady(); };
  }, []);

  // Scheduled runs: show a starting run in its job's chat if that is open. Their results reach the
  // user as inbox notices (Toasts: a toast, or a system notification while this window is behind).
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission().catch(() => {});
    return onScheduled((node, kind, job, run) => {
      if (kind === 'began') { scheduledBegan(dispatch, node, job, run); return; }
      const s = stateRef.current;
      const ws = s.workspaces.find((w) => w.id === s.activeWs);
      if (ws?.focus === job.threadId && document.visibilityState === 'visible') dispatch({ type: 'schedSeen', job: job.id, at: run.at });
    });
  }, []);

  // Ankr spoke first: its messages go into their chats (a new one shows in the sidebar, unplaced), once
  // each. Unread ones, and recent ones, so a window that was closed catches up.
  const inbox = useNotices();
  useEffect(() => {
    if (!loaded) return;
    const seen = new Set(stateRef.current.outreachSeen ?? []);
    for (const { node, n } of flatten(inbox).reverse())
      if (n.kind === 'message' && !seen.has(n.id) && (!n.read || Date.now() - n.at < 3 * 86_400_000)) dispatch({ type: 'outreach', node, notice: n });
  }, [inbox, loaded]);
  // Looking at a chat reads what the inbox holds about it.
  const ws = state.workspaces.find((w) => w.id === state.activeWs);
  const viewing = state.mode === 'agentic' ? ws?.agent : ws?.focus;
  useEffect(() => {
    if (!viewing) return;
    const read = () => {
      if (document.visibilityState !== 'visible') return;
      for (const [node, ns] of Object.entries(inbox)) if (ns.some((n) => !n.read && n.threadId === viewing)) markRead(node, { threadId: viewing });
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [viewing, inbox]);
  // A push's link (#open=<chat>) opens that chat once its notices or panes are here.
  const [hashTick, setHash] = useState(0);
  useEffect(() => {
    if (!loaded) return;
    const want = decodeURIComponent(location.hash.match(/^#open=(.+)$/)?.[1] ?? '');
    if (!want) return;
    const s = stateRef.current;
    const hit = flatten(inbox).find((x) => x.n.threadId === want);
    if (!hit && !s.panes[want] && !s.archive.some((x) => x.pane.id === want)) return; // not yet: wait for the inbox
    history.replaceState(null, '', location.pathname + location.search);
    if (hit) openNotice(dispatch, hit.node, hit.n);
    else if (s.panes[want]) dispatch({ type: 'show', id: want });
    else dispatch({ type: 'reopen', id: want });
  }, [inbox, loaded, hashTick]);
  useEffect(() => {
    const again = () => setHash((h) => h + 1);
    window.addEventListener('hashchange', again);
    return () => window.removeEventListener('hashchange', again);
  }, []);

  // A question waiting on the user, or unread notices, show in the tab title (and on the app's launcher icon).
  const asking = Object.values(state.panes).filter((p) => p.status === 'asking').length;
  const unread = unreadCount(inbox);
  useEffect(() => {
    document.title = asking ? `(${asking}) Ankr · needs your answer` : unread ? `(${unread}) Ankr` : 'Ankr';
    shell()?.setBadge?.(unread);
  }, [asking, unread]);
  useEffect(() => {
    const away = () => flushState();
    window.addEventListener('pagehide', away);
    const hidden = () => document.visibilityState === 'hidden' && flushState();
    // A newer UI build on the node: save everything, then load it (once per build).
    const update = (e: Event) => {
      const build = String((e as CustomEvent).detail ?? '');
      // Once per build: if reloading didn't bring it (a cached page), don't try again in a loop.
      try { if (sessionStorage.getItem('ankr.reloadedFor') === build) return; sessionStorage.setItem('ankr.reloadedFor', build); } catch { return; }
      flushState();
      setTimeout(() => location.reload(), 150);
    };
    window.addEventListener('ankr:ui-update', update);
    document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('pagehide', away); document.removeEventListener('visibilitychange', hidden); window.removeEventListener('ankr:ui-update', update); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stateRef.current.palette && !((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) return;
      // Super+A (or Alt+A, where the desktop keeps Super for itself) switches Desktop and Agentic Mode.
      if (e.code === 'KeyA' && !e.ctrlKey && !e.shiftKey && (e.metaKey !== e.altKey)) {
        e.preventDefault();
        dispatch({ type: 'mode' });
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        dispatch({ type: 'palette' });
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && shortcut(stateRef.current, dispatch, e)) {
        e.preventDefault();
      } else if (DESKTOP && (e.ctrlKey || e.metaKey) && !e.altKey && desktopShortcut(stateRef.current, dispatch, e)) {
        e.preventDefault();
      } else if (swapChat(stateRef.current, dispatch, e)) {
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!loaded) return null;
  if (state.mode === 'agentic') return (
    <DispatchCtx.Provider value={dispatch}>
      <AgenticWorkspace state={state} />
      {state.palette && <CommandPalette state={state} />}
      <Toasts />
    </DispatchCtx.Provider>
  );
  return (
    <DispatchCtx.Provider value={dispatch}>
      <div style={{ '--sidebar-width': width + 'px' } as React.CSSProperties} className={`app${state.sidebar ? '' : ' no-side'}`}>
        {state.sidebar && <Sidebar state={state} resize={resize} />}
        <TopBar state={state} />
        <main className="main">
          <PaneArea state={state} />
        </main>
        <StatusBar state={state} />
        {state.palette && <CommandPalette state={state} />}
        <Toasts />
      </div>
    </DispatchCtx.Provider>
  );
}

/** Where the arrow keys already mean something: typing, a composer, the sidebar's resize grip and other
 *  widgets that take arrows, media controls. Plain Left/Right swaps chats only outside these. */
const ARROW_OWNERS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .composer, video, audio, '
  + '[role="separator"], [role="slider"], [role="listbox"], [role="menu"], [role="menubar"], [role="tablist"], [role="radiogroup"], [role="tree"], [role="grid"]';

/** Plain Left/Right: the previous/next chat in the sidebar's list, wrapping around (Desktop Mode).
 *  The keyboard stays put, so holding or repeating the key keeps swapping. Returns true when it handled the key. */
function swapChat(s: State, d: React.Dispatch<Action>, e: KeyboardEvent): boolean {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return false;
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return false;
  if (s.mode === 'agentic') return false;
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest(ARROW_OWNERS)) return false;
  const ids = chatOrder(s);
  if (!ids.length) return false;
  const focus = s.workspaces.find((w) => w.id === s.activeWs)?.focus;
  const i = focus ? ids.indexOf(focus) : -1;
  const next = i < 0
    ? ids[e.key === 'ArrowRight' ? 0 : ids.length - 1]
    : ids[(i + (e.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length];
  if (next !== focus) { holdKeyboard(); d({ type: 'focus', id: next }); }
  return true;
}

/** In the desktop app the browser's own Ctrl shortcuts are free, so tab-style ones work too. */
const DESKTOP = /\bElectron\//.test(navigator.userAgent);

/** Ctrl shortcuts in the desktop app: Ctrl+T new chat, Ctrl+W close, Ctrl+Shift+W delete for good, Ctrl+Shift+T reopen the last
 *  closed chat, Ctrl+Tab / Ctrl+Shift+Tab next/previous pane, Ctrl+1–9 workspaces, Ctrl+B sidebar,
 *  Ctrl+M maximize. Returns true when it handled the key. */
function desktopShortcut(s: State, d: React.Dispatch<Action>, e: KeyboardEvent): boolean {
  const ws = s.workspaces.find((w) => w.id === s.activeWs)!;
  const focus = ws.focus ?? undefined;
  if (e.code === 'Tab') {
    const ids = ws.layout ? Object.keys(computeRects(ws.layout).panes) : [];
    if (ids.length < 2) return true;
    const i = focus ? ids.indexOf(focus) : -1;
    d({ type: 'focus', id: ids[(i + (e.shiftKey ? -1 : 1) + ids.length) % ids.length] });
    return true;
  }
  if (/^Digit[1-9]$/.test(e.code) && !e.shiftKey) {
    const w = s.workspaces[Number(e.code.slice(5)) - 1];
    if (w) d({ type: 'switchWs', id: w.id });
    return true;
  }
  if (e.shiftKey) {
    if (e.code === 'KeyT' && s.archive.length) { d({ type: 'reopen', id: s.archive[0].pane.id }); return true; }
    if (e.code === 'KeyW') { if (focus) deleteChat(d, s.panes[focus]); return true; }
    return false;
  }
  switch (e.code) {
    case 'KeyT': case 'KeyN': newChat(d, ws.id, focus); return true;
    case 'KeyW': if (focus) closePane(d, s.panes[focus]); return true;
    case 'KeyB': d({ type: 'sidebar' }); return true;
    case 'KeyM': d({ type: 'toggleMax' }); return true;
  }
  return false;
}

/** Alt shortcuts (the README's list). Returns true when it handled the key. */
function shortcut(s: State, d: React.Dispatch<Action>, e: KeyboardEvent): boolean {
  const ws = s.workspaces.find((w) => w.id === s.activeWs)!;
  const focus = ws.focus ?? undefined;
  const k = e.key;
  if (k.startsWith('Arrow')) {
    if (!ws.layout || !focus || ws.max) return false;
    const rects = displayLayout(ws.layout, ws.focus, ws.tabs, ws.recent).panes;
    const from = rects[focus];
    if (!from) return false;
    const cx = from.x + from.w / 2, cy = from.y + from.h / 2;
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k];
    if (!dir) return false;
    let best: string | undefined, bestD = Infinity;
    for (const [id, r] of Object.entries(rects)) {
      if (id === focus) continue;
      const dx = r.x + r.w / 2 - cx, dy = r.y + r.h / 2 - cy;
      const along = dx * dir[0] + dy * dir[1];
      if (along <= 0.001) continue;
      const dist = along + 2 * Math.abs(dir[0] ? dy : dx); // prefer panes straight ahead
      if (dist < bestD) { bestD = dist; best = id; }
    }
    if (best) d({ type: 'focus', id: best });
    return true;
  }
  if (/^[1-9]$/.test(k) || /^Digit[1-9]$/.test(e.code)) {
    const w = s.workspaces[Number(e.code.slice(5) || k) - 1];
    if (w) d({ type: 'switchWs', id: w.id });
    return true;
  }
  switch (e.code) {
    case 'Backslash': newChat(d, ws.id, focus, 'row'); return true;
    case 'Minus': newChat(d, ws.id, focus, 'col'); return true;
    case 'KeyW': if (focus) closePane(d, s.panes[focus]); return true;
    case 'KeyM': d({ type: 'toggleMax' }); return true;
    case 'KeyT': d({ type: 'toggleTabs' }); return true;
    case 'KeyR': openResources(d, s); return true;
    case 'KeyB': d({ type: 'sidebar' }); return true;
    case 'KeyN': newChat(d, ws.id, focus); return true;
  }
  return false;
}
