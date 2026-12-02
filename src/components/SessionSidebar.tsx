/** 会话侧栏：展示调查列表，将创建和切换操作交给父组件。 */

import type { Session } from '../../shared/types';

interface SessionSidebarProps {
  sessions: Session[];
  id: string | null;
  onNew: () => void;
  onSelect: (id: string) => void;
}

export function SessionSidebar({ sessions, id, onNew, onSelect }: SessionSidebarProps) {
  return (
    <aside>
      <div className="brand">
        ◈ RiskPilot<span>电力稽查助手</span>
      </div>
      <button className="new" onClick={onNew}>
        ＋ 新的调查
      </button>
      <div className="caption">调查记录</div>
      <nav>
        {sessions.map((s) => (
          <button
            key={s.id}
            className={s.id === id ? 'selected' : ''}
            onClick={() => onSelect(s.id)}
          >
            {s.title}
          </button>
        ))}
      </nav>
      <footer>
        本地 SQLite 存储
        <br />
        异常线索不等于违规结论
      </footer>
    </aside>
  );
}
