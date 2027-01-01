import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';
import { KnowledgeGraph, type GraphEdge, type GraphNode } from './KnowledgeGraph';

interface KnowledgeLink {
  to: string;
  type?: string;
  label?: string;
  unresolved?: boolean;
}

interface KnowledgeBacklink {
  from: string;
  type?: string;
  label?: string;
}

interface KnowledgeItem {
  id: string;
  statement: string;
  detail: string | null;
  panel: string | null;
  detail_exists: boolean;
  panel_exists: boolean;
  tags: string[];
  links: KnowledgeLink[];
  backlinks: KnowledgeBacklink[];
  path: string[];
  parent: string | null;
  hierarchy_warnings: string[];
  created_at: string | null;
  updated_at: string | null;
}

interface KnowledgeGroup {
  subject: string | null;
  file: string;
  exists: boolean;
  items: KnowledgeItem[];
  skipped: number;
  invalid_paths: number;
  invalid_links: number;
  invalid_hierarchy: number;
}

interface ListResponse {
  all?: boolean;
  subject?: string | null;
  file?: string;
  exists?: boolean;
  items?: KnowledgeItem[];
  skipped?: number;
  invalid_paths?: number;
  invalid_links?: number;
  invalid_hierarchy?: number;
  groups?: KnowledgeGroup[];
}

interface Row extends KnowledgeItem {
  subject: string | null;
  key: string;
}

interface Props {
  base: string | null;
  workspaceDir: string | null;
  subject: string | null;
  refreshToken?: number;
  active: boolean;
  onOpenDetail: (path: string) => void;
  onOpenPanel: (path: string) => void;
  onAskAi: (subject: string | null, knowledge: { id: string; statement: string }) => void;
  onError?: (message: string) => void;
}

interface TreeItemNode {
  type: 'item';
  key: string;
  row: Row;
  children: TreeNode[];
}

interface TreeCatNode {
  type: 'cat';
  key: string;
  label: string;
  path: string[];
  children: TreeNode[];
}

type TreeNode = TreeItemNode | TreeCatNode;

interface TreeBuild {
  roots: TreeNode[];
  ancestors: Map<string, string[]>;
}

interface TreeEntry {
  group: KnowledgeGroup;
  full: TreeBuild;
  roots: TreeNode[];
  total: number;
  matchedCount: number;
}

const HIERARCHY_WARNING_LABELS: Record<string, string> = {
  path_invalid: 'path 无效已忽略',
  parent_invalid: 'parent 无效已忽略',
  parent_missing: 'parent 不存在，已降级顶层',
  parent_self: 'parent 自引用，已降级顶层',
  parent_cycle: 'parent 成环，已降级顶层',
};

function hierarchyWarningText(codes: string[]): string {
  return codes.map((code) => HIERARCHY_WARNING_LABELS[code] ?? code).join('；');
}

function rowKey(subject: string | null, id: string): string {
  return `${subject ?? ''}::${id}`;
}

function categoryKey(subject: string | null, segments: string[]): string {
  return `cat::${subject ?? ''}::${segments.join('\u001F')}`;
}

function subjectLabel(subject: string | null): string {
  return subject ?? '根（无科目）';
}

function normalizeItem(item: KnowledgeItem): KnowledgeItem {
  return {
    ...item,
    path: Array.isArray(item.path) ? item.path : [],
    parent: typeof item.parent === 'string' ? item.parent : null,
    hierarchy_warnings: Array.isArray(item.hierarchy_warnings) ? item.hierarchy_warnings : [],
  };
}

function normalizeGroups(res: ListResponse, currentSubject: string | null): KnowledgeGroup[] {
  if (res.all === true) {
    return (res.groups ?? []).map((group) => ({
      ...group,
      items: (group.items ?? []).map(normalizeItem),
      invalid_hierarchy: group.invalid_hierarchy ?? 0,
    }));
  }
  return [
    {
      subject: res.subject ?? currentSubject,
      file: res.file ?? 'KNOWLEDGE.jsonl',
      exists: res.exists === true,
      items: (res.items ?? []).map(normalizeItem),
      skipped: res.skipped ?? 0,
      invalid_paths: res.invalid_paths ?? 0,
      invalid_links: res.invalid_links ?? 0,
      invalid_hierarchy: res.invalid_hierarchy ?? 0,
    },
  ];
}

