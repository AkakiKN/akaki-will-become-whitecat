'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('orbitDesktop', {
  chooseFolder: (client, current) => ipcRenderer.invoke('orbit:choose-folder', client, current),
});
