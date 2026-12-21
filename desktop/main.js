'use strict';

const { app, BrowserWindow, shell, ipcMain } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { startServer, stopServer } = require(path.join(__dirname, '..', 'server.js'));

const EXTERNAL_URL = process.env.WARPDROP_URL || '';

let mainWindow = null;
let tunnelProc = null;
let isShuttingDown = false;
let localPort = 0;

let publicStatus = {
  state: 'starting', // 'starting' | 'downloading' | 'connecting' | 'ready' | 'fallback' | 'error'
  url: '',
  message: 'Starting server...'
};

function setPublicStatus(next) {
  publicStatus = { ...publicStatus, ...next };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('warpdrop:public-status', publicStatus);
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

function startSshFallback(port) {
  if (!commandExists('ssh')) {
    setPublicStatus({
      state: 'error',
      url: '',
      message: 'Public tunnel unavailable — LAN mode is still active.'
    });
    return;
  }

  setPublicStatus({
    state: 'fallback',
    message: 'Opening backup public link via localhost.run...'
  });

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
    const text = chunk.toString('utf8');
    const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.lhr\.life/);
    if (match) {
      setPublicStatus({
        state: 'ready',
        url: match[0],
        message: 'Public HTTPS link ready'
      });
    }
  };
  tunnelProc.stdout.on('data', onData);
  tunnelProc.stderr.on('data', onData);
  tunnelProc.on('exit', () => {
    if (!isShuttingDown && publicStatus.state !== 'ready') {
      setPublicStatus({
        state: 'error',
        url: '',
        message: 'Tunnel disconnected — LAN mode is still active.'
      });
    }
  });
}

async function startPublicTunnel(port) {
  try {
    const bin = await ensureCloudflared();
    if (isShuttingDown) return;

    setPublicStatus({
      state: 'connecting',
      message: 'Opening public HTTPS link...'
    });

    tunnelProc = spawn(
      bin,
      ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    const onOutput = (chunk) => {
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (match) {
        setPublicStatus({
          state: 'ready',
          url: match[0],
          message: 'Public HTTPS link ready'
        });
      }
    };

    tunnelProc.stdout.on('data', onOutput);
    tunnelProc.stderr.on('data', onOutput);
    tunnelProc.on('exit', () => {
      tunnelProc = null;
      if (!isShuttingDown) {
        setPublicStatus({
          state: 'error',
          url: '',
          message: 'Tunnel stopped — LAN mode is still active.'
        });
      }
    });
  } catch {
    if (!isShuttingDown) {
      startSshFallback(port);
    }
  }
}

async function shutdownAll() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  killTunnelProcess();
  await stopServer();
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 420,
    minHeight: 560,
    title: 'WarpDrop',
    backgroundColor: '#f6f6f4',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadURL(url);
  mainWindow.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    shell.openExternal(openUrl);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('warpdrop:public-status', publicStatus);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('warpdrop:get-public-status', () => publicStatus);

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

  let info;
  try {
    info = await startServer(Number(process.env.PORT) || 3000, '0.0.0.0');
  } catch {
    // Port 3000 busy — pick any free port automatically
    info = await startServer(0, '0.0.0.0');
  }
  localPort = info.port;

  createWindow(`http://127.0.0.1:${localPort}`);
  // Auto-open no-login public HTTPS tunnel in background
  startPublicTunnel(localPort);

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
