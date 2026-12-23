/**
 * Waiting for something to become true, instead of sleeping for a guessed duration. `check` runs
 * at once, then after 100, 200, 400, 400… ms (startMs doubling up to maxMs) until it returns a
 * truthy value or timeoutMs has passed. The last check runs at
 * the deadline. Resolves with the value, or undefined on timeout or abort. Used by the server and
 * by the tests.
 */
export interface WaitOptions {
  /** Give up after this long. Default 5000. */
  timeoutMs?: number;
  /** First pause between checks. Default 100. */
  startMs?: number;
  /** Longest pause between checks. Default 400. */
  maxMs?: number;
  signal?: AbortSignal;
}

export async function waitFor<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, opts: WaitOptions = {}): Promise<T | undefined> {
  const { timeoutMs = 5000, startMs = 100, maxMs = 400, signal } = opts;
  const deadline = Date.now() + timeoutMs;
  let pause = Math.max(1, startMs);
  for (;;) {
    if (signal?.aborted) return undefined;
    const v = await check();
    if (v) return v as T;
    const left = deadline - Date.now();
    if (left <= 0) return undefined;
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, Math.min(pause, left));
      function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
      signal?.addEventListener('abort', done, { once: true });
    });
    pause = Math.min(pause * 2, maxMs);
  }
}