function buildTree(rows: Row[], subject: string | null): TreeBuild {
  const roots: TreeNode[] = [];
  const itemNodes = new Map<string, TreeItemNode>();
  const parentById = new Map<string, string | null>();
  for (const row of rows) {
    itemNodes.set(row.id, { type: 'item', key: row.key, row, children: [] });
    parentById.set(row.id, row.parent);
  }
  const categoryNodes = new Map<string, TreeCatNode>();
  const ancestors = new Map<string, string[]>();

  const createsCycle = (id: string, parentId: string): boolean => {
    let cursor: string | null | undefined = parentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === id) return true;
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = parentById.get(cursor) ?? null;
    }
    return false;
  };

  const placeUnderCategories = (node: TreeItemNode, segments: string[]): void => {
    let list = roots;
    const prefix: string[] = [];
    for (const segment of segments) {
      prefix.push(segment);
      const key = categoryKey(subject, prefix);
      let category = categoryNodes.get(key);
      if (!category) {
        category = { type: 'cat', key, label: segment, path: [...prefix], children: [] };
        categoryNodes.set(key, category);
        list.push(category);
      }
      list = category.children;
    }
    list.push(node);
  };

  for (const row of rows) {
    const node = itemNodes.get(row.id);
    if (!node) continue;
    const parentNode = row.parent && row.parent !== row.id ? itemNodes.get(row.parent) : undefined;
    if (parentNode && !createsCycle(row.id, row.parent as string)) {
      parentNode.children.push(node);
      continue;
    }
    placeUnderCategories(node, row.path);
  }

  const walk = (nodes: TreeNode[], trail: string[]): void => {
    for (const node of nodes) {
      if (node.type === 'item') {
        ancestors.set(node.key, trail);
        walk(node.children, [...trail, node.key]);
      } else {
        walk(node.children, [...trail, node.key]);
      }
    }
  };
  walk(roots, []);
  return { roots, ancestors };
}

function pruneTree(nodes: TreeNode[], matched: Set<string>): TreeNode[] {
  const kept: TreeNode[] = [];
  for (const node of nodes) {
    const children = pruneTree(node.children, matched);
    if (node.type === 'item') {
      if (matched.has(node.key) || children.length > 0) kept.push({ ...node, children });
    } else if (children.length > 0) {
      kept.push({ ...node, children });
    }
  }
  return kept;
}

