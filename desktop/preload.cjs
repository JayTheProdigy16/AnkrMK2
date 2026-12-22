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
  setMode(mode) { ipcRenderer.send('ankr:setMode', mode === 'agentic' ? 'agentic' : 'desktop'); },
});
