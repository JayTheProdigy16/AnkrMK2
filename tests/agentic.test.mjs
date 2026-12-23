// Agentic Mode: how steps read, which chat the conversation shows, the stage, the compositions,
// and the reducer's mode/front/conversation rules. Pure: no node, no browser.
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent('export async function resolve(s, c, next) { try { return await next(s, c); } catch (e) { if (s.startsWith(".")) return next(s + ".ts", c); throw e; } }'));

const { reducer, makePane } = await import('../src/lib/store.ts');
const A = await import('../src/lib/agentic.ts');
let checks = 0;
const check = (name, f) => { try { f(); checks++; } catch (e) { console.error('FAIL', name); throw e; } };

const base = () => ({ panes: {}, workspaces: [{ id: 'w1', name: 'Main', layout: null, focus: null, max: null }], activeWs: 'w1', palette: false, sidebar: true, archive: [] });
const tool = (name, arg, state = 'done', extra = {}) => ({ id: 'tool-' + Math.random().toString(36).slice(2), role: 'agent', text: '', ts: Date.now(), tool: { name, arg, state, ...extra } });

check('steps read as App · Action target', () => {
  assert.deepEqual(A.describeStep({ name: 'write_file', arg: 'notes/plan.md (120 chars)' }), { app: 'Files', action: 'Write', target: 'notes/plan.md' });
  assert.deepEqual(A.describeStep({ name: 'web_search', arg: 'rust word count' }), { app: 'Web', action: 'Search', target: '“rust word count”' });
  assert.equal(A.describeStep({ name: 'fetch_url', arg: 'https://www.example.org/a/b' }).target, 'example.org/a/b');
  assert.deepEqual(A.describeStep({ name: 'ssh_command', arg: 'gpubox: nvidia-smi' }), { app: 'SSH', action: 'gpubox', target: 'nvidia-smi' });
  assert.equal(A.describeStep({ name: 'run_command', arg: 'npm test' }).app, 'Terminal');
  assert.equal(A.describeStep({ name: 'list_files', arg: '.' }).target, 'the workspace');
  assert.deepEqual(A.describeStep({ name: 'desktop', arg: 'act type hello world' }), { app: 'Desktop', action: 'Type', target: '“hello world”' });
  assert.deepEqual(A.describeStep({ name: 'desktop', arg: 'act hotkey ctrl+t' }), { app: 'Desktop', action: 'Press', target: 'ctrl+t' });
  assert.equal(A.describeStep({ name: 'desktop', arg: 'status' }).action, 'Check what works');
  assert.deepEqual(A.describeStep({ name: 'spawn_subagent', arg: 'Write the word counter' }), { app: 'Workers', action: 'Write the word counter', target: '' });
  // Unknown tools still read as words, and a long argument stays one short line.
  const odd = A.describeStep({ name: 'frobnicate_things', arg: 'x'.repeat(500) + '\nsecond line' });
  assert.equal(odd.action, 'Frobnicate things');
  assert.ok(odd.target.length <= 64 && !odd.target.includes('\n'));
});

check('thread groups consecutive steps and hides ask_user calls', () => {
  const msgs = [
    { id: 'u', role: 'user', text: 'hi', ts: 1 },
    tool('read_file', 'a'), tool('ask_user', ''), tool('read_file', 'b'),
    { id: 'a', role: 'agent', text: 'done', ts: 2 },
    { id: 'empty', role: 'agent', text: '', ts: 3 },
  ];
  const items = A.threadItems(msgs);
  assert.deepEqual(items.map((i) => i.kind), ['user', 'steps', 'agent']);
  assert.equal(items[1].steps.length, 2);
});

check('the conversation: chosen chat, else focused (a worker means its parent), else newest; "" means new', () => {
  let s = base();
  const old = makePane({ ws: 'w1', title: 'Old', messages: [{ id: 'm', role: 'user', text: 'x', ts: 1 }] });
  const recent = makePane({ ws: 'w1', title: 'Recent', messages: [{ id: 'm', role: 'user', text: 'y', ts: 9e12 }] });
  s = reducer(s, { type: 'addPanes', panes: [old, recent], place: false });
  assert.equal(A.agentChat(s, s.workspaces[0]).id, recent.id);
  const worker = makePane({ ws: 'w1', title: 'Worker', parentId: old.id });
  s = reducer(s, { type: 'addPanes', panes: [worker], place: false });
  s = { ...s, workspaces: [{ ...s.workspaces[0], focus: worker.id }] };
  assert.equal(A.agentChat(s, s.workspaces[0]).id, old.id);
  s = reducer(s, { type: 'agentChat', id: recent.id });
  assert.equal(A.agentChat(s, s.workspaces[0]).id, recent.id);
  s = reducer(s, { type: 'agentChat', id: null });
  assert.equal(A.agentChat(s, s.workspaces[0]), undefined);
});

