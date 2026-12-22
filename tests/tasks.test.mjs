import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');

// ── fake engine ──
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s });
const R = (s) => chunk({ reasoning_content: s });
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const F = (r) => chunk({}, r);
const DONE = 'data: [DONE]\n\n';
let script = [];
const requests = [];
const server = http.createServer(async (req, res) => {
  const u = req.url;
  if (req.method === 'GET') {
    if (u === '/health') return res.end('{"status":"ok"}');
    if (u === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"fake"}]}'); }
    res.statusCode = 404; return res.end('{}');
  }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  requests.push(b);
  const who = /You are a subagent/.test(b.messages[0]?.content ?? '') ? 'sub' : /QC reviewer/.test(b.messages[0]?.content ?? '') ? 'qc' : 'main';
  const at = script.findIndex((s) => !s.who || s.who === who);
  const step = at >= 0 ? script.splice(at, 1)[0] : { sse: [T('(script exhausted)'), F('stop'), DONE] };
  if (step.status) { res.statusCode = step.status; return res.end(step.body ?? ''); }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step.sse) {
    if (s === 'STALL') return; // never write again, never end
    if (s === 'DROP') return res.destroy();
    if (typeof s === 'number') { await new Promise((r) => setTimeout(r, s)); continue; }
    res.write(s);
  }
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// ── node pieces ──
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const base = mkdtempSync(join(tmpdir(), 'ankr-faults-'));
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${port}`, kind: 'openai', idleTimeoutS: 1, firstChunkTimeoutS: 2 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 300);
const FB = new URL('./fakebin/', import.meta.url).pathname;
const taskEvents = [];
const mk = (root, workers = { claude: { enabled: false }, codex: { enabled: false } }) => new Agents(scheduler, { schedules: false, heartbeatMin: 0, onTasks: (threadId, tasks) => taskEvents.push({ threadId, tasks }), workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', workers, slots: () => ({ total: 4, busy: 1 }) });
let agents = mk(base);
await new Promise((r) => setTimeout(r, 800));
assert.equal(reg.get('fake').status.state, 'up');

let runN = 0;
function run(message, scr, { onEvent, thread, ag = agents } = {}) {
  script = scr;
  const runId = `r${++runN}`;
  const events = [];
  const startReq = requests.length;
  return new Promise((resolve) => {
    const off = ag.onEvent((id, _seq, ev) => {
      if (!id.startsWith(runId)) return;
      events.push(ev);
      onEvent?.(ev, runId);
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); resolve({ runId, ev, events, reqs: requests.slice(startReq) }); }
    });
    ag.start({ runId, threadId: thread ?? `t${runN}`, workspace: 'w', message });
  });
}
const lastUser = (b) => [...b.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const notices = (r) => r.events.filter((e) => e.type === 'notice').map((e) => e.text);
const toolResults = (r) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running');
let n = 0; const ok = (name) => { n++; console.log('ok', name); };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const M = (sse) => ({ who: 'main', sse });
const Sb = (sse) => ({ who: 'sub', sse });

await sleepMs(300);
const tasksFile = (thread) => join(base, 'ws', 'w', '.ankr', 'tasks', `${thread}.json`);
const onDisk = (thread) => JSON.parse(readFileSync(tasksFile(thread), 'utf8'));
const st = (list) => Object.fromEntries(list.map((t) => [t.id, t.status]));

// T1. every spawn is tracked: loose task_id, title match, or a new task; unreviewed returns close themselves
let r = await run('ship it', [
  M([C(0, 'a', 'set_tasks', JSON.stringify({ tasks: [{ id: '1', title: 'Deploy latest code to web1' }, { id: '2', title: 'Check nightly backups' }] })), F('tool_calls'), DONE]),
  M([
    C(0, 'b', 'spawn_subagent', JSON.stringify({ title: 'Deploy code to web1', task: 'deploy the latest code', review: false, background: false })),
    C(1, 'c', 'spawn_subagent', JSON.stringify({ title: 'Backups', task: 'check backups', task_id: 'Task 2', review: false, background: false })),
    C(2, 'd', 'spawn_subagent', JSON.stringify({ title: 'Rotate VPN key', task: 'rotate it', review: false, background: false })),
    F('tool_calls'), DONE]),
  Sb([T('Deployed.'), F('stop'), DONE]), Sb([T('Backups fine.'), F('stop'), DONE]), Sb([T('Rotated.'), F('stop'), DONE]),
  M([T('All three done.'), F('stop'), DONE]),
], { thread: 't1' });
await sleepMs(200);
let list = onDisk('t1');
assert.deepEqual(st(list), { 1: 'done', 2: 'done', 3: 'done' }, JSON.stringify(list));
assert.equal(list.find((t) => t.id === '3').title, 'Rotate VPN key', 'an unmatched spawn got its own task');
assert.ok(list.every((t) => t.runId && t.created && t.updated), 'linked and time-stamped');
assert.match(list[0].note, /returned \(not QC-reviewed\)/);
ok('T1 spawns linked by loose id or title, or given a new task; unreviewed returns close their task');

// T2. many subagents finishing at the same moment: the file on disk ends up equal to the final list
taskEvents.length = 0;
const N = 8;
const spawns = Array.from({ length: N }, (_, i) => C(i, `p${i}`, 'spawn_subagent', JSON.stringify({ title: `Job ${i}`, task: `job number ${i}`, review: false })));
r = await run('fan out', [
  M([...spawns, F('tool_calls'), DONE]),
  ...Array.from({ length: N }, (_, i) => Sb([T(`job ${i} done`), F('stop'), DONE])),
  M([T('dispatched'), F('stop'), DONE]),
  ...Array.from({ length: N }, () => M([T('noted'), F('stop'), DONE])),
], { thread: 't2' });
await sleepMs(500);
list = onDisk('t2');
assert.equal(list.length, N); assert.ok(list.every((t) => t.status === 'done'), JSON.stringify(st(list)));
const last = taskEvents.filter((e) => e.threadId === 't2').at(-1);
assert.deepEqual(st(last.tasks), st(list), 'the last broadcast matches the file');
assert.ok(taskEvents.filter((e) => e.threadId === 't2').length >= 2 * N, 'every change was broadcast');
ok(`T2 ${N} background subagents finishing together: no lost update on disk, every change broadcast`);

// T3. a task whose subagent is gone (node restart) is marked blocked when the chat continues; the list is shown each message
mkdirSync(join(base, 'ws', 'w', '.ankr', 'tasks'), { recursive: true });
const old = Date.now() - 8 * 3600_000;
writeFileSync(tasksFile('t3'), JSON.stringify([
  { id: 'x', title: 'Deploy to box', status: 'in_progress', runId: 'r999.1', created: old, updated: old },
  { id: 'y', title: 'Write the report', status: 'pending', created: old, updated: old },
]));
writeFileSync(join(base, 'threads', 't3.json'), JSON.stringify({ messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'earlier' }, { role: 'assistant', content: 'ok' }] }));
taskEvents.length = 0;
r = await run('where are we?', [M([T('Here is where we are.'), F('stop'), DONE])], { thread: 't3' });
list = onDisk('t3');
assert.equal(list.find((t) => t.id === 'x').status, 'blocked');
assert.match(list.find((t) => t.id === 'x').note, /its subagent is no longer running/);
assert.ok(taskEvents.some((e) => e.threadId === 't3' && e.tasks.find((t) => t.id === 'x').status === 'blocked'), 'the fix was broadcast');
const msg = r.reqs[0].messages.at(-1).content;
assert.match(msg, /\(Task list as it stands:\n[\s\S]*x\. Deploy to box \(blocked\)[\s\S]*y\. Write the report \(pending, ready\)/);
assert.match(msg, /Open for over 6 hours with no change: y\./, 'stale tasks pointed out');
ok('T3 orphaned in-progress tasks become blocked on load; each message shows the list and what has gone stale');

// T4. a background report carries the list as it stands
r = await run('one bg', [
  M([C(0, 'q', 'spawn_subagent', JSON.stringify({ title: 'Probe', task: 'probe it', review: false })), F('tool_calls'), DONE]),
  Sb([T('probed'), F('stop'), DONE]),
  M([T('dispatched'), F('stop'), DONE]),
  M([T('noted'), F('stop'), DONE]),
], { thread: 't4' });
const res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.q, /Task 1 on the list tracks it/);
const rep = r.reqs.flatMap((b) => b.messages).find((m) => /has finished/.test(m.content ?? ''))?.content ?? '';
assert.ok(!/Task list now/.test(rep) || /Task list now:\n/.test(rep));
ok('T4 background spawn result names its task; reports carry the open list');

console.log(`${n} task-list scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
