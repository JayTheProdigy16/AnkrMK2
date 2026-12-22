// Launch an isolated node against configured engines. No changes to the running daemon or live settings.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { report } from './performance-report.mjs';
const repo = fileURLToPath(new URL('..', import.meta.url));
const source = JSON.parse(
  readFileSync(process.env.ANKR_CONFIG ?? join(process.env.ANKR_HOME ?? join(homedir(), 'ankr'), 'node.json'), 'utf8'),
);
const suite = process.argv[2] ?? 'smoke';
const eight =
  'compose-stack-repair,esm-service-boot-failure,firewall-verdicts,fleet-capacity-plan,gpu-telemetry-decoder,pricing-rule-inference,terraform-plan-prediction,workspace-path-confinement';
if (!['smoke', 'eight', 'quick', 'floor'].includes(suite)) throw Error('Choose smoke, eight, quick or floor');
const trials = Number(process.env.TRIALS ?? (suite === 'smoke' ? 1 : 3)),
  jobs = Number(process.env.JOBS ?? 1);
if (![trials, jobs].every((n) => Number.isSafeInteger(n) && n > 0))
  throw Error('TRIALS and JOBS must be positive integers');
const bwrap = process.env.ANKR_BWRAP ?? 'bwrap';
execFileSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--', 'true']);
const server = createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
server.close();
await once(server, 'close');
const token = randomUUID();
const policy = {
  offline: true,
  adaptiveReasoning: true,
  deferredTools: true,
  maxWorkers: 4,
  ...source.performance,
  teams: false,
};
policy.offline = true;
policy.unattended = true;
const config = {
  host: '127.0.0.1',
  port,
  token,
  engines: source.engines,
  scanPorts: [],
  policy: source.policy,
  routing: source.routing,
  thinking: source.thinking,
  memory: { archive: false, dream: false },
  workers: { claude: { enabled: false }, codex: { enabled: false } },
  sandbox: 'workspace',
  delegation: 'adaptive',
  commandNetwork: false,
  heartbeatMin: 0,
  performance: policy,
};
const home = mkdtempSync(join(homedir(), '.ankr-evaluation-'));
const cfg = join(home, 'node.json');
config.workspaceRoot = join(home, 'workspaces');
writeFileSync(cfg, JSON.stringify(config), { mode: 0o600 });
const base = 'http://127.0.0.1:' + port;
const env = {
  ...process.env,
  ANKR_HOME: home,
  ANKR_CONFIG: cfg,
  ANKR_PORT: String(port),
  ANKR_HOST: '127.0.0.1',
  ANKR_TOKEN: token,
  ANKR_URL: base,
};
const node = spawn(process.execPath, ['server/index.ts'], { cwd: repo, env, stdio: ['ignore', 'ignore', 'inherit'] });
const label = 'ankr-' + suite + '-' + Date.now();
let interrupted = false,
  runner;
