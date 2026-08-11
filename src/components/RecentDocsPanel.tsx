import type { RecentDoc } from "../electron-api";

interface Props {
  docs: RecentDoc[];
  onClose: () => void;
  onCopy: (id: string) => void;
}

export function RecentDocsPanel(props: Props) {
  const { docs, onClose, onCopy } = props;
  return (
    <div className="recent-panel">
      <div className="recent-header">
        <span>最近文档</span>
        <button className="mini" onClick={onClose}>
          ✕
        </button>
      </div>
      <ul className="recent-list">
        {docs.length === 0 && <li className="empty">暂无最近文档</li>}
        {docs.map((d) => (
          <li
            key={d.id}
            className="recent-item"
            onClick={() => onCopy(d.id)}
            title={`点击复制文档 ID：${d.id}`}
          >
            <span className="recent-icon">{d.icon || "📄"}</span>
            <span className="recent-title">{d.title || "未命名"}</span>
          </li>
        ))}
      </ul>
      <div className="recent-hint">点击复制文档 ID</div>
    </div>
  );
}
