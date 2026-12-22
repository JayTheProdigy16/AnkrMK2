/**
 * External coding agents (Claude Code, Codex CLI) as Ankr workers. The orchestrator hands one a
 * task like any subagent; it runs headless in a directory, its stream is mapped onto RunEvents
 * (steps, tool calls, text) so its conversation shows in the UI, and its final message is the
 * report. A follow-up (QC revision, orchestrator message) resumes the same session.
 *
 * They don't use this node's model slots, so they add parallel capacity; each has its own cap on
 * concurrent sessions (their providers rate-limit).
 */
import { spawn, execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import type { RunEvent } from './types.ts';

export type WorkerId = 'claude' | 'codex';
export const WORKER_IDS: WorkerId[] = ['claude', 'codex'];

export interface WorkerConfig {
  /** false: never offer it. Default: offered when the binary is installed and signed in. */
  enabled?: boolean;
  /** Binary name or path (default "claude" / "codex"). */
  bin?: string;
  model?: string;
  /** Claude Code --max-turns (default: unlimited; the timeout bounds it). */
  maxTurns?: number;
  /** Wall-clock limit per session pass, minutes (default 60). */
  timeoutMin?: number;
  /** Sessions of this worker at once (default 3); more wait their turn. */
  maxConcurrent?: number;
  /** Extra command-line arguments. */
  args?: string[];
}

export interface WorkerStatus { id: WorkerId; available: boolean; why?: string; running: number; max: number; model?: string }

/** Why a session could not do its work: out of quota (until when, if known) or signed out. */
export interface WorkerBlock { kind: 'rate_limit' | 'auth'; until?: number; message: string }

export interface WorkerResult { text: string; session?: string; error?: string; turns?: number; costUsd?: number; blocked?: WorkerBlock }

const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const RATE_RE = /usage limit|rate[ -]?limit|hit your limit|limit reached|too many requests|\b429\b|quota/i;
const AUTH_RE = /invalid api key|please run \/login|\/login|oauth token (has )?expired|token expired|authentication[_ ]error|\b401\b|unauthori[sz]ed|not logged in|log ?in again|credentials/i;

/** "try again in 5m" / "in 30 seconds" / "resets in 2h" → a time, if the message says. */
function retryAt(msg: string): number | undefined {
  const m = msg.match(/(?:try again|retry|resets?)\s+in\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i);
  if (!m) return undefined;
  const n = Number(m[1]), u = m[2][0].toLowerCase();
  return Date.now() + n * (u === 'h' ? 3600_000 : u === 'm' ? 60_000 : 1000);
}

const LABEL: Record<WorkerId, string> = { claude: 'Claude Code', codex: 'Codex' };
export const workerLabel = (id: WorkerId) => LABEL[id];

/** Instructions every worker gets on top of its own system prompt. */
const BRIEF = `You are a worker for Ankr, an orchestrator agent, running headless: nobody can answer questions mid-task, so make sensible assumptions, state them, and finish the job.
Do the task completely, verify it (build, run the tests, check the result), and end with a compact report for the orchestrator: what you changed (file paths), how you verified it, and anything unresolved or assumed. The report is your final message; keep it under 300 words.
If you truly cannot continue without a decision or information only the user has (a choice between materially different approaches, a credential, anything destructive or irreversible that the task did not clearly ask for), stop there and end your final message with one line that starts with "QUESTION:", followed by the question and the options if there are clear ones. You will be resumed in this same session with the answer. Do not ask about anything you can sensibly decide yourself.`;

/** Claude Code tools that would outlive a headless worker or reach outside it. */
const CLAUDE_DENY = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'RemoteTrigger', 'PushNotification'];

/** Our own session's markers must not leak into a child Claude Code (it would think it is nested in ours). */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT' || k.startsWith('CLAUDE_CODE_') || k.startsWith('CODEX_SANDBOX')) delete env[k];
  }
  return env;
}

const sh = (bin: string, args: string[], timeout = 10_000) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(bin, args, { timeout, env: cleanEnv() }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, out: `${stdout}${stderr}` });
  });
});

const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : x?.type === 'text' ? x.text : x?.type === 'image' ? '[image]' : '')).join('');
  return c == null ? '' : JSON.stringify(c);
};

export class Workers {
  private cfg: Record<string, WorkerConfig>;
  private state = new Map<WorkerId, { available: boolean; why?: string; running: number; queue: (() => void)[]; limitedUntil?: number }>();
  private sandboxOff: boolean;

  constructor(cfg: Record<string, WorkerConfig> | undefined, sandboxOff: boolean) {
    this.cfg = cfg ?? {};
    this.sandboxOff = sandboxOff;
    for (const id of WORKER_IDS) this.state.set(id, { available: false, why: 'not checked yet', running: 0, queue: [] });
    void this.detect();
    // Sign-ins change (the user logs in later): look again now and then.
    setInterval(() => void this.detect(), 10 * 60_000).unref();
  }

