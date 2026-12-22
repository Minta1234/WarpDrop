'use strict';

const { app, BrowserWindow, shell, ipcMain, dialog } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { WebSocket } = require('ws');
const { startServer, stopServer } = require(path.join(__dirname, '..', 'server.js'));

const PRODUCTION_URL = 'https://warpdrop.minta1234.com';
const USE_LOCAL_SERVER = process.env.WARPDROP_LOCAL === '1' || process.argv.includes('--self-host');
const EXTERNAL_URL = process.env.WARPDROP_URL || (USE_LOCAL_SERVER ? '' : PRODUCTION_URL);

let mainWindow = null;
let tunnelProc = null;
let isShuttingDown = false;
let localPort = 0;
let currentMode = EXTERNAL_URL ? 'public' : 'personal';
let latestUpdateInfo = null;
let isShowingSplash = false;

let publicStatus = {
  state: 'starting', // 'starting' | 'downloading' | 'connecting' | 'ready' | 'fallback' | 'error'
  url: '',
  message: 'Starting server...'
};

function updateSplashMessage(text) {
  if (!isShowingSplash || !mainWindow || mainWindow.isDestroyed() || !text) return;
  const safe = JSON.stringify(String(text));
  mainWindow.webContents.executeJavaScript(
    `(() => { const el = document.getElementById('splashMsg'); if (el) el.textContent = ${safe}; })()`
  ).catch(() => {});
}

function showSplash(text) {
  isShowingSplash = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL(buildSplashDataUrl(text || 'Starting...'));
  }
}

function loadAppUrl(url) {
  isShowingSplash = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL(url);
  }
}

function setPublicStatus(next) {
  publicStatus = { ...publicStatus, ...next };
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (isShowingSplash && publicStatus.message) {
      updateSplashMessage(publicStatus.message);
    } else if (!isShowingSplash) {
      mainWindow.webContents.send('warpdrop:public-status', publicStatus);
    }
  }
}

function commandExists(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [cmd], { stdio: 'ignore' });
  return res.status === 0;
}

function getManagedCloudflaredPath() {
  const binDir = path.join(app.getPath('userData'), 'bin');
  const fileName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  return { binDir, filePath: path.join(binDir, fileName) };
}

function getCloudflaredDownloadUrl() {
  const arch = process.arch;
  if (process.platform === 'win32') {
    const file = arch === 'arm64' ? 'cloudflared-windows-arm64.exe' : 'cloudflared-windows-amd64.exe';
    return `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`;
  }
  if (process.platform === 'darwin') {
    const file = arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
    return `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`;
  }
  const file = arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64';
  return `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`;
}

function downloadFile(url, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'WarpDrop-Desktop' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFile(nextUrl, destPath, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Download failed (HTTP ${res.statusCode})`));
        return;
      }
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(destPath)));
      file.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch {}
        reject(err);
      });
    });
    req.setTimeout(60000, () => {
      req.destroy(new Error('Download timed out'));
    });
    req.on('error', reject);
  });
}

async function ensureCloudflared() {
  if (commandExists('cloudflared')) {
    return 'cloudflared';
  }
  const { binDir, filePath } = getManagedCloudflaredPath();
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 1024 * 1024) {
    return filePath;
  }

  fs.mkdirSync(binDir, { recursive: true });
  setPublicStatus({
    state: 'downloading',
    message: 'First-time setup: downloading public tunnel helper...'
  });

  const downloadUrl = getCloudflaredDownloadUrl();
  if (downloadUrl.endsWith('.tgz')) {
    const tgzPath = path.join(binDir, 'cloudflared.tgz');
    await downloadFile(downloadUrl, tgzPath);
    const untar = spawnSync('tar', ['-xzf', tgzPath, '-C', binDir], { stdio: 'ignore' });
    try { fs.unlinkSync(tgzPath); } catch {}
    if (untar.status !== 0 || !fs.existsSync(filePath)) {
      throw new Error('Failed to extract cloudflared archive');
    }
  } else {
    await downloadFile(downloadUrl, filePath);
  }

  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function killTunnelProcess() {
  if (!tunnelProc) return;
  const pid = tunnelProc.pid;
  tunnelProc = null;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // already exited
  }
}

function probeHttpHealth(baseUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const client = /^https:/i.test(baseUrl) ? https : http;
    const req = client.get(`${baseUrl}/api/health`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve(false);
          return;
        }
        try {
          const data = JSON.parse(body);
          resolve(Boolean(data && data.ok === true));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function probeWebSocketPing(baseUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let done = false;
    let ws;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ws) {
        try { ws.terminate(); } catch {}
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    try {
      const u = new URL(baseUrl);
      const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${u.host}/ws?room=PROBE1`;
      ws = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs });
    } catch {
      finish(false);
      return;
    }

    ws.on('open', () => {
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        finish(false);
      }
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg && msg.type === 'pong') {
          try { ws.close(); } catch {}
          finish(true);
        }
      } catch {
        // ignore non-JSON
      }
    });

    ws.on('error', () => finish(false));
    ws.on('close', () => finish(false));
  });
}

