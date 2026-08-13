import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  onSwitchNode,
  onOpenNodeManager,
  onOpenRecent,
  onDeleteNode,
  onOpenSwitchPalette,
  onReloadFrame,
  copyText,
  type NodeInput,
  type NodePublic,
  type RecentDoc,
} from "./electron-api";
import { SwitchPalette } from "./components/SwitchPalette";
import { NodeManagerModal } from "./components/NodeManagerModal";
import { RecentDocsPanel } from "./components/RecentDocsPanel";

export default function App() {
  const [nodes, setNodes] = useState<NodePublic[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [proxyBase, setProxyBase] = useState<string>("");
  const [iframeSrc, setIframeSrc] = useState<string>("");
  const [recentDocs, setRecentDocs] = useState<RecentDoc[]>([]);
  const [showRecent, setShowRecent] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [nodeManagerOpen, setNodeManagerOpen] = useState(false);
  const [nodeManagerEditId, setNodeManagerEditId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const proxyBaseRef = useRef(proxyBase);
  proxyBaseRef.current = proxyBase;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  }, []);

  // Force a fresh load of the SiYuan UI from the loopback proxy.
  const reloadFrame = useCallback(() => {
    const base = proxyBaseRef.current;
    if (base) setIframeSrc(`${base}/?_=${Date.now()}`);
  }, []);

  const refreshNodes = useCallback(async () => {
    const list = await api.listNodes();
    setNodes(list);
    return list;
  }, []);

  const fetchRecent = useCallback(async () => {
    try {
      setRecentDocs(await api.recentDocs());
    } catch {
      /* not connected / no active node */
    }
  }, []);

  const selectNode = useCallback(
    async (id: string) => {
      try {
        await api.setActiveNode(id);
        setActiveId(id);
        setShowPalette(false);
        reloadFrame();
        await fetchRecent();
        await api.refreshTray();
      } catch (e) {
        showToast(`切换失败: ${String(e)}`);
      }
    },
    [reloadFrame, fetchRecent, showToast]
  );

  // Node management is opened from SiYuan's left-dock icon (injected) or the
  // system tray. editNodeId selects a node to edit; null means the "add" form.
  const openNodeManager = useCallback((editNodeId: string | null = null) => {
    setNodeManagerEditId(editNodeId);
    setNodeManagerOpen(true);
  }, []);

  // "切换节点" pressed inside the SiYuan iframe (the proxy's connection-failure
  // page). With several nodes the quick switcher is the fastest path; with one
  // or none there is nothing to switch to, so open node management instead so
  // the user can add a node or fix the address of the one that is offline.
  const openSwitcher = useCallback(() => {
    if (nodes.length > 1) setShowPalette(true);
    else openNodeManager(null);
  }, [nodes.length, openNodeManager]);

  const toggleRecent = async () => {
    if (!showRecent) await fetchRecent();
    setShowRecent((v) => !v);
  };

  const handleDeleteNode = async (id: string) => {
    await api.deleteNode(id);
    await refreshNodes();
    await api.refreshTray();
    if (activeId === id) {
      setActiveId(null);
      setIframeSrc("");
    }
    showToast("节点已删除");
  };

  const handleSaveNode = async (input: NodeInput) => {
    const saved = await api.upsertNode(input);
    await refreshNodes();
    await api.refreshTray();
    setNodeManagerOpen(false);
    showToast(input.id ? "节点已更新" : "节点已添加");
    if (!input.id) {
      await selectNode(saved.id);
    }
  };

  const handleTest = (input: NodeInput) => api.testNodeConnection(input);

  // Initial bootstrap.
  useEffect(() => {
    (async () => {
      try {
        const base = await api.getProxyBase();
        setProxyBase(base);
        proxyBaseRef.current = base;
        const [active] = await Promise.all([api.getActiveNodeId(), refreshNodes()]);
        setActiveId(active);
        if (active) {
          reloadFrame();
          await fetchRecent();
        }
      } catch (e) {
        showToast(`初始化失败: ${String(e)}`);
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // React to tray-driven node switches.
  useEffect(() => {
    const un = onSwitchNode((id) => {
      setActiveId(id);
      reloadFrame();
      refreshNodes();
      fetchRecent();
    });
    return () => {
      un.then((fn) => fn()).catch(() => {});
    };
  }, [reloadFrame, refreshNodes, fetchRecent]);

  // React to tray menu / dock-icon actions that open the node manager.
  useEffect(() => {
    const offs = [
      onOpenNodeManager((nodeId) => openNodeManager(nodeId ?? null)),
      onOpenRecent(() => toggleRecent()),
      onDeleteNode((id) => handleDeleteNode(id)),
    ];
    return () => {
      offs.forEach((p) => p.then((fn) => fn()).catch(() => {}));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toggleRecent, handleDeleteNode, openNodeManager]);

  // Actions requested from *inside* the SiYuan iframe — currently the proxy's
  // connection-failure interstitial (electron/status-page.cjs). Its buttons
  // cannot reach this window directly, so they go through the main process.
  useEffect(() => {
    const offs = [
      onOpenSwitchPalette(() => openSwitcher()),
      onReloadFrame(() => reloadFrame()),
    ];
    // Fallback route: if that frame ever runs without Node access it posts a
    // message to the wrapper instead of using ipcRenderer.
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { __siyuanDesktop?: string; arg?: unknown } | null;
      const channel = data && data.__siyuanDesktop;
      if (!channel) return;
      if (channel === "reload_frame") reloadFrame();
      else if (channel === "open_switch_palette") openSwitcher();
      else if (channel === "open_node_manager") {
        openNodeManager(typeof data?.arg === "string" ? data.arg : null);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      offs.forEach((p) => p.then((fn) => fn()).catch(() => {}));
    };
  }, [openSwitcher, reloadFrame, openNodeManager]);

  // Global Cmd/Ctrl+K to open the switch palette.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  return (
    <div className="app">
      <div className="body">
        <main className="content">
          {loading && <div className="placeholder">正在初始化…</div>}
          {!loading && !activeId && (
            <div className="placeholder">
              <p>尚未选择思源节点</p>
              <button className="primary" onClick={() => openNodeManager(null)}>
                添加第一个节点
              </button>
            </div>
          )}
          {activeId &&
            (iframeSrc ? (
              <iframe key={iframeSrc} src={iframeSrc} title="SiYuan" className="siyuan-frame" />
            ) : (
              <div className="placeholder">正在连接…</div>
            ))}
        </main>
      </div>

      {showRecent && (
        <RecentDocsPanel
          docs={recentDocs}
          onClose={() => setShowRecent(false)}
          onCopy={(id) => {
            copyText(id).then(
              () => showToast("已复制文档 ID"),
              () => showToast("复制失败")
            );
          }}
        />
      )}

      {showPalette && (
        <SwitchPalette
          nodes={nodes}
          activeId={activeId}
          onClose={() => setShowPalette(false)}
          onSelect={(id) => selectNode(id)}
        />
      )}

      {nodeManagerOpen && (
        <NodeManagerModal
          nodes={nodes}
          activeId={activeId}
          editNodeId={nodeManagerEditId}
          onClose={() => setNodeManagerOpen(false)}
          onSelect={(id) => {
            selectNode(id);
            setNodeManagerOpen(false);
          }}
          onSave={handleSaveNode}
          onDelete={handleDeleteNode}
          onTest={handleTest}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
