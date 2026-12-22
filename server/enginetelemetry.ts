/**
 * Engine-reported telemetry, normalized (EngineTelemetry in types.ts). Pure readers for each engine's
 * sources, plus the small stateful pieces they need: counter rates, a rolling history, and Basalt's
 * pushed state stream.
 *   NInfer  /v1/load counters (rates) + /stats (scheduler, queue, decode batch) + /metrics (Prometheus:
 *           GPUs, request, draft and prefix-cache counters). Older builds may lack /stats or /metrics.
 *   Basalt  /metrics JSON (live, slots, requests, totals, best, hardware, history) or the same body
 *           pushed on /api/state/stream, + /metrics?format=prometheus (finish reasons, refusals, drafts).
 */
import type { EngineGpu, EngineRequest, EngineTelemetry } from './types.ts';

const MiB = 1024 * 1024;
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const round = (v: number | undefined, d = 0) => v == null ? undefined : Math.round(v * 10 ** d) / 10 ** d;
const mib = (bytes: unknown) => { const b = num(bytes); return b == null ? undefined : Math.round(b / MiB); };
/** Drop undefined fields, and the whole object when nothing is left. */
function compact<T extends object>(o: T): T | undefined {
  const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  return Object.keys(out).length ? out : undefined;
}
const ratio = (a: number, b: number) => b > 0 ? Math.round((1000 * a) / b) / 1000 : 0;

// ── Prometheus text ──

export interface PromSample { labels: Record<string, string>; value: number }

/** Prometheus text exposition, by metric name. Comments, histograms' suffixes and junk lines are kept as-is or skipped. */
export class Prom {
  readonly metrics = new Map<string, PromSample[]>();
  constructor(text: string) {
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)/.exec(line);
      if (!m) continue;
      const value = Number(m[4] === '+Inf' ? Infinity : m[4] === '-Inf' ? -Infinity : m[4]);
      if (Number.isNaN(value)) continue;
      const labels: Record<string, string> = {};
      for (const l of (m[3] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]] = l[2].replace(/\\(.)/g, (_, c) => c === 'n' ? '\n' : c);
      const list = this.metrics.get(m[1]) ?? [];
      list.push({ labels, value });
      this.metrics.set(m[1], list);
    }
  }
  get size() { return this.metrics.size; }
  all(name: string): PromSample[] { return this.metrics.get(name) ?? []; }
  /** One series' value (the first matching the labels given), or undefined. */
  get(name: string, labels: Record<string, string> = {}): number | undefined {
    return this.all(name).find((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v))?.value;
  }
  /** Sum over all series of a metric; undefined when it is absent. */
  sum(name: string): number | undefined {
    const l = this.all(name);
    return l.length ? l.reduce((n, s) => n + s.value, 0) : undefined;
  }
}

// ── rates and history ──

/** Per-second rates of monotonic counters between successive samples; a counter that went back (restart) restarts its baseline. */
export class CounterRates {
  private last: { t: number; v: Record<string, number> } | null = null;
  sample(v: Record<string, number | undefined>, now = Date.now()): Record<string, number> {
    const cur = Object.fromEntries(Object.entries(v).filter(([, x]) => num(x) != null)) as Record<string, number>;
    const prev = this.last;
    this.last = { t: now, v: cur };
    const out: Record<string, number> = {};
    if (!prev || now <= prev.t) return out;
    for (const [k, x] of Object.entries(cur)) {
      const p = prev.v[k];
      if (p != null && x >= p) out[k] = ((x - p) * 1000) / (now - prev.t);
    }
    return out;
  }
  /** Forget the baseline (the engine went away). */
  reset() { this.last = null; }
}

export const HISTORY_LEN = 60;

