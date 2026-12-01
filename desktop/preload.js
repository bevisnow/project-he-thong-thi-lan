'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Cầu nối tối thiểu cho giao diện web LanExam (không mở Node cho renderer).
contextBridge.exposeInMainWorld('lanexamDesktop', {
  getInfo: () => ipcRenderer.invoke('desktop:info'),
});
