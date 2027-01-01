import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

export interface GraphNode {
  key: string;
  subject: string | null;
  id: string;
  statement: string;
  ghost?: boolean;
}

export interface GraphEdge {
  from: string;
  to: string;
  type?: string;
  label?: string;
  unresolved?: boolean;
}

interface Props {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
}

const WIDTH = 800;
const HEIGHT = 520;
const PAD = 44;
const PALETTE = [
  'var(--blue)',
  'var(--green)',
  'var(--peach)',
  'var(--yellow)',
  'var(--sky)',
  'var(--red)',
  'var(--mauve)',
];

function subjectColor(subject: string | null): string {
  if (subject === null) return 'var(--mauve)';
  let sum = 0;
  for (let i = 0; i < subject.length; i += 1) sum = (sum + subject.charCodeAt(i)) % PALETTE.length;
  return PALETTE[sum];
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function layoutGraph(nodes: GraphNode[], edges: GraphEdge[], width: number, height: number) {
  const pos = new Map<string, { x: number; y: number }>();
  const n = nodes.length;
  if (n === 0) return pos;
  const cx = width / 2;
  const cy = height / 2;
  const maxR = Math.min(width, height) * 0.34;
  nodes.forEach((node, i) => {
    const angle = i * 2.399963229728653;
    const r = n === 1 ? 0 : maxR * Math.sqrt((i + 0.5) / n);
    pos.set(node.key, { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r });
  });
  const k = Math.sqrt((width * height) / Math.max(1, n)) * 0.6;
  const iterations = n > 120 ? 60 : 160;
  for (let iter = 0; iter < iterations; iter += 1) {
    const disp = new Map<string, { x: number; y: number }>();
    for (const node of nodes) disp.set(node.key, { x: 0, y: 0 });
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const a = pos.get(nodes[i].key)!;
        const b = pos.get(nodes[j].key)!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) {
          dx = ((i * 7 + j) % 5) - 2 + 0.5;
          dy = ((i + j * 3) % 5) - 2 + 0.5;
          d2 = dx * dx + dy * dy;
        }
        const d = Math.sqrt(d2);
        const f = (k * k) / d;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        const da = disp.get(nodes[i].key)!;
        da.x += fx;
        da.y += fy;
        const db = disp.get(nodes[j].key)!;
        db.x -= fx;
        db.y -= fy;
      }
    }
    for (const edge of edges) {
      if (edge.from === edge.to) continue;
      const a = pos.get(edge.from);
      const b = pos.get(edge.to);
      if (!a || !b) continue;
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const d = Math.max(0.01, Math.sqrt(dx * dx + dy * dy));
      const f = (d - k * 0.9) * 0.12;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      const da = disp.get(edge.from)!;
      da.x -= fx;
      da.y -= fy;
      const db = disp.get(edge.to)!;
      db.x += fx;
      db.y += fy;
    }
    for (const node of nodes) {
      const d = disp.get(node.key)!;
      const p = pos.get(node.key)!;
      d.x += (cx - p.x) * 0.03;
      d.y += (cy - p.y) * 0.03;
      const len = Math.sqrt(d.x * d.x + d.y * d.y);
      const scale = len > 0 ? Math.min(len, k * 1.8) / len : 0;
      p.x = Math.max(PAD, Math.min(width - PAD, p.x + d.x * scale));
      p.y = Math.max(PAD, Math.min(height - PAD, p.y + d.y * scale));
    }
  }
  return pos;
}

