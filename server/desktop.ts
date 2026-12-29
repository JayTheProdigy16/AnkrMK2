/**
 * The desktop this node owns: its real windows, for Agentic Mode's stage and shelf, through Cua
 * Driver (`cua-driver mcp` over stdio). Offered only when node.json has a `desktop` block (or
 * ANKR_CUA_DRIVER is set), the way ssh_command is offered only when hosts are configured.
 *
 * How the driver is started follows autobot's app/cua.js (MIT License, Copyright (c) 2026 Saad
 * Kamal and Opensky contributors): `mcp --direct --legacy-mcp`. On KDE Plasma Wayland the native
 * Wayland backend (CUA_DRIVER_RS_ENABLE_WAYLAND=1) is needed to see Wayland windows, and
 * `cua-driver kwin-capture on` for exact window pictures and activation.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from './wait.ts';
import { createHash } from 'node:crypto';
import type { DesktopConfig, DesktopViewConfig, DesktopWindow } from './types.ts';
import { putImage, treeSection } from './images.ts';
import { markPoints } from './png.ts';

export type { DesktopConfig, DesktopWindow };

interface CallResult { text: string; structured?: any; images: { mime: string; data: string }[]; error?: string }

/** A minimal MCP client over stdio (newline-delimited JSON-RPC). */
export class McpStdio {
  private proc?: ChildProcess;
  private buf = '';
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; timer: NodeJS.Timeout }>();
  private ready?: Promise<void>;
  /** Why the last start failed, and when it may be tried again. */
  lastError = '';
  private retryAt = 0;

  private exe: string;
  private args: string[];
  private env: NodeJS.ProcessEnv;
  constructor(exe: string, args: string[], env: NodeJS.ProcessEnv) { this.exe = exe; this.args = args; this.env = env; }

  private start(): Promise<void> {
    if (Date.now() < this.retryAt) return Promise.reject(new Error(this.lastError || 'driver unavailable'));
    const p = spawn(this.exe, this.args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
    this.proc = p;
    // A line left half-read by an earlier driver must not run into this one's first reply.
    this.buf = '';
    let stderr = '';
    p.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    p.stdout!.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        const w = m.id != null ? this.waiting.get(m.id) : undefined;
        if (w) { clearTimeout(w.timer); this.waiting.delete(m.id); w.resolve(m); }
      }
    });
    const fail = (why: string) => {
      if (this.proc !== p) return;
      this.proc = undefined;
      this.ready = undefined;
      this.lastError = why + (stderr.trim() ? `: ${stderr.trim().split('\n').at(-1)}` : '');
      this.retryAt = Date.now() + 10_000;
      for (const [id, w] of this.waiting) { clearTimeout(w.timer); w.resolve({ id, error: { message: this.lastError } }); }
      this.waiting.clear();
    };
    p.on('error', (e) => fail(`could not start ${this.exe} (${e.message})`));
    p.on('exit', (code) => fail(`cua-driver exited (${code})`));
    return this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ankr', version: '0.1' } }, 15_000).then((r) => {
      if (r.error) {
        // A driver that never answered is stopped (not left running beside the next one), and the
        // next start waits like after any other failure.
        if (this.proc === p) { fail(String(r.error.message)); p.kill(); }
        throw new Error(this.lastError || r.error.message);
      }
      p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      this.lastError = '';
    });
  }

  private rpc(method: string, params: unknown, timeoutMs: number): Promise<any> {
    const p = this.proc;
    if (!p?.stdin?.writable) return Promise.resolve({ error: { message: this.lastError || 'driver not running' } });
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ id, error: { message: `${method} timed out after ${timeoutMs} ms` } }); }, timeoutMs);
      this.waiting.set(id, { resolve, timer });
      p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async call(name: string, args: Record<string, unknown>, timeoutMs = 20_000): Promise<CallResult> {
    if (!this.proc) this.ready = undefined;
    this.ready ??= this.start();
    try { await this.ready; } catch (e) { this.ready = undefined; return { text: '', images: [], error: (e as Error).message }; }
    const r = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    if (r.error) return { text: '', images: [], error: String(r.error.message ?? r.error) };
    const content: any[] = r.result?.content ?? [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const images = content.filter((c) => c.type === 'image').map((c) => ({ mime: c.mimeType ?? 'image/png', data: c.data }));
    return { text, structured: r.result?.structuredContent, images, ...(r.result?.isError ? { error: text.split('\n')[0] || `${name} failed` } : {}) };
  }

  close() { this.proc?.kill(); this.proc = undefined; this.ready = undefined; }
}

type Rect = { x: number; y: number; w: number; h: number };
/** Ankr's own window: its app id, and its title (App.tsx: "Ankr", "(3) Ankr", "(1) Ankr · needs your answer"). */
const isAnkr = (w: { app: string; title: string }) => w.app.toLowerCase() === 'ankr' && /^(\(\d+\) )?Ankr( · .*)?$/.test(w.title.trim());
const frameOf = (r: Rect): Rect => ({ x: r.x, y: r.y, w: r.w, h: r.h });
const round = (r: Rect): Rect => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) });
/** A window's frame is where it was put (within a few pixels: decorations, rounding, size steps). */
const near = (w: Rect | undefined, r: Rect, px = 12) => !!w && Math.abs(w.x - r.x) <= px && Math.abs(w.y - r.y) <= px && Math.abs(w.w - r.w) <= px * 2 && Math.abs(w.h - r.h) <= px * 2;

// ───────── KWin: moving windows on Plasma ─────────
// Wayland gives no client a way to move another one's window (the driver's set_window_frame
// refuses: "no protocol that permits a client to set another top-level window's geometry"). KWin
// itself can, from a script: loaded, run and unloaded over D-Bus (gdbus, which the driver needs on
// KDE anyway).

