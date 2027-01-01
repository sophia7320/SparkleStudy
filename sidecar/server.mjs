import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AppError, Host, toErrorPayload } from './host/index.mjs';

const TOKEN = crypto.randomBytes(32).toString('hex');
const TOKEN_DIGEST = crypto.createHash('sha256').update(TOKEN).digest();
const RELEASE_MODE = process.env.SPARKEL_RELEASE === '1';

const APP_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
]);

function originAllowed(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  if (APP_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || url.username || url.password) return false;
    if (url.pathname !== '/' || url.search || url.hash) return false;
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  if (typeof origin === 'string' && originAllowed(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, authorization, x-sparkel-token',
      Vary: 'Origin',
      'Cache-Control': 'no-store',
    };
  }
  return { 'Cache-Control': 'no-store' };
}

const streams = new Set();
const pocStreams = new Set();
let pocAgentPromise = null;
let pocSession = null;
let chatSession = null;
let chatSessionPromise = null;
let chatSessionGen = 0;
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
  'approval.respond': async (p) => {
    if (pocSession && typeof pocSession.respondApproval === 'function') {
      try {
        return pocSession.respondApproval(p);
      } catch (e) {
        if (e?.code !== 'E_NOT_FOUND') throw e;
      }
    }
    const session = await getChatSession();
    return session.respondApproval(p);
  },
  'workspace.get': (p) => host.workspaceGet(p),
  'workspace.inspect': (p) => host.workspaceInspect(p),
  'workspace.use': async (p) => {
    const res = await host.workspaceUse(p);
    warmChatSession();
    return res;
  },
  'workspace.clone': async (p) => {
    const res = await host.workspaceClone(p);
    warmChatSession();
    return res;
  },
  'workspace.create_subject': (p) => host.createSubject(p),
  fs_read: (p) => host.fsRead(p),
  fs_write: (p) => host.fsWrite(p),
  fs_edit: (p) => host.fsEdit(p),
  fs_grep: (p) => host.fsGrep(p),
  fs_list: (p) => host.fsList(p),
  fs_delete: (p) => host.fsDelete(p),
  user_list: (p) => host.userList(p),
  user_read: (p) => host.userRead(p),
  git_status: (p) => host.gitStatus(p),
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
  'external.fetch': (p) => host.externalFetch(p),
  'events.query': (p) => host.eventQuery(p),
  'knowledge.list': (p) => host.knowledgeList(p),
  'asset.upload': (p) => host.assetUpload(p),
  asset_list: (p) => host.assetList(p),
  asset_read: (p) => host.assetRead(p),
  'ref.grant': (p) => host.refGrant(p),
  'ref.list': (p) => host.refListGrants(p),
  'ref.revoke': (p) => host.refRevoke(p),
  'run.cancel': async (p) => {
    if (chatSession) return chatSession.cancelRun(p?.run_id);
    if (pocAgentPromise) {
      const agent = await getPocAgent();
      return agent.cancelRun(p?.run_id);
    }
    return { cancelled: false, run_id: p?.run_id ?? null, error: 'no active run' };
  },
};

// Test-only lease RPCs; disabled in release and unless explicitly enabled for tests.
// AI tools call the host methods directly, so the public RPC surface never manages leases.
if (!RELEASE_MODE && process.env.SPARKEL_TEST_RPC_HOOKS === '1') {
  Object.assign(RPC_METHODS, {
    res_lock: (p) => host.resLock(p),
    res_renew: (p) => host.resRenew(p),
    res_release: (p) => host.resRelease(p),
    res_status: (p) => host.resStatus(p),
  });
}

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

function requireChatWorkspace() {
  if (!host?.root) throw new AppError('E_NO_WORKSPACE', 'no workspace loaded');
  return host.root;
}

function getChatSession() {
  if (chatSession) return Promise.resolve(chatSession);
  if (chatSessionPromise) return chatSessionPromise;
  let root;
  try {
    root = requireChatWorkspace();
  } catch (e) {
    return Promise.reject(e);
  }
  const gen = chatSessionGen;
  const pending = (async () => {
    const mod = await import('./pi-adapter/chat-session.mjs');
    const session = await mod.openChatSession({
      workspaceRoot: root,
      host,
      onEvent: onChatEvent,
    });
    if (gen !== chatSessionGen || host.root !== root) {
      try {
        await session.close();
      } catch {
        // workspace switched while opening; discard this session
      }
      throw new AppError('E_CONFLICT', 'workspace changed while opening chat session');
    }
    chatSession = session;
    process.stderr.write('[chat] session ready\n');
    return session;
  })().catch((e) => {
    if (chatSessionPromise === pending) chatSessionPromise = null;
    throw e;
  });
  chatSessionPromise = pending;
  return pending;
}