export function KnowledgeGraph({ nodes, edges, selectedKey, onSelect }: Props) {
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const positions = useMemo(() => layoutGraph(nodes, edges, WIDTH, HEIGHT), [nodes, edges]);
  const incident = useMemo(() => {
    const set = new Set<string>();
    for (const edge of edges) {
      set.add(edge.from);
      set.add(edge.to);
    }
    return set;
  }, [edges]);
  const adjacency = useMemo(() => {
    if (!hoverKey) return null;
    const neighbors = new Set<string>([hoverKey]);
    const activeEdges = new Set<number>();
    edges.forEach((edge, i) => {
      if (edge.from === hoverKey || edge.to === hoverKey) {
        activeEdges.add(i);
        neighbors.add(edge.from);
        neighbors.add(edge.to);
      }
    });
    return { neighbors, activeEdges };
  }, [hoverKey, edges]);

  const zoom = (factor: number) =>
    setView((v) => ({ ...v, k: Math.min(2.5, Math.max(0.4, Number((v.k * factor).toFixed(3)))) }));

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
      setView((v) => ({ ...v, k: Math.min(2.5, Math.max(0.4, Number((v.k * factor).toFixed(3)))) }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const onPointerDown = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if ((ev.target as Element).closest('[data-node-key]')) return;
    dragRef.current = { px: ev.clientX, py: ev.clientY, x: view.x, y: view.y };
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
  };
  const onPointerMove = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setView((v) => ({ ...v, x: drag.x + (ev.clientX - drag.px), y: drag.y + (ev.clientY - drag.py) }));
  };
  const endDrag = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    ev.currentTarget.releasePointerCapture?.(ev.pointerId);
  };

  return (
    <div className="knowledge-graph" data-testid="knowledge-graph-wrap">
      <div className="kg-toolbar">
        <span className="kg-stats" data-testid="kg-stats">
          {nodes.filter((n) => !n.ghost).length} 节点 · {edges.filter((e) => !e.unresolved).length} 边
          {edges.some((e) => e.unresolved)
            ? ` · ${edges.filter((e) => e.unresolved).length} 悬空链`
            : ''}
        </span>
        <button type="button" className="ws-secondary shell-small-btn" onClick={() => zoom(1.25)}>
          放大
        </button>
        <button type="button" className="ws-secondary shell-small-btn" onClick={() => zoom(0.8)}>
          缩小
        </button>
        <button
          type="button"
          className="ws-secondary shell-small-btn"
          onClick={() => setView({ x: 0, y: 0, k: 1 })}
        >
          重置视图
        </button>
      </div>
      <svg
        ref={svgRef}
        className="kg-svg"
        data-testid="knowledge-graph"
        data-node-count={nodes.filter((n) => !n.ghost).length}
        data-edge-count={edges.filter((e) => !e.unresolved).length}
        data-unresolved-count={edges.filter((e) => e.unresolved).length}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label="知识点关系图"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <defs>
          <marker id="kg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--overlay0)" />
          </marker>
        </defs>
        <rect className="kg-bg" x={0} y={0} width={WIDTH} height={HEIGHT} />
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {edges.map((edge, i) => {
            const a = positions.get(edge.from);
            const b = positions.get(edge.to);
            if (!a || !b) return null;
            const active = adjacency ? adjacency.activeEdges.has(i) : false;
            const dim = adjacency ? !active : false;
            const kind = edge.type || edge.label || '';
            const midX = (a.x + b.x) / 2;
            const midY = (a.y + b.y) / 2;
            return (
              <g key={`${edge.from}->${edge.to}-${i}`}>
                <line
                  className={`kg-edge${edge.unresolved ? ' kg-edge-unresolved' : ''}${active ? ' kg-edge-active' : ''}${dim ? ' kg-edge-dim' : ''}`}
                  data-from={edge.from}
                  data-to={edge.to}
                  data-type={edge.type ?? ''}
                  data-unresolved={edge.unresolved ? 'true' : undefined}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  markerEnd={edge.unresolved ? undefined : 'url(#kg-arrow)'}
                >
                  <title>
                    {`${edge.from.split('::').pop()} → ${edge.to.split('::').pop()}${kind ? ` (${kind})` : ''}${edge.unresolved ? ' [未解析]' : ''}`}
                  </title>
                </line>
                {kind && (
                  <text className="kg-edge-label" x={midX} y={midY - 4} textAnchor="middle">
                    {truncate(kind, 10)}
                  </text>
                )}
              </g>
            );
          })}
          {nodes.map((node) => {
            const p = positions.get(node.key);
            if (!p) return null;
            const isGhost = node.ghost === true;
            const isolated = !isGhost && !incident.has(node.key);
            const selected = !isGhost && selectedKey === node.key;
            const active = adjacency ? adjacency.neighbors.has(node.key) : false;
            const dim = adjacency ? !active : false;
            const color = subjectColor(node.subject);
            const classes = [
              'kg-node',
              isGhost ? 'kg-node-ghost' : '',
              isolated ? 'kg-node-isolated' : '',
              selected ? 'kg-node-selected' : '',
              active && !isGhost ? 'kg-node-adjacent' : '',
              dim ? 'kg-node-dim' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const r = isGhost ? 9 : 18;
            const label = isGhost ? `?${truncate(node.id, 10)}` : truncate(node.statement, 12);
            return (
              <g
                key={node.key}
                className={classes}
                data-node-key={node.key}
                data-node-id={isGhost ? undefined : node.id}
                data-ghost-id={isGhost ? node.id : undefined}
                data-subject={node.subject ?? ''}
                data-ghost={isGhost ? 'true' : undefined}
                data-isolated={isolated ? 'true' : undefined}
                data-selected={selected ? 'true' : undefined}
                transform={`translate(${p.x} ${p.y})`}
                onMouseEnter={() => setHoverKey(node.key)}
                onMouseLeave={() => setHoverKey((k) => (k === node.key ? null : k))}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (!isGhost) onSelect(node.key);
                }}
              >
                <title>
                  {isGhost
                    ? `悬空链接：${node.id}（目标知识点不存在）`
                    : `${node.statement} (id=${node.id})${isolated ? ' · 孤立节点' : ''}`}
                </title>
                <circle
                  className="kg-node-circle"
                  r={r}
                  style={isGhost ? { stroke: 'var(--overlay0)' } : { fill: color, stroke: 'var(--base)' }}
                />
                {selected && <circle className="kg-node-ring" r={r + 5} />}
                <text className="kg-node-label" y={r + 13} textAnchor="middle">
                  {label}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
