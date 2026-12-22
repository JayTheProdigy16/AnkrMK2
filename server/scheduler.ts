/**
 * Admission control. Every LLM request from every pane goes through here, so the node never runs
 * more than its engines can serve, and background/subagent work steps aside when the machine is
 * under pressure (low RAM, hot CPU, or a GPU busy with something that is not ours).
 *
 * Rules, in order:
 *   1. Priority: interactive > subagent > background. Within a class, give each agent
 *      team a turn, using FIFO to break ties. Urgency and fairness boosts are bounded.
 *   2. Capacity: never more in flight on an engine than its lanes (or the configured cap),
 *      counting other clients' requests the engine reports.
 *   3. Budgets: policy.maxActive overall, policy.maxSubagents for non-interactive work, and
 *      policy.interactiveReserve lanes per engine that only interactive requests may take, so a
 *      chat message never waits behind a full engine of subagent streams.
 *   4. Pressure: non-interactive work waits while RAM/CPU/foreign-GPU thresholds are crossed.
 *      Interactive requests skip this gate: the person at the keyboard decides.
 */
import { sameModel, type EngineRegistry, type Engine } from './engines.ts';
import type { ChatRequest, HostInfo, JobInfo, Policy, Priority } from './types.ts';

const RANK: Record<Priority, number> = { interactive: 0, subagent: 1, background: 2 };
/**
 * Model pooling: a pooled request (ChatRequest.pooled) that has waited this long for its own engine
 * (its conversation's, or its pool's) may go to a completely idle engine serving the same model
 * (detected, never assumed). Shorter than a re-prefill would cost is not worth the move.
 */
export const POOL_WAIT_MS = 10_000;
/** How long a conversation waits for its own (busy) engine before a free lane on a same-model engine takes it. */
export const STICKY_MAX_WAIT_MS = 45_000;

/** Lanes non-interactive work may fill on an engine with `limit` lanes: all but the reserve, and always at least one. */
export function laneCap(limit: number, reserve = 1) {
  return Math.max(1, limit - Math.max(0, Math.floor(reserve)));
}
/**
 * A lead (orchestrator) request this close to its run's deadline goes first and takes any free
 * lane: waiting for its own busy engine would cost it its last turn.
 */
export const LAST_TURN_MS = 60_000;
let seq = 0;

/** May a conversation bound to this engine keep using it (see Engine.stickable)? Plain up-and-not-benched for engines without it. */
const stickable = (e: Engine) => (typeof e.stickable === 'function' ? e.stickable() : e.status.state === 'up' && !e.cooling());

type AdmissionRequest = ChatRequest & {
  group?: string;
  urgency?: () => number;
  adaptive?: boolean;
  /** The run's deadline (ms), and whether this is its lead (orchestrator) request. */
  deadline?: number;
  lead?: boolean;
};
interface Job {
  info: JobInfo;
  req: AdmissionRequest;
  reloadTokens: number;
  admit: (e: Engine) => void;
  notify: (position: number, reason?: string) => void;
  lastNote?: string;
}

export class Scheduler {
  private queue: Job[] = [];
  private running = new Map<string, Job & { engine: Engine }>();
  private pressureReasons: string[] = [];
  private lastGroup = new Map<Priority, string>();

  private reg: EngineRegistry;
  policy: Policy;
  private host: () => HostInfo | null;
  /** How long a pooled request waits for its own engine before an idle same-model engine may take it. */
  poolWaitMs = POOL_WAIT_MS;
  /**
   * May a conversation already bound to an engine (its prefix cache is there) move to an idle
   * same-model engine after the pool wait? Off by default: the move re-reads the whole conversation
   * on a cold cache, which over a slow link costs more than waiting for a lane.
   */
  rebalance = false;

  constructor(reg: EngineRegistry, policy: Policy, host: () => HostInfo | null) {
    this.reg = reg;
    this.policy = policy;
    this.host = host;
  }