  private conf(id: WorkerId): WorkerConfig { return this.cfg[id] ?? {}; }
  private bin(id: WorkerId) { return this.conf(id).bin ?? id; }
  private max(id: WorkerId) { return Math.max(1, this.conf(id).maxConcurrent ?? 3); }

  /** Which workers are installed and signed in. */
  async detect() {
    await Promise.all(WORKER_IDS.map(async (id) => {
      const s = this.state.get(id)!;
      const set = (available: boolean, why?: string) => { s.available = available; s.why = why; };
      if (this.conf(id).enabled === false) return set(false, 'disabled in node.json');
      const v = await sh(this.bin(id), ['--version']);
      if (v.code !== 0) return set(false, `${this.bin(id)} is not installed (or not on PATH)`);
      if (id === 'codex') {
        const st = await sh(this.bin(id), ['login', 'status']);
        if (st.code !== 0 || /not logged in/i.test(st.out)) return set(false, 'not signed in: the user must run `codex login` once');
      }
      if (id === 'claude') {
        const st = await sh(this.bin(id), ['auth', 'status']);
        if (/not (logged|signed) in|"loggedIn":\s*false/i.test(st.out)) return set(false, 'not signed in: the user must run `claude` once and log in');
      }
      set(true);
    }));
  }

  status(): WorkerStatus[] {
    return WORKER_IDS.map((id) => ({ id, ...this.available(id), running: this.state.get(id)!.running, max: this.max(id), model: this.conf(id).model }));
  }

  /** Usable now? Unavailable while signed out, missing, disabled, or rate-limited (until the reset). */
  available(id: WorkerId): { available: boolean; why?: string } {
    const s = this.state.get(id)!;
    if (s.limitedUntil && Date.now() < s.limitedUntil) return { available: false, why: `rate-limited until ${hhmm(s.limitedUntil)}` };
    return { available: s.available, why: s.why };
  }

  /** Turn a failed session's text into a block (and remember it), or nothing if it was another kind of failure. */
  private block(id: WorkerId, msg: string, until?: number): WorkerBlock | undefined {
    const s = this.state.get(id)!;
    if (until || RATE_RE.test(msg)) {
      const t = until ?? retryAt(msg) ?? Date.now() + 15 * 60_000;
      s.limitedUntil = t;
      return { kind: 'rate_limit', until: t, message: `${LABEL[id]} hit its usage limit; it is rate-limited until about ${hhmm(t)}.` };
    }
    if (AUTH_RE.test(msg)) {
      s.available = false;
      s.why = `signed out: the user must run \`${id === 'codex' ? 'codex login' : 'claude'}\` and log in again`;
      return { kind: 'auth', message: `${LABEL[id]} is signed out: the user must run \`${id === 'codex' ? 'codex login' : 'claude'}\` and log in again.` };
    }
    return undefined;
  }

