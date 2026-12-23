// Engine telemetry, normalized: NInfer (/v1/load counters + /stats + Prometheus /metrics) and Basalt
// (/metrics sections, Prometheus counters, and its pushed /api/state/stream). Fixtures are real
// captures from NInfer and Basalt on a GPU box (tests/fixtures/). Covers parsing, older builds without
// the optional routes, and the state stream's reconnect, silence watchdog and fallback to polling.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
const { waitFor } = await import('../server/wait.ts');
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const T = await import(S + 'enginetelemetry.ts');
let n = 0; const ok = (m) => { n++; console.log('ok', m); };
const fx = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const listen = async (handler) => { const s = http.createServer(handler); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };
const MiB = 1024 * 1024;

// T1. Prometheus text
{
  const p = new T.Prom('# HELP x y\n# TYPE x counter\nx_total 3\nx_total{a="1"} 4\ng{device="0",name="A \\"B\\""} 1.5\nh_bucket{le="+Inf"} 7\nbad line\n');
  assert.equal(p.get('x_total'), 3);
  assert.equal(p.get('x_total', { a: '1' }), 4);
  assert.equal(p.sum('x_total'), 7);
  assert.equal(p.all('g')[0].labels.name, 'A "B"');
  assert.equal(p.get('h_bucket', { le: '+Inf' }), 7);
  assert.equal(new T.Prom('v +Inf\n').get('v'), Infinity);
  assert.equal(p.sum('missing'), undefined);
  const real = new T.Prom(fx('ninfer/metrics.prom'));
  assert.equal(real.get('ninfer:requests_total'), 18);
  assert.equal(real.all('ninfer:gpu_temperature_celsius').length, 2);
  ok('T1 Prometheus parser: labels, escapes, sums, +Inf, junk lines; real NInfer text');
}

// T2. NInfer end to end: /v1/load (rates), /stats (scheduler, queue), /metrics (GPUs, counters)
const LOAD = JSON.parse(fx('ninfer/load.json')), STATS = JSON.parse(fx('ninfer/stats.json')), PROM = fx('ninfer/metrics.prom');
let load = LOAD, stats = STATS, legacy = false;
const nseen = [];
const nsrv = await listen((req, res) => {
  nseen.push(req.url);
  if (legacy && (req.url === '/stats' || req.url === '/metrics')) { res.statusCode = 404; return res.end('{"error":"not found"}'); }
  if (req.url === '/v1/load') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(load)); }
  if (req.url === '/stats') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(stats)); }
  if (req.url === '/metrics') { res.setHeader('content-type', 'text/plain'); return res.end(PROM); }
  if (req.url === '/health') return res.end('{"status":"ok","version":"test"}');
  res.statusCode = 404; res.end('{}');
});
{
  const reg = new EngineRegistry([{ id: 'nf', url: `http://127.0.0.1:${nsrv.address().port}`, kind: 'ninfer' }], [], host);
  const e = reg.get('nf');
  const p1 = Date.now();
  await e.probe(host);
  const p1end = Date.now();
  let t = e.status.telemetry;
  assert.equal(t.source, 'poll');
  assert.equal(t.gpus.length, 2);
  assert.deepEqual(t.gpus[0], { id: '0', util: 12, memUsedMiB: Math.round(65454014464 / MiB), memTotalMiB: Math.round(85899345920 / MiB), tempC: 41, powerW: 50, powerLimitW: 350, smClockMHz: 2370, memClockMHz: 13365 });
  assert.equal(t.gpus[1].memTotalMiB, 24576);
  assert.deepEqual(t.draft, { offered: 7692, accepted: 1797, rate: 0.234 });
  assert.deepEqual(t.cache, { hitTokens: 140841, promptTokens: 140841 + 50885, rate: 0.735 });
  assert.deepEqual(t.counters, { requests: 18, failed: 0, rejected: 0, cancelled: 0, recoveries: 0, pressure: 0 });
  assert.deepEqual(t.sched, { waiting: 0, prefilling: 0, decoding: 0, queueDepth: 0 });
  assert.equal(t.totals.generatedTokens, 3105);
  assert.equal(t.totals.prefillS, 14.5);
  assert.ok(Math.abs(t.totals.since - (Date.now() - 1840.06 * 1000)) < 5000);
  assert.equal(t.prefillTps, undefined, 'one sample: no rate yet');
  // Work happens: counters move, the scheduler has requests in each phase.
  // The next sample needs a later timestamp than the first (rates are per elapsed ms).
  await waitFor(() => Date.now() > p1end);
  const c = LOAD.counters;
  load = { ...LOAD, counters: { ...c, computed_prefill_tokens: c.computed_prefill_tokens + 2000, committed_decode_tokens: c.committed_decode_tokens + 100, decode_rounds: c.decode_rounds + 50, decode_row_rounds: c.decode_row_rounds + 150 }, requests: { ...LOAD.requests, running: 3, waiting: 2 } };
  stats = { ...STATS, scheduler: { ...STATS.scheduler, waiting: 2, prefilling: 1, materializing: 1, running: 3 }, queue: { depth: 2, entries: [] } };
  const p2 = Date.now();
  await e.probe(host);
  const p2end = Date.now();
  t = e.status.telemetry;
  // Each sample is taken during its probe, so the time between them lies within these bounds.
  const rate = (n) => [(n * 1000) / (p2end - p1), (n * 1000) / Math.max(1, p2 - p1end)];
  const within = (v, [lo, hi]) => v >= lo * 0.999 && v <= hi * 1.001;
  assert.ok(within(t.prefillTps, rate(2000)), `prefill rate ${t.prefillTps} not within ${rate(2000)}`);
  assert.ok(within(t.decodeTps, rate(100)), `decode rate ${t.decodeTps} not within ${rate(100)}`);
  assert.deepEqual(t.sched, { waiting: 2, prefilling: 2, decoding: 3, queueDepth: 2, decodeBatch: 3 });
  assert.equal(t.history.decode.length, 2);
  assert.equal(e.status.tps, Math.round(t.decodeTps));
  const promReads = nseen.filter((u) => u === '/metrics').length;
  assert.equal(promReads, 1, 'Prometheus text is not re-read on every poll');
  ok('T2 NInfer: GPUs, draft, prefix cache, counters, totals from Prometheus; live rates, batch and scheduler phases');

  // T3. an older build without /stats and /metrics: still the live figures, and the routes are not asked again soon
  legacy = true;
  const reg2 = new EngineRegistry([{ id: 'old', url: `http://127.0.0.1:${nsrv.address().port}`, kind: 'ninfer' }], [], host);
  const o = reg2.get('old');
  nseen.length = 0;
  await o.probe(host); await o.probe(host);
  t = o.status.telemetry;
  assert.equal(o.status.state, 'up');
  assert.equal(t.gpus, undefined);
  assert.equal(t.counters, undefined);
  assert.equal(t.draft, undefined);
  assert.ok(t.cache, 'prefix cache from /v1/load counters');
  assert.ok(t.sched, 'scheduler phases from /v1/load requests');
  assert.equal(nseen.filter((u) => u === '/stats').length, 1, '/stats 404 → not asked again');
  ok('T3 NInfer without /stats and /metrics: degrades to /v1/load figures, missing routes not re-polled');
  reg.stop(); reg2.stop();
}
nsrv.close();

