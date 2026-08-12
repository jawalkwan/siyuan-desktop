import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  onSwitchNode,
  onOpenSettings,
  onOpenRecent,
  onDeleteNode,
  copyText,
  type NodeInput,
  type NodePublic,
  type RecentDoc,
} from "./electron-api";
import { SwitchPalette } from "./components/SwitchPalette";
import { SettingsModal } from "./components/SettingsModal";
import { RecentDocsPanel } from "./components/RecentDocsPanel";

export default function App() {
  const [nodes, setNodes] = useState<NodePublic[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [proxyBase, setProxyBase] = useState<string>("");
  const [iframeSrc, setIframeSrc] = useState<string>("");
  const [recentDocs, setRecentDocs] = useState<RecentDoc[]>([]);
  const [showRecent, setShowRecent] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [settingsNode, setSettingsNode] = useState<NodePublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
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

  // The wrapper no longer draws any chrome — node management lives in the
  // system tray. These handlers open the matching overlay so the renderer
  // stays the single source of truth for node state.
  const openSettings = (node: NodePublic | null) => {
    setSettingsNode(node);
    setSettingsOpen(true);
  };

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
    setSettingsOpen(false);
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

  // React to tray menu actions (add/edit/delete node, open recent docs).
  useEffect(() => {
    const offs = [
      onOpenSettings((nodeId) => {
        const node = nodes.find((n) => n.id === nodeId) || null;
        openSettings(node);
      }),
      onOpenRecent(() => toggleRecent()),
      onDeleteNode((id) => handleDeleteNode(id)),
    ];
    return () => {
      offs.forEach((p) => p.then((fn) => fn()).catch(() => {}));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, toggleRecent, handleDeleteNode, openSettings]);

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
              <button className="primary" onClick={() => openSettings(null)}>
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

      {settingsOpen && (
        <SettingsModal
          node={settingsNode}
          onClose={() => setSettingsOpen(false)}
          onSave={handleSaveNode}
          onTest={handleTest}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
