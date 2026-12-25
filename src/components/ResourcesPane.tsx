import { setVoiceSettings, speaker, useSpeechVoices, useVoiceSettings } from '../lib/voice';
import { Fragment, useState } from 'react';
import { useDispatch, type Pane } from '../lib/store';
import { useNodes, addNode, removeNode, setPolicy, type NodeConn } from '../lib/nodes';
import type { EngineStatus, GpuInfo, JobInfo, Policy } from '../../server/types';
import { PaneHeader } from './PaneHeader';
import { gib } from '../lib/format';
import * as I from './Icons';
import { EngineTelemetry } from './EngineTelemetry';

interface Props { pane: Pane; parentTitle?: string; focused: boolean; maximized: boolean }

const pct = (a: number, b: number) => (b > 0 ? Math.min(100, (100 * a) / b) : 0);

export function Spark({ data, h = 22, w = 90 }: { data: number[]; h?: number; w?: number }) {
  if (data.length < 2) return <svg width={w} height={h} />;
  const step = w / (60 - 1);
  const x0 = w - (data.length - 1) * step;
  const pts = data.map((v, i) => `${(x0 + i * step).toFixed(1)},${(h - 1 - (v / 100) * (h - 2)).toFixed(1)}`).join(' ');
  return (
    <svg width={w} height={h} className="spark">
      <polyline points={`${x0},${h} ${pts} ${w},${h}`} className="spark-fill" />
      <polyline points={pts} className="spark-line" />
    </svg>
  );
}

export function Meter({ value, warn = 80, crit = 92 }: { value: number; warn?: number; crit?: number }) {
  return (
    <div className="meter">
      <div className={value >= crit ? 'crit' : value >= warn ? 'warn' : ''} style={{ width: `${value}%` }} />
    </div>
  );
}

export function ResourcesPane({ pane, parentTitle, focused, maximized }: Props) {
  const d = useDispatch();
  const nodes = useNodes();
  return (
    <section
      className={`pane resources${focused ? ' focused' : ''}`}
      style={{ '--h': pane.hue } as React.CSSProperties}
      data-pane={pane.id}
      tabIndex={-1}
      onMouseDown={() => !focused && d({ type: 'focus', id: pane.id })}
    >
      <PaneHeader pane={pane} parentTitle={parentTitle} maximized={maximized} />
      <div className="res-body">
        {nodes.map((n) => <NodeView key={n.id} n={n} />)}
        <AddNode />
        <VoiceSettingsView />
      </div>
    </section>
  );
}

function NodeView({ n }: { n: NodeConn }) {
  const s = n.snap;
  return (
    <div className="res-node">
      <div className="res-node-head">
        <span className={`status-dot ${n.state === 'online' ? 'ok' : n.state === 'connecting' ? 's-waiting' : 'off'}`} />
        <span className="res-node-name">{n.name || 'local node'}</span>
        <span className="res-dim">{n.url || 'This machine'}</span>
        {n.state !== 'online' && <span className="res-err">{n.error ?? n.state}</span>}
        {n.id !== 'local' && <button className="icon-btn danger" title="Remove node" onClick={() => removeNode(n.id)}><I.Close /></button>}
      </div>
      {n.state !== 'online' && n.id === 'local' && (
        <div className="res-hint">Start the local node with <code>npm run node</code> (or <code>npm run dev</code>, which starts both).</div>
      )}
      {s?.pressure.length ? (
        <div className="res-pressure">
          <I.Bolt /> Holding background work: {s.pressure.join(' · ')}
        </div>
      ) : null}
      {s?.host && (
        <div className="res-grid">
          <div className="res-card">
            <div className="res-card-head"><I.Cpu /> CPU <span className="res-dim">{s.host.cpu.threads} threads</span></div>
            <div className="res-big">{s.host.cpu.util}<small>%</small></div>
            <Spark data={n.history.cpu} />
            <div className="res-dim res-sub">{s.host.cpu.model} · load {s.host.cpu.load1.toFixed(1)}</div>
          </div>
          <div className="res-card">
            <div className="res-card-head">Memory</div>
            <div className="res-big">{gib(s.host.ram.totalMiB - s.host.ram.availMiB)}<small> / {gib(s.host.ram.totalMiB)}</small></div>
            <Meter value={pct(s.host.ram.totalMiB - s.host.ram.availMiB, s.host.ram.totalMiB)} />
            <div className="res-dim res-sub">{gib(s.host.ram.availMiB)} available{s.host.ram.swapUsedMiB > 64 ? ` · swap ${gib(s.host.ram.swapUsedMiB)}` : ''}</div>
          </div>
          {!!s.host.disks?.length && (
            <div className="res-card">
              <div className="res-card-head">Disks <span className="res-dim">alert at {s.policy.diskWarnPct ?? 90}%</span></div>
              {s.host.disks.map((dk) => (
                <div key={dk.mount} className={`disk-row${dk.usedPct >= (s.policy.diskWarnPct ?? 90) ? ' full' : ''}`} title={`${dk.mount} (${dk.fs}): ${dk.usedGiB} of ${dk.totalGiB} GiB used`}>
                  <span className="disk-mount">{dk.mount}</span>
                  <Meter value={dk.usedPct} />
                  <span className="res-dim">{dk.usedPct}% · {dk.totalGiB >= 1024 ? `${(dk.totalGiB / 1024).toFixed(1)} TiB` : `${Math.round(dk.totalGiB)} GiB`}</span>
                </div>
              ))}
            </div>
          )}
          {s.host.gpus.map((g) => <GpuCard key={g.id} g={g} hist={n.history.gpu[g.id] ?? []} engines={s.engines} />)}
        </div>
      )}
      {s && <Engines engines={s.engines} />}
      {s && <Jobs jobs={s.jobs} engines={s.engines} />}
      {s && <PolicyView nodeId={n.id} p={s.policy} />}
    </div>
  );
}

