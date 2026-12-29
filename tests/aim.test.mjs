// Clicks by eye with the desktop tool (server/desktop.ts): screenshot size and x/y units from
// node.json desktop.view, 0–1000 units mapped to pixels (zoom regions and zoom pictures too), and
// the same failed spot refused.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'ankr-aim-'));
const fake = new URL('./fakebin/fake-cua-driver.mjs', import.meta.url).pathname;
const driver = join(dir, 'cua-driver');
writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(driver, 0o755);
const LOG = join(dir, 'calls.jsonl');
process.env.FAKE_CUA_LOG = LOG;
process.env.FAKE_CUA_INPUT = 'ok';
process.env.XDG_CURRENT_DESKTOP = 'TEST';
process.env.ANKR_KWIN_SCRIPTS = '0';
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const clear = () => { if (existsSync(LOG)) unlinkSync(LOG); };

const { Desktop, setNodeDesktop, desktopTool } = await import('../server/desktop.ts');
let checks = 0;

// ── defaults: 960 px screenshots, x/y in pixels ──
setNodeDesktop(new Desktop({ wayland: true }, driver));
await desktopTool({ op: 'look', window: '100:11' });
assert.equal(calls().find((c) => c.name === 'get_window_state').a.max_image_dimension, 960); checks++;
assert.match(await desktopTool({ op: 'status' }), /960 px, x\/y in pixels\./); checks++;
clear();
await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 50, y: 60 });
assert.deepEqual([calls().find((c) => c.name === 'click').a.x, calls().find((c) => c.name === 'click').a.y], [50, 60]); checks++;
// A click by element_token starts the miss count again.
await desktopTool({ op: 'act', window: '100:11', action: 'click', element_token: 's00000001:1' });

// ── 0–1000 units, the same spot refused ──
const d1 = new Desktop({ wayland: true, view: { coords: 'norm1000', px: 1280 } }, driver);
setNodeDesktop(d1);
clear();
let r = await desktopTool({ op: 'look', window: '100:11' });
assert.match(r, /0–1000 across its width/); checks++;
assert.equal(calls().find((c) => c.name === 'get_window_state').a.max_image_dimension, 1280, 'desktop.view.px'); checks++;
assert.match(await desktopTool({ op: 'status' }), /1280 px, x\/y in 0–1000 units\./); checks++;
clear();
r = await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 500, y: 250 });
let click = calls().find((c) => c.name === 'click');
assert.equal(click.a.x, 320); assert.equal(click.a.y, 120); checks++;
assert.ok(click.a.capture_id, 'bound to the screenshot it was read off'); checks++;
assert.match(r, /Nothing changed/); checks++;
// A scroll in between does not wipe the count.
await desktopTool({ op: 'act', window: '100:11', action: 'scroll', direction: 'down', amount: 2 });
r = await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 501, y: 250 });
assert.match(r, /2 pixel clicks in a row with no effect/); checks++;
clear();
r = await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 502, y: 251 });
assert.match(r, /^error: Nothing was sent\. Clicks at this spot/); checks++;
assert.equal(calls().filter((c) => c.name === 'click').length, 0, 'the third click at that spot is not sent'); checks++;
r = await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 100, y: 100 });
assert.equal(calls().filter((c) => c.name === 'click').length, 1, 'another spot is'); checks++;
// Zoom regions are in the same units; zoomed clicks in the zoom picture's.
clear();
r = await desktopTool({ op: 'zoom', window: '100:11', x: 0, y: 0, to_x: 500, to_y: 500 });
const zoom = calls().find((c) => c.name === 'zoom');
assert.deepEqual([zoom.a.x1, zoom.a.y1, zoom.a.x2, zoom.a.y2], [0, 0, 320, 240]); checks++;
assert.match(r, /x\/y 0–1000 across and down THIS picture/); checks++;
r = await desktopTool({ op: 'act', window: '100:11', action: 'click', x: 500, y: 500, zoomed: true });
click = calls().find((c) => c.name === 'click');
assert.deepEqual([click.a.x, click.a.y, click.a.from_zoom], [200, 50, true], 'half of the 400x100 zoom picture'); checks++;

// ── a browser's address bar by element_token: its only action (activate) would press Enter in it ──
process.env.FAKE_CUA_SCENE = 'browser';
setNodeDesktop(new Desktop({ wayland: true }, driver));
r = await desktopTool({ op: 'look', window: '200:21' });
const bar = r.match(/\[(\d+)\] entry "Address and search bar"/)?.[1];
assert.ok(bar, 'the fake browser lists its address bar'); checks++;
clear();
r = await desktopTool({ op: 'act', window: '200:21', action: 'click', element_token: `s00000001:${bar}` });
assert.equal(calls().filter((c) => c.name === 'click').length, 0, 'not clicked by its action'); checks++;
assert.deepEqual(calls().find((c) => c.name === 'hotkey')?.a.keys, ['ctrl', 'l']); checks++;
assert.match(r, /focused with ctrl\+l/); checks++;
clear();
r = await desktopTool({ op: 'act', window: '200:21', action: 'type', element_token: `s00000001:${bar}`, text: 'example.com', replace: true });
const seq = calls().filter((c) => ['click', 'hotkey', 'type_text'].includes(c.name)).map((c) => c.name === 'hotkey' ? c.a.keys.join('+') : c.name);
assert.deepEqual(seq, ['ctrl+l', 'type_text'], 'ctrl+l, then the text: no click, no ctrl+a'); checks++;

// ── going in a circle: the same zoom (or click, or search) a third time on an unchanged window ──
for (let i = 0; i < 2; i++) assert.match(await desktopTool({ op: 'zoom', window: '200:21', x: 100, y: 100, to_x: 400, to_y: 400 }), /^Zoom on/);
clear();
r = await desktopTool({ op: 'zoom', window: '200:21', x: 100, y: 100, to_x: 400, to_y: 400 });
assert.match(r, /^error: Not run: this exact zoom already ran twice .* going in a circle/); checks++;
assert.equal(calls().filter((c) => c.name === 'zoom').length, 0); checks++;
assert.match(await desktopTool({ op: 'zoom', window: '200:21', x: 100, y: 500, to_x: 400, to_y: 800 }), /^Zoom on/, 'another region is fine'); checks++;
assert.doesNotMatch(await desktopTool({ op: 'look', window: '200:21' }), /^error/, 'a plain look always runs'); checks++;

console.log(`aim: ${checks} checks passed`);
process.exit(0);
