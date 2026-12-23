/**
 * Engine registry: configured + auto-discovered inference servers, identified by fingerprint and
 * polled through a per-kind adapter. All three supported engines speak OpenAI chat completions;
 * they differ in how they report capacity and load:
 *   llama.cpp  /health /props /slots
 *   Strata     /health (open, says service:"strata") + /v1/status (keyed)
 *   NInfer     /v1/load (capacity, running, waiting, KV pages) + llama.cpp-compatible routes
 *   Basalt     /health (open, says service:"basalt") + /metrics (engine facts, live state, slots,
 *              rates, hardware) + /slots (per-slot prefill progress) + llama.cpp-compatible routes
 */
import { pidForPort, withDescendants, engineListeners } from './procs.ts';
import type { EngineConfig, EngineKind, EngineStatus, Priority, ChatRequest, Turn } from './types.ts';
import { TagSplitter, rejectsTools, toPromptMessages } from './prompttools.ts';
import { hasImages, wireImages } from './images.ts';
import type { HostMonitor } from './host.ts';
import { Throughput } from './throughput.ts';
import { CounterRates, Prom, RateHistory, StateStream, basaltPromCounters, basaltTelemetry, ninferTelemetry } from './enginetelemetry.ts';

const ALL_ROLES: Priority[] = ['interactive', 'subagent', 'background'];
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

interface Res { status: number; json?: any; text?: string; ms: number }

/**
 * Health checks wait this long. A busy server over a slow link can take seconds to answer a status
 * route while it streams; a short timeout there marks a healthy engine down.
 */
export const PROBE_TIMEOUT_MS = 5000;
/** Failed health checks in a row before an engine counts as down. */
export const PROBE_DOWN_AFTER = 3;
/** A health check that timed out is not an outage while chat requests got data this recently. */
const SERVING_MS = 60_000;
/** When a health check to an origin last timed out (as opposed to being refused). */
const timedOut = new Map<string, number>();

async function get(url: string, key: string | undefined, timeout = PROBE_TIMEOUT_MS): Promise<Res | null> {
  const t0 = performance.now();
  try {
    const r = await fetch(url, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(timeout),
    });
    const text = await r.text();
    let json: any;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError') try { timedOut.set(new URL(url).origin, Date.now()); } catch { /* bad URL */ }
    return null; // refused, timed out, DNS: all mean "not there"
  }
}

const baseName = (p?: string) => p?.split(/[\\/]/).pop()?.replace(/\.(gguf|ninfer|basalt)$/i, '');
const modelContext = (d: any) => {
  const size = Number(d?.context_length ?? d?.max_model_len ?? d?.meta?.n_ctx);
  return Number.isSafeInteger(size) && size > 0 ? size : undefined;
};

/**
 * A served model's identity for comparing engines: its file or repo base name, case-insensitive
 * ("/models/Qwen3-35B.gguf" and "qwen3-35b" are the same model). Undefined when unknown.
 */
export function modelKey(m?: string): string | undefined {
  const k = baseName(m?.trim())?.toLowerCase();
  return k || undefined;
}

/** Do two engines (by their detected model ids) serve the same model? False when either is unknown. */
export function sameModel(a?: string, b?: string): boolean {
  const x = modelKey(a), y = modelKey(b);
  return !!x && x === y;
}

/** A refused request that says the model name is unknown (the engine was switched to another model). */
const modelMissing = (status: number, body: string) =>
  status >= 400 && status < 500 && !/context|too long|too many tokens/i.test(body) &&
  (/model[^.]{0,80}(not found|does not exist|unknown|no such|not loaded|not available|not served)|unknown model|invalid model/i.test(body) || (status === 404 && /model/i.test(body)));

/** Optional telemetry routes (NInfer /stats and /metrics, Basalt Prometheus): a short timeout, so they never hold up status. */
const OPTIONAL_TIMEOUT_MS = 2500;
/** An optional route the build doesn't serve is asked for again this rarely. */
const ABSENT_RETRY_MS = 300_000;
/** Prometheus text is re-read at most this often (GPU and counter figures; the cheap poll has the live state). */
const PROM_EVERY_MS = 5000;
/** A Basalt state-stream frame this recent stands in for polling /metrics and /slots. */
const FRAME_FRESH_MS = 3000;

/** How often a probe re-reads details the cheap poll doesn't report (/v1/models, /props), when it needs them. */
const DETAIL_EVERY_MS = 30_000;

/**
 * Default stream timeouts. The first one covers queueing inside the engine plus prefill, which on
 * local hardware can take minutes for a long prompt; after the first data chunk, a gap longer than
 * the idle timeout means the stream is stuck (reasoning models stream thinking deltas, so a healthy
 * stream is never quiet that long). Both can be set per engine in node.json; 0 disables.
 */
const FIRST_CHUNK_TIMEOUT_S = 900;
const STREAM_IDLE_TIMEOUT_S = 120;
/** A request is lost when the server has reported no work for this long, from this long after it was sent. */
const LOST_IDLE_MS = 15_000;
const LOST_GRACE_MS = 10_000;
/** Consecutive failed requests before an engine is benched, and for how long. */
const FAILURE_STREAK = 3;
const COOLDOWN_MS = 30_000;

/**
 * A failed engine request. `transient` errors (connection trouble, stalls, 408/409/429/5xx,
 * "model loading") are worth retrying; the rest (bad request, auth, context overflow) are not.
 */
export class EngineError extends Error {
  readonly transient: boolean;
  readonly status?: number;
  /** Seconds the server asked us to wait (Retry-After), if it said. */
  readonly retryAfterS?: number;
  constructor(message: string, transient: boolean, status?: number, retryAfterS?: number) {
    super(message);
    this.name = 'EngineError';
    this.transient = transient;
    this.status = status;
    this.retryAfterS = retryAfterS;
  }
}

const transientStatus = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

function retryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : undefined;
}

/** Name the low-level cause of a failed fetch (undici hides it in `cause`). */
function netCause(e: unknown) {
  const c = (e as { cause?: { code?: string; message?: string } })?.cause;
  return c?.code ?? c?.message ?? (e as Error)?.message ?? String(e);
}

