import { useEffect, useState } from "react";
import type { HealthResult, NodeInput, NodePublic } from "../electron-api";

interface Props {
  nodes: NodePublic[];
  activeId: string | null;
  // null = open in list (or add) mode; an id = open directly in edit mode.
  editNodeId: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
  onSave: (input: NodeInput) => void | Promise<void>;
  onDelete: (id: string) => void | Promise<void>;
  onTest: (input: NodeInput) => Promise<HealthResult>;
}

export function NodeManagerModal(props: Props) {
  const { nodes, activeId, editNodeId, onClose, onSelect, onSave, onDelete, onTest } = props;

  const [view, setView] = useState<"list" | "form">(editNodeId ? "form" : "list");
  const [editing, setEditing] = useState<NodePublic | null>(
    editNodeId ? nodes.find((n) => n.id === editNodeId) || null : null
  );
  const [confirmId, setConfirmId] = useState<string | null>(null);

  // Form fields.
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [authMode, setAuthMode] = useState("");
  const [secret, setSecret] = useState("");
  const [remark, setRemark] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<HealthResult | null>(null);

  // Prefill the form whenever we enter edit mode for a node.
  useEffect(() => {
    if (editing) {
      setName(editing.name ?? "");
      setUrl(editing.url ?? "");
      setAuthMode(editing.auth_mode ?? "");
      setSecret("");
      setRemark(editing.remark ?? "");
    } else {
      setName("");
      setUrl("");
      setAuthMode("");
      setSecret("");
      setRemark("");
    }
    setTestResult(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const openAdd = () => {
    setEditing(null);
    setView("form");
  };
  const openEdit = (n: NodePublic) => {
    setEditing(n);
    setView("form");
  };
  const backToList = () => {
    setView("list");
    setEditing(null);
    setConfirmId(null);
  };

  const buildInput = (): NodeInput => ({
    id: editing?.id,
    name: name.trim(),
    url: url.trim(),
    auth_mode: authMode,
    secret: authMode === "" ? "" : secret,
    remark: remark.trim() || undefined,
  });

  const handleTestClick = async () => {
    if (!name.trim() || !url.trim()) {
      setTestResult({
        ok: false,
        latency_ms: null,
        version: null,
        error: "请填写名称和地址",
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await onTest(buildInput()));
    } catch (e) {
      setTestResult({ ok: false, latency_ms: null, version: null, error: String(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveClick = () => {
    if (!name.trim() || !url.trim()) {
      setTestResult({
        ok: false,
        latency_ms: null,
        version: null,
        error: "名称和地址不能为空",
      });
      return;
    }
    onSave(buildInput());
    // The parent closes the modal (and switches if this is a new node).
  };

  const handleDeleteClick = async (id: string) => {
    await onDelete(id);
    setConfirmId(null);
    // Stay on the list; the parent's node state update re-renders us via props.
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal nm-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          {view === "form" ? (editing ? "编辑节点" : "添加节点") : "节点管理"}
          <button className="nm-x" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        {view === "list" ? (
          <>
            <ul className="nm-list">
              {nodes.length === 0 && <li className="nm-empty">尚未配置节点</li>}
              {nodes.map((n) => (
                <li
                  key={n.id}
                  className={n.id === activeId ? "nm-row active" : "nm-row"}
                >
                  <div
                    className="nm-info"
                    onClick={() => {
                      onSelect(n.id);
                      onClose();
                    }}
                    title="点击切换到该节点"
                  >
                    <span className="nm-name">{n.name || n.url}</span>
                    <span className="nm-url">{n.url}</span>
                  </div>
                  {n.id === activeId && <span className="nm-badge">当前</span>}
                  <div className="nm-actions" onClick={(e) => e.stopPropagation()}>
                    <button className="nm-btn" onClick={() => { onSelect(n.id); onClose(); }}>
                      切换
                    </button>
                    <button className="nm-btn" onClick={() => openEdit(n)}>
                      编辑
                    </button>
                    {confirmId === n.id ? (
                      <>
                        <button
                          className="nm-btn danger"
                          onClick={() => handleDeleteClick(n.id)}
                        >
                          确认
                        </button>
                        <button className="nm-btn" onClick={() => setConfirmId(null)}>
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        className="nm-btn danger"
                        onClick={() => setConfirmId(n.id)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="modal-actions">
              <button className="btn" onClick={onClose}>
                关闭
              </button>
              <div className="spacer" />
              <button className="btn primary" onClick={openAdd}>
                添加节点
              </button>
            </div>
          </>
        ) : (
          <>
            <label className="field">
              <span>名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：家庭服务器"
              />
            </label>
            <label className="field">
              <span>地址</span>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://192.168.1.10:6806"
              />
            </label>
            <label className="field">
              <span>认证方式</span>
              <select value={authMode} onChange={(e) => setAuthMode(e.target.value)}>
                <option value="">无（开放访问）</option>
                <option value="token">API Token（推荐，自动解锁）</option>
                <option value="authCode">访问授权码</option>
              </select>
            </label>
            {authMode !== "" && (
              <label className="field">
                <span>{authMode === "token" ? "API Token" : "访问授权码"}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={editing?.has_secret ? "（留空则保留原凭证）" : ""}
                />
              </label>
            )}
            <label className="field">
              <span>备注</span>
              <input
                value={remark}
                onChange={(e) => setRemark(e.target.value)}
                placeholder="可选"
              />
            </label>
            {testResult && (
              <div className={testResult.ok ? "test-result ok" : "test-result err"}>
                {testResult.ok
                  ? `连接成功 · 延迟 ${testResult.latency_ms}ms · 版本 ${testResult.version}`
                  : `连接失败：${testResult.error}`}
              </div>
            )}
            <div className="modal-actions">
              <button className="btn" onClick={handleTestClick} disabled={testing}>
                {testing ? "测试中…" : "测试连接"}
              </button>
              <button className="btn" onClick={backToList}>
                返回
              </button>
              <div className="spacer" />
              <button className="btn primary" onClick={handleSaveClick}>
                保存
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