/** A short rolling history of prefill/decode rates for sparklines. */
export class RateHistory {
  prefill: number[] = [];
  decode: number[] = [];
  push(prefill: number | undefined, decode: number | undefined) {
    this.prefill.push(Math.round(prefill ?? 0));
    this.decode.push(Math.round(decode ?? 0));
    if (this.prefill.length > HISTORY_LEN) this.prefill.splice(0, this.prefill.length - HISTORY_LEN);
    if (this.decode.length > HISTORY_LEN) this.decode.splice(0, this.decode.length - HISTORY_LEN);
  }
  get value() { return { prefill: [...this.prefill], decode: [...this.decode] }; }
}

// ── NInfer ──

/** NInfer's Prometheus GPU series (per device label), as EngineGpu rows. */
export function ninferGpus(p: Prom): EngineGpu[] | undefined {
  const devices = new Set<string>();
  for (const name of ['ninfer:gpu_utilization_percent', 'ninfer:gpu_memory_used_bytes', 'ninfer:gpu_temperature_celsius'])
    for (const s of p.all(name)) if (s.labels.device != null) devices.add(s.labels.device);
  if (!devices.size) return undefined;
  return [...devices].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)).map((device) => {
    const g = (n: string) => p.get(`ninfer:${n}`, { device });
    return compact<EngineGpu>({
      id: device, name: p.all('ninfer:gpu_utilization_percent').find((s) => s.labels.device === device)?.labels.name,
      util: round(g('gpu_utilization_percent')), memUsedMiB: mib(g('gpu_memory_used_bytes')), memTotalMiB: mib(g('gpu_memory_total_bytes')),
      tempC: round(g('gpu_temperature_celsius')), powerW: round(g('gpu_power_watts')), powerLimitW: round(g('gpu_power_limit_watts')),
      smClockMHz: round(g('gpu_sm_clock_mhz')), memClockMHz: round(g('gpu_memory_clock_mhz')),
    })!;
  });
}

/**
 * NInfer telemetry from /v1/load (always), /stats and Prometheus /metrics (when the build serves them),
 * and the live rates Ankr measured from /v1/load's counters.
 */
export function ninferTelemetry(load: any, stats: any | undefined, prom: Prom | undefined,
  live: { prefillTps?: number; decodeTps?: number; decodeBatch?: number }, history: RateHistory, now = Date.now()): EngineTelemetry {
  const c = { ...(load?.counters ?? {}), ...(stats?.counters ?? {}) };
  const rq = stats?.scheduler ?? stats?.requests ?? load?.requests ?? {};
  const computed = num(c.computed_prefill_tokens) ?? prom?.get('llamacpp:prompt_tokens_total');
  const reused = prom?.get('ninfer:prefix_cache_hit_tokens_total') ?? num(c.reused_prompt_tokens);
  const generated = num(c.committed_decode_tokens) ?? prom?.get('llamacpp:tokens_predicted_total');
  const offered = prom?.get('ninfer:draft_tokens_total'), accepted = prom?.get('ninfer:draft_accepted_tokens_total');
  const uptime = num(stats?.uptime_seconds) ?? num(load?.uptime_seconds) ?? prom?.get('ninfer:uptime_seconds');
  const cancelled = prom && (prom.get('ninfer:waiting_cancelled_requests_total') != null || prom.get('ninfer:cancelled_prefills_total') != null)
    ? (prom.get('ninfer:waiting_cancelled_requests_total') ?? 0) + (prom.get('ninfer:cancelled_prefills_total') ?? 0) : undefined;
  return compact<EngineTelemetry>({
    at: now, source: 'poll',
    gpus: prom ? ninferGpus(prom) : undefined,
    prefillTps: round(live.prefillTps), decodeTps: round(live.decodeTps),
    draft: offered ? { offered, accepted: accepted ?? 0, rate: ratio(accepted ?? 0, offered) } : undefined,
    cache: reused != null && computed != null && reused + computed > 0 ? { hitTokens: reused, promptTokens: reused + computed, rate: ratio(reused, reused + computed) } : undefined,
    counters: prom ? compact({
      requests: prom.get('ninfer:requests_total'), failed: prom.get('ninfer:requests_failed_total'),
      rejected: prom.get('ninfer:requests_rejected_total'), cancelled,
      recoveries: prom.get('ninfer:engine_recoveries_total'), pressure: prom.sum('ninfer:context_pressure_events_total'),
    }) : undefined,
    sched: compact({
      waiting: num(rq.waiting), prefilling: num(rq.prefilling) != null ? (num(rq.prefilling) ?? 0) + (num(rq.materializing) ?? 0) : undefined,
      decoding: num(rq.running), queueDepth: num(stats?.queue?.depth),
      decodeBatch: round(live.decodeBatch, 1),
    }),
    history: history.value,
    totals: compact({
      since: uptime != null ? Math.round(now - uptime * 1000) : undefined, requests: prom?.get('ninfer:requests_total'),
      promptTokens: computed != null ? computed + (reused ?? 0) : undefined, cachedTokens: reused, generatedTokens: generated,
      prefillS: round(prom?.get('llamacpp:prompt_seconds_total'), 1), decodeS: round(prom?.get('llamacpp:tokens_predicted_seconds_total'), 1),
    }),
  })!;
}

