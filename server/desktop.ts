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
import type { DesktopConfig, DesktopWindow } from './types.ts';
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
      if (r.error) throw new Error(r.error.message);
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

/** Real windows for the stage: listed, pictured, brought forward, put on the stage and given back. */
export class Desktop {
  private mcp: McpStdio;
  private list: { at: number; windows: DesktopWindow[]; pending?: Promise<DesktopWindow[]> } = { at: 0, windows: [] };
  private shots = new Map<string, { at: number; url?: string; pending?: Promise<string | undefined> }>();
  /** Where windows put on the stage were before, to give them back as they were. */
  private staged = new Map<string, { pid: number; id: number; x: number; y: number; w: number; h: number }>();
  lastError = '';

  private cfg: DesktopConfig;
  constructor(cfg: DesktopConfig, driver: string) {
    this.cfg = cfg;
    const wayland = cfg.wayland ?? !!process.env.WAYLAND_DISPLAY;
    this.mcp = new McpStdio(driver, ['mcp', '--direct', '--legacy-mcp'], { ...process.env, ...(wayland ? { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } : {}) });
  }

  /** The desktop, if this node is configured to own one. */
  static fromConfig(cfg: DesktopConfig | undefined): Desktop | undefined {
    const driver = cfg?.driver ?? process.env.ANKR_CUA_DRIVER ?? (cfg ? 'cua-driver' : undefined);
    return driver ? new Desktop(cfg ?? {}, driver) : undefined;
  }

  private hidden(w: { app: string; title: string }) {
    const app = w.app.toLowerCase();
    return app === 'ankr' || (this.cfg.hideApps ?? []).some((h) => app.includes(h.toLowerCase()));
  }

