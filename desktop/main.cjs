// Ankr desktop: a native window onto the local node. ankrd serves the built UI (dist/) and the API
// from one origin; this starts ankrd if it isn't running (detached, so agent runs outlive the
// window) and remembers the window's size and fullscreen state.
const { app, BrowserWindow, Menu, shell } = require('electron');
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

async function ensureNode() {
  if (await ping()) return true;
  const pinned = path.join(__dirname, '.node', 'bin', 'node');
  const node = fs.existsSync(pinned) ? pinned : 'node';
  const logDir = HOME;
  fs.mkdirSync(logDir, { recursive: true });
  const log = fs.openSync(path.join(logDir, 'ankrd.log'), 'a');
  spawn(node, ['dist-node/ankrd.mjs'], { cwd: ROOT, detached: true, stdio: ['ignore', log, log] }).unref();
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
  const s = { bounds: win.isFullScreen() || win.isMaximized() ? (loadWin().bounds ?? win.getNormalBounds()) : win.getBounds(), maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
  try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); } catch { /* not fatal */ }
}

let win = null;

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
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: true },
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
    if (!url.startsWith(ORIGIN)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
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

app.on('second-instance', () => {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const up = await ensureNode();
  if (!up) console.error(`[ankr] ankrd did not come up on ${ORIGIN}; see ${path.join(HOME, 'ankrd.log')}`);
  createWindow();
});

// Closing the window quits the app; ankrd keeps running (and with it, any agent work).
app.on('window-all-closed', () => app.quit());
