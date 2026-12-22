import { useDispatch, isBusy, type State } from '../lib/store';
import { newChat, openResources } from './PaneArea';
import { useNodes } from '../lib/nodes';
import * as I from './Icons';

export function TopBar({ state }: { state: State }) {
  const d = useDispatch();
  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  return (
    <div className="topbar">
      <button className="icon-btn" title="Toggle sidebar" onClick={() => d({ type: 'sidebar' })}><I.Sidebar width={17} height={17} /></button>
      <div className="crumbs"><span className="crumb-ws">{ws.name}</span></div>
      <button className="palette-trigger" title="Search chats and commands (Ctrl+K)" onClick={() => d({ type: 'palette', open: true })}>
        <I.Search /> <span>Search or run a command</span> <kbd>Ctrl K</kbd>
      </button>
      <div className="top-actions">
        <button className="agentic-switch" title="Agentic Mode: the conversation has the screen (Super+A or Alt+A)" onClick={() => d({ type: 'mode', mode: 'agentic' })}>
          <I.Ring width={15} height={15} /> Agentic
        </button>
        <button className="icon-btn" title={ws.tabs ? 'Use split layout (Alt+T)' : 'Use tabs (Alt+T)'} aria-pressed={!!ws.tabs}
          onClick={() => d({ type: 'toggleTabs' })}>{ws.tabs ? <I.Grid /> : <I.Tabs />}</button>
        <button className="btn primary new-chat" onClick={() => newChat(d, ws.id, ws.focus ?? undefined)}><I.Plus /> New chat</button>
      </div>
    </div>
  );
}

const kTok = (n: number) => (n >= 10_000_000 ? `${Math.round(n / 1e6)}M` : n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const secs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

export function StatusBar({ state }: { state: State }) {
  const d = useDispatch();
  const nodes = useNodes();
  const online = nodes.filter((n) => n.state === 'online' && n.snap);
  const engines = online.flatMap((n) => n.snap!.engines);
  const jobs = online.flatMap((n) => n.snap!.jobs);
  const running = jobs.filter((j) => j.state === 'running').length;
  const queued = jobs.filter((j) => j.state === 'queued').length;
  const gpus = online.flatMap((n) => n.snap!.host?.gpus ?? []);
  const hottest = gpus.reduce<typeof gpus[number] | undefined>((a, g) => (!a || g.util > a.util ? g : a), undefined);
  const pressure = online.flatMap((n) => n.snap!.pressure);
  const live = engines.filter((e) => e.state === 'up').length;
  const agents = Object.values(state.panes).filter((p) => p.kind === 'chat' && isBusy(p.status)).length;

  const ws = state.workspaces.find((w) => w.id === state.activeWs)!;
  const focus = ws.focus ? state.panes[ws.focus] : undefined;
  // Token efficiency of the focused chat's latest request (a subagent view shows its parent chat's).
  const chat = focus?.parentId ? state.panes[focus.parentId] : focus;
  const u = chat?.usage;
  const open = () => openResources(d, state);

  return (
    <footer className="statusbar">
      <button className="sb-item" onClick={open} title="Open Resources (Alt+R)">
        <span className={'status-dot ' + (online.length ? 'ok' : 'off')} />
        {online.length === 0 ? (nodes.some(n => n.state === 'connecting') ? 'Connecting…' : 'Offline') :
          online.length === 1 ? online[0].name || 'Local node' : online.length + ' nodes'}
        {online.length > 0 && (live ? ' · ' + live + (live === 1 ? ' engine' : ' engines') : engines.some(e => e.state === 'loading') ? ' · loading' : ' · no engine')}
      </button>
      {!!(agents || queued || running) && <button className="sb-item" onClick={open} title={running + ' running · ' + queued + ' queued'}>
        {agents} active{queued > 0 && ' · ' + queued + ' queued'}
      </button>}
      {pressure.length > 0 && <button className="sb-item warn" onClick={open} title={pressure.join('\n')}>Yielding · {pressure[0]}</button>}
      <span className="sb-spacer" />
      {u
        ? <span className="sb-item" title={`Latest request in "${chat!.title}", with its subagents and reviewers (local model only):\n${u.sent.toLocaleString()} tokens sent: the prompts of all its model calls added up. Every step re-sends the whole conversation, so this grows fast.\n${(u.cached ?? 0).toLocaleString()} of them reused from the engine's cache; ${(u.sent - (u.cached ?? 0)).toLocaleString()} actually processed\n${u.received.toLocaleString()} tokens received (generated)\nin ${secs(u.ms)}\npeak ${u.peak} tok/s (busiest second)\naverage ${u.ms ? Math.round(u.received / (u.ms / 1000)) : 0} tok/s received`}>
            <I.Bolt /> {kTok(u.sent)} in · {kTok(u.received)} out · {secs(u.ms)}
          </span>
        : null}
      {hottest && <button className="sb-item" onClick={open} title={hottest.name}><I.Cpu /> GPU {hottest.util}%</button>}
    </footer>
  );
}
