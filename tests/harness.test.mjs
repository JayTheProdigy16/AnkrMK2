// Harness fixes from benchmark transcripts: deliverables inferred, checked when written, and written
// in the end (rescue tools, a final write budget, plans that leave them to a merge step rejected);
// near-identical work; one writer per workspace; the regression guard per file (tests added later
// ignored), the final check; health checks and the scheduler's last minute;
// subagents that overflow the context, continue an earlier attempt or get what was already read; reviews;
// reasoning sent back to the model, the stall guard, lean prompts and long output kept outside the workspace.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { waitFor } = await import('../server/wait.ts');
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry, PROBE_TIMEOUT_MS, PROBE_DOWN_AFTER, wireMessages } = await import(S + 'engines.ts');
const { Scheduler, LAST_TURN_MS } = await import(S + 'scheduler.ts');
const { Agents, shrinkResults, finalGateMs } = await import(S + 'agents.ts');
const { inferDeliverables, planProblem, echoKey, outputSignature, mentions, newOutputs } = await import(S + 'harness.ts');
const { isTestPath, testUnits, findTestFiles } = await import(S + 'regression.ts');
const { shouldCompact, isOverflow, TokenMeter, compact, dropReasoning, relieveReasoning, reasoningChars } = await import(S + 'compaction.ts');
const { RunStats, commandKey, maskVolatile, readOnlyCall, STALL_CHECKS, STALL_NOTE } = await import(S + 'performance.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s }), F = (r) => chunk({}, r), DONE = 'data: [DONE]\n\n', R = (s) => chunk({ reasoning_content: s });
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const text = (s) => [T(s), F('stop'), DONE];
let cn = 0;
const call = (name, args) => [C(0, `h${++cn}`, name, JSON.stringify(args)), F('tool_calls'), DONE];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

// ── H0. pure helpers ──
assert.deepEqual(inferDeliverables('Write `capacity.json` in the workspace root with the plan.'), ['capacity.json']);
assert.deepEqual(inferDeliverables('Read data.csv and save the summary to out/summary.md. Do not modify tests/test_api.py.'), ['out/summary.md']);
assert.deepEqual(inferDeliverables('Create a Node.js script solve.js that outputs result.json, using config.yaml.'), ['solve.js', 'result.json']);
assert.deepEqual(inferDeliverables('Fix the bug in parser.py so the tests pass.'), []);
assert.deepEqual(inferDeliverables('How do I write config.yaml?'), [], 'a question about a file does not ask for it');
assert.deepEqual(inferDeliverables('Never write to secrets.txt. The deliverable: answer.txt'), ['answer.txt']);
assert.deepEqual(inferDeliverables('Write notes.txt from https://example.com/data.json\n```\nopen("x.json","w")\n```'), ['notes.txt']);
assert.ok(mentions('Merge the parts into capacity.json', 'capacity.json') && !mentions('capacity.json.bak', 'capacity.json'));
const merge = [{ id: '1', title: 'Estimate CPU', status: 'pending' }, { id: '2', title: 'Estimate RAM', status: 'pending' }, { id: '3', title: 'Merge results', status: 'pending', after: ['1', '2'] }];
assert.match(planProblem(merge, ['capacity.json']), /^Plan not saved: capacity\.json is written only by task 3 \("Merge results"\), which waits on 1, 2\./);
assert.equal(planProblem([{ id: '1', title: 'Write capacity.json (first version early)', status: 'pending' }, { id: '2', title: 'Refine capacity.json', status: 'pending', after: ['1'] }], ['capacity.json']), null, 'an owner that starts now is fine');
assert.equal(planProblem(merge, []), null, 'no deliverables: nothing to check');
assert.equal(echoKey('cd src && python3 optimize.py --seed 3'), 'python3 optimize.py');
assert.equal(echoKey('OMP=1 ./opt --n 4'), 'opt');
assert.equal(echoKey('ls -la'), null);
assert.equal(outputSignature('exit 0\nsearch took 0.53s\nBEST: 42'), outputSignature('exit 0\nsearch took 1.20s\nBEST: 42'));
assert.notEqual(outputSignature('exit 0\nBEST: 42'), outputSignature('exit 0\nBEST: 41'));
assert.ok(isTestPath('tests/test_api.py') && isTestPath('src/a.test.ts') && isTestPath('pkg/x_test.go') && !isTestPath('src/api.py') && !isTestPath('tests/conftest.py'));
const long = [{ role: 'system', content: 's' }, ...Array.from({ length: 6 }, (_, i) => ({ role: 'tool', tool_call_id: `t${i}`, content: 'x'.repeat(4000) }))];
assert.ok(shrinkResults(long) && long[1].content.length < 1700 && long[6].content.length === 4000, 'old long results are cut, the latest kept');
const meter = new TokenMeter();
const mid = [{ role: 'user', content: 'x'.repeat(4 * 45_000) }];
assert.ok(!shouldCompact(mid, [], 65536, meter) && shouldCompact(mid, [], 65536, meter, true), 'subagents compact earlier');
assert.ok(isOverflow('HTTP 400 {"error":{"code":"context_length_exceeded"}}') && isOverflow('the input is too long for the model'));
assert.equal(PROBE_TIMEOUT_MS >= 5000 && PROBE_DOWN_AFTER >= 3, true);
ok('H0 helpers: inferred deliverables, merge-at-the-end plans, repeated results, test paths, diffs, shrinking, early compaction');

// ── H0b. reasoning kept and bounded; commands compared without volatile parts; existing files are not outputs ──
{
  const hist = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'assistant', content: 'a', reasoning: 'why', tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c', content: 'r' }];
  const nin = wireMessages(hist, 'ninfer');
  assert.equal(nin[2].reasoning_content, 'why');
  assert.ok(!('reasoning' in nin[2]) && hist[2].reasoning === 'why', 'sent as reasoning_content; the stored message is unchanged');
  assert.ok(wireMessages(hist, 'openai').every((m) => !('reasoning' in m) && !('reasoning_content' in m)), 'other engines never get it');
  const plain = hist.map(({ reasoning, ...m }) => m);
  assert.equal(wireMessages(plain, 'ninfer'), plain, 'nothing to change: the same array');
  const meter = new TokenMeter();
  assert.ok(meter.chars(hist, []) > meter.chars(plain, []), 'reasoning counts toward the context');
  // bounded: past 20% of the window, cut to half of that, oldest first
  const turns = (n, len) => [{ role: 'system', content: 's' }, ...Array.from({ length: n }, (_, i) => ({ role: 'assistant', content: `t${i}`, reasoning: String(i % 10).repeat(len) }))];
  const many = turns(40, 1000);
  assert.equal(relieveReasoning(many, [], 65536, meter), false);
  const left = reasoningChars(many), cap = meter.promptChars(65536 * 0.2);
  assert.ok(left <= cap / 2 && left > cap / 2 - 1000, `trimmed to half the cap: ${left} of ${cap}`);
  assert.ok(!many[1].reasoning && many.at(-1).reasoning, 'the oldest go first');
  // near the compaction threshold, old reasoning goes before anything is summarized
  const full = [{ role: 'system', content: 's' }, { role: 'user', content: 'x'.repeat(4 * 30_000) }, ...turns(6, 4 * 3_000).slice(1)];
  assert.ok(shouldCompact(full, [], 65536, meter, true));
  assert.equal(relieveReasoning(full, [], 65536, meter, true), false, 'dropping reasoning was enough');
  assert.ok(full.at(-1).reasoning, 'the newest reasoning stays');
  assert.ok(dropReasoning(full) > 0 && reasoningChars(full) === 0, 'dropReasoning() clears all of it');
  // compaction: reasoning from before the latest user message goes with the rewritten prefix
  const conv = [{ role: 'system', content: 's' }, { role: 'user', content: 'first ' + 'x'.repeat(8000) }, { role: 'assistant', content: 'one', reasoning: 'old thoughts' },
    { role: 'user', content: 'second' }, { role: 'assistant', content: 'two', reasoning: 'r'.repeat(9000) }, { role: 'user', content: 'third' }, { role: 'assistant', content: 'three', reasoning: 'new thoughts' }];
  const kept = conv.slice(3);
  await compact(conv, [], 16384, meter, async () => ({ text: 'summary', truncated: false }), 'manual', new AbortController().signal);
  assert.ok(conv.includes(kept[1]) && !kept[1].reasoning, 'an earlier turn loses its reasoning');
  assert.equal(conv.at(-1).reasoning, 'new thoughts', 'the current turn keeps it');
  // commands: volatile prefixes and spacing don't make a repeat look new
  assert.equal(commandKey('date -u; node test.js | tail -5'), 'node test.js | tail -5');
  assert.equal(commandKey('date -u +%T && node   test.js|tail -5'), 'node test.js | tail -5');
  assert.equal(commandKey("grep -n 'a  b' x ;  sleep 1"), "grep -n 'a  b' x", 'quoted spacing kept');
  assert.equal(commandKey('date | wc -c'), 'date | wc -c', 'a piped date is the command itself');
  assert.equal(maskVolatile('Tue Dec 16 14:30:00 UTC 2026 ok'), maskVolatile('Wed Dec 17 09:01:02 UTC 2026 ok'));
  const st = new RunStats();
  for (let i = 0; i < 3; i++) st.record('run_command', { command: `date -u; cat notes.txt` }, `exit 0\n${new Date(Date.now() + i * 61_000).toUTCString()}\nsame`, false);
  assert.match(st.guard('run_command', { command: 'date -u ;cat notes.txt' }), /same result/, 'a changing date prefix no longer hides the repeat');
  assert.ok(readOnlyCall('run_command', { command: "node -e 'console.log(require(\"./a.js\").f(2))'" }) && readOnlyCall('run_command', { command: 'npm test 2>&1 | tail -20' }));
  assert.ok(!readOnlyCall('run_command', { command: 'sed -i s/a/b/ x.js' }) && !readOnlyCall('run_command', { command: 'cat > x.js <<EOF' }) && !readOnlyCall('write_file', {}));
  const s2 = new RunStats();
  const look = () => s2.stalled('read_file', { path: 'a' }, false);
  for (let i = 0; i < 20; i++) assert.equal(look(), false, 'nothing before the first edit');
  s2.stalled('edit_file', {}, true);
  const hits = Array.from({ length: 30 }, look);
  assert.deepEqual(hits.map((h, i) => h ? i + 1 : 0).filter(Boolean), [STALL_CHECKS], 'once per streak, at the 12th');
  s2.stalled('write_file', {}, true);
  assert.equal(Array.from({ length: STALL_CHECKS }, look).at(-1), true, 'an edit starts a new streak');
  assert.match(STALL_NOTE, /^\[12 read-only checks since your last edit\. Stop checking\./);
  // outputs: a named file already in the tree is an input
  assert.deepEqual(newOutputs(['worker.ts', 'summary.md', 'src/jobs/worker.ts', 'jobs/worker.ts', 'out/report.md'], ['src/jobs/worker.ts', 'docs/report.md', 'package.json']), ['summary.md', 'out/report.md']);
  assert.equal(finalGateMs(0), 20_000); assert.equal(finalGateMs(15_000), 30_000); assert.equal(finalGateMs(300_000), 90_000);
}
ok('H0b reasoning: replayed to NInfer only, counted, bounded and dropped first; commands compared without clock prefixes; stall streaks; existing files are inputs');

// ── H1. engines: one failed health check is not an outage; a conversation stays until a real request fails ──
let broken = false;
const probeSrv = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    if (broken) { res.statusCode = 500; return res.end('{}'); }
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ data: [{ id: 'm1', context_length: 32768 }] }));
  }
  res.statusCode = 503; res.end('{"error":"down"}');
});
await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const preg = new EngineRegistry([{ id: 'p', url: `http://127.0.0.1:${probeSrv.address().port}`, kind: 'openai', maxConcurrency: 2 }], [], host);
const pe = preg.get('p');
await pe.probe(host);
assert.equal(pe.status.state, 'up');
broken = true;
for (let i = 1; i < PROBE_DOWN_AFTER; i++) { await pe.probe(host); assert.equal(pe.status.state, 'up', `still up after ${i} failed check(s)`); }
await pe.probe(host);
assert.equal(pe.status.state, 'down', `down after ${PROBE_DOWN_AFTER} in a row`);
assert.ok(pe.stickable() && pe.lanes() === 2, 'a bound conversation may still try it, with its lanes');
await (async () => { try { for await (const _ of pe.chat({ messages: [{ role: 'user', content: 'x' }] }, new AbortController().signal)); } catch { /* expected */ } })();
assert.ok(!pe.stickable(), 'a failed request ends that');
broken = false;
await pe.probe(host);
assert.ok(pe.status.state === 'up' && pe.stickable());
probeSrv.close();
ok('H1 health checks: down only after several failures in a row; bound conversations stay until a real request fails');

