import { useState } from "react";
import type { HealthResult, NodeInput, NodePublic } from "../electron-api";

interface Props {
  node: NodePublic | null;
  onClose: () => void;
  onSave: (input: NodeInput) => void | Promise<void>;
  onTest: (input: NodeInput) => Promise<HealthResult>;
}

export function SettingsModal(props: Props) {
  const { node, onClose, onSave, onTest } = props;
  const [name, setName] = useState(node?.name ?? "");
  const [url, setUrl] = useState(node?.url ?? "");
  const [authMode, setAuthMode] = useState<string>(node?.auth_mode ?? "");
  const [secret, setSecret] = useState("");
  const [remark, setRemark] = useState(node?.remark ?? "");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<HealthResult | null>(null);

  const isNew = !node;

  const buildInput = (): NodeInput => ({
    id: node?.id,
    name: name.trim(),
    url: url.trim(),
    auth_mode: authMode,
    secret: authMode === "" ? "" : secret,
    remark: remark.trim() || undefined,
  });

  const handleTest = async () => {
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

  const handleSave = () => {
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
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{isNew ? "添加节点" : "编辑节点"}</div>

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
              type={authMode === "authCode" ? "text" : "password"}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={node?.has_secret ? "（留空则保留原凭证）" : ""}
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
          <button className="btn" onClick={handleTest} disabled={testing}>
            {testing ? "测试中…" : "测试连接"}
          </button>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={handleSave}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