function probeDohDns(hostname, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = https.get(
      `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      { timeout: timeoutMs, headers: { Accept: 'application/dns-json' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve({ ok: false, networkError: false });
            return;
          }
          try {
            const data = JSON.parse(body);
            const hasAnswer = data && data.Status === 0 && Array.isArray(data.Answer) && data.Answer.length > 0;
            resolve({ ok: hasAnswer, networkError: false });
          } catch {
            resolve({ ok: false, networkError: false });
          }
        });
      }
    );
    req.on('error', () => resolve({ ok: false, networkError: true }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, networkError: true });
    });
  });
}

async function waitForTunnelReady(baseUrl, maxWaitMs = 75000) {
  const totalDeadline = Date.now() + maxWaitMs;
  let hostname = '';
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    hostname = '';
  }

  // Stage 1: Wait for Cloudflare 1.1.1.1 DoH DNS record BEFORE touching system DNS
  // so we never poison the local Windows/router negative DNS cache with NXDOMAIN.
  if (hostname) {
    const stage1Deadline = Math.min(totalDeadline, Date.now() + 45000);
    let dohAttempt = 0;
    let networkErrorStreak = 0;
    while (Date.now() < stage1Deadline && !isShuttingDown && currentMode === 'personal') {
      dohAttempt++;
      setPublicStatus({
        state: 'connecting',
        url: '',
        message: `Waiting for Cloudflare edge DNS (attempt ${dohAttempt})...`
      });

      const dns = await probeDohDns(hostname, 4000);
      if (isShuttingDown || currentMode !== 'personal') return false;
      if (dns.ok) {
        await new Promise((r) => setTimeout(r, 1000));
        break;
      }
      if (dns.networkError) {
        networkErrorStreak++;
        if (networkErrorStreak >= 3) break; // 1.1.1.1 unreachable — fall through to system DNS
      } else {
        networkErrorStreak = 0;
      }
      if (Date.now() < stage1Deadline) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  // Stage 2: Verify System DNS HTTPS /api/health + live WebSocket ping/pong
  let attempt = 0;
  while (Date.now() < totalDeadline && !isShuttingDown && currentMode === 'personal') {
    attempt++;
    setPublicStatus({
      state: 'connecting',
      url: '',
      message: `Verifying public DNS & HTTPS (attempt ${attempt})...`
    });

    const healthOk = await probeHttpHealth(baseUrl, 4000);
    if (isShuttingDown || currentMode !== 'personal') return false;

    if (healthOk) {
      setPublicStatus({
        state: 'connecting',
        url: '',
        message: 'Testing live WebSocket through tunnel...'
      });
      const wsOk = await probeWebSocketPing(baseUrl, 5000);
      if (isShuttingDown || currentMode !== 'personal') return false;
      if (wsOk) {
        return true;
      }
    }

    if (Date.now() < totalDeadline) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return false;
}

function startSshFallback(port) {
  return new Promise((resolve) => {
    if (!commandExists('ssh')) {
      setPublicStatus({
        state: 'error',
        url: '',
        message: 'Public tunnel unavailable — LAN mode ready.'
      });
      resolve({ ok: false, url: '' });
      return;
    }

    setPublicStatus({
      state: 'fallback',
      url: '',
      message: 'Opening backup public link via localhost.run...'
    });

    let settled = false;
    let announced = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(urlTimer);
      resolve(result);
    };

    const urlTimer = setTimeout(() => {
      if (!announced) {
        killTunnelProcess();
        setPublicStatus({
          state: 'error',
          url: '',
          message: 'Offline — LAN mode ready.'
        });
        finish({ ok: false, url: '' });
      }
    }, 20000);

    tunnelProc = spawn(
      'ssh',
      [
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ServerAliveInterval=30',
        '-R', `80:127.0.0.1:${port}`,
        'nokey@localhost.run'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    const onData = (chunk) => {
      if (announced || settled) return;
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.lhr\.life/);
      if (match) {
        announced = true;
        clearTimeout(urlTimer);
        const url = match[0];
        setPublicStatus({ state: 'connecting', url: '', message: 'Verifying backup public link...' });
        waitForTunnelReady(url).then((ok) => {
          if (isShuttingDown || currentMode !== 'personal') {
            finish({ ok: false, url: '' });
            return;
          }
          if (ok) {
            setPublicStatus({ state: 'ready', url, message: 'Public HTTPS link ready' });
            finish({ ok: true, url });
          } else {
            killTunnelProcess();
            setPublicStatus({ state: 'error', url: '', message: 'Offline — LAN mode ready.' });
            finish({ ok: false, url: '' });
          }
        });
      }
    };

    tunnelProc.stdout.on('data', onData);
    tunnelProc.stderr.on('data', onData);
    tunnelProc.on('exit', () => {
      tunnelProc = null;
      if (!announced && !settled) {
        if (!isShuttingDown && currentMode === 'personal') {
          setPublicStatus({
            state: 'error',
            url: '',
            message: 'Offline — LAN mode ready.'
          });
        }
        finish({ ok: false, url: '' });
      } else if (!isShuttingDown && currentMode === 'personal' && publicStatus.state === 'ready') {
        setPublicStatus({
          state: 'error',
          url: '',
          message: 'Tunnel disconnected — LAN mode ready.'
        });
      }
    });
  });
}

async function startPublicTunnel(port) {
  let bin;
  try {
    bin = await ensureCloudflared();
  } catch {
    if (isShuttingDown || currentMode !== 'personal') return { ok: false, url: '' };
    return startSshFallback(port);
  }
  if (isShuttingDown || currentMode !== 'personal') return { ok: false, url: '' };

  setPublicStatus({
    state: 'connecting',
    url: '',
    message: 'Opening public HTTPS tunnel...'
  });

  const result = await new Promise((resolve) => {
    let settled = false;
    let tunnelUrl = '';
    let edgeRegistered = false;
    let verifying = false;
    let edgeFallbackTimer = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(urlTimer);
      clearTimeout(edgeFallbackTimer);
      resolve(res);
    };

    const beginVerification = () => {
      if (verifying || settled || !tunnelUrl) return;
      verifying = true;
      clearTimeout(edgeFallbackTimer);
      setPublicStatus({
        state: 'connecting',
        url: '',
        message: 'Edge connected — testing HTTPS & WebSocket...'
      });
      waitForTunnelReady(tunnelUrl).then((ok) => {
        if (isShuttingDown || currentMode !== 'personal') {
          finish({ ok: false, url: '' });
          return;
        }
        if (ok) {
          setPublicStatus({ state: 'ready', url: tunnelUrl, message: 'Public HTTPS link ready' });
          finish({ ok: true, url: tunnelUrl });
        } else {
          killTunnelProcess();
          finish({ ok: false, url: '' });
        }
      });
    };

    const urlTimer = setTimeout(() => {
      if (!tunnelUrl) {
        killTunnelProcess();
        finish({ ok: false, url: '' });
      }
    }, 20000);

    try {
      tunnelProc = spawn(
        bin,
        ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
    } catch {
      finish({ ok: false, url: '' });
      return;
    }

    const onOutput = (chunk) => {
      if (settled) return;
      const text = chunk.toString('utf8');

      if (!tunnelUrl) {
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match) {
          tunnelUrl = match[0];
          clearTimeout(urlTimer);
          setPublicStatus({
            state: 'connecting',
            url: '',
            message: 'Tunnel URL allocated — waiting for Cloudflare edge registration...'
          });
          if (edgeRegistered) {
            beginVerification();
          } else {
            // Safety fallback if cloudflared log wording changes in future versions
            edgeFallbackTimer = setTimeout(beginVerification, 8000);
          }
        }
      }

      if (!edgeRegistered && /Registered tunnel connection/i.test(text)) {
        edgeRegistered = true;
        clearTimeout(edgeFallbackTimer);
        if (tunnelUrl) {
          beginVerification();
        }
      }
    };

    tunnelProc.stdout.on('data', onOutput);
    tunnelProc.stderr.on('data', onOutput);
    tunnelProc.on('exit', () => {
      tunnelProc = null;
      if (!verifying && !settled) {
        finish({ ok: false, url: '' });
      } else if (!isShuttingDown && currentMode === 'personal' && publicStatus.state === 'ready') {
        setPublicStatus({
          state: 'error',
          url: '',
          message: 'Tunnel stopped — LAN mode ready.'
        });
      }
    });
  });

  if (result.ok || isShuttingDown || currentMode !== 'personal') {
    return result;
  }
  return startSshFallback(port);
}

async function shutdownAll() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  killTunnelProcess();
  await stopServer();
}

function buildSplashDataUrl(statusText = 'Starting WarpDrop...') {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  html, body {
    margin: 0; height: 100%; background: #f6f6f4; color: #141413;
    font-family: Inter, system-ui, -apple-system, sans-serif;
    display: grid; place-items: center;
  }
  .wrap { display: flex; flex-direction: column; align-items: center; gap: 14px; }
  .mark {
    width: 48px; height: 48px; border-radius: 12px; background: #141413; color: #f6f6f4;
    display: grid; place-items: center;
  }
  .title { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
  .sub { font-size: 13px; color: #5c5c55; display: flex; align-items: center; gap: 8px; }
  .spin {
    width: 12px; height: 12px; border-radius: 50%;
    border: 2px solid #d4d4cd; border-top-color: #141413;
    animation: r 0.8s linear infinite;
  }
  @keyframes r { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  <div class="wrap">
    <div class="mark">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>
      </svg>
    </div>
    <div class="title">WarpDrop</div>
    <div class="sub"><span class="spin"></span><span id="splashMsg">${statusText}</span></div>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function createWindow(url, initialSplashText) {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 420,
    minHeight: 560,
    title: 'WarpDrop',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#f6f6f4',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Show an instant minimal "Starting..." splash screen while the app starts up
  showSplash(initialSplashText || 'Starting...');
  if (url) {
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed() && isShowingSplash) {
        loadAppUrl(url);
      }
    }, 80);
  }
  mainWindow.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    shell.openExternal(openUrl);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow.isDestroyed() && !isShowingSplash) {
      mainWindow.webContents.send('warpdrop:public-status', publicStatus);
      if (latestUpdateInfo && latestUpdateInfo.hasUpdate) {
        mainWindow.webContents.send('warpdrop:update-available', latestUpdateInfo);
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('warpdrop:get-public-status', () => publicStatus);
ipcMain.handle('warpdrop:get-mode', () => currentMode);
ipcMain.handle('warpdrop:get-version', () => app.getVersion());

async function activateMode(mode) {
  const target = mode === 'personal' ? 'personal' : 'public';
  currentMode = target;

  showSplash(target === 'personal' ? 'Starting personal server...' : 'Connecting to Public server...');

  if (target === 'public') {
    killTunnelProcess();
    if (localPort) {
      await stopServer();
      localPort = 0;
    }
    setPublicStatus({ state: 'ready', url: PRODUCTION_URL, message: 'Connected to Public server' });
    loadAppUrl(PRODUCTION_URL);
    return { mode: currentMode, url: PRODUCTION_URL };
  }

  // Personal (self-hosted local server + verified public HTTPS tunnel)
  killTunnelProcess();
  if (localPort) {
    await stopServer();
    localPort = 0;
  }
  setPublicStatus({ state: 'starting', url: '', message: 'Starting personal server...' });

  let info;
  try {
    info = await startServer(Number(process.env.PORT) || 3000, '0.0.0.0');
  } catch {
    info = await startServer(0, '0.0.0.0');
  }
  localPort = info.port;
  const localUrl = `http://127.0.0.1:${localPort}`;

  // Wait until tunnel is fully created, DNS resolves, and /api/health returns 200 twice
  await startPublicTunnel(localPort);
  if (isShuttingDown || currentMode !== 'personal') {
    return { mode: currentMode, url: '' };
  }
  loadAppUrl(localUrl);
  return { mode: currentMode, url: localUrl };
}

ipcMain.handle('warpdrop:switch-mode', (_event, mode) => activateMode(mode));
const openSaveHandles = new Map();
const openFolderHandles = new Map();
let saveSeq = 1;

function sanitizeSaveName(name) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  return cleaned || 'warpdrop-file';
}

