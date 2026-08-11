import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  onSwitchNode,
  copyText,
  windowAction,
  platform,
  useSiyuanTitlebar,
  type HealthResult,
  type NodeInput,
  type NodePublic,
  type RecentDoc,
} from "./electron-api";
import { NodeSidebar } from "./components/NodeSidebar";
import { SwitchPalette } from "./components/SwitchPalette";
import { SettingsModal } from "./components/SettingsModal";
import { RecentDocsPanel } from "./components/RecentDocsPanel";

export default function App() {
  const [nodes, setNodes] = useState<NodePublic[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [proxyBase, setProxyBase] = useState<string>("");
  const [iframeSrc, setIframeSrc] = useState<string>("");
  const [health, setHealth] = useState<Record<string, HealthResult>>({});
  const [recentDocs, setRecentDocs] = useState<RecentDoc[]>([]);
  const [showRecent, setShowRecent] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [settingsNode, setSettingsNode] = useState<NodePublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autostart, setAutostart] = useState(false);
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

  const refreshHealth = useCallback(async (list: NodePublic[]) => {
    const results = await Promise.all(
      list.map(async (n) => {
        try {
          const r = await api.healthNode(n.id);
          return [n.id, r] as const;
        } catch (e) {
          return [
            n.id,
            { ok: false, latency_ms: null, version: null, error: String(e) } as HealthResult,
          ] as const;
        }
      })
    );
    setHealth(Object.fromEntries(results));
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

  // Initial bootstrap.
  useEffect(() => {
    (async () => {
      try {
        const base = await api.getProxyBase();
        setProxyBase(base);
        proxyBaseRef.current = base;
        const [active, list] = await Promise.all([api.getActiveNodeId(), refreshNodes()]);
        setActiveId(active);
        await refreshHealth(list);
        if (active) {
          reloadFrame();
          await fetchRecent();
        }
        try {
          setAutostart(await api.getAutostart());
        } catch {
          /* ignore */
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

  const openSettings = (node: NodePublic | null) => {
    setSettingsNode(node);
    setSettingsOpen(true);
  };

  const handleSaveNode = async (input: NodeInput) => {
    const saved = await api.upsertNode(input);
    await refreshNodes();
    setSettingsOpen(false);
    showToast(input.id ? "节点已更新" : "节点已添加");
    if (!input.id) {
      await selectNode(saved.id);
    }
  };

  const handleDeleteNode = async (id: string) => {
    await api.deleteNode(id);
    await refreshNodes();
    if (activeId === id) {
      setActiveId(null);
      setIframeSrc("");
    }
    showToast("节点已删除");
  };

  const handleTest = (input: NodeInput) => api.testNodeConnection(input);

  const toggleRecent = async () => {
    if (!showRecent) await fetchRecent();
    setShowRecent((v) => !v);
  };

  const activeNode = nodes.find((n) => n.id === activeId) || null;

  return (
    <div className="app">
      {!useSiyuanTitlebar && (
        <div className="titlebar">
          <span className="titlebar-title">SiYuan Desktop</span>
          <span className="titlebar-sub">
            {activeNode ? activeNode.name : "未选择节点"}
          </span>
          <div className="titlebar-actions">
            {platform !== "darwin" && (
              <>
                <button
                  className="tb-btn win-btn"
                  onClick={() => windowAction("minimize")}
                  title="最小化"
                >
                  —
                </button>
                <button
                  className="tb-btn win-btn"
                  onClick={() => windowAction("close")}
                  title="关闭到托盘"
                >
                  ×
                </button>
              </>
            )}
            <button className="tb-btn" onClick={toggleRecent} title="最近文档">
              文档
            </button>
            <button className="tb-btn" onClick={() => openSettings(null)} title="添加节点">
              ＋
            </button>
            <button
              className="tb-btn"
              onClick={() => setShowPalette(true)}
              title="切换节点 (Cmd/Ctrl+K)"
            >
              切换
            </button>
          </div>
        </div>
      )}

      <div className="body">
        <NodeSidebar
          nodes={nodes}
          activeId={activeId}
          health={health}
          onSelect={selectNode}
          onAdd={() => openSettings(null)}
          onEdit={openSettings}
          onDelete={handleDeleteNode}
          onToggleRecent={toggleRecent}
          autostart={autostart}
          onToggleAutostart={async (v) => {
            try {
              await api.setAutostart(v);
              setAutostart(v);
            } catch (e) {
              showToast(`开机自启设置失败: ${String(e)}`);
            }
          }}
        />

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
