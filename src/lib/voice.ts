/**
 * Dictation and spoken replies in the browser.
 *
 * Ported from autobot (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors), its
 * local Whisper path: app/audio.js (an AudioWorklet that sends 20 ms PCM16 blocks), app/speech.js
 * (voice activity detection on a learned noise floor, with Whisper started early: on a short pause,
 * and for live partial transcripts while speaking), app/voice-queue.js (the clips of one utterance,
 * joined in order) and app/speaker.js (replies through speechSynthesis, or 24 kHz PCM / WAV audio).
 * Here the audio is 16 kHz (what Whisper uses) and the clips go to the node's Whisper server over
 * its connection, so no audio leaves the machines the user runs.
 */
import { useSyncExternalStore } from 'react';

/** Samples per second captured from the microphone (the AudioContext resamples to it). */
export const RATE = 16_000;
/** One 20 ms block, in samples. */
const BLOCK = RATE / 50;

// ───────── the worklet (app/audio.js) ─────────

const WORKLET = `class PCM extends AudioWorkletProcessor {
  constructor() { super(); this.chunk = new Int16Array(sampleRate / 50); this.offset = 0; }
  process(inputs) {
    for (const sample of inputs[0][0] || []) {
      this.chunk[this.offset++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.offset === this.chunk.length) { this.port.postMessage(this.chunk.slice().buffer); this.offset = 0; }
    }
    return true;
  }
}
registerProcessor('pcm', PCM);`;
let workletUrl: string | undefined;

// ───────── WAV (speech.js wave) ─────────

/** Mono PCM16 blocks as a WAV file, base64. */
export function wave(blocks: Int16Array[], rate = RATE): string {
  const samples = blocks.reduce((n, b) => n + b.length, 0);
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, samples * 2, true);
  let o = 44;
  for (const b of blocks) for (let i = 0; i < b.length; i++, o += 2) v.setInt16(o, b[i], true);
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ───────── voice activity (speech.js NoiseFloor, Speech) ─────────

/**
 * Learn the quiet end of the last second (fan noise just under the old cutoff included), and call
 * a block speech when it is clearly over it (`ratio`, about 8 dB). Relative, so a quiet microphone
 * still registers: the bounds only keep a dead-silent line from hearing a breath (`min`, about
 * -44 dBFS) and a noisy room from needing a shout (`max`). The floor learns from quiet blocks only;
 * but noise that is louder than the threshold all along (a fan switched on) would never be quiet,
 * so the quietest blocks of the last 2 s, loud or not, raise it too: speech always dips between
 * words within 2 s, steady noise does not.
 */
export class NoiseFloor {
  samples = new Uint16Array(50);
  index = 0;
  private recent = new Uint16Array(100);
  private seen = 0;
  min = 200;
  max = 1000;
  ratio = 2.5;
  threshold = 200;
  level = 0;
  loud(block: Int16Array) {
    let power = 0;
    for (let i = 0; i < block.length; i++) power += block[i] * block[i];
    const rms = Math.sqrt(power / block.length);
    this.level = rms;
    this.recent[this.seen++ % this.recent.length] = Math.min(65535, rms);
    if (this.seen % 10 === 0 && this.seen >= 50) {
      const floor = this.recent.slice(0, Math.min(this.seen, this.recent.length)).sort()[4];
      if (floor > this.threshold) this.threshold = Math.min(this.max, floor * this.ratio);
    }
    const loud = rms > this.threshold;
    if (!loud) {
      this.samples[this.index++ % this.samples.length] = rms;
      if (this.index % 10 === 0) {
        const heard = this.samples.slice(0, Math.min(this.index, this.samples.length)).sort();
        this.threshold = Math.min(this.max, Math.max(this.min, heard[Math.floor(heard.length / 5)] * this.ratio));
      }
    }
    return loud;
  }
}

