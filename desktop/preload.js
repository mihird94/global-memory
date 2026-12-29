const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('brain', {
  platform: process.platform,
  devices: async (action, data = {}) => {
    const response = await ipcRenderer.invoke('brain:devices', action, data);
    if (response.error) throw new Error(response.error);
    return response;
  },
  request: async (action, params = {}, host = '') => {
    const response = await ipcRenderer.invoke('brain:request', host, action, params);
    if (response.error) throw new Error(response.error);
    return response.result;
  },
  copy: (value) => ipcRenderer.invoke('brain:copy', value),
  openLink: (value) => ipcRenderer.invoke('brain:link', value),
});
