// Engine pooling by detected model: two fake engines whose served model can be swapped at runtime.
// Different models → routing exactly as configured; the same model → interchangeable (spill-over,
// reviewer placement, a waiting conversation moving to the idle engine); a model swapped on a pinned
// engine → the conversation follows its model, with a notice; a request naming a model the engine
// no longer serves is retried after the model is re-read.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry, sameModel } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s }), F = (r) => chunk({}, r), DONE = 'data: [DONE]\n\n';
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

assert.ok(sameModel('/models/Qwen3-35B-A3B.gguf', 'qwen3-35b-a3b'));
assert.ok(!sameModel('qwen3-35b', 'qwen3-8b'));
assert.ok(!sameModel(undefined, undefined), 'unknown models are never the same');
ok('P0 model identity: base name, case-insensitive; unknown never matches');

const models = { A: 'alpha', B: 'beta' };
const hits = []; let mainScript = []; let delaySub = 0; let delayMain = 0;
function engine(name) {
  const srv = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/health') return res.end('{"status":"ok"}');
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: models[name], context_length: 32768 }] })); }
      res.statusCode = 404; return res.end('{}');
    }
    let body = ''; for await (const c of req) body += c;
    const b = JSON.parse(body);
    // A real server refuses a model name it does not serve.
    if (b.model !== models[name]) { res.statusCode = 404; return res.end(JSON.stringify({ error: { message: `model '${b.model}' not found` } })); }
    const sys = b.messages[0]?.content ?? '';
    const who = /You are a subagent/.test(sys) ? 'sub' : /QC reviewer/.test(sys) ? 'qc' : 'main';
    hits.push({ engine: name, who, t: Date.now(), task: b.messages.find((m) => m.role === 'user')?.content?.slice(0, 40), sys: who === 'main' ? sys : undefined });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (who === 'main') {
      if (delayMain) await sleep(delayMain);
      for (const s of mainScript.shift() ?? [T('done'), F('stop'), DONE]) res.write(s);
    } else if (who === 'qc') { res.write(T('VERDICT: ACCEPT\nfine')); res.write(F('stop')); res.write(DONE); }
    else { if (delaySub) await sleep(/slow/.test(b.messages[1]?.content ?? '') ? delaySub : 50); res.write(T(`sub answer from ${name}`)); res.write(F('stop')); res.write(DONE); }
    res.end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}
const A = await engine('A'), B = await engine('B');
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([
  { id: 'eng-a', url: `http://127.0.0.1:${A.port}`, label: 'Big GPU', kind: 'openai', maxConcurrency: 1, idleTimeoutS: 10, firstChunkTimeoutS: 10 },
  { id: 'eng-b', url: `http://127.0.0.1:${B.port}`, label: 'Small GPU', kind: 'openai', maxConcurrency: 1, idleTimeoutS: 10, firstChunkTimeoutS: 10 },
], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
scheduler.poolWaitMs = 1500;
const ticker = setInterval(() => scheduler.tick(), 100);
const routing = { pilot: ['eng-a'], capable: ['eng-a'], light: ['eng-b'] };
const base = mkdtempSync(join(tmpdir(), 'ankr-pooling-'));
const agents = new Agents(scheduler, { workspaceRoot: join(base, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0, routing: () => routing, engines: () => reg.statuses() });
const waitModels = async (a, b) => {
  for (let i = 0; i < 40; i++) {
    const st = Object.fromEntries(reg.statuses().map((e) => [e.id, e]));
    if (st['eng-a']?.state === 'up' && st['eng-b']?.state === 'up' && st['eng-a'].model === a && st['eng-b'].model === b) return;
    await sleep(150);
  }
  throw new Error(`engines did not report ${a}/${b}: ${JSON.stringify(reg.statuses().map((e) => [e.id, e.state, e.model]))}`);
};
await waitModels('alpha', 'beta');
assert.equal(reg.get('eng-a').status.ctx, 32768, 'context size detected from /v1/models context_length');

let runN = 0;
function run(message, script, thread) {
  if (script) mainScript = script;
  const runId = `p${++runN}`; const events = []; const from = hits.length;
  return new Promise((resolve) => {
    const off = agents.onEvent((id, _s, ev) => {
      if (!id.startsWith(runId)) return;
      events.push(ev);
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); resolve({ ev, events, hits: hits.slice(from) }); }
    });
    agents.start({ runId, threadId: thread ?? `pt${runN}`, workspace: 'w', message });
  });
}
const spawn = (id, o) => C(0, id, 'spawn_subagent', JSON.stringify({ review: false, background: false, ...o }));
const notices = (r) => r.events.filter((e) => e.type === 'notice').map((e) => e.text);

