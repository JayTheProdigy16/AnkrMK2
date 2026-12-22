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
import { spawn, type ChildProcess } from 'node:child_process';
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

  close() { this.mcp.close(); }
}
