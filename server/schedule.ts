/**
 * Scheduled work: jobs the orchestrator sets up ("every morning at 8, check X"), and the heartbeat,
 * a standing checklist (HEARTBEAT.md) looked at every N minutes that stays quiet unless something
 * needs the user. Each job runs as an ordinary orchestrator run in its own chat (thread
 * `sched-<id>`), so it has subagents, SSH and memory, and the user can open the chat and reply.
 *
 * Times are this machine's local time. Nothing fires while the machine sleeps or Ankr is off; a job
 * that came due meanwhile runs once when it is back (a catch-up), not once per missed time.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Job, JobRun, When } from './types.ts';

export type { Job, JobRun, When };

const RUNS_KEPT = 20;
/** A heartbeat failure that hasn't changed is reported again after this long. */
const REMIND_MS = 12 * 3600_000;
/** Due by more than this when noticed: the machine was asleep or Ankr was off. */
const LATE_MS = 3 * 60_000;
const TICK_MS = 20_000;

// ───────── cron ─────────

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MACROS: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };

function field(src: string, min: number, max: number, what: string, names?: string[]): Set<number> {
  const out = new Set<number>();
  const num = (s: string) => {
    if (/^\d+$/.test(s)) return Number(s);
    const index = names?.indexOf(s.toLowerCase()) ?? -1;
    if (index >= 0) return index + min;
    throw new Error(`bad value in ${what}: "${s}"`);
  };
  for (const part of src.split(',')) {
    const [range, stepS, extra] = part.split('/');
    const step = stepS === undefined ? 1 : Number(stepS);
    if (extra !== undefined || (stepS !== undefined && !/^\d+$/.test(stepS)) || !Number.isSafeInteger(step) || step < 1)
      throw new Error(`bad step in ${what}: "${part}"`);
    let lo: number, hi: number;
    if (range === '*') { lo = min; hi = max; }
    else if (range.includes('-')) {
      const [a, b, extra] = range.split('-');
      if (extra !== undefined) throw new Error(`bad range in ${what}: "${part}"`);
      lo = num(a); hi = num(b);
    }
    else { lo = num(range); hi = stepS === undefined ? lo : max; }
    if (lo < min || hi > max || lo > hi) throw new Error(`${what} out of range (${min}-${max}): "${part}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

interface Cron { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domAll: boolean; dowAll: boolean }

export function parseCron(expr: string): Cron {
  const e = MACROS[expr.trim().toLowerCase()] ?? expr.trim();
  const f = e.split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields (minute hour day-of-month month day-of-week), got "${expr}"`);
  const dow = field(f[4], 0, 7, 'day of week', WEEKDAYS);
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { min: field(f[0], 0, 59, 'minute'), hour: field(f[1], 0, 23, 'hour'), dom: field(f[2], 1, 31, 'day of month'), mon: field(f[3], 1, 12, 'month', MONTHS), dow, domAll: f[2] === '*', dowAll: f[4] === '*' };
}

/** The first matching minute after `after` (local time), allowing for leap days across centuries. */
export function nextCron(expr: string, after: number): number {
  const c = parseCron(expr);
  const minute = 60_000;
  const from = new Date(after);
  const d = new Date(after - from.getSeconds() * 1000 - from.getMilliseconds() + minute);
  const limit = after + 8 * 366 * 86_400_000;
  while (d.getTime() < limit) {
    if (!c.mon.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    // Standard cron: when both day fields are restricted, either one matching is enough.
    const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
    const dayOk = c.domAll && c.dowAll ? true : c.domAll ? dowOk : c.dowAll ? domOk : domOk || dowOk;
    if (!dayOk) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    // Move forward in elapsed time so the repeated hour at the autumn clock change is searchable.
    if (!c.hour.has(d.getHours()) || !c.min.has(d.getMinutes())) { d.setTime(d.getTime() + minute); continue; }
    return d.getTime();
  }
  throw new Error(`cron "${expr}" never matches`);
}

const two = (n: number) => String(n).padStart(2, '0');
export const localTime = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };

export function describeWhen(w: When): string {
  if (w.kind === 'every') {
    const every = (n: number, unit: string) => (n === 1 ? `every ${unit}` : `every ${n} ${unit}s`);
    return w.minutes % 1440 === 0 ? every(w.minutes / 1440, 'day') : w.minutes % 60 === 0 ? every(w.minutes / 60, 'hour') : `every ${w.minutes} min`;
  }
  if (w.kind === 'at') return `once at ${localTime(w.time)}`;
  if (w.kind === 'manual') return 'on trigger';
  return `cron "${w.expr}"`;
}

/** "2026-12-12 08:00", "2026-12-12T08:00", or anything Date understands, as local time. */
export function parseAt(s: string): number {
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  let t = Date.parse(s);
  if (m) {
    const [year, month, day, hour, minute, second] = m.slice(1).map((v) => Number(v ?? 0));
    const d = new Date(2000, 0, 1);
    d.setFullYear(year, month - 1, day);
    d.setHours(hour, minute, second, 0);
    t = d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day
      && d.getHours() === hour && d.getMinutes() === minute && d.getSeconds() === second ? d.getTime() : NaN;
  }
  if (!Number.isFinite(t)) throw new Error(`can't read the time "${s}": use "YYYY-MM-DD HH:MM" (local time)`);
  return t;
}

function nextAfter(w: When, after: number): number | null {
  if (w.kind === 'manual') return null;
  if (w.kind === 'every') {
    const next = after + w.minutes * 60_000;
    if (!Number.isInteger(w.minutes) || w.minutes < 1 || !Number.isFinite(new Date(next).getTime()))
      throw new Error('every_minutes must be a whole number of at least 1 within the supported date range');
    return next;
  }
  if (w.kind === 'at') return w.time > after ? w.time : null;
  return nextCron(w.expr, after);
}

function firstRun(w: When, now: number): number | null {
  if (w.kind === 'at') {
    if (!Number.isFinite(new Date(w.time).getTime())) throw new Error('invalid one-off run time');
    if (w.time <= now) throw new Error(`that time (${localTime(w.time)}) has already passed; it is now ${localTime(now)}`);
  }
  return nextAfter(w, now);
}

// ───────── heartbeat file ─────────

export const HEARTBEAT_TEMPLATE = `# Heartbeat

Standing checks Ankr looks at every so often (see "heartbeatMin" in node.json; default every 30 minutes).
It stays quiet unless something needs you. One check per line, starting with "- ". Edit freely;
the agent can add and remove checks too ("keep an eye on …"). Three kinds:

• plain words: the agent checks it (uses the model), e.g. "- nothing unusual in server1's journal"
• "- $ command": a command on this machine; fine while it exits 0, e.g. "- $ systemctl is-active --quiet ankr-backup.timer"
• "- host$ command": the same over SSH, e.g. "- server1$ test $(df --output=pcent / | tail -1 | tr -dc 0-9) -lt 85"

Commands cost no model call: the agent only looks when one fails. Disks on this machine fuller than
"diskWarnPct" (node.json policy, default 90%) are reported the same way, with no line needed.

`;

/** A heartbeat line that is a command probe ("$ cmd" here, "host$ cmd" over SSH), or null for a plain check. */
export function probeOf(item: string): { host?: string; command: string } | null {
  const m = item.match(/^(?:([A-Za-z0-9][\w.-]*)\s*)?\$\s+(.+)$/);
  return m ? { host: m[1], command: m[2].trim() } : null;
}

export function heartbeatItems(text: string): string[] {
  return text.split('\n').map((l) => l.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim() ?? '').filter(Boolean);
}

// ───────── the scheduler ─────────

export interface ScheduleHooks {
  /** Start an orchestrator run for a job; resolves with its final answer (or rejects with the error). */
  start: (job: Job, message: string, runId: string) => Promise<string>;
  /** Run a heartbeat probe: a command here (no host) or over SSH. ok: it exited 0. */
  probe?: (host: string | undefined, command: string) => Promise<{ ok: boolean; output: string }>;
  /** Problems the node sees itself (disks nearly full…), reported by the heartbeat. */
  alerts?: () => string[];
  /** The check-in: whether to look now (`auto`: on its clock, not "run now"), and the prompt to look with. */
  checkin?: (job: Job, auto: boolean) => Promise<{ skip: string } | { prompt: string }>;
  /** Jobs changed (created, ran, finished…): tell the UIs. */
  changed: (jobs: Job[]) => void;
  /** A run began / ended: for the UIs to follow it and notify. */
  began: (job: Job, run: JobRun) => void;
  ended: (job: Job, run: JobRun) => void;
}

export class Schedules {
  private jobs: Job[] = [];
  private timer?: NodeJS.Timeout;
  private heartbeatProbing = false;
  private n = 0;

  private file: string;
  private heartbeatFile: string;
  private heartbeatMin: number;
  private checkInMin: number;
  private hooks: ScheduleHooks;

  /** checkInMin: minutes between check-ins (Ankr looks for something worth bringing up); 0 or unset: none. */
  constructor(file: string, heartbeatFile: string, heartbeatMin: number, hooks: ScheduleHooks, opts: { checkInMin?: number } = {}) {
    this.file = file;
    this.heartbeatFile = heartbeatFile;
    this.heartbeatMin = heartbeatMin;
    this.checkInMin = opts.checkInMin ?? 0;
    this.hooks = hooks;
    try { this.jobs = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet */ }
    // A run that was going when the node stopped never finished.
    for (const j of this.jobs) for (const r of j.runs) if (r.status === 'running') { r.status = 'error'; r.summary = 'interrupted: Ankr stopped during this run'; }
    this.syncHeartbeat();
    this.syncCheckin();
    this.save();
  }

  start() {
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    setTimeout(() => this.tick(), 3000).unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  list(): Job[] { return this.jobs; }
  get(id: string) { return this.jobs.find((j) => j.id === id); }

  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.jobs, null, 1));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { console.error(`[ankrd] saving schedules: ${(e as Error).message}`); }
    this.hooks.changed(this.jobs);
  }

  /** The heartbeat job exists while heartbeatMin > 0; its file is created with a template. */
  private syncHeartbeat() {
    if (!existsSync(this.heartbeatFile)) {
      try { mkdirSync(dirname(this.heartbeatFile), { recursive: true }); writeFileSync(this.heartbeatFile, HEARTBEAT_TEMPLATE); } catch { /* read-only home? */ }
    }
    const hb = this.jobs.find((j) => j.builtin === 'heartbeat');
    if (this.heartbeatMin <= 0) { if (hb) this.jobs = this.jobs.filter((j) => j !== hb); return; }
    const when: When = { kind: 'every', minutes: this.heartbeatMin };
    if (hb) { hb.when = when; hb.nextRun ??= Date.now() + this.heartbeatMin * 60_000; return; }
    this.jobs.unshift({
      id: 'heartbeat', title: 'Heartbeat', prompt: '', when, notify: 'problems', threadId: 'sched-heartbeat', workspace: 'main',
      createdAt: Date.now(), nextRun: Date.now() + this.heartbeatMin * 60_000, builtin: 'heartbeat', runs: [],
    });
  }

  /** The check-in job exists while checkInMin > 0 (after the heartbeat in the list). */
  private syncCheckin() {
    const ci = this.jobs.find((j) => j.builtin === 'checkin');
    if (this.checkInMin <= 0) { if (ci) this.jobs = this.jobs.filter((j) => j !== ci); return; }
    const when: When = { kind: 'every', minutes: this.checkInMin };
    if (ci) { ci.when = when; ci.nextRun ??= Date.now() + this.checkInMin * 60_000; return; }
    const at = this.jobs.findIndex((j) => j.builtin === 'heartbeat') + 1;
    this.jobs.splice(at, 0, {
      id: 'checkin', title: 'Check-in', prompt: '', when, notify: 'problems', threadId: 'sched-checkin', workspace: 'main',
      createdAt: Date.now(), nextRun: Date.now() + this.checkInMin * 60_000, builtin: 'checkin', runs: [],
    });
  }

  heartbeat(): string[] {
    try { return heartbeatItems(readFileSync(this.heartbeatFile, 'utf8')); } catch { return []; }
  }

  watch(item: string): string[] {
    const text = existsSync(this.heartbeatFile) ? readFileSync(this.heartbeatFile, 'utf8') : HEARTBEAT_TEMPLATE;
    writeFileSync(this.heartbeatFile, `${text.replace(/\n*$/, '\n')}- ${item.trim().replace(/\n+/g, ' ')}\n`);
    return this.heartbeat();
  }

  /** Remove the check matching `item` (its number in the list, or text it contains). */
  unwatch(item: string): string[] {
    const items = this.heartbeat();
    const i = /^\d+$/.test(item.trim()) ? Number(item) - 1 : items.findIndex((x) => x.toLowerCase().includes(item.trim().toLowerCase()));
    if (i < 0 || i >= items.length) throw new Error(`no heartbeat check matches "${item}"; the checks are:\n${items.map((x, k) => `${k + 1}. ${x}`).join('\n') || '(none)'}`);
    const lines = readFileSync(this.heartbeatFile, 'utf8').split('\n');
    let seen = -1;
    const kept = lines.filter((l) => { if (!/^\s*[-*]\s+\S/.test(l)) return true; seen++; return seen !== i; });
    writeFileSync(this.heartbeatFile, kept.join('\n'));
    return this.heartbeat();
  }

  create(spec: { title: string; prompt: string; when: When; notify?: 'always' | 'problems'; workspace: string; createdIn?: string; deliver?: 'chat' }): Job {
    if (!spec.prompt.trim()) throw new Error('prompt is required: what to do each time, written to stand alone');
    const now = Date.now();
    const nextRun = firstRun(spec.when, now);
    const id = `j${now.toString(36)}${(this.n++).toString(36)}`;
    const job: Job = {
      id, title: spec.title.trim().slice(0, 80) || 'Scheduled job', prompt: spec.prompt.trim(), when: spec.when, notify: spec.notify ?? 'always',
      threadId: `sched-${id}`, workspace: spec.workspace, createdAt: now, nextRun, createdIn: spec.createdIn, runs: [],
      ...(spec.deliver === 'chat' && spec.createdIn ? { deliver: 'chat' as const } : {}),
    };
    this.jobs.push(job);
    this.save();
    return job;
  }

  update(id: string, patch: { title?: string; prompt?: string; when?: When; notify?: 'always' | 'problems'; paused?: boolean; deliver?: 'chat' | 'job' }): Job {
    const j = this.get(id);
    if (!j) throw new Error(`no scheduled job "${id}"`);
    if (j.builtin === 'heartbeat' && (patch.prompt || patch.when)) throw new Error('the heartbeat\'s checks live in HEARTBEAT.md (schedule watch/unwatch); its interval is heartbeatMin in node.json');
    if (j.builtin === 'checkin' && (patch.prompt || patch.when)) throw new Error('the check-in decides for itself what to bring up; its interval is proactive.checkInMin in node.json (pause it to stop it)');
    if (patch.deliver === 'chat' && !j.createdIn) throw new Error('this job was not set up from a chat, so it has none to report into');
    const now = Date.now();
    let nextRun = j.nextRun;
    if (patch.when) nextRun = firstRun(patch.when, now);
    // Resuming: the next time from now, not a burst of everything missed while paused.
    else if (patch.paused === false && nextRun !== null && nextRun < now) nextRun = nextAfter(j.when, now);

    if (patch.title !== undefined) j.title = patch.title.trim().slice(0, 80) || j.title;
    if (patch.prompt !== undefined) j.prompt = patch.prompt.trim() || j.prompt;
    if (patch.notify) j.notify = patch.notify;
    if (patch.when) j.when = patch.when;
    if (patch.deliver === 'chat') j.deliver = 'chat';
    else if (patch.deliver === 'job') delete j.deliver;
    j.nextRun = nextRun;
    if (patch.paused !== undefined) j.paused = patch.paused;
    this.save();
    return j;
  }

  delete(id: string) {
    const j = this.get(id);
    if (!j) throw new Error(`no scheduled job "${id}"`);
    if (j.builtin === 'heartbeat') throw new Error('the heartbeat can\'t be deleted; set "heartbeatMin": 0 in node.json to turn it off, or empty HEARTBEAT.md');
    if (j.builtin) throw new Error('the check-in can\'t be deleted; pause it, or set "proactive": { "checkInMin": 0 } in node.json');
    this.jobs = this.jobs.filter((x) => x !== j);
    this.save();
  }

  /** Check what is due. Exposed for tests. */
  tick(now = Date.now()) {
    for (const j of this.jobs) {
      // Triggers that were waiting when the node stopped.
      if (j.queue?.length && !this.isRunning(j)) { void this.drain(j); continue; }
      if (j.paused || j.nextRun === null || j.nextRun > now) continue;
      const catchUp = now - j.nextRun > LATE_MS ? j.nextRun : undefined;
      try {
        j.nextRun = nextAfter(j.when, now);
      } catch (e) {
        j.paused = true;
        console.error(`[ankrd] paused invalid schedule "${j.title}": ${(e as Error).message}`);
        this.save();
        continue;
      }
      // Still busy with the previous run (or waiting on the user): skip this time.
      if (this.isRunning(j)) { this.save(); continue; }
      void this.run(j, catchUp, undefined, true).catch(() => {});
    }
  }

  isRunning(j: Job): boolean {
    return (j.builtin === 'heartbeat' && this.heartbeatProbing) || j.runs.some((r) => r.status === 'running');
  }

  /** Run a job now (also "run now" from the UI or the agent). `auto`: it came due on its clock. */
  async run(j: Job, catchUpOf?: number, triggered?: string, auto = false): Promise<JobRun | null> {
    if (this.isRunning(j)) throw new Error(`"${j.title}" is already running`);
    let prompt = triggered ?? j.prompt;
    if (j.builtin === 'checkin') {
      // Not every time: the node decides first (quiet hours, the user busy, nothing new), with no model call.
      const plan = await this.hooks.checkin?.(j, auto) ?? { skip: 'no check-in hook' };
      if ('skip' in plan) { this.save(); return null; }
      prompt = plan.prompt;
    }
    if (j.builtin === 'heartbeat') {
      const items = this.heartbeat();
      const probes = items.map(probeOf).filter((p): p is { host?: string; command: string } => !!p);
      const checks = items.filter((x) => !probeOf(x));
      const alerts = this.hooks.alerts?.() ?? [];
      // Command probes first: no model involved unless one fails.
      this.heartbeatProbing = true;
      const results = await Promise.all(probes.map(async (p) => {
        try {
          const r = await this.hooks.probe?.(p.host, p.command) ?? { ok: true, output: '' };
          return { p, r };
        } catch (e) {
          return { p, r: { ok: false, output: e instanceof Error ? e.message : String(e) } };
        }
      }));
      this.heartbeatProbing = false;
      const tripped = [...alerts, ...results.filter((x) => !x.r.ok).map((x) => `${x.p.host ? `on ${x.p.host}: ` : ''}\`${x.p.command}\` failed:\n${x.r.output.trim().slice(0, 1500)}`)];
      // The same failures as last time: say nothing until they change, or for 12 hours (a reminder).
      const key = [...alerts.map((a) => a.replace(/[\d.]+/g, '#')), ...results.filter((x) => !x.r.ok).map((x) => `${x.p.host ?? ''}${x.p.command}`)].sort().join('\n');
      const repeat = !!key && key === j.alertKey && Date.now() - (j.alertAt ?? 0) < REMIND_MS;
      if (key !== j.alertKey || !repeat) { j.alertKey = key || undefined; if (key) j.alertAt = Date.now(); }
      if (repeat && !checks.length) {
        const still: JobRun = { runId: '', at: Date.now(), status: 'quiet', summary: `still failing (reported ${localTime(j.alertAt!)}): ${tripped.map((t) => t.split('\n')[0]).join('; ').slice(0, 200)}` };
        j.runs = [...j.runs, still].slice(-RUNS_KEPT);
        this.save();
        return still;
      }
      // Nothing to watch, or only probes and all of them fine: done, with no model call at all.
      if (!checks.length && !tripped.length) {
        if (!probes.length) { this.save(); return null; }
        const quiet: JobRun = { runId: '', at: Date.now(), status: 'quiet', summary: `${probes.length} command check${probes.length === 1 ? '' : 's'} passed` };
        j.runs = [...j.runs, quiet].slice(-RUNS_KEPT);
        this.save();
        return quiet;
      }
      prompt = [
        tripped.length && !repeat ? `These standing checks FAILED. Find out why (delegate hands-on checks to subagents) and report what is wrong and what you suggest:\n\n${tripped.map((x, i) => `${i + 1}. ${x}`).join('\n\n')}` : '',
        checks.length ? `${tripped.length && !repeat ? 'Also go' : 'Go'} through these standing checks from HEARTBEAT.md. Check each one for real (delegate hands-on checks to subagents, in parallel where they are independent). Report only those that need the user's attention, with what you found and what you suggest.\n\n${checks.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '',
        results.some((x) => x.r.ok) ? `(Command checks that passed: ${results.filter((x) => x.r.ok).map((x) => `${x.p.host ? `${x.p.host}$ ` : '$ '}${x.p.command}`).join('; ')}.)` : '',
      ].filter(Boolean).join('\n\n');
    }
    const at = Date.now();
    const message = [
      `[${triggered !== undefined ? `Triggered run "${j.title}" (sent to Ankr's trigger API)` : `Scheduled job "${j.title}" (${describeWhen(j.when)})`}, run at ${localTime(at)}${catchUpOf ? `: a catch-up run, it was due at ${localTime(catchUpOf)} while this machine was asleep or Ankr was off` : ''}. This is an automated run: nobody is watching it live, so do not ask the user questions; make sensible assumptions and say what you assumed. Do not create, change or delete scheduled jobs from here unless the job says so.]`,
      prompt,
      j.builtin === 'checkin' || j.deliver === 'chat' ? '' : 'If something needs the user (a decision, a problem to talk through), you may also start a conversation with them about it: reach_out.',
      j.notify === 'problems'
        ? 'Report only what needs the user\'s attention. If everything is fine, reply with exactly "NOTHING TO REPORT" followed by at most one line of detail.'
        : j.deliver === 'chat' ? '' : 'Finish with a short report for the user. It is also sent as a notification, so put the key point in the first line.',
      j.deliver === 'chat'
        ? `Your final reply${j.notify === 'problems' ? ', when there is something to report,' : ''} is posted to the user in the chat this job was set up from, as your own message: write it to them directly (the reminder or follow-up itself), key point first.`
        : '',
    ].filter(Boolean).join('\n\n');
    const runId = `sched${at.toString(36)}${(this.n++).toString(36)}`;
    const run: JobRun = { runId, at, status: 'running', ...(catchUpOf ? { catchUp: true } : {}) };
    j.runs = [...j.runs, run].slice(-RUNS_KEPT);
    this.save();
    this.hooks.began(j, run);
    try {
      const text = await this.hooks.start(j, message, runId);
      const quiet = j.notify === 'problems' && /^\W*NOTHING TO REPORT/i.test(text.trim());
      run.status = quiet ? 'quiet' : j.notify === 'problems' ? 'attention' : 'ok';
      run.summary = text.replace(/^\W*NOTHING TO REPORT\W*/i, '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    } catch (e) {
      run.status = 'error';
      run.summary = (e as Error).message.slice(0, 300);
    }
    this.save();
    this.hooks.ended(j, run);
    if (j.queue?.length) void this.drain(j);
    return run;
  }

  /** Run the next queued trigger of a job. */
  private async drain(j: Job) {
    const next = j.queue?.shift();
    if (next === undefined) return;
    this.save();
    await this.run(j, undefined, next).catch(() => {});
  }

  /**
   * A trigger from outside (POST /api/trigger): run `prompt` now as an automated run in the chat
   * named `name` (created on first use, listed under Scheduled). If that chat is already running, the
   * prompt waits in its queue, which survives restarts.
   */
  trigger(spec: { name: string; prompt: string; workspace: string; notify?: 'always' | 'problems' }): { job: Job; queued: number } {
    if (!spec.prompt.trim()) throw new Error('prompt is required');
    const name = spec.name.trim().slice(0, 60) || 'Inbox';
    const id = `t-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'inbox'}`;
    let j = this.get(id);
    if (!j) {
      j = { id, title: name, prompt: spec.prompt.trim(), when: { kind: 'manual' }, notify: spec.notify ?? 'always', threadId: `sched-${id}`, workspace: spec.workspace, createdAt: Date.now(), nextRun: null, runs: [] };
      this.jobs.push(j);
    }
    if (spec.notify) j.notify = spec.notify;
    j.prompt = spec.prompt.trim();
    if (this.isRunning(j)) {
      j.queue = [...(j.queue ?? []), j.prompt];
      this.save();
      return { job: j, queued: j.queue.length };
    }
    this.save();
    void this.run(j, undefined, j.prompt).catch(() => {});
    return { job: j, queued: 0 };
  }
}
