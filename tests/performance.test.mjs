import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { summarize } from '../scripts/performance-report.mjs';
import { Agents, readyTasks } from '../server/agents.ts';
import { WorkerQueue, TeamBudget, RunStats } from '../server/performance.ts';
import { Recovery } from '../server/recovery.ts';
import { Checkpoints } from '../server/checkpoints.ts';
const { waitFor } = await import('../server/wait.ts');

const scratch = await mkdtemp(join(tmpdir(), 'ankr-runtime-'));
const workspaceRoot = join(scratch, 'workspaces');
const make = (performance = {}) =>
  new Agents(
    {},
    {
      workspaceRoot,
      delegation: 'adaptive',
      memory: { archive: false, dream: false },
      schedules: false,
      heartbeatMin: 0,
      performance: {
        teams: true,
        maxWorkers: 1,
        teamPresets: { pair: { read: 'explorer', check: 'reviewer' } },
        ...performance,
      },
    },
  );
const agents = make();
const invoke = (r, name, args, kind = 'orchestrator') =>
  agents.tool(r, { id: crypto.randomUUID(), name, args: JSON.stringify(args) }, kind);
try {
  const report = summarize([
    { solved: true, score: 1, ms: 100 },
    { score: 0, ms: 200, status: 'timeout' },
    { graderError: 'missing fixture' },
    { status: 'harness_error' },
  ]);
  assert.equal(report.score, 0.5);
  assert.equal(report.graded, 2);
  assert.equal(report.timeouts, 1);
  assert.equal(report.graderErrors, 1);
  assert.equal(report.harnessErrors, 1);
  // Replay the three runaway patterns without contacting any remote host.
  for (const [name, action, limit] of [
    ['fetch_url', 'fetch', 3],
    ['manage_subagents', 'list', 2],
    ['manage_subagents', 'send', 3],
  ]) {
    const stats = new RunStats();
    let executed = 0;
    for (let i = 0; i < 176; i++) {
      const args = { action, id: 'r.1', url: 'https://example.com/' + i, message: 'status ' + i };
      const block = stats.guard(name, args);
      if (!block) executed++;
      stats.record(
        name,
        args,
        block ?? (action === 'fetch' ? 'HTTP 503 from example.com' : i + ' steps'),
        Boolean(block) || action === 'fetch',
      );
      const next = stats.afterStep(action !== 'fetch');
      if (next === 'stop' || next === 'wait') break;
    }
    assert.ok(executed <= limit);
    assert.ok(stats.tools <= 12);
  }
  const stats = new RunStats();
  for (const command of ['ls -l', 'command ls -l', 'ls   -l'])
    stats.record('run_command', { command }, 'exit 0\na', false);
  assert.match(stats.guard('run_command', { command: 'ls -l' }), /same result/);
  stats.reset();
  assert.equal(stats.guard('run_command', { command: 'ls -l' }), undefined);
  stats.request('A', 1, 2, 3, 100, 90, 5);
  stats.request('B', 2, 3, 4, 120, 20, 7);
  assert.equal(stats.summary().migrationUncached, 100);
  const b = new TeamBudget(),
    policy = { maxTurns: 3, maxOutputTokens: 100, maxUncachedTokens: 200 };
  const a = b.reserve(policy, 100, 100, 2),
    c = b.reserve(policy, 100, 100, 1);
  assert.equal(a.max + c.max, 100);
  assert.throws(() => b.reserve(policy, 1, 1, 1), /budget/);
  a.settle(5, 25);
  a.settle(5, 25);
  c.settle(15, 20);
  assert.equal(b.output, 20);
  assert.equal(b.uncached, 45);
  assert.equal(b.reserved, 0);
  assert.equal(b.reserve(policy, 50, 200, 1).max, 80);
  const q = new WorkerQueue(1),
    ctl = new AbortController();
  const release = await q.acquire(ctl.signal, () => 0);
  let paused = true;
  const held = q.acquire(
    ctl.signal,
    () => 10,
    () => !paused,
  );
  const low = q.acquire(ctl.signal, () => -1);
  const high = q.acquire(ctl.signal, () => 5);
  release();
  (await high)();
  (await low)();
  assert.equal(q.active, 0);
  paused = false;
  q.drain();
  (await held)();
  assert.equal(q.active, 0);

  const dir = join(workspaceRoot, 'w');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'a.txt'), 'one');
  const root = agents.newRun('root', 'Test', 'w');
  root.threadId = 't';
  root.inLoop = true;
  root.history = [];
  const names = (kind, run) => agents.toolsFor(kind, run).map((t) => t.function.name);
  assert.ok(names('orchestrator', root).includes('ask_user'));
  agents.perf.unattended = true;
  for (const kind of ['orchestrator', 'subagent']) assert.ok(!names(kind, root).includes('ask_user'));
  agents.perf.unattended = false;
  root.offline = true;
  for (const name of ['web_search', 'fetch_url', 'ssh_command', 'dispatch_team', 'run_skill'])
    assert.ok(!names('orchestrator', root).includes(name));
  assert.match(await invoke(root, 'spawn_subagent', { title: 'x', task: 'x', cwd: '/' }), /Offline tasks/);
  root.offline = false;
  const child = agents.newRun('root.99', 'Child', 'w', root.ctl.signal);
  child.profile = 'explorer';
  child.deliverables = ['a.txt'];
  assert.equal(root.budget, child.budget);
  assert.match(await invoke(child, 'write_file', { path: 'a.txt', content: 'two' }, 'subagent'), /no tool/);
  assert.throws(() => agents.launch(root, { deliverables: ['./a.txt'] }), /already owned/);
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'one');
  child.finished = true;
  assert.match(
    await invoke(root, 'set_tasks', {
      tasks: [
        { title: 'x', id: 'a', after: ['b'] },
        { title: 'y', id: 'b', after: ['a'] },
      ],
    }),
    /Cyclic/,
  );
  await invoke(root, 'set_tasks', {
    tasks: [
      { title: 'Read', id: 'read', priority: 5 },
      { title: 'Check', id: 'check', after: ['read'] },
      { title: 'Extra', id: 'extra' },
    ],
  });
  assert.deepEqual(
    readyTasks(agents.tasksOf(root)).map((t) => t.id),
    ['read', 'extra'],
  );
  const order = [];
  agents.modelTurn = async (run) => {
    order.push(run.taskId);
    if (run.taskId === 'read') {
      assert.match(await invoke(run, 'claim_task', { id: 'extra' }, 'subagent'), /Claimed/);
      assert.match(await invoke(run, 'claim_task', { id: 'check' }, 'subagent'), /no tool/);
    }
    return { text: 'Done', calls: [], finish: 'stop' };
  };
  assert.match(await invoke(root, 'dispatch_team', { preset: 'pair' }), /Started background/);
  await waitFor(() => !root.bg.size, { timeoutMs: 2000 });
  assert.deepEqual(order, ['read', 'check']);
  assert.ok(agents.tasksOf(root).every((t) => t.status === 'done'));
  assert.ok(root.reports.length === 2);
  // No amount of model confidence can turn a missing or invalid required file into a success.
  await writeFile(join(dir, 'invalid.json'), '{');
  const bad = await invoke(root, 'spawn_subagent', {
    title: 'Produce JSON',
    task: 'Write the JSON file',
    profile: 'explorer',
    background: false,
    review: false,
    steps: 3,
    deliverables: ['invalid.json'],
  });
  assert.match(bad, /Unchecked outputs: invalid.json/);
  const invalid = agents.runs.get('root.3').events.find((e) => e.type === 'handoff').result;
  assert.equal(invalid.status, 'partial');
  assert.match(invalid.unresolved.join(' '), /invalid.json/);
  agents.modelTurn = async (run) => {
    run.stats.record('read_file', { path: 'a.txt' }, 'one', false);
    throw new Error('Lost inference connection');
  };
  const failure = await invoke(root, 'spawn_subagent', {
    title: 'Lookup',
    task: 'Read a.txt',
    profile: 'explorer',
    background: false,
    review: false,
  });
  assert.match(failure, /Lost inference connection/);
  const failed = agents.runs.get('root.4').events.find((e) => e.type === 'handoff').result;
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.findings, ['read_file a.txt']);
  assert.equal(agents.workerQueue.active, 0);
  const logs = new Recovery(workspaceRoot);
  const messages = [
    { role: 'system', content: 'original' },
    { role: 'user', content: 'first task' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'pending', type: 'function', function: { name: 'write_file', arguments: '{}' } }],
    },
  ];
  logs.record('t', 'old.1', [{ type: 'tool', name: 'write_file', args: '{}', callId: 'pending', state: 'running' }]);
  await logs.checkpoint({
    thread: 't',
    workspace: 'w',
    id: 'old.1',
    title: 'old',
    messages,
    offline: true,
    profile: 'explorer',
    interrupted: true,
  });
  const fresh = make();
  const log = await fresh.runLog('old.1');
  assert.equal(log.live, false);
  assert.equal(log.events.at(-2).result.status, 'interrupted');
  assert.equal(await logs.restore('t', 'wrong', 'old.1'), undefined);
  let resumed;
  fresh.modelTurn = async (r, m) => {
    resumed = structuredClone(m);
    return { text: 'checked', calls: [], finish: 'stop' };
  };
  const next = fresh.newRun('new', 'Continue', 'w');
  next.threadId = 't';
  await fresh.dispatch(
    next,
    { name: 'spawn_subagent', id: 's' },
    { resume: 'old.1', background: false, task: 'check first', review: false },
    'orchestrator',
  );
  assert.match(resumed.find((t) => t.role === 'tool').content, /outcome is unknown/);
  assert.match(resumed.at(-2).content, /node restarted/);
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'one');
  logs.record(
    't',
    'completed',
    [
      ...Array.from({ length: 8300 }, (_, i) => ({ type: 'token', text: String(i) })),
      { type: 'done', text: 'finished', turns: 1 },
    ],
    true,
  );
  assert.equal((await logs.replay('completed', 0))[0].type, 'notice');
  assert.equal((await logs.replay('completed', 8299))[0].text, '8299');
  assert.equal((await logs.replay('completed', 8301))[0].type, 'done');

  const git = new Checkpoints();
  await git.snapshot(dir, 'baseline');
  const before = await git.head(dir);
  await writeFile(join(dir, 'a.txt'), 'worker');
  await git.snapshot(dir, 'worker write');
  const written = await git.head(dir);
  await writeFile(join(dir, 'a.txt'), 'user');
  await git.snapshot(dir, 'later edit');
  const edited = await git.head(dir);
  await assert.rejects(git.rollback(dir, before, edited, new Map([['a.txt', written]])));
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'user');
  await writeFile(join(dir, 'other.txt'), 'unrelated');
  await assert.rejects(git.rollback(dir, before, edited, new Map([['a.txt', edited]])), /changed/);
  assert.equal(await readFile(join(dir, 'other.txt'), 'utf8'), 'unrelated');
  await logs.forget('t');
  assert.deepEqual(await logs.replay('old.1', 0), []);
  console.log('ok loop bounds, budgets, queue fairness, profiles, task claims, restart, safe rollback');
} finally {
  await agents.recovery.forget('t');
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}
