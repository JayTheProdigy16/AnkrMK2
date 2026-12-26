/**
 * Agentic Mode: the conversation has the screen. Layout inspired by Veda's Agentic Mode
 * (github.com/vahmoh/Veda); new code, no Veda code reused. See src/lib/agentic.ts.
 *
 * Quiet: the ring, a greeting, the field. Talking: the thread in the middle. Working: the thread
 * at the left and the stage at the right, with the applications the agent works in (its workers,
 * the files it wrote, its commands) live, or one pane in front. The shelf holds everything open.
 */
import { DictationLine, MicButton, useDictation } from './Dictation';
import { markSpoken } from '../lib/voice';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, uid, isBusy, makePane, wsFolder, type Message, type Pane, type State } from '../lib/store';
import { agentChat, composition, describeStep, greeting, ringState, shelfPanes, stageItems, threadItems, type RingState, type StageItem, type StepApp, type TermEntry } from '../lib/agentic';
import { answerQuestion, useConnected, useNodes } from '../lib/nodes';
import { followBottom } from '../lib/followBottom';
import { md } from '../lib/markdown';
import { run, stop, steer, isMemoryCommand, openSubagent } from '../lib/agent';
import { autoTitle, COMMANDS, QuestionCard, type Reply } from './ChatPane';
import { PaneBody, openResources } from './PaneArea';
import { answerPresent, appName, stageWindow, takeStageAsk, typedRecently, windowLabels, useBackdrop, useDesktopWindows, useStageAsk, useWindowShot } from '../lib/desktop';
import type { DesktopWindow } from '../../server/types';
import * as I from './Icons';
import { InboxButton } from './Inbox';
import '../agentic.css';

type IconC = (p: React.SVGProps<SVGSVGElement>) => React.ReactElement;
/** Each part of Ankr that does steps, with its mark and colour. */
const APPS: Record<StepApp, { icon: IconC; hue: number }> = {
  Desktop: { icon: I.Monitor, hue: 210 }, Files: { icon: I.Folder, hue: 40 }, Editor: { icon: I.Doc, hue: 215 }, Terminal: { icon: I.Terminal, hue: 150 },
  Web: { icon: I.Globe, hue: 195 }, Code: { icon: I.Search, hue: 260 }, Git: { icon: I.Branch, hue: 15 },
  Workers: { icon: I.Branch, hue: 290 }, Tasks: { icon: I.Check, hue: 120 }, Reports: { icon: I.Doc, hue: 330 },
  Memory: { icon: I.Memory, hue: 275 }, SSH: { icon: I.Cpu, hue: 175 }, Tests: { icon: I.Check, hue: 95 },
  Skills: { icon: I.Bolt, hue: 50 }, Chats: { icon: I.Chat, hue: 230 }, Schedule: { icon: I.Clock, hue: 70 }, Ankr: { icon: I.Anchor, hue: 35 },
};
const KIND_ICON: Record<Pane['kind'], IconC> = { chat: I.Chat, report: I.Doc, artifacts: I.Folder, resources: I.Cpu, tasks: I.Check, memory: I.Memory };

function AppMark({ app, size = 18 }: { app: StepApp; size?: number }) {
  const { icon: Icon, hue } = APPS[app];
  return <span className="ag-app" style={{ '--ah': hue, width: size, height: size } as React.CSSProperties}><Icon width={size * 0.62} height={size * 0.62} /></span>;
}

export function Ring({ state, size = 'small', onClick }: { state: RingState; size?: 'small' | 'large'; onClick?: () => void }) {
  return (
    <button className={`ag-ring r-${state} ${size}`} onClick={onClick} aria-label={`Ankr: ${state}`} title="Ankr">
      <svg viewBox="0 0 100 100" aria-hidden>
        <defs>
          <linearGradient id="ag-ring-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="var(--ag-ring-a)" /><stop offset="1" stopColor="var(--ag-ring-b)" />
          </linearGradient>
        </defs>
        <circle className="base" cx="50" cy="50" r="38" />
        <circle className="run" cx="50" cy="50" r="38" pathLength="100" />
      </svg>
    </button>
  );
}