check('mode toggles and leaving Agentic Mode sends the front pane back', () => {
  let s = base();
  const chat = makePane({ ws: 'w1', title: 'Chat' });
  const report = makePane({ ws: 'w1', title: 'Report', kind: 'report', parentId: chat.id });
  s = reducer(s, { type: 'addPanes', panes: [chat, report] });
  s = reducer(s, { type: 'mode' });
  assert.equal(s.mode, 'agentic');
  s = reducer(s, { type: 'front', id: report.id });
  assert.equal(s.workspaces[0].front, report.id);
  s = reducer(s, { type: 'mode' });
  assert.equal(s.mode, 'desktop');
  assert.equal(s.workspaces[0].front, null);
  assert.ok(s.workspaces[0].layout, 'the desktop layout is kept');
});

check('in Agentic Mode, focus picks the conversation or brings a pane in front; Desktop Mode is unchanged', () => {
  let s = { ...base(), mode: 'agentic' };
  const a = makePane({ ws: 'w1', title: 'A' }), b = makePane({ ws: 'w1', title: 'B' });
  const files = makePane({ ws: 'w1', title: 'Artifacts', kind: 'artifacts' });
  s = reducer(s, { type: 'addPanes', panes: [a, b, files] });
  s = reducer(s, { type: 'focus', id: b.id });
  assert.equal(s.workspaces[0].agent, b.id);
  s = reducer(s, { type: 'focus', id: files.id });
  assert.equal(s.workspaces[0].front, files.id);
  // Closing what is in front clears it.
  s = reducer(s, { type: 'closePane', id: files.id });
  assert.equal(s.workspaces[0].front, null);
  let d = base();
  d = reducer(d, { type: 'addPanes', panes: [a, files] });
  d = reducer(d, { type: 'focus', id: files.id });
  assert.equal(d.workspaces[0].front, undefined);
  assert.equal(d.workspaces[0].agent, undefined);
});

check('opening files in Agentic Mode brings the artifacts pane in front', () => {
  let s = { ...base(), mode: 'agentic' };
  s = reducer(s, { type: 'openArtifacts', ws: 'w1', file: 'out/x.md' });
  const art = Object.values(s.panes).find((p) => p.kind === 'artifacts');
  assert.equal(s.workspaces[0].front, art.id);
  s = reducer(s, { type: 'openArtifacts', ws: 'w1', file: 'out/y.md' });
  assert.equal(Object.values(s.panes).filter((p) => p.kind === 'artifacts').length, 1);
  assert.equal(s.panes[art.id].file, 'out/y.md');
});

check('the stage: live workers first, finished ones from activity, written files once, running commands', () => {
  let s = base();
  const chat = makePane({ ws: 'w1', title: 'Lead', messages: [
    tool('write_file', 'a.md (3 chars)', 'done', { result: 'wrote docs/a.md (3 bytes)' }),
    tool('edit_file', 'docs/a.md', 'done', { result: 'edited' }),
    tool('run_command', 'npm test', 'running', { live: 'PASS one\nPASS two' }),
  ], activity: [{ id: 'run-old', title: 'Old worker', worker: true, ended: true, review: 'accept' }] });
  const live = makePane({ ws: 'w1', title: 'Live worker', parentId: chat.id, status: 'thinking', runId: 'run-live', messages: [tool('web_search', 'q', 'running')] });
  const done = makePane({ ws: 'w1', title: 'Done worker', parentId: chat.id, status: 'idle', viewRun: 'run-done', messages: [{ id: 'x', role: 'agent', text: 'All set', ts: 5 }] });
  s = reducer(s, { type: 'addPanes', panes: [chat, live, done], place: false });
  const items = A.stageItems(s, s.panes[chat.id]);
  const keys = items.map((i) => i.kind + ':' + i.title);
  assert.ok(keys.indexOf('worker:Live worker') < keys.indexOf('worker:Done worker'));
  assert.ok(keys.includes('worker:Old worker'));
  assert.equal(items.filter((i) => i.kind === 'file').length, 1, 'the same file is shown once');
  assert.equal(items.find((i) => i.kind === 'file').path, 'docs/a.md');
  const term = items.find((i) => i.kind === 'terminal');
  assert.ok(term.running && term.entries[0].running && term.entries[0].output.includes('PASS two'));
  assert.equal(term.entries[0].command, 'npm test');
  assert.equal(items.find((i) => i.title === 'Live worker').doing, 'Search “q”');
  assert.ok(A.stageItems(s, s.panes[chat.id], 2).length === 2);
});

