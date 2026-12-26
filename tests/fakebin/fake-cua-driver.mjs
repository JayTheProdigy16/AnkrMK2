#!/usr/bin/env node
// A fake cua-driver speaking MCP over stdio, for tests/windows.test.mjs. It logs every tool call
// (name and arguments) as JSON lines to $FAKE_CUA_LOG, and keeps window frames it was given.
import { appendFileSync } from 'node:fs';
const log = process.env.FAKE_CUA_LOG;
const windows = [
  { window_id: 11, pid: 100, title: 'Notes', app_name: 'org.kde.kate', bounds: { x: 10, y: 20, width: 800, height: 600 }, z_index: 1, is_on_screen: true },
  { window_id: 12, pid: 101, title: 'Ankr', app_name: 'ankr', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, z_index: 3, is_on_screen: true },
  { window_id: 13, pid: 102, title: 'Browser', app_name: 'chromium-browser', bounds: { x: 100, y: 100, width: 1200, height: 900 }, z_index: 2, is_on_screen: true },
];
// FAKE_CUA_IMPOSTOR=1: a browser started with Electron's CHROME_DESKTOP, which took Ankr's app id.
if (process.env.FAKE_CUA_IMPOSTOR === '1') {
  windows[1].title = '(6) Ankr';
  windows.push({ window_id: 15, pid: 104, title: 'Feed | LinkedIn - Chromium', app_name: 'ankr', bounds: { x: 0, y: 0, width: 1920, height: 1154 }, z_index: 4, is_on_screen: true });
}
// FAKE_CUA_SCENE=browser: two windows of one browser (the driver cannot tell them apart, so their
// trees come back merged) and a terminal; ids are places in the list, renumbered when one closes,
// as on KWin.
const browser = process.env.FAKE_CUA_SCENE === 'browser';
if (browser) windows.splice(0, windows.length,
  { window_id: 21, pid: 200, title: 'Tab A - Chromium', app_name: 'chromium-browser', bounds: { x: 0, y: 0, width: 1920, height: 1154 }, z_index: 3, is_on_screen: true },
  { window_id: 22, pid: 200, title: 'Tab X - Chromium', app_name: 'chromium-browser', bounds: { x: 0, y: 0, width: 1920, height: 1154 }, z_index: 2, is_on_screen: true },
  { window_id: 23, pid: 300, title: 'Shell', app_name: 'org.kde.konsole', bounds: { x: 0, y: 0, width: 1920, height: 1154 }, z_index: 1, is_on_screen: true });
