import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { SidecarRpcError, isTauri, resolveSidecarBase, rpc, sidecarSseUrl } from './sidecar-rpc';

type Theme = 'mocha' | 'latte';

interface PanelSummary {
  path: string;
  name: string;
  version: number;
  dirty: boolean;
}

interface PanelRenderResult {
  panel_path: string;
  draft_id: string;
  dirty: boolean;
  committed_version: number;
  srcdoc: string;
}

interface CaptureInvokeResult {
  image_base64: string;
  width: number;
  height: number;
  duration_ms?: number;
  base64_bytes?: number;
}

interface BridgeMessage {
  v?: number;
  ns?: string;
  type?: string;
  id?: string;
  payload?: Record<string, unknown>;
}

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function PanelWorkspace({ theme, workspaceDir }: { theme: Theme; workspaceDir: string | null }) {
  const [base, setBase] = useState<string | null>(null);
  const [panels, setPanels] = useState<PanelSummary[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [active, setActive] = useState<PanelRenderResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [bridgeLines, setBridgeLines] = useState<string[]>([]);

  const baseRef = useRef<string | null>(null);
  const activePathRef = useRef<string | null>(null);
  const themeRef = useRef<Theme>(theme);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initSentRef = useRef(false);
  const pendingRasterRef = useRef<Set<string>>(new Set());

  const logBridge = useCallback((line: string) => {
    const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`;
    setBridgeLines((prev) => [...prev.slice(-5), stamped]);
  }, []);

  const sendToPanel = useCallback((msg: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage(msg, '*');
  }, []);

  const refreshList = useCallback(async () => {
    const b = baseRef.current;
    if (!b) return;
    try {
      const res = await rpc<{ panels: PanelSummary[] }>(b, 'panel_list');
      setPanels(res.panels);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const refreshActive = useCallback(async () => {
    const b = baseRef.current;
    const p = activePathRef.current;
    if (!b || !p) return;
    try {
      const res = await rpc<PanelRenderResult>(b, 'panel_render', { panel_path: p });
      if (activePathRef.current !== p) return;
      initSentRef.current = false;
      setActive(res);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const selectPanel = useCallback(
    (path: string) => {
      activePathRef.current = path;
      setActivePath(path);
      setActive(null);
      initSentRef.current = false;
      void refreshActive();
    },
    [refreshActive],
  );

  // Resolve sidecar base once.
  useEffect(() => {
    let alive = true;
    resolveSidecarBase()
      .then((b) => {
        if (!alive) return;
        baseRef.current = b;
        setBase(b);
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  // Sync theme to sidecar (hidden capture / template defaults).
  useEffect(() => {
    themeRef.current = theme;
    const b = baseRef.current;
    if (b) {
      void rpc(b, 'panel_theme', { theme }).catch(() => undefined);
    }
    sendToPanel({ v: 1, ns: 'ss', type: 'theme.change', payload: { theme } });
  }, [theme, base, sendToPanel]);

  // Load panel list when workspace/base is available.
  useEffect(() => {
    if (!base || !workspaceDir) return;
    let cancelled = false;
    activePathRef.current = null;
    setActivePath(null);
    setActive(null);
    setPanels([]);
    setError(null);
    initSentRef.current = false;
    void (async () => {
      try {
        const res = await rpc<{ panels: PanelSummary[] }>(base, 'panel_list');
        if (cancelled) return;
        setPanels(res.panels);
        if (res.panels.length > 0) {
          activePathRef.current = res.panels[0].path;
          setActivePath(res.panels[0].path);
          const rendered = await rpc<PanelRenderResult>(base, 'panel_render', {
            panel_path: res.panels[0].path,
          });
          if (!cancelled && activePathRef.current === res.panels[0].path) {
            initSentRef.current = false;
            setActive(rendered);
          }
        }
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [base, workspaceDir]);

  const postCaptureReply = useCallback(async (params: Record<string, unknown>) => {
    const b = baseRef.current;
    if (!b) return;
    await rpc(b, 'panel_capture_reply', params).catch(() => undefined);
  }, []);

  const handleCaptureRequest = useCallback(
    async (ev: Record<string, unknown>) => {
      const requestId = typeof ev.request_id === 'string' ? ev.request_id : '';
      if (!requestId) return;
      if (ev.mode === 'hidden') {
        if (!isTauri()) {
          await postCaptureReply({ request_id: requestId, ok: false, error: 'not_in_tauri' });
          return;
        }
        try {
          const res = await invoke<CaptureInvokeResult>('capture_panel', {
            url: ev.url,
            width: ev.width,
            height: ev.height,
            timeout_ms: ev.timeout_ms,
            settle_ms: 350,
          });
          logBridge(`capture.hidden ok ${res.width}x${res.height} ${res.duration_ms ?? '?'}ms`);
          await postCaptureReply({
            request_id: requestId,
            ok: true,
            image_base64: res.image_base64,
            width: res.width,
            height: res.height,
            mode: 'hidden',
          });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          logBridge(`capture.hidden failed: ${message}`);
          await postCaptureReply({ request_id: requestId, ok: false, error: message });
        }
        return;
      }
      if (ev.mode === 'rasterizer') {
        const iframe = iframeRef.current;
        if (!iframe || activePathRef.current !== ev.panel_path) {
          await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_not_open' });
          return;
        }
        pendingRasterRef.current.add(requestId);
        logBridge(`capture.rasterizer request ${requestId.slice(0, 12)}`);
        sendToPanel({ v: 1, ns: 'ss', type: 'capture', id: requestId, payload: { id: requestId } });
      }
    },
    [logBridge, postCaptureReply, sendToPanel],
  );

  const handleBridgeMessage = useCallback(
    (data: BridgeMessage) => {
      if (data.v !== 1 || data.ns !== 'ss' || typeof data.type !== 'string') return;
      const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
      const b = baseRef.current;
      const path = activePathRef.current;
      const type = data.type;

      if (type === 'capture.reply') {
        const id = typeof data.id === 'string' ? data.id : typeof payload.id === 'string' ? payload.id : '';
        if (!id || !pendingRasterRef.current.has(id)) return;
        pendingRasterRef.current.delete(id);
        if (typeof payload.png_base64 === 'string') {
          logBridge(`capture.rasterizer ok ${String(payload.width)}x${String(payload.height)}`);
          void postCaptureReply({
            request_id: id,
            ok: true,
            image_base64: payload.png_base64,
            width: payload.width,
            height: payload.height,
            mode: 'rasterizer',
          });
        } else {
          logBridge(`capture.rasterizer failed: ${String(payload.error ?? 'unknown')}`);
          void postCaptureReply({
            request_id: id,
            ok: false,
            error: String(payload.error ?? 'rasterizer_error'),
          });
        }
        return;
      }

      if (type === 'ready') {
        logBridge('ready');
        if (!initSentRef.current) {
          initSentRef.current = true;
          sendToPanel({
            v: 1,
            ns: 'ss',
            type: 'init',
            payload: { panelId: path, theme: themeRef.current, data: null },
          });
        }
        return;
      }

      if (type === 'state' || type === 'event' || type === 'error') {
        if (type === 'event') logBridge(`event ${String(payload.kind ?? '')}`);
        else if (type === 'state') logBridge('state');
        else {
          logBridge(`error ${String(payload.message ?? '')}`);
          setError(`panel error: ${String(payload.message ?? '')}`);
        }
        if (!b || !path) return;
        void rpc(b, 'panel_bridge', {
          panel_path: path,
          type,
          ...(typeof data.id === 'string' ? { id: data.id } : {}),
          payload,
        }).catch((e) => setError(errorText(e)));
      }
    },
    [logBridge, postCaptureReply, sendToPanel],
  );

  // Bridge: listen for iframe postMessage.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (iframe && event.source !== iframe.contentWindow) return;
      const data = event.data as BridgeMessage | null;
      if (!data || typeof data !== 'object') return;
      handleBridgeMessage(data);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [handleBridgeMessage]);

  // Sidecar SSE: panel events + capture requests.
  useEffect(() => {
    if (!base) return;
    const es = new EventSource(sidecarSseUrl(base, '/events'));
    es.onmessage = (m) => {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(m.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!ev || typeof ev !== 'object') return;
      const type = ev.type;
      if (type === 'panel.capture.request') {
        void handleCaptureRequest(ev);
        return;
      }
      if (type === 'panel.draft' || type === 'panel.saved' || type === 'panel.reload') {
        void refreshList();
        if (ev.panel_path === activePathRef.current) void refreshActive();
        return;
      }
      if (type === 'panel.bridge' && ev.panel_path === activePathRef.current) {
        logBridge(`bridge ${String(ev.bridge_type ?? '')}`);
      }
    };
    es.onerror = () => {
      // EventSource reconnects automatically; no state change needed.
    };
    return () => es.close();
  }, [base, handleCaptureRequest, logBridge, refreshActive, refreshList]);

  const iframeLoaded = () => {
    if (!initSentRef.current) {
      initSentRef.current = true;
      sendToPanel({
        v: 1,
        ns: 'ss',
        type: 'init',
        payload: { panelId: activePathRef.current, theme: themeRef.current, data: null },
      });
    }
    sendToPanel({ v: 1, ns: 'ss', type: 'theme.change', payload: { theme: themeRef.current } });
  };

  const save = async () => {
    const b = baseRef.current;
    const path = activePathRef.current;
    if (!b || !path || busy) return;
    setBusy(true);
    setError(null);
    try {
      await rpc(b, 'panel_save', { panel_path: path, writer: 'user' });
      await refreshList();
      await refreshActive();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const reload = async () => {
    const b = baseRef.current;
    const path = activePathRef.current;
    if (!b || !path || busy) return;
    setBusy(true);
    setError(null);
    try {
      await rpc(b, 'panel_reload', { panel_path: path, discard_draft: true });
      await refreshList();
      await refreshActive();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const activeMeta = panels.find((p) => p.path === activePath);
  const version = active ? active.committed_version : (activeMeta?.version ?? 0);
  const dirty = active ? active.dirty : (activeMeta?.dirty ?? false);

  return (
    <section className={`panel-workspace${fullscreen ? ' panel-fullscreen' : ''}`}>
      <div className="panel-head">
        <div className="panel-tabs" role="tablist" aria-label="Panels">
          {panels.map((p) => {
            const isActive = p.path === activePath;
            const tabVersion = isActive && active ? active.committed_version : p.version;
            const tabDirty = isActive && active ? active.dirty : p.dirty;
            return (
              <button
                key={p.path}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`panel-tab${isActive ? ' panel-tab-active' : ''}`}
                onClick={() => selectPanel(p.path)}
                title={p.path}
              >
                {p.name} <span className="panel-tab-version">v{tabVersion}</span>
                {tabDirty && <span className="panel-tab-dirty"> ●</span>}
              </button>
            );
          })}
          {panels.length === 0 && <span className="panel-empty-tab">无 *.html 面板</span>}
        </div>
        <div className="panel-actions">
          <span className="panel-status">
            {activePath ? `v${version}${dirty ? ' · 未保存' : ''}` : '—'}
          </span>
          <button type="button" onClick={() => void save()} disabled={!activePath || busy}>
            保存
          </button>
          <button type="button" className="ws-secondary" onClick={() => void reload()} disabled={!activePath || busy}>
            重载
          </button>
          <button
            type="button"
            className="ws-secondary"
            onClick={() => setFullscreen((v) => !v)}
            disabled={!activePath}
          >
            {fullscreen ? '退出全屏' : '全屏'}
          </button>
        </div>
      </div>

      {error && (
        <div className="panel-error" role="alert">
          {error}
        </div>
      )}

      {active ? (
        <iframe
          ref={iframeRef}
          key={active.panel_path}
          className="panel-frame"
          title={`Panel ${active.panel_path}`}
          sandbox="allow-scripts"
          srcDoc={active.srcdoc}
          onLoad={iframeLoaded}
        />
      ) : (
        <div className="panel-placeholder">
          {workspaceDir
            ? base
              ? panels.length === 0
                ? '欢迎使用 SparkelStudy。当前工作区还没有 *.html 面板——可以让 AI 为你创建第一个学习面板。'
                : '选择或加载面板…'
              : '连接 sidecar…'
            : '未设置工作区'}
        </div>
      )}

      <div className="panel-bridge" aria-live="polite">
        {bridgeLines.length > 0 ? bridgeLines.join('  |  ') : '桥事件：等待面板 ready…'}
      </div>
    </section>
  );
}
