// Ankr speaking first, and the inbox: notices (quiet hours, away, the digest, read state),
// reach_out from automated runs, reminders that report into the chat that asked, and the check-in.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const { Notices, inQuiet, parseQuiet } = await import(S + 'notices.ts');

// ── fake engine ──
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const T = (s) => chunk({ content: s });
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: args } }] });
const F = (r) => chunk({}, r);
const DONE = 'data: [DONE]\n\n';
const M = (sse) => ({ who: 'main', sse });
let script = [];
const requests = [];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"fake"}]}'); }
    res.statusCode = 404; return res.end('{}');
  }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  requests.push(b);
  const who = /You are a subagent/.test(b.messages[0]?.content ?? '') ? 'sub' : /QC reviewer/.test(b.messages[0]?.content ?? '') ? 'qc' : 'main';
  const at = script.findIndex((s) => !s.who || s.who === who);
  const step = at >= 0 ? script.splice(at, 1)[0] : { sse: [T('(script exhausted)'), F('stop'), DONE] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step.sse) res.write(s);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const base = mkdtempSync(join(tmpdir(), 'ankr-proactive-'));
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${port}`, kind: 'openai', idleTimeoutS: 1, firstChunkTimeoutS: 2 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 300);
await new Promise((r) => setTimeout(r, 800));
assert.equal(reg.get('fake').status.state, 'up');

let n = 0; const ok = (name) => { n++; console.log('ok', name); };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const hhmm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const toolNames = (b) => (b.tools ?? []).map((t) => t.function.name);

let runN = 0;
function run(ag, message, scr, thread) {
  script = scr;
  const runId = `r${++runN}`;
  const startReq = requests.length;
  return new Promise((resolve) => {
    const off = ag.onEvent((id, _seq, ev) => {
      if (id === runId && (ev.type === 'done' || ev.type === 'error')) { off(); resolve({ runId, ev, reqs: requests.slice(startReq) }); }
    });
    ag.start({ runId, threadId: thread ?? `t${runN}`, workspace: 'w', message, priority: 'interactive' });
  });
}

// P1. the inbox: quiet hours (across midnight), away vs at the desk, the digest, read state, kept on disk
{
  assert.deepEqual(parseQuiet('22:00-07:00'), { from: 1320, to: 420 });
  assert.equal(parseQuiet('25:00-07:00'), null); assert.equal(parseQuiet('nonsense'), null); assert.equal(parseQuiet('08:00-08:00'), null);
  const at = (h, m) => new Date(2026, 11, 25, h, m).getTime();
  assert.ok(inQuiet('22:00-07:00', at(23, 30)) && inQuiet('22:00-07:00', at(6, 59)) && !inQuiet('22:00-07:00', at(7, 0)) && !inQuiet('22:00-07:00', at(12, 0)));
  assert.ok(inQuiet('13:00-14:00', at(13, 15)) && !inQuiet('13:00-14:00', at(14, 0)));

  const sent = [];
  const now = Date.now();
  const cfg = { ntfy: 'http://x/topic', quietHours: undefined };
  let windows = { connected: 1, active: true };
  const file = join(base, 'notices.json');
  const changed = [];
  const inbox = new Notices(file, { cfg: () => cfg, windows: () => windows, link: (t) => `https://ankr.test/#${t ? `open=${t}` : 'inbox'}`, send: (p, ch) => sent.push({ p, ch }), changed: (items) => changed.push(items.length) });
  // At the desk: no phone push, no popup (the window shows it); the webhook always.
  const a = inbox.add({ kind: 'result', title: 'Disks', body: 'all fine', threadId: 'sched-j1', jobId: 'j1' });
  assert.deepEqual(sent.at(-1).ch, { webhook: true, ntfy: false, desktop: false });
  assert.equal(sent.at(-1).p.title, 'Ankr: Disks'); assert.equal(sent.at(-1).p.link, 'https://ankr.test/#open=sched-j1');
  // Urgent: the phone too.
  inbox.add({ kind: 'result', title: 'Backup failed', body: 'exit 1', urgent: true });
  assert.equal(sent.at(-1).ch.ntfy, true);
  // Away (no input lately): the phone; no window at all: the desktop popup as well.
  windows = { connected: 1, active: false };
  inbox.add({ kind: 'question', title: 'Chat is waiting for your answer', body: 'Which host?', threadId: 't9' });
  assert.deepEqual(sent.at(-1).ch, { webhook: true, ntfy: true, desktop: false });
  windows = { connected: 0, active: false };
  inbox.add({ kind: 'message', title: 'Your build', body: 'It passed.', threadId: 'ankr-1', text: 'It passed.' });
  assert.deepEqual(sent.at(-1).ch, { webhook: true, ntfy: true, desktop: true });
  // A node alert pops up on the desktop even with a window open.
  windows = { connected: 1, active: true };
  inbox.add({ kind: 'alert', title: 'pilot fallback', body: 'down', urgent: true });
  assert.equal(sent.at(-1).ch.desktop, true);

  // Quiet hours: held (only the webhook now), urgent still goes; when they end, one digest of what is still unread.
  cfg.quietHours = `${hhmm(now - 3600_000)}-${hhmm(now + 3600_000)}`;
  windows = { connected: 0, active: false };
  const q1 = inbox.add({ kind: 'message', title: 'Follow-up on the migration', body: 'Want me to…', threadId: 'ankr-2', text: 'Want me to…' });
  const q2 = inbox.add({ kind: 'result', title: 'Morning digest', body: '3 items', threadId: 'sched-j2' });
  const q3 = inbox.add({ kind: 'result', title: 'Read before morning', body: '…', threadId: 'sched-j3' });
  assert.ok(q1.held && q2.held && q3.held);
  assert.deepEqual(sent.slice(-3).map((x) => x.ch), [{ webhook: true }, { webhook: true }, { webhook: true }]);
  inbox.add({ kind: 'result', title: 'Disk 97%', body: '/var', urgent: true });
  assert.equal(sent.at(-1).ch.ntfy, true, 'urgent is not held');
  const before = sent.length;
  inbox.tick(); // still quiet: nothing
  assert.equal(sent.length, before);
  assert.equal(inbox.read({ threadId: 'sched-j3' }), 1);
  cfg.quietHours = `${hhmm(now + 3600_000)}-${hhmm(now + 7200_000)}`;
  inbox.tick();
  assert.equal(sent.length, before + 1, 'one digest');
  const digest = sent.at(-1).p;
  assert.equal(digest.kind, 'digest'); assert.equal(digest.title, 'Ankr: 2 updates waiting');
  assert.match(digest.body, /Follow-up on the migration[\s\S]*Morning digest/); assert.doesNotMatch(digest.body, /Read before morning/);
  assert.equal(digest.link, 'https://ankr.test/#inbox');
  assert.ok(!inbox.list().some((x) => x.held));
  inbox.tick();
  assert.equal(sent.length, before + 1, 'sent once');
  // Read state: by id, by chat, all; saved and loaded again.
  assert.equal(inbox.read({ ids: [a.id] }), 1);
  assert.equal(inbox.read({ ids: [a.id] }), 0, 'already read');
  assert.ok(changed.length >= 2);
  const again = new Notices(file, { cfg: () => cfg, windows: () => windows, send: () => {} });
  assert.equal(again.list().length, inbox.list().length);
  assert.ok(again.list().find((x) => x.id === a.id).read);
  assert.ok(inbox.read({ all: true }) > 0 && inbox.unread().length === 0);
}
ok('P1 inbox: quiet hours across midnight, phone only when away or urgent, popups with no window, digest of what is unread, read state kept');

