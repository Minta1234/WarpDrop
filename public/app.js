import {
  buildModel,
  renderToSVG,
  scanImageData
} from '/vendor/circlecode/index.js';
import {
  pqGenerateKeyPair,
  pqEncapsulate,
  pqDecapsulate,
  createPqSession,
  bytesToB64,
  b64ToBytes
} from '/vendor/pq/pq-crypto.js';

// ---------------------------------------------------------------------------
// Constants & State
// ---------------------------------------------------------------------------
const PRODUCTION_ORIGIN = 'https://warpdrop.minta1234.com';
const APP_VERSION = '1.3.0';
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const P2P_CHUNK_SIZE = 16 * 1024; // VPN MTU-safe WebRTC SCTP frame size
const RELAY_CHUNK_SIZE = 128 * 1024; // fast TCP WebSocket frame size
const DISK_READ_BATCH = 256 * 1024; // read Blob in batches to reduce I/O overhead
const DC_HIGH_WATER = 2 * 1024 * 1024;
const DC_LOW_WATER = 512 * 1024;
const WS_HIGH_WATER = 4 * 1024 * 1024;
const SLOW_P2P_BPS = 90 * 1024; // auto-fallback to TCP Relay when VPN throttles UDP
const PROBE_TIMEOUT_MS = 450; // 96 KB SCTP probe must ack within 450 ms (~215 KB/s) or auto-switch to TCP Relay
const RELAY_WAIT_MS = 3500;

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

const SVG_DESKTOP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>';
const SVG_MOBILE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="20" x="5" y="2" rx="2"/><line x1="12" x2="12.01" y1="18" y2="18"/></svg>';

function isDesktopApp() {
  return Boolean(
    (window.warpdropDesktop && window.warpdropDesktop.isDesktop) ||
    window.__TAURI__ ||
    window.__TAURI_INTERNALS__
  );
}

// Expose Electron-compatible bridge when running inside Tauri v2 (ultra-low-RAM shell)
function installTauriDesktopShim() {
  if (window.warpdropDesktop && window.warpdropDesktop.isDesktop) {
    return;
  }
  const tauri = window.__TAURI__;
  const internals = window.__TAURI_INTERNALS__;
  const invoke =
    (tauri && tauri.core && typeof tauri.core.invoke === 'function' && ((cmd, args) => tauri.core.invoke(cmd, args))) ||
    (internals && typeof internals.invoke === 'function' && ((cmd, args) => internals.invoke(cmd, args))) ||
    null;
  if (!invoke) return;

  const listen = tauri && tauri.event && typeof tauri.event.listen === 'function' ? tauri.event.listen : null;
  const switchMode = (mode) => invoke('switch_mode', { mode });
  window.warpdropDesktop = {
    isDesktop: true,
    engine: 'tauri',
    getAppVersion: () => invoke('get_version'),
    getMode: () => invoke('get_mode'),
    switchMode,
    setMode: switchMode,
    getPublicStatus: () => invoke('get_public_status'),
    retryTunnel: () => invoke('retry_tunnel'),
    openExternal: (url) => invoke('open_external', { url }),
    pickSavePath: (defaultName) => invoke('pick_save_path', { defaultName }),
    pickSaveFolder: () => invoke('pick_save_folder'),
    beginFolderSave: (folderId, fileName) => invoke('begin_folder_save', { folderId, fileName }),
    writeSaveChunk: (saveId, chunk) => invoke('write_save_chunk', { saveId, chunk }),
    finishSaveFile: (saveId, cancel = false) => invoke('finish_save_file', { saveId, cancel: Boolean(cancel) }),
    onPublicStatus: (callback) => {
      if (!listen) return () => {};
      let unlisten = null;
      listen('warpdrop:public-status', (ev) => callback(ev.payload)).then((fn) => { unlisten = fn; }).catch(() => {});
      return () => { if (unlisten) unlisten(); };
    },
    checkForUpdates: () => invoke('check_for_updates'),
    downloadAndInstallUpdate: (url) => invoke('download_and_install_update', { url }),
    onUpdateAvailable: (callback) => {
      if (!listen) return () => {};
      let unlisten = null;
      listen('warpdrop:update-available', (ev) => callback(ev.payload)).then((fn) => { unlisten = fn; }).catch(() => {});
      return () => { if (unlisten) unlisten(); };
    },
    onUpdateProgress: (callback) => {
      if (!listen) return () => {};
      let unlisten = null;
      listen('warpdrop:update-progress', (ev) => callback(ev.payload)).then((fn) => { unlisten = fn; }).catch(() => {});
      return () => { if (unlisten) unlisten(); };
    }
  };
}

installTauriDesktopShim();

function loadClientId() {
  try {
    let cid = localStorage.getItem('wd_client_id');
    if (!cid) {
      cid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem('wd_client_id', cid);
    }
    return cid;
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
}

const state = {
  room: '',
  peerId: null,
  hostId: null,
  clientId: loadClientId(),
  ws: null,
  wsConnected: false,
  reconnectTimer: null,
  deviceName: loadDeviceName(),
  deviceType: isMobileDevice() ? 'mobile' : 'desktop',
  codeType: localStorage.getItem('wd_code_type') || 'qr', // 'qr' | 'circle'
  circleStyle: localStorage.getItem('wd_circle_style') || 'loncle',
  payloadMode: localStorage.getItem('wd_payload_mode') || 'short',
  autoDownload: localStorage.getItem('wd_auto_download') === 'true',
  theme: localStorage.getItem('wd_theme') || 'light',
  peers: new Map(),
  transfers: new Map(),
  feedOrder: [],
  sendQueue: [],
  sending: false,
  scanStream: null,
  scanTimer: null,
  scanWorker: null,
  scanWorkerBusy: false,
  scanSessionId: 0,
  scanBusy: false,
  facingMode: 'environment',
  torchOn: false,
  barcodeDetector: null,
  serverOrigin: loadSavedServerOrigin(), // remote server origin for native phone app / cross-host QR join
  apiBaseUrl: '', // populated for LAN/public URL when on localhost/desktop
  desktopStatusTimer: null,
  desktopStatusRetries: 0,
  lastReadyPublicUrl: ''
};

// ---------------------------------------------------------------------------
// DOM Refs
// ---------------------------------------------------------------------------
const el = {
  modePublicBtn: document.getElementById('modePublicBtn'),
  modePersonalBtn: document.getElementById('modePersonalBtn'),
  updateBtn: document.getElementById('updateBtn'),
  themeBtn: document.getElementById('themeBtn'),
  deviceNameBtn: document.getElementById('deviceNameBtn'),
  deviceIconSlot: document.getElementById('deviceIconSlot'),
  deviceNameLabel: document.getElementById('deviceNameLabel'),
  connBadge: document.getElementById('connBadge'),
  connText: document.getElementById('connText'),
  tabQr: document.getElementById('tabQr'),
  tabCircle: document.getElementById('tabCircle'),
  toggleShowCodeBtn: document.getElementById('toggleShowCodeBtn'),
  quickScanPhotoInput: document.getElementById('quickScanPhotoInput'),
  circleSubRow: document.getElementById('circleSubRow'),
  styleLoncle: document.getElementById('styleLoncle'),
  styleCircle: document.getElementById('styleCircle'),
  togglePayloadBtn: document.getElementById('togglePayloadBtn'),
  qrWrap: document.getElementById('qrWrap'),
  qrCanvas: document.getElementById('qrCanvas'),
  circleWrap: document.getElementById('circleWrap'),
  circleCanvas: document.getElementById('circleCodeCanvas'),
  roomCodeDisplay: document.getElementById('roomCodeDisplay'),
  copyRoomBtn: document.getElementById('copyRoomBtn'),
  newRoomBtn: document.getElementById('newRoomBtn'),
  openScannerBtn: document.getElementById('openScannerBtn'),
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  joinForm: document.getElementById('joinForm'),
  joinInput: document.getElementById('joinInput'),
  networkNote: document.getElementById('networkNote'),
  networkLabel: document.getElementById('networkLabel'),
  lanLink: document.getElementById('lanLink'),
  peerCount: document.getElementById('peerCount'),
  peersList: document.getElementById('peersList'),
  autoDownloadToggle: document.getElementById('autoDownloadToggle'),
  routeModeLabel: document.getElementById('routeModeLabel'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  cameraInput: document.getElementById('cameraInput'),
  cameraBtn: document.getElementById('cameraBtn'),
  pickFilesBtn: document.getElementById('pickFilesBtn'),
  textForm: document.getElementById('textForm'),
  textInput: document.getElementById('textInput'),
  pasteClipBtn: document.getElementById('pasteClipBtn'),
  feedCount: document.getElementById('feedCount'),
  feedList: document.getElementById('feedList'),
  saveAllBtn: document.getElementById('saveAllBtn'),
  clearFeedBtn: document.getElementById('clearFeedBtn'),
  scannerModal: document.getElementById('scannerModal'),
  scannerBackdrop: document.getElementById('scannerBackdrop'),
  closeScannerBtn: document.getElementById('closeScannerBtn'),
  scannerVideo: document.getElementById('scannerVideo'),
  scannerStatus: document.getElementById('scannerStatus'),
  scannerHint: document.getElementById('scannerHint'),
  torchBtn: document.getElementById('torchBtn'),
  flipCamBtn: document.getElementById('flipCamBtn'),
  scanImageInput: document.getElementById('scanImageInput'),
  lightboxModal: document.getElementById('lightboxModal'),
  lightboxBackdrop: document.getElementById('lightboxBackdrop'),
  lightboxTitle: document.getElementById('lightboxTitle'),
  lightboxDownload: document.getElementById('lightboxDownload'),
  lightboxImg: document.getElementById('lightboxImg'),
  closeLightboxBtn: document.getElementById('closeLightboxBtn'),
  toast: document.getElementById('toast')
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function isMobileDevice() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function loadDeviceName() {
  const saved = localStorage.getItem('wd_device_name');
  if (saved) return saved;
  if (/iPhone/i.test(navigator.userAgent)) return 'iPhone';
  if (/iPad/i.test(navigator.userAgent)) return 'iPad';
  if (/Android/i.test(navigator.userAgent)) return 'Android';
  if (/Mac/i.test(navigator.userAgent)) return 'Mac';
  if (/Windows/i.test(navigator.userAgent)) return 'Windows PC';
  return 'Device';
}

function generateRoomCode(len = 6) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => ROOM_CHARS[b % ROOM_CHARS.length]).join('');
}

function parseRoomFromInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.toUpperCase().startsWith('WD:')) {
    const code = s.slice(3).toUpperCase().replace(/[^A-Z2-9]/g, '');
    return code.length >= 4 && code.length <= 12 ? code : null;
  }
  const joinMatch = s.match(/\/join\/([A-Za-z0-9]+)/i);
  if (joinMatch) {
    const code = joinMatch[1].toUpperCase().replace(/[^A-Z2-9]/g, '');
    return code.length >= 4 && code.length <= 12 ? code : null;
  }
  try {
    const u = new URL(s);
    const qRoom = u.searchParams.get('room');
    if (qRoom) {
      const code = qRoom.toUpperCase().replace(/[^A-Z2-9]/g, '');
      return code.length >= 4 && code.length <= 12 ? code : null;
    }
  } catch {
    // not a URL
  }
  const clean = s.toUpperCase().replace(/[^A-Z2-9]/g, '');
  return clean.length >= 4 && clean.length <= 12 ? clean : null;
}

function getInitialRoom() {
  const match = location.pathname.match(/\/join\/([A-Za-z0-9]+)/i);
  if (match) return parseRoomFromInput(match[1]);
  const params = new URLSearchParams(location.search);
  const q = params.get('room');
  if (q) return parseRoomFromInput(q);
  const saved = sessionStorage.getItem('wd_room');
  if (saved) return parseRoomFromInput(saved);
  return generateRoomCode(6);
}

