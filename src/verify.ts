import { invoke } from '@tauri-apps/api/core';
import { readSidecarSse, setSidecarToken, sidecarFetch } from './sidecar-rpc';

type Log = (message: string) => void;

interface PanelCanvasStats {
  width?: number;
  height?: number;
  nonTransparentPixels?: number;
  distinctColorsSampled?: number;
}

interface PanelSvgStats {
  present?: boolean;
  shapeCount?: number;
  outerHTMLLength?: number;
}

interface ReadyMessage {
  type: 'ready';
  inlineScriptExecuted?: boolean;
  canvas?: PanelCanvasStats;
  svg?: PanelSvgStats;
  csp?: string | null;
  origin?: string;
  href?: string;
  panelTs?: number;
}

interface PongMessage {
  type: 'pong';
  replyTo?: string;
  echo?: { nonce?: string; message?: string };
  panelTs?: number;
}

interface ParentAccessResult {
  blocked?: boolean;
  name?: string;
  message?: string;
  value?: string;
}

interface TauriInvokeAttempt {
  available?: boolean;
  ok?: boolean;
  reason?: string;
  name?: string;
  message?: string;
  result?: unknown;
}

interface SecurityResultMessage {
  type: 'security-result';
  replyTo?: string;
  parentDom?: ParentAccessResult;
  parentLocation?: ParentAccessResult;
  tauriGlobals?: {
    globalTauriType?: string;
    internalsType?: string;
    invokeAttempt?: TauriInvokeAttempt;
  };
  network?: {
    url?: string;
    rejected?: boolean;
    status?: number;
    type?: string;
    name?: string;
    message?: string;
    latencyMs?: number;
    cspViolations?: Record<string, unknown>[];
  };
}

interface ScreenshotResultMessage {
  type: 'screenshot-result';
  replyTo?: string;
  ok?: boolean;
  dataUrl?: string;
  width?: number;
  height?: number;
  method?: string;
  distinctColors?: number;
  nonTransparentPixels?: number;
  error?: string;
}

type PanelMessage = ReadyMessage | PongMessage | SecurityResultMessage | ScreenshotResultMessage;

interface PendingRequest {
  resolve: (msg: PanelMessage) => void;
  reject: (err: Error) => void;
  timer: number;
}

interface SidecarInfo {
  port: number;
  token: string;
  pid: number;
}

interface SavedFileInfo {
  path: string;
  bytes: number;
}

export interface ItemResult {
  pass: boolean;
  checks?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  error?: string;
}

export interface VerificationResults {
  startedAt: string;
  finishedAt: string | null;
  allPass: boolean;
  runtime: Record<string, unknown>;
  items: {
    iframeSandboxPanel?: ItemResult;
    screenshotReadback?: ItemResult;
    sidecarConnection?: ItemResult;
  };
  persistError?: string;
}

function isPanelMessage(value: unknown): value is PanelMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  const type = value.type;
  return (
    type === 'ready' ||
    type === 'pong' ||
    type === 'security-result' ||
    type === 'screenshot-result'
  );
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function rid() {
  return Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
}

const isTauri = () => typeof window.__TAURI_INTERNALS__ !== 'undefined';

