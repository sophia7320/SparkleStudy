import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host, toErrorPayload } from './host/index.mjs';

const TOKEN = crypto.randomBytes(32).toString('hex');
const TOKEN_DIGEST = crypto.createHash('sha256').update(TOKEN).digest();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization, x-sparkel-token',
  'Cache-Control': 'no-store',
};

const streams = new Set();
const pocStreams = new Set();
const pocEventLog = [];
let pocAgentPromise = null;
let pocSession = null;
let chatSession = null;
let chatSessionPromise = null;
let host = null;

const RPC_METHODS = {
  'config.get': () => host.configGet(),
  'config.update': (p) => host.configUpdate(p),
  'secrets.set': (p) => host.secretSet(p),
  'providers.list': async () => {
    const mod = await import('./pi-adapter/providers.mjs');
    return mod.listProviders();
  },
  'chat.run': (p) => chatRun(p),
  'chat.reset': (p) => chatReset(p),
  'chat.history': (p) => chatHistory(p),
  'chat.sessions.list': (p) => chatSessions('list', p),
  'chat.sessions.create': (p) => chatSessions('create', p),
  'chat.sessions.select': (p) => chatSessions('select', p),
  'chat.sessions.rename': (p) => chatSessions('rename', p),
  'chat.sessions.delete': (p) => chatSessions('delete', p),
  'workspace.get': (p) => host.workspaceGet(p),
  'workspace.inspect': (p) => host.workspaceInspect(p),
  'workspace.use': (p) => host.workspaceUse(p),
  fs_read: (p) => host.fsRead(p),
  fs_write: (p) => host.fsWrite(p),
  fs_edit: (p) => host.fsEdit(p),
  fs_grep: (p) => host.fsGrep(p),
  fs_list: (p) => host.fsList(p),
  fs_delete: (p) => host.fsDelete(p),
  user_list: (p) => host.userList(p),
  user_read: (p) => host.userRead(p),
  res_lock: (p) => host.resLock(p),
  res_renew: (p) => host.resRenew(p),
  res_release: (p) => host.resRelease(p),
  res_status: (p) => host.resStatus(p),
  git_status: () => host.gitStatus(),
  git_diff: (p) => host.gitDiff(p),
  git_log: (p) => host.gitLog(p),
  git_commit: (p) => host.gitCommit(p),
  panel_list: (p) => host.panelList(p),
  panel_get: (p) => host.panelGet(p),
  panel_edit: (p) => host.panelEdit(p),
  panel_save: (p) => host.panelSave(p),
  panel_reload: (p) => host.panelReload(p),
  panel_render: (p) => host.panelRender(p),
  panel_theme: (p) => host.panelTheme(p),
  panel_bridge: (p) => host.panelBridge(p),
  panel_events: (p) => host.panelEvents(p),
  panel_capture: (p) => host.panelCapture(p),
  panel_capture_reply: (p) => host.panelCaptureReply(p),
  'events.query': (p) => host.eventQuery(p),
  'asset.upload': (p) => host.assetUpload(p),
  asset_list: (p) => host.assetList(p),
  asset_read: (p) => host.assetRead(p),
  'run.cancel': async (p) => {
    if (chatSession) return chatSession.cancelRun(p?.run_id);
    if (pocAgentPromise) {
      const agent = await getPocAgent();
      return agent.cancelRun(p?.run_id);
    }
    return { cancelled: false, run_id: p?.run_id ?? null, error: 'no active run' };
  },
};

function broadcastEvent(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of streams) res.write(line);
}

async function handleRpc(method, params) {
  const fn = RPC_METHODS[method];
  if (!fn) {
    return {
      status: 404,
      body: { ok: false, error: { code: 'E_INVALID_ARG', message: `unknown rpc method: ${method}` } },
    };
  }
  try {
    if (params !== null && params !== undefined && (typeof params !== 'object' || Array.isArray(params))) {
      return {
        status: 200,
        body: {
          ok: false,
          error: { code: 'E_INVALID_ARG', message: 'rpc params must be a JSON object' },
        },
      };
    }
    const result = await fn(params ?? {});
    return { status: 200, body: { ok: true, result: result ?? {} } };
  } catch (e) {
    return { status: 200, body: { ok: false, error: toErrorPayload(e) } };
  }
}

