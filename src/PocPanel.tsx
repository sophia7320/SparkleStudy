import { useEffect, useRef, useState } from 'react';
import { resolveSidecarBase, sidecarFetch, sidecarSseUrl } from './sidecar-rpc';

interface PocInfo {
  mode: string;
  provider: string;
  modelId: string;
  model: string;
  reason?: string | null;
}

type UiItem =
  | { kind: 'text'; text: string; open: boolean }
  | {
      kind: 'tool';
      toolCallId: string;
      name: string;
      argsSummary: string;
      status: string;
      resultSummary?: string;
      error?: string;
    };

interface NormalizedEvent {
  type: string;
  seq?: number;
  ts?: number;
  run_id?: string | null;
  role?: string;
  text_delta?: string;
  blocks?: { type: string; text?: string; id?: string; name?: string; arguments?: unknown }[];
  tool_call_id?: string;
  name?: string;
  args_summary?: string;
  status?: string;
  result_summary?: string;
  error?: string;
  subagent_id?: string;
  parent_run_id?: string;
  last_event?: string;
}

interface SubagentItem {
  subagent_id: string;
  name: string;
  status: string;
  parent_run_id: string | null;
  last_event?: string;
}

function blocksText(blocks: NormalizedEvent['blocks']): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

interface RunStats {
  eventCount: number;
  types: Set<string>;
  deltas: number;
  runId: string | null;
}

const AUTO_PROMPT =
  import.meta.env.VITE_POC4_AUTORUN === '1'
    ? 'P4_PARALLEL'
    : 'POC self-test: call poc_echo with text "hello poc", call poc_fs_write for poc-selftest.txt, call poc_fs_read for poc-selftest.txt, then summarize.';

