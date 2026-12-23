import { createHash } from 'node:crypto';

export interface PerformancePolicy {
  maxTurns?: number;
  maxOutputTokens?: number;
  maxUncachedTokens?: number;
  maxWorkers?: number;
  offline?: boolean;
  unattended?: boolean;
  adaptiveReasoning?: boolean;
  /** reasoning_effort for steps right after a desktop tool call (default low), where the engine takes it. */
  desktopEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  adaptiveScheduling?: boolean;
  deferredTools?: boolean;
  loopGuard?: boolean;
  teams?: boolean;
  teamPresets?: Record<string, Record<string, string>>;
  profiles?: Record<string, import('./teams.ts').Profile>;
  journal?: boolean;
}

/** Read-only checks in a row, after a file edit, before the agent is told to stop checking and change something. */
export const STALL_CHECKS = 12;
export const STALL_NOTE = `[${STALL_CHECKS} read-only checks since your last edit. Stop checking. Make the next change, or write one script that checks every requirement and run it after each change.]`;

/** Shell segments that only look at the clock or wait: left out when comparing commands. */
const VOLATILE = /^(?:(?:[A-Z_]+=\S*\s+)*date\b.*|sleep\s+[\d.]+[smh]?|pwd|clear|true|:)$/;

/**
 * Split a command at its top-level separators (;, &&, ||, |, newlines), outside quotes. Runs of
 * whitespace outside quotes become one space; inside quotes it is kept, since there it matters.
 */
function segments(command: string): { text: string; sep: string }[] {
  const out: { text: string; sep: string }[] = [];
  let cur = '', quote = '';
  const push = (sep: string) => { out.push({ text: cur.trim(), sep }); cur = ''; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) { cur += ch + command[++i]; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { push(two); i++; continue; }
    if (ch === ';' || ch === '\n') { push(';'); continue; }
    if (ch === '|') { push('|'); continue; }
    if (/\s/.test(ch)) { if (!cur.endsWith(' ')) cur += ' '; continue; }
    cur += ch;
  }
  push('');
  return out.filter((s) => s.text);
}

/**
 * A command's identity for the loop breaker: whitespace and separators normalized, a leading
 * `command `/`env ` dropped, and segments that only read the clock or wait (`date -u; …`,
 * `… && sleep 2`) left out unless piped, so a changing timestamp does not make a repeat look new.
 */
export function commandKey(command: string): string | undefined {
  const segs = segments(command.trim());
  const kept = segs.filter((s, i) => !(VOLATILE.test(s.text) && s.sep !== '|' && segs[i - 1]?.sep !== '|'));
  const key = kept.map((s, i) => s.text.replace(/^(?:command |env )/, '') + (i < kept.length - 1 ? ` ${s.sep === '' ? ';' : s.sep} ` : '')).join('');
  return key || undefined;
}

/** Text with dates, clock times and durations masked, so two runs that differ only in those compare equal. */
export function maskVolatile(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, '#date')
    .replace(/\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? (?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d+|\d+ (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}) \d{2}:\d{2}:\d{2}(?: [A-Z]{2,5})?(?: \d{4})?/g, '#date')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '#clock')
    .replace(/\b\d{9,13}\b/g, '#epoch')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|s|sec|secs|seconds)\b/g, '#time');
}

