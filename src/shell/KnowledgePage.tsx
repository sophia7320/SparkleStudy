import { useEffect, useMemo, useState } from 'react';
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

function rowKey(subject: string | null, id: string): string {
  return `${subject ?? ''}::${id}`;
}

function subjectLabel(subject: string | null): string {
  return subject ?? '根（无科目）';
}

function normalizeGroups(res: ListResponse, currentSubject: string | null): KnowledgeGroup[] {
  if (res.all === true) return res.groups ?? [];
  return [
    {
      subject: res.subject ?? currentSubject,
      file: res.file ?? 'KNOWLEDGE.jsonl',
      exists: res.exists === true,
      items: res.items ?? [],
      skipped: res.skipped ?? 0,
      invalid_paths: res.invalid_paths ?? 0,
      invalid_links: res.invalid_links ?? 0,
    },
  ];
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
  const [view, setView] = useState<'list' | 'graph'>('list');
  const [query, setQuery] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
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
  const fileLabel = groups.length === 1 ? groups[0].file : 'KNOWLEDGE.jsonl';

  const selectAndScroll = (key: string) => {
    setSelectedKey(key);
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
    if (target) selectAndScroll(target.key);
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

  return (
    <section className="knowledge-page" aria-label="知识点">
      <header className="knowledge-head">
        <span className="knowledge-subject-label" title="当前科目范围">
          {allMode ? '全部科目' : subjectLabel(subject)}
        </span>
        <div className="knowledge-view-switch" role="tablist" aria-label="知识点视图">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'list'}
            className={`shell-small-btn${view === 'list' ? '' : ' ws-secondary'}`}
            onClick={() => setView('list')}
          >
            列表
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'graph'}
            className={`shell-small-btn${view === 'graph' ? '' : ' ws-secondary'}`}
            onClick={() => setView('graph')}
          >
            图
          </button>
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
      ) : (
        <div className="knowledge-list">
          {visibleGroups.map((group) => (
            <section key={group.subject ?? '__root__'} className="knowledge-group" data-subject={group.subject ?? ''}>
              <header className="knowledge-group-head">
                <span className="knowledge-group-title">{subjectLabel(group.subject)}</span>
                <span className="knowledge-group-file" title={group.file}>
                  {group.file}
                </span>
                <span className="knowledge-group-count">{group.rows.length} 条</span>
                {group.skipped > 0 && <span className="knowledge-warn">跳过 {group.skipped} 行</span>}
              </header>
              {group.rows.map((row) => (
                <article
                  key={row.key}
                  className={`knowledge-item${selectedKey === row.key ? ' selected' : ''}`}
                  data-row-key={row.key}
                  data-knowledge-id={row.id}
                  data-subject={row.subject ?? ''}
                  onClick={() => setSelectedKey(row.key)}
                >
                  <div className="knowledge-item-main">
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
                  {renderActions(row, 'row')}
                </article>
              ))}
            </section>
          ))}
        </div>
      )}

      <footer className="knowledge-foot">
        <span>
          {fileLabel}
          {skippedTotal > 0 || invalidPathsTotal > 0 || invalidLinksTotal > 0
            ? ' · 容错解析（无效行/字段已跳过）'
            : ' · 宿主只读解析'}
        </span>
      </footer>
    </section>
  );
}