function getRoomUrl(room = state.room) {
  const base = state.apiBaseUrl || state.serverOrigin || (isNativeApp() ? PRODUCTION_ORIGIN : location.origin);
  return `${base}/join/${room}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

function formatSpeed(bps) {
  if (!bps || !isFinite(bps) || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

function fileExtBadge(name = '', mime = '') {
  const ext = name.includes('.') ? name.split('.').pop().slice(0, 4) : '';
  if (ext) return ext;
  if (mime.startsWith('image/')) return 'IMG';
  if (mime.startsWith('video/')) return 'VID';
  if (mime.startsWith('audio/')) return 'AUD';
  return 'FILE';
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

let toastTimer = null;
function showToast(msg, ms = 2500) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
}

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', state.theme);
  localStorage.setItem('wd_theme', state.theme);
}

function updateConnectionBadge() {
  el.connBadge.classList.remove('status-wait', 'status-ok', 'status-p2p', 'status-offline');
  if (!state.wsConnected) {
    el.connBadge.classList.add('status-offline');
    el.connText.textContent = 'Disconnected';
    return;
  }
  const peers = Array.from(state.peers.values());
  const p2pCount = peers.filter((p) => canUseP2P(p)).length;
  if (p2pCount > 0) {
    el.connBadge.classList.add('status-p2p');
    el.connText.textContent = `P2P (${p2pCount})`;
  } else if (peers.length > 0) {
    el.connBadge.classList.add('status-ok');
    el.connText.textContent = `Relay (${peers.length})`;
  } else {
    el.connBadge.classList.add('status-wait');
    el.connText.textContent = 'Waiting';
  }
}

// ---------------------------------------------------------------------------
// QR Code & CircleCode Rendering
// ---------------------------------------------------------------------------
function renderQRCode() {
  if (!state.room || typeof window.qrcode !== 'function') return;
  const qr = window.qrcode(0, 'M');
  qr.addData(getRoomUrl(state.room));
  qr.make();

  const canvas = el.qrCanvas;
  const ctx = canvas.getContext('2d');
  const size = canvas.width;
  const count = qr.getModuleCount();
  const quiet = 3;
  const total = count + quiet * 2;
  const cell = Math.floor(size / total);
  const offset = Math.floor((size - cell * count) / 2);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#141413';

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        ctx.fillRect(offset + c * cell, offset + r * cell, cell, cell);
      }
    }
  }
}

function encodeCirclePayload(room, baseUrl) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase || cleanBase === PRODUCTION_ORIGIN) {
    return `WD:${room}`;
  }
  try {
    const u = new URL(cleanBase);
    if (u.hostname.endsWith('.trycloudflare.com')) {
      return `CF:${u.hostname.slice(0, -'.trycloudflare.com'.length)}/${room}`;
    }
    if (u.hostname.endsWith('.lhr.life')) {
      return `LH:${u.hostname.slice(0, -'.lhr.life'.length)}/${room}`;
    }
    if (u.protocol === 'http:') {
      return `LN:${u.host}/${room}`;
    }
  } catch {
    // fall through
  }
  return `${cleanBase}/join/${room}`;
}

function buildFittingCircleModel(payload) {
  // Try default scanner density first (fastest live scan pass), then higher densities if needed
  const attempts = [
    { density: 0.35, rings: [6, 7, 8, 9, 10, 11, 12] },
    { density: 0.40, rings: [7, 8, 9, 10, 11, 12] },
    { density: 0.45, rings: [7, 8, 9, 10, 11, 12] },
    { density: 0.49, rings: [7, 8, 9, 10, 11, 12] }
  ];
  let lastErr;
  for (const group of attempts) {
    for (const rings of group.rings) {
      try {
        return buildModel(payload, { rings, density: group.density });
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr || new Error('Payload too long for CircleCode');
}

function renderCircleCode() {
  if (!state.room) return;
  try {
    const activeBase = state.apiBaseUrl || state.serverOrigin || (isNativeApp() ? PRODUCTION_ORIGIN : location.origin);
    let payload;
    if (activeBase && activeBase !== PRODUCTION_ORIGIN) {
      // Always encode compact origin + room for Personal/LAN/custom servers so phones join the right host
      payload = encodeCirclePayload(state.room, activeBase);
    } else if (state.payloadMode === 'url') {
      payload = getRoomUrl(state.room);
    } else {
      payload = `WD:${state.room}`;
    }
    const model = buildFittingCircleModel(payload);
    const svg = renderToSVG(model, {
      style: state.circleStyle,
      dark: '#141413',
      light: '#e4e4df',
      bg: '#ffffff',
      center: 'WD',
      centerBg: '#141413'
    });
    el.circleWrap.innerHTML = svg;
  } catch (err) {
    console.error('CircleCode render error:', err);
    el.circleWrap.textContent = 'CircleCode error';
  }

  el.styleLoncle.classList.toggle('active', state.circleStyle === 'loncle');
  el.styleCircle.classList.toggle('active', state.circleStyle === 'circle');
  el.togglePayloadBtn.textContent = state.payloadMode === 'url' ? 'Full URL' : 'Short ID';
}

function renderCodeDisplay() {
  el.roomCodeDisplay.textContent = state.room || '------';
  const isQr = state.codeType === 'qr';
  el.tabQr.classList.toggle('active', isQr);
  el.tabQr.setAttribute('aria-selected', String(isQr));
  el.tabCircle.classList.toggle('active', !isQr);
  el.tabCircle.setAttribute('aria-selected', String(!isQr));
  el.qrWrap.classList.toggle('hidden', !isQr);
  el.circleWrap.classList.toggle('hidden', isQr);
  el.circleSubRow.classList.toggle('hidden', isQr);

  if (isQr) {
    renderQRCode();
  } else {
    renderCircleCode();
  }
}

// ---------------------------------------------------------------------------
// Unified Dual Scanner (QR Code + CircleCode)
// ---------------------------------------------------------------------------
function initBarcodeDetector() {
  if (state.barcodeDetector !== null) return state.barcodeDetector;
  if ('BarcodeDetector' in window) {
    try {
      state.barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
      return state.barcodeDetector;
    } catch {
      state.barcodeDetector = false;
    }
  } else {
    state.barcodeDetector = false;
  }
  return state.barcodeDetector;
}

function isNativeApp() {
  const cap = window.Capacitor;
  return !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
}

function isEphemeralTunnel(origin) {
  return /\.(trycloudflare\.com|lhr\.life|loca\.lt)$/i.test((() => {
    try { return new URL(origin).hostname; } catch { return ''; }
  })());
}

function loadSavedServerOrigin() {
  // Desktop App always talks directly to the origin loaded in its window — never use stale localStorage LAN IPs
  if (isDesktopApp()) {
    try {
      localStorage.removeItem('wd_server_origin');
      localStorage.removeItem('warpdrop_custom_server');
    } catch {
      // ignore
    }
    return '';
  }
  try {
    const saved = localStorage.getItem('wd_server_origin') || '';
    if (/^https?:\/\//i.test(saved)) {
      const clean = saved.replace(/\/+$/, '');
      // Never permanently lock mobile app to a temporary Quick Tunnel that dies on restart
      if (isEphemeralTunnel(clean)) {
        localStorage.removeItem('wd_server_origin');
      } else {
        return clean;
      }
    }
  } catch {
    // ignore
  }
  return isNativeApp() ? PRODUCTION_ORIGIN : '';
}

function parseTargetFromInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const upper = s.toUpperCase();

  // Compact CircleCode payloads
  if (upper.startsWith('CF:')) {
    const rest = s.slice(3);
    const slash = rest.lastIndexOf('/');
    if (slash > 0) {
      const sub = rest.slice(0, slash).trim();
      const code = rest.slice(slash + 1).toUpperCase().replace(/[^A-Z2-9]/g, '');
      if (sub && code.length >= 4 && code.length <= 12) {
        return { room: code, origin: `https://${sub}.trycloudflare.com` };
      }
    }
  }
  if (upper.startsWith('LH:')) {
    const rest = s.slice(3);
    const slash = rest.lastIndexOf('/');
    if (slash > 0) {
      const sub = rest.slice(0, slash).trim();
      const code = rest.slice(slash + 1).toUpperCase().replace(/[^A-Z2-9]/g, '');
      if (sub && code.length >= 4 && code.length <= 12) {
        return { room: code, origin: `https://${sub}.lhr.life` };
      }
    }
  }
  if (upper.startsWith('LN:')) {
    const rest = s.slice(3);
    const slash = rest.lastIndexOf('/');
    if (slash > 0) {
      const host = rest.slice(0, slash).trim();
      const code = rest.slice(slash + 1).toUpperCase().replace(/[^A-Z2-9]/g, '');
      if (host && code.length >= 4 && code.length <= 12) {
        return { room: code, origin: `http://${host}` };
      }
    }
  }
  if (upper.startsWith('WD:')) {
    const code = s.slice(3).toUpperCase().replace(/[^A-Z2-9]/g, '');
    if (code.length >= 4 && code.length <= 12) {
      return { room: code, origin: PRODUCTION_ORIGIN };
    }
  }

  // Try parsing as a full URL (or bare host/path without protocol) to preserve the server origin
  const urlCandidate = /^https?:\/\//i.test(s)
    ? s
    : (/^[a-z0-9.-]+(\.[a-z]{2,}|:\d+)\/(join\/)?[a-z0-9]+/i.test(s) ? `https://${s}` : '');

  if (urlCandidate) {
    try {
      const u = new URL(urlCandidate);
      const joinMatch = u.pathname.match(/\/join\/([A-Za-z0-9]+)/i);
      const rawCode = joinMatch ? joinMatch[1] : u.searchParams.get('room');
      const code = rawCode ? rawCode.toUpperCase().replace(/[^A-Z2-9]/g, '') : '';
      if (code.length >= 4 && code.length <= 12) {
        return { room: code, origin: u.origin.replace(/\/+$/, '') };
      }
    } catch {
      // fall through
    }
  }

  const room = parseRoomFromInput(s);
  return room ? { room, origin: '' } : null;
}