// ── Basalt ──

/** Basalt's Prometheus counters Ankr shows: finish reasons, refusals and lifetime drafts. */
export function basaltPromCounters(p: Prom) {
  const finished = Object.fromEntries(p.all('basalt_requests_finished_total').map((s) => [s.labels.finished_reason ?? 'unknown', s.value]));
  const refusedKv = p.sum('basalt_kv_refused_total'), refusedQueue = p.sum('basalt_queue_refused_total');
  return {
    finished,
    failed: p.all('basalt_requests_finished_total').length ? finished.error ?? 0 : undefined,
    cancelled: p.all('basalt_requests_finished_total').length ? finished.cancel ?? 0 : undefined,
    rejected: refusedKv != null || refusedQueue != null ? (refusedKv ?? 0) + (refusedQueue ?? 0) : undefined,
    preemptions: p.sum('basalt_preemptions_total'),
    draftOffered: p.sum('basalt_draft_tokens_total'), draftAccepted: p.sum('basalt_draft_tokens_accepted_total'),
  };
}

/** Basalt's request rows (newest first), normalized. `time` is epoch seconds. */
export function basaltRequests(rows: unknown): EngineRequest[] | undefined {
  if (!Array.isArray(rows) || !rows.length) return undefined;
  return rows.slice(0, 8).map((r: any) => compact<EngineRequest>({
    id: r?.id != null ? String(r.id) : undefined, at: num(r?.time) != null ? Math.round(r.time * 1000) : undefined,
    slot: num(r?.slot), prompt: num(r?.prompt_tokens), cached: num(r?.reused), generated: num(r?.output_tokens),
    ttftS: round(num(r?.ttft_s), 2), decodeTps: round(num(r?.decode_tok_s), 1), durationS: round(num(r?.duration_s), 1),
    finish: typeof r?.finish === 'string' ? r.finish : undefined,
  }) ?? {});
}

/** Basalt's hardware section (now + static names) as EngineGpu rows and host figures. */
export function basaltHardware(hw: any, stat: any) {
  const names = new Map<number, string>((Array.isArray(stat?.gpus) ? stat.gpus : []).map((g: any) => [g?.index, g?.name]));
  const gpus = (Array.isArray(hw?.gpus) ? hw.gpus : []).map((g: any) => compact<EngineGpu>({
    id: String(g?.index ?? '?'), name: names.get(g?.index),
    util: round(num(g?.util)), memUsedMiB: mib(g?.mem_used), memTotalMiB: mib(g?.mem_total), tempC: round(num(g?.temp)),
    powerW: round(num(g?.power)), powerLimitW: round(num(g?.power_limit)), smClockMHz: num(g?.sm_clock), memClockMHz: num(g?.mem_clock),
  })!);
  const host = compact({ cpu: round(num(hw?.cpu), 1), ramUsedMiB: mib(hw?.ram_used), ramTotalMiB: mib(hw?.ram_total) });
  return { gpus: gpus.length ? gpus as EngineGpu[] : undefined, host };
}

