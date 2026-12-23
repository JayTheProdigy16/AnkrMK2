// Harness refinements on one NInfer-kind fake engine: subagent briefs (the user's request, the time
// left, length cap), deadlines (parsing, time-derived steps, refusing work that can't finish, stopping
// in time), thinking_budget, the dispatch nudge, review only of finished work (more steps instead),
// resuming an Ankr subagent in its own conversation, and the workspace regression guard.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { waitFor } = await import('../server/wait.ts');
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents, parseDeadline } = await import(S + 'agents.ts');
const { testCommand } = await import(S + 'regression.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s }), R = (s) => chunk({ reasoning_content: s }), F = (r) => chunk({}, r), DONE = 'data: [DONE]\n\n';
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const text = (s) => [T(s), F('stop'), DONE];
const call = (name, args) => [C(0, `c${Math.random().toString(36).slice(2, 9)}`, name, JSON.stringify(args)), F('tool_calls'), DONE];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const ok = (m) => { n++; console.log('ok', m); };

// ── parsing ──
const now = Date.parse('2026-12-15T12:00:00Z');
assert.equal(parseDeadline('- Time budget: 10 minutes of wall-clock time, ending at 2026-12-15T12:10:00.000Z (check with date -u).', now), Date.parse('2026-12-15T12:10:00Z'));
assert.equal(parseDeadline('You have 15 minutes for this.', now), now + 15 * 60_000);
assert.equal(parseDeadline('Time limit: 1 hour.', now), now + 3_600_000);
assert.equal(parseDeadline('Alert me if the backup did not run within 5 minutes of midnight.', now), undefined, 'not a deadline');
assert.equal(parseDeadline('Deadline 2026-12-14T09:00Z (already past)', now), undefined);
assert.equal(parseDeadline('Plan the migration for next week', now), undefined);
ok('Q0 deadlines: only explicit wording, absolute or relative; past or vague ones ignored');

// ── fake NInfer engine: answers by who is asking ──
const reqs = [];
let mainScript = [];
let subFn = () => text('sub answer');
let qcFn = () => text('VERDICT: ACCEPT\nfine');
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"status":"ok","version":"test"}');
    if (req.url === '/v1/load') return res.end(JSON.stringify({ object: 'ninfer.load', model: 'qwen-test', capacity: { max_concurrency: 4, max_context: 65536 }, requests: { running: 0, waiting: 0 } }));
    res.statusCode = 404; return res.end('{}');
  }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  const sys = b.messages[0]?.content ?? '';
  const who = /You are a subagent/.test(sys) ? 'sub' : /QC reviewer/.test(sys) ? 'qc' : 'main';
  reqs.push({ who, b });
  const step = who === 'main' ? mainScript.shift() ?? text('(main script exhausted)') : who === 'sub' ? await subFn(b) : await qcFn(b);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step) res.write(s);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([{ id: 'nf', url: `http://127.0.0.1:${server.address().port}`, kind: 'ninfer', idleTimeoutS: 10, firstChunkTimeoutS: 10 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 100);
const base = mkdtempSync(join(tmpdir(), 'ankr-refine-'));
const agents = new Agents(scheduler, { workspaceRoot: join(base, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0, engines: () => reg.statuses() });
await waitFor(() => reg.get('nf').status.state === 'up', { timeoutMs: 3000 });
assert.equal(reg.get('nf').status.state, 'up');
assert.equal(reg.get('nf').status.model, 'qwen-test');
assert.equal(reg.get('nf').status.ctx, 65536);

let runN = 0;
function run(message, script, { thread, workspace = 'w', deadline } = {}) {
  mainScript = script;
  const runId = `q${++runN}`; const events = []; const from = reqs.length;
  return new Promise((resolve) => {
    const off = agents.onEvent((id, _s, ev) => {
      if (!id.startsWith(runId)) return;
      events.push({ id, ...ev });
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); resolve({ runId, ev, events, reqs: reqs.slice(from) }); }
    });
    agents.start({ runId, threadId: thread ?? `qt${runN}`, workspace, message, ...(deadline ? { deadline } : {}) });
  });
}
const spawnCall = (o) => call('spawn_subagent', { review: false, background: false, title: 'Job', ...o });
const result = (r, i = 0) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running' && e.name === 'spawn_subagent')[i]?.result ?? '';
const toolResults = (r) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running' && !e.id.includes('.'));
const lastUser = (b) => [...b.messages].reverse().find((m) => m.role === 'user')?.content ?? '';

// Q1. the brief: the user's request and the time left ride along; steps from the clock; thinking_budget on planning turns only
const end = new Date(Date.now() + 10 * 60_000).toISOString();
let r = await run(`Fix the parser in parse.py.\n- Time budget: 10 minutes of wall-clock time, ending at ${end}.`, [
  spawnCall({ title: 'Fix', task: 'Make parse.py handle empty input.', background: true }),
  text('Dispatched.'),
  text('Fixed.'),
]);
assert.equal(r.ev.type, 'done');
let sub = r.reqs.find((x) => x.who === 'sub').b;
const brief = sub.messages[1].content;
assert.match(brief, /^Make parse\.py handle empty input\.\n\n## Context: the user's request\n[\s\S]*<user_request>\nFix the parser in parse\.py\./);
assert.match(brief, /## Time\nAbout (9|10) min[^\n]* left before the deadline/);
assert.match(brief, /\(Step budget: at most 3[67] steps\.\)$/, 'steps derived from the time left');
assert.match(sub.messages[0].content, /Deliver early\./);
assert.ok(r.reqs.filter((x) => x.who === 'main').every((x) => x.b.thinking_budget === 4096), 'orchestrator turns are capped');
assert.ok(r.reqs.filter((x) => x.who === 'sub').every((x) => !('thinking_budget' in x.b)), 'subagent turns are not');
assert.match(result(r), /^Started background subagent [\s\S]*Time left before the deadline: (9|10) min/);
assert.match(lastUser(r.reqs.filter((x) => x.who === 'main').at(-1).b), /has finished[\s\S]*Time left before the deadline: (9|10) min/, 'reports carry the time left too');
assert.match(r.reqs[0].b.messages[0].content, /Never leave the main deliverable to a later task that waits on the others/);
ok('Q1 subagents get the user\'s request and the time left; steps from the clock; thinking_budget on orchestrator turns (NInfer)');

// Q2. an overlong brief is cut, the full text saved for the subagent, and the orchestrator told to pass paths
const long = `Rewrite the module.\n${'x'.repeat(7000)}`;
r = await run('rewrite it', [spawnCall({ task: long }), text('ok')]);
sub = r.reqs.find((x) => x.who === 'sub').b;
const m = sub.messages[1].content.match(/\[The task was cut here: it was (\d+) characters\. The complete task is in (\.ankr\/briefs\/[^:]+\.md):/);
assert.ok(m, sub.messages[1].content.slice(-400));
assert.equal(Number(m[1]), long.length);
assert.equal(readFileSync(join(base, 'ws', 'w', m[2]), 'utf8'), long);
assert.ok(sub.messages[1].content.length < 6000 + 1500, 'the brief stays short');
assert.match(result(r), /Note: that task was \d+ characters[\s\S]*pass file paths and findings, not file contents/);
ok('Q2 an overlong task is cut at 6000 characters, saved in full, and the orchestrator told to pass paths');

// Q3. too close to the deadline: no new subagent
r = await run('quick', [spawnCall({ task: 'anything' }), text('out of time')], { deadline: Date.now() + 30_000 });
assert.match(result(r), /^error: only \d+ s left before the deadline: not enough for a subagent to start and finish/);
assert.equal(r.reqs.filter((x) => x.who === 'sub').length, 0);
ok('Q3 no subagent is started when there is not enough time for it to finish');

// Q4. an orchestrator that keeps looking without dispatching is told to dispatch
r = await run('look around', [call('list_files', {}), call('list_files', { path: '.' }), call('list_files', { path: './' }), text('done')]);
const seen = (i) => r.reqs.filter((x) => x.who === 'main')[i].b.messages.filter((x) => x.role === 'tool').at(-1).content;
assert.doesNotMatch(seen(2), /without dispatching/);
assert.match(seen(3), /\[3 steps in a row without dispatching work or answering\. If this needs hands-on work, call spawn_subagent now/);
ok('Q4 dispatch nudge after 3 steps without dispatching or answering');

// Q5. thinking spent on a NInfer engine: the next turn is capped lower, thinking stays on
r = await run('think hard', [[R('hmm'), F('length'), DONE], text('Answer.')]);
assert.equal(r.ev.text, 'Answer.');
assert.equal(r.reqs[0].b.thinking_budget, 4096);
assert.equal(r.reqs[1].b.thinking_budget, 2048);
assert.equal(r.reqs[1].b.chat_template_kwargs, undefined, 'capped, not turned off, where the engine can cap');
ok('Q5 after a thinking cutoff the next turn gets a lower thinking_budget (NInfer)');

// Q6. out of steps with a review to come → more steps instead; finished → reviewed
let qcCalls = 0;
qcFn = () => { qcCalls++; return text('VERDICT: ACCEPT\nfine'); };
subFn = (b) => !b.tools ? text('partial: out of steps') : /You ran out of steps/.test(lastUser(b)) ? text('finished after the extension') : call('list_files', { path: `.${'/'.repeat(b.messages.length)}` });
r = await run('long job', [spawnCall({ task: 'busy job', steps: 3, review: true }), text('ok')]);
let res = result(r);
assert.match(res, /^finished after the extension/);
assert.match(res, /\[QC: accepted by the reviewer\.\]/);
assert.equal(qcCalls, 1);
assert.ok(r.events.some((e) => e.type === 'notice' && /Ran out of steps before finishing: 8 more steps/.test(e.text)));
// still unfinished after the extension → not reviewed, and the report says how to continue it
qcCalls = 0;
subFn = (b) => !b.tools ? text('partial: still going') : call('list_files', { path: `.${'/'.repeat(b.messages.length)}` });
r = await run('endless job', [spawnCall({ task: 'endless job', steps: 3, review: true }), text('ok')], { thread: 'resume-me' });
res = result(r);
assert.equal(qcCalls, 0, 'unfinished work is not reviewed');
assert.equal(r.reqs.filter((x) => x.who === 'sub').length, 3 + 8);
assert.match(res, /\[QC: not reviewed: the subagent ran out of steps before finishing\.\]/);
const subId = r.events.find((e) => e.type === 'spawn').runId;
assert.match(res, new RegExp(`spawn_subagent with resume "${subId.replace('.', '\\.')}"`));
ok('Q6 a subagent out of steps gets more steps instead of a review; still unfinished → not reviewed, resume suggested');

// Q7. resume an Ankr subagent: its own conversation continues (same history, then the follow-up)
subFn = (b) => (/Now finish it/.test(lastUser(b)) ? text('resumed and finished') : text('?'));
await sleep(200); // the chat is free just after its run's 'done'
r = await run('continue it', [spawnCall({ task: 'Now finish it.', resume: subId }), text('ok')], { thread: 'resume-me' });
sub = r.reqs.find((x) => x.who === 'sub').b;
assert.match(sub.messages[1].content, /^endless job/, 'starts from its earlier conversation');
assert.ok(sub.messages.length > 10, `kept its history (${sub.messages.length} messages)`);
assert.match(lastUser(sub), /^Now finish it\.[\s\S]*\(Step budget: at most \d+ more steps\.\)$/);
assert.match(result(r), /^resumed and finished/);
assert.ok(r.events.some((e) => e.type === 'notice' && /Continues .* \(same conversation/.test(e.text)));
r = await run('other chat', [spawnCall({ task: 'x', resume: subId }), text('ok')], { thread: 'someone-else' });
assert.match(result(r), /^error: no external worker session .* and no Ankr subagent by that id/);
ok('Q7 spawn_subagent resume continues a finished Ankr subagent in its own conversation (same chat only)');

// Q8. subagent working to a deadline stops in time to report, unreviewed
// (No subagent starts with less than 90 s left, so the clock here is longer than the margin plus that.)
subFn = async (b) => { await sleep(1700); return !b.tools ? text('stopped in time') : call('run_command', { command: `echo step ${b.messages.length}` }); };
r = await run('race the clock', [spawnCall({ task: 'keep going', steps: 40, review: true }), text('ok')], { deadline: Date.now() + 95_000 });
const subs = r.reqs.filter((x) => x.who === 'sub');
assert.ok(subs.length < 40, `it stopped on time, not at its step budget (${subs.length} steps)`);
assert.ok(!subs.at(-1).b.tools, 'last step without tools');
assert.match(lastUser(subs.at(-1).b), /Time is up: the deadline is almost here/);
res = result(r);
assert.match(res, /\[Partial: the subagent stopped at the deadline/);
assert.match(res, /\[QC: not reviewed: the subagent reached the deadline before finishing\.\]/);
subFn = () => text('sub answer');
ok('Q8 a subagent near the deadline gets a final no-tools step and reports in time (no review)');

// Q9. regression guard: tests passed before and fail after → restored; passing changes are kept and summarized
const g = join(base, 'ws', 'g');
mkdirSync(g, { recursive: true });
writeFileSync(join(g, 'test.sh'), 'grep -q good data.txt\n');
writeFileSync(join(g, 'data.txt'), 'good\n');
assert.equal(testCommand(g), 'bash test.sh');
subFn = (b) => (b.messages.some((x) => x.role === 'tool') ? text('rewrote data.txt') : call('write_file', { path: 'data.txt', content: 'bad\n' }));
r = await run('break it', [[
  C(0, 'tl', 'set_tasks', JSON.stringify({ tasks: [{ id: '1', title: 'Rewrite data.txt' }] })),
  C(1, 'sp', 'spawn_subagent', JSON.stringify({ title: 'Job', task: 'rewrite data.txt', task_id: '1', review: false, background: false })),
  F('tool_calls'), DONE,
], text('ok')], { workspace: 'g' });
res = result(r);
assert.match(res, /\[Regression guard: the workspace tests \(bash test\.sh\) passed before this subagent and fail after its changes, so data\.txt was restored to the last passing checkpoint \([0-9a-f]+\)\. Its version is kept as checkpoint [0-9a-f]+/);
assert.equal(readFileSync(join(g, 'data.txt'), 'utf8'), 'good\n', 'restored');
assert.match(res, /\[Workspace changes since this subagent started:\ndata\.txt \| 2 \+-/);
assert.match(res, /resume "q\d+\.1"/, 'rolled-back work can be continued');
assert.match(res, /\[Task 1 is now marked blocked on the task list \(subagent: Job · its changes broke the workspace tests and were rolled back\)\.\]/);
subFn = (b) => (b.messages.some((x) => x.role === 'tool') ? text('improved data.txt') : call('write_file', { path: 'data.txt', content: 'good and better\n' }));
r = await run('improve it', [spawnCall({ task: 'improve data.txt' }), text('ok')], { workspace: 'g' });
res = result(r);
assert.match(res, /\[Workspace changes since this subagent started:\ndata\.txt \| 2 \+-/);
assert.match(res, /\[Workspace tests \(bash test\.sh\): pass\.\]/);
assert.equal(readFileSync(join(g, 'data.txt'), 'utf8'), 'good and better\n');
// no test command and no checkpoints yet: the guard leaves the folder alone
assert.equal(testCommand(join(base, 'ws', 'w')), null);
assert.ok(!readdirSync(join(base, 'ws', 'w')).includes('.git'), 'no repository made where there is nothing to guard');
ok('Q9 regression guard: a change that breaks passing tests is rolled back; passing changes kept, with a change summary');

console.log(`${n} refinement scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