function getEffectiveWsUrl(room) {
  const targetOrigin = state.serverOrigin || location.origin;
  const u = new URL(targetOrigin);
  const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${u.host}/ws?room=${encodeURIComponent(room)}`;
}

function handleDecodedText(text, sourceLabel) {
  const parsed = parseTargetFromInput(text);
  if (!parsed || !parsed.room) {
    el.scannerStatus.textContent = `Scanned "${String(text).slice(0, 28)}" (not a WarpDrop room)`;
    return false;
  }
  if (navigator.vibrate) navigator.vibrate([50, 30, 50]);
  closeScanner();
  switchRoom(parsed.room, true, parsed.origin);
  if (parsed.origin && parsed.origin !== PRODUCTION_ORIGIN) {
    let host = parsed.origin;
    try { host = new URL(parsed.origin).host; } catch {}
    showToast(`Joined ${parsed.room} on ${host}`);
  } else {
    showToast(`Joined room ${parsed.room} (${sourceLabel})`);
  }
  return true;
}

async function decodeCanvasBoth(canvas, ctx) {
  const w = canvas.width;
  const h = canvas.height;
  const imgData = ctx.getImageData(0, 0, w, h);

  // 1) Native hardware QR detector (fastest on Chrome/Android)
  const detector = initBarcodeDetector();
  if (detector) {
    try {
      const codes = await detector.detect(canvas);
      if (codes && codes.length > 0 && codes[0].rawValue) {
        return { text: codes[0].rawValue, type: 'QR' };
      }
    } catch {
      // fall through to jsQR
    }
  }

  // 2) Pure JS QR decoder (works on Safari/iOS/Firefox/all browsers)
  if (typeof window.jsQR === 'function') {
    const qr = window.jsQR(imgData.data, w, h, { inversionAttempts: 'attemptBoth' });
    if (qr && qr.data) {
      return { text: qr.data, type: 'QR' };
    }
  }

  // 3) CircleCode decoder (center square 480x480 for crisp arc detection)
  try {
    const side = Math.min(w, h);
    const sq = document.createElement('canvas');
    sq.width = 480;
    sq.height = 480;
    const sqCtx = sq.getContext('2d', { willReadFrequently: true });
    sqCtx.drawImage(canvas, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 480, 480);
    const sqData = sqCtx.getImageData(0, 0, 480, 480);
    const cc = scanImageData(sqData, { aggressive: true, perspective: true });
    if (cc && cc.ok && cc.text) {
      return { text: cc.text, type: 'CircleCode' };
    }
  } catch {
    // ignore frame error
  }

  return null;
}

async function openScanner() {
  const sessionId = ++state.scanSessionId;
  stopScanner(false);

  el.scannerModal.classList.remove('hidden');
  el.scannerStatus.textContent = 'Opening camera...';
  el.scannerHint.classList.add('hidden');
  el.torchBtn.classList.add('hidden');

  if (window.isSecureContext === false) {
    el.scannerStatus.textContent = 'Live camera is blocked on HTTP';
    el.scannerHint.textContent = 'Open via HTTPS (Cloudflare / Tunnel) or use "Scan from Photo" above.';
    el.scannerHint.classList.remove('hidden');
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    el.scannerStatus.textContent = 'Camera is not supported in this browser';
    el.scannerHint.textContent = 'Use "Scan from Photo" instead.';
    el.scannerHint.classList.remove('hidden');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: state.facingMode },
        width: { ideal: 960 },
        height: { ideal: 720 }
      },
      audio: false
    });

    // If user tapped Close while camera was opening, release immediately
    if (sessionId !== state.scanSessionId) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      return;
    }

    state.scanStream = stream;
    el.scannerVideo.srcObject = stream;
    await el.scannerVideo.play();
    if (sessionId !== state.scanSessionId) {
      stopScanner(false);
      return;
    }

    el.scannerStatus.textContent = 'Point camera at a QR Code or CircleCode';

    const track = stream.getVideoTracks()[0];
    const caps = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
    if (caps.torch) el.torchBtn.classList.remove('hidden');

    // Offload CircleCode decoding to background Web Worker so UI & Close button never freeze
    if (typeof Worker !== 'undefined') {
      try {
        const worker = new Worker('/vendor/circlecode/scanner-worker.js', { type: 'module' });
        worker.onmessage = (e) => {
          if (sessionId !== state.scanSessionId) return;
          state.scanWorkerBusy = false;
          const { ok, result } = e.data || {};
          if (ok && result && result.ok && result.text) {
            handleDecodedText(result.text, 'CircleCode');
          }
        };
        worker.onerror = () => {
          state.scanWorkerBusy = false;
        };
        state.scanWorker = worker;
        state.scanWorkerBusy = false;
      } catch {
        state.scanWorker = null;
      }
    }

    const qrWork = document.createElement('canvas');
    qrWork.width = 360;
    qrWork.height = 360;
    const qrCtx = qrWork.getContext('2d', { willReadFrequently: true });

    const ccWork = document.createElement('canvas');
    ccWork.width = 420;
    ccWork.height = 420;
    const ccCtx = ccWork.getContext('2d', { willReadFrequently: true });

    const detector = initBarcodeDetector();
    let lastQrAt = 0;
    let lastCcAt = 0;

    const loop = async (now) => {
      if (sessionId !== state.scanSessionId || !state.scanStream) return;

      const vw = el.scannerVideo.videoWidth;
      const vh = el.scannerVideo.videoHeight;
      if (vw && vh) {
        const side = Math.min(vw, vh);
        const sx = (vw - side) / 2;
        const sy = (vh - side) / 2;

        // 1) Fast QR scan every ~90ms
        if (!state.scanBusy && now - lastQrAt >= 90) {
          lastQrAt = now;
          state.scanBusy = true;
          try {
            qrCtx.drawImage(el.scannerVideo, sx, sy, side, side, 0, 0, 360, 360);
            let found = false;
            if (detector) {
              try {
                const codes = await detector.detect(qrWork);
                if (sessionId !== state.scanSessionId) return;
                if (codes && codes.length > 0 && codes[0].rawValue) {
                  found = handleDecodedText(codes[0].rawValue, 'QR');
                }
              } catch {
                // fall through to jsQR
              }
            } else if (typeof window.jsQR === 'function') {
              const imgData = qrCtx.getImageData(0, 0, 360, 360);
              const qr = window.jsQR(imgData.data, 360, 360, { inversionAttempts: 'dontInvert' });
              if (qr && qr.data) {
                found = handleDecodedText(qr.data, 'QR');
              }
            }
            if (found) return;
          } catch {
            // continue
          } finally {
            state.scanBusy = false;
          }
        }

        // 2) Fast non-blocking CircleCode scan (Rust WASM in Web Worker) every ~100ms
        if (state.scanWorker && !state.scanWorkerBusy && now - lastCcAt >= 100) {
          lastCcAt = now;
          try {
            ccCtx.drawImage(el.scannerVideo, sx, sy, side, side, 0, 0, 420, 420);
            const ccData = ccCtx.getImageData(0, 0, 420, 420);
            state.scanWorkerBusy = true;
            state.scanWorker.postMessage(
              { type: 'scan', imageData: ccData, options: { aggressive: true, perspective: true } },
              [ccData.data.buffer]
            );
          } catch {
            state.scanWorkerBusy = false;
          }
        }
      }

      if (sessionId === state.scanSessionId) {
        state.scanTimer = requestAnimationFrame(loop);
      }
    };

    state.scanTimer = requestAnimationFrame(loop);
  } catch (err) {
    if (sessionId !== state.scanSessionId) return;
    el.scannerStatus.textContent = 'Unable to open camera';
    el.scannerHint.textContent = `${err.message || err} — You can use "Scan from Photo" instead.`;
    el.scannerHint.classList.remove('hidden');
  }
}

function stopScanner(bumpSession = true) {
  if (bumpSession) state.scanSessionId++;
  if (state.scanTimer) {
    cancelAnimationFrame(state.scanTimer);
    state.scanTimer = null;
  }
  if (state.scanWorker) {
    try { state.scanWorker.terminate(); } catch {}
    state.scanWorker = null;
  }
  state.scanWorkerBusy = false;
  state.scanBusy = false;
  state.torchOn = false;

  const stream = state.scanStream;
  state.scanStream = null;
  el.scannerVideo.srcObject = null;
  if (stream) {
    // Stop camera tracks asynchronously so Close button responds instantaneously
    setTimeout(() => {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
    }, 0);
  }
}

function closeScanner() {
  // Hide modal FIRST so tapping Close feels instant on every phone
  el.scannerModal.classList.add('hidden');
  stopScanner(true);
}

async function scanUploadedImage(file) {
  if (!file) return;
  el.scannerStatus.textContent = 'Scanning photo...';
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();

    const maxDim = 1024;
    let w = img.naturalWidth;
    let h = img.naturalHeight;
    if (Math.max(w, h) > maxDim) {
      const s = maxDim / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);

    const decoded = await decodeCanvasBoth(canvas, ctx);
    if (decoded) {
      handleDecodedText(decoded.text, decoded.type);
    } else {
      el.scannerStatus.textContent = 'No QR Code or CircleCode found in this image';
      showToast('No code found — try a clearer, closer photo');
    }
  } catch (err) {
    el.scannerStatus.textContent = `Could not read image: ${err.message || err}`;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------
// WebSocket Signaling + WebRTC P2P + Binary Relay Fallback
// ---------------------------------------------------------------------------
function connectWS() {
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    old._wdClosing = true;
    try { old.close(); } catch {}
  }

  // On native Android/iOS app, wait until user scans a QR code or enters a server URL
  if (isNativeApp() && !state.serverOrigin) {
    state.wsConnected = false;
    updateConnectionBadge();
    el.connText.textContent = 'Scan QR';
    return;
  }

  const wsUrl = getEffectiveWsUrl(state.room);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.addEventListener('open', () => {
    if (ws !== state.ws) return;
    state.wsConnected = true;
    updateConnectionBadge();
    sendWs({
      type: 'join',
      room: state.room,
      deviceName: state.deviceName,
      deviceType: state.deviceType,
      clientId: state.clientId
    });
  });

  ws.addEventListener('close', (ev) => {
    if (ws._wdClosing || ws !== state.ws) return;
    state.wsConnected = false;
    updateConnectionBadge();
    if (ev && ev.code === 4001) {
      handleKickedFromRoom(state.room, '');
      return;
    }
    state.reconnectTimer = setTimeout(connectWS, 1800);
  });

  ws.addEventListener('message', (event) => {
    if (ws !== state.ws) return;
    if (event.data instanceof ArrayBuffer) {
      handleRelayBinary(event.data);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleWsMessage(msg);
  });
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function handleKickedFromRoom(oldRoom, byName) {
  if (state.ws && state.ws._wdKicked) return;
  if (state.ws) {
    state.ws._wdKicked = true;
    state.ws._wdClosing = true;
  }
  clearTimeout(state.reconnectTimer);
  for (const p of state.peers.values()) cleanupPeer(p);
  state.peers.clear();
  state.hostId = null;
  renderPeers();
  updateConnectionBadge();
  switchRoom(generateRoomCode(), false);
  showToast(`You were removed from room ${oldRoom || ''}${byName ? ` by ${byName}` : ''}`);
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      state.peerId = msg.peerId;
      state.hostId = msg.hostId || null;
      for (const p of state.peers.values()) cleanupPeer(p);
      state.peers.clear();
      for (const peerInfo of msg.peers || []) {
        addPeer(peerInfo, true);
      }
      renderPeers();
      updateConnectionBadge();
      break;
    }
    case 'peer-joined': {
      addPeer(msg.peer, false);
      showToast(`${msg.peer.name} connected`);
      renderPeers();
      updateConnectionBadge();
      break;
    }
    case 'peer-left': {
      if (msg.hostId !== undefined) {
        state.hostId = msg.hostId;
      }
      const p = state.peers.get(msg.peerId);
      if (p) {
        showToast(msg.kicked ? `${p.name} was removed from the room` : `${p.name} left the room`);
        cleanupPeer(p);
        state.peers.delete(msg.peerId);
      }
      renderPeers();
      updateConnectionBadge();
      break;
    }
    case 'kicked': {
      handleKickedFromRoom(msg.room || state.room, msg.by || '');
      break;
    }
    case 'signal':
      handleSignal(msg.from, msg.data);
      break;
    case 'relay-msg':
      enqueuePeerRx(msg.from, () => handleControlMessage(msg.from, msg.data));
      break;
    case 'error':
      showToast(msg.message || 'Connection error');
      break;
  }
}

function addPeer(info, isInitiator) {
  const existing = state.peers.get(info.id);
  if (existing) cleanupPeer(existing);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const entry = {
    id: info.id,
    name: info.name || 'Device',
    deviceType: info.deviceType || 'desktop',
    pc,
    dc: null,
    transport: 'connecting',
    pendingIce: [],
    incomingChunks: new Map(),
    earlyChunks: new Map(),
    rxChain: Promise.resolve(),
    relayTimer: null,
    pqSession: null,
    pqKeyPair: null,
    pqReady: false,
    pqReadyPromise: null,
    resolvePqReady: null,
    isInitiator: Boolean(isInitiator),
    supportsAutoProbe: false,
    probeId: null,
    probeTimer: null,
    probePromise: null,
    resolveProbe: null,
    remoteForceRelay: false,
    p2pSlowFallback: false
  };

  entry.pqReadyPromise = new Promise((resolve) => {
    entry.resolvePqReady = () => {
      if (!entry.pqReady) {
        entry.pqReady = true;
        resolve();
      }
    };
    setTimeout(() => entry.resolvePqReady(), 10000);
  });

  // Start Post-Quantum Hybrid KEM handshake (ML-KEM-768 + X25519 -> HKDF-SHA-256 -> AES-256-GCM)
  try {
    if (isInitiator) {
      sendWs({ type: 'signal', target: entry.id, data: { pqHello: true, autoProbe: true } });
    } else {
      entry.pqKeyPair = pqGenerateKeyPair();
      sendWs({
        type: 'signal',
        target: entry.id,
        data: { pqOffer: bytesToB64(entry.pqKeyPair.publicKey), autoProbe: true }
      });
    }
  } catch {
    entry.resolvePqReady();
  }

  entry.relayTimer = setTimeout(() => {
    if (entry.transport === 'connecting') {
      entry.transport = 'relay';
      renderPeers();
      updateConnectionBadge();
    }
  }, RELAY_WAIT_MS);

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      sendWs({ type: 'signal', target: entry.id, data: { candidate: ev.candidate } });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected' && entry.dc && entry.dc.readyState === 'open') {
      entry.transport = 'p2p';
      renderPeers();
      updateConnectionBadge();
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
      if (state.peers.has(entry.id)) {
        entry.transport = 'relay';
        renderPeers();
        updateConnectionBadge();
      }
    }
  };

  if (isInitiator) {
    const dc = pc.createDataChannel('warpdrop', { ordered: true });
    attachDataChannel(entry, dc);
    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        sendWs({ type: 'signal', target: entry.id, data: { sdp: pc.localDescription } });
      })
      .catch(() => {
        entry.transport = 'relay';
        renderPeers();
      });
  } else {
    pc.ondatachannel = (ev) => {
      attachDataChannel(entry, ev.channel);
    };
  }

  state.peers.set(info.id, entry);
}

function startP2pSpeedProbe(entry) {
  if (
    !entry ||
    !entry.isInitiator ||
    !entry.supportsAutoProbe ||
    entry.probePromise ||
    entry.p2pSlowFallback ||
    entry.remoteForceRelay ||
    !isP2POpen(entry) ||
    !state.ws ||
    state.ws.readyState !== WebSocket.OPEN
  ) {
    return;
  }
  const probeId = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  entry.probeId = probeId;
  entry.probePromise = new Promise((resolve) => {
    entry.resolveProbe = () => {
      if (entry.probeTimer) {
        clearTimeout(entry.probeTimer);
        entry.probeTimer = null;
      }
      entry.probeId = null;
      resolve();
    };
    entry.probeTimer = setTimeout(() => {
      entry.probeTimer = null;
      if (entry.probeId !== probeId) {
        resolve();
        return;
      }
      entry.probeId = null;
      // UDP/SCTP could not deliver 96 KB + ack within 450 ms (< ~215 KB/s):
      // switch BOTH directions automatically to fast encrypted WebSocket TCP Relay
      entry.p2pSlowFallback = true;
      sendControl(entry, { type: 'transport-pref', forceRelay: true }, { forceWs: true });
      renderPeers();
      updateConnectionBadge();
      resolve();
    }, PROBE_TIMEOUT_MS);
  });

  try {
    const pad = 'A'.repeat(16000);
    for (let i = 0; i < 6; i++) {
      entry.dc.send(JSON.stringify({ type: 'p2p-probe', id: probeId, last: i === 5, pad }));
    }
  } catch {
    if (entry.resolveProbe) entry.resolveProbe();
  }
}

function attachDataChannel(entry, dc) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = DC_LOW_WATER;
  entry.dc = dc;

  dc.onopen = () => {
    clearTimeout(entry.relayTimer);
    entry.transport = 'p2p';
    startP2pSpeedProbe(entry);
    renderPeers();
    updateConnectionBadge();
  };

  dc.onclose = () => {
    if (state.peers.has(entry.id)) {
      entry.transport = 'relay';
      renderPeers();
      updateConnectionBadge();
    }
  };

  dc.onmessage = (ev) => {
    if (state.peers.get(entry.id) !== entry || entry.dc !== dc) return;
    if (ev.data instanceof ArrayBuffer) {
      handlePeerBinaryChunk(entry.id, ev.data);
    } else if (typeof ev.data === 'string') {
      try {
        const parsed = JSON.parse(ev.data);
        enqueuePeerRx(entry.id, () => handleControlMessage(entry.id, parsed));
      } catch {
        // ignore
      }
    }
  };
}

async function handleSignal(fromId, data) {
  const entry = state.peers.get(fromId);
  if (!entry || !data) return;

  // Post-Quantum Hybrid KEM signaling messages
  if (data.autoProbe) {
    entry.supportsAutoProbe = true;
  }

  if (data.pqHello) {
    try {
      if (!entry.pqSession) {
        if (!entry.pqKeyPair) {
          entry.pqKeyPair = pqGenerateKeyPair();
        }
        sendWs({
          type: 'signal',
          target: fromId,
          data: { pqOffer: bytesToB64(entry.pqKeyPair.publicKey), autoProbe: true }
        });
      }
    } catch {
      if (entry.resolvePqReady) entry.resolvePqReady();
    }
    return;
  }

  if (data.pqOffer) {
    try {
      if (!entry.pqSession) {
        const { cipherText, rawKey, fingerprint } = pqEncapsulate(
          b64ToBytes(data.pqOffer),
          state.room,
          fromId,
          state.peerId
        );
        entry.pqSession = createPqSession(rawKey, fingerprint);
        sendWs({
          type: 'signal',
          target: fromId,
          data: { pqAnswer: bytesToB64(cipherText), autoProbe: true }
        });
        if (entry.resolvePqReady) entry.resolvePqReady();
        startP2pSpeedProbe(entry);
        renderPeers();
      }
    } catch {
      if (entry.resolvePqReady) entry.resolvePqReady();
    }
    return;
  }

  if (data.pqAnswer) {
    try {
      if (!entry.pqSession && entry.pqKeyPair) {
        const { rawKey, fingerprint } = pqDecapsulate(
          b64ToBytes(data.pqAnswer),
          entry.pqKeyPair.secretKey,
          state.room,
          state.peerId,
          fromId
        );
        entry.pqKeyPair = null;
        entry.pqSession = createPqSession(rawKey, fingerprint);
        if (entry.resolvePqReady) entry.resolvePqReady();
        startP2pSpeedProbe(entry);
        renderPeers();
      }
    } catch {
      entry.pqKeyPair = null;
      if (entry.resolvePqReady) entry.resolvePqReady();
    }
    return;
  }

  const pc = entry.pc;

  try {
    if (data.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      while (entry.pendingIce.length) {
        const c = entry.pendingIce.shift();
        await pc.addIceCandidate(c).catch(() => {});
      }
      if (data.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendWs({ type: 'signal', target: fromId, data: { sdp: pc.localDescription } });
      }
    } else if (data.candidate) {
      const candidate = new RTCIceCandidate(data.candidate);
      if (pc.remoteDescription) {
        await pc.addIceCandidate(candidate).catch(() => {});
      } else {
        entry.pendingIce.push(candidate);
      }
    }
  } catch {
    entry.transport = 'relay';
    renderPeers();
  }
}

function cleanupPeer(entry) {
  for (const [id, pending] of pendingReceipts) {
    if (pending.remaining.has(entry)) finishReceipt(id, 'Delivery unconfirmed — disconnected');
  }
  for (const [id, incoming] of entry.incomingChunks) {
    discardIncoming(entry, id, incoming, 'Disconnected', false);
  }
  clearTimeout(entry.relayTimer);
  if (entry.probeTimer) {
    clearTimeout(entry.probeTimer);
    entry.probeTimer = null;
  }
  entry.probeId = null;
  if (entry.resolveProbe) entry.resolveProbe();
  if (entry.earlyChunks) {
    for (const bucket of entry.earlyChunks.values()) {
      clearTimeout(bucket.timer);
    }
    entry.earlyChunks.clear();
  }
  if (entry.pqSession) {
    try { entry.pqSession.destroy(); } catch {}
    entry.pqSession = null;
  }
  entry.pqKeyPair = null;
  if (entry.resolvePqReady) entry.resolvePqReady();
  try { entry.dc && entry.dc.close(); } catch {}
  try { entry.pc && entry.pc.close(); } catch {}
}

function isP2POpen(entry) {
  return entry.dc && entry.dc.readyState === 'open';
}

function canUseP2P(entry) {
  return Boolean(
    entry &&
    !entry.remoteForceRelay &&
    !entry.p2pSlowFallback &&
    isP2POpen(entry)
  );
}

function getEffectiveTransport(entry) {
  if (entry.remoteForceRelay || entry.p2pSlowFallback) {
    return 'relay';
  }
  return entry.transport;
}

function waitForPeerPq(entry) {
  return entry && entry.pqReadyPromise ? entry.pqReadyPromise : Promise.resolve();
}

function enqueuePeerRx(fromId, fn) {
  const peer = state.peers.get(fromId);
  if (!peer) return;
  peer.rxChain = peer.rxChain.then(() => state.peers.get(fromId) === peer && fn()).catch(error => {
    console.error('Transfer processing failed', error);
    showToast('Could not process incoming data. Please retry.');
  });
}

function sendRawControl(entry, msg, options = {}) {
  if (options.route) checkRoute(options.route);
  else if (state.peers.get(entry.id) !== entry) return;
  if (options.route ? options.route.useP2p : !options.forceWs && canUseP2P(entry)) {
    entry.dc.send(JSON.stringify(msg));
  } else {
    sendWs({ type: 'relay-msg', target: entry.id, data: msg });
  }
}

async function sendControl(entry, msg, options = {}) {
  if (entry.pqSession) {
    try {
      const plaintext = new TextEncoder().encode(JSON.stringify(msg));
      const ivAndCt = await entry.pqSession.encryptBytes(plaintext, 'WarpDrop-Ctrl-v1');
      sendRawControl(entry, { type: 'pq-enc', payload: bytesToB64(ivAndCt) }, options);
      return;
    } catch (error) {
      if (options.route) throw error;
      // session destroyed or unavailable
      return;
    }
  }
  sendRawControl(entry, msg, options);
}

function encodeBinaryPacket(transferId, chunkBuffer) {
  const idBytes = new TextEncoder().encode(transferId);
  const out = new Uint8Array(1 + idBytes.length + chunkBuffer.byteLength);
  out[0] = idBytes.length;
  out.set(idBytes, 1);
  out.set(new Uint8Array(chunkBuffer), 1 + idBytes.length);
  return out.buffer;
}

function decodeBinaryPacket(arrayBuffer) {
  const view = new Uint8Array(arrayBuffer);
  if (view.length < 1) return null;
  const idLen = view[0];
  if (view.length < 1 + idLen) return null;
  const id = new TextDecoder().decode(view.subarray(1, 1 + idLen));
  return { id, chunk: view.subarray(1 + idLen) };
}

function sendRelayBinary(targetPeerId, transferId, chunkBuffer) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) throw new Error('Relay disconnected');
  const header = new TextEncoder().encode(JSON.stringify({ to: targetPeerId, id: transferId }));
  const out = new Uint8Array(2 + header.length + chunkBuffer.byteLength);
  out[0] = (header.length >> 8) & 0xff;
  out[1] = header.length & 0xff;
  out.set(header, 2);
  out.set(new Uint8Array(chunkBuffer), 2 + header.length);
  state.ws.send(out.buffer);
}

function handleRelayBinary(arrayBuffer) {
  const view = new Uint8Array(arrayBuffer);
  if (view.length < 2) return;
  const headerLen = (view[0] << 8) | view[1];
  if (view.length < 2 + headerLen) return;
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(view.subarray(2, 2 + headerLen)));
  } catch {
    return;
  }
  // Copy bytes synchronously before queuing so underlying buffer stays valid
  const chunkCopy = new Uint8Array(view.subarray(2 + headerLen));
  enqueuePeerRx(header.from, () => receiveFileChunk(header.from, header.id, chunkCopy));
}

function handlePeerBinaryChunk(fromId, arrayBuffer) {
  const decoded = decodeBinaryPacket(arrayBuffer);
  if (!decoded) return;
  const chunkCopy = new Uint8Array(decoded.chunk);
  enqueuePeerRx(fromId, () => receiveFileChunk(fromId, decoded.id, chunkCopy));
}

// ---------------------------------------------------------------------------
// File & Text Transfer
// ---------------------------------------------------------------------------
function enqueueFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  if (state.peers.size === 0) {
    showToast('No other devices connected in this room');
    return;
  }
  const peers = Array.from(state.peers.values());
  for (const file of files) state.sendQueue.push({ file, peers, id: generateRoomCode(24) });
  processSendQueue();
}

const pendingReceipts = new Map();

function finishReceipt(id, errorMsg) {
  const pending = pendingReceipts.get(id);
  if (pending) clearTimeout(pending.timer);
  pendingReceipts.delete(id);
  const item = state.transfers.get(id);
  if (!item) return;
  item.status = errorMsg ? 'error' : 'done';
  item.errorMsg = errorMsg;
  if (!errorMsg) item.progress = 100;
  updateFeedItem(item);
}

function checkRoute(route) {
  const { peer, dc, ws, session } = route;
  if (state.peers.get(peer.id) !== peer || peer.pqSession !== session ||
      (route.useP2p ? peer.dc !== dc || !isP2POpen(peer)
                    : !ws || state.ws !== ws || ws.readyState !== WebSocket.OPEN)) {
    throw new Error('Connection changed during transfer');
  }
}

async function processSendQueue() {
  if (state.sending) return;
  state.sending = true;
  try {
    while (state.sendQueue.length) {
      const job = state.sendQueue.shift();
      try {
        await sendFileToAllPeers(job);
      } catch (error) {
        console.error('File transfer failed', error);
        if (!state.transfers.has(job.id)) {
          showToast(error.message || 'Could not start transfer');
          continue;
        }
        finishReceipt(job.id, 'Transfer interrupted');
        for (const peer of job.peers) {
          if (state.peers.get(peer.id) === peer && peer.pqSession) {
            sendControl(peer, { type: 'file-cancel', id: job.id })
              .catch(error => console.warn('Could not cancel transfer', error));
          }
        }
        showToast('File transfer interrupted');
      }
    }
  } finally {
    state.sending = false;
  }
}

function waitForDcDrain(dc) {
  return new Promise((resolve) => {
    if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= DC_HIGH_WATER) {
      resolve();
      return;
    }
    const onLow = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      resolve();
    };
    dc.addEventListener('bufferedamountlow', onLow);
    setTimeout(() => {
      dc.removeEventListener('bufferedamountlow', onLow);
      resolve();
    }, 150);
  });
}

function waitForWsDrain(maxWaitMs = 2000) {
  return new Promise((resolve) => {
    const start = performance.now();
    const check = () => {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN || state.ws.bufferedAmount <= WS_HIGH_WATER) {
        resolve();
        return;
      }
      if (performance.now() - start >= maxWaitMs) {
        resolve();
        return;
      }
      setTimeout(check, 15);
    };
    check();
  });
}

async function sendFileToAllPeers({ file, peers, id: transferId }) {
  await Promise.all(
    peers.map((p) => Promise.all([waitForPeerPq(p), p.probePromise || Promise.resolve()]))
  );

  if (peers.some(peer => !peer.pqSession)) {
    throw new Error('Encrypted connection unavailable. Rejoin the room and retry.');
  }

  // Lock transport per peer for the whole file so chunks never mix UDP/TCP order
  const peerRoutes = peers.map((p) => ({ peer: p, useP2p: canUseP2P(p), dc: p.dc, ws: state.ws, session: p.pqSession }));
  const usesAnyP2p = peerRoutes.some((r) => r.useP2p);
  const chunkSize = usesAnyP2p ? P2P_CHUNK_SIZE : RELAY_CHUNK_SIZE;

  const isImage = file.type.startsWith('image/');
  const startTime = performance.now();
  const baseTransport = peerRoutes.every((r) => r.useP2p) ? 'P2P' : 'Relay';
  const allPq = peers.every((p) => Boolean(p.pqSession));

  const item = {
    id: transferId,
    direction: 'sent',
    kind: 'file',
    name: file.name,
    size: file.size,
    mime: file.type || 'application/octet-stream',
    progress: 0,
    speedBps: 0,
    status: 'sending',
    url: isImage ? URL.createObjectURL(file) : null,
    peerName: peers.map((p) => p.name).join(', '),
    transport: allPq ? `PQ • ${baseTransport}` : baseTransport
  };
  addFeedItem(item);

  for (const r of peerRoutes) {
    await sendControl(
      r.peer,
      {
        type: 'file-start',
        id: transferId,
        name: file.name,
        size: file.size,
        mime: item.mime,
        pq: Boolean(r.peer.pqSession)
      },
      { route: r }
    );
  }

  let offset = 0;
  let chunkSeq = 0;
  let lastUiUpdate = 0;

  while (offset < file.size) {
    const batchSlice = file.slice(offset, Math.min(file.size, offset + DISK_READ_BATCH));
    const batchBuf = await batchSlice.arrayBuffer();
    if (!batchBuf.byteLength) throw new Error('Unexpected end of file');
    const batchBytes = new Uint8Array(batchBuf);

    for (let subOff = 0; subOff < batchBytes.byteLength; subOff += chunkSize) {
      const subEnd = Math.min(batchBytes.byteLength, subOff + chunkSize);
      const plainBytes = batchBytes.subarray(subOff, subEnd);
      const aad = `${transferId}:${chunkSeq}`;

      for (const r of peerRoutes) {
        checkRoute(r);
        const p = r.peer;
        let outBuf;
        if (p.pqSession) {
          const encrypted = await p.pqSession.encryptBytes(plainBytes, aad);
          outBuf = encrypted.buffer.slice(encrypted.byteOffset, encrypted.byteOffset + encrypted.byteLength);
        } else {
          outBuf = batchBuf.slice(subOff, subEnd);
        }
        if (r.useP2p) {
          await waitForDcDrain(r.dc);
          checkRoute(r);
          p.dc.send(encodeBinaryPacket(transferId, outBuf));
        } else {
          await waitForWsDrain();
          checkRoute(r);
          sendRelayBinary(p.id, transferId, outBuf);
        }
      }

      offset += plainBytes.byteLength;
      chunkSeq += 1;
      const now = performance.now();
      if (now - lastUiUpdate > 60 || offset >= file.size) {
        const elapsedSec = Math.max(0.001, (now - startTime) / 1000);
        item.progress = file.size > 0 ? Math.min(99, (offset / file.size) * 100) : 100;
        item.speedBps = offset / elapsedSec;
        updateFeedItem(item);
        lastUiUpdate = now;
      }
    }
  }

  const pending = { remaining: new Set(peers), timer: null };
  pendingReceipts.set(transferId, pending);
  for (const r of peerRoutes) {
    if (!r.useP2p) {
      await waitForWsDrain();
    }
    await sendControl(
      r.peer,
      {
        type: 'file-end',
        id: transferId,
        pq: Boolean(r.peer.pqSession),
        totalChunks: chunkSeq,
        totalBytes: file.size
      },
      { route: r }
    );
  }

  const totalSec = Math.max(0.001, (performance.now() - startTime) / 1000);
  const avgSpeedBps = file.size / totalSec;
  if (pendingReceipts.has(transferId)) {
    item.status = 'confirming';
    pending.timer = setTimeout(() => finishReceipt(transferId, 'Delivery unconfirmed'), 60000);
  }
  item.speedBps = avgSpeedBps;
  updateFeedItem(item);

  // Auto-fallback watchdog: if VPN throttles WebRTC UDP (< 90 KB/s), switch future files to fast TCP Relay
  if (
    file.size >= 256 * 1024 &&
    avgSpeedBps < SLOW_P2P_BPS &&
    state.ws &&
    state.ws.readyState === WebSocket.OPEN &&
    peerRoutes.some((r) => r.useP2p && !r.peer.p2pSlowFallback)
  ) {
    for (const r of peerRoutes) {
      if (r.useP2p) {
        r.peer.p2pSlowFallback = true;
        sendControl(r.peer, { type: 'transport-pref', forceRelay: true }, { forceWs: true });
      }
    }
    renderPeers();
    updateConnectionBadge();
    showToast('Switched to fast encrypted TCP Relay automatically', 3500);
  }
}

async function sendText(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const peers = Array.from(state.peers.values());
  if (!peers.length) {
    showToast('No other devices connected in this room');
    return;
  }
  await Promise.all(
    peers.map((p) => Promise.all([waitForPeerPq(p), p.probePromise || Promise.resolve()]))
  );
  const id = `txt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const baseTransport = peers.every(isP2POpen) ? 'P2P' : 'Relay';
  const allPq = peers.every((p) => Boolean(p.pqSession));
  for (const p of peers) {
    await sendControl(p, { type: 'text', id, text: clean, sender: state.deviceName });
  }
  addFeedItem({
    id,
    direction: 'sent',
    kind: 'text',
    text: clean,
    peerName: peers.map((p) => p.name).join(', '),
    status: 'done',
    transport: allPq ? `PQ • ${baseTransport}` : baseTransport
  });
}

