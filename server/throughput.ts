/** One performance model per loaded engine and served model. Rates are per stream, not
 * the engine's total decode counter. Use reported token counts and ignore tiny samples. */
type Rate = { samples: number; value: number; updated: number };
function update(previous: Rate | undefined, value: number) {
  if (previous && Date.now() - previous.updated >= 300_000) previous = undefined;
  const n = previous?.samples ?? 0;
  const weight = 1 / Math.min(8, n + 1);
  return { samples: n + 1, value: weight * value + (1 - weight) * (previous?.value ?? 0), updated: Date.now() };
}

export class Throughput {
  private prefill?: Rate;
  private decode = new Map<number, Rate>();
  private service = new Map<number, Rate>();
  private active = new Set<{ peak: number }>();

  /** Observe the peak number of in-flight streams while this completion ran, including
   * clients outside Ankr reported by the engine at admission. */
  enter(busy: number) {
    const current = { peak: Math.max(this.active.size, busy) + 1 };
    this.active.add(current);
    for (const other of this.active) other.peak = Math.max(other.peak, current.peak);
    return () => { this.active.delete(current); return current.peak; };
  }

  observe(streams: number, prompt: number, output: number, firstMs: number, decodeMs: number) {
    if (streams === 1 && prompt >= 256 && firstMs >= 10 && Number.isFinite(prompt))
      this.prefill = update(this.prefill, prompt / firstMs);
    if (output >= 32 && decodeMs >= 100 && Number.isFinite(output)) {
      this.decode.set(streams, update(this.decode.get(streams), output / decodeMs));
      this.service.set(streams, update(this.service.get(streams), firstMs + decodeMs));
    }
  }

  private measured(n: number, now: number) {
    const sample = this.decode.get(n);
    return sample && sample.samples >= 3 && now - sample.updated < 300_000 ? sample.value : undefined;
  }

  /** Keep the configured hard cap. Reduce background concurrency only after observing a
   * repeatable drop in aggregate throughput. Expiry permits a fresh trial after load changes. */
  capacity(limit: number, now: number) {
    let best = 0;
    for (let n = 1; n <= limit; n++) {
      const rate = this.measured(n, now);
      if (!rate) break;
      if (n * rate < best * 0.85) return n - 1;
      best = Math.max(best, n * rate);
    }
    return limit;
  }

  /** Estimate how long re-reading a conversation on a cold, idle engine takes. */
  reloadMs(tokens: number, now: number) {
    if (this.prefill && this.prefill.samples >= 2 && now - this.prefill.updated < 300_000)
      return Math.ceil(tokens / this.prefill.value);
    return 0;
  }

  /** Estimate when the oldest stream will release a lane. A running request may
   * outlive the mean, so this only adjusts a bounded wait, never the hard limits. */
  remainingMs(streams: number, oldestMs: number, now: number) {
    const duration = this.service.get(streams);
    if (!duration || duration.samples < 3 || now - duration.updated >= 300_000) return undefined;
    return Math.max(0, duration.value - oldestMs);
  }

  /** Compare equally ranked candidates by estimated time for the next output block. */
  blockMs(streams: number, now: number) {
    const rate = this.measured(streams, now);
    const single = this.measured(1, now);
    return rate ? 256 / rate : single ? 256 * streams / single : undefined;
  }
}