// T4. Basalt /metrics sections (pure)
const BM = JSON.parse(fx('basalt/metrics.json'));
{
  const t = T.basaltTelemetry(BM, JSON.parse(fx('basalt/slots.json')), undefined, 'poll', 1797586100000);
  assert.deepEqual(t.gpus, [{ id: '1', name: 'NVIDIA Example GPU 80GB', util: 0, memUsedMiB: Math.round(67922362368 / MiB), memTotalMiB: Math.round(85899345920 / MiB), tempC: 38, powerW: 4, powerLimitW: 350, smClockMHz: 180, memClockMHz: 405 }]);
  assert.deepEqual(t.host, { cpu: 0.4, ramUsedMiB: Math.round(18866397184 / MiB), ramTotalMiB: Math.round(137438953472 / MiB) });
  assert.equal(t.recent.length, 7);
  assert.deepEqual(t.recent[0], { id: 'r_0007', at: 1797586063678, slot: 1, prompt: 23796, cached: 0, generated: 209, ttftS: 3.59, decodeTps: 203.8, durationS: 4.6, finish: 'stop' });
  assert.deepEqual(t.best, { prefillTps: 7462, decodeTps: 200.9 });
  assert.deepEqual(t.draft, { offered: 1118, accepted: 659, rate: 0.589 }, 'no Prometheus: over the recent requests');
  assert.deepEqual(t.cache, { hitTokens: 0, promptTokens: 91894, rate: 0 });
  assert.equal(t.history.decode.length, 60);
  assert.deepEqual(t.history.prefill.slice(21, 25), [7219, 7885, 7330, 6914]);
  assert.deepEqual(t.totals, { since: 1797585039000, requests: 7, promptTokens: 91894, cachedTokens: 0, generatedTokens: 1294, prefillS: 13, decodeS: 6.5 });
  assert.deepEqual(t.sched, { waiting: 0, prefilling: 0, decoding: 0, queueDepth: 0 });
  assert.equal(t.decodeTps, 0);
  assert.equal(t.prefillTps, undefined);
  assert.deepEqual(t.counters, { requests: 7, preemptions: 0 }, 'preemptions from engine facts');
  // Nothing but an empty body: no throw, nothing invented.
  const e = T.basaltTelemetry({}, null, undefined, 'poll');
  assert.equal(e.gpus, undefined); assert.equal(e.recent, undefined); assert.equal(e.counters, undefined);
  ok('T4 Basalt: GPUs with names, host, recent requests, best, draft, cache, history, totals from /metrics');
}