const stop = () => {
  interrupted = true;
  runner?.kill();
  node.kill();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  let engines = [];
  for (let i = 0; i < 80 && node.exitCode === null && !interrupted; i++) {
    await sleep(250);
    try {
      const s = await (
        await fetch(base + '/api/snapshot', {
          headers: { authorization: 'Bearer ' + token },
          signal: AbortSignal.timeout(1000),
        })
      ).json();
      engines = s.engines.filter((e) => e.state === 'up').map((e) => ({ id: e.id, model: e.model, limit: e.limit }));
      if (engines.length && (engines.length >= (source.engines?.length ?? 1) || i >= 19)) break;
    } catch {}
  }
  if (!engines.length) throw Error('No configured engines available');
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  const manifest = {
    suite,
    engines,
    trials,
    jobs,
    revision: git('rev-parse', 'HEAD').toString().trim(),
    sourceHash: createHash('sha256')
      .update(
        git('ls-files', '-co', '--exclude-standard', '-z', 'server', 'src', 'scripts')
          .toString()
          .split('\0')
          .filter(Boolean)
          .sort()
          .map((f) => f + '\0' + readFileSync(join(repo, f), 'utf8'))
          .join('\0'),
      )
      .digest('hex'),
    configHash: createHash('sha256')
      .update(JSON.stringify({ ...config, port: 0, token: '', workspaceRoot: '' }))
      .digest('hex'),
    started: new Date().toISOString(),
    sandbox: 'workspace',
    network: false,
  };
  const out = join(repo, 'evals', label);
  mkdirSync(out, { recursive: true });
  console.log('Report folder', out);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (suite === 'smoke') {
    const rows = [];
    const cases = [
      [
        'direct',
        'Answer briefly. What is 17 times 23, and what is the capital of Australia?',
        [],
        (s) => s.includes('391') && /Canberra/i.test(s),
      ],
      [
        'artifact',
        'Use write_file to create answer.json in the workspace containing a JSON object with key total and numeric value equal to 12 * 13. Use validate_file to verify it. Report the result.',
        ['answer.json'],
        (_, p) => JSON.parse(readFileSync(p, 'utf8')).total === 156,
      ],
      [
        'worker',
        'Use one read-only explorer subagent to read sample.txt in the workspace. Have it return the exact code in the file, then relay the code.',
        [],
        (s) => s.includes('almond-472'),
      ],
    ];
    const pending = Array.from({ length: trials }, (_, i) => cases.map((test) => ({ trial: i + 1, test }))).flat();
    const execute = async ({ trial, test: [name, message, files, verify] }) => {
      const workspace = name + '-' + trial;
      const runId = randomUUID(),
        dir = join(config.workspaceRoot, workspace);
      mkdirSync(dir, { recursive: true });
      if (name === 'worker') writeFileSync(join(dir, 'sample.txt'), 'almond-472');
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/ws');
      await once(ws, 'open');
      const row = { name, trial, metrics: {}, outcomes: {}, tools: [], spawns: 0, ms: 0, pass: false };
      const started = Date.now();
      const result = await new Promise((done, reject) => {
        const timer = setTimeout(() => {
          ws.send(JSON.stringify({ t: 'stop', runId }));
          done({ type: 'error', message: 'timeout' });
        }, 155000);
        ws.onclose = () => {
          clearTimeout(timer);
          reject(Error('Test node disconnected'));
        };
        ws.onmessage = ({ data }) => {
          const m = JSON.parse(data);
          if (m.t === 'ready')
            ws.send(
              JSON.stringify({
                t: 'run',
                req: { runId, threadId: runId, workspace, message, deliverables: files, deadline: started + 150000 },
              }),
            );
          if (m.t !== 'run' || !m.runId.startsWith(runId)) return;
          const e = m.ev;
          if (e.type === 'metrics') row.metrics[e.runId] = { kind: e.kind, ...e.stats };
          if (e.type === 'handoff') {
            row.outcomes[m.runId] = e.result.status;
            if (m.runId !== runId) row.workerReport = e.result.summary;
          }
          if (e.type === 'spawn') row.spawns++;
          if (e.type === 'tool' && e.state !== 'running')
            row.tools.push({
              worker: m.runId !== runId,
              ...(name === 'worker' ? { args: e.args, result: e.result.slice(0, 300) } : {}),
              name: e.name,
              state: e.state,
              ms: e.ms,
            });
          if (m.runId === runId && ['done', 'error'].includes(e.type)) {
            clearTimeout(timer);
            done(e);
          }
        };
        ws.send(JSON.stringify({ t: 'hello', token }));
      });
      ws.close();
      row.ms = Date.now() - started;
      if (result.type === 'error') row.error = result.message;
      try {
        row.pass =
          result.type === 'done' &&
          row.outcomes[runId] === 'completed' &&
          verify(result.text, join(dir, 'answer.json')) &&
          (name !== 'worker' ||
            (row.spawns === 1 &&
              row.outcomes[runId + '.1'] === 'completed' &&
              verify(row.workerReport) &&
              row.tools.some((t) => t.worker && t.name === 'read_file' && t.state === 'done'))) &&
          (name !== 'direct' || row.spawns === 0) &&
          (name !== 'artifact' || row.tools.some((t) => t.name === 'validate_file' && t.state === 'done'));
      } catch {
        row.pass = false;
      }
      rows.push(row);
      console.log(
        name,
        trial,
        row.pass ? 'PASS' : 'FAIL',
        row.ms + 'ms',
        row.tools.map((t) => t.name + ':' + t.state).join(' '),
      );
      writeFileSync(join(out, 'results.json'), JSON.stringify(rows, null, 2));
    };
    const start = Date.now();
    await Promise.all(
      Array.from({ length: Math.min(jobs, pending.length) }, async () => {
        while (pending.length && !interrupted) await execute(pending.shift());
      }),
    );
    const summary = { wallMs: Date.now() - start, ...report(out) };
    writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(summary.overall);
    if (interrupted || rows.some((r) => !r.pass)) process.exitCode = 1;
  } else {
    const bench = resolve(process.env.ANKR_BENCH ?? join(repo, '../bench'));
    if (!existsSync(join(bench, 'bench.mjs'))) throw Error('Set ANKR_BENCH to the benchmark checkout');
    const args = [
      'bench.mjs',
      'run',
      '--adapter',
      'ankr',
      '--name',
      label,
      '--trials',
      String(trials),
      '-j',
      String(jobs),
      ...(suite === 'quick' ? ['--quick'] : ['--minutes', '10', '--tasks', suite === 'eight' ? eight : 'tier:floor']),
    ];
    writeFileSync(join(out, 'args.json'), JSON.stringify(args));
    runner = spawn(process.execPath, args, { cwd: bench, env, stdio: 'inherit' });
    const [code] = await once(runner, 'exit');
    process.exitCode = code ?? 1;
    if (code === 0) {
      const summary = report(join(bench, 'results', label));
      writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
      console.log(summary.overall);
    }
  }
  if (existsSync(join(home, 'requests.jsonl')))
    writeFileSync(join(out, 'requests.jsonl'), readFileSync(join(home, 'requests.jsonl')), { mode: 0o600 });
} finally {
  node.kill();
  if (node.exitCode === null && !node.signalCode)
    await Promise.race([once(node, 'exit'), sleep(3000, undefined, { ref: false })]);
  if (node.exitCode === null && !node.signalCode) node.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
}
