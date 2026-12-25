import { DictationLine, MicButton, useDictation } from './Dictation';
import { markSpoken } from '../lib/voice';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, uid, isBusy, keyboardHeld, type Pane, type Message, type Question } from '../lib/store';
import { answerQuestion, useConnected } from '../lib/nodes';
import { followBottom } from '../lib/followBottom';
import { md } from '../lib/markdown';
import { onMemoryNotice, type MemoryNotice } from '../lib/memoryNotice';
import { run, stop, steer, isMemoryCommand, openSubagent, promoteWorker } from '../lib/agent';
import { PaneHeader } from './PaneHeader';
import { RunActivity } from './RunActivity';
import * as I from './Icons';

export const COMMANDS = [
  { cmd: '/research', hint: 'fan out subagents and compile a report' },
  { cmd: '/spawn', hint: 'hand a task to a single subagent' },
  { cmd: '/report', hint: 'alias for /research' },
  { cmd: '/memory', hint: 'show what long-term memory holds' },
  { cmd: '/compact', hint: 'summarize this chat\'s older messages now' },
  { cmd: '/dream', hint: 'fold recent conversations into memory now' },
  { cmd: '/dream-log', hint: 'show the latest memory change (or /dream-log <version>)' },
  { cmd: '/dream-restore', hint: 'list memory versions, or undo one: /dream-restore <version>' },
  { cmd: '/dream-prompt', hint: 'show Dream\'s instructions (/dream-prompt init to customize)' },
];

