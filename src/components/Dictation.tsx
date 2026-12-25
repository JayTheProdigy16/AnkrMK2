/**
 * Dictation in a composer: the mic button (click to listen hands-free, click again to stop), push-to-
 * talk (hold Ctrl+Shift+Space while the pane is focused), the microphone's level on the button, and
 * what is being said shown as it is understood. Finished words go into the composer to be edited
 * and sent; nothing is sent by itself. Transcription is the node's Whisper server (voice.ts).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dictation } from '../lib/voice';
import { shell } from '../lib/desktop';
import { transcribeAudio } from '../lib/nodes';

/** Composers that want push-to-talk, in the order they asked: the newest (a chat brought in front
 *  of Agentic Mode's field) has it, so one key press never dictates into two places. */
const owners: object[] = [];

export interface DictationState {
  listening: boolean;
  /** What is being said: `sure`, transcribed from finished clips (the words that will be sent);
   *  `guess`, the live preview of the part still being spoken, whose last words are often wrong. */
  partial: { sure: string; guess: string };
  error: string;
  toggle: () => void;
  meter: React.RefObject<HTMLSpanElement | null>;
}

/**
 * `insert` receives each finished utterance of dictation (the mic button). Push to talk (the
 * Copilot key, Ctrl+Shift+Space) is talking instead: what was said while the key was held goes to
 * `submit` as one message when it is let go. `active`: this composer has push to talk.
 */
export function useDictation(node: string | undefined, insert: (text: string) => void, active: boolean, submit?: (text: string) => void): DictationState {
  const [listening, setListening] = useState(false);
  const [partial, setPartial] = useState({ sure: '', guess: '' });
  const [error, setError] = useState('');
  const dict = useRef<Dictation | null>(null);
  const held = useRef(false);
  const meter = useRef<HTMLSpanElement>(null);
  const insertRef = useRef(insert);
  insertRef.current = insert;
  const submitRef = useRef(submit);
  submitRef.current = submit;
  /** A push-to-talk turn: its utterances, sent together when the key is let go. */
  const turn = useRef<{ texts: string[]; peak: number } | null>(null);

  const open = async () => {
    if (dict.current) return dict.current;
    setError('');
    const d = new Dictation((audio, signal, kind) => transcribeAudio(node, audio, signal, kind), {
      // Words coming through again: an earlier error (one clip Whisper missed) no longer stands.
      partial: (sure, guess) => { setPartial({ sure, guess }); if (sure || guess) setError(''); },
      // Held, the finished utterance stays in the preview (with the turn's earlier ones) until sent.
      final: (t) => { setError(''); if (turn.current) { turn.current.texts.push(t); setPartial((p) => ({ ...p })); } else insertRef.current(t); },
      // 30 times a second: set on the element, not through React state.
      level: (v) => { meter.current?.style.setProperty('--level', v.toFixed(2)); if (turn.current) turn.current.peak = Math.max(turn.current.peak, v); },
      error: (m) => setError(m),
    });
    dict.current = d;
    setListening(true);
    try { await d.start(); } catch (e) {
      dict.current = null;
      setListening(false);
      const err = e as Error;
      setError(err.name === 'NotAllowedError' ? 'microphone access was refused' : err.message);
      return null;
    }
    return d;
  };
  const close = () => {
    const done = dict.current?.stop() ?? Promise.resolve();
    dict.current = null;
    setListening(false);
    return done;
  };

  // Push-to-talk: Ctrl+Shift+Space held. With the mic already on, it only marks speech as certain.
  useEffect(() => {
    if (!active) return;
    const me = {};
    owners.push(me);
    let opened = false;
    const press = () => {
      if (held.current) return;
      held.current = true;
      if (submitRef.current) turn.current = { texts: [], peak: 0 };
      opened = !dict.current;
      void open().then((d) => { if (held.current) d?.speech.hold(); else if (opened) void close(); });
    };
    const release = () => {
      if (!held.current) return;
      held.current = false;
      const t = turn.current;
      const done = opened ? close() : dict.current?.speech.release() ?? Promise.resolve();
      // Let go: once the last of it is transcribed, what was said is sent as one message.
      void done.then(() => {
        if (!t || turn.current !== t) return;
        turn.current = null;
        setPartial({ sure: '', guess: '' });
        const text = t.texts.join(' ').trim();
        if (text) submitRef.current?.(text);
        // A muted microphone sends exact silence (the meter never moves); a working one, room noise.
        else if (t.peak < 0.02) setError('the microphone sent only silence. Is it muted? (Check the mic-mute key or the audio settings.)');
        else setError('nothing was heard. Hold the key while you talk.');
      });
    };
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || owners.at(-1) !== me) return;
      e.preventDefault();
      if (!e.repeat) press();
    };
    const up = (e: KeyboardEvent) => { if (e.code === 'Space' || e.key === 'Control' || e.key === 'Shift') release(); };
    // The same from any window, through the desktop app (the Copilot key held).
    const offTalk = shell()?.onTalk?.((state) => { if (owners.at(-1) === me) (state === 'down' ? press : release)(); });
    // Ctrl+Shift+Space let go while another window had the keyboard: no keyup comes. The Copilot
    // key's release arrives from the shell, so a hold from there survives the window losing focus.
    const blur = () => { if (!talkFromShell) release(); };
    let talkFromShell = false;
    const offTalkMark = shell()?.onTalk?.((state) => { talkFromShell = state === 'down'; });
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => { offTalk?.(); offTalkMark?.(); owners.splice(owners.indexOf(me), 1); window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); window.removeEventListener('blur', blur); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, node]);

  // The pane goes away: the microphone is let go.
  useEffect(() => () => dict.current?.cancel(), []);

  // Held, the turn's finished utterances come first: all of it is what will be sent.
  const sure = [...(turn.current?.texts ?? []), partial.sure].filter(Boolean).join(' ');
  return { listening, partial: { sure, guess: partial.guess }, error, toggle: () => (dict.current ? close() : void open()), meter };
}

export function MicButton({ s }: { s: DictationState }) {
  return (
    <button type="button" className={'mic' + (s.listening ? ' on' : '')} onMouseDown={(e) => e.preventDefault()} onClick={s.toggle}
      aria-pressed={s.listening} title={s.listening ? 'Stop dictation' : 'Dictate (click, or hold Ctrl+Shift+Space)'}>
      <span className="mic-level" ref={s.meter} />
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      </svg>
    </button>
  );
}

/** What is being said, as it is understood, or why dictation stopped. */
export function DictationLine({ s }: { s: DictationState }) {
  const { sure, guess } = s.partial;
  // All of it is shown, wrapped; past the box's height it scrolls, kept on the newest words unless
  // the user has scrolled up to read back.
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [sure, guess]);
  if (s.error) return <div className="dictation err" role="status">Dictation: {s.error}</div>;
  if (!s.listening && !sure && !guess) return null;
  if (!sure && !guess) return <div className="dictation" aria-live="polite">Listening…</div>;
  return (
    <div className="dictation" aria-live="polite" ref={box}
      onScroll={(e) => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8; }}>
      {sure && <span className="dict-sure">{sure}</span>}
      {sure && guess && ' '}
      {guess && <span className="dict-guess" title="Still being understood: this part may change">{guess}</span>}
    </div>
  );
}
