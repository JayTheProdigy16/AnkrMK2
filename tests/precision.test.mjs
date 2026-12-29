// Precise desktop work against a fake cua-driver (FAKE_CUA_SCENE=browser): window ids that stay put
// when KWin renumbers its list, a merged two-window browser tree cut down to the window asked for,
// what an act changed (title, tabs), pixel clicks that change nothing, zoomed clicks, an empty tree
// read again, and fetches a site turns away pointed at the user's browser.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'ankr-precision-'));
const fake = new URL('./fakebin/fake-cua-driver.mjs', import.meta.url).pathname;
const driver = join(dir, 'cua-driver');
writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(driver, 0o755);
const LOG = join(dir, 'calls.jsonl');
Object.assign(process.env, { FAKE_CUA_LOG: LOG, FAKE_CUA_SCENE: 'browser', FAKE_CUA_INPUT: 'ok', XDG_CURRENT_DESKTOP: 'TEST' });
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const last = (name) => calls().filter((c) => c.name === name).at(-1)?.a;

const { Desktop, setNodeDesktop, desktopTool, ownWindow, blockedSiteHint } = await import('../server/desktop.ts');
let checks = 0;
let d = new Desktop({}, driver);
setNodeDesktop(d);

// Each window's own tree: the merged browser tree is cut to the frame with this window's title,
// rows keep their numbers, and the memory noise goes.
const list = await desktopTool({ op: 'windows' });
assert.match(list, /^200:21  chromium-browser — "Tab A - Chromium"/m); checks++;
const look = await desktopTool({ op: 'look', window: '200:22' });
assert.match(look, /\[\d+\] frame "Tab X - Chromium"/); assert.doesNotMatch(look, /frame "Tab A - Chromium"|page tab "Tab B"/); checks++;
assert.match(look, /1 other window of this app left out/); checks++;
const lookA = await desktopTool({ op: 'look', window: '200:21' });
assert.match(lookA, /- \[3\] page tab "Tab A" /, 'rows keep the numbers their tokens use; no memory noise'); assert.doesNotMatch(lookA, /Memory usage|window_id=/); checks++;
assert.match(lookA, /Invalidated snapshots/, 'what follows the tree is kept'); checks++;

// What an act changed: ctrl+w closed the front tab.
const closed = await desktopTool({ op: 'act', window: '200:21', action: 'hotkey', keys: ['ctrl', 'w'] });
assert.match(closed, /Changed: title "Tab A - Chromium" → "Tab B - Chromium"; tabs 3 → 2 \(closed: "Tab A"\)\./); checks++;

// Pixel clicks that change nothing are said to, and after two the guessing is called off.
const miss1 = await desktopTool({ op: 'act', window: '200:21', action: 'click', x: 300, y: 10 });
assert.match(miss1, /Nothing changed: the window looks exactly as before/); assert.doesNotMatch(miss1, /stop guessing/); checks++;
const miss2 = await desktopTool({ op: 'act', window: '200:21', action: 'click', x: 302, y: 10 });
assert.match(miss2, /2 pixel clicks in a row with no effect: stop guessing pixels\. Use a keyboard shortcut/); checks++;
const viaKey = await desktopTool({ op: 'act', window: '200:21', action: 'key', key: 'ctrl+Tab' });
assert.doesNotMatch(viaKey, /stop guessing/); checks++;

// Zoom: a magnified region; act with zoomed sends the driver's from_zoom (no capture), and the ring
// lands where the driver mapped it. Without a current zoom, nothing is sent.
const z = await desktopTool({ op: 'zoom', window: '200:21', x: 100, y: 0, to_x: 200, to_y: 25 });
assert.match(z, /400x100 px picture follows[\s\S]*zoomed: true[\s\S]*⟦image:\w+⟧/); checks++;
// A region smaller than 240 px is widened around its centre: the zoom is the screen at its own
// resolution, so a smaller one would not magnify more.
assert.deepEqual(last('zoom'), { pid: 200, window_id: 21, x1: 30, y1: 0, x2: 270, y2: 240 }); checks++;
assert.match(z, /the region was widened around its centre/); checks++;
const zc = await desktopTool({ op: 'act', window: '200:21', action: 'click', x: 380, y: 50, zoomed: true });
assert.match(zc, /^Sent click/); checks++;
assert.deepEqual(last('click'), { pid: 200, window_id: 21, x: 380, y: 50, from_zoom: true }); checks++;
assert.match(zc, /red ring marks where your last pointer action landed/); checks++;
const stale = await desktopTool({ op: 'act', window: '200:21', action: 'click', x: 380, y: 50, zoomed: true });
assert.match(stale, /^error: zoomed is for x\/y in a zoom picture, and there is none current/); checks++;
assert.match(await desktopTool({ op: 'zoom', window: '200:21', x: 1 }), /^error: zoom needs/); checks++;

