// The node's desktop bridge (server/desktop.ts) against a fake cua-driver: windows listed front
// first without Ankr's own, pictures cached, a window put on the stage and given back as it was,
// and a driver that dies reported without hanging.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'ankr-windows-'));
const fake = new URL('./fakebin/fake-cua-driver.mjs', import.meta.url).pathname;
const driver = join(dir, 'cua-driver');
writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(driver, 0o755);
const LOG = join(dir, 'calls.jsonl');
process.env.FAKE_CUA_LOG = LOG;
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const { Desktop } = await import('../server/desktop.ts');
let checks = 0;

// Not configured: no desktop. Configured: one, with the native Wayland backend on under Wayland.
assert.equal(Desktop.fromConfig(undefined), undefined); checks++;
const d = new Desktop({ wayland: true }, driver);

const ws = await d.windows();
assert.deepEqual(ws.map((w) => w.title), ['Browser', 'Notes'], 'front first, Ankr itself left out'); checks++;
assert.deepEqual(ws[1], { key: '100:11', pid: 100, id: 11, title: 'Notes', app: 'org.kde.kate', x: 10, y: 20, w: 800, h: 600, z: 1, onScreen: true }); checks++;
assert.equal(calls()[0].env, '1', 'Wayland backend enabled'); checks++;
await d.windows();
assert.equal(calls().filter((c) => c.name === 'list_windows').length, 1, 'the list is cached briefly'); checks++;

const [a, b] = await Promise.all([d.shot(100, 11, 320), d.shot(100, 11, 320)]);
assert.ok(a?.startsWith('data:image/png;base64,') && a === b); checks++;
assert.equal(calls().filter((c) => c.name === 'get_window_state').length, 1, 'concurrent pictures of one window share a call'); checks++;
assert.equal(calls().find((c) => c.name === 'get_window_state').a.include_accessibility_tree, false); checks++;

// On the stage, then back where it was.
assert.equal(await d.stage(100, 11, { x: 500.4, y: 60, w: 1300, h: 900 }), undefined); checks++;
const staged = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([staged.x, staged.y, staged.width, staged.height], [500, 60, 1300, 900]); checks++;
assert.ok(calls().some((c) => c.name === 'bring_to_front' && c.a.window_id === 11)); checks++;
await d.stage(100, 11, { x: 520, y: 60, w: 1280, h: 900 }); // staged twice: the first frame is the one remembered
assert.deepEqual(await d.restore(), []); checks++;
const back = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([back.x, back.y, back.width, back.height], [10, 20, 800, 600], 'given back as it was'); checks++;
assert.equal((await d.windows(0)).find((w) => w.id === 11).x, 10); checks++;
d.close();

// A driver that dies mid-call answers with an error instead of hanging, and isn't restarted in a loop.
process.env.FAKE_CUA_CRASH = 'list_windows';
const dead = new Desktop({ wayland: false }, driver);
const t0 = Date.now();
assert.deepEqual(await dead.windows(0), []);
assert.match(dead.lastError, /exited/); checks++;
assert.ok(Date.now() - t0 < 5000); checks++;
await dead.windows(0);
assert.match(dead.lastError, /exited/, 'still reported while it rests'); checks++;
dead.close();
// A driver that is not there.
const missing = new Desktop({}, join(dir, 'nope'));
await missing.windows(0);
assert.match(missing.lastError, /could not start|exited/); checks++;
missing.close();

console.log(`windows: ${checks} checks passed`);
process.exit(0);
