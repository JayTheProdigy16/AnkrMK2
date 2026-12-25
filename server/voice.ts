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
  /** Language code for Whisper ("en", "de", …) or "auto" (default). */
  language?: string;
}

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

/** What Whisper writes for silence or noise rather than words. */
const NOTHING = /^(?:\[.*\]|\(.*\)|♪.*|you|thank you\.?|thanks for watching!?|\.+)$/i;

/** Transcribe a clip (WAV, or any format the server's build reads). Resolves to '' when nothing was said. */
export async function transcribe(audio: Buffer, opts: { cfg?: VoiceConfig; signal?: AbortSignal; name?: string } = {}): Promise<string> {
  if (!audio.length) return '';
  if (audio.length > MAX_AUDIO_BYTES) throw new Error(`the clip is too long (${Math.round(audio.length / 1e6)} MB): at most ${MAX_AUDIO_BYTES >> 20} MB`);
  const url = whisperUrl(opts.cfg);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), opts.name ?? 'speech.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  form.append('language', opts.cfg?.language || 'auto');
  form.append('translate', 'false');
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
  return NOTHING.test(text) ? '' : text;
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
  private run: (audio: Buffer, signal: AbortSignal) => Promise<string>;
  private concurrency: number;
  constructor(run: (audio: Buffer, signal: AbortSignal) => Promise<string>, concurrency = 1) { this.run = run; this.concurrency = concurrency; }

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
      this.run(job.audio, job.controller.signal).then(job.resolve, job.reject).finally(() => { this.running--; this.next(); });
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