// T5. Basalt Prometheus counters
{
  const c = T.basaltPromCounters(new T.Prom(fx('basalt/metrics.prom')));
  assert.deepEqual(c.finished, { length: 1 });
  assert.equal(c.failed, 0); assert.equal(c.cancelled, 0); assert.equal(c.rejected, 0); assert.equal(c.preemptions, 0);
  assert.equal(c.draftOffered, 49); assert.equal(c.draftAccepted, 25);
  const m = 'model_name="m"';
  const bad = T.basaltPromCounters(new T.Prom(`basalt_requests_finished_total{${m},finished_reason="stop"} 9\nbasalt_requests_finished_total{${m},finished_reason="error"} 2\nbasalt_requests_finished_total{${m},finished_reason="cancel"} 1\nbasalt_kv_refused_total{${m},reason="admit"} 1\nbasalt_queue_refused_total{reason="full"} 3\n`));
  assert.equal(bad.failed, 2); assert.equal(bad.cancelled, 1); assert.equal(bad.rejected, 4);
  const t = T.basaltTelemetry(BM, null, bad, 'poll');
  assert.deepEqual(t.counters, { requests: 7, failed: 2, rejected: 4, cancelled: 1, preemptions: 0 });
  ok('T5 Basalt Prometheus: finish reasons → failed/cancelled, KV + queue refusals → rejected, lifetime drafts');
}

// T6. SSE framing
{
  const { events, rest } = T.sseEvents(': heartbeat\n\nevent: state\ndata: {"a":1}\n\r\nevent: state\r\ndata: {"b":\ndata: 2}\n\nevent: state\ndata: {"c"');
  assert.deepEqual(events, [{ event: 'state', data: '{"a":1}' }, { event: 'state', data: '{"b":\n2}' }]);
  assert.equal(rest, 'event: state\ndata: {"c"');
  ok('T6 SSE: heartbeats skipped, CRLF, multi-line data, partial tail kept');
}

