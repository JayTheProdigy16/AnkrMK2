// Summarize either an isolated smoke run or a bench checkout's task/tN/result.json files.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summarize(rows) {
  const invalid = (r) => r.graderError || r.contaminated?.length || r.status === 'harness_error';
  const valid = rows.filter((r) => !invalid(r));
  const metrics = rows.flatMap((r) => Object.values(r.metrics ?? {}));
  const sum = (field) => metrics.reduce((n, s) => n + (s[field] ?? 0), 0);
  const prompt = sum('prompt'),
    cached = sum('cached');
  return {
    attempts: rows.length,
    graded: valid.length,
    graderErrors: rows.filter((r) => r.graderError).length,
    harnessErrors: rows.filter((r) => r.status === 'harness_error').length,
    contaminated: rows.filter((r) => r.contaminated?.length).length,
    timeouts: rows.filter((r) => r.status === 'timeout' || r.error === 'timeout').length,
    solved: valid.filter((r) => r.solved ?? r.pass).length,
    score: mean(valid.map((r) => r.score ?? Number(Boolean(r.pass)))),
    meanMs: mean(valid.map((r) => r.ms).filter(Number.isFinite)),
    ...(metrics.length
      ? {
          prompt,
          cached,
          uncached: prompt - cached,
          cacheFraction: prompt ? cached / prompt : null,
          output: sum('output'),
          queueMs: sum('queueMs'),
          turns: sum('turns'),
          failures: sum('failures'),
          redundant: sum('redundant'),
          idle: sum('idle'),
          migrations: sum('migrations'),
        }
      : {}),
  };
}

export function report(dir) {
  const smoke = join(dir, 'results.json');
  const rows = existsSync(smoke)
    ? read(smoke)
    : readdirSync(dir, { recursive: true })
        .filter((f) => /^[^/]+\/t\d+\/result\.json$/.test(f))
        .map((f) => read(join(dir, f)));
  if (!rows.length) throw Error('No benchmark trials in ' + dir);
  return {
    overall: summarize(rows),
    tasks: Object.fromEntries(
      Object.entries(Object.groupBy(rows, (r) => r.name ?? r.task)).map(([name, group]) => [name, summarize(group)]),
    ),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  if (!dirs.length) throw Error('Pass one or more benchmark result directories.');
  console.log(
    JSON.stringify(
      dirs.map((dir) => ({ dir, ...report(resolve(dir)) })),
      null,
      2,
    ),
  );
}
