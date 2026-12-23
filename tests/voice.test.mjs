// Voice: transcription through a (fake) whisper.cpp server, the WAV and Markdown helpers, the
// browser's voice activity detection and utterance queue on synthetic audio, and the agents'
// transcribe and speak tools in a real run.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const S = new URL('../server/', import.meta.url).pathname;
const V = await import(S + 'voice.ts');
const { waitFor } = await import(S + 'wait.ts');
let checks = 0;

// A whisper-server stand-in: POST /inference with a multipart form, answers { text }.
let answer = { text: ' Hello there. ' };
let status = 200;
const forms = [];
const whisper = http.createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('whisper');
  const body = Buffer.concat(await Array.fromAsync(req)).toString('latin1');
  forms.push({ url: req.url, type: req.headers['content-type'], body });
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(answer));
});
await new Promise((r) => whisper.listen(0, '127.0.0.1', r));
const cfg = { whisperUrl: `http://127.0.0.1:${whisper.address().port}/` };

// transcribe(): the form whisper.cpp expects, the text trimmed.
const clip = V.wav(Buffer.alloc(3200), 16000);
assert.equal(clip.toString('latin1', 0, 4), 'RIFF'); assert.equal(clip.readUInt32LE(24), 16000); assert.equal(clip.length, 44 + 3200); checks++;
assert.equal(await V.transcribe(clip, { cfg }), 'Hello there.'); checks++;
const f = forms.at(-1);
assert.equal(f.url, '/inference'); assert.match(f.type, /^multipart\/form-data/); checks++;
for (const [k, v] of [['response_format', 'json'], ['temperature', '0'], ['language', 'auto'], ['translate', 'false']]) assert.match(f.body, new RegExp(`name="${k}"\\r\\n\\r\\n${v}\\r\\n`));
assert.match(f.body, /name="file"; filename="speech.wav"\r\nContent-Type: audio\/wav\r\n\r\nRIFF/); checks++;
// Whisper's words for silence are nothing said.
for (const t of ['[BLANK_AUDIO]', ' you', 'Thank you.', '(music)', '♪♪']) { answer = { text: t }; assert.equal(await V.transcribe(clip, { cfg }), '', t); }
checks++;
assert.equal(await V.transcribe(Buffer.alloc(0), { cfg }), '', 'an empty clip is not sent');
assert.equal(forms.length, 6); checks++;
// Failures say what to do.
status = 500; answer = { error: 'model not loaded' };
await assert.rejects(V.transcribe(clip, { cfg }), /HTTP 500/); checks++;
status = 200;
await assert.rejects(V.transcribe(clip, { cfg: { whisperUrl: 'http://127.0.0.1:9' } }), /no Whisper server at http:\/\/127\.0\.0\.1:9 .*WHISPER_URL/); checks++;
await assert.rejects(V.transcribe(Buffer.alloc(V.MAX_AUDIO_BYTES + 1), { cfg }), /too long/); checks++;
process.env.WHISPER_URL = 'http://127.0.0.1:1234';
assert.equal(V.whisperUrl(cfg), 'http://127.0.0.1:1234', 'WHISPER_URL wins'); delete process.env.WHISPER_URL;
assert.equal(V.whisperUrl(), 'http://127.0.0.1:8178'); checks++;
assert.equal(await V.whisperUp(cfg), true); assert.equal(await V.whisperUp({ whisperUrl: 'http://127.0.0.1:9' }), false); checks++;
assert.equal(V.speakable('## Done\n- **Fixed** the `parser` ([PR](https://x.org/1))\n```js\nx()\n```\nSee https://a.b/c'), 'Done Fixed the parser (PR) (code) See a link'); checks++;

// The browser side: 20 ms blocks of 16 kHz audio through voice activity detection.
const UI = await import(new URL('../src/lib/voice.ts', import.meta.url).href);
const BLOCK = UI.RATE / 50;
const quiet = () => new Int16Array(BLOCK);
const loud = () => Int16Array.from({ length: BLOCK }, (_, i) => (i % 2 ? 4000 : -4000));
const clips = [];
const recognize = async (wav, signal) => {
  const pcm = Buffer.from(wav, 'base64');
  assert.equal(pcm.toString('latin1', 0, 4), 'RIFF');
  clips.push(pcm.length - 44);
  await new Promise((r) => setTimeout(r, 5));
  signal.throwIfAborted();
  return `words${clips.length}`;
};
{
  const finals = [], partials = [];
  const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: (t) => partials.push(t) });
  for (let i = 0; i < 20; i++) sp.push(quiet());
  assert.equal(clips.length, 0, 'silence is not sent'); checks++;
  for (let i = 0; i < 40; i++) sp.push(loud());
  await new Promise((r) => setTimeout(r, 30)); // real audio takes 800 ms; the partial comes back meanwhile
  for (let i = 0; i < 20; i++) sp.push(quiet());
  await waitFor(() => finals.length);
  assert.equal(finals.length, 1); assert.match(finals[0], /^words\d+$/); checks++;
  assert.ok(partials.length >= 1, 'a partial transcript while speaking'); checks++;
  // The clip kept the 280 ms before speech was certain, and ended after the pause.
  assert.ok(clips.some((n) => n >= (40 + 3) * BLOCK * 2), `clip sizes ${clips}`); checks++;
  // A breath, then more speech before the first clip's text came back: one utterance of two clips.
  const before = finals.length;
  for (let i = 0; i < 10; i++) sp.push(loud());
  for (let i = 0; i < 13; i++) sp.push(quiet());
  for (let i = 0; i < 10; i++) sp.push(loud());
  for (let i = 0; i < 20; i++) sp.push(quiet());
  await waitFor(() => finals.length > before);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(finals.length, before + 1, 'joined, not two'); assert.match(finals.at(-1), /^words\d+ words\d+$/); checks++;
  // Push-to-talk: quiet speech counts while held; release ends it.
  const n = finals.length;
  sp.hold();
  for (let i = 0; i < 6; i++) sp.push(quiet());
  sp.release();
  await waitFor(() => finals.length > n);
  assert.equal(finals.length, n + 1); checks++;
}
{
  // The queue: a clip's collect gives way when speech resumes; the next one has both texts.
  const q = new UI.VoiceQueue();
  const first = q.collect(() => new Promise((r) => setTimeout(() => r('one'), 30)));
  q.resume();
  const second = q.collect(async () => 'two');
  assert.equal(await first, null); assert.equal(await second, 'one two'); checks++;
}
assert.equal(atob(UI.wave([new Int16Array([1, -1])])).length, 48); checks++;