class Engine {
  private rates?: { model?: string; meter: Throughput };
  get throughput() {
    if (!this.rates || this.rates.model !== this.status.model)
      this.rates = { model: this.status.model, meter: new Throughput() };
    return this.rates.meter;
  }
  cfg: EngineConfig;
  kind: EngineKind | null;
  status: EngineStatus;
  downSince: number | null = null;
  private pidCheckedAt = 0;
  private tokenLog: { t: number; n: number }[] = [];
  /** Last engine-reported decode counter, for engine-wide tok/s (all clients, not just Ankr). */
  private engineTps: number | null = null;
  /** Describe tools in the prompt instead of sending `tools` (no tool-call parser on the server). */
  promptTools: boolean;
  /** Circuit breaker: consecutive failed chat requests, and when a benched engine may be used again. */
  private failStreak = 0;
  private coolUntil = 0;
  /** Failed health checks in a row; when a chat request last failed (transient) and last got data. */
  private probeFails = 0;
  private requestFailedAt = 0;
  private lastDataAt = 0;
  /** Lanes it had when last up: a conversation bound here keeps them while only health checks fail. */
  private lastLimit = 0;
  /**
   * Since when the server has reported no request at all (admitted, waiting, prefilling or running),
   * by consecutive successful probes; null while it has work or its count is unknown. A request of
   * ours outstanding through that is lost (its connection dropped on the way), see lostRequest.
   */
  private serverIdleSince: number | null = null;
  /** Set by the probe in progress: the server counted no work. */
  private idleNow = false;
  /** Re-read the served model at the next probe (a request was refused for naming an unknown model). */
  private modelStale = false;
  private detailAt = 0;
  /** A local path or alias may differ from the request id returned by /v1/models. */
  private reportedModel?: string;
  /** VRAM the engine itself reports (Basalt), used when the host can't map it to local processes. */
  private reportedVramMiB = 0;
  /** Engine telemetry: counter rates and rate history (NInfer), optional routes this build lacks, cached Prometheus reads. */
  private counterRates = new CounterRates();
  private rateHistory = new RateHistory();
  private absent = new Map<string, number>();
  private prom: { t: number; prom?: Prom } = { t: 0 };
  private basaltCounters?: ReturnType<typeof basaltPromCounters>;
  /** Basalt's pushed state (/api/state/stream), while subscribed. */
  private stateStream?: StateStream;

  constructor(cfg: EngineConfig) {
    this.cfg = { ...cfg, url: cfg.url.replace(/\/+$/, '') };
    this.kind = cfg.kind && cfg.kind !== 'auto' ? cfg.kind : null;
    this.promptTools = cfg.toolMode === 'prompt';
    this.status = {
      id: cfg.id, kind: this.kind ?? 'openai', url: this.cfg.url, label: cfg.label ?? cfg.id,
      state: 'down', discovered: !!cfg.discovered, models: [], slots: { total: 0, busy: 0, queued: 0 },
      limit: 0, tps: 0, pids: [], gpus: [], vramMiB: 0, roles: cfg.roles ?? ALL_ROLES,
    };
  }

