'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('warpdropDesktop', {
  isDesktop: true,
  getPublicStatus: () => ipcRenderer.invoke('warpdrop:get-public-status'),
  onPublicStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('warpdrop:public-status', listener);
    return () => ipcRenderer.removeListener('warpdrop:public-status', listener);
  }
});
