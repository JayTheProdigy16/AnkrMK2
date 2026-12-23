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
 * Learn the quiet end of the last second (fan noise just under the old cutoff included). Never
 * learn from a loud block, and never raise the threshold without bound.
 */
export class NoiseFloor {
  samples = new Uint16Array(50);
  index = 0;
  threshold = 380;
  level = 0;
  loud(block: Int16Array) {
    let power = 0;
    for (let i = 0; i < block.length; i++) power += block[i] * block[i];
    const rms = Math.sqrt(power / block.length);
    this.level = rms;
    const loud = rms > this.threshold;
    if (!loud) {
      this.samples[this.index++ % this.samples.length] = rms;
      if (this.index % 10 === 0) this.threshold = Math.min(650, Math.max(380, this.samples.slice().sort()[9] * 1.65));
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
  private segments: { promise: Promise<string>; controller: AbortController }[] = [];
  private waiter?: { resolve: (v: null) => void; promise: Promise<null> };
  /** Clips waiting; past this, no early or partial transcriptions are started (Whisper is busy). */
  get full() { return this.segments.length >= 4; }
  /** Speech resumed: the waiting collect gives way to the next one. */
  resume() {
    if (!this.waiter) return false;
    this.waiter.resolve(null);
    this.waiter = undefined;
    return true;
  }
  async collect(run: (signal: AbortSignal) => Promise<string>, controller = new AbortController()): Promise<string | null> {
    let resolve!: (v: null) => void;
    const waiter = { promise: new Promise<null>((r) => { resolve = r; }), resolve };
    this.waiter = waiter;
    const promise = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return run(controller.signal); });
    this.segments.push({ promise, controller });
    try {
      const texts = await Promise.race([Promise.all(this.segments.map((s) => s.promise)), waiter.promise]);
      if (this.waiter !== waiter || !texts) return null;
      this.waiter = undefined;
      this.segments = [];
      return texts.map((t) => t.trim()).filter(Boolean).join(' ');
    } catch (e) {
      if (this.waiter !== waiter) return null;
      this.clear();
      throw e;
    }
  }
  clear() {
    this.resume();
    const items = this.segments;
    this.segments = [];
    for (const s of items) s.controller.abort();
  }
}

type Recognize = (wavBase64: string, signal: AbortSignal) => Promise<string>;

/**
 * Speech from 20 ms blocks: 4 loud blocks in a row start an utterance (with the 280 ms before it
 * kept), a pause ends a clip. Whisper starts early, on a short pause (if the pause ends the clip,
 * its text is ready sooner), and every 300 ms of speech for a live partial transcript.
 */
export class Speech {
  floor = new NoiseFloor();
  private parts: Int16Array[] = [];
  private loud = 0;
  private quiet = 0;
  private active = false;
  private held = false;
  private partialBlocks = 0;
  private attempts = 0;
  private pending?: { controller: AbortController; result: Promise<string | void>; timeout?: unknown };
  private partialRequest?: { controller: AbortController };
  readonly queue = new VoiceQueue();
  /** Blocks of quiet that end a clip. */
  pauseBlocks = 13;
  private recognize: Recognize;
  private hooks: { start?: () => void; partial?: (text: string) => void; final: (text: string) => void; error?: (e: Error) => void };
  constructor(recognize: Recognize, hooks: Speech['hooks']) { this.recognize = recognize; this.hooks = hooks; }

  /** Push-to-talk: everything until release() is speech, whatever the noise floor says. */
  hold() { this.held = true; if (!this.active) this.begin([]); }
  /** Released: the clip so far is the end of the utterance. */
  release() { this.held = false; if (this.active && this.parts.length) this.submit(); }
  /** Stop listening: whatever is half said is still transcribed. */
  stop() { this.release(); }
  /** Drop everything (cancelled). */
  reset() { this.queue.clear(); this.resetClip(); }