  get key() {
    return this.cfg.apiKey ?? (this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] : undefined);
  }

  get isLocal() {
    try { return LOCAL_HOSTS.has(new URL(this.cfg.url).hostname); } catch { return false; }
  }

  /** Stop background work (Basalt's state stream). */
  close() {
    this.stateStream?.close();
    this.stateStream = undefined;
  }

  /**
   * GET an optional route: null when it fails, times out (short timeout) or isn't served; a route
   * the build doesn't have (404/405/501) is not asked for again for a while.
   */
  private async optional(path: string): Promise<Res | null> {
    if ((this.absent.get(path) ?? 0) > Date.now()) return null;
    const r = await get(`${this.cfg.url}${path}`, this.key, OPTIONAL_TIMEOUT_MS);
    if (r && (r.status === 404 || r.status === 405 || r.status === 501)) { this.absent.set(path, Date.now() + ABSENT_RETRY_MS); return null; }
    return r?.status === 200 ? r : null;
  }

  /** Prometheus text from an optional route, re-read at most every PROM_EVERY_MS; undefined when absent. */
  private async promText(path: string): Promise<Prom | undefined> {
    if (Date.now() - this.prom.t < PROM_EVERY_MS) return this.prom.prom;
    const r = await this.optional(path);
    const p = r?.text && r.json === undefined ? new Prom(r.text) : undefined;
    this.prom = { t: Date.now(), prom: p?.size ? p : undefined };
    return this.prom.prom;
  }

  countTokens(n: number) {
    const now = Date.now();
    this.tokenLog.push({ t: now, n });
    // Pruned here too: engines that report their own rate never call tps(), and this is called per delta.
    while (this.tokenLog[0].t < now - 5000) this.tokenLog.shift();
  }

  /**
   * Benched after repeated failed requests: health checks can pass while chat requests fail (a
   * wedged worker, a crashing kernel), so the scheduler stops routing here for a while.
   */
  cooling() {
    return this.coolUntil > Date.now();
  }

  /**
   * May a conversation bound here keep using it? While it is up, yes; also while only health
   * checks fail and no chat request has failed since it went down: a real request decides, so a
   * slow status route never moves a conversation (and its prefix cache) to another engine.
   */
  stickable() {
    if (this.cooling()) return false;
    if (this.status.state === 'up') return true;
    return this.status.state === 'down' && this.lastLimit > 0 && this.downSince != null && this.requestFailedAt < this.downSince;
  }

  /** Lanes for routing: the reported limit, or the last one while bound conversations may still try it. */
  lanes() {
    return this.status.limit || (this.stickable() ? this.lastLimit : 0);
  }

  private noteFailure() {
    this.requestFailedAt = Date.now();
    if (++this.failStreak >= FAILURE_STREAK) {
      this.failStreak = 0;
      this.coolUntil = Date.now() + COOLDOWN_MS;
      console.log(`[ankrd] ${this.status.label}: ${FAILURE_STREAK} failed requests in a row; not routing to it for ${COOLDOWN_MS / 1000}s`);
    }
  }

  private noteSuccess() {
    this.failStreak = 0;
    this.coolUntil = 0;
  }

  private tps() {
    const cut = Date.now() - 5000;
    this.tokenLog = this.tokenLog.filter((e) => e.t >= cut);
    return Math.round(this.tokenLog.reduce((s, e) => s + e.n, 0) / 5);
  }

  private async fingerprint(): Promise<EngineKind | null> {
    const u = this.cfg.url, k = this.key;
    const health = await get(`${u}/health`, k);
    if (!health) return null;
    if (health.json?.service === 'strata') return 'strata';
    // Basalt says so in /health, also in the 503 it answers while its models register.
    if (health.json?.service === 'basalt') return 'basalt';
    if (/ninfer/i.test(health.text ?? '')) return 'ninfer';
    // NInfer answers every route with this 503 while it loads weights (after a start or a crash-reload).
    if (health.status === 503 && health.json?.error?.code === 'model_loading') return 'ninfer';
    const load = await get(`${u}/v1/load`, k);
    if (load?.json?.object === 'ninfer.load') return 'ninfer';
    const props = await get(`${u}/props`, k);
    if (props?.json && ('build_info' in props.json || 'default_generation_settings' in props.json)) return 'llamacpp';
    const models = await get(`${u}/v1/models`, k);
    if (Array.isArray(models?.json?.data) || (models?.status === 401 && models.json?.error)) return 'openai';
    return null;
  }

  /**
   * Is a request sent at `sentAt` lost? The server (NInfer reports its requests) has had nothing at all
   * for LOST_IDLE_MS, counted from LOST_GRACE_MS after sending (time for the request to arrive). Its
   * connection dropped on the way (a VPN or Wi-Fi reset can leave it open on our side for minutes).
   */
  lostRequest(sentAt: number, now = Date.now()) {
    return this.serverIdleSince != null && now - Math.max(this.serverIdleSince, sentAt + LOST_GRACE_MS) >= LOST_IDLE_MS;
  }

  async probe(host: HostMonitor) {
    const prevState = this.status.state;
    const started = Date.now();
    if (!this.kind) this.kind = await this.fingerprint();
    const s: EngineStatus = { ...this.status, kind: this.kind ?? this.status.kind, error: undefined, note: undefined, telemetry: undefined };
    this.idleNow = false;
    this.reportedVramMiB = 0;
    let ok = false;
    try {
      ok = this.kind ? await this.probeKind(this.kind, s) : false;
      if (!ok) s.state = 'down';
    } catch (e) {
      s.state = 'down';
      s.error = String(e);
    }
    // Only an answered probe that counted no work at all keeps (or starts) the idle stretch.
    this.serverIdleSince = ok && this.idleNow ? this.serverIdleSince ?? Date.now() : null;
    if (s.state === 'down' && prevState !== 'down') {
      // One failed check is not an outage: down after several in a row, and a check that timed out
      // never counts while chat requests are getting answers (the server is busy, not gone).
      let slow = false;
      try { slow = (timedOut.get(new URL(this.cfg.url).origin) ?? 0) >= started; } catch { /* bad URL */ }
      if (++this.probeFails < PROBE_DOWN_AFTER || (slow && Date.now() - this.lastDataAt < SERVING_MS)) {
        this.status = { ...this.status, note: `health check ${slow ? 'timed out' : 'failed'} (${this.probeFails} in a row)` };
        return;
      }
    }
    if (s.state === 'down') {
      if (!this.cfg.kind || this.cfg.kind === 'auto') this.kind = null;
      this.close();
      this.counterRates.reset();
      // A rate the engine reported is gone with it (another server may take the port).
      this.engineTps = null;
    } else this.probeFails = 0;

    if (s.state === 'up' && this.cooling()) s.note = `paused ${Math.ceil((this.coolUntil - Date.now()) / 1000)}s after repeated failed requests`;
    s.limit = s.state === 'up' ? Math.max(1, Math.min(s.slots.total || 1, this.cfg.maxConcurrency ?? Infinity)) : 0;
    if (s.limit) this.lastLimit = s.limit;
    s.tps = this.engineTps ?? this.tps();

    // Map the engine to its processes and GPUs (local engines only; refresh every 30s or on state change).
    if (s.state !== 'down' && this.isLocal && (Date.now() - this.pidCheckedAt > 30_000 || prevState === 'down')) {
      this.pidCheckedAt = Date.now();
      const port = Number(new URL(this.cfg.url).port || 80);
      const root = pidForPort(port);
      s.pids = root ? withDescendants(root) : [];
    }
    if (s.state === 'down') s.pids = [];
    const g = host.gpusFor(s.pids);
    s.gpus = g.gpus;
    s.vramMiB = g.vramMiB || this.reportedVramMiB;

    // The model on this port changed (the user swapped models): log it and stamp the time.
    // Conversations bound to this engine notice too (agents.ts follows their model, not the port).
    if (s.state === 'up' && s.model && this.status.model && !sameModel(s.model, this.status.model)) {
      console.log(`[ankrd] ${s.label}: now serving ${s.model} (was ${this.status.model})`);
      s.modelSince = Date.now();
    }
    this.downSince = s.state === 'down' ? this.downSince ?? Date.now() : null;
    this.status = s;
  }

  /**
   * Fill in what the cheap poll didn't say: the model id from /v1/models (data[].id) and the context
   * size (context_length / max_model_len / n_ctx) from /v1/models or /props. Read when missing, when
   * a request said the model is unknown, and otherwise at most every DETAIL_EVERY_MS.
   */
  private async details(s: EngineStatus, knownContext?: number) {
    if (!this.modelStale && s.model === this.status.model && Date.now() - this.detailAt < DETAIL_EVERY_MS) return;
    this.detailAt = Date.now();
    this.modelStale = false;
    const u = this.cfg.url, k = this.key;
    const m = (await get(`${u}/v1/models`, k))?.json;
    const data: any[] = Array.isArray(m?.data) ? m.data : [];
    const ids = data.map((x) => String(x?.id ?? '')).filter(Boolean);
    if (ids.length) {
      s.models = ids;
      // Send the actual API id, even if the local filename has the same base name.
      s.model = ids.find(id => id === s.model) ?? ids.find(id => sameModel(id, s.model)) ?? ids[0];
    }
    const d = data.find((x) => x?.id === s.model) ?? data[0];
    s.ctx = knownContext ?? modelContext(d) ?? (sameModel(s.model, this.status.model) ? s.ctx : undefined);
    if (!s.ctx || !s.model) {
      const p = (await get(`${u}/props`, k))?.json;
      if (!s.ctx) s.ctx = Number(p?.default_generation_settings?.n_ctx ?? p?.n_ctx) || undefined;
      if (!s.model && (p?.model_alias || p?.model_path)) s.model = baseName(p.model_alias ?? p.model_path);
    }
  }

  private async probeKind(kind: EngineKind, s: EngineStatus): Promise<boolean> {
    const u = this.cfg.url, k = this.key;
    switch (kind) {
      case 'strata': {
        const h = await get(`${u}/health`, k);
        if (!h?.json) return false;
        s.latencyMs = h.ms;
        s.model = h.json.model;
        s.models = h.json.model ? [h.json.model] : [];
        s.ctx = h.json.max_context;
        if (!h.json.loaded) s.note = 'model unloaded · loads on first request';
        const st = await get(`${u}/v1/status`, k);
        if (st?.status === 401) {
          s.state = 'auth';
          s.error = 'API key required (strata connect --show-key)';
          s.slots = { total: 1, busy: 0, queued: 0 };
          return true;
        }
        const total = Math.max(1, st?.json?.concurrency?.serving ?? 1);
        const inflight = st?.json?.activity?.in_flight ?? 0;
        s.slots = { total, busy: Math.min(inflight, total), queued: Math.max(0, inflight - total) };
        s.version = st?.json?.engine ?? undefined;
        s.state = 'up';
        return true;
      }
      case 'ninfer': {
        const l = await get(`${u}/v1/load`, k);
        if (!l) return false;
        s.latencyMs = l.ms;
        if (l.status === 401) { s.state = 'auth'; s.error = 'API key required'; return true; }
        if (l.status === 503) { s.state = 'loading'; s.note = 'warming up'; return true; }
        const j = l.json ?? {};
        if (j.model && j.model !== this.reportedModel) {
          this.reportedModel = s.model = j.model;
          s.models = [j.model];
        }
        s.ctx = j.capacity?.max_context ?? (sameModel(s.model, this.status.model) ? s.ctx : undefined);
        s.slots = { total: j.capacity?.max_concurrency ?? 1, busy: j.requests?.running ?? 0, queued: j.requests?.waiting ?? 0 };
        const rq = j.requests ?? {};
        const active = ['admitted', 'waiting', 'prefilling', 'materializing', 'running', 'decode_ready']
          .reduce((n, k) => n + (Number(rq[k]) || 0), 0);
        this.idleNow = typeof j.requests === 'object' && j.requests !== null && active === 0;
        const pages = j.capacity?.kv_capacity_pages;
        const kvTokens = j.capacity?.kv_capacity_tokens;
        s.kv = pages ? (j.occupancy?.device_main_kv_pages ?? 0) / pages
          : kvTokens ? (j.occupancy?.device_main_kv_tokens ?? 0) / kvTokens : undefined;
        if (!s.version) s.version = (await get(`${u}/health`, k))?.json?.version;
        // Telemetry: live rates from /v1/load's counters; scheduler and queue from /stats; GPUs and
        // request, draft and prefix-cache counters from Prometheus /metrics (when the build serves them).
        const c = j.counters ?? {};
        const r = this.counterRates.sample({ prefill: c.computed_prefill_tokens, decode: c.committed_decode_tokens, rounds: c.decode_rounds, rows: c.decode_row_rounds });
        this.rateHistory.push(r.prefill, r.decode);
        if (r.decode != null) this.engineTps = Math.round(r.decode); // the same sample as the telemetry figure
        const [st, pm] = await Promise.all([this.optional('/stats'), this.promText('/metrics')]);
        s.telemetry = ninferTelemetry(j, st?.json?.object === 'ninfer.stats' || st?.json?.scheduler ? st.json : undefined, pm,
          { prefillTps: r.prefill, decodeTps: r.decode, decodeBatch: r.rounds ? r.rows / r.rounds : undefined }, this.rateHistory);
        // /v1/load normally names the model and its context; when it doesn't (or a request said the
        // model is unknown), ask /v1/models and /props.
        if (!j.model || !j.capacity?.max_context || this.modelStale) await this.details(s, j.capacity?.max_context);
        s.state = 'up';
        return true;
      }
      case 'basalt':
        return this.probeBasalt(s);
      case 'llamacpp': {
        const h = await get(`${u}/health`, k);
        if (!h) return false;
        s.latencyMs = h.ms;
        if (h.status === 503) { s.state = 'loading'; s.note = 'loading model'; return true; }
        if (h.status === 401) { s.state = 'auth'; s.error = 'API key required'; return true; }
        const p = (await get(`${u}/props`, k))?.json ?? {};
        s.ctx = p.default_generation_settings?.n_ctx ?? p.n_ctx;
        const reported = p.model_alias ?? p.model_path;
        if (reported && reported !== this.reportedModel) {
          this.reportedModel = s.model = reported;
          s.models = [reported];
        }
        s.version = p.build_info;
        const total = p.total_slots ?? 1;
        const slots = await get(`${u}/slots`, k);
        const busy = Array.isArray(slots?.json) ? slots!.json.filter((x: any) => x.is_processing).length : 0;
        s.slots = { total, busy, queued: 0 };
        if (!s.ctx && sameModel(s.model, this.status.model)) s.ctx = this.status.ctx;
        await this.details(s, p.default_generation_settings?.n_ctx ?? p.n_ctx);
        s.state = 'up';
        return true;
      }
      case 'openai': {
        const m = await get(`${u}/v1/models`, k);
        if (!m) return false;
        s.latencyMs = m.ms;
        if (m.status === 401) { s.state = 'auth'; s.error = 'API key required'; return true; }
        if (!Array.isArray(m.json?.data)) return false;
        s.models = m.json.data.map((x: any) => x.id);
        s.model = s.models[0];
        this.modelStale = false;
        const d = m.json.data[0];
        s.ctx = modelContext(d) ?? (sameModel(s.model, this.status.model) ? s.ctx : undefined);
        s.slots = { total: this.cfg.maxConcurrency ?? 1, busy: 0, queued: 0 };
        s.state = 'up';
        return true;
      }
    }
  }

  /**
   * Basalt: one GET /metrics says nearly everything (engine facts, live state with slots, queue,
   * rates and KV, recent requests, hardware); /slots adds per-slot prefill progress while a prompt
   * is read. /health answers when /metrics can't (503 while starting, a missing key).
   */
  private async probeBasalt(s: EngineStatus): Promise<boolean> {
    const u = this.cfg.url, k = this.key;
    s.prefillTps = undefined;
    s.detail = undefined;
    // A recent frame from the state stream is the same body as /metrics (plus slot rows): no poll needed.
    const frame = this.stateStream?.fresh(FRAME_FRESH_MS) ? this.stateStream.frame!.json : null;
    let body: any = frame?.engine && frame?.live ? frame : null;
    if (!body) {
      const m = await get(`${u}/metrics`, k);
      if (!m) return false;
      s.latencyMs = m.ms;
      if (m.status === 401) { s.state = 'auth'; s.error = 'API key required'; return true; }
      if (m.status !== 200 || !m.json?.engine || !m.json?.live) {
        const h = await get(`${u}/health`, k);
        if (h?.json?.service !== 'basalt') return false;
        if (h.status === 503 || h.json.loading || h.json.status !== 'ok') {
          s.state = 'loading';
          s.note = h.json.percent != null ? `loading ${Math.round(h.json.percent)}%` : String(h.json.status ?? 'starting');
          this.openStream();
          return true;
        }
        return false;
      }
      body = m.json;
    }
    this.openStream();
    // Lifetime counters (finish reasons, refusals, drafts) are only in its Prometheus text.
    const pm = await this.promText('/metrics?format=prometheus');
    if (pm) this.basaltCounters = basaltPromCounters(pm);
    let rows: any[] | null = Array.isArray(body.slots) && frame ? body.slots : null;
    const b = basaltStatus(body);
    // While it works: how far the slots reading a prompt are (from /slots, unless the frame had them).
    if (b.working && !rows) {
      const r = (await get(`${u}/slots`, k))?.json;
      rows = Array.isArray(r) ? r : null;
    }
    this.applyBasalt(s, body, rows, frame ? 'stream' : 'poll');
    s.state = b.state === 'loading' ? 'loading' : 'up';
    return true;
  }

  /** Fill a status from a Basalt /metrics body (polled or pushed) and its slot rows. Synchronous. */
  private applyBasalt(s: EngineStatus, body: any, rows: any[] | null, source: 'poll' | 'stream') {
    const b = basaltStatus(body);
    this.modelStale = false;
    if (b.model) s.model = b.model;
    s.models = b.models.length ? b.models : b.model ? [b.model] : s.models;
    s.ctx = b.ctx ?? (sameModel(s.model, this.status.model) ? s.ctx : undefined);
    s.version = b.version;
    s.slots = b.slots;
    s.kv = b.kv;
    s.detail = b.detail;
    s.note = b.note;
    s.prefillTps = undefined;
    this.reportedVramMiB = b.vramMiB;
    this.engineTps = b.tps;
    this.idleNow = b.idle;
    const p = rows ? basaltPrefill(rows) : null;
    if (p || b.state === 'reading') s.prefillTps = b.prefillTps;
    if (p) s.note = `prefill ${Math.round((100 * p.done) / p.total)}% of ${kTokens(p.total)}${s.prefillTps ? ` · ${kTokens(s.prefillTps)} tok/s` : ''}`;
    s.telemetry = basaltTelemetry(body, rows, this.basaltCounters, source);
  }

  /** Subscribe to Basalt's state stream (unless turned off for this engine); polling covers any gap. */
  private openStream() {
    if (this.cfg.stream === false) return;
    this.stateStream ??= new StateStream(`${this.cfg.url}/api/state/stream`, () => this.key, (j) => this.onFrame(j));
    this.stateStream.open();
  }

  /** A pushed Basalt frame: update the live figures at once (state changes are left to the next probe). */
  private onFrame(j: any) {
    if (this.kind !== 'basalt' || this.status.state !== 'up' || !j?.engine || !j?.live || j.live.state === 'loading') return;
    const s: EngineStatus = { ...this.status };
    this.applyBasalt(s, j, Array.isArray(j.slots) ? j.slots : null, 'stream');
    if (this.cooling()) s.note = `paused ${Math.ceil((this.coolUntil - Date.now()) / 1000)}s after repeated failed requests`;
    s.limit = Math.max(1, Math.min(s.slots.total || 1, this.cfg.maxConcurrency ?? Infinity));
    s.tps = this.engineTps ?? s.tps;
    s.vramMiB = s.pids.length ? s.vramMiB : this.reportedVramMiB || s.vramMiB;
    this.status = s;
  }

  /**
   * Stream a chat completion: content, reasoning, and tool-call fragments (index-keyed, as OpenAI
   * streams them). Failures are thrown as EngineError; transient ones count toward benching the
   * engine, and a completed stream clears the count.
   */
  async *chat(req: ChatRequest, signal: AbortSignal): AsyncGenerator<ChatDelta> {
    const meter = this.throughput;
    const leave = meter.enter(this.status.slots.busy);
    const start = performance.now();
    let first = 0, completed = false, usage: ChatDelta['usage'];
    try {
      for await (const delta of this.stream(req, signal)) {
        if (delta.text || delta.reasoning || delta.tool) this.lastDataAt = Date.now();
        if (!first && (delta.text || delta.reasoning || delta.tool)) first = performance.now();
        if (delta.usage) usage = delta.usage;
        yield delta;
      }
      completed = true;
      this.noteSuccess();
    } catch (e) {
      if (!signal.aborted && e instanceof EngineError && e.transient) this.noteFailure();
      throw e;
    } finally {
      const streams = leave();
      if (completed && first && usage && !signal.aborted)
        meter.observe(streams, usage.prompt - (usage.cached ?? 0), usage.completion, first - start, performance.now() - first);
    }
  }

  private visionFor?: { model: string | undefined; at: number; yes: boolean };
  /** reasoning_effort values the model lists (/v1/models reasoning.supported_efforts); asked with modelInfo(). */
  private efforts: string[] = [];
  /** Whether this engine's model takes pictures: configured, or asked of the server (cached per model). */
  async vision(): Promise<boolean> {
    const yes = await this.modelInfo();
    return this.cfg.vision ?? yes;
  }
  /** What the server says of its model (pictures, efforts), asked once per model and every 10 minutes. */
  private async modelInfo(): Promise<boolean> {
    const v = this.visionFor;
    if (v && v.model === this.status.model && Date.now() - v.at < 600_000) return v.yes;
    const u = this.cfg.url, k = this.key;
    const [m, h, p] = await Promise.all([get(`${u}/v1/models`, k), get(`${u}/health`, k), get(`${u}/props`, k)]);
    const data: any[] = Array.isArray(m?.json?.data) ? m.json.data : [];
    const d = data.find((x) => x?.id === this.status.model) ?? data[0];
    const inputs: unknown = d?.architecture?.input_modalities ?? d?.input_modalities;
    this.efforts = Array.isArray(d?.reasoning?.supported_efforts) ? d.reasoning.supported_efforts.map(String) : [];
    const yes = (Array.isArray(inputs) && inputs.includes('image'))
      || (Array.isArray(d?.capabilities) && d.capabilities.includes('vision'))
      || h?.json?.images === true || p?.json?.modalities?.vision === true;
    this.visionFor = { model: this.status.model, at: Date.now(), yes };
    return yes;
  }

  private async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<ChatDelta> {
    const label = this.status.label;
    const pictures = req.messages.some((m) => m.role === 'tool' && (hasImages(m.content) || m.content.includes('⟦tree⟧')));
    const sees = pictures && !this.promptTools && await this.vision();
    if (req.effort && this.visionFor?.model !== this.status.model) await this.modelInfo();
    const effort = req.effort && req.thinking !== 'off' && this.efforts.includes(req.effort) ? req.effort : undefined;
    const withTools = !!req.tools?.length;
    const prompted = withTools && this.promptTools;
    const firstS = this.cfg.firstChunkTimeoutS ?? FIRST_CHUNK_TIMEOUT_S;
    const idleS = this.cfg.idleTimeoutS ?? STREAM_IDLE_TIMEOUT_S;

    // Stall watchdog: aborts the request when the engine goes quiet, so a hung stream can't hold
    // the run (and its scheduler slot) until someone presses stop.
    const stall = new AbortController();
    let stalledAfter = 0;
    let gotData = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = (s: number) => {
      clearTimeout(timer);
      if (s > 0) timer = setTimeout(() => { stalledAfter = s; stall.abort(); }, s * 1000);
    };
    // Lost-request watchdog: the server reports no work at all while we still wait on it (no data for
    // a while either), so its connection dropped on the way. Retry now instead of after the timeouts.
    const sentAt = Date.now();
    let lastAt = sentAt;
    let lost = false;
    const watch = setInterval(() => {
      if (Date.now() - lastAt >= LOST_IDLE_MS && this.lostRequest(sentAt)) { lost = true; stall.abort(); }
    }, 2000);
    watch.unref?.();
    const fail = (e: unknown): never => {
      if (signal.aborted) throw e;
      if (lost) throw new EngineError(`${label}: the server has no record of this request (its connection was lost)`, true);
      if (stalledAfter) {
        throw new EngineError(gotData
          ? `${label}: no output for ${stalledAfter}s; the stream stalled`
          : `${label}: no response within ${stalledAfter}s`, true);
      }
      if (e instanceof EngineError) throw e;
      throw new EngineError(`${label}: connection failed (${netCause(e)})`, true);
    };

    let reader: ReadableStreamDefaultReader<string> | undefined;
    arm(firstS);
    try {
      const r = await fetch(`${this.cfg.url}/v1/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.any([signal, stall.signal]),
        headers: { 'Content-Type': 'application/json', ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}) },
        body: JSON.stringify({
          model: this.status.model, messages: prompted ? toPromptMessages(pictures ? wireImages(req.messages, false) : req.messages, req.tools!)
            : pictures ? wireImages(wireMessages(req.messages, this.status.kind) as any[], sees) : wireMessages(req.messages, this.status.kind), stream: true,
          max_tokens: req.maxTokens ?? 4096, temperature: req.temperature ?? 0.7,
          ...(withTools && !prompted ? { tools: req.tools, tool_choice: 'auto' } : {}),
          ...(req.thinking === 'off' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          // A cap on this turn's reasoning tokens. Only NInfer honours the field; other servers may
          // reject an unknown one, so they never get it.
          ...(req.thinking !== 'off' && req.thinkingBudget && this.status.kind === 'ninfer' ? { thinking_budget: req.thinkingBudget } : {}),
          // Usage on the last chunk calibrates the agents' token estimates. Not verified on Strata yet.
          ...(this.status.kind !== 'strata' ? { stream_options: { include_usage: true } } : {}),
        }),
      }).catch(fail);
      if (!r.ok || !r.body) {
        const body = await r.text().catch(() => '');
        if (stalledAfter) fail(new Error('stalled'));
        // No tool-call parser on this server: switch to prompt-described tools for good and retry.
        if (withTools && !prompted && rejectsTools(r.status, body)) {
          this.promptTools = true;
          console.log(`[ankrd] ${label} rejected native tools (${body.slice(0, 120)}); using prompt-mode tool calls`);
          clearTimeout(timer);
          yield* this.stream(req, signal);
          return;
        }
        // The model we named is not served here any more (models swapped on this port): re-read it at
        // the next probe (within seconds) and let the caller retry, instead of failing the run.
        if (modelMissing(r.status, body)) {
          this.modelStale = true;
          throw new EngineError(`${label}: does not serve ${this.status.model ?? 'the requested model'} (HTTP ${r.status} ${body.slice(0, 160)}); re-reading its model`.trim(), true, r.status, 3);
        }
        // "Loading model" 503s (llama.cpp, NInfer) clear by themselves; so do overload and gateway errors.
        throw new EngineError(`${label}: HTTP ${r.status} ${body.slice(0, 200)}`.trim(), !r.body || transientStatus(r.status), r.status, retryAfter(r.headers.get('retry-after')));
      }
      // <tool_call> blocks in the text become tool calls (prompt mode, or a server that ignored `tools`).
      const split = withTools ? new TagSplitter() : null;
      const flush = function* () {
        if (!split) return;
        const f = split.flush();
        if (f.text) yield { text: f.text };
        for (const tool of f.tools) yield { tool };
      };
      reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      let finished = false;
      for (;;) {
        const { value, done } = await reader.read().catch(fail);
        if (done) break;
        buf += value;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          // Prefill is over once data flows; from here a long silence means a stuck stream.
          if (!gotData) gotData = true;
          lastAt = Date.now();
          arm(idleS);
          const data = line.slice(5).trim();
          if (data === '[DONE]') { yield* flush(); return; }
          let j: any;
          try { j = JSON.parse(data); } catch { continue; /* keep-alive or partial */ }
          // Servers report failures mid-stream as an error object (llama.cpp, vLLM).
          if (j?.error) {
            const status = Number(j.error.code ?? j.error.status) || undefined;
            const msg = typeof j.error === 'string' ? j.error : j.error.message ?? JSON.stringify(j.error);
            throw new EngineError(`${label}: ${String(msg).slice(0, 300)}`, status ? transientStatus(status) : false, status);
          }
          // Cached: prompt tokens the engine reused from its KV cache instead of processing again.
          if (j.usage?.prompt_tokens) yield { usage: { prompt: j.usage.prompt_tokens, completion: j.usage.completion_tokens ?? 0, cached: Number(j.usage.prompt_tokens_details?.cached_tokens || j.timings?.cache_n || 0) } };
          if (j.choices?.[0]?.finish_reason) { finished = true; yield { finish: j.choices[0].finish_reason }; }
          const d = j.choices?.[0]?.delta ?? {};
          if (d.content) {
            if (split) {
              const s = split.push(d.content);
              if (s.text) yield { text: s.text };
              for (const tool of s.tools) yield { tool };
            } else yield { text: d.content };
          }
          if (d.reasoning_content || d.reasoning) yield { reasoning: d.reasoning_content ?? d.reasoning };
          for (const tc of d.tool_calls ?? []) {
            yield { tool: { index: tc.index ?? 0, id: tc.id, name: tc.function?.name, args: tc.function?.arguments } };
          }
        }
      }
      yield* flush();
      // Closed without [DONE] or a finish reason: the connection dropped mid-reply.
      if (!finished) throw new EngineError(`${label}: the stream ended before the reply was complete`, true);
    } finally {
      clearTimeout(timer);
      clearInterval(watch);
      reader?.cancel().catch(() => {});
    }
  }
}

const kTokens = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(Math.round(n));
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** What Ankr reads from a Basalt GET /metrics body (pure, for tests). Draft acceptance and the rest are in its telemetry. */
export function basaltStatus(j: any) {
  const e = j?.engine ?? {}, live = j?.live ?? {};
  const total = Math.max(1, num(live.slots?.total) ?? num(e.batch_slots) ?? 1);
  const busy = Math.min(total, num(live.slots?.active) ?? 0);
  const queued = num(live.slots?.queue_depth) ?? num(live.queued) ?? 0;
  const state: string = live.state ?? 'idle';
  const ctx = num(e.max_context) || num(e.context) || undefined;
  // KV: against the engine's stated ceiling, else against the lanes' own context (each slot holds up to max_context).
  const used = num(live.kv?.used_tokens);
  const cap = num(live.kv?.capacity_tokens) || (ctx ? ctx * total : undefined);
  const kv = used != null && cap ? Math.min(1, used / cap) : undefined;
  // VRAM: what the engine's cards hold (experts, KV and the rest), and the experts' share.
  const gpus: any[] = Array.isArray(j?.hardware?.gpus) ? j.hardware.gpus : [];
  const MiB = 1024 * 1024;
  const vramMiB = Math.round(gpus.reduce((n, g) => n + (num(g?.mem_used) ?? 0), 0) / MiB);
  const expertBytes = gpus.reduce((n, g) => n + (num(g?.vram_parts?.experts) ?? 0), 0);
  const inVram = num(e.mx_vram) ?? num(e.expert_slots), inRam = num(e.mx_ram);
  const detail = [
    e.quant,
    inVram != null && `experts ${inVram} VRAM${expertBytes ? ` (${(expertBytes / 1024 ** 3).toFixed(1)} GiB)` : ''}${inRam ? ` · ${inRam} RAM` : ''}`,
    num(e.preemptions) ? `${e.preemptions} preemptions` : null,
  ].filter(Boolean).join(' · ') || undefined;
  const note = state === 'loading' ? `loading${num(live.load?.percent) != null ? ` ${Math.round(live.load.percent)}%` : ''}`
    : state === 'unloaded' ? 'model unloaded · loads on first request'
    : state === 'asleep' ? 'asleep · wakes on first request' : undefined;
  const models = (Array.isArray(j?.models) ? j.models : []).map((x: any) => String(x?.id ?? '')).filter(Boolean);
  return {
    state, model: e.model ? String(e.model) : models[0], models, ctx,
    version: e.version ?? e.engine ?? undefined,
    slots: { total, busy, queued }, kv, detail, note, vramMiB,
    // Engine-wide decode rate (all clients); 0 when nothing generates.
    tps: Math.round(num(live.tok_s) ?? 0),
    working: state === 'reading' || state === 'generating' || busy > 0,
    prefillTps: num(live.prefill_tok_s_mean) ? Math.round(live.prefill_tok_s_mean) : undefined,
    // Counted no work at all: nothing running or waiting (for the lost-request check).
    idle: ['idle', 'asleep', 'unloaded'].includes(state) && busy === 0 && queued === 0,
  };
}

/** Prompt tokens read so far over those to read, summed over Basalt /slots rows in prefill; null if none. */
export function basaltPrefill(rows: any[]) {
  const reading = rows.filter((r) => r?.state === 'prefill' && num(r.prompt_tokens));
  if (!reading.length) return null;
  const total = reading.reduce((n, r) => n + r.prompt_tokens, 0);
  const done = reading.reduce((n, r) => n + Math.min(r.prompt_tokens, num(r.prefill_done) ?? 0), 0);
  return { done, total };
}

/** Engine kinds known to take an assistant message's earlier reasoning back (as reasoning_content). */
export const replaysReasoning = (kind: EngineKind | undefined) => kind === 'ninfer';

/**
 * Messages as sent: stored reasoning becomes reasoning_content for engines that take it (NInfer
 * renders it into the prompt), and is left out for the rest, which may reject an unknown field.
 */
export function wireMessages(messages: Turn[], kind: EngineKind | undefined): unknown[] {
  if (!messages.some((m) => m.role === 'assistant' && m.reasoning !== undefined)) return messages;
  const replay = replaysReasoning(kind);
  return messages.map((m) => {
    if (m.role !== 'assistant' || m.reasoning === undefined) return m;
    const { reasoning, ...rest } = m;
    return replay && reasoning ? { ...rest, reasoning_content: reasoning } : rest;
  });
}

export interface ChatDelta {
  text?: string;
  reasoning?: string;
  tool?: { index: number; id?: string; name?: string; args?: string };
  /** Sent by engines that report usage on the stream (llama.cpp does in its last chunk). */
  usage?: { prompt: number; completion: number; cached?: number };
  finish?: string;
}

/** The port of an engine on this machine (the ports discovery would find it on), or undefined. */
function localPort(url: string): number | undefined {
  try {
    const u = new URL(url);
    if (!/^(127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0)$/.test(u.hostname)) return undefined;
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch { return undefined; }
}

export class EngineRegistry {
  engines = new Map<string, Engine>();
  private scanPorts: number[];
  private excludePorts: Set<number>;
  private timers: NodeJS.Timeout[] = [];

  private host: HostMonitor;

  constructor(configured: EngineConfig[], scanPorts: number[], host: HostMonitor) {
    this.host = host;
    for (const c of configured) this.engines.set(c.id, new Engine(c));
    // Ports of configured local engines are not scanned (while they stay configured).
    this.scanPorts = scanPorts;
    this.excludePorts = new Set(configured.flatMap((c) => localPort(c.url) ?? []));
  }

  /**
   * Apply a changed engine list (node.json edited while running): new engines are added, removed
   * ones dropped, and changed ones replaced. Unchanged engines keep their state. Discovered
   * engines are left alone. Returns a one-line summary, or null if nothing changed.
   */
  reconfigure(configured: EngineConfig[]): string | null {
    const changes: string[] = [];
    const want = new Map(configured.map((c) => [c.id, c]));
    for (const [id, e] of this.engines) {
      if (!e.cfg.discovered && !want.has(id)) { e.close(); this.engines.delete(id); changes.push(`removed ${id}`); }
    }
    for (const c of configured) {
      const cur = this.engines.get(c.id);
      const norm = { ...c, url: c.url.replace(/\/+$/, '') };
      if (cur && !cur.cfg.discovered && JSON.stringify(cur.cfg) === JSON.stringify(norm)) continue;
      const e = new Engine(c);
      cur?.close();
      this.engines.set(c.id, e);
      changes.push(`${cur ? 'updated' : 'added'} ${c.id} (${norm.url})`);
      void e.probe(this.host);
    }
    this.excludePorts = new Set(configured.flatMap((c) => localPort(c.url) ?? []));
    // A server that was found by scanning and is now configured would otherwise be there twice.
    for (const [id, e] of this.engines) {
      const port = e.cfg.discovered ? localPort(e.cfg.url) : undefined;
      if (port !== undefined && this.excludePorts.has(port)) { e.close(); this.engines.delete(id); }
    }
    return changes.length ? changes.join(', ') : null;
  }

  start() {
    const poll = () => this.pollAll();
    poll();
    this.timers.push(setInterval(poll, 2000));
    this.discover();
    this.timers.push(setInterval(() => this.discover(), 15_000));
  }

  stop() {
    this.timers.forEach(clearInterval);
    for (const e of this.list()) e.close();
  }

  get(id: string) { return this.engines.get(id); }
  list() { return [...this.engines.values()]; }
  statuses(): EngineStatus[] { return this.list().map((e) => e.status); }

  /** Engines with a probe in flight: a slow one (a remote engine timing out) is not probed twice
   *  at once, and does not hold back the others' figures. */
  private probing = new Set<Engine>();
  private pollAll() {
    for (const e of this.list()) {
      if (this.probing.has(e)) continue;
      this.probing.add(e);
      void e.probe(this.host).catch((err) => console.error(`[ankrd] probe ${e.cfg.id}: ${(err as Error).message}`)).finally(() => {
        this.probing.delete(e);
        // Forget a discovered engine that has been gone for a minute.
        if (e.cfg.discovered && e.downSince && Date.now() - e.downSince > 60_000 && this.engines.get(e.cfg.id) === e) { e.close(); this.engines.delete(e.cfg.id); }
        this.host.enginePids = new Map(this.list().flatMap((x) => x.status.pids.map((pid) => [pid, x.status.id] as [number, string])));
      });
    }
  }

  private discovering = false;
  /** Ports that answered as something other than an engine (a dev server), and until when that holds. */
  private notEngine = new Map<number, number>();
  /** Probe local ports for anything that answers like an inference server. */
  private async discover() {
    // A pass can outlast the interval (slow non-engine servers): never two at once.
    if (this.discovering) return;
    this.discovering = true;
    try { await this.discoverOnce(); } finally { this.discovering = false; }
  }

  private async discoverOnce() {
    const known = new Set(this.list().map((e) => e.cfg.url));
    // Fixed ports catch servers we can't see in /proc (containers, other users); process names catch
    // engines started on any port (e.g. NInfer on :8081).
    let byProcess: number[] = [];
    try { byProcess = engineListeners().map((l) => l.port); } catch { /* not Linux */ }
    const ports = [...new Set([...this.scanPorts, ...byProcess])].filter((p) => !this.excludePorts.has(p));
    const now = Date.now();
    await Promise.all(ports.map(async (port) => {
      const url = `http://127.0.0.1:${port}`;
      if (known.has(url) || (this.notEngine.get(port) ?? 0) > now) return;
      const e = new Engine({ id: `local-${port}`, url, discovered: true });
      const t0 = Date.now();
      await e.probe(this.host);
      if (e.status.state !== 'down' && !this.engines.has(e.cfg.id) && !this.excludePorts.has(port)) {
        e.status.label = `${e.status.kind} :${port}`;
        e.cfg.label = e.status.label;
        this.engines.set(e.cfg.id, e);
        this.notEngine.delete(port);
      } else {
        e.close();
        // Slow to say it is not an engine (a dev server that takes its time): ask again in 5 minutes,
        // not every 15 s. A refused port answers at once and is asked every pass (an engine may start).
        if (e.status.state === 'down' && !byProcess.includes(port) && Date.now() - t0 > 1000) this.notEngine.set(port, Date.now() + 300_000);
      }
    }));
  }
}

export { Engine };