function createBridge(iframe: HTMLIFrameElement) {
  const pending = new Map<string, PendingRequest>();
  let readyMsg: ReadyMessage | null = null;
  let readyResolver: ((msg: ReadyMessage) => void) | null = null;

  const onMessage = (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg: unknown = ev.data;
    if (!isPanelMessage(msg)) return;
    if (msg.type === 'ready') {
      readyMsg = msg;
      readyResolver?.(msg);
      return;
    }
    if (msg.replyTo && pending.has(msg.replyTo)) {
      const p = pending.get(msg.replyTo)!;
      pending.delete(msg.replyTo);
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  };
  window.addEventListener('message', onMessage);

  return {
    ready(timeoutMs = 8000): Promise<ReadyMessage> {
      if (readyMsg) return Promise.resolve(readyMsg);
      const { promise, resolve, reject } = Promise.withResolvers<ReadyMessage>();
      const timer = window.setTimeout(() => {
        readyResolver = null;
        reject(new Error('timed out waiting for panel ready'));
      }, timeoutMs);
      readyResolver = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      iframe.contentWindow?.postMessage({ type: 'get-ready', id: rid() }, '*');
      return promise;
    },
    request(type: string, extra: Record<string, unknown> = {}, timeoutMs = 5000): Promise<PanelMessage> {
      const { promise, resolve, reject } = Promise.withResolvers<PanelMessage>();
      const id = rid();
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for panel reply to "${type}"`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      iframe.contentWindow?.postMessage({ type, id, ...extra }, '*');
      return promise;
    },
    dispose() {
      window.removeEventListener('message', onMessage);
      readyResolver = null;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('bridge disposed'));
      }
      pending.clear();
    },
  };
}

interface PngInfo {
  meta: string;
  base64: string;
  bytes: Uint8Array;
  signatureHex: string;
  width: number;
  height: number;
}

function inspectPngDataUrl(dataUrl: string): PngInfo {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('data URL has no comma separator');
  const meta = dataUrl.slice(0, comma);
  const base64 = dataUrl.slice(comma + 1);
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.length < 24) throw new Error(`PNG too short (${bytes.length} bytes)`);
  const signatureHex = Array.from(bytes.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    meta,
    base64,
    bytes,
    signatureHex,
    width: view.getUint32(16),
    height: view.getUint32(20),
  };
}

export async function runVerification(iframe: HTMLIFrameElement, log: Log): Promise<VerificationResults> {
  const bridge = createBridge(iframe);
  const results: VerificationResults = {
    startedAt: new Date().toISOString(),
    finishedAt: null,
    allPass: false,
    runtime: {
      userAgent: navigator.userAgent,
      location: location.href,
      origin: location.origin,
      isTauri: isTauri(),
      tauriGlobalTypeOnHost: typeof window.__TAURI__,
      tauriInternalsTypeOnHost: typeof window.__TAURI_INTERNALS__,
    },
    items: {},
  };

  let ready: ReadyMessage | null = null;

  // -------- Item 1: iframe sandbox panel --------
  try {
    ready = await bridge.ready(8000);
    const canvas = ready.canvas ?? {};
    const svg = ready.svg ?? {};
    log(
      `panel ready: canvas ${canvas.width}x${canvas.height}, svg shapes ${svg.shapeCount}, origin ${ready.origin}`,
    );

    const pingPayload = { nonce: rid(), message: 'hello from host' };
    const t0 = performance.now();
    const pong = await bridge.request('ping', { payload: pingPayload });
    const roundTripMs = +(performance.now() - t0).toFixed(2);
    if (pong.type !== 'pong') throw new Error(`unexpected reply type: ${pong.type}`);

    const secMsg = await bridge.request('security-checks', {}, 8000);
    if (secMsg.type !== 'security-result') throw new Error(`unexpected reply type: ${secMsg.type}`);

    const sandbox = iframe.getAttribute('sandbox');
    const parentDom = secMsg.parentDom;
    const tauriGlobals = secMsg.tauriGlobals;
    const net = secMsg.network;

    const checks = {
      iframeSandbox: {
        pass: sandbox === 'allow-scripts' && ready.inlineScriptExecuted === true,
        sandboxAttr: sandbox,
        srcdocChars: iframe.srcdoc.length,
        inlineScriptExecuted: ready.inlineScriptExecuted === true,
        panelOrigin: ready.origin,
        panelHref: ready.href,
      },
      panelRenders: {
        pass:
          (canvas.nonTransparentPixels ?? 0) > 1000 &&
          (canvas.distinctColorsSampled ?? 0) >= 8 &&
          svg.present === true &&
          (svg.shapeCount ?? 0) > 0,
        canvas: {
          pass: (canvas.nonTransparentPixels ?? 0) > 1000 && (canvas.distinctColorsSampled ?? 0) >= 8,
          ...canvas,
        },
        svg: { pass: svg.present === true && (svg.shapeCount ?? 0) > 0, ...svg },
      },
      postMessageBridge: {
        pass: pong.echo?.nonce === pingPayload.nonce && pong.echo?.message === pingPayload.message,
        hostToPanel: { type: 'ping', payload: pingPayload },
        panelToHost: {
          type: pong.type,
          replyTo: pong.replyTo,
          echo: pong.echo,
          panelTs: pong.panelTs,
        },
        roundTripMs,
      },
      parentDomIsolation: {
        pass: parentDom?.blocked === true,
        parentDocument: parentDom,
        parentLocation: secMsg.parentLocation,
      },
      tauriGlobalsIsolation: {
        pass: tauriGlobals?.globalTauriType === 'undefined' && tauriGlobals?.invokeAttempt?.ok !== true,
        globalTauriType: tauriGlobals?.globalTauriType,
        internalsType: tauriGlobals?.internalsType,
        invokeAttempt: tauriGlobals?.invokeAttempt,
      },
      externalNetworkBlocked: {
        pass:
          net?.rejected === true &&
          Array.isArray(net.cspViolations) &&
          net.cspViolations.length > 0,
        ...net,
        panelCsp: ready.csp,
      },
    };
    const itemPass = Object.values(checks).every((c) => c.pass === true);
    results.items.iframeSandboxPanel = { pass: itemPass, checks };
    log(`item 1 iframe sandbox panel: ${itemPass ? 'PASS' : 'FAIL'}`);
  } catch (e) {
    results.items.iframeSandboxPanel = { pass: false, error: errorText(e) };
    log(`item 1 error: ${errorText(e)}`);
  }

  // -------- Item 2: screenshot readback --------
  try {
    if (!ready) throw new Error('panel was not ready; cannot request screenshot');
    const t0 = performance.now();
    const shot = await bridge.request('screenshot', {}, 10000);
    const latencyMs = +(performance.now() - t0).toFixed(2);
    if (shot.type !== 'screenshot-result') throw new Error(`unexpected reply type: ${shot.type}`);
    if (shot.ok !== true || typeof shot.dataUrl !== 'string') {
      throw new Error(`panel screenshot failed: ${shot.error ?? 'no dataUrl returned'}`);
    }

    const png = inspectPngDataUrl(shot.dataUrl);
    let saved: SavedFileInfo | null = null;
    let saveError: string | null = null;
    if (isTauri()) {
      try {
        saved = await invoke<SavedFileInfo>('save_screenshot', { dataUrl: shot.dataUrl });
      } catch (e) {
        saveError = errorText(e);
      }
    } else {
      saveError = 'not running inside Tauri; screenshot not written to disk';
    }

    const evidence = {
      method: shot.method,
      dataUrlPrefix: png.meta,
      dataUrlChars: shot.dataUrl.length,
      pngSignatureHex: png.signatureHex,
      pngWidth: png.width,
      pngHeight: png.height,
      pngBytes: png.bytes.length,
      panelReported: {
        requestedWidth: shot.width,
        requestedHeight: shot.height,
        distinctColors: shot.distinctColors,
        nonTransparentPixels: shot.nonTransparentPixels,
      },
      latencyMs,
      saved,
      saveError,
    };
    const pass =
      png.meta === 'data:image/png;base64' &&
      png.signatureHex === '89 50 4e 47 0d 0a 1a 0a' &&
      png.width > 0 &&
      png.height > 0 &&
      png.bytes.length > 1000 &&
      (shot.distinctColors ?? 0) > 10 &&
      saved?.bytes === png.bytes.length;
    results.items.screenshotReadback = { pass, evidence };
    log(
      `item 2 screenshot readback: ${pass ? 'PASS' : 'FAIL'} (${png.width}x${png.height}, ${png.bytes.length} bytes, saved=${saved?.path ?? 'no'})`,
    );
  } catch (e) {
    results.items.screenshotReadback = { pass: false, error: errorText(e) };
    log(`item 2 error: ${errorText(e)}`);
  }

  // -------- Item 3: sidecar connection --------
  try {
    if (!isTauri()) throw new Error('not running inside Tauri; sidecar is spawned by Tauri');
    const info = await invoke<SidecarInfo>('sidecar_info');
    const base = `http://127.0.0.1:${info.port}`;
    setSidecarToken(info.token);

    const h0 = performance.now();
    const healthRes = await sidecarFetch(base, '/health');
    const health: unknown = await healthRes.json();
    const healthLatencyMs = +(performance.now() - h0).toFixed(2);
    if (typeof health !== 'object' || health === null || !('ok' in health) || health.ok !== true) {
      throw new Error('unexpected /health response');
    }

    const nonce = rid();
    const sent = { message: 'hello from Tauri WebView', nonce };
    const e0 = performance.now();
    const echoRes = await sidecarFetch(base, '/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sent),
    });
    const echoRaw: unknown = await echoRes.json();
    const echoLatencyMs = +(performance.now() - e0).toFixed(2);
    if (typeof echoRaw !== 'object' || echoRaw === null || !('echo' in echoRaw)) {
      throw new Error('unexpected /echo response');
    }
    const echoBody = echoRaw.echo;
    if (typeof echoBody !== 'object' || echoBody === null) throw new Error('unexpected /echo payload');

    const ev0 = performance.now();
    const { promise: eventPromise, resolve: resolveEvent, reject: rejectEvent } =
      Promise.withResolvers<unknown>();
    const eventAbort = new AbortController();
    const timer = window.setTimeout(() => {
      eventAbort.abort();
      rejectEvent(new Error('timed out waiting for sidecar event'));
    }, 5000);
    void readSidecarSse(base, '/events', {
      signal: eventAbort.signal,
      onData: (raw) => {
        window.clearTimeout(timer);
        eventAbort.abort();
        try {
          resolveEvent(JSON.parse(raw));
        } catch (err) {
          rejectEvent(err instanceof Error ? err : new Error(String(err)));
        }
      },
    }).catch((err) => {
      window.clearTimeout(timer);
      rejectEvent(err instanceof Error ? err : new Error(String(err)));
    });
    const event = await eventPromise;
    const eventLatencyMs = +(performance.now() - ev0).toFixed(2);

    const echoNonce = 'nonce' in echoBody ? echoBody.nonce : undefined;
    const echoMessage = 'message' in echoBody ? echoBody.message : undefined;
    const eventType =
      typeof event === 'object' && event !== null && 'type' in event ? event.type : undefined;
    const pass =
      healthRes.ok &&
      echoRes.ok &&
      echoNonce === nonce &&
      echoMessage === sent.message &&
      eventType === 'hello';

    results.items.sidecarConnection = {
      pass,
      evidence: {
        launchedBy: 'Tauri Rust setup() spawns node sidecar/server.mjs',
        pid: info.pid,
        port: info.port,
        health: { status: healthRes.status, body: health, latencyMs: healthLatencyMs },
        echo: {
          status: echoRes.status,
          sent,
          received: echoRaw,
          latencyMs: echoLatencyMs,
        },
        event: {
          endpoint: base + '/events',
          received: event,
          latencyMs: eventLatencyMs,
        },
      },
    };
    log(
      `item 3 sidecar connection: ${pass ? 'PASS' : 'FAIL'} (port ${info.port}, echo ${echoLatencyMs}ms)`,
    );
  } catch (e) {
    results.items.sidecarConnection = { pass: false, error: errorText(e) };
    log(`item 3 error: ${errorText(e)}`);
  }

  bridge.dispose();

  results.finishedAt = new Date().toISOString();
  results.allPass =
    results.items.iframeSandboxPanel?.pass === true &&
    results.items.screenshotReadback?.pass === true &&
    results.items.sidecarConnection?.pass === true;

  if (isTauri()) {
    try {
      const saved = await invoke<SavedFileInfo>('write_results', {
        json: JSON.stringify(results, null, 2),
      });
      log(`results.json written: ${saved.path} (${saved.bytes} bytes)`);
    } catch (e) {
      results.persistError = errorText(e);
      log(`failed to write results.json: ${errorText(e)}`);
    }
    if (import.meta.env.VITE_AUTOCLOSE === '1') {
      try {
        await invoke('close_app');
      } catch (e) {
        log(`close_app failed: ${errorText(e)}`);
      }
    }
  } else {
    log('not inside Tauri: results were not written to disk');
  }

  return results;
}