// The agents' tools: transcribe a workspace file (offered only while Whisper answers), and speak
// through the windows (refused politely when none is open).
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const C = (id, name, args) => chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] });
let script = [];
const requests = [];
const engine = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(req.url === '/v1/models' ? '{"data":[{"id":"fake"}]}' : '{"status":"ok"}'); }
  let body = ''; for await (const c of req) body += c;
  const b = JSON.parse(body);
  requests.push(b);
  const step = b.tools?.length ? script.shift() : undefined;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const s of step ?? [chunk({ content: 'ok' }), chunk({}, 'stop')]) res.write(s);
  res.end('data: [DONE]\n\n');
});
await new Promise((r) => engine.listen(0, '127.0.0.1', r));
const { EngineRegistry } = await import(S + 'engines.ts');
const { Scheduler } = await import(S + 'scheduler.ts');
const { Agents } = await import(S + 'agents.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const dir = mkdtempSync(join(tmpdir(), 'ankr-voice-'));
const host = { gpusFor: () => ({ gpus: [], vramMiB: 0 }), enginePids: new Map() };
const reg = new EngineRegistry([{ id: 'fake', url: `http://127.0.0.1:${engine.address().port}`, kind: 'openai', idleTimeoutS: 1, firstChunkTimeoutS: 2 }], [], host);
reg.start();
const scheduler = new Scheduler(reg, DEFAULT_POLICY, () => null);
const ticker = setInterval(() => scheduler.tick(), 200);
let up = true, windows = 1;
const spoken = [];
const agents = new Agents(scheduler, {
  schedules: false, heartbeatMin: 0, workspaceRoot: join(dir, 'ws'), searxng: 'http://127.0.0.1:9', memory: { archive: false, dream: false },
  delegation: 'prefer', workers: { claude: { enabled: false }, codex: { enabled: false } }, slots: () => ({ total: 4, busy: 1 }),
  voice: { cfg, up: () => up, speak: (r) => { spoken.push(r); return windows; } },
});
await waitFor(() => reg.statuses().every((e) => e.state === 'up'));
mkdirSync(join(dir, 'ws', 'w'), { recursive: true });
writeFileSync(join(dir, 'ws', 'w', 'memo.wav'), clip);
let runN = 0;
const run = (message, scr) => new Promise((resolve) => {
  script = scr;
  const runId = `v${++runN}`, events = [], from = requests.length;
  const off = agents.onEvent((id, _s, ev) => {
    if (id !== runId) return;
    events.push(ev);
    if (ev.type === 'done' || ev.type === 'error') { off(); resolve({ events, reqs: requests.slice(from) }); }
  });
  agents.start({ runId, threadId: `vt${runN}`, workspace: 'w', message });
});
const names = (b) => (b.tools ?? []).map((t) => t.function.name);
const results = (r) => Object.fromEntries(r.events.filter((e) => e.type === 'tool' && e.state !== 'running').map((e) => [e.callId ?? e.id, e.result]));

answer = { text: 'Buy milk on the way home.' };
let r = await run('what does memo.wav say? then read it out loud', [
  [C('a', 'transcribe', { path: 'memo.wav' }), chunk({}, 'tool_calls')],
  [C('b', 'speak', { text: '**Buy milk** on the way home.' }), chunk({}, 'tool_calls')],
  [chunk({ content: 'It says to buy milk.' }), chunk({}, 'stop')],
]);
assert.ok(names(r.reqs[0]).includes('transcribe') && names(r.reqs[0]).includes('speak')); checks++;
const out = r.events.filter((e) => e.type === 'tool' && e.state === 'done').map((e) => e.result);
assert.ok(out.some((t) => /^Transcript of memo\.wav:\nBuy milk on the way home\.$/.test(t)), out.join('\n---\n')); checks++;
assert.deepEqual(spoken.at(-1), { text: 'Buy milk on the way home.', voice: undefined, audio: undefined }, 'Markdown is not read out'); checks++;
assert.ok(out.some((t) => /^Sent to 1 open Ankr window to speak\.$/.test(t))); checks++;
// No window open; Whisper gone: the tool is not offered.
windows = 0; up = false;
r = await run('say hi out loud', [[C('c', 'speak', { text: 'hi' }), chunk({}, 'tool_calls')], [chunk({ content: 'No window.' }), chunk({}, 'stop')]]);
assert.ok(!names(r.reqs[0]).includes('transcribe')); checks++;
assert.ok(r.events.some((e) => e.type === 'tool' && /no Ankr window is open/.test(e.result ?? ''))); checks++;

clearInterval(ticker); reg.stop(); whisper.close(); engine.close();
console.log(`voice: ${checks} checks passed`);
process.exit(0);