// The agent side: what Ankr says first lands in the inbox through proactive.reached.
const reached = [];
const log = [];
let quiet = false;
const ag = new Agents(scheduler, {
  workspaceRoot: join(base, 'a', 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', schedules: false, heartbeatMin: 0,
  proactive: {
    checkInMin: 180, maxPerDay: () => 2, quiet: () => quiet, log: () => log,
    reached: (o) => { reached.push(o); log.push({ id: `n${log.length}`, at: Date.now(), kind: 'message', title: o.chat, body: o.message, threadId: o.threadId, jobId: o.jobId, source: o.source, text: o.message, chat: o.chat }); },
  },
});
const threadFile = (id) => join(base, 'a', 'threads', `${id}.json`);
const thread = (id) => JSON.parse(readFileSync(threadFile(id), 'utf8')).messages;

// P2. reachOut: a new chat holding Ankr's message; into a free chat with history; never into a busy one
{
  const o = await ag.reachOut({ message: 'Your nightly build on server1 failed twice in a row.\nWant me to look at the logs?', source: 'Build watch', workspace: 'w' });
  assert.ok(o.fresh && /^ankr-/.test(o.threadId));
  assert.equal(o.chat, 'Your nightly build on server1 failed twice in a row.');
  assert.equal(reached.at(-1), o);
  const h = thread(o.threadId);
  assert.deepEqual(h.map((m) => m.role), ['system', 'user', 'assistant']);
  assert.match(h[1].content, /^\[Automated note, not from the user: you reached out to the user on your own \(Build watch, /);
  assert.equal(h[2].content, o.message);
  // The user's reply continues that conversation: the model sees Ankr's message, then the reply.
  const r = await run(ag, 'yes please', [M([T('Looking now.'), F('stop'), DONE])], o.threadId);
  assert.equal(r.ev.type, 'done');
  const msgs = r.reqs[0].messages;
  assert.equal(msgs.at(-2).role, 'assistant'); assert.equal(msgs.at(-2).content, o.message);
  assert.match(msgs.at(-1).content, /^yes please/);
  assert.ok(!toolNames(r.reqs[0]).includes('reach_out'), 'an interactive chat has no reach_out');
  await sleepMs(200);
  // Into that chat now that it has history and is free.
  const o2 = await ag.reachOut({ message: 'The logs point at a full /tmp.', threadId: o.threadId, source: 'Build watch', workspace: 'w' });
  assert.equal(o2.threadId, o.threadId); assert.equal(o2.fresh, false);
  assert.deepEqual(thread(o.threadId).slice(-2).map((m) => m.role), ['user', 'assistant']);
  // A chat with a run going: a new chat instead.
  const slow = run(ag, 'long job', [M([T('working'), F('stop'), DONE])], 'busy-chat');
  const o3 = await ag.reachOut({ message: 'Unrelated news.', threadId: 'busy-chat', source: 'x', workspace: 'w' });
  await slow;
  assert.ok(o3.fresh && o3.threadId !== 'busy-chat');
  await assert.rejects(ag.reachOut({ message: '  ', source: 'x', workspace: 'w' }), /message is required/);
}
ok('P2 reachOut: opens a new chat with Ankr\'s message (the reply continues it), posts into a free chat, never into a busy one');

// P3. reach_out from an automated run; its own report is then not notified a second time
{
  const job = ag.schedules.create({ title: 'Server1 disks', prompt: 'Check the disks on server1.', when: { kind: 'every', minutes: 60 }, notify: 'problems', workspace: 'w' });
  const before = requests.length;
  script = [
    M([C(0, 'k1', 'reach_out', JSON.stringify({ message: '/var on server1 is 93% full. Shall I clear old docker images (about 40 GB)?', title: 'server1 /var nearly full', urgent: true })), F('tool_calls'), DONE]),
    M([T('Reached out about /var at 93%.'), F('stop'), DONE]),
  ];
  const jr = await ag.schedules.run(job);
  const reqs = requests.slice(before);
  assert.ok(toolNames(reqs[0]).includes('reach_out'), 'automated runs have reach_out');
  assert.match(reqs[0].messages.at(-1).content, /you may also start a conversation with them about it: reach_out/);
  const o = reached.at(-1);
  assert.equal(o.chat, 'server1 /var nearly full'); assert.equal(o.urgent, true); assert.equal(o.jobId, job.id); assert.equal(o.source, 'Server1 disks');
  const tool = reqs[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'k1');
  assert.match(tool.content, /^Sent\. It opened a new chat, "server1 \/var nearly full"/);
  assert.equal(jr.status, 'attention');
  assert.equal(ag.reachedOut(jr.runId), true, 'index.ts skips the run\'s own notice');
  assert.equal(ag.reachedOut(jr.runId), false, 'asked once');
  ag.schedules.delete(job.id);
}
ok('P3 reach_out: offered only to automated runs, opens a chat with a title, urgent passed on, the run is marked as having spoken');

// P4. a reminder set up in a chat reports into that chat, as Ankr's message
{
  const r = await run(ag, 'remind me at 3pm tomorrow to call the dentist', [
    M([C(0, 's1', 'schedule', JSON.stringify({ action: 'create', title: 'Call the dentist', prompt: 'Remind the user to call the dentist.', at: new Date(Date.now() + 86_400_000).toISOString().slice(0, 16).replace('T', ' ') })), F('tool_calls'), DONE]),
    M([T('I will remind you.'), F('stop'), DONE]),
  ], 'chat-dentist');
  const created = r.reqs[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 's1').content;
  assert.match(created, /reports into the chat it was set up from[\s\S]*Its report arrives in this chat as your message/);
  const job = ag.schedules.list().find((j) => j.title === 'Call the dentist');
  assert.equal(job.deliver, 'chat'); assert.equal(job.createdIn, 'chat-dentist');
  await sleepMs(200);
  const before = requests.length;
  script = [M([T('Time to call the dentist: you asked me to remind you at 3pm.'), F('stop'), DONE])];
  const jr = await ag.schedules.run(job);
  assert.match(requests[before].messages.at(-1).content, /is posted to the user in the chat this job was set up from, as your own message/);
  const o = reached.at(-1);
  assert.equal(o.threadId, 'chat-dentist'); assert.equal(o.fresh, false); assert.match(o.message, /^Time to call the dentist/);
  assert.equal(thread('chat-dentist').at(-1).content, o.message);
  assert.equal(ag.reachedOut(jr.runId), true);
  // A recurring job stays in its own chat unless asked.
  const r2 = await run(ag, 'every morning give me a digest', [
    M([C(0, 's2', 'schedule', JSON.stringify({ action: 'create', title: 'Digest', prompt: 'A digest.', cron: '0 8 * * *' })), F('tool_calls'), DONE]),
    M([T('ok'), F('stop'), DONE]),
  ], 'chat-digest');
  assert.match(r2.reqs[1].messages.find((m) => m.tool_call_id === 's2').content, /under Scheduled in the sidebar/);
  assert.equal(ag.schedules.list().find((j) => j.title === 'Digest').deliver, undefined);
}
ok('P4 reminders: a one-off set up in a chat reports into that chat as Ankr\'s message; recurring jobs keep their own chat');

// P5. the check-in: waits out quiet hours, a conversation in progress and days with nothing new;
//     reaches out at most once, within the daily limit; says nothing when there is nothing
{
  const ci = ag.schedules.get('checkin');
  assert.ok(ci && ci.builtin === 'checkin' && ci.when.minutes === 180, 'the check-in job exists');
  assert.throws(() => ag.schedules.delete('checkin'), /can't be deleted/);
  const count = () => requests.length;
  // The user just sent a message (P4's chat): an automatic check-in waits.
  let before = count();
  assert.equal(await ag.schedules.run(ci, undefined, undefined, true), null);
  assert.equal(count(), before, 'no model call');
  quiet = true;
  assert.equal(await ag.schedules.run(ci, undefined, undefined, true), null, 'quiet hours');
  quiet = false;
  // "Run now" looks regardless. It finds one thing and reaches out.
  before = count();
  script = [
    M([C(0, 'c1', 'reach_out', JSON.stringify({ message: 'Yesterday you left the docker cleanup half done. Want me to finish it?', title: 'Finish the docker cleanup' })), F('tool_calls'), DONE]),
    M([C(0, 'c2', 'reach_out', JSON.stringify({ message: 'And another thing.' })), F('tool_calls'), DONE]),
    M([T('Brought up the docker cleanup.'), F('stop'), DONE]),
  ];
  const n0 = reached.length;
  const jr = await ag.schedules.run(ci);
  const reqs = requests.slice(before);
  const prompt = reqs[0].messages.at(-1).content;
  assert.match(prompt, /This is a check-in: nobody asked for this run/);
  assert.match(prompt, /Recent chats, newest first:\n- chat /);
  assert.match(prompt, /What you brought up lately[\s\S]*"server1 \/var nearly full" \(Server1 disks\): \/var on server1 is 93% full[^\n]*no reply/);
  assert.doesNotMatch(prompt, /you may also start a conversation/, 'the check-in has its own instructions');
  assert.equal(reached.length, n0 + 1, 'one message only');
  assert.match(reqs[2].messages.find((m) => m.tool_call_id === 'c2').content, /already reached out once/);
  assert.equal(reached.at(-1).jobId, 'checkin');
  assert.equal(ag.reachedOut(jr.runId), true);
  // Its message written as the reply instead of a reach_out call: still delivered.
  script = [M([T('The certificate for git.example.com expires in 5 days. Want me to renew it now?'), F('stop'), DONE])];
  await ag.schedules.run(ci);
  assert.equal(reached.length, n0 + 2); assert.match(reached.at(-1).message, /certificate/);
  // The day's limit (2) reached: an automatic check-in does not look; a reply-as-message is not sent either.
  await sleepMs(50);
  before = count();
  assert.equal(await ag.schedules.run(ci, undefined, undefined, true), null);
  assert.equal(count(), before);
  log.length = 0; // a new day, as far as the limit goes
  // Nothing to say: nothing sent.
  script = [M([T('NOTHING TO REPORT'), F('stop'), DONE])];
  const quietRun = await ag.schedules.run(ci);
  assert.equal(quietRun.status, 'quiet'); assert.equal(reached.length, n0 + 2);
  script = [M([T('Nothing worth raising right now.'), F('stop'), DONE])];
  await ag.schedules.run(ci);
  assert.equal(reached.length, n0 + 2, 'nothing said in its own words is not sent');
}
ok('P5 check-in: waits for quiet hours and a conversation in progress, one reach_out per look, within the day\'s limit, quiet when there is nothing');

console.log(`${n} proactive scenarios passed`);
clearInterval(ticker); reg.stop(); server.close(); process.exit(0);
