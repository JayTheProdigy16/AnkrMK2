/**
 * Dictation in a composer: the mic button (click to listen hands-free, click again to stop), push-to-
 * talk (hold Ctrl+Shift+Space while the pane is focused), the microphone's level on the button, and
 * what is being said shown as it is understood. Finished words go into the composer to be edited
 * and sent; nothing is sent by itself. Transcription is the node's Whisper server (voice.ts).
 */
import { useEffect, useRef, useState } from 'react';
import { Dictation } from '../lib/voice';
import { transcribeAudio } from '../lib/nodes';

export interface DictationState {
  listening: boolean;
  partial: string;
  error: string;
  toggle: () => void;
  meter: React.RefObject<HTMLSpanElement | null>;
}

/** `insert` receives each finished utterance. `active`: this composer has focus (push-to-talk is its). */
export function useDictation(node: string | undefined, insert: (text: string) => void, active: boolean): DictationState {
  const [listening, setListening] = useState(false);
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');
  const dict = useRef<Dictation | null>(null);
  const held = useRef(false);
  const meter = useRef<HTMLSpanElement>(null);
  const insertRef = useRef(insert);
  insertRef.current = insert;

  const open = async () => {
    if (dict.current) return dict.current;
    setError('');
    const d = new Dictation((audio, signal) => transcribeAudio(node, audio, signal), {
      partial: setPartial,
      final: (t) => insertRef.current(t),
      // 30 times a second: set on the element, not through React state.
      level: (v) => meter.current?.style.setProperty('--level', v.toFixed(2)),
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
    dict.current?.stop();
    dict.current = null;
    setListening(false);
  };

  // Push-to-talk: Ctrl+Shift+Space held. With the mic already on, it only marks speech as certain.
  useEffect(() => {
    if (!active) return;
    let opened = false;
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      e.preventDefault();
      if (e.repeat || held.current) return;
      held.current = true;
      opened = !dict.current;
      void open().then((d) => { if (held.current) d?.speech.hold(); else if (opened) close(); });
    };
    const up = (e: KeyboardEvent) => {
      if (!held.current || (e.code !== 'Space' && e.key !== 'Control' && e.key !== 'Shift')) return;
      held.current = false;
      if (opened) close();
      else dict.current?.speech.release();
    };
    const blur = () => up(new KeyboardEvent('keyup', { code: 'Space' }));
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); window.removeEventListener('blur', blur); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, node]);

  // The pane goes away: the microphone is let go.
  useEffect(() => () => dict.current?.cancel(), []);

  return { listening, partial, error, toggle: () => (dict.current ? close() : void open()), meter };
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
  if (s.error) return <div className="dictation err" role="status">Dictation: {s.error}</div>;
  if (!s.listening && !s.partial) return null;
  // The end of what is being said is the part to see.
  const text = s.partial.length > 140 ? `…${s.partial.slice(-140)}` : s.partial;
  return <div className="dictation" aria-live="polite">{text || 'Listening…'}</div>;
}
