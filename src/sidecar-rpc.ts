import { invoke } from '@tauri-apps/api/core';

export const isTauri = () => typeof window.__TAURI_INTERNALS__ !== 'undefined';

interface SidecarInfo {
  port: number;
  token: string;
  pid: number;
}

let authToken: string | null = null;

function requireToken(): string {
  if (!authToken) throw new Error('sidecar token 未初始化：请先调用 resolveSidecarBase()');
  return authToken;
}

export function setSidecarToken(token: string): void {
  authToken = token;
}

export async function sidecarFetch(
  base: string,
  pathname: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${requireToken()}`);
  return fetch(`${base}${pathname}`, { ...init, headers });
}

export async function readSidecarSse(
  base: string,
  pathname: string,
  handlers: {
    signal?: AbortSignal;
    onOpen?: () => void;
    onData: (data: string) => void;
  },
): Promise<void> {
  const res = await sidecarFetch(base, pathname, {
    headers: { accept: 'text/event-stream' },
    signal: handlers.signal,
  });
  if (!res.ok || !res.body) throw new Error(`SSE ${pathname} failed: HTTP ${res.status}`);
  handlers.onOpen?.();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload) handlers.onData(payload);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function resolveSidecarBase(): Promise<string> {
  if (isTauri()) {
    const info = await invoke<SidecarInfo>('sidecar_info');
    authToken = info.token;
    return `http://127.0.0.1:${info.port}`;
  }
  const port = import.meta.env.VITE_SIDECAR_PORT;
  const token = import.meta.env.VITE_SIDECAR_TOKEN;
  if (port) {
    if (!token) throw new Error('VITE_SIDECAR_TOKEN 未设置：请以 sidecar 启动时打印的 token 启动 Vite');
    authToken = token;
    return `http://127.0.0.1:${port}`;
  }
  throw new Error('sidecar_info 不可用：请在 Tauri 中运行');
}

export interface RpcErrorBody {
  code: string;
  message: string;
  data?: Record<string, unknown>;
}

export class SidecarRpcError extends Error {
  code: string;
  data?: Record<string, unknown>;

  constructor(err: RpcErrorBody) {
    super(err.message);
    this.code = err.code;
    this.data = err.data;
  }
}

export async function rpc<T>(
  base: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const res = await sidecarFetch(base, `/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`RPC ${method} failed: HTTP ${res.status}`);
  }
  if (typeof body === 'object' && body !== null && 'ok' in body) {
    const parsed = body as { ok: boolean; result?: T; error?: RpcErrorBody };
    if (parsed.ok) return parsed.result as T;
    if (parsed.error) throw new SidecarRpcError(parsed.error);
  }
  throw new Error(`RPC ${method} failed: HTTP ${res.status}`);
}
