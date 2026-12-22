import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolate, integrate } from '../server/teams.ts';
import { engineering } from '../server/engineering.ts';
import { runCommand, sandboxed } from '../server/tools.ts';

const dir = await mkdtemp(join(tmpdir(), 'ankr-worktrees-'));
const base = join(dir, 'project space');
const root = join(dir, 'worker trees');
const git = (work, ...args) => execFileSync('git', [
  '-C', work, '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@localhost',
  '-c', 'core.hooksPath=/dev/null', ...args,
], { encoding: 'utf8' }).trim();
const write = (work, file, value) => writeFile(join(work, file), value);
const read = (work, file) => readFile(join(work, file), 'utf8');
try {
  await mkdir(base);
  git(base, 'init', '-q');
  await write(base, 'a.txt', 'first\n');
  await write(base, 'b.txt', 'second\n');
  git(base, 'add', '.');
  git(base, 'commit', '-qm', 'initial');
  const head = git(base, 'rev-parse', 'HEAD');

  await assert.rejects(isolate(base, join(base, 'nested')), /outside/);
  await write(base, 'a.txt', 'dirty\n');
  await assert.rejects(isolate(base, root), /local changes/);
  assert.equal(await read(base, 'a.txt'), 'dirty\n');
  await write(base, 'a.txt', 'first\n');

  const tree = await isolate(base, root);
  const { path } = tree;
  const independent = await isolate(base, root);
  const overlapping = await isolate(base, root);
  await write(independent.path, 'other.txt', 'another worker\n');
  await write(overlapping.path, 'a.txt', 'third worker\n');
  assert.equal(tree.head, head);
  assert.equal(git(path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.match(await integrate(tree), /No worker changes/);

  await write(path, 'a.txt', 'staged\n');
  git(path, 'add', 'a.txt');
  await write(path, 'a.txt', 'edited\n');
  await unlink(join(path, 'b.txt'));
  await write(path, 'new.bin', Buffer.from([0, 159, 0, 250]));
  await mkdir(join(path, '.ankr'));
  await write(path, '.ankr/hidden', 'worker state');
  const workerStage = git(path, 'diff', '--cached');
  assert.equal(await read(base, 'a.txt'), 'first\n');
  if (sandboxed()) {
    const env = { root: path, tree, signal: new AbortController().signal, sandbox: 'workspace', requireSandbox: true, searxng: [] };
    assert.match(await engineering('git_status', {}, env), /MM a.txt/);
    assert.match(await engineering('git_diff', { path: 'a.txt' }, env), /\+edited/);
    // A worker-controlled pointer must never redirect the mount.
    const original = await read(path, '.git');
    await write(path, '.git', 'gitdir: ' + dir + '\n');
    try {
      assert.match(await engineering('git_status', { gitMetadataFd: 0, tree: { base: dir } }, env), /MM a.txt/);
    } finally { await write(path, '.git', original); }
    assert.match(await runCommand(env, 'test ! -e /tmp/ankr-git'), /^exit 0/);
  }

  await write(base, 'a.txt', 'user edit\n');
  git(base, 'add', 'a.txt');
  const baseStage = git(base, 'diff', '--cached');
  await assert.rejects(integrate(tree), /local changes/);
  assert.equal(await read(base, 'a.txt'), 'user edit\n');
  assert.equal(git(base, 'diff', '--cached'), baseStage);
  await write(base, 'a.txt', 'first\n');
  await assert.rejects(integrate(tree), /local changes/);
  assert.equal(git(base, 'diff', '--cached'), baseStage);
  git(base, 'restore', '--staged', '--worktree', 'a.txt');
  await unlink(join(base, 'b.txt'));
  await assert.rejects(integrate(tree), /local changes/);
  await assert.rejects(stat(join(base, 'b.txt')), /ENOENT/);
  git(base, 'restore', '--worktree', 'b.txt');
  await write(base, 'new.bin', 'user created');
  await assert.rejects(integrate(tree), /local changes/);
  assert.equal(await read(base, 'new.bin'), 'user created');
  await unlink(join(base, 'new.bin'));

  await assert.rejects(integrate({ ...tree, path: base }), /no longer belongs/);
  const alias = join(dir, 'alias');
  await symlink(path, alias);
  await assert.rejects(integrate({ ...tree, path: alias }), /no longer belongs/);
  const first = integrate(tree);
  await assert.rejects(integrate(tree), /Another integration/);
  assert.match(await first, /Retained worker/);
  assert.equal(await read(base, 'a.txt'), 'edited\n');
  assert.equal(await read(path, 'a.txt'), 'edited\n');
  await assert.rejects(stat(join(base, 'b.txt')), /ENOENT/);
  await assert.rejects(stat(join(base, '.ankr')), /ENOENT/);
  assert.deepEqual(await readFile(join(base, 'new.bin')), Buffer.from([0, 159, 0, 250]));
  assert.equal(git(base, 'diff', '--cached'), '');
  assert.equal(git(base, 'rev-parse', 'HEAD'), head);
  assert.equal(git(path, 'diff', '--cached'), workerStage);

  await write(base, 'user file', 'staged by user');
  git(base, 'add', 'user file');
  const userStage = git(base, 'diff', '--cached');
  await write(base, 'user file', 'unstaged by user');
  await assert.rejects(integrate(overlapping), /local changes/);
  assert.match(await integrate(independent), /Applied changes/);
  assert.equal(await read(base, 'other.txt'), 'another worker\n');
  assert.equal(await read(base, 'a.txt'), 'edited\n');
  assert.equal(await read(base, 'user file'), 'unstaged by user');
  assert.equal(git(base, 'diff', '--cached'), userStage);
  await assert.rejects(stat(join(base, 'b.txt')), /ENOENT/);

  git(base, 'add', '-A');
  git(base, 'commit', '-qm', 'user commit');
  await assert.rejects(integrate(tree), /Base changed/);
  assert.equal(await read(path, 'a.txt'), 'edited\n');
  console.log('ok isolated worker, conflict refusal, binary patch, index preservation and worktree retention');
} finally {
  await rm(dir, { recursive: true, force: true });
}