/** Move windows with KWin scripts: on Plasma, unless ANKR_KWIN_SCRIPTS=0. */
const useKwin = () => process.env.ANKR_KWIN_SCRIPTS !== '0' && (/KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') || process.env.ANKR_KWIN_SCRIPTS === '1');
let kwinSeq = 0;
const gdbus = (path: string, method: string, ...args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('gdbus', ['call', '--session', '--dest', 'org.kde.KWin', '--object-path', path, '--method', method, ...args], { timeout: 5000 }, (e, out) => (e ? reject(e) : resolve(String(out)))));

/** Run a KWin script; resolves with an error, or undefined once KWin ran it. */
async function runKwin(js: string): Promise<string | undefined> {
  const name = `ankr_stage_${process.pid}_${++kwinSeq}`;
  const file = join(process.env.XDG_RUNTIME_DIR || tmpdir(), `${name}.js`); // where KWin (same user) can read it
  await writeFile(file, js);
  let loaded = false;
  try {
    const id = Number((await gdbus('/Scripting', 'org.kde.kwin.Scripting.loadScript', file, name)).match(/-?\d+/)?.[0] ?? -1);
    if (!(id >= 0)) return 'KWin did not load the script';
    loaded = true;
    await gdbus(`/Scripting/Script${id}`, 'org.kde.kwin.Script.run');
    return undefined;
  } catch (e) {
    return `KWin: ${(e as Error).message.split('\n')[0]}`;
  } finally {
    // KWin reads the file and runs it shortly after run() returns: unload after that.
    setTimeout(() => { if (loaded) gdbus('/Scripting', 'org.kde.kwin.Scripting.unloadScript', name).catch(() => {}); unlink(file).catch(() => {}); }, 1500).unref();
  }
}
/** The KWin script runner (replaced in tests). */
export let kwinScript = runKwin;
export const setKwinScript = (f: typeof runKwin) => { kwinScript = f; };

/**
 * A KWin script for one window, found by its process and title (and its frame when the app has
 * several windows of one title): `to` puts it there (out of maximized or fullscreen first);
 * `restore` gives it its old frame, maximized again when that frame was the maximized one.
 */
export function kwinPlace(win: { pid: number; title: string; at: Rect }, op: { to?: Rect; restore?: Rect; activate?: boolean }): string {
  return `const T = ${JSON.stringify({ ...win, ...op })};
const all = workspace.windowList().filter((w) => w.pid === T.pid && w.normalWindow);
const near = (w) => { const g = w.frameGeometry; return Math.abs(g.x - T.at.x) <= 12 && Math.abs(g.y - T.at.y) <= 12 && Math.abs(g.width - T.at.w) <= 24 && Math.abs(g.height - T.at.h) <= 24; };
const w = all.find((w) => w.caption === T.title && near(w)) || all.find((w) => w.caption === T.title) || all.find(near) || (all.length === 1 ? all[0] : null);
if (w) {
  const put = (r) => { if (w.fullScreen) w.fullScreen = false; w.setMaximize(false, false); w.frameGeometry = { x: r.x, y: r.y, width: r.w, height: r.h }; };
  if (T.to) put(T.to);
  if (T.restore) {
    const a = workspace.clientArea(KWin.MaximizeArea, w);
    const r = T.restore;
    if (Math.abs(a.x - r.x) <= 2 && Math.abs(a.y - r.y) <= 2 && Math.abs(a.width - r.w) <= 4 && Math.abs(a.height - r.h) <= 4) w.setMaximize(true, true);
    else put(r);
  }
  if (T.activate) workspace.activeWindow = w;
}
`;
}

/** Real windows for the stage: listed, pictured, brought forward, put on the stage and given back. */
export class Desktop {
  private mcp: McpStdio;
  private list: { at: number; windows: DesktopWindow[]; pending?: Promise<DesktopWindow[]> } = { at: 0, windows: [] };
  private shots = new Map<string, { at: number; url?: string; pending?: Promise<string | undefined> }>();
  /** Where windows put on the stage were before, to give them back as they were. */
  private staged = new Map<string, { pid: number; id: number; x: number; y: number; w: number; h: number }>();
  lastError = '';

  private cfg: DesktopConfig;
  /** How agents see windows (node.json desktop.view). */
  get view(): DesktopViewConfig { return this.cfg.view ?? {}; }
  constructor(cfg: DesktopConfig, driver: string) {
    this.cfg = cfg;
    const wayland = cfg.wayland ?? !!process.env.WAYLAND_DISPLAY;
    // Not Electron's CHROME_DESKTOP (ankrd started from the app inherits it): apps the driver opens
    // would inherit it in turn, and Chromium takes it as its app id, so its windows would claim to be Ankr's.
    const { CHROME_DESKTOP: _, ...env } = process.env;
    this.mcp = new McpStdio(driver, ['mcp', '--direct', '--legacy-mcp'], { ...env, ...(wayland ? { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } : {}) });
  }

  /** The desktop, if this node is configured to own one. */
  static fromConfig(cfg: DesktopConfig | undefined): Desktop | undefined {
    const driver = cfg?.driver ?? process.env.ANKR_CUA_DRIVER ?? (cfg ? 'cua-driver' : undefined);
    return driver ? new Desktop(cfg ?? {}, driver) : undefined;
  }

  private hidden(w: { app: string; title: string }) {
    const app = w.app.toLowerCase();
    return isAnkr(w) || (this.cfg.hideApps ?? []).some((h) => app.includes(h.toLowerCase()));
  }

  /**
   * Window ids that stay put. On KWin the driver numbers windows by their place in the compositor's
   * list, so when one closes (or a notification or Ankr's own window comes and goes) the others are
   * renumbered: an id kept from an earlier list would then reach a different window. Ankr gives
   * each window its own id instead (the driver's, the first time it is seen) and follows windows
   * from list to list (same app, same order, title and place), translating on every call.
   */
  private seen: { sid: number; pid: number; raw: number; title: string; x: number; y: number; w: number; h: number }[] = [];
  /** Popups and menus (not in the list) by their id as shown: the driver's id. */
  private popups = new Map<string, number>();
  /** Ids of windows that have closed: never given to another window. */
  private gone = new Set<string>();

  private used(pid: number, sid: number) {
    const k = `${pid}:${sid}`;
    return this.gone.has(k) || this.popups.has(k) || this.seen.some((s) => s.pid === pid && s.sid === sid);
  }

  private fresh(pid: number, raw: number) {
    let sid = raw;
    while (this.used(pid, sid)) sid++;
    return sid;
  }

  /** Follow the windows of a new list from the last one: returns each one's own id. */
  private track(list: { pid: number; raw: number; title: string; x: number; y: number; w: number; h: number }[]): number[] {
    const sids: number[] = new Array(list.length);
    const next: typeof this.seen = [];
    for (const pid of new Set(list.map((w) => w.pid))) {
      const now = list.map((w, i) => ({ w, i })).filter((e) => e.w.pid === pid).sort((a, b) => a.w.raw - b.w.raw);
      const old = this.seen.filter((s) => s.pid === pid).sort((a, b) => a.raw - b.raw);
      // Line the app's windows up in order (the driver's numbering keeps it): the same title is
      // the best match, a changed title (the page changed) still a match; a window with no match
      // opened or closed.
      const n = old.length, m = now.length, SKIP = 1.2;
      const cost = (o: (typeof old)[number], w: (typeof list)[number]) => (o.title === w.title ? 0 : 1) + (o.x === w.x && o.y === w.y && o.w === w.w && o.h === w.h ? 0 : 0.5);
      const dp = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i + j) * SKIP));
      for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) dp[i][j] = Math.min(dp[i - 1][j] + SKIP, dp[i][j - 1] + SKIP, dp[i - 1][j - 1] + cost(old[i - 1], now[j - 1].w));
      const match = new Map<number, (typeof old)[number]>();
      for (let i = n, j = m; i > 0 && j > 0;) {
        if (dp[i][j] === dp[i - 1][j - 1] + cost(old[i - 1], now[j - 1].w)) { match.set(j - 1, old[i - 1]); i--; j--; }
        else if (dp[i][j] === dp[i - 1][j] + SKIP) i--;
        else j--;
      }
      for (const o of old) if (![...match.values()].includes(o)) this.gone.add(`${pid}:${o.sid}`);
      now.forEach(({ w, i }, j) => {
        const sid = match.get(j)?.sid ?? this.fresh(pid, w.raw);
        sids[i] = sid;
        next.push({ ...w, sid });
      });
    }
    for (const o of this.seen) if (!list.some((w) => w.pid === o.pid)) this.gone.add(`${o.pid}:${o.sid}`);
    this.seen = next;
    if (this.gone.size > 2000) this.gone = new Set([...this.gone].slice(-1000));
    return sids;
  }

  /** The id to show for a popup the driver named (a menu or dialog it opened). */
  adopt(pid: number, raw: number): number {
    const s = this.seen.find((w) => w.pid === pid && w.raw === raw);
    if (s) return s.sid;
    for (const [k, r] of this.popups) if (r === raw && k.startsWith(`${pid}:`)) return Number(k.split(':')[1]);
    const sid = this.fresh(pid, raw);
    this.popups.set(`${pid}:${sid}`, raw);
    if (this.popups.size > 200) this.popups.delete(this.popups.keys().next().value!);
    return sid;
  }

  /** The driver's id now for a window id Ankr gave out; undefined when that window has closed. */
  private raw(pid: number, sid: number): number | undefined {
    const s = this.seen.find((w) => w.pid === pid && w.sid === sid);
    if (s) return s.raw;
    const p = this.popups.get(`${pid}:${sid}`);
    if (p != null) return p;
    return this.gone.has(`${pid}:${sid}`) ? undefined : sid;
  }

  /** Top-level windows, front first. Cached briefly: the stage and shelf ask often. */
  async windows(maxAgeMs = 700): Promise<DesktopWindow[]> {
    if (Date.now() - this.list.at < maxAgeMs) return this.list.windows;
    this.list.pending ??= this.mcp.call('list_windows', {}).then((r) => {
      this.lastError = r.error ?? '';
      const raw: any[] = r.error ? [] : r.structured?.windows ?? [];
      const geom = (w: any) => ({ x: Number(w.bounds?.x ?? w.x ?? 0), y: Number(w.bounds?.y ?? w.y ?? 0), w: Number(w.bounds?.width ?? w.width ?? 0), h: Number(w.bounds?.height ?? w.height ?? 0) });
      const sids = r.error ? [] : this.track(raw.map((w) => ({ pid: Number(w.pid), raw: Number(w.window_id), title: String(w.title ?? ''), ...geom(w) })));
      const windows = raw.map((w, i): DesktopWindow => ({
        key: `${w.pid}:${sids[i]}`, pid: Number(w.pid), id: sids[i], title: String(w.title ?? ''), app: String(w.app_name ?? ''),
        x: Number(w.bounds?.x ?? w.x ?? 0), y: Number(w.bounds?.y ?? w.y ?? 0), w: Number(w.bounds?.width ?? w.width ?? 0), h: Number(w.bounds?.height ?? w.height ?? 0),
        z: typeof w.z_index === 'number' ? w.z_index : null, onScreen: w.is_on_screen !== false,
      }));
      if (!r.error) this.own = windows.find(isAnkr);
      // A window that took Ankr's app id without being Ankr's (a browser started with Electron's
      // CHROME_DESKTOP): named by its title instead.
      for (const w of windows) if (w.app.toLowerCase() === 'ankr' && !isAnkr(w)) w.app = w.title.match(/ [-–—] (Chromium|Google Chrome|Brave|Microsoft Edge|Vivaldi|Opera)$/)?.[1].toLowerCase().replace(/ /g, '-') ?? 'app';
      windows.splice(0, windows.length, ...windows.filter((w) => !this.hidden(w)));
      windows.sort((a, b) => (b.z ?? -1) - (a.z ?? -1));
      this.list = { at: Date.now(), windows: r.error ? this.list.windows : windows };
      return this.list.windows;
    }).finally(() => { this.list.pending = undefined; });
    return this.list.pending;
  }

  /** A window's picture as a data URL, at most `max` pixels on its long side. */
  async shot(pid: number, id: number, max = 480, maxAgeMs = 900): Promise<string | undefined> {
    const key = `${pid}:${id}:${max}`;
    const c = this.shots.get(key);
    if (c?.url && Date.now() - c.at < maxAgeMs) return c.url;
    if (c?.pending) return c.pending;
    const pending = this.call('get_window_state', { pid, window_id: id, include_screenshot: true, include_accessibility_tree: false, max_image_dimension: Math.max(64, Math.min(1600, max)) }, 10_000)
      .then((r) => {
        const img = r.images[0];
        const url = img ? `data:${img.mime};base64,${img.data}` : c?.url;
        this.shots.set(key, { at: Date.now(), url });
        if (this.shots.size > 64) this.shots.delete(this.shots.keys().next().value!);
        return url;
      });
    this.shots.set(key, { ...c, at: c?.at ?? 0, pending });
    return pending;
  }

  /** The whole screen, for Agentic Mode's backdrop. */
  async screen(max = 1280): Promise<string | undefined> {
    const r = await this.mcp.call('get_desktop_state', { max_image_dimension: max }, 10_000);
    const img = r.images[0];
    return img ? `data:${img.mime};base64,${img.data}` : undefined;
  }

  async front(pid: number, id: number): Promise<string | undefined> {
    return (await this.call('bring_to_front', { pid, window_id: id })).error;
  }

  /** Ankr's own window, from the last list: the stage's frame is mapped onto the screen through it. */
  private own?: DesktopWindow;
  /** The window last put on the stage, where, and when that finished. */
  private onStage?: { key: string; rect: Rect; at: number; error?: string };

  /** The stage's frame on the screen: `rect` in the UI's viewport (CSS px, `view` its size) mapped
   *  through Ankr's own window, which also takes the UI's zoom into account; without `view`, `rect`
   *  is in desktop coordinates already. */
  private toScreen(rect: Rect, view?: { w: number; h: number }): Rect {
    const o = this.own;
    if (!view || !o || !(view.w > 0) || !(view.h > 0) || !(o.w > 0)) return rect;
    const sx = o.w / view.w, sy = o.h / view.h;
    return { x: o.x + rect.x * sx, y: o.y + rect.y * sy, w: rect.w * sx, h: rect.h * sy };
  }

  /**
   * Put a window on the stage: moved and sized onto the stage's frame, so it sits inside Ankr where
   * the user watches; `activate` brings it up there too (the user asked for it). Remembers where it
   * was. A window that could not be moved is left where it is and NOT raised: raised at its own size
   * it would cover Ankr (the stage then shows its picture instead).
   */
  async stage(pid: number, id: number, rect: Rect, opts: { view?: { w: number; h: number }; activate?: boolean } = {}): Promise<string | undefined> {
    const key = `${pid}:${id}`;
    const list = await this.windows(0);
    const w = list.find((x) => x.key === key);
    if (!w) return this.stageDone(key, rect, `window ${key} is not open any more`);
    const to = round(this.toScreen(rect, opts.view));
    if (!this.staged.has(key)) this.staged.set(key, { pid, id, x: w.x, y: w.y, w: w.w, h: w.h });
    let error: string | undefined;
    if (useKwin()) {
      error = await kwinScript(kwinPlace({ pid, title: w.title, at: frameOf(w) }, { to, activate: !!opts.activate }));
      // Wayland applies a new frame asynchronously: wait for the list to show it.
      if (!error && !(await waitFor(async () => near((await this.windows(0)).find((x) => x.key === key), to), { timeoutMs: 2000 })))
        error = 'the window did not move onto the stage (it may be fullscreen or refuse resizing)';
    } else {
      error = (await this.call('set_window_frame', { pid, window_id: id, x: to.x, y: to.y, width: to.w, height: to.h })).error;
      if (!error && opts.activate) error = await this.front(pid, id);
    }
    // Never moved (still where it was before the stage): nothing to give back for it.
    const s = this.staged.get(key);
    if (error && s && s.x === w.x && s.y === w.y && s.w === w.w && s.h === w.h) this.staged.delete(key);
    this.list.at = 0;
    return this.stageDone(key, to, error);
  }

  private stageDone(key: string, rect: Rect, error?: string) {
    this.onStage = { key, rect, at: Date.now(), error };
    return error;
  }

  /** True when this window is on the stage now, where it was put. */
  async isOnStage(key: string): Promise<boolean> {
    const s = this.onStage;
    if (!s || s.key !== key || s.error) return false;
    return near((await this.windows(150)).find((w) => w.key === key), s.rect);
  }

  /** Give every staged window its old frame back (leaving Agentic Mode). */
  async restore(): Promise<string[]> {
    const errors: string[] = [];
    const list = this.staged.size ? await this.windows(0) : [];
    for (const [key, s] of this.staged) {
      let error: string | undefined;
      const w = list.find((x) => x.key === key);
      if (useKwin()) error = w ? await kwinScript(kwinPlace({ pid: s.pid, title: w.title, at: frameOf(w) }, { restore: frameOf(s) })) : undefined;
      else error = (await this.call('set_window_frame', { pid: s.pid, window_id: s.id, x: s.x, y: s.y, width: s.w, height: s.h })).error;
      if (error && !/no (such )?window|not found|unknown window|not open any more/i.test(error)) errors.push(`${key}: ${error}`);
    }
    this.staged.clear();
    this.onStage = undefined;
    this.list.at = 0;
    return errors;
  }

  /** Call any driver tool on this desktop's session (window ids are Ankr's, translated here). */
  async call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CallResult> {
    if (args.window_id != null && args.pid != null && name !== 'list_windows') {
      const pid = Number(args.pid), sid = Number(args.window_id);
      await this.windows(150);
      const raw = this.raw(pid, sid);
      if (raw === undefined) return { text: '', images: [], error: `window ${pid}:${sid} is not open any more` };
      args = { ...args, window_id: raw };
    }
    return this.mcp.call(name, args, timeoutMs);
  }

  private healthCache?: { at: number; h: Health };
  /** What works on this desktop, from the driver's own health_report (cached for a minute). */
  async health(maxAgeMs = 60_000): Promise<Health> {
    if (this.healthCache && Date.now() - this.healthCache.at < maxAgeMs) return this.healthCache.h;
    const r = await this.mcp.call('health_report', {}, 20_000);
    const problems = [...r.text.matchAll(/❌\s*([\w-]+):\s*(.+)/g)].map((m) => ({ name: m[1], detail: m[2].trim() }));
    // On Wayland, input that cannot be bound to one window would go to whichever window has focus:
    // the driver refuses it, and so must we.
    let input = problems.find((p) => /wayland_backend|input|libei|uinput|remote_desktop|x11_input/i.test(p.name));
    // health_report judges Wayland input by generic protocols only. On KDE the driver's input goes
    // through Cua's KWin helper instead (its input gate binds input to one window): with the helper
    // loaded, input works, and each call still says if it was refused.
    let note = '';
    if (input && /KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') && (await kwinHelper()) >= 2) {
      // The driver finds the helper with gdbus: without it the helper looks missing and input is refused.
      if (await onPath('gdbus')) {
        input = undefined;
        note = '\n  ✅ kwin_target_helper: loaded (protocol 2); input goes through its gate to one window. KDE may ask once to allow remote input.';
      } else input = { name: 'kwin_target_helper', detail: 'gdbus is missing' };
    }
    const h: Health = { text: r.error ? `The desktop driver is not available: ${r.error}` : r.text.trim() + note, ok: !r.error, inputOk: !r.error && !input, inputWhy: r.error ?? (input && inputReason(input.detail)) };
    this.healthCache = { at: Date.now(), h };
    return h;
  }

  close() { this.mcp.close(); }
}

