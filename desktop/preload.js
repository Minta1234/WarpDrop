'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('warpdropDesktop', {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke('warpdrop:get-version'),
  getPublicStatus: () => ipcRenderer.invoke('warpdrop:get-public-status'),
  checkForUpdates: () => ipcRenderer.invoke('warpdrop:check-updates'),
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
  }
});