ipcMain.handle('warpdrop:pick-save-path', async (_event, defaultName) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    defaultPath: sanitizeSaveName(defaultName)
  });
  if (res.canceled || !res.filePath) {
    return { canceled: true, saveId: null, path: null };
  }
  const fd = fs.openSync(res.filePath, 'w');
  const saveId = `save-${saveSeq++}`;
  openSaveHandles.set(saveId, { fd, filePath: res.filePath });
  return { canceled: false, saveId, path: res.filePath };
});

ipcMain.handle('warpdrop:pick-save-folder', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) {
    return { canceled: true, folderId: null, path: null };
  }
  const folderPath = res.filePaths[0];
  const folderId = `dir-${saveSeq++}`;
  openFolderHandles.set(folderId, folderPath);
  return { canceled: false, folderId, path: folderPath };
});

ipcMain.handle('warpdrop:begin-folder-save', (_event, folderId, fileName) => {
  const dir = openFolderHandles.get(folderId);
  if (!dir) throw new Error('Folder selection expired');
  const target = path.join(dir, sanitizeSaveName(fileName));
  const fd = fs.openSync(target, 'w');
  const saveId = `save-${saveSeq++}`;
  openSaveHandles.set(saveId, { fd, filePath: target });
  return { canceled: false, saveId, path: target };
});