interface Health { text: string; ok: boolean; inputOk: boolean; inputWhy?: string }

/** Whether a command is on this process's PATH. */
export function onPath(cmd: string): Promise<boolean> {
  if (process.env.ANKR_FAKE_GDBUS) return Promise.resolve(process.env.ANKR_FAKE_GDBUS === '1');
  return new Promise((resolve) => execFile('sh', ['-c', 'command -v "$1"', 'sh', cmd], { timeout: 3000 }, (err) => resolve(!err)));
}

/** The protocol of Cua's KWin helper if it is loaded in the running KWin (org.cua.KWinTarget), else 0. */
export function kwinHelper(): Promise<number> {
  if (process.env.ANKR_FAKE_KWIN_HELPER) return Promise.resolve(Number(process.env.ANKR_FAKE_KWIN_HELPER));
  return new Promise((resolve) => {
    execFile('busctl', ['--user', 'call', 'org.cua.KWinTarget', '/org/cua/KWinTarget', 'org.cua.KWinTarget', 'GetVersion'], { timeout: 3000 }, (err, out) => {
      resolve(err ? 0 : Number(String(out).match(/^u\s+(\d+)/)?.[1] ?? 0));
    });
  });
}

/** Why input is off, in words that point at the real fix. On KDE Plasma (KWin) the driver binds
 *  input to one window only through Cua's KWin helper (kwin-target-helper); without it the only
 *  route is global input, which it refuses. That is the driver's gap, not a KDE setting. */
