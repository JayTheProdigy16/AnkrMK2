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
  /** The UI is now in this mode: cover the screen, or give it back as it was. */
  setMode(mode: 'agentic' | 'desktop'): void;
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

/** Agentic Mode is coming: picture the screen first (once), then let the shell cover it. */
export async function enterAgentic() {
  wanted = 'agentic';
  if (desktopNode()) {
    const r = await desktopRequest('screen', { max: 1280 }, 4000);
    if (r.image) { backdrop = r.image; backdropListeners.forEach((l) => l()); }
  }
  if (wanted === 'agentic') shell()?.setMode('agentic');
}

/** Agentic Mode is going: windows put on the stage get their own frames back, and the shell gives the screen back. */
export async function leaveAgentic() {
  wanted = 'desktop';
  shell()?.setMode('desktop');
  if (desktopNode()) await desktopRequest('restore');
}

/** Put a window on the stage: `el` is the stage's frame on this screen. */
export function stageWindow(w: DesktopWindow, el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return desktopRequest('stage', { pid: w.pid, window: w.id, rect: { x: window.screenX + r.left, y: window.screenY + r.top, w: r.width, h: r.height } });
}

export { appName, windowLabels } from './agentic';
