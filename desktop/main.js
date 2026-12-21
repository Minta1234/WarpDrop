'use strict';

const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

const TARGET_URL = process.env.WARPDROP_URL || '';
let mainWindow = null;

function startLocalServerIfNeeded() {
  if (TARGET_URL) return TARGET_URL;
  process.env.PORT = process.env.PORT || '3000';
  require(path.join(__dirname, '..', 'server.js'));
  return `http://127.0.0.1:${process.env.PORT}`;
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
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadURL(url);
  mainWindow.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    shell.openExternal(openUrl);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  const url = startLocalServerIfNeeded();
  setTimeout(() => createWindow(url), TARGET_URL ? 0 : 250);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(url);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
