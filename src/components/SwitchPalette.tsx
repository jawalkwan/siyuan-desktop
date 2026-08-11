import { useEffect, useMemo, useState } from "react";
import type { NodePublic } from "../electron-api";

interface Props {
  nodes: NodePublic[];
  activeId: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
}

export function SwitchPalette(props: Props) {
  const { nodes, activeId, onClose, onSelect } = props;
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return nodes;
    return nodes.filter(
      (n) => n.name.toLowerCase().includes(s) || n.url.toLowerCase().includes(s)
    );
  }, [q, nodes]);

  useEffect(() => setIdx(0), [q]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setIdx((i) => Math.min(i + 1, filtered.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setIdx((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const sel = filtered[idx];
        if (sel) onSelect(sel.id);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [filtered, idx, onClose, onSelect]);

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          className="palette-input"
          placeholder="搜索并切换到节点…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <ul className="palette-list">
          {filtered.map((n, i) => (
            <li
              key={n.id}
              className={i === idx ? "palette-item active" : "palette-item"}
              onMouseEnter={() => setIdx(i)}
              onClick={() => onSelect(n.id)}
            >
              <span className="palette-name">{n.name}</span>
              {n.id === activeId && <span className="palette-current">当前</span>}
              <span className="palette-url">{n.url}</span>
            </li>
          ))}
          {filtered.length === 0 && <li className="palette-empty">无匹配节点</li>}
        </ul>
        <div className="palette-hint">↑↓ 选择 · Enter 切换 · Esc 关闭</div>
      </div>
    </div>
  );
}
