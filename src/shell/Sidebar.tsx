import { useEffect, useMemo, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];

interface Entry {
  name: string;
  type: string;
  size?: number;
}

interface TreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children: TreeNode[];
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

function buildTree(entries: Entry[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', type: 'dir', children: [] };
  const dirs = new Map<string, TreeNode>([['', root]]);
  for (const entry of entries) {
    if (!entry.name) continue;
    const parts = entry.name.split('/').filter(Boolean);
    if (parts.length === 0 || parts.includes('.git')) continue;
    if (entry.type !== 'dir' && parts.length === 1 && ROOT_FILES.includes(parts[0])) continue;
    let parent = root;
    for (let i = 0; i < parts.length; i += 1) {
      const isLast = i === parts.length - 1;
      const path = parts.slice(0, i + 1).join('/');
      if (!isLast || entry.type === 'dir') {
        let node = dirs.get(path);
        if (!node) {
          node = { name: parts[i], path, type: 'dir', children: [] };
          dirs.set(path, node);
          parent.children.push(node);
        }
        parent = node;
      } else {
        parent.children.push({ name: parts[i], path, type: 'file', children: [] });
      }
    }
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
    );
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(root.children);
  return root.children;
}

interface TreeListProps {
  nodes: TreeNode[];
  depth: number;
  expanded: Set<string>;
  activeFile: string | null;
  onToggle: (path: string) => void;
  onOpenFile: (path: string) => void;
}

function TreeList({ nodes, depth, expanded, activeFile, onToggle, onOpenFile }: TreeListProps) {
  return (
    <div role="group">
      {nodes.map((node) =>
        node.type === 'dir' ? (
          <div key={node.path}>
            <button
              type="button"
              className="sidebar-item sidebar-dir"
              style={{ paddingLeft: 8 + depth * 12 }}
              aria-expanded={expanded.has(node.path)}
              title={node.path}
              onClick={() => onToggle(node.path)}
            >
              <span className="sidebar-arrow" aria-hidden="true">
                {expanded.has(node.path) ? '▾' : '▸'}
              </span>
              {node.name}
            </button>
            {expanded.has(node.path) && node.children.length > 0 && (
              <TreeList
                nodes={node.children}
                depth={depth + 1}
                expanded={expanded}
                activeFile={activeFile}
                onToggle={onToggle}
                onOpenFile={onOpenFile}
              />
            )}
          </div>
        ) : (
          <button
            key={node.path}
            type="button"
            className={`sidebar-item sidebar-file${activeFile === node.path ? ' active' : ''}`}
            style={{ paddingLeft: 8 + depth * 12 }}
            title={node.path}
            onClick={() => onOpenFile(node.path)}
          >
            <span className="sidebar-arrow" aria-hidden="true" />
            {node.name}
          </button>
        ),
      )}
    </div>
  );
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
  const [entries, setEntries] = useState<Entry[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (!base || !workspaceDir) {
      setEntries([]);
      return;
    }
    let alive = true;
    void rpc<{ entries: Entry[] }>(base, 'user_list', { path: '.', recursive: true })
      .then((res) => {
        if (alive) setEntries(res.entries);
      })
      .catch((e) => {
        if (!alive) return;
        setEntries([]);
        onError(e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : String(e));
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, refreshKey, onError]);

  const tree = useMemo(() => buildTree(entries), [entries]);

  const toggle = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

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
              <span className="sidebar-title">文件树</span>
              <button
                type="button"
                className="sidebar-refresh"
                title="刷新文件树"
                onClick={() => setRefreshKey((k) => k + 1)}
              >
                ↻
              </button>
            </div>
            {tree.length === 0 && <div className="sidebar-empty">无文件</div>}
            {tree.length > 0 && (
              <TreeList
                nodes={tree}
                depth={0}
                expanded={expanded}
                activeFile={activeFile}
                onToggle={toggle}
                onOpenFile={onOpenFile}
              />
            )}
          </section>
        </>
      )}
    </aside>
  );
}
