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
      input = undefined;
      note = '\n  ✅ kwin_target_helper: loaded (protocol 2); input goes through its gate to one window. KDE may ask once to allow remote input.';
    }
    const h: Health = { text: r.error ? `The desktop driver is not available: ${r.error}` : r.text.trim() + note, ok: !r.error, inputOk: !r.error && !input, inputWhy: r.error ?? (input && inputReason(input.detail)) };
    this.healthCache = { at: Date.now(), h };
    return h;
  }

  close() { this.mcp.close(); }
}

interface Health { text: string; ok: boolean; inputOk: boolean; inputWhy?: string }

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
  if (/KDE/i.test(desktop) && /target-activation adapter|kwin-target-helper|input gate/i.test(detail))
    return 'Cua Driver cannot send input to a single window on KDE Plasma: that needs its KWin helper (kwin-target-helper) loaded in KWin, and it is not. It is not a KDE or compositor setting. The user installs or rebuilds it with desktop/kwin-helper/install.sh in Ankr (needed again after a KWin upgrade). Without the helper, input would go to whichever window has focus, so the driver refuses it.';
  return detail;
}

// ───────── the agent's desktop tool ─────────

/** The desktop this node owns, shared by the UI's stage and the agents' desktop tool. */
let nodeDesktop: Desktop | undefined;
export const setNodeDesktop = (d: Desktop | undefined) => { nodeDesktop = d; };
export const hasNodeDesktop = () => !!nodeDesktop;

/** Results are capped like other tool output: a window's tree can be enormous. */
const CAP = 12_000;
const capped = (s: string) => (s.length > CAP ? `${s.slice(0, CAP)}\n… [truncated ${s.length - CAP} chars; look with a query to narrow it]` : s);

/** What the user must do for input to work, said once, so the agent reports it instead of working around it. */
const INPUT_HELP = 'No input was sent. This is a limit of the desktop driver on this machine, not something to work around: do not start driver daemons, change its permissions or grants, or install helpers. Tell the user accurately what is blocked, using the reason above as it is (do not call it a setting unless it says so), and what you would have done.';

const parseWindow = (w: unknown) => {
  const m = String(w ?? '').match(/^(\d+):(\d+)$/);
  return m ? { pid: Number(m[1]), window_id: Number(m[2]) } : undefined;
};

/** The `desktop` tool: status, windows, look, act, capture. One act per reply is enforced by the caller. */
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
  const target = parseWindow(a.window);
  if (!target) return 'error: `window` must be "pid:window_id" from desktop op "windows".';
  if (op === 'look') {
    const r = await d.call('get_window_state', { ...target, include_screenshot: false, include_accessibility_tree: true, max_elements: 300, ...(a.query ? { query: String(a.query) } : {}) }, 20_000);
    if (r.error) return `error: ${r.error}`;
    const degraded = /"degraded":\s*true|degraded_reason/.test(r.text) || r.structured?.degraded;
    return capped(r.text + (degraded ? '\n\nNote: the accessibility tree is degraded (only window metadata). Applications must expose accessibility (Chromium: --force-renderer-accessibility); otherwise only coordinates are known.' : ''));
  }
  if (op === 'capture') {
    const r = await d.call('get_window_state', { ...target, include_screenshot: true, include_accessibility_tree: false, max_image_dimension: 1280 }, 15_000);
    return r.error ? `error: ${r.error}` : r.images.length ? `Captured the window (${r.images[0].mime}). This engine is given text only, so the picture itself is not shown to you; use look for the window's controls.` : 'error: no picture came back.';
  }
  if (op === 'act') {
    const h = await d.health();
    if (!h.inputOk) return `error: ${h.inputWhy ?? 'input is unavailable'}\n${INPUT_HELP}`;
    const where = a.element_token ? { element_token: String(a.element_token) } : a.x != null && a.y != null ? { x: Number(a.x), y: Number(a.y) } : {};
    const action = String(a.action ?? '');
    const call: [string, Record<string, unknown>] | undefined =
      action === 'click' ? ['click', { ...target, ...where }]
      : action === 'type' ? ['type_text', { ...target, ...where, text: String(a.text ?? '') }]
      : action === 'key' ? ['press_key', { ...target, key: String(a.key ?? '') }]
      : action === 'hotkey' ? ['hotkey', { ...target, keys: Array.isArray(a.keys) ? a.keys.map(String) : String(a.keys ?? '').split('+') }]
      : action === 'scroll' ? ['scroll', { ...target, ...where, direction: String(a.direction ?? 'down'), ...(a.amount ? { amount: Number(a.amount) } : {}) }]
      : undefined;
    if (!call) return 'error: action must be click, type, key, hotkey or scroll.';
    if (call[0] === 'click' && !Object.keys(where).length) return 'error: click needs element_token (from look) or x and y.';
    const r = await d.call(call[0], call[1], 20_000);
    // The driver says when nothing was sent ("effect": "refused"); anything else may have landed.
    if (r.error || /"effect":\s*"refused"/.test(r.text)) {
      const why = r.text.match(/"detail":\s*"([^"]+)"/)?.[1] ?? r.error ?? 'refused';
      return `error: ${why}\n${/refused|unavailable/i.test(r.text + (r.error ?? '')) ? INPUT_HELP : 'The action may or may not have happened: look before trying again.'}`;
    }
    return capped(`Sent ${action}. ${r.text}\nNot yet verified: look at the window again before the next action.`);
  }
  return 'error: op must be status, windows, look, capture or act.';
}

/** True for a desktop call that sends input (only one of those runs per model reply). */
export function isDesktopAct(args: string) {
  try { return JSON.parse(args || '{}').op === 'act'; } catch { return false; }
}