// P1. different models: two capable jobs both wait for the capable engine; a light job's review goes to capable;
// the pilot keeps waiting for its (busy) engine past the pool wait; the tier guide keeps "the more powerful model".
// Two conversations contend for the pilot engine: X holds it for 3 s; Y (already on it) waits.
const contend = async (threadY) => {
  delayMain = 3000;
  const step = [T('ok'), F('stop'), DONE];
  mainScript = [step, step];
  const x = run('hold the pilot', null);
  await sleep(300);
  const y = run('wait for it', null, threadY);
  const [rx, ry] = await Promise.all([x, y]);
  delayMain = 0;
  return { x: rx.hits.find((h) => h.who === 'main'), y: ry.hits.find((h) => h.who === 'main'), ry };
};
let r = await run('warm', [[T('hi'), F('stop'), DONE]], 'pilot-1');
assert.equal(r.hits[0].engine, 'A');
assert.match(r.hits[0].sys, /Set tier "capable" to run on Big GPU, alpha, the more powerful model/);
let c = await contend('pilot-1');
assert.equal(c.y.engine, 'A', 'the pilot stays on its engine when the idle one serves another model');
assert.ok(c.y.t - c.x.t >= 2500, `it waited for the busy engine past the pool wait (${c.y.t - c.x.t} ms)`);
r = await run('light job reviewed', [[spawn('d2', { title: 'L', task: 'light job', review: true })], [T('ok'), F('stop'), DONE]].map((s) => s.length === 1 ? [...s, F('tool_calls'), DONE] : s));
assert.equal(r.hits.find((h) => h.who === 'sub').engine, 'B');
assert.equal(r.hits.find((h) => h.who === 'qc').engine, 'A', 'different models: the reviewer uses the capable tier as configured');
delaySub = 800;
r = await run('two capable', [[C(0, 'd3', 'spawn_subagent', JSON.stringify({ title: 'C1', task: 'slow one', tier: 'capable', review: false, background: false })), C(1, 'd4', 'spawn_subagent', JSON.stringify({ title: 'C2', task: 'slow two', tier: 'capable', review: false, background: false })), F('tool_calls'), DONE], [T('ok'), F('stop'), DONE]]);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => h.engine), ['A', 'A'], 'capable work never spills to an engine with another model');
delaySub = 0;
ok('P1 different models: tiers routed exactly as configured (no pooling), reviewer on capable, "more powerful model" wording');

