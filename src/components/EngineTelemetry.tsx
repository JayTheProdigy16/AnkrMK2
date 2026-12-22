import type { EngineGpu, EngineTelemetry as T } from '../../server/types';
import { gib } from '../lib/format';
import { Spark } from './ResourcesPane';

/** 1234 → "1.2k", 12345 → "12k", 1234567 → "1.2M". */
const k = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(Math.round(n));
const pct = (r: number) => `${Math.round(r * 100)}%`;
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

/** A sparkline scaled to its own peak (Spark draws 0..100). */
function RateSpark({ data }: { data?: number[] }) {
  if (!data || data.length < 2) return null;
  const max = Math.max(1, ...data);
  return <Spark data={data.map((v) => (100 * v) / max)} h={16} w={64} />;
}

function Gpu({ g }: { g: EngineGpu }) {
  const hot = (g.tempC ?? 0) >= 85;
  return (
    <span className="et-chip" title={[g.name, g.smClockMHz != null && `SM ${g.smClockMHz} MHz`, g.memClockMHz != null && `mem ${g.memClockMHz} MHz`].filter(Boolean).join(' · ')}>
      <b>GPU{g.id}</b>
      {g.util != null && ` ${g.util}%`}
      {g.memUsedMiB != null && ` · ${gib(g.memUsedMiB)}${g.memTotalMiB ? `/${gib(g.memTotalMiB)}` : ''}`}
      {g.tempC != null && <span className={hot ? 'et-bad' : ''}> · {g.tempC}°C</span>}
      {g.powerW != null && ` · ${g.powerW}${g.powerLimitW ? `/${g.powerLimitW}` : ''} W`}
    </span>
  );
}

/** Non-zero failures and recoveries stand out; zero ones are dim; absent ones are left out. */
function Count({ label, n, bad }: { label: string; n?: number; bad?: boolean }) {
  if (n == null) return null;
  return <span className={n > 0 && bad ? 'et-bad' : n > 0 ? '' : 'res-dim'}> · {label} {k(n)}</span>;
}

/** The engine's own telemetry, under its row in the Engines table. Fields the engine doesn't report are hidden. */
export function EngineTelemetry({ t }: { t: T }) {
  const c = t.counters, s = t.sched;
  const phase = s && [
    s.waiting ? `${s.waiting} waiting` : null, s.prefilling ? `${s.prefilling} prefill` : null, s.decoding ? `${s.decoding} decode` : null,
    s.decodeBatch && s.decodeBatch > 1 ? `batch ${s.decodeBatch}` : null,
  ].filter(Boolean).join(' · ');
  return (
    <div className="et">
      <div className="et-row">
        <span className="et-rate" title="prefill tok/s (engine-measured)">
          pf <b>{t.prefillTps ? k(t.prefillTps) : '—'}</b><RateSpark data={t.history?.prefill} />
        </span>
        <span className="et-rate" title="decode tok/s (engine-measured)">
          dec <b>{t.decodeTps ? Math.round(t.decodeTps) : '—'}</b><RateSpark data={t.history?.decode} />
        </span>
        {t.best && (t.best.prefillTps || t.best.decodeTps) ? <span className="res-dim" title="best rates seen">best {t.best.prefillTps ? k(t.best.prefillTps) : '—'}/{t.best.decodeTps ?? '—'}</span> : null}
        {t.draft && <span title={`${k(t.draft.accepted)} of ${k(t.draft.offered)} draft tokens accepted`}>draft {pct(t.draft.rate)}</span>}
        {t.cache && <span title={`${k(t.cache.hitTokens)} of ${k(t.cache.promptTokens)} prompt tokens from the prefix cache`}>cache {pct(t.cache.rate)}</span>}
        <span className="res-dim">{phase || 'idle'}{s?.queueDepth ? ` · queue ${s.queueDepth}` : ''}</span>
      </div>
      {(c || t.totals) && (
        <div className="et-row">
          {c?.requests != null && <span>{k(c.requests)} req</span>}
          <Count label="failed" n={c?.failed} bad />
          <Count label="rejected" n={c?.rejected} bad />
          <Count label="cancelled" n={c?.cancelled} />
          <Count label="recoveries" n={c?.recoveries} bad />
          <Count label="preempted" n={c?.preemptions} />
          <Count label="ctx pressure" n={c?.pressure} bad />
          {t.totals && (
            <span className="res-dim">
              {t.totals.since ? ` · up ${ago(t.totals.since)}` : ''}
              {t.totals.promptTokens != null ? ` · ${k(t.totals.promptTokens)} in` : ''}
              {t.totals.generatedTokens != null ? ` · ${k(t.totals.generatedTokens)} out` : ''}
            </span>
          )}
        </div>
      )}
      {(t.gpus?.length || t.host) && (
        <div className="et-row">
          {t.gpus?.map((g) => <Gpu key={g.id} g={g} />)}
          {t.host?.cpu != null && <span className="et-chip">CPU {t.host.cpu}%{t.host.ramUsedMiB != null && t.host.ramTotalMiB ? ` · RAM ${gib(t.host.ramUsedMiB)}/${gib(t.host.ramTotalMiB)}` : ''}</span>}
        </div>
      )}
      {t.recent?.length ? (
        <div className="et-recent">
          {t.recent.slice(0, 4).map((r, i) => (
            <div key={r.id ?? i} className="et-req">
              <span className="res-dim">{r.at ? ago(r.at) : ''}</span>
              <span>{r.prompt != null ? k(r.prompt) : '?'}{r.cached ? <span className="res-dim"> ({k(r.cached)} cached)</span> : null} → {r.generated ?? '?'}</span>
              <span className="res-dim">{r.ttftS != null ? `ttft ${r.ttftS}s` : ''}</span>
              <span>{r.decodeTps != null ? `${Math.round(r.decodeTps)} tok/s` : ''}</span>
              <span className={r.finish === 'error' ? 'et-bad' : 'res-dim'}>{r.finish ?? ''}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
