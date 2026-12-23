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
process.env.XDG_CURRENT_DESKTOP = 'TEST'; // the KDE wording is checked on its own below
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

// The agents' desktop tool: status first, input refused up front when the driver can't target a window.
const desk = await import('../server/desktop.ts');
const { refusal } = await import('../server/tools.ts');
delete process.env.FAKE_CUA_CRASH;
const before = calls().length;
desk.setNodeDesktop(new Desktop({}, driver));
const status = await desk.desktopTool({ op: 'status' });
assert.match(status, /input \(click, type, keys\) is unavailable: no verified target-activation adapter/); checks++;
const list = await desk.desktopTool({ op: 'windows' });
assert.match(list, /^102:13  chromium-browser — "Browser".*\(front\)/m); checks++;
assert.match(await desk.desktopTool({ op: 'look', window: '100:11' }), /\[e1\] button "Save"/); checks++;
const refused = await desk.desktopTool({ op: 'act', window: '100:11', action: 'click', element_token: 'e1' });
assert.match(refused, /^error: no verified target-activation adapter[\s\S]*No input was sent/); checks++;
assert.ok(!calls().slice(before).some((c) => c.name === 'click'), 'nothing is sent when input is unavailable'); checks++;
assert.match(await desk.desktopTool({ op: 'act', window: 'chromium', action: 'click' }), /pid:window_id/); checks++;
// Input that works: sent, and said to be unverified. A refusal from the driver says nothing was sent.
process.env.FAKE_CUA_INPUT = 'ok';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'hotkey', keys: ['ctrl', 't'] }), /^Sent hotkey[\s\S]*The window now[\s\S]*⟦image:\w+⟧[\s\S]*\[e1\] button "Save"/, 'every act shows the window afterwards'); checks++;
assert.deepEqual(calls().filter((c) => c.name === 'hotkey').at(-1).a, { pid: 100, window_id: 11, keys: ['ctrl', 't'] }); checks++;
// Pixels are read off the latest screenshot of that window: the click carries its capture.
await desk.desktopTool({ op: 'look', window: '100:11' });
await desk.desktopTool({ op: 'act', window: '100:11', action: 'click', x: 30, y: 40 });
const px = calls().filter((c) => c.name === 'click').at(-1).a;
assert.deepEqual({ ...px, capture_id: /^capture_\d+$/.test(px.capture_id) }, { pid: 100, window_id: 11, x: 30, y: 40, capture_id: true }); checks++;
// Chords and typing with Return.
await desk.desktopTool({ op: 'act', window: '100:11', action: 'key', key: 'ctrl+L' });
assert.deepEqual(calls().filter((c) => c.name === 'press_key').at(-1).a, { pid: 100, window_id: 11, key: 'l', modifiers: ['ctrl'] }); checks++;
await desk.desktopTool({ op: 'act', window: '100:11', action: 'type', text: 'kde.org', enter: true });
assert.deepEqual(calls().slice(-4).filter((c) => c.name === 'type_text' || c.name === 'press_key').map((c) => c.name + ':' + (c.a.text ?? c.a.key)), ['type_text:kde.org', 'press_key:return']); checks++;
// Typing into a control: focus it, select its text to replace it, then real keystrokes (no token).
await desk.desktopTool({ op: 'act', window: '100:11', action: 'type', element_token: 's00000001:7', text: '/tmp/a.txt', replace: true });
assert.deepEqual(calls().filter((c) => ['click', 'hotkey', 'type_text'].includes(c.name)).slice(-3).map((c) => [c.name, c.a.element_token ?? c.a.keys?.join('+') ?? c.a.text]), [['click', 's00000001:7'], ['hotkey', 'ctrl+a'], ['type_text', '/tmp/a.txt']]); checks++;
// A window that is gone: nothing sent, and the windows there are now.
const gone = await desk.desktopTool({ op: 'act', window: '100:99', action: 'key', key: 'Return' });
assert.match(gone, /^error: window 100:99 is not open any more[\s\S]*102:13/); checks++;
// Opening an app reports the window it made.
assert.match(await desk.desktopTool({ op: 'open', app: 'kcalc' }), /New window: 103:14 org\.kde\.kcalc/); checks++;
assert.match(await desk.desktopTool({ op: 'screen' }), /⟦image:\w+⟧/); checks++;
// Background delivery unavailable: the same input again, in the foreground.
process.env.FAKE_CUA_REFUSE = 'background';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'type', text: 'hi' }), /^Sent type \(in the foreground/); checks++;
assert.deepEqual(calls().filter((c) => c.name === 'type_text').slice(-2).map((c) => c.a.delivery_mode ?? 'background'), ['background', 'foreground']); checks++;
// Learned: the next typing in that app goes to the foreground directly, without a refused try.
const typedBefore = calls().filter((c) => c.name === 'type_text').length;
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'type', text: 'again' }), /^Sent type \(in the foreground/); checks++;
assert.deepEqual(calls().filter((c) => c.name === 'type_text').slice(typedBefore).map((c) => c.a.delivery_mode ?? 'background'), ['foreground']); checks++;
// An element click KWin cannot do: told to click the pixel, not that input is broken.
delete process.env.FAKE_CUA_REFUSE; process.env.FAKE_CUA_NOPTR = '1';
desk.setNodeDesktop(new Desktop({}, driver));
const noptr = await desk.desktopTool({ op: 'act', window: '100:11', action: 'click', element_token: 's00000001:1' });
assert.match(noptr, /click its pixel with x and y/); assert.doesNotMatch(noptr, /No input was sent\. This is a limit/); checks++;
delete process.env.FAKE_CUA_NOPTR;
process.env.FAKE_CUA_REFUSE = '1';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'type', text: 'hi' }), /no focus-free input backend[\s\S]*No input was sent/); checks++;
assert.equal(desk.isDesktopAct('{"op":"act"}') && !desk.isDesktopAct('{"op":"look"}'), true); checks++;
assert.match(desk.inputReason('this compositor has no verified target-activation adapter', 'KDE'), /KWin helper \(kwin-target-helper\)[\s\S]*not a KDE or compositor setting/); checks++;
assert.equal(desk.inputReason('no verified target-activation adapter', 'GNOME'), 'no verified target-activation adapter'); checks++;
// On KDE with Cua's KWin helper loaded (protocol 2), input is available despite health_report's generic check.
delete process.env.FAKE_CUA_INPUT; delete process.env.FAKE_CUA_REFUSE;
process.env.XDG_CURRENT_DESKTOP = 'KDE'; process.env.ANKR_FAKE_KWIN_HELPER = '2'; process.env.ANKR_FAKE_GDBUS = '1';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'status' }), /kwin_target_helper: loaded \(protocol 2\)[\s\S]*input \(click, type, keys\) works/); checks++;
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'key', key: 'Return' }), /^Sent key/); checks++;
// The driver finds the helper with gdbus: without gdbus, input is off and the reason says so.
process.env.ANKR_FAKE_GDBUS = '0';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'status' }), /gdbus[\s\S]*install\.sh/); checks++;
process.env.ANKR_FAKE_GDBUS = '1';
process.env.ANKR_FAKE_KWIN_HELPER = '0';
desk.setNodeDesktop(new Desktop({}, driver));
assert.match(await desk.desktopTool({ op: 'act', window: '100:11', action: 'key', key: 'Return' }), /KWin helper \(kwin-target-helper\)/); checks++;
process.env.XDG_CURRENT_DESKTOP = 'TEST'; delete process.env.ANKR_FAKE_KWIN_HELPER; delete process.env.ANKR_FAKE_GDBUS;
// The driver itself is the user's: agents can't run it from a command.
assert.match(refusal('~/src/cua/cua-driver serve --grant existing-profile'), /desktop tool/); checks++;
assert.match(refusal('CUA_DRIVER_RS_ENABLE_WAYLAND=1 nohup nix-shell -p at-spi2-core --run "cua-driver call list_windows"'), /desktop tool/); checks++;
assert.equal(refusal('grep -r cua-driver-notes docs/'), null); checks++;

console.log(`windows: ${checks} checks passed`);
process.exit(0);
