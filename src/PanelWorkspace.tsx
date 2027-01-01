import { useCallback, useEffect, useRef, useState } from 'react';
import { SidecarRpcError, readSidecarSse, resolveSidecarBase, rpc } from './sidecar-rpc';

type Theme = 'mocha' | 'latte';

interface PanelSummary {
  path: string;
  name: string;
  version: number;
  dirty: boolean;
  subject: string | null;
}

interface PanelRenderResult {
  panel_path: string;
  draft_id: string;
  dirty: boolean;
  committed_version: number;
  bridge_nonce: string;
  srcdoc: string;
}

interface BridgeMessage {
  v?: number;
  ns?: string;
  nonce?: string;
  type?: string;
  id?: string;
  payload?: Record<string, unknown>;
}

interface AutoErrorSummary {
  count: number;
  lastMessage: string;
  lastKind: string;
}

function bareSrcdoc(srcdoc: string): string {
  return srcdoc.replace(/(var NONCE = ")[0-9a-fA-F]*(")/, '$1$2');
}

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function PanelWorkspace({
  theme,
  workspaceDir,
  subject,
  refreshToken = 0,
  openRequest = null,
}: {
  theme: Theme;
  workspaceDir: string | null;
  subject: string | null;
  refreshToken?: number;
  openRequest?: { path: string; seq: number } | null;
}) {
  const [base, setBase] = useState<string | null>(null);
  const [panels, setPanels] = useState<PanelSummary[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [active, setActive] = useState<PanelRenderResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoErrors, setAutoErrors] = useState<AutoErrorSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [bridgeLines, setBridgeLines] = useState<string[]>([]);

  const baseRef = useRef<string | null>(null);
  const activePathRef = useRef<string | null>(null);
  const subjectRef = useRef<string | null>(subject);
  const selectedBySubjectRef = useRef<Record<string, string>>({});
  const workspaceEpochRef = useRef(0);
  subjectRef.current = subject;
  const themeRef = useRef<Theme>(theme);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initSentRef = useRef(false);
  const bridgeNonceRef = useRef<string | null>(null);
  const bridgePortRef = useRef<MessagePort | null>(null);
  const bridgeBootRef = useRef(false);
  const loadSeenRef = useRef(false);
  const bridgeReadyRef = useRef(false);
  const bridgeGenRef = useRef(0);
  const navigatedRef = useRef(false);
  const loadedOnceRef = useRef(false);
  const pendingBridgeRef = useRef<BridgeMessage[]>([]);
  const activeRef = useRef<PanelRenderResult | null>(null);
  const pendingRasterRef = useRef<Set<string>>(new Set());
  const handledOpenRef = useRef(0);

  const logBridge = useCallback((line: string) => {
    const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`;
    setBridgeLines((prev) => [...prev.slice(-5), stamped]);
  }, []);

  const applyActive = useCallback((res: PanelRenderResult | null) => {
    activeRef.current = res;
    setActive(res);
  }, []);

  const postCaptureReply = useCallback(async (params: Record<string, unknown>) => {
    const b = baseRef.current;
    if (!b) return;
    await rpc(b, 'panel_capture_reply', params).catch(() => undefined);
  }, []);

  const replyPendingRaster = useCallback(
    (error: string) => {
      const pending = [...pendingRasterRef.current];
      pendingRasterRef.current.clear();
      for (const id of pending) {
        void postCaptureReply({ request_id: id, ok: false, error });
      }
    },
    [postCaptureReply],
  );

  const closeBridgePort = useCallback(() => {
    const port = bridgePortRef.current;
    bridgePortRef.current = null;
    if (!port) return;
    port.onmessage = null;
    try {
      port.close();
    } catch {
      // already closed
    }
  }, []);

  const resetBridge = useCallback(
    (pendingError = 'panel_reloaded') => {
      bridgeGenRef.current += 1;
      replyPendingRaster(pendingError);
      closeBridgePort();
      bridgeNonceRef.current = null;
      bridgeBootRef.current = false;
      loadSeenRef.current = false;
      bridgeReadyRef.current = false;
      navigatedRef.current = false;
      loadedOnceRef.current = false;
      pendingBridgeRef.current = [];
      initSentRef.current = false;
    },
    [replyPendingRaster, closeBridgePort],
  );

  // Immediate capability: R-01 navigation invalidates the private port and every pending reply.
  const markNavigated = useCallback(() => {
    if (navigatedRef.current) return;
    navigatedRef.current = true;
    bridgeGenRef.current += 1;
    bridgeReadyRef.current = false;
    initSentRef.current = false;
    pendingBridgeRef.current = [];
    bridgeNonceRef.current = null;
    closeBridgePort();
    replyPendingRaster('panel_navigated');
    logBridge('iframe navigated; bridge disabled');
    setError('面板已导航到其他页面或意外重载，桥接已停用；请点击「重载」恢复面板。');
  }, [closeBridgePort, replyPendingRaster, logBridge]);

  const sendToPanel = useCallback((msg: Record<string, unknown>, requireReady = false) => {
    if (
      navigatedRef.current ||
      !loadedOnceRef.current ||
      !bridgeBootRef.current ||
      !bridgeNonceRef.current ||
      (requireReady && !bridgeReadyRef.current)
    ) {
      return false;
    }
    const port = bridgePortRef.current;
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }, []);

  const refreshList = useCallback(async () => {
    const b = baseRef.current;
    if (!b) return;
    const epoch = workspaceEpochRef.current;
    try {
      const res = await rpc<{ panels: PanelSummary[] }>(b, 'panel_list');
      if (workspaceEpochRef.current !== epoch) return;
      setPanels(res.panels);
      setListLoaded(true);
    } catch (e) {
      if (workspaceEpochRef.current === epoch) {
        setListLoaded(true);
        setError(errorText(e));
      }
    }
  }, []);

  const refreshActive = useCallback(async (force = false) => {
    const b = baseRef.current;
    const p = activePathRef.current;
    if (!b || !p) return;
    const epoch = workspaceEpochRef.current;
    try {
      const res = await rpc<PanelRenderResult>(b, 'panel_render', { panel_path: p });
      if (workspaceEpochRef.current !== epoch || activePathRef.current !== p) return;
      const cur = activeRef.current;
      if (
        !force &&
        cur &&
        cur.panel_path === res.panel_path &&
        cur.committed_version === res.committed_version &&
        cur.dirty === res.dirty &&
        bareSrcdoc(cur.srcdoc) === bareSrcdoc(res.srcdoc)
      ) {
        return;
      }
      resetBridge();
      bridgeNonceRef.current = typeof res.bridge_nonce === 'string' ? res.bridge_nonce : null;
      applyActive(res);
      setError(null);
      setAutoErrors(null);
    } catch (e) {
      if (workspaceEpochRef.current === epoch && activePathRef.current === p) setError(errorText(e));
    }
  }, [resetBridge, applyActive]);

  const selectPanel = useCallback(
    (path: string) => {
      selectedBySubjectRef.current[subjectRef.current ?? ''] = path;
      activePathRef.current = path;
      setActivePath(path);
      applyActive(null);
      setError(null);
      setAutoErrors(null);
      resetBridge();
      void refreshActive(true);
    },
    [refreshActive, resetBridge, applyActive],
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

  // Sync theme to sidecar/template defaults.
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
    workspaceEpochRef.current += 1;
    activePathRef.current = null;
    selectedBySubjectRef.current = {};
    handledOpenRef.current = 0;
    setActivePath(null);
    applyActive(null);
    setPanels([]);
    setListLoaded(false);
    setError(null);
    setAutoErrors(null);
    setBridgeLines([]);
    resetBridge();
    void refreshList();
    return () => {
      workspaceEpochRef.current += 1;
    };
  }, [base, workspaceDir, refreshList, resetBridge]);

  // Re-scan the workspace panel list when the AI finishes writing files.
  useEffect(() => {
    if (refreshToken === 0) return;
    void (async () => {
      await refreshList();
      if (activePathRef.current) await refreshActive();
    })();
  }, [refreshToken, refreshList, refreshActive]);

  // Keep the active panel scoped to the current subject and remember selection per subject.
  useEffect(() => {
    if (!base || !workspaceDir || !listLoaded) return;
    const key = subject ?? '';
    const mine = panels.filter((p) => (p.subject ?? null) === subject);
    const remembered = selectedBySubjectRef.current[key];
    const target = mine.find((p) => p.path === remembered)?.path ?? mine[0]?.path ?? null;
    if (target) selectedBySubjectRef.current[key] = target;
    if (activePathRef.current === target) return;
    activePathRef.current = target;
    setActivePath(target);
    applyActive(null);
    setError(null);
    setAutoErrors(null);
    setBridgeLines([]);
    resetBridge();
    if (target) void refreshActive(true);
  }, [base, workspaceDir, subject, panels, listLoaded, refreshActive, resetBridge, applyActive]);

  // Open a specific panel requested from another view (e.g. knowledge point's panel).
  useEffect(() => {
    if (!openRequest || openRequest.seq === handledOpenRef.current) return;
    if (!base || !workspaceDir || !listLoaded) return;
    handledOpenRef.current = openRequest.seq;
    const target = panels.find((p) => p.path === openRequest.path);
    if (target) selectPanel(target.path);
    else setError(`面板不存在：${openRequest.path}`);
  }, [openRequest, base, workspaceDir, listLoaded, panels, selectPanel]);

  const handleCaptureRequest = useCallback(
    async (ev: Record<string, unknown>) => {
      const requestId = typeof ev.request_id === 'string' ? ev.request_id : '';
      if (!requestId) return;
      if (ev.mode !== 'rasterizer') {
        await postCaptureReply({ request_id: requestId, ok: false, error: 'unsupported_capture_mode' });
        return;
      }
      const iframe = iframeRef.current;
      if (!iframe || activePathRef.current !== ev.panel_path) {
        await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_not_open' });
        return;
      }
      if (navigatedRef.current) {
        await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_navigated' });
        return;
      }
      if (!bridgeNonceRef.current) {
        await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_not_open' });
        return;
      }
      if (!loadedOnceRef.current || !bridgeReadyRef.current) {
        await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_not_ready' });
        return;
      }
      pendingRasterRef.current.add(requestId);
      logBridge(`capture.rasterizer request ${requestId.slice(0, 12)}`);
      if (!sendToPanel({ v: 1, ns: 'ss', type: 'capture', id: requestId, payload: { id: requestId } }, true)) {
        pendingRasterRef.current.delete(requestId);
        await postCaptureReply({ request_id: requestId, ok: false, error: 'panel_navigated' });
      }
    },
    [logBridge, postCaptureReply, sendToPanel],
  );

  const processBridgeMessage = useCallback(
    (msg: BridgeMessage) => {
      if (msg.v !== 1 || msg.ns !== 'ss' || typeof msg.type !== 'string') return;
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      const b = baseRef.current;
      const path = activePathRef.current;
      const type = msg.type;

      if (type === 'fetch') {
        const id = typeof msg.id === 'string' ? msg.id : '';
        if (!id) return;
        const url = typeof payload.url === 'string' ? payload.url : '';
        const gen = bridgeGenRef.current;
        const reply = (body: Record<string, unknown>) => {
          if (
            bridgeGenRef.current !== gen ||
            navigatedRef.current ||
            !loadedOnceRef.current ||
            !bridgeReadyRef.current ||
            activePathRef.current !== path
          ) {
            return;
          }
          sendToPanel({ v: 1, ns: 'ss', type: 'fetch.reply', id, payload: { id, ...body } }, true);
        };
        if (!b || !path) {
          reply({ ok: false, error: { code: 'E_FETCH', message: 'sidecar not ready' } });
          return;
        }
        logBridge(`fetch ${url}`);
        void rpc<{ status: number; mime: string; base64: string; final_url: string }>(b, 'external.fetch', {
          url,
        })
          .then((res) => {
            logBridge(`fetch ok ${res.status} ${url}`);
            reply({ ok: true, ...res });
          })
          .catch((e) => {
            const code = e instanceof SidecarRpcError ? e.code : 'E_FETCH';
            const message = e instanceof Error ? e.message : String(e);
            logBridge(`fetch failed ${code} ${url}`);
            reply({ ok: false, error: { code, message } });
          });
        return;
      }

      if (type === 'capture.reply') {
        const id = typeof msg.id === 'string' ? msg.id : typeof payload.id === 'string' ? payload.id : '';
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
            view: payload.view,
            diagnostics: payload.diagnostics,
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

      if (type === 'state' || type === 'event' || type === 'error') {
        if (type === 'event') logBridge(`event ${String(payload.kind ?? '')}`);
        else if (type === 'state') logBridge('state');
        else {
          logBridge(`error ${String(payload.message ?? '')}`);
          if (payload.auto === true) {
            setAutoErrors((prev) => ({
              count: (prev?.count ?? 0) + 1,
              lastMessage: String(payload.message ?? '').slice(0, 200),
              lastKind: typeof payload.kind === 'string' && payload.kind ? payload.kind : 'error',
            }));
          } else {
            setError(`panel error: ${String(payload.message ?? '')}`);
          }
        }
        if (!b || !path) return;
        void rpc(b, 'panel_bridge', {
          panel_path: path,
          type,
          ...(typeof msg.id === 'string' ? { id: msg.id } : {}),
          payload,
        }).catch((e) => setError(errorText(e)));
      }
    },
    [logBridge, postCaptureReply, sendToPanel],
  );

  const flushPendingBridge = useCallback(() => {
    if (navigatedRef.current || !bridgeReadyRef.current || !loadedOnceRef.current) return;
    const queued = pendingBridgeRef.current;
    pendingBridgeRef.current = [];
    for (const item of queued) processBridgeMessage(item);
  }, [processBridgeMessage]);

  const handleBridgeMessage = useCallback(
    (data: BridgeMessage) => {
      if (data.v !== 1 || data.ns !== 'ss' || typeof data.type !== 'string') return;
      if (data.type === 'ready') {
        if (bridgeReadyRef.current || navigatedRef.current) return;
        // The port is bound only by this document's one-time boot, so ready on it proves the
        // original document even when it races ahead of the host iframe's first load.
        bridgeReadyRef.current = true;
        logBridge('ready');
        if (!loadedOnceRef.current) return;
        flushPendingBridge();
        return;
      }
      if (!bridgeReadyRef.current || !loadedOnceRef.current) {
        if (pendingBridgeRef.current.length < 64) pendingBridgeRef.current.push(data);
        return;
      }
      processBridgeMessage(data);
    },
    [logBridge, sendToPanel, flushPendingBridge, processBridgeMessage],
  );

  const armLoaded = useCallback(() => {
    if (navigatedRef.current || loadedOnceRef.current || !loadSeenRef.current || !bridgeBootRef.current) {
      return;
    }
    loadedOnceRef.current = true;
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
    flushPendingBridge();
  }, [sendToPanel, flushPendingBridge]);

  // Bridge: window messages only carry the one-time boot (which transfers the private port) and a
  // navigating notice; all privileged bridge traffic must arrive on the port bound at boot.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;
      if (navigatedRef.current) return;
      const nonce = bridgeNonceRef.current;
      if (!nonce) return;
      const data = event.data as BridgeMessage | null;
      if (!data || typeof data !== 'object' || data.nonce !== nonce) return;
      if (data.v !== 1 || data.ns !== 'ss' || typeof data.type !== 'string') return;
      if (data.type === 'navigating') {
        markNavigated();
        return;
      }
      if (data.type !== 'boot' || bridgeBootRef.current) return;
      const port = event.ports?.[0];
      if (!port) return;
      const gen = bridgeGenRef.current;
      bridgeBootRef.current = true;
      bridgePortRef.current = port;
      port.onmessage = (ev: MessageEvent) => {
        if (bridgeGenRef.current !== gen || navigatedRef.current || bridgePortRef.current !== port) return;
        const msg = ev.data as BridgeMessage | null;
        if (!msg || typeof msg !== 'object' || msg.v !== 1 || msg.ns !== 'ss' || typeof msg.type !== 'string') {
          return;
        }
        if (msg.nonce !== nonce) return;
        if (msg.type === 'navigating') {
          markNavigated();
          return;
        }
        handleBridgeMessage(msg);
      };
      armLoaded();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [handleBridgeMessage, markNavigated, armLoaded]);

  // Sidecar SSE: panel events + capture requests.
  useEffect(() => {
    if (!base) return;
    let closed = false;
    let controller: AbortController | null = null;
    const onData = (raw: string) => {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(raw) as Record<string, unknown>;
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
        if (ev.panel_path === activePathRef.current) void refreshActive(type === 'panel.reload');
        return;
      }
      if (type === 'panel.bridge' && ev.panel_path === activePathRef.current) {
        logBridge(`bridge ${String(ev.bridge_type ?? '')}`);
      }
    };
    const connect = async () => {
      while (!closed) {
        controller = new AbortController();
        try {
          await readSidecarSse(base, '/events', { signal: controller.signal, onData });
        } catch {
          // reconnect below
        }
        if (closed) return;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    void connect();
    return () => {
      closed = true;
      controller?.abort();
    };
  }, [base, handleCaptureRequest, logBridge, refreshActive, refreshList]);

  const iframeLoaded = () => {
    if (navigatedRef.current) return;
    // Only a second or later load means the original document was replaced; the first load pairs
    // with a ready that may have arrived on the bound port before this event.
    if (loadSeenRef.current) {
      markNavigated();
      return;
    }
    loadSeenRef.current = true;
    armLoaded();
  };

  const save = async () => {
    const b = baseRef.current;
    const path = activePathRef.current;
    if (!b || !path || busy) return;
    const epoch = workspaceEpochRef.current;
    setBusy(true);
    setError(null);
    setAutoErrors(null);
    try {
      await rpc(b, 'panel_save', { panel_path: path, writer: 'user' });
      if (workspaceEpochRef.current !== epoch) return;
      await refreshList();
      if (activePathRef.current === path) await refreshActive(true);
    } catch (e) {
      if (workspaceEpochRef.current === epoch && activePathRef.current === path) setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const reload = async () => {
    const b = baseRef.current;
    const path = activePathRef.current;
    if (!b || !path || busy) return;
    const epoch = workspaceEpochRef.current;
    setBusy(true);
    setError(null);
    setAutoErrors(null);
    try {
      await rpc(b, 'panel_reload', { panel_path: path, discard_draft: true });
      if (workspaceEpochRef.current !== epoch) return;
      await refreshList();
      if (activePathRef.current === path) await refreshActive(true);
    } catch (e) {
      if (workspaceEpochRef.current === epoch && activePathRef.current === path) setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const subjectPanels = panels.filter((p) => (p.subject ?? null) === subject);
  const currentActivePath =
    activePath && subjectPanels.some((p) => p.path === activePath) ? activePath : null;
  const currentActive = active && active.panel_path === currentActivePath ? active : null;
  const activeMeta = subjectPanels.find((p) => p.path === currentActivePath);
  const version = currentActive ? currentActive.committed_version : (activeMeta?.version ?? 0);
  const dirty = currentActive ? currentActive.dirty : (activeMeta?.dirty ?? false);

  return (
    <section className={`panel-workspace${fullscreen ? ' panel-fullscreen' : ''}`}>
      <div className="panel-head">
        <span className="panel-subject-label" title="当前科目">
          {subject ?? '根（无科目）'}
        </span>
        <div className="panel-tabs" role="tablist" aria-label="Panels">
          {subjectPanels.map((p) => {
            const isActive = p.path === currentActivePath;
            const tabVersion = isActive && currentActive ? currentActive.committed_version : p.version;
            const tabDirty = isActive && currentActive ? currentActive.dirty : p.dirty;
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
          {subjectPanels.length === 0 && <span className="panel-empty-tab">无 *.html 面板</span>}
        </div>
        <div className="panel-actions">
          <span className="panel-status">
            {currentActivePath ? `v${version}${dirty ? ' · 未保存' : ''}` : '—'}
          </span>
          {autoErrors && autoErrors.count > 0 && (
            <button
              type="button"
              className="panel-auto-errors"
              onClick={() => setAutoErrors(null)}
              title={`最近自动错误（${autoErrors.lastKind}）：${autoErrors.lastMessage}`}
              aria-label={`面板自动错误 ${autoErrors.count} 条，点击清除`}
            >
              脚本错误 ×{autoErrors.count}
            </button>
          )}
          <button type="button" onClick={() => void save()} disabled={!currentActivePath || busy || !dirty}>
            保存
          </button>
          <button type="button" className="ws-secondary" onClick={() => void reload()} disabled={!currentActivePath || busy}>
            重载
          </button>
          <button
            type="button"
            className="ws-secondary"
            onClick={() => setFullscreen((v) => !v)}
            disabled={!currentActivePath}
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

      {currentActive ? (
        <iframe
          ref={iframeRef}
          key={`${currentActive.panel_path}:${currentActive.bridge_nonce}`}
          className="panel-frame"
          title={`Panel ${currentActive.panel_path}`}
          sandbox="allow-scripts"
          srcDoc={currentActive.srcdoc}
          onLoad={iframeLoaded}
        />
      ) : (
        <div className="panel-placeholder">
          {workspaceDir
            ? base
              ? !listLoaded
                ? '加载面板…'
                : subjectPanels.length === 0
                  ? subject
                    ? `当前科目「${subject}」还没有 *.html 面板——可以让 AI 在 ${subject}/ 目录下创建学习面板（*.html）。`
                    : '根目录（无科目）还没有 *.html 面板——可以让 AI 在工作区根目录创建学习面板（*.html）。'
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
