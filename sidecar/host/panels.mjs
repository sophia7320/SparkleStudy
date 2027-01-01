import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import { applyTextEdits, writeWithLease } from './files.mjs';
import { resolveWorkspacePath } from './paths.mjs';
import { buildPanelDocument, PANEL_CSP } from './panel-template.mjs';

const CAPTURE_MAX_BASE64 = 2 * 1024 * 1024;
const CAPTURE_DEFAULT_TIMEOUT_MS = 3000;
const CAPTURE_WIDTH = 1280;
const CAPTURE_HEIGHT = 800;
const HIDDEN_SIZES = [
  { width: CAPTURE_WIDTH, height: CAPTURE_HEIGHT },
  { width: 960, height: 600 },
  { width: 720, height: 450 },
];
const BRIDGE_TYPES = new Set(['ready', 'state', 'event', 'error', 'capture.reply']);
const EVENT_LOG_LIMIT = 200;

function captureTimeout(value) {
  const raw = value === undefined || value === null ? process.env.SPARKEL_CAPTURE_TIMEOUT_MS : value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return CAPTURE_DEFAULT_TIMEOUT_MS;
  return Math.min(CAPTURE_DEFAULT_TIMEOUT_MS, Math.max(20, Math.floor(n)));
}

function validateCaptureReply(reply) {
  if (!reply || typeof reply !== 'object') return { error: 'no_reply' };
  if (reply.ok !== true) return { error: String(reply.error || 'client_error') };
  let image = typeof reply.image_base64 === 'string' ? reply.image_base64 : '';
  if (image.startsWith('data:image/png;base64,')) image = image.slice('data:image/png;base64,'.length);
  if (!image) return { error: 'missing_image' };
  if (image.length > CAPTURE_MAX_BASE64) return { error: 'too_large', base64_bytes: image.length };
  let buf;
  try {
    buf = Buffer.from(image, 'base64');
  } catch {
    return { error: 'bad_base64' };
  }
  if (buf.length < 24 || buf[0] !== 0x89 || buf.toString('latin1', 1, 4) !== 'PNG') {
    return { error: 'not_png' };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1) return { error: 'bad_png_size' };
  if (width > CAPTURE_WIDTH) return { error: 'too_wide', width };
  return { image, width, height, bytes: buf.length };
}

export class PanelHost {
  constructor(host) {
    this.host = host;
    this.onEvent = null;
    this.clientCount = () => 0;
    this.baseUrl = null;
    this.baseToken = null;
    this.theme = 'mocha';
    this.drafts = new Map();
    this.states = new Map();
    this.pendingCaptures = new Map();
    this.captureDocs = new Map();
    this.bridgeLog = [];
    this.captureSeq = 0;
  }

  setBaseUrl(url, token = null) {
    this.baseUrl = typeof url === 'string' && url ? url.replace(/\/$/, '') : null;
    this.baseToken = typeof token === 'string' && token ? token : null;
  }

  reset() {
    this.releasePending('reset');
    this.drafts.clear();
    this.states.clear();
    this.captureDocs.clear();
    this.bridgeLog = [];
  }

  shutdown() {
    this.releasePending('shutdown');
    this.drafts.clear();
    this.states.clear();
    this.captureDocs.clear();
    this.pendingCaptures.clear();
  }

  releasePending(reason) {
    for (const [id, pending] of [...this.pendingCaptures]) {
      this.pendingCaptures.delete(id);
      pending.finish({ ok: false, error: reason });
    }
  }

  broadcast(event) {
    if (typeof this.onEvent !== 'function') return;
    try {
      this.onEvent({ ts: Date.now(), ...event });
    } catch {
      // event delivery is best-effort
    }
  }

  resolvePanel(panelPath) {
    const { root, store } = this.host.requireRoot();
    const resolved = resolveWorkspacePath(root, panelPath);
    if (!resolved.rel.toLowerCase().endsWith('.html')) {
      fail('E_INVALID_ARG', 'panel path must be a .html file', { path: resolved.rel });
    }
    return { ...resolved, root, store };
  }

