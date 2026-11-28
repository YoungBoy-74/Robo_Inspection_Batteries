'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   renderer.js — front-end controller for the Electron vehicle dashboard
   ═══════════════════════════════════════════════════════════════════════ */

// ── Config defaults ──────────────────────────────────────────────────────────
const DEFAULT_STREAM_URL = 'http://192.168.137.80:5800/stream';
const TB_WS_URL         = 'wss://eu.thingsboard.cloud/api/ws/plugins/telemetry';
const DEFAULT_POSITION_AUTO = [
  { x: 400, y: 400 },
  { x: 800, y: 400 },
  { x: 400, y: -400 },
];
const MAP_SIZE = 3000;
const ACQUY_COLORS = ['#4361ee', '#2ec4b6', '#f4a261'];

// ── DOM refs ─────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const tbStatus      = $('tbStatus');
const pyStatus      = $('pyStatus');
const streamStatus  = $('streamStatus');
const streamImg     = $('streamImg');
const captureCanvas = $('captureCanvas');
const videoPlaceholder = $('videoPlaceholder');
const saltOverlay   = $('saltOverlay');
const saltBadge     = $('saltBadge');
const saltDetail    = $('saltDetail');
const tbMsg         = $('tbMsg');
const modeMsg       = $('modeMsg');
const footerLog     = $('footerLog');
const fpsLabel      = $('fpsLabel');
const telemetryTable = $('telemetryTable');
const attrsTable    = $('attrsTable');

// ── State ─────────────────────────────────────────────────────────────────────
let tbToken     = null;
let deviceId    = '';
let currentSharedAttributes = {};
let tbWs        = null;
let wsSubCmdId  = 1;
let currentMode = 'auto';
let lastDetect  = null;
let detectTimer = null;
let streamConnected = false;
let lastTelemetryAcquy = [null, null, null];
let mapSelectedAcquy = 0;

// ── Utility ──────────────────────────────────────────────────────────────────
function log(msg) {
  footerLog.textContent = msg;
  console.log(msg);
}

function setBadge(el, state) {
  // state: 'ok' | 'err' | 'warn' | ''
  el.className = 'status-badge' + (state ? ' ' + state : '');
}

function setMsg(el, msg, type) {
  el.textContent = msg;
  el.className = 'info-msg' + (type ? ' ' + type : '');
}

// ── Python bridge status ──────────────────────────────────────────────────────
window.api.onPythonBridgeStatus((data) => {
  if (data.ready) {
    setBadge(pyStatus, 'ok');
    pyStatus.textContent = '🟢 Salt AI';
    log('Python salt bridge ready');
  } else {
    setBadge(pyStatus, 'err');
    pyStatus.textContent = '🔴 Salt AI';
    log(`Python bridge exited (code ${data.code})`);
  }
});

// Poll once on startup
window.api.getPythonStatus().then(({ ready }) => {
  if (ready) {
    setBadge(pyStatus, 'ok');
    pyStatus.textContent = '🟢 Salt AI';
  }
});

// ═══════════════════════════════════════════════════════════════════════
// ── Video stream ─────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

$('btnConnect').addEventListener('click', connectStream);
$('btnDisconnect').addEventListener('click', disconnectStream);

function connectStream() {
  const url = $('streamUrl').value.trim();
  if (!url) return;

  videoPlaceholder.style.display = 'none';
  streamImg.style.display = 'block';
  streamImg.src = url;

  streamImg.onload = () => {
    streamConnected = true;
    setBadge(streamStatus, 'ok');
    streamStatus.textContent = '🟢 Stream';
    $('btnConnect').disabled = true;
    $('btnDisconnect').disabled = false;
    saltOverlay.style.display = 'block';
    log('Stream connected');
    scheduleDetect();
  };

  streamImg.onerror = () => {
    streamConnected = false;
    setBadge(streamStatus, 'err');
    streamStatus.textContent = '🔴 Stream';
    log('Stream error — check URL / Pi is running');
    videoPlaceholder.style.display = 'flex';
    streamImg.style.display = 'none';
  };
}

function disconnectStream() {
  streamImg.src = '';
  streamImg.style.display = 'none';
  videoPlaceholder.style.display = 'flex';
  streamConnected = false;
  setBadge(streamStatus, '');
  streamStatus.textContent = '⚫ Stream';
  $('btnConnect').disabled = false;
  $('btnDisconnect').disabled = true;
  saltOverlay.style.display = 'none';
  clearTimeout(detectTimer);
  log('Stream disconnected');
}