const series = (v: unknown) => Array.isArray(v) ? v.map((x) => Math.round(num(x) ?? 0)) : undefined;

/**
 * Basalt telemetry from a /metrics body (or a state-stream frame, the same body plus `slots`), the
 * /slots rows when known, and its Prometheus counters when read.
 */
export function basaltTelemetry(j: any, rows: any[] | null | undefined, prom: ReturnType<typeof basaltPromCounters> | undefined,
  source: 'poll' | 'stream', now = Date.now()): EngineTelemetry {
  const live = j?.live ?? {}, t = j?.totals ?? {}, best = j?.best ?? {};
  const state: string = live.state ?? 'idle';
  const { gpus, host } = basaltHardware(j?.hardware, j?.hardware_static);
  const slotRows = Array.isArray(rows) ? rows : Array.isArray(j?.slots) ? j.slots : null;
  const count = (st: string) => slotRows ? slotRows.filter((r: any) => r?.is_processing && r?.state === st).length : undefined;
  const prefilling = count('prefill'), decoding = count('decoding');
  // Draft acceptance: lifetime from Prometheus, else over the recent requests.
  const reqs: any[] = Array.isArray(j?.requests) ? j.requests : [];
  const offered = prom?.draftOffered ?? reqs.reduce((n, r) => n + (num(r?.drafts_offered) ?? 0), 0);
  const accepted = prom?.draftAccepted ?? reqs.reduce((n, r) => n + (num(r?.drafts_accepted) ?? 0), 0);
  const prompt = num(t.prompt), reused = num(t.reused);
  const prefillLive = num(live.prefill_tok_s_mean);
  return compact<EngineTelemetry>({
    at: now, source, gpus, host,
    // A prefill rate only while some request reads its prompt; decode only while generating.
    prefillTps: (state === 'reading' || (prefilling ?? 0) > 0) && prefillLive ? Math.round(prefillLive) : undefined,
    decodeTps: num(live.tok_s) != null ? round(live.tok_s, 1) : 0,
    best: compact({ prefillTps: round(num(best.prefill?.tok_s)), decodeTps: round(num(best.decode?.tok_s), 1) }),
    draft: offered ? { offered, accepted, rate: ratio(accepted, offered) } : undefined,
    // Basalt's prompt total includes the reused prefix (its Prometheus query tokens are the same figure).
    cache: prompt ? { hitTokens: reused ?? 0, promptTokens: prompt, rate: ratio(reused ?? 0, prompt) } : undefined,
    counters: compact({
      requests: num(t.requests), failed: prom?.failed, rejected: prom?.rejected, cancelled: prom?.cancelled,
      preemptions: prom?.preemptions ?? num(j?.engine?.preemptions),
    }),
    sched: compact({
      waiting: num(live.slots?.queue_depth) ?? num(live.queued), prefilling, decoding,
      queueDepth: num(live.queued), decodeBatch: decoding || undefined,
    }),
    recent: basaltRequests(j?.requests),
    history: j?.history ? compact({ prefill: series(j.history.prefill_tok_s_mean), decode: series(j.history.tok_s) }) as EngineTelemetry['history'] : undefined,
    totals: compact({
      since: num(t.since) != null ? t.since * 1000 : num(j?.started) != null ? j.started * 1000 : undefined,
      requests: num(t.requests), promptTokens: prompt, cachedTokens: reused, generatedTokens: num(t.written),
      prefillS: num(t.prompt_ms) != null ? round(t.prompt_ms / 1000, 1) : undefined, decodeS: num(t.decode_ms) != null ? round(t.decode_ms / 1000, 1) : undefined,
    }),
  })!;
}