export function PocPanel() {
  const [connected, setConnected] = useState(false);
  const [running, setRunning] = useState(false);
  const [runStatus, setRunStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<PocInfo | null>(null);
  const [items, setItems] = useState<UiItem[]>([]);
  const [input, setInput] = useState('');
  const [eventCount, setEventCount] = useState(0);
  const [subagents, setSubagents] = useState<Record<string, SubagentItem>>({});

  const baseRef = useRef<string | null>(null);
  const itemsRef = useRef<UiItem[]>([]);
  const subagentsRef = useRef<Record<string, SubagentItem>>({});
  const infoRef = useRef<PocInfo | null>(null);
  const statsRef = useRef<RunStats>({ eventCount: 0, types: new Set(), deltas: 0, runId: null });
  const autoRunRef = useRef(false);
  const mountedRef = useRef(true);

  const updateItems = (next: UiItem[]) => {
    itemsRef.current = next;
    setItems(next);
  };

  const reportToSidecar = (event: NormalizedEvent, stats: RunStats, currentItems: UiItem[]) => {
    const base = baseRef.current;
    if (!base) return;
    const payload = {
      auto: import.meta.env.VITE_POC_AUTORUN === '1',
      provider: infoRef.current?.model ?? null,
      run_id: event.run_id ?? stats.runId,
      run_status: event.status ?? null,
      received: {
        eventCount: stats.eventCount,
        eventTypes: [...stats.types],
        deltaCount: stats.deltas,
        text: currentItems
          .filter((item): item is Extract<UiItem, { kind: 'text' }> => item.kind === 'text')
          .map((item) => item.text)
          .join('\n'),
        tools: currentItems
          .filter((item): item is Extract<UiItem, { kind: 'tool' }> => item.kind === 'tool')
          .map((item) => ({
            toolCallId: item.toolCallId,
            name: item.name,
            status: item.status,
            resultSummary: item.resultSummary ?? null,
            error: item.error ?? null,
          })),
        subagents: Object.values(subagentsRef.current),
      },
    };
    void sidecarFetch(base, '/poc/client-report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  };

  const applyEvent = (event: NormalizedEvent) => {
    if (event.type === 'run.started') {
      statsRef.current = { eventCount: 0, types: new Set(), deltas: 0, runId: event.run_id ?? null };
      updateItems([]);
      setRunStatus('running');
      setRunning(true);
      setError(null);
    }

    const stats = statsRef.current;
    stats.eventCount += 1;
    stats.types.add(event.type);
    if (event.run_id && !stats.runId) stats.runId = event.run_id;
    setEventCount(stats.eventCount);

    if (event.type === 'subagent.status' && event.subagent_id) {
      const id = event.subagent_id;
      const inner = {
        subagent_id: id,
        name: event.name ?? id,
        status: event.status ?? 'queued',
        parent_run_id: event.parent_run_id ?? null,
        last_event: event.last_event,
      };
      const updated = { ...subagentsRef.current, [id]: inner };
      subagentsRef.current = updated;
      setSubagents(updated);
      return;
    }

    let next = itemsRef.current.slice();

    if (event.type === 'message.delta') {
      const delta = event.text_delta ?? '';
      stats.deltas += 1;
      if (delta) {
        const last = next.at(-1);
        if (last && last.kind === 'text' && last.open) {
          next[next.length - 1] = { ...last, text: last.text + delta };
        } else {
          next.push({ kind: 'text', text: delta, open: true });
        }
        updateItems(next);
      }
      return;
    }

    if (event.type === 'message.completed') {
      if (event.role !== 'assistant') return;
      const finalText = blocksText(event.blocks);
      const lastIndex = next.length - 1;
      const last = lastIndex >= 0 ? next[lastIndex] : undefined;
      if (last && last.kind === 'text' && last.open) {
        next[lastIndex] = { kind: 'text', text: finalText || last.text, open: false };
      } else if (finalText) {
        next.push({ kind: 'text', text: finalText, open: false });
      } else if (last && last.kind === 'text') {
        next[lastIndex] = { ...last, open: false };
      }
      updateItems(next);
      return;
    }

    if (event.type === 'tool.started') {
      const callId = event.tool_call_id ?? '';
      const existingIndex = next.findIndex((item) => item.kind === 'tool' && item.toolCallId === callId);
      const toolItem: UiItem = {
        kind: 'tool',
        toolCallId: callId,
        name: event.name ?? 'unknown',
        argsSummary: event.args_summary ?? '',
        status: 'running',
      };
      if (existingIndex >= 0) {
        const existing = next[existingIndex];
        next[existingIndex] =
          existing.kind === 'tool'
            ? { ...existing, name: toolItem.name, argsSummary: toolItem.argsSummary, status: 'running' }
            : toolItem;
      } else {
        next.push(toolItem);
      }
      updateItems(next);
      return;
    }

    if (event.type === 'tool.ended') {
      const callId = event.tool_call_id ?? '';
      const existingIndex = next.findIndex((item) => item.kind === 'tool' && item.toolCallId === callId);
      const ended = {
        status: event.status ?? 'ok',
        resultSummary: event.result_summary ?? '',
        error: event.error,
      };
      if (existingIndex >= 0) {
        const existing = next[existingIndex];
        if (existing.kind === 'tool') {
          next[existingIndex] = { ...existing, name: event.name ?? existing.name, ...ended };
        }
      } else {
        next.push({
          kind: 'tool',
          toolCallId: callId,
          name: event.name ?? 'unknown',
          argsSummary: '',
          ...ended,
        });
      }
      updateItems(next);
      return;
    }

    if (event.type === 'run.ended') {
      next = next.map((item) =>
        item.kind === 'text' ? { ...item, open: false } : item,
      );
      updateItems(next);
      setRunning(false);
      setRunStatus(event.status ?? 'completed');
      if (event.error) setError(event.error);
      reportToSidecar(event, stats, next);
    }
  };

  const sendPrompt = async (base: string, text: string) => {
    const prompt = text.trim();
    if (!prompt) return;
    setRunning(true);
    setRunStatus('running');
    setError(null);
    try {
      const res = await sidecarFetch(base, '/poc/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      const data: unknown = await res.json();
      if (!res.ok || typeof data !== 'object' || data === null || !('ok' in data) || data.ok !== true) {
        const message =
          typeof data === 'object' && data !== null && 'error' in data ? String(data.error) : `HTTP ${res.status}`;
        throw new Error(message);
      }
    } catch (e) {
      setRunning(false);
      setRunStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    let es: EventSource | null = null;
    void (async () => {
      try {
        const base = await resolveSidecarBase();
        if (!mountedRef.current) return;
        baseRef.current = base;
        const infoRes = await sidecarFetch(base, '/poc/info');
        const infoJson: unknown = await infoRes.json();
        if (!mountedRef.current) return;
        if (!infoRes.ok || typeof infoJson !== 'object' || infoJson === null || !('info' in infoJson)) {
          throw new Error(`/poc/info failed: HTTP ${infoRes.status}`);
        }
        const payload = infoJson.info as PocInfo;
        infoRef.current = payload;
        setInfo(payload);

        es = new EventSource(sidecarSseUrl(base, '/poc/events'));
        es.onopen = () => {
          if (!mountedRef.current) return;
          setConnected(true);
          setError(null);
          if (import.meta.env.VITE_POC_AUTORUN === '1' && !autoRunRef.current) {
            autoRunRef.current = true;
            void sendPrompt(base, AUTO_PROMPT);
          }
        };
        es.onmessage = (msg) => {
          if (!mountedRef.current) return;
          try {
            const parsed: unknown = JSON.parse(msg.data);
            if (typeof parsed === 'object' && parsed !== null && 'type' in parsed && typeof parsed.type === 'string') {
              applyEvent(parsed as NormalizedEvent);
            }
          } catch {
            // ignore malformed event
          }
        };
        es.onerror = () => {
          if (!mountedRef.current) return;
          setConnected(false);
          setError('POC SSE 连接中断，正在重连…');
        };
      } catch (e) {
        if (!mountedRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      mountedRef.current = false;
      es?.close();
    };
  }, []);

  const statusLabel = !connected ? '连接中' : running ? '运行中' : (runStatus ?? '空闲');

  return (
    <section className="poc">
      <div className="poc-head">
        <div>
          <div className="panel-label">POC-1 · pi adapter (minimal)</div>
          <div className="poc-meta">
            {info ? `${info.mode} · ${info.provider}/${info.modelId}` : 'provider 解析中…'}
            {info?.reason ? ` · ${info.reason}` : ''}
          </div>
        </div>
        <div className="poc-status">{statusLabel}</div>
      </div>

      {Object.keys(subagents).length > 0 && (
        <div className="poc-subagents" aria-live="polite" data-testid="poc-subagents">
          <div className="panel-label">POC-4 · 子代理</div>
          {Object.values(subagents).map((sub) => (
            <div className={`poc-subagent ${sub.status}`} key={sub.subagent_id}>
              <span className="poc-subagent-name">{sub.name}</span>
              <span className="poc-subagent-status">{sub.status}</span>
              <span className="poc-subagent-id">{sub.subagent_id}</span>
              {sub.last_event && <span className="poc-subagent-last">{sub.last_event}</span>}
            </div>
          ))}
        </div>
      )}

      <div className="poc-stream" aria-live="polite">
        {items.length === 0 && (
          <div className="poc-empty">输入 prompt 发送；流式文本与工具块会显示在这里。</div>
        )}
        {items.map((item, index) =>
          item.kind === 'text' ? (
            <div className="poc-text" key={`text-${index}`}>
              {item.text}
              {item.open ? '▍' : ''}
            </div>
          ) : (
            <div className={`poc-tool ${item.status}`} key={`tool-${item.toolCallId || index}`}>
              <div className="poc-tool-head">
                <span className="poc-tool-name">{item.name}</span>
                <span className="poc-tool-status">{item.status}</span>
              </div>
              {item.argsSummary && <div className="poc-tool-args">{item.argsSummary}</div>}
              {item.resultSummary && <div className="poc-tool-result">{item.resultSummary}</div>}
              {item.error && <div className="poc-tool-error">{item.error}</div>}
            </div>
          ),
        )}
      </div>

      <form
        className="poc-form"
        onSubmit={(ev) => {
          ev.preventDefault();
          const base = baseRef.current;
          if (!base || running) return;
          const text = input;
          setInput('');
          void sendPrompt(base, text);
        }}
      >
        <input
          value={input}
          onChange={(ev) => setInput(ev.target.value)}
          placeholder="POC prompt…"
          disabled={running}
          aria-label="POC prompt"
        />
        <button type="submit" disabled={running || !input.trim() || !baseRef.current}>
          发送
        </button>
      </form>

      {error && <div className="poc-error">{error}</div>}
      <div className="poc-foot">
        events: {eventCount}
        {runStatus ? ` · run: ${runStatus}` : ''}
      </div>
    </section>
  );
}
