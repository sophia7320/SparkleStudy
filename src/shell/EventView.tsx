import { useEffect, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';

interface EventEntry {
  id: string;
  ts: string;
  subject?: string;
  kind: string;
  actor: string;
  source: string;
  payload: unknown;
}

interface Props {
  base: string | null;
  workspaceDir: string | null;
  subject: string | null;
  onBack: () => void;
  onError: (message: string) => void;
}

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

function payloadSummary(payload: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(payload);
  } catch {
    text = String(payload);
  }
  if (!text) return '';
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

export function EventView({ base, workspaceDir, subject, onBack, onError }: Props) {
  const [events, setEvents] = useState<EventEntry[]>([]);
  const [kinds, setKinds] = useState<string[]>([]);
  const [kind, setKind] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    setKind('');
    setKinds([]);
  }, [subject, workspaceDir]);

  useEffect(() => {
    if (!base || !workspaceDir) {
      setEvents([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    const params: Record<string, unknown> = { limit: 100 };
    if (subject) params.subject = subject;
    if (kind) params.kind = kind;
    void rpc<{ events: EventEntry[] }>(base, 'events.query', params)
      .then((res) => {
        if (!alive) return;
        const list = res.events ?? [];
        setEvents(list);
        if (!kind) setKinds([...new Set(list.map((e) => e.kind))].sort());
      })
      .catch((e) => {
        if (!alive) return;
        const message = errorText(e);
        setError(message);
        onError(message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, subject, kind, refreshKey, onError]);

  return (
    <section className="file-view event-view">
      <header className="file-head">
        <button type="button" className="ws-secondary shell-small-btn" onClick={onBack}>
          ← 面板
        </button>
        <span className="file-path">事件（只读）</span>
        <span className="file-tag">{subject ?? '根'}</span>
        <label className="event-filter">
          kind
          <select value={kind} onChange={(ev) => setKind(ev.target.value)}>
            <option value="">全部</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
            {kind && !kinds.includes(kind) && <option value={kind}>{kind}</option>}
          </select>
        </label>
        <div className="file-actions">
          <button
            type="button"
            className="ws-secondary shell-small-btn"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={loading}
          >
            刷新
          </button>
        </div>
      </header>

      {error && (
        <div className="panel-error" role="alert">
          {error}
        </div>
      )}
      {loading ? (
        <div className="panel-placeholder">加载事件…</div>
      ) : events.length === 0 ? (
        <div className="panel-placeholder">暂无事件</div>
      ) : (
        <ul className="event-list">
          {events.map((e) => (
            <li key={e.id} className="event-row">
              <div className="event-meta">
                <span className="event-ts">{e.ts}</span>
                <span className="event-kind">{e.kind}</span>
                <span className="event-actor">{e.actor}</span>
                <span className="event-source">{e.source}</span>
              </div>
              <div className="event-payload" title={payloadSummary(e.payload)}>
                {payloadSummary(e.payload)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