// ═══════════════════════════════════════════════════════════════════════
// ── Salt detection ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

function scheduleDetect() {
  clearTimeout(detectTimer);
  if (!$('chkAutoDetect').checked || !streamConnected) return;
  const interval = parseInt($('detectInterval').value, 10) * 1000 || 2000;
  detectTimer = setTimeout(async () => {
    await runDetection();
    scheduleDetect();
  }, interval);
}

$('chkAutoDetect').addEventListener('change', scheduleDetect);
$('detectInterval').addEventListener('change', scheduleDetect);
$('btnDetectNow').addEventListener('click', runDetection);

async function runDetection() {
  if (!streamConnected) return;

  // Draw current video frame to canvas and grab JPEG base64
  const img = streamImg;
  if (!img.naturalWidth) return;

  captureCanvas.width  = img.naturalWidth;
  captureCanvas.height = img.naturalHeight;
  const ctx = captureCanvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const base64 = captureCanvas.toDataURL('image/jpeg', 0.8).split(',')[1];

  const result = await window.api.saltDetect(base64);

  if (!result.ok) {
    saltBadge.textContent = 'AI N/A';
    saltBadge.className = 'salt-badge';
    saltDetail.textContent = result.error;
    return;
  }

  const d = result.data;
  lastDetect = d;

  if (d.has_salt) {
    saltBadge.textContent = `⚠ SALT DETECTED  ${(d.confidence * 100).toFixed(0)}%`;
    saltBadge.className = 'salt-badge salt';
  } else {
    saltBadge.textContent = `✔ CLEAN  ${(d.confidence * 100).toFixed(0)}%`;
    saltBadge.className = 'salt-badge clean';
  }
  saltDetail.textContent =
    `AI margin: ${d.margin.toFixed(3)}  |  CV ratio: ${(d.cv_ratio * 100).toFixed(1)}%  |  `
    + `best: ${d.best_salt_match || '—'}`;

  // Draw bounding boxes on top of video
  drawBoxes(d.boxes, img.naturalWidth, img.naturalHeight);
}