function GpuCard({ g, hist, engines }: { g: GpuInfo; hist: number[]; engines: EngineStatus[] }) {
  const on = engines.filter((e) => e.gpus.includes(g.id));
  return (
    <div className={`res-card gpu-card${g.foreign ? ' foreign' : ''}`}>
      <div className="res-card-head">
        <I.Cpu /> {g.name}
        {g.shared && <span className="tag">shared RAM</span>}
        {g.foreign && <span className="tag warn">busy · not Ankr</span>}
      </div>
      <div className="gpu-row">
        <div>
          <div className="res-big">{g.util}<small>%</small></div>
          <Spark data={hist} />
        </div>
        <div className="gpu-mem">
          <div className="res-dim">{gib(g.memUsedMiB)} / {gib(g.memTotalMiB)}</div>
          <Meter value={pct(g.memUsedMiB, g.memTotalMiB)} />
          <div className="res-dim res-sub">
            {g.tempC != null && `${g.tempC}°C`}{g.powerW != null && ` · ${Math.round(g.powerW)} W`}
          </div>
        </div>
      </div>
      {(g.procs.length > 0 || on.length > 0) && (
        <div className="gpu-procs">
          {g.procs.slice(0, 4).map((p) => (
            <div key={p.pid} className={`gpu-proc${p.engine ? ' mine' : ''}`}>
              <span className="tree-name">{p.engine ? `⚓ ${p.engine}` : p.name}</span>
              <span className="res-dim">{gib(p.memMiB)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const KIND: Record<EngineStatus['kind'], string> = { llamacpp: 'llama.cpp', strata: 'Strata', ninfer: 'NInfer', basalt: 'Basalt', openai: 'OpenAI-compat' };

function Engines({ engines }: { engines: EngineStatus[] }) {
  return (
    <div className="res-section">
      <div className="side-label">Engines <span className="side-count">{engines.filter((e) => e.state === 'up').length}/{engines.length}</span></div>
      {engines.length === 0 && <div className="res-hint">No inference servers found. Start llama.cpp, Strata, NInfer or Basalt on a scanned port (8080–8090, 8000–8010…) or list it under <code>engines</code> in <code>~/ankr/node.json</code>.</div>}
      {engines.length > 0 && (
        <div className="res-table-wrap"><table className="res-table">
          <thead><tr><th>Engine</th><th>Model</th><th>Lanes</th><th>KV</th><th>tok/s</th><th>VRAM</th><th /></tr></thead>
          <tbody>
            {engines.map((e) => (
              <Fragment key={e.id}>
              <tr className={e.telemetry && e.state !== 'down' ? 'has-et' : undefined}>
                <td>
                  <span className="eng-cell">
                    <span className={`status-dot ${e.state === 'up' ? 'ok' : e.state === 'down' ? 'off' : 's-waiting'}`} />
                    <span className={`kind k-${e.kind}`} title={e.version}>{KIND[e.kind]}</span>
                    <span className="res-dim">{e.url.replace(/^https?:\/\//, '')}</span>
                  </span>
                </td>
                <td className="mono">{e.model ?? '—'}{e.ctx ? <span className="res-dim"> · {Math.round(e.ctx / 1024)}k</span> : null}{e.detail ? <div className="res-dim res-sub">{e.detail}</div> : null}</td>
                <td className="mono">
                  <span className="lanes">{Array.from({ length: Math.min(e.slots.total || 1, 16) }, (_, i) => <i key={i} className={i < e.slots.busy ? 'on' : ''} />)}</span>
                  {e.slots.busy}/{e.limit || e.slots.total}{e.slots.queued ? ` +${e.slots.queued}` : ''}
                </td>
                <td className="mono">{e.kv != null ? `${Math.round(e.kv * 100)}%` : '—'}</td>
                <td className="mono">{e.tps || '—'}{e.prefillTps ? <span className="res-dim" title="prefill tok/s"> · pf {e.prefillTps}</span> : null}</td>
                <td className="mono">{e.vramMiB ? gib(e.vramMiB) : '—'}{e.gpus.length ? <span className="res-dim"> {e.gpus.join(',')}</span> : null}</td>
                <td className="res-dim">{e.error ?? e.note ?? (e.state !== 'up' ? e.state : '')}</td>
              </tr>
              {e.telemetry && e.state !== 'down' && <tr className="et-tr"><td colSpan={7}><EngineTelemetry t={e.telemetry} /></td></tr>}
              </Fragment>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

function Jobs({ jobs, engines }: { jobs: JobInfo[]; engines: EngineStatus[] }) {
  const label = (id?: string) => engines.find((e) => e.id === id)?.label ?? id;
  return (
    <div className="res-section">
      <div className="side-label">Scheduler <span className="side-count">{jobs.filter((j) => j.state === 'running').length} running · {jobs.filter((j) => j.state === 'queued').length} queued</span></div>
      {jobs.length === 0 && <div className="res-dim res-sub" style={{ padding: '0 8px' }}>Idle.</div>}
      {jobs.map((j) => (
        <div key={j.id} className={`job ${j.state}`}>
          <span className={`prio p-${j.priority}`}>{j.priority}</span>
          <span className="tree-name">{j.title ?? j.id}</span>
          {j.state === 'running'
            ? <span className="res-dim mono">{label(j.engineId)} · {j.tokens} tok · {Math.round((Date.now() - (j.startedAt ?? Date.now())) / 1000)}s</span>
            : <span className="job-reason">#{j.position} · {j.reason}</span>}
        </div>
      ))}
    </div>
  );
}

function PolicyView({ nodeId, p }: { nodeId: string; p: Policy }) {
  const field = (k: keyof Policy, label: string, min: number, max: number, unit = '') => (
    <label className="pol-field">
      <span>{label}</span>
      <input
        type="number" min={min} max={max} defaultValue={p[k] as number}
        onBlur={(e) => { const v = Number(e.target.value); if (v !== p[k]) setPolicy(nodeId, { [k]: v }); }}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <span className="res-dim">{unit}</span>
    </label>
  );
  return (
    <div className="res-section">
      <div className="side-label">Policy</div>
      <div className="pol">
        {field('maxActive', 'Max concurrent requests', 1, 64)}
        {field('maxSubagents', 'Max subagent/background', 0, 64)}
        {field('interactiveReserve', 'Lanes per engine kept for chat', 0, 8)}
        {field('ramFloorPct', 'Hold below free RAM', 0, 90, '%')}
        {field('cpuBusyPct', 'Hold above CPU', 10, 100, '%')}
        {field('diskWarnPct', 'Alert when a disk is fuller than', 50, 100, '%')}
        {field('gpuBusyPct', 'GPU counts as busy at', 10, 100, '%')}
        <label className="pol-field">
          <span>Yield GPUs to other apps</span>
          <input type="checkbox" checked={p.yieldToForeign} onChange={(e) => setPolicy(nodeId, { yieldToForeign: e.target.checked })} />
        </label>
      </div>
    </div>
  );
}

/** This window's voice: replies read aloud, and with which of the machine's voices. */
function VoiceSettingsView() {
  const v = useVoiceSettings();
  const voices = useSpeechVoices();
  return (
    <div className="res-voice">
      <div className="side-label">Voice</div>
      <label className="res-check"><input type="checkbox" checked={v.speakSpoken} onChange={(e) => setVoiceSettings({ speakSpoken: e.target.checked })} /> Answer out loud when I talk (push to talk)</label>
      <label className="res-check"><input type="checkbox" checked={v.speakReplies} onChange={(e) => setVoiceSettings({ speakReplies: e.target.checked })} /> Read every reply aloud</label>
      <div className="res-add-row">
        <select value={v.replyVoice} onChange={(e) => setVoiceSettings({ replyVoice: e.target.value })} aria-label="Reply voice">
          <option value="">System voice</option>
          {voices.map((x) => <option key={x.voiceURI} value={x.voiceURI}>{x.name} ({x.lang}){x.localService ? '' : ' · online'}</option>)}
        </select>
        <button className="btn sm" type="button" onClick={() => speaker.say('This is how replies will sound.')}>Test</button>
      </div>
      <div className="res-dim">Talk: hold the Copilot key (from any window, in the desktop app) or Ctrl+Shift+Space, and let go to send. The mic in the composer dictates without sending. Both use the node's Whisper server (whisper-server on port 8178, or WHISPER_URL).</div>
    </div>
  );
}

function AddNode() {
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  return (
    <form className="res-add" onSubmit={(e) => {
      e.preventDefault();
      if (!url.trim()) return;
      const err = addNode(url, token);
      setError(err ?? '');
      if (!err) { setUrl(''); setToken(''); }
    }}>
      <div className="side-label">Add node{error && <span className="res-add-error"> · {error}</span>}</div>
      <div className="res-add-row">
        <input placeholder="http://workstation:7420" value={url} onChange={(e) => setUrl(e.target.value)} />
        <input placeholder="token" type="password" value={token} onChange={(e) => setToken(e.target.value)} />
        <button className="btn sm" type="submit"><I.Plus /> Connect</button>
      </div>
    </form>
  );
}
