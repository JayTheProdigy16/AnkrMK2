/**
 * The real desktop in Agentic Mode: the windows of the node that owns this screen (server/desktop.ts,
 * through Cua Driver), their live pictures, and the shell around Ankr's own window (desktop/main.cjs,
 * window.ankrShell) that makes Agentic Mode cover the screen and gives it back.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DesktopWindow } from '../../server/types';
import { desktopNode, desktopRequest, useNodeValue } from './nodes';

/** The Electron shell's bridge (desktop/preload.cjs); absent in a browser tab. */
export interface AnkrShell {
  native: true;
  /** The shell asks for a mode (Super+A from anywhere, `ankr --agentic`). 'toggle' flips it. */
  onMode(cb: (mode: 'agentic' | 'desktop' | 'toggle') => void): () => void;
  /** The UI is now in this mode: cover the screen, or give it back as it was. `windowed`: out of
   *  fullscreen even if the window was fullscreen before (the agent took the user to the desktop). */
  setMode(mode: 'agentic' | 'desktop', opts?: { windowed?: boolean }): void;
  /** Push to talk held (down) and let go (up), from any window: the Copilot key. Older shells lack it. */
  onTalk?(cb: (state: 'down' | 'up') => void): () => void;
  /** Bring the window forward (a notification was clicked). Older shells lack these three. */
  focus?(): void;
  /** Ask for attention without taking focus (the taskbar entry flashes). */
  attention?(): void;
  /** Unread notices on the app's launcher icon (0 clears it). */
  setBadge?(n: number): void;
}
declare global { interface Window { ankrShell?: AnkrShell } }
export const shell = (): AnkrShell | undefined => window.ankrShell;

/** True when a node offers this screen's desktop. */
export function useHasDesktop() {
  return useNodeValue(() => !!desktopNode());
}

/** The desktop's windows, refreshed while `active` and the page is visible. */
export function useDesktopWindows(active: boolean, everyMs = 1500) {
  const has = useHasDesktop();
  const [state, setState] = useState<{ windows: DesktopWindow[]; error?: string }>({ windows: [] });
  useEffect(() => {
    if (!active || !has) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (document.visibilityState === 'visible') {
        const r = await desktopRequest('windows');
        if (!live) return;
        setState((s) => (r.windows ? { windows: r.windows, error: r.ok ? undefined : r.error } : { ...s, error: r.error }));
      }
      if (live) timer = setTimeout(tick, everyMs);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [active, has, everyMs]);
  return { ...state, has };
}

/** A window's live picture, refreshed every `everyMs` while shown. */
export function useWindowShot(w: DesktopWindow | undefined, max: number, everyMs = 1000) {
  const [url, setUrl] = useState<string>();
  const key = w?.key;
  useEffect(() => {
    if (!w) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (document.visibilityState === 'visible') {
        const r = await desktopRequest('shot', { pid: w.pid, window: w.id, max });
        if (!live) return;
        if (r.image) setUrl(r.image);
      }
      if (live) timer = setTimeout(tick, everyMs);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, max, everyMs]);
  return url;
}

// The backdrop: the screen as it was when Agentic Mode came, stepped back (blurred and dimmed).
let backdrop: string | undefined;
const backdropListeners = new Set<() => void>();
export const useBackdrop = () => useSyncExternalStore((l) => { backdropListeners.add(l); return () => backdropListeners.delete(l); }, () => backdrop);

/** The mode asked for last: picturing the screen takes a moment, and the user may have left again. */
let wanted: 'agentic' | 'desktop' = 'desktop';

/** Waiting for the mode to settle (the shell covered the screen, or gave it back). */
let settleWaiters: (() => void)[] = [];
const settled = () => { const w = settleWaiters; settleWaiters = []; w.forEach((f) => f()); };
export const untilModeSettles = (timeoutMs = 8000) => new Promise<void>((resolve) => { settleWaiters.push(resolve); setTimeout(resolve, timeoutMs); });

/** The desktop node learns which mode this window is in: the agent's windows go on the stage only
 *  in Agentic Mode. Sent on every change and when the node (re)connects. */
let reported: 'agentic' | 'desktop' = 'desktop';
export function reportMode(mode: 'agentic' | 'desktop' = reported) {
  reported = mode;
  if (desktopNode()) void desktopRequest('mode', { mode });
}

/** Agentic Mode is coming: picture the screen first (once), then let the shell cover it. */
export async function enterAgentic() {
  wanted = 'agentic';
  reportMode('agentic');
  if (desktopNode()) {
    const r = await desktopRequest('screen', { max: 1280 }, 4000);
    if (r.image) { backdrop = r.image; backdropListeners.forEach((l) => l()); }
  }
  if (wanted === 'agentic') shell()?.setMode('agentic');
  settled();
}

/** Agentic Mode is going: windows put on the stage get their own frames back, and the shell gives
 *  the screen back (out of fullscreen altogether when the agent asked: `windowed`). */
export async function leaveAgentic(opts: { windowed?: boolean } = {}) {
  wanted = 'desktop';
  reportMode('desktop');
  shell()?.setMode('desktop', opts);
  if (desktopNode()) await desktopRequest('restore');
  settled();
}

/** Put a window on the stage: `el` is the stage's frame in this window. The node maps it onto the
 *  screen through Ankr's own window (so the UI's zoom and the window's place need no guessing).
 *  `activate`: bring it up there too. */
export function stageWindow(w: DesktopWindow, el: HTMLElement, activate = false) {
  const r = el.getBoundingClientRect();
  return desktopRequest('stage', { pid: w.pid, window: w.id, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, view: { w: window.innerWidth, h: window.innerHeight }, activate });
}

// The agent's computer use, where the user watches (server/desktop.ts Viewers): a window it works
// in comes to the stage; it may take the user out to the desktop and back (App.tsx handles modes).
export interface StageAsk { n: number; id: string; win: DesktopWindow; at: number; taken?: boolean }
let asked: StageAsk | undefined;
const askListeners = new Set<() => void>();
/** The latest window the agent asked to put on the stage. */
export const useStageAsk = () => useSyncExternalStore((l) => { askListeners.add(l); return () => askListeners.delete(l); }, () => asked);
export function askStage(id: string, win: DesktopWindow) {
  asked = { n: (asked?.n ?? 0) + 1, id, win, at: Date.now() };
  askListeners.forEach((l) => l());
}
/** Take an ask once (the stage may mount after it came: the agent brought the user back into
 *  Agentic Mode with it); one older than a few seconds is stale (the node stopped waiting). */
export function takeStageAsk(a: StageAsk | undefined): a is StageAsk {
  if (!a || a.taken || Date.now() - a.at > 8000) return false;
  a.taken = true;
  return true;
}
/** Answer the node: the window is on the stage (ok), or it could not be, or the user declined it. */
export function answerPresent(ref: string, ok: boolean, error?: string) {
  if (desktopNode()) void desktopRequest('presented', { ref, ok, ...(error ? { error } : {}) });
}

/** When the user last typed in this window: a window the agent opens is not brought up over a
 *  sentence being written (its keys would go there). */
let typedAt = 0;
if (typeof window !== 'undefined') window.addEventListener('keydown', () => { typedAt = Date.now(); }, true);
export const typedRecently = (ms = 3000) => Date.now() - typedAt < ms;

export { appName, windowLabels } from './agentic';
