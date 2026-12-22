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
let buf = '';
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
    if (log) appendFileSync(log, JSON.stringify({ name, a, env: process.env.CUA_DRIVER_RS_ENABLE_WAYLAND ?? null }) + '\n');
    if (process.env.FAKE_CUA_CRASH === name) process.exit(3);
    let result;
    if (name === 'list_windows') result = { content: [{ type: 'text', text: `Found ${windows.length} windows` }], structuredContent: { windows } };
    else if (name === 'get_window_state' || name === 'get_desktop_state') result = { content: [{ type: 'text', text: a.include_accessibility_tree ? 'window Notes\n  [e1] button "Save"' : 'ok' }, ...(a.include_screenshot === false ? [] : [{ type: 'image', mimeType: 'image/png', data: PNG }])] };
    else if (name === 'set_window_frame') {
      const w = windows.find((x) => x.window_id === a.window_id);
      if (!w) result = { isError: true, content: [{ type: 'text', text: 'no such window' }] };
      else { w.bounds = { x: a.x, y: a.y, width: a.width, height: a.height }; result = { content: [{ type: 'text', text: 'frame set' }] }; }
    } else if (name === 'bring_to_front') result = { content: [{ type: 'text', text: 'activated' }] };
    else if (name === 'health_report') result = { content: [{ type: 'text', text: process.env.FAKE_CUA_INPUT === 'ok'
      ? '✅ cua-driver fake — ok\n  ✅ wayland_backend: input can be bound to one window'
      : '⚠️ cua-driver fake — degraded\n  ✅ ax_capability: fine\n  ❌ wayland_backend: no verified target-activation adapter, so cua-driver refuses foreground dispatch.' }] };
    else if (name === 'click' || name === 'type_text' || name === 'press_key' || name === 'hotkey' || name === 'scroll') result = { content: [{ type: 'text', text: process.env.FAKE_CUA_REFUSE ? '{ "code": "background_unavailable", "detail": "no focus-free input backend", "effect": "refused" }' : '{ "ok": true }' }] };
    else result = { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] };
    out({ jsonrpc: '2.0', id: m.id, result });
  }
});
