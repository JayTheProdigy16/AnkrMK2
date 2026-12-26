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
process.env.ANKR_KWIN_SCRIPTS = '0'; // never the real KWin from a test (its path is checked with a fake below)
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

// On the stage, then back where it was. Raised only when asked (the user picked it).
assert.equal(await d.stage(100, 11, { x: 500.4, y: 60, w: 1300, h: 900 }), undefined); checks++;
const staged = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([staged.x, staged.y, staged.width, staged.height], [500, 60, 1300, 900]); checks++;
assert.ok(!calls().some((c) => c.name === 'bring_to_front'), 'not raised unless asked'); checks++;
assert.equal(await d.isOnStage('100:11'), true); checks++;
await d.stage(100, 11, { x: 520, y: 60, w: 1280, h: 900 }, { activate: true }); // staged twice: the first frame is the one remembered
assert.ok(calls().some((c) => c.name === 'bring_to_front' && c.a.window_id === 11)); checks++;
assert.deepEqual(await d.restore(), []); checks++;
assert.equal(await d.isOnStage('100:11'), false, 'nothing is on the stage after it is given back'); checks++;
const back = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([back.x, back.y, back.width, back.height], [10, 20, 800, 600], 'given back as it was'); checks++;
assert.equal((await d.windows(0)).find((w) => w.id === 11).x, 10); checks++;
// A frame in the UI's viewport (CSS px) lands on the screen through Ankr's own window (1920x1080
// here, the viewport 960x540 at a zoom of 2).
await d.stage(100, 11, { x: 100, y: 50, w: 400, h: 300 }, { view: { w: 960, h: 540 } });
const mapped = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([mapped.x, mapped.y, mapped.width, mapped.height], [200, 100, 800, 600]); checks++;
await d.restore();
d.close();

// A browser that took Ankr's app id (started with Electron's CHROME_DESKTOP) is a window like any
// other, named by its title; Ankr's own window (titled with its unread count) is still left out,
// and still the one the stage is mapped through.
process.env.FAKE_CUA_IMPOSTOR = '1';
const imp = new Desktop({ wayland: true }, driver);
const impList = await imp.windows(0);
assert.deepEqual(impList.map((w) => [w.key, w.app]), [['104:15', 'chromium'], ['102:13', 'chromium-browser'], ['100:11', 'org.kde.kate']]); checks++;
await imp.stage(104, 15, { x: 100, y: 50, w: 400, h: 300 }, { view: { w: 960, h: 540 } });
const impFrame = calls().filter((c) => c.name === 'set_window_frame').at(-1).a;
assert.deepEqual([impFrame.window_id, impFrame.x, impFrame.width], [15, 200, 800], 'mapped through Ankr\'s own window'); checks++;
imp.close();
delete process.env.FAKE_CUA_IMPOSTOR;
// The driver (and so every app it opens) does not get Electron's CHROME_DESKTOP.
process.env.CHROME_DESKTOP = 'ankr.desktop';
const clean = new Desktop({ wayland: true }, driver);
await clean.windows(0);
assert.equal(calls().at(-1).chromeDesktop, undefined); checks++;
clean.close();
delete process.env.CHROME_DESKTOP;

// A window the compositor will not let anyone move (Plasma Wayland, without KWin scripts) is left
// where it is and NOT raised: at its own size it would cover Ankr.
process.env.FAKE_CUA_NOFRAME = '1';
const fixed = new Desktop({ wayland: true }, driver);
const raisedBefore = calls().filter((c) => c.name === 'bring_to_front').length;
assert.match(await fixed.stage(102, 13, { x: 0, y: 0, w: 500, h: 400 }, { activate: true }), /no protocol that permits/); checks++;
assert.equal(calls().filter((c) => c.name === 'bring_to_front').length, raisedBefore, 'not raised when it could not be placed'); checks++;
const framesBefore = calls().filter((c) => c.name === 'set_window_frame').length;
assert.deepEqual(await fixed.restore(), []);
assert.equal(calls().filter((c) => c.name === 'set_window_frame').length, framesBefore, 'nothing to give back for a window that never moved'); checks++;
fixed.close();
delete process.env.FAKE_CUA_NOFRAME;

