import { useEffect, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];

interface Entry {
  name: string;
  type: string;
  size?: number;
}

interface Props {
  base: string | null;
  workspaceDir: string | null;
  subject: string | null;
  subjects: string[];
  activeFile: string | null;
  eventsOpen: boolean;
  onSelectSubject: (subject: string | null) => void;
  onOpenFile: (path: string) => void;
  onOpenEvents: () => void;
  onError: (message: string) => void;
}

export function Sidebar({
  base,
  workspaceDir,
  subject,
  subjects,
  activeFile,
  eventsOpen,
  onSelectSubject,
  onOpenFile,
  onOpenEvents,
  onError,
}: Props) {
  const [tree, setTree] = useState<Entry[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);

  const treeRoot = subject ?? '.';

  useEffect(() => {
    if (!base || !workspaceDir) {
      setTree([]);
      return;
    }
    let alive = true;
    void rpc<{ entries: Entry[] }>(base, 'fs_list', { path: treeRoot, recursive: true })
      .then((res) => {
        if (!alive) return;
        setTree(
          res.entries.filter((e) => {
            if (e.type !== 'file') return false;
            if (!subject && ROOT_FILES.includes(e.name)) return false;
            return true;
          }),
        );
      })
      .catch((e) => {
        if (!alive) return;
        setTree([]);
        onError(e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : String(e));
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, treeRoot, subject, refreshKey, onError]);

  return (
    <aside className="sidebar" aria-label="工作区导航">
      {!workspaceDir ? (
        <div className="sidebar-empty">选择工作区后显示科目与文件</div>
      ) : (
        <>
          <section className="sidebar-section">
            <div className="sidebar-title">根文件</div>
            {ROOT_FILES.map((name) => (
              <button
                key={name}
                type="button"
                className={`sidebar-item${activeFile === name ? ' active' : ''}`}
                onClick={() => onOpenFile(name)}
              >
                {name}
              </button>
            ))}
            <button
              type="button"
              className={`sidebar-item${eventsOpen ? ' active' : ''}`}
              title="查看当前科目或根事件（只读）"
              onClick={onOpenEvents}
            >
              事件（只读）
            </button>
          </section>

          <section className="sidebar-section">
            <div className="sidebar-title">科目</div>
            {subjects.length === 0 && <div className="sidebar-empty">暂无科目目录</div>}
            {subjects.map((s) => (
              <button
                key={s}
                type="button"
                className={`sidebar-item${subject === s ? ' active' : ''}`}
                onClick={() => onSelectSubject(s)}
              >
                {s}
              </button>
            ))}
          </section>

          <section className="sidebar-section sidebar-files">
            <div className="sidebar-title-row">
              <span className="sidebar-title">{subject ? `${subject} 文件` : '全部文件'}</span>
              <button
                type="button"
                className="sidebar-refresh"
                title="刷新文件树"
                onClick={() => setRefreshKey((k) => k + 1)}
              >
                ↻
              </button>
            </div>
            {subject && (
              <button
                type="button"
                className={`sidebar-item sidebar-structure${
                  activeFile === `${subject}/STRUCTURE.md` ? ' active' : ''
                }`}
                onClick={() => onOpenFile(`${subject}/STRUCTURE.md`)}
              >
                STRUCTURE.md（只读）
              </button>
            )}
            {tree.length === 0 && <div className="sidebar-empty">无文件</div>}
            {tree.map((entry) => {
              const full = subject ? `${subject}/${entry.name}` : entry.name;
              const depth = entry.name.split('/').length - 1;
              return (
                <button
                  key={full}
                  type="button"
                  className={`sidebar-item sidebar-file${activeFile === full ? ' active' : ''}`}
                  style={{ paddingLeft: 10 + depth * 12 }}
                  title={full}
                  onClick={() => onOpenFile(full)}
                >
                  {entry.name.split('/').at(-1)}
                </button>
              );
            })}
          </section>
        </>
      )}
    </aside>
  );
}
