// Lost requests and stuck affinity. A connection dropped on the way (VPN or Wi-Fi reset) can leave a
// request open on our side for minutes while the server has no record of it: the engine notices the
// server reporting no work and fails the request (transient), instead of waiting out the 15-minute
// first-chunk timeout. And a conversation bound to a busy engine takes a free lane on a same-model
// engine after STICKY_MAX_WAIT_MS, so held lanes can't stall everything bound there.
import assert from 'node:assert/strict';
import http from 'node:http';
const { waitFor } = await import('../server/wait.ts');
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry, EngineError } = await import(S + 'engines.ts');
const { Scheduler, STICKY_MAX_WAIT_MS } = await import(S + 'scheduler.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

// A NInfer-like server whose chat requests never answer, and whose /v1/load counts `work` requests.
let work = 0;
const hung = [];
const srv = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/load') return res.end(JSON.stringify({ object: 'ninfer.load', model: 'qwen-x', capacity: { max_concurrency: 4, max_context: 32768 }, requests: { admitted: work, running: work, waiting: 0 } }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen-x', context_length: 32768 }] }));
    if (req.url === '/health') return res.end('{"status":"ok"}');
    res.statusCode = 404; return res.end('{}');
  }
  for await (const _ of req) { /* drain */ }
  hung.push(res); // never answers: the "server" lost it
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([{ id: 'nf', url: `http://127.0.0.1:${srv.address().port}`, label: 'NF', kind: 'ninfer', maxConcurrency: 4 }], [], host);
reg.start();
const eng = reg.get('nf');
await waitFor(() => eng.status.state === 'up', { timeoutMs: 5000 });
assert.equal(eng.status.state, 'up');

// L1: the server reports work → the request is not declared lost (the unit check, with a fake clock).
work = 1;
await eng.probe(host);
assert.equal(eng.lostRequest(Date.now() - 60_000), false, 'server busy: not lost');
work = 0;
await eng.probe(host);
const t0 = Date.now();
assert.equal(eng.lostRequest(t0, t0 + 20_000), false, 'within the grace period after sending');
assert.equal(eng.lostRequest(t0, t0 + 26_000), true, 'idle 15 s after the 10 s grace: lost');
ok('L1 lostRequest: busy server or recent send is not lost; a quiet server past grace is');

// L2: end to end, a hung request fails as lost within ~30 s, as a transient (retryable) error.
const started = Date.now();
let err;
try {
  for await (const _ of eng.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 16 }, new AbortController().signal)) { /* none */ }
} catch (e) { err = e; }
const took = Date.now() - started;
assert.ok(err instanceof EngineError, String(err));
assert.ok(err.transient, 'retryable');
assert.match(err.message, /no record of this request/);
assert.ok(took < 40_000, `failed after ${took} ms, not the 15-minute first-chunk timeout`);
ok(`L2 hung request on a quiet server fails as lost after ${Math.round(took / 1000)} s (transient)`);
for (const r of hung) r.destroy();
reg.stop?.();
srv.close();

// L3: affinity yields after STICKY_MAX_WAIT_MS. Two fake engines serving the same model; the job is
// bound to A, which is full; B is free. Before the limit it waits for A; after it, B takes it.
const fake = (id) => ({
  status: { id, label: id, state: 'up', roles: ['interactive', 'subagent', 'background'], model: 'qwen-x', limit: 1, slots: { total: 1, busy: 0, queued: 0 }, gpus: [] },
  cooling: () => false, stickable: () => true, lanes() { return 1; },
});
const A = fake('A'), B = fake('B');
const fakeReg = { list: () => [A, B] };
const sched = new Scheduler(fakeReg, { ...DEFAULT_POLICY, maxActive: 8, maxSubagents: 8 }, () => null);
// Fill A with one running job.
const holder = await sched.acquire({ messages: [], priority: 'interactive', prefer: 'A', pooled: true, adaptive: false }, new AbortController().signal, () => {});
assert.equal(holder.engine, A);
let notes = [];
const p = sched.acquire({ messages: [], priority: 'interactive', prefer: 'A', pooled: true, adaptive: false }, new AbortController().signal, (_, reason) => notes.push(reason));
const queued = sched.jobs().find((j) => j.state === 'queued');
queued.enqueuedAt = Date.now() - 15_000; // past the pool wait, before the affinity limit
sched.tick();
assert.equal(sched.jobs().filter((j) => j.state === 'queued').length, 1, 'still waits for its own engine');
assert.match(notes.at(-1), /stays on it/);
queued.enqueuedAt = Date.now() - STICKY_MAX_WAIT_MS - 1000;
sched.tick();
const got = await p;
assert.equal(got.engine, B, 'moved to the free same-model engine');
ok(`L3 a bound conversation waits for its busy engine, then takes the free one after ${STICKY_MAX_WAIT_MS / 1000} s`);
holder.release(); got.release();

console.log(`${n} lost-request scenarios passed`);
process.exit(0);