// ---------------------------------------------------------------------------
// Low-RAM OPFS Disk-Streaming Receiver (avoids holding large files in RAM)
// ---------------------------------------------------------------------------
const OPFS_THRESHOLD_BYTES = 16 * 1024 * 1024; // stream files >= 16 MB directly to disk

async function getOpfsTempDir() {
  if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
    return null;
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('warpdrop-tmp', { create: true });
}

async function initOpfsWriter(transferId) {
  try {
    const dir = await getOpfsTempDir();
    if (!dir) return null;
    const safeName = String(transferId || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_');
    const handle = await dir.getFileHandle(safeName, { create: true });
    if (typeof handle.createWritable !== 'function') return null;
    const writable = await handle.createWritable();
    return { dir, name: safeName, handle, writable };
  } catch {
    return null;
  }
}

async function removeOpfsEntry(name) {
  if (!name) return;
  try {
    const dir = await getOpfsTempDir();
    if (dir) await dir.removeEntry(name);
  } catch {
    // already removed or unavailable
  }
}

async function cleanupOpfsTemp() {
  try {
    const dir = await getOpfsTempDir();
    if (!dir || typeof dir.entries !== 'function') return;
    const names = [];
    for await (const [name] of dir.entries()) {
      names.push(name);
    }
    for (const name of names) {
      await dir.removeEntry(name).catch(() => {});
    }
  } catch {
    // OPFS unavailable
  }
}

async function handleControlMessage(fromId, msg, verified = false) {
  const peer = state.peers.get(fromId);
  if (!msg || !msg.type) return;

  if (msg.type === 'pq-enc') {
    if (!peer || typeof msg.payload !== 'string') return;
    // WebRTC may deliver the first packet before the WebSocket handshake completes.
    if (!peer.pqSession) await waitForPeerPq(peer);
    if (state.peers.get(fromId) !== peer) return;
    const session = peer.pqSession;
    if (!session) {
      showToast('Encrypted connection unavailable. Rejoin the room and retry.');
      return;
    }
    let inner;
    try {
      const plainBytes = await session.decryptBytes(b64ToBytes(msg.payload), 'WarpDrop-Ctrl-v1');
      inner = JSON.parse(new TextDecoder().decode(plainBytes));
    } catch (error) {
      if (state.peers.get(fromId) === peer && peer.pqSession === session) {
        console.warn('Encrypted control verification failed', error.name);
        showToast('Could not verify encrypted message. Reconnect and retry.');
      }
      return;
    }
    if (state.peers.get(fromId) !== peer || peer.pqSession !== session) return;
    if (inner?.type && inner.type !== 'pq-enc') {
      await handleControlMessage(fromId, inner, true);
    }
    return;
  }

  if (msg.type === 'p2p-probe' && peer) {
    if (msg.last && isP2POpen(peer)) {
      try {
        peer.dc.send(JSON.stringify({ type: 'p2p-probe-ack', id: msg.id }));
      } catch {}
    }
    return;
  }

  if (msg.type === 'p2p-probe-ack' && peer) {
    if (peer.probeId && peer.probeId === msg.id && peer.resolveProbe) {
      peer.resolveProbe();
    }
    return;
  }

  if (msg.type === 'transport-pref' && peer) {
    peer.remoteForceRelay = Boolean(msg.forceRelay);
    renderPeers();
    updateConnectionBadge();
    return;
  }

  if (msg.type === 'text') {
    const baseTransport = peer && isP2POpen(peer) ? 'P2P' : 'Relay';
    addFeedItem({
      id: msg.id || `txt-${Date.now()}`,
      direction: 'received',
      kind: 'text',
      text: msg.text || '',
      peerName: (peer && peer.name) || msg.sender || 'Peer',
      status: 'done',
      transport: verified ? `PQ • ${baseTransport}` : baseTransport
    });
    showToast(`Message from ${(peer && peer.name) || 'peer'}`);
    return;
  }

  if (msg.type === 'file-cancel' && peer) {
    const incoming = peer.incomingChunks.get(msg.id);
    if (incoming && (!incoming.meta.pq || verified)) {
      await discardIncoming(peer, msg.id, incoming, 'Sender cancelled transfer', false);
    }
    return;
  }

  if (msg.type === 'file-receipt' && peer) {
    const pending = pendingReceipts.get(msg.id);
    if (!pending?.remaining.has(peer) || (peer.pqSession && !verified)) return;
    pending.remaining.delete(peer);
    if (msg.ok !== true) finishReceipt(msg.id, 'Receiver rejected file');
    else if (!pending.remaining.size) finishReceipt(msg.id);
    return;
  }

  if (msg.type === 'file-start' && peer) {
    if (Boolean(msg.pq) !== verified || (peer.pqSession && !verified)) return;
    if (!Number.isSafeInteger(msg.size) || msg.size < 0) return;
    const useOpfs = (msg.size || 0) >= OPFS_THRESHOLD_BYTES &&
      Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function');
    const incoming = {
      meta: msg,
      parts: [],
      received: 0,
      chunkSeq: 0,
      integrityFailed: false,
      startTime: performance.now(),
      lastChunkTime: performance.now(),
      lastUiUpdate: 0,
      waiters: [],
      useOpfs,
      opfs: null,
      opfsReady: null,
      processChain: Promise.resolve(),
      opfsFailed: false
    };
    if (useOpfs) {
      incoming.opfsReady = initOpfsWriter(msg.id).then((writer) => {
        if (!writer) {
          incoming.useOpfs = false;
          incoming.opfsFailed = true;
          return null;
        }
        incoming.opfs = writer;
        return writer;
      });
    }
    peer.incomingChunks.set(msg.id, incoming);
    const baseTransport = isP2POpen(peer) && !peer.remoteForceRelay && !peer.p2pSlowFallback ? 'P2P' : 'Relay';
    addFeedItem({
      id: msg.id,
      direction: 'received',
      kind: 'file',
      name: msg.name || 'file',
      size: msg.size || 0,
      mime: msg.mime || 'application/octet-stream',
      progress: 0,
      speedBps: 0,
      status: 'receiving',
      url: null,
      opfsName: null,
      peerName: peer.name,
      transport: msg.pq || verified ? `PQ • ${baseTransport}` : baseTransport
    });
    // Replay any cross-transport chunks that arrived before file-start finished decrypting
    const early = peer.earlyChunks && peer.earlyChunks.get(msg.id);
    if (early) {
      clearTimeout(early.timer);
      peer.earlyChunks.delete(msg.id);
      for (const bufferedChunk of early.chunks) {
        receiveFileChunk(peer.id, msg.id, bufferedChunk);
      }
    }
    return;
  }

  if (msg.type === 'file-end' && peer) {
    if (peer.incomingChunks.get(msg.id)?.meta.pq && !verified) return;
    // Do NOT await inside peer.rxChain so any late cross-transport chunks can drain without deadlock
    finalizeIncomingFile(peer, msg.id, msg);
  }
}

function notifyIncomingWaiters(incoming) {
  if (!incoming || !incoming.waiters || !incoming.waiters.length) return;
  const list = incoming.waiters.splice(0, incoming.waiters.length);
  for (const fn of list) fn();
}

function waitForIncomingProgress(incoming, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    incoming.waiters.push(done);
  });
}