ipcMain.handle('warpdrop:write-save-chunk', (_event, saveId, chunkB64) => {
  const handle = openSaveHandles.get(saveId);
  if (!handle) throw new Error('Save handle not found');
  const buf = Buffer.from(chunkB64, 'base64');
  fs.writeSync(handle.fd, buf);
  return true;
});

ipcMain.handle('warpdrop:finish-save-file', (_event, saveId, cancel) => {
  const handle = openSaveHandles.get(saveId);
  if (!handle) return true;
  openSaveHandles.delete(saveId);
  try { fs.closeSync(handle.fd); } catch {}
  if (cancel) {
    try { fs.unlinkSync(handle.filePath); } catch {}
  }
  return true;
});

ipcMain.handle('warpdrop:open-external', (_event, targetUrl) => {
  if (typeof targetUrl === 'string' && /^https?:\/\//i.test(targetUrl)) {
    shell.openExternal(targetUrl);
  }
});

function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function fetchLatestRelease() {
  return new Promise((resolve, reject) => {
    const req = https.get(
      'https://api.github.com/repos/Minta1234/WarpDrop/releases/latest',
      { headers: { 'User-Agent': 'WarpDrop-Updater', Accept: 'application/vnd.github+json' } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error('Update check timeout')));
    req.on('error', reject);
  });
}

