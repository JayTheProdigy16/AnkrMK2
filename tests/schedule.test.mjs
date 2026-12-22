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

const SC = await import(S + 'schedule.ts');
const { parseCron, nextCron, parseAt, describeWhen, Schedules, localTime } = SC;
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();

// C1. cron
assert.equal(nextCron('0 8 * * *', at(2026, 12, 11, 9, 30)), at(2026, 12, 12, 8, 0));
assert.equal(nextCron('0 8 * * *', at(2026, 12, 11, 7, 59)), at(2026, 12, 11, 8, 0));
assert.equal(nextCron('*/15 * * * *', at(2026, 12, 11, 10, 7)), at(2026, 12, 11, 10, 15));
assert.equal(nextCron('0 9 * * 1-5', at(2026, 12, 12, 10, 0)), at(2026, 12, 14, 9, 0), 'Saturday → Monday');
assert.equal(nextCron('0 17 * * fri', at(2026, 12, 11, 18, 0)), at(2026, 12, 18, 17, 0), 'names');
assert.equal(nextCron('@daily', at(2026, 12, 11, 10, 0)), at(2026, 12, 12, 0, 0));
assert.equal(nextCron('0 0 1 * *', at(2026, 12, 11, 10, 0)), at(2027, 1, 1, 0, 0), 'month rollover');
assert.equal(nextCron('0 12 13 * 5', at(2026, 12, 11, 13, 0)), at(2026, 12, 13, 12, 0), 'dom OR dow (standard cron)');
assert.equal(nextCron('0 0 29 2 *', at(2026, 12, 11, 0, 0)), at(2028, 2, 29, 0, 0), 'leap day');
assert.equal(nextCron('0 0 29 FEB *', at(2096, 2, 29, 0, 0)), at(2104, 2, 29, 0, 0), '2100 skips leap day');
for (const bad of ['61 * * * *', '* * *', '0 25 * * *', '*/0 * * * *', 'x * * * *', '0, * * * *', '*/2/3 * * * *', '1-3-5 * * * *', 'mon * * * *', '0 0 * mon *', '0 0 * * jan']) assert.throws(() => parseCron(bad), `rejects ${bad}`);
assert.equal(parseAt('2026-12-12 08:05'), at(2026, 12, 12, 8, 5));
assert.throws(() => parseAt('tomorrow-ish'));
assert.throws(() => parseAt('2026-02-29 08:05'));
assert.throws(() => parseAt('2026-12-12 24:00'));
const priorTz = process.env.TZ;
try {
  process.env.TZ = 'America/Chicago';
  assert.equal(nextCron('15 1 * * *', Date.parse('2026-11-01T01:59:59-05:00')), Date.parse('2026-11-01T01:15:00-06:00'));
  assert.equal(nextCron('15 1 * * *', Date.parse('2026-11-01T01:14:00-06:00')), Date.parse('2026-11-01T01:15:00-06:00'));
  assert.equal(nextCron('15 2 * * *', Date.parse('2026-03-08T01:59:00-06:00')), Date.parse('2026-03-09T02:15:00-05:00'));
  assert.throws(() => parseAt('2026-03-08 02:15'));
} finally {
  if (priorTz === undefined) delete process.env.TZ;
  else process.env.TZ = priorTz;
}
assert.equal(describeWhen({ kind: 'every', minutes: 90 }), 'every 90 min');
ok('C1 cron: next times, weekdays, names, macros, month/leap rollover, dom-or-dow, bad expressions');

