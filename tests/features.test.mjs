import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Hermetic: this suite's node config (with two SSH hosts for ssh_fanout), never the real one.
const FANCONF = join(tmpdir(), `ankr-features-${process.pid}.json`);
writeFileSync(FANCONF, JSON.stringify({ ssh: { hosts: { alpha: { host: '127.0.0.1', port: 1 }, beta: { host: '127.0.0.1', port: 1 } } } }));
process.env.ANKR_CONFIG = FANCONF;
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
const mk = (root, workers = { claude: { enabled: false }, codex: { enabled: false } }) => new Agents(scheduler, { schedules: false, heartbeatMin: 0, workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', workers, slots: () => ({ total: 4, busy: 1 }) });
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

const { notify } = await import(S + 'notify.ts');
const { Schedules } = await import(S + 'schedule.ts');
const { Memory } = await import(S + 'memory.ts');
const { execTool, htmlToText } = await import(S + 'tools.ts');
const { HostMonitor } = await import(S + 'host.ts');
import { symlinkSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
const { waitFor } = await import('../server/wait.ts');
await sleepMs(300);
const hook = []; // requests received by the fake ntfy/webhook server
const hookSrv = http.createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; hook.push({ url: req.url, headers: req.headers, body: b }); res.end('ok'); });
await new Promise((r) => hookSrv.listen(0, '127.0.0.1', r));
const HOOK = `http://127.0.0.1:${hookSrv.address().port}`;

// F1. notifications: ntfy and webhook reach their URLs; failures are reported, never thrown
let failed = await notify({ ntfy: `${HOOK}/topic`, webhook: `${HOOK}/hook`, desktop: false }, { title: 'Ankr: Disk check needs you', body: '/var at 93%', urgent: true, data: { job: 'j1' } }, true);
assert.deepEqual(failed, []);
const nt = hook.find((h) => h.url === '/topic'), wh = hook.find((h) => h.url === '/hook');
assert.equal(nt.body, '/var at 93%'); assert.equal(nt.headers.title, 'Ankr: Disk check needs you'); assert.equal(nt.headers.priority, 'high');
assert.deepEqual(JSON.parse(wh.body).job, 'j1'); assert.equal(JSON.parse(wh.body).urgent, true);
failed = await notify({ webhook: 'http://127.0.0.1:9/nope', desktop: false }, { title: 't', body: 'b' }, true);
assert.equal(failed.length, 1);
assert.deepEqual(await notify(undefined, { title: 't', body: 'b' }, true), [], 'nothing configured, a window open: nothing to do');
ok('F1 notifications: ntfy (title, priority) and webhook (JSON) delivered; failures reported, not thrown');

// F2. trigger API end to end on a real node process: token made on first start, 401 without it, run + queue + webhook
{
  const home = join(base, 'trig');
  mkdirSync(home, { recursive: true });
  const conf = join(home, 'node.json');
  writeFileSync(conf, JSON.stringify({ name: 'trig', port: 0, engines: [{ id: 'fake', url: `http://127.0.0.1:${port}`, kind: 'openai' }], scanPorts: [], workspaceRoot: join(home, 'workspaces'), memory: { archive: false, dream: false }, heartbeatMin: 0, notify: { webhook: `${HOOK}/trig`, desktop: false } }));
  const nodePort = 7400 + Math.floor(Math.random() * 50);
  const child = spawn(process.execPath, [new URL('../server/index.ts', import.meta.url).pathname], { env: { ...process.env, ANKR_CONFIG: conf, ANKR_HOME: home, ANKR_PORT: String(nodePort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  await waitFor(() => /on http/.test(log), { timeoutMs: 5000 });
  const token = JSON.parse(readFileSync(conf, 'utf8')).triggers?.token;
  assert.ok(token && token.length > 16, 'trigger token generated and saved');
  const post = (b, tok = token) => fetch(`http://127.0.0.1:${nodePort}/api/trigger`, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(b) });
  assert.equal((await post({ prompt: 'x' }, 'wrong')).status, 401);
  assert.equal((await post({ prompt: 'x' }, '')).status, 401);
  for (let i = 0; i < 30; i++) { if ((await fetch(`http://127.0.0.1:${nodePort}/api/snapshot`).then((r) => r.json())).engines?.[0]?.state === 'up') break; await sleepMs(200); }
  script = [M([1500, T('First trigger handled.'), F('stop'), DONE]), M([T('Second trigger handled.'), F('stop'), DONE])];
  let r = await post({ prompt: 'nginx on server1 restarted, find out why', name: 'Alerts' });
  assert.equal(r.status, 202); const j1 = await r.json();
  assert.equal(j1.queued, 0); assert.equal(j1.chat, 'Alerts');
  r = await post({ prompt: 'and now this', name: 'Alerts' });
  assert.equal((await r.json()).queued, 1, 'a trigger while the chat is busy waits in its queue');
  await waitFor(() => hook.filter((h) => h.url === '/trig').length >= 2, { timeoutMs: 12000 });
  const trig = hook.filter((h) => h.url === '/trig').map((h) => JSON.parse(h.body));
  assert.deepEqual(trig.map((t) => t.body), ['First trigger handled.', 'Second trigger handled.'], 'both ran, in order, and each was notified');
  const jobs = JSON.parse(readFileSync(join(home, 'schedules.json'), 'utf8'));
  const tj = jobs.find((j) => j.id === 't-alerts');
  assert.equal(tj.when.kind, 'manual'); assert.equal(tj.runs.length, 2); assert.deepEqual(tj.queue, []);
  const firstMsg = requests.find((b) => /Triggered run "Alerts"/.test(b.messages.at(-1)?.content ?? ''));
  assert.match(firstMsg.messages.at(-1).content, /nginx on server1 restarted/);
  const uiStateUrl = `http://127.0.0.1:${nodePort}/api/uistate`;
  const putState = (at, state) => fetch(uiStateUrl, { method: 'PUT', body: JSON.stringify({ v: 1, at, state }) });
  assert.equal((await putState(10, { layout: 'newer' })).status, 200);
  assert.deepEqual(await (await putState(9, { layout: 'older' })).json(), { at: 10 });
  assert.deepEqual(await (await fetch(uiStateUrl)).json(), { v: 1, at: 10, state: { layout: 'newer' } });
  child.kill('SIGTERM');
}
ok('F2 trigger API on a real node: token on first start, 401 without it, runs in its own chat, queues while busy, notifies');

// F3. ssh_fanout: read-only by default, every host answered (here: unreachable hosts fail fast, per host)
{
  const ag = mk(join(base, 'fan'));
  const r = await run('check disks everywhere', [
    M([C(0, 'f1', 'ssh_fanout', JSON.stringify({ command: 'df -h /' })), C(1, 'f2', 'ssh_fanout', JSON.stringify({ command: 'rm -rf /tmp/x' })), C(2, 'f3', 'ssh_fanout', JSON.stringify({ command: 'uptime', hosts: ['alpha', 'gamma'] })), F('tool_calls'), DONE]),
    M([T('done'), F('stop'), DONE]),
  ], { ag });
  const res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.f1, /── alpha ──\n[\s\S]*── beta ──/, 'one section per host');
  assert.match(res.f2, /may change things, and ssh_fanout runs read-only commands unless write is true/);
  assert.match(res.f3, /hosts\[1\] must be one of "alpha", "beta"/);
  assert.ok(r.reqs[0].tools.some((t) => t.function.name === 'ssh_fanout'), 'offered with two or more hosts');
}
ok('F3 ssh_fanout: one section per host, read-only unless write, unknown hosts refused');

// F5. heartbeat probes: no model call while they pass; a failure is investigated once, repeats stay quiet; disk alerts
{
  const dir = join(base, 'hbp'); mkdirSync(dir, { recursive: true });
  const started = []; let failing = false; let alerts = [];
  let probeGate;
  let probeCalls = 0;
  const S5 = new Schedules(join(dir, 's.json'), join(dir, 'HEARTBEAT.md'), 30, {
    start: async (j, m) => { started.push(m); return 'Investigated: the timer is masked.'; }, changed() {}, began() {}, ended() {},
    probe: async (host, cmd) => {
      probeCalls++;
      await probeGate;
      return { ok: !(failing && cmd.includes('backup')), output: failing ? 'exit 3\ninactive' : 'exit 0' };
    },
    alerts: () => alerts,
  });
  S5.watch('$ systemctl is-active --quiet backup.timer'); S5.watch('server1$ test -d /srv');
  const hb = S5.get('heartbeat');
  let releaseProbes;
  probeGate = new Promise((resolve) => { releaseProbes = resolve; });
  const firstHeartbeat = S5.run(hb);
  await assert.rejects(S5.run(hb), /already running/);
  S5.tick(hb.nextRun);
  assert.equal(probeCalls, 2, 'manual and due runs cannot overlap probes already in flight');
  releaseProbes();
  let run5 = await firstHeartbeat;
  assert.equal(run5.status, 'quiet'); assert.equal(run5.summary, '2 command checks passed'); assert.equal(started.length, 0, 'no model call while probes pass');
  failing = true;
  run5 = await S5.run(hb);
  assert.equal(started.length, 1);
  assert.match(started[0], /FAILED[\s\S]*systemctl is-active --quiet backup\.timer` failed:\nexit 3\ninactive/);
  assert.match(started[0], /Command checks that passed: server1\$ test -d \/srv/);
  run5 = await S5.run(hb);
  assert.equal(started.length, 1, 'the same failure is not reported again'); assert.match(run5.summary, /^still failing/);
  failing = false; alerts = ['Disk / on this machine is 95% full (900 of 950 GiB).'];
  run5 = await S5.run(hb);
  assert.equal(started.length, 2); assert.match(started[1], /Disk \/ on this machine is 95% full/);
  alerts = ['Disk / on this machine is 96% full (910 of 950 GiB).'];
  await S5.run(hb);
  assert.equal(started.length, 2, 'a percent creeping up is the same alert');
}
ok('F5 heartbeat probes: silent while passing, one investigation per new failure, disk alerts, no repeats');

// F6/F10. memory: browse / view (secrets masked) / diff / restore; ranked search
{
  const md = join(base, 'mem6');
  const mem = new Memory(md, {});
  await mem.edit({ path: 'wiki/server1.md', action: 'write', new_text: '# server1\n\nRuns nginx and Coolify. After the last reboot nginx needed a manual restart.\n\nDisks: /srv holds backups.' });
  await mem.edit({ path: 'wiki/gpubox.md', action: 'write', new_text: '# Gpubox\n\nGPU box. Serves the models with NInfer on ports 8081 and 8082.' });
  await mem.edit({ path: 'wiki/misc.md', action: 'write', new_text: '# Misc\n\nThe word restart appears here alone.' });
  writeFileSync(join(md, 'wiki', 'leak.md'), 'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\n');
  const b = await mem.browse();
  assert.ok(b.files.some((f) => f.path === 'wiki/gpubox.md') && b.versions.length >= 3);
  assert.ok(!(await mem.view('wiki/leak.md')).includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789AB'), 'secrets masked in the pane');
  await assert.rejects(mem.view('../etc/passwd'));
  assert.match(await mem.diff(b.versions[0].sha), /^\w+ \d{4}-[\s\S]*\+/);
  const hits = await mem.search('server1 nginx restarting');
  assert.match(hits.split('\n\n')[0], /^wiki\/server1\.md:\d+ \(server1\)/, `best section first:\n${hits}`);
  assert.match(await mem.search('disks'), /wiki\/server1\.md/, 'word endings ignored (disks/Disks)');
  assert.match(await mem.search('8082'), /gpubox/);
  assert.match(await mem.search('zzz-nothing'), /No memory file mentions/);
  const before = b.versions.find((v) => /gpubox/i.test(v.subject));
  await mem.restore(before.sha);
  assert.ok(!(await mem.browse()).files.some((f) => f.path === 'wiki/gpubox.md'), 'restore to before a version undoes it');
}
ok('F6/F10 memory pane API (browse, masked view, diff, restore) and ranked search (any order, word endings, best first)');

// F7/F9. run_skill; checkpoints on write_file, restore; none in a user directory (cwd)
{
  const root = join(base, 'ck');
  const ag = mk(root);
  await ag['memory'].edit({ path: 'skills/hello/SKILL.md', action: 'write', new_text: '---\nname: hello\ndescription: says hello\n---\nRun scripts/hi.sh NAME.' });
  await ag['memory'].edit({ path: 'skills/hello/scripts/hi.sh', action: 'write', new_text: '#!/bin/sh\necho "hello, $1 ($#)"' });
  const userDir = join(base, 'user-repo'); mkdirSync(userDir, { recursive: true });
  let r = await run('work', [
    M([C(0, 'k1', 'run_skill', JSON.stringify({ skill: 'hello', script: 'hi.sh', args: ['big world'] })), C(1, 'k2', 'run_skill', JSON.stringify({ skill: 'hello', script: '../x' })), F('tool_calls'), DONE]),
    M([C(0, 'w1', 'write_file', JSON.stringify({ path: 'notes.txt', content: 'version one' })), F('tool_calls'), DONE]),
    M([C(0, 'c1', 'run_command', JSON.stringify({ command: 'echo made-by-command > other.txt' })), F('tool_calls'), DONE]),
    M([C(0, 'w2', 'write_file', JSON.stringify({ path: 'notes.txt', content: 'version two (bad)' })), F('tool_calls'), DONE]),
    M([C(0, 'h1', 'workspace_history', JSON.stringify({ action: 'log' })), F('tool_calls'), DONE]),
    M([T('ok'), F('stop'), DONE]),
  ], { ag });
  let res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.k1, /^exit 0\nhello, big world \(1\)/, 'arguments passed as words');
  assert.match(res.k2, /plain names/);
  const lines = res.h1.split('\n');
  assert.ok(lines.length >= 3, res.h1);
  assert.match(res.h1, /write notes\.txt[\s\S]*before write notes\.txt[\s\S]*write notes\.txt/, 'command-made changes were snapshotted before the second write');
  const firstWrite = lines.filter((l) => /  write notes\.txt/.test(l)).at(-1).split(' ')[0];
  r = await run('undo', [
    M([C(0, 'h2', 'workspace_history', JSON.stringify({ action: 'restore', version: firstWrite, path: 'notes.txt' })), F('tool_calls'), DONE]),
    M([T('restored'), F('stop'), DONE]),
  ], { ag });
  res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.h2, /Restored notes\.txt to/);
  const ws = join(root, 'ws', 'w');
  assert.equal(readFileSync(join(ws, 'notes.txt'), 'utf8'), 'version one');
  assert.equal(readFileSync(join(ws, 'other.txt'), 'utf8').trim(), 'made-by-command', 'a single-file restore leaves the rest');
  // a subagent working in the user's own directory: no git there
  r = await run('in user dir', [
    M([C(0, 's1', 'spawn_subagent', JSON.stringify({ title: 'Edit', task: 'write it', cwd: userDir, review: false, background: false })), F('tool_calls'), DONE]),
    Sb([C(0, 'u1', 'write_file', JSON.stringify({ path: 'a.txt', content: 'x' })), C(1, 'u2', 'workspace_history', JSON.stringify({ action: 'log' })), F('tool_calls'), DONE]),
    Sb([T('wrote'), F('stop'), DONE]),
    M([T('ok'), F('stop'), DONE]),
  ], { ag });
  assert.ok(existsSync(join(userDir, 'a.txt')) && !existsSync(join(userDir, '.git')), 'no repository made in the user\'s directory');
  assert.match(toolResults(r).find((e) => e.callId === 'u2').result, /is not an Ankr workspace/);
}
ok('F7/F9 run_skill runs a skill script with arguments; write_file checkpoints (incl. command changes) and restore; never in a user dir');

// F8. disks sampled; hygiene: read_file continuation, broken symlinks, bad entities, aborted acquire
{
  const hm = new HostMonitor(); hm.start();
  const snap = hm.snapshot(70, new Set()); hm.stop?.();
  assert.ok(snap.disks.some((d) => d.mount === '/' && d.totalGiB > 0 && d.usedPct >= 0 && d.usedPct <= 100), JSON.stringify(snap.disks));
  const root = join(base, 'hy'); mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'big.txt'), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'));
  const env = { root, searxng: [], signal: new AbortController().signal, commandNetwork: false, sandbox: 'off' };
  const rf = await execTool('read_file', { path: 'big.txt', limit: 10 }, env);
  assert.match(rf, /\[lines 1–10 of 50; continue with read_file offset=11\]$/);
  symlinkSync(join(root, 'missing-target'), join(root, 'dangling'));
  const lf = await execTool('list_files', { path: '.' }, env);
  assert.match(lf, /dangling  \(unreadable: broken link or no permission\)/); assert.match(lf, /big\.txt/);
  assert.equal(htmlToText('<p>a &#xFFFFFFFF; b &#0; c &#65;</p>').text ?? htmlToText('<p>a &#xFFFFFFFF; b &#0; c &#65;</p>'), htmlToText('<p>a &#xFFFFFFFF; b &#0; c &#65;</p>'));
  const ht = JSON.stringify(htmlToText('<p>a &#xFFFFFFFF; b &#0; c &#65;</p>'));
  assert.match(ht, /&#xFFFFFFFF;/); assert.match(ht, /c A/);
  const ac = new AbortController(); ac.abort();
  const before = scheduler.jobs().length;
  await assert.rejects(scheduler.acquire({ messages: [{ role: 'user', content: 'x' }], priority: 'interactive' }, ac.signal, () => {}));
  assert.equal(scheduler.jobs().length, before, 'no queue entry left behind');
}
ok('F8 disks sampled; read_file continuation, broken symlinks listed, bad HTML entities kept, aborted acquire leaves no job');


// F11. user hooks (run end, tool done) and $skill invocation
{
  const root = join(base, 'hk'); mkdirSync(root, { recursive: true });
  const out = join(root, 'hook.log');
  const ag = new Agents(scheduler, { workspaceRoot: join(root, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0,
    hooks: () => ({ runEnd: `echo "END $ANKR_STATUS $ANKR_TITLE :: $ANKR_ANSWER" >> ${out}`, toolDone: `echo "TOOL $ANKR_TOOL ok=$ANKR_OK" >> ${out}` }) });
  await ag['memory'].edit({ path: 'skills/vps-update/SKILL.md', action: 'write', new_text: '---\nname: vps-update\ndescription: update the VPS\n---\nSteps.' });
  const r = await run('please $vps-update now, and $notaskill', [
    M([C(0, 'h1', 'list_files', '{"path":"."}'), F('tool_calls'), DONE]),
    M([T('Updated.'), F('stop'), DONE]),
  ], { ag });
  assert.match(r.reqs[0].messages.at(-1).content, /\(The user invoked skill "vps-update": read skills\/vps-update\/SKILL\.md with memory_read first and follow it\.\)/);
  assert.ok(!/notaskill"/.test(r.reqs[0].messages.at(-1).content), 'unknown names are left alone');
  await waitFor(() => existsSync(out) && /END/.test(readFileSync(out, 'utf8')), { timeoutMs: 2000 });
  const log = readFileSync(out, 'utf8');
  assert.match(log, /TOOL list_files ok=1/); assert.match(log, /END done .* :: Updated\./);
}
ok('F11 hooks run on tool completion and run end with ANKR_* details; $skill-name invokes a skill');
console.log(`${n} feature scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); hookSrv.close(); process.exit(0);