export function KnowledgePage({
  base,
  workspaceDir,
  subject,
  refreshToken = 0,
  active,
  onOpenDetail,
  onOpenPanel,
  onAskAi,
  onError,
}: Props) {
  const [groups, setGroups] = useState<KnowledgeGroup[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allMode, setAllMode] = useState(false);
  const [view, setView] = useState<'tree' | 'list' | 'graph'>('tree');
  const [query, setQuery] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [refreshSeq, setRefreshSeq] = useState(0);

  useEffect(() => {
    if (!base || !workspaceDir || !active) return;
    let alive = true;
    setLoading(true);
    setError(null);
    const params = allMode ? { all: true } : subject ? { subject } : {};
    void rpc<ListResponse>(base, 'knowledge.list', params)
      .then((res) => {
        if (!alive) return;
        setGroups(normalizeGroups(res, subject));
        setLoaded(true);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        const message = e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
        setError(message);
        onError?.(message);
        setLoaded(true);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, subject, allMode, refreshToken, active, refreshSeq, onError]);

  const rows = useMemo<Row[]>(
    () =>
      groups.flatMap((group) =>
        group.items.map((item) => ({
          ...item,
          subject: group.subject,
          key: rowKey(group.subject, item.id),
        })),
      ),
    [groups],
  );

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) for (const tag of row.tags) set.add(tag);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const effectiveTag = allTags.includes(tagFilter) ? tagFilter : '';
  const hasFilter = query.trim().length > 0 || effectiveTag.length > 0;

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (effectiveTag && !row.tags.includes(effectiveTag)) return false;
      if (!q) return true;
      return (
        row.statement.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q) ||
        row.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [rows, query, effectiveTag]);

  const matchedKeys = useMemo(() => new Set(visibleRows.map((row) => row.key)), [visibleRows]);

  const visibleGroups = useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          rows: visibleRows.filter((row) => row.subject === group.subject),
        }))
        .filter((group) => group.rows.length > 0),
    [groups, visibleRows],
  );

  const treeEntries = useMemo<TreeEntry[]>(
    () =>
      groups
        .map((group) => {
          const groupRows = rows.filter((row) => row.subject === group.subject);
          const full = buildTree(groupRows, group.subject);
          return {
            group,
            full,
            roots: hasFilter ? pruneTree(full.roots, matchedKeys) : full.roots,
            total: groupRows.length,
            matchedCount: groupRows.filter((row) => matchedKeys.has(row.key)).length,
          };
        })
        .filter((entry) => entry.roots.length > 0),
    [groups, rows, hasFilter, matchedKeys],
  );

  const selectedRow = selectedKey ? (rows.find((row) => row.key === selectedKey) ?? null) : null;

  const graph = useMemo(() => {
    const byKey = new Map(visibleRows.map((row) => [row.key, row]));
    const nodes: GraphNode[] = visibleRows.map((row) => ({
      key: row.key,
      subject: row.subject,
      id: row.id,
      statement: row.statement,
    }));
    const ghosts = new Map<string, GraphNode>();
    const edges: GraphEdge[] = [];
    for (const row of visibleRows) {
      for (const link of row.links) {
        if (link.unresolved) {
          const key = `!ghost!${row.subject ?? ''}::${link.to}`;
          if (!ghosts.has(key)) {
            ghosts.set(key, {
              key,
              subject: row.subject,
              id: link.to,
              statement: `?${link.to}`,
              ghost: true,
            });
          }
          edges.push({ from: row.key, to: key, type: link.type, label: link.label, unresolved: true });
          continue;
        }
        const target = byKey.get(rowKey(row.subject, link.to));
        if (target && target.key !== row.key) {
          edges.push({ from: row.key, to: target.key, type: link.type, label: link.label, unresolved: false });
        }
      }
    }
    return { nodes: [...nodes, ...ghosts.values()], edges };
  }, [visibleRows]);

  const skippedTotal = groups.reduce((n, g) => n + g.skipped, 0);
  const invalidPathsTotal = groups.reduce((n, g) => n + g.invalid_paths, 0);
  const invalidLinksTotal = groups.reduce((n, g) => n + g.invalid_links, 0);
  const invalidHierarchyTotal = groups.reduce((n, g) => n + g.invalid_hierarchy, 0);
  const fileLabel = groups.length === 1 ? groups[0].file : 'KNOWLEDGE.jsonl';

  const toggleCollapsed = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAndScroll = (key: string, fromSubject: string | null) => {
    setSelectedKey(key);
    const ancestors = treeEntries.find((entry) => entry.group.subject === fromSubject)?.full.ancestors.get(key);
    if (ancestors && ancestors.length > 0) {
      setCollapsed((prev) => {
        if (!ancestors.some((a) => prev.has(a))) return prev;
        const next = new Set(prev);
        for (const a of ancestors) next.delete(a);
        return next;
      });
    }
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(key) : key.replace(/"/g, '\\"');
      const el = document.querySelector(`[data-row-key="${escaped}"]`);
      el?.scrollIntoView?.({ block: 'nearest' });
    });
  };

  const jumpTo = (fromSubject: string | null, id: string, unresolved?: boolean) => {
    if (unresolved) return;
    const target = rows.find((row) => row.subject === fromSubject && row.id === id);
    if (target) selectAndScroll(target.key, fromSubject);
  };

  const renderActions = (row: Row, scope: 'row' | 'detail') => (
    <div className="knowledge-actions">
      <button
        type="button"
        className="ws-secondary shell-small-btn"
        data-action="detail"
        disabled={!row.detail_exists || !row.detail}
        title={row.detail_exists && row.detail ? row.detail : '没有 detail 解释文件'}
        onClick={(ev) => {
          ev.stopPropagation();
          if (row.detail_exists && row.detail) onOpenDetail(row.detail);
        }}
      >
        查看解释
      </button>
      <button
        type="button"
        className="ws-secondary shell-small-btn"
        data-action="panel"
        disabled={!row.panel_exists || !row.panel}
        title={row.panel_exists && row.panel ? row.panel : '没有 panel 展示页'}
        onClick={(ev) => {
          ev.stopPropagation();
          if (row.panel_exists && row.panel) onOpenPanel(row.panel);
        }}
      >
        打开展示页
      </button>
      <button
        type="button"
        className="shell-small-btn"
        data-action="ask"
        data-scope={scope}
        onClick={(ev) => {
          ev.stopPropagation();
          onAskAi(row.subject, { id: row.id, statement: row.statement });
        }}
      >
        问 AI
      </button>
    </div>
  );

  const renderTreeNodes = (nodes: TreeNode[], filtering: boolean): ReactNode[] =>
    nodes.map((node) => {
      if (node.type === 'cat') {
        const expanded = filtering || !collapsed.has(node.key);
        return (
          <div key={node.key} className="knowledge-tree-node knowledge-tree-cat" data-cat-key={node.key}>
            <button
              type="button"
              className="knowledge-cat"
              data-cat-path={node.path.join('/')}
              aria-expanded={expanded}
              aria-label={`${node.label} 分类`}
              disabled={filtering}
              onClick={() => toggleCollapsed(node.key)}
            >
              <span className="knowledge-chevron" aria-hidden="true">
                {expanded ? '▾' : '▸'}
              </span>
              <span className="knowledge-cat-label">{node.label}</span>
            </button>
            {expanded && (
              <div className="knowledge-tree-children">{renderTreeNodes(node.children, filtering)}</div>
            )}
          </div>
        );
      }
      const hasChildren = node.children.length > 0;
      const expanded = filtering || !collapsed.has(node.key);
      const ancestor = filtering && !matchedKeys.has(node.key);
      return (
        <div key={node.key} className="knowledge-tree-node" data-tree-key={node.key}>
          {renderKnowledgeItem(node.row, {
            hasChildren,
            expanded,
            filtering,
            ancestor,
            onToggle: () => toggleCollapsed(node.key),
          })}
          {hasChildren && expanded && (
            <div className="knowledge-tree-children">{renderTreeNodes(node.children, filtering)}</div>
          )}
        </div>
      );
    });

  const renderKnowledgeItem = (
    row: Row,
    tree?: { hasChildren: boolean; expanded: boolean; filtering: boolean; ancestor: boolean; onToggle: () => void },
  ) => {
    const body = (
      <div className="knowledge-item-body">
        <p className="knowledge-statement">{row.statement}</p>
        <div className="knowledge-meta">
          <span className="knowledge-id">id: {row.id}</span>
          {row.tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="knowledge-tag"
              onClick={(ev) => {
                ev.stopPropagation();
                setTagFilter(tag);
              }}
            >
              {tag}
            </button>
          ))}
          {row.hierarchy_warnings.length > 0 && (
            <span
              className="knowledge-warn knowledge-hierarchy-warn"
              data-hierarchy-warnings={row.hierarchy_warnings.join(',')}
              title={hierarchyWarningText(row.hierarchy_warnings)}
            >
              {hierarchyWarningText(row.hierarchy_warnings)}
            </span>
          )}
          {row.detail && (
            <span className={`knowledge-file-note${row.detail_exists ? '' : ' missing'}`}>
              解释：{row.detail}
              {row.detail_exists ? '' : '（文件不存在）'}
            </span>
          )}
          {row.panel && (
            <span className={`knowledge-file-note${row.panel_exists ? '' : ' missing'}`}>
              面板：{row.panel}
              {row.panel_exists ? '' : '（文件不存在）'}
            </span>
          )}
        </div>
        {(row.links.length > 0 || row.backlinks.length > 0) && (
          <div className="knowledge-links">
            {row.links.length > 0 && (
              <div className="knowledge-link-row">
                <span className="knowledge-link-label">出链：</span>
                {row.links.map((link, i) => (
                  <button
                    key={`${link.to}-${i}`}
                    type="button"
                    className={`knowledge-link${link.unresolved ? ' unresolved' : ''}`}
                    data-link-to={link.to}
                    data-unresolved={link.unresolved ? 'true' : undefined}
                    title={link.unresolved ? `目标不存在：${link.to}` : `跳转到 ${link.to}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      jumpTo(row.subject, link.to, link.unresolved);
                    }}
                  >
                    {link.to}
                    {link.type ? ` · ${link.type}` : ''}
                    {link.label ? `（${link.label}）` : ''}
                    {link.unresolved ? ' · 未解析' : ''}
                  </button>
                ))}
              </div>
            )}
            {row.backlinks.length > 0 && (
              <div className="knowledge-link-row">
                <span className="knowledge-link-label">入链：</span>
                {row.backlinks.map((back, i) => (
                  <button
                    key={`${back.from}-${i}`}
                    type="button"
                    className="knowledge-link"
                    data-backlink-from={back.from}
                    title={`被 ${back.from} 引用`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      jumpTo(row.subject, back.from, false);
                    }}
                  >
                    {back.from}
                    {back.type ? ` · ${back.type}` : ''}
                    {back.label ? `（${back.label}）` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
    return (
      <article
        key={row.key}
        className={`knowledge-item${selectedKey === row.key ? ' selected' : ''}${tree?.ancestor ? ' knowledge-ancestor' : ''}`}
        data-row-key={row.key}
        data-knowledge-id={row.id}
        data-subject={row.subject ?? ''}
        data-ancestor={tree?.ancestor ? 'true' : undefined}
        onClick={() => setSelectedKey(row.key)}
      >
        <div className="knowledge-item-main">
          <div className="knowledge-item-head">
            {tree && (
              <>
                {tree.hasChildren ? (
                  <button
                    type="button"
                    className="knowledge-toggle"
                    data-toggle-key={row.key}
                    aria-expanded={tree.expanded}
                    aria-label={tree.expanded ? '折叠子知识点' : '展开子知识点'}
                    title={tree.expanded ? '折叠子知识点' : '展开子知识点'}
                    disabled={tree.filtering}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      tree.onToggle();
                    }}
                  >
                    <span className="knowledge-chevron" aria-hidden="true">
                      {tree.expanded ? '▾' : '▸'}
                    </span>
                  </button>
                ) : (
                  <span className="knowledge-toggle-spacer" aria-hidden="true" />
                )}
              </>
            )}
            {body}
          </div>
        </div>
        {renderActions(row, 'row')}
      </article>
    );
  };

  const renderGroupHead = (group: KnowledgeGroup, countLabel: string) => (
    <header className="knowledge-group-head">
      <span className="knowledge-group-title">{subjectLabel(group.subject)}</span>
      <span className="knowledge-group-file" title={group.file}>
        {group.file}
      </span>
      <span className="knowledge-group-count">{countLabel}</span>
      {group.skipped > 0 && <span className="knowledge-warn">跳过 {group.skipped} 行</span>}
      {group.invalid_hierarchy > 0 && (
        <span className="knowledge-warn">层级字段 {group.invalid_hierarchy} 处</span>
      )}
    </header>
  );

  return (
    <section className="knowledge-page" aria-label="知识点">
      <header className="knowledge-head">
        <span className="knowledge-subject-label" title="当前科目范围">
          {allMode ? '全部科目' : subjectLabel(subject)}
        </span>
        <div className="knowledge-view-switch" role="tablist" aria-label="知识点视图">
          {(
            [
              ['tree', '树'],
              ['list', '列表'],
              ['graph', '图'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              className={`shell-small-btn${view === id ? '' : ' ws-secondary'}`}
              onClick={() => setView(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          className="knowledge-search"
          type="search"
          placeholder="搜索 statement / id / 标签…"
          aria-label="搜索知识点"
          value={query}
          onChange={(ev) => setQuery(ev.target.value)}
        />
        <select
          className="shell-select knowledge-tag-filter"
          aria-label="标签过滤"
          value={effectiveTag}
          onChange={(ev) => setTagFilter(ev.target.value)}
        >
          <option value="">全部标签</option>
          {allTags.map((tag) => (
            <option key={tag} value={tag}>
              {tag}
            </option>
          ))}
        </select>
        <label className="knowledge-all-toggle">
          <input type="checkbox" checked={allMode} onChange={(ev) => setAllMode(ev.target.checked)} />
          全部科目
        </label>
        <button
          type="button"
          className="ws-secondary shell-small-btn"
          onClick={() => setRefreshSeq((n) => n + 1)}
          disabled={loading}
        >
          刷新
        </button>
      </header>

      <div className="knowledge-status">
        <span data-testid="knowledge-count">
          {visibleRows.length} / {rows.length} 个知识点
        </span>
        {skippedTotal > 0 && <span className="knowledge-warn">已跳过 {skippedTotal} 行无效记录</span>}
        {invalidPathsTotal > 0 && (
          <span className="knowledge-warn">已忽略 {invalidPathsTotal} 个无效路径字段</span>
        )}
        {invalidLinksTotal > 0 && <span className="knowledge-warn">已忽略 {invalidLinksTotal} 个无效链接</span>}
        {invalidHierarchyTotal > 0 && (
          <span className="knowledge-warn">已忽略/降级 {invalidHierarchyTotal} 个层级字段</span>
        )}
        {loading && <span className="knowledge-loading">加载中…</span>}
      </div>

      {error && (
        <div className="panel-error" role="alert">
          {error}
        </div>
      )}

      {selectedRow && (
        <section className="knowledge-detail" data-testid="knowledge-detail" data-selected-id={selectedRow.id}>
          <div className="knowledge-detail-head">
            <strong>已选知识点</strong>
            <span className="knowledge-detail-id">id: {selectedRow.id}</span>
            <span className="knowledge-detail-subject">{subjectLabel(selectedRow.subject)}</span>
            <button
              type="button"
              className="ws-secondary shell-small-btn"
              onClick={() => setSelectedKey(null)}
            >
              取消选择
            </button>
          </div>
          <p className="knowledge-statement">{selectedRow.statement}</p>
          {selectedRow.tags.length > 0 && (
            <div className="knowledge-meta">
              {selectedRow.tags.map((tag) => (
                <span key={tag} className="knowledge-tag">
                  {tag}
                </span>
              ))}
            </div>
          )}
          {renderActions(selectedRow, 'detail')}
        </section>
      )}

      {!base || !workspaceDir ? (
        <div className="knowledge-empty">未设置工作区或未连接 sidecar。</div>
      ) : !loaded ? (
        <div className="knowledge-empty">加载知识点…</div>
      ) : rows.length === 0 ? (
        <div className="knowledge-empty" data-testid="knowledge-empty">
          {allMode
            ? '工作区内还没有知识点记录：AI 可在各科目写入 KNOWLEDGE.jsonl（每行一个知识点对象）。'
            : `当前范围还没有知识点：让 AI 将知识点写入 ${subject ? `${subject}/` : ''}KNOWLEDGE.jsonl（每行一个 JSON 对象，含 id 与 statement）。`}
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="knowledge-empty" data-testid="knowledge-empty-filter">
          没有匹配当前搜索/标签过滤的知识点。
        </div>
      ) : view === 'graph' ? (
        <KnowledgeGraph
          nodes={graph.nodes}
          edges={graph.edges}
          selectedKey={selectedKey}
          onSelect={(key) => setSelectedKey(key)}
        />
      ) : view === 'tree' ? (
        <div className="knowledge-tree" data-testid="knowledge-tree" aria-label="知识点层级树">
          {treeEntries.map(({ group, roots, total, matchedCount }) => (
            <section
              key={group.subject ?? '__root__'}
              className="knowledge-group knowledge-tree-group"
              data-subject={group.subject ?? ''}
            >
              {renderGroupHead(group, hasFilter ? `${matchedCount} / ${total} 条` : `${total} 条`)}
              <div className="knowledge-tree-children root">{renderTreeNodes(roots, hasFilter)}</div>
            </section>
          ))}
        </div>
      ) : (
        <div className="knowledge-list">
          {visibleGroups.map((group) => (
            <section key={group.subject ?? '__root__'} className="knowledge-group" data-subject={group.subject ?? ''}>
              {renderGroupHead(group, `${group.rows.length} 条`)}
              {group.rows.map((row) => renderKnowledgeItem(row))}
            </section>
          ))}
        </div>
      )}

      <footer className="knowledge-foot">
        <span>
          {fileLabel}
          {skippedTotal > 0 || invalidPathsTotal > 0 || invalidLinksTotal > 0 || invalidHierarchyTotal > 0
            ? ' · 容错解析（无效行/字段已跳过）'
            : ' · 宿主只读解析'}
        </span>
      </footer>
    </section>
  );
}