function receiveFileChunk(fromId, transferId, chunkUint8) {
  const peer = state.peers.get(fromId);
  if (!peer) return;
  const rawCopy = chunkUint8 instanceof Uint8Array ? chunkUint8 : new Uint8Array(chunkUint8);
  const incoming = peer.incomingChunks.get(transferId);
  if (!incoming) {
    // Buffer early cross-transport chunks (e.g. from older clients) until file-start finishes
    if (!peer.earlyChunks) peer.earlyChunks = new Map();
    let bucket = peer.earlyChunks.get(transferId);
    if (!bucket) {
      const timer = setTimeout(() => {
        if (peer.earlyChunks) peer.earlyChunks.delete(transferId);
      }, 10000);
      bucket = { chunks: [], timer };
      peer.earlyChunks.set(transferId, bucket);
    }
    if (bucket.chunks.length < 128) {
      bucket.chunks.push(new Uint8Array(rawCopy));
    }
    return;
  }
  if (incoming.integrityFailed || incoming.finalizing) return;

  const seq = incoming.chunkSeq++;
  incoming.lastChunkTime = performance.now();
  const isPq = Boolean(incoming.meta && incoming.meta.pq);

  incoming.processChain = incoming.processChain.then(async () => {
    if (incoming.integrityFailed) return;
    let plainChunk = rawCopy;
    if (isPq) {
      if (!peer.pqSession) {
        incoming.integrityFailed = true;
        return;
      }
      try {
        plainChunk = await peer.pqSession.decryptBytes(rawCopy, `${transferId}:${seq}`);
      } catch (error) {
        if (incoming.discarded) return;
        console.warn('Encrypted chunk verification failed', error.name);
        incoming.verificationFailed = true;
        incoming.integrityFailed = true;
        return;
      }
    }

    if (incoming.received + plainChunk.byteLength > incoming.meta.size) {
      incoming.integrityFailed = true;
      return;
    }
    if (incoming.useOpfs) await incoming.opfsReady;
    if (incoming.useOpfs) {
      try {
        await incoming.opfs.writable.write(plainChunk);
      } catch (error) {
        console.error('Temporary file write failed', error);
        incoming.opfsFailed = true;
        incoming.integrityFailed = true;
        return;
      }
    } else {
      incoming.parts.push(plainChunk);
    }

    incoming.received += plainChunk.byteLength;
    const item = state.transfers.get(transferId);
    const now = performance.now();
    if (item && (now - incoming.lastUiUpdate > 60 || incoming.received >= incoming.meta.size)) {
      const elapsedSec = Math.max(0.001, (now - incoming.startTime) / 1000);
      item.progress = incoming.meta.size > 0
        ? Math.min(100, (incoming.received / incoming.meta.size) * 100)
        : 100;
      item.speedBps = incoming.received / elapsedSec;
      updateFeedItem(item);
      incoming.lastUiUpdate = now;
    }
  });
  notifyIncomingWaiters(incoming);
}

async function discardIncoming(peer, id, incoming, reason, notify = true) {
  if (incoming.discarded) return;
  incoming.discarded = true;
  incoming.integrityFailed = true;
  peer.incomingChunks.delete(id);
  incoming.parts = [];
  const item = state.transfers.get(id);
  if (item) {
    item.status = 'error';
    item.errorMsg = reason;
    updateFeedItem(item);
  }
  if (notify && state.peers.get(peer.id) === peer) {
    sendControl(peer, { type: 'file-receipt', id, ok: false })
      .catch(error => console.warn('Could not report transfer failure', error));
  }
  await incoming.opfsReady;
  if (incoming.opfs) {
    try { await incoming.opfs.writable.abort(); }
    catch (error) { console.warn('Temporary writer already closed', error); }
    await removeOpfsEntry(incoming.opfs.name);
  }
}

async function finalizeIncomingFile(peer, transferId, endMeta = {}) {
  const incoming = peer.incomingChunks.get(transferId);
  if (!incoming) return;

  const expectedChunks = typeof endMeta.totalChunks === 'number' ? endMeta.totalChunks : null;
  const expectedBytes = typeof endMeta.totalBytes === 'number' ? endMeta.totalBytes : null;

  // If file-end arrived across another channel ahead of remaining binary chunks,
  // wait as long as chunks keep arriving (idle timeout 3.5s) before finalizing.
  while (
    expectedChunks !== null &&
    incoming.chunkSeq < expectedChunks &&
    !incoming.integrityFailed &&
    state.peers.has(peer.id)
  ) {
    const idleMs = performance.now() - incoming.lastChunkTime;
    const remainingMs = 3500 - idleMs;
    if (remainingMs <= 0) break;
    await waitForIncomingProgress(incoming, Math.min(500, remainingMs));
  }

  if (peer.incomingChunks.get(transferId) !== incoming) return;
  if (incoming.finalizing) return;
  incoming.finalizing = true;

  if (incoming.opfsReady) {
    await incoming.opfsReady;
  }
  await incoming.processChain;
  if (incoming.discarded) return;

  const isPq = Boolean(incoming.meta && incoming.meta.pq);
  const truncated = incoming.received !== incoming.meta.size || (
    (expectedChunks !== null && incoming.chunkSeq !== expectedChunks) ||
    (expectedBytes !== null && incoming.received !== expectedBytes)
  );

  if (incoming.integrityFailed || truncated) {
    return discardIncoming(peer, transferId, incoming,
      incoming.verificationFailed ? 'Could not verify file. Reconnect and retry.'
        : incoming.opfsFailed ? 'Storage write failed' : 'Incomplete or invalid file');
  }

  let blob;
  let opfsName = null;
  try {
    if (incoming.opfs) {
      await incoming.opfs.writable.close();
      blob = await incoming.opfs.handle.getFile();
      opfsName = incoming.opfs.name;
    } else {
      blob = new Blob(incoming.parts, { type: incoming.meta.mime || 'application/octet-stream' });
    }
    incoming.parts = [];
    if (blob.size !== incoming.meta.size) throw new Error('Stored file size mismatch');
  } catch (error) {
    console.error('File finalization failed', error);
    return discardIncoming(peer, transferId, incoming, 'Storage error');
  }
  if (incoming.discarded) return;
  peer.incomingChunks.delete(transferId);
  sendControl(peer, { type: 'file-receipt', id: transferId, ok: true })
    .catch(error => console.warn('Could not confirm transfer', error));
  const url = URL.createObjectURL(blob);
  const item = state.transfers.get(transferId);
  if (!item) {
    URL.revokeObjectURL(url);
    if (opfsName) removeOpfsEntry(opfsName);
    return;
  }

  const elapsedSec = Math.max(0.001, (performance.now() - incoming.startTime) / 1000);
  item.url = url;
  item.blob = blob;
  item.opfsName = opfsName;
  item.progress = 100;
  item.speedBps = incoming.received / elapsedSec;
  item.status = 'done';
  updateFeedItem(item);
  showToast(isPq ? `Received ${item.name} (PQ-E2EE)` : `Received ${item.name}`);

  if (state.autoDownload) {
    saveTransferFile({ url, name: item.name, mime: item.mime, blob });
  }
}

function triggerAnchorDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function streamBlobToDesktopHandle(srcBlob, saveId, desktop) {
  const SLICE = 512 * 1024;
  for (let offset = 0; offset < srcBlob.size; offset += SLICE) {
    const slice = srcBlob.slice(offset, offset + SLICE);
    const buf = await slice.arrayBuffer();
    await desktop.writeSaveChunk(saveId, bytesToB64(new Uint8Array(buf)));
  }
  await desktop.finishSaveFile(saveId, false);
}

async function saveTransferFile({ url, name, mime, blob }, options = {}) {
  const chooseLocation = Boolean(options && options.chooseLocation);
  const filename = name || 'download';
  const fileMime = mime || (blob && blob.type) || 'application/octet-stream';

  if (isNativeApp()) {
    let srcBlob = blob || null;
    if (!srcBlob && url) {
      try {
        srcBlob = await (await fetch(url)).blob();
      } catch {
        srcBlob = null;
      }
    }

    const cap = window.Capacitor;
    const fileSaver = cap && cap.Plugins && cap.Plugins.FileSaver;
    if (srcBlob && fileSaver && typeof fileSaver.saveBegin === 'function') {
      let saveId = null;
      try {
        showToast(`Saving ${filename}...`, 2000);
        const begin = await fileSaver.saveBegin({});
        if (!begin || !begin.ok || !begin.saveId) {
          throw new Error((begin && begin.error) || 'saveBegin failed');
        }
        saveId = begin.saveId;

        const SLICE = 256 * 1024;
        for (let offset = 0; offset < srcBlob.size; offset += SLICE) {
          const slice = srcBlob.slice(offset, offset + SLICE);
          const buf = await slice.arrayBuffer();
          const chunkRes = await fileSaver.saveChunk({
            saveId,
            chunk: bytesToB64(new Uint8Array(buf))
          });
          if (!chunkRes || !chunkRes.ok) {
            throw new Error((chunkRes && chunkRes.error) || 'saveChunk failed');
          }
        }

        const fin = await fileSaver.saveFinish({
          saveId,
          name: filename,
          mime: fileMime
        });
        saveId = null;
        if (!fin || !fin.ok) {
          throw new Error((fin && fin.error) || 'saveFinish failed');
        }
        showToast(`Saved to ${fin.location || 'Downloads'}: ${filename}`, 3500);
        return true;
      } catch (err) {
        if (saveId && typeof fileSaver.saveCancel === 'function') {
          try { await fileSaver.saveCancel({ saveId }); } catch {}
        }
        showToast(`Save failed: ${(err && err.message) || err}`, 4000);
      }
    }

    // Fallback for iOS or older APKs without native FileSaver plugin: Web Share API
    if (srcBlob && typeof navigator.share === 'function' && typeof File === 'function') {
      try {
        const fileObj = new File([srcBlob], filename, { type: fileMime });
        if (!navigator.canShare || navigator.canShare({ files: [fileObj] })) {
          await navigator.share({ files: [fileObj], title: filename });
          return true;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return false;
      }
    }
  } else if (chooseLocation) {
    let srcBlob = blob || null;
    if (!srcBlob && url) {
      try {
        srcBlob = await (await fetch(url)).blob();
      } catch {
        srcBlob = null;
      }
    }

    const desktop = window.warpdropDesktop;
    if (srcBlob && desktop && typeof desktop.pickSavePath === 'function') {
      let saveId = null;
      try {
        const pick = await desktop.pickSavePath(filename);
        if (!pick || pick.canceled || !pick.saveId) {
          return false;
        }
        saveId = pick.saveId;
        await streamBlobToDesktopHandle(srcBlob, saveId, desktop);
        saveId = null;
        showToast(`Saved to ${pick.path}`, 3500);
        return true;
      } catch (err) {
        if (saveId) {
          try { await desktop.finishSaveFile(saveId, true); } catch {}
        }
        showToast(`Save failed: ${(err && err.message) || err}`, 4000);
        return false;
      }
    }

    if (srcBlob && typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: filename });
        const writable = await handle.createWritable();
        await srcBlob.stream().pipeTo(writable);
        showToast(`Saved ${handle.name || filename}`, 3000);
        return true;
      } catch (err) {
        if (err && err.name === 'AbortError') return false;
      }
    }
  }

  if (url) {
    triggerAnchorDownload(url, filename);
    return true;
  }
  showToast('File unavailable to save');
  return false;
}