// P2. the same model on both: capable work spills to the idle engine, reviews stay in the subagent's pool,
// a waiting pilot moves to the idle engine after the pool wait, and the tier guide says the tiers are the same model.
models.B = 'alpha';
await waitModels('alpha', 'alpha');
delaySub = 800;
r = await run('two capable, same model', [[C(0, 's3', 'spawn_subagent', JSON.stringify({ title: 'C1', task: 'slow one', tier: 'capable', review: false, background: false })), C(1, 's4', 'spawn_subagent', JSON.stringify({ title: 'C2', task: 'slow two', tier: 'capable', review: false, background: false })), F('tool_calls'), DONE], [T('ok'), F('stop'), DONE]]);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => h.engine).sort(), ['A', 'B'], 'same model: capable work uses the idle engine');
assert.match(r.hits.find((h) => h.who === 'main').sys, /Both serve the same model right now, so the tier only chooses which engine starts the work/);
assert.doesNotMatch(r.hits.find((h) => h.who === 'main').sys, /the more powerful model/);
delaySub = 0;
r = await run('light job reviewed, same model', [[spawn('s5', { title: 'L', task: 'light job', review: true }), F('tool_calls'), DONE], [T('ok'), F('stop'), DONE]]);
assert.equal(r.hits.find((h) => h.who === 'qc').engine, 'B', 'same model: the reviewer stays in the subagent\'s pool');
r = await run('warm', [[T('hi'), F('stop'), DONE]], 'pilot-2');
assert.equal(r.hits[0].engine, 'A');
// By default a conversation bound to its engine is not moved by idle rebalancing (a cold re-read costs more than the wait).
c = await contend('pilot-2');
assert.equal(c.y.engine, 'A', 'rebalance off: the waiting conversation stays on its engine');
assert.ok(c.y.t - c.x.t >= 2500, `it waited for its engine (${c.y.t - c.x.t} ms)`);
scheduler.rebalance = true;
c = await contend('pilot-2');
scheduler.rebalance = false;
assert.equal(c.x.engine, 'A');
assert.equal(c.y.engine, 'B', 'after the pool wait, the waiting conversation moved to the idle same-model engine');
assert.ok(c.y.t - c.x.t >= 1000 && c.y.t - c.x.t < 2800, `moved after the pool wait, before A freed up (${c.y.t - c.x.t} ms)`);
assert.ok(notices(c.ry).some((x) => /^Moved to Small GPU: it serves the same model \(alpha\) and was idle, while Big GPU was busy/.test(x)), notices(c.ry).join(' | '));
ok('P2 same model: spill-over for any tier, reviewer in the subagent\'s pool; a bound conversation stays, or with rebalance on moves after the pool wait');

// P3. the model on the engine a conversation is pinned to is swapped: it follows its model to the other engine, with a notice.
r = await run('pin', [[T('on A'), F('stop'), DONE]], 'swap-thread');
const pinned = r.hits.find((h) => h.who === 'main').engine;
const other = pinned === 'A' ? 'B' : 'A';
models[pinned] = 'gamma';
await waitModels(models.A, models.B);
r = await run('after the swap', [[T('still alpha'), F('stop'), DONE]], 'swap-thread');
assert.equal(r.hits.find((h) => h.who === 'main').engine, other, 'it follows its model (alpha) instead of staying on the swapped port');
assert.ok(notices(r).some((x) => /^Moved to .*now serves another model \(gamma\)/.test(x)), notices(r).join(' | '));
// No engine serves its model any more: it continues on another model, and says so.
models[other] = 'delta';
await waitModels(models.A, models.B);
r = await run('both swapped', [[T('on a new model'), F('stop'), DONE]], 'swap-thread');
assert.equal(r.ev.type, 'done');
assert.ok(notices(r).some((x) => /^The model changed: this conversation was on alpha and continues on (gamma|delta)/.test(x)), notices(r).join(' | '));
ok('P3 a model swapped under a pinned conversation: it follows its model, else continues with a notice, never silently');

// P4. a request names a model the engine stopped serving (swapped between polls): re-read and retried.
reg.stop();
const eA = reg.get('eng-a');
models.A = 'epsilon';
const p4 = run('stale name', [[T('recovered'), F('stop'), DONE]], 'stale-thread');
let saw = false;
for (let i = 0; i < 60 && !saw; i++) { await sleep(100); saw = hits.length > 0 && agents.replay(`p${runN}`, 0).some(({ ev }) => ev.type === 'notice' && /does not serve/.test(ev.text)); }
assert.ok(saw, 'the refusal was reported as a model mismatch');
await eA.probe(host);
await reg.get('eng-b').probe(host);
r = await p4;
assert.equal(r.ev.type, 'done', JSON.stringify(notices(r)));
assert.equal(r.ev.text, 'recovered');
assert.equal(eA.status.model, 'epsilon');
ok('P4 a "model not found" refusal re-reads the engine\'s model and the request is retried');

console.log(`${n} pooling scenarios passed`);
clearInterval(ticker); A.srv.close(); B.srv.close(); process.exit(0);