/**
 * The clips of one utterance (voice-queue.js). A breath splits speech into clips, each transcribed
 * as soon as it ends; the utterance's text is all of them, in order, once nobody is speaking.
 * collect() resolves to null when speech resumed first (the next collect includes this clip).
 * Unlike a voice command, dictation is never dropped for being long: there is no segment limit.
 */
export class VoiceQueue {
  private segments: { promise: Promise<string>; controller: AbortController; text?: string; guess: string; error?: unknown }[] = [];
  private waiter?: { resolve: (v: null) => void; promise: Promise<null> };
  private changed?: () => void;
  private failed?: (e: Error) => void;
  /**
   * `changed`: a clip's text came in (heard() has more that is sure). `failed`: one clip of an
   * utterance could not be transcribed; the utterance keeps the others' words (it fails as a whole
   * only when none of its clips came back).
   */
  constructor(changed?: () => void, failed?: (e: Error) => void) { this.changed = changed; this.failed = failed; }
  /** Clips waiting; past this, no early or partial transcriptions are started (Whisper is busy). */
  get full() { return this.segments.length >= 4; }
  /**
   * What this utterance's clips said so far: `sure`, the clips whose text is in, in order up to the
   * first that is still with Whisper; `guess`, the live previews of the clips after it.
   */
  heard(): { sure: string; guess: string } {
    const sure: string[] = [], guess: string[] = [];
    for (const s of this.segments) {
      if (s.text !== undefined && !guess.length) sure.push(s.text.trim());
      else guess.push((s.text ?? s.guess).trim());
    }
    return { sure: sure.filter(Boolean).join(' '), guess: guess.filter(Boolean).join(' ') };
  }
  /** Speech resumed: the waiting collect gives way to the next one. */
  resume() {
    if (!this.waiter) return false;
    this.waiter.resolve(null);
    this.waiter = undefined;
    return true;
  }
  /** `guess`: the clip's live preview, shown until its own text is in. */
  async collect(run: (signal: AbortSignal) => Promise<string>, controller = new AbortController(), guess = ''): Promise<string | null> {
    let resolve!: (v: null) => void;
    const waiter = { promise: new Promise<null>((r) => { resolve = r; }), resolve };
    this.waiter = waiter;
    const segment = { controller, guess } as VoiceQueue['segments'][number];
    // A clip that fails counts as nothing said, so the clips around it keep their words. Dropped
    // (cleared, aborted) is different: that rejects, and the collect waiting on it gives way.
    segment.promise = Promise.resolve()
      .then(() => { controller.signal.throwIfAborted(); return run(controller.signal); })
      .catch((e) => { if (controller.signal.aborted) throw e; segment.error = e; return ''; });
    this.segments.push(segment);
    segment.promise.then((t) => { if (this.segments.includes(segment)) { segment.text = t; this.changed?.(); } }, () => {});
    let texts: string[] | null;
    try {
      texts = await Promise.race([Promise.all(this.segments.map((s) => s.promise)), waiter.promise]);
    } catch (e) {
      if (this.waiter !== waiter) return null;
      this.clear();
      throw e;
    }
    if (this.waiter !== waiter || !texts) return null;
    this.waiter = undefined;
    const done = this.segments;
    this.segments = [];
    const errors = done.filter((s) => s.error).map((s) => s.error as Error);
    if (errors.length && errors.length === done.length) throw errors[0];
    if (errors.length) this.failed?.(errors[0]);
    return texts.map((t) => t.trim()).filter(Boolean).join(' ');
  }
  clear() {
    this.resume();
    const items = this.segments;
    this.segments = [];
    for (const s of items) s.controller.abort();
  }
}

/** A clip to text. `kind`: what it is for (final, an early start on a pause, a live partial). */
type Recognize = (wavBase64: string, signal: AbortSignal, kind: 'final' | 'early' | 'partial') => Promise<string>;