function drawBoxes(boxes, nw, nh) {
  const boxCanvas = $('boxCanvas');
  const wrapper   = $('videoWrapper');
  const imgEl     = streamImg;

  if (!boxes || boxes.length === 0) {
    boxCanvas.style.display = 'none';
    return;
  }

  // Match displayed size of streamImg
  const rect = imgEl.getBoundingClientRect();
  const scaleX = rect.width  / nw;
  const scaleY = rect.height / nh;

  boxCanvas.width  = rect.width;
  boxCanvas.height = rect.height;
  boxCanvas.style.display = 'block';
  boxCanvas.style.position = 'absolute';
  boxCanvas.style.left = rect.left - wrapper.getBoundingClientRect().left + 'px';
  boxCanvas.style.top  = rect.top  - wrapper.getBoundingClientRect().top  + 'px';

  const ctx = boxCanvas.getContext('2d');
  ctx.clearRect(0, 0, boxCanvas.width, boxCanvas.height);
  ctx.strokeStyle = '#ff4444';
  ctx.lineWidth = 2;
  ctx.font = '13px monospace';
  ctx.fillStyle = '#ff4444';

  for (const [x, y, bw, bh, ratio] of boxes) {
    ctx.strokeRect(x * scaleX, y * scaleY, bw * scaleX, bh * scaleY);
    ctx.fillText(`salt ${(ratio * 100).toFixed(1)}%`, x * scaleX + 3, y * scaleY - 4);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// ── ThingsBoard login ─────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

$('btnTbLogin').addEventListener('click', doTbLogin);
$('btnTbLogout').addEventListener('click', doTbLogout);

async function doTbLogin() {
  const email    = $('tbEmail').value.trim();
  const password = $('tbPassword').value;
  deviceId       = $('tbDeviceId').value.trim();
  if (!email || !password || !deviceId) {
    setMsg(tbMsg, 'Nhập email, mật khẩu và Device ID của tenant EU.', 'err');
    return;
  }

  $('btnTbLogin').disabled = true;
  setMsg(tbMsg, 'Connecting…', '');
  log('Logging in to ThingsBoard…');

  const res = await window.api.tb.login(email, password);
  $('btnTbLogin').disabled = false;

  if (!res.ok) {
    setMsg(tbMsg, `Login failed: ${res.error}`, 'err');
    setBadge(tbStatus, 'err');
    tbStatus.textContent = '🔴 ThingsBoard';
    return;
  }

  tbToken = res.data.token;
  setBadge(tbStatus, 'ok');
  tbStatus.textContent = '🟢 ThingsBoard';
  setMsg(tbMsg, 'Connected ✔', 'ok');
  $('btnTbLogin').disabled  = true;
  $('btnTbLogout').disabled = false;
  log('ThingsBoard authenticated');

  // Load initial state
  await refreshAttributes();
  await refreshTelemetry();
  openWsSubscription();
}

function doTbLogout() {
  tbToken = null;
  closeWsSubscription();
  setBadge(tbStatus, '');
  tbStatus.textContent = '⚫ ThingsBoard';
  setMsg(tbMsg, '', '');
  $('btnTbLogin').disabled  = false;
  $('btnTbLogout').disabled = true;
  telemetryTable.innerHTML  = '<span class="dim">Not connected</span>';
  attrsTable.innerHTML      = '<span class="dim">Not connected</span>';
  $('telState').textContent = '–';
  $('telMode').textContent  = '–';
  $('telGas').textContent   = '–';
  $('telState').className = 'status-val';
  $('telMode').className  = 'status-val';
  lastTelemetryAcquy = [null, null, null];
  drawAcquyMap();
  log('ThingsBoard logged out');
}

// ═══════════════════════════════════════════════════════════════════════
// ── ThingsBoard WebSocket ─────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

function openWsSubscription() {
  if (tbWs) tbWs.close();

  tbWs = new WebSocket(`${TB_WS_URL}?token=${encodeURIComponent(tbToken)}`);

  tbWs.onopen = () => {
    log('WS connected — subscribing to telemetry & shared attrs');

    // Subscribe to latest telemetry
    tbWs.send(JSON.stringify({
      tsSubCmds: [{
        entityType: 'DEVICE',
        entityId: deviceId,
        scope: 'LATEST_TELEMETRY',
        cmdId: wsSubCmdId++,
      }],
      attrSubCmds: [{
        entityType: 'DEVICE',
        entityId: deviceId,
        scope: 'SHARED_SCOPE',
        cmdId: wsSubCmdId++,
      }],
    }));
  };

  tbWs.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.data) {
        const telMap = buildTelemetryMap(msg.data, true);
        updateAcquyTelemetryUI(telMap);
        updateTableFromWs(msg.data, telemetryTable, true);
      }
      if (msg.subscriptionId) {
        updateTableFromWs(msg.data || {}, attrsTable, false);
      }
    } catch (e) { /* ignore */ }
  };

  tbWs.onerror = () => {
    setBadge(tbStatus, 'warn');
    tbStatus.textContent = '🟡 ThingsBoard';
    log('WS error');
  };

  tbWs.onclose = () => {
    log('WS closed');
  };
}

function closeWsSubscription() {
  if (tbWs) { tbWs.close(); tbWs = null; }
}

function updateTableFromWs(data, tableEl, isTelemetry) {
  // data = { key: [{ts, value}] }  (telemetry) or { key: value } (attr)
  if (!data || Object.keys(data).length === 0) return;
  const rows = [];
  for (const [k, v] of Object.entries(data)) {
    const val = isTelemetry
      ? (Array.isArray(v) ? v[0]?.value ?? v : v)
      : v;
    rows.push(`<span class="tel-key">${k}</span><span class="tel-val">${formatVal(val)}</span>`);
  }
  if (rows.length) tableEl.innerHTML = rows.join('');
}

function formatVal(v) {
  if (v === null || v === undefined) return '–';
  if (typeof v === 'boolean') return v ? '✔ true' : '✘ false';
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    return v.toFixed ? v.toFixed(3).replace(/\.?0+$/, '') : v;
  }
  return String(v);
}

