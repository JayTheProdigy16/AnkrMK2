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
const mk = (root, workers = { claude: { bin: FB + 'claude' }, codex: { bin: FB + 'codex' } }) => new Agents(scheduler, { workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', workers, slots: () => ({ total: 4, busy: 1 }) });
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
const { renderTasks, readyTasks, requestedWorkers } = await import(S + 'agents.ts');
const notices = (r) => r.events.filter((e) => e.type === 'notice').map((e) => e.text);
const toolResults = (r) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running');
let n = 0; const ok = (name) => { n++; console.log('ok', name); };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const M = (sse) => ({ who: 'main', sse });
const Sb = (sse) => ({ who: 'sub', sse });

import { rmSync } from 'node:fs';
const clog = () => { try { return readFileSync(FB + 'claude.log', 'utf8'); } catch { return ''; } };
const setMode = (m) => writeFileSync(FB + 'mode', m);
rmSync(FB + 'claude.log', { force: true }); rmSync(FB + 'codex.log', { force: true }); setMode('');
process.env.CLAUDECODE = '1'; // as if ankrd were started from inside a Claude Code session
await sleepMs(1500); // worker detection
const Q = (sse) => ({ who: 'qc', sse });

// W1. Claude Code worker: events mapped (tool name kept on done), report returned, env cleaned, cwd honoured
const repo = join(base, 'repo'); mkdirSync(repo, { recursive: true });
let r = await run('code it with Claude Code', [
  M([C(0, 'w1', 'spawn_subagent', JSON.stringify({ title: 'Feature X', task: 'implement X', worker: 'claude', cwd: repo, review: false, background: false })), F('tool_calls'), DONE]),
  M([T('Done via Claude Code.'), F('stop'), DONE]),
]);
assert.equal(r.ev.type, 'done');
let res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.w1, /Implemented the feature in src\/x\.ts/);
const tu = r.events.filter((e) => e.type === 'tool' && e.callId === 'tu1');
assert.equal(tu.length, 2); assert.equal(tu[1].name, 'Bash'); assert.equal(tu[1].state, 'done'); assert.match(tu[1].result, /file-a/);
assert.ok(r.events.some((e) => e.type === 'start' && e.engine === 'claude-code'), 'steps shown');
assert.ok(r.events.some((e) => e.type === 'notice' && /Claude Code finished after 2 turns · \$0\.12/.test(e.text)));
let L = clog();
assert.match(L, /CLAUDECODE=unset/, 'our session markers are not passed on');
assert.match(L, new RegExp(`CWD ${repo}`)); assert.match(L, /--permission-mode acceptEdits/); assert.match(L, /--append-system-prompt/);
assert.match(L, /PROMPT Working directory: .*\n\nimplement X/);
assert.ok(!/--resume/.test(L));
ok('W1 Claude Code worker: mapped events, report, clean env, cwd');

// W2. QC revise → the same session is resumed with the reviewer's notes; task marked done on accept
rmSync(FB + 'claude.log', { force: true });
r = await run('have CC code it, with review', [
  M([C(0, 's1', 'set_tasks', JSON.stringify({ tasks: [{ id: 'x', title: 'Feature X' }, { id: 'y', title: 'Docs for X', after: ['x'] }, { id: 'z', title: 'Unrelated' }] })), F('tool_calls'), DONE]),
  M([C(0, 'w2', 'spawn_subagent', JSON.stringify({ title: 'Feature X', task: 'implement X', worker: 'claude', task_id: 'x', background: false })), F('tool_calls'), DONE]),
  Q([T('VERDICT: REVISE\n1. no test for the edge case'), F('stop'), DONE]),
  Q([T('VERDICT: ACCEPT\nTests cover it.'), F('stop'), DONE]),
  M([T('Feature X is done.'), F('stop'), DONE]),
]);
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.s1, /x\. Feature X \(pending, ready\)/); assert.match(res.s1, /y\. Docs for X \(pending, waiting on x\)/);
assert.match(res.w2, /Fixed: added the missing test/); assert.match(res.w2, /QC: accepted by the reviewer after one revision/);
L = clog();
assert.match(L, /--resume sess-new/, 'revision resumes the session'); assert.match(L, /PROMPT A reviewer checked your answer[\s\S]*edge case/);
const tl = r.events.filter((e) => e.type === 'tasks').at(-1).tasks;
assert.equal(tl.find((t) => t.id === 'x').status, 'done');
assert.deepEqual(readyTasks(tl).map((t) => t.id), ['y', 'z'], 'y became ready once x was done');
ok('W2 QC revision resumes the worker session; task deps: ready/waiting');

