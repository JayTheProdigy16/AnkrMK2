// Basalt engine support: detection from /health (service:"basalt"), and the telemetry read from
// /metrics and /slots (model, context, lanes, queue, KV, decode and prefill rates, VRAM, experts,
// draft acceptance, loading and idle states). The fixtures are real responses captured from a
// Basalt 0.8.0 server (tests/fixtures/basalt/), served by a fake server that can be switched busy.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry, basaltStatus, basaltPrefill } = await import(S + 'engines.ts');
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

const fx = (f) => JSON.parse(readFileSync(new URL(`./fixtures/basalt/${f}.json`, import.meta.url), 'utf8'));
const IDLE = fx('metrics');
const routes = { '/health': fx('health'), '/props': fx('props'), '/slots': fx('slots'), '/v1/models': fx('v1_models'), '/status': fx('status') };

// What the fake server answers: the captured payloads, with overrides per test.
let metrics = IDLE, slots = routes['/slots'], override = null;
const seen = [];
const srv = http.createServer((req, res) => {
  seen.push(req.url);
  res.setHeader('content-type', 'application/json');
  const o = override?.(req.url);
  if (o) { res.statusCode = o.status; return res.end(JSON.stringify(o.body)); }
  if (req.url === '/metrics') return res.end(JSON.stringify(metrics));
  if (req.url === '/slots') return res.end(JSON.stringify(slots));
  if (routes[req.url]) return res.end(JSON.stringify(routes[req.url]));
  res.statusCode = 404; res.end('{"error":"not found"}');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
// No kind configured: it has to be recognised (its /props also looks like llama.cpp's).
const reg = new EngineRegistry([{ id: 'bs', url, label: 'Basalt' }], [], host);
const eng = reg.get('bs');

// B1. detection and the idle snapshot
await eng.probe(host);
const s = eng.status;
assert.equal(s.kind, 'basalt', 'service:"basalt" in /health wins over the llama.cpp-like /props');
assert.equal(s.state, 'up');
assert.equal(s.model, 'example-moe');
assert.deepEqual(s.models, ['example-moe']);
assert.equal(s.ctx, 65536);
assert.equal(s.version, '0.8.0');
assert.deepEqual(s.slots, { total: 2, busy: 0, queued: 0 });
assert.equal(s.limit, 2);
assert.equal(s.kv, 0);
assert.equal(s.tps, 0);
assert.equal(s.prefillTps, undefined);
assert.equal(s.note, undefined);
assert.equal(s.detail, 'MXFP4 · experts 14336 VRAM (44.6 GiB)');
assert.equal(s.vramMiB, 64776, 'VRAM from the engine\'s own hardware report when the host maps no process');
assert.ok(!seen.includes('/slots'), 'idle: /slots is not read');
ok('B1 detected as basalt from /health; idle /metrics → model, 64k ctx, 2 lanes, KV 0, version, quant/experts, VRAM');

// B2. idle counts as "no work" for the lost-request check; busy does not
const t0 = Date.now();
await eng.probe(host);
assert.equal(eng.lostRequest(t0 - 60_000, t0 + 30_000), true, 'idle server: an old request is lost');
ok('B2 an idle Basalt counts as having no work (lost-request detection)');

// B3. reading a prompt: one slot prefilling, one request queued
metrics = { ...IDLE, live: { ...IDLE.live, state: 'reading', prompt_tokens: 24000, generated: 0, phase: null, prefill_tok_s_mean: 7219.4, queued: 1, slots: { total: 2, active: 1, queue_depth: 1 }, kv: { used_tokens: 24000, capacity_tokens: null } } };
slots = routes['/slots'].map((r, i) => i === 0 ? { ...r, is_processing: true, state: 'prefill', prompt_tokens: 24000, prefill_done: 12000 } : r);
await eng.probe(host);
assert.deepEqual(eng.status.slots, { total: 2, busy: 1, queued: 1 });
assert.equal(eng.status.prefillTps, 7219);
assert.equal(eng.status.note, 'prefill 50% of 24k · 7.2k tok/s');
assert.equal(eng.status.kv, 24000 / (65536 * 2), 'KV against the lanes\' context when Basalt states no ceiling');
assert.equal(eng.status.tps, 0, 'no decode yet');
assert.equal(eng.lostRequest(t0 - 60_000), false, 'busy: not lost');
ok('B3 prefill: busy/queued lanes, prefill tok/s, progress from /slots, KV fill');

// B4. generating on both slots, with an elastic-KV ceiling
metrics = { ...IDLE, live: { ...IDLE.live, state: 'generating', tok_s: 381.6, prefill_tok_s_mean: 7000, queued: 0, slots: { total: 2, active: 2, queue_depth: 0 }, kv: { used_tokens: 30000, capacity_tokens: 120000 } } };
slots = routes['/slots'].map((r) => ({ ...r, is_processing: true, state: 'decoding', tok_s: 190.8, prompt_tokens: 15000, prefill_done: 15000 }));
await eng.probe(host);
assert.equal(eng.status.tps, 382, 'engine-wide decode tok/s');
assert.equal(eng.status.prefillTps, undefined, 'no slot reads a prompt: no prefill rate');
assert.equal(eng.status.note, undefined);
assert.equal(eng.status.kv, 0.25);
assert.deepEqual(eng.status.slots, { total: 2, busy: 2, queued: 0 });
ok('B4 decode: engine tok/s, both lanes busy, KV against the stated ceiling');

// B5. loading weights (from /metrics), then starting (503 on every route, /health says basalt)
metrics = { ...IDLE, live: { ...IDLE.live, state: 'loading', load: { kind: 'weights', percent: 41.7, gib: 30 }, tok_s: null, slots: { total: 2, active: 0, queue_depth: 0 } } };
await eng.probe(host);
assert.equal(eng.status.state, 'loading');
assert.equal(eng.status.note, 'loading 42%');
override = (u) => ({ status: 503, body: { status: 'starting', service: 'basalt', api_key: false } });
await eng.probe(host);
assert.equal(eng.status.kind, 'basalt');
assert.equal(eng.status.state, 'loading');
assert.equal(eng.status.note, 'starting');
ok('B5 loading: percent from /metrics; 503 while starting is loading, not down');

// B6. unloaded and asleep are up (they load or wake on the first request); a key is required → auth
override = null;
metrics = { ...IDLE, live: { ...IDLE.live, state: 'asleep' } };
await eng.probe(host);
assert.equal(eng.status.state, 'up');
assert.equal(eng.status.note, 'asleep · wakes on first request');
override = (u) => u === '/metrics' ? { status: 401, body: { error: 'unauthorized' } } : null;
await eng.probe(host);
assert.equal(eng.status.state, 'auth');
ok('B6 asleep/unloaded stay routable with a note; 401 → auth');

// B7. the pure readers
const b = basaltStatus(IDLE);
assert.equal(b.idle, true);
assert.equal(b.working, false);
assert.deepEqual(basaltStatus({}).slots, { total: 1, busy: 0, queued: 0 }, 'an empty body does not throw');
assert.equal(basaltPrefill(routes['/slots']), null, 'idle slots: no prefill');
assert.deepEqual(basaltPrefill([{ state: 'prefill', prompt_tokens: 100, prefill_done: 40 }, { state: 'prefill', prompt_tokens: 300, prefill_done: null }, { state: 'decoding', prompt_tokens: 50 }]), { done: 40, total: 400 });
ok('B7 basaltStatus/basaltPrefill on real and partial payloads');

srv.close();
console.log(`basalt: ${n} checks passed`);