  push(block: Int16Array) {
    if (block.length !== BLOCK) return;
    const loud = this.floor.loud(block) || this.held;
    this.parts.push(block);
    if (!this.active) {
      if (this.parts.length > 14) this.parts.shift();
      this.loud = loud ? this.loud + 1 : 0;
      if (this.loud >= 4) this.begin(this.parts);
      return;
    }
    if (loud && this.pending) this.discardEarly();
    if (!loud) this.discardPartial();
    if (loud && !this.partialRequest && ++this.partialBlocks >= 15) { this.partialBlocks = 0; this.startPartial(); }
    this.quiet = loud ? 0 : this.quiet + 1;
    // A short pause: start Whisper on the clip now, in case the pause ends it.
    if (this.quiet === this.pauseBlocks - 7 && !this.queue.full && this.parts.length <= 150 && this.attempts < 2) {
      this.attempts++;
      const controller = new AbortController();
      const pending: NonNullable<Speech['pending']> = { controller, result: Promise.resolve() };
      pending.result = this.recognize(wave(this.parts), controller.signal).catch((e) => { if ((e as Error)?.name !== 'AbortError') pending.timeout = e; });
      this.pending = pending;
    }
    if (this.quiet >= this.pauseBlocks || this.parts.length >= 1500) this.submit();
  }

  private begin(prefix: Int16Array[]) {
    // Speech again before the last clip's text came back: that collect gives way to this one.
    this.queue.resume();
    this.parts = prefix;
    this.active = true;
    this.partialBlocks = 0;
    this.hooks.start?.();
  }

  private submit() {
    const pending = this.pending;
    this.pending = undefined;
    const audio = wave(this.parts);
    this.resetClip();
    if (this.held) this.begin([]);
    this.queue.collect(async (signal) => {
      if (pending) {
        const text = await pending.result;
        signal.throwIfAborted();
        if (pending.timeout) throw pending.timeout;
        if (typeof text === 'string') return text;
      }
      return this.recognize(audio, signal);
    }, pending?.controller).then((text) => { if (text !== null) this.hooks.final(text); }, (e) => this.hooks.error?.(e as Error));
  }

  private startPartial() {
    if (!this.hooks.partial || this.queue.full || this.parts.length < 12 || this.parts.length > 150) return;
    const controller = new AbortController();
    const request = { controller };
    this.partialRequest = request;
    this.recognize(wave(this.parts), controller.signal)
      .then((text) => { if (this.partialRequest === request && text.trim()) this.hooks.partial!(text.trim()); })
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
  }
}

// ───────── the microphone ─────────

export interface DictationHooks {
  /** Text so far of what is being said (replaced as it grows; '' clears it). */
  partial: (text: string) => void;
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
  private raf = 0;
  private closed = false;
  readonly speech: Speech;
  private hooks: DictationHooks;
  constructor(recognize: Recognize, hooks: DictationHooks) {
    this.hooks = hooks;
    this.speech = new Speech(recognize, {
      start: () => {},
      partial: (t) => hooks.partial(t),
      final: (t) => { hooks.partial(''); if (t) hooks.final(t); },
      error: (e) => { hooks.partial(''); hooks.error(e.message); },
    });
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('this browser gives no microphone access here (it needs https or localhost)');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    if (this.closed) { stream.getTracks().forEach((t) => t.stop()); return; }
    this.stream = stream;
    const ctx = (this.ctx = new AudioContext({ sampleRate: RATE }));
    workletUrl ??= URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(workletUrl);
    if (this.closed) return;
    const source = ctx.createMediaStreamSource(stream);
    const pcm = new AudioWorkletNode(ctx, 'pcm');
    pcm.port.onmessage = (e: MessageEvent<ArrayBuffer>) => { if (!this.closed) this.speech.push(new Int16Array(e.data)); };
    // The worklet's output is silence; connecting it keeps the graph pulling audio through it.
    source.connect(pcm).connect(ctx.destination);
    const meter = ctx.createAnalyser();
    meter.fftSize = 512;
    meter.smoothingTimeConstant = 0.6;
    source.connect(meter);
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
    stream.getAudioTracks()[0]?.addEventListener('ended', () => { this.hooks.error('the microphone went away'); this.stop(); });
  }

  /** Stop listening; what was being said is still transcribed. */
  stop() { this.speech.stop(); this.close(); }
  /** Stop and drop it. */
  cancel() { this.speech.reset(); this.hooks.partial(''); this.close(); }

  private close() {
    if (this.closed) return;
    this.closed = true;
    cancelAnimationFrame(this.raf);
    this.hooks.level(0);
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
  }
}

// ───────── settings ─────────

export interface VoiceSettings {
  /** Read each finished reply out loud. */
  speakReplies: boolean;
  /** A speechSynthesis voice (its voiceURI); the system default when empty. */
  replyVoice: string;
}
const KEY = 'ankr.voice';
let settings: VoiceSettings = { speakReplies: false, replyVoice: '' };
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