async function checkForUpdates() {
  try {
    const release = await fetchLatestRelease();
    const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
    const currentVersion = app.getVersion();
    const hasUpdate = latestVersion && compareVersions(latestVersion, currentVersion) > 0;

    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    let downloadUrl = release.html_url || 'https://github.com/Minta1234/WarpDrop/releases/latest';
    let assetName = '';
    const assets = Array.isArray(release.assets) ? release.assets : [];
    if (process.platform === 'win32') {
      const preferred = isPortable
        ? assets.find((a) => /-portable\.exe$/i.test(a.name) && !/-lowram-/i.test(a.name))
          || assets.find((a) => /-portable\.exe$/i.test(a.name))
        : assets.find((a) => /-setup\.exe$/i.test(a.name) && !/-lowram-/i.test(a.name))
          || assets.find((a) => /-setup\.exe$/i.test(a.name));
      const fallback = assets.find((a) => /\.exe$/i.test(a.name) && !/-lowram-/i.test(a.name))
        || assets.find((a) => /\.exe$/i.test(a.name));
      const winAsset = preferred || fallback;
      if (winAsset && winAsset.browser_download_url) {
        downloadUrl = winAsset.browser_download_url;
        assetName = winAsset.name || '';
      }
    } else if (process.platform === 'darwin') {
      const archKey = process.arch === 'arm64' ? 'arm64' : 'x64';
      const macAsset = assets.find((a) => new RegExp(`${archKey}.*\\.dmg$`, 'i').test(a.name))
        || assets.find((a) => /\.dmg$/i.test(a.name));
      if (macAsset && macAsset.browser_download_url) {
        downloadUrl = macAsset.browser_download_url;
        assetName = macAsset.name || '';
      }
    } else if (process.platform === 'linux') {
      const linuxAsset = assets.find((a) => /\.AppImage$/i.test(a.name))
        || assets.find((a) => /\.deb$/i.test(a.name));
      if (linuxAsset && linuxAsset.browser_download_url) {
        downloadUrl = linuxAsset.browser_download_url;
        assetName = linuxAsset.name || '';
      }
    }

    const result = {
      hasUpdate,
      currentVersion,
      latestVersion,
      downloadUrl,
      assetName,
      isPortable,
      canAutoInstall: process.platform === 'win32' && /\.exe$/i.test(downloadUrl),
      releaseUrl: release.html_url
    };
    latestUpdateInfo = result;
    if (hasUpdate && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('warpdrop:update-available', result);
    }
    return result;
  } catch {
    return { hasUpdate: false, currentVersion: app.getVersion() };
  }
}

