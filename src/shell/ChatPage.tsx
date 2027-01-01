import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { open } from '@tauri-apps/plugin-dialog';
import { isTauri, readSidecarSse, rpc, SidecarRpcError } from '../sidecar-rpc';
import { MarkdownText, clearWorkspaceImageCache, copyText, invalidateWorkspaceImage } from './MarkdownText';
import { ToolResultView } from './ToolResultView';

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
  conversation_id?: string | number;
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
  approval_id?: string;
  tool?: string;
  args?: Record<string, unknown>;
  timeout_ms?: number;
  subject?: string;
  title?: string;
  title_source?: string;
}

interface ApprovalRequest {
  approval_id: string;
  run_id?: string | null;
  conversation_id?: string | null;
  subject?: string;
  tool: string;
  args: Record<string, unknown>;
  args_summary?: string;
  tool_call_id?: string | null;
  timeout_ms?: number;
}

interface HistoryMessage {
  message_id: string;
  role: string;
  blocks?: ChatBlock[];
}

interface RefGrant {
  ref_id: string;
  name: string;
  path: string;
}

interface SessionInfo {
  conversation_id: string;
  title: string;
  title_source?: string;
  created_at: string;
  updated_at: string;
  knowledge?: { id: string; statement: string };
}

interface SessionsResult {
  subject: string | null;
  active_conversation_id: string | number | null;
  sessions: (Omit<SessionInfo, 'conversation_id'> & {
    conversation_id: string | number;
    active_run_id?: string;
  })[];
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

interface Thread {
  items: Item[];
  loaded: boolean;
  running: boolean;
  activeRunId: string | null;
  pending: boolean;
  buffer: ChatEvent[];
  cancelRequested: boolean;
  lastUserText: string | null;
  runItemStart: number;
}

function messageOf(e: unknown): string {
  return e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
}

function AssistantCopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const onCopy = async () => {
    const ok = await copyText(text);
    setState(ok ? 'ok' : 'fail');
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setState('idle'), 1500);
  };

  return (
    <button
      type="button"
      className="chat-copy-btn"
      aria-label="复制这条回复"
      title={state === 'fail' ? '复制失败' : '复制这条回复'}
      onClick={() => void onCopy()}
    >
      {state === 'ok' ? '已复制' : state === 'fail' ? '复制失败' : '复制'}
    </button>
  );
}

const MUTATING_TOOLS: Record<string, true> = {
  fs_write: true,
  fs_edit: true,
  fs_delete: true,
  panel_save: true,
  git_commit: true,
};

const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const STICK_THRESHOLD = 48;

interface Props {
  base: string | null;
  workspaceDir: string | null;
  subject: string | null;
  control: { current: { stop?: () => void } };
  onRunningChange: (running: boolean) => void;
  onWorkspaceChanged?: () => void;
  queuedPrompt?: { subject: string | null; text: string } | null;
  onQueuedPromptConsumed?: () => void;
  chatTask?: {
    seq: number;
    subject: string | null;
    knowledge: { id: string; statement: string };
  } | null;
}