function pocDataDir() {
  return process.env.POC_DATA_DIR || path.join(os.tmpdir(), 'sparkelstudy-poc1');
}

function broadcastPoc(event) {
  if (event?.type === 'run.ended' && event.run_id) {
    try {
      host?.releaseByOwner(event.run_id);
    } catch {
      // lease cleanup is best-effort
    }
    if (event.status === 'cancelled' && pocSession?.subagents) {
      void pocSession.subagents.cancelAll({ release: true }).catch(() => {});
    }
  }
  pocEventLog.push(event);
  if (pocEventLog.length > 200) pocEventLog.shift();
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of pocStreams) res.write(line);
}

function onChatEvent(event) {
  if (event?.type === 'run.ended' && event.run_id) {
    try {
      host?.releaseByOwner(event.run_id);
    } catch {
      // lease cleanup is best-effort
    }
    if (event.status === 'cancelled' && chatSession?.cancelSubagents) {
      void chatSession.cancelSubagents(event.conversation_id).catch(() => {});
    }
  }
  broadcastEvent(event);
}

async function getChatSession() {
  if (!chatSessionPromise) {
    chatSessionPromise = (async () => {
      const mod = await import('./pi-adapter/chat-session.mjs');
      const session = await mod.openChatSession({
        dataDir: host.config.dir,
        host,
        onEvent: onChatEvent,
      });
      chatSession = session;
      process.stderr.write('[chat] session ready\n');
      return session;
    })().catch((e) => {
      chatSessionPromise = null;
      throw e;
    });
  }
  return chatSessionPromise;
}

async function chatRun(params = {}) {
  const session = await getChatSession();
  return session.run(params);
}

async function chatReset(params = {}) {
  const session = await getChatSession();
  return session.reset(params);
}

async function chatHistory(params = {}) {
  const session = await getChatSession();
  return session.history(params);
}

async function chatSessions(action, params = {}) {
  const session = await getChatSession();
  return session.sessions[action](params);
}

async function getPocAgent() {
  if (!pocAgentPromise) {
    pocAgentPromise = (async () => {
      const mod = await import('./pi-adapter/index.mjs');
      const resolved = mod.resolvePocProvider();
      const dataDir = pocDataDir();
      const session = await mod.openPocSession({
        dataDir,
        resolvedProvider: resolved,
        onEvent: broadcastPoc,
        host,
        onReport: (report) => {
          if (process.env.POC_DEBUG) {
            process.stderr.write(`[poc][report] ${JSON.stringify({ kind: report?.kind })}\n`);
          }
        },
      });
      pocSession = session;
      process.stderr.write(
        `[poc] ready mode=${session.info.mode} provider=${session.info.provider} model=${session.info.modelId} dataDir=${dataDir}\n`,
      );
      return session;
    })().catch((e) => {
      pocAgentPromise = null;
      throw e;
    });
  }
  return pocAgentPromise;
}

