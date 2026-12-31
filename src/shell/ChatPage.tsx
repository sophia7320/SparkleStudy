import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rpc, SidecarRpcError, sidecarSseUrl } from '../sidecar-rpc';

interface AssetItem {
  asset_id: string;
  name: string;
  mime: string;
  kind: string;
  size: number;
  extract_status?: string;
  page_count?: number;
  subject?: string;
}

interface ChatBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

interface ChatEvent {
  type: string;
  run_id?: string | null;
  role?: string;
  text_delta?: string;
  blocks?: ChatBlock[];
  tool_call_id?: string;
  name?: string;
  args_summary?: string;
  status?: string;
  result_summary?: string;
  error?: string;
  mime?: string;
  data_base64?: string;
  subagent_id?: string;
  parent_run_id?: string | null;
  last_event?: string;
}

interface HistoryMessage {
  message_id: string;
  role: string;
  blocks?: ChatBlock[];
}

type AssetRef = { asset_id: string; name: string };
type ToolImage = { mime: string; data: string };

type Item =
  | { kind: 'user'; key: string; text: string; assets?: AssetRef[] }
  | { kind: 'assistant'; key: string; text: string; streaming?: boolean; cancelled?: boolean }
  | {
      kind: 'tool';
      key: string;
      callId: string;
      name: string;
      argsSummary: string;
      status: string;
      resultSummary?: string;
      error?: string;
      images?: ToolImage[];
    }
  | { kind: 'subagent'; key: string; subagentId: string; name: string; status: string; lastEvent?: string }
  | { kind: 'error'; key: string; text: string; retryText?: string };

interface Props {
  base: string | null;
  workspaceDir: string | null;
  subject: string | null;
  control: { current: { stop?: () => void } };
  onRunningChange: (running: boolean) => void;
}

function readBase64(file: File): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  reader.onload = () => {
    const result = typeof reader.result === 'string' ? reader.result : '';
    const comma = result.indexOf(',');
    resolve(comma >= 0 ? result.slice(comma + 1) : '');
  };
  reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
  reader.readAsDataURL(file);
  return promise;
}

const markdownComponents = {
  a: ({ node: _node, ...rest }: { node?: unknown } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...rest} target="_blank" rel="noopener noreferrer" />
  ),
};

