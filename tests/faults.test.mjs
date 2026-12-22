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
  const step = script.shift() ?? { sse: [T('(script exhausted)'), F('stop'), DONE] };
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
const mk = (root) => new Agents(scheduler, { workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', search: { engines: [] }, memory: { archive: false, dream: false }, delegation: 'prefer' });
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

// A. 503 (model loading) then success
let r = await run('hi', [{ status: 503, body: '{"error":{"message":"Loading model"}}' }, { sse: [T('Hello!'), F('stop'), DONE] }]);
assert.equal(r.ev.type, 'done'); assert.equal(r.ev.text, 'Hello!');
assert.ok(notices(r).some((x) => /HTTP 503.*Retrying in \d+s \(attempt 2 of 4\)/.test(x)), notices(r).join('|'));
ok('A 503 retried with backoff');

// B. stall after reasoning only (no content) → retried cleanly
r = await run('hi', [{ sse: [R('thinking...'), 'STALL'] }, { sse: [T('Recovered.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Recovered.');
assert.ok(notices(r).some((x) => /no output for 1s; the stream stalled/.test(x)), notices(r).join('|'));
ok('B idle stall detected and retried');

// B2. no first chunk at all within firstChunkTimeoutS
r = await run('hi', [{ sse: ['STALL'] }, { sse: [T('Second try.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Second try.');
assert.ok(notices(r).some((x) => /no response within 2s/.test(x)));
ok('B2 first-chunk timeout');

// C. connection drops mid-reply → continuation from the exact tail, one assistant message
const tC = 'tc';
r = await run('write a sentence', [{ sse: [T('The quick brown fox '), T('jumps over'), 200, 'DROP'] }, { sse: [T('jumps over the lazy dog.'), F('stop'), DONE] }], { thread: tC });
assert.equal(r.ev.text, 'The quick brown fox jumps over the lazy dog.');
assert.match(lastUser(r.reqs[1]), /interrupted \(the connection to the model dropped\)[\s\S]*<already_sent>\nThe quick brown fox jumps over\n<\/already_sent>/);
let saved = JSON.parse(readFileSync(join(base, 'threads', `${tC}.json`), 'utf8'));
await new Promise((r2) => setTimeout(r2, 100));
saved = JSON.parse(readFileSync(join(base, 'threads', `${tC}.json`), 'utf8'));
assert.deepEqual(saved.messages.slice(1).map((m) => m.role), ['user', 'assistant']);
assert.equal(saved.messages[2].content, 'The quick brown fox jumps over the lazy dog.');
assert.equal(saved.running, false);
assert.ok(!saved.messages.some((m) => /already_sent/.test(m.content)), 'recovery note not persisted');
ok('C dropped stream continued, overlap removed, history clean');

// D. tool call cut off by length → not run; then split write + append; then answer
r = await run('write big file', [
  { sse: [C(0, 'c1', 'write_file', '{"path":"big.txt","content":"aaaa'), F('length'), DONE] },
  { sse: [C(0, 'c2', 'write_file', '{"path":"big.txt","content":"part1\\n"}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'c3', 'write_file', '{"path":"big.txt","content":"part2\\n","append":true}'), F('tool_calls'), DONE] },
  { sse: [T('Wrote it in two parts.'), F('stop'), DONE] },
]);
assert.equal(r.ev.text, 'Wrote it in two parts.');
assert.match(lastUser(r.reqs[1]), /\(write_file\) was cut off by the output limit, so it was NOT run[\s\S]*append: true/);
assert.equal(readFileSync(join(base, 'ws', 'w', 'big.txt'), 'utf8'), 'part1\npart2\n');
assert.equal(toolResults(r).length, 2, 'truncated call never ran');
ok('D truncated tool call skipped, split write works');

// E. empty twice → third request has no tools + note
r = await run('hi', [{ sse: [F('stop'), DONE] }, { sse: [F('stop'), DONE] }, { sse: [T('Here you go.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Here you go.');
assert.ok(r.reqs[1].tools?.length, 'plain retry still has tools');
assert.ok(!r.reqs[2].tools, 'finalization has no tools');
assert.match(lastUser(r.reqs[2]), /Your last reply was empty/);
ok('E empty replies: retry, then no-tools finalization');

// E2. empty three times → error
r = await run('hi', [{ sse: [F('stop'), DONE] }, { sse: [F('stop'), DONE] }, { sse: [F('stop'), DONE] }]);
assert.equal(r.ev.type, 'error'); assert.match(r.ev.message, /empty answer/);
ok('E2 persistent empty fails clearly');

// F. nameless calls
r = await run('hi', [{ sse: [C(0, 'x', '', '{}'), F('tool_calls'), DONE] }, { sse: [T('ok'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'ok'); assert.match(lastUser(r.reqs[1]), /had no tool name/);
assert.equal(toolResults(r).length, 0);
ok('F nameless calls never run, model asked again');

// G. error event mid-stream before content → retried
r = await run('hi', [{ sse: [`data: ${JSON.stringify({ error: { code: 500, message: 'CUDA error: out of memory' } })}\n\n`] }, { sse: [T('fine'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'fine'); assert.ok(notices(r).some((x) => /CUDA error/.test(x)));
ok('G in-stream error event is transient and retried');

// G2. 400 in-stream is not retried
r = await run('hi', [{ sse: [`data: ${JSON.stringify({ error: { code: 400, message: 'bad grammar' } })}\n\n`] }]);
assert.equal(r.ev.type, 'error'); assert.match(r.ev.message, /bad grammar/); assert.equal(r.reqs.length, 1);
ok('G2 non-transient error not retried');

// H. thinking spent → the next turn thinks less (off on an engine that can't cap it); twice in a run → the rest of the run
r = await run('hi', [{ sse: [R('hmm'), F('length'), DONE] }, { sse: [R('hmm'), F('length'), DONE] }, { sse: [T('Answer.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Answer.');
assert.match(lastUser(r.reqs[1]), /whole output budget thinking/);
assert.deepEqual(r.reqs[1].chat_template_kwargs, { enable_thinking: false }, 'right after the first cutoff');
assert.deepEqual(r.reqs[2].chat_template_kwargs, { enable_thinking: false });
assert.equal(r.reqs[0].chat_template_kwargs, undefined);
assert.ok(r.reqs.every((b) => !('thinking_budget' in b)), 'thinking_budget only goes to NInfer engines');
ok('H thinking exhaustion: next turn thinking off; no thinking_budget on non-NInfer engines');

// I. tool validation, suggestions, dedup
writeFileSync(join(base, 'ws', 'w', 'notes.txt'), 'alpha\nbeta\n');
r = await run('tools', [
  { sse: [C(0, 'i1', 'bash', '{"command":"ls"}'), C(1, 'i2', 'read_file', '{"file_path":"notes.txt"}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'i3', 'read_file', '{"arguments":{"path":"notes.txt","offset":"1"}}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'i4', 'read_file', '{"path":"notes.txt","offset":1}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'i5', 'run_command', '{"command":"echo gamma >> notes.txt"}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'i6', 'read_file', '{"path":"notes.txt"}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'i7', 'web_search', '{"query":"x y"}'), C(1, 'i8', 'web_search', '{"query":"X  y"}'), C(2, 'i9', 'web_search', '{"query":"x y"}'), F('tool_calls'), DONE] },
  { sse: [T('done'), F('stop'), DONE] },
]);
const res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.i1, /no tool named "bash" here\. Did you mean run_command\?/);
assert.match(res.i2, /missing required "path" \(got unknown "file_path"\)/);
assert.match(res.i3, /1\talpha/);
assert.match(res.i4, /^File unchanged since you read it earlier/);
assert.match(res.i6, /gamma/, 'changed file is re-read');
assert.match(res.i9, /already run 2 times/);
assert.doesNotMatch(res.i8, /already run/);
ok('I validation, suggestions, read dedup, search throttle');

// J. checkpoint before tools + steer journal + restart recovery
const tJ = 'tj';
let checked = false;
r = await run('run slow', [
  { sse: [C(0, 'j1', 'run_command', '{"command":"sleep 2; echo slept"}'), F('tool_calls'), DONE] },
  { sse: [T('All done.'), F('stop'), DONE] },
], {
  thread: tJ,
  onEvent: (ev, id) => {
    if (ev.type === 'tool' && ev.state === 'running' && !checked) {
      checked = true;
      agents.steer(id, 'also do X');
      setTimeout(() => {
        // Snapshot the thread file mid-call, as if the node died now.
        const f = readFileSync(join(base, 'threads', `${tJ}.json`), 'utf8');
        const s = JSON.parse(f);
        assert.equal(s.running, true);
        assert.deepEqual(s.steer, ['also do X']);
        assert.equal(s.messages.at(-1).tool_calls[0].id, 'j1');
        mkdirSync(join(base, 'crash', 'threads'), { recursive: true });
        writeFileSync(join(base, 'crash', 'threads', `${tJ}.json`), f);
      }, 300);
    }
  },
});
assert.equal(r.ev.type, 'done');
assert.ok(existsSync(join(base, 'crash', 'threads', `${tJ}.json`)));
ok('J1 checkpoint before tool runs, steer journaled');
// "Restart": a fresh node reading the snapshot.
const agents2 = mk(join(base, 'crash'));
r = await run('continue please', [{ sse: [T('Checked.'), F('stop'), DONE] }], { thread: tJ, ag: agents2 });
const sent = r.reqs[0].messages;
assert.match(sent.find((m) => m.role === 'tool' && m.tool_call_id === 'j1').content, /^Interrupted: .*outcome is unknown/);
assert.match(sent.at(-1).content, /node restarted while you were working[\s\S]*arrived while you were finishing[\s\S]*also do X[\s\S]*The user's new message:\)\ncontinue please/);
ok('J2 restart: outcome-unknown result, interruption note, journaled message delivered');

// K. step limit: subagent-less, but orchestrator max is 200; check STEP_LIMIT via engine id reuse instead:
// reused tool-call ids get fresh unique ids
r = await run('ids', [
  { sse: [C(0, 'call_0', 'list_files', '{}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'call_0', 'list_files', '{}'), F('tool_calls'), DONE] },
  { sse: [T('ok'), F('stop'), DONE] },
]);
const ids = r.reqs[2].messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
assert.equal(new Set(ids).size, 2, ids.join(','));
ok('K reused engine call ids made unique');

// M. length cut-off of a long reply → continued, joined
r = await run('long', [{ sse: [T('Part one of a long answer, '), F('length'), DONE] }, { sse: [T('a long answer, and part two.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Part one of a long answer, and part two.');
assert.match(lastUser(r.reqs[1]), /cut off by the output limit[\s\S]*<already_sent>\nPart one of a long answer, \n/);
ok('M length cut-off continued and joined');

// N. subagent hits its step limit → last step has no tools + honesty prompt; result marked partial
const subSteps = Array.from({ length: 11 }, (_, i) => ({ sse: [C(0, `s${i}`, 'run_command', JSON.stringify({ command: `echo step ${i}` })), F('tool_calls'), DONE] }));
r = await run('delegate', [
  { sse: [C(0, 'o1', 'spawn_subagent', JSON.stringify({ title: 'Sub', task: 'look around', review: false, background: false })), F('tool_calls'), DONE] },
  ...subSteps,
  { sse: [T('Found some files but did not finish.'), F('stop'), DONE] },
  { sse: [T('Summary for user.'), F('stop'), DONE] },
]);
assert.equal(r.ev.text, 'Summary for user.');
const subLast = r.reqs[12];
assert.ok(!subLast.tools, 'last subagent step has no tools');
assert.match(lastUser(subLast), /Step limit reached[\s\S]*Do not claim the task is complete unless the evidence/);
assert.ok(subLast.messages.some((m) => m.role === 'tool' && /\[1 turn left: wrap up/.test(m.content)));
const spawnRes = toolResults(r).find((e) => e.callId === 'o1').result;
assert.match(spawnRes, /Found some files but did not finish\.\n\n\[Partial: the subagent reached its step limit/);
ok('N subagent step limit → partial marker, no-tools final step');

// O. verbatim tool loop (the 81x run_command): note, refuse, then no-tools report
const same = (id) => ({ sse: [C(0, id, 'run_command', '{"command":"echo same-output"}'), F('tool_calls'), DONE] });
r = await run('loop', [same('l1'), same('l2'), same('l3'), same('l4'), { sse: [T('Reporting instead.'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'Reporting instead.');
const lr = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.doesNotMatch(lr.l1, /Same call/);
assert.match(lr.l2, /Same call, same output/);
assert.match(lr.l3, /^error: Not run: this exact call already ran 2 times/);
assert.match(lr.l4, /^error: Not run/);
assert.equal(r.reqs.length, 5, 'run ended after the no-tools step (the fifth request is the no-tools report)');
assert.ok(!r.reqs[4].tools, 'tools taken away');
assert.match(lastUser(r.reqs[4]), /repeating the same tool call/);
ok('O verbatim loop broken: note → refuse → no-tools report');

// P. polling with changing output is never blocked
const poll = (id) => ({ sse: [C(0, id, 'run_command', '{"command":"date +%s%N"}'), F('tool_calls'), DONE] });
r = await run('poll', [poll('p1'), poll('p2'), poll('p3'), poll('p4'), { sse: [T('polled'), F('stop'), DONE] }]);
assert.equal(r.ev.text, 'polled');
assert.ok(toolResults(r).every((e) => /^exit 0/.test(e.result) && !/Same call|Not run/.test(e.result)));
ok('P polling with changing output untouched');

// L. persistent failure: retries, bench, give up
const t0 = Date.now();
r = await run('hi', [{ status: 502 }, { status: 502 }, { status: 502 }, { status: 502 }]);
assert.equal(r.ev.type, 'error'); assert.match(r.ev.message, /HTTP 502.*gave up after 4 attempts/);
assert.ok(r.events.some((e) => e.type === 'queued' && /paused after repeated errors/.test(e.reason ?? '')), 'bench visible in queue reason');
console.log(`   (gave up after ${Math.round((Date.now() - t0) / 1000)}s)`);
ok('L persistent failure: bounded retries, engine benched, clear error');

console.log(`${n} scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
