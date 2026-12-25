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
const mk = (root, delegation = 'prefer') => new Agents(scheduler, { workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', delegation });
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
const memDir = join(base, 'memory');
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const hist = () => (existsSync(join(memDir, 'history.jsonl')) ? readFileSync(join(memDir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
await sleepMs(300);
await agents.memory.setState({ backfilled: true }); // keep the background import out of scripted tests

// Q. "remember" → memory_edit; visible notice; next run's system prompt carries it
let r = await run('Remember that I prefer British spelling.', [
  { sse: [C(0, 'q1', 'memory_edit', JSON.stringify({ path: 'USER.md', action: 'append', new_text: '- Prefers British spelling.', reason: 'spelling preference' })), F('tool_calls'), DONE] },
  { sse: [T('Saved to USER.md.'), F('stop'), DONE] },
], { thread: 'mq' });
assert.equal(r.ev.text, 'Saved to USER.md.');
assert.ok(r.events.some((e) => e.type === 'notice' && /Memory updated USER\.md .*saved as version/.test(e.text)));
assert.ok(r.reqs[0].tools.some((t) => t.function.name === 'memory_edit'), 'orchestrator can edit memory');
r = await run('hi again', [{ sse: [T('Hello.'), F('stop'), DONE] }], { thread: 'mq2' });
assert.match(r.reqs[0].messages[0].content, /<USER\.md>[\s\S]*Prefers British spelling\.[\s\S]*<\/USER\.md>/);
ok('Q remember → saved, versioned, loaded into later chats');

// R. archive: short runs raw; long runs summarized at background priority; secrets redacted
await sleepMs(300);
await agents.memory.setState({ backfilled: true }); // keep the background import out of scripted tests
let h = hist();
assert.ok(h.some((e) => e.thread === 'mq' && /\[User\]: Remember that I prefer British spelling/.test(e.summary)), JSON.stringify(h));
const long = 'x'.repeat(2000);
r = await run(`Here is my config, ssh pass Hunter2!! and notes ${long}`, [
  { sse: [T('Got it.'), F('stop'), DONE] },
  { sse: [T('- [durable] User shared a config.\n- [ephemeral] Review pending.'), F('stop'), DONE] },
], { thread: 'mr' });
await sleepMs(500);
const archReq = requests.at(-1);
assert.match(archReq.messages[0].content, /memory checkpoints/);
assert.match(archReq.messages[1].content, /Never infer a standing approval requirement/);
assert.equal(archReq.chat_template_kwargs?.enable_thinking, false);
assert.doesNotMatch(archReq.messages[1].content, /Hunter2/, 'secret redacted before the summarizer sees it');
h = hist();
assert.equal(h.at(-1).thread, 'mr'); assert.match(h.at(-1).summary, /\[durable\] User shared a config/);
ok('R runs archived (raw when short, summarized when long), secrets redacted');

// S. Dream: edits batched into one version, cursor advances, log + restore work
const before = hist().length;
script = [
  { sse: [C(0, 'd1', 'memory_edit', JSON.stringify({ path: 'MEMORY.md', action: 'append', new_text: '- User shares configs for review.', reason: 'fact' })), C(1, 'd2', 'memory_edit', JSON.stringify({ path: 'wiki/configs.md', action: 'write', new_text: '# Configs\nNotes.', reason: 'page' })), F('tool_calls'), DONE] },
  { sse: [T('Added a MEMORY.md fact and a wiki page.'), F('stop'), DONE] },
];
const dreamStart = requests.length;
const report = await agents.memoryCommand('dream');
const dreamReq = requests[dreamStart];
assert.match(dreamReq.messages[0].content, /You are Dream/);
assert.match(dreamReq.messages[0].content, /standing approval rule only when the user explicitly applies it to future work/);
assert.deepEqual(dreamReq.tools.map((t) => t.function.name).sort(), ['memory_edit', 'memory_read', 'memory_search']);
assert.match(dreamReq.messages[1].content, /New conversation summaries[\s\S]*\[durable\] User shared a config/);
assert.match(report, /Dream reviewed \d+ summar.* saved its changes as version ([0-9a-f]+)/);
const sha = report.match(/version ([0-9a-f]+)/)[1];
assert.match(readFileSync(join(memDir, 'MEMORY.md'), 'utf8'), /User shares configs for review/);
const st = JSON.parse(readFileSync(join(memDir, '.dream.json'), 'utf8'));
assert.equal(st.cursor, before);
assert.match(await agents.memoryCommand('dream'), /Nothing new to consolidate/);
const lg = await agents.memoryCommand('dream-log');
assert.match(lg, /dream: Added a MEMORY\.md fact/); assert.match(lg, /wiki\/configs\.md/);
assert.match(await agents.memoryCommand('dream-restore'), new RegExp(sha));
assert.match(await agents.memoryCommand('dream-restore', sha), /restored/);
assert.doesNotMatch(readFileSync(join(memDir, 'MEMORY.md'), 'utf8'), /User shares configs/);
ok('S Dream: one version, cursor, /dream-log, /dream-restore');

// T. subagents: read-only memory; /memory and /dream-prompt
r = await run('delegate', [
  { sse: [C(0, 't1', 'spawn_subagent', JSON.stringify({ title: 'Sub', task: 'check', review: false, background: false })), F('tool_calls'), DONE] },
  { sse: [T('sub done'), F('stop'), DONE] },
  { sse: [T('main done'), F('stop'), DONE] },
]);
const subReq = r.reqs[1];
const subTools = subReq.tools.map((t) => t.function.name);
assert.ok(subTools.includes('memory_read') && subTools.includes('memory_search') && !subTools.includes('memory_edit'));
assert.match(subReq.messages[0].content, /You can only read memory/);
assert.match(await agents.memoryCommand('memory'), /Summaries waiting for Dream: \d+/);
assert.match(await agents.memoryCommand('dream-prompt'), /built-in instructions/);
assert.match(await agents.memoryCommand('dream-prompt', 'init'), /Created .*prompts\/dream\.md/);
assert.match(await agents.memoryCommand('dream-prompt'), /follows your guide/);
ok('T subagents read-only; /memory, /dream-prompt (+init)');

// U. /compact on a long thread
const many = [];
for (let i = 0; i < 6; i++) many.push({ sse: [C(0, `u${i}`, 'run_command', JSON.stringify({ command: `echo ${'line '.repeat(400)}${i}` })), F('tool_calls'), DONE] });
r = await run('make a long chat', [...many, { sse: [T('long chat done'), F('stop'), DONE] }], { thread: 'mu' });
await sleepMs(300);
await agents.memory.setState({ backfilled: true }); // keep the background import out of scripted tests
script = [{ sse: [T('Summary of the earlier part.'), F('stop'), DONE] }, { sse: [T('turn summary'), F('stop'), DONE] }];
const cres = await agents.memoryCommand('compact', '', 'mu');
assert.match(cres, /Compacted this chat: \d+ older messages summarized/);
const saved = JSON.parse(readFileSync(join(base, 'threads', 'mu.json'), 'utf8'));
assert.ok(saved.messages.some((m) => /Earlier session summary/.test(m.content)));
ok('U /compact summarizes and saves the thread');

// V. delegation prompt, steps budget, runtime facts, workspace AGENTS.md
writeFileSync(join(base, 'ws', 'w', 'AGENTS.md'), 'Always use tabs in Makefiles.');
r = await run('ssh job', [
  { sse: [C(0, 'v1', 'spawn_subagent', JSON.stringify({ title: 'Remote job', task: 'ensure X', review: false, steps: 25, background: false })), F('tool_calls'), DONE] },
  { sse: [T('remote done'), F('stop'), DONE] },
  { sse: [T('ok'), F('stop'), DONE] },
]);
const orchSys = r.reqs[0].messages[0].content;
assert.match(orchSys, /## Subagents: delegate the doing[\s\S]*operating a remote machine/);
assert.match(orchSys, /## This machine\n- .+\(x64\)\. Commands can use:/);
assert.match(orchSys, /## Workspace instructions \(AGENTS\.md\)[\s\S]*Always use tabs in Makefiles\./);
assert.match(orchSys, /<SOUL\.md>\n- |<SOUL\.md>\n\(nothing saved yet\)|<SOUL\.md>\n#/);
assert.match(r.reqs[1].messages[1].content, /\(Step budget: at most 25 steps\.\)$/);
assert.doesNotMatch(r.reqs[1].messages[0].content, /\(Step budget: at most \d+ steps\.\)/, 'no per-spawn step budget in the shared subagent system prompt');
assert.match(r.reqs[1].messages[0].content, /Always use tabs in Makefiles\./, 'subagents get workspace instructions too');
assert.ok(r.reqs[0].tools.find((t) => t.function.name === 'spawn_subagent').function.parameters.properties.steps);
ok('V delegation policy, steps budget, runtime facts, AGENTS.md');

// W. delegation backstop: 5th hands-on call by the orchestrator gets the nudge; spawning resets
const hands = (i) => ({ sse: [C(0, `w${i}`, 'run_command', JSON.stringify({ command: `echo w${i}` })), F('tool_calls'), DONE] });
r = await run('long job', [hands(1), hands(2), hands(3), hands(4), hands(5), hands(6), { sse: [T('did it myself'), F('stop'), DONE] }]);
const wr = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.doesNotMatch(r.reqs[4].messages.filter((m) => m.role === 'tool').map((m) => m.content).join(), /hands-on tool calls/);
const fifth = r.reqs[5].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'w5').content;
assert.match(fifth, /You have made 5 hands-on tool calls yourself[\s\S]*spawn_subagent/);
assert.doesNotMatch(r.reqs[6].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'w6').content, /hands-on tool calls/);
ok('W delegation backstop at 5 hands-on calls');

// X. strict delegation: the orchestrator can't execute; the call is redirected; a subagent does it
await new Promise((res) => setTimeout(res, 1500)); // let the previous run's background summary finish first (it would take a scripted reply)
const strict = new Agents(scheduler, { workspaceRoot: join(base, 'strict', 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'strict' });
r = await run('ssh into box and fix it', [
  { sse: [C(0, 'x1', 'run_command', '{"command":"uptime"}'), F('tool_calls'), DONE] },
  { sse: [C(0, 'x2', 'spawn_subagent', JSON.stringify({ title: 'Fix box', task: 'ensure uptime is reported', review: false, steps: 20, background: false })), F('tool_calls'), DONE] },
  { sse: [C(0, 'x3', 'run_command', '{"command":"echo up 5 days"}'), F('tool_calls'), DONE] },
  { sse: [T('Box reports: up 5 days.'), F('stop'), DONE] },
  { sse: [T('The box has been up 5 days.'), F('stop'), DONE] },
], { ag: strict });
r.reqs = r.reqs.filter((b) => !/memory checkpoints/.test(b.messages[0].content)); // the previous scenario's background summary can land here
const orchTools = r.reqs[0].tools.map((t) => t.function.name);
assert.ok(!orchTools.includes('run_command') && !orchTools.includes('write_file') && orchTools.includes('spawn_subagent') && orchTools.includes('read_file'));
assert.match(r.reqs[0].messages[0].content, /You do not run commands, write files or use SSH yourself/);
const xr = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(xr.x1, /^error: run_command runs only in subagents\. Delegate this with spawn_subagent/);
assert.ok(r.reqs[2].tools.some((t) => t.function.name === 'run_command'), 'subagent can execute');
assert.match(xr.x3, /^exit 0\nup 5 days/);
assert.match(xr.x2, /Box reports: up 5 days\./);
assert.equal(r.ev.text, 'The box has been up 5 days.');
ok('X strict delegation: orchestrator redirected, subagent executes, report returns');

// Y. implicit memory: prompt says save unprompted; one-time backfill of older chats; Dream on idle
assert.match(r.reqs[0].messages[0].content, /Save without being asked/);
const broot = join(base, 'bf');
mkdirSync(join(broot, 'threads'), { recursive: true });
writeFileSync(join(broot, 'threads', 'old1.json'), JSON.stringify({ messages: [
  { role: 'system', content: 's' },
  { role: 'user', content: 'ssh into 192.0.2.28 user admin pass Sup3rSecret!! and rename it server1' },
  { role: 'assistant', content: 'Renamed the host to server1 (NixOS server, Intel iGPU + NVIDIA GPU).' },
] }));
const bf = new Agents(scheduler, { workspaceRoot: join(broot, 'ws'), searxng: 'http://127.0.0.1:9', memory: { dream: false } });
await sleepMs(200);
await bf.backfill();
const bh = readFileSync(join(broot, 'memory', 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.equal(bh.length, 1);
assert.match(bh[0].summary, /server1/); assert.doesNotMatch(bh[0].summary, /Sup3rSecret/); assert.doesNotMatch(bh[0].title, /Sup3rSecret/);
assert.equal(await bf.memory.backfilled(), true);
await bf.backfill();
assert.equal(readFileSync(join(broot, 'memory', 'history.jsonl'), 'utf8').trim().split('\n').length, 1, 'backfill runs once');
ok('Y1 one-time import of older chats, secrets redacted');

const dq = new Agents(scheduler, { workspaceRoot: join(broot, 'ws'), searxng: 'http://127.0.0.1:9', memory: {} });
await sleepMs(200);
await dq.memory.setState({ lastDream: Date.now() - 25 * 60_000 }); // dreamed 25 min ago: not overdue
dq.lastActivity = Date.now() - 60_000;
await dq.dreamIfDue();
assert.equal(dq.dreaming, null, 'not idle long enough yet: no Dream');
dq.lastActivity = Date.now() - 11 * 60_000;
script = [{ sse: [T('Nothing needed changing.'), F('stop'), DONE] }];
await dq.dreamIfDue();
assert.ok(dq.dreaming, 'idle → Dream started');
assert.match(await dq.dreaming, /Dream reviewed 1 summary and changed nothing/);
ok('Y2 Dream starts after 10 idle minutes, not before');

// Z. prefix cache: a long chat keeps its system prompt byte-identical when memory changes, and is told what changed instead
{
  const userMd = join(memDir, 'USER.md');
  const before = readFileSync(userMd, 'utf8');
  let a = await run(`Here is a long paste:\n${'lorem ipsum '.repeat(2500)}`, [{ sse: [T('Got it.'), F('stop'), DONE] }], { thread: 'pz' });
  await sleepMs(50); // the run releases its chat just after "done"
  const sys1 = a.reqs[0].messages[0].content;
  writeFileSync(userMd, `${before.trim()}\n- Drinks tea, not coffee.\n`);
  a = await run('and now?', [{ sse: [T('Noted.'), F('stop'), DONE] }], { thread: 'pz' });
  await sleepMs(50); // the run releases its chat just after "done"
  assert.equal(a.reqs[0].messages[0].content, sys1, 'system prompt unchanged in a long chat');
  const note = lastUser(a.reqs[0]);
  assert.match(note, /standing instructions changed[\s\S]*<USER\.md>[\s\S]*Drinks tea, not coffee\.[\s\S]*<\/USER\.md>/);
  assert.doesNotMatch(note, /## Environment|<SOUL\.md>/, 'only the changed sections are restated');
  assert.match(note, /\(Sent \d{4}-\d\d-\d\d \d\d:\d\d\.\)$/, 'the clock stays last');
  a = await run('again', [{ sse: [T('Yes.'), F('stop'), DONE] }], { thread: 'pz' });
  await sleepMs(50); // the run releases its chat just after "done"
  assert.equal(a.reqs[0].messages[0].content, sys1);
  assert.doesNotMatch(lastUser(a.reqs[0]), /standing instructions changed/, 'told once, not every run');
  // a short chat just gets the fresh prompt
  await run('short one', [{ sse: [T('Hi.'), F('stop'), DONE] }], { thread: 'pz-short' });
  await sleepMs(50); // the run releases its chat just after "done"
  writeFileSync(userMd, `${before.trim()}\n- Cycles to work.\n`);
  a = await run('short two', [{ sse: [T('Hi.'), F('stop'), DONE] }], { thread: 'pz-short' });
  await sleepMs(50); // the run releases its chat just after "done"
  assert.match(a.reqs[0].messages[0].content, /Cycles to work\./);
  assert.doesNotMatch(lastUser(a.reqs[0]), /standing instructions changed/);
  writeFileSync(userMd, before);
}
ok('Z long chats keep a byte-stable system prompt; changes arrive as a note');

// Z2. node.json "thinking": off per agent kind turns thinking off in the request; read live
{
  let think = { orchestrator: 'off' };
  const tq = new Agents(scheduler, { workspaceRoot: join(base, 'tq', 'ws'), searxng: 'http://127.0.0.1:9', delegation: 'prefer', memory: { archive: false, dream: false }, thinking: () => think });
  await sleepMs(100);
  let a = await run('quick one', [{ sse: [T('ok'), F('stop'), DONE] }], { ag: tq, thread: 'tq1' });
  assert.deepEqual(a.reqs[0].chat_template_kwargs, { enable_thinking: false });
  think = { subagent: 'off' };
  await sleepMs(50);
  a = await run('quick two', [{ sse: [T('ok'), F('stop'), DONE] }], { ag: tq, thread: 'tq2' });
  assert.equal(a.reqs[0].chat_template_kwargs, undefined, 'orchestrator thinks again once the setting changes');
  // requests.jsonl beside workspaces/: one line per model request
  await sleepMs(100);
  const log = readFileSync(join(base, 'tq', 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 2);
  assert.equal(log[0].kind, 'orchestrator');
  assert.equal(log[0].engine, 'fake');
  for (const k of ['t', 'queueMs', 'compactMs', 'ttftMs', 'ms', 'completion', 'reasoningChars', 'textChars', 'calls', 'finish']) assert.ok(k in log[0], `request log has ${k}`);
  assert.equal(log[0].finish, 'stop');
}
ok('Z2 thinking setting per agent kind, applied live; request log written');

console.log(`${n} memory scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
