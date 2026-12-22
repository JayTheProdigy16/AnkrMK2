// Question queueing: several agents in one chat asking at once see their questions shown one at a
// time, in order; a typed reply answers the one showing; stopping a run drops its queued question.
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

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s });
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const F = (r) => chunk({}, r);
const DONE = 'data: [DONE]\n\n';

// The fake engine answers by who is asking: the orchestrator dispatches; each subagent asks once, then reports its answer.
let mainPlan = null;
const toMain = []; // every message the orchestrator was sent
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"fake"}]}'); }
    res.statusCode = 404; return res.end('{}');
  }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  const sys = b.messages[0].content;
  const task = b.messages[1]?.content ?? '';
  const answered = b.messages.find((m) => m.role === 'tool')?.content;
  let sse;
  if (sys.startsWith('You are a subagent')) {
    const who = task.match(/job (\w+)/)?.[1] ?? '?';
    sse = answered ? [T(`${who} done (${answered})`), F('stop'), DONE] : [C(0, `ask-${who}`, 'ask_user', JSON.stringify({ question: `${who}: which way?` })), F('tool_calls'), DONE];
  } else {
    toMain.push(...b.messages.map((m) => m.content ?? ''));
    sse = mainPlan(b);
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of sse) res.write(s);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const base = mkdtempSync(join(tmpdir(), 'ankr-questions-'));
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${port}`, kind: 'openai' }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 200);
const agents = new Agents(scheduler, { workspaceRoot: join(base, 'ws'), searxng: 'http://127.0.0.1:9', delegation: 'prefer', memory: { archive: false, dream: false } });
await new Promise((r) => setTimeout(r, 700));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (f()) return; throw new Error(`timed out waiting for ${what}`); };
let n = 0; const ok = (name) => { n++; console.log('ok', name); };

/** Start a chat run; collect every event from it and its subagents. */
function start(runId, message) {
  const events = [];
  let done;
  const finished = new Promise((r) => { done = r; });
  const off = agents.onEvent((id, _s, ev) => {
    if (!id.startsWith(runId)) return;
    events.push({ ...ev, run: id });
    if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); done(ev); }
  });
  agents.start({ runId, threadId: runId, workspace: 'w', message });
  return { events, finished, shown: () => events.filter((e) => e.type === 'question') };
}
const spawnTwo = (b) => (b.messages.some((m) => m.role === 'assistant')
  ? [T('All reported.'), F('stop'), DONE]
  : [C(0, 's1', 'spawn_subagent', JSON.stringify({ title: 'Alpha', task: 'job alpha', review: false, background: true })),
     C(1, 's2', 'spawn_subagent', JSON.stringify({ title: 'Beta', task: 'job beta', review: false, background: true })), F('tool_calls'), DONE]);

// Q1. two subagents ask at once: one question on screen, the other queued; a typed reply answers the one showing
{
  mainPlan = spawnTwo;
  const r = start('rq1', 'do alpha and beta');
  await until(() => r.shown().length === 1, 'the first question');
  await until(() => r.events.some((e) => e.type === 'notice' && /has another question; it will show after the current one is answered/.test(e.text)), 'the queued notice');
  await sleep(300);
  assert.equal(r.shown().length, 1, 'only one question shows while another waits');
  const first = r.shown()[0];
  assert.equal(first.waiting, undefined, 'nothing was queued yet when the first one showed');
  assert.ok(agents.steer('rq1', 'left'), 'typing in the chat answers the question that is showing');
  await until(() => r.shown().length === 2, 'the second question');
  const second = r.shown()[1];
  assert.notEqual(second.id, first.id, 'a different question');
  assert.ok(r.events.some((e) => e.type === 'answered' && e.id === first.id && e.answer === 'left'));
  const firstRun = r.events.find((e) => e.type === 'question' && e.id === first.id).run;
  const secondRun = r.events.find((e) => e.type === 'question' && e.id === second.id).run;
  assert.notEqual(secondRun, firstRun, 'the second question is from the other subagent');
  agents.steer(firstRun, 'not for you'); // typed in the other subagent's pane: steers that subagent, if anything
  assert.ok(!r.events.some((e) => e.type === 'answered' && e.id === second.id), 'the showing question is still open');
  assert.ok(agents.answer(secondRun, second.id, 'right'));
  assert.equal((await r.finished).type, 'done');
  const reports = r.events.filter((e) => e.type === 'done' && e.run !== 'rq1').map((e) => e.text);
  assert.equal(reports.length, 2);
  assert.equal(reports.filter((t) => t.includes('The user answered: left')).length, 1, 'the typed answer went to exactly one subagent');
  assert.equal(reports.filter((t) => t.includes('The user answered: right')).length, 1, 'the second answer went to the other one');
  assert.ok(toMain.some((c) => /\[Task \w+ is now marked done on the task list; no update_task is needed/.test(c)), 'each report says its task is already closed');
}
ok('Q1 two questions at once: shown one at a time, typed reply answers the one showing');

// Q2. a run stopped while its question waits in the queue: the question is dropped, the next one shows
{
  mainPlan = spawnTwo;
  const r = start('rq2', 'do alpha and beta again');
  await until(() => r.shown().length === 1, 'the first question');
  await until(() => r.events.some((e) => e.type === 'notice' && /has another question/.test(e.text)), 'the queued notice');
  const front = r.shown()[0];
  // Stop the run whose question is in front; the queued one takes its place.
  const frontRun = r.events.find((e) => e.type === 'question').run;
  agents.stop(frontRun);
  await until(() => r.shown().length === 2, 'the queued question after the front one was stopped');
  assert.notEqual(r.shown()[1].id, front.id);
  const nextRun = r.events.filter((e) => e.type === 'question')[1].run;
  assert.notEqual(nextRun, frontRun);
  assert.ok(agents.answer(nextRun, r.shown()[1].id, ''), 'a skipped answer (left to the agent) is accepted');
  assert.equal(agents.answer(frontRun, front.id, 'late'), false, 'the stopped run cannot be answered');
  await r.finished;
}
ok('Q2 stopping a run drops its question; the next queued one shows');

// Q3. Agent-selected multi-choice, single choice and free text use the same answer path.
for (const [key, fields, answer] of [
  ['multi', { options: [' Linux ', 'Windows', 'Linux', 'macOS'], multi_select: true }, '- Linux\n- macOS\n\nUse stable builds'],
  ['single', { options: ['Linux', 'Windows'], multi_select: false }, 'Linux'],
  ['text', {}, 'Use a custom target'],
]) {
  mainPlan = b => {
    const result = b.messages.find(m => m.role === 'tool');
    if (result) return [T(result.content), F('stop'), DONE];
    return [C(0, 'ask-' + key, 'ask_user', JSON.stringify({ question: 'Which platforms?', ...fields })), F('tool_calls'), DONE];
  };
  const runId = 'rq3-' + key;
  const r = start(runId, 'ask me about platforms');
  await until(() => r.shown().length === 1, 'platform question');
  const q = r.shown()[0];
  assert.equal(q.multiSelect, fields.multi_select);
  assert.deepEqual(q.options, key === 'multi' ? ['Linux', 'Windows', 'macOS'] : fields.options);
  assert.ok(agents.answer(runId, q.id, answer));
  assert.equal(agents.answer(runId, q.id, 'duplicate'), false);
  assert.equal((await r.finished).text, 'The user answered: ' + answer);
  ok(key + ' question delivers one answer to the model');
}

console.log(`${n} question scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
