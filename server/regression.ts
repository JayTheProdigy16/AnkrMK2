/**
 * Regression guard for Ankr workspaces. The tests are known as units: one per test file where the
 * files can run on their own (pytest, unittest, node --test, go test per package), else the
 * workspace's one test command. The units are fixed when a job first changes files (tests the agent
 * adds later are not units), and each unit's last passing checkpoint is recorded. When a writer
 * finishes (and at the job's final check), units that passed before and fail now (twice, so a flaky
 * run doesn't count) get the changed source files put back one at a time, keeping the first restore
 * that makes them pass, else all of them. Every version stays a checkpoint, so restores can be undone.
 * No tests: nothing runs.
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Longest a guard test run may take; slower suites switch the guard off for that workspace. */
export const GUARD_TIMEOUT_S = 90;

/**
 * The workspace's test command, if it states or clearly has one: a "Test command:" line in AGENTS.md,
 * an npm test script, a Makefile test target, a run_tests.sh / test.sh, or a pytest layout. Null when
 * nothing says how to test, so the guard stays off rather than guessing.
 */
export function testCommand(dir: string): string | null {
  const read = (f: string) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } };
  const agents = read('AGENTS.md');
  const stated = agents?.match(/^\s*[-*]?\s*\**(?:test command|tests? with|run tests? with)\**\s*:?\s*`([^`\n]+)`/im)?.[1];
  if (stated) return stated.trim();
  const pkg = read('package.json');
  if (pkg) {
    try {
      const t = JSON.parse(pkg)?.scripts?.test;
      if (typeof t === 'string' && t.trim() && !/no test specified/.test(t)) return 'npm test --silent';
    } catch { /* not JSON */ }
  }
  if (/^test\s*:/m.test(read('Makefile') ?? '')) return 'make test';
  for (const f of ['run_tests.sh', 'test.sh', 'tests.sh']) if (existsSync(join(dir, f))) return `bash ${f}`;
  const py = ['pytest.ini', 'conftest.py', 'tests/conftest.py'].some((f) => existsSync(join(dir, f)))
    || /\[tool\.pytest/.test(read('pyproject.toml') ?? '')
    || hasTestFiles(dir) || hasTestFiles(join(dir, 'tests'));
  if (py) return 'python3 -m pytest -q -x -p no:cacheprovider';
  return null;
}

function hasTestFiles(dir: string) {
  try {
    return readdirSync(dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f));
  } catch { return false; }
}

/** A test that can run on its own: one test file, or the workspace's whole test command. */
export interface TestUnit { id: string; cmd: string; file?: string }

/** Folders never searched for tests (dependencies, builds, caches, Ankr's own). */
const SKIP_DIRS = new Set(['.git', '.ankr', 'node_modules', '.venv', 'venv', 'env', '__pycache__', 'dist', 'build', 'target', '.tox', '.mypy_cache', '.pytest_cache', '.next', 'coverage']);

/** Is this workspace-relative path a test file (by the usual naming conventions)? */
export function isTestPath(p: string): boolean {
  const parts = p.replace(/^\.\//, '').split('/');
  const base = parts.at(-1) ?? '';
  if (/^test_.+\.py$|.+_test\.py$|.+[._-](test|spec)\.[cm]?[jt]sx?$|.+_test\.go$/.test(base)) return true;
  return parts.slice(0, -1).some((d) => /^(tests?|__tests__|spec)$/.test(d)) && /\.(py|[cm]?[jt]s|sh)$/.test(base)
    && !/^(conftest|__init__|helpers?|utils?|fixtures?|setup)\./.test(base);
}

/** Test files in the workspace (relative paths, sorted), at most `max`. */
export function findTestFiles(dir: string, max = 40): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(dir, rel)).sort(); } catch { return; }
    for (const name of names) {
      if (out.length >= max) return;
      const p = rel ? `${rel}/${name}` : name;
      let isDir = false;
      try { isDir = lstatSync(join(dir, p)).isDirectory(); } catch { continue; }
      if (isDir) { if (depth < 5 && !SKIP_DIRS.has(name) && !name.startsWith('.')) walk(p, depth + 1); }
      else if (isTestPath(p)) out.push(p);
    }
  };
  walk('', 0);
  return out;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** How to run one test file on its own, or null when it can't be. */
export function testFileCommand(file: string): string | null {
  if (file.endsWith('.py')) return `if python3 -c 'import pytest' >/dev/null 2>&1; then python3 -m pytest -q -x -p no:cacheprovider ${q(file)}; else python3 -m unittest ${q(file)}; fi`;
  if (/\.[cm]?[jt]sx?$/.test(file) && !/\.[jt]sx$/.test(file)) return `node --test ${q(file)}`;
  if (file.endsWith('_test.go')) return `go test ${q(`./${file.split('/').slice(0, -1).join('/') || '.'}`)}`;
  if (file.endsWith('.sh')) return `bash ${q(file)}`;
  return null;
}

/**
 * The workspace's tests as units. A stated or scripted command (AGENTS.md, npm, make, a test script)
 * is one unit: only it knows how the tests run. Otherwise one unit per test file that can run alone
 * (go tests per package), so tests added later never count and a failure names its file.
 */
export function testUnits(dir: string): TestUnit[] {
  const cmd = testCommand(dir);
  if (cmd && !cmd.startsWith('python3 -m pytest')) return [{ id: cmd, cmd }];
  const units: TestUnit[] = [];
  for (const file of findTestFiles(dir)) {
    const c = testFileCommand(file);
    if (!c || units.some((u) => u.cmd === c)) continue;
    units.push({ id: file, cmd: c, file });
  }
  return units.length ? units : cmd ? [{ id: cmd, cmd }] : [];
}