function triggerDownload(url, filename, mime, blob) {
  return saveTransferFile({ url, name: filename, mime, blob });
}

// ---------------------------------------------------------------------------
// UI Rendering
// ---------------------------------------------------------------------------
function kickPeer(peerId) {
  if (!peerId) return;
  sendWs({ type: 'kick', target: peerId });
}

function renderPeers() {
  const peers = Array.from(state.peers.values());
  el.peerCount.textContent = peers.length;
  if (!peers.length) {
    el.peersList.innerHTML = '<div class="empty-inline">No other devices in this room</div>';
    return;
  }

  const isHost = Boolean(state.hostId && state.peerId === state.hostId);
  el.peersList.innerHTML = '';
  for (const p of peers) {
    const row = document.createElement('div');
    row.className = 'peer-item';

    const left = document.createElement('div');
    left.className = 'peer-left';
    left.innerHTML = `${p.deviceType === 'mobile' ? SVG_MOBILE : SVG_DESKTOP}<span class="peer-name"></span>`;
    left.querySelector('.peer-name').textContent = p.name;

    const actions = document.createElement('div');
    actions.className = 'peer-actions';

    if (p.pqSession) {
      const pqBadge = document.createElement('span');
      pqBadge.className = 'badge badge-pq';
      pqBadge.textContent = 'PQ';
      pqBadge.title = `Post-Quantum E2EE (ML-KEM-768 + X25519 + AES-256-GCM • ID ${p.pqSession.fingerprint})`;
      actions.appendChild(pqBadge);
    }

    const effTransport = getEffectiveTransport(p);
    const badge = document.createElement('span');
    badge.className = `badge badge-${effTransport}`;
    badge.textContent = effTransport === 'p2p' ? 'P2P' : effTransport === 'relay' ? 'Relay' : '...';
    actions.appendChild(badge);

    if (isHost) {
      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'peer-kick-btn';
      kickBtn.title = 'Remove from room';
      kickBtn.textContent = 'Kick';
      kickBtn.addEventListener('click', () => kickPeer(p.id));
      actions.appendChild(kickBtn);
    }

    row.append(left, actions);
    el.peersList.appendChild(row);
  }
}

function addFeedItem(item) {
  state.transfers.set(item.id, item);
  state.feedOrder.unshift(item.id);
  const empty = el.feedList.querySelector('.empty-inline');
  if (empty) empty.remove();
  el.feedList.prepend(buildFeedNode(item));
  updateFeedControls();
}

function updateFeedItem(item) {
  const existing = document.getElementById(`feed-${item.id}`);
  if (!existing) return;
  existing.replaceWith(buildFeedNode(item));
  updateFeedControls();
}

function removeFeedItem(itemId) {
  const item = state.transfers.get(itemId);
  if (item) {
    if (item.url) {
      if (el.lightboxImg && el.lightboxImg.src === item.url) {
        closeLightbox();
      }
      URL.revokeObjectURL(item.url);
    }
    if (item.opfsName) {
      removeOpfsEntry(item.opfsName);
    }
    item.blob = null;
  }
  state.transfers.delete(itemId);
  state.feedOrder = state.feedOrder.filter((id) => id !== itemId);
  const node = document.getElementById(`feed-${itemId}`);
  if (node) node.remove();
  if (state.feedOrder.length === 0) {
    el.feedList.innerHTML = '<div class="empty-inline empty-tall">No transfers yet</div>';
  }
  updateFeedControls();
}

function updateFeedControls() {
  el.feedCount.textContent = state.feedOrder.length;
  const hasAny = state.feedOrder.length > 0;
  const hasReceivedFiles = Array.from(state.transfers.values()).some(
    (t) => t.kind === 'file' && t.direction === 'received' && t.status === 'done' && t.url
  );
  el.clearFeedBtn.classList.toggle('hidden', !hasAny);
  el.saveAllBtn.classList.toggle('hidden', !hasReceivedFiles);
}

function buildFeedNode(item) {
  const card = document.createElement('div');
  card.id = `feed-${item.id}`;
  card.className = `feed-item ${item.direction}`;

  if (item.kind === 'text') {
    const top = document.createElement('div');
    top.className = 'feed-top';

    const info = document.createElement('div');
    info.className = 'feed-info';
    info.innerHTML = `<div class="feed-name">${item.direction === 'received' ? 'Received text' : 'Sent text'}</div><div class="feed-sub">${escapeHtml(item.peerName)} • ${item.transport}</div>`;

    const btns = document.createElement('div');
    btns.className = 'feed-btns';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-outline btn-sm';
    copyBtn.textContent = 'Copy';
    copyBtn.onclick = () => copyText(item.text, 'Copied to clipboard');
    btns.appendChild(copyBtn);
    const delTextBtn = document.createElement('button');
    delTextBtn.type = 'button';
    delTextBtn.className = 'btn btn-outline btn-sm feed-del-btn';
    delTextBtn.textContent = '×';
    delTextBtn.title = 'Delete';
    delTextBtn.setAttribute('aria-label', 'Delete');
    delTextBtn.onclick = () => removeFeedItem(item.id);
    btns.appendChild(delTextBtn);
    top.append(info, btns);

    const body = document.createElement('div');
    body.className = 'feed-text';
    if (/^https?:\/\/\S+$/i.test(item.text.trim())) {
      const a = document.createElement('a');
      a.href = item.text.trim();
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = item.text.trim();
      body.appendChild(a);
    } else {
      body.textContent = item.text;
    }

    card.append(top, body);
    return card;
  }

  const top = document.createElement('div');
  top.className = 'feed-top';
  const isImage = item.mime && item.mime.startsWith('image/');

  if (isImage && item.url) {
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.name;
    img.className = 'feed-thumb';
    img.onclick = () => openLightbox(item.url, item.name, item.mime, item.blob);
    top.appendChild(img);
  } else {
    const ext = document.createElement('div');
    ext.className = 'feed-ext';
    ext.textContent = fileExtBadge(item.name, item.mime);
    top.appendChild(ext);
  }

  const info = document.createElement('div');
  info.className = 'feed-info';
  const name = document.createElement('div');
  name.className = 'feed-name';
  name.textContent = item.name;

  const sub = document.createElement('div');
  sub.className = 'feed-sub';
  const speedText = item.speedBps ? ` • ${formatSpeed(item.speedBps)}` : '';
  const statusText = item.status === 'done'
    ? (item.direction === 'received' ? 'Received' : 'Sent')
    : item.status === 'error'
      ? (item.errorMsg || 'Failed')
      : item.status === 'confirming' ? 'Awaiting confirmation' : `${Math.round(item.progress)}%`;
  sub.textContent = `${formatBytes(item.size)} • ${statusText}${speedText} • ${item.transport}`;
  info.append(name, sub);

  const btns = document.createElement('div');
  btns.className = 'feed-btns';
  if (item.status === 'done' && item.url) {
    if (isImage) {
      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'btn btn-outline btn-sm';
      viewBtn.textContent = 'View';
      viewBtn.onclick = () => openLightbox(item.url, item.name, item.mime, item.blob);
      btns.appendChild(viewBtn);
    }
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.className = 'btn btn-solid btn-sm';
    dl.textContent = 'Save';
    dl.title = 'Choose where to save';
    dl.onclick = () => saveTransferFile(item, { chooseLocation: true });
    btns.appendChild(dl);
  }
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-outline btn-sm feed-del-btn';
  delBtn.textContent = '×';
  delBtn.title = 'Delete';
  delBtn.setAttribute('aria-label', 'Delete');
  delBtn.onclick = () => removeFeedItem(item.id);
  btns.appendChild(delBtn);

  top.append(info, btns);
  card.appendChild(top);

  if (item.status !== 'done' && item.status !== 'error') {
    const bar = document.createElement('div');
    bar.className = 'progress';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.width = `${Math.max(2, Math.min(100, item.progress))}%`;
    bar.appendChild(fill);
    card.appendChild(bar);
  }

  return card;
}

function openLightbox(url, name, mime, blob) {
  state.lightboxItem = { url, name, mime, blob };
  el.lightboxImg.src = url;
  el.lightboxTitle.textContent = name;
  el.lightboxDownload.href = url;
  el.lightboxDownload.download = name;
  el.lightboxDownload.onclick = (e) => {
    e.preventDefault();
    if (state.lightboxItem) {
      saveTransferFile(state.lightboxItem, { chooseLocation: true });
    }
  };
  el.lightboxModal.classList.remove('hidden');
}

function closeLightbox() {
  el.lightboxModal.classList.add('hidden');
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg);
  }
}

function switchRoom(newRoom, pushUrl = true, newOrigin = '') {
  const clean = parseRoomFromInput(newRoom);
  if (!clean) {
    showToast('Room code must be 4–12 characters');
    return;
  }
  const desktop = isDesktopApp();
  const cleanOrigin = !desktop && newOrigin && /^https?:\/\//i.test(newOrigin)
    ? newOrigin.replace(/\/+$/, '')
    : '';
  const originChanged = Boolean(cleanOrigin && cleanOrigin !== state.serverOrigin);
  if (originChanged) {
    state.serverOrigin = cleanOrigin;
    try {
      if (isEphemeralTunnel(cleanOrigin)) {
        localStorage.removeItem('wd_server_origin');
      } else {
        localStorage.setItem('wd_server_origin', cleanOrigin);
      }
    } catch {}
  }

  if (desktop) {
    // In Desktop mode, never overwrite the Public HTTPS link with 127.0.0.1
    if (state.apiBaseUrl) {
      const fullLink = `${state.apiBaseUrl.replace(/\/+$/, '')}/join/${clean}`;
      el.lanLink.href = fullLink;
      el.lanLink.textContent = fullLink;
      el.networkNote.classList.remove('hidden');
    }
  } else {
    const displayOrigin = state.serverOrigin || location.origin;
    if (displayOrigin && !String(displayOrigin).startsWith('file:')) {
      const isCustom = Boolean(state.serverOrigin && state.serverOrigin !== PRODUCTION_ORIGIN);
      const fullLink = `${displayOrigin.replace(/\/+$/, '')}/join/${clean}`;
      el.networkLabel.innerHTML = isCustom
        ? `Connected Server • <button type="button" id="resetPublicBtn" class="link-btn">Use Public</button>`
        : `Connected Server`;
      el.lanLink.href = fullLink;
      el.lanLink.textContent = fullLink;
      el.networkNote.classList.remove('hidden');
      const resetBtn = document.getElementById('resetPublicBtn');
      if (resetBtn) {
        resetBtn.onclick = () => {
          try { localStorage.removeItem('wd_server_origin'); } catch {}
          switchRoom(state.room, false, PRODUCTION_ORIGIN);
          showToast('Switched to Public server');
        };
      }
    }
  }

  const changed = clean !== state.room || originChanged;
  if (changed) {
    state.sendQueue.length = 0;
    for (const peer of state.peers.values()) cleanupPeer(peer);
    state.peers.clear();
    state.hostId = null;
    state.wsConnected = false;
    renderPeers();
  }
  state.room = clean;
  sessionStorage.setItem('wd_room', clean);
  if (pushUrl && !isNativeApp()) {
    try { history.replaceState(null, '', `/join/${clean}`); } catch {}
  }
  renderCodeDisplay();
  loadServerInfo();

  if (changed || !state.wsConnected) {
    connectWS();
  } else {
    sendWs({
      type: 'join',
      room: state.room,
      deviceName: state.deviceName,
      deviceType: state.deviceType
    });
  }
}

function clearDesktopStatusPoll() {
  if (state.desktopStatusTimer) {
    clearTimeout(state.desktopStatusTimer);
    state.desktopStatusTimer = null;
  }
}

function scheduleDesktopStatusPoll() {
  clearDesktopStatusPoll();
  if (!isDesktopApp()) return;
  if (state.desktopStatusRetries >= 30) return;
  state.desktopStatusRetries += 1;
  state.desktopStatusTimer = setTimeout(async () => {
    state.desktopStatusTimer = null;
    installTauriDesktopShim();
    if (!window.warpdropDesktop || typeof window.warpdropDesktop.getPublicStatus !== 'function') {
      scheduleDesktopStatusPoll();
      return;
    }
    try {
      const next = await window.warpdropDesktop.getPublicStatus();
      if (next) {
        handleDesktopPublicStatus(next);
      } else {
        scheduleDesktopStatusPoll();
      }
    } catch {
      scheduleDesktopStatusPoll();
    }
  }, 1000);
}

