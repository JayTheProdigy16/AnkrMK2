// Runs every suite in tests/ (each is a standalone script that exits non-zero on failure).
// Usage: node tests/run.mjs [name…]   e.g. node tests/run.mjs routing schedule
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const want = process.argv.slice(2);
const suites = readdirSync(dir).filter((f) => f.endsWith('.test.mjs') && (!want.length || want.some((w) => f.startsWith(w))));
let failed = 0;
for (const f of suites) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(dir, f)], { encoding: 'utf8', timeout: 600_000, cwd: join(dir, '..') });
  const out = `${r.stdout}${r.stderr}`;
  const last = out.trim().split('\n').filter((l) => !l.startsWith('[ankrd]')).at(-1) ?? '';
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.replace('.test.mjs', '').padEnd(12)} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s  ${ok ? last : ''}`);
  if (!ok) console.log(out.split('\n').filter((l) => !l.startsWith('[ankrd]')).slice(-25).join('\n'));
}
console.log(failed ? `${failed} of ${suites.length} suites failed` : `all ${suites.length} suites passed`);
process.exit(failed ? 1 : 0);
