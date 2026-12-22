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
const notices = (r) => r.events.filter((e) => e.type === 'notice').map((e) => e.text);
const toolResults = (r) => r.events.filter((e) => e.type === 'tool' && e.state !== 'running');
let n = 0; const ok = (name) => { n++; console.log('ok', name); };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const M = (sse) => ({ who: 'main', sse });
const Sb = (sse) => ({ who: 'sub', sse });

const { readOnlyCommand } = await import(S + 'tools.ts');
await sleepMs(500);

// B1. read-only classifier
const RO = ['ls -la /etc && df -h | grep /', 'systemctl status nginx', 'git -C repo log --oneline -5', 'cat a 2>/dev/null', 'curl -s http://x/y', 'sudo journalctl -u ankr -n 50 --no-pager', 'cd /tmp && ls', 'ps aux | grep node | head', 'free -m; uptime; df -h', 'sleep 1; echo a', 'find . -name "*.ts" -type f', "awk '{print $1}' f", 'docker ps', 'ip addr show', 'nvidia-smi', 'cat f >/dev/null 2>&1'];
const RW = ['rm -rf x', 'echo hi > f', 'echo hi >> f', "sed -i 's/a/b/' f", 'find . -delete', 'find . -exec rm {} ;', 'systemctl restart x', 'git commit -m x', 'curl -o f http://x', 'curl -X POST http://x', 'cat $(which x)', 'ls | xargs rm', 'ip addr add 1.2.3.4/24 dev eth0', 'hostname newname', 'awk \'{print > "f"}\' g', 'touch f', 'mkdir d', 'apt install x', 'ls `pwd`', 'tee f', 'nix-shell -p x', 'for h in a b; do ls; done', 'dmesg -C', 'date -s 10:00'];
for (const c of RO) assert.equal(readOnlyCommand(c), true, `read-only: ${c}`);
for (const c of RW) assert.equal(readOnlyCommand(c), false, `writes: ${c}`);
ok(`B1 read-only classifier: ${RO.length} reads, ${RW.length} writes`);

// B2. read-only commands in one turn run in parallel; a writing one runs alone, in order
const at = {};
let r = await run('parallel', [
  M([C(0, 'p1', 'run_command', JSON.stringify({ command: 'sleep 1.2; echo one' })), C(1, 'p2', 'run_command', JSON.stringify({ command: 'sleep 1.2; echo two' })), C(2, 'p3', 'read_file', '{"path":"nope.txt"}'), F('tool_calls'), DONE]),
  M([C(0, 'q1', 'run_command', JSON.stringify({ command: 'sleep 0.8; echo a' })), C(1, 'q2', 'run_command', JSON.stringify({ command: 'touch marker.txt' })), C(2, 'q3', 'run_command', JSON.stringify({ command: 'sleep 0.8; ls marker.txt' })), F('tool_calls'), DONE]),
  M([T('done'), F('stop'), DONE]),
], { onEvent: (ev) => { if (ev.type === 'tool') (at[ev.callId] ??= {})[ev.state] = Date.now(); } });
assert.equal(r.ev.type, 'done');
assert.ok(Math.abs(at.p1.running - at.p2.running) < 300, 'p1 and p2 started together');
assert.ok(at.p2.running < at.p1.done, 'p2 started before p1 finished');
assert.ok(at.q2.running >= at.q1.done, 'the write waited for the read before it');
assert.ok(at.q3.running >= at.q2.done, 'the read after the write waited for it');
const res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
assert.match(res.q3, /marker\.txt/, 'saw the file the earlier write made');
ok('B2 parallel read-only commands; writes run alone and in order');

// B3. footprints for SSH: different hosts together; same host with a write in order (unit, via the exported grouping helpers)
{
  const { footprint, conflicts } = await import(S + 'agents.ts');
  const ssh = (host, command, stdin) => footprint({ name: 'ssh_command', args: JSON.stringify({ host, command, ...(stdin ? { stdin } : {}) }) });
  const cmd = (command) => footprint({ name: 'run_command', args: JSON.stringify({ command }) });
  assert.equal(conflicts(ssh('server1', 'systemctl restart nginx'), ssh('gpubox', 'apt upgrade -y')), false, 'writes on different hosts run together');
  assert.equal(conflicts(ssh('server1', 'df -h'), ssh('server1', 'uptime')), false, 'reads on one host run together');
  assert.equal(conflicts(ssh('server1', 'df -h'), ssh('server1', 'rm x')), true, 'a write on the same host waits');
  assert.equal(conflicts(ssh('server1', 'cat > f', 'data'), ssh('server1', 'cat f')), true, 'stdin upload counts as a write');
  assert.equal(conflicts(cmd('ls'), ssh('server1', 'rm x')), false, 'local read alongside a remote write');
  assert.equal(conflicts(cmd('scp f server1:'), ssh('server1', 'cat f')), true, 'a local write runs alone (it may touch remotes)');
  assert.equal(conflicts(footprint({ name: 'write_file', args: '{}' }), cmd('ls')), true, 'other tools run alone');
  assert.equal(conflicts(footprint({ name: 'read_file', args: '{}' }), cmd('df -h')), false);
}
ok('B3 SSH: different hosts in parallel, same host ordered around writes, local writes alone');

// B4. a streak of single-call steps gets the batching tip, at most twice per run
r = await run('one at a time', [
  M([C(0, 's1', 'read_file', '{"path":"a.txt"}'), F('tool_calls'), DONE]),
  M([C(0, 's2', 'read_file', '{"path":"b.txt"}'), F('tool_calls'), DONE]),
  M([C(0, 's3', 'read_file', '{"path":"c.txt"}'), F('tool_calls'), DONE]),
  M([C(0, 's4', 'read_file', '{"path":"d.txt"}'), C(1, 's5', 'read_file', '{"path":"e.txt"}'), F('tool_calls'), DONE]),
  M([T('done'), F('stop'), DONE]),
]);
const tips = r.reqs.at(-1).messages.filter((m) => m.role === 'tool' && /\[Efficiency:/.test(m.content));
assert.equal(tips.length, 0, 'no mid-run batching tip');
assert.match(r.reqs[0].messages[0].content, /Ask for what you already know you need in one turn/);
assert.doesNotMatch(r.reqs[0].messages[0].content, /re-reads the whole conversation|Budget: a lookup|do not narrate plans/);
ok('B4 single-call steps get no mid-run tip; the prompt says what runs in parallel');

console.log(`${n} batching scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