// On Plasma, KWin moves the window (a script over D-Bus): out of maximized onto the stage, then
// back, maximized again when that is how it was. The script itself, against a fake KWin:
{
  const { kwinPlace } = await import('../server/desktop.ts');
  const kwin = (wins, area) => ({ workspace: { windowList: () => wins, clientArea: () => area, activeWindow: null }, KWin: { MaximizeArea: 2 } });
  const win = (caption, g) => ({ pid: 7, normalWindow: true, caption, fullScreen: false, frameGeometry: g, max: null, setMaximize(v, h) { this.max = [v, h]; } });
  const run = (js, env) => new Function('workspace', 'KWin', 'print', js)(env.workspace, env.KWin, () => {});
  const other = win('Docs - Chromium', { x: 0, y: 0, width: 1920, height: 1154 });
  const mine = win('Mail - Chromium', { x: 0, y: 0, width: 1920, height: 1154 });
  const env = kwin([other, mine], { x: 0, y: 0, width: 1920, height: 1154 });
  run(kwinPlace({ pid: 7, title: 'Mail - Chromium', at: { x: 0, y: 0, w: 1920, h: 1154 } }, { to: { x: 600, y: 80, w: 1200, h: 900 }, activate: true }), env);
  assert.deepEqual([mine.max, mine.frameGeometry, other.max], [[false, false], { x: 600, y: 80, width: 1200, height: 900 }, null], 'the window of that title, out of maximized, onto the stage'); checks++;
  assert.equal(env.workspace.activeWindow, mine); checks++;
  run(kwinPlace({ pid: 7, title: 'Mail - Chromium', at: { x: 600, y: 80, w: 1200, h: 900 } }, { restore: { x: 0, y: 0, w: 1920, h: 1154 } }), env);
  assert.deepEqual(mine.max, [true, true], 'maximized again'); checks++;
  const plain = win('Notes', { x: 600, y: 80, width: 1200, height: 900 });
  run(kwinPlace({ pid: 7, title: 'Notes', at: { x: 600, y: 80, w: 1200, h: 900 } }, { restore: { x: 10, y: 20, w: 800, h: 600 } }), kwin([plain], { x: 0, y: 0, width: 1920, height: 1154 }));
  assert.deepEqual(plain.frameGeometry, { x: 10, y: 20, width: 800, height: 600 }, 'its own frame back'); checks++;

  // Through a Desktop: KWin is asked (here a fake KWin, which moves the fake window), the list is
  // waited on until the window is there, and the driver's set_window_frame is not asked.
  const dk = await import('../server/desktop.ts');
  const realKwin = dk.kwinScript;
  process.env.ANKR_KWIN_SCRIPTS = '1';
  const k = new Desktop({ wayland: true }, driver);
  const scripts = [];
  dk.setKwinScript(async (js) => {
    scripts.push(js);
    const T = JSON.parse(js.match(/^const T = (.*);$/m)[1]);
    const r = T.to ?? T.restore;
    setTimeout(() => void k.call('set_window_frame', { pid: T.pid, window_id: 11, x: r.x, y: r.y, width: r.w, height: r.h }), 150); // applied a moment later, as on Wayland
    return undefined;
  });
  const framesNow = calls().filter((c) => c.name === 'set_window_frame').length;
  assert.equal(await k.stage(100, 11, { x: 600, y: 80, w: 1200, h: 900 }), undefined); checks++;
  assert.equal(await k.isOnStage('100:11'), true); checks++;
  assert.equal(calls().filter((c) => c.name === 'set_window_frame').length, framesNow + 1, 'only the fake KWin moved it'); checks++;
  assert.deepEqual(await k.restore(), []);
  assert.match(scripts[1], /"restore":\{"x":10,"y":20,"w":800,"h":600\}/); checks++;
  dk.setKwinScript(realKwin);
  process.env.ANKR_KWIN_SCRIPTS = '0';
  k.close();
}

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