  /** Wait for a slot. Resolves with the engine to use and a release function; rejects if aborted. */
  acquire(req: AdmissionRequest, signal: AbortSignal, notify: Job['notify']): Promise<{ engine: Engine; job: JobInfo; release: () => void }> {
    // Already stopped: don't queue a job nobody will take off the queue.
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    return new Promise((resolve, reject) => {
      const info: JobInfo = {
        id: `j${(seq++).toString(36)}`, paneId: req.paneId, title: req.title,
        priority: req.priority ?? 'interactive', engineId: req.engine && req.engine !== 'auto' ? req.engine : undefined,
        state: 'queued', enqueuedAt: Date.now(), tokens: 0,
      };
      const job: Job = {
        info, req, notify,
        // No re-prefill penalty for a fresh conversation. Account for tool arguments too.
        reloadTokens: req.prefer && req.adaptive !== false ? Math.ceil(req.messages.reduce((n,m) =>
          n + m.content.length + (m.role === 'assistant' && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
          req.tools?.length ? JSON.stringify(req.tools).length : 0) / 4) : 0,
        admit: (engine) => {
          signal.removeEventListener('abort', onAbort);
          resolve({ engine, job: info, release: () => this.release(info.id) });
        },
      };
      const onAbort = () => {
        this.queue = this.queue.filter((j) => j !== job);
        reject(new Error('aborted'));
        this.tick();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(job);
      this.tick();
    });
  }

  private release(id: string) {
    this.running.delete(id);
    this.tick();
  }

  /** Global reasons non-interactive work is held right now. */
  pressure(): string[] {
    return this.pressureReasons;
  }

  jobs(): JobInfo[] {
    return [...[...this.running.values()].map((j) => j.info), ...this.queue.map((j) => j.info)];
  }

  tick() {
    const p = this.policy;
    const host = this.host();
    const foreignGpus = new Map((host?.gpus ?? []).filter((g) => g.foreign).map((g) => {
      const culprit = g.procs.find((x) => !x.engine)?.name;
      return [g.id, `${g.name} busy${culprit ? ` (${culprit})` : ''}`];
    }));

    const pressure: string[] = [];
    if (host) {
      const ramPct = (100 * host.ram.availMiB) / Math.max(1, host.ram.totalMiB);
      if (ramPct < p.ramFloorPct) pressure.push(`low RAM (${Math.round(ramPct)}% free)`);
      if (host.cpu.util > p.cpuBusyPct) pressure.push(`CPU at ${host.cpu.util}%`);
    }
    this.pressureReasons = [...pressure, ...(p.yieldToForeign ? foreignGpus.values() : [])];

    const ours = new Map<string, number>();
    const oldest = new Map<string, number>();
    let total = 0, background = 0;
    for (const j of this.running.values()) {
      ours.set(j.engine.status.id, (ours.get(j.engine.status.id) ?? 0) + 1);
      if (j.info.startedAt && !oldest.has(j.engine.status.id)) oldest.set(j.engine.status.id, j.info.startedAt);
      total++;
      if (j.info.priority !== 'interactive') background++;
    }

    const now = Date.now();
    const depth = new Map<string, number>();
    const order = new Map<Job, number>();
    for (const j of this.running.values()) {
      if (j.req.group) depth.set(j.req.group, (depth.get(j.req.group) ?? 0) + 1);
    }
    // Rebuild the fair order on each tick so priority changes on queued workers take
    // effect immediately. A 30 s head start wins even under a flood of new conversations.
    const base = (j: Job) => j.info.enqueuedAt - 1000 * Math.max(-10, Math.min(10,
      typeof j.req.urgency === 'function' ? j.req.urgency() : 0));
    this.queue.sort((a,b) => base(a) - base(b));
    for (const job of this.queue) {
      const group = job.req.group;
      let stamp = base(job);
      if (group && job.req.adaptive !== false) {
        const n = depth.get(group) ?? 0;
        stamp += Math.min(8, n) * 1000 + (this.lastGroup.get(job.info.priority) === group ? 1000 : 0);
        depth.set(group, n + 1);
      }
      order.set(job, stamp);
    }
    const urgent = (j: Job) => !!j.req.lead && !!j.req.deadline && j.req.deadline - now < LAST_TURN_MS;
    const classOf = (j: Job) => (urgent(j) ? -1 : RANK[j.info.priority]);
    this.queue.sort((a, b) => classOf(a) - classOf(b) || order.get(a)! - order.get(b)!);
    const still: Job[] = [];
    for (const job of this.queue) {
      const pri = job.info.priority;
      const last = urgent(job);
      const bg = pri !== 'interactive' && !last;
      let reason: string | undefined;

      let candidates = this.reg.list().filter((e) =>
        job.info.engineId ? e.status.id === job.info.engineId : e.status.roles.includes(pri));
      // Routing: keep to the requested pool (waiting while its engines are busy). Only when none of
      // them is up at all does the job go elsewhere, so the work still gets done.
      const pool = !job.info.engineId && job.req.pool?.length ? job.req.pool : undefined;
      job.info.fallback = false;
      job.info.spread = false;
      // Affinity: a conversation stays on the engine it started on while that engine is usable. Moving
      // costs a full re-prefill of its context on the new engine (and may swap the model mid-task).
      // It also stays while only health checks fail there (a real request decides, see stickable).
      // A lead request in its last minute takes any free lane instead (its own engine still first).
      const bound = !job.info.engineId && job.req.prefer &&
        (!pool || !job.req.poolStrict || pool.includes(job.req.prefer))
        ? candidates.find((e) => e.status.id === job.req.prefer && stickable(e))
        : undefined;
      const sticky = last ? undefined : bound;
      const usable = (e: Engine) => e.status.state === 'up' && !e.cooling();
      // Streams running on an engine right now (ours and anyone else's).
      const streams = (e: Engine) => Math.max(ours.get(e.status.id) ?? 0,
        e.status.slots.busy + (e.status.slots.queued ?? 0));
      const blockedGpu = (e: Engine) => bg && p.yieldToForeign && e.status.gpus.some(g => foreignGpus.has(g));
      const lanes = (e: Engine) => (e === bound && typeof e.lanes === 'function' ? e.lanes() : e.status.limit);
      const idle = (e: Engine) => usable(e) && !blockedGpu(e) && streams(e) === 0 && e.status.limit > 0;
      const adaptive = job.req.adaptive !== false;
      const capacity = (e: Engine) => {
        if (!bg) return lanes(e);
        const cap = laneCap(lanes(e), p.interactiveReserve);
        return adaptive && e.throughput ? e.throughput.capacity(cap, now) : cap;
      };
      /** Engines this job would normally use (its conversation's, or its pool's): the models it runs on. */
      let home: Engine[] = [];
      const all = candidates;
      if (sticky) {
        candidates = [sticky];
        home = [sticky];
      } else if (pool) {
        const inPool = candidates.filter((e) => pool.includes(e.status.id));
        home = inPool.filter(usable);
        // Spread: a self-hosted engine splits its speed across parallel requests, so when every engine
        // in the pool is already streaming, an engine outside it that is completely idle takes the job:
        // any idle engine for spread work (routing.spread), one serving the same model for pooled work.
        const idleElsewhere = bg && !job.req.poolStrict && !inPool.some(idle) && (job.req.spread || job.req.pooled)
          ? candidates.filter((e) => !pool.includes(e.status.id) && idle(e) && (job.req.spread || home.some((h) => sameModel(h.status.model, e.status.model))))
          : [];
        if (idleElsewhere.length) { candidates = idleElsewhere; job.info.spread = true; }
        else if (inPool.some(usable)) candidates = inPool.sort((a, b) => pool.indexOf(a.status.id) - pool.indexOf(b.status.id));
        else if (job.req.poolStrict) candidates = inPool;
        else if (candidates.some((e) => e.status.state === 'up' && !e.cooling())) job.info.fallback = true;
      }
      // Model pooling: waited a while and its own engines are all full? An idle engine serving the same
      // model takes it (the conversation re-prefills there, which beats waiting behind other streams).
      // Engines with a different model are never pooled: there, routing applies exactly as configured.
      const waited = now - job.info.enqueuedAt;
      // A conversation bound to its engine is not moved this way (rebalance off): see `rebalance`. Only
      // after STICKY_MAX_WAIT_MS does it take a free lane on a same-model engine: affinity is a preference,
      // and an engine whose lanes are held (requests lost on a dropped connection, a long stream) must not
      // stall every conversation bound to it while the other engine sits idle.
      const longWait = !!sticky && waited >= STICKY_MAX_WAIT_MS;
      if (job.req.pooled && !job.req.poolStrict && !job.info.engineId && home.length && (waited >= this.poolWaitMs || last) && (!sticky || this.rebalance || longWait)) {
        const full = (e: Engine) => blockedGpu(e) || streams(e) >= capacity(e);
        if (candidates.every((e) => !usable(e) || full(e))) {
          // Compare the next likely release on the cached engine with a cold prefill.
          // Fall back to time waited if there is no usable sample, and bound the
          // penalty when a request runs much longer than the typical service time.
          const started = sticky && oldest.get(sticky.status.id);
          const remaining = sticky && started && adaptive
            ? sticky.throughput?.remainingMs(streams(sticky), now - started, now) : undefined;
          const extra = all.filter((e) => !candidates.includes(e) && home.some((h) => sameModel(h.status.model, e.status.model)) &&
            (last || longWait ? usable(e) && !full(e) : idle(e) &&
              Math.max(waited, remaining ?? 0) >= Math.min(60_000, e.throughput?.reloadMs(job.reloadTokens, now) ?? 0)));
          if (extra.length) { candidates = [...candidates, ...extra]; job.info.spread = true; }
        }
      }
      const named = job.info.engineId ? candidates[0] : undefined;
      candidates = candidates.filter((e) => e.status.state === 'up' || e === sticky);
      // Engines benched after repeated failed requests sit out until their cooldown ends.
      const benched = candidates.filter((e) => e.cooling());
      candidates = candidates.filter((e) => !e.cooling());

      if (!candidates.length && benched.length) {
        reason = `${benched[0].status.label} paused after repeated errors; retrying shortly`;
      } else if (!candidates.length) {
        reason = named ? `${named.status.label} is ${named.status.state === 'auth' ? 'waiting for an API key' : named.status.state}` : 'no engine running';
      } else if (total >= p.maxActive) {
        reason = `at node limit (${p.maxActive} active)`;
      } else if (bg && background >= p.maxSubagents) {
        reason = `subagent limit (${p.maxSubagents})`;
      } else if (bg && pressure.length) {
        reason = pressure[0];
      } else {
        if (bg && p.yieldToForeign) {
          const blocked = candidates.map((e) => e.status.gpus.map((g) => foreignGpus.get(g)).find(Boolean));
          const clear = candidates.filter((_, i) => !blocked[i]);
          if (!clear.length) reason = blocked.find(Boolean);
          candidates = clear;
        }
        const load = streams;
        const rank = (e: Engine) => (last && e === bound ? -1 : pool ? Math.max(0, pool.indexOf(e.status.id)) : 0);
        const free = candidates.filter((e) => load(e) < capacity(e));
        const costs = new Map(free.map(e => [e, e.throughput?.blockMs(load(e) + 1, now)]));
        const compareCosts = adaptive && free.every(e => costs.get(e) != null);
        free.sort((a, b) => rank(a) - rank(b) ||
          (compareCosts ? costs.get(a)! - costs.get(b)! : 0) ||
          load(a) / lanes(a) - load(b) / lanes(b));
        const reserved = bg && candidates.some((e) =>
          load(e) >= laneCap(lanes(e), p.interactiveReserve) && load(e) < lanes(e));
        if (!reason && !free.length) {
          reason = sticky ? `${sticky.status.label} busy (this agent stays on it: its context is cached there)` : 'engines busy';
          if (reserved) reason += '; the last lane is kept free for chat messages';
          else if (bg && candidates.some(e => load(e) < lanes(e)))
            reason += '; additional streams reduced measured throughput';
        }
        if (!reason) {
          const engine = free[0];
          job.info.state = 'running';
          job.info.startedAt = Date.now();
          job.info.engineId = engine.status.id;
          job.info.model = engine.status.model;
          job.info.reason = undefined;
          this.running.set(job.info.id, { ...job, engine });
          if (job.req.group) this.lastGroup.set(pri, job.req.group);
          ours.set(engine.status.id, (ours.get(engine.status.id) ?? 0) + 1);
          total++;
          if (bg) background++;
          job.admit(engine);
          continue;
        }
      }
      job.info.reason = reason;
      still.push(job);
    }
    this.queue = still;
    still.forEach((j, i) => {
      j.info.position = i + 1;
      const note = `${i + 1}|${j.info.reason}`;
      if (note !== j.lastNote) { j.lastNote = note; j.notify(i + 1, j.info.reason); }
    });
  }

  /** Called by the chat route as tokens stream, for job listings. */
  addTokens(id: string, n: number) {
    const j = this.running.get(id);
    if (j) { j.info.tokens += n; j.engine.countTokens(n); }
  }
}
