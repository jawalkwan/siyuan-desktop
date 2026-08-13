// Type declarations for the Electron preload bridge (window.electronAPI).
interface ElectronAPI {
  platform: string;
  invoke: (cmd: string, args?: any) => Promise<any>;
  onSwitchNode: (cb: (id: string) => void) => () => void;
  onOpenNodeManager: (cb: (nodeId: string | null) => void) => () => void;
  onOpenRecent: (cb: () => void) => () => void;
  onDeleteNode: (cb: (id: string) => void) => () => void;
  onOpenSwitchPalette: (cb: () => void) => () => void;
  onReloadFrame: (cb: () => void) => () => void;
  copyText: (text: string) => Promise<void>;
}

interface Window {
  electronAPI?: ElectronAPI;
}