async function disposeChatSession() {
  chatSessionGen += 1;
  const pending = chatSessionPromise;
  const current = chatSession;
  chatSession = null;
  chatSessionPromise = null;
  if (pending) {
    try {
      await pending;
    } catch {
      // an in-flight open aborts itself when the generation changed
    }
  }
  if (current) {
    try {
      await current.close();
    } catch {
      // closing a disposed session is best-effort
    }
  }
}

function warmChatSession() {
  if (!host?.root) return;
  void getChatSession().catch(() => {});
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
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
      req.destroy();
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(new Error('body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on('aborted', () => fail(new Error('request aborted')));
  });
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function requestToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    const value = auth.replace(/^Bearer\s+/i, '').trim();
    if (value) return value;
  }
  const header = req.headers['x-sparkel-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return null;
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const digest = crypto.createHash('sha256').update(candidate).digest();
  return crypto.timingSafeEqual(TOKEN_DIGEST, digest);
}

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    json(res, 400, { ok: false, error: { code: 'E_INVALID_ARG', message: 'invalid request url' } });
    return;
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
  if (origin !== null && !originAllowed(origin)) {
    json(res, 403, { ok: false, error: { code: 'E_FORBIDDEN', message: 'origin not allowed' } });
    return;
  }
  const cors = corsHeaders(origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  if (!tokenMatches(requestToken(req))) {
    json(
      res,
      401,
      { ok: false, error: { code: 'E_UNAUTHORIZED', message: 'missing or invalid token' } },
      cors,
    );
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    json(res, 400, { ok: false, error: { code: 'E_INVALID_ARG', message: 'invalid path encoding' } }, cors);
    return;
  }

  if (pathname === '/health' && req.method === 'GET') {
    json(
      res,
      200,
      {
        ok: true,
        service: 'sparkelstudy-sidecar',
        pid: process.pid,
        node: process.version,
        uptimeMs: Math.round(process.uptime() * 1000),
        ts: Date.now(),
      },
      cors,
    );
    return;
  }

  if (pathname === '/echo' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : null;
      json(res, 200, { echo: body, pid: process.pid, ts: Date.now() }, cors);
    } catch (e) {
      json(res, 400, { error: String(e?.message ?? e) }, cors);
    }
    return;
  }

  if (pathname === '/events' && req.method === 'GET') {
    res.writeHead(200, {
      ...cors,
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

  if (pathname.startsWith('/rpc/') && req.method === 'POST') {
    try {
      const method = pathname.slice('/rpc/'.length);
      const raw = await readBody(req, method === 'asset.upload' ? 72 * 1024 * 1024 : undefined);
      let params = {};
      if (raw && raw.trim().length > 0) {
        try {
          params = JSON.parse(raw);
        } catch {
          json(res, 400, { ok: false, error: { code: 'E_INVALID_ARG', message: 'invalid JSON body' } }, cors);
          return;
        }
      }
      const { status, body } = await handleRpc(method, params);
      json(res, status, body, cors);
    } catch (e) {
      json(
        res,
        400,
        { ok: false, error: { code: 'E_INVALID_ARG', message: String(e?.message ?? e) } },
        cors,
      );
    }
    return;
  }

  if (!RELEASE_MODE && pathname === '/poc/events' && req.method === 'GET') {
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    res.write('retry: 60000\n\n');
    res.write(': poc events connected\n\n');
    pocStreams.add(res);
    req.on('close', () => pocStreams.delete(res));
    return;
  }

  if (!RELEASE_MODE && pathname === '/poc/run' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        json(res, 400, { ok: false, error: 'prompt must be a non-empty string' }, cors);
        return;
      }
      const agent = await getPocAgent();
      const result = await agent.prompt(prompt, body.requestId ? { requestId: String(body.requestId) } : undefined);
      json(
        res,
        200,
        {
          ok: true,
          submission_id: result.submissionId,
          mode: agent.info.mode,
          provider: agent.info.provider,
          model: agent.info.modelId,
        },
        cors,
      );
    } catch (e) {
      json(res, 500, { ok: false, error: String(e?.message ?? e) }, cors);
    }
    return;
  }

  json(res, 404, { error: 'not found', path: pathname }, cors);
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch((err) => {
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        // response already gone
      }
      return;
    }
    try {
      json(res, 400, { ok: false, error: { code: 'E_INVALID_ARG', message: String(err?.message ?? err) } });
    } catch {
      // socket closed
    }
  });
});

host = new Host();
await host.init();
host.panels.onEvent = broadcastEvent;
host.panels.clientCount = () => streams.size;
host.registerWorkspaceGuard(async () => {
  await disposeChatSession();
});
warmChatSession();

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address === 'object') {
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
