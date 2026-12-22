import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { parseArgs, prepareArgs, suggestTool } = await import(S + 'toolargs.ts');
const { repairHistory, promptSections } = await import(S + 'agents.ts');
const { Scheduler, laneCap } = await import(S + 'scheduler.ts');
const { DEFAULT_POLICY } = await import(S + 'config.ts');
const { BASE_TOOLS, ORCHESTRATOR_TOOLS, offloadResult, execTool, fileDigest } = await import(S + 'tools.ts');

let n = 0; const t = (name, f) => { f(); n++; console.log('ok', name); };

// Engine affinity: a conversation's requests stay on the engine it is on (its prefix cache) while that engine is usable.
{
  const eng = (id) => ({ status: { id, label: id.toUpperCase(), state: 'up', roles: ['interactive', 'subagent', 'background'], slots: { busy: 0 }, limit: 1, gpus: [] }, cool: false, cooling() { return this.cool; }, countTokens() {} });
  const a = eng('a'), b = eng('b');
  const sched = new Scheduler({ list: () => [a, b] }, { ...DEFAULT_POLICY }, () => null);
  const ask = (req) => { let reason; const p = sched.acquire({ messages: [], priority: 'subagent', ...req }, new AbortController().signal, (_pos, r) => { reason = r; }); return { p, reason: () => reason }; };
  const where = async (req) => { const s = await ask(req).p; s.release(); return s.engine.status.id; };
  globalThis.__affinity = (async () => {
    assert.equal(await where({ pool: ['b'], spread: true }), 'b', 'no affinity: its pool');
    assert.equal(await where({ pool: ['b'], spread: true, prefer: 'a' }), 'a', 'affinity beats the pool while the bound engine is free');
    // bound engine busy: wait for it, even though the pool engine is free
    const hold = await ask({ pool: ['a'] }).p;
    const w = ask({ pool: ['b'], prefer: 'a' });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(w.reason(), /^A busy \(this agent stays on it/);
    hold.release();
    assert.equal((await w.p).engine.status.id, 'a'); (await w.p).release();
    // bound engine down or benched: the conversation moves
    a.status.state = 'down';
    assert.equal(await where({ pool: ['a', 'b'], prefer: 'a' }), 'b', 'bound engine down → moves');
    a.status.state = 'up'; a.cool = true;
    assert.equal(await where({ pool: ['a', 'b'], prefer: 'a' }), 'b', 'bound engine benched → moves');
    a.cool = false;
    // an explicitly named engine still wins over affinity
    assert.equal(await where({ engine: 'b', prefer: 'a' }), 'b');
  })();
  await globalThis.__affinity;
  n++; console.log('ok engine affinity in the scheduler');
}

// Interactive reserve: subagents fill an engine only up to limit − reserve; a chat message takes the last lane at once.
{
  const e = { status: { id: 'e', label: 'E', state: 'up', roles: ['interactive', 'subagent', 'background'], slots: { busy: 0 }, limit: 3, gpus: [] }, cooling: () => false, countTokens() {} };
  const sched = new Scheduler({ list: () => [e] }, { ...DEFAULT_POLICY, maxSubagents: 10 }, () => null);
  const ask = (priority) => { let reason, got = false; const p = sched.acquire({ messages: [], priority }, new AbortController().signal, (_pos, r) => { reason = r; }); p.then(() => { got = true; }); return { p, reason: () => reason, got: () => got }; };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  globalThis.__reserve = (async () => {
    const s1 = ask('subagent'), s2 = ask('subagent'), s3 = ask('subagent');
    await tick();
    assert.ok(s1.got() && s2.got() && !s3.got(), 'two of three lanes go to subagents');
    assert.match(s3.reason(), /engines busy; the last lane is kept free for chat messages/);
    const chat = ask('interactive'); await tick();
    assert.ok(chat.got(), 'a chat message gets the reserved lane at once');
    (await chat.p).release(); await tick();
    assert.ok(!s3.got(), 'the freed reserve lane does not go to the waiting subagent');
    (await s1.p).release(); await tick();
    assert.ok(s3.got(), 'a subagent lane freed → the waiting subagent runs');
    (await s2.p).release(); (await s3.p).release();
    // reserve 0 turns it off; a one-lane engine never reserves its only lane
    assert.equal(laneCap(4, 0), 4); assert.equal(laneCap(4), 3); assert.equal(laneCap(1, 1), 1); assert.equal(laneCap(4, 9), 1);
  })();
  await globalThis.__reserve;
  n++; console.log('ok interactive reserve lane in the scheduler');
}

t('promptSections splits at headings and memory blocks', () => {
  const m = promptSections('You are X.\n\n## Env\n- a\n\n## Memory\nrules\n\n<SOUL.md>\ns\n</SOUL.md>\n\n<USER.md>\nu\n</USER.md>\n\n## Skills\n- k\n\n## Env\n- dup');
  assert.deepEqual([...m.keys()], ['(preamble)', '## Env', '## Memory', '<SOUL.md>', '<USER.md>', '## Skills', '## Env (2)']);
  assert.equal(m.get('<USER.md>'), '<USER.md>\nu\n</USER.md>');
  assert.equal(m.get('## Memory'), '## Memory\nrules');
});
const def = (name) => ORCHESTRATOR_TOOLS.find((d) => d.function.name === name);

t('parse empty/null', () => { assert.deepEqual(parseArgs(''), { args: {} }); assert.deepEqual(parseArgs('null'), { args: {} }); });
t('parse fenced', () => assert.deepEqual(parseArgs('```json\n{"a":1}\n```'), { args: { a: 1 } }));
t('parse double-encoded', () => assert.deepEqual(parseArgs(JSON.stringify(JSON.stringify({ a: 1 }))), { args: { a: 1 } }));
t('parse array rejected', () => assert.match(parseArgs('[1]').error, /JSON object, got an array/));
t('parse garbage', () => assert.match(parseArgs('{"a":').error, /not valid JSON/));
t('coerce ints and unwrap', () => {
  const r = prepareArgs(def('read_file'), JSON.stringify({ arguments: { path: 'a.txt', offset: '5', limit: 10.7 } }));
  assert.deepEqual(r.args, { path: 'a.txt', offset: 5, limit: 10 });
});
t('unwrap string-encoded arguments', () => {
  const r = prepareArgs(def('read_file'), JSON.stringify({ arguments: JSON.stringify({ path: 'b' }) }));
  assert.deepEqual(r.args, { path: 'b' });
});
t('missing required names unknown keys', () => {
  const r = prepareArgs(def('read_file'), '{"file_path":"x"}');
  assert.match(r.error, /missing required "path" \(got unknown "file_path"\)/);
  assert.match(r.error, /Parameters: path \(string, required\)/);
});
t('bool coercion + nulls dropped', () => {
  const r = prepareArgs(def('write_file'), '{"path":"f","content":"x","append":"true"}');
  assert.equal(r.args.append, true);
  assert.equal(prepareArgs(def('write_file'), '{"path":"f","content":"x","append":null}').args.append, undefined);
});
t('enum checked', () => assert.match(prepareArgs(def('update_task'), '{"id":"1","status":"finished"}').error, /status must be one of/));
t('nested array items', () => {
  assert.match(prepareArgs(def('set_tasks'), '{"tasks":[{"id":"1"}]}').error, /missing required "tasks\[0\].title"/);
  assert.deepEqual(prepareArgs(def('set_tasks'), '{"tasks":"[{\\"title\\":\\"x\\"}]"}').args, { tasks: [{ title: 'x' }] });
});
t('number to string param', () => assert.equal(prepareArgs(def('run_command'), '{"command":42}').args.command, '42'));
const names = ORCHESTRATOR_TOOLS.map((d) => d.function.name);
t('suggest', () => {
  assert.equal(suggestTool('ReadFile', names), 'read_file');
  assert.equal(suggestTool('bash', names), 'run_command');
  assert.equal(suggestTool('web_serch', names), 'web_search');
  assert.equal(suggestTool('totally_else', names), undefined);
});

t('repair: missing results get outcome unknown, orphans/dupes dropped, nameless dropped', () => {
  const call = (id, name = 'run_command') => ({ id, type: 'function', function: { name, arguments: '{}' } });
  const h = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    { role: 'tool', tool_call_id: 'zz', content: 'orphan' },
    { role: 'assistant', content: '', tool_calls: [call('a'), call('b'), call('n', '  ')] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'tool', tool_call_id: 'a', content: 'A dup' },
    { role: 'tool', tool_call_id: 'n', content: 'nameless result' },
    { role: 'user', content: 'later' },
    { role: 'tool', tool_call_id: 'b', content: 'late b' },
    { role: 'assistant', content: '', tool_calls: [call('x', '')] },
    { role: 'assistant', content: '' },
    { role: 'assistant', content: 'final' },
  ];
  const sys = h[0];
  repairHistory(h);
  assert.equal(h[0], sys, 'identity kept');
  assert.deepEqual(h.map((m) => `${m.role}:${m.tool_call_id ?? ''}:${m.content.slice(0, 12)}`), [
    'system::s', 'user::u', 'assistant::', 'tool:a:A', 'tool:b:Interrupted:', 'user::later', 'assistant::final',
  ]);
  assert.equal(h[2].tool_calls.length, 2);
  const before = [...h]; repairHistory(h); assert.deepEqual(h, before, 'idempotent');
});

