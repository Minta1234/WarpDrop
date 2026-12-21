'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('warpdropDesktop', {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke('warpdrop:get-version'),
  getMode: () => ipcRenderer.invoke('warpdrop:get-mode'),
  switchMode: (mode) => ipcRenderer.invoke('warpdrop:switch-mode', mode),
  setMode: (mode) => ipcRenderer.invoke('warpdrop:switch-mode', mode),
  getPublicStatus: () => ipcRenderer.invoke('warpdrop:get-public-status'),
  retryTunnel: () => ipcRenderer.invoke('warpdrop:retry-tunnel'),
  checkForUpdates: () => ipcRenderer.invoke('warpdrop:check-updates'),
  downloadAndInstallUpdate: (url) => ipcRenderer.invoke('warpdrop:download-install-update', url),
  openExternal: (url) => ipcRenderer.invoke('warpdrop:open-external', url),
  onPublicStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('warpdrop:public-status', listener);
    return () => ipcRenderer.removeListener('warpdrop:public-status', listener);
  },
  onUpdateAvailable: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('warpdrop:update-available', listener);
    return () => ipcRenderer.removeListener('warpdrop:update-available', listener);
  },
  onUpdateProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('warpdrop:update-progress', listener);
    return () => ipcRenderer.removeListener('warpdrop:update-progress', listener);
  }
});
