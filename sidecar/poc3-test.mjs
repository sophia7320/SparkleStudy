#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PANEL_CSP, buildPanelDocument } from './host/panel-template.mjs';
import { createWorkspaceTools } from './pi-adapter/tools.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const evidence = {};
const children = new Set();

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

async function waitFor(fn, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function startSidecar(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env: { ...process.env, POC_PROVIDER: 'mock', POC_MODEL: 'faux-1', ...env },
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
      reject(new Error(`sidecar start timeout; stderr=${err.slice(0, 500)}`));
    }, 12000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const portMatch = /PORT=(\d+)/.exec(out);
      const tokenMatch = /TOKEN=([0-9a-fA-F]+)/.exec(out);
      if (portMatch && tokenMatch && !settled) {
        settled = true;
        clearTimeout(timer);
        const port = Number(portMatch[1]);
        resolve({
          port,
          token: tokenMatch[1],
          child,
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
      if (process.env.POC3_DEBUG) process.stderr.write(chunk);
    });
    child.once('exit', (code) => {
      children.delete(child);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`sidecar exited early code=${code} stderr=${err.slice(0, 800)}`));
      }
    });
  });
}

function client(port, token) {
  const call = async (method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(params ?? {}),
    });
    return res.json();
  };
  const ok = async (method, params) => {
    const body = await call(method, params);
    if (!body || body.ok !== true) {
      throw new Error(`RPC ${method} failed: ${body?.error?.code ?? 'unknown'} ${body?.error?.message ?? ''}`);
    }
    return body.result;
  };
  const err = async (method, params) => {
    const body = await call(method, params);
    if (body && body.ok === true) return { code: 'E_NONE', message: 'unexpected success', data: body.result };
    return body?.error ?? { code: 'E_UNKNOWN', message: 'no error' };
  };
  return { call, ok, err };
}

function openSse(port, token, pathname = '/events', onEvent = null) {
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
              const ev = JSON.parse(line.slice(6));
              events.push(ev);
              if (onEvent) onEvent(ev);
            } catch {
              // ignore malformed SSE frames
            }
          }
        }
      }
    } catch {
      // aborted stream
    }
  })();
  return {
    events,
    done,
    close: () => controller.abort(),
  };
}

async function checkAuth(port, token) {
  const url = `http://127.0.0.1:${port}/health`;
  const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
  const [missing, bad, good] = await Promise.all([
    fetch(url),
    fetch(url, { headers: { authorization: `Bearer ${wrong}` } }),
    fetch(url, { headers: { authorization: `Bearer ${token}` } }),
  ]);
  return { missing: missing.status, wrong: bad.status, good: good.status };
}

function containsMetaCsp(html) {
  return html.includes(`<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">`);
}

function extractBridgeScript(html) {
  const start = html.indexOf('<script id="ss-bridge">');
  if (start < 0) return null;
  const bodyStart = start + '<script id="ss-bridge">'.length;
  const end = html.indexOf('</script>', bodyStart);
  return end < 0 ? null : html.slice(bodyStart, end);
}

