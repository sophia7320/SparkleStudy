#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const tmpDirs = [];
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function startSidecar(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.SPARKEL_RELEASE;
    Object.assign(env, extraEnv);
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`sidecar start timeout; stderr=${err.slice(0, 800)}`));
    }, 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const portMatch = /PORT=(\d+)/.exec(out);
      const tokenMatch = /TOKEN=([0-9a-fA-F]+)/.exec(out);
      if (portMatch && tokenMatch && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          port: Number(portMatch[1]),
          token: tokenMatch[1],
          async stop() {
            if (child.exitCode !== null) return;
            await new Promise((res) => {
              const done = () => res();
              child.once('exit', done);
              child.kill('SIGTERM');
              setTimeout(() => {
                if (child.exitCode === null) child.kill('SIGKILL');
              }, 1500).unref();
              setTimeout(done, 3000).unref();
            });
            children.delete(child);
          },
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.once('exit', (code) => {
      children.delete(child);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`sidecar exited early code=${code} stderr=${err.slice(0, 1000)}`));
      }
    });
  });
}

function client(port, token) {
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, params = {}, opts = {}) => {
    const headers = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
    if (opts.auth !== 'none') headers.authorization = `Bearer ${opts.auth === 'wrong' ? '0'.repeat(64) : token}`;
    const res = await fetch(`${base}/rpc/${encodeURIComponent(method)}${opts.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params ?? {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const ok = async (method, params, opts) => {
    const { body } = await call(method, params, opts);
    if (!body || body.ok !== true) {
      throw new Error(`RPC ${method} failed: ${body?.error?.code ?? 'unknown'} ${body?.error?.message ?? ''}`);
    }
    return body.result;
  };
  const err = async (method, params, opts) => {
    const { body } = await call(method, params, opts);
    if (body && body.ok === true) return { code: 'E_NONE', message: 'unexpected success', data: body.result };
    return body?.error ?? { code: 'E_UNKNOWN', message: 'no error' };
  };
  return { base, call, ok, err };
}

function openSse(port, token, pathname = '/events') {
  const controller = new AbortController();
  const events = [];
  const done = (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        signal: controller.signal,
        headers: { accept: 'text/event-stream', authorization: `Bearer ${token}` },
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {
              // ignore malformed frames
            }
          }
        }
      }
    } catch {
      // stream closed
    }
  })();
  return { events, done, close: () => controller.abort() };
}

async function waitFor(fn, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  // ---- A) auth, CORS, malformed URL, UTF-8 body, removed capture path ----
  const appdata = tempDir('sparkel-hardening-');
  const sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, SPARKEL_TEST_RPC_HOOKS: '1' });
  let sse = null;
  try {
    const base = `http://127.0.0.1:${sidecar.port}`;
    const A = client(sidecar.port, sidecar.token);

    const noToken = await fetch(`${base}/health`);
    const wrongToken = await fetch(`${base}/health`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    const queryRpc = await fetch(`${base}/rpc/config.get?token=${sidecar.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const queryHealth = await fetch(`${base}/health?token=${sidecar.token}`);
    const querySse = await fetch(`${base}/events?token=${sidecar.token}`);
    const headerBearer = await fetch(`${base}/health`, {
      headers: { authorization: `Bearer ${sidecar.token}` },
    });
    const headerX = await fetch(`${base}/health`, { headers: { 'x-sparkel-token': sidecar.token } });
    check(
      'auth-header-only',
      noToken.status === 401 &&
        wrongToken.status === 401 &&
        queryRpc.status === 401 &&
        queryHealth.status === 401 &&
        querySse.status === 401 &&
        headerBearer.status === 200 &&
        headerX.status === 200,
      `no=${noToken.status} wrong=${wrongToken.status} queryRpc=${queryRpc.status} queryHealth=${queryHealth.status} querySse=${querySse.status} bearer=${headerBearer.status} x=${headerX.status}`,
    );

    const allowedOrigin = 'http://127.0.0.1:43210';
    const allowedRes = await fetch(`${base}/health`, {
      headers: { authorization: `Bearer ${sidecar.token}`, origin: allowedOrigin },
    });
    const tauriRes = await fetch(`${base}/health`, {
      headers: { authorization: `Bearer ${sidecar.token}`, origin: 'tauri://localhost' },
    });
    const evilRes = await fetch(`${base}/health`, {
      headers: { authorization: `Bearer ${sidecar.token}`, origin: 'http://evil.example' },
    });
    const preflightOk = await fetch(`${base}/rpc/config.get`, {
      method: 'OPTIONS',
      headers: { origin: allowedOrigin, 'access-control-request-method': 'POST' },
    });
    const preflightEvil = await fetch(`${base}/rpc/config.get`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST' },
    });
    check(
      'cors-restricted-origin',
      allowedRes.status === 200 &&
        allowedRes.headers.get('access-control-allow-origin') === allowedOrigin &&
        tauriRes.status === 200 &&
        tauriRes.headers.get('access-control-allow-origin') === 'tauri://localhost' &&
        evilRes.status === 403 &&
        evilRes.headers.get('access-control-allow-origin') === null &&
        preflightOk.status === 204 &&
        preflightOk.headers.get('access-control-allow-origin') === allowedOrigin &&
        preflightEvil.status === 403 &&
        preflightEvil.headers.get('access-control-allow-origin') === null,
      `allowed=${allowedRes.status}/${allowedRes.headers.get('access-control-allow-origin')} evil=${evilRes.status}/${evilRes.headers.get('access-control-allow-origin')} preflight=${preflightOk.status}/${preflightEvil.status}`,
    );

    const captureWithToken = await fetch(`${base}/capture/cap_123`, {
      headers: { authorization: `Bearer ${sidecar.token}` },
    });
    const captureWithoutToken = await fetch(`${base}/capture/cap_123`);
    check(
      'capture-route-removed',
      captureWithToken.status === 404 && captureWithoutToken.status === 401,
      `withToken=${captureWithToken.status} without=${captureWithoutToken.status}`,
    );

    const malformedCapture = await fetch(`${base}/capture/%E0%A4%A`, {
      headers: { authorization: `Bearer ${sidecar.token}` },
    });
    const malformedRpc = await fetch(`${base}/rpc/%E0%A4%A`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sidecar.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    const alive = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${sidecar.token}` } });
    check(
      'malformed-path-400-process-alive',
      malformedCapture.status === 400 && malformedRpc.status === 400 && alive.status === 200,
      `capture=${malformedCapture.status} rpc=${malformedRpc.status} alive=${alive.status}`,
    );

    const chinese = '中文知识内容'.repeat(40000); // ~720KB UTF-8
    const echoRes = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sidecar.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: chinese }),
    });
    const echoBody = await echoRes.json();
    check(
      'readbody-utf8-720kb',
      echoRes.status === 200 &&
        echoBody.echo.message === chinese &&
        !JSON.stringify(echoBody).includes('\ufffd'),
      `status=${echoRes.status} len=${echoBody?.echo?.message?.length} replacement=${JSON.stringify(echoBody).includes('\ufffd')}`,
    );

    // ---- B) panel bridge: unified event log, limits, validation, lease reuse ----
    const ws = path.join(tempDir('sparkel-hardening-ws-'), 'ws');
    fs.mkdirSync(path.join(ws, 'math'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'math', 'p.html'), '<!doctype html><html><body><p>panel</p></body></html>', 'utf8');
    fs.writeFileSync(path.join(ws, 'math', 'rate.html'), '<!doctype html><html><body><p>rate</p></body></html>', 'utf8');
    await A.ok('workspace.use', { path: ws, confirm: true });

    const lease = await A.ok('res_lock', { path: 'math/p.html', writer: 'user' });
    const saved = await A.ok('panel_save', { panel_path: 'math/p.html', writer: 'user', wait_ms: 0 });
    const statusHeld = await A.ok('res_status', { path: 'math/p.html', writer: 'user' });
    await A.ok('res_release', { lease_id: lease.lease_id, writer: 'user' });
    const statusReleased = await A.ok('res_status', { path: 'math/p.html', writer: 'user' });
    check(
      'panel-save-reuses-same-writer-lease',
      Number.isInteger(saved.version) &&
        statusHeld.writing?.writer === 'user' &&
        statusReleased.writing === null,
      `version=${saved.version} held=${JSON.stringify(statusHeld.writing)} released=${JSON.stringify(statusReleased.writing)}`,
    );

    const otherLease = await A.ok('res_lock', { path: 'math/p.html', writer: 'other-writer' });
    const conflict = await A.err('panel_save', { panel_path: 'math/p.html', writer: 'user', wait_ms: 0 });
    await A.ok('res_release', { lease_id: otherLease.lease_id, writer: 'other-writer' });
    check('panel-save-conflicts-on-other-writer', conflict.code === 'E_LOCK_TIMEOUT', `code=${conflict.code}`);

    const missingBridge = await A.err('panel_bridge', {
      panel_path: 'math/missing.html',
      type: 'ready',
      payload: {},
    });
    const hideBridge = await A.err('panel_bridge', {
      panel_path: '.sparkel/hidden.html',
      type: 'ready',
      payload: {},
    });
    const bigBridge = await A.err('panel_bridge', {
      panel_path: 'math/p.html',
      type: 'event',
      payload: { kind: 'big', data: { blob: 'x'.repeat(20000) } },
    });
    check(
      'panel-bridge-validation-and-payload-limit',
      missingBridge.code === 'E_NOT_FOUND' &&
        hideBridge.code === 'E_PATH_OUTSIDE' &&
        bigBridge.code === 'E_LIMIT',
      `missing=${missingBridge.code} hidden=${hideBridge.code} big=${bigBridge.code}`,
    );

    await A.ok('config.update', { events_max_bytes: 400 });
    const eventIds = [];
    for (let i = 0; i < 4; i++) {
      const res = await A.ok('panel_bridge', {
        panel_path: 'math/p.html',
        type: 'event',
        payload: { kind: 'rotate', data: { i } },
      });
      eventIds.push(res.event_id);
    }
    const archiveDir = path.join(ws, 'math', '.sparkel', 'events');
    const archives = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [];
    const liveLog = fs.readFileSync(path.join(ws, 'math', '.sparkel', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const allEntries = [];
    for (const name of archives) {
      for (const line of fs.readFileSync(path.join(archiveDir, name), 'utf8').trim().split('\n')) {
        if (line) allEntries.push(JSON.parse(line));
      }
    }
    allEntries.push(...liveLog);
    const ulidOk = eventIds.every((id) => /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id)));
    const payloadsRecorded = allEntries.filter((e) => e.kind === 'panel.event' && e.payload?.payload?.kind === 'rotate');
    check(
      'panel-bridge-uses-append-event-rotation-ulid',
      archives.length > 0 &&
        ulidOk &&
        payloadsRecorded.length === 4 &&
        payloadsRecorded.every((e) => e.source === 'panel' && e.actor === 'user'),
      `archives=${archives.length} live=${liveLog.length} ulid=${ulidOk} recorded=${payloadsRecorded.length} sample=${eventIds[0]}`,
    );

    await A.ok('config.update', { events_max_bytes: 2000000 });
    const burst = await Promise.all(
      Array.from({ length: 70 }, (_, i) =>
        A.call('panel_bridge', {
          panel_path: 'math/rate.html',
          type: 'ready',
          payload: { i },
        }),
      ),
    );
    const limited = burst.filter((r) => r.body?.ok !== true && r.body?.error?.code === 'E_LIMIT').length;
    check('panel-bridge-rate-limited', limited > 0, `limited=${limited}/70`);

    // ---- C) SSE capture request carries no token/url; only header auth works ----
    sse = openSse(sidecar.port, sidecar.token, '/events');
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000, 'SSE hello');
    const capturePromise = A.ok('panel_capture', { panel_path: 'math/p.html', timeout_ms: 1500 });
    const capReq = await waitFor(
      () => sse.events.find((e) => e.type === 'panel.capture.request'),
      5000,
      'panel.capture.request',
    );
    await A.ok('panel_capture_reply', {
      request_id: capReq.request_id,
      ok: true,
      image_base64: TINY_PNG_B64,
      width: 1,
      height: 1,
      mode: 'rasterizer',
    });
    const capResult = await capturePromise;
    const capJson = JSON.stringify(capReq);
    check(
      'capture-request-no-token-or-url',
      capReq.mode === 'rasterizer' &&
        capReq.url === undefined &&
        !capJson.includes(sidecar.token) &&
        !capJson.includes('token=') &&
        capResult.mode === 'rasterizer' &&
        capResult.image === TINY_PNG_B64,
      `keys=${Object.keys(capReq).join(',')} mode=${capResult.mode}`,
    );

    const badCapturePromise = A.ok('panel_capture', { panel_path: 'math/p.html', timeout_ms: 1500 });
    const badReq = await waitFor(
      () => sse.events.find((e) => e.type === 'panel.capture.request' && e.request_id !== capReq.request_id),
      5000,
      'second panel.capture.request',
    );
    await A.ok('panel_capture_reply', {
      request_id: badReq.request_id,
      ok: true,
      image_base64: TINY_PNG_B64,
      width: 1,
      height: 1,
      mode: 'rasterizer',
      view: { x: 'bad', y: 0, scale: 1 },
      diagnostics: { element_count: -1, text_length: 0, non_background_ratio: 2 },
    });
    const badResult = await badCapturePromise;
    check(
      'capture-invalid-metadata-ignored',
      badResult.mode === 'rasterizer' &&
        badResult.image === TINY_PNG_B64 &&
        badResult.view === undefined &&
        badResult.diagnostics === undefined,
      `mode=${badResult.mode} view=${JSON.stringify(badResult.view)} diagnostics=${JSON.stringify(badResult.diagnostics)}`,
    );
  } finally {
    try {
      sse?.close();
    } catch {
      // ignore
    }
    await sidecar.stop();
  }

  // ---- D) POC routes gated in release mode ----
  const releaseAppdata = tempDir('sparkel-release-');
  const releaseSidecar = await startSidecar({ SPARKEL_APPDATA: releaseAppdata, SPARKEL_RELEASE: '1' });
  try {
    const base = `http://127.0.0.1:${releaseSidecar.port}`;
    const headers = { authorization: `Bearer ${releaseSidecar.token}`, 'content-type': 'application/json' };
    const pocRun = await fetch(`${base}/poc/run`, { method: 'POST', headers, body: '{"prompt":"hi"}' });
    const pocEvents = await fetch(`${base}/poc/events`, { headers });
    const health = await fetch(`${base}/health`, { headers });
    check(
      'poc-routes-disabled-in-release',
      pocRun.status === 404 && pocEvents.status === 404 && health.status === 200,
      `pocRun=${pocRun.status} pocEvents=${pocEvents.status} health=${health.status}`,
    );
  } finally {
    await releaseSidecar.stop();
  }

  const devSidecar = await startSidecar({ SPARKEL_APPDATA: tempDir('sparkel-dev-poc-') });
  try {
    const base = `http://127.0.0.1:${devSidecar.port}`;
    const headers = { authorization: `Bearer ${devSidecar.token}`, 'content-type': 'application/json' };
    const pocRun = await fetch(`${base}/poc/run`, { method: 'POST', headers, body: '{"prompt":""}' });
    const pocEventsController = new AbortController();
    const pocEvents = await fetch(`${base}/poc/events`, {
      headers: { authorization: `Bearer ${devSidecar.token}`, accept: 'text/event-stream' },
      signal: pocEventsController.signal,
    });
    pocEventsController.abort();
    check(
      'poc-routes-enabled-in-dev',
      pocRun.status === 400 &&
        pocEvents.status === 200 &&
        (pocEvents.headers.get('content-type') ?? '').includes('text/event-stream'),
      `pocRun=${pocRun.status} pocEvents=${pocEvents.status}`,
    );
  } finally {
    await devSidecar.stop();
  }
}

main()
  .catch((e) => {
    failures.push(`uncaught: ${e?.stack || e}`);
    console.error(e);
  })
  .finally(async () => {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (failures.length > 0) {
      console.error(`\n${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
      process.exit(1);
    }
    console.log('\nAll server hardening checks passed.');
    process.exit(0);
  });