/**
 * Speech from 20 ms blocks: 4 loud blocks in a row start an utterance (with the 600 ms up to then
 * kept, so the first syllable, softer than the rest, is not cut), a pause ends a clip. Whisper starts early, on a short pause (if the pause ends the clip,
 * its text is ready sooner), and every 300 ms of speech for a live partial transcript.
 *
 * Held (push to talk), everything is speech until release, but a real pause still ends a clip once
 * something was said in it: each sentence is transcribed whole as soon as it is over, so the
 * preview turns into the finished words while the key is still held, instead of one long clip
 * (whose preview stopped growing) transcribed only at release.
 *
 * The preview (`partial`) is `sure`, the finished clips' own text, and `guess`, the live partial of
 * the clip being spoken: Whisper on audio cut mid-word, whose last words are often wrong.
 */
export class Speech {
  floor = new NoiseFloor();
  private parts: Int16Array[] = [];
  private loud = 0;
  private quiet = 0;
  private active = false;
  private held = false;
  /** Something loud in this clip (a held clip ends on a pause only then). */
  private heard = false;
  /** The loudest block of this clip (RMS): a held clip of only room noise is not worth sending. */
  private peak = 0;
  /** Clips sent during this hold. */
  private heldClips = 0;
  /** Speaking blocks since the last live partial was started. */
  private partialBlocks = 0;
  private attempts = 0;
  /** The newest live text of the clip being spoken (a partial, or the early start's text at a pause),
   *  and how many blocks of the clip it covers: older audio never replaces newer text. */
  private live = '';
  private liveBlocks = 0;
  /** What the preview last showed, so an unchanged one is not sent again. */
  private shown = '\0';
  private pending?: { controller: AbortController; result: Promise<string | void>; timeout?: unknown };
  private partialRequest?: { controller: AbortController };
  readonly queue = new VoiceQueue(() => this.preview(), (e) => this.hooks.error?.(e));
  /** Blocks kept from before an utterance starts (the 4 loud blocks that start it included). */
  preRollBlocks = 30;
  /** Blocks of quiet that end a clip (440 ms): a breath or a word's stop consonant is shorter, so a
   *  phrase is not split mid-way (each clip is transcribed without the others' context). */
  pauseBlocks = 22;
  /** Blocks of quiet that end a clip while held: a real pause between sentences, not a breath. */
  heldPauseBlocks = 35;
  /** Longest clip (in blocks) a live partial is asked for: each one sends the clip so far again.
   *  A clip this long ends at the next gap between words (the utterance goes on in a new clip). */
  partialMaxBlocks = 500;
  /** Longest clip in blocks (30 s): cut here even mid-word, and carried on at once. */
  maxBlocks = 1500;
  private recognize: Recognize;
  private hooks: { start?: () => void; partial?: (sure: string, guess: string) => void; final: (text: string) => void; error?: (e: Error) => void };
  constructor(recognize: Recognize, hooks: Speech['hooks']) { this.recognize = recognize; this.hooks = hooks; }

  /** Push-to-talk: everything until release() is speech, whatever the noise floor says. The last
   *  600 ms already heard (hands-free listening) are kept: the first syllable often comes with the key. */
  hold() { this.held = true; this.heldClips = 0; if (!this.active) this.begin(this.parts); }
  /** Released: the clip so far is the end of the utterance. Resolves once its text is in (final). */
  release(): Promise<void> {
    const held = this.held;
    this.held = false;
    if (this.active && this.parts.length) {
      // Held on in silence after the last sentence was sent: nothing to transcribe (Whisper would
      // take a round trip over it, and may "hear" words in the quiet).
      if (held && this.heldClips > 0 && !this.heard && this.peak < this.floor.threshold * 0.6) { this.resetClip(); this.preview(); return this.last; }
      return this.submit();
    }
    return this.last; // a clip that ended on a pause may still be with Whisper
  }
  /** Stop listening: whatever is half said is still transcribed. */
  stop() { return this.release(); }
  /** The newest clip's transcription, done when its text has gone to final(). */
  private last: Promise<void> = Promise.resolve();
  /** Drop everything (cancelled). */
  reset() { this.queue.clear(); this.resetClip(); this.preview(); }

