// The agents' desktop tool in a real run: offered (and described in the prompt) only when the node
// owns a desktop, and only the first desktop action of a reply runs.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'ankr-desktoptool-'));
const fake = new URL('./fakebin/fake-cua-driver.mjs', import.meta.url).pathname;
const driver = join(dir, 'cua-driver');
writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(driver, 0o755);
const LOG = join(dir, 'calls.jsonl');
process.env.FAKE_CUA_LOG = LOG;
process.env.FAKE_CUA_INPUT = 'ok';
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const C = (i, id, name, args) => chunk({ tool_calls: [{ index: i, id, function: { name, arguments: JSON.stringify(args) } }] });
let script = [];
const requests = [];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(req.url === '/v1/models' ? '{"data":[{"id":"fake"}]}' : '{"status":"ok"}'); }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  requests.push(b);
  const step = b.tools?.length ? script.shift() : undefined;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step ?? [chunk({ content: 'ok' }), chunk({}, 'stop')]) res.write(s);
  res.end('data: [DONE]\n\n');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const S = new URL('../server/', import.meta.url).pathname;
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const { Desktop, setNodeDesktop } = await import(S + 'desktop.ts');

const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${port}`, kind: 'openai', idleTimeoutS: 1, firstChunkTimeoutS: 2 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 200);
const agents = new Agents(scheduler, { schedules: false, heartbeatMin: 0, workspaceRoot: join(dir, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false }, delegation: 'prefer', workers: { claude: { enabled: false }, codex: { enabled: false } }, slots: () => ({ total: 4, busy: 1 }) });
await new Promise((r) => setTimeout(r, 700));

let runN = 0;
const run = (message, scr) => {
  script = scr;
  const runId = `r${++runN}`;
  const events = [];
  const from = requests.length;
  return new Promise((resolve) => {
    const off = agents.onEvent((id, _s, ev) => {
      if (id !== runId) return;
      events.push(ev);
      if (ev.type === 'done' || ev.type === 'error') { off(); resolve({ events, reqs: requests.slice(from) }); }
    });
    agents.start({ runId, threadId: `t${runN}`, workspace: 'w', message });
  });
};
const names = (b) => (b.tools ?? []).map((t) => t.function.name);
let checks = 0;

// No desktop: no tool, nothing in the prompt.
let r = await run('hello', [[chunk({ content: 'hi' }), chunk({}, 'stop')]]);
assert.ok(!names(r.reqs[0]).includes('desktop')); checks++;
assert.ok(!/This machine's desktop/.test(r.reqs[0].messages[0].content)); checks++;

// With a desktop: offered, explained, and a reply with two actions runs only the first.
setNodeDesktop(new Desktop({}, driver));
r = await run('open a new tab', [
  [C(0, 'a', 'desktop', { op: 'act', window: '102:13', action: 'hotkey', keys: ['ctrl', 't'] }), C(1, 'b', 'desktop', { op: 'act', window: '102:13', action: 'type', text: 'example.com' }), C(2, 'c', 'desktop', { op: 'look', window: '102:13' }), chunk({}, 'tool_calls')],
  [chunk({ content: 'Opened a tab.' }), chunk({}, 'stop')],
]);
assert.equal(r.events.at(-1).type, 'done'); checks++;
assert.ok(names(r.reqs[0]).includes('desktop')); checks++;
assert.match(r.reqs[0].messages[0].content, /This machine's desktop[\s\S]*never drive the desktop another way/i); checks++;
const results = Object.fromEntries(r.reqs[1].messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
assert.match(results.a, /^Sent hotkey/); checks++;
assert.match(results.b, /^Not executed: only the first desktop action/); checks++;
assert.match(results.c, /button "Save"/, 'looking is not an action: it still runs'); checks++;
assert.match(results.c, /\[screenshot not shown: this engine takes text only\]/, 'a text-only engine gets a line, not a picture'); checks++;
assert.doesNotMatch(JSON.stringify(r.reqs[1].messages), /⟦image:|image_url/); checks++;
const shown = r.events.filter((e) => e.type === 'tool' && e.state === 'done').map((e) => e.result).join('\n');
assert.ok(shown.includes('[screenshot]') && !shown.includes('⟦image:'), 'the UI is shown no markers'); checks++;
assert.equal(calls().filter((c) => c.name === 'hotkey').length, 1); checks++;
assert.equal(calls().filter((c) => c.name === 'type_text').length, 0); checks++;

// The prompt: keys before clicks, and when the desktop beats a fetch.
assert.match(r.reqs[0].messages[0].content, /Keys first: before every click[\s\S]*close tab ctrl\+w/); checks++;
assert.match(r.reqs[0].messages[0].content, /When to use the desktop[\s\S]*never ask the user to look something up or paste it back/); checks++;

// A site that turns a fetch away: the result says to open it in the user's browser, once per host.
// (A finished run does not hold the desktop: this run acts too.)
r = await run('price it on kbb', [
  [C(0, 'f', 'run_command', { command: "echo curl https://www.kbb.com/subaru/; printf 'HTTP/2 403\\nAccess Denied\\n'" }), chunk({}, 'tool_calls')],
  [C(0, 'g', 'run_command', { command: "echo curl https://www.kbb.com/subaru/; printf 'HTTP/2 403\\nAccess Denied\\n'; echo again" }), chunk({}, 'tool_calls')],
  [C(0, 'h', 'desktop', { op: 'act', window: '102:13', action: 'hotkey', keys: ['ctrl', 't'] }), chunk({}, 'tool_calls')],
  [chunk({ content: 'done' }), chunk({}, 'stop')],
]);
const tool = (id) => r.reqs.at(-1).messages.find((m) => m.role === 'tool' && m.tool_call_id === id)?.content ?? '';
assert.match(tool('f'), /www\.kbb\.com turns automated fetches away[\s\S]*desktop op open with url https:\/\/www\.kbb\.com\/subaru\//); checks++;
assert.doesNotMatch(tool('g'), /turns automated fetches away/, 'said once per host'); checks++;
assert.match(tool('h'), /^Sent hotkey/); checks++;

clearInterval(ticker);
console.log(`desktoptool: ${checks} checks passed`);
process.exit(0);
