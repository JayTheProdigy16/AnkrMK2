import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Task } from './types.ts';
import { fn } from './tools.ts';

export interface Profile {
  tier?: 'light' | 'capable';
  instructions?: string;
  maxSteps?: number;
  tools?: string[];
  reasoning?: number;
}
export const roles: Record<string, string> = {
  explorer: 'Locate the relevant files and cite paths and lines. Read only.',
  researcher: 'Gather evidence, compare sources and identify uncertainty. Read only.',
  implementer: 'Deliver a working version first and test each change.',
  debugger: 'Reproduce the fault, fix the cause, then run a regression check.',
  tester: 'Write focused tests for the acceptance criteria and report exact failures.',
  reviewer: 'Independently inspect the result against the acceptance criteria. Read only.',
  operator: 'Carry out scoped operations. Verify target, success and recovery before reporting.',
};
const id = { type: 'string' };
export const teamTools = [
  fn(
    'dispatch_team',
    'Assign pending tasks to native workers as dependencies finish. Each task needs a self-contained title or note. Optional mapping of task ids to profiles.',
    {
      preset: {
        type: 'string',
        description: 'Use a saved node team preset by name. Overrides are applied by task id.',
      },
      assignments: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id, profile: { type: 'string', enum: Object.keys(roles) } },
          required: ['id', 'profile'],
        },
      },
    },
  ),
  fn(
    'integrate_worktree',
    'Apply a finished isolated worker’s changes after checking the patch. Refuses overlapping changes. Run tests afterwards.',
    { id },
    ['id'],
  ),
];
export const claimTool = fn(
  'claim_task',
  'Take one additional ready, unassigned task on this team that fits your current role. Include its result in the same report.',
  { id },
  ['id'],
);
export const peerTool = fn(
  'message_worker',
  'Share new evidence with a running sibling. Leave id empty to list peers.',
  { id, message: id },
);
export function checkDependencies(tasks: Task[]) {
  const map = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>(),
    visiting = new Set<string>();
  function check(id: string) {
    if (visiting.has(id)) throw new Error('Cyclic dependency at task ' + id);
    if (seen.has(id)) return;
    visiting.add(id);
    for (const dep of map.get(id)?.after ?? []) check(dep);
    visiting.delete(id);
    seen.add(id);
  }
  for (const t of tasks) check(t.id);
}

const execute = promisify(execFile);
const options = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true'];
// A daemon launched from another Git operation can inherit GIT_INDEX_FILE or
// GIT_DIR. Never let those override the workspace or shadow index.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
async function git(dir: string, ...args: string[]) {
  return (
    await execute('git', [...options, '-C', dir, ...args], { env, timeout: 30000, maxBuffer: 8 << 20 })
  ).stdout.trimEnd();
}

export interface IsolatedTree {
  base: string;
  path: string;
  head: string;
}

async function checkoutHead(base: string) {
  if ((await realpath(base)) !== base || (await git(base, 'rev-parse', '--show-toplevel')) !== base)
    throw new Error('Isolation requires a Git repository root');
  return git(base, 'rev-parse', '--verify', 'HEAD');
}

export async function isolate(base: string, root: string): Promise<IsolatedTree> {
  base = await realpath(base);
  const head = await checkoutHead(base);
  const dirty = await git(
    base,
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=none',
    '--',
    '.',
    ':(exclude).ankr',
  );
  if (dirty) throw new Error('Working tree has local changes. Use a shared worker or a clean checkout.');
  if (resolve(root) === base || resolve(root).startsWith(base + sep))
    throw new Error('Worker trees must be outside the base checkout');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(await realpath(root), randomUUID());
  if (path.startsWith(base + sep)) throw new Error('Worker trees must be outside the base checkout');
  await git(base, 'worktree', 'add', '--quiet', '--detach', path, head);
  return { base, path, head };
}

const integrating = new Set<string>();
export async function integrate({ base, path, head }: IsolatedTree) {
  if (integrating.has(base)) throw new Error('Another integration is running in this workspace');
  integrating.add(base);
  let temp: string | undefined;
  try {
    const verifyBase = async () => {
      if ((await checkoutHead(base)) !== head) throw new Error('Base changed. Review and merge manually from ' + path);
    };
    await verifyBase();
    const commonDir = (dir: string) => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (
      path === base ||
      (await realpath(path)) !== path ||
      (await git(path, 'rev-parse', '--show-toplevel')) !== path ||
      (await commonDir(base)) !== (await commonDir(path)) ||
      (await git(base, 'rev-parse', '--absolute-git-dir')) === (await git(path, 'rev-parse', '--absolute-git-dir'))
    )
      throw new Error('The worker worktree no longer belongs to the original repository');

    // Compare the worker's current files to its starting commit using a temporary
    // index. No commits, branch switches or changes to staging in either checkout.
    temp = await mkdtemp(join(tmpdir(), 'ankr-index-'));
    const snapshot = (...args: string[]) =>
      execute('git', [...options, '-C', path, ...args], {
        env: { ...env, GIT_INDEX_FILE: join(temp!, 'index') },
        timeout: 30000,
        maxBuffer: 16 << 20,
        encoding: 'buffer',
      });
    await snapshot('read-tree', head);
    await snapshot('add', '-A', '--', '.', ':(exclude).ankr');
    const diff = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
    const { stdout: patch } = await snapshot(...diff, '--binary', head);
    if (!patch.length) return 'No worker changes';
    // Other workers may already have integrated, and user edits may have arrived.
    // Only reject changes to the paths this worker owns, including staged changes
    // whose working copy happens to match HEAD again. Use NUL-delimited paths.
    const changed = new Set(
      (await snapshot(...diff, '--name-only', '-z', head)).stdout.toString().split('\0').filter(Boolean),
    );
    const verifyPaths = async () => {
      const status = await git(
        base,
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--ignore-submodules=none',
      );
      for (const entry of status.split('\0')) {
        const name = entry.slice(3);
        if (changed.has(name))
          throw new Error('Working tree has local changes in ' + name + '. Review and merge manually from ' + path);
      }
    };
    // Apply against HEAD with a private index. Git checks each file against
    // the original immediately before writing without staging anything for the user.
    await snapshot('read-tree', head);
    const baseEnv = { ...env, GIT_INDEX_FILE: join(temp, 'index') };
    await execute('git', [...options, '-C', base, 'update-index', '-q', '--refresh'], { env: baseEnv, timeout: 30000 });
    const apply = (check: boolean) =>
      new Promise<void>((resolve, reject) => {
        const proc = execFile(
          'git',
          [...options, '-C', base, 'apply', '--index', ...(check ? ['--check'] : []), '-'],
          { env: baseEnv, timeout: 30000 },
          (err) => (err ? reject(err) : resolve()),
        );
        proc.stdin!.on('error', () => {}).end(patch);
      });
    await verifyPaths();
    await apply(true);
    await verifyBase();
    await verifyPaths();
    await apply(false);
    return 'Applied changes. Verify the base workspace. Retained worker tree ' + path;
  } finally {
    integrating.delete(base);
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}
