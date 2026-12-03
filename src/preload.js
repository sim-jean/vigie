'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vigie', {
  init: () => ipcRenderer.invoke('init'),
  onState: fn => ipcRenderer.on('state', (_e, s) => fn(s)),
  onForceTheme: fn => ipcRenderer.on('force-theme', (_e, t) => fn(t)),
  onForceCompact: fn => ipcRenderer.on('force-compact', (_e, on) => fn(on)),
  onOnTop: fn => ipcRenderer.on('on-top', (_e, on) => fn(on)),
  onFinished: fn => ipcRenderer.on('finished', (_e, key) => fn(key)),
  setTheme: t => ipcRenderer.send('set-theme', t),
  setCompact: on => ipcRenderer.send('set-compact', on),
  toggleOnTop: () => ipcRenderer.send('toggle-on-top'),
  minimize: () => ipcRenderer.send('minimize'),
  dragStart: () => ipcRenderer.send('drag-start'),
  dragMove: (dx, dy) => ipcRenderer.send('drag-move', dx, dy),
  dragEnd: () => ipcRenderer.send('drag-end'),
  close: () => ipcRenderer.send('close'),
  openFolder: p => ipcRenderer.send('open-folder', p),
  copy: t => ipcRenderer.send('copy', t),
  focusSession: (cwd, entrypoint) => ipcRenderer.send('focus-session', cwd, entrypoint),
  getPrefs: () => ipcRenderer.invoke('get-prefs'),
  setPref: (key, value) => ipcRenderer.invoke('set-pref', key, value),
  onPrefs: fn => ipcRenderer.on('prefs', (_e, p) => fn(p)),
  makeShortcut: () => ipcRenderer.invoke('make-shortcut'),
  openSettingsFolder: () => ipcRenderer.send('open-settings-folder'),
  openUsageFolder: () => ipcRenderer.send('open-usage-folder'),
});