check('the terminal keeps this turn\'s commands after they finish, with how each ended', () => {
  let s = base();
  const chat = makePane({ ws: 'w1', title: 'Lead', messages: [
    { ...tool('run_command', 'echo old', 'done', { result: 'exit 0\nold' }), ts: 100 },
    { id: 'u2', role: 'user', text: 'next', ts: 200 },
    { ...tool('run_command', 'ls', 'done', { result: 'exit 0\na.md\nb.md', ms: 40 }), ts: 300 },
    { ...tool('run_command', 'false', 'done', { result: 'exit 1\n(no output)' }), ts: 310 },
    { ...tool('ssh_command', 'box: uptime', 'done', { result: 'exit 0\n\x1b[1mup 3 days\x1b[0m' }), ts: 320 },
    { ...tool('read_file', 'a.md', 'done', { result: 'x' }), ts: 330 },
  ] });
  s = reducer(s, { type: 'addPanes', panes: [chat], place: false });
  const items = A.stageItems(s, s.panes[chat.id]);
  const term = items.find((i) => i.kind === 'terminal');
  assert.ok(term && !term.running, 'finished commands stay on the stage');
  assert.deepEqual(term.entries.map((e) => e.command), ['ls', 'false', 'uptime'], 'only this turn, only commands');
  assert.deepEqual(term.entries.map((e) => e.code), ['0', '1', '0']);
  assert.equal(term.entries[0].output, 'a.md\nb.md');
  assert.equal(term.entries[1].output, '');
  assert.equal(term.entries[2].prompt, 'box $');
  assert.equal(term.entries[2].output, 'up 3 days', 'escape codes are dropped');
  assert.equal(A.composition(s.panes[chat.id], undefined, items.length), 'working');
});

check('compositions and the ring', () => {
  const quiet = makePane({ ws: 'w1', title: 'x' });
  assert.equal(A.composition(undefined, undefined, 0), 'quiet');
  assert.equal(A.composition(quiet, undefined, 0), 'quiet');
  const talking = { ...quiet, messages: [{ id: 'm', role: 'user', text: 'hi', ts: 1 }] };
  assert.equal(A.composition(talking, undefined, 0), 'talking');
  assert.equal(A.composition(talking, undefined, 2), 'working');
  assert.equal(A.composition(talking, quiet, 0), 'working');
  assert.equal(A.ringState(talking, false, false).ring, 'offline');
  assert.equal(A.ringState({ ...talking, status: 'streaming' }, true, false).ring, 'answering');
  assert.equal(A.ringState({ ...talking, status: 'thinking', note: 'read_file' }, true, false).ring, 'working');
  assert.equal(A.ringState({ ...talking, status: 'thinking', note: 'reasoning' }, true, false).ring, 'thinking');
  assert.equal(A.ringState({ ...talking, status: 'thinking' }, true, true).label, 'Waiting for you');
});

check('window labels: the app, or the title where one app has several', () => {
  const w = (key, app, title) => ({ key, app, title });
  const labels = A.windowLabels([w('1', 'org.kde.konsole', 'Desktop : bash — Konsole'), w('2', 'org.kde.konsole', 'myproject : bash — Konsole'), w('3', 'chromium-browser', 'Veda - Chromium')]);
  assert.equal(labels.get('1'), 'Desktop : bash');
  assert.equal(labels.get('2'), 'myproject : bash');
  assert.equal(labels.get('3'), 'Chromium');
});

check('the stage shows this turn: what finished before the last message leaves it', () => {
  let s = base();
  const chat = makePane({ ws: 'w1', title: 'Lead', messages: [
    { ...tool('write_file', 'old.md', 'done', { result: 'wrote old.md (1 bytes)' }), ts: 100 },
    { id: 'u2', role: 'user', text: 'next', ts: 200 },
    { ...tool('write_file', 'new.md', 'done', { result: 'wrote new.md (1 bytes)' }), ts: 300 },
  ] });
  s = reducer(s, { type: 'addPanes', panes: [chat], place: false });
  assert.deepEqual(A.stageItems(s, s.panes[chat.id]).map((i) => i.path), ['new.md']);
});

console.log(`agentic: ${checks} checks passed`);