// ── Basalt state stream (SSE) ──

/** Reconnect backoff, and how long a connected stream may stay silent (Basalt heartbeats at least every 10 s). */
export const STREAM_RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
export const STREAM_SILENT_MS = 25_000;
/** A route the server doesn't have (404/405) is retried this rarely. */
export const STREAM_ABSENT_MS = 300_000;

/** Split SSE text into events; returns the complete events and the unfinished tail. */
export function sseEvents(buf: string): { events: { event: string; data: string }[]; rest: string } {
  const parts = buf.replace(/\r\n/g, '\n').split('\n\n');
  const rest = parts.pop() ?? '';
  const events = parts.map((p) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of p.split('\n')) {
      if (line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i), value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    return { event, data: data.join('\n') };
  }).filter((e) => e.data);
  return { events, rest };
}

/**
 * Subscribes to Basalt's /api/state/stream: each `state` event is a full /metrics body plus slot rows.
 * Reconnects with backoff when it drops or goes silent; `fresh()` says whether a recent frame can
 * stand in for polling. Never throws; a stream that can't connect just leaves polling in charge.
 */
export class StateStream {
  frame: { t: number; json: any } | null = null;
  connected = false;
  failures = 0;
  private ctl: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private running = false;

  private url: string;
  private key: () => string | undefined;
  private onFrame: (json: any) => void;
  private retry: number[];
  private silentMs: number;

  constructor(url: string, key: () => string | undefined, onFrame: (json: any) => void, retry = STREAM_RETRY_MS, silentMs = STREAM_SILENT_MS) {
    this.url = url;
    this.key = key;
    this.onFrame = onFrame;
    this.retry = retry;
    this.silentMs = silentMs;
  }

  /** Start (or keep) the subscription. */
  open() {
    this.closed = false;
    if (this.running || this.timer) return;
    void this.run();
  }

  close() {
    this.closed = true;
    this.connected = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ctl?.abort();
  }

  /** A frame newer than `ms` (the stream is live and current). */
  fresh(ms: number, now = Date.now()) { return !!this.frame && this.connected && now - this.frame.t <= ms; }

  private later(ms: number) {
    if (this.closed) return;
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, ms);
    this.timer.unref?.();
  }

  private async run() {
    if (this.closed || this.running) return;
    this.running = true;
    const ctl = this.ctl = new AbortController();
    let silent: NodeJS.Timeout | undefined;
    const arm = () => { clearTimeout(silent); silent = setTimeout(() => ctl.abort(), this.silentMs); silent.unref?.(); };
    let wait = this.retry[Math.min(this.failures, this.retry.length - 1)];
    try {
      arm();
      const k = this.key();
      const r = await fetch(this.url, { signal: ctl.signal, headers: { Accept: 'text/event-stream', ...(k ? { Authorization: `Bearer ${k}` } : {}) } });
      if (!r.ok || !r.body) {
        if (r.status === 404 || r.status === 405) wait = STREAM_ABSENT_MS;
        await r.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${r.status}`);
      }
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '', got = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += value;
        const { events, rest } = sseEvents(buf);
        buf = rest.length > 4 * MiB ? '' : rest;
        for (const e of events) {
          if (e.event !== 'state') continue;
          let json: any;
          try { json = JSON.parse(e.data); } catch { continue; }
          this.connected = got = true;
          this.failures = 0;
          this.frame = { t: Date.now(), json };
          try { this.onFrame(json); } catch { /* the reader must not kill the stream */ }
        }
      }
      // Ended cleanly: reconnect soon if it delivered frames, else back off as for a failure.
      if (got) wait = this.retry[0];
      else this.failures++;
    } catch {
      this.failures++;
    } finally {
      clearTimeout(silent);
      this.connected = false;
      this.running = false;
      if (this.ctl === ctl) this.ctl = null;
    }
    this.later(wait);
  }
}
