import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { waitFor } = await import('../server/wait.ts');
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s }), F = (r) => chunk({}, r), DONE = 'data: [DONE]\n\n';
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

// Two engines. Each answers by who is asking: the main agent follows `mainScript`, subagents and reviewers get canned replies.
const hits = []; let mainScript = []; let delayMain = 0; let delaySub = 0;
function engine(name) {
  const srv = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/health') return res.end('{"status":"ok"}');
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(`{"data":[{"id":"model-${name}"}]}`); }
      res.statusCode = 404; return res.end('{}');
    }
    let body = ''; for await (const c of req) body += c;
    const b = JSON.parse(body);
    const sys = b.messages[0]?.content ?? '';
    const who = /You are a subagent/.test(sys) ? 'sub' : /QC reviewer/.test(sys) ? 'qc' : 'main';
    hits.push({ engine: name, who, task: b.messages.at(-1)?.content?.replace(/\n\n\(Step budget: [^)]*\)$/, '').replace(/\n\n## (Context: the user's request|Time)\n[\s\S]*$/, '').slice(0, 60), sys: who === 'main' ? sys : undefined });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (who === 'main') {
      if (delayMain) await sleep(delayMain);
      const step = mainScript.shift() ?? [T('done'), F('stop'), DONE];
      for (const s of step) res.write(s);
    } else if (who === 'qc') res.write(T('VERDICT: ACCEPT\nfine')), res.write(F('stop')), res.write(DONE);
    else if (/^multi/.test(b.messages[1]?.content ?? '') && b.messages.filter((m) => m.role === 'assistant').length < 2) {
      // a multi-step subagent: two tool steps (each slower for "multi slow"), then its answer
      await sleep(/^multi slow/.test(b.messages[1].content) ? 500 : 120);
      const k = b.messages.filter((m) => m.role === 'assistant').length;
      res.write(C(0, `m${k}-${Math.random().toString(36).slice(2, 7)}`, 'list_files', '{}')); res.write(F('tool_calls')); res.write(DONE);
    }
    else { if (delaySub) await sleep(delaySub); res.write(T(`sub answer from ${name}`)); res.write(F('stop')); res.write(DONE); }
    res.end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}
const A = await engine('A'), B = await engine('B');
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([
  { id: 'eng-a', url: `http://127.0.0.1:${A.port}`, label: 'Big GPU', kind: 'openai', maxConcurrency: 1, idleTimeoutS: 5, firstChunkTimeoutS: 5 },
  { id: 'eng-b', url: `http://127.0.0.1:${B.port}`, label: 'Small GPU', kind: 'openai', maxConcurrency: 4, idleTimeoutS: 5, firstChunkTimeoutS: 5 },
], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 200);
let routing = { pilot: [String(A.port)], capable: ['Big GPU'], light: ['eng-b'] };
const base = mkdtempSync(join(tmpdir(), 'ankr-routing-'));
const agents = new Agents(scheduler, { workspaceRoot: join(base, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0, routing: () => routing, engines: () => reg.statuses() });
await waitFor(() => reg.statuses().every((e) => e.state === 'up'), { timeoutMs: 6000 });
assert.ok(reg.statuses().every((e) => e.state === 'up'), 'both engines up');

let runN = 0;
function run(message, script, onEvent) {
  mainScript = script;
  const runId = `r${++runN}`; const events = []; const from = hits.length;
  return new Promise((resolve) => {
    const off = agents.onEvent((id, _s, ev) => {
      if (!id.startsWith(runId)) return;
      events.push(ev); onEvent?.(ev, id);
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); resolve({ ev, events, hits: hits.slice(from) }); }
    });
    agents.start({ runId, threadId: `t${runN}`, workspace: 'w', message });
  });
}