export function inputReason(detail: string, desktop = process.env.XDG_CURRENT_DESKTOP ?? '') {
  if (/KDE/i.test(desktop) && /gdbus is missing/.test(detail))
    return 'Cua Driver finds its KWin helper with the gdbus command (from glib), and gdbus is not installed, so it treats the helper as missing and refuses input. The user fixes it by running desktop/kwin-helper/install.sh in Ankr, which adds glib to their profile. It is not a KDE setting.';
  if (/KDE/i.test(desktop) && /target-activation adapter|kwin-target-helper|input gate/i.test(detail))
    return 'Cua Driver cannot send input to a single window on KDE Plasma: that needs its KWin helper (kwin-target-helper) loaded in KWin, and it is not. It is not a KDE or compositor setting. The user installs or rebuilds it with desktop/kwin-helper/install.sh in Ankr (needed again after a KWin upgrade). Without the helper, input would go to whichever window has focus, so the driver refuses it.';
  return detail;
}

/** Results are capped like other tool output: a window's tree can be enormous. */
const CAP = 12_000;
const capped = (s: string, cap = CAP) => (s.length > cap ? `${s.slice(0, cap)}\n… [truncated ${s.length - cap} chars; look with a query to narrow it]` : s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the user must do for input to work, said once, so the agent reports it instead of working around it. */
const INPUT_HELP = 'No input was sent. This is a limit of the desktop driver on this machine, not something to work around: do not start driver daemons, change its permissions or grants, or install helpers. Tell the user accurately what is blocked, using the reason above as it is (do not call it a setting unless it says so), and what you would have done.';

const parseWindow = (w: unknown) => {
  const m = String(w ?? '').match(/^(\d+):(\d+)$/);
  return m ? { pid: Number(m[1]), window_id: Number(m[2]) } : undefined;
};

/** Screenshot size for the model: big enough to read a window's text and aim at its controls; each
 *  picture kept on the wire costs every request time in proportion to its size (about 0.35 s at 960,
 *  1.1 s at 1440, measured on a vision model), so not bigger by default (desktop.view.px). */
const VIEW_PX = 960;
const viewPx = (d: Desktop) => Math.max(320, Math.min(3840, Math.round(Number(d.view.px) || VIEW_PX)));
/** The units x/y are given in (desktop.view.coords). */
const unitsOf = (d: Desktop) => (d.view.coords === 'norm1000' ? 'norm1000' : 'pixels');
/** How x/y are read, in a phrase for the screenshot's heading. */
const unitsSaid = (d: Desktop, w: number, h: number) => unitsOf(d) === 'norm1000'
  ? `x/y for act are 0–1000 across its width and down its height (not pixels: 500,500 is the centre of this ${w}x${h} picture)`
  : 'x/y for act are pixels in it';

/** Each window's latest screenshot, so x/y read off it reach exactly that point (the driver's capture_id). */
const captures = new Map<string, { id: string; w: number; h: number }>();
/** Windows with a current zoom picture (op zoom), whose x/y act can take with zoomed: true: its size, for units. */
const zooms = new Map<string, { w: number; h: number }>();
/** The smallest zoom region, screenshot px. */
const ZOOM_MIN = 240;
/** Pixel clicks in a row, per window, that changed nothing, and where they went (screenshot px).
 *  Scrolls, zooms and looks in between do not reset it: only an act that changed something does. */
const misses = new Map<string, { n: number; at: { x: number; y: number }[] }>();

/** The driver could not deliver this in the background; foreground delivery (activate, then input) can. */
const needsForeground = (r: { text: string; error?: string }) =>
  /delivery_mode:\s*"?foreground|Background delivery is not available|background_unavailable/i.test(`${r.error ?? ''}\n${r.text}`);

/** Kinds of input (per app) the driver took only in the foreground: those go there directly after
 *  the first refusal, instead of a refused background try on every step. */
const foregroundOnly = new Set<string>();

/** Send one input call: in the background where that works, else in the foreground. */
async function deliver(d: Desktop, app: string, name: string, args: Record<string, unknown>, timeout: number): Promise<{ r: Awaited<ReturnType<Desktop['call']>>; fg: boolean }> {
  const kind = `${app}\0${name}\0${args.element_token ? 'element' : args.x != null || args.from_x != null ? 'pixel' : 'focused'}`;
  if (!foregroundOnly.has(kind)) {
    const r = await d.call(name, args, timeout);
    if (!needsForeground(r)) return { r, fg: false };
    foregroundOnly.add(kind);
  }
  return { r: await d.call(name, { ...args, delivery_mode: 'foreground' }, timeout), fg: true };
}

/**
 * A window as the model sees it: its screenshot (a picture in the result) and its controls (an
 * accessibility tree with element tokens). `tree` false: the picture only, which is quicker.
 */
async function view(d: Desktop, target: { pid: number; window_id: number }, opts: { query?: string; tree?: boolean; mark?: { x: number; y: number }[] } = {}): Promise<string> {
  const tree = opts.tree !== false;
  const read = (extra: Record<string, unknown> = {}) => d.call('get_window_state', {
    ...target, include_screenshot: true, include_accessibility_tree: tree, max_image_dimension: viewPx(d),
    ...(tree ? { max_elements: 250 } : {}), ...(opts.query ? { query: opts.query } : {}), ...extra,
  }, 20_000);
  let r = await read();
  if (r.error) return `error: ${r.error}`;
  const empty = (t: string) => tree && !opts.query && (Number(t.match(/elements=(\d+)/)?.[1] ?? 99) <= 1 || /atspi_tree_empty/.test(t));
  // An app's accessibility tree can come up lazily (Chromium builds it on first use) or the walk
  // can run out of time on a heavy page: read again, with longer, until it comes (3 s at most).
  if (empty(r.text)) {
    const again = await waitFor(async () => { const x = await read({ timeout_ms: 3000 }); return !x.error && !empty(x.text) && x; }, { timeoutMs: 3000 });
    if (again) r = again;
  }
  // A search in a walk cut short (a heavy web page: the walk's 1 s ran out before it reached the
  // control, and what it did find may only be a near miss, "Address" for "Add"): search again with
  // time to walk the whole tree.
  const cut = (t: string) => /PARTIAL TREE|"truncated":\s*true|elements_complete":\s*false/i.test(t);
  if (tree && opts.query && cut(r.text)) {
    const deep = await read({ timeout_ms: 8000, max_elements: 5000 });
    if (!deep.error) r = deep;
  }
  const s = r.structured ?? {};
  const key = `${target.pid}:${target.window_id}`;
  let img = r.images[0];
  const shot = img ? createHash('sha1').update(img.data).digest('hex') : undefined;
  // Where the last pointer action landed, drawn on the picture, so a miss is plain to see.
  const marked = img && opts.mark?.length && /png/.test(img.mime) ? markPoints(img.data, opts.mark) : undefined;
  if (img && marked) img = { ...img, data: marked };
  const sw = Number(s.screenshot_width), sh = Number(s.screenshot_height);
  zooms.delete(key);
  if (img && s.capture_id) captures.set(key, { id: String(s.capture_id), w: sw, h: sh });
  const title = String(s.window_title ?? '');
  const head = `Window ${key} "${title}" (${s.app_name ?? 'app'})${img ? `: screenshot ${sw}x${sh} px follows; ${unitsSaid(d, sw, sh)}.${marked ? ' The red ring marks where your last pointer action landed.' : ''}` : ': no screenshot came back.'}`;
  const others = tree ? (await d.windows(250)).filter((w) => w.pid === target.pid && w.key !== key).map((w) => w.title) : [];
  const shaped = tree ? ownWindow(r.text, title, others) : { text: r.text, own: false };
  const text = shaped.text;
  // The tab list, when this tree surely holds this window's own (and all of it).
  const found = [...text.matchAll(/\] page tab "([^"]*)"/g)].map((m) => m[1]);
  const tabs = tree && !opts.query && shaped.own && found.length ? found : undefined;
  noteSubmitOnly(r.text);
  const prev = looks.get(key);
  if (prev?.shot && shot && prev.shot !== shot) circles.delete(key);
  looks.set(key, { title, tabs: opts.query ? prev?.tabs : tabs, shot });
  const degraded = empty(text) || /"degraded":\s*true/.test(r.text) || s.degraded;
  const controls = !tree ? '' : treeSection(`\n\nControls (use element_token "<snapshot>:<row>"; prefer it over x/y):\n${capped(text, 9_000)}${degraded ? '\n(No controls came back for this window this time: use keyboard shortcuts first; for a small target, zoom on it before clicking.)' : ''}`);
  return `${head}${img ? `\n${putImage(img.mime, img.data)}` : ''}${controls}`;
}