const tabs = { 21: ['Tab A', 'Tab B', 'Tab C'], 22: ['Tab X'] };
let emptyReads = Number(process.env.FAKE_CUA_EMPTY ?? 0);
const frame = (w, row) => {
  const t = tabs[w.window_id] ?? [];
  const lines = [`- [${row}] frame "${w.title}" [actions=[doDefault]]`, `  - [${row + 1}] entry "Address and search bar" [actions=[activate]]`, `  - [${row + 2}] page tab list "" [actions=[doDefault]]`];
  t.forEach((n, i) => lines.push(`    - [${row + 3 + 2 * i}] page tab "${n}${i === 0 ? ' - Memory usage - 21.5 MB' : ''}" [actions=[doDefault]]`, `      - [${row + 4 + 2 * i}] button "Close" [actions=[press]]`));
  return lines;
};
const tree = (a) => {
  if (emptyReads > 0) { emptyReads--; return `window_id=${a.window_id} pid=${a.pid} elements=1 walk_ms=458 snapshot_id=s00000001\n\n- [0] window "" [actions=[activate]]`; }
  const mine = windows.filter((w) => w.pid === a.pid);
  const rows = []; let row = 0;
  for (const w of mine) { const f = frame(w, row); rows.push(...f); row += f.length; }
  return `window_id=${a.window_id} pid=${a.pid} elements=${row} walk_ms=300 snapshot_id=s00000001\n\n${rows.join('\n')}\n\nInvalidated snapshots s00000000: their element_tokens are stale.`;
};
let buf = '', captures = 0;
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'fake-cua', version: '0' }, capabilities: {} } }); continue; }
    if (m.method !== 'tools/call') continue;
    const { name, arguments: a } = m.params;
    if (log) appendFileSync(log, JSON.stringify({ name, a, env: process.env.CUA_DRIVER_RS_ENABLE_WAYLAND ?? null, chromeDesktop: process.env.CHROME_DESKTOP }) + '\n');
    if (process.env.FAKE_CUA_CRASH === name) process.exit(3);
    let result;
    if (name === 'list_windows') result = { content: [{ type: 'text', text: `Found ${windows.length} windows` }], structuredContent: { windows } };
    else if (name === 'get_window_state' || name === 'get_desktop_state') {
      const shot = a.include_screenshot !== false;
      const w = windows.find((x) => x.window_id === a.window_id);
      result = { content: [{ type: 'text', text: a.include_accessibility_tree ? (browser ? tree(a) : 'snapshot_id=s00000001\nwindow Notes\n  [e1] button "Save"') : 'ok' }, ...(shot ? [{ type: 'image', mimeType: 'image/png', data: PNG }] : [])],
        structuredContent: { window_title: w?.title ?? '', app_name: w?.app_name ?? '', snapshot_id: 's00000001', ...(shot ? { capture_id: `capture_${++captures}`, screenshot_width: 640, screenshot_height: 480 } : {}) } };
    }
    else if (name === 'zoom') result = { content: [{ type: 'text', text: 'Zoom → 400×100 px JPEG.' }, { type: 'image', mimeType: 'image/jpeg', data: PNG }], structuredContent: { width: 400, height: 100, format: 'jpeg' } };
    else if (name === 'fake_close') {
      // KWin's numbering: a window's id is its place in the list, so the later ones move up.
      const i = windows.findIndex((w) => w.window_id === a.window_id);
      if (i >= 0) { const [w] = windows.splice(i, 1); for (const x of windows) if (x.window_id > w.window_id) x.window_id--; }
      result = { content: [{ type: 'text', text: 'closed' }] };
    }
    else if (name === 'launch_app') { windows.push({ window_id: 14, pid: 103, title: 'Calculator', app_name: 'org.kde.kcalc', bounds: { x: 0, y: 0, width: 300, height: 400 }, z_index: 9, is_on_screen: true }); result = { content: [{ type: 'text', text: 'launched' }] }; }
    else if (name === 'set_window_frame') {
      const w = windows.find((x) => x.window_id === a.window_id);
      if (!w) result = { isError: true, content: [{ type: 'text', text: 'no such window' }] };
      // As on Plasma Wayland: no client may move another one's window.
      else if (process.env.FAKE_CUA_NOFRAME === '1') result = { isError: true, content: [{ type: 'text', text: "set_window_frame: this Wayland compositor exposes no protocol that permits a client to set another top-level window's geometry" }] };
      else { w.bounds = { x: a.x, y: a.y, width: a.width, height: a.height }; result = { content: [{ type: 'text', text: 'frame set' }] }; }
    } else if (name === 'bring_to_front') result = { content: [{ type: 'text', text: 'activated' }] };
    else if (name === 'health_report') result = { content: [{ type: 'text', text: process.env.FAKE_CUA_INPUT === 'ok'
      ? '✅ cua-driver fake — ok\n  ✅ wayland_backend: input can be bound to one window'
      : '⚠️ cua-driver fake — degraded\n  ✅ ax_capability: fine\n  ❌ wayland_backend: no verified target-activation adapter, so cua-driver refuses foreground dispatch.' }] };
    else if (name === 'click' || name === 'type_text' || name === 'press_key' || name === 'hotkey' || name === 'scroll') {
      const refuse = process.env.FAKE_CUA_REFUSE === '1' || (process.env.FAKE_CUA_REFUSE === 'background' && a.delivery_mode !== 'foreground');
      if (process.env.FAKE_CUA_NOPTR && a.element_token) result = { isError: true, content: [{ type: 'text', text: "foreground_unavailable: an element click on KWin window 11 has no pointer fallback; click the element's pixel with x and y instead" }] };
      else if (refuse && process.env.FAKE_CUA_REFUSE === 'background') result = { isError: true, content: [{ type: 'text', text: 'Background delivery is not available: the requested target has no focus-free input backend. Retry this action with delivery_mode:"foreground".' }] };
      else {
        const w = windows.find((x) => x.window_id === a.window_id);
        // ctrl+w closes the front tab of a browser window: the next one is shown.
        if (browser && name === 'hotkey' && a.keys?.join('+') === 'ctrl+w' && w && tabs[w.window_id]?.length > 1) { tabs[w.window_id].shift(); w.title = `${tabs[w.window_id][0]} - Chromium`; }
        result = { content: [{ type: 'text', text: refuse ? '{ "code": "background_unavailable", "detail": "no focus-free input backend", "effect": "refused" }' : a.from_zoom ? 'Clicked at (960.0, 40.0) [window_point=(960, 40) screen_point=(960, 40)]' : '{ "ok": true }' }] };
      }
    }
    else result = { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] };
    out({ jsonrpc: '2.0', id: m.id, result });
  }
});
