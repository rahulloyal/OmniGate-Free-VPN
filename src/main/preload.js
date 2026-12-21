'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vpnApi', {
  getInitialState: () => ipcRenderer.invoke('vpn:get-initial-state'),
  refreshCountries: () => ipcRenderer.invoke('vpn:refresh-countries'),
  getCountryNodes: (code, engineFilter) => ipcRenderer.invoke('vpn:get-country-nodes', code, engineFilter),
  connect: (opts) => ipcRenderer.invoke('vpn:connect', opts),
  disconnect: () => ipcRenderer.invoke('vpn:disconnect'),
  switchNode: (nodeId) => ipcRenderer.invoke('vpn:switch-node', nodeId),
  checkIpNow: () => ipcRenderer.invoke('vpn:check-ip'),
  importCustom: (rawText, countryCode) => ipcRenderer.invoke('vpn:import-custom', rawText, countryCode),
  removeCustomNode: (nodeId) => ipcRenderer.invoke('vpn:remove-custom', nodeId),
  updateSettings: (partial) => ipcRenderer.invoke('vpn:update-settings', partial),
  clearLogs: () => ipcRenderer.invoke('vpn:clear-logs'),
  windowMinimize: () => ipcRenderer.invoke('win:minimize'),
  windowClose: () => ipcRenderer.invoke('win:close'),

  onStatus: (cb) => {
    const handler = (_evt, payload) => cb(payload);
    ipcRenderer.on('vpn:status', handler);
    return () => ipcRenderer.removeListener('vpn:status', handler);
  },
  onTraffic: (cb) => {
    const handler = (_evt, payload) => cb(payload);
    ipcRenderer.on('vpn:traffic', handler);
    return () => ipcRenderer.removeListener('vpn:traffic', handler);
  },
  onLog: (cb) => {
    const handler = (_evt, line) => cb(line);
    ipcRenderer.on('vpn:log', handler);
    return () => ipcRenderer.removeListener('vpn:log', handler);
  },
});
