import assert from 'node:assert/strict';
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent('export async function resolve(s, c, next) { try { return await next(s, c); } catch (e) { if (s.startsWith(".")) return next(s + ".ts", c); throw e; } }'));

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
let indexedState;
globalThis.indexedDB = {
  open() {
    const request = {
      result: {
        transaction() {
          const tx = {
            objectStore: () => ({
              get: () => ({ result: indexedState }),
              put: (value) => { indexedState = structuredClone(value); return {}; },
            }),
          };
          queueMicrotask(() => tx.oncomplete());
          return tx;
        },
      },
    };
    queueMicrotask(() => request.onsuccess());
    return request;
  },
};
globalThis.fetch = async () => new Response(null, { status: 204 });
globalThis.location = { protocol: 'http:', host: 'localhost:5173' };

const frames = new Map();
let frameId = 0;
globalThis.requestAnimationFrame = (fn) => { frames.set(++frameId, fn); return frameId; };
globalThis.cancelAnimationFrame = (id) => frames.delete(id);

let socket;
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  sent = [];
  constructor() { socket = this; }
  send(data) { this.sent.push(JSON.parse(data)); }
  receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
};

const { initNodes } = await import('../src/lib/nodes.ts');
const { makePane, reducer } = await import('../src/lib/store.ts');
const { loadState, saveState, flushState } = await import('../src/lib/persist.ts');
const { resumeRuns } = await import('../src/lib/agent.ts');
const { paneIds } = await import('../src/lib/layout.ts');

const pane = makePane({ ws: 'w', title: 'Chat', runId: 'run', node: 'local', status: 'queued' });
let state = {
  panes: {}, workspaces: [{ id: 'w', name: 'Main', layout: null, focus: null, max: null }],
  activeWs: 'w', palette: false, sidebar: true, archive: [],
};
const dispatch = (action) => { state = reducer(state, action); };
dispatch({ type: 'addPanes', panes: [pane] });
const emit = (seq, ev) => socket.receive({ t: 'run', runId: 'run', seq, ev });
const stored = () => JSON.parse(localStorage.getItem('ankr.state.backup'));
initNodes();
resumeRuns(dispatch, state);
emit(0, { type: 'start', engine: 'local', model: 'test' });
emit(1, { type: 'token', text: 'first ' });
for (const [id, draw] of frames) { frames.delete(id); draw(); }
assert.equal(state.panes[pane.id].runSeen, 2);
emit(2, { type: 'token', text: 'second' });

// Simulate a reload before the next paint, including a subagent pane whose layout batch is pending.
const sub = makePane({ ws: 'w', title: 'Subagent', parentId: pane.id });
dispatch({ type: 'addPanes', panes: [sub], place: false });
saveState(state);
flushState();
assert.equal(stored().state.panes[pane.id].runSeen, 2, 'the backup excludes events still in the animation frame');
const backupAt = stored().at;
const now = Date.now;
try {
  Date.now = () => backupAt + 1000;
  flushState();
  assert.equal(stored().at, backupAt, 'an unchanged backup keeps the original timestamp');
} finally { Date.now = now; }

frames.clear();
state = await loadState();
assert.deepEqual(paneIds(state.workspaces[0].layout), [pane.id, sub.id]);
resumeRuns(dispatch, state);
assert.deepEqual(socket.sent.at(-1), { t: 'resume', runs: { run: 2 } });
emit(3, { type: 'done' }); // a live event ahead of the replay
assert.equal(state.panes[pane.id].runId, 'run');
emit(2, { type: 'token', text: 'second' });
emit(3, { type: 'done' });
const chat = state.panes[pane.id];
assert.equal(chat.runId, undefined);
assert.equal(chat.messages.length, 1, 'the replay continues the existing reply');
assert.equal(chat.messages[0].text, 'first second');
assert.equal(chat.messages[0].streaming, false);
console.log('ok chat reload replays buffered tokens in order and restores pending pane layout');
// The node copy of the state is pushed on a 30 s timer; the test is done before it fires.
process.exit(0);
