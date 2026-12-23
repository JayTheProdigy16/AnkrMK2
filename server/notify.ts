/**
 * Notifications that reach the user with no Ankr window open: a phone push through ntfy, a
 * webhook (Home Assistant, Slack, a script…), and a desktop popup straight from the node. Used for
 * scheduled jobs, the heartbeat and triggered runs that have something to report.
 *
 * node.json "notify": { "ntfy": "https://ntfy.sh/my-topic" | { "url", "token" },
 *                       "webhook": "https://…", "desktop": "auto" | true | false }
 * desktop "auto" (default): only while no Ankr window is connected (an open window notifies itself).
 */
import { execFile } from 'node:child_process';

export interface NotifyConfig {
  ntfy?: string | { url: string; token?: string };
  webhook?: string;
  desktop?: 'auto' | boolean;
}

export interface Notice {
  title: string;
  body: string;
  /** high: something needs the user (a problem found, a failure). */
  urgent?: boolean;
  /** Extra fields for the webhook. */
  data?: Record<string, unknown>;
}

const TIMEOUT_MS = 10_000;

async function post(url: string, body: string, headers: Record<string, string>) {
  const r = await fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

/** A desktop popup through the session's notification service (works on KDE, GNOME, …). */
function desktop(n: Notice): Promise<void> {
  return new Promise((resolve, reject) => {
    // '--': a body or title starting with '-' (a markdown bullet) must not be read as an option.
    execFile('busctl', ['--user', 'call', '--', 'org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Notify',
      'susssasa{sv}i', 'Ankr', '0', '', n.title, n.body.slice(0, 400), '0', '0', n.urgent ? '0' : '10000'],
    { timeout: TIMEOUT_MS }, (e) => (e ? reject(e) : resolve()));
  });
}

/** Send `n` everywhere configured. Never throws: failures are logged and returned. */
export async function notify(cfg: NotifyConfig | undefined, n: Notice, uiConnected: boolean): Promise<string[]> {
  const jobs: Promise<void>[] = [];
  const names: string[] = [];
  if (cfg?.ntfy) {
    const { url, token } = typeof cfg.ntfy === 'string' ? { url: cfg.ntfy, token: undefined } : cfg.ntfy;
    // ntfy headers must be latin-1: keep the title plain and put the rest in the body.
    const title = n.title.replace(/[^\x20-\x7e]/g, '').trim() || 'Ankr';
    jobs.push(post(url, n.body || n.title, { Title: title, Priority: n.urgent ? 'high' : 'default', Tags: n.urgent ? 'warning' : 'robot', ...(token ? { Authorization: `Bearer ${token}` } : {}) }));
    names.push('ntfy');
  }
  if (cfg?.webhook) {
    jobs.push(post(cfg.webhook, JSON.stringify({ title: n.title, body: n.body, urgent: !!n.urgent, at: new Date().toISOString(), ...n.data }), { 'Content-Type': 'application/json' }));
    names.push('webhook');
  }
  const wantDesktop = cfg?.desktop ?? 'auto';
  if (wantDesktop === true || (wantDesktop === 'auto' && !uiConnected)) { jobs.push(desktop(n)); names.push('desktop'); }
  const results = await Promise.allSettled(jobs);
  const failed = results.map((r, i) => (r.status === 'rejected' ? `${names[i]}: ${(r.reason as Error)?.message ?? r.reason}` : '')).filter(Boolean);
  for (const f of failed) console.error(`[ankrd] notification via ${f}`);
  return failed;
}