/**
 * Text fields whose only accessibility action is "activate" (Chromium's address bar): the driver
 * clicks an element by its action, and activating such a field is pressing Enter in it, which opens
 * whatever it holds or suggests. Keyed by element token, with the field's name.
 */
const submitOnly = new Map<string, string>();
function noteSubmitOnly(text: string) {
  const snap = text.match(/snapshot_id=(s[0-9a-f]+)/)?.[1];
  if (!snap) return;
  for (const m of text.matchAll(/\[(\d+)\] (?:entry|text|password text|combo box|search box|text field)\b "([^"]*)"[^\n]*\[actions=\[([^\]]*)\]/g)) {
    const acts = m[3].split(',').map((x) => x.trim());
    if (acts.includes('activate') && !acts.some((x) => /focus|click|press|doDefault/i.test(x))) submitOnly.set(`${snap}:${m[1]}`, m[2]);
  }
  while (submitOnly.size > 400) submitOnly.delete(submitOnly.keys().next().value!);
}

/** The calls on each window since it last looked different: the same one a third time is a circle. */
const circles = new Map<string, string[]>();

/** What each window looked like at its last view: its title, tabs (browsers) and picture. */
const looks = new Map<string, { title: string; tabs?: string[]; shot?: string }>();

/**
 * The tree of this window only, shaped to be read. When the driver cannot tell an app's windows
 * apart (two browser windows, both maximised) it walks the whole app: every window's controls, one
 * after another, so the other window's tabs and buttons would be offered as this one's. Keep the
 * frame named like this window (or, when its name lags behind the title, the one frame no other
 * window of the app is named like); rows keep their numbers, so tokens still work. A web page's
 * own rows are shortened, so the browser's controls after it (its tabs) still fit, and the memory
 * noise in tab names goes. `own` is false when the tree may hold other windows' controls.
 */
