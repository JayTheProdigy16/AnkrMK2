// Ankr desktop: a native window onto the local node. ankrd serves the built UI (dist/) and the API
// from one origin; this starts ankrd if it isn't running (detached, so agent runs outlive the
// window) and remembers the window's size and fullscreen state.
const { app, BrowserWindow, Menu, shell, ipcMain, globalShortcut } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.ANKR_PORT || 7420);
const ORIGIN = `http://127.0.0.1:${PORT}`;

// Everything Ankr keeps lives in ANKR_HOME (default ~/ankr), so one folder backs it up or moves it.
// The desktop app's own settings go in ANKR_HOME/desktop; Chromium's caches and its copy of the
// UI's storage (the node holds the real one) go in ~/.cache, which nobody needs to back up.
const HOME = process.env.ANKR_HOME || path.join(os.homedir(), 'ankr');
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ankr', 'desktop');
(function moveLegacy() {
  const old = path.join(os.homedir(), '.config', 'Ankr');
  if (!fs.existsSync(old) || fs.existsSync(CACHE)) return;
  try {
    fs.mkdirSync(path.join(HOME, 'desktop'), { recursive: true });
    const win = path.join(old, 'window.json');
    if (fs.existsSync(win)) fs.renameSync(win, path.join(HOME, 'desktop', 'window.json'));
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    fs.renameSync(old, CACHE);
  } catch (e) { console.error(`[ankr] moving ${old}: ${e.message}`); }
})();
app.setPath('userData', path.join(HOME, 'desktop'));
app.setPath('sessionData', CACHE);

app.setName('Ankr');
app.setDesktopName('ankr.desktop');
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const ping = () => new Promise((resolve) => {
  const req = http.get(`${ORIGIN}/api/node`, { timeout: 1000 }, (res) => { res.resume(); resolve(res.statusCode === 200 || res.statusCode === 401); });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});

/** The node this app started, while it runs: a slow start is waited for, not started a second time. */
let started = null;
async function ensureNode() {
  if (await ping()) return true;
  if (started && started.exitCode === null && started.signalCode === null) {
    for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 250)); if (await ping()) return true; }
    return false;
  }
  const pinned = path.join(__dirname, '.node', 'bin', 'node');
  const node = fs.existsSync(pinned) ? pinned : 'node';
  const logDir = HOME;
  fs.mkdirSync(logDir, { recursive: true });
  const log = fs.openSync(path.join(logDir, 'ankrd.log'), 'a');
  started = spawn(node, ['dist-node/ankrd.mjs'], { cwd: ROOT, detached: true, stdio: ['ignore', log, log] });
  started.unref();
  fs.closeSync(log);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await ping()) return true;
  }
  return false;
}

// ───────── window state ─────────
const STATE = path.join(app.getPath('userData'), 'window.json');
const loadWin = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } };
function saveWin(win) {
  if (mode === 'agentic') return; // covering the screen is not the window's own size
  const s = { bounds: win.isFullScreen() || win.isMaximized() ? (loadWin().bounds ?? win.getNormalBounds()) : win.getBounds(), maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
  try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); } catch { /* not fatal */ }
}

let win = null;

// ───────── Desktop Mode and Agentic Mode ─────────
// Desktop Mode is the desktop (Plasma) with Ankr's window as it is. Agentic Mode covers the screen;
// leaving it gives the window back as it was: its size, maximized or not, shown or not.
let mode = 'desktop';
let before = null;
/** What a launch asks for: `ankr --toggle` (Super+A), `--agentic`, `--desktop`. */
const asked = (argv) => (argv.includes('--toggle') ? 'toggle' : argv.includes('--agentic') ? 'agentic' : argv.includes('--desktop') ? 'desktop' : null);

function applyMode(next) {
  if (!win || next === mode) return;
  if (next === 'agentic') {
    before = { shown: win.isVisible() && !win.isMinimized(), fullscreen: win.isFullScreen(), maximized: win.isMaximized(), bounds: win.isFullScreen() || win.isMaximized() ? win.getNormalBounds() : win.getBounds() };
    mode = 'agentic';
    if (win.isMinimized()) win.restore();
    win.show();
    win.setFullScreen(true);
    win.focus();
  } else {
    mode = 'desktop';
    const b = before;
    before = null;
    if (!b) return;
    const settle = () => {
      if (b.maximized) win.maximize();
      else if (b.bounds) win.setBounds(b.bounds);
      if (!b.shown) win.minimize();
    };
    if (win.isFullScreen() && !b.fullscreen) { win.once('leave-full-screen', settle); win.setFullScreen(false); }
    else settle();
  }
}
ipcMain.on('ankr:setMode', (e, next) => { if (win && e.sender === win.webContents) applyMode(next === 'agentic' ? 'agentic' : 'desktop'); });

