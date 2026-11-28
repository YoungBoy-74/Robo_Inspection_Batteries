'use strict';

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

// ─── Constants ────────────────────────────────────────────────────────────────
const PYTHON_BRIDGE_PORT = 5765;
const TB_HOST = 'https://eu.thingsboard.cloud';

// ─── Global state ─────────────────────────────────────────────────────────────
let mainWindow = null;
let pythonProcess = null;
let pythonReady = false;

// ─── Helpers ──────────────────────────────────────────────────────────────────
function resolveDemo(...parts) {
  // electron-app/ is one level inside the demo folder
  return path.join(__dirname, '..', ...parts);
}

function resolvePython() {
  // Try common Python executables
  const candidates = ['python', 'python3', 'py'];
  return candidates[0]; // spawn will fail visibly if wrong; user can configure
}

// ─── Python bridge ────────────────────────────────────────────────────────────
function startPythonBridge() {
  const scriptPath = path.join(__dirname, 'python', 'salt_bridge.py');
  const demoDir = resolveDemo();

  console.log('[main] Starting Python salt bridge…');
  pythonProcess = spawn(resolvePython(), [scriptPath], {
    cwd: demoDir,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
  });

  pythonProcess.stdout.on('data', (data) => {
    const msg = data.toString().trim();
    console.log('[python]', msg);
    if (msg.includes('BRIDGE_READY')) {
      pythonReady = true;
      mainWindow?.webContents.send('python-bridge-status', { ready: true });
    }
  });

  pythonProcess.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    console.error('[python-err]', msg);
    mainWindow?.webContents.send('python-bridge-log', { level: 'error', msg });
  });

  pythonProcess.on('exit', (code) => {
    console.warn('[main] Python bridge exited with code', code);
    pythonReady = false;
    mainWindow?.webContents.send('python-bridge-status', { ready: false, code });
  });
}

function stopPythonBridge() {
  if (pythonProcess) {
    pythonProcess.kill();
    pythonProcess = null;
  }
}

// ─── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#1a1a2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false, // allow loading HTTP MJPEG stream from Pi
    },
    icon: path.join(__dirname, 'src', 'icon.png'),
    show: false,
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ─── IPC: ThingsBoard ─────────────────────────────────────────────────────────
// We use Node's built-in https (no extra deps) via a small fetch wrapper.
const https = require('https');
const http2 = require('http');

function tbFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http2;

    const body = options.body || null;
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);

    const req = lib.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: options.method || 'GET',
        headers,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode < 400, status: res.statusCode, json: () => JSON.parse(data), text: () => data });
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

ipcMain.handle('tb-login', async (_e, { username, password }) => {
  try {
    const res = await tbFetch(`${TB_HOST}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('tb-get-attributes', async (_e, { token, deviceId, scope }) => {
  try {
    const res = await tbFetch(
      `${TB_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/values/attributes/${scope}`,
      { headers: { 'X-Authorization': `Bearer ${token}` } }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('tb-set-attributes', async (_e, { token, deviceId, scope, attrs }) => {
  try {
    const res = await tbFetch(
      `${TB_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/attributes/${scope}`,
      {
        method: 'POST',
        headers: { 'X-Authorization': `Bearer ${token}` },
        body: JSON.stringify(attrs),
      }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${res.text()}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('tb-delete-attributes', async (_e, { token, deviceId, scope, keys }) => {
  try {
    const query = encodeURIComponent(keys.join(','));
    const res = await tbFetch(
      `${TB_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/attributes/${scope}?keys=${query}`,
      {
        method: 'DELETE',
        headers: { 'X-Authorization': `Bearer ${token}` },
      }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${res.text()}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('tb-get-telemetry', async (_e, { token, deviceId, keys }) => {
  try {
    const query = keys ? `?keys=${keys}` : '';
    const res = await tbFetch(
      `${TB_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/values/timeseries${query}`,
      { headers: { 'X-Authorization': `Bearer ${token}` } }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('tb-rpc', async (_e, { token, deviceId, method, params = {} }) => {
  try {
    const res = await tbFetch(
      `${TB_HOST}/api/plugins/rpc/twoway/${deviceId}`,
      {
        method: 'POST',
        headers: { 'X-Authorization': `Bearer ${token}` },
        body: JSON.stringify({ method, params }),
      }
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${res.text()}` };
    return { ok: true, data: res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ─── IPC: Salt bridge proxy ───────────────────────────────────────────────────
ipcMain.handle('salt-detect', async (_e, { imageBase64 }) => {
  if (!pythonReady) return { ok: false, error: 'Python bridge not ready' };

  return new Promise((resolve) => {
    const body = JSON.stringify({ image: imageBase64 });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PYTHON_BRIDGE_PORT,
        path: '/detect',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ ok: true, data: JSON.parse(data) });
          } catch (e) {
            resolve({ ok: false, error: 'Invalid JSON from bridge' });
          }
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ ok: false, error: 'Timeout' }); });
    req.write(body);
    req.end();
  });
});

ipcMain.handle('get-python-status', () => ({ ready: pythonReady }));

// ─── App lifecycle ────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  createWindow();
  startPythonBridge();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  stopPythonBridge();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', stopPythonBridge);