function epochToDatetimeLocal(epochMs) {
  if (!epochMs) return '';
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function datetimeLocalToEpoch(value) {
  if (!value) return 0;
  const ts = new Date(value).getTime();
  return Number.isNaN(ts) ? 0 : ts;
}

function readPositionAutoFromUI() {
  return [
    { x: parseInt($('acquy1X').value, 10) || 0, y: parseInt($('acquy1Y').value, 10) || 0 },
    { x: parseInt($('acquy2X').value, 10) || 0, y: parseInt($('acquy2Y').value, 10) || 0 },
    { x: parseInt($('acquy3X').value, 10) || 0, y: parseInt($('acquy3Y').value, 10) || 0 },
  ];
}

function writePositionAutoToUI(positions) {
  const ids = [
    ['acquy1X', 'acquy1Y'],
    ['acquy2X', 'acquy2Y'],
    ['acquy3X', 'acquy3Y'],
  ];
  positions.forEach((pos, i) => {
    if (!pos || !ids[i]) return;
    if (pos.x !== undefined) $(ids[i][0]).value = pos.x;
    if (pos.y !== undefined) $(ids[i][1]).value = pos.y;
  });
  drawAcquyMap();
}

function clampMapCoord(v) {
  return Math.max(-MAP_SIZE, Math.min(MAP_SIZE, v));
}

function mapToCanvas(x, y, size) {
  return {
    px: ((x + MAP_SIZE) / (MAP_SIZE * 2)) * size,
    py: ((MAP_SIZE - y) / (MAP_SIZE * 2)) * size,
  };
}

function canvasToMap(px, py, size) {
  return {
    x: clampMapCoord(Math.round((px / size) * MAP_SIZE * 2 - MAP_SIZE)),
    y: clampMapCoord(Math.round(MAP_SIZE - (py / size) * MAP_SIZE * 2)),
  };
}

function drawAcquyMap() {
  const canvas = $('acquyMapCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const size = canvas.width;
  const pad = 18;
  const inner = size - pad * 2;

  ctx.clearRect(0, 0, size, size);

  // Background
  ctx.fillStyle = '#0a0a14';
  ctx.fillRect(pad, pad, inner, inner);

  // Grid
  ctx.strokeStyle = '#2a2a4a';
  ctx.lineWidth = 1;
  for (let i = -MAP_SIZE; i <= MAP_SIZE; i += 1000) {
    const { px, py } = mapToCanvas(i, i, inner);
    ctx.beginPath();
    ctx.moveTo(pad + px, pad);
    ctx.lineTo(pad + px, pad + inner);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(pad, pad + py);
    ctx.lineTo(pad + inner, pad + py);
    ctx.stroke();
  }

  // Border
  ctx.strokeStyle = '#4361ee';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(pad, pad, inner, inner);

  // Axis labels
  ctx.fillStyle = '#6b6b9a';
  ctx.font = '10px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('-3000', pad, pad - 4);
  ctx.fillText('3000', pad + inner, pad - 4);
  ctx.fillText('3000', pad - 6, pad + 4);
  ctx.fillText('-3000', pad - 10, pad + inner + 4);
  ctx.fillText('0', pad + inner / 2, pad - 4);
  ctx.textAlign = 'right';
  ctx.fillText('0', pad - 4, pad + inner / 2 + 3);

  const targets = currentMode === 'manual'
    ? [{ x: Number($('manualX').value), y: Number($('manualY').value) }]
    : readPositionAutoFromUI();

  for (let i = 0; i < 3; i++) {
    const color = ACQUY_COLORS[i];
    const target = targets[i];
    const actual = lastTelemetryAcquy[i];

    if (target) {
      const t = mapToCanvas(target.x, target.y, inner);
      const tx = pad + t.px;
      const ty = pad + t.py;

      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(tx, ty, 9, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      if (mapSelectedAcquy === i && currentMode === 'auto') {
        ctx.strokeStyle = 'rgba(255,255,255,0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(tx, ty, 13, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    if (actual && actual.x !== undefined && actual.y !== undefined) {
      const a = mapToCanvas(actual.x, actual.y, inner);
      const ax = pad + a.px;
      const ay = pad + a.py;

      if (target) {
        const t = mapToCanvas(target.x, target.y, inner);
        ctx.strokeStyle = color + '66';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.moveTo(pad + t.px, pad + t.py);
        ctx.lineTo(ax, ay);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(ax, ay, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (actual.state === 'arrived') {
        ctx.fillStyle = '#2ec4b6';
        ctx.beginPath();
        ctx.arc(ax, ay, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const labelPos = actual?.x !== undefined ? actual : target;
    if (labelPos) {
      const p = mapToCanvas(labelPos.x, labelPos.y, inner);
      ctx.fillStyle = '#e0e0f0';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), pad + p.px, pad + p.py - 12);
    }
  }
}

function setMapSelectedAcquy(idx) {
  mapSelectedAcquy = idx;
  document.querySelectorAll('.map-acquy-tab').forEach((btn) => {
    btn.classList.toggle('active', parseInt(btn.dataset.idx, 10) === idx);
  });
  drawAcquyMap();
}

function handleMapClick(e) {
  if (currentMode !== 'auto') return;
  const canvas = $('acquyMapCanvas');
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const pad = 18;
  const inner = canvas.width - pad * 2;
  const px = (e.clientX - rect.left) * scaleX - pad;
  const py = (e.clientY - rect.top) * scaleY - pad;
  if (px < 0 || py < 0 || px > inner || py > inner) return;

  const { x, y } = canvasToMap(px, py, inner);
  const ids = [
    ['acquy1X', 'acquy1Y'],
    ['acquy2X', 'acquy2Y'],
    ['acquy3X', 'acquy3Y'],
  ];
  const pair = ids[mapSelectedAcquy];
  if (!pair) return;
  $(pair[0]).value = x;
  $(pair[1]).value = y;
  drawAcquyMap();
  log(`Acquy ${mapSelectedAcquy + 1} → (${x}, ${y})`);
}

function updateAcquyTelemetryUI(telemetryMap) {
  if (Number.isFinite(Number(telemetryMap.pose_x_mm))
      && Number.isFinite(Number(telemetryMap.pose_y_mm))) {
    lastTelemetryAcquy[0] = {
      x: Number(telemetryMap.pose_x_mm),
      y: Number(telemetryMap.pose_y_mm),
    };
  }

  const stateEl = $('telState');
  const modeEl = $('telMode');
  const gasEl = $('telGas');

  if (telemetryMap.robot_state !== undefined) {
    stateEl.textContent = String(telemetryMap.robot_state);
    stateEl.className = 'status-val';
  }
  if (telemetryMap.run_mode !== undefined) {
    modeEl.textContent = String(telemetryMap.run_mode);
    modeEl.className = 'status-val mode-' + String(telemetryMap.run_mode).toLowerCase();
  }
  if (telemetryMap.gas !== undefined) {
    gasEl.textContent = String(parseInt(telemetryMap.gas, 10));
  }
  drawAcquyMap();
}

function buildTelemetryMap(data, isWsFormat) {
  const map = {};
  for (const [k, v] of Object.entries(data || {})) {
    map[k] = isWsFormat
      ? (Array.isArray(v) ? v[0]?.value ?? v : v)
      : (Array.isArray(v) ? v[0]?.value ?? v : v);
  }
  return map;
}

// ═══════════════════════════════════════════════════════════════════════
// ── Attributes & Telemetry refresh ───────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

$('btnRefreshAttrs').addEventListener('click', refreshAttributes);
$('btnRefreshTelemetry').addEventListener('click', refreshTelemetry);

async function refreshAttributes() {
  if (!tbToken) return;
  const res = await window.api.tb.getAttributes(tbToken, deviceId, 'SHARED_SCOPE');
  if (!res.ok) { log('Failed to load shared attrs: ' + res.error); return; }

  const attrs = res.data; // [{key, value, lastUpdateTs}]
  attrsTable.innerHTML = '';
  const attrMap = {};
  for (const a of attrs) {
    attrMap[a.key] = a.value;
    const k = document.createElement('span');
    k.className = 'tel-key';
    k.textContent = a.key;
    const v = document.createElement('span');
    v.className = 'tel-val';
    v.textContent = formatVal(a.value);
    attrsTable.appendChild(k);
    attrsTable.appendChild(v);
  }

  currentSharedAttributes = attrMap;
  // Sync controls from server state
  syncControlsFromAttrs(attrMap);
}

async function refreshTelemetry() {
  if (!tbToken) return;
  const res = await window.api.tb.getTelemetry(tbToken, deviceId);
  if (!res.ok) { log('Failed to load telemetry: ' + res.error); return; }

  const data = res.data;
  const telMap = buildTelemetryMap(data, false);
  updateAcquyTelemetryUI(telMap);

  telemetryTable.innerHTML = '';
  for (const [k, arr] of Object.entries(data)) {
    const val = arr[0]?.value ?? '–';
    const ke = document.createElement('span'); ke.className = 'tel-key'; ke.textContent = k;
    const ve = document.createElement('span'); ve.className = 'tel-val'; ve.textContent = formatVal(val);
    telemetryTable.appendChild(ke);
    telemetryTable.appendChild(ve);
  }
}

function syncControlsFromAttrs(attrMap) {
  if (attrMap.control_mode !== undefined) {
    setMode(String(attrMap.control_mode).toLowerCase());
  }
  writePositionAutoToUI([
    { x: attrMap.auto_x1, y: attrMap.auto_y1 },
    { x: attrMap.auto_x2, y: attrMap.auto_y2 },
    { x: attrMap.auto_x3, y: attrMap.auto_y3 },
  ]);
  if (attrMap.gas_alarm_threshold !== undefined) {
    $('gasThreshold').value = attrMap.gas_alarm_threshold;
  }
  if (attrMap.manual_x !== undefined) $('manualX').value = attrMap.manual_x;
  if (attrMap.manual_y !== undefined) $('manualY').value = attrMap.manual_y;
  if (attrMap.inspection_time !== undefined) {
    const time = Number(attrMap.inspection_time);
    $('runAtDatetime').value = epochToDatetimeLocal(time < 1e11 ? time * 1000 : time);
  } else {
    $('runAtDatetime').value = '';
  }
}

// ═══════════════════════════════════════════════════════════════════════
// ── Mode tabs ─────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

function setMode(mode) {
  currentMode = mode;
  document.querySelectorAll('.mode-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
  $('autoSettings').style.display   = mode === 'auto'   ? 'block' : 'none';
  $('manualSettings').style.display = mode === 'manual' ? 'block' : 'none';
  drawAcquyMap();
}

// ═══════════════════════════════════════════════════════════════════════
// ── Auto mode — send attributes ────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

$('btnSendAuto').addEventListener('click', () => sendAutoAttrs(false));
$('btnAutoStartNow').addEventListener('click', () => sendAutoAttrs(true));
$('btnSendManual').addEventListener('click', () => sendManualTarget(false));
$('btnManualStart').addEventListener('click', () => sendManualTarget(true));
$('btnStopRobot').addEventListener('click', sendStopRpc);

function readCoordinate(id) {
  const raw = $(id).value.trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || Math.abs(value) > 3000) {
    throw new Error(`${id} phải nằm trong khoảng -3000..3000 mm`);
  }
  return value;
}

async function sendAutoAttrs(startAfterSave) {
  if (!tbToken) { setMsg(modeMsg, 'Not connected to ThingsBoard', 'err'); return; }

  let attrs;
  try {
    const points = [
      { x: readCoordinate('acquy1X'), y: readCoordinate('acquy1Y') },
      { x: readCoordinate('acquy2X'), y: readCoordinate('acquy2Y') },
      { x: readCoordinate('acquy3X'), y: readCoordinate('acquy3Y') },
    ];
    const rawThreshold = $('gasThreshold').value.trim();
    const threshold = Number(rawThreshold);
    if (!rawThreshold || !Number.isInteger(threshold) || threshold < 0 || threshold > 4095) {
      throw new Error('Ngưỡng gas phải là số nguyên từ 0 đến 4095 ADC');
    }

    attrs = {
      control_mode: 'AUTO',
      auto_x1: points[0].x,
      auto_y1: points[0].y,
      auto_x2: points[1].x,
      auto_y2: points[1].y,
      auto_x3: points[2].x,
      auto_y3: points[2].y,
      gas_alarm_threshold: threshold,
    };
    const inspectionTime = datetimeLocalToEpoch($('runAtDatetime').value);
    if (inspectionTime && !startAfterSave) attrs.inspection_time = inspectionTime;
  } catch (error) {
    setMsg(modeMsg, error.message, 'err');
    return;
  }

  setMsg(modeMsg, 'Sending…', '');
  if (!attrs.inspection_time
      && Object.prototype.hasOwnProperty.call(currentSharedAttributes, 'inspection_time')) {
    const deleted = await window.api.tb.deleteAttributes(
      tbToken, deviceId, ['inspection_time'], 'SHARED_SCOPE');
    if (!deleted.ok) {
      setMsg(modeMsg, `Không thể xóa lịch cũ: ${deleted.error}`, 'err');
      return;
    }
  }
  const res = await window.api.tb.setAttributes(tbToken, deviceId, attrs, 'SHARED_SCOPE');
  if (!res.ok) {
    setMsg(modeMsg, `Error: ${res.error}`, 'err');
    log('Set attributes failed: ' + res.error);
    return;
  }

  if (startAfterSave) {
    const start = await window.api.tb.rpc(tbToken, deviceId, 'start', attrs);
    if (!start.ok) {
      setMsg(modeMsg, `Đã lưu cấu hình nhưng START lỗi: ${start.error}`, 'err');
      return;
    }
    setMsg(modeMsg, 'Đã lưu và gửi START AUTO ✔', 'ok');
  } else {
    setMsg(modeMsg, 'Đã lưu cấu hình AUTO ✔', 'ok');
  }
  log('Shared attributes updated');
  await refreshAttributes();
}

async function sendManualTarget(startAfterSave) {
  if (!tbToken) { setMsg(modeMsg, 'Not connected to ThingsBoard', 'err'); return; }

  let attrs;
  try {
    attrs = {
      control_mode: 'MANUAL',
      manual_x: readCoordinate('manualX'),
      manual_y: readCoordinate('manualY'),
    };
  } catch (error) {
    setMsg(modeMsg, error.message, 'err');
    return;
  }

  setMsg(modeMsg, 'Sending…', '');
  const res = await window.api.tb.setAttributes(tbToken, deviceId, attrs, 'SHARED_SCOPE');
  if (!res.ok) {
    setMsg(modeMsg, `Error: ${res.error}`, 'err');
    log('Manual target save failed: ' + res.error);
    return;
  }

  if (startAfterSave) {
    const start = await window.api.tb.rpc(tbToken, deviceId, 'start', attrs);
    if (!start.ok) {
      setMsg(modeMsg, `Đã lưu tọa độ nhưng START lỗi: ${start.error}`, 'err');
      return;
    }
    setMsg(modeMsg, 'Đã lưu tọa độ và gửi START MANUAL ✔', 'ok');
  } else {
    setMsg(modeMsg, 'Đã lưu tọa độ MANUAL ✔', 'ok');
  }
  await refreshAttributes();
}

async function sendStopRpc() {
  if (!tbToken) { setMsg(modeMsg, 'Not connected to ThingsBoard', 'err'); return; }
  const res = await window.api.tb.rpc(tbToken, deviceId, 'stop');
  if (!res.ok) {
    setMsg(modeMsg, `STOP lỗi: ${res.error}`, 'err');
    log('STOP RPC failed: ' + res.error);
    return;
  }
  setMsg(modeMsg, 'Đã gửi STOP ✔', 'ok');
}

// ═══════════════════════════════════════════════════════════════════════
// ── FPS counter (stream) ──────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

let frameCount = 0;
let lastFpsTime = performance.now();

streamImg.addEventListener('load', () => {
  frameCount++;
  const now = performance.now();
  if (now - lastFpsTime >= 1000) {
    fpsLabel.textContent = `${frameCount} fps`;
    frameCount = 0;
    lastFpsTime = now;
  }
});

// ═══════════════════════════════════════════════════════════════════════
// ── Init ──────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════

// Pre-fill defaults
deviceId = $('tbDeviceId').value.trim();
$('streamUrl').value  = DEFAULT_STREAM_URL;
writePositionAutoToUI(DEFAULT_POSITION_AUTO);
$('gasThreshold').value = 2000;
$('manualX').value = 400;
$('manualY').value = 400;

document.querySelectorAll('.map-acquy-tab').forEach((btn) => {
  btn.addEventListener('click', () => setMapSelectedAcquy(parseInt(btn.dataset.idx, 10)));
});
$('acquyMapCanvas').addEventListener('click', handleMapClick);
['acquy1X', 'acquy1Y', 'acquy2X', 'acquy2Y', 'acquy3X', 'acquy3Y'].forEach((id) => {
  $(id).addEventListener('input', drawAcquyMap);
});

setMode('auto');
drawAcquyMap();
log('App ready — connect stream and ThingsBoard to begin');
