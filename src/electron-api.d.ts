// Type declarations for the Electron preload bridge (window.electronAPI).
interface ElectronAPI {
  platform: string;
  invoke: (cmd: string, args?: any) => Promise<any>;
  onSwitchNode: (cb: (id: string) => void) => () => void;
  windowAction: (action: "minimize" | "close") => Promise<void>;
  copyText: (text: string) => Promise<void>;
}

interface Window {
  electronAPI?: ElectronAPI;
}
