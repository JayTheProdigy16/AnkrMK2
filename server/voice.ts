/**
 * Speech on the node: transcription through a whisper.cpp server of the user's (`whisper-server`, POST
 * /inference), and speech out through the connected windows (the `speak` message; the browser
 * speaks it with speechSynthesis, or plays 24 kHz PCM / WAV audio).
 *
 * The transcription path follows autobot's app/local-services.js (MIT License, Copyright (c) 2026
 * Saad Kamal and Opensky contributors): the user's own endpoint only (this machine, or another of
 * theirs such as a GPU box), never a hosted fallback; redirects
 * refused; 30 s per request; Whisper's stock hallucinations on silence ("you", "thank you",
 * "[BLANK_AUDIO]") read as nothing said.
 *
 * Where whisper-server is: $WHISPER_URL, else node.json "voice.whisperUrl", else
 * http://127.0.0.1:8178 (start it with e.g. `whisper-server -m ggml-base.en.bin --port 8178`).
 * Dictation's clips reach it through a WhisperLine (one at a time, dropped clips left out).
 */

export interface VoiceConfig {
  /** whisper-server's address. Default $WHISPER_URL, else http://127.0.0.1:8178. */
  whisperUrl?: string;
  /**
   * Language code for Whisper ("en", "de", …) or "auto" (detect it on every clip). Unset, none is
   * sent and the server's own `-l` applies (whisper-server's default is "en"): sending "auto" would
   * override a server locked to one language, and detection on short clips often picks a wrong one.
   */
  language?: string;
  /**
   * Words Whisper should expect (its initial prompt): names and terms it would otherwise spell as
   * common words. Default DEFAULT_PROMPT; "" sends none. Add your own machines and projects here.
   */
  prompt?: string;
  /**
   * Beam width for the clips whose text is kept (finals, and early starts that become them); live
   * previews stay greedy so they keep pace. Default 5; 1 is greedy for all.
   */
  beamSize?: number;
}

/** What Whisper is told to expect by default: Ankr's own words, spelled as they should be. */
export const DEFAULT_PROMPT = 'Ankr, AnkrMK2, Whisper, whisper.cpp, push-to-talk, NixOS, NetBird, Gitea, GitHub, FTL, Plasma, KWin, Claude, Codex, npm, TypeScript, SSH.';
export const DEFAULT_BEAM = 5;

export const WHISPER_TIMEOUT_MS = 30_000;
/** Largest clip accepted for transcription (30 s of 16 kHz PCM16 is about 1 MB). */
export const MAX_AUDIO_BYTES = 16 << 20;

export const whisperUrl = (cfg?: VoiceConfig) => (process.env.WHISPER_URL || cfg?.whisperUrl || 'http://127.0.0.1:8178').replace(/\/+$/, '');