/** Ask the UI for a mode. Super+A while Agentic Mode is behind another window brings it back first. */
function requestMode(want) {
  if (!win) return;
  if (want === 'toggle' && mode === 'agentic' && !win.isFocused()) { win.show(); win.focus(); return; }
  win.webContents.send('ankr:mode', want);
}

function createWindow() {
  const st = loadWin();
  win = new BrowserWindow({
    width: 1400, height: 900, ...(st.bounds ?? {}),
    minWidth: 640, minHeight: 400,
    title: 'Ankr',
    icon: path.join(__dirname, 'ankr.png'),
    backgroundColor: '#0a0b0e',
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: true, preload: path.join(__dirname, 'preload.cjs'), backgroundThrottling: false },
  });
  if (st.maximized) win.maximize();
  if (st.fullscreen) win.setFullScreen(true);
  win.once('ready-to-show', () => win.show());

  // No menu bar, so wire the usual keys by hand.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const k = input.key.toLowerCase();
    const wc = win.webContents;
    let hit = true;
    if (input.key === 'F11') win.setFullScreen(!win.isFullScreen());
    else if (input.key === 'F5' || (ctrl && !input.shift && k === 'r')) wc.reload();
    else if (ctrl && input.shift && k === 'r') wc.reloadIgnoringCache();
    else if (input.key === 'F12' || (ctrl && input.shift && k === 'i')) wc.toggleDevTools();
    else if (ctrl && (k === '=' || k === '+')) wc.setZoomLevel(wc.getZoomLevel() + 0.5);
    else if (ctrl && k === '-') wc.setZoomLevel(wc.getZoomLevel() - 0.5);
    else if (ctrl && k === '0') wc.setZoomLevel(0);
    else if (ctrl && k === 'q') app.quit();
    else hit = false;
    if (hit) e.preventDefault();
  });

  // Links leave the app for the default browser; the window only ever shows the node's UI.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    // By origin, not by prefix: "http://127.0.0.1:74201" starts with "http://127.0.0.1:7420".
    let same = false;
    try { same = new URL(url).origin === ORIGIN; } catch { /* not a URL */ }
    if (!same) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });

  let t;
  const persist = () => { clearTimeout(t); t = setTimeout(() => win && !win.isDestroyed() && saveWin(win), 400); };
  ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((ev) => win.on(ev, persist));
  win.on('close', () => saveWin(win));
  win.on('closed', () => { win = null; });

  win.loadURL(`${ORIGIN}/`);
  // The node went away (restart, crash): keep retrying until it's back.
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3: aborted (a reload superseded it)
    setTimeout(async () => { await ensureNode(); win?.loadURL(url || `${ORIGIN}/`); }, 1500);
  });
}

app.on('second-instance', (_e, argv) => {
  const want = asked(argv);
  if (!win) { createWindow(); if (want) win.webContents.once('did-finish-load', () => requestMode(want)); return; }
  if (want) return requestMode(want);
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const up = await ensureNode();
  if (!up) console.error(`[ankr] ankrd did not come up on ${ORIGIN}; see ${path.join(HOME, 'ankrd.log')}`);
  createWindow();
  // Super+A from anywhere. On Wayland this goes through the desktop portal's GlobalShortcuts (the
  // launcher enables it); Plasma asks once to confirm the binding. `ankr --toggle` does the same.
  try {
    if (!globalShortcut.register(process.env.ANKR_MODE_KEY || 'Super+A', () => requestMode('toggle'))) console.error('[ankr] Super+A is taken; bind `ankr --toggle` to a key instead');
  } catch (e) { console.error(`[ankr] global shortcut: ${e.message}`); }
  const want = asked(process.argv);
  if (want) win.webContents.once('did-finish-load', () => requestMode(want === 'toggle' ? 'agentic' : want));
});

// Closing the window quits the app; ankrd keeps running (and with it, any agent work).
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => globalShortcut.unregisterAll());