  push(block: Int16Array) {
    if (block.length !== BLOCK) return;
    const raw = this.floor.loud(block);
    const loud = raw || this.held;
    this.parts.push(block);
    if (!this.active) {
      if (this.parts.length > this.preRollBlocks) this.parts.shift();
      this.loud = loud ? this.loud + 1 : 0;
      if (this.loud >= 4) this.begin(this.parts);
      return;
    }
    if (raw) this.heard = true;
    this.peak = Math.max(this.peak, this.floor.level);
    // Held, pauses are still found from the real level; nothing is dropped for being quiet.
    const speaking = this.held ? raw : loud;
    const pause = this.held ? this.heldPauseBlocks : this.pauseBlocks;
    const canEnd = !this.held || this.heard;
    // (A partial is not dropped on a quiet block: the gap between two words is one, and the node
    // sends Whisper finished clips before partials anyway.)
    if (speaking && this.pending) this.discardEarly();
    // Every 300 ms of speech, a live partial; counted while one is with Whisper too, so the next one
    // starts as soon as that comes back rather than 300 ms after.
    if (speaking) this.partialBlocks++;
    if (this.partialBlocks >= 15 && !this.partialRequest) this.startPartial();
    this.quiet = speaking ? 0 : this.quiet + 1;
    const early = canEnd && !this.queue.full && this.parts.length <= 150 && this.attempts < 2;
    // A short pause: start Whisper on the clip now, in case the pause ends it (its text is shown).
    if (this.quiet === pause - 7 && early) this.startEarly();
    // A pause the early start won't cover (a long clip): the words just said, shown now.
    else if (this.quiet === 4 && this.partialBlocks > 0 && !this.partialRequest && !early) this.startPartial();
    if (canEnd && this.quiet >= pause) { this.submit(); return; }
    // Too long for live partials, or for one clip: end it at a gap between words (or, at the very
    // longest, wherever it is) and go straight on with the same utterance, so nothing is lost.
    if ((canEnd && this.parts.length >= this.partialMaxBlocks && this.quiet >= 3) || this.parts.length >= this.maxBlocks) {
      this.submit();
      if (!this.active) this.begin([]);
    }
  }

  private begin(prefix: Int16Array[]) {
    // Speech again before the last clip's text came back: that collect gives way to this one.
    this.queue.resume();
    this.parts = prefix;
    this.active = true;
    this.partialBlocks = 0;
    this.hooks.start?.();
  }

  private startEarly() {
    this.attempts++;
    const controller = new AbortController();
    const blocks = this.parts.length;
    const pending: NonNullable<Speech['pending']> = { controller, result: Promise.resolve() };
    pending.result = this.recognize(wave(this.parts), controller.signal, 'early').then(
      (text) => { if (this.pending === pending) this.setLive(text, blocks); return text; },
      (e) => { if ((e as Error)?.name !== 'AbortError') pending.timeout = e; });
    this.pending = pending;
  }

  private submit(): Promise<void> {
    const pending = this.pending;
    this.pending = undefined;
    const audio = wave(this.parts);
    const guess = this.live;
    this.resetClip();
    if (this.held) { this.heldClips++; this.begin([]); }
    const done = this.queue.collect(async (signal) => {
      if (pending) {
        const text = await pending.result;
        signal.throwIfAborted();
        if (pending.timeout) throw pending.timeout;
        if (typeof text === 'string') return text;
      }
      return this.recognize(audio, signal, 'final');
    }, pending?.controller, guess);
    this.preview();
    // After the text is in, the preview goes on with whatever is being said now (not blanked: in a
    // hold the next sentence is already being previewed).
    return (this.last = done.then(
      (text) => { if (text !== null) this.hooks.final(text); this.preview(); },
      (e) => { this.hooks.error?.(e as Error); this.preview(); }));
  }