// T7. StateStream: frames, reconnect after the server ends it, watchdog on silence, backoff on 404
{
  let conns = 0, mode = 'frames';
  const srv = await listen((req, res) => {
    conns++;
    if (mode === 'absent') { res.statusCode = 404; return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (mode === 'silent') return; // connected, then nothing at all
    res.write(': heartbeat\n\n');
    res.write(`event: state\ndata: ${JSON.stringify({ n: conns })}\n\n`);
    setTimeout(() => res.end(), 30); // the server drops it
  });
  const got = [];
  const st = new T.StateStream(`http://127.0.0.1:${srv.address().port}/api/state/stream`, () => undefined, (j) => got.push(j.n), [50, 50, 50], 300);
  st.open();
  await waitFor(() => got.length >= 3, { timeoutMs: 2000 });
  assert.ok(got.length >= 3, `frames across reconnects: ${got}`);
  assert.ok(conns >= 3);
  // Silent: connected but no bytes → aborted by the watchdog and retried.
  mode = 'silent';
  const before = conns;
  await waitFor(() => conns >= before + 2, { timeoutMs: 2000 });
  assert.ok(conns >= before + 2, 'a silent stream is dropped and reconnected');
  assert.equal(st.fresh(250), false, 'a silent stream is never "fresh"');
  // Absent route: backs off for minutes instead of hammering.
  mode = 'absent';
  st.close();
  const st2 = new T.StateStream(`http://127.0.0.1:${srv.address().port}/api/state/stream`, () => undefined, () => {}, [50], 300);
  const c0 = conns;
  st2.open();
  await sleep(400);
  assert.equal(conns - c0, 1, '404 → one try, then a long wait');
  st2.close();
  srv.close(); srv.closeAllConnections?.();
  ok('T7 state stream: frames across reconnects, silence watchdog, long backoff on 404, close stops it');
}

// T8. Basalt engine with its stream: pushed frames update status at once; probes skip /metrics while
// frames are fresh; a stream that stops → polling again; a stuck stream never holds up a probe.
{
  const frame0 = JSON.parse(fx('basalt/state.sse').split('\n').find((l) => l.startsWith('data: ')).slice(6));
  const clients = new Set();
  let streamMode = 'ok';
  const seen = [];
  const srv = await listen((req, res) => {
    seen.push(req.url);
    if (req.url === '/api/state/stream') {
      if (streamMode === 'down') { res.statusCode = 503; return res.end('{"error":{"message":"Too many UI streams (maximum 8)"}}'); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (streamMode === 'stuck') return;
      clients.add(res);
      res.write(`event: state\ndata: ${JSON.stringify(frame0)}\n\n`);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end(fx('basalt/health.json'));
    if (req.url === '/metrics') return res.end(fx('basalt/metrics.json'));
    if (req.url === '/metrics?format=prometheus') { res.setHeader('content-type', 'text/plain'); return res.end(fx('basalt/metrics.prom')); }
    if (req.url === '/slots') return res.end(fx('basalt/slots.json'));
    res.statusCode = 404; res.end('{}');
  });
  const push = (live) => { for (const c of clients) c.write(`event: state\ndata: ${JSON.stringify({ ...frame0, live: { ...frame0.live, ...live } })}\n\n`); };
  const url = `http://127.0.0.1:${srv.address().port}`;
  const reg = new EngineRegistry([{ id: 'bs', url, kind: 'basalt' }], [], host);
  const e = reg.get('bs');
  await e.probe(host);
  assert.equal(e.status.state, 'up');
  assert.equal(e.status.telemetry.source, 'poll', 'first probe polls');
  await waitFor(() => clients.size, { timeoutMs: 1000 });
  push({});
  await waitFor(() => e.status.telemetry.source === 'stream', { timeoutMs: 2000 });
  assert.equal(e.status.telemetry.source, 'stream', 'a pushed frame updates status without a probe');
  assert.equal(e.status.slots.total, 4, 'the frame\'s figures (4 lanes)');
  assert.deepEqual(e.status.telemetry.counters, { requests: 0, failed: 0, rejected: 0, cancelled: 0, preemptions: 0 }, 'frame totals + Prometheus counters');
  seen.length = 0;
  await e.probe(host);
  assert.ok(!seen.includes('/metrics') && !seen.includes('/slots'), `fresh frame: no /metrics poll (${seen})`);
  assert.equal(e.status.telemetry.source, 'stream');
  // Busy, pushed: decode rate and a slot reading its prompt show at once.
  const slots = frame0.slots.map((r, i) => i === 0 ? { ...r, is_processing: true, state: 'prefill', prompt_tokens: 10000, prefill_done: 2500 } : i === 1 ? { ...r, is_processing: true, state: 'decoding' } : r);
  for (const c of clients) c.write(`event: state\ndata: ${JSON.stringify({ ...frame0, slots, live: { ...frame0.live, state: 'generating', tok_s: 321.4, prefill_tok_s_mean: 6100, slots: { total: 4, active: 2, queue_depth: 1 }, queued: 1 } })}\n\n`);
  await waitFor(() => e.status.tps === 321, { timeoutMs: 1000 });
  assert.equal(e.status.tps, 321);
  assert.equal(e.status.note, 'prefill 25% of 10k · 6.1k tok/s');
  assert.deepEqual(e.status.telemetry.sched, { waiting: 1, prefilling: 1, decoding: 1, queueDepth: 1, decodeBatch: 1 });
  assert.equal(e.status.telemetry.prefillTps, 6100);
  assert.deepEqual(e.status.slots, { total: 4, busy: 2, queued: 1 });
  push({ state: 'idle', tok_s: null, slots: { total: 4, active: 0, queue_depth: 0 }, queued: 0 });
  await sleep(100);
  // The stream goes away (too many clients): once the last frame is stale, probes poll again.
  streamMode = 'down';
  for (const c of clients) c.destroy();
  await sleep(3200);
  seen.length = 0;
  await e.probe(host);
  assert.ok(seen.includes('/metrics'), 'stale frame → polled');
  assert.equal(e.status.telemetry.source, 'poll');
  assert.equal(e.status.state, 'up');
  // A stuck stream (connected, silent) never holds up a probe.
  reg.stop();
  streamMode = 'stuck';
  const reg2 = new EngineRegistry([{ id: 'bs2', url, kind: 'basalt' }], [], host);
  const e2 = reg2.get('bs2');
  await e2.probe(host);
  const t0 = Date.now();
  await e2.probe(host);
  assert.ok(Date.now() - t0 < 1000, 'probe did not wait on the stream');
  assert.equal(e2.status.state, 'up');
  assert.equal(e2.status.telemetry.source, 'poll');
  // stream: false turns it off.
  reg2.stop();
  const reg3 = new EngineRegistry([{ id: 'bs3', url, kind: 'basalt', stream: false }], [], host);
  seen.length = 0;
  await reg3.get('bs3').probe(host);
  assert.ok(!seen.includes('/api/state/stream'));
  reg3.stop();
  srv.close(); srv.closeAllConnections?.();
  ok('T8 Basalt engine: pushed frames update status at once, fresh frames replace polling, stale/stuck streams fall back to polling');
}

console.log(`telemetry: ${n} checks passed`);