// R1. pilot on A; light subagent on B; capable subagent and its reviewer on A
let r = await run('do two things', [
  [C(0, 'a', 'spawn_subagent', JSON.stringify({ title: 'Quick check', task: 'check uptime', tier: 'light', review: false, background: false })), C(1, 'b', 'spawn_subagent', JSON.stringify({ title: 'Hard fix', task: 'fix the bug', tier: 'capable', background: false })), F('tool_calls'), DONE],
  [T('All done.'), F('stop'), DONE],
]);
assert.equal(r.ev.type, 'done');
assert.ok(r.hits.filter((h) => h.who === 'main').every((h) => h.engine === 'A'), `pilot always on A: ${JSON.stringify(r.hits)}`);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => `${h.task.slice(0, 12)}@${h.engine}`).sort(), ['check uptime@B', 'fix the bug@A']);
assert.ok(r.hits.filter((h) => h.who === 'qc').every((h) => h.engine === 'A'), 'reviewer on the capable engine');
ok('R1 pilot → pilot engine; light subagent → light engine; capable subagent and QC → capable engine');

// R2. the pilot waits for its (busy) engine instead of switching to the free one
delayMain = 700;
const [x, y] = await Promise.all([run('first', [[T('one'), F('stop'), DONE]]), (async () => { await sleep(100); return run('second', [[T('two'), F('stop'), DONE]]); })()]);
delayMain = 0;
assert.ok([...x.hits, ...y.hits].filter((h) => h.who === 'main').every((h) => h.engine === 'A'), 'both pilots on A, one after the other (A takes 1 at a time)');
assert.ok(y.events.some((e) => e.type === 'queued'), 'the second one queued for A rather than using B');
ok('R2 a busy pilot engine means waiting, not switching engines mid-conversation');

// R3. defaults and forcing: no tier → capable; routing.subagents "light" forces light
r = await run('default tier', [[C(0, 'c', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'default tier job', review: false, background: false })), F('tool_calls'), DONE], [T('ok'), F('stop'), DONE]]);
assert.equal(r.hits.find((h) => h.who === 'sub').engine, 'B', 'no tier → light');
routing = { ...routing, subagents: 'light' };
r = await run('forced light', [[C(0, 'd', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'forced job', tier: 'capable', review: false, background: false })), F('tool_calls'), DONE], [T('ok'), F('stop'), DONE]]);
assert.equal(r.hits.find((h) => h.who === 'sub').engine, 'B', 'routing.subagents light wins');
routing = { pilot: [String(A.port)], capable: ['Big GPU'], light: ['eng-b'] };
ok('R3 subagents default to light; routing.subagents can force a tier');

// R4. the tier guide is in the orchestrator prompt; capacity names the tiers
r = await run('prompt', [[T('ok'), F('stop'), DONE]]);
const sysA = (await (async () => { mainScript = [[C(0, 'e', 'spawn_subagent', JSON.stringify({ title: 'Y', task: 'cap check', tier: 'light', review: false })), F('tool_calls'), DONE], [T('dispatched'), F('stop'), DONE], [T('done'), F('stop'), DONE]]; return run('cap', mainScript); })());
const spawnRes = sysA.events.find((e) => e.type === 'tool' && e.callId === 'e' && e.state === 'done').result;
assert.match(spawnRes, /engines: Big GPU \(pilot\/capable\): \d streams?, Small GPU \(lightweight\): \d streams?\. Each engine is one GPU/);
ok('R4 capacity line shows streams per engine and its roles');

