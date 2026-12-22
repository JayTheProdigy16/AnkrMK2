import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunEvent, Turn } from './types.ts';

export interface Continuation {
  id: string;
  thread: string;
  workspace: string;
  title: string;
  taskId?: string;
  profile?: string;
  tree?: import('./teams.ts').IsolatedTree;
  root?: string;
  engine?: string;
  pool?: 'pilot' | 'light' | 'capable';
  messages: Turn[];
  marks?: import('./compaction.ts').SavedMarks;
  offline: boolean;
  deliverables?: string[];
  interrupted: boolean;
  /** Why it stopped part-way, when it ended that way (stopped, an engine failure); none after a node restart. */
  reason?: string;
  /** Cancelled on purpose (manage_subagents cancel): not continued by itself when its task is dispatched again. */
  cancelled?: boolean;
}
const key = (id: string) => createHash('sha256').update(id).digest('hex');
interface Pending {
  timer?: NodeJS.Timeout;
  queue: Promise<void>;
  tail: string[];
  bytes: number;
  thread: string;
  end: number;
}

/** Keep original sequence positions. Never merge token events under a cursor already issued to clients. */
export class Recovery {
  private entries = new Map<string, Pending>();
  private base: string;
  constructor(root: string) {
    this.base = join(root, '..', 'recovery');
  }
  private dir(thread: string) {
    return join(this.base, key(thread));
  }
  private path(thread: string, id: string) {
    return join(this.dir(thread), key(id) + '.json');
  }

  record(thread: string, id: string, events: RunEvent[], final = false) {
    let p = this.entries.get(id);
    if (!p) {
      p = { queue: Promise.resolve(), tail: [], bytes: 0, thread, end: 0 };
      this.entries.set(id, p);
    }
    const save = () => {
      if (p.timer) clearTimeout(p.timer);
      p.timer = undefined;
      for (; p.end < events.length; p.end++) {
        const line = JSON.stringify(events[p.end]);
        p.tail.push(line);
        p.bytes += Buffer.byteLength(line);
        while (p.tail.length > 8192 || p.bytes > 2_000_000) p.bytes -= Buffer.byteLength(p.tail.shift()!);
      }
      const path = this.path(thread, id);
      const data = '{"end":' + p.end + ',"events":[' + p.tail.join(',') + ']}';
      p.queue = p.queue.then(() => this.atomic(path, data)).catch((e) => console.warn('ankr recovery:', e.message));
      if (final)
        void p.queue.then(() => {
          if (this.entries.get(id) === p) this.entries.delete(id);
        });
    };
    if (final || p.end === 0) save();
    else p.timer ??= setTimeout(save, 2000).unref();
  }

  private async atomic(path: string, data: string) {
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
    const temp = path + '.tmp';
    await writeFile(temp, data, { mode: 0o600 });
    await rename(temp, path);
  }

  checkpoint(raw: Continuation) {
    const p = this.entries.get(raw.id);
    if (!p) return;
    const data = JSON.stringify(raw);
    const path = this.path(raw.thread, raw.id) + '.native';
    p.queue = p.queue
      .then(async () => {
        if (Buffer.byteLength(data) > 12_000_000) await rm(path, { force: true });
        else await this.atomic(path, data);
      })
      .catch((e) => console.warn('ankr worker checkpoint:', e.message));
    return p.queue;
  }

  async restore(thread: string, workspace: string, id: string): Promise<Continuation | undefined> {
    await this.entries.get(id)?.queue;
    try {
      const raw: Continuation = JSON.parse(await readFile(this.path(thread, id) + '.native', 'utf8'));
      if (raw.id === id && raw.thread === thread && raw.workspace === workspace && Array.isArray(raw.messages))
        return raw;
    } catch {
      /* unknown, too large or legacy log */
    }
  }

  /** Is there a conversation checkpoint for this subagent of this chat? (Without reading it.) */
  async has(thread: string, id: string): Promise<boolean> {
    await this.entries.get(id)?.queue;
    return access(this.path(thread, id) + '.native').then(
      () => true,
      () => false,
    );
  }

  async forget(thread: string) {
    for (const [id, p] of this.entries)
      if (p.thread === thread) {
        clearTimeout(p.timer);
        this.entries.delete(id);
        await p.queue;
      }
    await rm(this.dir(thread), { recursive: true, force: true });
  }

  async replay(id: string, seen: number): Promise<RunEvent[]> {
    await this.entries.get(id)?.queue;
    for (const dir of await readdir(this.base).catch(() => [])) {
      try {
        const { end, events }: { end: number; events: RunEvent[] } = JSON.parse(
          await readFile(join(this.base, dir, key(id) + '.json'), 'utf8'),
        );
        const first = end - events.length;
        const tail = events.slice(Math.max(0, seen - first));
        if (seen < first)
          tail.unshift({ type: 'notice', text: 'Older events expired. Showing the retained end of the run.' });
        const last = events.at(-1);
        if (last?.type === 'done' || last?.type === 'error') {
          // A reconnect may already have seen every persisted event. Never turn success into a restart error.
          if (!tail.length) tail.push(last);
        } else {
          const message = 'Interrupted by restart. Verify unfinished actions before continuing.';
          const metrics = events.findLast((e) => e.type === 'metrics' && e.runId === id);
          const stats = metrics?.type === 'metrics' ? metrics.stats : undefined;
          if (!events.some((e) => e.type === 'handoff'))
            tail.push({
              type: 'handoff',
              result: {
                status: 'interrupted',
                summary: message,
                findings: [],
                filesChanged: [],
                checksPerformed: [],
                unresolved: ['Pending tool outcomes are unknown.'],
                nextSteps: ['Inspect the workspace before explicitly continuing.'],
                elapsedMs: 0,
                tokensUsed: stats ? stats.prompt + stats.output : 0,
              },
            });
          tail.push({ type: 'error', message });
        }
        return tail;
      } catch {
        /* different conversation */
      }
    }
    return [];
  }
}