  private async slot(id: WorkerId, signal: AbortSignal, onWait: () => void): Promise<() => void> {
    const s = this.state.get(id)!;
    if (s.running >= this.max(id)) {
      onWait();
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal.removeEventListener('abort', stop); resolve(); };
        const stop = () => { s.queue = s.queue.filter((f) => f !== go); reject(new Error('stopped')); };
        s.queue.push(go);
        signal.addEventListener('abort', stop, { once: true });
      });
    }
    s.running++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.running--;
      s.queue.shift()?.();
    };
  }

  /**
   * One pass of a worker session: a new session with `prompt`, or, with `session`, a follow-up in
   * that session. Events stream to `emit`; resolves with the final message.
   */
  async run(id: WorkerId, opts: { prompt: string; cwd: string; session?: string; signal: AbortSignal; emit: (e: RunEvent) => void }): Promise<WorkerResult> {
    const s = this.state.get(id)!;
    const ok = this.available(id);
    if (!ok.available) throw new Error(`${LABEL[id]} is unavailable: ${ok.why}`);
    if (!existsSync(opts.cwd) || !statSync(opts.cwd).isDirectory()) throw new Error(`working directory does not exist: ${opts.cwd}`);
    const release = await this.slot(id, opts.signal, () => opts.emit({ type: 'queued', position: s.queue.length + 1, reason: `${LABEL[id]} is at its limit of ${this.max(id)} sessions` }));
    try {
      return await (id === 'claude' ? this.claude(opts) : this.codex(opts));
    } finally {
      release();
    }
  }

  /** Spawn, feed the prompt on stdin, hand each JSON line to `line`; kill the process group on abort or timeout. */
  private proc(id: WorkerId, args: string[], opts: { prompt: string; cwd: string; signal: AbortSignal }, line: (j: any) => void): Promise<{ code: number | null; stderr: string; why?: string }> {
    return new Promise((resolve, reject) => {
      if (opts.signal.aborted) return reject(new Error('stopped'));
      const p = spawn(this.bin(id), args, { cwd: opts.cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      let why: string | undefined;
      const kill = (reason: string) => {
        why ??= reason;
        try { process.kill(-p.pid!, 'SIGTERM'); } catch { /* gone */ }
        setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref();
      };
      const onAbort = () => kill('stopped');
      opts.signal.addEventListener('abort', onAbort, { once: true });
      const limit = (this.conf(id).timeoutMin ?? 60) * 60_000;
      const timer = setTimeout(() => kill(`timed out after ${Math.round(limit / 60_000)} min`), limit);
      let buf = '';
      let stderr = '';
      p.stdout.on('data', (d: Buffer) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const l = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!l) continue;
          try { line(JSON.parse(l)); } catch { /* not JSON: a stray log line */ }
        }
      });
      p.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
      p.on('error', (e) => { clearTimeout(timer); opts.signal.removeEventListener('abort', onAbort); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        opts.signal.removeEventListener('abort', onAbort);
        if (buf.trim()) try { line(JSON.parse(buf.trim())); } catch { /* partial */ }
        resolve({ code, stderr, why });
      });
      p.stdin.end(opts.prompt);
    });
  }

  private async claude(opts: { prompt: string; cwd: string; session?: string; signal: AbortSignal; emit: (e: RunEvent) => void }): Promise<WorkerResult> {
    const c = this.conf('claude');
    const args = ['-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', this.sandboxOff ? 'bypassPermissions' : 'acceptEdits',
      '--append-system-prompt', BRIEF, `--disallowedTools=${CLAUDE_DENY.join(',')}`,
      ...(c.model ? ['--model', c.model] : []), ...(c.maxTurns ? ['--max-turns', String(c.maxTurns)] : []),
      ...(opts.session ? ['--resume', opts.session] : []), ...(c.args ?? [])];
    const started = new Map<string, { t0: number; name: string; args: string }>();
    let result: any = null;
    let session = opts.session;
    let last = '';
    let limitedUntil: number | undefined;
    const r = await this.proc('claude', args, opts, (j) => {
      if (j.session_id) session = j.session_id;
      if (j.type === 'system' && j.subtype === 'init') {
        opts.emit({ type: 'notice', text: `${LABEL.claude} ${opts.session ? 'resumed' : 'started'} in ${j.cwd ?? opts.cwd}${j.model ? ` · ${j.model}` : ''}` });
      } else if (j.type === 'assistant' && j.message && !j.parent_tool_use_id) {
        opts.emit({ type: 'start', engine: 'claude-code', model: j.message.model });
        for (const b of j.message.content ?? []) {
          if (b.type === 'text' && b.text) { opts.emit({ type: 'token', text: b.text }); last = b.text; }
          else if (b.type === 'thinking' && b.thinking) opts.emit({ type: 'reasoning', text: b.thinking });
          else if (b.type === 'tool_use') {
            const call = { t0: Date.now(), name: String(b.name), args: JSON.stringify(b.input ?? {}) };
            started.set(b.id, call);
            opts.emit({ type: 'tool', callId: b.id, name: call.name, args: call.args, state: 'running' });
          }
        }
      } else if (j.type === 'user' && j.message && !j.parent_tool_use_id) {
        for (const b of Array.isArray(j.message.content) ? j.message.content : []) {
          if (b.type !== 'tool_result') continue;
          const call = started.get(b.tool_use_id);
          if (!call) continue;
          started.delete(b.tool_use_id);
          opts.emit({ type: 'tool', callId: b.tool_use_id, name: call.name, args: call.args, state: b.is_error ? 'error' : 'done', result: textOf(b.content).slice(0, 20_000), ms: Date.now() - call.t0 });
        }
      } else if (j.type === 'rate_limit_event') {
        const st = j.rate_limit_info?.status;
        if (st && st !== 'allowed' && st !== 'allowed_warning' && j.rate_limit_info.resetsAt) limitedUntil = j.rate_limit_info.resetsAt * 1000;
      } else if (j.type === 'result') {
        result = j;
      }
    });
    if (r.why) throw new Error(`${LABEL.claude} ${r.why}`);
    const failed = !result || result.is_error || (result.subtype && result.subtype !== 'success');
    if (failed) {
      const blocked = this.block('claude', `${result?.result ?? ''}\n${r.stderr}`, limitedUntil);
      if (blocked) return { text: String(result?.result ?? last ?? ''), session, blocked, turns: result?.num_turns, costUsd: result?.total_cost_usd };
    }
    if (!result) throw new Error(`${LABEL.claude} exited (code ${r.code}) without a result${r.stderr.trim() ? `: ${r.stderr.trim().slice(-800)}` : ''}`);
    const text = String(result.result ?? last ?? '');
    const error = result.is_error || (result.subtype && result.subtype !== 'success')
      ? (result.subtype === 'error_max_turns' ? `stopped at its turn limit (${c.maxTurns})` : `ended with ${result.subtype ?? 'an error'}`)
      : undefined;
    return { text, session, error, turns: result.num_turns, costUsd: result.total_cost_usd };
  }

  private async codex(opts: { prompt: string; cwd: string; session?: string; signal: AbortSignal; emit: (e: RunEvent) => void }): Promise<WorkerResult> {
    const c = this.conf('codex');
    const perms = this.sandboxOff ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"'];
    const common = ['--json', '--skip-git-repo-check', ...perms, ...(c.model ? ['-m', c.model] : []), ...(c.args ?? [])];
    // exec has no system-prompt flag: the brief leads the prompt on a new session.
    const args = opts.session ? ['exec', 'resume', ...common, opts.session, '-'] : ['exec', ...common, '-C', opts.cwd, '-'];
    const prompt = opts.session ? opts.prompt : `${BRIEF}\n\n---\n\n${opts.prompt}`;
    const started = new Map<string, number>();
    let session = opts.session;
    let last = '';
    let failure: string | undefined;
    let turns = 0;
    const call = (it: any) => {
      switch (it.type) {
        case 'command_execution': return { name: 'shell', args: { command: it.command }, result: String(it.aggregated_output ?? ''), error: it.exit_code != null && it.exit_code !== 0 };
        case 'file_change': return { name: 'edit', args: { changes: it.changes }, result: (it.changes ?? []).map((x: any) => `${x.kind} ${x.path}`).join('\n'), error: it.status === 'failed' };
        case 'mcp_tool_call': return { name: `${it.server}.${it.tool}`, args: it.arguments ?? {}, result: textOf(it.result?.content ?? it.error ?? ''), error: it.status === 'failed' };
        case 'web_search': return { name: 'web_search', args: { query: it.query }, result: '', error: false };
        default: return null;
      }
    };
    const r = await this.proc('codex', args, { ...opts, prompt }, (j) => {
      if (j.type === 'thread.started' && j.thread_id) {
        session = j.thread_id;
        opts.emit({ type: 'notice', text: `${LABEL.codex} ${opts.session ? 'resumed' : 'started'} in ${opts.cwd}` });
      } else if (j.type === 'turn.started') {
        turns++;
        opts.emit({ type: 'start', engine: 'codex', model: c.model });
      } else if (j.type === 'item.started' || j.type === 'item.updated' || j.type === 'item.completed') {
        const it = j.item ?? {};
        if (it.type === 'agent_message' && j.type === 'item.completed' && it.text) { opts.emit({ type: 'token', text: `${last ? '\n\n' : ''}${it.text}` }); last = it.text; return; }
        if (it.type === 'reasoning' && j.type === 'item.completed' && it.text) { opts.emit({ type: 'reasoning', text: it.text }); return; }
        if (it.type === 'error' && it.message) { opts.emit({ type: 'notice', text: it.message }); return; }
        const t = call(it);
        if (!t || !it.id) return;
        if (!started.has(it.id)) {
          started.set(it.id, Date.now());
          opts.emit({ type: 'tool', callId: it.id, name: t.name, args: JSON.stringify(t.args), state: 'running' });
        }
        if (j.type === 'item.completed') opts.emit({ type: 'tool', callId: it.id, name: t.name, args: JSON.stringify(t.args), state: t.error ? 'error' : 'done', result: t.result.slice(0, 20_000), ms: Date.now() - started.get(it.id)! });
      } else if (j.type === 'turn.failed') {
        failure = j.error?.message ?? 'the turn failed';
      } else if (j.type === 'error') {
        failure = j.message ?? 'error';
      }
    });
    if (r.why) throw new Error(`${LABEL.codex} ${r.why}`);
    if (failure || r.code !== 0) {
      const blocked = this.block('codex', `${failure ?? ''}\n${r.stderr}`);
      if (blocked) return { text: last, session, blocked, turns };
    }
    if (!last && (failure || r.code !== 0)) throw new Error(`${LABEL.codex} failed${failure ? `: ${failure}` : ` (exit ${r.code})`}${r.stderr.trim() ? `: ${r.stderr.trim().slice(-800)}` : ''}`);
    return { text: last, session, error: failure, turns };
  }
}