function emptyThread(): Thread {
  return {
    items: [],
    loaded: false,
    running: false,
    activeRunId: null,
    pending: false,
    buffer: [],
    cancelRequested: false,
    lastUserText: null,
    runItemStart: 0,
  };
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

function ToolBlock({
  item,
  base,
}: {
  item: Extract<Item, { kind: 'tool' }>;
  base: string | null;
}) {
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
        {item.argsSummary && (
          <div className="chat-tool-line">
            <span className="chat-tool-label">参数：</span>
            <MarkdownText text={item.argsSummary} base={base} />
          </div>
        )}
        {item.resultSummary && (
          <div className="chat-tool-line">
            <span className="chat-tool-label">结果：</span>
            <ToolResultView text={item.resultSummary} base={base} />
          </div>
        )}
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

function historyToItems(messages: HistoryMessage[] | undefined): Item[] {
  const items: Item[] = [];
  for (const m of messages ?? []) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = (m.blocks ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
      .trim();
    if (!text) continue;
    items.push({
      kind: m.role === 'user' ? 'user' : 'assistant',
      key: `h-${m.message_id}`,
      text,
    });
  }
  return items;
}

export function ChatPage({
  base,
  workspaceDir,
  subject,
  control,
  onRunningChange,
  onWorkspaceChanged,
  queuedPrompt,
  onQueuedPromptConsumed,
  chatTask = null,
}: Props) {
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [sessionsLoadedKey, setSessionsLoadedKey] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [pendingAssets, setPendingAssets] = useState<AssetItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [refGrants, setRefGrants] = useState<Record<string, RefGrant[]>>({});
  const [refInputOpen, setRefInputOpen] = useState(false);
  const [refPath, setRefPath] = useState('');
  const [refError, setRefError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalBusy, setApprovalBusy] = useState<Record<string, boolean>>({});
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [stick, setStick] = useState(true);
  const approvalBusyRef = useRef<Record<string, boolean>>({});

  const threadsRef = useRef<Record<string, Thread>>({});
  const pendingEventsRef = useRef<Record<string, ChatEvent[]>>({});
  const conversationSubjectsRef = useRef<Record<string, string | null>>({});
  const conversationIdRef = useRef<string | null>(null);
  const subjectRef = useRef<string | null>(subject);
  const workspaceRef = useRef<string | null>(workspaceDir);
  const keySeqRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const inputComposingRef = useRef(false);
  const refInputComposingRef = useRef(false);
  const handledChatTaskRef = useRef(0);
  const createSeqRef = useRef(0);
  const creatingRef = useRef(false);
  const deleteSeqRef = useRef(0);
  const deletingRef = useRef(false);
  const chatTaskReqRef = useRef(0);
  const renameSeqRef = useRef(0);
  const toolPathsRef = useRef<Record<string, string>>({});
  const imageClearTimerRef = useRef<number | null>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const endSentinelRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  subjectRef.current = subject;
  workspaceRef.current = workspaceDir;

  const nextKey = () => {
    keySeqRef.current += 1;
    return `k${keySeqRef.current}`;
  };

  // Coalesce whole-cache invalidations (e.g. run.ended) instead of clearing on every tool event.
  const scheduleImageCacheClear = () => {
    if (imageClearTimerRef.current !== null) return;
    imageClearTimerRef.current = window.setTimeout(() => {
      imageClearTimerRef.current = null;
      clearWorkspaceImageCache();
    }, 150);
  };

  const toolPathOf = (ev: ChatEvent): string | null => {
    if (ev.type === 'tool.started' && ev.tool_call_id) {
      const match = /"(?:path|file_path|target)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(ev.args_summary ?? '');
      if (!match) return null;
      try {
        const path = JSON.parse(`"${match[1]}"`) as string;
        if (typeof path === 'string' && path) toolPathsRef.current[ev.tool_call_id] = path;
        return path;
      } catch {
        return null;
      }
    }
    if (ev.type === 'tool.ended' && ev.tool_call_id) {
      const path = toolPathsRef.current[ev.tool_call_id] ?? null;
      delete toolPathsRef.current[ev.tool_call_id];
      return path;
    }
    return null;
  };

  const commitThreads = (fn: (prev: Record<string, Thread>) => Record<string, Thread>) => {
    const next = fn(threadsRef.current);
    threadsRef.current = next;
    setThreads(next);
  };

  const patchThread = (convId: string, fn: (cur: Thread) => Thread) => {
    commitThreads((prev) => {
      const cur = prev[convId] ?? emptyThread();
      return { ...prev, [convId]: fn(cur) };
    });
  };

  const activeThread = conversationId ? threads[conversationId] : undefined;
  const activeSession = sessions.find((s) => s.conversation_id === conversationId);
  const items = activeThread?.items ?? [];
  const running = Boolean(activeThread?.running);
  const activeRefGrants = conversationId ? (refGrants[conversationId] ?? []) : [];

  const setStickValue = (next: boolean) => {
    if (stickRef.current === next) return;
    stickRef.current = next;
    setStick(next);
  };

  useLayoutEffect(() => {
    if (!stickRef.current) return;
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeThread?.items, conversationId, stick]);

  useEffect(() => {
    setStickValue(true);
  }, [base, workspaceDir, subject, conversationId]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    setStickValue(el.scrollHeight - el.clientHeight - el.scrollTop <= STICK_THRESHOLD);
  };

  const scrollToBottom = () => {
    setStickValue(true);
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Late layout growth (images, Mermaid SVGs, highlighting) doesn't re-run the
  // React scroll effect; follow the bottom sentinel while stuck to the bottom.
  useEffect(() => {
    const el = streamRef.current;
    const sentinel = endSentinelRef.current;
    if (!el || !sentinel) return;
    let raf = 0;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry || entry.isIntersecting || !stickRef.current) return;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          if (!stickRef.current) return;
          const cur = streamRef.current;
          if (cur) cur.scrollTop = cur.scrollHeight;
        });
      },
      { root: el, threshold: 0 },
    );
    observer.observe(sentinel);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [base, workspaceDir, subject, conversationId]);

  useEffect(() => {
    onRunningChange(running);
  }, [running, onRunningChange]);

  useEffect(() => {
    if (renaming) renameInputRef.current?.select();
  }, [renaming]);

  useEffect(() => {
    return () => {
      if (imageClearTimerRef.current !== null) {
        window.clearTimeout(imageClearTimerRef.current);
        imageClearTimerRef.current = null;
      }
    };
  }, []);

  const applyEvent = (convId: string, ev: ChatEvent) => {
    const thread = threadsRef.current[convId];
    if (!thread) return;
    if (ev.type === 'subagent.status') {
      const rid = thread.activeRunId;
      if (!rid) return;
      if (ev.parent_run_id && ev.parent_run_id !== rid) return;
      const id = ev.subagent_id ?? '';
      if (!id) return;
      patchThread(convId, (cur) => {
        const prev = cur.items;
        const idx = prev.findIndex((i) => i.kind === 'subagent' && i.subagentId === id);
        if (idx < 0) {
          return {
            ...cur,
            items: [
              ...prev,
              {
                kind: 'subagent',
                key: `sub-${id}`,
                subagentId: id,
                name: ev.name ?? id,
                status: ev.status ?? 'queued',
                lastEvent: ev.last_event,
              },
            ],
          };
        }
        const copy = prev.slice();
        const current = copy[idx];
        if (current.kind !== 'subagent') return cur;
        copy[idx] = {
          ...current,
          name: ev.name ?? current.name,
          status: ev.status ?? current.status,
          lastEvent: ev.last_event ?? current.lastEvent,
        };
        return { ...cur, items: copy };
      });
      return;
    }
    if (ev.type === 'run.started' && ev.run_id) {
      patchThread(convId, (cur) => ({
        ...cur,
        activeRunId: ev.run_id ?? null,
        running: true,
        pending: false,
        cancelRequested: false,
        runItemStart: cur.activeRunId === ev.run_id ? cur.runItemStart : cur.items.length,
      }));
      return;
    }
    const rid = thread.activeRunId;
    if (!rid || ev.run_id !== rid) return;

    if (ev.type === 'message.delta') {
      const delta = ev.text_delta ?? '';
      if (!delta) return;
      patchThread(convId, (cur) => {
        const prev = cur.items;
        for (let i = prev.length - 1; i >= 0; i -= 1) {
          const item = prev[i];
          if (item.kind === 'assistant' && item.streaming) {
            const copy = prev.slice();
            copy[i] = { ...item, text: item.text + delta };
            return { ...cur, items: copy };
          }
        }
        return { ...cur, items: [...prev, { kind: 'assistant', key: nextKey(), text: delta, streaming: true }] };
      });
      return;
    }

    if (ev.type === 'message.completed') {
      if (ev.role !== 'assistant') return;
      const finalText = (ev.blocks ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
      patchThread(convId, (cur) => {
        const prev = cur.items;
        for (let i = prev.length - 1; i >= 0; i -= 1) {
          const item = prev[i];
          if (item.kind === 'assistant' && item.streaming) {
            const copy = prev.slice();
            copy[i] = { ...item, text: finalText || item.text, streaming: false };
            return { ...cur, items: copy };
          }
        }
        return finalText
          ? { ...cur, items: [...prev, { kind: 'assistant', key: nextKey(), text: finalText, streaming: false }] }
          : cur;
      });
      return;
    }

    if (ev.type === 'tool.started') {
      const callId = ev.tool_call_id ?? '';
      patchThread(convId, (cur) => {
        const prev = cur.items;
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx >= 0) {
          const current = prev[idx];
          if (current.kind !== 'tool') return cur;
          const copy = prev.slice();
          copy[idx] = {
            ...current,
            name: ev.name ?? current.name,
            argsSummary: ev.args_summary ?? current.argsSummary,
            status: 'running',
          };
          return { ...cur, items: copy };
        }
        return {
          ...cur,
          items: [
            ...prev,
            {
              kind: 'tool',
              key: nextKey(),
              callId,
              name: ev.name ?? 'unknown',
              argsSummary: ev.args_summary ?? '',
              status: 'running',
            },
          ],
        };
      });
      return;
    }

    if (ev.type === 'tool.ended') {
      const callId = ev.tool_call_id ?? '';
      patchThread(convId, (cur) => {
        const prev = cur.items;
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx >= 0) {
          const current = prev[idx];
          if (current.kind !== 'tool') return cur;
          const copy = prev.slice();
          copy[idx] = {
            ...current,
            name: ev.name ?? current.name,
            status: ev.status ?? 'ok',
            resultSummary: ev.result_summary ?? current.resultSummary,
            error: ev.error,
          };
          return { ...cur, items: copy };
        }
        return {
          ...cur,
          items: [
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
          ],
        };
      });
      return;
    }

    if (ev.type === 'tool.image') {
      const callId = ev.tool_call_id ?? '';
      const data = ev.data_base64 ?? '';
      if (!data) return;
      patchThread(convId, (cur) => {
        const prev = cur.items;
        const idx = prev.findIndex((i) => i.kind === 'tool' && i.callId === callId);
        if (idx < 0) return cur;
        const current = prev[idx];
        if (current.kind !== 'tool') return cur;
        const copy = prev.slice();
        copy[idx] = {
          ...current,
          images: [...(current.images ?? []), { mime: ev.mime ?? 'image/png', data }],
        };
        return { ...cur, items: copy };
      });
      return;
    }

    if (ev.type === 'run.ended') {
      const status = ev.status ?? 'completed';
      const cancelled = status === 'cancelled' || (thread.cancelRequested && status === 'error');
      patchThread(convId, (cur) => {
        const startIndex = cur.runItemStart ?? 0;
        let next = cur.items.map((item) =>
          item.kind === 'assistant' && item.streaming ? { ...item, streaming: false, cancelled } : item,
        );
        if (cancelled) {
          for (let i = next.length - 1; i >= startIndex; i -= 1) {
            const item = next[i];
            if (item.kind !== 'assistant') continue;
            if (item.cancelled) break;
            next = next.slice();
            next[i] = { ...item, cancelled: true };
            break;
          }
        }
        if (!cancelled && (status === 'error' || ev.error)) {
          next = [
            ...next,
            {
              kind: 'error',
              key: nextKey(),
              text: `运行失败：${ev.error ?? status}`,
              retryText: cur.lastUserText ?? undefined,
            },
          ];
        }
        return {
          ...cur,
          items: next,
          activeRunId: null,
          running: false,
          pending: false,
          buffer: [],
          cancelRequested: false,
          runItemStart: 0,
        };
      });
    }
  };

  const handleApprovalEvent = (ev: ChatEvent) => {
    if (ev.type === 'approval.request' && ev.approval_id) {
      setApprovalError(null);
      setApprovals((prev) =>
        prev.some((a) => a.approval_id === ev.approval_id)
          ? prev
          : [
              ...prev,
              {
                approval_id: ev.approval_id as string,
                run_id: ev.run_id ?? null,
                conversation_id:
                  ev.conversation_id === undefined || ev.conversation_id === null
                    ? null
                    : String(ev.conversation_id),
                subject: ev.subject,
                tool: ev.tool ?? 'unknown',
                args: ev.args ?? {},
                args_summary: ev.args_summary,
                tool_call_id: ev.tool_call_id ?? null,
                timeout_ms: ev.timeout_ms,
              },
            ],
      );
      return;
    }
    if (ev.type === 'run.ended' && ev.run_id) {
      setApprovals((prev) => prev.filter((a) => a.run_id !== ev.run_id));
      return;
    }
    if (ev.type === 'tool.ended' && ev.tool_call_id) {
      setApprovals((prev) => prev.filter((a) => a.tool_call_id !== ev.tool_call_id));
    }
  };

  const respondApproval = async (approvalId: string, decision: 'approve' | 'deny') => {
    if (!base || approvalBusyRef.current[approvalId]) return;
    approvalBusyRef.current[approvalId] = true;
    setApprovalError(null);
    setApprovalBusy((prev) => ({ ...prev, [approvalId]: true }));
    try {
      await rpc(base, 'approval.respond', { approval_id: approvalId, decision });
      setApprovals((prev) => prev.filter((a) => a.approval_id !== approvalId));
    } catch (e) {
      if (e instanceof SidecarRpcError && e.code === 'E_NOT_FOUND') {
        setApprovals((prev) => prev.filter((a) => a.approval_id !== approvalId));
      } else {
        setApprovalError(`回应失败：${messageOf(e)}`);
      }
    } finally {
      delete approvalBusyRef.current[approvalId];
      setApprovalBusy((prev) => {
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    }
  };

  const reconcileRef = useRef<() => Promise<void>>(async () => undefined);
  reconcileRef.current = async () => {
    if (!base || !workspaceDir) return;
    const cid = conversationIdRef.current;
    const subj = subjectRef.current;
    const params = subj ? { subject: subj } : {};
    const stillSame = () =>
      workspaceRef.current === workspaceDir &&
      (subjectRef.current ?? '') === (subj ?? '') &&
      conversationIdRef.current === cid;
    try {
      const listRes = await rpc<SessionsResult>(base, 'chat.sessions.list', params);
      if (!stillSame()) return;
      const list = (listRes.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) }));
      setSessions(list);
      const listRuns = new Map<string, string | null>();
      for (const s of list) listRuns.set(s.conversation_id, s.active_run_id ?? null);

      const ids = new Set<string>();
      if (cid) ids.add(cid);
      for (const [id, thread] of Object.entries(threadsRef.current)) {
        if (thread?.loaded && !thread.pending && (thread.running || thread.activeRunId)) ids.add(id);
      }

      const attach = (id: string, runId: string) => {
        const cached = pendingEventsRef.current[id] ?? [];
        delete pendingEventsRef.current[id];
        patchThread(id, (cur) => ({
          ...cur,
          running: true,
          activeRunId: runId,
          pending: false,
          cancelRequested: false,
          buffer: [],
          runItemStart: cur.items.length,
        }));
        for (const ev of cached.filter((e) => e.run_id === runId)) applyEvent(id, ev);
      };

      const settleFromHistory = (id: string, messages: HistoryMessage[]) => {
        const rebuilt = historyToItems(messages);
        patchThread(id, (cur) => ({
          ...cur,
          items:
            rebuilt.length > 0
              ? rebuilt
              : cur.items.map((item) =>
                  item.kind === 'assistant' && item.streaming ? { ...item, streaming: false } : item,
                ),
          running: false,
          activeRunId: null,
          pending: false,
          buffer: [],
          cancelRequested: false,
          runItemStart: 0,
        }));
      };

      for (const id of ids) {
        if (!stillSame()) return;
        const local = threadsRef.current[id];
        if (!local || !local.loaded || local.pending) continue;
        const inList = listRuns.has(id);
        const listRun = inList ? listRuns.get(id) ?? null : null;
        if (inList) {
          if (listRun) {
            if (local.activeRunId !== listRun || !local.running) attach(id, listRun);
            continue;
          }
          if (!local.activeRunId && !local.running) continue;
        } else {
          if (!local.activeRunId && !local.running) continue;
          if (!Object.prototype.hasOwnProperty.call(conversationSubjectsRef.current, id)) continue;
        }
        const threadSubject = inList ? subj : conversationSubjectsRef.current[id] ?? null;
        let hist: { messages: HistoryMessage[]; active_run?: { run_id?: string } | null };
        try {
          hist = await rpc<{ messages: HistoryMessage[]; active_run?: { run_id?: string } | null }>(
            base,
            'chat.history',
            { ...(threadSubject ? { subject: threadSubject } : {}), conversation_id: id },
          );
        } catch {
          continue;
        }
        if (!stillSame()) return;
        const cur = threadsRef.current[id];
        if (!cur || !cur.loaded || cur.pending) continue;
        const historyRun =
          typeof hist.active_run?.run_id === 'string' && hist.active_run.run_id ? hist.active_run.run_id : null;
        const serverRunId = historyRun ?? listRun;
        if (serverRunId) {
          if (cur.activeRunId !== serverRunId || !cur.running) attach(id, serverRunId);
          continue;
        }
        if (!cur.activeRunId && !cur.running) continue;
        settleFromHistory(id, hist.messages ?? []);
      }
    } catch {
      // reconnect reconcile is best-effort
    }
  };

  const routeEvent = (ev: ChatEvent) => {
    if (ev.type === 'chat.session.renamed') {
      const cid = ev.conversation_id === undefined || ev.conversation_id === null ? '' : String(ev.conversation_id);
      const title = typeof ev.title === 'string' ? ev.title : '';
      if (cid && title) {
        setSessions((prev) =>
          prev.map((s) =>
            s.conversation_id === cid
              ? { ...s, title, ...(ev.title_source ? { title_source: ev.title_source } : {}) }
              : s,
          ),
        );
      }
      return;
    }
    handleApprovalEvent(ev);
    if (ev.type === 'tool.started' || ev.type === 'tool.ended') {
      const path = toolPathOf(ev);
      if (
        ev.type === 'tool.ended' &&
        ev.status === 'ok' &&
        MUTATING_TOOLS[ev.name ?? ''] === true &&
        path &&
        IMAGE_PATH_RE.test(path)
      ) {
        invalidateWorkspaceImage(path);
      }
    }
    if (ev.type === 'run.ended') {
      scheduleImageCacheClear();
      onWorkspaceChanged?.();
    } else if (ev.type === 'tool.ended' && ev.status === 'ok' && MUTATING_TOOLS[ev.name ?? ''] === true) {
      onWorkspaceChanged?.();
    }
    const rawConvId = ev.conversation_id ?? conversationIdRef.current;
    const convId = rawConvId === null || rawConvId === undefined ? '' : String(rawConvId);
    if (!convId) return;
    const thread = threadsRef.current[convId];
    if (!thread || !thread.loaded) {
      if (thread?.pending) {
        patchThread(convId, (cur) => ({ ...cur, buffer: [...cur.buffer, ev] }));
      } else {
        const list = pendingEventsRef.current[convId] ?? [];
        if (list.length < 2000) list.push(ev);
        pendingEventsRef.current[convId] = list;
      }
      return;
    }
    if (thread.pending) {
      patchThread(convId, (cur) => ({ ...cur, buffer: [...cur.buffer, ev] }));
      return;
    }
    applyEvent(convId, ev);
  };

  useEffect(() => {
    if (!base) return;
    let closed = false;
    let openedOnce = false;
    let controller: AbortController | null = null;
    const connect = async () => {
      while (!closed) {
        controller = new AbortController();
        try {
          await readSidecarSse(base, '/events', {
            signal: controller.signal,
            onOpen: () => {
              setConnected(true);
              if (openedOnce) void reconcileRef.current();
              openedOnce = true;
            },
            onData: (raw) => {
              let ev: ChatEvent;
              try {
                ev = JSON.parse(raw) as ChatEvent;
              } catch {
                return;
              }
              if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || ev.type === 'hello') return;
              routeEvent(ev);
            },
          });
        } catch {
          // reconnect below
        }
        if (closed) return;
        setConnected(false);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    void connect();
    return () => {
      closed = true;
      controller?.abort();
      setConnected(false);
    };
    // routeEvent reads current state through refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  useEffect(() => {
    control.current.stop = () => {
      const cid = conversationIdRef.current;
      if (!cid || !base) return;
      const thread = threadsRef.current[cid];
      if (!thread || (!thread.activeRunId && !thread.pending)) return;
      patchThread(cid, (cur) => ({ ...cur, cancelRequested: true }));
      if (thread.activeRunId) {
        void rpc(base, 'run.cancel', { run_id: thread.activeRunId }).catch(() => undefined);
      }
    };
    return () => {
      control.current.stop = undefined;
    };
  }, [base, control]);

  const loadRefGrants = async (convId: string) => {
    if (!base || !convId) return;
    try {
      const res = await rpc<{ grants: RefGrant[] }>(base, 'ref.list', { conversation_id: convId });
      setRefGrants((prev) => ({ ...prev, [convId]: res.grants ?? [] }));
    } catch {
      // ref.list failure leaves the chip list empty for this conversation
    }
  };

  const loadHistory = async (convId: string, params: Record<string, unknown>, isAlive: () => boolean) => {
    if (!base) return;
    if (threadsRef.current[convId]?.loaded) return;
    try {
      const res = await rpc<{ messages: HistoryMessage[]; active_run?: { run_id?: string } | null }>(
        base,
        'chat.history',
        {
          ...params,
          conversation_id: convId,
        },
      );
      if (!isAlive()) return;
      const history = historyToItems(res.messages);
      const cached = pendingEventsRef.current[convId] ?? [];
      delete pendingEventsRef.current[convId];
      const endedRuns = new Set(
        cached.filter((e) => e.type === 'run.ended' && e.run_id).map((e) => e.run_id as string),
      );
      const openRunIds = cached
        .filter((e) => e.type === 'run.started' && e.run_id && !endedRuns.has(e.run_id))
        .map((e) => e.run_id as string);
      const activeRunId =
        typeof res.active_run?.run_id === 'string' && res.active_run.run_id
          ? res.active_run.run_id
          : openRunIds.length > 0
            ? openRunIds[openRunIds.length - 1]
            : null;
      const replay = activeRunId ? cached.filter((e) => e.run_id === activeRunId) : [];
      patchThread(convId, (cur) => {
        if (cur.loaded) return cur;
        return {
          ...cur,
          items: history,
          loaded: true,
          ...(activeRunId
            ? { running: true, activeRunId, pending: false, runItemStart: history.length }
            : {}),
        };
      });
      if (activeRunId) {
        for (const ev of replay) applyEvent(convId, ev);
      }
    } catch {
      // history load failure leaves the thread empty
    }
  };

  useEffect(() => {
    threadsRef.current = {};
    pendingEventsRef.current = {};
    conversationSubjectsRef.current = {};
    setThreads({});
    setApprovals([]);
    setApprovalBusy({});
    approvalBusyRef.current = {};
    setApprovalError(null);
    renameSeqRef.current += 1;
    clearWorkspaceImageCache();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, workspaceDir]);

  useEffect(() => {
    if (!base || !workspaceDir) return;
    let alive = true;
    const isAlive = () => alive;
    conversationIdRef.current = null;
    setConversationId(null);
    setSessions([]);
    setSessionsLoadedKey(null);
    setSessionError(null);
    setPendingAssets([]);
    setRefGrants({});
    setRefInputOpen(false);
    setRefPath('');
    setRefError(null);
    setRenaming(false);
    setRenameDraft('');
    setRenameError(null);
    setRenameSaving(false);
    setCreating(false);
    creatingRef.current = false;
    setDeleting(false);
    deletingRef.current = false;
    createSeqRef.current += 1;
    deleteSeqRef.current += 1;
    chatTaskReqRef.current += 1;
    renameSeqRef.current += 1;
    const params = subject ? { subject } : {};
    void rpc<SessionsResult>(base, 'chat.sessions.list', params)
      .then(async (res) => {
        if (!alive) return;
        const list = (res.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) }));
        for (const s of list) conversationSubjectsRef.current[s.conversation_id] = subject;
        setSessions(list);
        const rawActive = res.active_conversation_id ?? res.sessions?.[0]?.conversation_id ?? null;
        const active = rawActive === null || rawActive === undefined ? null : String(rawActive);
        conversationIdRef.current = active;
        setConversationId(active);
        setSessionsLoadedKey(subject ?? '');
        if (active) {
          await loadHistory(active, params, isAlive);
          void loadRefGrants(active);
        }
      })
      .catch((e) => {
        if (!alive) return;
        const message =
          e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
        setSessionError(`加载会话失败：${message}`);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, workspaceDir, subject]);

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

  const selectSession = async (nextId: string) => {
    if (!base || !nextId) return;
    renameSeqRef.current += 1;
    setRenameSaving(false);
    conversationIdRef.current = nextId;
    conversationSubjectsRef.current[nextId] = subject;
    setConversationId(nextId);
    setPendingAssets([]);
    setRefInputOpen(false);
    setRefPath('');
    setRefError(null);
    setRenaming(false);
    setRenameDraft('');
    setRenameError(null);
    const params = subject ? { subject } : {};
    void rpc(base, 'chat.sessions.select', { conversation_id: nextId }).catch(() => undefined);
    void loadRefGrants(nextId);
    await loadHistory(nextId, params, () => true);
  };

  const createSession = async () => {
    if (!base || creatingRef.current) return;
    const reqSeq = ++createSeqRef.current;
    const reqSubject = subject;
    const reqWorkspace = workspaceDir;
    creatingRef.current = true;
    setCreating(true);
    setSessionError(null);
    try {
      const res = await rpc<SessionsResult>(base, 'chat.sessions.create', reqSubject ? { subject: reqSubject } : {});
      if (reqSeq !== createSeqRef.current || subjectRef.current !== reqSubject || workspaceRef.current !== reqWorkspace) {
        return;
      }
      setSessions((res.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) })));
      const rawActive = res.active_conversation_id;
      const active = rawActive === null || rawActive === undefined ? null : String(rawActive);
      if (active) {
        conversationIdRef.current = active;
        conversationSubjectsRef.current[active] = reqSubject;
        setConversationId(active);
        patchThread(active, () => ({ ...emptyThread(), loaded: true }));
      }
      setInput('');
      setPendingAssets([]);
      setRefInputOpen(false);
      setRefPath('');
      setRefError(null);
      renameSeqRef.current += 1;
      setRenameSaving(false);
      setRenaming(false);
      setRenameDraft('');
      setRenameError(null);
      if (active) void loadRefGrants(active);
    } catch (e) {
      if (reqSeq === createSeqRef.current && subjectRef.current === reqSubject && workspaceRef.current === reqWorkspace) {
        const message =
          e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
        setSessionError(`新建会话失败：${message}`);
      }
    } finally {
      if (reqSeq === createSeqRef.current) {
        creatingRef.current = false;
        setCreating(false);
      }
    }
  };

  const deleteSession = async () => {
    if (!base || deletingRef.current) return;
    const cid = conversationIdRef.current;
    const session = sessions.find((s) => s.conversation_id === cid);
    if (!cid || !session) return;
    if (!window.confirm(`确认删除会话「${session.title}」？此操作不可撤销。`)) return;
    const reqSeq = ++deleteSeqRef.current;
    const reqSubject = subjectRef.current;
    const reqWorkspace = workspaceRef.current;
    deletingRef.current = true;
    setDeleting(true);
    setSessionError(null);
    try {
      const res = await rpc<SessionsResult>(base, 'chat.sessions.delete', { conversation_id: cid });
      if (
        reqSeq !== deleteSeqRef.current ||
        subjectRef.current !== reqSubject ||
        workspaceRef.current !== reqWorkspace
      ) {
        return;
      }
      const list = (res.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) }));
      setSessions(list);
      commitThreads((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, cid)) return prev;
        const next = { ...prev };
        delete next[cid];
        return next;
      });
      delete pendingEventsRef.current[cid];
      delete conversationSubjectsRef.current[cid];
      setRefGrants((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, cid)) return prev;
        const next = { ...prev };
        delete next[cid];
        return next;
      });
      const current = conversationIdRef.current;
      const currentAlive = current !== null && list.some((s) => s.conversation_id === current);
      if (current === cid || !currentAlive) {
        const rawActive = res.active_conversation_id ?? list[0]?.conversation_id ?? null;
        const active = rawActive === null || rawActive === undefined ? null : String(rawActive);
        conversationIdRef.current = active;
        if (active) conversationSubjectsRef.current[active] = reqSubject;
        setConversationId(active);
        setPendingAssets([]);
        setRefInputOpen(false);
        setRefPath('');
        setRefError(null);
        renameSeqRef.current += 1;
        setRenameSaving(false);
        setRenaming(false);
        setRenameDraft('');
        setRenameError(null);
        if (active) {
          const params = reqSubject ? { subject: reqSubject } : {};
          void loadHistory(
            active,
            params,
            () =>
              deleteSeqRef.current === reqSeq &&
              subjectRef.current === reqSubject &&
              workspaceRef.current === reqWorkspace &&
              conversationIdRef.current === active,
          );
          void loadRefGrants(active);
        }
      }
    } catch (e) {
      if (
        reqSeq === deleteSeqRef.current &&
        subjectRef.current === reqSubject &&
        workspaceRef.current === reqWorkspace
      ) {
        setSessionError(`删除会话失败：${messageOf(e)}`);
      }
    } finally {
      if (reqSeq === deleteSeqRef.current) {
        deletingRef.current = false;
        setDeleting(false);
      }
    }
  };

  const openRename = () => {
    if (!base || !conversationId || !activeSession) return;
    setRenameDraft(activeSession.title);
    setRenameError(null);
    setRenaming(true);
  };

  const cancelRename = () => {
    if (renameSaving) return;
    setRenaming(false);
    setRenameDraft('');
    setRenameError(null);
  };

  const submitRename = async () => {
    const cid = conversationIdRef.current;
    if (!base || !cid || renameSaving) return;
    const title = renameDraft.trim();
    if (!title) {
      setRenameError('标题不能为空');
      return;
    }
    if (title.length > 80) {
      setRenameError('标题不能超过 80 个字符');
      return;
    }
    const reqId = ++renameSeqRef.current;
    const reqSubject = subjectRef.current;
    const reqWorkspace = workspaceRef.current;
    setRenameSaving(true);
    setRenameError(null);
    try {
      const res = await rpc<SessionsResult>(base, 'chat.sessions.rename', { conversation_id: cid, title });
      if (
        reqId !== renameSeqRef.current ||
        (subjectRef.current ?? '') !== (reqSubject ?? '') ||
        workspaceRef.current !== reqWorkspace ||
        conversationIdRef.current !== cid
      ) {
        return;
      }
      setSessions((res.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) })));
      setRenaming(false);
      setRenameDraft('');
    } catch (e) {
      if (
        reqId === renameSeqRef.current &&
        (subjectRef.current ?? '') === (reqSubject ?? '') &&
        workspaceRef.current === reqWorkspace &&
        conversationIdRef.current === cid
      ) {
        setRenameError(`改名失败：${messageOf(e)}`);
      }
    } finally {
      if (reqId === renameSeqRef.current) setRenameSaving(false);
    }
  };

  const send = async (raw?: string, attachOverride?: AssetItem[]) => {
    const text = (raw ?? input).trim();
    const cid = conversationIdRef.current;
    if (!text || !cid || !base || !workspaceDir) return;
    const thread = threadsRef.current[cid];
    if (thread?.running || thread?.pending) return;
    setStickValue(true);
    const attached = attachOverride ?? pendingAssets;
    setPendingAssets([]);
    if (raw === undefined) setInput('');
    const refs = attached.map((a) => `[asset:${a.asset_id}#p001] ${a.name}`);
    const payload = refs.length > 0 ? `${text}\n\n附件：${refs.join('；')}` : text;
    const convSubject = Object.prototype.hasOwnProperty.call(conversationSubjectsRef.current, cid)
      ? conversationSubjectsRef.current[cid]
      : subjectRef.current;
    const optimisticKey = nextKey();
    patchThread(cid, (cur) => ({
      ...cur,
      loaded: true,
      items: [
        ...cur.items,
        {
          kind: 'user',
          key: optimisticKey,
          text,
          assets: attached.map((a) => ({ asset_id: a.asset_id, name: a.name })),
        },
      ],
      running: true,
      pending: true,
      buffer: [],
      activeRunId: null,
      cancelRequested: false,
      lastUserText: payload,
      runItemStart: cur.items.length + 1,
    }));
    try {
      const res = await rpc<{ run_id: string; conversation_id: string }>(base, 'chat.run', {
        message: payload,
        conversation_id: cid,
        ...(convSubject ? { subject: convSubject } : {}),
      });
      const buffered = threadsRef.current[cid]?.buffer ?? [];
      const cancelRequested = threadsRef.current[cid]?.cancelRequested === true;
      patchThread(cid, (cur) => ({ ...cur, activeRunId: res.run_id, pending: false, buffer: [] }));
      if (cancelRequested) {
        void rpc(base, 'run.cancel', { run_id: res.run_id }).catch(() => undefined);
      }
      for (const ev of buffered) applyEvent(cid, ev);
    } catch (e) {
      if (
        e instanceof SidecarRpcError &&
        e.code === 'E_CONFLICT' &&
        typeof e.data?.run_id === 'string' &&
        e.data.run_id
      ) {
        const activeRunId = e.data.run_id;
        const buffered = threadsRef.current[cid]?.buffer ?? [];
        patchThread(cid, (cur) => {
          const items = cur.items.filter((item) => !(item.kind === 'user' && item.key === optimisticKey));
          const nextItems: Item[] = [
            ...items,
            {
              kind: 'error',
              key: nextKey(),
              text: '运行仍在进行中，已附着到进行中的运行；刚才的消息未发送。',
            },
          ];
          return {
            ...cur,
            items: nextItems,
            pending: false,
            buffer: [],
            running: true,
            activeRunId,
            cancelRequested: false,
            runItemStart: nextItems.length,
          };
        });
        if (raw === undefined) {
          setInput((prev) => (prev.trim() ? prev : text));
          if (attachOverride === undefined && attached.length > 0) {
            setPendingAssets((prev) => (prev.length > 0 ? prev : attached));
          }
        }
        for (const ev of buffered.filter((item) => item.run_id === activeRunId)) applyEvent(cid, ev);
        return;
      }
      const message =
        e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
      const hint =
        e instanceof SidecarRpcError && (e.code === 'E_CONFIG' || e.code === 'E_NO_CREDENTIAL')
          ? '（请在「设置」中配置 provider/model 与 API Key）'
          : '';
      patchThread(cid, (cur) => ({
        ...cur,
        pending: false,
        buffer: [],
        activeRunId: null,
        running: false,
        cancelRequested: false,
        runItemStart: 0,
        items: [
          ...cur.items,
          { kind: 'error', key: nextKey(), text: `发送失败：${message}${hint}`, retryText: payload },
        ],
      }));
    }
  };

  useEffect(() => {
    if (!queuedPrompt || !base || !workspaceDir || !conversationId) return;
    if ((queuedPrompt.subject ?? '') !== (subject ?? '')) return;
    const thread = threadsRef.current[conversationId];
    if (!thread?.loaded || thread.running || thread.pending) return;
    onQueuedPromptConsumed?.();
    void send(queuedPrompt.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedPrompt, base, workspaceDir, conversationId, threads, subject, onQueuedPromptConsumed]);

  useEffect(() => {
    if (!chatTask || !base || !workspaceDir) return;
    if (chatTask.seq === handledChatTaskRef.current) return;
    const key = chatTask.subject ?? '';
    if ((subject ?? '') !== key) return;
    if (sessionsLoadedKey !== key) return;
    handledChatTaskRef.current = chatTask.seq;
    const reqId = ++chatTaskReqRef.current;
    const reqSubject = chatTask.subject;
    const reqWorkspace = workspaceDir;
    const prompt = `请解释这个知识点（id=${chatTask.knowledge.id}）：${chatTask.knowledge.statement}`;
    void (async () => {
      setSessionError(null);
      try {
        const res = await rpc<SessionsResult>(base, 'chat.sessions.create', {
          ...(reqSubject ? { subject: reqSubject } : {}),
          knowledge: chatTask.knowledge,
        });
        if (
          chatTaskReqRef.current !== reqId ||
          (subjectRef.current ?? '') !== (reqSubject ?? '') ||
          workspaceRef.current !== reqWorkspace
        ) {
          return;
        }
        setSessions((res.sessions ?? []).map((s) => ({ ...s, conversation_id: String(s.conversation_id) })));
        const rawActive = res.active_conversation_id;
        const active = rawActive === null || rawActive === undefined ? null : String(rawActive);
        if (!active) return;
        conversationIdRef.current = active;
        conversationSubjectsRef.current[active] = reqSubject;
        setConversationId(active);
        patchThread(active, () => ({ ...emptyThread(), loaded: true }));
        setInput('');
        setPendingAssets([]);
        await send(prompt, []);
      } catch (e) {
        if (
          chatTaskReqRef.current !== reqId ||
          (subjectRef.current ?? '') !== (reqSubject ?? '') ||
          workspaceRef.current !== reqWorkspace
        ) {
          return;
        }
        const message =
          e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
        setSessionError(`新建会话失败：${message}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatTask, subject, sessionsLoadedKey, base, workspaceDir]);

  const stop = () => {
    const cid = conversationIdRef.current;
    if (!cid || !base) return;
    const thread = threadsRef.current[cid];
    if (!thread || (!thread.activeRunId && !thread.pending)) return;
    patchThread(cid, (cur) => ({ ...cur, cancelRequested: true }));
    if (thread.activeRunId) {
      void rpc(base, 'run.cancel', { run_id: thread.activeRunId }).catch(() => undefined);
    }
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
      const cid = conversationIdRef.current;
      if (cid) {
        patchThread(cid, (cur) => ({
          ...cur,
          items: [...cur.items, { kind: 'error', key: nextKey(), text: `上传失败：${message}` }],
        }));
      }
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const activeKnowledge = sessions.find((s) => s.conversation_id === conversationId)?.knowledge;

  const grantFolder = async (rawPath: string) => {
    const cid = conversationIdRef.current;
    const value = rawPath.trim();
    if (!base || !cid) return;
    if (!value) {
      setRefError('请输入文件夹路径');
      return;
    }
    setRefError(null);
    try {
      const grant = await rpc<RefGrant>(base, 'ref.grant', { conversation_id: cid, path: value });
      setRefGrants((prev) => {
        const list = prev[cid] ?? [];
        if (list.some((g) => g.ref_id === grant.ref_id)) return prev;
        return { ...prev, [cid]: [...list, grant] };
      });
      setRefInputOpen(false);
      setRefPath('');
    } catch (e) {
      setRefError(`引用文件夹失败：${messageOf(e)}`);
    }
  };

  const revokeFolder = async (refId: string) => {
    const cid = conversationIdRef.current;
    if (!base || !cid) return;
    setRefError(null);
    try {
      await rpc(base, 'ref.revoke', { conversation_id: cid, ref_id: refId });
      setRefGrants((prev) => ({ ...prev, [cid]: (prev[cid] ?? []).filter((g) => g.ref_id !== refId) }));
    } catch (e) {
      setRefError(`撤销引用失败：${messageOf(e)}`);
    }
  };

  const pickFolder = async () => {
    if (!base || !workspaceDir || !conversationId) return;
    setRefError(null);
    if (!isTauri()) {
      setRefInputOpen((v) => !v);
      return;
    }
    try {
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked === 'string' && picked) await grantFolder(picked);
    } catch {
      setRefInputOpen(true);
    }
  };

  return (
    <section className="chat-page" aria-label="聊天">
      <header className="chat-head">
        <span className="chat-subject">{subject ?? '根（无科目）'}</span>
        {activeKnowledge && (
          <span
            className="chat-knowledge-chip"
            data-knowledge-id={activeKnowledge.id}
            title={`知识点 ${activeKnowledge.id}：${activeKnowledge.statement}`}
          >
            知识点：{activeKnowledge.statement.length > 24 ? `${activeKnowledge.statement.slice(0, 24)}…` : activeKnowledge.statement}
          </span>
        )}
        <span className="chat-title">会话</span>
        <select
          className="shell-select chat-session-select"
          aria-label="会话"
          value={conversationId ?? ''}
          onChange={(ev) => void selectSession(ev.target.value)}
          disabled={!base || !workspaceDir || sessions.length === 0}
        >
          {sessions.length === 0 && <option value="">（无会话）</option>}
          {sessions.map((s) => (
            <option key={s.conversation_id} value={s.conversation_id}>
              {s.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="ws-secondary shell-small-btn chat-rename-btn"
          onClick={openRename}
          disabled={!base || !workspaceDir || !conversationId || !activeSession || renaming || deleting}
          aria-label="重命名当前会话"
        >
          重命名
        </button>
        {renaming && (
          <form
            className="chat-rename-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void submitRename();
            }}
          >
            <input
              ref={renameInputRef}
              className="chat-rename-input"
              type="text"
              value={renameDraft}
              onChange={(ev) => {
                setRenameDraft(ev.target.value);
                if (renameError) setRenameError(null);
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  ev.preventDefault();
                  cancelRename();
                }
              }}
              placeholder="输入会话名称（1–80 字）"
              aria-label="会话名称"
              aria-invalid={renameError ? true : undefined}
              disabled={renameSaving}
              autoFocus
            />
            <button
              type="submit"
              className="ws-secondary shell-small-btn"
              disabled={renameSaving}
            >
              {renameSaving ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              className="ws-secondary shell-small-btn"
              onClick={cancelRename}
              disabled={renameSaving}
            >
              取消
            </button>
            {renameError && (
              <span className="chat-rename-error" role="alert">
                {renameError}
              </span>
            )}
          </form>
        )}
        <button
          type="button"
          className="ws-secondary shell-small-btn"
          onClick={() => void createSession()}
          disabled={!base || !workspaceDir || creating || deleting}
        >
          {creating ? '创建中…' : '新建会话'}
        </button>
        <button
          type="button"
          className="ws-secondary shell-small-btn chat-delete-btn"
          onClick={() => void deleteSession()}
          disabled={!base || !workspaceDir || !conversationId || !activeSession || running || creating || deleting}
          aria-label="删除当前会话"
        >
          {deleting ? '删除中…' : '删除'}
        </button>
        {sessionError && (
          <span className="chat-session-error" role="alert">
            {sessionError}
          </span>
        )}
        <span
          className={`chat-conn${connected ? ' on' : ''}`}
          title={connected ? 'sidecar SSE 已连接' : 'sidecar SSE 未连接'}
        />
      </header>

      <div className="chat-stream-wrap">
        <div
          className="chat-stream"
          aria-live="polite"
          ref={streamRef}
          onScroll={handleStreamScroll}
        >
          {items.length === 0 && (
            <div className="chat-empty">还没有消息。输入问题开始对话；回复会边生成边显示，工具调用可以点开查看。</div>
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
                    <MarkdownText text={item.text} streaming={item.streaming} base={base} />
                    {item.streaming && <span className="chat-cursor">▍</span>}
                  </div>
                  {(item.cancelled || !item.streaming) && (
                    <div className="chat-assistant-actions">
                      {item.cancelled && <span className="chat-cancelled">已取消</span>}
                      {!item.streaming && <AssistantCopyButton text={item.text} />}
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === 'tool') {
              return <ToolBlock key={item.key} item={item} base={base} />;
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
          <div ref={endSentinelRef} className="chat-stream-end" aria-hidden="true" />
        </div>
        {!stick && items.length > 0 && (
          <button type="button" className="chat-scroll-bottom" onClick={scrollToBottom}>
            ↓ 回到最新
          </button>
        )}
      </div>

      <div className="chat-assets">
        <div className="chat-assets-head">
          素材（{assets.length}）
          {pendingAssets.length > 0 && <span className="chat-pending-count">待发送 {pendingAssets.length}</span>}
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
                  {a.kind} / {a.extract_status ?? '—'} / {Math.max(1, Math.round(a.size / 1024))}KB
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {approvals.length > 0 &&
        createPortal(
          <div
            className="ws-overlay approval-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="approval-title"
          >
            <div className="ws-card approval-card">
              <h2 id="approval-title">AI 请求执行高危操作</h2>
              <p className="ws-hint">批准后将立即执行；拒绝或超时该操作会被取消。</p>
              {approvalError && (
                <p className="approval-error" role="alert">
                  {approvalError}
                </p>
              )}
              {approvals.map((a) => {
                const pathArg = typeof a.args?.path === 'string' ? a.args.path : null;
                return (
                  <div key={a.approval_id} className="approval-item">
                    <div className="approval-head">
                      <span className="approval-tool">{a.tool}</span>
                      {pathArg && <span className="approval-path">{pathArg}</span>}
                    </div>
                    <pre className="approval-args">{JSON.stringify(a.args ?? {}, null, 2)}</pre>
                    <div className="approval-actions">
                      <button
                        type="button"
                        className="approval-deny"
                        onClick={() => void respondApproval(a.approval_id, 'deny')}
                        disabled={Boolean(approvalBusy[a.approval_id])}
                      >
                        拒绝
                      </button>
                      <button
                        type="button"
                        className="approval-approve"
                        onClick={() => void respondApproval(a.approval_id, 'approve')}
                        disabled={Boolean(approvalBusy[a.approval_id])}
                      >
                        批准
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
      {(activeRefGrants.length > 0 || refError) && (
        <div className="chat-refs" aria-label="已引用的外部文件夹">
          {activeRefGrants.map((g) => (
            <span key={g.ref_id} className="chat-ref-chip" title={g.path}>
              <span className="chat-ref-name">📁 {g.name}</span>
              <button
                type="button"
                className="chat-ref-remove"
                aria-label={`撤销引用 ${g.name}`}
                title={`撤销引用：${g.path}`}
                onClick={() => void revokeFolder(g.ref_id)}
              >
                ×
              </button>
            </span>
          ))}
          {refError && (
            <span className="chat-ref-error" role="alert">
              {refError}
            </span>
          )}
        </div>
      )}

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
          onCompositionStart={() => {
            inputComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            inputComposingRef.current = false;
          }}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey) {
              if (ev.nativeEvent.isComposing || ev.keyCode === 229 || inputComposingRef.current) return;
              ev.preventDefault();
              void send();
            }
          }}
          placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
          disabled={!base || !workspaceDir}
          aria-label="聊天输入"
        />
        {refInputOpen && (
          <div className="chat-ref-input-row">
            <input
              className="chat-ref-input"
              type="text"
              value={refPath}
              onChange={(ev) => setRefPath(ev.target.value)}
              onCompositionStart={() => {
                refInputComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                refInputComposingRef.current = false;
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') {
                  if (ev.nativeEvent.isComposing || ev.keyCode === 229 || refInputComposingRef.current) return;
                  ev.preventDefault();
                  void grantFolder(refPath);
                } else if (ev.key === 'Escape') {
                  setRefInputOpen(false);
                  setRefPath('');
                  setRefError(null);
                }
              }}
              placeholder="输入文件夹绝对路径…"
              aria-label="引用文件夹路径"
              disabled={!base || !workspaceDir || !conversationId}
            />
            <button
              type="button"
              className="ws-secondary shell-small-btn"
              onClick={() => void grantFolder(refPath)}
              disabled={!refPath.trim()}
            >
              确定
            </button>
            <button
              type="button"
              className="ws-secondary shell-small-btn"
              onClick={() => {
                setRefInputOpen(false);
                setRefPath('');
                setRefError(null);
              }}
            >
              取消
            </button>
          </div>
        )}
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
          <button
            type="button"
            className="ws-secondary chat-upload chat-ref-btn"
            onClick={() => void pickFolder()}
            disabled={!base || !workspaceDir || !conversationId}
          >
            引用文件夹
          </button>
          {running ? (
            <button type="button" className="chat-stop" onClick={stop}>
              停止
            </button>
          ) : (
            <button type="submit" disabled={!input.trim() || !base || !workspaceDir || !conversationId}>
              发送
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