// ── H2. scheduler: no idle rebalancing of a bound conversation; a lead request in its last minute goes first, anywhere ──
const fake = (id) => ({ status: { id, label: id, state: 'up', limit: 1, slots: { total: 1, busy: 0, queued: 0 }, roles: ['interactive', 'subagent', 'background'], gpus: [], model: 'same' }, cooling: () => false, stickable() { return this.status.state === 'up'; }, lanes() { return this.status.limit; }, countTokens() {} });
const E = { a: fake('a'), b: fake('b') };
const sched = new Scheduler({ list: () => [E.a, E.b] }, { ...DEFAULT_POLICY, interactiveReserve: 0 }, () => null);
sched.poolWaitMs = 0;
const msgs = [{ role: 'user', content: 'hi' }];
const hold = await sched.acquire({ messages: msgs, priority: 'subagent', prefer: 'a', pooled: true }, new AbortController().signal, () => {});
assert.equal(hold.engine.status.id, 'a');
let got = null;
const ctl = new AbortController();
sched.acquire({ messages: msgs, priority: 'interactive', prefer: 'a', pooled: true }, ctl.signal, () => {}).then((s) => { got = s; }, () => {});
await sleep(20); sched.tick(); await sleep(20);
assert.equal(got, null, 'a bound conversation waits for its engine instead of moving to the idle one');
ctl.abort();
const last = await sched.acquire({ messages: msgs, priority: 'interactive', prefer: 'a', pooled: true, lead: true, deadline: Date.now() + LAST_TURN_MS - 5000 }, new AbortController().signal, () => {});
assert.equal(last.engine.status.id, 'b', 'its last turn takes the free engine');
last.release();
// queue order: a waiting subagent job vs. an urgent lead, one lane
E.b.status.state = 'down';
const order = [];
const p1 = sched.acquire({ messages: msgs, priority: 'subagent' }, new AbortController().signal, () => {}).then((s) => { order.push('sub'); return s; });
await sleep(5);
const p2 = sched.acquire({ messages: msgs, priority: 'background', lead: true, deadline: Date.now() + 30_000 }, new AbortController().signal, () => {}).then((s) => { order.push('lead'); return s; });
hold.release();
(await p2).release(); (await p1).release();
assert.deepEqual(order, ['lead', 'sub']);
// a bound engine down only by health checks still takes its conversation
E.a.status.state = 'down'; E.a.stickable = () => true; E.a.lanes = () => 1;
const s3 = await sched.acquire({ messages: msgs, priority: 'interactive', prefer: 'a' }, new AbortController().signal, () => {});
assert.equal(s3.engine.status.id, 'a');
s3.release();
ok('H2 scheduler: bound conversations are not rebalanced; a lead in its last minute goes first on any free engine; probe-only outages keep it');

