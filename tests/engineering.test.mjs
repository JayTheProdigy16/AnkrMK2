import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeProcesses, engineering, engineeringTools, validateFile, withPaths } from '../server/engineering.ts';
import { execTool, offloadResult, runCommand, sandboxed } from '../server/tools.ts';
import { prepareArgs } from '../server/toolargs.ts';

const dir = await mkdtemp(join(tmpdir(), 'ankr-engineering-'));
const root = join(dir, 'workspace');
await mkdir(root);
const ctl = new AbortController();
const env = { root, owner: 'test', signal: ctl.signal, sandbox: 'off', searxng: [] };
const tool = (name, args, options = {}) => {
  const checked = prepareArgs(engineeringTools.find(def => def.function.name === name), JSON.stringify(args));
  assert.ok(!checked.error, checked.error);
  return engineering(name, checked.args, { ...env, ...options });
};
const p = name => join(root, name);
const contents = name => readFile(p(name), 'utf8');
const read = async (id, offset, wait_ms = 0) => JSON.parse(await tool('read_process', { id, offset, wait_ms }));
async function until(id, ok) {
  for (let i = 0; i < 200; i++) {
    const result = await read(id, 0);
    if (ok(result)) return result;
    await sleep(20);
  }
  throw new Error('Waiting for process output timed out');
}