function downloadWithProgress(url, destPath, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'WarpDrop-Updater' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadWithProgress(nextUrl, destPath, onProgress, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      let received = 0;
      const out = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress && total > 0) {
          onProgress(Math.min(100, Math.round((received / total) * 100)));
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(destPath)));
      out.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch {}
        reject(err);
      });
    });
    req.setTimeout(120000, () => req.destroy(new Error('Download timed out')));
    req.on('error', reject);
  });
}

ipcMain.handle('warpdrop:download-install-update', async (_event, targetUrl) => {
  if (typeof targetUrl !== 'string' || !/^https:\/\//i.test(targetUrl)) {
    return { ok: false, error: 'Invalid URL' };
  }
  if (process.platform !== 'win32' || !/\.exe(\?|$)/i.test(targetUrl)) {
    shell.openExternal(targetUrl);
    return { ok: true, external: true };
  }
  try {
    const fileName = decodeURIComponent(path.basename(new URL(targetUrl).pathname)) || 'WarpDrop-update.exe';
    const destPath = path.join(app.getPath('downloads'), fileName);
    let lastPct = -1;
    await downloadWithProgress(targetUrl, destPath, (pct) => {
      if (pct !== lastPct) {
        lastPct = pct;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('warpdrop:update-progress', { percent: pct, state: 'downloading' });
        }
      }
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('warpdrop:update-progress', { percent: 100, state: 'installing', path: destPath });
    }
    // Launch via shell.openPath (ShellExecuteExW) so UAC-elevated installers do not fail with EACCES
    const openErr = await shell.openPath(destPath);
    if (openErr) {
      throw new Error(openErr);
    }
    setTimeout(async () => {
      await shutdownAll();
      app.exit(0);
    }, 600);
    return { ok: true, path: destPath };
  } catch (err) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('warpdrop:update-progress', { state: 'error', message: err.message || String(err) });
    }
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('warpdrop:check-updates', checkForUpdates);
ipcMain.handle('warpdrop:retry-tunnel', async () => {
  if (currentMode !== 'personal' || !localPort || isShuttingDown) {
    return { ok: false, url: '' };
  }
  killTunnelProcess();
  return startPublicTunnel(localPort);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  if (EXTERNAL_URL) {
    setPublicStatus({ state: 'ready', url: EXTERNAL_URL, message: 'Connected to remote server' });
    createWindow(EXTERNAL_URL);
    return;
  }

  // Show splash immediately and keep it visible until local server & tunnel DNS are verified ready
  createWindow(null, 'Starting personal server...');
  setTimeout(() => { checkForUpdates(); }, 3000);

  let info;
  try {
    info = await startServer(Number(process.env.PORT) || 3000, '0.0.0.0');
  } catch {
    // Port 3000 busy — pick any free port automatically
    info = await startServer(0, '0.0.0.0');
  }
  localPort = info.port;

  await startPublicTunnel(localPort);
  if (!isShuttingDown && currentMode === 'personal') {
    loadAppUrl(`http://127.0.0.1:${localPort}`);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(`http://127.0.0.1:${localPort}`);
    }
  });
});

app.on('before-quit', async (event) => {
  if (!isShuttingDown) {
    event.preventDefault();
    await shutdownAll();
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

process.on('SIGINT', () => shutdownAll().then(() => process.exit(0)));
process.on('SIGTERM', () => shutdownAll().then(() => process.exit(0)));
