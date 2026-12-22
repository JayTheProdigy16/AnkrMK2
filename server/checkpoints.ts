/**
 * Checkpoints for workspaces: each workspace folder is a git repository, snapshotted before every
 * write_file (so edits made by commands since the last snapshot are kept too) and committed after.
 * workspace_history lists, shows and restores versions, so a bad write can be undone.
 * Ankr's own bookkeeping (.ankr/) and dependency folders are left out.
 */
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const IGNORE = '.ankr/\nnode_modules/\n.venv/\n__pycache__/\n*.log\n';
const MAX_OUT = 20_000;

export class Checkpoints {
  private chains = new Map<string, Promise<unknown>>();

  /** One git operation at a time per workspace (git's index lock). */
  private serial<T>(dir: string, f: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(dir) ?? Promise.resolve()).then(f, f);
    this.chains.set(dir, next.catch(() => {}));
    return next;
  }

  private git(dir: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile('git', ['-C', dir, '-c', 'user.name=Ankr', '-c', 'user.email=ankr@localhost', '-c', 'commit.gpgsign=false', ...args],
        { maxBuffer: 16 << 20, timeout: 60_000 }, (e, out, err) => (e ? reject(new Error((err || e.message).trim())) : resolve(out)));
    });
  }

  private async ensure(dir: string) {
    if (existsSync(join(dir, '.git'))) return;
    await this.git(dir, ['init', '-q']);
    if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), IGNORE);
  }

  /** Commit whatever changed in the workspace (nothing if nothing did). Never throws: checkpoints must not break a write. */
  snapshot(dir: string, message: string): Promise<boolean> {
    return this.serial(dir, async () => {
      try {
        await this.ensure(dir);
        await this.git(dir, ['add', '-A']);
        if (!(await this.git(dir, ['status', '--porcelain'])).trim()) return false;
        await this.git(dir, ['commit', '-q', '--no-verify', '-m', message]);
        return true;
      } catch (e) {
        console.error(`[ankrd] workspace checkpoint in ${dir}: ${(e as Error).message}`);
        return false;
      }
    });
  }

  /** The latest checkpoint's id, or null when the workspace has none (or isn't a repository). */
  head(dir: string): Promise<string | null> {
    return this.serial(dir, async () => {
      if (!existsSync(join(dir, '.git'))) return null;
      return (await this.git(dir, ['rev-parse', '--short=12', 'HEAD']).catch(() => '')).trim() || null;
    });
  }

  /** Files changed between two checkpoints, as `git diff --stat` (clipped). Empty if none or on error. */
  diffStat(dir: string, from: string, to = 'HEAD'): Promise<string> {
    return this.serial(dir, async () => {
      const out = (await this.git(dir, ['diff', '--stat=100', from, to]).catch(() => '')).trim();
      return out.length > 1500 ? `${out.slice(0, 1500)}\n…` : out;
    });
  }

  /** Paths that differ between two checkpoints (a rename is a delete and an add). Empty on error. */
  changed(dir: string, from: string, to = 'HEAD'): Promise<string[]> {
    return this.serial(dir, async () =>
      (await this.git(dir, ['diff', '--no-renames', '--name-only', '-z', from, to]).catch(() => '')).split('\0').filter(Boolean));
  }

  /**
   * Put these paths back in the working tree as they were at `rev` (a path that did not exist then is
   * removed). Nothing is committed: the next snapshot records it, or `putBack(dir, 'HEAD', …)` undoes it.
   */
  putBack(dir: string, rev: string, paths: string[]): Promise<void> {
    return this.serial(dir, async () => {
      for (const path of paths) {
        const had = await this.git(dir, ['cat-file', '-e', `${rev}:${path}`]).then(() => true, () => false);
        if (had) await this.git(dir, ['checkout', rev, '--', `:(literal)${path}`]);
        else await rm(join(dir, path), { force: true });
      }
    });
  }

  log(dir: string, path?: string, n = 20): Promise<string> {
    return this.serial(dir, async () => {
      if (!existsSync(join(dir, '.git'))) return 'No checkpoints yet: they start with the first write_file in this workspace.';
      const out = await this.git(dir, ['log', `-n${Math.min(Math.max(n, 1), 100)}`, '--date=format:%Y-%m-%d %H:%M', '--format=%h  %ad  %s', '--', ...(path ? [path] : [])]).catch(() => '');
      return out.trim() || (path ? `No checkpoints touch ${path}.` : 'No checkpoints yet.');
    });
  }

  show(dir: string, rev: string, path?: string): Promise<string> {
    return this.serial(dir, async () => {
      const out = await this.git(dir, ['show', '--stat', '--patch', '--format=%h  %ad  %s', '--date=format:%Y-%m-%d %H:%M', rev, '--', ...(path ? [path] : [])]);
      return out.length > MAX_OUT ? `${out.slice(0, MAX_OUT)}\n… [diff cut at ${MAX_OUT} characters]` : out;
    });
  }

  /** Automatic rollback is narrower than an explicit restore. Only revert paths that
   * this worker actually wrote, and only while the tested snapshot is still current. */
  rollback(dir: string, before: string, tested: string, writes: Map<string,string>): Promise<void> {
    return this.serial(dir, async () => {
      const paths = (await this.git(dir, ['diff', '--no-renames', '--name-only', '-z', before, tested])).split('\0').filter(Boolean);
      if (!paths.length || paths.some(path => !writes.has(path)))
        throw new Error('The changes include files without a confirmed worker write. Review manually.');
      const exact = paths.map(path => ':(literal)' + path);
      for (const path of paths) {
        const lastWrite = writes.get(path)!;
        if (lastWrite !== tested) await this.git(dir, ['diff', '--quiet', lastWrite, tested, '--', ':(literal)' + path]);
      }
      if ((await this.git(dir, ['rev-parse', '--short=12', 'HEAD'])).trim() !== tested ||
          (await this.git(dir, ['status', '--porcelain'])).trim())
        throw new Error('The workspace changed while testing. Review manually.');
      await this.git(dir, ['restore', '--source=' + before, '--staged', '--worktree', '--', ...exact]);
      await this.git(dir, ['commit', '-q', '--no-verify', '-m', 'revert worker changes to ' + before, '--', ...exact]);
    });
  }

  /** Put a file (or the whole workspace) back as it was at `rev`, and record that as a new checkpoint. */
  restore(dir: string, rev: string, path?: string): Promise<string> {
    return this.serial(dir, async () => {
      if (!/^[0-9a-f]{4,40}$|^HEAD(~\d+)?$/i.test(rev)) throw new Error('version must be a checkpoint id from workspace_history log (or HEAD~N)');
      // Keep anything unsaved first, so the restore itself can be undone.
      await this.git(dir, ['add', '-A']);
      if ((await this.git(dir, ['status', '--porcelain'])).trim()) await this.git(dir, ['commit', '-q', '--no-verify', '-m', 'before restore']);
      await this.git(dir, ['checkout', rev, '--', path ?? '.']);
      if (!path) {
        // Files created after `rev` would linger: remove what isn't in that version (ignored files stay).
        const now = (await this.git(dir, ['ls-files'])).split('\n').filter(Boolean);
        const then = new Set((await this.git(dir, ['ls-tree', '-r', '--name-only', rev])).split('\n').filter(Boolean));
        const extra = now.filter((p) => !then.has(p));
        if (extra.length) await this.git(dir, ['rm', '-q', '--', ...extra]);
      }
      await this.git(dir, ['add', '-A']);
      const changed = (await this.git(dir, ['status', '--porcelain'])).trim();
      if (!changed) return `Nothing to restore: ${path ?? 'the workspace'} already matches ${rev}.`;
      await this.git(dir, ['commit', '-q', '--no-verify', '-m', `restore ${path ?? 'workspace'} to ${rev}`]);
      return `Restored ${path ?? 'the workspace'} to ${rev} (${changed.split('\n').length} file${changed.split('\n').length === 1 ? '' : 's'} changed). This restore is itself a checkpoint, so it can be undone the same way.`;
    });
  }
}