/** Commands that write files (or install, move, delete): a change, not a check. A heuristic: when unsure, a change. */
const WRITES = /(?:^|[^<>&\d])>(?!&)|\btee\b|\bsed\s+(?:-\w*\s+)*-i|\bperl\s+-\w*i|\b(?:mv|cp|rm|rmdir|mkdir|touch|ln|chmod|chown|patch|truncate|dd|install|rsync|unzip|tar)\b|\bgit\s+(?:checkout|apply|reset|restore|stash|commit|am|merge|rebase|mv|rm|switch|clean|pull|clone)\b|\b(?:npm|pnpm|yarn|pip3?|cargo|go)\s+(?:i|install|add|ci|remove|uninstall|update|build|run|get)\b|\b(?:writeFile|appendFile|writeFileSync|appendFileSync|createWriteStream|write_text|write_bytes|rename|unlink|mkdirSync|rmSync|copyFile)\b|\bopen\([^)]*['"][wax]/;

/** Is this call a look at the workspace (read, search, list, test, probe) rather than a change to it? */
export function readOnlyCall(name: string, a: Record<string, any>): boolean {
  if (/^(read_file|list_files|search_code|find_symbol|validate_file|git_status|git_diff|run_tests|read_process)$/.test(name)) return true;
  if (name === 'workspace_history') return a.action !== 'restore';
  if (name !== 'run_command' || typeof a.command !== 'string') return false;
  const c = a.command.replace(/\d?>&\d|&?>>?\s*\/dev\/null|\d>>?\s*\/dev\/null/g, '');
  return !WRITES.test(c);
}

export class RunStats {
  started = Date.now();
  turns = 0;
  prompt = 0;
  cached = 0;
  output = 0;
  queueMs = 0;
  firstTokenMs = 0;
  generationMs = 0;
  migrations = 0;
  migrationUncached = 0;
  migrationFirstTokenMs = 0;
  failures = 0;
  tools = 0;
  redundant = 0;
  idle = 0;
  firstEditMs?: number;
  firstCheckMs?: number;
  firstArtifactMs?: number;
  files = new Set<string>();
  checks: string[] = [];
  findings: string[] = [];
  engine = '';
  stepMs = 15000;
  private recent: string[] = [];
  private repeats = new Map<string, { output: string; count: number; until: number }>();
  private fingerprint(name: string, args: Record<string, any>) {
    if (name !== 'run_command' || typeof args.command !== 'string') return;
    return commandKey(args.command);
  }
  /** Read-only checks since the last file change (counted once the run has changed a file), and whether this streak was told. */
  private looks = 0;
  private edited = false;
  private stallTold = false;
  private seen = new Set<string>();
  private badHosts = new Map<string, number>();
  private before = 0;
  private progress = 0;
  private messages = new Map<string, number[]>();
  private polls = 0;
  private stalls = 0;

  request(engine: string, queue: number, ttft: number, elapsed: number, input: number, cached: number, output: number) {
    this.turns++;
    this.queueMs += queue;
    this.firstTokenMs += ttft;
    this.generationMs += Math.max(0, elapsed - ttft);
    this.prompt += input;
    this.cached += cached;
    this.output += output;
    if (this.engine && this.engine !== engine) {
      this.migrations++;
      this.migrationUncached += Math.max(0, input - cached);
      this.migrationFirstTokenMs += ttft;
    }
    this.engine = engine;
    this.stepMs = Math.max(1000, Math.round(0.75 * this.stepMs + 0.25 * (queue + elapsed)));
  }

  summary() {
    const {
      started,
      turns,
      prompt,
      cached,
      output,
      queueMs,
      firstTokenMs,
      generationMs,
      migrations,
      failures,
      tools,
      redundant,
      idle,
      firstEditMs,
      firstCheckMs,
      firstArtifactMs,
      engine,
    } = this;
    return {
      started,
      turns,
      prompt,
      cached,
      output,
      queueMs,
      firstTokenMs,
      generationMs,
      migrations,
      migrationUncached: this.migrationUncached,
      migrationFirstTokenMs: this.migrationFirstTokenMs,
      failures,
      tools,
      redundant,
      idle,
      firstEditMs,
      firstCheckMs,
      firstArtifactMs,
      engine,
    };
  }

  reset() {
    this.stalls = this.polls = 0;
    this.recent = [];
    this.repeats.clear();
    this.messages.clear();
    this.badHosts.clear();
    this.progress++;
  }

  private host(url: string) {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  }
  guard(name: string, a: Record<string, any>, now = Date.now()) {
    const command = this.fingerprint(name, a);
    const repeat = command && this.repeats.get(command);
    if (repeat && repeat.until > this.tools)
      return 'This command repeatedly produced the same result. Use the evidence above or change approach.';
    if (name === 'fetch_url' && (this.badHosts.get(this.host(a.url)) ?? 0) >= 3)
      return 'Three failed requests to this host. Use a different source or existing evidence.';
    if (name === 'manage_subagents') {
      if (a.action === 'list' && ++this.polls > 2) return 'Worker reports arrive automatically. Wait for a report.';
      if (a.action === 'send') {
        const times = (this.messages.get(a.id) ?? []).filter((t) => now - t < 45000);
        if (times.length >= 3) return 'Too many messages to this worker. Wait for its report before sending more.';
        this.messages.set(a.id, [...times, now]);
      }
    }
  }

  record(name: string, args: Record<string, any>, output: string, error: boolean) {
    this.tools++;
    if (error) this.failures++;
    if (name === 'fetch_url') {
      const host = this.host(args.url);
      if (host) this.badHosts.set(host, error ? (this.badHosts.get(host) ?? 0) + 1 : 0);
    }
    const edit = /^(write_file|edit_file|apply_patch)$/.test(name);
    const check =
      name === 'validate_file' ||
      name === 'run_tests' ||
      (name === 'run_command' && /\b(test|pytest|vitest|tsc|build|check)\b/.test(args.command));
    if (check) {
      this.checks.push((error ? 'failed ' : 'passed ') + String(args.command ?? args.path ?? name).slice(0, 180));
      if (!error) this.firstCheckMs ??= Date.now() - this.started;
    }
    if (!error && edit) {
      this.firstEditMs ??= Date.now() - this.started;
      if (args.path) this.files.add(args.path);
      for (const item of Array.isArray(args.edits) ? args.edits : []) if (item?.path) this.files.add(item.path);
    }
    // Compare what the action learned. A different URL, timestamp or worker step count alone is not progress.
    const administrative = /^(manage_subagents|update_task|set_tasks|add_tasks|message_worker)$/.test(name);
    const normalized = maskVolatile(output
      .split('\n\n[Same call, same output')[0])
      .replace(/\b\d+ steps?\b/g, 'steps')
      .replace(/\s+/g, ' ')
      .trim();
    const key = name + ':' + createHash('sha1').update(normalized).digest('hex');
    const command = this.fingerprint(name, args);
    if (command && !error) {
      const previous = this.repeats.get(command);
      const count = previous?.output === key ? previous.count + 1 : 1;
      this.repeats.set(command, { output: key, count, until: count >= 3 ? this.tools + 4 : 0 });
      if (this.repeats.size > 32) this.repeats.delete(this.repeats.keys().next().value!);
    }
    if (edit && !error) this.repeats.clear();
    const duplicate = this.recent.includes(key) || /^File unchanged since/.test(output);
    this.recent = [...this.recent.slice(-15), key];
    if (duplicate) this.redundant++;
    if (error || administrative || (duplicate && !edit)) return;
    if (edit || check || name === 'spawn_subagent' || !this.seen.has(key)) {
      this.progress++;
      this.seen.add(key);
      if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value!);
      if (args.path && !edit)
        this.findings = [...this.findings.slice(-7), name + ' ' + String(args.path).slice(0, 160)];
    }
  }

  /**
   * Count one call toward the stall guard: a change resets the streak; a read-only check after the
   * run's first change extends it. True once per streak, when it reaches STALL_CHECKS.
   */
  stalled(name: string, args: Record<string, any>, changed: boolean): boolean {
    if (changed) { this.edited = true; this.looks = 0; this.stallTold = false; return false; }
    if (!this.edited || !readOnlyCall(name, args)) return false;
    if (++this.looks < STALL_CHECKS || this.stallTold) return false;
    this.stallTold = true;
    return true;
  }

  afterStep(waiting: boolean) {
    if (this.before !== this.progress) {
      this.before = this.progress;
      this.stalls = 0;
      return;
    }
    this.idle++;
    this.stalls++;
    if (waiting && this.stalls >= 2) return 'wait';
    if (this.stalls >= 12) return 'stop';
    if (this.stalls === 3) return 'replan';
  }

  fallback(reason: string) {
    return [
      'Incomplete — ' + reason,
      this.files.size && 'Files written (check current state) — ' + [...this.files].join(', '),
      ...this.checks.slice(-5),
      ...this.findings.slice(-4),
      'Inspect the workspace and rerun outstanding checks before continuing.',
    ]
      .filter(Boolean)
      .join('\n');
  }
}