// Where the user watches. In Agentic Mode the window the agent works in goes on Ankr's stage (the
// window answers once it is placed), once; the agent can take the user out to the desktop and back,
// but never pulls them back into Ankr when they chose Desktop Mode themselves.
{
  const sd = new Desktop({}, driver);
  desk.setNodeDesktop(sd);
  const asks = [];
  let answer = true;
  const v = new desk.Viewers((to, m) => {
    asks.push(m);
    setTimeout(async () => {
      if (m.where === 'desktop') { v.mode(to, 'desktop'); v.presented(m.id, { ok: true }); return; }
      if (!v.agentic()) v.mode(to, 'agentic');
      if (m.window && answer) await sd.stage(m.window.pid, m.window.id, { x: 400, y: 40, w: 1400, h: 980 });
      v.presented(m.id, answer ? { ok: true } : { ok: false, error: 'declined' });
    }, 10);
  });
  desk.setViewers(v);
  const ui = {};
  assert.match(await desk.desktopTool({ op: 'show', where: 'desktop' }), /No Ankr window is open/); checks++;
  v.mode(ui, 'desktop');
  await desk.desktopTool({ op: 'look', window: '100:11' });
  assert.equal(asks.length, 0, 'Desktop Mode: windows stay where they are'); checks++;
  v.mode(ui, 'agentic');
  assert.match(await desk.desktopTool({ op: 'status' }), /watches in Ankr's Agentic Mode/); checks++;
  await desk.desktopTool({ op: 'look', window: '100:11' });
  assert.deepEqual(asks.map((m) => [m.where, m.window?.key]), [['stage', '100:11']], 'looked at: put on the stage first'); checks++;
  assert.ok(calls().findLastIndex((c) => c.name === 'set_window_frame') < calls().findLastIndex((c) => c.name === 'get_window_state'), 'the screenshot is of the window on the stage'); checks++;
  await desk.desktopTool({ op: 'look', window: '100:11' });
  assert.equal(asks.length, 1, 'already on the stage: not asked again'); checks++;
  assert.match(await desk.desktopTool({ op: 'open', app: 'kcalc' }), /New window: 103:14[\s\S]*on Ankr's stage/); checks++;
  assert.equal(asks.at(-1).window.key, '103:14'); checks++;
  // The user sent it back: the look goes on without it.
  answer = false;
  assert.match(await desk.desktopTool({ op: 'look', window: '102:13' }), /^Window 102:13/); checks++;
  answer = true;
  // Out to the desktop, with the agent's window in front; back in when that is done.
  const out = await desk.desktopTool({ op: 'show', where: 'desktop' });
  assert.match(out, /out of Ankr's fullscreen, on the real desktop, with chromium-browser — "Browser" in front/, "the window it used last"); checks++;
  assert.equal(calls().filter((c) => c.name === 'bring_to_front').at(-1).a.window_id, 13); checks++;
  assert.equal(v.agentic(), false); checks++;
  const n = asks.length;
  await desk.desktopTool({ op: 'look', window: '100:11' });
  assert.equal(asks.length, n, 'out on the desktop: windows are not put on the stage'); checks++;
  assert.match(await desk.desktopTool({ op: 'show', where: 'stage', window: '100:11' }), /in Ankr's Agentic Mode \(fullscreen\), with org\.kde\.kate — "Notes" on its stage/); checks++;
  assert.equal(v.agentic(), true); checks++;
  // The user left for the desktop themselves: the agent does not take the screen back.
  v.mode(ui, 'desktop');
  assert.match(await desk.desktopTool({ op: 'show', where: 'stage' }), /chose Desktop Mode themselves/); checks++;
  assert.equal(v.agentic(), false); checks++;
  v.gone(ui);
  assert.equal(v.open(), false); checks++;
  desk.setViewers(undefined);
  sd.close();
}

console.log(`windows: ${checks} checks passed`);
process.exit(0);