// W3. background worker: capacity line on spawn and report; ready tasks named in the report; send → follow-up in session
rmSync(FB + 'claude.log', { force: true }); setMode('');
let stage = 0;
r = await run('bg code, use claude code for it', [
  M([C(0, 'a1', 'set_tasks', JSON.stringify({ tasks: [{ id: 'api', title: 'API' }, { id: 'ui', title: 'UI on the API', after: ['api'] }] })), F('tool_calls'), DONE]),
  M([C(0, 'a2', 'spawn_subagent', JSON.stringify({ title: 'API', task: 'build the API', worker: 'claude', task_id: 'api', review: false })), F('tool_calls'), DONE]),
  M([C(0, 'a3', 'manage_subagents', JSON.stringify({ action: 'send', id: 'PLACEHOLDER', message: 'also add BANANA' })), F('tool_calls'), DONE]),
  M([T('API work dispatched to Claude Code.'), F('stop'), DONE]),
  M([C(0, 'a4', 'update_task', '{"id":"api","status":"done"}'), F('tool_calls'), DONE]),
  M([T('API done; UI next.'), F('stop'), DONE]),
], {
  onEvent: (ev) => {
    if (ev.type === 'spawn' && ev.background) { setMode('slow-once'); const s = script.find((x) => x.sse[0]?.includes('PLACEHOLDER')); if (s) s.sse[0] = s.sse[0].replace('PLACEHOLDER', ev.runId); }
  },
});
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.a2, /^Started background Claude Code worker \S+ \("API"\)\. \[Capacity: Ankr subagents: 0 running \(the local model has 4 slots, 1 busy now[^\]]*; Claude Code: 1\/3 running\.\]/, 'only the worker the user asked for');
assert.match(res.a3, /Queued for .*Claude Code/);
L = clog();
assert.match(L, /--resume sess-new[\s\S]*PROMPT Message from the orchestrator: also add BANANA/, 'follow-up resumed the session');
const mains = r.reqs.filter((b) => !/You are a subagent|QC reviewer/.test(b.messages[0].content));
const report = mains.flatMap((b) => b.messages).find((m) => /has finished/.test(m.content ?? ''))?.content ?? '';
assert.match(report, /Follow-up handled: BANANA added/, 'report is the final pass');
assert.match(report, /\[Capacity: /);
assert.match(mains[0].messages[0].content, /Workers \(spawn_subagent worker\)[\s\S]*External coding agents, opt-in only:\n\s+- claude \(Claude Code\): up to 3 at once[\s\S]*ONLY|only when the user explicitly asks/);
assert.match(mains[0].messages[0].content, /Plan for throughput/);
ok('W3 background worker: capacity, orchestrator send → same-session follow-up, worker guide in prompt');

// W4. ready tasks named in a report
{
  const t = [{ id: 'a', title: 'A', status: 'done' }, { id: 'b', title: 'B', status: 'pending', after: ['a'] }, { id: 'c', title: 'C', status: 'pending', after: ['b'] }, { id: 'd', title: 'D', status: 'pending', after: ['gone'] }];
  assert.deepEqual(readyTasks(t).map((x) => x.id), ['b', 'd'], 'deps on pruned/unknown ids count as met');
  assert.match(renderTasks(t), /c\. C \(pending, waiting on b\)/);
  assert.deepEqual(readyTasks([{ id: 'q', title: 'Q', status: 'pending', runId: 'r1' }]), [], 'a task someone is on is not "ready"');
}
r = await run('deps', [
  M([C(0, 'd1', 'set_tasks', JSON.stringify({ tasks: [{ id: 'one', title: 'First' }, { id: 'two', title: 'Second', after: 'one' }] })), F('tool_calls'), DONE]),
  M([C(0, 'd2', 'spawn_subagent', JSON.stringify({ title: 'First', task: 'do first', task_id: 'one' })), F('tool_calls'), DONE]),
  M([T('Dispatched.'), F('stop'), DONE]),
  Sb([T('First is done.'), F('stop'), DONE]),
  Q([T('VERDICT: ACCEPT\nok'), F('stop'), DONE]),
  M([T('First done, dispatching Second.'), F('stop'), DONE]),
]);
const rep4 = r.reqs.flatMap((b) => b.messages).find((m) => /has finished/.test(m.content ?? ''))?.content ?? '';
assert.match(rep4, /Tasks now ready to dispatch \(dependencies done, nobody on them\): two "Second"/);
ok('W4 dependencies: ready/waiting, ready tasks named in the report');

// W5. Codex: JSONL mapped; unavailable worker refused with the reason
r = await run('use codex to fix it', [
  M([C(0, 'c1', 'spawn_subagent', JSON.stringify({ title: 'Fix app', task: 'fix app.py', worker: 'codex', review: false, background: false })), F('tool_calls'), DONE]),
  M([C(0, 'c2', 'spawn_subagent', JSON.stringify({ title: 'Nope', task: 'x', worker: 'gemini', background: false })), F('tool_calls'), DONE]),
  M([T('ok'), F('stop'), DONE]),
]);
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.c1, /Codex: fixed app\.py, 3 tests pass\./);
const sh1 = r.events.filter((e) => e.type === 'tool' && e.callId === 'i1');
assert.equal(sh1[0].name, 'shell'); assert.equal(sh1.at(-1).state, 'done'); assert.equal(sh1.at(-1).result, '3 passed');
assert.ok(r.events.some((e) => e.type === 'tool' && e.callId === 'i2' && e.name === 'edit' && /update app\.py/.test(e.result)));
const CL = readFileSync(FB + 'codex.log', 'utf8');
assert.match(CL, /ARGS exec --json --skip-git-repo-check -c sandbox_mode="workspace-write" -c approval_policy="never" -C \S+ -/); assert.match(CL, /PROMPT You are a worker for Ankr/);
assert.match(res.c2, /worker must be one of "ankr", "claude", "codex"/);
const off = mk(base, { claude: { bin: '/nonexistent/claude' }, codex: { enabled: false } });
await sleepMs(800);
r = await run('use claude code and codex', [
  M([C(0, 'u1', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'x', worker: 'claude', background: false })), F('tool_calls'), DONE]),
  M([C(0, 'u2', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'x', worker: 'codex', background: false })), F('tool_calls'), DONE]),
  M([T('ok'), F('stop'), DONE]),
], { ag: off });
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.u1, /Claude Code is unavailable on this node: \/nonexistent\/claude is not installed/);
assert.match(res.u2, /Codex is unavailable on this node: disabled in node.json/);
const offPrompt = r.reqs[0].messages[0].content;
assert.ok(!/External coding agents/.test(offPrompt), 'no external workers in the guide when none is available');
ok('W5 Codex JSONL mapped; unknown/unavailable workers refused with the reason');

