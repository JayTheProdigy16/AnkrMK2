/**
 * Small, pure helpers for the agent loop's deliverable and loop checks (agents.ts uses them):
 * - which files a request asks to have written (when it does not list `deliverables`);
 * - plans whose deliverable comes only from a task that waits on the others;
 * - runs of one program that keep giving the same result.
 */
import { createHash } from 'node:crypto';
import { readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import type { Task } from './types.ts';

const EXT = 'jsonl?|csv|tsv|md|markdown|txt|html?|xml|ya?ml|toml|ini|cfg|conf|py|ipynb|[cm]?js|tsx?|jsx|sh|sql|go|rs|rb|java|kt|swift|cs|php|c|h|cc|cpp|hpp|r|png|jpe?g|svg|gif|pdf|log|out|diff|patch|tex|dot|parquet|xlsx|dat|bin|wasm';
/** A relative file path with a known extension, bare or inside quotes/backticks. */
const PATH = new RegExp(String.raw`(?:^|[\s(\[{"'\x60:,=*])((?:\.\/)?[\w@-][\w@.-]*(?:\/[\w@.-]+)*\.(?:${EXT}))(?=$|[\s)\]}"'\x60:;,!?*]|\.(?:\s|$))`, 'gi');
const WRITE = /^(?:write|writes|writing|written|produce|produces|producing|output|outputs|save|saves|saving|saved|create|creates|creating|generate|generates|generating|emit|emits|store|stores|export|exports|deliver|delivers|dump|dumps|put|place|record|records)$/i;
const VERB = /\b(write|writes|writing|written|produce|produces|producing|output|outputs|save|saves|saving|saved|create|creates|creating|generate|generates|generating|emit|emits|store|stores|export|exports|deliver|delivers|dump|dumps|put|place|record|records|read|reads|reading|load|loads|loading|parse|parses|use|uses|using|from|open|opens|edit|edits|modify|modifies|fix|fixes|update|updates|change|changes|import|imports|run|runs|execute|executes|test|tests|given|see|existing|inspect|inspects|check|checks|compare|keep|preserve|contains|in)\b/gi;
/** "Node.js script", "Vue.js app": names of things, not files. */
const NOT_FILES = /^(?:node|vue|next|nuxt|react|three|d3|chart|express|deno|angular|ember|backbone|socket\.io|p5|tf|alpine|ext|knockout)\.js$/i;

/**
 * The files a request asks to have written: paths named right after a verb like write, produce,
 * output or save ("Write `capacity.json` in the workspace root", "save the report to out/report.md").
 * Paths that are read, used or edited, absolute paths and paths in code blocks are not counted.
 */
export function inferDeliverables(text: string, max = 8): string[] {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  const out: string[] = [];
  for (const m of prose.matchAll(PATH)) {
    const path = m[1].replace(/^\.\//, '');
    const at = m.index! + m[0].indexOf(m[1]);
    if (NOT_FILES.test(path) || out.includes(path) || /^\.\.?\//.test(path)) continue;
    if (prose[at - 1] === '/' || prose.slice(Math.max(0, at - 3), at).includes('://')) continue;
    // A question about writing a file ("how do I write config.yaml?") does not ask for it.
    if (prose.slice(at + m[1].length).match(/[!?\n]|\.(?:\s|$)/)?.[0] === '?') continue;
    // The clause the path is in: back to the last sentence end or line break.
    let before = prose.slice(Math.max(0, at - 120), at);
    const cut = Math.max(before.lastIndexOf('\n'), ...[...before.matchAll(/[.!?;](?=\s)/g)].map((x) => x.index!));
    if (cut >= 0) before = before.slice(cut + 1);
    if (/\b(?:deliverables?|output(?: file)?|result file|outputs? to|save (?:it|them|the results?) (?:as|to|in))\s*[:=]?\s*[`"'*]*$/i.test(before)) { out.push(path); continue; }
    const verbs = [...before.matchAll(VERB)];
    // "in" alone is a place ("write X in the root"), not what happens to the file: skip it when looking back.
    const last = verbs.filter((v) => v[1].toLowerCase() !== 'in').at(-1);
    if (!last || !WRITE.test(last[1])) continue;
    if (/\b(?:not|never|don'?t|doesn'?t|without|no need to|avoid)\s+(?:\w+\s+)?$/i.test(before.slice(0, last.index))) continue;
    out.push(path);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Inferred outputs without the files that already exist: those are inputs to work on, not files to
 * create. A path counts as existing when a workspace file is it or ends with it, so a bare "worker.ts"
 * matches src/jobs/worker.ts anywhere in the tree. `files` are workspace-relative paths.
 */
export function newOutputs(paths: string[], files: string[]): string[] {
  return paths.filter((p) => !files.some((f) => f === p || f.endsWith(`/${p}`)));
}

/** Workspace-relative file paths under `dir`, skipping dependency, VCS and Ankr folders; at most `max`. */
export function listTree(dir: string, max = 20_000): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    let entries: Dirent[];
    try { entries = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= max) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path); }
      else out.push(path);
    }
  };
  walk('');
  return out;
}
const SKIP_DIRS = new Set(['node_modules', '.git', '.ankr', '__pycache__', '.venv', 'venv', 'target', '.next', '.cache']);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does this text name the file (its path, or its file name alone)? */
export function mentions(text: string, path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return new RegExp(`(?:^|[^\\w.-])(?:${esc(path)}|${esc(base)})(?![\\w-]|\\.\\w)`, 'i').test(text);
}

const MERGE = /\b(merge|combine|integrat|assembl|consolidat|aggregat|final|compile|collect|join)/i;

/**
 * Why a plan leaves a deliverable to the end, or null. A deliverable produced only by tasks that wait
 * on others (a final "merge" step) is never written when those run long: the work happens, the file
 * doesn't. When no task names the file, a merge-like task waiting on two or more others counts as its producer.
 */
export function planProblem(tasks: Task[], deliverables: string[]): string | null {
  const open = tasks.filter((t) => t.status !== 'done');
  const deps = (t: Task) => (t.after ?? []).filter((id) => open.some((o) => o.id === id));
  for (const d of deliverables) {
    let makers = open.filter((t) => mentions(`${t.title} ${t.note ?? ''}`, d));
    if (!makers.length && open.length > 1) makers = open.filter((t) => deps(t).length >= 2 && MERGE.test(`${t.title} ${t.note ?? ''}`));
    if (!makers.length || makers.some((t) => !deps(t).length)) continue;
    const who = makers.map((t) => `${t.id} ("${t.title.slice(0, 60)}")`).join(', ');
    const waits = [...new Set(makers.flatMap(deps))].join(', ');
    return `Plan not saved: ${d} is written only by task ${who}, which waits on ${waits}. If those run long, ${d} is never written. Give ${d} to one task that starts now: it writes a complete first version early, and the other tasks add to it. Or leave the merge out of the plan and write ${d} yourself when their reports are in.`;
  }
  return null;
}

/**
 * The program a command runs, for spotting repeated runs whatever their flags: "python3 opt.py
 * --seed 4" and "cd src && python3 opt.py -n 9" are both "python3 opt.py". Null for commands that
 * only look (those repeat harmlessly and have their own loop checks).
 */
export function echoKey(command: string): string | null {
  let c = command.trim().replace(/^(?:cd\s+\S+\s*&&\s*)+/, '');
  c = c.replace(/^(?:(?:[A-Za-z_]\w*=\S*|time|timeout\s+\S+|nice|env)\s+)+/, '');
  const words = c.split(/\s+/).filter(Boolean);
  const prog = words[0]?.split('/').pop();
  if (!prog || /^(ls|cat|head|tail|grep|rg|find|echo|printf|wc|stat|pwd|which|git|diff|jq|sed|awk|sort|true|false|test|\[)$/.test(prog)) return null;
  // The script or subcommand it runs, not a flag's value ("--n 4").
  const arg = words.slice(1).find((w) => !w.startsWith('-') && !/[|&;<>]/.test(w) && /[./]|^[a-z][\w-]*$/i.test(w));
  return arg ? `${prog} ${arg}` : prog;
}

/** A command's result for comparing runs: the exit line and last lines, with times and dates masked. */
export function outputSignature(result: string): string {
  const lines = result.split('\n');
  const tail = [lines[0], ...lines.slice(1).filter((l) => l.trim()).slice(-4)].join('\n')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g, '#date')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|s|sec|secs|seconds|min|minutes)\b/g, '#time')
    .replace(/\b0x[0-9a-f]+\b/gi, '#addr')
    .replace(/\s+/g, ' ');
  return createHash('sha1').update(tail).digest('hex');
}
