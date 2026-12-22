// Interrupted subagents are continued, not duplicated. A subagent stopped part-way (its lead failed on an
// engine error and took it down, or the node restarted under it) keeps its conversation; when the chat goes
// on and the orchestrator dispatches that task again, the same subagent continues in its own conversation
// (with a note that it was interrupted) instead of a fresh one starting over. A subagent cancelled on purpose
// is not continued by itself.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');

// A fake engine, only so the registry is up: every model step is played by `brain` below.
const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"fake"}]}'); }
  res.statusCode = 404; res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const base = mkdtempSync(join(tmpdir(), 'ankr-subresume-'));
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${server.address().port}`, kind: 'openai' }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 300);
const mk = () => new Agents(scheduler, { workspaceRoot: join(base, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer' });

// ── scripted model: per run id, one handler per step; unscripted steps answer "ok" ──
const steps = new Map();
const seen = new Map();
const call = (name, args) => ({ text: '', finish: 'tool_calls', calls: [{ id: `c${Math.random().toString(36).slice(2, 10)}`, name, args: JSON.stringify(args) }] });
const say = (text) => ({ text, finish: 'stop', calls: [] });
const brain = async (run, messages) => {
  (seen.get(run.id) ?? seen.set(run.id, []).get(run.id)).push(structuredClone(messages));
  const h = steps.get(run.id)?.shift();
  return h ? h(messages, run) : say('ok');
};
const hangUntilAborted = (run) => new Promise((_, rej) => {
  if (run.ctl.signal.aborted) return rej(new Error('aborted'));
  run.ctl.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
});
const latch = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, pred, ms = 15_000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(25)) if (await pred()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const lastUser = (m) => [...m].reverse().find((t) => t.role === 'user')?.content ?? '';
const lastTool = (m) => [...m].reverse().find((t) => t.role === 'tool')?.content ?? '';

function start(ag, runId, thread, message) {
  const events = [];
  const off = ag.onEvent((id, _seq, ev) => { if (id === runId || id.startsWith(`${runId}.`)) events.push({ id, ev }); });
  const end = new Promise((resolve) => {
    const off2 = ag.onEvent((id, _seq, ev) => { if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off2(); resolve(ev); } });
  });
  ag.start({ runId, threadId: thread, workspace: 'w', message });
  return { events, end, off };
}
const taskOf = async (ag, thread, id) => (await ag.taskLists([{ threadId: thread, workspace: 'w' }]))[thread].find((t) => t.id === id);
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

let agents = mk();
agents.modelTurn = brain;
await until('the fake engine', () => reg.get('fake').status.state === 'up');

// ── E. the lead fails on an engine error mid-run; its background subagent is stopped with it ──
{
  const step1 = latch();
  steps.set('e1', [
    () => call('spawn_subagent', { title: 'Update host', task: 'update the host', task_id: 'up', review: false }),
    async () => { await step1.p; throw new Error('GPU box: the engine was killed by SIGTERM'); },
  ]);
  steps.set('e1.1', [
    () => call('run_command', { command: 'echo STEP1-ENGINE' }),
    (_m, run) => { step1.open(); return hangUntilAborted(run); },
  ]);
  const r1 = start(agents, 'e1', 'eng', 'update my host');
  const ev = await r1.end;
  assert.equal(ev.type, 'error');
  assert.match(ev.message, /SIGTERM/);
  await until('the stopped subagent', () => agents.runs.get('e1.1')?.finished);
  const report = r1.events.find((e) => e.id === 'e1.1' && e.ev.type === 'error');
  assert.equal(report.ev.message, 'stopped', 'the subagent was stopped with its lead');
  let t = await taskOf(agents, 'eng', 'up');
  assert.equal(t.status, 'failed');
  assert.match(t.note, /continue it with resume "e1\.1"/, 'the task list says how to continue it');

  // The user says "continue". The orchestrator is told the subagent can be continued, and even when it
  // dispatches the task as new work (what happened in the bug), the interrupted subagent continues.
  let told = '', result = '';
  steps.set('e2', [
    (m) => { told = lastUser(m); return call('spawn_subagent', { title: 'Finish host update', task: 'finish updating the host', task_id: 'up', review: false }); },
    (m) => { result = lastTool(m); return say('continuing'); },
  ]);
  steps.set('e2.1', [() => say('host updated')]);
  const r2 = start(agents, 'e2', 'eng', 'continue');
  assert.equal((await r2.end).type, 'done');
  assert.match(told, /spawn_subagent with resume "e1\.1"/, 'the stopped report tells the orchestrator how to continue it');
  const sub = seen.get('e2.1')[0];
  assert.match(sub[1].content, /update the host/, 'same conversation: it starts with the original task');
  assert.ok(sub.some((m) => m.role === 'tool' && /STEP1-ENGINE/.test(m.content)), 'it keeps what it already did');
  assert.ok(sub.some((m) => m.role === 'user' && /interrupted part-way \(stopped\)/.test(m.content)), 'it is told it was interrupted');
  assert.match(lastUser(sub), /finish updating the host/, 'the new task is its next instruction');
  assert.equal(r2.events.filter((e) => e.ev.type === 'spawn').length, 1, 'one subagent, no duplicates');
  assert.ok(r2.events.some((e) => e.id === 'e2.1' && e.ev.type === 'notice' && /Continues e1\.1/.test(e.ev.text)));
  assert.match(result, /e1\.1, the subagent on task up, was interrupted part-way \(stopped\)/, 'the orchestrator is told it was continued');
  t = await taskOf(agents, 'eng', 'up');
  assert.equal(t.status, 'done');
  assert.equal(t.runId, 'e2.1');
  r1.off(); r2.off();
  ok('E engine failure: the stopped subagent continues in its own conversation when its task is dispatched again');
}

// ── R. the node restarts while a background subagent is working ──
{
  const step1 = latch();
  steps.set('r1', [
    () => call('spawn_subagent', { title: 'Patch server', task: 'patch the server', task_id: 'patch', review: false }),
    () => say('dispatched'),
  ]);
  steps.set('r1.1', [
    () => call('run_command', { command: 'echo STEP1-RESTART' }),
    () => { step1.open(); return new Promise(() => {}); }, // the node dies here: this step never returns
  ]);
  const r1 = start(agents, 'r1', 'rst', 'patch my server');
  await step1.p;
  await sleep(300); // its checkpoint (after the command's result) reaches the disk
  r1.off();
  // "Restart": a new node on the same data directory. The old one is simply abandoned.
  agents = mk();
  agents.modelTurn = brain;
  let told = '', result = '';
  steps.set('r2', [
    (m) => { told = lastUser(m); return call('spawn_subagent', { title: 'Patch server again', task: 'finish patching the server', task_id: 'patch', review: false }); },
    (m) => { result = lastTool(m); return say('continuing'); },
  ]);
  steps.set('r2.1', [() => say('patched')]);
  const r2 = start(agents, 'r2', 'rst', 'continue');
  assert.equal((await r2.end).type, 'done');
  assert.match(told, /node restarted while you were working/);
  assert.match(told, /continue it with spawn_subagent resume "r1\.1"/, 'the task list says how to continue it');
  const sub = seen.get('r2.1')[0];
  assert.match(sub[1].content, /patch the server/, 'same conversation');
  assert.ok(sub.some((m) => m.role === 'tool' && /STEP1-RESTART/.test(m.content)), 'it keeps what it already did');
  assert.ok(sub.some((m) => m.role === 'user' && /node restarted/.test(m.content)), 'it is told the node restarted');
  assert.match(lastUser(sub), /finish patching the server/);
  assert.equal(r2.events.filter((e) => e.ev.type === 'spawn').length, 1, 'one subagent, no duplicates');
  assert.match(result, /r1\.1, the subagent on task patch, was interrupted part-way \(the node restarted\)/, 'the orchestrator is told it was continued');
  const t = await taskOf(agents, 'rst', 'patch');
  assert.equal(t.status, 'done');
  assert.equal(t.runId, 'r2.1');
  r2.off();
  ok('R node restart: the cut-off subagent continues from its checkpoint when its task is dispatched again');
}

// ── C. cancelled on purpose, or context "fresh": a new subagent starts over ──
{
  const started = latch();
  steps.set('c1', [
    () => call('spawn_subagent', { title: 'Job', task: 'do the job', task_id: 'job', review: false }),
    async () => { await started.p; return call('manage_subagents', { action: 'cancel', id: 'c1.1' }); },
    async () => {
      await until('the cancelled subagent', () => agents.runs.get('c1.1')?.finished);
      await sleep(50);
      return call('spawn_subagent', { title: 'Job again', task: 'do the job another way', task_id: 'job', review: false });
    },
    (m) => { assert.doesNotMatch(lastTool(m), /was interrupted part-way/); return say('restarted it'); },
  ]);
  steps.set('c1.1', [(_m, run) => { started.open(); return hangUntilAborted(run); }]);
  steps.set('c1.2', [() => say('done another way')]);
  const r = start(agents, 'c1', 'cxl', 'do the job');
  assert.equal((await r.end).type, 'done');
  const fresh = seen.get('c1.2')[0];
  assert.equal(fresh.length, 2, 'a new conversation: system prompt and its task');
  assert.match(fresh[1].content, /do the job another way/);
  r.off();

  // context "fresh" after an interruption starts over too.
  const step1 = latch();
  steps.set('f1', [
    () => call('spawn_subagent', { title: 'Scan', task: 'scan things', task_id: 'scan', review: false }),
    async () => { await step1.p; throw new Error('engine down'); },
  ]);
  steps.set('f1.1', [(_m, run) => { step1.open(); return hangUntilAborted(run); }]);
  const f1 = start(agents, 'f1', 'fresh', 'scan');
  assert.equal((await f1.end).type, 'error');
  await until('the stopped subagent', () => agents.runs.get('f1.1')?.finished);
  steps.set('f2', [() => call('spawn_subagent', { title: 'Scan anew', task: 'scan from scratch', task_id: 'scan', review: false, context: 'fresh' })]);
  steps.set('f2.1', [() => say('scanned')]);
  const f2 = start(agents, 'f2', 'fresh', 'start the scan over');
  assert.equal((await f2.end).type, 'done');
  assert.equal(seen.get('f2.1')[0].length, 2, 'context "fresh": a new conversation');
  f1.off(); f2.off();
  ok('C a subagent cancelled on purpose, or a spawn with context "fresh", starts over');
}

clearInterval(ticker);
reg.stop?.();
server.close();
console.log(`${n} subagent-resume scenarios passed`);
process.exit(0);
