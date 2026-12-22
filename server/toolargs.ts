/**
 * Tool-call arguments as models actually send them. Local models get the JSON wrong in a handful of
 * recurring ways (double-encoded strings, a code fence around the object, an {"arguments": …}
 * wrapper, "5" for 5); those are repaired here. What can't be repaired comes back as a precise
 * error naming the expected parameters, so the model can fix the call instead of guessing.
 */

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  description?: string;
};

export interface ToolDef { type: 'function'; function: { name: string; description?: string; parameters?: Schema } }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parse raw argument text into an object. Returns an error message instead of throwing. */
export function parseArgs(raw: string | undefined): { args: Record<string, unknown> } | { error: string } {
  const text = (raw ?? '').trim();
  if (!text || text === 'null') return { args: {} };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    // A code fence or chatter around the object: take the outermost {...}.
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    try {
      if (a < 0 || b <= a) throw e;
      v = JSON.parse(text.slice(a, b + 1));
    } catch {
      return { error: `arguments are not valid JSON (${(e as Error).message}): ${text.slice(0, 200)}${text.length > 200 ? '…' : ''}` };
    }
  }
  // Double-encoded: the object arrived as a JSON string.
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { /* reported below */ }
  }
  if (v === null || v === undefined) return { args: {} };
  if (!isObj(v)) return { error: `arguments must be a JSON object, got ${Array.isArray(v) ? 'an array' : typeof v}` };
  return { args: v };
}

/** Unwrap {"arguments": {...}} when the tool has no parameter of that name. */
function unwrap(args: Record<string, unknown>, schema: Schema | undefined): Record<string, unknown> {
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'arguments' || schema?.properties?.arguments) return args;
  const inner = args.arguments;
  if (isObj(inner)) return inner;
  if (typeof inner === 'string') {
    const p = parseArgs(inner);
    if ('args' in p) return p.args;
  }
  return args;
}

/** Check (and gently coerce) one value against its schema. Pushes problems onto `errors`. */
function check(v: unknown, s: Schema, path: string, errors: string[]): unknown {
  const t = s.type;
  if (t === 'string') {
    if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
    if (typeof v !== 'string') { errors.push(`${path} must be a string`); return v; }
  } else if (t === 'integer' || t === 'number') {
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) v = Number(v);
    if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${path} must be ${t === 'integer' ? 'an integer' : 'a number'}`); return v; }
    if (t === 'integer' && !Number.isInteger(v)) v = Math.trunc(v as number);
  } else if (t === 'boolean') {
    if (v === 'true' || v === 'false') v = v === 'true';
    if (typeof v !== 'boolean') { errors.push(`${path} must be true or false`); return v; }
  } else if (t === 'array') {
    if (typeof v === 'string') { try { const p = JSON.parse(v); if (Array.isArray(p)) v = p; } catch { /* reported below */ } }
    // A lone value for a list of scalars (after: "2", or 2) is that one item: wrap it, or a comma list split.
    const scalarItems = s.items && (s.items.type === 'string' || s.items.type === 'integer' || s.items.type === 'number');
    if (scalarItems && (typeof v === 'string' || typeof v === 'number')) v = typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : [v];
    if (!Array.isArray(v)) { errors.push(`${path} must be an array`); return v; }
    if (s.items) v = v.map((x, i) => check(x, s.items!, `${path}[${i}]`, errors));
  } else if (t === 'object') {
    if (typeof v === 'string') { const p = parseArgs(v); if ('args' in p) v = p.args; }
    if (!isObj(v)) { errors.push(`${path} must be an object`); return v; }
    v = checkObject(v, s, path, errors);
  }
  if (s.enum && !s.enum.includes(v)) errors.push(`${path} must be one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')}`);
  return v;
}

function checkObject(obj: Record<string, unknown>, s: Schema, path: string, errors: string[]) {
  const out: Record<string, unknown> = { ...obj };
  const props = s.properties ?? {};
  for (const [k, ps] of Object.entries(props)) {
    // null stands for "not given" in many models' output.
    if (out[k] === null) delete out[k];
    if (out[k] !== undefined) out[k] = check(out[k], ps, path ? `${path}.${k}` : k, errors);
  }
  const missing = (s.required ?? []).filter((k) => out[k] === undefined);
  if (missing.length) {
    const unknown = Object.keys(out).filter((k) => !(k in props));
    errors.push(`missing required ${missing.map((k) => `"${path ? `${path}.` : ''}${k}"`).join(', ')}${unknown.length ? ` (got unknown ${unknown.map((k) => `"${k}"`).join(', ')})` : ''}`);
  }
  return out;
}

/** One line per parameter, for error messages: `path (string, required)`. */
export function signature(def: ToolDef) {
  const s = def.function.parameters ?? {};
  const req = new Set(s.required ?? []);
  const ps = Object.entries(s.properties ?? {}).map(([k, p]) => `${k} (${p.enum ? p.enum.map(String).join('|') : p.type ?? 'any'}${req.has(k) ? ', required' : ''})`);
  return ps.length ? ps.join(', ') : 'no parameters';
}

/**
 * Parse, repair and validate a call's arguments against the tool's schema. On success the
 * returned args are coerced (numbers from numeric strings, etc.); otherwise `error` says what to fix.
 */
export function prepareArgs(def: ToolDef, raw: string | undefined): { args: Record<string, any> } | { error: string } {
  const parsed = parseArgs(raw);
  if ('error' in parsed) return { error: `${parsed.error}. Send one JSON object with these parameters: ${signature(def)}.` };
  const schema = def.function.parameters;
  const args = unwrap(parsed.args, schema);
  if (!schema) return { args };
  const errors: string[] = [];
  const out = checkObject(args, schema, '', errors);
  if (errors.length) return { error: `invalid arguments for ${def.function.name}: ${errors.join('; ')}. Parameters: ${signature(def)}.` };
  return { args: out };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function distance(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** Names models reach for from other harnesses, mapped to ours. Suggestions only: never executed as-is. */
const ALIASES: Record<string, string> = {
  bash: 'run_command', shell: 'run_command', exec: 'run_command', execute: 'run_command', terminal: 'run_command', runshell: 'run_command',
  read: 'read_file', cat: 'read_file', readfile: 'read_file', open: 'read_file',
  write: 'write_file', createfile: 'write_file', savefile: 'write_file',
  ls: 'list_files', listdir: 'list_files', listdirectory: 'list_files',
  search: 'web_search', websearch: 'web_search', googlesearch: 'web_search',
  fetch: 'fetch_url', webfetch: 'fetch_url', browse: 'fetch_url', geturl: 'fetch_url', openurl: 'fetch_url',
  ask: 'ask_user', askuser: 'ask_user', spawn: 'spawn_subagent', task: 'spawn_subagent', subagent: 'spawn_subagent',
};

/** The tool a mistyped name most likely meant, if one is close enough to suggest. */
export function suggestTool(name: string, names: string[]): string | undefined {
  const n = norm(name);
  if (!n) return undefined;
  const exact = names.find((x) => norm(x) === n);
  if (exact) return exact;
  const alias = ALIASES[n];
  if (alias && names.includes(alias)) return alias;
  let best: string | undefined;
  let bestD = Infinity;
  for (const x of names) {
    const dd = distance(n, norm(x));
    if (dd < bestD) { bestD = dd; best = x; }
  }
  return bestD <= 2 ? best : undefined;
}