try {
  await writeFile(p('code.js'), 'export function greet() { return "old"; }\n');
  await chmod(p('code.js'), 0o755);
  await writeFile(p('data.json'), '{"x":1}');
  const first = { path: 'code.js', old: '"old"', replacement: '"$&"' };
  await tool('edit_file', first);
  assert.match(await contents('code.js'), /"\$&"/);
  assert.equal((await stat(p('code.js'))).mode & 0o777, 0o755);
  await assert.rejects(tool('edit_file', first), /^Error: Missing: the old text is not in code\.js\. Re-read those lines/);
  await assert.rejects(tool('edit_file', { ...first, old: '1\texport function' }), /it includes read_file line-number prefixes/);
  await assert.rejects(tool('edit_file', { ...first, old: 'e' }), /^Error: Ambiguous: the old text appears \d+ times in code\.js/);
  const patch = [{ path: 'data.json', old: '1', replacement: '2' }, { ...first, old: '"$&"', replacement: '"new"' }];
  await assert.rejects(tool('apply_patch', { edits: [patch[0], first] }), /Missing: the old text is not in code\.js/);
  assert.equal(await contents('data.json'), '{"x":1}');
  await tool('apply_patch', { edits: patch });
  assert.equal(await contents('data.json'), '{"x":2}');
  assert.match(await contents('code.js'), /"new"/);
  assert.ok(!(await readdir(root)).some(n => n.startsWith('.ankr-')));

  await symlink(root, p('alias'));
  await withPaths(root, ['code.js'], async () => {
    await assert.rejects(tool('edit_file', { ...first, path: 'alias/code.js' }), /Another worker/);
  });
  await writeFile(join(dir, 'outside'), 'protected');
  await symlink(join(dir, 'outside'), p('escape'));
  await symlink(join(dir, 'not-yet'), p('dangling'));
  await link(join(dir, 'outside'), p('linked'));
  for (const path of ['../outside', 'escape', 'dangling', 'linked']) {
    await assert.rejects(execTool('write_file', { path, content: 'changed' }, env));
  }
  await assert.rejects(tool('edit_file', { path: 'escape', old: 'protected', replacement: 'changed' }), /escapes/);
  await assert.rejects(tool('search_code', { path: 'escape', query: 'protected' }), /escapes/);
  assert.equal(await readFile(join(dir, 'outside'), 'utf8'), 'protected');
  await assert.rejects(stat(join(dir, 'not-yet')), /ENOENT/);
  await symlink(dir, p('.ankr'));
  // Long results go to a store outside the workspace; a bucket name can't climb out of it.
  const stored = await offloadResult(join(dir, 'store'), '..', 'large', 'x'.repeat(40000));
  assert.ok(stored.includes(`saved at ${join(dir, 'store', 'result')}/`), stored.slice(0, 200));
  await symlink(dir, join(dir, 'store', 'escape'));
  assert.match(await offloadResult(join(dir, 'store'), 'escape', 'large', 'x'.repeat(40000)), /could not be saved/);

  await validateFile(root, 'data.json');
  await validateFile(root, 'code.js');
  await tool('validate_file', { path: 'data.json', expected: '{"x":2}' });
  await assert.rejects(tool('validate_file', { path: 'data.json', expected: '{"x":3}' }), /differs/);
  await writeFile(p('typed.ts'), 'enum Role { User, Admin }\nconst role: Role = Role.User;\nthrow new Error("must not execute");');
  await validateFile(root, 'typed.ts');
  await writeFile(p('bad.ts'), 'const broken: string = ;');
  await writeFile(p('invalid-utf8.json'), Buffer.from([34, 255, 34]));
  await writeFile(p('empty'), '');
  await writeFile(p('bad.mjs'), 'function totallyInvalid {');
  await writeFile(p('bad.jsonl'), '{"ok":1}\n{');
  for (const name of ['empty', 'bad.jsonl', 'bad.mjs', 'bad.ts', 'invalid-utf8.json', 'escape', 'missing']) await assert.rejects(validateFile(root, name));
  const problem = await tool('run_tests', { command: "printf 'code.js:2:2 error\\n'; exit 2" });
  assert.match(problem, /^exit 2\n/);
  assert.equal(JSON.parse(problem.split('\n')[1]).diagnostics[0], 'code.js:2:2 error');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  git('init', '-q');
  git('add', 'code.js');
  git('commit', '-qm', 'initial');
  await writeFile(p('code.js'), 'export function greet() { return "edited"; }\n');
  assert.match(await tool('git_status', {}), /M code.js/);
  assert.match(await tool('git_diff', { path: 'code.js' }), /\+export function greet/);
  assert.doesNotMatch(await tool('git_diff', { path: '*.js' }), /greet/);
  await assert.rejects(tool('git_diff', { path: '../outside' }), /escapes/);
  assert.match(await tool('find_symbol', { query: 'greet' }), /code.js:1:/);
  assert.equal(await tool('search_code', { query: "'; echo injected; '" }), 'No matches');

  const id = await tool('start_process', { command: 'bash' });
  await assert.rejects(tool('read_process', { id }, { owner: 'alien' }), /Unknown process/);
  await tool('send_input', { id, text: 'saved=retained; echo ready\n' });
  assert.equal((await until(id, r => r.output.includes('ready'))).output, 'ready\n');
  assert.equal((await read(id)).output, '');
  const waiting = read(id, undefined, 10000);
  await tool('send_input', { id, text: 'echo "$saved"\n', eof: true });
  assert.equal((await waiting).output, 'retained\n');
  assert.equal((await until(id, r => r.state === 'exit 0')).output, 'ready\nretained\n');
  await assert.rejects(tool('send_input', { id, text: 'fail' }), /closed/);
  await tool('stop_process', { id });
  await assert.rejects(read(id), /Unknown process/);
  const noisy = await tool('start_process', { command: 'seq 1 100000' });
  const result = await until(noisy, r => r.state === 'exit 0');
  assert.ok(result.dropped > 0 && result.more);
  assert.equal(result.output.length, 12000);
  assert.equal((await read(noisy)).offset, result.offset + 12000);
  const slow = await tool('start_process', { command: 'sleep 10', timeout: 1 });
  assert.match((await until(slow, r => r.state.startsWith('exit'))).output, /killed after 1s/);
  const cancelled = await tool('start_process', { command: 'sleep 15' });
  const reader = new AbortController();
  const interrupted = tool('read_process', { id: cancelled, wait_ms: 30000 }, { signal: reader.signal });
  reader.abort();
  await assert.rejects(interrupted, /abort/i);
  const onClose = read(cancelled, undefined, 30000);
  closeProcesses(env.owner);
  await assert.rejects(onClose, /abort/i);
  await assert.rejects(read(cancelled), /Unknown process/);
  const stopped = AbortSignal.abort();
  await assert.rejects(tool('start_process', { command: 'echo bad' }, { signal: stopped }), /abort/i);
  assert.match(await runCommand({ ...env, signal: stopped }, 'touch marker'), /stopped/);
  await assert.rejects(stat(p('marker')), /ENOENT/);

  const strict = { requireSandbox: true, sandbox: 'workspace' };
  if (sandboxed()) {
    const test = await tool('run_tests', { command: 'test -e code.js && test ! -f ../outside && echo isolated' }, strict);
    assert.match(test, /^exit 0\nisolated/);
    const isolated = await tool('start_process', { command: 'cat' }, strict);
    await tool('send_input', { id: isolated, text: 'ok\n', eof: true }, strict);
    assert.equal((await until(isolated, r => r.state === 'exit 0')).output, 'ok\n');
  } else {
    await assert.rejects(tool('start_process', { command: 'touch marker' }, strict), /sandbox unavailable/);
    assert.match(await tool('run_tests', { command: 'touch marker' }, strict), /sandbox unavailable/);
    await assert.rejects(stat(p('marker')), /ENOENT/);
  }
  console.log('ok engineering tools, patch rollback, workspace paths, process lifecycle, sandbox ' + (sandboxed() ? 'active' : 'fail-closed'));
} finally {
  ctl.abort();
  closeProcesses(env.owner);
  await rm(dir, { recursive: true, force: true });
}