function MarkdownText({ text }: { text: string }) {
  return (
    <div className="chat-md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

function ToolBlock({ item }: { item: Extract<Item, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(item.status === 'running' || item.status === 'error');
  return (
    <details
      className={`chat-tool ${item.status}`}
      open={open}
      onToggle={(ev) => setOpen((ev.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="chat-tool-head">
        <span className="chat-tool-name">{item.name}</span>
        <span className={`chat-tool-status ${item.status}`}>{item.status}</span>
        <span className="chat-tool-args">{item.argsSummary}</span>
      </summary>
      <div className="chat-tool-body">
        {item.argsSummary && <div className="chat-tool-line">参数：{item.argsSummary}</div>}
        {item.resultSummary && <div className="chat-tool-line">结果：{item.resultSummary}</div>}
        {item.error && <div className="chat-tool-error">{item.error}</div>}
        {item.images?.map((img, i) => (
          <img
            key={i}
            className="chat-tool-img"
            alt={`${item.name} 图片结果`}
            src={`data:${img.mime};base64,${img.data}`}
          />
        ))}
      </div>
    </details>
  );
}

export function ChatPage({ base, workspaceDir, subject, control, onRunningChange }: Props) {
  const [items, setItems] = useState<Item[]>([]);
  const [input, setInput] = useState('');
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [pendingAssets, setPendingAssets] = useState<AssetItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [running, setRunning] = useState(false);
  const [connected, setConnected] = useState(false);

  const activeRunRef = useRef<string | null>(null);
  const runningRef = useRef(false);
  const pendingRef = useRef(false);
  const bufferRef = useRef<ChatEvent[]>([]);
  const lastUserRef = useRef<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const keySeqRef = useRef(0);
  const dispatchRef = useRef<(ev: ChatEvent) => void>(() => undefined);
  const fileRef = useRef<HTMLInputElement>(null);

  const nextKey = () => {
    keySeqRef.current += 1;
    return `k${keySeqRef.current}`;
  };

  const setRunState = (value: boolean) => {
    runningRef.current = value;
    setRunning(value);
    onRunningChange(value);
  };

  const applyEvent = (ev: ChatEvent) => {
    const rid = activeRunRef.current;
    if (ev.type === 'subagent.status') {
      if (!rid) return;
      if (ev.parent_run_id && ev.parent_run_id !== rid) return;
      const id = ev.subagent_id ?? '';
      if (!id) return;
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.kind === 'subagent' && i.subagentId === id);
        if (idx < 0) {
          return [
            ...prev,
            {
              kind: 'subagent',
              key: `sub-${id}`,
              subagentId: id,
              name: ev.name ?? id,
              status: ev.status ?? 'queued',
              lastEvent: ev.last_event,
            },
          ];
        }
        const copy = prev.slice();
        const current = copy[idx];
        if (current.kind !== 'subagent') return prev;
        copy[idx] = {
          ...current,
          name: ev.name ?? current.name,
          status: ev.status ?? current.status,
          lastEvent: ev.last_event ?? current.lastEvent,
        };
        return copy;
      });
      return;
    }
    if (!rid || ev.run_id !== rid) return;

    if (ev.type === 'message.delta') {
      const delta = ev.text_delta ?? '';
      if (!delta) return;
      setItems((prev) => {
        for (let i = prev.length - 1; i >= 0; i -= 1) {
          const item = prev[i];
          if (item.kind === 'assistant' && item.streaming) {
            const copy = prev.slice();
            copy[i] = { ...item, text: item.text + delta };
            return copy;
          }
        }
        return [...prev, { kind: 'assistant', key: nextKey(), text: delta, streaming: true }];
      });
      return;
    }

    if (ev.type === 'message.completed') {
      if (ev.role !== 'assistant') return;
      const finalText = (ev.blocks ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
      setItems((prev) => {
        for (let i = prev.length - 1; i >= 0; i -= 1) {
          const item = prev[i];
          if (item.kind === 'assistant' && item.streaming) {
            const copy = prev.slice();
            copy[i] = { ...item, text: finalText || item.text, streaming: false };
            return copy;
          }
        }
        return finalText
          ? [...prev, { kind: 'assistant', key: nextKey(), text: finalText, streaming: false }]
          : prev;
      });
      return;
    }

    if (ev.type === 'tool.started') {
      const callId = ev.tool_call_id ?? '';
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx >= 0) {
          const current = prev[idx];
          if (current.kind !== 'tool') return prev;
          const copy = prev.slice();
          copy[idx] = {
            ...current,
            name: ev.name ?? current.name,
            argsSummary: ev.args_summary ?? current.argsSummary,
            status: 'running',
          };
          return copy;
        }
        return [
          ...prev,
          {
            kind: 'tool',
            key: nextKey(),
            callId,
            name: ev.name ?? 'unknown',
            argsSummary: ev.args_summary ?? '',
            status: 'running',
          },
        ];
      });
      return;
    }

    if (ev.type === 'tool.ended') {
      const callId = ev.tool_call_id ?? '';
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx >= 0) {
          const current = prev[idx];
          if (current.kind !== 'tool') return prev;
          const copy = prev.slice();
          copy[idx] = {
            ...current,
            name: ev.name ?? current.name,
            status: ev.status ?? 'ok',
            resultSummary: ev.result_summary ?? current.resultSummary,
            error: ev.error,
          };
          return copy;
        }
        return [
          ...prev,
          {
            kind: 'tool',
            key: nextKey(),
            callId,
            name: ev.name ?? 'unknown',
            argsSummary: '',
            status: ev.status ?? 'ok',
            resultSummary: ev.result_summary ?? '',
            error: ev.error,
          },
        ];
      });
      return;
    }

    if (ev.type === 'tool.image') {
      const callId = ev.tool_call_id ?? '';
      const data = ev.data_base64 ?? '';
      if (!data) return;
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx < 0) return prev;
        const current = prev[idx];
        if (current.kind !== 'tool') return prev;
        const copy = prev.slice();
        copy[idx] = {
          ...current,
          images: [...(current.images ?? []), { mime: ev.mime ?? 'image/png', data }],
        };
        return copy;
      });
      return;
    }

    if (ev.type === 'run.ended') {
      const status = ev.status ?? 'completed';
      const cancelled = status === 'cancelled' || (cancelRequestedRef.current && status === 'error');
      cancelRequestedRef.current = false;
      setItems((prev) => {
        const next = prev.map((item) =>
          item.kind === 'assistant' && item.streaming
            ? { ...item, streaming: false, cancelled }
            : item,
        );
        if (!cancelled) return next;
        for (let i = next.length - 1; i >= 0; i -= 1) {
          const item = next[i];
          if (item.kind !== 'assistant') continue;
          if (item.cancelled) return next;
          const copy = next.slice();
          copy[i] = { ...item, cancelled: true };
          return copy;
        }
        return next;
      });
      if (!cancelled && (status === 'error' || ev.error)) {
        setItems((prev) => [
          ...prev,
          {
            kind: 'error',
            key: nextKey(),
            text: `运行失败：${ev.error ?? status}`,
            retryText: lastUserRef.current ?? undefined,
          },
        ]);
      }
      activeRunRef.current = null;
      setRunState(false);
    }
  };
  dispatchRef.current = applyEvent;

  useEffect(() => {
    if (!base) return;
    const es = new EventSource(sidecarSseUrl(base, '/events'));
    es.onopen = () => setConnected(true);
    es.onmessage = (m) => {
      let ev: ChatEvent;
      try {
        ev = JSON.parse(m.data) as ChatEvent;
      } catch {
        return;
      }
      if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || ev.type === 'hello') return;
      if (pendingRef.current) {
        bufferRef.current.push(ev);
        return;
      }
      dispatchRef.current(ev);
    };
    es.onerror = () => setConnected(false);
    return () => {
      es.close();
      setConnected(false);
    };
  }, [base]);

  useEffect(() => {
    control.current.stop = () => {
      const rid = activeRunRef.current;
      if (!rid || !base) return;
      cancelRequestedRef.current = true;
      void rpc(base, 'run.cancel', { run_id: rid }).catch(() => undefined);
    };
    return () => {
      control.current.stop = undefined;
    };
  }, [base, control]);

  useEffect(() => {
    if (!base || !workspaceDir) return;
    let alive = true;
    setItems([]);
    void rpc<{ messages: HistoryMessage[] }>(base, 'chat.history', {})
      .then((res) => {
        if (!alive || runningRef.current) return;
        const history: Item[] = [];
        for (const m of res.messages ?? []) {
          if (m.role !== 'user' && m.role !== 'assistant') continue;
          const text = (m.blocks ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text ?? '')
            .join('')
            .trim();
          if (!text) continue;
          history.push({
            kind: m.role === 'user' ? 'user' : 'assistant',
            key: `h-${m.message_id}`,
            text,
          });
        }
        setItems(history);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [base, workspaceDir]);

  useEffect(() => {
    if (!base || !workspaceDir) {
      setAssets([]);
      return;
    }
    let alive = true;
    void rpc<{ assets: AssetItem[] }>(base, 'asset_list', subject ? { subject } : {})
      .then((res) => {
        if (alive) setAssets(res.assets ?? []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, subject, uploading]);

  const send = async (raw?: string) => {
    const text = (raw ?? input).trim();
    if (!text || runningRef.current || !base || !workspaceDir) return;
    const attached = pendingAssets;
    setPendingAssets([]);
    if (raw === undefined) setInput('');
    const refs = attached.map((a) => `[asset:${a.asset_id}#p001] ${a.name}`);
    const payload = refs.length > 0 ? `${text}\n\n附件：${refs.join('；')}` : text;
    lastUserRef.current = payload;
    cancelRequestedRef.current = false;
    setItems((prev) => [
      ...prev,
      {
        kind: 'user',
        key: nextKey(),
        text,
        assets: attached.map((a) => ({ asset_id: a.asset_id, name: a.name })),
      },
    ]);
    setRunState(true);
    pendingRef.current = true;
    bufferRef.current = [];
    try {
      const res = await rpc<{ run_id: string }>(base, 'chat.run', {
        message: payload,
        ...(subject ? { subject } : {}),
      });
      activeRunRef.current = res.run_id;
      pendingRef.current = false;
      const buffered = bufferRef.current;
      bufferRef.current = [];
      for (const ev of buffered) dispatchRef.current(ev);
    } catch (e) {
      pendingRef.current = false;
      bufferRef.current = [];
      activeRunRef.current = null;
      setRunState(false);
      const message =
        e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
      const hint =
        e instanceof SidecarRpcError && (e.code === 'E_CONFIG' || e.code === 'E_NO_CREDENTIAL')
          ? '（请在「设置」中配置 provider/model 与 API Key）'
          : '';
      setItems((prev) => [
        ...prev,
        { kind: 'error', key: nextKey(), text: `发送失败：${message}${hint}`, retryText: payload },
      ]);
    }
  };

  const stop = () => {
    const rid = activeRunRef.current;
    if (!rid || !base) return;
    cancelRequestedRef.current = true;
    void rpc(base, 'run.cancel', { run_id: rid }).catch(() => undefined);
  };

  const upload = async (file: File) => {
    if (!base || !workspaceDir) return;
    setUploading(true);
    try {
      const data_base64 = await readBase64(file);
      const uploaded = await rpc<AssetItem>(base, 'asset.upload', {
        name: file.name,
        mime: file.type || '',
        data_base64,
        ...(subject ? { subject } : {}),
      });
      setPendingAssets((prev) => [...prev, uploaded]);
    } catch (e) {
      const message =
        e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
      setItems((prev) => [...prev, { kind: 'error', key: nextKey(), text: `上传失败：${message}` }]);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <section className="chat-page" aria-label="聊天">
      <header className="chat-head">
        <span className="chat-title">聊天</span>
        <span className="chat-subject">{subject ?? '根（无科目）'}</span>
        <span
          className={`chat-conn${connected ? ' on' : ''}`}
          title={connected ? 'sidecar SSE 已连接' : 'sidecar SSE 未连接'}
        />
      </header>

      <div className="chat-stream" aria-live="polite">
        {items.length === 0 && (
          <div className="chat-empty">发消息开始对话；回答流式展示，工具调用可折叠查看。</div>
        )}
        {items.map((item) => {
          if (item.kind === 'user') {
            return (
              <div key={item.key} className="chat-msg chat-user">
                <div className="chat-bubble">{item.text}</div>
                {item.assets && item.assets.length > 0 && (
                  <div className="chat-attachments">
                    {item.assets.map((a) => (
                      <span key={a.asset_id} className="chat-asset-chip" title={a.asset_id}>
                        📎 {a.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          if (item.kind === 'assistant') {
            return (
              <div key={item.key} className="chat-msg chat-assistant">
                <div className="chat-bubble chat-bubble-md">
                  <MarkdownText text={item.text} />
                  {item.streaming && <span className="chat-cursor">▍</span>}
                </div>
                {item.cancelled && <span className="chat-cancelled">已取消</span>}
              </div>
            );
          }
          if (item.kind === 'tool') {
            return <ToolBlock key={item.key} item={item} />;
          }
          if (item.kind === 'subagent') {
            return (
              <div key={item.key} className={`chat-subagent ${item.status}`} title={item.subagentId}>
                <span className="chat-subagent-name">{item.name}</span>
                <span className="chat-subagent-status">{item.status}</span>
                {item.lastEvent && <span className="chat-subagent-last">{item.lastEvent}</span>}
              </div>
            );
          }
          return (
            <div key={item.key} className="chat-error" role="alert">
              <span>{item.text}</span>
              {item.retryText && (
                <button
                  type="button"
                  className="ws-secondary shell-small-btn"
                  onClick={() => void send(item.retryText)}
                  disabled={running}
                >
                  重试
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="chat-assets">
        <div className="chat-assets-head">
          素材（{assets.length}）
          {pendingAssets.length > 0 && <span className="chat-pending-count"> · 待发送 {pendingAssets.length}</span>}
        </div>
        {pendingAssets.length > 0 && (
          <div className="chat-pending">
            {pendingAssets.map((a) => (
              <span key={a.asset_id} className="chat-asset-chip" title={a.asset_id}>
                📎 {a.name}
              </span>
            ))}
          </div>
        )}
        {assets.length === 0 ? (
          <div className="chat-assets-empty">暂无素材</div>
        ) : (
          <div className="chat-asset-list">
            {assets.map((a) => (
              <div key={a.asset_id} className="chat-asset-row" title={`${a.asset_id} · ${a.mime}`}>
                <span className="chat-asset-name">{a.name}</span>
                <span className="chat-asset-meta">
                  {a.kind} · {a.extract_status ?? ''} · {Math.max(1, Math.round(a.size / 1024))}KB
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <form
        className="chat-composer"
        onSubmit={(ev) => {
          ev.preventDefault();
          void send();
        }}
      >
        <textarea
          className="chat-input"
          rows={2}
          value={input}
          onChange={(ev) => setInput(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey) {
              ev.preventDefault();
              void send();
            }
          }}
          placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
          disabled={!base || !workspaceDir}
          aria-label="聊天输入"
        />
        <div className="chat-composer-actions">
          <input
            ref={fileRef}
            id="chat-file-input"
            className="asset-file"
            type="file"
            accept=".txt,.md,.json,.csv,.js,.ts,.log,.pdf,.png,.jpg,.jpeg,.webp,.gif,text/*,application/pdf,image/*"
            disabled={!base || !workspaceDir || uploading}
            onChange={(ev) => {
              const file = ev.target.files?.[0];
              if (file) void upload(file);
            }}
          />
          <label
            className={`ws-secondary chat-upload${!base || !workspaceDir || uploading ? ' disabled' : ''}`}
            htmlFor="chat-file-input"
          >
            {uploading ? '上传中…' : '附件'}
          </label>
          {running ? (
            <button type="button" className="chat-stop" onClick={stop}>
              停止
            </button>
          ) : (
            <button type="submit" disabled={!input.trim() || !base || !workspaceDir}>
              发送
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
