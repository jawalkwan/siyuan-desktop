// Preload: exposes a narrow, typed surface on `window.electronAPI`.
//
// The wrapper window runs with `contextIsolation: false` (mirroring SiYuan's
// own desktop build, required so the kernel UI's subframe can `require` Node).
// Because context isolation is OFF, the preload SHARES the page's JS context,
// so we assign `window.electronAPI` directly. Do NOT use
// `contextBridge.exposeInMainWorld` here — under `contextIsolation: false` it
// does NOT bind to the page world, which leaves `window.electronAPI` undefined
// and makes the renderer throw "Electron API 不可用". The preload stays
// privileged and may still `require("electron")`.
const { ipcRenderer } = require("electron");

console.log("[siyuan-desktop][preload] platform =", process.platform,
  "| exposed electronAPI.platform =", process.platform);

window.electronAPI = {
  platform: process.platform,
  invoke: (cmd, args) => ipcRenderer.invoke(cmd, args),
  onSwitchNode: (cb) => {
    const listener = (_e, id) => cb(id);
    ipcRenderer.on("switch-node", listener);
    return () => ipcRenderer.removeListener("switch-node", listener);
  },
  copyText: (text) => ipcRenderer.invoke("copy_text", text),
  onOpenNodeManager: (cb) => {
    const listener = (_e, nodeId) => cb(nodeId == null ? null : nodeId);
    ipcRenderer.on("open-node-manager", listener);
    return () => ipcRenderer.removeListener("open-node-manager", listener);
  },
  onOpenRecent: (cb) => {
    const listener = () => cb();
    ipcRenderer.on("open-recent", listener);
    return () => ipcRenderer.removeListener("open-recent", listener);
  },
  onDeleteNode: (cb) => {
    const listener = (_e, id) => cb(id);
    ipcRenderer.on("delete-node", listener);
    return () => ipcRenderer.removeListener("delete-node", listener);
  },
  // Pushed by main when the SiYuan iframe (dock item or the connection-failure
  // interstitial) asks for the node switcher / a fresh iframe load.
  onOpenSwitchPalette: (cb) => {
    const listener = () => cb();
    ipcRenderer.on("open-switch-palette", listener);
    return () => ipcRenderer.removeListener("open-switch-palette", listener);
  },
  onReloadFrame: (cb) => {
    const listener = () => cb();
    ipcRenderer.on("reload-frame", listener);
    return () => ipcRenderer.removeListener("reload-frame", listener);
  },
};
