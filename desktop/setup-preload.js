'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  createAdmin: (payload) => ipcRenderer.invoke('desktop:create-admin', payload),
  closeSetup: () => ipcRenderer.send('desktop:close-setup'),
});