  /** The preview: the finished clips' text, then the guesses after it. Sent only when it changed. */
  private preview() {
    const { sure, guess } = this.queue.heard();
    const g = [guess, this.live].filter(Boolean).join(' ');
    if (`${sure}\0${g}` === this.shown) return;
    this.shown = `${sure}\0${g}`;
    this.hooks.partial?.(sure, g);
  }

  private setLive(text: string, blocks: number) {
    const t = text.trim();
    if (!t || blocks < this.liveBlocks) return;
    this.live = t;
    this.liveBlocks = blocks;
    this.preview();
  }

  private startPartial() {
    if (!this.hooks.partial || this.queue.full || this.parts.length < 12 || this.parts.length > this.partialMaxBlocks) return;
    this.partialBlocks = 0;
    const controller = new AbortController();
    const request = { controller };
    const blocks = this.parts.length;
    this.partialRequest = request;
    this.recognize(wave(this.parts), controller.signal, 'partial')
      .then((text) => { if (this.partialRequest === request) this.setLive(text, blocks); })
      .catch(() => {})
      .finally(() => { if (this.partialRequest === request) this.partialRequest = undefined; });
  }

  private discardEarly() { this.pending?.controller.abort(); this.pending = undefined; }
  private discardPartial() { this.partialRequest?.controller.abort(); this.partialRequest = undefined; }
  private resetClip() {
    this.discardEarly();
    this.discardPartial();
    this.partialBlocks = 0;
    this.attempts = 0;
    this.parts = [];
    this.loud = 0;
    this.quiet = 0;
    this.active = false;
    this.heard = false;
    this.peak = 0;
    this.live = '';
    this.liveBlocks = 0;
  }
}

// ───────── the microphone ─────────

export interface DictationHooks {
  /** What is being said so far: `sure`, finished clips' text; `guess`, the live preview after it
   *  (replaced as it grows; both '' clears it). */
  partial: (sure: string, guess: string) => void;
  /** A finished utterance. */
  final: (text: string) => void;
  /** 0..1, about 30 times a second while listening. */
  level: (v: number) => void;
  error: (message: string) => void;
}

/** One open microphone feeding a Speech. stop() keeps what was said; cancel() drops it. */
export class Dictation {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private sinks: AudioNode[] = [];
  /** The physical device behind the system default when the stream was opened (its groupId). */
  private device = '';
  private switching?: Promise<void>;
  private raf = 0;
  private closed = false;
  readonly speech: Speech;
  private hooks: DictationHooks;
  constructor(recognize: Recognize, hooks: DictationHooks) {
    this.hooks = hooks;
    this.speech = new Speech(recognize, {
      start: () => {},
      // Speech sends the preview again after a final or an error (what is still being said), so the
      // preview is never blanked under words that are still coming.
      partial: (sure, guess) => hooks.partial(sure, guess),
      final: (t) => { if (t) hooks.final(t); },
      error: (e) => hooks.error(e.message),
    });
  }

  /**
   * The system's default input, always: no deviceId is asked for, so the browser opens whatever the
   * OS has as its default microphone right now (each dictation opens it afresh).
   */
  private async open() {
    // Gain control evens out a quiet or distant microphone (Whisper and the noise floor both do
    // better at a steady level); noise suppression keeps fans and hum from reading as speech.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    // Labels and groupIds are only filled once access is granted, so this is read after opening.
    const device = await defaultInput();
    return { stream, device };
  }