  /** Top-level windows, front first. Cached briefly: the stage and shelf ask often. */
  async windows(maxAgeMs = 700): Promise<DesktopWindow[]> {
    if (Date.now() - this.list.at < maxAgeMs) return this.list.windows;
    this.list.pending ??= this.mcp.call('list_windows', {}).then((r) => {
      this.lastError = r.error ?? '';
      const raw: any[] = r.structured?.windows ?? [];
      const windows = raw.map((w): DesktopWindow => ({
        key: `${w.pid}:${w.window_id}`, pid: Number(w.pid), id: Number(w.window_id), title: String(w.title ?? ''), app: String(w.app_name ?? ''),
        x: Number(w.bounds?.x ?? w.x ?? 0), y: Number(w.bounds?.y ?? w.y ?? 0), w: Number(w.bounds?.width ?? w.width ?? 0), h: Number(w.bounds?.height ?? w.height ?? 0),
        z: typeof w.z_index === 'number' ? w.z_index : null, onScreen: w.is_on_screen !== false,
      })).filter((w) => !this.hidden(w));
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
    const pending = this.mcp.call('get_window_state', { pid, window_id: id, include_screenshot: true, include_accessibility_tree: false, max_image_dimension: Math.max(64, Math.min(1600, max)) }, 10_000)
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
    return (await this.mcp.call('bring_to_front', { pid, window_id: id })).error;
  }

  /** Put a window on the stage (`rect` in desktop coordinates) and in front. Remembers where it was. */
  async stage(pid: number, id: number, rect: { x: number; y: number; w: number; h: number }): Promise<string | undefined> {
    const key = `${pid}:${id}`;
    if (!this.staged.has(key)) {
      const w = (await this.windows(0)).find((x) => x.key === key);
      if (w) this.staged.set(key, { pid, id, x: w.x, y: w.y, w: w.w, h: w.h });
    }
    const r = await this.mcp.call('set_window_frame', { pid, window_id: id, x: Math.round(rect.x), y: Math.round(rect.y), width: Math.max(1, Math.round(rect.w)), height: Math.max(1, Math.round(rect.h)) });
    const front = await this.front(pid, id);
    this.list.at = 0;
    return r.error ?? front;
  }

  /** Give every staged window its old frame back (leaving Agentic Mode). */
  async restore(): Promise<string[]> {
    const errors: string[] = [];
    for (const [key, s] of this.staged) {
      const r = await this.mcp.call('set_window_frame', { pid: s.pid, window_id: s.id, x: s.x, y: s.y, width: s.w, height: s.h });
      if (r.error && !/no (such )?window|not found|unknown window/i.test(r.error)) errors.push(`${key}: ${r.error}`);
    }
    this.staged.clear();
    this.list.at = 0;
    return errors;
  }

  /** Call any driver tool on this desktop's session. */
  call(name: string, args: Record<string, unknown>, timeoutMs?: number) { return this.mcp.call(name, args, timeoutMs); }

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
 *  1.1 s at 1440, measured on a vision model), so not bigger. */
const VIEW_PX = 960;

/** Each window's latest screenshot, so x/y read off it reach exactly that point (the driver's capture_id). */
const captures = new Map<string, { id: string; w: number; h: number }>();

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
  const r = await d.call('get_window_state', {
    ...target, include_screenshot: true, include_accessibility_tree: tree, max_image_dimension: VIEW_PX,
    ...(tree ? { max_elements: 250 } : {}), ...(opts.query ? { query: opts.query } : {}),
  }, 20_000);
  if (r.error) return `error: ${r.error}`;
  const s = r.structured ?? {};
  const key = `${target.pid}:${target.window_id}`;
  let img = r.images[0];
  // Where the last pointer action landed, drawn on the picture, so a miss is plain to see.
  const marked = img && opts.mark?.length && /png/.test(img.mime) ? markPoints(img.data, opts.mark) : undefined;
  if (img && marked) img = { ...img, data: marked };
  if (img && s.capture_id) captures.set(key, { id: String(s.capture_id), w: Number(s.screenshot_width), h: Number(s.screenshot_height) });
  const head = `Window ${key} "${s.window_title ?? ''}" (${s.app_name ?? 'app'})${img ? `: screenshot ${s.screenshot_width}x${s.screenshot_height} px follows; x/y for act are pixels in it.${marked ? ' The red ring marks where your last pointer action landed.' : ''}` : ': no screenshot came back.'}`;
  const degraded = /"degraded":\s*true|degraded_reason/.test(r.text) || s.degraded;
  const controls = !tree ? '' : treeSection(`\n\nControls (use element_token "<snapshot>:<row>"; prefer it over x/y):\n${capped(r.text, 9_000)}${degraded ? '\n(The tree is degraded: this app exposes few controls. Use the screenshot and x/y.)' : ''}`);
  return `${head}${img ? `\n${putImage(img.mime, img.data)}` : ''}${controls}`;
}

/** The driver call for one act, or an error message. */
function actCall(a: Record<string, any>, target: { pid: number; window_id: number }, key: string): [string, Record<string, unknown>] | string {
  const cap = captures.get(key);
  const point = a.x != null && a.y != null ? { x: Number(a.x), y: Number(a.y), ...(cap ? { capture_id: cap.id } : {}) } : undefined;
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

// ───────── the agent's desktop tool ─────────

/** The desktop this node owns, shared by the UI's stage and the agents' desktop tool. */
let nodeDesktop: Desktop | undefined;
export const setNodeDesktop = (d: Desktop | undefined) => { nodeDesktop = d; };
export const hasNodeDesktop = () => !!nodeDesktop;

/** The `desktop` tool: status, windows, look, act, screen, open. One act per reply is enforced by the caller. */
export async function desktopTool(a: Record<string, any>): Promise<string> {
  const d = nodeDesktop;
  if (!d) return 'error: this node has no desktop configured (node.json "desktop" block).';
  const op = String(a.op ?? '');
  if (op === 'status') {
    const h = await d.health(0);
    return capped(`${h.text}\n\nSummary: seeing windows ${h.ok ? 'works' : 'does not work'}; input (click, type, keys) ${h.inputOk ? 'works' : `is unavailable: ${(h.inputWhy ?? '').replace(/\.$/, '')}`}.`);
  }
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
    let fresh: DesktopWindow[] = [];
    for (let i = 0; i < 8 && !fresh.length; i++) { await sleep(500); fresh = (await d.windows(0)).filter((w) => !before.has(w.key)); }
    const list = (await d.windows(0)).slice(0, 8).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n');
    return `Opened ${a.url ? a.url : a.app}. ${fresh.length ? `New window: ${fresh[0].key} ${fresh[0].app} — "${fresh[0].title}".` : 'No new window appeared yet (it may have opened in an existing one, e.g. a browser tab).'}\nWindows, front first:\n${list}`;
  }
  const target = parseWindow(a.window);
  if (!target) return 'error: `window` must be "pid:window_id" from desktop op "windows".';
  const key = `${target.pid}:${target.window_id}`;
  if (op === 'look') return view(d, target, { query: a.query ? String(a.query) : undefined, tree: a.tree !== false });
  if (op === 'capture') return view(d, target, { tree: false });
  if (op === 'act') {
    const h = await d.health();
    if (!h.inputOk) return `error: ${h.inputWhy ?? 'input is unavailable'}\n${INPUT_HELP}`;
    const call = actCall(a, target, key);
    if (typeof call === 'string') return call;
    const before = await d.windows(0);
    const app = before.find((w) => w.key === key)?.app ?? '';
    if (!before.some((w) => w.key === key)) return `error: window ${key} is not open any more (closed, or it was a dialog that finished). Nothing was sent. Windows now, front first:\n${before.slice(0, 10).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n')}`;
    if (a.action === 'type') {
      // Focus the control first (its own focus action, else a click on its pixel), then select its
      // text to type over it.
      const cap0 = captures.get(key);
      const at = a.element_token ? { element_token: String(a.element_token) } : a.x != null && a.y != null ? { x: Number(a.x), y: Number(a.y), ...(cap0 ? { capture_id: cap0.id } : {}) } : undefined;
      if (at) {
        const { r: f } = await deliver(d, app, 'click', { ...target, ...at }, 15_000);
        if (f.error) return `error: could not focus the field to type into: ${f.error}\nNothing was typed. Click the field (by its pixel) first, then type without element_token.\n\n${await view(d, target)}`;
      }
      if (a.replace) await d.call('hotkey', { ...target, keys: ['ctrl', 'a'], delivery_mode: 'foreground' }, 15_000);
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
    const mark = a.x != null && a.y != null && cap ? [{ x: Number(a.x), y: Number(a.y) }] : undefined;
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
    const how = `Sent ${a.action}${pasted ? ' (pasted through the clipboard: the keyboard layout has no key for some of the text; the clipboard was put back)' : fg ? ' (in the foreground: the window was brought to the front first)' : ''}. ${pasted ? '' : said}`;
    // A menu, popup or dialog the action opened is a window of its own: show that instead.
    const popup = r.structured?.popup?.window_id ?? r.structured?.popup_window_id;
    const after = await d.windows(0);
    const opened = popup ? { key: `${target.pid}:${popup}`, pid: target.pid, id: Number(popup), title: '' } : after.find((w) => !before.some((b) => b.key === w.key) && (w.pid === target.pid || (w === after[0] && /portal|dialog|polkit/i.test(w.app))));
    if (opened) return `${how}\nIt opened window ${opened.key}${opened.title ? ` "${opened.title}"` : ''} (a menu, popup or dialog); it is shown below. Act on it with window "${opened.key}".\n\n${await view(d, { pid: opened.pid, window_id: opened.id })}`;
    if (!after.some((w) => w.key === key)) return `${how}\nWindow ${key} closed. Windows now, front first:\n${after.slice(0, 10).map((w) => `${w.key}  ${w.app} — "${w.title}"`).join('\n')}`;
    return `${how}\nThe window now (check that it did what you meant):\n\n${await view(d, target, { mark })}`;
  }
  return 'error: op must be status, windows, look, act, screen or open.';
}

/** True for a desktop call that sends input (only one of those runs per model reply). */
export function isDesktopAct(args: string) {
  try { return JSON.parse(args || '{}').op === 'act'; } catch { return false; }
}