/** A chat's title from its first message: the first sentence, cut at a word boundary. */
export function autoTitle(text: string) {
  const line = text.replace(/^\/\w+\s*/, '').split('\n').find((l) => l.trim())?.trim() ?? '';
  const sentence = line.match(/^.{8,60}?[.?!](?=\s|$)/)?.[0].replace(/[.]$/, '') ?? line;
  if (sentence.length <= 44) return sentence || 'Chat';
  const cut = sentence.slice(0, 44);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : 44)}…`;
}

interface Props { pane: Pane; parentTitle?: string; parentBusy?: boolean; focused: boolean; maximized: boolean; wsName?: string }

export function ChatPane({ pane, parentTitle, parentBusy, focused, maximized, wsName }: Props) {
  const d = useDispatch();
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const pointerFocus = useRef(false);
  const transcript = useRef<HTMLDivElement>(null);
  const follow = useRef<ReturnType<typeof followBottom> | null>(null);
  const busy = isBusy(pane.status);
  const connected = useConnected(pane.node);
  const [offline, setOffline] = useState(false);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [answerError, setAnswerError] = useState<string>();
  const question = useMemo(() => {
    for (let i = pane.messages.length - 1; i >= 0; i--) {
      const q = pane.messages[i].ask;
      if (q && q.answer === undefined && !q.expired) return q;
    }
  }, [pane.messages]);
  const reply = question?.draft ?? { text: '', choices: [], multiple: !!question?.multiSelect };
  const value = question ? reply.text : pane.draft;
  const editAnswer = (patch: Partial<Reply>) => {
    if (question) d({ type: 'draftAnswer', pane: pane.id, runId: question.runId, id: question.id, draft: { ...reply, ...patch } });
  };
  const groups = useMemo(() => messageGroups(pane.messages), [pane.messages]);
  const welcome = !pane.messages.length && !busy && !pane.parentId;
  useEffect(() => { if (connected) setOffline(false); }, [connected]);
  const finishedWorker = pane.parentId && !pane.runId && !busy;
  const report = finishedWorker && pane.activity?.find(row => row.id === pane.viewRun && row.ended && row.result);

  const [away, setAway] = useState(false);
  const repin = () => follow.current?.jump();
  useLayoutEffect(() => {
    const tracker = followBottom(scroller.current!, transcript.current!, setAway);
    follow.current = tracker;
    return () => { tracker.disconnect(); follow.current = null; };
  }, []);

  useEffect(() => {
    // Keyboard and sidebar navigation can focus immediately. For a mouse press,
    // wait for the click so dragging to select text keeps the selection intact.
    if (focused && !pointerFocus.current && !keyboardHeld()) input.current?.focus({ preventScroll: true });
    pointerFocus.current = false;
  }, [focused]);

  const focusComposer = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || e.detail > 1 || e.defaultPrevented || !window.getSelection()?.isCollapsed) return;
    const target = e.target as Element;
    if (target.closest('a, button, input, textarea, select, label, summary, [contenteditable], [role="button"], [tabindex]')) return;
    input.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 220) + 'px';
    };
    fit();
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (width !== el.clientWidth) { width = el.clientWidth; fit(); }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [value, finishedWorker]);

  const draft = (value: string) => {
    setSelected(0);
    setDismissed(false);
    d({ type: 'patchPane', id: pane.id, patch: { draft: value } });
  };
  // Dictation: each finished utterance is added to what is in the composer (never sent by itself).
  const appendSpoken = (text: string) => {
    const cur = question ? reply.text : pane.draft;
    const next = cur.trim() ? `${cur.replace(/\s*$/, '')} ${text}` : text;
    if (question) editAnswer({ text: next }); else draft(next);
  };
  const talked = (text: string) => {
    const cur = question ? reply.text : pane.draft;
    sendText(cur.trim() ? `${cur.trim()} ${text}` : text, true);
  };
  const dictation = useDictation(pane.node, appendSpoken, focused && !finishedWorker, talked);
  const insert = (cmd: string) => {
    draft(cmd + ' ' + pane.draft.replace(/^\/[^\s]*\s*/, ''));
    input.current?.focus();
  };
  const answer = async (text: string) => {
    if (!question || answering) return;
    // The choice button disappears on success. Keep typing in this pane when it does.
    input.current?.focus({ preventScroll: true });
    setAnswering(true);
    setAnswerError(undefined);
    const ok = await answerQuestion(question.runId, question.id, text);
    setAnswering(false);
    if (!ok) setAnswerError(question.runId + ':' + question.id);
  };

  const send = () => sendText(value);
  function sendText(raw: string, spoken = false) {
    const text = raw.trim();
    if ((!text && !reply.choices.length) || answering) return;
    if (!connected) { setOffline(true); return; }
    if (question) {
      const choices = reply.choices.map(choice => '- ' + choice).join('\n');
      void answer(choices ? choices + (text ? '\n\n' + text : '') : text);
      return;
    }
    // Busy with a real run: the message steers it instead of waiting for it to finish.
    if (busy && !pane.runId) return;
    repin();
    d({ type: 'pushMsg', pane: pane.id, msg: { id: uid('m'), role: 'user', text, ts: Date.now() } });
    const title = pane.title === 'New chat' ? autoTitle(text) : pane.title;
    d({ type: 'patchPane', id: pane.id, patch: { draft: '', title } });
    // Memory commands go to the node even mid-run; anything else steers the running agent.
    if (spoken) markSpoken(pane.id);
    if (busy && !isMemoryCommand(text)) steer(d, pane, text, wsName);
    else run(d, { ...pane, title }, text, wsName);
  }

  const suggestions = useMemo(
    () => (!question && !dismissed && pane.draft.startsWith('/') && !pane.draft.includes(' ') ? COMMANDS.filter((c) => c.cmd.startsWith(pane.draft)) : []),
    [pane.draft, question, dismissed],
  );

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.altKey) return;
    if (suggestions.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setSelected(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (suggestions.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && suggestions[selected]?.cmd !== pane.draft))) {
      e.preventDefault();
      insert((suggestions[selected] ?? suggestions[0]).cmd);
    } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') {
      if (suggestions.length) setDismissed(true);
      else input.current?.blur();
    }
  };

  return (
    <section
      className={`pane chat${welcome ? ' welcome' : ''} ${pane.parentId ? 'sub' : 'pilot'}${focused ? ' focused' : ''}${busy ? ' busy' : ''}`}
      style={{ '--h': pane.hue } as React.CSSProperties}
      data-pane={pane.id}
      onMouseDown={() => {
        if (!focused) {
          pointerFocus.current = true;
          d({ type: 'focus', id: pane.id });
        }
      }}
      onClick={focusComposer}
    >
      <PaneHeader pane={question ? { ...pane, status: 'asking', note: undefined } : pane} parentTitle={parentTitle} maximized={maximized} />
      <RunActivity pane={pane} />
      <MemoryPopup paneId={pane.id} />
      <div className="messages" ref={scroller}>
        <div className="transcript" ref={transcript}>
          {welcome && <div className="welcome-title"><I.Anchor width={27} height={27} />What are we working on?</div>}
          {groups.map(group => {
            const first = group[0];
            if (first.ask) return first.ask === question ? null : <QuestionCard key={first.id} q={first.ask} />;
            const items = group.map(m => <MessageView key={m.id} m={m} paneId={pane.id} ws={pane.ws} />);
            return group.length === 1 ? items[0] : <details key={first.id} className="tool-group">
              <summary>{toolSummary(group)}</summary>{items}
            </details>;
          })}
          {pane.status === 'thinking' && pane.note === 'reasoning' && <div className="thinking"><span /><span /><span /></div>}
          {pane.status === 'waiting' && <div className="waiting"><I.Branch /> {pane.note}</div>}
          {pane.status === 'queued' && <div className="waiting queued"><span className="spin" /> queued {pane.note}</div>}
        </div>
        {away && <div className="jump-anchor">
          <button className="jump-bottom" title="Jump to the latest and follow it" onClick={repin}>↓ latest</button>
        </div>}
      </div>
      {question && <QuestionCard key={question.runId + ':' + question.id} q={question}
        controls={{ reply, editAnswer, answer, send, sending: answering, failed: answerError === question.runId + ':' + question.id }} />}
      {offline && !connected && <div role="status" className="offline-warning">Node offline. Draft kept. <button onClick={() => setOffline(false)}>Dismiss</button></div>}
      {finishedWorker ? <div className="composer run-actions">
        <button onClick={() => d({ type: 'focus', id: pane.parentId! })}>Back to parent</button>
        {report && <>
          {!parentBusy && <button onClick={() => {
            d({ type: 'activity', pane: pane.parentId!, row: report });
            d({ type: 'patchPane', id: pane.parentId!, patch: { resumeWorker: report.id } });
            d({ type: 'focus', id: pane.parentId! });
          }}>Follow up in parent</button>}
          <button onClick={() => promoteWorker(d, pane, report)}>New chat from report</button>
        </>}
      </div> : <div className="composer">
        <DictationLine s={dictation} />
        {suggestions.length > 0 && (
          <div className="suggest">
            {suggestions.map((s, i) => (
              <button type="button" key={s.cmd} className={'suggest-row' + (i === selected ? ' active' : '')}
                ref={i === selected ? el => { if (el) el.scrollIntoView({ block: 'nearest' }); } : undefined}
                onMouseDown={e => e.preventDefault()} onMouseMove={() => setSelected(i)} onClick={() => insert(s.cmd)}>
                <code>{s.cmd}</code><span>{s.hint}</span>{i === selected && <kbd>Tab</kbd>}
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={input}
          rows={1}
          value={value}
          readOnly={!!question && answering}
          aria-label={question ? 'Answer the agent' : 'Message'}
          placeholder={question ? (reply.choices.length ? 'Add a note (optional)…' : 'Type your answer…') : busy ? 'Add direction…' : 'Message Ankr…'}
          onChange={e => question ? editAnswer({ text: e.target.value }) : draft(e.target.value)}
          onKeyDown={onKey}
          onFocus={() => !focused && d({ type: 'focus', id: pane.id })}
        />
        {!question && !pane.draft && !busy && <button className="slash-trigger" title="Commands (/)" onClick={() => { draft('/'); input.current?.focus(); }}>/</button>}
        <MicButton s={dictation} />
        {busy && pane.runId && <button className="send stop" onClick={() => stop(pane, d)} title="Stop this agent and its subagents"><span className="stop-sq" /></button>}
        {question ? <button className="btn primary answer-send" onMouseDown={e => e.preventDefault()} onClick={send}
          disabled={answering || (!value.trim() && !reply.choices.length)} title="Submit answer (Enter)">
          {reply.choices.length ? 'Submit (' + reply.choices.length + ')' : 'Answer'}
        </button> : (!busy || !!value.trim()) && <button className="send" onClick={send} disabled={!value.trim() || (busy && !pane.runId)} title={busy ? 'Send direction (Enter)' : 'Send (Enter)'}><I.ArrowUp width={17} height={17} /></button>}
      </div>}
      {welcome && <div className="starters">
        <button onClick={() => insert('/research')}><I.Telescope />Research</button>
        <button onClick={() => insert('/spawn')}><I.Branch />Delegate</button>
        <button onClick={() => d({ type: 'openArtifacts', ws: pane.ws, target: pane.id })}><I.Folder />Browse files</button>
      </div>}
    </section>
  );
}

function MemoryPopup({ paneId }: { paneId: string }) {
  const [notice, setNotice] = useState<MemoryNotice>();
  useEffect(() => onMemoryNotice(paneId, next => {
    // A verification read immediately after a save should leave its confirmation visible.
    setNotice(prev => next.label === 'From memory' && prev && prev.label !== next.label ? prev : next);
  }), [paneId]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4200);
    return () => clearTimeout(timer);
  }, [notice]);
  return <div className="memory-popup" role="status" aria-atomic="true">
    {notice && <div className="memory-note">
      <I.Memory width={16} height={16} />
      <div><strong>{notice.label}</strong><span>{notice.detail}</span></div>
    </div>}
  </div>;
}

/** Memoized: while one message streams, the others in the pane don't re-render (or re-parse markdown). */
const MessageView = memo(function MessageView({ m, paneId, ws }: { m: Message; paneId: string; ws: string }) {
  const d = useDispatch();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const html = useMemo(() => (m.tool || m.role !== 'agent' ? '' : md(m.text, !m.streaming)), [m.text, m.tool, m.role, m.streaming]);
  if (m.tool) {
    const t = m.tool;
    const running = t.state === 'running';
    // A running command can be opened to watch its output live; a finished call shows its result.
    const canOpen = running ? t.live !== undefined || LIVE_TOOLS.has(t.name) : !!t.result;
    const lastLine = running && t.live ? t.live.split('\n').reverse().find((l) => l.trim()) ?? '' : '';
    return (
      <div tabIndex={canOpen ? 0 : undefined} onKeyDown={e => { if (canOpen && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(!open); } }} className={`tool ${t.state}${canOpen ? ' openable' : ''}`} onClick={() => canOpen && setOpen(!open)}>
        <span className="tool-ico">{running ? <span className="spin" /> : t.state === 'unknown' ? '?' : t.state === 'error' ? <I.Close /> : <I.Check />}</span>
        <span className="tool-name">{t.name}</span>
        <span className="tool-arg">{t.arg}</span>
        {running && !open && lastLine && <span className="tool-res live">{lastLine}</span>}
        {!running && !open && <span className="tool-res">{t.result?.split('\n').find((l) => l.trim()) ?? ''}</span>}
        {m.subRunId && (
          <button className="tool-open" title="Open this subagent's conversation" onClick={(e) => { e.stopPropagation(); void openSubagent(d, paneId, m.subRunId!, t.arg); }}>conversation ↗</button>
        )}
        {t.state === 'done' && (t.name === 'write_file' || t.name === 'publish_report') && /wrote (\S+)/.test(t.result ?? '') && (
          <button className="tool-open" onClick={(e) => { e.stopPropagation(); d({ type: 'openArtifacts', ws, file: t.result!.match(/wrote (\S+)/)![1], target: paneId }); }}>open ↗</button>
        )}
        {t.ms != null && <span className="tool-ms">{t.ms < 1000 ? `${t.ms}ms` : `${(t.ms / 1000).toFixed(1)}s`}</span>}
        {open && (running
          ? <LiveOutput className="tool-detail live" onClick={e => e.stopPropagation()}>{t.live || 'Waiting for output…'}</LiveOutput>
          : <div className="tool-detail">{t.result}</div>)}
      </div>
    );
  }
  if (m.role === 'system') return <div className="sys">{m.text}</div>;
  if (m.role === 'user') return <div className="msg user"><div className="bubble">{m.text}</div></div>;
  return (
    <div className={`msg agent${m.streaming ? ' streaming' : ''}${m.outreach ? ' outreach' : ''}`}>
      {m.outreach && (
        <div className="msg-outreach" title="Ankr started this on its own. Reply to continue the conversation.">
          <I.Bell /> Ankr reached out · {m.outreach} · {new Date(m.ts).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
        </div>
      )}
      {m.reasoning && (
        <details className="reasoning" open={m.streaming && !m.text}>
          <summary>Reasoning · {m.reasoning.split(/\s+/).length} words</summary>
          {m.streaming && !m.text ? <LiveOutput>{m.reasoning}</LiveOutput> : <div>{m.reasoning}</div>}
        </details>
      )}
      <div className="md" dangerouslySetInnerHTML={{ __html: html }} onClick={async e => {
        const button = (e.target as HTMLElement).closest('button.copy-code');
        if (!button) return;
        try {
          await navigator.clipboard.writeText(button.parentElement!.querySelector('code')!.textContent ?? '');
          button.textContent = 'Copied';
        } catch { button.textContent = 'Copy failed'; }
        setTimeout(() => { button.textContent = 'Copy'; }, 1500);
      }} />
      {!m.streaming && m.text && <button className="copy-message" title="Copy response" onClick={async () => {
        try { await navigator.clipboard.writeText(m.text); setCopied('Copied'); } catch { setCopied('Copy failed'); }
        setTimeout(() => setCopied(''), 1500);
      }}>{copied || <I.Copy />}</button>}
      {m.by && !m.streaming && m.text && (
        <div className={`msg-by${m.by.fallback ? ' fallback' : ''}`} title={`Answered by ${m.by.model ?? 'unknown model'} on engine ${m.by.engine}${m.by.fallback ? ' (standing in: the engine routing asked for was down)' : ''}`}>
          {m.by.model ?? m.by.engine}{m.by.model ? <span> · {m.by.engine}</span> : null}{m.by.fallback ? ' · fallback' : ''}
        </div>
      )}
    </div>
  );
});

export type Reply = NonNullable<Question['draft']>;
export interface QuestionControls {
  reply: Reply;
  editAnswer: (patch: Partial<Reply>) => void;
  answer: (text: string) => void;
  send: () => void;
  sending: boolean;
  failed: boolean;
}

/** Pin only the active question. Answered and expired questions stay in the transcript. */
export function QuestionCard({ q, controls }: { q: Question; controls?: QuestionControls }) {
  const answered = q.answer !== undefined;
  const options = q.options ?? [];
  const multiple = controls?.reply.multiple;
  const toggle = (option: string) => {
    if (!controls) return;
    const chosen = new Set(controls.reply.choices);
    if (chosen.has(option)) chosen.delete(option);
    else chosen.add(option);
    controls.editAnswer({ choices: options.filter(o => chosen.has(o)) });
  };
  return (
    <div className={'ask ' + (controls ? 'pending' : answered ? 'answered' : 'expired')} role="group" aria-label={q.question}>
      <div className="ask-head">
        <span className="ask-mark">?</span>{q.from ? <b>{q.from} asks</b> : 'The agent asks'}
        {controls && !!q.waiting && <span className="ask-queue"> · {q.waiting} more waiting</span>}
        {controls && <button className="ask-skip" disabled={controls.sending} onClick={() => controls.answer('')} title="Let the agent decide">Your call</button>}
      </div>
      <div className="ask-q" aria-live={controls ? 'polite' : undefined}>{q.question}</div>
      {q.context && <div className="ask-ctx">{q.context}</div>}
      {controls ? (
        <>
          {options.length > 0 && <div className="ask-opts">
            {multiple && <span className="ask-hint">Select all that apply</span>}
            {options.map(o => multiple
              ? <label key={o} className="chip check-choice">
                  <input type="checkbox" checked={controls.reply.choices.includes(o)} disabled={controls.sending}
                    onChange={() => toggle(o)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); controls.send(); } }} />
                  {o}
                </label>
              : <button key={o} className="chip" disabled={controls.sending} onClick={() => controls.answer(o)}>{o}</button>)}
            {q.multiSelect === undefined && options.length > 1 && <button className="choose-mode" disabled={controls.sending}
              onClick={() => controls.editAnswer({ multiple: !multiple, choices: [] })}>{multiple ? 'Choose one' : 'Select multiple'}</button>}
          </div>}
          {controls.failed && <span role="status">Answer not delivered. Check the connection and try again.</span>}
        </>
      ) : answered ? (
        <div className="ask-a">{q.skipped ? <i>Left to the agent’s judgment</i> : q.answer}</div>
      ) : <div className="ask-a muted">The agent is no longer waiting.</div>}
    </div>
  );
}

/** Tools whose output streams while they run. */
const LIVE_TOOLS = new Set(['run_command', 'ssh_command', 'ssh_fanout', 'run_skill']);

/** Reasoning and command output each have their own scrollbar, independent of the pane. */
function LiveOutput({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => followBottom(ref.current!, content.current!).disconnect, []);
  return (
    <div ref={ref} {...props}>
      <div ref={content}>{children}</div>
    </div>
  );
}

/** Keep errors, live calls and links to created files or workers directly accessible. */
function messageGroups(messages: Message[]) {
  const groups: Message[][] = [];
  const fold = (m?: Message) => m?.tool?.state === 'done' && !m.subRunId && !['write_file', 'publish_report'].includes(m.tool.name);
  for (const m of messages) {
    const group = groups[groups.length - 1];
    if (fold(m) && fold(group?.[0])) group.push(m);
    else groups.push([m]);
  }
  return groups;
}

function toolSummary(group: Message[]) {
  const labels: Record<string, string> = { read_file: 'file read', run_command: 'command', web_search: 'search', list_files: 'directory listing' };
  const counts = new Map<string, number>();
  for (const m of group) {
    const label = labels[m.tool!.name] ?? 'tool call';
    counts.set(label, 1 + (counts.get(label) ?? 0));
  }
  return Array.from(counts, ([label, n]) => n + ' ' + label + (n === 1 ? '' : label === 'search' ? 'es' : 's')).join(' · ');
}