/** Reservations are made synchronously immediately before inference, including concurrent siblings. */
export class TeamBudget {
  turns = 0;
  output = 0;
  uncached = 0;
  reserved = 0;
  pendingInput = 0;
  reserve(policy: PerformancePolicy, input: number, requested: number, concurrent: number) {
    const remaining = (policy.maxOutputTokens ?? Infinity) - this.output - this.reserved;
    const max = Math.floor(Math.min(requested, Math.ceil(remaining / Math.max(1, concurrent))));
    if (
      max < 1 ||
      this.turns >= (policy.maxTurns ?? Infinity) ||
      this.uncached + this.pendingInput + input > (policy.maxUncachedTokens ?? Infinity)
    )
      throw new Error('Shared inference budget exhausted');
    this.turns++;
    this.reserved += max;
    this.pendingInput += input;
    let settled = false;
    return {
      max,
      settle: (output: number, uncached: number) => {
        if (settled) return;
        settled = true;
        this.reserved -= max;
        this.pendingInput -= input;
        this.output += output;
        this.uncached += uncached;
      },
    };
  }
}

export class WorkerQueue {
  active = 0;
  private queue: Array<{ start: () => void; priority: () => number; eligible: () => boolean }> = [];
  constructor(limit: number) {
    this.limit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 8;
  }
  private limit: number;
  drain() {
    this.queue.sort((a, b) => b.priority() - a.priority());
    while (this.active < this.limit) {
      const i = this.queue.findIndex((entry) => entry.eligible());
      if (i < 0) break;
      this.queue.splice(i, 1)[0].start();
    }
  }
  acquire(signal: AbortSignal, priority: () => number, eligible = () => true) {
    return new Promise<() => void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => {
        this.queue = this.queue.filter((x) => x !== entry);
        reject(new Error('stopped'));
      };
      const entry = {
        priority,
        eligible,
        start: () => {
          signal.removeEventListener('abort', abort);
          this.active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.active--;
            this.drain();
          });
        },
      };
      signal.addEventListener('abort', abort, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }
}