async function loadDesktopLanFallback(status) {
  let lanUrl = '';
  try {
    const res = await fetch('/api/info');
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.localIps) && data.localIps.length > 0 && data.port) {
        const ip = data.localIps[0].address;
        state.apiBaseUrl = `http://${ip}:${data.port}`;
        lanUrl = getRoomUrl(state.room);
      }
    }
  } catch {
    // ignore
  }

  el.routeModeLabel.textContent = 'Personal LAN (Fallback)';
  const msg = escapeHtml((status && status.message) || 'Tunnel unavailable — LAN fallback active.');
  el.networkLabel.innerHTML = `LAN Fallback (Same Wi-Fi) • ${msg} • <button type="button" id="retryTunnelBtn" class="link-btn">Retry Public Link</button>`;
  if (lanUrl) {
    el.lanLink.href = lanUrl;
    el.lanLink.textContent = lanUrl;
  } else {
    el.lanLink.removeAttribute('href');
    el.lanLink.textContent = '';
  }
  el.networkNote.classList.remove('hidden');

  const retryBtn = document.getElementById('retryTunnelBtn');
  if (retryBtn && window.warpdropDesktop && window.warpdropDesktop.retryTunnel) {
    retryBtn.onclick = () => {
      retryBtn.disabled = true;
      retryBtn.textContent = 'Retrying...';
      state.desktopStatusRetries = 0;
      handleDesktopPublicStatus({
        state: 'starting',
        url: '',
        message: 'Starting Public HTTPS tunnel...'
      });
      window.warpdropDesktop.retryTunnel().catch(() => {
        scheduleDesktopStatusPoll();
      });
    };
  }
  if (el.copyLinkBtn) {
    el.copyLinkBtn.disabled = false;
    el.copyLinkBtn.classList.remove('hidden');
  }
  renderCodeDisplay();
}

function handleDesktopPublicStatus(status) {
  if (!status) return;
  const st = String(status.state || '').toLowerCase();

  if (st === 'ready' && status.url) {
    clearDesktopStatusPoll();
    state.desktopStatusRetries = 0;
    state.serverOrigin = '';
    const cleanBase = String(status.url).trim().replace(/\/+$/, '');
    const isNewUrl = cleanBase !== state.lastReadyPublicUrl;
    state.lastReadyPublicUrl = cleanBase;
    state.apiBaseUrl = cleanBase;

    const isPublicOrigin = cleanBase === PRODUCTION_ORIGIN;
    el.routeModeLabel.textContent = isPublicOrigin ? 'Cloudflare / WebRTC' : 'Public HTTPS / WebRTC';
    el.networkLabel.textContent = 'Public HTTPS (Internet)';
    const fullUrl = getRoomUrl(state.room);
    el.lanLink.href = fullUrl;
    el.lanLink.textContent = fullUrl;
    el.networkNote.classList.remove('hidden');
    if (el.copyLinkBtn) {
      el.copyLinkBtn.disabled = false;
      el.copyLinkBtn.classList.remove('hidden');
    }
    renderCodeDisplay();
    if (isNewUrl && !isPublicOrigin) {
      showToast('Public HTTPS link ready — scan QR to connect');
    }
    return;
  }

  if (st === 'error' || st === 'unavailable') {
    clearDesktopStatusPoll();
    state.desktopStatusRetries = 0;
    state.apiBaseUrl = '';
    state.lastReadyPublicUrl = '';
    loadDesktopLanFallback(status);
    return;
  }

  // Starting / downloading / connecting: hide QR, CircleCode, and Copy Link until verified ready
  state.apiBaseUrl = '';
  state.lastReadyPublicUrl = '';
  el.routeModeLabel.textContent = 'Starting Public HTTPS tunnel...';
  el.networkLabel.textContent = status.message || 'Starting Public HTTPS tunnel...';
  el.lanLink.removeAttribute('href');
  el.lanLink.textContent = '';
  el.networkNote.classList.remove('hidden');
  el.qrWrap.classList.add('hidden');
  el.circleWrap.classList.add('hidden');
  el.circleSubRow.classList.add('hidden');
  if (el.copyLinkBtn) {
    el.copyLinkBtn.disabled = true;
    el.copyLinkBtn.classList.add('hidden');
  }
  scheduleDesktopStatusPoll();
}

async function loadServerInfo() {
  installTauriDesktopShim();
  if (isDesktopApp()) {
    state.serverOrigin = '';
    const isPublicHost = location.origin === PRODUCTION_ORIGIN;

    if (isPublicHost) {
      // Public mode in Desktop app: ALWAYS use the Public Cloudflare origin, never stale localStorage or LAN IP
      clearDesktopStatusPoll();
      handleDesktopPublicStatus({
        state: 'ready',
        url: location.origin,
        message: 'Connected to Public server'
      });
      if (el.modePublicBtn && el.modePersonalBtn) {
        el.modePublicBtn.classList.add('active');
        el.modePersonalBtn.classList.remove('active');
      }
      return;
    }

    // Personal mode in Desktop app (http://127.0.0.1:<port>): wait for tunnel status via IPC, never silently fall through to LAN IP
    try {
      if (window.warpdropDesktop && typeof window.warpdropDesktop.getPublicStatus === 'function') {
        const current = await window.warpdropDesktop.getPublicStatus();
        if (current) {
          handleDesktopPublicStatus(current);
          return;
        }
      }
    } catch {
      // IPC may still be initializing; show starting state and retry instead of leaking LAN IP
    }

    if (!state.apiBaseUrl) {
      handleDesktopPublicStatus({
        state: 'starting',
        url: '',
        message: 'Starting Public HTTPS tunnel...'
      });
    }
    return;
  }

  // On native mobile apps (Capacitor), do not fetch localhost /api/info — it does not exist on the phone
  if (isNativeApp()) {
    return;
  }

  try {
    const res = await fetch('/api/info');
    if (!res.ok) return;
    const data = await res.json();
    const isLocalHost = ['localhost', '127.0.0.1'].includes(location.hostname);

    if (data.mode === 'cloudflare') {
      el.routeModeLabel.textContent = 'Cloudflare / WebRTC';
      state.apiBaseUrl = '';
      // Preserve Connected Server link if phone scanned a Personal/custom QR or CircleCode
      if (!state.serverOrigin) {
        el.networkNote.classList.add('hidden');
      }
      return;
    }

    el.routeModeLabel.textContent = 'LAN / WebRTC';
    if (isLocalHost && data.localIps && data.localIps.length > 0) {
      const ip = data.localIps[0].address;
      state.apiBaseUrl = `http://${ip}:${data.port}`;
      const url = getRoomUrl(state.room);
      el.networkLabel.textContent = 'LAN (Same Wi-Fi)';
      el.lanLink.href = url;
      el.lanLink.textContent = url;
      el.networkNote.classList.remove('hidden');
      renderCodeDisplay();
    } else {
      state.apiBaseUrl = '';
      el.networkNote.classList.add('hidden');
    }
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
function applyPlatformClass() {
  const cap = window.Capacitor;
  const isNative = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  const platform = cap && typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
  if (isNative && platform === 'android') {
    document.documentElement.classList.add('native-android', 'is-phone');
  } else if (isNative && platform === 'ios') {
    document.documentElement.classList.add('native-ios', 'is-phone');
  } else if (isMobileDevice()) {
    document.documentElement.classList.add('is-phone');
    const isStandalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
    if (/Android/i.test(navigator.userAgent) && isStandalone) {
      document.documentElement.classList.add('native-android');
    }
  }
}

function initEvents() {
  applyPlatformClass();
  applyTheme(state.theme);
  el.deviceIconSlot.innerHTML = state.deviceType === 'mobile' ? SVG_MOBILE : SVG_DESKTOP;
  el.deviceNameLabel.textContent = state.deviceName;
  el.autoDownloadToggle.checked = state.autoDownload;
  try {
    localStorage.removeItem('wd_force_relay');
  } catch {}

  el.themeBtn.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  el.deviceNameBtn.addEventListener('click', () => {
    const next = prompt('Rename this device:', state.deviceName);
    if (!next || !next.trim()) return;
    state.deviceName = next.trim().slice(0, 32);
    localStorage.setItem('wd_device_name', state.deviceName);
    el.deviceNameLabel.textContent = state.deviceName;
    if (state.wsConnected) {
      sendWs({
        type: 'join',
        room: state.room,
        deviceName: state.deviceName,
        deviceType: state.deviceType
      });
    }
  });

  el.autoDownloadToggle.addEventListener('change', () => {
    state.autoDownload = el.autoDownloadToggle.checked;
    localStorage.setItem('wd_auto_download', String(state.autoDownload));
  });

  // Code type tabs (QR / CircleCode)
  el.tabQr.addEventListener('click', () => {
    state.codeType = 'qr';
    localStorage.setItem('wd_code_type', 'qr');
    renderCodeDisplay();
  });
  el.tabCircle.addEventListener('click', () => {
    state.codeType = 'circle';
    localStorage.setItem('wd_code_type', 'circle');
    renderCodeDisplay();
  });

  el.styleLoncle.addEventListener('click', () => {
    state.circleStyle = 'loncle';
    localStorage.setItem('wd_circle_style', 'loncle');
    renderCircleCode();
  });
  el.styleCircle.addEventListener('click', () => {
    state.circleStyle = 'circle';
    localStorage.setItem('wd_circle_style', 'circle');
    renderCircleCode();
  });
  el.togglePayloadBtn.addEventListener('click', () => {
    state.payloadMode = state.payloadMode === 'short' ? 'url' : 'short';
    localStorage.setItem('wd_payload_mode', state.payloadMode);
    renderCircleCode();
  });

  el.copyRoomBtn.addEventListener('click', () => copyText(state.room, `Copied room ${state.room}`));
  el.copyLinkBtn.addEventListener('click', () => copyText(getRoomUrl(), 'Room link copied'));
  el.newRoomBtn.addEventListener('click', () => {
    switchRoom(generateRoomCode(6), true);
    showToast(`Created room ${state.room}`);
  });

  el.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const parsed = parseTargetFromInput(el.joinInput.value);
    if (!parsed || !parsed.room) {
      showToast('Invalid room code or URL');
      return;
    }
    el.joinInput.value = '';
    switchRoom(parsed.room, true, parsed.origin);
    showToast(`Joined room ${parsed.room}`);
  });

  // Scanner
  el.openScannerBtn.addEventListener('click', openScanner);
  el.closeScannerBtn.addEventListener('click', closeScanner);
  el.scannerBackdrop.addEventListener('click', closeScanner);
  el.flipCamBtn.addEventListener('click', () => {
    state.facingMode = state.facingMode === 'environment' ? 'user' : 'environment';
    openScanner();
  });
  el.torchBtn.addEventListener('click', async () => {
    if (!state.scanStream) return;
    const track = state.scanStream.getVideoTracks()[0];
    if (!track) return;
    try {
      state.torchOn = !state.torchOn;
      await track.applyConstraints({ advanced: [{ torch: state.torchOn }] });
    } catch {
      // unsupported
    }
  });
  el.scanImageInput.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) scanUploadedImage(f);
    e.target.value = '';
  });
  if (el.quickScanPhotoInput) {
    el.quickScanPhotoInput.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) {
        el.scannerModal.classList.remove('hidden');
        scanUploadedImage(f);
      }
      e.target.value = '';
    });
  }
  if (el.toggleShowCodeBtn) {
    el.toggleShowCodeBtn.addEventListener('click', () => {
      const showing = document.documentElement.classList.toggle('show-host-code');
      el.toggleShowCodeBtn.textContent = showing ? 'Hide Code' : 'Show Code';
      if (showing) renderCodeDisplay();
    });
  }

  // Lightbox
  el.closeLightboxBtn.addEventListener('click', closeLightbox);
  el.lightboxBackdrop.addEventListener('click', closeLightbox);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!el.scannerModal.classList.contains('hidden')) closeScanner();
      if (!el.lightboxModal.classList.contains('hidden')) closeLightbox();
    }
  });

  // Pickers
  el.pickFilesBtn.addEventListener('click', () => el.fileInput.click());
  el.cameraBtn.addEventListener('click', () => el.cameraInput.click());
  el.fileInput.addEventListener('change', (e) => { enqueueFiles(e.target.files); e.target.value = ''; });
  el.cameraInput.addEventListener('change', (e) => { enqueueFiles(e.target.files); e.target.value = ''; });

  // Drag & drop
  ['dragenter', 'dragover'].forEach((evt) => {
    el.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    el.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropzone.classList.remove('dragover');
    });
  });
  el.dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      enqueueFiles(e.dataTransfer.files);
    }
  });

  // Paste image/files
  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      enqueueFiles(files);
      showToast(`Pasted ${files.length} file(s)`);
    }
  });

  // Text form
  el.textForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendText(el.textInput.value);
    el.textInput.value = '';
  });
  el.textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendText(el.textInput.value);
      el.textInput.value = '';
    }
  });
  el.pasteClipBtn.addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        el.textInput.value = txt;
        el.textInput.focus();
      }
    } catch {
      showToast('Unable to read clipboard');
    }
  });

  // Feed actions
  el.saveAllBtn.addEventListener('click', async () => {
    const files = Array.from(state.transfers.values()).filter(
      (t) => t.kind === 'file' && t.direction === 'received' && t.status === 'done' && (t.url || t.blob)
    );
    if (!files.length) return;
    if (isNativeApp()) {
      for (const f of files) {
        await saveTransferFile(f);
      }
      return;
    }

    const desktop = window.warpdropDesktop;
    if (desktop && typeof desktop.pickSaveFolder === 'function') {
      try {
        const folder = await desktop.pickSaveFolder();
        if (!folder || folder.canceled || !folder.folderId) return;
        let savedCount = 0;
        for (const f of files) {
          const srcBlob = f.blob || (f.url ? await (await fetch(f.url)).blob() : null);
          if (!srcBlob) continue;
          const start = await desktop.beginFolderSave(folder.folderId, f.name);
          if (!start || !start.saveId) continue;
          try {
            await streamBlobToDesktopHandle(srcBlob, start.saveId, desktop);
            savedCount += 1;
          } catch {
            try { await desktop.finishSaveFile(start.saveId, true); } catch {}
          }
        }
        showToast(`Saved ${savedCount} file${savedCount === 1 ? '' : 's'} to ${folder.path}`, 4000);
        return;
      } catch (err) {
        showToast(`Save failed: ${(err && err.message) || err}`, 4000);
        return;
      }
    }

    if (typeof window.showDirectoryPicker === 'function') {
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        let savedCount = 0;
        for (const f of files) {
          const srcBlob = f.blob || (f.url ? await (await fetch(f.url)).blob() : null);
          if (!srcBlob) continue;
          const fileHandle = await dirHandle.getFileHandle(f.name || 'download', { create: true });
          const writable = await fileHandle.createWritable();
          await srcBlob.stream().pipeTo(writable);
          savedCount += 1;
        }
        showToast(`Saved ${savedCount} file${savedCount === 1 ? '' : 's'} to ${dirHandle.name}`, 4000);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    files.forEach((f, idx) => setTimeout(() => triggerAnchorDownload(f.url, f.name), idx * 180));
  });
  el.clearFeedBtn.addEventListener('click', () => {
    for (const t of state.transfers.values()) {
      if (t.url) URL.revokeObjectURL(t.url);
      if (t.opfsName) removeOpfsEntry(t.opfsName);
      t.blob = null;
    }
    cleanupOpfsTemp();
    state.transfers.clear();
    state.feedOrder = [];
    el.feedList.innerHTML = '<div class="empty-inline empty-tall">No transfers yet</div>';
    updateFeedControls();
  });

  if ('serviceWorker' in navigator) {
    if (isNativeApp() || isDesktopApp()) {
      navigator.serviceWorker.getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister().catch(() => {})))
        .catch(() => {});
    } else {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  if (el.modePublicBtn && el.modePersonalBtn) {
    const updateModeTabs = (mode) => {
      const isPersonal = mode === 'personal';
      el.modePublicBtn.classList.toggle('active', !isPersonal);
      el.modePersonalBtn.classList.toggle('active', isPersonal);
    };

    const callDesktopSetMode = (mode) => {
      installTauriDesktopShim();
      const desktop = window.warpdropDesktop;
      const fn = desktop && (desktop.setMode || desktop.switchMode);
      if (typeof fn === 'function') {
        Promise.resolve(fn(mode)).catch((err) => {
          showToast(`Failed to switch mode: ${(err && err.message) || err}`);
        });
        return true;
      }
      return false;
    };

    if (isDesktopApp()) {
      // Immediately reflect current window origin, then reconcile with native desktop state
      updateModeTabs(location.origin === PRODUCTION_ORIGIN ? 'public' : 'personal');
      if (window.warpdropDesktop && window.warpdropDesktop.getMode) {
        window.warpdropDesktop.getMode().then(updateModeTabs).catch(() => {});
      }
    } else {
      const curOrigin = state.serverOrigin || location.origin;
      updateModeTabs(curOrigin !== PRODUCTION_ORIGIN ? 'personal' : 'public');
    }

    el.modePublicBtn.addEventListener('click', () => {
      updateModeTabs('public');
      if (isDesktopApp()) {
        if (!callDesktopSetMode('public')) {
          showToast('Desktop bridge initializing — please retry');
        }
        return;
      }
      if (isNativeApp()) {
        switchRoom(state.room, false, PRODUCTION_ORIGIN);
      } else if (location.origin !== PRODUCTION_ORIGIN) {
        location.href = `${PRODUCTION_ORIGIN}/join/${state.room}`;
      }
    });

    el.modePersonalBtn.addEventListener('click', () => {
      if (isDesktopApp()) {
        updateModeTabs('personal');
        if (!callDesktopSetMode('personal')) {
          showToast('Desktop bridge initializing — please retry');
        }
        return;
      }
      const next = prompt('Enter your Personal / Self-Hosted WarpDrop URL:', state.serverOrigin || 'http://192.168.1.100:3000');
      if (!next || !next.trim()) return;
      const parsed = parseTargetFromInput(next.trim().startsWith('http') ? next.trim() : `http://${next.trim()}`);
      if (parsed && parsed.origin) {
        updateModeTabs('personal');
        switchRoom(parsed.room || state.room, false, parsed.origin);
      } else {
        try {
          const u = new URL(next.trim().startsWith('http') ? next.trim() : `http://${next.trim()}`);
          updateModeTabs('personal');
          switchRoom(state.room, false, u.origin);
        } catch {
          showToast('Invalid server URL');
        }
      }
    });
  }

  if (window.warpdropDesktop && window.warpdropDesktop.onPublicStatus) {
    window.warpdropDesktop.onPublicStatus(handleDesktopPublicStatus);
  }

  if (window.warpdropDesktop && window.warpdropDesktop.onUpdateAvailable) {
    let busyUpdating = false;
    const renderUpdateButton = (info) => {
      if (!info || !info.hasUpdate || !el.updateBtn) return;
      const label = info.isPortable ? 'Portable' : 'Install';
      el.updateBtn.textContent = `Update v${info.latestVersion}`;
      el.updateBtn.title = `Download & ${label} WarpDrop v${info.latestVersion}`;
      el.updateBtn.classList.remove('hidden');
      el.updateBtn.classList.add('update-ready');
      el.updateBtn.onclick = async () => {
        if (busyUpdating) return;
        if (info.canAutoInstall && window.warpdropDesktop.downloadAndInstallUpdate) {
          busyUpdating = true;
          el.updateBtn.disabled = true;
          el.updateBtn.textContent = 'Downloading 0%';
          const res = await window.warpdropDesktop.downloadAndInstallUpdate(info.downloadUrl);
          if (!res || !res.ok) {
            busyUpdating = false;
            el.updateBtn.disabled = false;
            el.updateBtn.textContent = `Update v${info.latestVersion}`;
            showToast('Download failed — opening release page');
            window.warpdropDesktop.openExternal(info.releaseUrl || info.downloadUrl);
          }
        } else {
          window.warpdropDesktop.openExternal(info.downloadUrl || info.releaseUrl);
        }
      };
    };

    window.warpdropDesktop.onUpdateAvailable((info) => {
      if (!info || !info.hasUpdate) return;
      renderUpdateButton(info);
      showToast(`New version available: v${info.latestVersion}`, 4000);
    });

    // Actively check immediately on page load so updates are never missed
    if (window.warpdropDesktop.checkForUpdates) {
      window.warpdropDesktop.checkForUpdates().then(renderUpdateButton).catch(() => {});
    }
  } else if (isNativeApp()) {
    const brandLink = document.querySelector('.brand');
    if (brandLink) {
      brandLink.addEventListener('click', (e) => {
        e.preventDefault();
        checkMobileAppUpdate({ force: true, manual: true });
      });
    }
    checkMobileAppUpdate();
    setTimeout(() => checkMobileAppUpdate(), 4000);
    window.addEventListener('warpdrop:resume', () => checkMobileAppUpdate());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkMobileAppUpdate();
    });
    window.addEventListener('focus', () => checkMobileAppUpdate());
    window.addEventListener('online', () => checkMobileAppUpdate({ force: true }));
    setInterval(() => {
      if (document.visibilityState === 'visible') checkMobileAppUpdate();
    }, 90 * 1000);
  }

  if (window.warpdropDesktop && window.warpdropDesktop.onUpdateProgress) {
    window.warpdropDesktop.onUpdateProgress((p) => {
      if (!el.updateBtn || !p) return;
      if (p.state === 'downloading') {
        el.updateBtn.textContent = `Downloading ${p.percent}%`;
      } else if (p.state === 'installing') {
        el.updateBtn.textContent = 'Installing...';
        showToast('Update downloaded — launching now...');
      }
    });
  }
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function fetchLatestReleaseInfo() {
  const requests = [
    fetch(`${PRODUCTION_ORIGIN}/api/latest-release?t=${Date.now()}`, { cache: 'no-store' }),
    fetch('https://api.github.com/repos/Minta1234/WarpDrop/releases/latest', {
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json' }
    })
  ];
  const results = await Promise.allSettled(requests);
  let best = null;
  const hasApk = (rel) => Array.isArray(rel && rel.assets) && rel.assets.some((a) => /\.apk$/i.test(a.name) && a.browser_download_url);
  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value || !r.value.ok) continue;
    try {
      const data = await r.value.json();
      if (!data || !data.tag_name) continue;
      if (!best) {
        best = data;
        continue;
      }
      const cmp = compareSemver(data.tag_name, best.tag_name);
      if (cmp > 0 || (cmp === 0 && hasApk(data) && !hasApk(best))) {
        best = data;
      }
    } catch {
      // ignore invalid json
    }
  }
  return best;
}