export function ownWindow(tree: string, title: string, others: string[] = []): { text: string; own: boolean } {
  let lines = tree.replace(/ - Memory usage - [\d.]+ [KMG]B/g, '').replace(/^window_id=\d+ pid=\d+ /m, '').split('\n');
  const isRow = (l: string) => /^\s*- /.test(l) || /^\s{2,}\S/.test(l);
  const top = (l: string) => /^- \[\d+\] /.test(l);
  const tops = lines.flatMap((l, i) => (top(l) ? [i] : []));
  let own = tops.length < 2;
  if (!own) {
    const name = (i: number) => lines[i].match(/^- \[\d+\] [^"]*"(.*?)"/)?.[1] ?? '';
    const t = title.trim();
    const named = tops.filter((i) => /[^\s\ufffc]/.test(name(i)));
    const left = named.filter((i) => !others.includes(name(i)));
    const pick = tops.find((i) => name(i) === t) ?? tops.find((i) => !!t && !!name(i) && (name(i).startsWith(t) || t.startsWith(name(i))))
      ?? (left.length === 1 ? left[0] : undefined);
    if (pick !== undefined) {
      let end = pick + 1;
      while (end < lines.length && isRow(lines[end]) && !top(lines[end])) end++;
      const first = lines.findIndex(isRow);
      let last = lines.length - 1;
      while (last > 0 && !isRow(lines[last])) last--;
      lines = [...lines.slice(0, first), ...lines.slice(pick, end), `(Only this window's controls are listed: ${tops.length - 1} other window${tops.length > 2 ? 's' : ''} of this app left out.)`, ...lines.slice(last + 1)];
      own = true;
    }
  }
  // A page's rows past about 5,000 characters: left out, so what follows (a browser's tabs) is shown.
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const doc = lines[i].match(/^(\s*)- \[\d+\] document web /);
    if (!doc) continue;
    let j = i + 1, size = 0, kept = 0;
    while (j < lines.length && isRow(lines[j]) && (lines[j].match(/^\s*/)![0].length > doc[1].length)) {
      if (size < 5000) { out.push(lines[j]); size += lines[j].length; kept++; }
      j++;
    }
    const cut = j - i - 1 - kept;
    if (cut > 0) out.push(`${doc[1]}  (… ${cut} more rows of this page left out: look with query to find one)`);
    i = j - 1;
  }
  return { text: out.join('\n'), own };
}

/** A line on what an act changed in the window, from its last view and this one. */
function changed(before: { title: string; tabs?: string[]; shot?: string } | undefined, key: string): string {
  const now = looks.get(key);
  if (!before || !now) return '';
  const out: string[] = [];
  if (before.title !== now.title) out.push(`title "${before.title}" → "${now.title}"`);
  if (before.tabs && now.tabs && before.tabs.join('\0') !== now.tabs.join('\0')) {
    const lost = before.tabs.filter((t) => !now.tabs!.includes(t)), added = now.tabs.filter((t) => !before.tabs!.includes(t));
    out.push(`tabs ${before.tabs.length} → ${now.tabs.length}${lost.length ? ` (closed: ${lost.map((t) => `"${t}"`).join(', ')})` : ''}${added.length ? ` (new: ${added.map((t) => `"${t}"`).join(', ')})` : ''}`);
  }
  if (out.length) return `Changed: ${out.join('; ')}.`;
  return before.shot && before.shot === now.shot ? 'Nothing changed: the window looks exactly as before this action.' : '';
}

/** The driver call for one act, or an error message. */
function actCall(a: Record<string, any>, target: { pid: number; window_id: number }, key: string): [string, Record<string, unknown>] | string {
  const cap = captures.get(key);
  // x/y in the zoomed picture (op zoom): the driver maps them back onto the window.
  const zoomed = !!a.zoomed && !a.element_token;
  if (zoomed && !zooms.has(key)) return 'error: zoomed is for x/y in a zoom picture, and there is none current for this window (each look or act replaces it). Nothing was sent. Zoom first (op zoom), then act with zoomed: true.';
  if (zoomed && !['click', 'type'].includes(String(a.action))) return 'error: zoomed works for click and type only. Nothing was sent; use x/y in the screenshot for this.';
  const point = a.x != null && a.y != null ? { x: Number(a.x), y: Number(a.y), ...(zoomed ? { from_zoom: true } : cap ? { capture_id: cap.id } : {}) } : undefined;
  const where = a.element_token ? { element_token: String(a.element_token) } : point ?? {};
  switch (String(a.action ?? '')) {
    case 'click': {
      if (!Object.keys(where).length) return 'error: click needs element_token (from look) or x and y.';
      const button = a.button === 'right' || a.button === 'middle' ? a.button : undefined;
      return ['click', { ...target, ...where, ...(button ? { button } : {}), ...(a.count > 1 ? { count: Math.min(3, Number(a.count)) } : {}) }];
    }
    case 'type':
      // Real keystrokes into the focused control (focused first by act, below): text set through
      // accessibility reads back fine but some apps never register it (KDE file dialogs).
      return a.text == null ? 'error: type needs text.' : ['type_text', { ...target, text: String(a.text) }];
    case 'key': {
      const parts = String(a.key ?? '').split('+').map((k) => k.trim()).filter(Boolean);
      if (!parts.length) return 'error: key needs key, e.g. "Return".';
      const mods = [...(Array.isArray(a.modifiers) ? a.modifiers.map(String) : []), ...parts.slice(0, -1)];
      return ['press_key', { ...target, key: parts.at(-1)!.toLowerCase(), ...(mods.length ? { modifiers: mods.map((m) => m.toLowerCase()) } : {}) }];
    }
    case 'hotkey': {
      const keys = (Array.isArray(a.keys) ? a.keys.map(String) : String(a.keys ?? a.key ?? '').split('+')).map((k: string) => k.trim().toLowerCase()).filter(Boolean);
      return keys.length ? ['hotkey', { ...target, keys }] : 'error: hotkey needs keys, e.g. ["ctrl","t"].';
    }
    case 'scroll': return ['scroll', { ...target, ...where, direction: String(a.direction ?? 'down'), amount: Math.max(1, Math.min(50, Number(a.amount) || 5)) }];
    case 'drag': {
      if ([a.x, a.y, a.to_x, a.to_y].some((v) => v == null)) return 'error: drag needs x, y, to_x and to_y (screenshot pixels).';
      return ['drag', { ...target, from_x: Number(a.x), from_y: Number(a.y), to_x: Number(a.to_x), to_y: Number(a.to_y) }];
    }
    default: return 'error: action must be click, type, key, hotkey, scroll or drag.';
  }
}

// ───────── units ─────────

/** The act's x/y (and to_x/to_y) in pixels of the screenshot, or of the zoom picture with zoomed:
 *  given in the model's units (desktop.view.coords). */
function inPixels(d: Desktop, a: Record<string, any>, key: string): Record<string, any> {
  if (unitsOf(d) !== 'norm1000') return a;
  const pic = a.zoomed ? zooms.get(key) : captures.get(key);
  if (!pic?.w || !pic.h) return a;
  const out = { ...a };
  for (const [x, y] of [['x', 'y'], ['to_x', 'to_y']] as const) {
    if (a[x] == null || a[y] == null) continue;
    const p = { x: (Number(a[x]) / 1000) * pic.w, y: (Number(a[y]) / 1000) * pic.h };
    out[x] = Math.round(p.x * 10) / 10; out[y] = Math.round(p.y * 10) / 10;
  }
  return out;
}

// ───────── the agent's desktop tool ─────────

/** The desktop this node owns, shared by the UI's stage and the agents' desktop tool. */
let nodeDesktop: Desktop | undefined;
export const setNodeDesktop = (d: Desktop | undefined) => { nodeDesktop = d; };
export const hasNodeDesktop = () => !!nodeDesktop;

// ───────── where the user watches ─────────

type Presented = { ok: boolean; error?: string };
type Present = { where: 'stage' | 'desktop'; window?: DesktopWindow };

/**
 * The Ankr windows on this machine and the mode each is in (they report it), so the agent's
 * computer use is shown where the user watches: in Agentic Mode (Ankr fullscreen) the window the
 * agent works in is put on the stage, inside Ankr, instead of coming up over it; and the agent can
 * take the user out of fullscreen to the real desktop (op show) and back.
 */
export class Viewers {
  private modes = new Map<object, 'agentic' | 'desktop'>();
  private waiting = new Map<string, (r: Presented) => void>();
  private seq = 0;
  /** The agent took the user out of Agentic Mode (op show desktop): it may bring them back. */
  poppedOut = false;
  private send: (to: object, m: { t: 'present'; id: string } & Present) => void;
  constructor(send: (to: object, m: { t: 'present'; id: string } & Present) => void) { this.send = send; }

  mode(session: object, mode: 'agentic' | 'desktop') {
    this.modes.set(session, mode);
    if (mode === 'agentic') this.poppedOut = false;
  }
  gone(session: object) { this.modes.delete(session); }
  /** An Ankr window is open on this machine. */
  open() { return this.modes.size > 0; }
  /** One of them is in Agentic Mode. */
  agentic() { return [...this.modes.values()].includes('agentic'); }

  /** Ask the windows to show this (a window on the stage: only those in Agentic Mode); the first
   *  answer wins. Undefined when none answered in time. */
  present(m: Present, timeoutMs = 5000): Promise<Presented | undefined> {
    const to = [...this.modes].filter(([, mode]) => mode === 'agentic' || (m.where === 'stage' && this.poppedOut)).map(([s]) => s);
    if (!to.length) return Promise.resolve(undefined);
    const id = `p${++this.seq}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiting.delete(id); resolve(undefined); }, timeoutMs);
      this.waiting.set(id, (r) => { clearTimeout(t); this.waiting.delete(id); resolve(r); });
      for (const s of to) this.send(s, { t: 'present', id, ...m });
    });
  }
  presented(ref: string, r: Presented) { this.waiting.get(ref)?.(r); }
}
let viewers: Viewers | undefined;
export const setViewers = (v: Viewers | undefined) => { viewers = v; };
/** The window the agent worked in last: the one op show puts in front when it names none. */
let lastWindow: string | undefined;
/** Dialogs and popups an act opened: they stay at their own size, in front of their window. */
const dialogs = new Set<string>();
/** Browsers, whose window a URL opens in. */
const BROWSER = /chrom|firefox|brave|edge|vivaldi|opera|browser|librewolf|zen/i;

/** The window the agent works in goes on Ankr's stage while the user watches in Agentic Mode (not
 *  again when it is there already). True when it was put there now. */
async function toStage(d: Desktop, key: string): Promise<boolean> {
  if (dialogs.has(key)) return false;
  lastWindow = key;
  if (!viewers?.agentic() || (await d.isOnStage(key))) return false;
  const w = (await d.windows(0)).find((x) => x.key === key);
  if (!w) return false;
  return !!(await viewers.present({ where: 'stage', window: w }))?.ok;
}

/** Where the user is watching, in a line for the agent. */
const watching = () => !viewers?.open() ? 'No Ankr window is open on this machine.'
  : viewers.agentic() ? 'The user watches in Ankr\'s Agentic Mode (fullscreen): the window you work in is shown on its stage, inside Ankr.'
  : 'The user is in Desktop Mode: they see the real windows where they are.';

/** op show: put the user where they should watch, the stage inside Ankr or the real desktop. */
async function show(d: Desktop, a: Record<string, any>): Promise<string> {
  const target = parseWindow(a.window);
  const key = target ? `${target.pid}:${target.window_id}` : lastWindow;
  const w = key ? (await d.windows(0)).find((x) => x.key === key) : undefined;
  if (target && !w) return `error: window ${key} is not open (see op windows).`;
  const name = w ? `${w.app} — "${w.title}"` : '';
  if (!viewers?.open()) return `${watching()} Nobody is watching through Ankr; windows stay where they are.`;
  if (a.where === 'desktop') {
    if (viewers.agentic()) {
      const r = await viewers.present({ where: 'desktop', window: w }, 8000);
      if (!r?.ok) return `error: Ankr did not leave Agentic Mode${r?.error ? `: ${r.error}` : ''}.`;
      viewers.poppedOut = true;
    }
    if (w) await d.front(w.pid, w.id);
    return `The user is out of Ankr's fullscreen, on the real desktop${w ? `, with ${name} in front` : ''}: they see the windows as they are and can take over. Windows you use are no longer put on Ankr's stage. When they no longer need the real desktop, op show where "stage" brings them back into Ankr.`;
  }
  if (!viewers.agentic()) {
    if (!viewers.poppedOut) return 'The user chose Desktop Mode themselves, and Ankr does not take the screen back from them: carry on; windows stay where they are.';
    const r = await viewers.present({ where: 'stage', window: w }, 10_000);
    if (!r?.ok && !viewers.agentic()) return `error: Ankr did not go back to Agentic Mode${r?.error ? `: ${r.error}` : ''}.`;
    viewers.poppedOut = false;
  } else if (w) await toStage(d, w.key);
  if (w) lastWindow = w.key;
  return `The user is in Ankr's Agentic Mode (fullscreen)${w ? `, with ${name} on its stage` : ''}.`;
}

/** The `desktop` tool: status, windows, look, act, screen, open. One act per reply is enforced by the caller. */
export async function desktopTool(a: Record<string, any>): Promise<string> {
  const d = nodeDesktop;
  if (!d) return 'error: this node has no desktop configured (node.json "desktop" block).';
  const op = String(a.op ?? '');
  if (op === 'status') {
    const h = await d.health(0);
    return capped(`${h.text}\n\nSummary: seeing windows ${h.ok ? 'works' : 'does not work'}; input (click, type, keys) ${h.inputOk ? 'works' : `is unavailable: ${(h.inputWhy ?? '').replace(/\.$/, '')}`}. ${watching()} Screenshots: ${viewPx(d)} px, x/y in ${unitsOf(d) === 'norm1000' ? '0–1000 units' : 'pixels'}.`);
  }
  if (op === 'show') return show(d, a);
  if (op === 'windows') {
    const ws = await d.windows(0);
    if (!ws.length) return d.lastError ? `error: ${d.lastError}` : 'No windows.';
    return ws.map((w, i) => `${w.key}  ${w.app} — "${w.title}"  ${w.w}x${w.h} at ${w.x},${w.y}${i === 0 ? '  (front)' : ''}${w.onScreen ? '' : '  (hidden)'}`).join('\n')
      + '\n\nUse the first column as `window` for look and act.';
  }
  if (op === 'screen') {
    const r = await d.call('get_desktop_state', { max_image_dimension: 1280 }, 15_000);
    const img = r.images[0];
    if (r.error || !img) return `error: ${r.error ?? 'no picture came back'}`;
    return `The whole screen (for finding things; to act, look at a window and use its screenshot's pixels):\n${putImage(img.mime, img.data)}`;
  }
  if (op === 'open') {
    if (!a.app && !a.url) return 'error: open needs app (a name or command) or url.';
    const before = new Set((await d.windows(0)).map((w) => w.key));
    const r = await d.call('launch_app', a.url ? { urls: [String(a.url)] } : { name: String(a.app) }, 20_000);
    if (r.error) return `error: ${r.error}`;
    // Until its window appears (apps take from a few hundred ms to several seconds).
    const fresh = (await waitFor(async () => { const f = (await d.windows(0)).filter((w) => !before.has(w.key)); return f.length > 0 && f; }, { timeoutMs: 4000 })) || [];
    // The window it opened in goes on the stage (a URL in a browser already open: that browser,
    // which came to the front with it), instead of over Ankr.
    const now = await d.windows(0);
    const into = fresh[0] ?? (a.url && BROWSER.test(now[0]?.app ?? '') ? now[0] : undefined);
    const staged = into ? await toStage(d, into.key) : false;
    const list = now.slice(0, 8).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n');
    return `Opened ${a.url ? a.url : a.app}. ${fresh.length ? `New window: ${fresh[0].key} ${fresh[0].app} — "${fresh[0].title}".` : 'No new window appeared yet (it may have opened in an existing one, e.g. a browser tab).'}${staged ? ' It is on Ankr\'s stage, where the user watches.' : ''}\nWindows, front first:\n${list}`;
  }
  const target = parseWindow(a.window);
  if (!target) return 'error: `window` must be "pid:window_id" from desktop op "windows".';
  const key = `${target.pid}:${target.window_id}`;
  // Going in a circle (zoom, look, click the same spots over and over): the same call a third time
  // on a window that has not changed since is refused, so the agent does something else.
  // (A plain look, the way out of a circle, is never refused.)
  if (op === 'zoom' || op === 'act' || (op === 'look' && a.query)) {
    const sig = JSON.stringify([op, ...['query', 'action', 'x', 'y', 'to_x', 'to_y', 'element_token', 'text', 'keys', 'key', 'zoomed', 'direction'].map((k) => a[k] ?? null)]);
    const seen = circles.get(key) ?? [];
    if (seen.filter((x) => x === sig).length >= 2) return `error: Not run: this exact ${op} already ran twice on window ${key} since it last changed, so it cannot show or do anything new: you are going in a circle. Do something different: reach the control by keyboard (Tab to it, then Return or space), look with a query for its full name, scroll it into view, or stop and tell the user what is in the way.`;
    circles.set(key, [...seen, sig].slice(-30));
    if (circles.size > 200) circles.delete(circles.keys().next().value!);
  }
  if (op === 'look') {
    // On the stage first, so the screenshot is of the window as it will be acted on.
    await toStage(d, key);
    return view(d, target, { query: a.query ? String(a.query) : undefined, tree: a.tree !== false });
  }
  if (op === 'zoom') {
    if ([a.x, a.y, a.to_x, a.to_y].some((v) => v == null)) return 'error: zoom needs x, y (top left) and to_x, to_y (bottom right) of a region in the latest screenshot of the window.';
    const said = { x1: Number(a.x), y1: Number(a.y), x2: Number(a.to_x), y2: Number(a.to_y) };
    const px = inPixels(d, { ...a, zoomed: false }, key);
    // The zoom shows the screen at its own resolution (on a HiDPI screen about 1.5× a 1600 px
    // screenshot), so a region smaller than this would not magnify more, only show less around it.
    const cap = captures.get(key);
    const widen = (lo: number, hi: number, max: number) => {
      const half = Math.max(hi - lo, Math.min(ZOOM_MIN, max)) / 2, c = (lo + hi) / 2;
      const a1 = Math.max(0, Math.min(c - half, max - 2 * half));
      return [a1, Math.min(max, a1 + 2 * half)];
    };
    const [x1, x2] = cap ? widen(Number(px.x), Number(px.to_x), cap.w) : [Number(px.x), Number(px.to_x)];
    const [y1, y2] = cap ? widen(Number(px.y), Number(px.to_y), cap.h) : [Number(px.y), Number(px.to_y)];
    const widened = cap && (x2 - x1 > Number(px.to_x) - Number(px.x) + 1 || y2 - y1 > Number(px.to_y) - Number(px.y) + 1);
    const region = { x1, y1, x2, y2 };
    let r = await d.call('zoom', { ...target, ...region }, 15_000);
    // The zoom is cut from the window's latest screenshot in this session: take one when there is none.
    if (/context_missing|no current snapshot/i.test(`${r.error ?? ''}${r.text}`)) { await view(d, target, { tree: false }); r = await d.call('zoom', { ...target, ...region }, 15_000); }
    const img = r.images[0];
    if (r.error || !img) return `error: ${r.error ?? 'no picture came back'}`;
    // Its size, for x/y in it (from the driver, else the PNG header).
    const head = Buffer.from(img.data.slice(0, 44), 'base64');
    const z = { img, w: Number(r.structured?.width) || (head.length >= 24 ? head.readUInt32BE(16) : 0), h: Number(r.structured?.height) || (head.length >= 24 ? head.readUInt32BE(20) : 0) };
    zooms.set(key, { w: z.w, h: z.h });
    const units = unitsOf(d) === 'norm1000' ? 'x/y 0–1000 across and down THIS picture' : 'x/y pixels in THIS picture';
    return `Zoom on (${said.x1},${said.y1})–(${said.x2},${said.y2}) of window ${key}'s screenshot: ${z.w || '?'}x${z.h || '?'} px picture follows. To click or type at something in it, act with zoomed: true and ${units} (until the next look or act). It shows the screen at its own resolution${z.w && x2 > x1 ? `, ${(z.w / (x2 - x1)).toFixed(1)}× this screenshot` : ''}${widened ? `; the region was widened around its centre, as a smaller one would not magnify more` : ''}.\n${putImage(z.img.mime, z.img.data)}`;
  }
  if (op === 'act') {
    const h = await d.health();
    if (!h.inputOk) return `error: ${h.inputWhy ?? 'input is unavailable'}\n${INPUT_HELP}`;
    const before = await d.windows(0);
    if (!before.some((w) => w.key === key)) return `error: window ${key} is not open any more (closed, or it was a dialog that finished). Nothing was sent. Windows now, front first:\n${before.slice(0, 10).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n')}`;
    // From here on x/y are pixels of the screenshot (or of the zoom picture, with zoomed).
    a = inPixels(d, a, key);
    // The same spot again after clicks there changed nothing: refused, it will not work a third time.
    const pixelClick = a.action === 'click' && !a.element_token && a.x != null && !a.zoomed;
    const missed = misses.get(key);
    if (pixelClick && missed && missed.n >= 2 && missed.at.some((p) => Math.hypot(p.x - Number(a.x), p.y - Number(a.y)) <= 12)) {
      return `error: Nothing was sent. Clicks at this spot have changed nothing ${missed.n} times in a row: the target is not there, or it does not react to a click (disabled, covered, or needs something else first). Do not click this spot again. Instead: look with a query for the control's name (it searches the whole tree) and click its element_token; or zoom on it and click with zoomed: true; or check the page for a reason it is disabled (a required field, a choice still to make).`;
    }
    const app = before.find((w) => w.key === key)?.app ?? '';
    // A field that only submits when clicked by token: a browser's address bar is focused with
    // ctrl+l instead (it also selects what is there, to type over); any other is clicked by pixel.
    const field = a.element_token && (a.action === 'click' || a.action === 'type') ? submitOnly.get(String(a.element_token)) : undefined;
    let addressBar = false;
    if (field !== undefined) {
      if (BROWSER.test(app) && /address|location|url|search bar/i.test(field)) {
        addressBar = true;
        a = a.action === 'click' ? { ...a, action: 'hotkey', keys: ['ctrl', 'l'], element_token: undefined } : { ...a, element_token: undefined, replace: false };
      } else return `error: Nothing was sent. "${field}" cannot be clicked by element_token: its only action submits it (as Enter would). To put the cursor in it, click its pixel (x and y from the screenshot), then type without element_token.`;
    }
    const call = actCall(a, target, key);
    if (typeof call === 'string') return call;
    // A window that is not on screen (behind others, minimised) may ignore even its own controls
    // (Chromium does not act on a hidden window's tab buttons): bring it up first, as a person would.
    let raised = false;
    if (before.find((w) => w.key === key)?.onScreen === false) raised = !(await d.front(target.pid, target.window_id));
    if (a.action === 'type') {
      // Focus the control first (its own focus action, else a click on its pixel), then select its
      // text to type over it.
      const cap0 = captures.get(key);
      const at = a.element_token ? { element_token: String(a.element_token) } : a.x != null && a.y != null ? { x: Number(a.x), y: Number(a.y), ...(a.zoomed ? { from_zoom: true } : cap0 ? { capture_id: cap0.id } : {}) } : undefined;
      if (at) {
        const { r: f } = await deliver(d, app, 'click', { ...target, ...at }, 15_000);
        if (f.error) return `error: could not focus the field to type into: ${f.error}\nNothing was typed. Click the field (by its pixel) first, then type without element_token.\n\n${await view(d, target)}`;
      }
      if (a.replace) await d.call('hotkey', { ...target, keys: ['ctrl', 'a'], delivery_mode: 'foreground' }, 15_000);
      // The address bar: focused, with its text selected, by ctrl+l.
      if (addressBar) { await d.call('hotkey', { ...target, keys: ['ctrl', 'l'], delivery_mode: 'foreground' }, 15_000); await sleep(150); }
    }
    let { r, fg } = await deliver(d, app, call[0], call[1], 25_000);
    let pasted = false;
    // Characters the keyboard layout has no key for (dashes, accents, emoji): paste them instead,
    // and put back what was on the clipboard.
    if (a.action === 'type' && /has no key for|has no keysym|cannot be typed/i.test(`${r.error ?? ''}${r.text}`)) {
      const old = await d.call('clipboard_read', { include_text: true }, 5_000);
      const oldText: string | undefined = typeof old.structured?.text === 'string' ? old.structured.text : undefined;
      const w = await d.call('clipboard_write', { text: String(a.text) }, 5_000);
      if (!w.error) {
        const keys = /konsole|terminal|kitty|alacritty|foot|wezterm|xterm|yakuake/i.test(app) ? ['ctrl', 'shift', 'v'] : ['ctrl', 'v'];
        r = await d.call('hotkey', { ...target, keys, delivery_mode: 'foreground' }, 15_000);
        pasted = !r.error; fg = true;
        await sleep(300);
        if (oldText !== undefined) await d.call('clipboard_write', { text: oldText }, 5_000);
      }
    }
    if (!r.error && a.action === 'type' && a.enter) {
      const e = await d.call('press_key', { ...target, key: 'return', ...(fg ? { delivery_mode: 'foreground' } : {}) }, 15_000);
      if (e.error) r = { ...r, text: `${r.text}\n(Return was not pressed: ${e.error})` };
    }
    const cap = captures.get(key);
    // The ring goes where the pointer landed, in the new screenshot's pixels (a zoomed click lands
    // where the driver mapped it: its window point, scaled to the screenshot).
    const win = before.find((w) => w.key === key);
    const wp = r.text.match(/window_point=\((-?[\d.]+), (-?[\d.]+)\)/);
    const mark = a.x == null || a.y == null || !cap ? undefined
      : !a.zoomed ? [{ x: Number(a.x), y: Number(a.y) }]
      : wp && win?.w ? [{ x: (Number(wp[1]) * cap.w) / win.w, y: (Number(wp[2]) * cap.w) / win.w }] : undefined;
    const was = looks.get(key);
    // The driver says when nothing was sent ("effect": "refused"); anything else may have landed.
    if (r.error || /"effect":\s*"refused"/.test(r.text)) {
      const why = r.text.match(/"detail":\s*"([^"]+)"/)?.[1] ?? r.error ?? 'refused';
      if (/capture_id|capture .*(stale|expired|unknown)/i.test(why)) captures.delete(key);
      // Refusals that are about this target, not about input as a whole: say how to do it instead.
      const instead = /no pointer fallback|click the element's pixel/i.test(why) ? 'Nothing was sent. This control cannot be clicked by element_token here: click its pixel with x and y from the screenshot below (for a menu title, click its pixel; its items then appear in the controls).'
        : /stale|capture|snapshot/i.test(why) ? 'Nothing was sent: use the element tokens and screenshot below, which are current.'
        : /did not confirm the window became active|could not be brought forward/i.test(why) ? 'Nothing was sent: the window could not be activated, usually because a dialog of the same app is open in front of it. Act on that dialog first (it is in op windows).'
        : /refused|unavailable/i.test(r.text + (r.error ?? '')) && !/out-of-window|outside|occluded|not visible|off-screen/i.test(why) ? INPUT_HELP
        : 'The action may or may not have happened; the window now:';
      return `error: ${why}\n${instead}\n\n${await view(d, target)}`;
    }
    await sleep(a.action === 'type' && !a.enter && !pasted ? 150 : 450);
    const said = r.text.split('\n').filter((l) => l.trim() && !/^Next:/.test(l)).slice(0, 2).join(' ').slice(0, 300);
    const how = `${raised ? '(The window was hidden, so it was brought to the front first.) ' : ''}${addressBar ? '(The address bar was focused with ctrl+l: clicking it by element_token would have opened what it held.) ' : ''}Sent ${a.action}${pasted ? ' (pasted through the clipboard: the keyboard layout has no key for some of the text; the clipboard was put back)' : fg ? ' (in the foreground: the window was brought to the front first)' : ''}. ${pasted ? '' : said}`;
    // A menu, popup or dialog the action opened is a window of its own: show that instead.
    const popup = r.structured?.popup?.window_id ?? r.structured?.popup_window_id;
    const after = await d.windows(0);
    const pop = popup ? d.adopt(target.pid, Number(popup)) : 0;
    const opened = popup ? { key: `${target.pid}:${pop}`, pid: target.pid, id: pop, title: '' } : after.find((w) => !before.some((b) => b.key === w.key) && (w.pid === target.pid || (w === after[0] && /portal|dialog|polkit/i.test(w.app))));
    if (opened) dialogs.add(opened.key);
    if (dialogs.size > 200) dialogs.delete(dialogs.values().next().value!);
    if (opened) return `${how}\nIt opened window ${opened.key}${opened.title ? ` "${opened.title}"` : ''} (a menu, popup or dialog); it is shown below. Act on it with window "${opened.key}".\n\n${await view(d, { pid: opened.pid, window_id: opened.id })}`;
    if (!after.some((w) => w.key === key)) return `${how}\nWindow ${key} closed. Windows now, front first:\n${after.slice(0, 10).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n')}`;
    // Not on the stage yet (acted on without a look first): it goes there now; the ring would then
    // be in the old size's pixels, so it is left off.
    const moved = await toStage(d, key);
    const shown = await view(d, target, { mark: moved ? undefined : mark });
    let change = changed(was, key);
    // Pixel clicks that change nothing: say so, and after two, stop the guessing. Only an act that
    // changed something starts the count again (scrolls and zooms in between do not).
    const pixel = a.action === 'click' && !a.element_token;
    const nothing = change.startsWith('Nothing changed');
    const prev = misses.get(key) ?? { n: 0, at: [] };
    if (pixel && nothing) {
      const at = a.zoomed && mark?.[0] ? mark[0] : { x: Number(a.x), y: Number(a.y) };
      misses.set(key, { n: prev.n + 1, at: [...prev.at, at].slice(-6) });
    } else if (!nothing || a.element_token) misses.delete(key);
    const n = misses.get(key)?.n ?? 0;
    if (pixel && nothing && n >= 2) change += ` That is ${n} pixel clicks in a row with no effect: stop guessing pixels. Use a keyboard shortcut for this if there is one, else look with a query for the control's name and click its element_token, else zoom on the target and click with zoomed: true. If it is a button that should react, check whether it is disabled (a required field or choice still missing).`;
    return `${how}${change ? `\n${change}` : ''}\nThe window now (check that it did what you meant):\n\n${shown}`;
  }
  return 'error: op must be status, windows, look, zoom, act, screen or open.';
}

/** True for a desktop call that sends input (only one of those runs per model reply). */
export function isDesktopAct(args: string) {
  try { return JSON.parse(args || '{}').op === 'act'; } catch { return false; }
}

/**
 * A fetch the site turned away (bot walls, captchas, pages that are empty without JavaScript):
 * the hint that the user's own browser, on the desktop, can open it. Undefined for anything else.
 */
export function blockedSiteHint(tool: string, args: Record<string, any>, result: string): { host: string; text: string } | undefined {
  let url = '';
  if (tool === 'fetch_url') url = String(args.url ?? '');
  else if (tool === 'run_command' && /\b(curl|wget|http|xh)\b/.test(String(args.command ?? ''))) url = String(args.command).match(/https?:\/\/[^\s'"\\)]+/)?.[0] ?? '';
  if (!url) return undefined;
  const head = result.slice(0, 4000);
  const wall = /^(error: )?HTTP (401|403|405|406|429|451|503)\b/m.test(head)
    || /\b(Access Denied|Attention Required|Just a moment\.\.\.|cf-chl|captcha|are you a robot|verify you are human|bot detection|unusual traffic|Request unsuccessful\. Incapsula|Pardon Our Interruption|enable JavaScript( and cookies)? to continue|requires JavaScript)\b/i.test(head)
    || (tool === 'run_command' && /\b(HTTP\/[\d.]+ (403|429)|< HTTP\/[\d.]+ 403)\b/.test(head));
  if (!wall) return undefined;
  let host = '';
  try { host = new URL(url).hostname; } catch { return undefined; }
  return {
    host,
    text: `\n\n[${host} turns automated fetches away; retrying with other headers or mirrors rarely helps. The user's own browser on this desktop can open it: desktop op open with url ${url} (or a tab in the browser already open), then look and read the page, filling in any form fields it needs. Do that instead of asking the user to look it up.]`,
  };
}
