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
const field = (body, k) => body.match(new RegExp(`name="${k}"\\r\\n\\r\\n([^\\r]*)\\r\\n`))?.[1];
for (const [k, v] of [['response_format', 'json'], ['temperature', '0'], ['translate', 'false']]) assert.equal(field(f.body, k), v, k);
assert.match(f.body, /name="file"; filename="speech.wav"\r\nContent-Type: audio\/wav\r\n\r\nRIFF/); checks++;
// No language configured: none sent, so the server's own -l holds (sending "auto" overrode a server
// locked to English, and detection on short clips picks wrong ones). A configured one is sent.
assert.equal(field(f.body, 'language'), undefined); checks++;
await V.transcribe(clip, { cfg: { ...cfg, language: 'de' } });
assert.equal(field(forms.at(-1).body, 'language'), 'de'); checks++;
// The prompt (Whisper's expected words) goes with every kind of clip; beam search only with the
// clips whose text is kept (finals, early starts), never live previews.
assert.equal(field(f.body, 'prompt'), V.DEFAULT_PROMPT); assert.match(V.DEFAULT_PROMPT, /AnkrMK2/);
assert.equal(field(f.body, 'beam_size'), '5'); assert.equal(field(f.body, 'best_of'), '5'); checks++;
await V.transcribe(clip, { cfg, kind: 'early' });
assert.equal(field(forms.at(-1).body, 'beam_size'), '5', 'an early start may become the final');
await V.transcribe(clip, { cfg, kind: 'partial' });
assert.equal(field(forms.at(-1).body, 'beam_size'), undefined, 'a preview is greedy'); assert.equal(field(forms.at(-1).body, 'best_of'), undefined);
assert.equal(field(forms.at(-1).body, 'prompt'), V.DEFAULT_PROMPT); checks++;
await V.transcribe(clip, { cfg: { ...cfg, prompt: 'Kepler, Zed.', beamSize: 3 } });
assert.equal(field(forms.at(-1).body, 'prompt'), 'Kepler, Zed.'); assert.equal(field(forms.at(-1).body, 'beam_size'), '3');
await V.transcribe(clip, { cfg: { ...cfg, prompt: '', beamSize: 1 } });
assert.equal(field(forms.at(-1).body, 'prompt'), undefined, '"" sends none'); assert.equal(field(forms.at(-1).body, 'beam_size'), undefined, '1 is greedy'); checks++;
// Whisper reading the prompt back over silence is nothing said; a prompt word said alone is kept.
answer = { text: ' Ankr, AnkrMK2, Whisper.' }; assert.equal(await V.transcribe(clip, { cfg }), '');
answer = { text: 'NixOS' }; assert.equal(await V.transcribe(clip, { cfg }), 'NixOS');
answer = { text: ' Hello there. ' }; checks++;
{
  // Silence trimmed before Whisper: 1 s of near-silence, 0.5 s of speech, 1 s of near-silence comes
  // down to the speech with 300 ms either side; a soft onset well under dictation's own threshold
  // (but over the clip's quiet) is kept; all-quiet or all-speech clips and other formats pass as they are.
  const S16 = (ms, amp) => { const b = Buffer.alloc(ms * 32); for (let i = 0; i < ms * 16; i++) b.writeInt16LE(i % 2 ? amp : -amp, i * 2); return b; };
  const quietMs = (w) => (w.length - 44) / 32;
  const t = V.trimSilence(V.wav(Buffer.concat([S16(1000, 20), S16(500, 3000), S16(1000, 20)])));
  assert.equal(quietMs(t), 300 + 500 + 300); assert.equal(t.readInt16LE(44 + 300 * 32 + 2), 3000); checks++;
  const soft = V.trimSilence(V.wav(Buffer.concat([S16(1000, 15), S16(100, 120), S16(500, 3000), S16(600, 15)])));
  assert.equal(quietMs(soft), 300 + 100 + 500 + 300, 'the soft onset stays'); checks++;
  const still = V.wav(Buffer.concat([S16(300, 3000), S16(200, 2800)]));
  assert.equal(V.trimSilence(still), still, 'all speech: as it is');
  assert.equal(V.trimSilence(clip), clip, 'all silence: as it is');
  const mp3 = Buffer.from('ID3 not a wav at all, just bytes');
  assert.equal(V.trimSilence(mp3), mp3); checks++;
  // transcribe() sends the trimmed clip.
  await V.transcribe(V.wav(Buffer.concat([S16(1000, 20), S16(500, 3000), S16(1000, 20)])), { cfg });
  const sent = Buffer.from(forms.at(-1).body.split('Content-Type: audio/wav\r\n\r\n')[1], 'latin1');
  assert.equal(sent.readUInt32LE(40), 1100 * 32); checks++;
}
// Whisper's words for silence are nothing said.
for (const t of ['[BLANK_AUDIO]', ' you', 'Thank you.', '(music)', '♪♪']) { answer = { text: t }; assert.equal(await V.transcribe(clip, { cfg }), '', t); }
checks++;
const sentBefore = forms.length;
assert.equal(await V.transcribe(Buffer.alloc(0), { cfg }), '', 'an empty clip is not sent');
assert.equal(forms.length, sentBefore); checks++;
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
{
  // WhisperLine: one clip at a time; a dropped clip that has not started never reaches Whisper;
  // finals and early starts go before previews; a preview is replaced by its owner's next one.
  const ran = [];
  const gates = [];
  const kinds = [];
  const line = new V.WhisperLine((audio, signal, kind) => {
    ran.push(audio.toString()); kinds.push(kind);
    return new Promise((resolve, reject) => { gates.push(() => resolve(audio.toString().toUpperCase())); signal.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))); });
  });
  const a = line.submit(Buffer.from('a'), { kind: 'partial', owner: 1 });
  await waitFor(() => ran.length === 1);
  const dropped = new AbortController();
  const b = line.submit(Buffer.from('b'), { kind: 'early', owner: 1, signal: dropped.signal });
  const p1 = line.submit(Buffer.from('p1'), { kind: 'partial', owner: 1 });
  const p2 = line.submit(Buffer.from('p2'), { kind: 'partial', owner: 1 });
  const other = line.submit(Buffer.from('q'), { kind: 'partial', owner: 2 });
  const fin = line.submit(Buffer.from('f'), { kind: 'final', owner: 1 });
  dropped.abort();
  await assert.rejects(b, { name: 'AbortError' });
  await assert.rejects(p1, { name: 'AbortError' }, 'a newer preview replaces it');
  assert.equal(line.length, 3);
  gates.shift()(); assert.equal(await a, 'A');
  await waitFor(() => ran.length === 2);
  assert.equal(ran[1], 'f', 'the final goes before the previews');
  gates.shift()(); assert.equal(await fin, 'F');
  await waitFor(() => ran.length === 3); gates.shift()(); assert.equal(await p2, 'P2');
  await waitFor(() => ran.length === 4); gates.shift()(); assert.equal(await other, 'Q');
  assert.deepEqual(ran, ['a', 'f', 'p2', 'q'], 'b and p1 never ran');
  assert.deepEqual(kinds, ['partial', 'final', 'partial', 'partial'], 'each clip reaches Whisper with its kind');
  const gone = new AbortController(); gone.abort();
  await assert.rejects(line.submit(Buffer.from('z'), { signal: gone.signal }), { name: 'AbortError' });
  checks++;
}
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
  const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: (sure, guess) => partials.push({ sure, guess }) });
  for (let i = 0; i < 30; i++) sp.push(quiet());
  assert.equal(clips.length, 0, 'silence is not sent'); checks++;
  for (let i = 0; i < 40; i++) sp.push(loud());
  await new Promise((r) => setTimeout(r, 30)); // real audio takes 800 ms; the partial comes back meanwhile
  for (let i = 0; i < 30; i++) sp.push(quiet());
  await waitFor(() => finals.length);
  assert.equal(finals.length, 1); assert.match(finals[0], /^words\d+$/); checks++;
  assert.ok(partials.some((p) => /^words\d+$/.test(p.guess) && p.sure === ''), 'a partial transcript while speaking, as a guess'); checks++;
  // The clip kept the 280 ms before speech was certain, and ended after the pause.
  assert.ok(clips.some((n) => n >= (40 + 3) * BLOCK * 2), `clip sizes ${clips}`); checks++;
  // A breath, then more speech before the first clip's text came back: one utterance of two clips.
  const before = finals.length;
  for (let i = 0; i < 10; i++) sp.push(loud());
  for (let i = 0; i < sp.pauseBlocks; i++) sp.push(quiet());
  for (let i = 0; i < 10; i++) sp.push(loud());
  for (let i = 0; i < 30; i++) sp.push(quiet());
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
  // Talking: release() resolves once the last of it is transcribed, with a pause in the middle of
  // the hold included (push to talk sends on that).
  const m = finals.length;
  sp.hold();
  for (let i = 0; i < 10; i++) sp.push(loud());
  for (let i = 0; i < 14; i++) sp.push(quiet());
  for (let i = 0; i < 10; i++) sp.push(loud());
  await sp.release();
  assert.ok(finals.length > m, "the text is in when release() resolves");
  assert.match(finals.slice(m).join(" "), /^words\d+( words\d+)*$/); checks++;
  // Held through a real pause: the sentence before it is transcribed whole while the key is still
  // held (its final comes then; push to talk keeps it for the turn), and the words after it are
  // previewed as a guess until release.
  const k = finals.length, c0 = clips.length;
  sp.hold();
  for (let i = 0; i < 30; i++) sp.push(loud());
  for (let i = 0; i < sp.heldPauseBlocks + 1; i++) sp.push(quiet());
  await waitFor(() => finals.length > k);
  assert.match(finals.at(-1), /^words\d+$/, 'the first sentence, while still held');
  const g = partials.length;
  for (let i = 0; i < 30; i++) sp.push(loud());
  await waitFor(() => partials.slice(g).some((p) => p.guess));
  await sp.release();
  assert.equal(finals.length, k + 2);
  assert.ok(clips.length - c0 >= 2, 'two clips'); checks++;
  // Held, silence alone never ends a clip (nothing is dropped for being quiet).
  const j = clips.length;
  sp.hold();
  for (let i = 0; i < 60; i++) sp.push(quiet());
  assert.equal(clips.length, j, 'no clip of only silence while held');
  await sp.release(); checks++;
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
// ── The live preview: no flicker, nothing stale, nothing dropped (regressions) ──
{
  // A recognizer the test drives: every call is recorded with its kind and length (in blocks);
  // `answer` decides what it says and when.
  const lab = (answer) => {
    const calls = [];
    const recognize = (wav, signal, kind) => {
      const blocks = (Buffer.from(wav, 'base64').length - 44) / 2 / BLOCK;
      const call = { kind, blocks, signal };
      calls.push(call);
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        call.resolve = resolve; call.reject = reject;
        answer(call, calls.length);
      });
    };
    return { calls, recognize };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const feed = async (sp, n, block) => { for (let i = 0; i < n; i++) sp.push(block()); await tick(); };

  // 1. Held: the first sentence's text arriving does not blank the preview of the next one.
  {
    const gate = [];
    const { recognize } = lab((c) => { if (c.kind === 'partial') c.resolve(`live${c.blocks}`); else gate.push(c); });
    const finals = [], partials = [];
    const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: (sure, guess) => partials.push({ sure, guess }) });
    sp.hold();
    await feed(sp, 30, loud);
    await feed(sp, sp.heldPauseBlocks + 1, quiet); // a real pause: sentence one is sent
    await feed(sp, 40, loud); // sentence two, previewed live
    const live = partials.at(-1).guess;
    assert.match(live, /live\d+$/, 'the second sentence is previewed');
    gate.shift().resolve('Sentence one.');
    await waitFor(() => finals.length === 1);
    await tick();
    assert.equal(finals[0], 'Sentence one.');
    const after = partials.slice(partials.findIndex((p) => p.sure === 'Sentence one.') + 1);
    assert.ok(after.length && after.every((p) => p.guess !== ''), `never blanked after the final: ${JSON.stringify(after)}`);
    assert.match(partials.at(-1).guess, /live\d+$/);
    const done = sp.release();
    await tick();
    for (const c of gate) c.resolve('Sentence two.');
    await done;
    assert.deepEqual(finals, ['Sentence one.', 'Sentence two.']);
    checks++;
  }

  // 2. A pause shows the words just said (the early start's text) before the clip has ended, and a
  //    slower partial over less audio never replaces it.
  {
    let slow;
    const { recognize } = lab((c) => {
      if (c.kind === 'partial' && !slow) slow = c; // held back
      else if (c.kind === 'early') c.resolve('the whole clip');
    });
    const partials = [];
    const sp = new UI.Speech(recognize, { final: () => {}, partial: (sure, guess) => partials.push({ sure, guess }) });
    await feed(sp, 40, loud);
    await feed(sp, sp.pauseBlocks - 6, quiet); // early start at pauseBlocks - 7 quiet blocks, clip still open
    assert.equal(partials.at(-1).guess, 'the whole clip', 'the early text is the preview at the pause');
    slow.resolve('the whole');
    await tick();
    assert.equal(partials.at(-1).guess, 'the whole clip', 'an older partial does not replace it');
    sp.reset();
    checks++;
  }

  // 3. Live partials keep pace: while one is with Whisper, speech is still counted, so the next one
  //    starts as soon as it comes back (not 300 ms of speech later).
  {
    const { calls, recognize } = lab(() => {});
    const sp = new UI.Speech(recognize, { final: () => {}, partial: () => {} });
    await feed(sp, 4, loud);
    await feed(sp, 15, loud);
    const first = calls.filter((c) => c.kind === 'partial');
    assert.equal(first.length, 1);
    await feed(sp, 20, loud); // in flight meanwhile
    first[0].resolve('so far');
    await tick();
    sp.push(loud());
    assert.equal(calls.filter((c) => c.kind === 'partial').length, 2, 'the next partial starts on the next block');
    sp.reset();
    checks++;
  }

  // 4. One clip Whisper failed on does not throw away the utterance's other words; all failing does.
  {
    let n = 0;
    const finals = [], errors = [];
    const sp = new UI.Speech((wav, signal, kind) => {
      if (kind === 'partial') return new Promise(() => {});
      n++;
      return n === 1 ? new Promise((_, rej) => setTimeout(() => rej(new Error('Whisper hiccup')), 20)) : Promise.resolve('kept words');
    }, { final: (t) => finals.push(t), error: (e) => errors.push(e.message) });
    for (let i = 0; i < 10; i++) sp.push(loud());
    for (let i = 0; i < sp.pauseBlocks; i++) sp.push(quiet()); // clip one, its text still out
    for (let i = 0; i < 10; i++) sp.push(loud()); // speech again: one utterance
    for (let i = 0; i < 30; i++) sp.push(quiet());
    await waitFor(() => finals.length || errors.length > 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(finals, ['kept words']); assert.deepEqual(errors, ['Whisper hiccup']);
    const sp2 = new UI.Speech(() => Promise.reject(new Error('Whisper down')), { final: (t) => finals.push(t), error: (e) => errors.push(e.message) });
    for (let i = 0; i < 10; i++) sp2.push(loud());
    for (let i = 0; i < 30; i++) sp2.push(quiet());
    await waitFor(() => errors.length > 1);
    assert.deepEqual(finals, ['kept words'], 'no final when nothing came back'); assert.equal(errors.at(-1), 'Whisper down');
    checks++;
  }

  // 5. Long speech. (a) Past the partial limit a clip ends at the next gap between words and the
  //    utterance goes on, so the preview keeps growing (it used to freeze until the speaker paused).
  //    (b) At the longest a clip is cut wherever it is and carried on at once: speech that never has
  //    four loud blocks in a row (it would not start an utterance again) is not lost after the cut.
  {
    const { calls, recognize } = lab((c) => c.resolve(c.kind === "partial" ? `p${c.blocks}` : `w${c.blocks}`));
    const finals = [];
    const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: () => {} });
    sp.partialMaxBlocks = 60;
    for (let i = 0; i < 30; i++) { for (let k = 0; k < 5; k++) sp.push(loud()); for (let k = 0; k < 3; k++) sp.push(quiet()); await tick(); }
    // (The trailing silence can itself pass the partial limit and be cut once, hence two pauses' worth.)
    for (let i = 0; i < sp.pauseBlocks * 2 + 10; i++) sp.push(quiet());
    await waitFor(() => finals.length);
    await tick();
    const sent = calls.filter((c) => c.kind !== "partial" && !c.signal.aborted);
    assert.equal(finals.length, 1, "one utterance");
    assert.ok(sent.length >= 3 && sent.every((c) => c.blocks <= 75), `split at gaps: ${sent.map((c) => c.blocks)}`);
    assert.ok(calls.filter((c) => c.kind === "partial").length >= 6, `the preview kept growing: ${calls.filter((c) => c.kind === "partial").length} partials`);
    assert.ok(sent.reduce((k, c) => k + c.blocks, 0) >= 240, "all of it sent");
    // (b)
    const b = lab((c) => c.resolve(c.kind === "partial" ? "" : "w"));
    const finals2 = [];
    const sp2 = new UI.Speech(b.recognize, { final: (t) => finals2.push(t), partial: () => {} });
    sp2.maxBlocks = 100;
    for (let k = 0; k < 4; k++) sp2.push(loud());
    for (let i = 0; i < 75; i++) { sp2.push(loud()); sp2.push(loud()); sp2.push(loud()); sp2.push(quiet()); }
    for (let i = 0; i < 30; i++) sp2.push(quiet());
    await waitFor(() => finals2.length);
    await tick();
    const total = b.calls.filter((c) => c.kind !== "partial" && !c.signal.aborted).reduce((k, c) => k + c.blocks, 0);
    assert.ok(total >= 300, `nothing lost after the cut: ${total} of 304 blocks sent`);
    checks++;
  }

  // 6. Released after a pause: the silence held after the last sentence is not sent to Whisper, and
  //    release still resolves once the sentence's text is in. A hold of nothing but silence is still sent once.
  {
    const { calls, recognize } = lab((c) => c.resolve(c.kind === 'partial' ? '' : 'The sentence.'));
    const finals = [];
    const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: () => {} });
    sp.hold();
    await feed(sp, 30, loud);
    await feed(sp, sp.heldPauseBlocks + 1, quiet);
    await feed(sp, 40, quiet); // still holding the key
    await sp.release();
    assert.deepEqual(finals, ['The sentence.']);
    assert.equal(calls.filter((c) => c.kind !== 'partial').length, 1, 'only the sentence went to Whisper');
    checks++;
  }

  // 8. Less clipped. (a) Pre-roll: the 600 ms up to the start are in the clip, so a soft first
  //    syllable (under the threshold) is not cut. (b) A 300 ms gap inside a phrase (a stop
  //    consonant, a breath) does not split it; pauseBlocks of quiet does. (c) A quiet microphone
  //    (speech at RMS 300 over a floor of 40, under the old fixed 380) still starts an utterance.
  {
    const { calls, recognize } = lab((c) => c.resolve(c.kind === 'partial' ? '' : 'w'));
    const finals = [];
    const sp = new UI.Speech(recognize, { final: (t) => finals.push(t), partial: () => {} });
    assert.ok(sp.preRollBlocks * 20 >= 500 && sp.pauseBlocks * 20 >= 400 && sp.pauseBlocks * 20 <= 500, 'pre-roll 500 ms+, pause 400-500 ms');
    const soft = () => Int16Array.from({ length: BLOCK }, (_, i) => (i % 2 ? 150 : -150));
    await feed(sp, 40, quiet);
    await feed(sp, 10, soft); // a soft onset, not yet speech
    await feed(sp, 20, loud);
    await feed(sp, 15, quiet); // a 300 ms gap: the same clip
    await feed(sp, 20, loud);
    await feed(sp, sp.pauseBlocks, quiet);
    await waitFor(() => finals.length);
    const sent = calls.filter((c) => c.kind !== 'partial' && !c.signal.aborted);
    assert.equal(sent.length, 1, `one clip: ${sent.map((c) => c.blocks)}`);
    // (The early start at pauseBlocks - 7 quiet blocks is the clip's text: the pause ended it.)
    assert.equal(sent[0].blocks, sp.preRollBlocks + 16 + 15 + 20 + sp.pauseBlocks - 7, 'the pre-roll and soft onset kept');
    assert.equal(sent[0].kind, 'early');
    const hum = () => Int16Array.from({ length: BLOCK }, (_, i) => (i % 2 ? 40 : -40));
    const quietMic = () => Int16Array.from({ length: BLOCK }, (_, i) => (i % 2 ? 300 : -300));
    const q = lab((c) => c.resolve(c.kind === 'partial' ? '' : 'quiet words'));
    const finals2 = [];
    const sp2 = new UI.Speech(q.recognize, { final: (t) => finals2.push(t), partial: () => {} });
    await feed(sp2, 50, hum);
    assert.ok(sp2.floor.threshold < 300, `threshold ${sp2.floor.threshold} under quiet speech`);
    await feed(sp2, 30, quietMic);
    await feed(sp2, sp2.pauseBlocks + 2, hum);
    await waitFor(() => finals2.length);
    assert.deepEqual(finals2, ['quiet words']);
    // …but the floor still follows a noisy room: a steady fan at 600 is not speech.
    const fan = () => Int16Array.from({ length: BLOCK }, (_, i) => (i % 2 ? 600 : -600));
    const f3 = new UI.NoiseFloor();
    let heardFan = 0;
    for (let i = 0; i < 100; i++) heardFan += f3.loud(fan()) && i >= 50 ? 1 : 0; // within a second, it is the floor
    assert.ok(heardFan === 0 && !f3.loud(fan()) && f3.loud(loud()), `fan ${heardFan} blocks loud after 1 s, threshold ${f3.threshold}`);
    checks++;
  }

  // 7. The preview is only sent when it changed.
  {
    const { recognize } = lab((c) => c.resolve(c.kind === 'partial' ? 'same words' : 'same words'));
    const partials = [];
    const sp = new UI.Speech(recognize, { final: () => {}, partial: (sure, guess) => partials.push(`${sure}|${guess}`) });
    for (let k = 0; k < 6; k++) await feed(sp, 16, loud);
    assert.ok(partials.length >= 1);
    assert.ok(partials.every((p, i) => i === 0 || p !== partials[i - 1]), `no repeats: ${partials}`);
    sp.reset();
    checks++;
  }
}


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

