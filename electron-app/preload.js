'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // ── ThingsBoard ──────────────────────────────────────────────────────────
  tb: {
    login: (username, password) =>
      ipcRenderer.invoke('tb-login', { username, password }),
    getAttributes: (token, deviceId, scope = 'SHARED_SCOPE') =>
      ipcRenderer.invoke('tb-get-attributes', { token, deviceId, scope }),
    setAttributes: (token, deviceId, attrs, scope = 'SHARED_SCOPE') =>
      ipcRenderer.invoke('tb-set-attributes', { token, deviceId, scope, attrs }),
    deleteAttributes: (token, deviceId, keys, scope = 'SHARED_SCOPE') =>
      ipcRenderer.invoke('tb-delete-attributes', { token, deviceId, scope, keys }),
    getTelemetry: (token, deviceId, keys) =>
      ipcRenderer.invoke('tb-get-telemetry', { token, deviceId, keys }),
    rpc: (token, deviceId, method, params = {}) =>
      ipcRenderer.invoke('tb-rpc', { token, deviceId, method, params }),
  },

  // ── Salt detection ────────────────────────────────────────────────────────
  saltDetect: (imageBase64) =>
    ipcRenderer.invoke('salt-detect', { imageBase64 }),

  getPythonStatus: () =>
    ipcRenderer.invoke('get-python-status'),

  // ── Events ────────────────────────────────────────────────────────────────
  onPythonBridgeStatus: (cb) =>
    ipcRenderer.on('python-bridge-status', (_e, data) => cb(data)),
  onPythonBridgeLog: (cb) =>
    ipcRenderer.on('python-bridge-log', (_e, data) => cb(data)),
});