  /** Feed a newly opened stream into the graph (the same Speech: nothing said so far is lost). */
  private attach(stream: MediaStream, device: string) {
    const ctx = this.ctx!;
    const old = this.stream;
    this.source?.disconnect();
    this.stream = stream;
    this.device = device;
    this.source = ctx.createMediaStreamSource(stream);
    for (const n of this.sinks) this.source.connect(n);
    old?.getTracks().forEach((t) => t.stop());
    // The device went away (unplugged): move to whatever the default is now, or say so.
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.closed || this.stream !== stream) return;
      void this.follow(true).then((moved) => { if (!moved && !this.closed) { this.hooks.error('the microphone went away'); this.stop(); } });
    });
  }

  /** The OS default input changed (or ours is gone): reopen on the new default. Whether it moved. */
  private follow(force = false): Promise<boolean> {
    const run = async () => {
      if (this.closed) return false;
      const now = await defaultInput();
      if (!force && (!now || now === this.device)) return false;
      try {
        const { stream, device } = await this.open();
        if (this.closed) { stream.getTracks().forEach((t) => t.stop()); return false; }
        this.attach(stream, device);
        return true;
      } catch { return false; }
    };
    // One switch at a time: a burst of devicechange events reopens once.
    const next = (this.switching ?? Promise.resolve()).then(run);
    this.switching = next.then(() => {});
    return next;
  }
  private onDevices = () => { void this.follow(); };

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('this browser gives no microphone access here (it needs https or localhost)');
    const { stream, device } = await this.open();
    if (this.closed) { stream.getTracks().forEach((t) => t.stop()); return; }
    this.stream = stream;
    const ctx = (this.ctx = new AudioContext({ sampleRate: RATE }));
    workletUrl ??= URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(workletUrl);
    if (this.closed) return;
    const pcm = new AudioWorkletNode(ctx, 'pcm');
    pcm.port.onmessage = (e: MessageEvent<ArrayBuffer>) => { if (!this.closed) this.speech.push(new Int16Array(e.data)); };
    // The worklet's output is silence; connecting it keeps the graph pulling audio through it.
    pcm.connect(ctx.destination);
    const meter = ctx.createAnalyser();
    meter.fftSize = 512;
    meter.smoothingTimeConstant = 0.6;
    this.sinks = [pcm, meter];
    this.stream = undefined;
    this.attach(stream, device);
    navigator.mediaDevices.addEventListener?.('devicechange', this.onDevices);
    const data = new Float32Array(meter.fftSize);
    const tick = () => {
      if (this.closed) return;
      meter.getFloatTimeDomainData(data);
      let p = 0;
      for (let i = 0; i < data.length; i++) p += data[i] * data[i];
      // About -60 dB to -10 dB, as 0..1.
      const db = 10 * Math.log10(p / data.length + 1e-10);
      this.hooks.level(Math.max(0, Math.min(1, (db + 60) / 50)));
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  /** Stop listening; what was being said is still transcribed (resolves when its text is in). */
  stop() { const done = this.speech.stop(); this.close(); return done; }
  /** Stop and drop it. */
  cancel() { this.speech.reset(); this.hooks.partial('', ''); this.close(); }

  private close() {
    if (this.closed) return;
    this.closed = true;
    cancelAnimationFrame(this.raf);
    this.hooks.level(0);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDevices);
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
  }
}

/**
 * Which physical device the system default input is now (its groupId; '' when unknown). Chromium
 * lists the default as deviceId "default" sharing the real device's groupId; other browsers list the
 * default first.
 */
async function defaultInput() {
  try {
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const d = inputs.find((i) => i.deviceId === 'default') ?? inputs[0];
    return d ? d.groupId || d.label : '';
  } catch { return ''; }
}

// ───────── settings ─────────