// ── The microphone is the system's default input, and follows it when the default changes ──
{
  const tracks = [];
  const opened = [];
  let def = 'g-a', failOpen = false;
  const handlers = new Set();
  const track = () => { const t = { stopped: false, on: {}, addEventListener(k, f) { this.on[k] = f; }, stop() { this.stopped = true; } }; tracks.push(t); return t; };
  const media = {
    async getUserMedia(c) { if (failOpen) throw new Error('NotFoundError'); opened.push(c); const t = track(); return { getTracks: () => [t], getAudioTracks: () => [t] }; },
    async enumerateDevices() { return [{ kind: 'audioinput', deviceId: 'default', groupId: def, label: 'Default' }, { kind: 'audioinput', deviceId: 'x1', groupId: 'g-a', label: 'A' }, { kind: 'audioinput', deviceId: 'x2', groupId: 'g-b', label: 'B' }]; },
    addEventListener(k, f) { if (k === 'devicechange') handlers.add(f); },
    removeEventListener(k, f) { if (k === 'devicechange') handlers.delete(f); },
  };
  Object.defineProperty(globalThis.navigator, 'mediaDevices', { value: media, configurable: true });
  const sources = [];
  const node = () => ({ to: new Set(), connect(n) { this.to.add(n); return n; }, disconnect() { this.to.clear(); } });
  globalThis.AudioContext = class { constructor() { this.destination = node(); this.audioWorklet = { addModule: async () => {} }; }
    createMediaStreamSource(stream) { const s = { ...node(), stream }; sources.push(s); return s; }
    createAnalyser() { return { ...node(), fftSize: 0, getFloatTimeDomainData() {} }; }
    async close() {} };
  globalThis.AudioWorkletNode = class { constructor() { Object.assign(this, node()); this.port = {}; } };
  globalThis.requestAnimationFrame ??= () => 0; globalThis.cancelAnimationFrame ??= () => {};
  const errors = [];
  const d = new UI.Dictation(async () => '', { partial() {}, final() {}, level() {}, error: (m) => errors.push(m) });
  await d.start();
  const fire = async () => { for (const f of [...handlers]) f(); await new Promise((r) => setTimeout(r, 20)); };
  // No deviceId asked for: the browser opens the OS default.
  assert.equal(opened.length, 1); assert.equal(opened[0].audio.deviceId, undefined); checks++;
  // Gain control on (a quiet microphone evened out), with echo cancellation and noise suppression.
  assert.deepEqual([opened[0].audio.autoGainControl, opened[0].audio.echoCancellation, opened[0].audio.noiseSuppression], [true, true, true]); checks++;
  const [pcm, meter] = [...sources[0].to];
  assert.ok(pcm && meter && handlers.size === 1); checks++;
  // A device appears or goes but the default stays: nothing reopens.
  await fire();
  assert.equal(opened.length, 1); checks++;
  // The default moves to another microphone (a burst of events): reopened once, on the new default,
  // into the same graph; the old stream is let go.
  def = 'g-b';
  for (const f of [...handlers]) f(); for (const f of [...handlers]) f(); await fire();
  assert.equal(opened.length, 2); assert.equal(opened[1].audio.deviceId, undefined); checks++;
  assert.ok(tracks[0].stopped && !tracks[1].stopped); checks++;
  assert.equal(sources[0].to.size, 0); assert.deepEqual([...sources[1].to], [pcm, meter]); checks++;
  // The microphone in use is unplugged: it moves to whatever the default is now, with no error.
  def = 'g-a';
  tracks[1].on.ended(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.length, 3); assert.ok(tracks[1].stopped); assert.deepEqual(errors, []); checks++;
  // With no microphone left to open, it says so and stops.
  failOpen = true;
  tracks[2].on.ended(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(errors, ['the microphone went away']); assert.equal(handlers.size, 0); assert.ok(tracks[2].stopped); checks++;
  delete globalThis.AudioContext; delete globalThis.AudioWorkletNode;
}

clearInterval(ticker); reg.stop(); whisper.close(); engine.close();
console.log(`voice: ${checks} checks passed`);
process.exit(0);