  readCommitted(rel, abs) {
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail('E_NOT_FOUND', 'panel not found', { path: rel });
      throw e;
    }
    if (!stat.isFile()) fail('E_INVALID_ARG', 'panel is not a regular file', { path: rel });
    return fs.readFileSync(abs, 'utf8');
  }

  ensureDraft(rel, abs, store) {
    const existing = this.drafts.get(rel);
    if (existing) {
      if (!existing.dirty) {
        existing.code = this.readCommitted(rel, abs);
        existing.committed_version = store.getMeta(rel).version;
      }
      return existing;
    }
    const code = this.readCommitted(rel, abs);
    const draft = {
      draft_id: `draft_${crypto.randomUUID()}`,
      code,
      dirty: false,
      committed_version: store.getMeta(rel).version,
    };
    this.drafts.set(rel, draft);
    return draft;
  }

  list() {
    const { root, store } = this.host.requireRoot();
    const panels = [];
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === '.sparkel' || entry.name === '.git') continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
          const rel = path.relative(root, abs).split(path.sep).join('/');
          const draft = this.drafts.get(rel);
          panels.push({
            path: rel,
            name: entry.name.replace(/\.html$/i, ''),
            subject: rel.includes('/') ? rel.split('/')[0] : null,
            version: store.getMeta(rel).version,
            dirty: draft ? draft.dirty === true : false,
          });
        }
      }
    }
    panels.sort((a, b) => a.path.localeCompare(b.path));
    return { panels };
  }

  get(args = {}) {
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const draft = this.ensureDraft(rel, abs, store);
    return {
      panel_path: rel,
      draft_id: draft.draft_id,
      code: draft.code,
      dirty: draft.dirty,
      committed_version: store.getMeta(rel).version,
    };
  }

  edit(args = {}) {
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      fail('E_INVALID_ARG', 'edits must be a non-empty array');
    }
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const draft = this.ensureDraft(rel, abs, store);
    const next = applyTextEdits(draft.code, args.edits, rel);
    draft.code = next;
    draft.dirty = next !== this.readCommitted(rel, abs);
    draft.committed_version = store.getMeta(rel).version;
    const bytes = Buffer.byteLength(next, 'utf8');
    this.broadcast({
      type: 'panel.draft',
      panel_path: rel,
      draft_id: draft.draft_id,
      dirty: draft.dirty,
      committed_version: draft.committed_version,
      bytes,
      code: next,
    });
    return {
      panel_path: rel,
      draft_id: draft.draft_id,
      bytes,
      dirty: draft.dirty,
      committed_version: draft.committed_version,
    };
  }

  async save(args = {}) {
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const draft = this.ensureDraft(rel, abs, store);
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : 'ai';
    const isSubagent = args.caller?.kind === 'subagent';
    let lease;
    if (isSubagent) {
      const held = store.activeLease(rel);
      if (!held || held.writer !== writer) {
        fail('E_CONFLICT', 'subagent has no lease for this path; pass it in grants or call res_lock first', {
          path: rel,
          writer,
        });
      }
      lease = held;
    } else {
      lease = await store.acquire(rel, { writer, waitMs: args.wait_ms });
    }
    let written;
    try {
      written = await writeWithLease(store, rel, abs, draft.code, lease.lease_id);
    } finally {
      if (!isSubagent) {
        try {
          store.release(lease.lease_id);
        } catch {
          // lease already released/expired
        }
      }
    }
    this.drafts.delete(rel);
    const actor = writer === 'user' ? 'user' : 'ai';
    const subject = rel.includes('/') ? rel.split('/')[0] : null;
    this.host.appendHostEvent(
      subject,
      'system.panel_saved',
      { panel_path: rel, version: written.version, actor },
      { actor, source: 'host' },
    );
    this.broadcast({
      type: 'panel.saved',
      panel_path: rel,
      version: written.version,
      updated_at: written.updated_at,
      dirty: false,
    });
    return {
      panel_path: rel,
      version: written.version,
      updated_at: written.updated_at,
    };
  }

  reload(args = {}) {
    if (args.discard_draft !== true) {
      fail('E_INVALID_ARG', 'panel_reload requires discard_draft:true');
    }
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const code = this.readCommitted(rel, abs);
    this.drafts.delete(rel);
    const committed_version = store.getMeta(rel).version;
    this.broadcast({
      type: 'panel.reload',
      panel_path: rel,
      committed_version,
      dirty: false,
      code,
    });
    return { panel_path: rel, committed_version, code, dirty: false };
  }

  render(args = {}) {
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const draft = this.ensureDraft(rel, abs, store);
    return {
      panel_path: rel,
      draft_id: draft.draft_id,
      dirty: draft.dirty,
      committed_version: draft.committed_version,
      csp: PANEL_CSP,
      theme: this.theme,
      srcdoc: buildPanelDocument({
        code: draft.code,
        panelId: rel,
        theme: this.theme,
        state: null,
        captureMode: 'iframe',
      }),
    };
  }

  setTheme(args = {}) {
    if (args.theme !== 'mocha' && args.theme !== 'latte') {
      fail('E_INVALID_ARG', 'theme must be "mocha" or "latte"');
    }
    this.theme = args.theme;
    return { theme: this.theme };
  }

  bridge(args = {}) {
    const { rel } = this.resolvePanel(args.panel_path);
    if (typeof args.type !== 'string' || !BRIDGE_TYPES.has(args.type)) {
      fail('E_INVALID_ARG', 'type must be one of ready, state, event, error, capture.reply');
    }
    const payload = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
      ? args.payload
      : {};
    if (args.type === 'event' && (typeof payload.kind !== 'string' || payload.kind.length === 0)) {
      fail('E_INVALID_ARG', 'event payload.kind must be a non-empty string');
    }
    const ts = new Date().toISOString();
    const record = {
      panel_path: rel,
      type: args.type,
      id: typeof args.id === 'string' ? args.id : null,
      payload,
      ts,
    };
    let eventId = null;
    if (args.type === 'state' || args.type === 'event' || args.type === 'error') {
      if (args.type === 'state') {
        this.states.set(rel, { state: payload.state === undefined ? null : payload.state, ts });
      }
      eventId = `evt_${crypto.randomUUID()}`;
      const subject = rel.includes('/') ? rel.split('/')[0] : '.';
      const kind = args.type === 'state' ? 'panel.state' : args.type === 'error' ? 'panel.error' : 'panel.event';
      const entry = {
        id: eventId,
        ts,
        subject,
        kind,
        actor: 'user',
        source: 'panel',
        payload: record,
      };
      const logDir = path.join(this.host.root, subject === '.' ? '' : subject, '.sparkel');
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(path.join(logDir, 'events.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
      record.event_id = eventId;
    }
    this.bridgeLog.push(record);
    if (this.bridgeLog.length > EVENT_LOG_LIMIT) this.bridgeLog.shift();
    this.broadcast({ ...record, bridge_type: record.type, type: 'panel.bridge' });
    return { recorded: true, event_id: eventId, type: args.type };
  }

  events() {
    return { events: this.bridgeLog };
  }

  captureDocument(requestId) {
    return this.captureDocs.get(requestId) ?? null;
  }

  captureReply(args = {}) {
    if (typeof args.request_id !== 'string' || args.request_id.length === 0) {
      fail('E_INVALID_ARG', 'request_id must be a non-empty string');
    }
    const pending = this.pendingCaptures.get(args.request_id);
    if (!pending) return { accepted: false };
    this.pendingCaptures.delete(args.request_id);
    pending.finish(args);
    return { accepted: true };
  }

  requestCapture(event, timeoutMs) {
    const requestId = `cap_${crypto.randomUUID()}`;
    if (event.mode === 'hidden') {
      const html = buildPanelDocument({
        code: event.code,
        panelId: event.panelPath,
        theme: this.theme,
        state: event.state,
        captureMode: 'hidden',
      });
      this.captureDocs.set(requestId, html);
    }
    const requestEvent = {
      type: 'panel.capture.request',
      request_id: requestId,
      mode: event.mode,
      panel_path: event.panel_path,
      timeout_ms: timeoutMs,
      ...(event.mode === 'hidden' && this.baseUrl
        ? {
            url: `${this.baseUrl}/capture/${requestId}${this.baseToken ? `?token=${encodeURIComponent(this.baseToken)}` : ''}`,
          }
        : {}),
      ...(event.mode === 'hidden' ? { width: event.width, height: event.height } : {}),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingCaptures.has(requestId)) return;
        this.pendingCaptures.delete(requestId);
        this.captureDocs.delete(requestId);
        resolve({ ok: false, error: 'timeout' });
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      this.pendingCaptures.set(requestId, {
        finish: (reply) => {
          clearTimeout(timer);
          this.captureDocs.delete(requestId);
          resolve(reply);
        },
      });
      this.broadcast(requestEvent);
    });
  }

  async capture(args = {}) {
    const { abs, rel, store } = this.resolvePanel(args.panel_path);
    const draft = this.ensureDraft(rel, abs, store);
    const timeoutMs = captureTimeout(args.timeout_ms);
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const stateSnap = this.states.get(rel)?.state ?? null;
    const clients = typeof this.clientCount === 'function' ? Number(this.clientCount()) || 0 : 0;
    const attempts = [];
    const startedAt = Date.now();
    const modePref = args.mode;

    if (clients <= 0) {
      attempts.push({ mode: 'hidden', error: 'no_client' });
    } else if (modePref !== 'rasterizer' && modePref !== 'state') {
      if (!this.baseUrl) {
        attempts.push({ mode: 'hidden', error: 'no_base_url' });
      } else {
        for (const size of HIDDEN_SIZES) {
          if (remaining() <= 20) break;
          const reply = await this.requestCapture(
            {
              mode: 'hidden',
              rel,
              code: draft.code,
              panelPath: rel,
              state: stateSnap,
              panel_path: rel,
              width: size.width,
              height: size.height,
            },
            remaining(),
          );
          const checked = validateCaptureReply(reply);
          if (!checked.error) {
            return {
              image: checked.image,
              width: checked.width,
              height: checked.height,
              mode: 'hidden',
              bytes: checked.bytes,
              base64_bytes: checked.image.length,
              duration_ms: Date.now() - startedAt,
              attempts,
            };
          }
          attempts.push({ mode: 'hidden', width: size.width, error: checked.error });
          if (checked.error !== 'too_large' && checked.error !== 'too_wide') break;
        }
      }
    }

    if (
      clients > 0 &&
      remaining() > 20 &&
      modePref !== 'state' &&
      modePref !== 'hidden'
    ) {
      const reply = await this.requestCapture(
        {
          mode: 'rasterizer',
          rel,
          code: draft.code,
          panelPath: rel,
          state: stateSnap,
          panel_path: rel,
        },
        remaining(),
      );
      const checked = validateCaptureReply(reply);
      if (!checked.error) {
        return {
          image: checked.image,
          width: checked.width,
          height: checked.height,
          mode: 'rasterizer',
          bytes: checked.bytes,
          base64_bytes: checked.image.length,
          duration_ms: Date.now() - startedAt,
          attempts,
        };
      }
      attempts.push({ mode: 'rasterizer', error: checked.error });
    }

    const reason =
      attempts.map((attempt) => `${attempt.mode}:${attempt.error}`).join('; ') || 'capture_unavailable';
    return {
      image_unavailable: true,
      mode: 'state',
      state: stateSnap,
      reason,
      attempts,
      duration_ms: Date.now() - startedAt,
    };
  }

}
