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
const mk = (root) => new Agents(scheduler, { workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer' });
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

// Z1. live command output streams before the result
let r = await run('ticks', [
  M([C(0, 'z1', 'run_command', JSON.stringify({ command: 'for i in 1 2 3; do echo tick$i; sleep 0.4; done' })), F('tool_calls'), DONE]),
  M([T('ticked'), F('stop'), DONE]),
]);
const evs = r.events;
const doneAt = evs.findIndex((e) => e.type === 'tool' && e.callId === 'z1' && e.state === 'done');
const outs = evs.map((e, i) => ({ e, i })).filter(({ e }) => e.type === 'toolOutput' && e.callId === 'z1');
assert.ok(outs.length >= 2, `streamed in ${outs.length} batches`);
assert.ok(outs.every(({ i }) => i < doneAt), 'all live output arrives before the result');
assert.equal(outs.map(({ e }) => e.text).join(''), 'tick1\ntick2\ntick3\n');
ok('Z1 live command output streams in batches before the result');

// Z2. subagent conversation saved and reopenable (memory, then disk from a fresh node)
r = await run('delegate', [
  M([C(0, 'z2', 'spawn_subagent', JSON.stringify({ title: 'Sub job', task: 'say hi', review: false })), F('tool_calls'), DONE]),
  Sb([T('Hel'), T('lo '), T('there'), F('stop'), DONE]),
  M([T('done'), F('stop'), DONE]),
], { thread: 'z2thread' });
const sp = r.events.find((e) => e.type === 'spawn');
assert.equal(sp.callId, 'z2');
await sleepMs(200);
let log = await agents.runLog(sp.runId);
assert.equal(log.live, false); assert.equal(log.title, 'Sub job');
assert.ok(log.events.some((e) => e.type === 'token' && e.text === 'Hello there'), 'tokens merged');
assert.ok(log.events.some((e) => e.type === 'done'));
const fresh = mk(base);
log = await fresh.runLog(sp.runId);
assert.equal(log.title, 'Sub job'); assert.ok(log.events.some((e) => e.type === 'token' && e.text === 'Hello there'), 'from disk');
assert.ok(existsSync(join(base, 'threads', 'z2thread.runs')));
await agents.forget('z2thread');
assert.ok(!existsSync(join(base, 'threads', 'z2thread.runs')), 'deleted with its chat');
await assert.rejects(mk(base).runLog(sp.runId), /not on the node/);
ok('Z2 subagent conversations saved, reopenable from disk, deleted with the chat');

// Z3. background subagent: control returns at once; run waits; send reaches the child; report wakes the run
r = await run('long job in background', [
  M([C(0, 'b1', 'spawn_subagent', JSON.stringify({ title: 'Slow job', task: 'do slow thing', review: false, background: true })), F('tool_calls'), DONE]),
  Sb([C(0, 's1', 'run_command', JSON.stringify({ command: 'sleep 1.5; echo slow-done' })), F('tool_calls'), DONE]),
  M([C(0, 'b2', 'manage_subagents', JSON.stringify({ action: 'send', id: 'PLACEHOLDER', message: 'also say BANANA' })), F('tool_calls'), DONE]),
  M([T('It is running in the background; I will report when it finishes.'), F('stop'), DONE]),
  Sb([T('Slow thing done. BANANA.'), F('stop'), DONE]),
  M([T('The background job finished: slow thing done.'), F('stop'), DONE]),
], {
  onEvent: (ev, id) => {
    // Fill in the real child id once the spawn result is known.
    if (ev.type === 'spawn' && ev.background) { const s = script.find((x) => x.sse[0]?.includes('PLACEHOLDER')); if (s) s.sse[0] = s.sse[0].replace('PLACEHOLDER', ev.runId); }
  },
});
assert.equal(r.ev.type, 'done');
assert.equal(r.ev.text, 'The background job finished: slow thing done.');
const br = Object.fromEntries(r.events.filter((e) => e.type === 'tool' && e.state !== 'running').map((e) => [e.callId, e.result]));
assert.match(br.b1, /^Started background subagent \S+ \("Slow job"\)/);
assert.match(br.b2, /Delivered to/);
assert.ok(r.events.some((e) => e.type === 'waiting' && /waiting on 1 background subagent/.test(e.text)), 'run stayed open, waiting');
const subFinal = r.reqs.find((b) => /You are a subagent/.test(b.messages[0].content) && b.messages.some((m) => /Message from the orchestrator: also say BANANA/.test(m.content)));
assert.ok(subFinal, 'orchestrator message reached the running child');
const mainLast = r.reqs.filter((b) => !/You are a subagent/.test(b.messages[0].content)).at(-1);
assert.match(mainLast.messages.at(-1).content, /\[Background subagent \S+ \("Slow job"\) has finished\. This is its automated report, not a message from the user\.\][\s\S]*BANANA/);
assert.ok(r.events.some((e) => e.type === 'spawn' && e.background));
ok('Z3 background subagent: immediate control, send reaches it, report wakes the main agent');

// Z4. past chats: search and read, secrets redacted
writeFileSync(join(base, 'threads', 'oldchat.json'), JSON.stringify({ messages: [
  { role: 'system', content: 's' },
  { role: 'user', content: 'set up coolify on server1, ssh pass Hunter2!! please' },
  { role: 'assistant', content: 'Coolify is running on server1 at port 8000.' },
] }));
r = await run('what did we do with coolify?', [
  M([C(0, 'q1', 'chats_search', '{"query":"coolify"}'), F('tool_calls'), DONE]),
  M([C(0, 'q2', 'chat_read', '{"chat":"oldchat"}'), F('tool_calls'), DONE]),
  M([T('You set up Coolify on server1.'), F('stop'), DONE]),
]);
const qr = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(qr.q1, /chat oldchat · .* · 2 matches/); assert.doesNotMatch(qr.q1, /Hunter2/);
assert.match(qr.q2, /\[1\] user: set up coolify on server1, ssh pass \[redacted\]/); assert.match(qr.q2, /\[2\] assistant: Coolify is running/);
assert.match(qr.q2, /\(end of chat\)/);
ok('Z4 chats_search and chat_read, secrets redacted');

// Z5. self-work: skills listed in prompts, ankr_info, restart_ankr through the hook, built-in guide
let restartAsked = null;
const self = new Agents(scheduler, { workspaceRoot: join(base, 'self', 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer',
  nodeInfo: () => ({ node: 'test', engines: [{ id: 'fake' }] }), requestRestart: (reason) => { restartAsked = reason; return 'restart queued'; } });
await sleepMs(200);
r = await run('restart to apply sandbox', [
  M([C(0, 'i1', 'ankr_info', '{}'), C(1, 'i2', 'memory_read', '{"path":"skills/ankr-self/SKILL.md"}'), F('tool_calls'), DONE]),
  M([C(0, 'i3', 'restart_ankr', '{"reason":"apply sandbox change"}'), F('tool_calls'), DONE]),
  M([T('Restarting now.'), F('stop'), DONE]),
], { ag: self });
const sys0 = r.reqs[0].messages[0].content;
assert.match(sys0, /## Skills\n[\s\S]*- ankr-self: How Ankr itself works[\s\S]*\(built in\)[\s\S]*how you build tools for yourself/);
assert.match(sys0, /Never stop or restart Ankr itself \(ankrd\)|Ankr itself/);
const ir = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
const info = JSON.parse(ir.i1);
assert.equal(info.node, 'test'); assert.ok(info.paths.memory && info.paths.config); assert.deepEqual(info.skills, ['ankr-self']);
assert.equal(info.paths.source, new URL('..', import.meta.url).pathname.replace(/\/$/, ''), 'run from the repo: its own source folder');
assert.match(ir.i2, /name: ankr-self[\s\S]*Never stop, kill or restart ankrd with a command/);
assert.equal(ir.i3, 'restart queued'); assert.equal(restartAsked, 'apply sandbox change');
await sleepMs(50);
assert.equal(self.idle(), true, 'idle once the run is done');
const subTools = r.reqs[0].tools.map((t) => t.function.name);
assert.ok(subTools.includes('ankr_info') && subTools.includes('restart_ankr'));
ok('Z5 skills in prompt, ankr_info, restart_ankr hook, ankr-self guide');

// Z6. continuous intake: tasks + background dispatch by default; user adds work mid-way; reports wake QC
let stage = 0;
r = await run('Set up monitoring on box A', [
  M([C(0, 'k1', 'set_tasks', JSON.stringify({ tasks: [{ id: 'a', title: 'Monitoring on box A' }] })), C(1, 'k2', 'spawn_subagent', JSON.stringify({ title: 'Monitor A', task: 'ensure monitoring on A', review: false, task_id: 'a' })), F('tool_calls'), DONE]),
  Sb([C(0, 's1', 'run_command', JSON.stringify({ command: 'sleep 1.2; echo A-ok' })), F('tool_calls'), DONE]),
  M([T('Dispatched monitoring for box A.'), F('stop'), DONE]),
  M([C(0, 'k3', 'add_tasks', JSON.stringify({ tasks: [{ id: 'b', title: 'Backups on box B' }] })), C(1, 'k4', 'spawn_subagent', JSON.stringify({ title: 'Backups B', task: 'ensure backups on B', review: false, task_id: 'b' })), F('tool_calls'), DONE]),
  Sb([T('Monitoring on A is set up.'), F('stop'), DONE]),
  Sb([T('Backups on B are set up.'), F('stop'), DONE]),
  M([T('Added backups for box B and dispatched it.'), F('stop'), DONE]),
  M([C(0, 'k5', 'update_task', '{"id":"a","status":"done"}'), F('tool_calls'), DONE]),
  M([T('Box A monitoring is done.'), F('stop'), DONE]),
  M([C(0, 'k6', 'update_task', '{"id":"b","status":"done"}'), F('tool_calls'), DONE]),
  M([T('Both done: monitoring on A, backups on B.'), F('stop'), DONE]),
], {
  onEvent: (ev, id) => {
    // While the agent waits on box A's job, the user adds more work.
    if (ev.type === 'waiting' && stage++ === 0) agents.steer(id, 'Also set up backups on box B.');
  },
});
assert.equal(r.ev.type, 'done');
const kr = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(kr.k2, /^Started background subagent/, 'spawn runs in the background by default');
assert.match(kr.k3, /\[ \] b\. Backups on box B/); assert.match(kr.k3, /a\. Monitoring on box A/, 'add_tasks keeps existing tasks');
const taskEvs = r.events.filter((e) => e.type === 'tasks');
assert.ok(taskEvs.some((e) => e.tasks.some((t) => t.id === 'a' && t.status === 'in_progress' && t.runId)), 'a running task links its subagent');
assert.ok(r.events.filter((e) => e.type === 'waiting').length >= 2, 'stayed open between messages');
const mainReqs = r.reqs.filter((b) => !/You are a subagent/.test(b.messages[0].content));
assert.match(mainReqs[0].messages[0].content, /orchestrator and quality control[\s\S]*add_tasks when the user brings new work/);
assert.ok(mainReqs.some((b) => b.messages.some((m) => /Also set up backups on box B/.test(m.content))), 'mid-run message reached the agent');
assert.ok(mainReqs.some((b) => b.messages.some((m) => /has finished[\s\S]*\(1 other background subagent is still working: \S+ "(Backups B|Monitor A)"/.test(m.content))), 'report says what is still out');
assert.equal(r.ev.text, 'Both done: monitoring on A, backups on B.');
ok('Z6 continuous intake: tasks, background dispatch, mid-run additions, reports with what is still out');

console.log(`${n} scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