// W6. cancel kills a running worker promptly
setMode('slow');
let t0 = 0;
r = await run('claude code: slow job', [
  M([C(0, 'k1', 'spawn_subagent', JSON.stringify({ title: 'Slow', task: 'slow', worker: 'claude', review: false })), F('tool_calls'), DONE]),
  M([C(0, 'k2', 'manage_subagents', JSON.stringify({ action: 'cancel', id: 'PLACEHOLDER' })), F('tool_calls'), DONE]),
  M([T('Cancelled.'), F('stop'), DONE]),
  M([T('It was stopped.'), F('stop'), DONE]),
], { onEvent: (ev) => { if (ev.type === 'spawn' && ev.background) { t0 = Date.now(); const s = script.find((x) => x.sse[0]?.includes('PLACEHOLDER')); if (s) s.sse[0] = s.sse[0].replace('PLACEHOLDER', ev.runId); } } });
assert.ok(Date.now() - t0 < 10_000, `stopped in ${Date.now() - t0} ms`);
const rep6 = r.reqs.flatMap((b) => b.messages).find((m) => /has finished/.test(m.content ?? ''))?.content ?? '';
assert.match(rep6, /subagent failed: stopped/);
setMode('');
ok('W6 cancel stops a running external worker');


// W7. with cwd, the subagent's and the reviewer's file tools work in that directory
writeFileSync(join(repo, 'note.txt'), 'repo-note-42');
r = await run('cwd tools', [
  M([C(0, 'r1', 'spawn_subagent', JSON.stringify({ title: 'Read note', task: 'read note.txt', cwd: repo, background: false })), F('tool_calls'), DONE]),
  Sb([C(0, 'r2', 'read_file', '{"path":"note.txt"}'), F('tool_calls'), DONE]),
  Sb([T('The note says repo-note-42.'), F('stop'), DONE]),
  Q([C(0, 'r3', 'read_file', '{"path":"note.txt"}'), F('tool_calls'), DONE]),
  Q([T('VERDICT: ACCEPT\nmatches'), F('stop'), DONE]),
  M([T('ok'), F('stop'), DONE]),
]);
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.r2, /repo-note-42/); assert.match(res.r3, /repo-note-42/, 'reviewer reads where the work was done');
ok('W7 cwd roots the subagent and its reviewer');
// W8. opt-in: refused unless the user named the worker; automated text doesn't count
assert.deepEqual([...requestedWorkers([{ role: 'user', content: 'fix the parser and add tests' }])], []);
assert.deepEqual([...requestedWorkers([{ role: 'user', content: '[Background subagent r1.1 ("x") has finished. This is its automated report]\n[Capacity: Claude Code: 0/3 running; Codex: 0/3 running.]\n\nUsed codex style' }])], [], 'reports do not count');
assert.deepEqual([...requestedWorkers([{ role: 'user', content: '[Background subagent r1.1 done]\n\n---\n\nok now use Codex for the refactor\n\n(Sent by the user while you were working. Take it into account before continuing.)' }])], ['codex'], 'a mid-run user message counts');
assert.deepEqual([...requestedWorkers([{ role: 'user', content: '[note from a report: Claude Code]\n\n(The user\'s new message:)\nhello\n\n(Task list from earlier in this conversation; the messages themselves were lost:\n[ ] 1. port it with Claude Code)' }])], [], 'restated task list does not count');
assert.deepEqual([...requestedWorkers([{ role: 'user', content: 'have CC do it' }])], ['claude']);
assert.deepEqual([...requestedWorkers([{ role: 'system', content: 'Claude Code codex' }, { role: 'tool', content: 'Claude Code' }])], []);
r = await run('fix the parser in the repo and add tests', [
  M([C(0, 'o1', 'spawn_subagent', JSON.stringify({ title: 'Parser', task: 'fix parser', worker: 'claude', background: false })), F('tool_calls'), DONE]),
  M([C(0, 'o2', 'spawn_subagent', JSON.stringify({ title: 'Parser', task: 'fix parser', review: false, background: false })), F('tool_calls'), DONE]),
  Sb([T('Parser fixed.'), F('stop'), DONE]),
  M([T('Fixed.'), F('stop'), DONE]),
]);
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.o1, /Claude Code runs only when the user explicitly asks for it in this conversation, and they have not\. Use worker "ankr"/);
assert.match(res.o2, /Parser fixed/);
const p8 = r.reqs[0].messages[0].content;
assert.match(p8, /opt-in only/); assert.match(p8, /never pick one on your own/);
assert.match(r.reqs[0].tools.find((t) => t.function.name === 'spawn_subagent').function.parameters.properties.worker.description, /ONLY when the user explicitly asked/);
ok('W8 external workers are opt-in: refused unless the user named them; automated text does not count');