// ── fake NInfer-kind engine for agent scenarios ──
const reqs = [];
let mainScript = [], subFn = () => text('sub answer'), qcFn = () => text('VERDICT: ACCEPT\nfine'), mainDelay = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/v1/load') return res.end(JSON.stringify({ object: 'ninfer.load', model: 'qwen-test', capacity: { max_concurrency: 4, max_context: 65536 }, requests: { running: 0, waiting: 0 } }));
    res.statusCode = 404; return res.end('{}');
  }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  const sys = b.messages[0]?.content ?? '';
  const who = /Summarize this conversation/.test(sys) ? 'sum' : /You are a subagent/.test(sys) ? 'sub' : /QC reviewer/.test(sys) ? 'qc' : 'main';
  reqs.push({ who, b, t: Date.now() });
  if (who === 'main' && mainDelay) await sleep(mainDelay);
  let step = who === 'sum' ? text('summary of earlier work') : who === 'main' ? mainScript.shift() ?? text('(main script exhausted)') : who === 'sub' ? await subFn(b) : await qcFn(b);
  if (typeof step === 'function') step = step(b);
  if (step.status) { res.statusCode = step.status; return res.end(step.body ?? ''); }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step) res.write(s);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const reg = new EngineRegistry([{ id: 'nf', url: `http://127.0.0.1:${server.address().port}`, kind: 'ninfer', idleTimeoutS: 10, firstChunkTimeoutS: 10 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 100);
const base = mkdtempSync(join(tmpdir(), 'ankr-harness-'));
// Each node its own home: memory (a git repo) sits beside the workspaces.
const opts = (delegation) => ({ workspaceRoot: delegation ? join(base, delegation, 'ws') : join(base, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, ...(delegation ? { delegation } : {}), schedules: false, heartbeatMin: 0, engines: () => reg.statuses() });
const adaptive = new Agents(scheduler, opts());
const strict = new Agents(scheduler, opts('strict'));
await waitFor(() => reg.get('nf').status.state === 'up', { timeoutMs: 3000 });

let runN = 0;
function run(message, script, { ag = adaptive, thread, workspace = 'w', deadline } = {}) {
  mainScript = script;
  const runId = `h${++runN}`; const events = []; const from = reqs.length;
  return new Promise((resolve) => {
    const off = ag.onEvent((id, _s, ev) => {
      if (!id.startsWith(runId)) return;
      events.push({ id, ...ev });
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); setTimeout(() => resolve({ runId, ev, events, reqs: reqs.slice(from) }), 50); }
    });
    ag.start({ runId, threadId: thread ?? `ht${runN}`, workspace, message, ...(deadline ? { deadline } : {}) });
  });
}
const ws = (name) => { const d = join(base, 'ws', name); mkdirSync(d, { recursive: true }); return d; };
const results = (r, name) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running' && (!name || e.name === name));
const mains = (r) => r.reqs.filter((x) => x.who === 'main');
const subs = (r) => r.reqs.filter((x) => x.who === 'sub');
const lastUser = (b) => [...b.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const toolNames = (b) => (b.tools ?? []).map((t) => t.function.name);
const notices = (r) => r.events.filter((e) => e.type === 'notice').map((e) => e.text);
const spawn = (o) => call('spawn_subagent', { review: false, background: false, title: 'Job', ...o });

// H3. inferred deliverable: stated on the request; a plan that leaves it to a merge step is refused
let r = await run('Estimate the capacity. Write `capacity.json` in the workspace root.', [
  call('set_tasks', { tasks: [{ id: '1', title: 'Estimate CPU' }, { id: '2', title: 'Estimate RAM' }, { id: '3', title: 'Merge into capacity.json', after: ['1', '2'] }] }),
  call('write_file', { path: 'capacity.json', content: '{"cpu": 4}' }),
  text('Wrote capacity.json.'),
], { workspace: 'h3' });
assert.match(lastUser(mains(r)[0].b), /\(Required output: capacity\.json\. Write a first complete version early/);
assert.match(results(r, 'set_tasks')[0].result, /^error: Plan not saved: capacity\.json is written only by task 3/);
assert.match(results(r, 'write_file')[0].result, /\[Checked: capacity\.json valid \(\d+ bytes\)\.\]/);
assert.equal(r.ev.type, 'done');
assert.match(mains(r)[0].b.messages[0].content, /Do focused work yourself: one deliverable, one fix/, 'adaptive is the default');
assert.ok(toolNames(mains(r)[0].b).includes('write_file'));
ok('H3 deliverables inferred from the request; a merge-at-the-end plan is refused; a written deliverable is validated');

// H4. strict delegation: subagent done, deliverable missing → the orchestrator gets write tools and writes it
subFn = () => text('I estimated it: 4 CPUs.');
r = await run('Write `capacity.json` with the CPU estimate.', [
  spawn({ task: 'estimate the CPUs' }),
  call('write_file', { path: 'capacity.json', content: '{"cpu": 4}' }),
  text('Done: capacity.json written.'),
], { ag: strict, workspace: 'h4' });
assert.ok(!toolNames(mains(r)[0].b).includes('write_file'), 'strict: no write tools at first');
assert.ok(toolNames(mains(r)[1].b).includes('write_file') && toolNames(mains(r)[1].b).includes('run_command'), 'rescue: write tools once the subagents are done');
assert.match(lastUser(mains(r)[1].b), /Your subagents are done, and capacity\.json is still missing or invalid\. You now have write_file and run_command/);
assert.equal(readFileSync(join(base, 'strict', 'ws', 'h4', 'capacity.json'), 'utf8'), '{"cpu": 4}');
// near the deadline the spawn refusal hands over the tools instead of "answer now"
r = await run('Write `capacity.json` with the CPU estimate.', [
  spawn({ task: 'estimate the CPUs' }),
  call('write_file', { path: 'capacity.json', content: '{"cpu": 2}' }),
  text('Wrote it myself.'),
], { ag: strict, workspace: 'h4b', deadline: Date.now() + 85_000 });
assert.match(results(r, 'spawn_subagent')[0].result, /^error: only [^:]+ left before the deadline: not enough for a subagent to start and finish\. capacity\.json is still missing, so you now have write_file and run_command/);
assert.ok(toolNames(mains(r)[1].b).includes('write_file'));
assert.ok(existsSync(join(base, 'strict', 'ws', 'h4b', 'capacity.json')));
ok('H4 strict delegation: the orchestrator gets write_file/run_command when its subagents are done or no spawn fits, and writes the deliverable');

// H5. time up with the deliverable missing: a short write-only budget instead of no tools
r = await run('Write `result.txt` with the answer.', [
  call('write_file', { path: 'result.txt', content: '42' }),
  text('result.txt holds 42.'),
], { workspace: 'h5', deadline: Date.now() + 40_000 });
assert.deepEqual(toolNames(mains(r)[0].b).sort(), ['edit_file', 'run_command', 'validate_file', 'write_file']);
assert.match(lastUser(mains(r)[0].b), /Time is almost up and result\.txt is still missing or invalid\. Write it now/);
assert.equal(readFileSync(join(base, 'ws', 'h5', 'result.txt'), 'utf8'), '42');
ok('H5 time up with a required file missing: a final write-only step writes it');

// H6. a subagent claims its output is in place when it isn't → fixed at once; an invalid JSON write is flagged
let claims = 0;
subFn = (b) => {
  const u = lastUser(b);
  if (/these required files are missing or invalid: out\.json/.test(u)) return call('write_file', { path: 'out.json', content: '{"ok": true}' });
  if (b.messages.at(-1).role === 'tool' && /out\.json/.test(b.messages.at(-1).content)) return text('out.json is in place and valid.');
  if (b.messages.some((m) => m.role === 'tool')) return text('out.json is in place.');
  claims++;
  return call('write_file', { path: 'out.json', content: '{"ok": ' });
};
r = await run('make out.json', [spawn({ task: 'Write out.json with {"ok": true}.', deliverables: ['out.json'] }), text('ok')], { workspace: 'h6' });
const sr = results(r, 'write_file').filter((e) => e.id.includes('.'));
assert.match(sr[0].result, /\[out\.json does not check out yet: .*Finish or fix it before you answer\.\]/);
assert.match(lastUser(subs(r).find((x) => /these required files are missing or invalid/.test(lastUser(x.b))).b), /Your answer says the work is done, but these required files are missing or invalid: out\.json \(/);
assert.doesNotMatch(results(r, 'spawn_subagent')[0].result, /Unchecked outputs/);
assert.deepEqual(JSON.parse(readFileSync(join(base, 'ws', 'h6', 'out.json'), 'utf8')), { ok: true });
ok('H6 a subagent\'s false "in place" claim triggers an immediate fix; invalid JSON is reported when written');

// H7. the same program giving the same result again and again: noted, then refused
writeFileSync(join(ws('h7'), 'opt.sh'), 'echo "iteration done in 0.$1s"\necho "BEST: 17"\n');
let seed = 0;
subFn = (b) => (b.tools && b.messages.filter((m) => m.role === 'tool').length < 5 ? call('run_command', { command: `sh opt.sh ${++seed}` }) : text('BEST is 17.'));
r = await run('optimize', [spawn({ task: 'run the optimizer until it improves', steps: 10 }), text('ok')], { workspace: 'h7' });
const runsOut = results(r, 'run_command').filter((e) => e.id.includes('.'));
assert.match(runsOut[2].result, /`sh opt\.sh` gave this same result 3 runs in a row/);
assert.match(runsOut[3].result, /^error: not run: the last 3 runs of `sh opt\.sh` gave the same result/);
ok('H7 near-identical work: the same program with the same result is noted at 3 and refused after');

// H8. one writer per workspace: a second writing subagent waits for the first to finish
writeFileSync(join(ws('h8'), 'seed.txt'), 'x\n');
subFn = async (b) => {
  const first = b.messages[1].content;
  const done = b.messages.some((m) => m.role === 'tool');
  if (/slow writer/.test(first)) { if (!done) return call('write_file', { path: 'a.txt', content: 'a' }); await sleep(1500); return text('a done'); }
  return done ? text('b done') : call('write_file', { path: 'b.txt', content: 'b' });
};
r = await run('two writers', [[
  C(0, 'w1', 'spawn_subagent', JSON.stringify({ title: 'A', task: 'slow writer', review: false, background: false })),
  C(1, 'w2', 'spawn_subagent', JSON.stringify({ title: 'B', task: 'quick writer', review: false, background: false })),
  F('tool_calls'), DONE], text('both done')], { workspace: 'h8' });
const wA = results(r, 'write_file').find((e) => /a\.txt/.test(e.args)), wB = results(r, 'write_file').find((e) => /b\.txt/.test(e.args));
assert.ok(wA && wB);
// Whichever got the workspace first, the other wrote only after it finished.
const [first, second, name] = r.events.indexOf(wA) < r.events.indexOf(wB) ? [wA, wB, 'A'] : [wB, wA, 'B'];
const doneFirst = r.events.find((e) => e.type === 'done' && e.id === first.id);
assert.ok(doneFirst && r.events.indexOf(second) > r.events.indexOf(doneFirst), 'the second writer waited for the first to finish');
assert.ok(notices(r).some((x) => x === `Waiting for "${name}" to finish changing files in this workspace (one writer at a time).`));
ok('H8 one writer per workspace: subagents that change files are serialized');

// H9. regression guard per file: only the file that broke the test is put back; a test file the agent adds is ignored
const g = ws('h9');
writeFileSync(join(g, 'test.sh'), 'grep -q good data.txt\n');
writeFileSync(join(g, 'data.txt'), 'good\n');
writeFileSync(join(g, 'notes.md'), 'old notes\n');
subFn = (b) => {
  const k = b.messages.filter((m) => m.role === 'tool').length;
  return k === 0 ? call('write_file', { path: 'notes.md', content: 'new notes\n' }) : k === 1 ? call('write_file', { path: 'data.txt', content: 'bad\n' }) : text('updated notes and data');
};
r = await run('update both', [spawn({ task: 'update notes.md and data.txt' }), text('ok')], { workspace: 'h9' });
let res = results(r, 'spawn_subagent')[0].result;
assert.match(res, /\[Regression guard: the workspace tests \(bash test\.sh\) passed before this subagent and fail after its changes, so data\.txt was restored to the last passing checkpoint \([0-9a-f]+\)/);
assert.match(res, /\[Rollback verified by rerunning the tests\.\]/);
assert.equal(readFileSync(join(g, 'data.txt'), 'utf8'), 'good\n');
assert.equal(readFileSync(join(g, 'notes.md'), 'utf8'), 'new notes\n', 'the good change is kept');
assert.ok(notices(r).some((x) => /Running the workspace tests before the first change \(bash test\.sh\)/.test(x)));
// per-file units: a failing test file the subagent adds is not one of them
const u = ws('h9b');
mkdirSync(join(u, 'tests'));
writeFileSync(join(u, 'lib.mjs'), 'export const add = (a, b) => a + b;\n');
writeFileSync(join(u, 'tests', 'add.test.mjs'), "import assert from 'node:assert'; import { add } from '../lib.mjs'; assert.equal(add(2, 2), 4);\n");
assert.deepEqual(testUnits(u).map((x) => x.id), ['tests/add.test.mjs']);
subFn = (b) => (b.messages.some((m) => m.role === 'tool') ? text('added a test') : call('write_file', { path: 'tests/new.test.mjs', content: "import assert from 'node:assert'; assert.equal(1, 2);\n" }));
r = await run('add a test', [spawn({ task: 'add a failing test' }), text('ok')], { workspace: 'h9b' });
res = results(r, 'spawn_subagent')[0].result;
assert.match(res, /\[Workspace tests \(tests\/add\.test\.mjs\): pass\.\]/);
assert.doesNotMatch(res, /Regression guard/);
assert.ok(existsSync(join(u, 'tests', 'new.test.mjs')));
assert.deepEqual(findTestFiles(u), ['tests/add.test.mjs', 'tests/new.test.mjs']);
ok('H9 regression guard: per-file restore keeps good changes; test files added during the job are not counted');

// H10. the final check as the orchestrator answers: its breaking change is put back, and it is told
const fg = ws('h10');
writeFileSync(join(fg, 'test.sh'), 'grep -q good data.txt\n');
writeFileSync(join(fg, 'data.txt'), 'good\n');
r = await run('change the data', [
  call('write_file', { path: 'data.txt', content: 'bad\n' }),
  text('Changed data.txt.'),
  text('The change to data.txt broke the tests, so it was undone.'),
], { workspace: 'h10' });
assert.match(lastUser(mains(r)[2].b), /^\[Final check: bash test\.sh passed at checkpoint [0-9a-f]+ and failed at the end, so data\.txt was put back to that version; the tests pass again\./);
assert.equal(readFileSync(join(fg, 'data.txt'), 'utf8'), 'good\n');
// with a deadline: files freeze for the final check; a required output may still be written
writeFileSync(join(fg, 'data.txt'), 'good\n');
mainDelay = 0;
r = await run('Write `report.txt` and tidy up.', [
  call('write_file', { path: 'scratch.txt', content: 'x' }),
  call('run_command', { command: 'sleep 11' }),
  call('write_file', { path: 'scratch2.txt', content: 'y' }),
  call('write_file', { path: 'report.txt', content: 'done' }),
  text('Reported.'),
], { workspace: 'h10', deadline: Date.now() + 30_000 });
const w = results(r, 'write_file');
assert.match(w[1].result, /^error: not run: files are frozen for the final check before the deadline/);
assert.doesNotMatch(w[2].result, /^error/, 'a required output can still be written');
assert.ok(notices(r).some((x) => /^Final check before the deadline \(file changes are stopped\)/.test(x)));
ok('H10 final check: a breaking change is put back as the orchestrator answers; near the deadline files freeze (outputs excepted)');

// H12. a fresh subagent continues an earlier unfinished attempt and gets what the orchestrator read
writeFileSync(join(ws('h12'), 'spec.md'), 'The answer is 42.\n');
subFn = (b) => (!b.tools ? text('partial: looked around') : call('list_files', { path: `.${'/'.repeat(b.messages.length)}` }));
r = await run('first try', [spawn({ title: 'Solve', task: 'solve it', steps: 3 }), text('ok')], { workspace: 'h12', thread: 'h12t' });
subFn = () => text('solved');
await sleep(100);
r = await run('again', [call('read_file', { path: 'spec.md' }), spawn({ title: 'Solve', task: 'solve it' }), text('ok')], { workspace: 'h12', thread: 'h12t' });
const brief = subs(r)[0].b.messages[1].content;
assert.match(brief, /## Earlier attempt\nSubagent h\d+\.1 worked on this before and stopped \(partial/);
assert.match(brief, /## Already read by the orchestrator\n[\s\S]*<file path="spec\.md">\n[\s\S]*The answer is 42\./);
ok('H12 a replacement subagent gets the earlier attempt\'s report and the files the orchestrator already read');

// H13. reviews: skipped when a REVISE could not be acted on in time; a REVISE answered without changes is pushed back
subFn = () => text('done');
let qcN = 0;
qcFn = () => { qcN++; return text('VERDICT: ACCEPT\nfine'); };
r = await run('reviewed job', [spawn({ task: 'x', review: true }), text('ok')], { workspace: 'h13', deadline: Date.now() + 150_000 });
assert.equal(qcN, 0);
assert.match(results(r, 'spawn_subagent')[0].result, /\[QC: not reviewed: too little time left to act on a review before the deadline/);
let rounds = 0;
qcFn = () => (++rounds === 1 ? text('VERDICT: REVISE\n1. the file is missing') : text('VERDICT: ACCEPT\nfixed'));
subFn = (b) => {
  if (b.messages.at(-1).role === 'tool') return text('fixed: wrote f.txt');
  if (/You answered without changing or checking anything/.test(lastUser(b))) return call('write_file', { path: 'f.txt', content: 'f' });
  return text('done');
};
r = await run('reviewed job 2', [spawn({ task: 'write f.txt', review: true }), text('ok')], { workspace: 'h13' });
assert.ok(subs(r).some((x) => /You answered without changing or checking anything\. The reviewer's problems still stand/.test(lastUser(x.b))));
assert.match(results(r, 'spawn_subagent')[0].result, /\[QC: accepted by the reviewer after one revision\.\]/);
ok('H13 reviews: none when a REVISE could not be acted on before the deadline; a REVISE must lead to changes');

// H14. a subagent whose request the engine refuses as too long (bare HTTP 400) shortens its context and continues
let refused = 0;
subFn = (b) => {
  const k = b.messages.filter((m) => m.role === 'tool').length;
  if (k < 6) return call('run_command', { command: `printf '%3000s' ${k}` });
  if (k === 6 && !refused) { refused++; return { status: 400, body: '' }; }
  return text('finished after the overflow');
};
r = await run('big outputs', [spawn({ task: 'produce long output', steps: 12 }), text('ok')], { workspace: 'h14' });
assert.equal(refused, 1);
assert.match(results(r, 'spawn_subagent')[0].result, /^finished after the overflow/);
assert.ok(r.events.some((e) => e.type === 'notice' && /refused the request as too long/.test(e.text)));
ok('H14 a subagent whose request is refused as too long shortens its context and continues');

// H15. every 5 file edits the tests that passed run again, and breakage is reported at once; a subagent that
// fails part-way still has its changes checked (and the breaking file put back)
const pc = ws('h15');
writeFileSync(join(pc, 'test.sh'), 'grep -q good data.txt\n');
writeFileSync(join(pc, 'data.txt'), 'good\n');
subFn = (b) => {
  const k = b.messages.filter((m) => m.role === 'tool').length;
  if (k === 0) return call('write_file', { path: 'data.txt', content: 'bad\n' });
  if (k < 5) return call('write_file', { path: `n${k}.txt`, content: String(k) });
  return { status: 400, body: 'bad request: invalid template' };
};
r = await run('many edits', [spawn({ task: 'edit things', steps: 12 }), text('ok')], { workspace: 'h15' });
const edits = results(r, 'write_file').filter((e) => e.id.includes('.'));
assert.match(edits[4].result, /\[Test check after 5 file changes: bash test\.sh passed before your changes and fails now\. Fix that before going on\./);
res = results(r, 'spawn_subagent')[0].result;
assert.match(res, /^subagent failed: .*HTTP 400 bad request/);
assert.match(res, /\[Regression guard: the workspace tests \(bash test\.sh\) passed before this subagent and fail after its changes, so data\.txt was restored/);
assert.equal(readFileSync(join(pc, 'data.txt'), 'utf8'), 'good\n');
assert.ok(existsSync(join(pc, 'n4.txt')), 'the other changes stay');
ok('H15 a periodic test check reports breakage early; a failed subagent\'s changes are still checked and repaired per file');

// H16. reasoning goes back to the model: kept on the assistant message, sent to NInfer as reasoning_content
// (subagents too), and saved with the chat
subFn = (b) => (b.messages.some((m) => m.role === 'tool') ? text('sub done') : [R('sub plan'), C(0, `h${++cn}`, 'list_files', '{}'), F('tool_calls'), DONE]);
r = await run('look around', [
  [R('First I list '), R('the files.'), C(0, 'h16a', 'list_files', '{}'), F('tool_calls'), DONE],
  spawn({ task: 'list files' }),
  text('Done.'),
], { workspace: 'h16', thread: 'reason-h16' });
const replayed = mains(r)[1].b.messages.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'h16a');
assert.equal(replayed.reasoning_content, 'First I list the files.');
assert.ok(!('reasoning' in replayed), 'the stored field is not sent as is');
assert.equal(subs(r).at(-1).b.messages.find((m) => m.role === 'assistant' && m.tool_calls)?.reasoning_content, 'sub plan');
const savedThread = JSON.parse(readFileSync(join(base, 'threads', 'reason-h16.json'), 'utf8'));
assert.equal(savedThread.messages.find((m) => m.tool_calls?.[0]?.id === 'h16a').reasoning, 'First I list the files.');
ok('H16 reasoning is kept per turn, replayed to NInfer as reasoning_content (subagents too) and saved with the chat');

// H17. stall guard: after an edit, the 12th read-only check in a row is told (once) to make the next change
writeFileSync(join(ws('h17'), 'a.txt'), 'a\nb\nc\n');
const looks = Array.from({ length: 14 }, (_, i) => C(i, `h17r${i}`, i % 2 ? 'list_files' : 'run_command', i % 2 ? '{}' : JSON.stringify({ command: `date -u; sed -n ${i}p a.txt` })));
r = await run('edit, then look a lot', [
  call('write_file', { path: 'b.txt', content: 'b' }),
  [...looks, F('tool_calls'), DONE],
  text('done'),
], { workspace: 'h17' });
const told = results(r).filter((e) => e.result?.includes(STALL_NOTE));
assert.equal(told.length, 1, results(r).map((e) => e.result.slice(-80)).join('|'));
ok('H17 stall guard: 12 read-only checks after an edit (pipelines and date prefixes included) get one note');

// H18. a deadline (nobody watching) gets the lean prompt, kept for the chat; asking for subagents gets the full one
r = await run('Fix it. Time budget: 10 minutes.', [text('ok')], { workspace: 'h18', thread: 'lean-h18' });
const leanSys = mains(r)[0].b.messages[0].content;
assert.match(leanSys, /## Working style\n- When you have enough information to act, act\.[\s\S]*- Report outcomes faithfully: if tests fail, say so with the output\./);
assert.doesNotMatch(leanSys, /## Task list|## Subagents|## Quality control|## Scheduled work|## Reports|## Memory|re-reads the whole conversation|Budget: a lookup|narrate/);
r = await run('One more thing.', [text('ok')], { workspace: 'h18', thread: 'lean-h18' });
assert.equal(mains(r)[0].b.messages[0].content, leanSys, 'the chat keeps the prompt it began with');
r = await run('Fix it. Time budget: 10 minutes. Use two subagents for the parts.', [text('ok')], { workspace: 'h18' });
assert.match(mains(r)[0].b.messages[0].content, /## Task list[\s\S]*## Memory/);
r = await run('Fix it.', [text('ok')], { workspace: 'h18' });
assert.match(mains(r)[0].b.messages[0].content, /## Task list[\s\S]*## Quality control[\s\S]*## Memory/, 'interactive chats keep the full prompt');
ok('H18 lean prompt for deadline runs (kept for the chat); the full prompt for interactive chats or when subagents are asked for');

// H19. a file the request names that already exists anywhere in the tree is not an output to create
const dw = ws('h19');
mkdirSync(join(dw, 'src', 'jobs'), { recursive: true });
writeFileSync(join(dw, 'src', 'jobs', 'worker.ts'), 'export {};\n');
r = await run('Write the retry loop in worker.ts, and write `summary.md` with what changed.', [text('ok')], { workspace: 'h19' });
assert.match(lastUser(mains(r)[0].b), /\(Required output: summary\.md\. /);
assert.ok(!existsSync(join(dw, 'worker.ts')));
ok('H19 inferred outputs leave out files that already exist (src/jobs/worker.ts for "worker.ts")');

// H20. the final check puts every changed file back together (no half-old, half-new mix), and restoring
// the version it rejected is refused
const tg = ws('h20');
writeFileSync(join(tg, 'test.sh'), 'grep -q good a.txt && grep -q good b.txt\n');
writeFileSync(join(tg, 'a.txt'), 'good\n');
writeFileSync(join(tg, 'b.txt'), 'good\n');
let rejectedSha = '';
r = await run('change both', [
  call('write_file', { path: 'a.txt', content: 'bad\n' }),
  call('write_file', { path: 'b.txt', content: 'good, and depends on a\n' }),
  text('Changed both.'),
  (b) => { rejectedSha = lastUser(b).match(/checkpoint ([0-9a-f]+)\.\]/)?.[1] ?? 'none'; return call('workspace_history', { action: 'restore', version: rejectedSha }); },
  text('Left it at the passing version.'),
], { workspace: 'h20' });
const gateNote = lastUser(mains(r)[3].b);
assert.match(gateNote, /^\[Final check: bash test\.sh passed at checkpoint [0-9a-f]+ and failed at the end, so a\.txt, b\.txt were put back to that version; the tests pass again\./);
assert.match(gateNote, /\(Automated final check\.\) The workspace is back at the last version where these tests passed\. Do not restore the failing version\./);
assert.equal(readFileSync(join(tg, 'b.txt'), 'utf8'), 'good\n', 'the file that passed alone is put back too');
assert.match(results(r, 'workspace_history')[0].result, /^error: not run: [0-9a-f]+ is the version the final check rolled back/);
assert.equal(readFileSync(join(tg, 'a.txt'), 'utf8'), 'good\n');
ok('H20 final check: all changed files put back together; restoring the rejected version is refused');

// H21. long tool output is saved outside the workspace; read_file reads it by the path it came with
let savedAt = '';
r = await run('print a lot', [
  call('run_command', { command: 'seq 1 9000' }),
  (b) => { savedAt = b.messages.at(-1).content.match(/saved at (\S+):/)?.[1] ?? 'none'; return call('read_file', { path: savedAt, offset: 4000, limit: 2 }); },
  text('done'),
], { workspace: 'h21' });
assert.ok(savedAt.startsWith(join(base, 'tool-results') + '/'), savedAt);
assert.ok(!existsSync(join(base, 'ws', 'h21', '.ankr', 'tool-results')), 'nothing lands in the workspace');
assert.match(results(r, 'read_file')[0].result, /^4000\t3999\n4001\t4000/, 'line 1 is the exit line');
ok('H21 long output goes to Ankr\'s tool-results folder outside the workspace and read_file reads it back');

console.log(`${n} harness scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