export interface VoiceSettings {
  /** Read each finished reply out loud. */
  speakReplies: boolean;
  /** A speechSynthesis voice (its voiceURI); the system default when empty. */
  replyVoice: string;
  /** Answer a message that was spoken (push to talk) out loud, whatever speakReplies says. */
  speakSpoken: boolean;
}
const KEY = 'ankr.voice';
let settings: VoiceSettings = { speakReplies: false, replyVoice: '', speakSpoken: true };
try { settings = { ...settings, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { /* no storage, or corrupt */ }
const settingListeners = new Set<() => void>();
export const voiceSettings = () => settings;
export function setVoiceSettings(patch: Partial<VoiceSettings>) {
  settings = { ...settings, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* not kept */ }
  settingListeners.forEach((l) => l());
}
export const useVoiceSettings = () => useSyncExternalStore((l) => { settingListeners.add(l); return () => settingListeners.delete(l); }, voiceSettings);

/** The machine's speech voices (local ones first), once the browser has loaded them. */
export function useSpeechVoices(): SpeechSynthesisVoice[] {
  return useSyncExternalStore((l) => {
    const s = globalThis.speechSynthesis;
    s?.addEventListener?.('voiceschanged', l);
    return () => s?.removeEventListener?.('voiceschanged', l);
  }, voiceList);
}
let voicesCache: SpeechSynthesisVoice[] = [];
function voiceList() {
  const all = globalThis.speechSynthesis?.getVoices() ?? [];
  if (all.length !== voicesCache.length) voicesCache = [...all].sort((a, b) => Number(b.localService) - Number(a.localService));
  return voicesCache;
}

/** Chats whose latest message was spoken: their reply is spoken back (speakSpoken). */
const spokenTurns = new Set<string>();
export const markSpoken = (paneId: string) => { spokenTurns.add(paneId); };
/** Whether this chat's message was spoken (and forget it: one reply per spoken message). */
export const takeSpoken = (paneId: string) => spokenTurns.delete(paneId);

// ───────── speaking (speaker.js) ─────────

/** Spoken replies: one at a time, the newest replacing whatever is still being said. */
class Speaker {
  private ctx?: AudioContext;
  private nodes = new Set<AudioBufferSourceNode>();
  private next = 0;
  private revision = 0;

  /** Say text with a speech voice (the chosen one, else one for the page's language, else the default). */
  say(text: string, voiceName?: string) {
    this.stop();
    const speech = globalThis.speechSynthesis;
    if (!speech || !text.trim()) return false;
    const voices = speech.getVoices();
    const want = voiceName || settings.replyVoice;
    const lang = navigator.language.split('-')[0];
    const voice = voices.find((v) => v.voiceURI === want || v.name === want)
      ?? voices.find((v) => v.localService && v.lang.split('-')[0] === lang)
      ?? voices.find((v) => v.default) ?? voices[0];
    const u = new SpeechSynthesisUtterance(text);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    speech.speak(u);
    return true;
  }

  /** Play audio: a WAV file, or mono PCM16 at 24 kHz (as voice services stream it), base64. */
  async play(format: 'wav' | 'pcm', data: string) {
    this.stop();
    const revision = this.revision;
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const ctx = (this.ctx ??= new AudioContext({ sampleRate: 24_000 }));
    if (ctx.state === 'suspended') await ctx.resume();
    let buffer: AudioBuffer;
    if (format === 'wav') buffer = await ctx.decodeAudioData(bytes.buffer);
    else {
      if (bytes.length % 2) throw new Error('PCM16 audio has an odd number of bytes');
      buffer = ctx.createBuffer(1, bytes.length / 2, 24_000);
      const pcm = new Int16Array(bytes.buffer), out = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    }
    if (revision !== this.revision) return;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.onended = () => { this.nodes.delete(node); node.disconnect(); };
    this.nodes.add(node);
    const at = Math.max(this.next, ctx.currentTime + 0.025);
    node.start(at);
    this.next = at + buffer.duration;
  }

  stop() {
    this.revision++;
    globalThis.speechSynthesis?.cancel();
    for (const n of this.nodes) { n.onended = null; try { n.stop(); } catch { /* not started */ } n.disconnect(); }
    this.nodes.clear();
    this.next = 0;
  }
}
export const speaker = new Speaker();

/** A reply as it should sound: Markdown marks, code and links reduced to words. */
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
