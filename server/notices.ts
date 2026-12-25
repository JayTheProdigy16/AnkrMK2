/**
 * The inbox: everything Ankr tells the user, kept on the node (ANKR_HOME/notices.json) so every
 * window shows the same list and read state. Each notice is also pushed (notify.ts), by these rules:
 *
 * - webhook: every notice, at once (it is for automation).
 * - quiet hours (notify.quietHours, e.g. "22:00-07:00"): only urgent notices are pushed; the rest are
 *   held and sent as one digest when the quiet hours end, leaving out any read by then.
 * - phone (ntfy): when nobody is at an Ankr window (no input for 5 minutes, or none open), or for
 *   urgent notices. "when": "always" in the ntfy block pushes every notice.
 * - desktop popup: "auto" (default) while no Ankr window is connected (an open window shows its
 *   own); alerts about the node itself always (unless "desktop": false).
 * A push links to the chat it is about when notify.link (or the node's own UI) gives Ankr an address.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { notify, type Channels, type NotifyConfig, type Push } from './notify.ts';
import type { Notice } from './types.ts';

export type { Notice };

const KEPT = 200;
/** Read notices are dropped after this long; unread ones stay until pushed out by newer ones. */
const READ_KEPT_MS = 30 * 86_400_000;
const TICK_MS = 60_000;

/** "22:00-07:00" as minutes of the day; null when unset or unreadable. */
export function parseQuiet(spec?: string): { from: number; to: number } | null {
  const m = spec?.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [a, b, c, d] = m.slice(1).map(Number);
  if (a > 23 || c > 23 || b > 59 || d > 59) return null;
  const from = a * 60 + b, to = c * 60 + d;
  return from === to ? null : { from, to };
}

/** Is local time `t` within the quiet hours? (A span can cross midnight.) */
export function inQuiet(spec: string | undefined, t = Date.now()): boolean {
  const q = parseQuiet(spec);
  if (!q) return false;
  const d = new Date(t);
  const m = d.getHours() * 60 + d.getMinutes();
  return q.from < q.to ? m >= q.from && m < q.to : m >= q.from || m < q.to;
}

/** Pushes say they are from Ankr; the inbox does not need to. */
const pushTitle = (t: string) => (/^Ankr\b/.test(t) ? t : `Ankr: ${t}`);

export interface NoticeHooks {
  cfg: () => NotifyConfig | undefined;
  /** Windows connected, and whether someone was at one lately. */
  windows: () => { connected: number; active: boolean };
  /** A link that opens this chat (or the inbox) in Ankr, when Ankr has an address. */
  link?: (threadId?: string) => string | undefined;
  /** A new notice (windows alert for these). */
  added?: (n: Notice) => void;
  /** Read state changed (windows replace their list). */
  changed?: (items: Notice[]) => void;
  /** For tests: deliver instead of notify(). */
  send?: (p: Push, channels: Channels) => void;
}

export class Notices {
  private items: Notice[] = [];
  private n = 0;
  private timer?: NodeJS.Timeout;
  private file: string;
  private hooks: NoticeHooks;

  constructor(file: string, hooks: NoticeHooks) {
    this.file = file;
    this.hooks = hooks;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) this.items = saved.filter((x) => x && typeof x.id === 'string');
    } catch { /* none yet */ }
  }

  start() {
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  list(): Notice[] { return this.items; }
  unread(): Notice[] { return this.items.filter((x) => !x.read); }

  quiet(t = Date.now()) { return inQuiet(this.hooks.cfg()?.quietHours, t); }

  private save() {
    const cutoff = Date.now() - READ_KEPT_MS;
    this.items = this.items.filter((x) => !x.read || x.at > cutoff).slice(-KEPT);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.items));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { console.error(`[ankrd] saving notices: ${(e as Error).message}`); }
  }

  /** Which channels a notice goes to now (see the rules at the top). */
  private channels(n: Pick<Notice, 'urgent' | 'kind'>): Channels {
    const cfg = this.hooks.cfg();
    const w = this.hooks.windows();
    const always = typeof cfg?.ntfy === 'object' && cfg.ntfy.when === 'always';
    const desk = cfg?.desktop ?? 'auto';
    return {
      webhook: true,
      ntfy: !!n.urgent || always || !w.active,
      desktop: desk === true || (desk !== false && (w.connected === 0 || (n.kind === 'alert' && !!n.urgent))),
    };
  }

  private push(p: Push, channels: Channels) {
    if (this.hooks.send) return this.hooks.send(p, channels);
    void notify(this.hooks.cfg(), p, this.hooks.windows().connected > 0, channels);
  }

  /** Record a notice, push it (or hold it for the digest), and tell the windows. `extra`: more fields for the webhook. */
  add(spec: Omit<Notice, 'id' | 'at' | 'read' | 'held'>, extra?: Record<string, unknown>): Notice {
    const at = Date.now();
    const n: Notice = { ...spec, id: `n${at.toString(36)}${(this.n++).toString(36)}`, at, body: spec.body.slice(0, 600) };
    const held = !n.urgent && this.quiet(at);
    if (held) n.held = true;
    const p: Push = {
      title: pushTitle(n.title), body: n.body, urgent: n.urgent, kind: n.kind, link: this.hooks.link?.(n.threadId),
      data: { id: n.id, kind: n.kind, ...(n.threadId ? { threadId: n.threadId } : {}), ...(n.jobId ? { job: n.jobId } : {}), ...(n.source ? { source: n.source } : {}), ...extra },
    };
    this.push(p, held ? { webhook: true } : this.channels(n));
    this.items.push(n);
    this.save();
    this.hooks.added?.(n);
    return n;
  }

  /** Mark notices read. Returns how many changed. */
  read(sel: { ids?: string[]; threadId?: string; all?: boolean; kind?: Notice['kind'] }): number {
    const now = Date.now();
    let changed = 0;
    for (const x of this.items) {
      if (x.read) continue;
      const hit = sel.all || sel.ids?.includes(x.id) || (!!sel.threadId && x.threadId === sel.threadId);
      if (!hit || (sel.kind && x.kind !== sel.kind)) continue;
      x.read = now;
      delete x.held;
      changed++;
    }
    if (changed) { this.save(); this.hooks.changed?.(this.items); }
    return changed;
  }

  /** Quiet hours over: push what was held as one digest (or the one notice itself). Exposed for tests. */
  tick(now = Date.now()) {
    if (this.quiet(now) || !this.items.some((x) => x.held)) return;
    const waiting = this.items.filter((x) => x.held && !x.read);
    for (const x of this.items) delete x.held;
    this.save();
    if (!waiting.length) return;
    if (waiting.length === 1) {
      const n = waiting[0];
      this.push({ title: pushTitle(n.title), body: n.body, kind: n.kind, link: this.hooks.link?.(n.threadId), data: { id: n.id, kind: n.kind, threadId: n.threadId } }, this.channels(n));
      return;
    }
    const lines = waiting.slice(-8).map((x) => `• ${x.title}`);
    if (waiting.length > 8) lines.unshift(`…and ${waiting.length - 8} more`);
    this.push({
      title: `Ankr: ${waiting.length} updates waiting`, body: lines.join('\n'), kind: 'digest', link: this.hooks.link?.(),
      data: { digest: waiting.map((x) => x.id) },
    }, this.channels({ kind: 'result' }));
  }
}