const SAMPLE_PANEL = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>POC3 Board</title>
<style>
  body { margin: 0; padding: 16px; background: var(--ctp-base, #1e1e2e); color: var(--ctp-text, #cdd6f4); font-family: sans-serif; }
  #board { display: block; border: 1px solid #45475a; }
  .marker { font-weight: 700; }
</style>
</head>
<body data-panel="poc3">
<h1 class="marker">POC3 Board</h1>
<div id="dup">dup-token</div>
<div id="dup">dup-token</div>
<canvas id="board" width="320" height="160"></canvas>
<input id="note" value="初始文本">
<script>
(function () {
  var c = document.getElementById('board');
  var g = c.getContext('2d');
  g.fillStyle = '#1e1e2e';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#89b4fa';
  g.fillRect(24, 40, 120, 60);
  window.ss.onInit = function (payload) {
    window.ss.state({ count: 7, label: 'board', theme: payload.theme });
  };
  window.ss.onTheme = function (t) { window.ss.event('theme', { theme: t }); };
})();
</script>
</body>
</html>
`;

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-poc3-'));
  const appdata = path.join(rootDir, 'appdata');
  const workspace = path.join(rootDir, 'workspace');
  const sidecarEnv = {
    SPARKEL_APPDATA: appdata,
    POC_DATA_DIR: path.join(rootDir, 'poc1-data'),
  };
  let sidecarA = null;
  let sidecarB = null;
  let sseA = null;
  let sseFake = null;

  try {
    // ---- 1) workspace + panel list ----
    sidecarA = await startSidecar(sidecarEnv);
    const A = client(sidecarA.port, sidecarA.token);
    const authA = await checkAuth(sidecarA.port, sidecarA.token);
    check(
      'auth-token-required',
      authA.missing === 401 && authA.wrong === 401 && authA.good === 200,
      `noToken=${authA.missing} wrongToken=${authA.wrong} token=${authA.good}`,
    );
    await A.ok('workspace.use', { path: workspace });
    fs.mkdirSync(path.join(workspace, '.sparkel'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.sparkel', 'hidden.html'), '<!doctype html><html><body>hidden</body></html>');
    await A.ok('fs_write', { path: 'math/panel.html', content: SAMPLE_PANEL, mode: 'create' });
    fs.writeFileSync(path.join(workspace, 'math', 'notes.html'), '<!doctype html><html><body>notes</body></html>');
    fs.mkdirSync(path.join(workspace, 'math', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'math', 'sub', 'other.html'), '<!doctype html><html><body>other</body></html>');
    fs.writeFileSync(path.join(workspace, 'root.html'), '<!doctype html><html><body>root</body></html>');
    fs.writeFileSync(path.join(workspace, 'math', 'not-html.txt'), 'plain');

    const list = await A.ok('panel_list');
    const paths = list.panels.map((p) => p.path);
    check(
      'panel-list-html-excludes-sparkel',
      paths.includes('math/panel.html') &&
        paths.includes('math/notes.html') &&
        paths.includes('math/sub/other.html') &&
        paths.includes('root.html') &&
        !paths.some((p) => p.includes('.sparkel')) &&
        !paths.some((p) => p.endsWith('.txt')) &&
        paths.every((p) => !p.startsWith('/')) &&
        paths.join(',') === [...paths].sort().join(','),
      `paths=[${paths.join(', ')}]`,
    );
    const panelListEntry = list.panels.find((p) => p.path === 'math/panel.html');
    check(
      'panel-list-metadata',
      panelListEntry && panelListEntry.name === 'panel' && panelListEntry.version === 1 && panelListEntry.dirty === false,
      JSON.stringify(panelListEntry),
    );

    // path boundary / invalid panel checks
    const badSparkel = await A.err('panel_get', { panel_path: '.sparkel/hidden.html' });
    const badEscape = await A.err('panel_get', { panel_path: '../outside.html' });
    const badExt = await A.err('panel_get', { panel_path: 'math/not-html.txt' });
    const missing = await A.err('panel_get', { panel_path: 'math/missing.html' });
    check(
      'panel-path-validation',
      badSparkel.code === 'E_PATH_OUTSIDE' &&
        badEscape.code === 'E_PATH_OUTSIDE' &&
        badExt.code === 'E_INVALID_ARG' &&
        missing.code === 'E_NOT_FOUND',
      `sparkel=${badSparkel.code} escape=${badEscape.code} ext=${badExt.code} missing=${missing.code}`,
    );

    sseA = openSse(sidecarA.port, sidecarA.token);

    // ---- 2) panel_get / panel_edit draft ----
    const g0 = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    check(
      'panel-get-committed',
      typeof g0.draft_id === 'string' &&
        g0.draft_id.startsWith('draft_') &&
        g0.code === SAMPLE_PANEL &&
        g0.dirty === false &&
        g0.committed_version === 1,
      `draft=${g0.draft_id.slice(0, 12)} dirty=${g0.dirty} v=${g0.committed_version}`,
    );

    const diskBefore = fs.readFileSync(path.join(workspace, 'math', 'panel.html'), 'utf8');
    const e1 = await A.ok('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: '<h1 class="marker">POC3 Board</h1>', new: '<h1 class="marker">POC3 Board v2</h1>' }],
    });
    const draftAfterEdit = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    const draftEvent = await waitFor(() =>
      sseA.events.find((ev) => ev.type === 'panel.draft' && ev.panel_path === 'math/panel.html'),
    );
    check(
      'panel-edit-hot-reload-draft',
      e1.draft_id === g0.draft_id &&
        e1.dirty === true &&
        e1.bytes === Buffer.byteLength(draftAfterEdit.code) &&
        draftAfterEdit.dirty === true &&
        draftAfterEdit.code.includes('POC3 Board v2') &&
        draftAfterEdit.committed_version === 1 &&
        fs.readFileSync(path.join(workspace, 'math', 'panel.html'), 'utf8') === diskBefore &&
        draftEvent &&
        draftEvent.code.includes('POC3 Board v2') &&
        draftEvent.dirty === true,
      `bytes=${e1.bytes} draftChanged=${draftAfterEdit.code.includes('POC3 Board v2')} diskUntouched=${fs.readFileSync(path.join(workspace, 'math', 'panel.html'), 'utf8') === diskBefore} event=${Boolean(draftEvent)}`,
    );

    // conflict cases leave draft unchanged
    const conflictMissing = await A.err('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: 'DOES_NOT_EXIST_MARKER', new: 'x' }],
    });
    const conflictDuplicate = await A.err('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: 'dup-token', new: 'x' }],
    });
    const lines = draftAfterEdit.code.split('\n');
    const titleLineIdx = lines.findIndex((l) => l.includes('POC3 Board v2')) + 1;
    const conflictHash = await A.err('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ hashline: `${titleLineIdx}-00`, lines: ['<h1>x</h1>'] }],
    });
    const draftAfterConflicts = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    check(
      'panel-edit-conflicts',
      conflictMissing.code === 'E_CONFLICT' &&
        conflictMissing.data?.reason === 'not_found' &&
        conflictDuplicate.code === 'E_CONFLICT' &&
        conflictDuplicate.data?.reason === 'not_unique' &&
        conflictHash.code === 'E_CONFLICT' &&
        draftAfterConflicts.code === draftAfterEdit.code &&
        draftAfterConflicts.dirty === true,
      `missing=${conflictMissing.code}/${conflictMissing.data?.reason} dup=${conflictDuplicate.code}/${conflictDuplicate.data?.reason} hash=${conflictHash.code}`,
    );

    // hashline edit on a known line
    const noteLineIdx = draftAfterConflicts.code.split('\n').findIndex((l) => l.includes('id="note"')) + 1;
    const noteLineText = draftAfterConflicts.code.split('\n')[noteLineIdx - 1];
    const hash = sha256(noteLineText).slice(0, 2);
    const eHash = await A.ok('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ hashline: `${noteLineIdx}-${hash}`, lines: ['<input id="note" value="hashed-edit">'] }],
    });
    const afterHash = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    check(
      'panel-edit-hashline',
      eHash.dirty === true && afterHash.code.includes('value="hashed-edit"') && !afterHash.code.includes('value="初始文本"'),
      `line=${noteLineIdx}-${hash}`,
    );

    // ---- 3) reload discards draft ----
    const reloadMissingFlag = await A.err('panel_reload', { panel_path: 'math/panel.html' });
    const reload = await A.ok('panel_reload', { panel_path: 'math/panel.html', discard_draft: true });
    const afterReload = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    const reloadEvent = await waitFor(() =>
      sseA.events.find((ev) => ev.type === 'panel.reload' && ev.panel_path === 'math/panel.html'),
    );
    check(
      'panel-reload-discards-draft',
      reloadMissingFlag.code === 'E_INVALID_ARG' &&
        reload.committed_version === 1 &&
        reload.dirty === false &&
        reload.code === SAMPLE_PANEL &&
        afterReload.code === SAMPLE_PANEL &&
        afterReload.dirty === false &&
        afterReload.draft_id !== g0.draft_id &&
        Boolean(reloadEvent),
      `draftBefore=${g0.draft_id.slice(0, 12)} draftAfter=${afterReload.draft_id.slice(0, 12)} v=${reload.committed_version}`,
    );

    // ---- 4) save commits atomically, version+1, draft discarded ----
    const e2 = await A.ok('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: '<h1 class="marker">POC3 Board</h1>', new: '<h1 class="marker">POC3 Saved</h1>' }],
    });
    const save1 = await A.ok('panel_save', { panel_path: 'math/panel.html', writer: 'user' });
    const savedCode = fs.readFileSync(path.join(workspace, 'math', 'panel.html'), 'utf8');
    const afterSave = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    const savedEvent = await waitFor(() =>
      sseA.events.find((ev) => ev.type === 'panel.saved' && ev.panel_path === 'math/panel.html'),
    );
    check(
      'panel-save-version-and-content',
      save1.version === 2 &&
        typeof save1.updated_at === 'string' &&
        savedCode.includes('POC3 Saved') &&
        !savedCode.includes('hashed-edit') &&
        afterSave.code === savedCode &&
        afterSave.dirty === false &&
        afterSave.committed_version === 2 &&
        afterSave.draft_id !== e2.draft_id &&
        savedEvent?.version === 2 &&
        !fs.existsSync(path.join(workspace, 'math', 'panel.html.tmp')),
      `version=${save1.version} updated_at=${save1.updated_at} draftRotated=${afterSave.draft_id !== e2.draft_id}`,
    );

    // save again after new edit -> version 3
    const e3 = await A.ok('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: 'POC3 Saved', new: 'POC3 Saved Twice' }],
    });
    const save2 = await A.ok('panel_save', { panel_path: 'math/panel.html' });
    const afterSave2 = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    check(
      'panel-save-version-increments',
      save2.version === 3 && afterSave2.committed_version === 3 && afterSave2.dirty === false && e3.dirty === true,
      `v=${save2.version}`,
    );

    // ---- 5) draft survives run.ended, but sidecar exit drops it ----
    const eLife = await A.ok('panel_edit', {
      panel_path: 'math/panel.html',
      edits: [{ old: 'POC3 Saved Twice', new: 'POC3 Unsaved Draft' }],
    });
    const lifeDraft = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    const pocEvents = openSse(sidecarA.port, sidecarA.token, '/poc/events');
    await fetch(`http://127.0.0.1:${sidecarA.port}/poc/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sidecarA.token}` },
      body: JSON.stringify({ prompt: 'POC3 lifecycle: run mock agent' }),
    });
    const runEnded = await waitFor(() => pocEvents.events.find((ev) => ev.type === 'run.ended'), 15000);
    const afterRun = await A.ok('panel_get', { panel_path: 'math/panel.html' });
    pocEvents.close();
    check(
      'draft-retained-after-run-ended',
      Boolean(runEnded) &&
        afterRun.draft_id === lifeDraft.draft_id &&
        afterRun.dirty === true &&
        afterRun.code.includes('POC3 Unsaved Draft') &&
        afterRun.committed_version === 3,
      `runEnded=${runEnded?.status ?? 'none'} dirty=${afterRun.dirty} draftSame=${afterRun.draft_id === lifeDraft.draft_id}`,
    );

    sseA.close();
    await sidecarA.stop();
    sidecarA = null;

    sidecarB = await startSidecar(sidecarEnv);
    const B = client(sidecarB.port, sidecarB.token);
    const afterRestart = await B.ok('panel_get', { panel_path: 'math/panel.html' });
    const restartDisk = fs.readFileSync(path.join(workspace, 'math', 'panel.html'), 'utf8');
    check(
      'draft-dropped-on-sidecar-exit',
      afterRestart.code === restartDisk &&
        afterRestart.code.includes('POC3 Saved Twice') &&
        !afterRestart.code.includes('POC3 Unsaved Draft') &&
        afterRestart.dirty === false &&
        afterRestart.committed_version === 3 &&
        afterRestart.draft_id !== lifeDraft.draft_id,
      `v=${afterRestart.committed_version} dirty=${afterRestart.dirty}`,
    );

    // ---- 6) panel template / CSP / render ----
    const render = await B.ok('panel_render', { panel_path: 'math/panel.html' });
    const bridgeScript = extractBridgeScript(render.srcdoc);
    let bridgeParses = false;
    try {
      new Function(bridgeScript);
      bridgeParses = Boolean(bridgeScript);
    } catch {
      bridgeParses = false;
    }
    const renderHasMeta = containsMetaCsp(render.srcdoc);
    const renderClean = !render.srcdoc.includes('__BOOT__') && !render.srcdoc.includes('__THEMES__');
    const latteRender = await B.ok('panel_theme', { theme: 'latte' });
    const renderLatte = await B.ok('panel_render', { panel_path: 'math/panel.html' });
    await B.ok('panel_theme', { theme: 'mocha' });
    const customDoc = buildPanelDocument({ code: '<div>fragment-only</div>', panelId: 'p', theme: 'mocha', captureMode: 'hidden' });
    const customScript = extractBridgeScript(customDoc);
    let customParses = false;
    try {
      new Function(customScript);
      customParses = Boolean(customScript);
    } catch {
      customParses = false;
    }
    check(
      'panel-render-csp-template',
      render.csp === PANEL_CSP &&
        renderHasMeta &&
        render.srcdoc.includes('id="ss-theme"') &&
        render.srcdoc.includes('--ctp-base:#1e1e2e') &&
        render.srcdoc.includes('--ctp-base:#eff1f5') &&
        render.srcdoc.includes("type === 'capture'") &&
        render.srcdoc.includes('rasterize') &&
        render.srcdoc.includes('captureMode') &&
        render.srcdoc.includes('id="sparkel-viewport"') &&
        render.srcdoc.includes('id="sparkel-world"') &&
        render.srcdoc.includes('window.sparkel') &&
        render.srcdoc.includes('canvas:') &&
        render.srcdoc.includes('centerOn') &&
        bridgeParses &&
        renderClean &&
        render.srcdoc.includes('POC3 Saved Twice') &&
        latteRender.theme === 'latte' &&
        renderLatte.srcdoc.includes('"theme":"latte"') &&
        containsMetaCsp(customDoc) &&
        customParses &&
        customDoc.includes('<body><div id="sparkel-viewport"') &&
        customDoc.includes('<div id="sparkel-world"') &&
        customDoc.includes('<div>fragment-only</div></div></div></body></html>') &&
        customDoc.includes('"captureMode":"hidden"'),
      `cspExact=${renderHasMeta} bridgeParses=${bridgeParses} latte=${renderLatte.srcdoc.includes('"theme":"latte"')} fragment=${customDoc.includes('fragment-only')}`,
    );

    // ---- 7) bridge messages -> recorded in .sparkel/events.jsonl ----
    const bridgeReady = await B.ok('panel_bridge', {
      panel_path: 'math/panel.html',
      type: 'ready',
      payload: {},
    });
    const bridgeState = await B.ok('panel_bridge', {
      panel_path: 'math/panel.html',
      type: 'state',
      payload: { state: { count: 7, label: 'board', items: [1, 2, 3] } },
    });
    const bridgeEvent = await B.ok('panel_bridge', {
      panel_path: 'math/panel.html',
      type: 'event',
      payload: { kind: 'increment', data: { by: 1 } },
    });
    const bridgeBadType = await B.err('panel_bridge', {
      panel_path: 'math/panel.html',
      type: 'proxy.fetch',
      payload: {},
    });
    const bridgeBadEvent = await B.err('panel_bridge', {
      panel_path: 'math/panel.html',
      type: 'event',
      payload: { data: {} },
    });
    const bridgeLog = await B.ok('panel_events');
    const eventLogPath = path.join(workspace, 'math', '.sparkel', 'events.jsonl');
    const logLines = fs.existsSync(eventLogPath)
      ? fs.readFileSync(eventLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const stateRec = logLines.find((l) => l.kind === 'panel.state');
    const eventRec = logLines.find((l) => l.kind === 'panel.event');
    check(
      'panel-bridge-recorded',
      bridgeReady.recorded === true &&
        bridgeState.event_id?.startsWith('evt_') &&
        bridgeEvent.type === 'event' &&
        bridgeBadType.code === 'E_INVALID_ARG' &&
        bridgeBadEvent.code === 'E_INVALID_ARG' &&
        bridgeLog.events.some((e) => e.type === 'state' && e.payload?.state?.count === 7) &&
        bridgeLog.events.some((e) => e.type === 'event' && e.payload?.kind === 'increment') &&
        stateRec?.subject === 'math' &&
        stateRec?.actor === 'user' &&
        stateRec?.source === 'panel' &&
        stateRec?.payload?.panel_path === 'math/panel.html' &&
        eventRec?.payload?.payload?.kind === 'increment',
      `logLines=${logLines.length} kinds=[${logLines.map((l) => l.kind).join(',')}]`,
    );

    // ---- 8) capture fallbacks / orchestration ----
    // 8a) no client -> state JSON + image_unavailable (state from bridge)
    const noClient = await B.ok('panel_capture', { panel_path: 'math/panel.html', timeout_ms: 60 });
    check(
      'prepare-capture-state-fallback',
      noClient.image_unavailable === true &&
        noClient.mode === 'state' &&
        noClient.state?.count === 7 &&
        noClient.state?.label === 'board' &&
        String(noClient.reason).includes('no_client') &&
        !noClient.image,
      `mode=${noClient.mode} reason=${noClient.reason}`,
    );

    // 8b) simulated hidden transport client: first too_large at 1280 -> retry 960 -> success
    const fakeSeen = [];
    const fakeReplies = [];
    let hiddenCaptureUrlBody = '';
    let hiddenCaptureUrlMeta = '';
    const tiny = Buffer.from(TINY_PNG_B64, 'base64');
    const oversize = 'A'.repeat(2 * 1024 * 1024 + 128);
    sseFake = openSse(sidecarB.port, sidecarB.token, '/events', (ev) => {
      if (ev.type !== 'panel.capture.request') return;
      fakeSeen.push({ mode: ev.mode, width: ev.width, height: ev.height, panel_path: ev.panel_path, url: ev.url });
      void (async () => {
        if (ev.mode === 'hidden') {
          const page = await fetch(ev.url);
          hiddenCaptureUrlMeta = page.headers.get('content-type') ?? '';
          hiddenCaptureUrlBody = await page.text();
          if (ev.width === 1280) {
            fakeReplies.push({ request_id: ev.request_id, ok: true, image_base64: oversize, width: 1280, height: 800 });
          } else {
            fakeReplies.push({
              request_id: ev.request_id,
              ok: true,
              image_base64: TINY_PNG_B64,
              width: tiny.readUInt32BE(16),
              height: tiny.readUInt32BE(20),
              mode: 'hidden',
            });
          }
        } else {
          fakeReplies.push({ request_id: ev.request_id, ok: false, error: 'unexpected_rasterizer' });
        }
        await B.ok('panel_capture_reply', fakeReplies.at(-1));
      })();
    });
    await waitFor(() => sseFake.events.some((e) => e.type === 'hello'));
    await sleep(30);
    const hiddenRes = await B.ok('panel_capture', { panel_path: 'math/panel.html', timeout_ms: 800 });
    check(
      'capture-hidden-orchestration-and-limit',
      hiddenRes.mode === 'hidden' &&
        hiddenRes.image === TINY_PNG_B64 &&
        hiddenRes.width === 1 &&
        hiddenRes.height === 1 &&
        hiddenRes.attempts?.some((a) => a.mode === 'hidden' && a.width === 1280 && a.error === 'too_large') &&
        fakeSeen.filter((s) => s.mode === 'hidden').map((s) => s.width).join(',') === '1280,960' &&
        hiddenCaptureUrlMeta.startsWith('text/html') &&
        containsMetaCsp(hiddenCaptureUrlBody) &&
        hiddenCaptureUrlBody.includes('"captureMode":"hidden"') &&
        hiddenCaptureUrlBody.includes('POC3 Saved Twice') &&
        hiddenRes.base64_bytes === TINY_PNG_B64.length,
      `seen=${fakeSeen.map((s) => `${s.mode}@${s.width ?? '-'}`).join(',')} attempts=${JSON.stringify(hiddenRes.attempts)} htmlMeta=${hiddenCaptureUrlMeta}`,
    );
    sseFake.close();
    sseFake = null;
    await sleep(50);

    // 8c) hidden fails -> rasterizer succeeds
    const rasterSeen = [];
    sseFake = openSse(sidecarB.port, sidecarB.token, '/events', (ev) => {
      if (ev.type !== 'panel.capture.request') return;
      rasterSeen.push({ mode: ev.mode, width: ev.width });
      void B.ok('panel_capture_reply', {
        request_id: ev.request_id,
        ok: ev.mode === 'rasterizer',
        ...(ev.mode === 'rasterizer'
          ? { image_base64: TINY_PNG_B64, width: 1, height: 1, mode: 'rasterizer' }
          : { error: 'simulated_hidden_failure' }),
      });
    });
    await waitFor(() => sseFake.events.some((e) => e.type === 'hello'));
    await sleep(30);
    const rasterRes = await B.ok('panel_capture', { panel_path: 'math/panel.html', timeout_ms: 800 });
    check(
      'capture-hidden-fails-rasterizer-fallback',
      rasterRes.mode === 'rasterizer' &&
        rasterRes.image === TINY_PNG_B64 &&
        rasterSeen.map((s) => s.mode).join(',') === 'hidden,rasterizer' &&
        rasterRes.attempts?.some((a) => a.mode === 'hidden' && a.error === 'simulated_hidden_failure'),
      `seen=${rasterSeen.map((s) => s.mode).join(',')} mode=${rasterRes.mode}`,
    );
    sseFake.close();
    sseFake = null;
    await sleep(50);

    // 8d) both transports fail -> state fallback with image_unavailable
    sseFake = openSse(sidecarB.port, sidecarB.token, '/events', (ev) => {
      if (ev.type !== 'panel.capture.request') return;
      void B.ok('panel_capture_reply', { request_id: ev.request_id, ok: false, error: `fail_${ev.mode}` });
    });
    await waitFor(() => sseFake.events.some((e) => e.type === 'hello'));
    await sleep(30);
    const stateRes = await B.ok('panel_capture', { panel_path: 'math/panel.html', timeout_ms: 800 });
    check(
      'capture-fallback-state-json',
      stateRes.image_unavailable === true &&
        stateRes.mode === 'state' &&
        stateRes.state?.count === 7 &&
        stateRes.attempts?.length === 2 &&
        stateRes.attempts.some((a) => a.mode === 'hidden' && a.error === 'fail_hidden') &&
        stateRes.attempts.some((a) => a.mode === 'rasterizer' && a.error === 'fail_rasterizer') &&
        !stateRes.image,
      `reason=${stateRes.reason}`,
    );
    sseFake.close();
    sseFake = null;
    await sleep(50);

    // 8e) hidden timeout respects timeout_ms and falls back without fabricating image
    sseFake = openSse(sidecarB.port, sidecarB.token, '/events', (ev) => {
      if (ev.type === 'panel.capture.request') {
        // intentionally never reply
      }
    });
    await waitFor(() => sseFake.events.some((e) => e.type === 'hello'));
    await sleep(30);
    const t0 = Date.now();
    const timeoutRes = await B.ok('panel_capture', { panel_path: 'math/panel.html', timeout_ms: 150 });
    const elapsed = Date.now() - t0;
    check(
      'capture-timeout-fallback',
      timeoutRes.image_unavailable === true &&
        timeoutRes.attempts?.some((a) => a.mode === 'hidden' && a.error === 'timeout') &&
        elapsed < 1200 &&
        elapsed >= 100,
      `elapsed=${elapsed}ms attempts=${JSON.stringify(timeoutRes.attempts)}`,
    );
    sseFake.close();
    sseFake = null;

    // ---- 9) pi tool image content block ----
    const inProcHost = await (async () => {
      const mod = await import('./host/index.mjs');
      const h = new mod.Host({ configDir: appdata });
      await h.init();
      return h;
    })();
    try {
      inProcHost.panels.onEvent = (ev) => {
        if (ev.type !== 'panel.capture.request') return;
        setTimeout(() => {
          inProcHost.panelCaptureReply({
            request_id: ev.request_id,
            ok: ev.mode === 'rasterizer',
            ...(ev.mode === 'rasterizer'
              ? { image_base64: TINY_PNG_B64, width: 1, height: 1, mode: 'rasterizer' }
              : { error: 'hidden_unavailable_in_node' }),
          });
        }, 0);
      };
      inProcHost.panels.clientCount = () => 1;
      const tools = createWorkspaceTools(inProcHost);
      const captureTool = tools.find((t) => t.name === 'panel_capture');
      const toolResult = await captureTool.execute({ panel_path: 'math/panel.html', reason: 'poc3-test' }, {});
      const textBlock = toolResult.output.find((b) => b.type === 'text');
      const imageBlock = toolResult.output.find((b) => b.type === 'image');
      const meta = JSON.parse(textBlock.text);
      check(
        'pi-tool-image-content-block',
        toolResult.isError !== true &&
          toolResult.output.length === 2 &&
          meta.ok === true &&
          meta.mode === 'rasterizer' &&
          meta.width === 1 &&
          meta.height === 1 &&
          imageBlock?.type === 'image' &&
          imageBlock?.mimeType === 'image/png' &&
          imageBlock?.data === TINY_PNG_B64 &&
          !JSON.stringify(toolResult.details).includes(TINY_PNG_B64),
        `blocks=[${toolResult.output.map((b) => b.type).join(',')}] mime=${imageBlock?.mimeType} detailsHasData=${JSON.stringify(toolResult.details).includes(TINY_PNG_B64)}`,
      );

      // state fallback via tool when no clients
      inProcHost.panels.clientCount = () => 0;
      const fallbackTool = await captureTool.execute({ panel_path: 'math/panel.html' }, {});
      const fbMeta = JSON.parse(fallbackTool.output[0].text);
      check(
        'pi-tool-fallback-text-only',
        fallbackTool.output.length === 1 &&
          fallbackTool.output[0].type === 'text' &&
          fbMeta.image_unavailable === true &&
          fbMeta.mode === 'state',
        `blocks=${fallbackTool.output.length} meta=${JSON.stringify({ image_unavailable: fbMeta.image_unavailable, mode: fbMeta.mode })}`,
      );

      // tool panel_edit/panel_get/panel_save/panel_reload names present
      const names = tools.map((t) => t.name);
      const required = ['panel_get', 'panel_edit', 'panel_save', 'panel_reload', 'panel_capture'];
      check(
        'pi-tools-panel-registered',
        required.every((name) => names.includes(name)),
        `panelTools=[${names.filter((n) => n.startsWith('panel_')).join(',')}]`,
      );
    } finally {
      inProcHost.shutdown();
    }

    evidence.root = rootDir;
    evidence.list = paths;
    evidence.draft = { first: g0.draft_id, afterReload: afterReload.draft_id, afterSave: afterSave.draft_id };
    evidence.save = { v2: save1.version, v3: save2.version };
    evidence.bridgeLogKinds = logLines.map((l) => l.kind);
    evidence.capture = {
      noClientReason: noClient.reason,
      hiddenWidths: fakeSeen.filter((s) => s.mode === 'hidden').map((s) => s.width),
      hiddenHtmlCsp: containsMetaCsp(hiddenCaptureUrlBody),
      rasterizerSeen: rasterSeen.map((s) => s.mode),
      stateFallbackReason: stateRes.reason,
      timeoutAttempts: timeoutRes.attempts,
      timeoutElapsedMs: elapsed,
    };
    evidence.csp = PANEL_CSP;
    await sidecarB.stop();
    sidecarB = null;
  } finally {
    try {
      sseA?.close();
      sseFake?.close();
    } catch {
      // ignore
    }
    for (const child of [...children]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (process.env.POC3_KEEP === '1') console.log(`INFO kept POC-3 temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }

  evidence.pass = failures.length === 0;
  if (failures.length > 0) evidence.failures = failures;
  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  console.log(JSON.stringify(evidence, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