export function AgenticWorkspace({ state }: { state: State }) {
  const d = useDispatch();
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const chat = agentChat(state, ws);
  const front = ws.front ? state.panes[ws.front] : undefined;
  const stage = useMemo(() => stageItems(state, chat), [state.panes, chat]);
  // The real desktop's windows (when this node owns the screen): one may be in front on the stage,
  // and the last few used wait there as live pictures.
  const { windows } = useDesktopWindows(true);
  const [frontWin, setFrontWin] = useState<string | null>(null);
  const [recentWins, setRecentWins] = useState<string[]>([]);
  // A window the agent just opened may not be in the last list yet: the node sent it along (and it
  // stands in for a few seconds, until a list has it; one that closed then goes).
  const [asked, setAsked] = useState<{ w: DesktopWindow; at: number }>();
  const winByKey = useMemo(() => {
    const m = new Map(windows.map((w) => [w.key, w]));
    if (asked && !m.has(asked.w.key) && Date.now() - asked.at < 5000) m.set(asked.w.key, asked.w);
    return m;
  }, [windows, asked]);
  const shownWin = frontWin ? winByKey.get(frontWin) : undefined;
  // Windows always keep a place on the stage (two at least): computer use is the work to watch.
  const allWins = recentWins.map((k) => winByKey.get(k)).filter((w): w is DesktopWindow => !!w);
  const stageWins = allWins.slice(0, Math.max(2, 5 - stage.length));
  const stageShown = stage.slice(0, Math.max(0, 5 - stageWins.length));
  // How the window in front is to be placed: again on every ask (`n`), brought up or not, and
  // whom to answer (the node's ask, by ref).
  const [place, setPlace] = useState<{ n: number; activate: boolean; ref?: string }>({ n: 0, activate: false });
  // The turn's terminal can be brought in front too, full size.
  const [termFront, setTermFront] = useState(false);
  const term = stage.find((i): i is Extract<StageItem, { kind: 'terminal' }> => i.kind === 'terminal');
  const shownTerm = termFront && !front && !shownWin ? term : undefined;
  /** A window in front on the stage: the user's pick is brought up there to use (`activate`); the
   *  agent's comes in front of everything else but is brought up only if the user isn't typing. */
  const bringWindow = (w: DesktopWindow, how: { activate?: boolean; ref?: string } = { activate: true }) => {
    if (ws.front) d({ type: 'front', id: null });
    setTermFront(false);
    setFrontWin(w.key);
    setPlace((p) => ({ n: p.n + 1, activate: !!how.activate, ref: how.ref }));
    setRecentWins((r) => [w.key, ...r.filter((k) => k !== w.key)].slice(0, 5));
  };
  /** Sent back by the user: the agent's later looks don't bring it in front again this turn. */
  const declined = useRef(new Set<string>());
  const sendBack = () => { if (frontWin) declined.current.add(frontWin); setFrontWin(null); };
  const turnAt = useMemo(() => [...(chat?.messages ?? [])].reverse().find((m) => m.role === 'user')?.ts ?? 0, [chat?.messages]);
  useEffect(() => { declined.current.clear(); }, [turnAt]);
  // The agent works in a window: it comes to the stage (server/desktop.ts asks, and waits for the answer).
  const ask = useStageAsk();
  useEffect(() => {
    if (!takeStageAsk(ask)) return;
    if (declined.current.has(ask.win.key)) { answerPresent(ask.id, false, 'the user sent this window back to the shelf; it stays there this turn'); return; }
    setAsked({ w: ask.win, at: Date.now() });
    bringWindow(ask.win, { activate: !typedRecently(), ref: ask.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.n]);
  const bringTerminal = () => {
    if (ws.front) d({ type: 'front', id: null });
    setFrontWin(null);
    setTermFront(true);
  };
  const comp = composition(chat, front ?? shownWin ?? shownTerm, stage.length + stageWins.length);
  // A pane brought in front takes the stage from a window or the terminal.
  useEffect(() => { if (front) { setFrontWin(null); setTermFront(false); } }, [front]);
  // A new turn has a new terminal: the old one doesn't stay in front.
  useEffect(() => { if (!term) setTermFront(false); }, [term]);
  const connected = useConnected(chat?.node);
  const question = useMemo(() => {
    const ms = chat?.messages ?? [];
    for (let i = ms.length - 1; i >= 0; i--) { const q = ms[i].ask; if (q && q.answer === undefined && !q.expired) return q; }
  }, [chat?.messages]);
  const ring = ringState(chat, connected, !!question);
  const field = useRef<HTMLTextAreaElement>(null);
  const busy = !!chat && isBusy(chat.status);
  const wsNode = Object.values(state.panes).find((p) => p.ws === ws.id && p.node)?.node;

  // Whatever is typed anywhere on the workspace goes to the field; Escape stops the agent, or
  // sends what is in front back to the shelf.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || state.palette) return;
      const t = e.target as HTMLElement | null;
      const editing = !!t?.closest('input, textarea, select, [contenteditable]');
      if (e.key === 'Escape') {
        const inFront = !!t?.closest('.ag-front');
        if (busy && chat?.runId && !inFront) { e.preventDefault(); stop(chat, d); }
        else if (front && !editing) { e.preventDefault(); d({ type: 'front', id: null }); }
        // The field keeps the keyboard while the terminal is in front, so Escape there sends it back too.
        else if (termFront && (!editing || t === field.current)) { e.preventDefault(); setTermFront(false); }
        return;
      }
      if (editing || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      if (t?.closest('.ag-front')) return; // the pane in front has the keyboard
      field.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, chat, front, termFront, state.palette, d]);

  useEffect(() => { if (!front) field.current?.focus({ preventScroll: true }); }, [front, comp]);

  return (
    <div className={`agentic c-${comp}${front || shownWin || shownTerm ? ' has-front' : ''}`}>
      <Backdrop />
      <StatusCorner state={state} />
      <aside className="ag-conv" aria-label="Conversation">
        <div className="ag-who">
          <Ring state={ring.ring} size={comp === 'quiet' ? 'large' : 'small'} onClick={() => field.current?.focus()} />
          <div className="ag-name">
            <b>Ankr</b>
            <span className={'ag-state s-' + ring.ring}>{ring.label}</span>
          </div>
          <InboxButton />
          {comp !== 'quiet' && <button className="ag-ghost" title="Start a new conversation" disabled={busy} onClick={() => d({ type: 'agentChat', id: null })}><I.Plus /> New</button>}
        </div>
        {comp === 'quiet' && <div className="ag-greeting">{greeting()}<span>What should we work on?</span></div>}
        {chat && comp !== 'quiet' && <Thread chat={chat} pending={question} />}
        <Field chat={chat} wsId={ws.id} wsName={wsFolder(ws)} question={question} inputRef={field} connected={connected} />
        {comp === 'quiet' && <Starters setDraft={(t) => { if (field.current) { setNativeValue(field.current, t); field.current.focus(); } }} />}
      </aside>
      <section className="ag-stage" aria-label="Stage">
        {front ? <Front pane={front} state={state} wsName={wsFolder(ws)} wsNode={wsNode} />
          : shownWin ? <WindowFront key={shownWin.key} w={shownWin} place={place} onBack={sendBack} />
          : shownTerm ? <TerminalFront item={shownTerm} wsName={wsFolder(ws)} onBack={() => setTermFront(false)} />
          : stageShown.length || stageWins.length ? <Previews items={stageShown} wins={stageWins} chat={chat} onWindow={(w) => bringWindow(w)} onTerminal={bringTerminal} /> : null}
      </section>
      <Shelf state={state} chat={chat} windows={windows} frontWin={frontWin} onWindow={(w) => (frontWin === w.key ? sendBack() : bringWindow(w))} />
    </div>
  );
}

/** Put text in a controlled textarea as if typed, so React's onChange sees it. */
function setNativeValue(el: HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function Starters({ setDraft }: { setDraft: (t: string) => void }) {
  const items = [
    { icon: I.Telescope, label: 'Research a topic', text: '/research ' },
    { icon: I.Branch, label: 'Hand off a task', text: '/spawn ' },
    { icon: I.Memory, label: 'What do you remember?', text: '/memory' },
    { icon: I.Terminal, label: 'Check this node', text: 'What engines and GPUs does this node have, and how busy are they?' },
  ];
  return <div className="ag-starters">{items.map(({ icon: Icon, label, text }) => (
    <button key={label} onClick={() => setDraft(text)}><Icon />{label}</button>
  ))}</div>;
}

function Thread({ chat, pending }: { chat: Pane; pending?: Message['ask'] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef<ReturnType<typeof followBottom> | null>(null);
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    const t = followBottom(scroller.current!, content.current!, setAway);
    follow.current = t;
    return () => { t.disconnect(); follow.current = null; };
  }, [chat.id]);
  const items = useMemo(() => threadItems(chat.messages), [chat.messages]);
  return (
    <div className="ag-thread" ref={scroller}>
      <div ref={content}>
        {items.map((it) => {
          switch (it.kind) {
            case 'user': return <div key={it.m.id} className="ag-line you"><label>You</label><p>{it.m.text}</p></div>;
            case 'system': return <div key={it.m.id} className="ag-line sys">{it.m.text}</div>;
            case 'ask': return it.m.ask === pending ? null : <QuestionCard key={it.m.id} q={it.m.ask!} />;
            case 'agent': return <AgentLine key={it.m.id} m={it.m} />;
            case 'steps': return <ol key={it.key} className="ag-steps">{it.steps.map((m) => <StepRow key={m.id} m={m} chatId={chat.id} ws={chat.ws} />)}</ol>;
          }
        })}
        {chat.status === 'queued' && <div className="ag-line sys"><span className="spin" /> Queued {chat.note && chat.note !== 'sending' ? '· ' + chat.note : ''}</div>}
      </div>
      {away && <button className="ag-latest" onClick={() => follow.current?.jump()}>↓ latest</button>}
    </div>
  );
}

const AgentLine = memo(function AgentLine({ m }: { m: Message }) {
  const html = useMemo(() => md(m.text, !m.streaming), [m.text, m.streaming]);
  return (
    <div className={'ag-line agent' + (m.streaming ? ' streaming' : '')}>
      <label>Ankr{m.outreach ? <span title="Ankr started this on its own"> · reached out · {m.outreach}</span> : null}{m.by?.model && !m.streaming ? <span title={'on ' + m.by.engine}> · {m.by.model}</span> : null}</label>
      {m.reasoning && !m.text && m.streaming && <div className="ag-thinking">Thinking · {m.reasoning.split(/\s+/).length} words</div>}
      {m.reasoning && (m.text || !m.streaming) && <details className="ag-reason"><summary>Thought for {m.reasoning.split(/\s+/).length} words</summary><div>{m.reasoning}</div></details>}
      {m.text && <div className="md" dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
});

// The chat's id and workspace, not the chat: the chat is a new object on every streamed token, and
// every step row of the thread would render again with it.
const StepRow = memo(function StepRow({ m, chatId, ws }: { m: Message; chatId: string; ws: string }) {
  const d = useDispatch();
  const [open, setOpen] = useState(false);
  const t = m.tool!;
  const step = describeStep(t);
  const running = t.state === 'running';
  const firstLine = (s?: string) => s?.split('\n').find((l) => l.trim())?.trim() ?? '';
  const wrote = t.state === 'done' && /^(write_file|publish_report|edit_file|apply_patch)$/.test(t.name) ? t.result?.match(/wrote (\S+)/)?.[1] : undefined;
  const live = running ? firstLine(t.live?.split('\n').reverse().join('\n')) : '';
  const detail = running ? t.live : t.result;
  return (
    <li className={'ag-step ' + t.state}>
      <span className="ag-tick">{running ? <span className="spin" /> : t.state === 'error' ? <I.Close /> : t.state === 'unknown' ? '?' : <I.Check />}</span>
      <AppMark app={step.app} />
      <button className="ag-step-text" onClick={() => detail && setOpen(!open)} aria-expanded={open} disabled={!detail}>
        <span className="ag-step-app">{step.app}</span> · {step.action}{step.target && <span className="ag-step-target"> {step.target}</span>}
      </button>
      {m.subRunId && <button className="ag-step-link" onClick={() => void openSubagent(d, chatId, m.subRunId!, step.target)}>watch</button>}
      {wrote && <button className="ag-step-link" onClick={() => d({ type: 'openArtifacts', ws, file: wrote, target: chatId })}>open</button>}
      {t.ms != null && !running && t.ms >= 1000 && <span className="ag-step-ms">{(t.ms / 1000).toFixed(1)}s</span>}
      {!open && running && live && <div className="ag-step-out">{live}</div>}
      {!open && t.state === 'error' && <div className="ag-step-out err">{firstLine(t.result)}</div>}
      {!open && t.state === 'unknown' && <div className="ag-step-out">Outcome unknown. It may have run.</div>}
      {open && detail && <pre className="ag-step-detail">{detail}</pre>}
    </li>
  );
});

function Field({ chat, wsId, wsName, question, inputRef, connected }: {
  chat?: Pane; wsId: string; wsName: string; question?: Message['ask']; inputRef: React.RefObject<HTMLTextAreaElement | null>; connected: boolean;
}) {
  const d = useDispatch();
  const [fresh, setFresh] = useState(''); // the draft before a conversation exists
  const [answering, setAnswering] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const busy = !!chat && isBusy(chat.status);
  const reply: Reply = question?.draft ?? { text: '', choices: [], multiple: !!question?.multiSelect };
  const value = question ? reply.text : chat ? chat.draft : fresh;
  const editAnswer = (patch: Partial<Reply>) => { if (question && chat) d({ type: 'draftAnswer', pane: chat.id, runId: question.runId, id: question.id, draft: { ...reply, ...patch } }); };
  const setValue = (v: string) => {
    setSelected(0);
    if (question) editAnswer({ text: v });
    else if (chat) d({ type: 'patchPane', id: chat.id, patch: { draft: v } });
    else setFresh(v);
  };
  // Dictation: each finished utterance is added to the field, to edit and send (never sent by itself).
  const dictation = useDictation(chat?.node, (text) => setValue(value.trim() ? `${value.replace(/\s*$/, '')} ${text}` : text), true,
    (text) => sendText(value.trim() ? `${value.trim()} ${text}` : text, true));

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [value, inputRef]);

  const answer = async (text: string) => {
    if (!question || answering) return;
    setAnswering(true); setFailed(false);
    const ok = await answerQuestion(question.runId, question.id, text);
    setAnswering(false);
    if (!ok) setFailed(true);
    inputRef.current?.focus({ preventScroll: true });
  };

  const send = () => sendText(value);
  function sendText(raw: string, spoken = false) {
    const text = raw.trim();
    if ((!text && !reply.choices.length) || answering || !connected) return;
    if (question) {
      const choices = reply.choices.map((c) => '- ' + c).join('\n');
      void answer(choices ? choices + (text ? '\n\n' + text : '') : text);
      return;
    }
    if (busy && !chat?.runId) return;
    let pane = chat;
    if (!pane) {
      pane = makePane({ ws: wsId, title: autoTitle(text) });
      d({ type: 'addPanes', panes: [pane], focus: true });
      d({ type: 'agentChat', id: pane.id });
      setFresh('');
    }
    d({ type: 'pushMsg', pane: pane.id, msg: { id: uid('m'), role: 'user', text, ts: Date.now() } });
    const title = pane.title === 'New chat' ? autoTitle(text) : pane.title;
    d({ type: 'patchPane', id: pane.id, patch: { draft: '', title } });
    if (spoken) markSpoken(pane.id);
    if (busy && !isMemoryCommand(text)) steer(d, pane, text, wsName);
    else run(d, { ...pane, title }, text, wsName);
  }

  const suggestions = !question && value.startsWith('/') && !value.includes(' ') ? COMMANDS.filter((c) => c.cmd.startsWith(value)) : [];
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (suggestions.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setSelected((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (suggestions.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && suggestions[selected]?.cmd !== value))) {
      e.preventDefault();
      setValue((suggestions[selected] ?? suggestions[0]).cmd + ' ');
    } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="ag-field-wrap">
      {/* A question waits at the thread's end, where the step that asked it is. */}
      {question && chat && <div className="ag-consent">
        <QuestionCard key={question.runId + ':' + question.id} q={question} controls={{ reply, editAnswer, answer, send, sending: answering, failed }} />
      </div>}
      {suggestions.length > 0 && <div className="ag-suggest">{suggestions.map((s, i) => (
        <button key={s.cmd} className={i === selected ? 'active' : ''} onMouseDown={(e) => e.preventDefault()} onMouseMove={() => setSelected(i)} onClick={() => setValue(s.cmd + ' ')}>
          <code>{s.cmd}</code><span>{s.hint}</span>
        </button>
      ))}</div>}
      <div className={'ag-field' + (busy ? ' busy' : '')}>
        <DictationLine s={dictation} />
        <textarea ref={inputRef} rows={1} value={value} readOnly={!!question && answering}
          aria-label={question ? 'Answer Ankr' : 'Ask Ankr'}
          placeholder={!connected ? 'Node offline. Your draft is kept.' : question ? 'Type your answer…' : busy ? 'Add direction, or press Esc to stop…' : 'Ask Ankr anything…'}
          onChange={(e) => setValue(e.target.value)} onKeyDown={onKey} />
        <MicButton s={dictation} />
        {busy && chat?.runId && !value.trim()
          ? <button className="ag-send stop" title="Stop (Esc)" onClick={() => stop(chat, d)}><span className="stop-sq" /></button>
          : <button className="ag-send" title={question ? 'Answer (Enter)' : busy ? 'Send direction (Enter)' : 'Send (Enter)'} onClick={send}
              disabled={!connected || answering || (!value.trim() && !reply.choices.length)}><I.ArrowUp width={17} height={17} /></button>}
      </div>
    </div>
  );
}

function Previews({ items, wins, chat, onWindow, onTerminal }: { items: StageItem[]; wins: DesktopWindow[]; chat?: Pane; onWindow: (w: DesktopWindow) => void; onTerminal: () => void }) {
  const cards = [
    ...(chat ? items.map((it) => (large: boolean) => <Preview key={it.key} item={it} chat={chat} large={large} onTerminal={onTerminal} />) : []),
    ...wins.map((w) => (large: boolean) => <WindowPreview key={w.key} w={w} large={large} onOpen={() => onWindow(w)} />),
  ];
  const [lead, ...rest] = cards;
  if (!lead) return null;
  return (
    <div className="ag-previews">
      {lead(true)}
      {rest.length > 0 && <div className="ag-preview-row">{rest.map((c) => c(false))}</div>}
    </div>
  );
}

/** A real window, live: the window system's own picture of it, a second at a time. */
function WindowPreview({ w, large, onOpen }: { w: DesktopWindow; large?: boolean; onOpen: () => void }) {
  const url = useWindowShot(w, large ? 960 : 360, large ? 700 : 1500);
  return (
    <button className={'ag-preview ag-win' + (large ? ' large' : '')} onClick={onOpen} title={w.title}>
      <div className="ag-preview-screen" style={{ aspectRatio: w.w && w.h ? `${w.w} / ${w.h}` : undefined }}>
        {url ? <img src={url} alt="" draggable={false} /> : <div className="ag-preview-file"><I.Monitor width={28} height={28} /></div>}
      </div>
      <div className="ag-preview-cap"><span className="ag-app" style={{ '--ah': 210, width: 20, height: 20 } as React.CSSProperties}><I.Monitor width={12} height={12} /></span>
        <span className="ag-preview-title">{appName(w)}<span className="ag-win-title"> · {w.title}</span></span></div>
    </button>
  );
}

/** A real window in front: moved onto the stage's frame, so it sits inside Ankr; brought up there
 *  when the user picked it (or the agent opened it while the user wasn't typing). Its live picture
 *  fills the frame too: it shows whenever the real window is behind Ankr (the user clicked back into
 *  the conversation), and on its own when the window could not be moved (it is then not raised:
 *  at its own size it would cover Ankr). A click on the frame brings the real one up to use. */
function WindowFront({ w, place, onBack }: { w: DesktopWindow; place: { n: number; activate: boolean; ref?: string }; onBack: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const url = useWindowShot(w, 1280, 700);
  const latest = useRef(w);
  latest.current = w;
  const put = async (activate: boolean, ref?: string) => {
    const el = frame.current;
    if (!el) { if (ref) answerPresent(ref, false, 'the stage is not shown'); return; }
    const r = await stageWindow(latest.current, el, activate);
    setError(r.ok ? undefined : r.error);
    if (ref) answerPresent(ref, r.ok, r.error);
  };
  // Placed when it comes in front and on every ask after (the agent's or the user's).
  useLayoutEffect(() => { void put(place.activate, place.ref); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [w.key, place.n]);
  // And again when the frame changes size (the window, Ankr's fullscreen coming), without raising it.
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    let t: ReturnType<typeof setTimeout>;
    let first = true;
    const ro = new ResizeObserver(() => { if (first) { first = false; return; } clearTimeout(t); t = setTimeout(() => void put(false), 250); });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w.key]);
  return (
    <div className="ag-front">
      <div className="ag-front-cap">
        <I.Monitor /><span>{appName(w)} · {w.title}</span>
        <button className="ag-ghost" title="Bring the real window up here, to use it yourself" onClick={() => void put(true)}>Use it</button>
        <button className="ag-ghost" title="Send it back to the shelf" onClick={onBack}><I.Minimize /> Back</button>
      </div>
      <div className="ag-front-body ag-window-slot" ref={frame} onClick={() => void put(true)} title={`${appName(w)}: click to use it here`}>
        {url ? <img className="ag-window-live" src={url} alt="" draggable={false} />
          : <div className="ag-window-note">{appName(w)} is coming onto the stage…</div>}
        {error && <div className="ag-window-note err">{appName(w)} could not be moved onto the stage ({error}), so it stays where it is and this is its live picture. Ankr can still work in it.</div>}
      </div>
    </div>
  );
}

/** The screen as it was when Agentic Mode came, stepped back; the night sky without a desktop. */
function Backdrop() {
  const shot = useBackdrop();
  return (
    <div className={'ag-backdrop' + (shot ? ' has-shot' : '')} aria-hidden>
      {shot && <img className="ag-backdrop-shot" src={shot} alt="" />}
      <i /><i /><i />
    </div>
  );
}

/** The turn's commands as a terminal's scrollback, the newest at the bottom. `full` is the view in
 *  front: everything, selectable, scrollable; otherwise the end of it, pinned to the newest line. */
function Terminal({ entries, full, large }: { entries: TermEntry[]; full?: boolean; large?: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const shown = full ? entries : entries.slice(large ? -12 : -3);
  const cap = full ? Infinity : large ? 4000 : 600;
  useLayoutEffect(() => {
    const t = el.current;
    if (!t) return;
    if (stick.current) t.scrollTop = t.scrollHeight;
    t.classList.toggle('clipped', t.scrollTop > 0); // older lines above: fade them out at the top
  });
  return (
    <div className={'ag-term' + (full ? ' full' : '')} ref={el}
      onScroll={full ? (e) => { const t = e.currentTarget; stick.current = t.scrollHeight - t.scrollTop - t.clientHeight < 24; } : undefined}>
      {shown.map((e) => {
        const out = e.output.length > cap ? '…' + e.output.slice(-cap) : e.output;
        const failed = !e.running && e.code !== undefined && e.code !== '0';
        return (
          <div key={e.id} className={'ag-term-cmd' + (failed ? ' failed' : '') + (e.running ? ' running' : '')}>
            <div className="ag-term-line">
              <span className="ag-term-ps">{e.prompt}</span>
              <span className="ag-term-text">{e.command}</span>
              {failed && <span className="ag-term-exit">{e.code === 'error' ? 'failed' : 'exit ' + e.code}</span>}
              {!e.running && e.ms != null && e.ms >= 1000 && <span className="ag-term-ms">{(e.ms / 1000).toFixed(1)}s</span>}
            </div>
            {(out || e.running) && <div className="ag-term-out">{out}{e.running && <span className="ag-term-cursor" />}</div>}
          </div>
        );
      })}
    </div>
  );
}

function TerminalFront({ item, wsName, onBack }: { item: Extract<StageItem, { kind: 'terminal' }>; wsName: string; onBack: () => void }) {
  return (
    <div className="ag-front">
      <div className="ag-front-cap">
        <I.Terminal /><span>Terminal<span className="ag-win-title"> · {wsName} · {item.entries.length} command{item.entries.length === 1 ? '' : 's'}</span></span>
        <button className="ag-ghost" title="Send it back (Esc)" onClick={onBack}><I.Minimize /> Back</button>
      </div>
      <div className="ag-front-body ag-term-body"><Terminal entries={item.entries} full /></div>
    </div>
  );
}

function Preview({ item, chat, large, onTerminal }: { item: StageItem; chat: Pane; large?: boolean; onTerminal: () => void }) {
  const d = useDispatch();
  const open = () => {
    if (item.kind === 'worker') {
      if (item.paneId) d({ type: 'front', id: item.paneId });
      else void openSubagent(d, chat.id, item.key.slice(2), item.title);
    } else if (item.kind === 'file') d({ type: 'openArtifacts', ws: chat.ws, file: item.path, target: chat.id });
    else if (item.kind === 'pane') d({ type: 'front', id: item.paneId });
    else if (item.kind === 'terminal') onTerminal();
  };
  const app: StepApp = item.kind === 'worker' ? 'Workers' : item.kind === 'file' ? 'Files' : item.kind === 'terminal' ? 'Terminal' : 'Reports';
  const lastFailed = item.kind === 'terminal' && (() => { const e = item.entries[item.entries.length - 1]; return !e.running && e.code !== undefined && e.code !== '0'; })();
  const state = item.kind === 'worker' ? item.status : item.kind === 'terminal' ? (item.running ? 'running' : lastFailed ? 'failed' : 'done') : item.kind === 'pane' && item.busy ? 'running' : 'done';
  return (
    <button className={'ag-preview' + (large ? ' large' : '') + ' p-' + state + (item.kind === 'terminal' ? ' p-term' : '')} onClick={open}>
      <div className="ag-preview-screen">
        {item.kind === 'worker' && <>
          <div className="ag-preview-doing">{item.doing}</div>
          {large && item.steps.length > 0 && <ol className="ag-preview-steps">{item.steps.map((s, i) => (
            <li key={i} className={s.state}>{s.state === 'running' ? <span className="spin" /> : s.state === 'error' ? <I.Close /> : <I.Check />}{s.text}</li>
          ))}</ol>}
          {item.tail && <pre>{item.tail}</pre>}
        </>}
        {item.kind === 'file' && <div className="ag-preview-file"><I.Doc width={large ? 40 : 26} height={large ? 40 : 26} /><span>{item.path}</span></div>}
        {item.kind === 'terminal' && <Terminal entries={item.entries} large={large} />}
        {item.kind === 'pane' && <div className="ag-preview-file"><I.Doc width={large ? 40 : 26} height={large ? 40 : 26} /><span>{item.busy ? 'Writing…' : 'Report'}</span></div>}
      </div>
      <div className="ag-preview-cap">
        <AppMark app={app} size={20} />
        <span className="ag-preview-title">{item.title}</span>
        <span className="ag-preview-state">
          {state === 'running' || state === 'queued' ? <span className="spin" /> : state === 'failed' ? <I.Close /> : <I.Check />}
          {item.kind === 'file' && <em>{item.action}</em>}
          {item.kind === 'terminal' && <em>{item.entries.length} command{item.entries.length === 1 ? '' : 's'}</em>}
        </span>
      </div>
    </button>
  );
}

function Front({ pane, state, wsName, wsNode }: { pane: Pane; state: State; wsName: string; wsNode?: string }) {
  const d = useDispatch();
  const parent = pane.parentId ? state.panes[pane.parentId] : undefined;
  const Icon = KIND_ICON[pane.kind];
  return (
    <div className="ag-front">
      <div className="ag-front-cap">
        <Icon /><span>{pane.title}</span>
        <button className="ag-ghost" title="Send it back to the shelf (Esc)" onClick={() => d({ type: 'front', id: null })}><I.Minimize /> Back</button>
      </div>
      <div className="ag-front-body">
        <PaneBody pane={pane} parentTitle={parent?.title} parentBusy={!!parent?.runId} focused maximized={false} wsName={wsName} wsNode={wsNode} />
      </div>
    </div>
  );
}

function Shelf({ state, chat, windows, frontWin, onWindow }: { state: State; chat?: Pane; windows: DesktopWindow[]; frontWin: string | null; onWindow: (w: DesktopWindow) => void }) {
  const d = useDispatch();
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const panes = shelfPanes(state, ws);
  // Nothing to show but the conversation itself, before it has started.
  const labels = windowLabels(windows);
  const onlyEmptyChat = panes.length === 1 && panes[0].id === chat?.id && !chat.messages.length;
  if ((!panes.length || onlyEmptyChat) && !windows.length) return null;
  return (
    <nav className="ag-shelf" aria-label="Open">
      {!onlyEmptyChat && panes.map((p) => {
        const Icon = p.parentId && p.kind === 'chat' ? I.Branch : KIND_ICON[p.kind];
        const current = p.id === chat?.id || p.id === ws.front;
        const conversation = p.kind === 'chat' && !p.parentId;
        return (
          <button key={p.id} className={'ag-pill' + (current ? ' on' : '')} aria-pressed={current} title={p.title}
            onClick={() => conversation ? d({ type: 'agentChat', id: p.id }) : d({ type: 'front', id: ws.front === p.id ? null : p.id })}>
            <Icon /><span>{p.title}</span>{isBusy(p.status) && <i className={'ag-dot s-' + p.status} />}
          </button>
        );
      })}
      {windows.length > 0 && panes.length > 0 && !onlyEmptyChat && <span className="ag-shelf-sep" aria-hidden />}
      {windows.map((w) => (
        <button key={w.key} className={'ag-pill win' + (frontWin === w.key ? ' on' : '')} aria-pressed={frontWin === w.key} title={w.title} onClick={() => onWindow(w)}>
          <I.Monitor /><span>{labels.get(w.key)}</span>
        </button>
      ))}
    </nav>
  );
}

function StatusCorner({ state }: { state: State }) {
  const d = useDispatch();
  const nodes = useNodes();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(t); }, []);
  const online = nodes.filter((n) => n.state === 'online' && n.snap);
  const engines = online.flatMap((n) => n.snap!.engines).filter((e) => e.state === 'up').length;
  const active = Object.values(state.panes).filter((p) => p.kind === 'chat' && isBusy(p.status)).length;
  const date = now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const time = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="ag-status">
      <span className="ag-clock">{date} · {time}</span>
      {active > 0 && <span className="ag-chip" title="Agents working">{active} working</span>}
      <button className="ag-chip" onClick={() => openResources(d, state)} title="Nodes and engines (Alt+R)">
        <span className={'status-dot ' + (online.length ? 'ok' : 'off')} />
        {online.length ? (engines ? `${engines} engine${engines === 1 ? '' : 's'}` : 'no engine') : 'offline'}
      </button>
      <button className="ag-chip" onClick={() => d({ type: 'palette', open: true })} title="Search or run a command (Ctrl+K)"><I.Search /></button>
      <button className="ag-desktop" onClick={() => d({ type: 'mode', mode: 'desktop' })} title="Desktop Mode (Super+A or Alt+A)"><I.Monitor /> Desktop</button>
    </div>
  );
}