const dir = mkdtempSync(join(tmpdir(), 'ankr-unit-'));
const store = join(dir, 'tool-results');
const small = await offloadResult(store, 'r1', 'c1', 'x'.repeat(29_000));
assert.equal(small.length, 29_000, 'up to about 30,000 characters stay inline');
const big = Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
const off = await offloadResult(store, 'r1', 'call/1', big, 0.35);
const path = off.match(/saved at (\S+):/)[1];
t('offload saves full text outside the workspace and previews ends', () => {
  assert.equal(readFileSync(path, 'utf8'), big);
  assert.ok(off.length < 21_500, `preview size ${off.length}`);
  assert.match(off, /^\[Output too long to show in full: \d+ characters, 5000 lines/);
  assert.match(off, /read the parts you need with read_file and that path/);
  assert.ok(off.includes('line 0 ') && off.includes('line 4999 '));
  assert.ok(path.startsWith(join(store, 'r1') + '/'), path);
});
const env = { root: dir, searxng: [], signal: new AbortController().signal };
await execTool('write_file', { path: 'p.txt', content: 'one\n' }, env);
const app = await execTool('write_file', { path: 'p.txt', content: 'two\n', append: true }, env);
t('append', () => { assert.equal(readFileSync(join(dir, 'p.txt'), 'utf8'), 'one\ntwo\n'); assert.match(app, /appended 4 bytes to p.txt \(now 8 bytes\)/); });
const d1 = await fileDigest(dir, 'p.txt');
t('digest', async () => { assert.equal(typeof d1, 'string'); });
assert.equal(await fileDigest(dir, 'nope.txt'), null);
assert.equal(await fileDigest(dir, '../../etc/passwd'), null);
const out = await execTool('run_command', { command: 'seq 1 2000000; echo LAST_LINE' }, env);
t('command output keeps real tail', () => {
  assert.ok(out.endsWith('LAST_LINE'), out.slice(-100));
  assert.ok(out.startsWith('exit 0\n1\n2\n'));
});
const out2 = await execTool('run_command', { command: 'printf "\\xc3"; printf "\\xa9 ok"' }, env);
t('utf8 split across chunks', () => assert.match(out2, /é ok/));
rmSync(dir, { recursive: true, force: true });
console.log(`${n} checks passed`);
const { joinContinuation: j } = await import(S + 'agents.ts');
assert.equal(j('The quick brown fox jumps over', 'jumps over the lazy dog.'), 'The quick brown fox jumps over the lazy dog.');
assert.equal(j('abc', ' def'), 'abc def');
assert.equal(j('Sum: 12345678', '5678 more'), 'Sum: 123456785678 more', 'no mid-word overlap');
assert.equal(j('x', 'y'), 'xy');
console.log('ok joinContinuation');