// KWin renumbers: closing window 21 moves the second browser window from 22 to 21 and the
// terminal from 23 to 22. Ankr's ids stay with their windows.
await d.call('fake_close', { window_id: 21 });
const after = await desktopTool({ op: 'windows' });
assert.match(after, /^200:22  chromium-browser — "Tab X - Chromium"/m); assert.match(after, /^300:23  org\.kde\.konsole/m); checks++;
const sentBefore = calls().filter((c) => c.name === 'hotkey').length;
const old = await desktopTool({ op: 'act', window: '200:21', action: 'hotkey', keys: ['ctrl', 't'] });
assert.match(old, /^error: window 200:21 is not open any more/); checks++;
assert.equal(calls().filter((c) => c.name === 'hotkey').length, sentBefore, 'nothing reaches the window that took its number'); checks++;
await desktopTool({ op: 'act', window: '200:22', action: 'hotkey', keys: ['ctrl', 'l'] });
assert.deepEqual(last('hotkey'), { pid: 200, window_id: 21, keys: ['ctrl', 'l'] }, "sent to the window's id now"); checks++;
await desktopTool({ op: 'look', window: '300:23' });
assert.equal(last('get_window_state').window_id, 22); checks++;

// An empty tree (Chromium building it, or the walk out of time) is read once more, with longer.
process.env.FAKE_CUA_EMPTY = '1';
d = new Desktop({}, driver); setNodeDesktop(d);
await desktopTool({ op: 'windows' });
const n0 = calls().filter((c) => c.name === 'get_window_state').length;
const retried = await desktopTool({ op: 'look', window: '200:21' });
const reads = calls().filter((c) => c.name === 'get_window_state').slice(n0);
assert.equal(reads.length, 2); assert.equal(reads[1].a.timeout_ms, 3000); checks++;
assert.match(retried, /page tab "Tab B"/); assert.doesNotMatch(retried, /No controls came back/); checks++;
delete process.env.FAKE_CUA_EMPTY;

// ownWindow leaves a one-window tree as it is (bar the noise), and an unmatched title alone.
const one = 'window_id=1 pid=2 elements=2 walk_ms=1 snapshot_id=s1\n\n- [0] frame "Doc" [x]\n  - [1] button "Save" [x]';
assert.equal(ownWindow(one, 'Doc').text, 'elements=2 walk_ms=1 snapshot_id=s1\n\n- [0] frame "Doc" [x]\n  - [1] button "Save" [x]'); checks++;
const two = 'h\n\n- [0] frame "A" [x]\n  - [1] button "a" [x]\n- [2] frame "B" [x]\n  - [3] button "b" [x]';
assert.deepEqual(ownWindow(two, 'Nope'), { text: two, own: false }); checks++;
// A frame name that lags behind the title: the one frame no other window is named like.
const lag = 'h\n\n- [0] frame "A" [x]\n- [1] frame "Old" [x]\n  - [2] button "b" [x]\n- [3] frame "\ufffc" [x]';
assert.match(ownWindow(lag, 'New Tab - Chromium', ['A']).text, /^h\n\n- \[1\] frame "Old" \[x\]\n  - \[2\] button "b"/); checks++;
assert.equal(ownWindow(lag, 'New Tab - Chromium', []).own, false, 'two candidates: not guessed'); checks++;
// A long page is shortened, and the browser rows after it (its tabs) stay.
const page = ['- [0] frame "W" [x]', '  - [1] document web "P" [x]', ...Array.from({ length: 400 }, (_, i) => `    - [${i + 2}] link "row ${i} ${'x'.repeat(30)}" [x]`), '  - [402] page tab list "" [x]', '    - [403] page tab "P" [x]'].join('\n');
const shaped = ownWindow(page, 'W').text;
assert.match(shaped, /\(… \d+ more rows of this page left out: look with query to find one\)\n  - \[402\] page tab list[\s\S]*\[403\] page tab "P"/); assert.ok(shaped.length < 6500); checks++;
assert.match(ownWindow(two, 'B').text, /^h\n\n- \[2\] frame "B" \[x\]\n  - \[3\] button "b" \[x\]\n\(Only this window/); checks++;

// Sites that turn fetches away: pointed at the user's browser (once per host is the caller's job).
const kbb = blockedSiteHint('fetch_url', { url: 'https://www.kbb.com/subaru/wrx/2016/' }, 'HTTP 403 from https://www.kbb.com/subaru/wrx/2016/\n<HTML><HEAD><TITLE>Access Denied</TITLE>');
assert.equal(kbb?.host, 'www.kbb.com'); assert.match(kbb.text, /desktop op open with url https:\/\/www\.kbb\.com\/subaru\/wrx\/2016\/[\s\S]*instead of asking the user/); checks++;
assert.ok(blockedSiteHint('fetch_url', { url: 'https://x.org/' }, 'Just a moment...\nEnable JavaScript and cookies to continue')); checks++;
assert.ok(blockedSiteHint('run_command', { command: "curl -sI -A 'Mozilla' https://www.kbb.com/x" }, 'exit 0\nHTTP/2 403 \nserver: AkamaiGHost')); checks++;
assert.equal(blockedSiteHint('fetch_url', { url: 'https://example.com/' }, 'Example Domain\nThis domain is for use in documentation'), undefined); checks++;
assert.equal(blockedSiteHint('run_command', { command: 'ls /tmp' }, 'HTTP 403'), undefined); checks++;
assert.equal(blockedSiteHint('read_file', { path: 'a' }, 'HTTP 403 from x'), undefined); checks++;

d.close();
console.log(`precision: ${checks} checks passed`);
process.exit(0);