// R6. spread: two lightweight subagents at once → the second goes to the idle engine instead of stacking on the light one
delaySub = 600;
r = await run('two light jobs', [
  [C(0, 's1', 'spawn_subagent', JSON.stringify({ title: 'L1', task: 'light one', review: false, background: false })), C(1, 's2', 'spawn_subagent', JSON.stringify({ title: 'L2', task: 'light two', review: false, background: false })), F('tool_calls'), DONE],
  [T('both done'), F('stop'), DONE],
]);
let subs = r.hits.filter((h) => h.who === 'sub').map((h) => h.engine).sort();
assert.deepEqual(subs, ['A', 'B'], `one per engine: ${JSON.stringify(r.hits)}`);
// capable work stays on the capable engine even when the light one is idle (quality over speed)
r = await run('two capable jobs', [
  [C(0, 'c1', 'spawn_subagent', JSON.stringify({ title: 'C1', task: 'capable one', tier: 'capable', review: false, background: false })), C(1, 'c2', 'spawn_subagent', JSON.stringify({ title: 'C2', task: 'capable two', tier: 'capable', review: false, background: false })), F('tool_calls'), DONE],
  [T('both done'), F('stop'), DONE],
]);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => h.engine), ['A', 'A'], 'capable work does not move to the weaker engine by default');
routing = { ...routing, spread: 'all' };
r = await run('two capable jobs, spread all', [
  [C(0, 'c3', 'spawn_subagent', JSON.stringify({ title: 'C3', task: 'capable three', tier: 'capable', review: false, background: false })), C(1, 'c4', 'spawn_subagent', JSON.stringify({ title: 'C4', task: 'capable four', tier: 'capable', review: false, background: false })), F('tool_calls'), DONE],
  [T('both done'), F('stop'), DONE],
]);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => h.engine).sort(), ['A', 'B'], 'spread "all" lets capable work use the idle engine');
routing = { ...routing, spread: 'off' };
r = await run('two light jobs, spread off', [
  [C(0, 's3', 'spawn_subagent', JSON.stringify({ title: 'L3', task: 'light three', review: false, background: false })), C(1, 's4', 'spawn_subagent', JSON.stringify({ title: 'L4', task: 'light four', review: false, background: false })), F('tool_calls'), DONE],
  [T('both done'), F('stop'), DONE],
]);
assert.deepEqual(r.hits.filter((h) => h.who === 'sub').map((h) => h.engine), ['B', 'B'], 'spread off: stays on its engine');
routing = { pilot: [String(A.port)], capable: ['Big GPU'], light: ['eng-b'] };
delaySub = 0;
assert.match(r.hits.find((h) => h.who === 'main').sys, /Throughput: the engines are self-hosted GPUs \(2 up\)[\s\S]*about 2 streams, one per engine, not the slot count/);
ok('R6 spread: light work moves to an idle engine instead of stacking; capable stays put unless spread "all"; "off" pins');

// R7. affinity: multi-step subagents keep every step on the engine they started on, even when their pool engine frees up
r = await run('two multi-step light jobs', [
  [C(0, 'm1', 'spawn_subagent', JSON.stringify({ title: 'M1', task: 'multi slow job', review: false, background: false })), C(1, 'm2', 'spawn_subagent', JSON.stringify({ title: 'M2', task: 'multi quick job', review: false, background: false })), F('tool_calls'), DONE],
  [T('both done'), F('stop'), DONE],
]);
for (const t of ['multi slow', 'multi quick']) {
  const on = new Set(r.hits.filter((h) => h.who === 'sub' && h.task.startsWith(t)).map((h) => h.engine));
  assert.equal(on.size, 1, `"${t}" stayed on one engine: ${JSON.stringify(r.hits.filter((h) => h.who === 'sub'))}`);
}
assert.equal(r.hits.filter((h) => h.who === 'sub').length, 6, 'three requests each');
assert.ok(!r.events.some((e) => e.type === 'notice' && /^Moved to /.test(e.text)), 'nobody moved');
ok('R7 affinity: each subagent keeps all its steps on one engine');

// R5. pilot engine down: fall back to the other with a notice; with fallback false, wait
A.srv.close(); A.srv.closeAllConnections?.();
await waitFor(() => !(reg.statuses().find((e) => e.id === 'eng-a').state === 'up'), { timeoutMs: 10000 });
assert.notEqual(reg.statuses().find((e) => e.id === 'eng-a').state, 'up', 'A is down');
r = await run('pilot down', [[T('still here'), F('stop'), DONE]]);
assert.equal(r.ev.type, 'done');
assert.ok(r.hits.every((h) => h.engine === 'B'));
assert.ok(r.events.some((e) => e.type === 'notice' && /The pilot engine \(Big GPU\) is not up; using Small GPU for now\./.test(e.text)));
routing = { ...routing, fallback: false };
const stuck = run('strict', [[T('never'), F('stop'), DONE]]);
await sleep(1500);
const st = agents.has?.(`r${runN}`);
assert.equal(hits.filter((h) => h.task?.startsWith('strict')).length, 0, 'with fallback false it waits for the pilot engine');
agents.stop?.(`r${runN}`);
ok('R5 pilot engine down: another engine stands in, with a notice; fallback false waits instead');

console.log(`${n} routing scenarios passed`);
clearInterval(ticker); reg.stop(); B.srv.close(); process.exit(0);