/** A mono PCM16 little-endian clip as a WAV file. */
export function wav(pcm: Buffer, rate = 16_000): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(pcm.length + 36, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/**
 * A canonical mono PCM16 WAV (the 44-byte header dictation and wav() write) with its leading and
 * trailing silence cut down to `padMs`, so Whisper hears less nothing: fewer words invented in the
 * quiet, and less audio to decode. Silence is judged against the clip itself (its quiet end), not
 * a fixed level, so a quiet microphone keeps its soft syllables; the padding keeps the breath and
 * consonants around the words. Anything else (other formats, no clear quiet, all quiet) is
 * returned as it is.
 */
export function trimSilence(audio: Buffer, padMs = 300): Buffer {
  if (audio.length < 44 || audio.toString('latin1', 0, 4) !== 'RIFF' || audio.toString('latin1', 8, 16) !== 'WAVEfmt ' || audio.toString('latin1', 36, 40) !== 'data') return audio;
  if (audio.readUInt16LE(20) !== 1 || audio.readUInt16LE(22) !== 1 || audio.readUInt16LE(34) !== 16) return audio;
  const rate = audio.readUInt32LE(24);
  const bytes = Math.min(audio.readUInt32LE(40), audio.length - 44) & ~1;
  const block = Math.max(1, Math.round(rate / 50)); // 20 ms
  const n = Math.floor(bytes / 2 / block);
  if (n < 10) return audio;
  const rms = new Float64Array(n);
  for (let b = 0; b < n; b++) {
    let p = 0;
    for (let i = 0; i < block; i++) { const v = audio.readInt16LE(44 + (b * block + i) * 2); p += v * v; }
    rms[b] = Math.sqrt(p / block);
  }
  const sorted = Float64Array.from(rms).sort();
  const noise = sorted[Math.floor(n * 0.1)], peak = sorted[n - 1];
  // Speech: well over the clip's own quiet (about 8 dB), capped under its loudest part.
  const level = Math.min(Math.max(noise * 2.5, 60), peak * 0.25);
  if (peak < 60 || !(level > noise)) return audio;
  let first = 0, last = n - 1;
  while (first < n && rms[first] <= level) first++;
  while (last > first && rms[last] <= level) last--;
  if (first >= n) return audio;
  const pad = Math.round(padMs / 20);
  const from = Math.max(0, first - pad), to = Math.min(n, last + 1 + pad);
  if (from === 0 && to === n) return audio;
  const start = 44 + from * block * 2, end = to === n ? 44 + bytes : 44 + to * block * 2;
  return wav(audio.subarray(start, end), rate);
}

/** What Whisper writes for silence or noise rather than words. */
const NOTHING = /^(?:\[.*\]|\(.*\)|♪.*|you|thank you\.?|thanks for watching!?|\.+)$/i;

/** Whisper reading its prompt back over silence (a known failure with an initial prompt): three or more of its words, nothing else. */
function echoesPrompt(text: string, prompt: string) {
  const norm = (t: string) => ` ${t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const t = norm(text);
  return !!prompt && t.trim().split(' ').length >= 3 && norm(prompt).includes(t);
}

/**
 * Transcribe a clip (WAV, or any format the server's build reads). Resolves to '' when nothing was
 * said. `kind` (default final): a live preview (partial) is decoded greedily, for speed; a clip
 * whose text is kept (final, or an early start, which becomes the final when the pause ends the
 * clip) with beam search. All of them get the prompt, so a preview spells names as the final will.
 */
export async function transcribe(audio: Buffer, opts: { cfg?: VoiceConfig; signal?: AbortSignal; name?: string; kind?: ClipKind } = {}): Promise<string> {
  if (!audio.length) return '';
  if (audio.length > MAX_AUDIO_BYTES) throw new Error(`the clip is too long (${Math.round(audio.length / 1e6)} MB): at most ${MAX_AUDIO_BYTES >> 20} MB`);
  audio = trimSilence(audio);
  const url = whisperUrl(opts.cfg);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), opts.name ?? 'speech.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  if (opts.cfg?.language) form.append('language', opts.cfg.language);
  form.append('translate', 'false');
  const prompt = (opts.cfg?.prompt ?? DEFAULT_PROMPT).trim();
  if (prompt) form.append('prompt', prompt);
  const beam = Math.max(1, Math.min(8, Math.round(opts.cfg?.beamSize ?? DEFAULT_BEAM)));
  if (opts.kind !== 'partial' && beam > 1) { form.append('beam_size', String(beam)); form.append('best_of', String(beam)); }
  const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(WHISPER_TIMEOUT_MS)]) : AbortSignal.timeout(WHISPER_TIMEOUT_MS);
  const timedOut = (e: unknown) => (e as Error)?.name === 'TimeoutError' && !opts.signal?.aborted;
  let r: Response;
  try {
    r = await fetch(`${url}/inference`, { method: 'POST', body: form, redirect: 'error', signal });
  } catch (e) {
    if (timedOut(e)) throw new Error(`Whisper took more than ${WHISPER_TIMEOUT_MS / 1000} s. Try a shorter clip or a smaller Whisper model.`);
    if (opts.signal?.aborted) throw e;
    throw new Error(`no Whisper server at ${url} (start whisper-server there, or set WHISPER_URL)`);
  }
  if (!r.ok) throw new Error(`Whisper at ${url} answered HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  let data: { text?: unknown; error?: unknown };
  try { data = (await r.json()) as typeof data; } catch (e) {
    if (timedOut(e)) throw new Error(`Whisper took more than ${WHISPER_TIMEOUT_MS / 1000} s.`);
    throw new Error(`Whisper at ${url} did not answer with JSON`);
  }
  if (typeof data?.error === 'string') throw new Error(`Whisper: ${data.error}`);
  if (typeof data?.text !== 'string') throw new Error('Whisper sent no transcript');
  const text = data.text.replace(/\s+/g, ' ').trim();
  return NOTHING.test(text) || echoesPrompt(text, prompt) ? '' : text;
}

/**
 * What a clip is for: the text of a finished clip (final), a start on a pause that may end the
 * clip (early), or a live preview while speaking (partial). Only finals must be answered.
 */
export type ClipKind = 'final' | 'early' | 'partial';

interface Job { audio: Buffer; kind: ClipKind; owner: unknown; controller: AbortController; resolve: (t: string) => void; reject: (e: unknown) => void }

/**
 * The clips going to Whisper, one at a time. whisper-server works through its requests one by
 * one, and a request the browser dropped (a partial overtaken by more speech, an early start the
 * speaker talked through) would still be worked through before the clip that matters. So the
 * clips wait here instead: a dropped clip that has not started is gone, finals and early starts go
 * before previews, and a preview is replaced by its owner's next one.
 */
export class WhisperLine {
  private waiting: Job[] = [];
  private running = 0;
  private run: (audio: Buffer, signal: AbortSignal, kind: ClipKind) => Promise<string>;
  private concurrency: number;
  constructor(run: (audio: Buffer, signal: AbortSignal, kind: ClipKind) => Promise<string>, concurrency = 1) { this.run = run; this.concurrency = concurrency; }

  /** Clips waiting (not yet with Whisper). */
  get length() { return this.waiting.length; }

  submit(audio: Buffer, opts: { kind?: ClipKind; owner?: unknown; signal?: AbortSignal } = {}): Promise<string> {
    const kind = opts.kind ?? 'final';
    if (opts.signal?.aborted) return Promise.reject(new DOMException('dropped', 'AbortError'));
    return new Promise((resolve, reject) => {
      const job: Job = { audio, kind, owner: opts.owner, controller: new AbortController(), resolve, reject };
      if (kind === 'partial') for (const old of this.waiting.filter((j) => j.kind === 'partial' && j.owner === job.owner)) this.drop(old);
      opts.signal?.addEventListener('abort', () => this.drop(job), { once: true });
      this.waiting.push(job);
      this.next();
    });
  }

  private drop(job: Job) {
    const i = this.waiting.indexOf(job);
    if (i >= 0) this.waiting.splice(i, 1);
    job.controller.abort();
    job.reject(new DOMException('dropped', 'AbortError'));
  }

  private next() {
    while (this.running < this.concurrency && this.waiting.length) {
      const i = this.waiting.findIndex((j) => j.kind !== 'partial');
      const [job] = this.waiting.splice(i >= 0 ? i : 0, 1);
      this.running++;
      this.run(job.audio, job.controller.signal, job.kind).then(job.resolve, job.reject).finally(() => { this.running--; this.next(); });
    }
  }
}

/** Is whisper-server answering? (Any HTTP answer from its address counts.) */
export async function whisperUp(cfg?: VoiceConfig): Promise<boolean> {
  try {
    await fetch(whisperUrl(cfg), { redirect: 'manual', signal: AbortSignal.timeout(2000) }).then((r) => r.body?.cancel());
    return true;
  } catch { return false; }
}

/** Speech for the windows: text (spoken by the browser's voices) or audio to play. */
export interface SpeakRequest {
  text?: string;
  /** A speechSynthesis voice name or URI; the window's own choice when unset. */
  voice?: string;
  audio?: { format: 'wav' | 'pcm'; data: string };
}

/** Text as it should be spoken: Markdown marks, code and links reduced to their words. */
export function speakable(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' (code) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(\S[\s\S]*?\S|\S)\1/g, '$2')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'function' as const, function: { name, description, parameters: { type: 'object', properties, required } } });

export const TRANSCRIBE_TOOL = fn('transcribe', 'Turn speech in an audio file in the workspace into text, with the local Whisper server. WAV (16 kHz mono) is safest; other formats work if the server was built to read them. Returns the words, or says that nothing was said.', {
  path: { type: 'string', description: 'The audio file, relative to the workspace' },
}, ['path']);

export const SPEAK_TOOL = fn('speak', "Say something out loud through the user's open Ankr window (its speech voices), or play a WAV file from the workspace. Use it only when the user asked to hear something (read this out, tell me out loud when it is done); a normal answer is read, not spoken.", {
  text: { type: 'string', description: 'What to say, in plain words (no Markdown)' },
  voice: { type: 'string', description: "Optional: a voice name the user asked for; otherwise their chosen voice" },
  path: { type: 'string', description: 'Optional: a .wav file in the workspace to play instead of text' },
});