function readBody(req, maxBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function requestToken(req, url) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    const value = auth.replace(/^Bearer\s+/i, '').trim();
    if (value) return value;
  }
  const header = req.headers['x-sparkel-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return url.searchParams.get('token');
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const digest = crypto.createHash('sha256').update(candidate).digest();
  return crypto.timingSafeEqual(TOKEN_DIGEST, digest);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (!tokenMatches(requestToken(req, url))) {
    json(res, 401, {
      ok: false,
      error: { code: 'E_UNAUTHORIZED', message: 'missing or invalid token' },
    });
    return;
  }

  if (url.pathname === '/health' && req.method === 'GET') {
    json(res, 200, {
      ok: true,
      service: 'sparkelstudy-sidecar',
      pid: process.pid,
      node: process.version,
      uptimeMs: Math.round(process.uptime() * 1000),
      ts: Date.now(),
    });
    return;
  }

  if (url.pathname === '/echo' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : null;
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echo: body, pid: process.pid, ts: Date.now() }));
    } catch (e) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e?.message ?? e) }));
    }
    return;
  }

  if (url.pathname.startsWith('/capture/') && req.method === 'GET') {
    const requestId = decodeURIComponent(url.pathname.slice('/capture/'.length)).replace(/\.html$/, '');
    const html = host.panelCaptureDocument(requestId);
    if (!html) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('capture document not found');
      return;
    }
    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(html);
    return;
  }

  if (url.pathname === '/events' && req.method === 'GET') {
    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    res.write('retry: 60000\n\n');
    res.write(
      `data: ${JSON.stringify({
        type: 'hello',
        seq: 1,
        source: 'sparkelstudy-sidecar',
        pid: process.pid,
        ts: Date.now(),
      })}\n\n`,
    );
    streams.add(res);
    req.on('close', () => streams.delete(res));
    return;
  }

  if (url.pathname.startsWith('/rpc/') && req.method === 'POST') {
    try {
      const method = decodeURIComponent(url.pathname.slice('/rpc/'.length));
      const raw = await readBody(req, method === 'asset.upload' ? 72 * 1024 * 1024 : undefined);
      let params = {};
      if (raw && raw.trim().length > 0) {
        try {
          params = JSON.parse(raw);
        } catch {
          json(res, 400, {
            ok: false,
            error: { code: 'E_INVALID_ARG', message: 'invalid JSON body' },
          });
          return;
        }
      }
      const { status, body } = await handleRpc(method, params);
      json(res, status, body);
    } catch (e) {
      json(res, 400, { ok: false, error: { code: 'E_INVALID_ARG', message: String(e?.message ?? e) } });
    }
    return;
  }

  if (url.pathname === '/poc/info' && req.method === 'GET') {
    try {
      const agent = await getPocAgent();
      json(res, 200, { ok: true, info: agent.info });
    } catch (e) {
      json(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  if (url.pathname === '/poc/events' && req.method === 'GET') {
    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    res.write('retry: 60000\n\n');
    res.write(': poc events connected\n\n');
    pocStreams.add(res);
    req.on('close', () => pocStreams.delete(res));
    return;
  }

  if (url.pathname === '/poc/run' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        json(res, 400, { ok: false, error: 'prompt must be a non-empty string' });
        return;
      }
      const agent = await getPocAgent();
      const result = await agent.prompt(prompt, body.requestId ? { requestId: String(body.requestId) } : undefined);
      json(res, 200, {
        ok: true,
        submission_id: result.submissionId,
        mode: agent.info.mode,
        provider: agent.info.provider,
        model: agent.info.modelId,
      });
    } catch (e) {
      json(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  if (url.pathname === '/poc/client-report' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const dir = pocDataDir();
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, 'frontend-report.json');
      fs.writeFileSync(target, JSON.stringify({ ts: Date.now(), ...body }, null, 2), 'utf8');
      json(res, 200, { ok: true, path: target });
    } catch (e) {
      json(res, 400, { ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found', path: url.pathname }));
});

host = new Host();
await host.init();
host.panels.onEvent = broadcastEvent;
host.panels.clientCount = () => streams.size;

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address === 'object') {
    host.setSidecarPort(address.port, TOKEN);
    process.stdout.write(`PORT=${address.port} TOKEN=${TOKEN}\n`);
  }
});

function shutdown() {
  const finish = () => {
    host?.shutdown();
    for (const res of streams) res.end();
    for (const res of pocStreams) res.end();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 300).unref();
  };
  const closeOne = (session) =>
    session
      ? Promise.race([
          session.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 250)),
        ])
      : Promise.resolve();
  Promise.all([closeOne(pocSession), closeOne(chatSession)]).then(finish, finish);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
