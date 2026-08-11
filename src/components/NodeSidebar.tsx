import type { HealthResult, NodePublic } from "../electron-api";

interface Props {
  nodes: NodePublic[];
  activeId: string | null;
  health: Record<string, HealthResult>;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onEdit: (node: NodePublic) => void;
  onDelete: (id: string) => void;
  onToggleRecent: () => void;
  autostart: boolean;
  onToggleAutostart: (v: boolean) => void;
}

export function NodeSidebar(props: Props) {
  const {
    nodes,
    activeId,
    health,
    onSelect,
    onAdd,
    onEdit,
    onDelete,
    onToggleRecent,
    autostart,
    onToggleAutostart,
  } = props;

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span>节点</span>
        <button className="icon-btn" onClick={onAdd} title="添加节点">
          ＋
        </button>
      </div>

      <ul className="node-list">
        {nodes.length === 0 && <li className="empty">暂无节点，点击 ＋ 添加</li>}
        {nodes.map((n) => {
          const h = health[n.id];
          const dot = !h ? "gray" : h.ok ? "green" : "red";
          const tip = !h
            ? "未知"
            : h.ok
            ? `延迟 ${h.latency_ms}ms · v${h.version}`
            : h.error || "异常";
          return (
            <li
              key={n.id}
              className={n.id === activeId ? "node active" : "node"}
              onClick={() => onSelect(n.id)}
            >
              <span className={`dot ${dot}`} title={tip} />
              <span className="node-text">
                <span className="node-name">{n.name}</span>
                <span className="node-url">{n.url}</span>
              </span>
              <span className="node-actions">
                <button
                  className="mini"
                  title="编辑"
                  onClick={(e) => {
                    e.stopPropagation();
                    onEdit(n);
                  }}
                >
                  ✎
                </button>
                <button
                  className="mini danger"
                  title="删除"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(n.id);
                  }}
                >
                  🗑
                </button>
              </span>
            </li>
          );
        })}
      </ul>

      <div className="sidebar-footer">
        <button className="sidebar-link" onClick={onToggleRecent}>
          最近文档
        </button>
        <label className="sidebar-link toggle">
          <input
            type="checkbox"
            checked={autostart}
            onChange={(e) => onToggleAutostart(e.target.checked)}
          />
          开机自启
        </label>
      </div>
    </aside>
  );
}
