// Bridge to the Electron main process. The preload (electron/preload.cjs)
// exposes `window.electronAPI`. We keep the same command surface that the
// React UI already calls, so App.tsx and the components are unchanged.
const w = window as any;

export const platform: string = w.electronAPI?.platform || "web";

function invoke<T = any>(cmd: string, args?: any): Promise<T> {
  if (!w.electronAPI) {
    return Promise.reject(
      new Error("Electron API 不可用（请通过 electron 启动应用）")
    );
  }
  return w.electronAPI.invoke(cmd, args);
}

export type AuthMode = "token" | "authCode" | "";

export interface NodePublic {
  id: string;
  name: string;
  url: string;
  auth_mode: string;
  has_secret: boolean;
  remark: string;
  order: number;
}

export interface NodeInput {
  id?: string;
  name: string;
  url: string;
  auth_mode: string;
  secret?: string;
  remark?: string;
}

export interface HealthResult {
  ok: boolean;
  latency_ms: number | null;
  version: string | null;
  error: string | null;
}

export interface RecentDoc {
  id: string;
  title: string;
  icon: string;
}

export const api = {
  listNodes: () => invoke<NodePublic[]>("list_nodes"),
  getActiveNodeId: () => invoke<string | null>("get_active_node_id"),
  // NOTE: pass the raw value (not { input } / { id } wrappers) — the Electron
  // preload forwards args positionally, so the main handler receives the value
  // directly as its second parameter. Wrapping here was the root cause of test
  // failures, broken echo, and inability to edit/delete nodes.
  upsertNode: (input: NodeInput) => invoke<NodePublic>("upsert_node", input),
  deleteNode: (id: string) => invoke<void>("delete_node", id),
  reorderNodes: (ids: string[]) => invoke<void>("reorder_nodes", ids),
  setActiveNode: (id: string) => invoke<void>("set_active_node", id),
  getProxyBase: () => invoke<string>("get_proxy_base"),
  testNodeConnection: (input: NodeInput) =>
    invoke<HealthResult>("test_node_connection", input),
  healthNode: (id: string) => invoke<HealthResult>("health_node", id),
  recentDocs: () => invoke<RecentDoc[]>("recent_docs"),
  refreshTray: () => invoke<void>("refresh_tray"),
  setAutostart: (enabled: boolean) => invoke<void>("set_autostart", enabled),
  getAutostart: () => invoke<boolean>("get_autostart"),
};

// The tray menu asks the main process to switch the node; main then pushes
// the "switch-node" event back to the renderer.
export function onSwitchNode(cb: (id: string) => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onSwitchNode(cb);
    resolve(() => off());
  });
}

// Tray menu → renderer overlays. The main process pushes these events; the
// renderer opens the matching UI (NodeManagerModal / RecentDocsPanel / delete).
export function onOpenNodeManager(cb: (nodeId: string | null) => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onOpenNodeManager(cb);
    resolve(() => off());
  });
}

export function onOpenRecent(cb: () => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onOpenRecent(cb);
    resolve(() => off());
  });
}

export function onDeleteNode(cb: (id: string) => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onDeleteNode(cb);
    resolve(() => off());
  });
}

// Pushed by main when the SiYuan iframe asks for the node switcher (the
// connection-failure page's "切换节点" button, or Cmd/Ctrl+K pressed inside it).
export function onOpenSwitchPalette(cb: () => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onOpenSwitchPalette(cb);
    resolve(() => off());
  });
}

// Pushed by main when the iframe asks for a clean reload (the "重新连接" button
// after the node came back online).
export function onReloadFrame(cb: () => void): Promise<() => void> {
  return new Promise((resolve) => {
    if (!w.electronAPI) {
      resolve(() => {});
      return;
    }
    const off = w.electronAPI.onReloadFrame(cb);
    resolve(() => off());
  });
}

export function copyText(text: string): Promise<void> {
  if (w.electronAPI?.copyText) return w.electronAPI.copyText(text);
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  return Promise.resolve();
}
