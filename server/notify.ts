/**
 * Notifications that reach the user with no Ankr window open: a phone push through ntfy, a
 * webhook (Home Assistant, Slack, a script…), and a desktop popup straight from the node. What gets
 * pushed when (quiet hours, "away", the digest) is decided by notices.ts; this file only delivers.
 *
 * node.json "notify": { "ntfy": "https://ntfy.sh/my-topic" | { "url", "token", "when": "away" | "always" },
 *                       "webhook": "https://…", "desktop": "auto" | true | false,
 *                       "quietHours": "22:00-07:00", "link": "https://ankr.my-tailnet.ts.net" }
 * desktop "auto" (default): only while no Ankr window is connected (an open window notifies itself).
 * link: where you open Ankr; a push links to the chat it is about (tap it on the phone, click the popup).
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';

export interface NotifyConfig {
  ntfy?: string | { url: string; token?: string; when?: 'away' | 'always' };
  webhook?: string;
  desktop?: 'auto' | boolean;
  /** Local time span ("22:00-07:00") when only urgent pushes go out; the rest wait for a digest. */
  quietHours?: string;
  /** Ankr's address as the phone (or this machine's browser) reaches it, for links in pushes. */
  link?: string;
}

export interface Push {
  title: string;
  body: string;
  /** high: something needs the user (a problem found, a failure). */
  urgent?: boolean;
  /** What it is (ntfy shows a matching icon). */
  kind?: 'message' | 'result' | 'question' | 'alert' | 'digest';
  /** Opened when the push is tapped or clicked. */
  link?: string;
  /** Extra fields for the webhook. */
  data?: Record<string, unknown>;
}
/** The old name. */
export type Notice = Push;

/** Which channels a push may use (each still needs to be configured). */
export interface Channels { ntfy?: boolean; webhook?: boolean; desktop?: boolean }

const TIMEOUT_MS = 10_000;
const TAGS: Record<NonNullable<Push['kind']>, string> = { message: 'speech_balloon', result: 'robot', question: 'question', alert: 'warning', digest: 'inbox_tray' };

async function post(url: string, body: string, headers: Record<string, string>) {
  const r = await fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

// ───────── desktop popups ─────────

/** Popups with a link, by notification id, until clicked or closed (an hour at most). */
const clickable = new Map<number, { link: string; until: number }>();
let monitor: ChildProcess | undefined;

/** Listen for clicks on our popups (ActionInvoked) while any is waiting; open its link. */
function watchClicks() {
  if (monitor) return;
  try {
    monitor = spawn('gdbus', ['monitor', '--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications'], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return; }
  monitor.on('error', () => { monitor = undefined; });
  monitor.on('exit', () => { monitor = undefined; });
  let buf = '';
  monitor.stdout?.on('data', (d: Buffer) => {
    buf += d.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const l of lines) {
      const m = l.match(/\.(ActionInvoked|NotificationClosed) \(uint32 (\d+), (?:'([^']*)'|uint32 \d+)\)/);
      if (!m) continue;
      const id = Number(m[2]);
      const c = clickable.get(id);
      if (!c) continue;
      if (m[1] === 'ActionInvoked') execFile('xdg-open', [c.link], { timeout: TIMEOUT_MS }, () => {});
      clickable.delete(id);
    }
    const now = Date.now();
    for (const [id, c] of clickable) if (c.until < now) clickable.delete(id);
    if (!clickable.size) monitor?.kill();
  });
}

/** A desktop popup through the session's notification service (works on KDE, GNOME, …); clicking it opens n.link. */
function desktop(n: Push): Promise<void> {
  const actions = n.link ? ['2', 'default', 'Open'] : ['0'];
  return new Promise((resolve, reject) => {
    // '--': a body or title starting with '-' (a markdown bullet) must not be read as an option.
    execFile('busctl', ['--user', 'call', '--', 'org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Notify',
      'susssasa{sv}i', 'Ankr', '0', '', n.title, n.body.slice(0, 400), ...actions, '1', 'urgency', 'y', n.urgent ? '2' : '1', n.urgent ? '0' : '10000'],
    { timeout: TIMEOUT_MS }, (e, out) => {
      if (e) return reject(e);
      const id = Number(String(out).match(/u (\d+)/)?.[1]);
      if (n.link && id) { clickable.set(id, { link: n.link, until: Date.now() + 3600_000 }); watchClicks(); }
      resolve();
    });
  });
}

/**
 * Send `n` everywhere configured. `channels` narrows that (notices.ts decides: quiet hours, away);
 * without it every configured channel is used, and the desktop by its "auto" rule.
 * Never throws: failures are logged and returned.
 */
export async function notify(cfg: NotifyConfig | undefined, n: Push, uiConnected: boolean, channels?: Channels): Promise<string[]> {
  const jobs: Promise<void>[] = [];
  const names: string[] = [];
  if (cfg?.ntfy && (channels?.ntfy ?? true)) {
    const { url, token } = typeof cfg.ntfy === 'string' ? { url: cfg.ntfy, token: undefined } : cfg.ntfy;
    // ntfy headers must be latin-1: keep the title plain and put the rest in the body.
    const title = n.title.replace(/[^\x20-\x7e]/g, '').trim() || 'Ankr';
    // A phone can't open this machine's loopback address: such links are for desktop popups only.
    const link = n.link && /^https?:\/\/[\x21-\x7e]+$/.test(n.link) && !/^https?:\/\/(127\.|localhost\b|\[::1\])/.test(n.link) ? n.link : undefined;
    jobs.push(post(url, n.body || n.title, {
      Title: title,
      Priority: n.urgent ? 'high' : n.kind === 'digest' ? 'low' : 'default',
      Tags: n.urgent && n.kind !== 'question' ? 'warning' : TAGS[n.kind ?? 'result'],
      ...(link ? { Click: link, Actions: `view, Open in Ankr, ${link}` } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }));
    names.push('ntfy');
  }
  if (cfg?.webhook && (channels?.webhook ?? true)) {
    jobs.push(post(cfg.webhook, JSON.stringify({ title: n.title, body: n.body, urgent: !!n.urgent, kind: n.kind, link: n.link, at: new Date().toISOString(), ...n.data }), { 'Content-Type': 'application/json' }));
    names.push('webhook');
  }
  const wantDesktop = cfg?.desktop ?? 'auto';
  const desk = channels ? channels.desktop && wantDesktop !== false : wantDesktop === true || (wantDesktop === 'auto' && !uiConnected);
  if (desk) { jobs.push(desktop(n)); names.push('desktop'); }
  const results = await Promise.allSettled(jobs);
  const failed = results.map((r, i) => (r.status === 'rejected' ? `${names[i]}: ${(r.reason as Error)?.message ?? r.reason}` : '')).filter(Boolean);
  for (const f of failed) console.error(`[ankrd] notification via ${f}`);
  return failed;
}