let androidUpdaterListenerAttached = false;
let mobileUpdateCheckInFlight = false;
let lastMobileUpdateCheckAt = 0;
let lastNotifiedMobileVersion = '';

async function checkMobileAppUpdate(opts = {}) {
  if (!isNativeApp() || !el.updateBtn) return;
  const force = Boolean(opts && opts.force);
  const manual = Boolean(opts && opts.manual);
  if (mobileUpdateCheckInFlight) return;
  if (!force && Date.now() - lastMobileUpdateCheckAt < 15000) return;
  mobileUpdateCheckInFlight = true;
  lastMobileUpdateCheckAt = Date.now();
  if (manual) showToast('Checking for updates...', 1800);

  try {
    const cap = window.Capacitor;
    const platform = cap && typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
    const apkUpdater = platform === 'android' && cap && cap.Plugins ? cap.Plugins.ApkUpdater : null;
    const hasNativeChecker = !!(apkUpdater && typeof apkUpdater.checkForUpdate === 'function');
    const hasNativeUpdater = !!(apkUpdater && typeof apkUpdater.downloadAndInstall === 'function');

    const [nativeOutcome, jsOutcome] = await Promise.allSettled([
      hasNativeChecker ? apkUpdater.checkForUpdate() : Promise.resolve(null),
      fetchLatestReleaseInfo()
    ]);

    const nativeRes = nativeOutcome.status === 'fulfilled' && nativeOutcome.value ? nativeOutcome.value : null;
    const jsRelease = jsOutcome.status === 'fulfilled' && jsOutcome.value ? jsOutcome.value : null;

    const installedVersion = (nativeRes && nativeRes.currentVersion)
      ? String(nativeRes.currentVersion).replace(/^v/i, '').trim()
      : APP_VERSION;

    let latestVersion = '';
    let downloadUrl = '';
    let releaseUrl = 'https://github.com/Minta1234/WarpDrop/releases/latest';
    let hasPlatformAsset = false;

    const considerCandidate = (ver, dlUrl, relUrl, hasAsset) => {
      const clean = String(ver || '').replace(/^v/i, '').trim();
      if (!clean) return;
      if (!latestVersion) {
        latestVersion = clean;
        downloadUrl = dlUrl || relUrl || releaseUrl;
        releaseUrl = relUrl || releaseUrl;
        hasPlatformAsset = Boolean(hasAsset);
        return;
      }
      const cmp = compareSemver(clean, latestVersion);
      if (cmp > 0 || (cmp === 0 && hasAsset && !hasPlatformAsset)) {
        latestVersion = clean;
        downloadUrl = dlUrl || relUrl || releaseUrl;
        releaseUrl = relUrl || releaseUrl;
        hasPlatformAsset = Boolean(hasAsset);
      }
    };

    if (nativeRes && nativeRes.ok && nativeRes.latestVersion) {
      considerCandidate(
        nativeRes.latestVersion,
        nativeRes.downloadUrl,
        nativeRes.releaseUrl,
        Boolean(nativeRes.downloadUrl && /\.apk(\?|$)/i.test(nativeRes.downloadUrl))
      );
    }

    if (jsRelease && jsRelease.tag_name) {
      const assets = Array.isArray(jsRelease.assets) ? jsRelease.assets : [];
      let dlUrl = jsRelease.html_url || releaseUrl;
      let matched = false;
      if (platform === 'android') {
        const apk = assets.find((a) => /\.apk$/i.test(a.name) && a.browser_download_url);
        if (apk) {
          dlUrl = apk.browser_download_url;
          matched = true;
        }
      } else if (platform === 'ios') {
        const ipa = assets.find((a) => /\.ipa$/i.test(a.name) && a.browser_download_url);
        if (ipa) {
          dlUrl = ipa.browser_download_url;
          matched = true;
        }
      } else {
        matched = true;
      }
      considerCandidate(jsRelease.tag_name, dlUrl, jsRelease.html_url, matched);
    }

    if (!latestVersion) {
      if (manual) showToast('Could not check updates — check internet', 2500);
      return;
    }

    if (compareSemver(latestVersion, installedVersion) <= 0) {
      if (manual) showToast(`WarpDrop v${installedVersion} is up to date`, 2500);
      return;
    }

    if (platform === 'android' && !hasPlatformAsset && !manual) {
      return;
    }

    const openExternalFallback = () => {
      try {
        const a = document.createElement('a');
        a.href = downloadUrl || releaseUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch {
        location.href = downloadUrl || releaseUrl;
      }
    };

    if (hasNativeUpdater && !androidUpdaterListenerAttached && typeof apkUpdater.addListener === 'function') {
      androidUpdaterListenerAttached = true;
      apkUpdater.addListener('downloadProgress', (p) => {
        if (!el.updateBtn || !p) return;
        if (p.state === 'downloading') {
          el.updateBtn.textContent = `Downloading ${p.percent || 0}%`;
        } else if (p.state === 'installing') {
          el.updateBtn.textContent = 'Installing...';
        }
      });
    }

    const canAutoInstall = hasNativeUpdater && hasPlatformAsset;
    el.updateBtn.textContent = `Update v${latestVersion}`;
    el.updateBtn.title = canAutoInstall
      ? `Download & install WarpDrop v${latestVersion}`
      : `Download WarpDrop v${latestVersion}`;
    el.updateBtn.classList.remove('hidden');
    el.updateBtn.classList.add('update-ready');

    let busyAndroidUpdate = false;
    el.updateBtn.onclick = async () => {
      if (!canAutoInstall) {
        openExternalFallback();
        return;
      }
      if (busyAndroidUpdate) return;
      busyAndroidUpdate = true;
      el.updateBtn.disabled = true;
      el.updateBtn.textContent = 'Downloading 0%';
      try {
        const res = await apkUpdater.downloadAndInstall({ url: downloadUrl });
        if (res && res.needsPermission) {
          busyAndroidUpdate = false;
          el.updateBtn.disabled = false;
          el.updateBtn.textContent = `Install v${latestVersion}`;
          showToast('Allow "Install unknown apps" for WarpDrop, then tap Install again', 5000);
          return;
        }
        if (res && res.ok && res.installed) {
          showToast('Launching Android installer...', 3500);
          setTimeout(() => {
            busyAndroidUpdate = false;
            el.updateBtn.disabled = false;
            el.updateBtn.textContent = `Update v${latestVersion}`;
          }, 1500);
          return;
        }
        throw new Error((res && res.error) || 'Update failed');
      } catch {
        busyAndroidUpdate = false;
        el.updateBtn.disabled = false;
        el.updateBtn.textContent = `Update v${latestVersion}`;
        showToast('Download failed — opening browser', 3500);
        openExternalFallback();
      }
    };

    if (manual || lastNotifiedMobileVersion !== latestVersion) {
      lastNotifiedMobileVersion = latestVersion;
      showToast(`New version available: v${latestVersion}`, 4000);
    }
  } catch {
    if (manual) showToast('Could not check updates — check internet', 2500);
  } finally {
    mobileUpdateCheckInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
installTauriDesktopShim();
cleanupOpfsTemp();
state.room = getInitialRoom();
sessionStorage.setItem('wd_room', state.room);
initEvents();
renderCodeDisplay();
loadServerInfo();
connectWS();