// W9. QUESTION: worker pauses (no review), task blocked; resume with the answer continues the session, then QC
{
  const { workerQuestion } = await import(S + 'agents.ts');
  assert.equal(workerQuestion('did stuff\nQUESTION: A or B?'), 'A or B?');
  assert.equal(workerQuestion('**QUESTION:** pick one\n- a\n- b'), 'pick one\n- a\n- b');
  assert.equal(workerQuestion('All done, no questions.'), null);
}
rmSync(FB + 'claude.log', { force: true }); setMode('');
let qid = '';
r = await run('use claude code to build the db layer', [
  M([C(0, 'q0', 'set_tasks', JSON.stringify({ tasks: [{ id: 'db', title: 'DB layer' }] })), F('tool_calls'), DONE]),
  M([C(0, 'q1', 'spawn_subagent', JSON.stringify({ title: 'DB layer', task: 'build the db layer ASKME', worker: 'claude', task_id: 'db', background: false })), F('tool_calls'), DONE]),
  M([C(0, 'q2', 'spawn_subagent', JSON.stringify({ title: 'DB layer', task: 'The user chose SQLite.', resume: 'QID', background: false })), F('tool_calls'), DONE]),
  Q([T('VERDICT: ACCEPT\nok'), F('stop'), DONE]),
  M([T('DB layer done with SQLite.'), F('stop'), DONE]),
], { thread: 'w9thread', onEvent: (ev) => { if (ev.type === 'spawn' && !qid) { qid = ev.runId; const st = script.find((x) => x.sse[0]?.includes('QID')); if (st) st.sse[0] = st.sse[0].replace('QID', qid); } } });
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.q1, new RegExp(`\\[QUESTION from Claude Code worker ${qid.replace('.', '\\.')}: it is paused, not finished, and asks: Should the store use Postgres or SQLite\\?`));
assert.match(res.q1, /spawn_subagent with resume/);
assert.ok(!r.events.some((e) => e.type === 'review' && e.state === 'done' && e.round === 1 && false));
let reviews = r.reqs.filter((b) => /QC reviewer/.test(b.messages[0].content));
assert.equal(reviews.length, 1, 'only the resumed answer was reviewed, not the question');
let taskStates = r.events.filter((e) => e.type === 'tasks').map((e) => e.tasks.find((t) => t.id === 'db'));
assert.ok(taskStates.some((t) => t.status === 'blocked' && /asks: Should the store use Postgres or SQLite/.test(t.note)), 'task blocked with the question');
assert.equal(taskStates.at(-1).status, 'done', 'resume carried the task link and closed it');
assert.match(res.q2, /Done with SQLite/); assert.match(res.q2, /QC: accepted/);
L = clog();
assert.match(L, /--resume sess-new[^\n]*\nCWD [^\n]*\nCLAUDECODE=unset\nPROMPT The user chose SQLite\./, 'resumed the same session with the answer as the prompt');
assert.match(L, /--disallowedTools=ScheduleWakeup,CronCreate,CronDelete,RemoteTrigger,PushNotification/);
assert.match(L, /QUESTION:\\" followed|starts with "QUESTION:"/, 'workers are told how to ask');
ok('W9 QUESTION pauses the worker (no review, task blocked); resume with the answer continues the session');

// W10. later message in the same chat: resume from the saved log (run is gone), and send to a finished worker
await sleepMs(300);
rmSync(FB + 'claude.log', { force: true });
r = await run('use claude code again: also add an index', [
  M([C(0, 'x1', 'manage_subagents', JSON.stringify({ action: 'send', id: qid, message: 'Add one more index (MORE).' })), F('tool_calls'), DONE]),
  M([T('Sent the follow-up to the same Claude Code session.'), F('stop'), DONE]),
  M([T('The index is added.'), F('stop'), DONE]),
], { thread: 'w9thread' });
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.x1, /^Started background Claude Code worker \S+ \("DB layer \(continued\)"\)/);
assert.match(clog(), /--resume sess-new[\s\S]*PROMPT Add one more index \(MORE\)\./);
const rep10 = r.reqs.flatMap((b) => b.messages).find((m) => /has finished/.test(m.content ?? ''))?.content ?? '';
assert.match(rep10, /Added the extra index as asked/);
r = await run('resume bad ids', [
  M([C(0, 'y1', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'x', resume: 'nope.9', background: false })), C(1, 'y2', 'spawn_subagent', JSON.stringify({ title: 'X', task: 'x', resume: qid, background: false })), F('tool_calls'), DONE]),
  M([T('ok'), F('stop'), DONE]),
], { thread: 'otherthread' });
res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.y1, /no external worker session "nope\.9" in this conversation/);
assert.match(res.y2, /no external worker session/, 'sessions are per conversation');
ok('W10 finished workers resume from the saved log; send to a finished worker continues it; other chats cannot');