// C2. the scheduler: due runs, catch-up once, skip while running, quiet/attention/error, one-off, persistence
{
  const dir = join(base, 'sched'); mkdirSync(dir, { recursive: true });
  const started = []; const ended = []; let reply = 'Morning: all fine.'; let gate = null;
  const hooks = {
    start: async (job, message, runId) => { started.push({ job: job.id, message, runId }); if (gate) await gate; if (reply instanceof Error) throw reply; return reply; },
    changed: () => {}, began: () => {}, ended: (job, run) => ended.push({ job: job.id, ...run }),
  };
  const S = new Schedules(join(dir, 's.json'), join(dir, 'HEARTBEAT.md'), 30, hooks);
  const hb = S.list().find((j) => j.builtin === 'heartbeat');
  assert.ok(hb && existsSync(join(dir, 'HEARTBEAT.md')), 'heartbeat job and file');
  const j = S.create({ title: 'Digest', prompt: 'summarize X', when: { kind: 'every', minutes: 60 }, workspace: 'w' });
  const before = structuredClone(j);
  const savedBefore = readFileSync(join(dir, 's.json'), 'utf8');
  for (const when of [{ kind: 'cron', expr: '0 0 31 2 *' }, { kind: 'every', minutes: 0 }, { kind: 'every', minutes: Infinity }, { kind: 'at', time: Date.now() - 60_000 }]) {
    assert.throws(() => S.update(j.id, { title: 'Changed title', prompt: 'Changed prompt', notify: 'problems', when }));
    assert.deepEqual(j, before, 'invalid edit leaves the in-memory job intact');
    assert.equal(readFileSync(join(dir, 's.json'), 'utf8'), savedBefore, 'invalid edit leaves the stored job intact');
  }
  const now = Date.now();
  S.tick(now + 30 * 60_000);
  assert.equal(started.length, 0, 'not due yet');
  S.tick(j.nextRun + 1000);
  await sleepMs(50);
  assert.equal(started.length, 1);
  assert.match(started[0].message, /^\[Scheduled job "Digest" \(every hour\), run at .*This is an automated run[\s\S]*summarize X[\s\S]*key point in the first line/);
  assert.ok(!/catch-up/.test(started[0].message));
  assert.equal(ended.at(-1).status, 'ok'); assert.equal(ended.at(-1).summary, 'Morning: all fine.');
  // asleep for 5 hours: one catch-up run, then back on schedule from now
  const late = j.nextRun + 5 * 3600_000;
  S.tick(late);
  await sleepMs(50);
  assert.equal(started.length, 2, 'exactly one catch-up run, not five');
  assert.match(started[1].message, /a catch-up run, it was due at/);
  assert.ok(j.nextRun > late && j.nextRun <= late + 60 * 60_000, 'next run counted from now');
  // still running → the next due time is skipped
  let open; gate = new Promise((r) => (open = r));
  S.tick(j.nextRun + 1000); await sleepMs(20);
  S.tick(j.nextRun + 1000); await sleepMs(20);
  assert.equal(started.length, 3, 'no second run while one is going');
  open(); gate = null; await sleepMs(20);
  // problems mode: quiet vs attention; errors
  const p = S.create({ title: 'Disk check', prompt: 'check disk', when: { kind: 'cron', expr: '*/5 * * * *' }, notify: 'problems', workspace: 'w' });
  reply = 'NOTHING TO REPORT — all disks under 60%';
  await S.run(p);
  assert.equal(ended.at(-1).status, 'quiet'); assert.equal(ended.at(-1).summary, 'all disks under 60%');
  assert.match(started.at(-1).message, /reply with exactly "NOTHING TO REPORT"/);
  reply = 'server1 /var is at 93%.';
  await S.run(p);
  assert.equal(ended.at(-1).status, 'attention');
  reply = new Error('engine down');
  await S.run(p);
  assert.equal(ended.at(-1).status, 'error'); assert.equal(ended.at(-1).summary, 'engine down');
  reply = 'ok';
  // one-off
  const once = S.create({ title: 'Remind', prompt: 'remind me', when: { kind: 'at', time: Date.now() + 60_000 }, workspace: 'w' });
  S.tick(once.nextRun + 1000); await sleepMs(20);
  assert.equal(once.nextRun, null, 'a one-off is done after it runs');
  const n1 = started.length; S.tick(Date.now() + 86_400_000); await sleepMs(20);
  assert.ok(!started.slice(n1).some((x) => x.job === once.id), 'and does not run again');
  assert.throws(() => S.create({ title: 'past', prompt: 'x', when: { kind: 'at', time: Date.now() - 1000 }, workspace: 'w' }), /already passed/);
  // pause / resume
  S.update(p.id, { paused: true });
  const n2 = started.length; S.tick(Date.now() + 86_400_000); await sleepMs(20);
  assert.ok(!started.slice(n2).some((x) => x.job === p.id), 'paused jobs do not run');
  S.update(p.id, { paused: false });
  assert.ok(p.nextRun > Date.now(), 'resume picks the next time from now');
  // persistence, and a run cut off by a restart
  gate = new Promise(() => {}); void S.run(S.get(j.id)); await sleepMs(20);
  const S2 = new Schedules(join(dir, 's.json'), join(dir, 'HEARTBEAT.md'), 30, hooks);
  assert.deepEqual(S2.list().map((x) => x.id), S.list().map((x) => x.id));
  assert.equal(S2.get(j.id).runs.at(-1).status, 'error'); assert.match(S2.get(j.id).runs.at(-1).summary, /interrupted/);
  gate = null;
  assert.throws(() => S2.delete('heartbeat'), /can't be deleted/);
}
ok('C2 scheduler: due runs, one catch-up after sleep, skip while running, quiet/attention/error, one-off, pause/resume, persistence');

// C3. heartbeat: no checks → no model call; checks → one run listing them; watch/unwatch
{
  const dir = join(base, 'hb'); mkdirSync(dir, { recursive: true });
  const started = [];
  const S = new Schedules(join(dir, 's.json'), join(dir, 'HEARTBEAT.md'), 15, { start: async (j, m) => { started.push(m); return 'NOTHING TO REPORT'; }, changed() {}, began() {}, ended() {} });
  const hb = S.get('heartbeat');
  assert.deepEqual(hb.when, { kind: 'every', minutes: 15 });
  assert.equal(await S.run(hb), null); assert.equal(started.length, 0, 'empty checklist: nothing runs');
  S.watch('disk space on server1 above 85%'); S.watch('Gpubox NInfer still answering on :8081');
  assert.deepEqual(S.heartbeat(), ['disk space on server1 above 85%', 'Gpubox NInfer still answering on :8081']);
  const r = await S.run(hb);
  assert.equal(r.status, 'quiet');
  assert.match(started[0], /1\. disk space on server1 above 85%\n2\. Gpubox NInfer/);
  assert.deepEqual(S.unwatch('1'), ['Gpubox NInfer still answering on :8081']);
  assert.deepEqual(S.unwatch('ninfer'), []);
  assert.throws(() => S.unwatch('nothing'), /no heartbeat check matches/);
  assert.match(readFileSync(join(dir, 'HEARTBEAT.md'), 'utf8'), /^# Heartbeat/, 'the file keeps its header');
  const off = new Schedules(join(dir, 's2.json'), join(dir, 'HEARTBEAT.md'), 0, { start: async () => '', changed() {}, began() {}, ended() {} });
  assert.ok(!off.list().some((j) => j.builtin), 'heartbeatMin 0 turns it off');
}
ok('C3 heartbeat: silent with no checks, runs the checklist, watch/unwatch keep the file');

// C4. end to end through the agent: schedule tool → scheduled run (background, own chat) → log, hooks, no ask_user
{
  const events = [];
  const ag = new Agents(scheduler, { workspaceRoot: join(base, 'sa', 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0,
    scheduleHooks: { began: (j, r) => events.push(['began', j.title, r.status]), ended: (j, r) => events.push(['ended', j.title, r.status, r.summary]) } });
  let r = await run('every morning at 8 check the disks on server1, only tell me if something is wrong', [
    M([C(0, 'k1', 'schedule', JSON.stringify({ action: 'create', title: 'Server1 disks', prompt: 'Check disk usage on server1 (ssh host server1); a problem is any filesystem above 85%.', cron: '0 8 * * *', notify: 'problems' })), F('tool_calls'), DONE]),
    M([C(0, 'k2', 'schedule', '{"action":"list"}'), F('tool_calls'), DONE]),
    M([T('Scheduled: Server1 disks, daily at 08:00.'), F('stop'), DONE]),
  ], { ag });
  let res = Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result]));
  assert.match(res.k1, /^Scheduled: j\S+ "Server1 disks": cron "0 8 \* \* \*", notify problems; next \d{4}-\d\d-\d\d 08:00/);
  assert.match(res.k2, /Now: .*\n.*"Server1 disks"[\s\S]*Heartbeat \(off\)/);
  assert.match(r.reqs[0].messages[0].content, /## Scheduled work[\s\S]*schedule create[\s\S]*latest message is now/);
  // No clock in the system prompt (it must stay byte-stable for the engine's prefix cache); the time rides on the user message.
  assert.doesNotMatch(r.reqs[0].messages[0].content, /\d\d:\d\d/);
  assert.match(r.reqs[0].messages.at(-1).content, /\(Sent \d{4}-\d\d-\d\d \d\d:\d\d\.\)$/);
  const job = ag.schedules.list().find((j) => j.title === 'Server1 disks');
  assert.equal(job.threadId, `sched-${job.id}`);
  // the run itself (scripted as the orchestrator), including a refused ask_user
  script = [
    M([C(0, 'z1', 'ask_user', '{"question":"which host?"}'), F('tool_calls'), DONE]),
    M([T('NOTHING TO REPORT — all under 70%'), F('stop'), DONE]),
  ];
  const before = requests.length;
  const jr = await ag.schedules.run(job);
  assert.equal(jr.status, 'quiet'); assert.equal(jr.summary, 'all under 70%');
  const reqs = requests.slice(before);
  assert.match(reqs[0].messages.at(-1).content, /^\[Scheduled job "Server1 disks"[\s\S]*Check disk usage on server1/);
  const toolMsg = reqs[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'z1');
  assert.match(toolMsg.content, /automated scheduled run: nobody can answer/);
  assert.deepEqual(events.map((e) => e.slice(0, 3)), [['began', 'Server1 disks', 'running'], ['ended', 'Server1 disks', 'quiet']]);
  const log = await ag.runLog(jr.runId);
  assert.ok(log.events.some((e) => e.type === 'done'), 'the run is saved for replay');
  await sleepMs(300);
  assert.ok(existsSync(join(base, 'sa', 'threads', `${job.threadId}.json`)), 'it ran in its own chat thread');
  assert.ok(existsSync(join(base, 'sa', 'schedules.json')));
  // delete via the tool
  r = await run('stop that', [M([C(0, 'k3', 'schedule', JSON.stringify({ action: 'delete', id: job.id })), F('tool_calls'), DONE]), M([T('ok'), F('stop'), DONE])], { ag });
  assert.match(Object.fromEntries(toolResults(r).map((e) => [e.callId, e.result])).k3, /Deleted "Server1 disks"/);
}
ok('C4 end to end: schedule tool → automated run in its own chat (no ask_user), saved for replay, hooks fire');

console.log(`${n} schedule scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
