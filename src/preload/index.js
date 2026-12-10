'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = new Set(['state:changed', 'pty:data', 'pty:exit']);

contextBridge.exposeInMainWorld('halyard', {
  invoke(method, payload) {
    return ipcRenderer.invoke('halyard:invoke', { method, payload: payload || {} });
  },
  on(event, handler) {
    if (!EVENTS.has(event) || typeof handler !== 'function') return () => {};
    const channel = `halyard:${event}`;
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
