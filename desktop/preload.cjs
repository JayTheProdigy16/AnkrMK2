// The bridge between Ankr's UI and the desktop shell (main.cjs): window.ankrShell.
// The shell asks for a mode (Super+A from anywhere: `ankr --toggle`); the UI says which mode it is
// in, and the shell covers the screen for Agentic Mode or gives it back as it was.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ankrShell', {
  native: true,
  onMode(cb) {
    const h = (_e, mode) => cb(mode);
    ipcRenderer.on('ankr:mode', h);
    return () => ipcRenderer.removeListener('ankr:mode', h);
  },
  // windowed: out of fullscreen even if the window was fullscreen before (the agent took the user to the desktop).
  setMode(mode, opts) { ipcRenderer.send('ankr:setMode', mode === 'agentic' ? 'agentic' : 'desktop', { windowed: !!opts?.windowed }); },
  // Push to talk from any window (the Copilot key, through Plasma's shortcut service): down, up.
  onTalk(cb) {
    const h = (_e, state) => cb(state === 'down' ? 'down' : 'up');
    ipcRenderer.on('ankr:talk', h);
    return () => ipcRenderer.removeListener('ankr:talk', h);
  },
  // Notifications: come forward (one was clicked), ask for attention, unread count on the launcher.
  focus() { ipcRenderer.send('ankr:focus'); },
  attention() { ipcRenderer.send('ankr:attention'); },
  setBadge(n) { ipcRenderer.send('ankr:badge', Math.max(0, Math.floor(Number(n) || 0))); },
});