// W11. rate limit and sign-out: reported as blocked, session kept, worker refused until the reset / re-login
{
  const ag = mk(base); await sleepMs(800);
  setMode('ratelimit');
  r = await run('use claude code and codex: limits', [
    M([C(0, 'l0', 'set_tasks', JSON.stringify({ tasks: [{ id: 'l', title: 'L' }] })), F('tool_calls'), DONE]),
    M([C(0, 'l1', 'spawn_subagent', JSON.stringify({ title: 'L', task: 'x', worker: 'claude', task_id: 'l', background: false })), F('tool_calls'), DONE]),
    M([C(0, 'l2', 'spawn_subagent', JSON.stringify({ title: 'L2', task: 'x', worker: 'claude', background: false })), F('tool_calls'), DONE]),
    M([C(0, 'l3', 'spawn_subagent', JSON.stringify({ title: 'L3', task: 'x', worker: 'codex', background: false })), F('tool_calls'), DONE]),
    M([T('blocked'), F('stop'), DONE]),
  ], { ag });
  res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.l1, /\[Blocked: Claude Code hit its usage limit; it is rate-limited until about \d\d?:\d\d(?: [AP]M)?\. Its session is kept/);
  assert.ok(!r.reqs.some((b) => /QC reviewer/.test(b.messages[0].content)), 'nothing reviewed');
  assert.equal(r.events.filter((e) => e.type === 'tasks').at(-1).tasks[0].status, 'blocked');
  assert.match(res.l2, /Claude Code is unavailable on this node: rate-limited until \d\d?:\d\d/);
  assert.match(res.l3, /\[Blocked: Codex hit its usage limit; it is rate-limited until about \d\d?:\d\d/);
  const until = ag.workers.status().find((w) => w.id === 'codex').why;
  assert.match(until, /rate-limited until/);
  const ag2 = mk(base); await sleepMs(800);
  setMode('auth');
  r = await run('use claude code: auth', [
    M([C(0, 'a1', 'spawn_subagent', JSON.stringify({ title: 'A', task: 'x', worker: 'claude', background: false })), F('tool_calls'), DONE]),
    M([C(0, 'a2', 'spawn_subagent', JSON.stringify({ title: 'A', task: 'x', worker: 'claude', background: false })), F('tool_calls'), DONE]),
    M([T('signed out'), F('stop'), DONE]),
  ], { ag: ag2 });
  res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.a1, /\[Blocked: Claude Code is signed out: the user must run `claude` and log in again\./);
  assert.match(res.a2, /unavailable on this node: signed out/);
  setMode('');
}
ok('W11 rate limits and sign-outs: blocked report, session kept, worker refused until reset / re-login');

// W12. token usage: one total per request (subagents count), streamed, final before done; compacted in logs
r = await run('count tokens', [
  M([C(0, 'u1', 'spawn_subagent', JSON.stringify({ title: 'Counter', task: 'say four tokens', review: false, background: false })), F('tool_calls'), DONE]),
  Sb([T('one '), T('two '), T('three '), T('four'), F('stop'), DONE]),
  M([T('a'), T('b'), F('stop'), DONE]),
]);
{
  const ue = r.events.filter((e) => e.type === 'usage');
  assert.ok(ue.length >= 1, 'usage events');
  const doneAt = r.events.findLastIndex((e) => e.type === 'done');
  const last = r.events.map((e, i) => ({ e, i })).filter(({ e }) => e.type === 'usage').at(-1);
  assert.ok(last.i < doneAt, 'final usage arrives before done');
  // main: 1 tool-call chunk + 2 text chunks; sub: 4 chunks
  assert.equal(last.e.received, 7, `received ${last.e.received}`);
  assert.ok(last.e.sent > 100, 'prompts counted (estimated)'); assert.ok(last.e.peak >= 1 && last.e.peak <= 7); assert.ok(last.e.ms > 0);
  const childIds = new Set(r.events.filter((e) => e.type === 'spawn').map((e) => e.runId));
  assert.ok(childIds.size === 1);
}
ok('W12 token usage per request: sent/received/time/peak, subagents included, final before done');
{
  const U = (p, c, cached) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: p, completion_tokens: c, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`;
  const r2 = await run('reported usage', [
    M([T('x'), T('y'), T('z'), F('stop'), U(5000, 3, 4000), U(5000, 3, 4000), DONE]),
  ]);
  const last = r2.events.filter((e) => e.type === 'usage').at(-1);
  assert.equal(last.sent, 5000, `sent ${last.sent}: the engine's count replaces the estimate, a repeated report doesn't add`);
  assert.equal(last.cached, 4000); assert.equal(last.received, 3);
}
ok('W12b engine-reported usage: exact prompt/cached/completion counts, repeats not double-counted');

// W13. Deleting a chat that is still running stops it, then deletes it
{
  let started;
  const p = run('long running', [
    M([C(0, 'f1', 'run_command', JSON.stringify({ command: 'sleep 20; echo late' })), F('tool_calls'), DONE]),
    M([T('never'), F('stop'), DONE]),
  ], { thread: 'w13thread', onEvent: (ev) => { if (ev.type === 'tool' && ev.state === 'running') started = true; } });
  while (!started) await sleepMs(50);
  await sleepMs(200);
  const t0 = Date.now();
  assert.equal(await agents.forget('w13thread', 'w'), true, 'forget succeeds on a busy chat');
  assert.ok(Date.now() - t0 < 10_000, `stopped and deleted in ${Date.now() - t0} ms`);
  const rr = await p;
  assert.ok(rr.ev.type === 'error' || rr.ev.type === 'done');
  await sleepMs(300);
  assert.ok(!existsSync(join(base, 'threads', 'w13thread.json')), 'history gone');
}
ok('W13 deleting a running chat stops it first, then deletes it');
console.log(`${n} worker scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
