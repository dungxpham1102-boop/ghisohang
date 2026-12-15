'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ElectronApp', {
  isElectron: true,
  platform: process.platform,
  storeRead: () => ipcRenderer.invoke('electron:store-read'),
  storeWrite: (snapshot) => ipcRenderer.invoke('electron:store-write', snapshot),
  saveFile: (filename, data) => ipcRenderer.invoke('electron:save-file', { filename, data }),
  openExternal: (url) => ipcRenderer.invoke('electron:open-external', url),
  getPrinters: () => ipcRenderer.invoke('electron:get-printers'),
  printHtml: (opts) => ipcRenderer.invoke('electron:print-html', opts),
  printPreview: (opts) => ipcRenderer.invoke('electron:print-preview', opts),
  printLanEscPos: (opts) => ipcRenderer.invoke('electron:print-lan-escpos', opts),
  printUsbRawEscPos: (opts) => ipcRenderer.invoke('electron:print-usb-raw-escpos', opts),
  openCashDrawer: (opts) => ipcRenderer.invoke('electron:open-cash-drawer', opts),
  checkAppUpdate: () => ipcRenderer.invoke('electron:check-app-update'),
  applyHotUpdate: () => ipcRenderer.invoke('electron:apply-hot-update'),
  reloadAppWindow: () => ipcRenderer.invoke('electron:reload-app-window'),
  confirmUpdateBoot: () => ipcRenderer.invoke('electron:confirm-update-boot'),
});
