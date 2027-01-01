#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(projectRoot, 'dist');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
const failures = [];
const children = new Set();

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

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(40);
  }
}

function startSidecar(env) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    for (const key of STRIP_KEYS) delete cleanEnv[key];
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env: { ...cleanEnv, ...GIT_OFF, ...env },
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
      if (process.env.RUNTIME_CHAT_E2E_DEBUG) process.stderr.write(chunk);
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

function rpcClient(port, token) {
  const ok = async (method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(params ?? {}),
    });
    const body = await res.json();
    if (!body || body.ok !== true) {
      throw new Error(`RPC ${method} failed: ${body?.error?.code ?? 'unknown'} ${body?.error?.message ?? ''}`);
    }
    return body.result;
  };
  return { ok };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const abs = path.join(distDir, rel);
    if (!abs.startsWith(distDir + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(abs, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(abs)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

class CdpPage {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP error: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(
        `page eval error: ${res.exceptionDetails.text ?? ''} ${res.exceptionDetails.exception?.description ?? ''} :: ${expression.slice(0, 160)}`,
      );
    }
    return res.result?.value;
  }

  async waitFor(expression, label = expression, timeoutMs = 10000) {
    return waitFor(
      async () => {
        try {
          return await this.eval(expression);
        } catch {
          return false;
        }
      },
      timeoutMs,
      label,
    );
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
  }
}

async function launchChrome(profileDir) {
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-translate',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--window-size=1440,1000',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  children.add(child);
  let err = '';
  child.stderr.on('data', (chunk) => {
    err += chunk;
  });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const portText = await waitFor(
    () => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8') : ''),
    12000,
    'Chrome DevToolsActivePort',
  );
  const debugPort = Number(portText.split('\n')[0]);
  if (!debugPort) throw new Error(`Chrome did not expose a debugging port: ${err.slice(0, 400)}`);
  const targets = await waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const list = await res.json();
        const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        return pages.length > 0 ? pages : null;
      } catch {
        return null;
      }
    },
    8000,
    'Chrome page target',
  );
  const page = new CdpPage(targets[0].webSocketDebuggerUrl);
  await page.connect();
  return {
    page,
    async stop() {
      await page.close();
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      await sleep(150);
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // already exited
      }
      children.delete(child);
    },
  };
}

async function clickSelector(page, selectorExpr) {
  const ok = await page.eval(
    `(() => { const el = ${selectorExpr}; if (!el) return false; el.click(); return true; })()`,
  );
  if (!ok) throw new Error(`click target not found: ${selectorExpr}`);
}

async function setField(page, selectorExpr, value) {
  const ok = await page.eval(`(() => {
    const el = ${selectorExpr};
    if (!el) return false;
    const proto = el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`field not found: ${selectorExpr}`);
}

async function clickTab(page, tabId) {
  await clickSelector(page, `document.getElementById(${JSON.stringify(tabId)})`);
  await page.waitFor(
    `document.getElementById(${JSON.stringify(tabId)})?.getAttribute('aria-selected') === 'true'`,
    `${tabId} active`,
  );
}

async function clickButtonByText(page, selector, text) {
  const ok = await page.eval(`(() => {
    const btn = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .find((el) => (el.textContent ?? '').trim().includes(${JSON.stringify(text)}));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!ok) throw new Error(`button not found: ${selector} contains ${text}`);
}

const waitIdle = (page) =>
  page.waitFor(`document.querySelector('.shell-run-label')?.textContent === '空闲'`, 'chat idle', 12000);
const waitRunning = (page) =>
  page.waitFor(`document.querySelector('.shell-run-label')?.textContent === '运行中'`, 'chat running', 12000);

async function sendChat(page, text) {
  await waitIdle(page);
  await setField(page, `document.querySelector('.chat-input')`, text);
  await page.waitFor(
    `Boolean(document.querySelector('.chat-composer-actions button[type="submit"]')) && !document.querySelector('.chat-composer-actions button[type="submit"]').disabled`,
    'send enabled',
  );
  await clickSelector(page, `document.querySelector('.chat-composer-actions button[type="submit"]')`);
}

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-runtime-chat-e2e-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'alpha.md'), 'ALPHA_CONTENT\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'beta.md'), 'BETA_CONTENT\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'md-tool.md'),
    `**TOOL_BOLD** and \`TOOL_CODE\`\n${'x'.repeat(400)}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(ws, 'json-tool.md'), '**JSON_BOLD** and `JSON_CODE`\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'KNOWLEDGE.jsonl'),
    `${JSON.stringify({ id: 'k1', statement: '导数定义' })}\n${JSON.stringify({ id: 'k2', statement: '积分定义' })}\n`,
    'utf8',
  );

  let sidecar = null;
  let staticServer = null;
  let chrome = null;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
    const rpc = rpcClient(sidecar.port, sidecar.token);
    await rpc.ok('workspace.use', { path: ws, confirm: true });
    await rpc.ok('config.update', { provider: 'faux', model: 'faux-1' });

    const staticInfo = await startStaticServer();
    staticServer = staticInfo.server;
    chrome = await launchChrome(path.join(rootDir, 'chrome-profile'));
    const page = chrome.page;
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    const fakeTauri = `window.__TAURI_INTERNALS__ = {
      invoke: async (cmd) => {
        if (cmd === 'sidecar_info') return { port: ${sidecar.port}, token: ${JSON.stringify(sidecar.token)}, pid: 0 };
        throw new Error('unsupported invoke: ' + cmd);
      },
      transformCallback: (cb) => cb,
      convertFileSrc: (p) => p,
    };`;
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: fakeTauri });
    await page.send('Page.navigate', { url: `http://127.0.0.1:${staticInfo.port}/` });

    await page.waitFor(`document.querySelectorAll('.shell-page-tab').length === 3`, 'shell tabs');
    await page.waitFor(
      `Array.from(document.querySelectorAll('.sidebar-file')).some((b) => b.getAttribute('title') === 'beta.md')`,
      'sidebar files',
    );

    // ---------- F-F3: late read response for old path must not overwrite new path ----------
    await page.eval(`(() => {
      window.__baseFetch = window.fetch;
      const baseFetch = window.__baseFetch;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        const body = String(args[1]?.body ?? '');
        if (url.includes('/rpc/user_read') && body.includes('"path":"alpha.md"')) {
          await new Promise((resolve) => setTimeout(resolve, 700));
        }
        return baseFetch(...args);
      };
      return true;
    })()`);
    await clickSelector(
      page,
      `Array.from(document.querySelectorAll('.sidebar-file')).find((b) => b.getAttribute('title') === 'alpha.md')`,
    );
    await sleep(60);
    await clickSelector(
      page,
      `Array.from(document.querySelectorAll('.sidebar-file')).find((b) => b.getAttribute('title') === 'beta.md')`,
    );
    await page.waitFor(
      `document.querySelector('.file-path')?.textContent === 'beta.md' && document.querySelector('.file-md .chat-md')?.textContent.trim() === 'BETA_CONTENT'`,
      'beta file loaded',
    );
    await sleep(900);
    const fileRaceState = await page.eval(`({
      path: document.querySelector('.file-path')?.textContent,
      value: document.querySelector('.file-md .chat-md')?.textContent,
    })`);
    check(
      'ff3-fileview-stale-read-ignored',
      fileRaceState.path === 'beta.md' && fileRaceState.value?.trim() === 'BETA_CONTENT',
      JSON.stringify(fileRaceState),
    );
    await page.eval(`window.fetch = window.__baseFetch; true`);

    // F-F8: wheel over KnowledgeGraph is non-passive and prevents page scroll
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`Boolean(document.querySelector('.knowledge-view-switch'))`, 'knowledge page');
    await clickButtonByText(page, '.knowledge-view-switch button', '图');
    await page.waitFor(`Boolean(document.querySelector('.kg-svg'))`, 'knowledge graph');
    const wheelState = await page.eval(`(async () => {
      const svg = document.querySelector('.kg-svg');
      const before = svg.querySelector('g')?.getAttribute('transform') ?? '';
      const ev = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
      const dispatched = svg.dispatchEvent(ev);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const after = svg.querySelector('g')?.getAttribute('transform') ?? '';
      return { dispatched, prevented: ev.defaultPrevented, before, after };
    })()`);
    check(
      'ff8-knowledge-graph-wheel-non-passive',
      wheelState.prevented === true &&
        wheelState.dispatched === false &&
        wheelState.after.includes('scale(1.1)') &&
        wheelState.after !== wheelState.before,
      JSON.stringify(wheelState),
    );

    // ---------- chat page ----------
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(`Boolean(document.querySelector('.chat-input'))`, 'chat page ready');
    await waitIdle(page);

    // F-F12: cancelling before first output must not mark the previous assistant message
    await sendChat(page, 'first question');
    await page.waitFor(`document.querySelectorAll('.chat-assistant').length >= 1`, 'first assistant');
    await waitIdle(page);
    const firstCount = await page.eval(`document.querySelectorAll('.chat-assistant').length`);
    await sendChat(page, 'MVP1_HOLD:6000');
    await page.waitFor(`Boolean(document.querySelector('.chat-stop'))`, 'hold running');
    await clickSelector(page, `document.querySelector('.chat-stop')`);
    await waitIdle(page);
    const cancelState = await page.eval(`({
      assistants: document.querySelectorAll('.chat-assistant').length,
      cancelled: document.querySelectorAll('.chat-cancelled').length,
      lastText: Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).pop()?.textContent ?? '',
    })`);
    check(
      'ff12-cancel-before-output-keeps-previous-assistant',
      cancelState.assistants === firstCount &&
        cancelState.cancelled === 0 &&
        cancelState.lastText.includes('MVP1 faux reply: first question'),
      JSON.stringify(cancelState),
    );

    // F-F2: reload while a run is active -> attach running state, stop works, next send works
    await sendChat(page, 'MVP1_HOLD:6000');
    await waitRunning(page);
    await page.send('Page.reload');
    await page.waitFor(`document.querySelectorAll('.shell-page-tab').length === 3`, 'shell after reload');
    await clickTab(page, 'page-tab-chat');
    await waitRunning(page);
    const stopEnabled = await page.eval(`!document.querySelector('.shell-stop-btn')?.disabled`);
    const beforeReloadStop = await page.eval(`document.querySelectorAll('.chat-assistant').length`);
    await clickSelector(page, `document.querySelector('.shell-stop-btn')`);
    await waitIdle(page);
    const afterStop = await page.eval(`({
      assistants: document.querySelectorAll('.chat-assistant').length,
      cancelled: document.querySelectorAll('.chat-cancelled').length,
      error: document.querySelector('.chat-error')?.textContent ?? '',
    })`);
    await sendChat(page, 'after reload works');
    await page.waitFor(`document.querySelectorAll('.chat-assistant').length > ${beforeReloadStop}`, 'post reload reply');
    await waitIdle(page);
    const postReload = await page.eval(`({
      last: Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).pop()?.textContent ?? '',
      errors: document.querySelectorAll('.chat-error').length,
    })`);
    check(
      'ff2-reload-attaches-active-run-and-stop',
      stopEnabled === true &&
        afterStop.assistants === beforeReloadStop &&
        afterStop.cancelled === 0 &&
        afterStop.error === '' &&
        postReload.last.includes('after reload works') &&
        postReload.errors === 0,
      `stopEnabled=${stopEnabled} afterStop=${JSON.stringify(afterStop)} post=${JSON.stringify(postReload)}`,
    );

    // F-F5: approval.respond failure keeps dialog + error; retry succeeds
    await rpc.ok('fs_write', { path: 'approval-retry.md', content: 'delete me\n' });
    await page.eval(`(() => {
      window.__baseFetch = window.fetch;
      const baseFetch = window.__baseFetch;
      window.__failApproval = false;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (window.__failApproval && url.includes('/rpc/approval.respond')) {
          window.__failApproval = false;
          throw new TypeError('simulated network down');
        }
        return baseFetch(...args);
      };
      window.__failApproval = true;
      return true;
    })()`);
    await sendChat(page, 'RISK_DELETE:approval-retry.md');
    await page.waitFor(`Boolean(document.querySelector('.approval-card'))`, 'approval dialog');
    const pendingExists = fs.existsSync(path.join(ws, 'approval-retry.md'));
    await clickSelector(page, `document.querySelector('.approval-approve')`);
    await page.waitFor(`Boolean(document.querySelector('.approval-error'))`, 'approval error visible');
    const failState = await page.eval(`({
      card: Boolean(document.querySelector('.approval-card')),
      error: document.querySelector('.approval-error')?.textContent ?? '',
      approveDisabled: document.querySelector('.approval-approve')?.disabled ?? null,
    })`);
    await page.waitFor(`!document.querySelector('.approval-approve')?.disabled`, 'approval retry enabled');
    await clickSelector(page, `document.querySelector('.approval-approve')`);
    await page.waitFor(`!document.querySelector('.approval-card')`, 'approval dialog closed');
    await waitIdle(page);
    check(
      'ff5-approval-failure-keeps-dialog-and-retries',
      pendingExists &&
        failState.card === true &&
        failState.error.includes('回应失败') &&
        failState.approveDisabled === false &&
        !fs.existsSync(path.join(ws, 'approval-retry.md')),
      `fail=${JSON.stringify(failState)} deleted=${!fs.existsSync(path.join(ws, 'approval-retry.md'))}`,
    );
    await page.eval(`window.fetch = window.__baseFetch; true`);

    // F-F7: malformed percent-encoding in an in-page anchor does not throw
    await sendChat(page, '[bad](#a%ZZb)');
    await page.waitFor(`document.querySelectorAll('.chat-assistant').length >= 1 && Boolean(document.querySelector('.chat-md a[href="#a%ZZb"]'))`, 'malformed anchor link');
    const clickError = await page.eval(`(async () => {
      window.__anchorErrors = [];
      const onError = (e) => window.__anchorErrors.push(String(e.message ?? e));
      window.addEventListener('error', onError);
      document.querySelector('.chat-md a[href="#a%ZZb"]').click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      window.removeEventListener('error', onError);
      return window.__anchorErrors;
    })()`);
    check('ff7-malformed-anchor-decode-fallback', Array.isArray(clickError) && clickError.length === 0, JSON.stringify(clickError));
    await waitIdle(page);

    // F-F13: pending assets are cleared when switching sessions
    const prevSession = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    await clickButtonByText(page, '.chat-head button', '新建会话');
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value && document.querySelector('.chat-session-select').value !== ${JSON.stringify(prevSession)}`,
      'new session selected',
    );
    const uploadOk = await page.eval(`(() => {
      const input = document.getElementById('chat-file-input');
      if (!input) return false;
      const dt = new DataTransfer();
      dt.items.add(new File(['pending asset'], 'pending.txt', { type: 'text/plain' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await page.waitFor(`Boolean(document.querySelector('.chat-pending-count'))`, 'pending asset chip');
    await setField(page, `document.querySelector('.chat-session-select')`, prevSession);
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value === ${JSON.stringify(prevSession)} && !document.querySelector('.chat-pending-count')`,
      'pending assets cleared on session switch',
    );
    const pendingAfterSwitch = await page.eval(`Boolean(document.querySelector('.chat-pending-count'))`);
    check(
      'ff13-select-session-clears-pending-assets',
      uploadOk && pendingAfterSwitch === false,
      `upload=${uploadOk} pending=${pendingAfterSwitch}`,
    );

    // F-F4: double-click create session issues one request while creating
    await page.eval(`(() => {
      window.__baseFetch = window.fetch;
      const baseFetch = window.__baseFetch;
      window.__createCalls = 0;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/chat.sessions.create')) {
          window.__createCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        return baseFetch(...args);
      };
      return true;
    })()`);
    const beforeCreate = await page.eval(`({
      value: document.querySelector('.chat-session-select')?.value,
      count: document.querySelectorAll('.chat-session-select option').length,
    })`);
    await page.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('.chat-head button')).find((b) => (b.textContent ?? '').includes('新建会话'));
      if (!btn) return false;
      btn.click();
      btn.click();
      return true;
    })()`);
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value !== ${JSON.stringify(beforeCreate.value)} && document.querySelectorAll('.chat-session-select option').length > ${beforeCreate.count}`,
      'new session after double click',
      8000,
    );
    await sleep(100);
    const createCalls = await page.eval(`window.__createCalls`);
    check('ff4-create-session-busy-lock-single-request', createCalls === 1, `calls=${createCalls}`);
    await page.eval(`window.fetch = window.__baseFetch; true`);

    // R7: clearing workspace image cache refreshes mounted MarkdownImage
    const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    fs.writeFileSync(path.join(ws, 'tiny.png'), Buffer.from(PNG_A, 'base64'));
    await sendChat(page, '![tiny](tiny.png)');
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-md-img')).some((el) => (el.getAttribute('src') ?? '').includes(${JSON.stringify(PNG_A)}))`,
      'markdown image initially loaded',
      12000,
    );
    fs.writeFileSync(path.join(ws, 'tiny.png'), Buffer.from(PNG_B, 'base64'));
    await waitIdle(page);
    await sendChat(page, 'refresh image cache');
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-md-img')).some((el) => (el.getAttribute('src') ?? '').includes(${JSON.stringify(PNG_B)}))`,
      'markdown image refetched after cache clear',
      12000,
    );
    await waitIdle(page);
    const imageState = await page.eval(`Array.from(document.querySelectorAll('.chat-md-img')).map((el) => el.getAttribute('src') ?? '')`);
    check(
      'r7-image-cache-clear-refetches-mounted-image',
      imageState.some((src) => src.includes(PNG_B)) && !imageState.some((src) => src.includes(PNG_A)),
      `images=${imageState.length}`,
    );

    // N4: one run with multiple fs_write must not repeatedly degrade the mounted image to loading
    await sleep(350);
    await page.eval(`(() => {
      window.__tinyReads = 0;
      window.__n4OrigFetch = window.fetch;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/user_read')) {
          try {
            const body = JSON.parse(String(args[1]?.body ?? '{}'));
            if (body.path === 'tiny.png') window.__tinyReads += 1;
          } catch {}
        }
        return window.__n4OrigFetch(...args);
      };
      window.__n4BadSamples = 0;
      window.__n4Samples = 0;
      window.__n4Timer = setInterval(() => {
        window.__n4Samples += 1;
        const hasImg = Array.from(document.querySelectorAll('.chat-md-img')).some((el) => (el.getAttribute('src') ?? '').includes(${JSON.stringify(PNG_B)}));
        if (!hasImg || document.querySelectorAll('.chat-img-fallback').length > 0) window.__n4BadSamples += 1;
      }, 15);
      return true;
    })()`);
    await sendChat(page, 'MVP1_ROOT_EDIT');
    await waitIdle(page);
    await sleep(600);
    const n4State = await page.eval(`(() => {
      clearInterval(window.__n4Timer);
      return {
        reads: window.__tinyReads,
        bad: window.__n4BadSamples,
        samples: window.__n4Samples,
        hasImg: Array.from(document.querySelectorAll('.chat-md-img')).some((el) => (el.getAttribute('src') ?? '').includes(${JSON.stringify(PNG_B)})),
      };
    })()`);
    await page.eval(`window.fetch = window.__n4OrigFetch; true`);
    check(
      'n4-run-multi-fs-write-keeps-image-loaded',
      n4State.reads <= 1 && n4State.bad === 0 && n4State.hasImg === true && n4State.samples > 0,
      JSON.stringify(n4State),
    );

    // Install fetch controls for SSE drop/filter, delayed conflict/rename responses, and fetch counters.
    const fetchControls = `(() => {
      if (window !== window.top) return;
      const origFetch = window.fetch.bind(window);
      window.__origFetch = origFetch;
      window.__dropChatEvents = false;
      window.__conflictDelayMs = 0;
      window.__renameDelayMs = 0;
      window.__externalFetchUrls = [];
      window.__fetchCounts = { history: 0, sessions: 0 };
      window.__sseHold = null;
      window.__sseErrors = [];
      const encoder = new TextEncoder();
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/chat.history')) window.__fetchCounts.history += 1;
        if (url.includes('/rpc/chat.sessions.list')) window.__fetchCounts.sessions += 1;
        if (url.includes('/rpc/external.fetch')) {
          try {
            window.__externalFetchUrls.push(JSON.parse(String(args[1]?.body ?? '{}')).url ?? '');
          } catch {
            window.__externalFetchUrls.push('');
          }
        }
        if (url.endsWith('/events')) {
          if (window.__sseHold) await window.__sseHold;
          const res = await origFetch(...args);
          if (!res.ok || !res.body) return res;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let errored = false;
          const stream = new ReadableStream({
            start(controller) {
              window.__sseErrors.push(() => {
                if (errored) return;
                errored = true;
                try {
                  controller.error(new Error('simulated SSE drop'));
                } catch {}
                try {
                  reader.cancel().catch(() => {});
                } catch {}
              });
              const pump = async () => {
                try {
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buf += decoder.decode(value, { stream: true });
                    let idx;
                    while ((idx = buf.indexOf('\\n\\n')) >= 0) {
                      const frame = buf.slice(0, idx);
                      buf = buf.slice(idx + 2);
                      let drop = false;
                      if (window.__dropChatEvents) {
                        const dataLine = frame.split('\\n').find((line) => line.startsWith('data:'));
                        if (dataLine) {
                          try {
                            const ev = JSON.parse(dataLine.slice(5).trim());
                            if (ev && ev.type !== 'hello') drop = true;
                          } catch {}
                        }
                      }
                      if (!drop) controller.enqueue(encoder.encode(frame + '\\n\\n'));
                    }
                  }
                  if (!errored) controller.close();
                } catch (e) {
                  if (!errored) {
                    errored = true;
                    try {
                      controller.error(e);
                    } catch {}
                  }
                }
              };
              void pump();
            },
          });
          return new Response(stream, { status: res.status, headers: res.headers });
        }
        if (url.includes('/rpc/chat.run') && window.__conflictDelayMs > 0) {
          const res = await origFetch(...args);
          const ms = window.__conflictDelayMs;
          window.__conflictDelayMs = 0;
          await new Promise((resolve) => setTimeout(resolve, ms));
          return res;
        }
        if (url.includes('/rpc/chat.sessions.rename') && window.__renameDelayMs > 0) {
          const res = await origFetch(...args);
          const ms = window.__renameDelayMs;
          window.__renameDelayMs = 0;
          await new Promise((resolve) => setTimeout(resolve, ms));
          return res;
        }
        return origFetch(...args);
      };
    })();`;
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: fetchControls });
    await page.send('Page.reload');
    await page.waitFor(`document.querySelectorAll('.shell-page-tab').length === 3`, 'shell after controls reload');
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(`Boolean(document.querySelector('.chat-input'))`, 'chat after controls reload');
    await waitIdle(page);
    await page.waitFor(
      `Boolean(document.querySelector('.chat-session-select')?.value)`,
      'active conversation after reload',
      8000,
    );
    await page.waitFor(
      `document.querySelectorAll('.chat-assistant').length >= 2`,
      'history loaded after controls reload',
      8000,
    );

    // R3: E_CONFLICT attaches active run, replays buffered events, restores input
    const conflictConv = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    await page.eval(`window.__dropChatEvents = true; true`);
    await rpc.ok('chat.run', { message: 'MVP1_HOLD:1400', conversation_id: conflictConv });
    await sleep(250);
    const conflictStillIdle = await page.eval(`document.querySelector('.shell-run-label')?.textContent === '空闲'`);
    await page.eval(`window.__dropChatEvents = false; window.__conflictDelayMs = 2200; true`);
    await setField(page, `document.querySelector('.chat-input')`, 'conflict typed text');
    await page.waitFor(
      `Boolean(document.querySelector('.chat-composer-actions button[type="submit"]')) && !document.querySelector('.chat-composer-actions button[type="submit"]').disabled`,
      'conflict send enabled',
    );
    await clickSelector(page, `document.querySelector('.chat-composer-actions button[type="submit"]')`);
    await page.waitFor(
      `document.querySelector('.chat-stream')?.textContent.includes('已附着到进行中的运行') === true`,
      'conflict attach notice',
      9000,
    );
    await waitIdle(page);
    const conflictState = await page.eval(`({
      input: document.querySelector('.chat-input')?.value ?? '',
      notice: [...document.querySelectorAll('.chat-error')].some((el) => el.textContent.includes('已附着到进行中的运行')),
      assistant: [...document.querySelectorAll('.chat-assistant .chat-bubble')].some((el) => el.textContent.includes('held:1400')),
      label: document.querySelector('.shell-run-label')?.textContent,
      stopDisabled: document.querySelector('.shell-stop-btn')?.disabled,
    })`);
    check(
      'r3-conflict-attaches-restores-input-replays-events',
      conflictStillIdle &&
        conflictState.input === 'conflict typed text' &&
        conflictState.notice &&
        conflictState.assistant &&
        conflictState.label === '空闲' &&
        conflictState.stopDisabled === true,
      `idleBefore=${conflictStillIdle} state=${JSON.stringify(conflictState)}`,
    );
    await setField(page, `document.querySelector('.chat-input')`, '');

    // R8: opening/cancelling workspace picker does not stop the current run
    const cancelledBeforeR8 = await page.eval(`document.querySelectorAll('.chat-cancelled').length`);
    await sendChat(page, 'MVP1_HOLD:2000');
    await waitRunning(page);
    await clickButtonByText(page, '.shell-topbar button', '切换工作区');
    await page.waitFor(`Boolean(document.querySelector('.ws-overlay'))`, 'workspace picker open');
    await sleep(350);
    const pickerRunning = await page.eval(`({
      label: document.querySelector('.shell-run-label')?.textContent,
      stopDisabled: document.querySelector('.shell-stop-btn')?.disabled,
      picker: Boolean(document.querySelector('.ws-overlay')),
    })`);
    await clickButtonByText(page, '.ws-card button', '取消');
    await page.waitFor(`!document.querySelector('.ws-overlay')`, 'workspace picker closed');
    await waitIdle(page);
    const afterPickerR8 = await page.eval(`({
      cancelled: document.querySelectorAll('.chat-cancelled').length,
      last: Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).pop()?.textContent ?? '',
    })`);
    check(
      'r8-workspace-picker-cancel-keeps-run',
      pickerRunning.picker === true &&
        pickerRunning.label === '运行中' &&
        pickerRunning.stopDisabled === false &&
        afterPickerR8.cancelled === cancelledBeforeR8 &&
        afterPickerR8.last.includes('held:2000'),
      `during=${JSON.stringify(pickerRunning)} after=${JSON.stringify(afterPickerR8)}`,
    );

    // R5: stale rename response after subject switch is discarded
    fs.mkdirSync(path.join(ws, 'math'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'math', 'STRUCTURE.md'), '# math\n', 'utf8');
    await sendChat(page, 'subject refresh');
    await waitIdle(page);
    await page.waitFor(
      `[...document.querySelectorAll('select[aria-label="当前科目"] option')].some((o) => o.value === 'math')`,
      'math subject option appears',
      8000,
    );
    await clickButtonByText(page, '.chat-head button', '重命名');
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'rename form open');
    await setField(page, `document.querySelector('.chat-rename-input')`, 'STALE_RENAME_TITLE');
    await page.eval(`window.__renameDelayMs = 900; true`);
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, 'math');
    await page.waitFor(
      `document.querySelector('select[aria-label="当前科目"]')?.value === 'math'`,
      'subject switched to math',
    );
    await page.waitFor(
      `!document.querySelector('.chat-session-select')?.disabled && Boolean(document.querySelector('.chat-session-select')?.value)`,
      'math sessions loaded',
      8000,
    );
    await sleep(1200);
    const renameState = await page.eval(`({
      subject: document.querySelector('select[aria-label="当前科目"]')?.value,
      options: Array.from(document.querySelectorAll('.chat-session-select option')).map((o) => o.textContent ?? ''),
      renameForm: Boolean(document.querySelector('.chat-rename-form')),
    })`);
    check(
      'r5-stale-rename-response-discarded-after-subject-switch',
      renameState.subject === 'math' &&
        !renameState.options.some((title) => title.includes('STALE_RENAME_TITLE')) &&
        renameState.renameForm === false,
      JSON.stringify(renameState),
    );

    // N3: rename in flight then switch session must not leave renameSaving stuck
    const n3Return = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    const n3OptionsBefore = await page.eval(`document.querySelectorAll('.chat-session-select option').length`);
    await clickButtonByText(page, '.chat-head button', '新建会话');
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value && document.querySelector('.chat-session-select').value !== ${JSON.stringify(n3Return)} && document.querySelectorAll('.chat-session-select option').length > ${n3OptionsBefore}`,
      'n3 new session selected',
      8000,
    );
    await clickButtonByText(page, '.chat-head button', '重命名');
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'n3 rename form open');
    await setField(page, `document.querySelector('.chat-rename-input')`, 'N3_STALE_BEFORE_SWITCH');
    await page.eval(`window.__renameDelayMs = 700; true`);
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
    await setField(page, `document.querySelector('.chat-session-select')`, n3Return);
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value === ${JSON.stringify(n3Return)}`,
      'n3 switched back to original session',
    );
    await clickButtonByText(page, '.chat-head button', '重命名');
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'n3 rename form reopened', 3000);
    const n3Reopen = await page.eval(`({
      inputDisabled: document.querySelector('.chat-rename-input')?.disabled === true,
      saveDisabled: document.querySelector('.chat-rename-form button[type="submit"]')?.disabled === true,
    })`);
    await setField(page, `document.querySelector('.chat-rename-input')`, 'N3_SWITCH_RENAME_OK');
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
    await sleep(1200);
    const n3State = await page.eval(`({
      form: Boolean(document.querySelector('.chat-rename-form')),
      selected: document.querySelector('.chat-session-select')?.selectedOptions?.[0]?.textContent ?? '',
      renameBtnDisabled: document.querySelector('.chat-rename-btn')?.disabled === true,
    })`);
    check(
      'n3-rename-not-stuck-after-session-switch',
      n3Reopen.inputDisabled === false &&
        n3Reopen.saveDisabled === false &&
        n3State.form === false &&
        n3State.selected === 'N3_SWITCH_RENAME_OK' &&
        n3State.renameBtnDisabled === false,
      `reopen=${JSON.stringify(n3Reopen)} state=${JSON.stringify(n3State)}`,
    );

    // R6: SSE reconnect reconciles active run from chat.history and clears stuck running state
    const mathConv = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    await sendChat(page, 'MVP1_HOLD:1300');
    await waitRunning(page);
    await waitFor(async () => {
      const hist = await rpc.ok('chat.history', { conversation_id: mathConv });
      return Boolean(hist.active_run);
    }, 5000, 'server active run started');
    const countsBeforeR6 = await page.eval(`({ ...window.__fetchCounts })`);
    await page.eval(`(() => {
      window.__sseHold = new Promise((resolve) => { window.__releaseSse = resolve; });
      for (const drop of window.__sseErrors ?? []) drop();
      return true;
    })()`);
    await page.waitFor(
      `!document.querySelector('.chat-conn')?.classList.contains('on')`,
      'SSE disconnected',
      6000,
    );
    await waitFor(async () => {
      const hist = await rpc.ok('chat.history', { conversation_id: mathConv });
      return hist.active_run === null;
    }, 8000, 'server active run ended');
    const stillRunningWhileOffline = await page.eval(`document.querySelector('.shell-run-label')?.textContent === '运行中'`);
    await page.eval(`(() => {
      if (window.__releaseSse) window.__releaseSse();
      window.__sseHold = null;
      return true;
    })()`);
    await page.waitFor(
      `document.querySelector('.chat-conn')?.classList.contains('on') === true`,
      'SSE reconnected',
      8000,
    );
    await waitIdle(page);
    await waitFor(
      () =>
        page.eval(
          `Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((el) => (el.textContent ?? '').includes('held:1300'))`,
        ),
      6000,
      'r6 restored assistant reply',
    );
    const countsAfterR6 = await page.eval(`({ ...window.__fetchCounts, stopDisabled: document.querySelector('.shell-stop-btn')?.disabled })`);
    const r6ReplyVisible = await page.eval(
      `Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((el) => (el.textContent ?? '').includes('held:1300'))`,
    );
    check(
      'r6-sse-reconnect-reconciles-active-run',
      stillRunningWhileOffline === true &&
        countsAfterR6.history > countsBeforeR6.history &&
        countsAfterR6.sessions > countsBeforeR6.sessions &&
        countsAfterR6.stopDisabled === true,
      `offline=${stillRunningWhileOffline} before=${JSON.stringify(countsBeforeR6)} after=${JSON.stringify(countsAfterR6)}`,
    );
    check(
      'n5-reconnect-restores-completed-assistant-reply',
      r6ReplyVisible === true,
      `visible=${r6ReplyVisible}`,
    );
    await sendChat(page, 'after reconnect');
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((el) => (el.textContent ?? '').includes('after reconnect'))`,
      'post-reconnect message reply',
      12000,
    );
    await waitIdle(page);

    // N5: already-loaded background thread is reconciled via sessions list active_run_id + chat.history
    const bgReturn = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    const bgOptionsBefore = await page.eval(`document.querySelectorAll('.chat-session-select option').length`);
    await clickButtonByText(page, '.chat-head button', '新建会话');
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value && document.querySelector('.chat-session-select').value !== ${JSON.stringify(bgReturn)} && document.querySelectorAll('.chat-session-select option').length > ${bgOptionsBefore}`,
      'background test session selected',
      8000,
    );
    const bgConv = await page.eval(`document.querySelector('.chat-session-select')?.value ?? ''`);
    await sendChat(page, 'MVP1_HOLD:1600');
    await waitRunning(page);
    await waitFor(async () => {
      const hist = await rpc.ok('chat.history', { conversation_id: bgConv });
      return Boolean(hist.active_run);
    }, 5000, 'background server active run started');
    await setField(page, `document.querySelector('.chat-session-select')`, bgReturn);
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value === ${JSON.stringify(bgReturn)}`,
      'switched away while background run active',
    );
    const bgCountsBefore = await page.eval(`({ ...window.__fetchCounts })`);
    await page.eval(`(() => {
      window.__sseHold = new Promise((resolve) => { window.__releaseSse = resolve; });
      for (const drop of window.__sseErrors ?? []) drop();
      return true;
    })()`);
    await page.waitFor(
      `!document.querySelector('.chat-conn')?.classList.contains('on')`,
      'SSE disconnected for background run',
      6000,
    );
    await waitFor(async () => {
      const hist = await rpc.ok('chat.history', { conversation_id: bgConv });
      return hist.active_run === null;
    }, 8000, 'background run ended on server');
    await page.eval(`(() => {
      if (window.__releaseSse) window.__releaseSse();
      window.__sseHold = null;
      return true;
    })()`);
    await page.waitFor(
      `document.querySelector('.chat-conn')?.classList.contains('on') === true`,
      'SSE reconnected after background run',
      8000,
    );
    await waitFor(
      () => page.eval(`window.__fetchCounts.history > ${bgCountsBefore.history}`),
      7000,
      'background thread history reconcile',
    );
    await sleep(300);
    await setField(page, `document.querySelector('.chat-session-select')`, bgConv);
    await page.waitFor(
      `document.querySelector('.chat-session-select')?.value === ${JSON.stringify(bgConv)}`,
      'switched to background thread',
    );
    await page.waitFor(
      `document.querySelector('.shell-run-label')?.textContent === '空闲'`,
      'background thread idle after reconcile',
      6000,
    );
    const bgState = await page.eval(`({
      running: document.querySelector('.shell-run-label')?.textContent === '运行中',
      stopDisabled: document.querySelector('.shell-stop-btn')?.disabled === true,
      reply: Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((el) => (el.textContent ?? '').includes('held:1600')),
    })`);
    check(
      'n5-background-loaded-thread-reconciled-after-reconnect',
      bgState.running === false && bgState.stopDisabled === true && bgState.reply === true,
      JSON.stringify(bgState),
    );

    // Tool block markdown fallback rendering (truncated result is not valid JSON)
    await sendChat(page, 'TOOL_MD_CHECK');
    await page.waitFor(
      `Boolean(document.querySelector('.chat-tool .chat-tool-body .chat-md strong'))`,
      'tool markdown rendered',
      12000,
    );
    await waitIdle(page);
    const toolMd = await page.eval(`(() => {
      const tool = Array.from(document.querySelectorAll('.chat-tool')).filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'fs_read').pop();
      const body = tool?.querySelector('.chat-tool-body');
      const resultLine = Array.from(body?.querySelectorAll('.chat-tool-line') ?? []).find((line) => line.querySelector('.chat-tool-label')?.textContent?.includes('结果：'));
      return {
        found: Boolean(tool),
        strong: body?.querySelector('.chat-md strong')?.textContent ?? '',
        code: body?.querySelector('.chat-md code')?.textContent ?? '',
        label: body?.querySelector('.chat-tool-line')?.textContent?.includes('参数：') ?? false,
        structured: Boolean(resultLine?.querySelector('.chat-json-view')),
      };
    })()`);
    check(
      'tool-block-markdown-rendered',
      toolMd.found && toolMd.strong === 'TOOL_BOLD' && toolMd.code === 'TOOL_CODE' && toolMd.label && toolMd.structured === false,
      JSON.stringify(toolMd),
    );

    // Tool block structured JSON rendering and collapsible tree
    await sendChat(page, 'TOOL_JSON_CHECK');
    await page.waitFor(
      `Boolean(Array.from(document.querySelectorAll('.chat-tool')).find((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list' && el.querySelector('.chat-json-view')))`,
      'structured JSON tool result rendered',
      12000,
    );
    await waitIdle(page);
    const toolJson = await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const resultLineOf = (name) => {
        const tool = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === name).pop();
        return Array.from(tool?.querySelectorAll('.chat-tool-line') ?? []).find((line) => line.querySelector('.chat-tool-label')?.textContent?.includes('结果：'));
      };
      const readResult = resultLineOf('fs_read');
      const skillResult = resultLineOf('skill_list');
      const readView = readResult?.querySelector('.chat-json-view');
      const skillView = skillResult?.querySelector('.chat-json-view');
      const readText = readView?.textContent ?? '';
      return {
        readView: Boolean(readView),
        readMarkdown: Boolean(readResult?.querySelector('.chat-md')),
        keys: Array.from(readView?.querySelectorAll('.chat-json-key') ?? []).map((el) => el.textContent),
        contentPlain: readText.includes('**JSON_BOLD**') && readText.includes(String.fromCharCode(96) + 'JSON_CODE' + String.fromCharCode(96)),
        contentParsed: Boolean(readView?.querySelector('strong, code, pre')),
        rawJsonHidden: !readText.includes('{"ok"'),
        nullStyled: Boolean(readView?.querySelector('.chat-json-null')),
        numberStyled: Boolean(readView?.querySelector('.chat-json-number')),
        boolStyled: Boolean(readView?.querySelector('.chat-json-boolean')),
        skillView: Boolean(skillView),
        skillMarkdown: Boolean(skillResult?.querySelector('.chat-md')),
        skillTools: Array.from(skillView?.querySelectorAll('.chat-json-tools button') ?? []).map((b) => b.textContent),
        skillToggleText: skillView?.querySelector('.chat-json-toggle')?.textContent ?? '',
        skillExpanded: skillView?.querySelector('.chat-json-toggle')?.getAttribute('aria-expanded') ?? '',
        skillChildren: Boolean(skillView?.querySelector('.chat-json-children')),
      };
    })()`);
    check(
      'tool-block-json-structured',
      toolJson.readView &&
        toolJson.readMarkdown === false &&
        ['ok', 'content', 'version', 'writing', 'truncated'].every((key) => toolJson.keys.includes(key)) &&
        toolJson.contentPlain &&
        toolJson.contentParsed === false &&
        toolJson.rawJsonHidden &&
        toolJson.nullStyled &&
        toolJson.numberStyled &&
        toolJson.boolStyled,
      JSON.stringify(toolJson),
    );
    check(
      'tool-block-json-tree-collapsed',
      toolJson.skillView &&
        toolJson.skillMarkdown === false &&
        toolJson.skillToggleText.includes('[…] 1 项') &&
        toolJson.skillExpanded === 'false' &&
        toolJson.skillChildren === false &&
        toolJson.skillTools.includes('展开全部') &&
        toolJson.skillTools.includes('收起全部'),
      JSON.stringify(toolJson),
    );

    await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
      const btn = skill?.querySelector('.chat-json-view .chat-json-toggle');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await page.waitFor(
      `(() => {
        const tools = Array.from(document.querySelectorAll('.chat-tool'));
        const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
        const toggles = Array.from(skill?.querySelectorAll('.chat-json-view .chat-json-toggle') ?? []);
        return toggles.length === 2 && toggles[0]?.getAttribute('aria-expanded') === 'true' && toggles[1]?.getAttribute('aria-expanded') === 'false' && toggles[1]?.textContent?.includes('{…} 2 项');
      })()`,
      'nested JSON array expanded',
    );
    await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
      const toggles = skill?.querySelectorAll('.chat-json-view .chat-json-toggle') ?? [];
      if (!toggles[1]) return false;
      toggles[1].click();
      return true;
    })()`);
    await page.waitFor(
      `(() => {
        const tools = Array.from(document.querySelectorAll('.chat-tool'));
        const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
        const view = skill?.querySelector('.chat-json-view');
        const toggles = Array.from(view?.querySelectorAll('.chat-json-toggle') ?? []);
        return toggles.length === 2 && toggles[1]?.getAttribute('aria-expanded') === 'true' && (view?.textContent ?? '').includes('sparkelstudy');
      })()`,
      'nested JSON object expanded',
    );
    await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
      const btn = Array.from(skill?.querySelectorAll('.chat-json-tools button') ?? []).find((b) => b.textContent === '收起全部');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await page.waitFor(
      `(() => {
        const tools = Array.from(document.querySelectorAll('.chat-tool'));
        const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
        const view = skill?.querySelector('.chat-json-view');
        const toggles = Array.from(view?.querySelectorAll('.chat-json-toggle') ?? []);
        return toggles.length === 1 && toggles[0]?.getAttribute('aria-expanded') === 'false' && !view?.querySelector('.chat-json-children');
      })()`,
      'JSON collapsed all',
    );
    await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
      const btn = Array.from(skill?.querySelectorAll('.chat-json-tools button') ?? []).find((b) => b.textContent === '展开全部');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await page.waitFor(
      `(() => {
        const tools = Array.from(document.querySelectorAll('.chat-tool'));
        const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
        const view = skill?.querySelector('.chat-json-view');
        const toggles = Array.from(view?.querySelectorAll('.chat-json-toggle') ?? []);
        return toggles.length === 2 && toggles.every((t) => t.getAttribute('aria-expanded') === 'true') && (view?.textContent ?? '').includes('sparkelstudy');
      })()`,
      'JSON expanded all',
    );
    const jsonOptions = await page.eval(`(() => {
      const tools = Array.from(document.querySelectorAll('.chat-tool'));
      const skill = tools.filter((el) => el.querySelector('.chat-tool-name')?.textContent === 'skill_list').pop();
      const toggles = Array.from(skill?.querySelectorAll('.chat-json-view .chat-json-toggle') ?? []);
      return { count: toggles.length, expanded: toggles.map((t) => t.getAttribute('aria-expanded')) };
    })()`);
    check(
      'tool-block-json-expand-collapse',
      jsonOptions.count === 2 && jsonOptions.expanded.every((value) => value === 'true'),
      JSON.stringify(jsonOptions),
    );

    // IME composition Enter must not send/grant; normal Enter after compositionend still does
    const extRefDir = path.join(rootDir, 'ext-ref');
    fs.mkdirSync(extRefDir, { recursive: true });
    fs.writeFileSync(path.join(extRefDir, 'ref-note.txt'), 'EXT_REF_NOTE\n', 'utf8');
    await waitIdle(page);
    await setField(page, `document.querySelector('.chat-input')`, 'ime-enter-not-sent');
    const imeComposeState = await page.eval(`(() => {
      const ta = document.querySelector('.chat-input');
      ta.focus();
      const before = document.querySelectorAll('.chat-msg.chat-user').length;
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true }));
      return { value: ta.value, users: document.querySelectorAll('.chat-msg.chat-user').length, before };
    })()`);
    await sleep(200);
    const imeStillIdle = await page.eval(`({
      value: document.querySelector('.chat-input')?.value ?? '',
      users: document.querySelectorAll('.chat-msg.chat-user').length,
      run: document.querySelector('.shell-run-label')?.textContent ?? '',
    })`);
    check(
      'ime-chat-enter-ignored-while-composing',
      imeComposeState.value === 'ime-enter-not-sent' &&
        imeComposeState.users === imeComposeState.before &&
        imeStillIdle.value === 'ime-enter-not-sent' &&
        imeStillIdle.users === imeComposeState.before &&
        imeStillIdle.run === '空闲',
      JSON.stringify({ imeComposeState, imeStillIdle }),
    );
    await page.eval(`(() => {
      const ta = document.querySelector('.chat-input');
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-msg.chat-user .chat-bubble')).some((el) => (el.textContent ?? '').includes('ime-enter-not-sent'))`,
      'normal Enter sends chat',
    );
    await waitIdle(page);
    const normalEnterState = await page.eval(`({
      users: document.querySelectorAll('.chat-msg.chat-user').length,
      value: document.querySelector('.chat-input')?.value ?? '',
      reply: Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((el) => (el.textContent ?? '').includes('ime-enter-not-sent')),
    })`);
    check(
      'ime-chat-enter-sends-after-composition-end',
      normalEnterState.users === imeComposeState.before + 1 &&
        normalEnterState.value === '' &&
        normalEnterState.reply === true,
      JSON.stringify(normalEnterState),
    );

    const refDirName = path.basename(extRefDir);
    await clickSelector(page, `document.querySelector('.chat-ref-btn')`);
    await page.waitFor(`Boolean(document.querySelector('.chat-ref-input'))`, 'ref path input open');
    await setField(page, `document.querySelector('.chat-ref-input')`, extRefDir);
    const refComposeState = await page.eval(`(() => {
      const el = document.querySelector('.chat-ref-input');
      el.focus();
      const users = document.querySelectorAll('.chat-msg.chat-user').length;
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true }));
      return {
        value: el.value,
        open: Boolean(document.querySelector('.chat-ref-input')),
        users,
        chips: document.querySelectorAll('.chat-ref-chip').length,
      };
    })()`);
    await sleep(200);
    const refStillOpen = await page.eval(`({
      value: document.querySelector('.chat-ref-input')?.value ?? '',
      open: Boolean(document.querySelector('.chat-ref-input')),
      users: document.querySelectorAll('.chat-msg.chat-user').length,
      chips: document.querySelectorAll('.chat-ref-chip').length,
      error: document.querySelector('.chat-ref-error')?.textContent ?? '',
    })`);
    check(
      'ime-ref-enter-ignored-while-composing',
      refComposeState.value === extRefDir &&
        refComposeState.open === true &&
        refComposeState.chips === 0 &&
        refStillOpen.open === true &&
        refStillOpen.value === extRefDir &&
        refStillOpen.users === refComposeState.users &&
        refStillOpen.chips === 0 &&
        refStillOpen.error === '',
      JSON.stringify({ refComposeState, refStillOpen }),
    );
    await page.eval(`(() => {
      const el = document.querySelector('.chat-ref-input');
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await page.waitFor(
      `document.querySelectorAll('.chat-ref-chip').length === 1 && !document.querySelector('.chat-ref-input')`,
      'normal Enter grants ref folder',
    );
    const refGranted = await page.eval(`({
      chips: Array.from(document.querySelectorAll('.chat-ref-chip .chat-ref-name')).map((el) => el.textContent ?? ''),
      users: document.querySelectorAll('.chat-msg.chat-user').length,
      error: document.querySelector('.chat-ref-error')?.textContent ?? '',
    })`);
    check(
      'ime-ref-enter-grants-after-composition-end',
      refGranted.chips.length === 1 &&
        refGranted.chips[0].includes(refDirName) &&
        refGranted.users === refComposeState.users &&
        refGranted.error === '',
      JSON.stringify(refGranted),
    );

    // ---------- chat auto-scroll / stick-to-bottom ----------
    await waitIdle(page);
    const longLines = Array.from({ length: 60 }, (_, i) => `scroll-line-${i} ${'x'.repeat(40)}`).join('\n');
    await sendChat(page, longLines);
    await waitIdle(page);
    const scrollAfterLong = await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      return {
        overflow: el.scrollHeight > el.clientHeight,
        gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        button: Boolean(document.querySelector('.chat-scroll-bottom')),
      };
    })()`);
    check(
      'chat-autoscroll-follows-long-reply',
      scrollAfterLong.overflow && scrollAfterLong.gap <= 48 && scrollAfterLong.button === false,
      JSON.stringify(scrollAfterLong),
    );

    await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      return true;
    })()`);
    await page.waitFor(`Boolean(document.querySelector('.chat-scroll-bottom'))`, 'scroll-to-bottom button visible');
    const scrollConvo = await page.eval(`({
      conversation: document.querySelector('.chat-session-select')?.value ?? '',
      subject: document.querySelector('select[aria-label="当前科目"]')?.value ?? '',
    })`);
    await rpc.ok('chat.run', {
      message: 'scroll-append-check',
      conversation_id: scrollConvo.conversation,
      ...(scrollConvo.subject ? { subject: scrollConvo.subject } : {}),
    });
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-assistant .chat-bubble')).some((b) => (b.textContent ?? '').includes('MVP1 faux reply: scroll-append-check'))`,
      'appended assistant reply',
      12000,
    );
    await waitIdle(page);
    const scrollStuckUp = await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      return {
        top: el.scrollTop,
        gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        button: Boolean(document.querySelector('.chat-scroll-bottom')),
      };
    })()`);
    check(
      'chat-autoscroll-keeps-position-when-scrolled-up',
      scrollStuckUp.top <= 2 && scrollStuckUp.button === true,
      JSON.stringify(scrollStuckUp),
    );

    await clickSelector(page, `document.querySelector('.chat-scroll-bottom')`);
    await page.waitFor(`!document.querySelector('.chat-scroll-bottom')`, 'scroll-to-bottom button hidden');
    await sleep(60);
    const scrollAfterClick = await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      return {
        gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        button: Boolean(document.querySelector('.chat-scroll-bottom')),
      };
    })()`);
    check(
      'chat-autoscroll-button-returns-to-latest',
      scrollAfterClick.gap <= 48 && scrollAfterClick.button === false,
      JSON.stringify(scrollAfterClick),
    );

    await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      return true;
    })()`);
    await page.waitFor(`Boolean(document.querySelector('.chat-scroll-bottom'))`, 'scroll button visible before send');
    await sendChat(page, 'scroll-reset-check');
    await waitIdle(page);
    await sleep(60);
    const scrollAfterSend = await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      return {
        gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        button: Boolean(document.querySelector('.chat-scroll-bottom')),
      };
    })()`);
    check(
      'chat-autoscroll-resets-on-send',
      scrollAfterSend.gap <= 48 && scrollAfterSend.button === false,
      JSON.stringify(scrollAfterSend),
    );

    const lateGrowthStuck = await page.eval(`(async () => {
      const el = document.querySelector('.chat-stream');
      const sentinel = Boolean(document.querySelector('.chat-stream-end'));
      const bubbles = document.querySelectorAll('.chat-assistant .chat-bubble');
      const bubble = bubbles[bubbles.length - 1];
      bubble.style.minHeight = bubble.offsetHeight + 600 + 'px';
      await new Promise((resolve) => setTimeout(resolve, 300));
      const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
      const button = Boolean(document.querySelector('.chat-scroll-bottom'));
      bubble.style.minHeight = '';
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { sentinel, gap, button };
    })()`);
    check(
      'chat-autoscroll-follows-late-content-growth',
      lateGrowthStuck.sentinel && lateGrowthStuck.gap <= 48 && lateGrowthStuck.button === false,
      JSON.stringify(lateGrowthStuck),
    );

    await page.eval(`(() => {
      const el = document.querySelector('.chat-stream');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      return true;
    })()`);
    await page.waitFor(`Boolean(document.querySelector('.chat-scroll-bottom'))`, 'scroll button visible before late growth');
    const lateGrowthUp = await page.eval(`(async () => {
      const el = document.querySelector('.chat-stream');
      const bubbles = document.querySelectorAll('.chat-assistant .chat-bubble');
      const bubble = bubbles[bubbles.length - 1];
      bubble.style.minHeight = bubble.offsetHeight + 600 + 'px';
      await new Promise((resolve) => setTimeout(resolve, 300));
      const top = el.scrollTop;
      const button = Boolean(document.querySelector('.chat-scroll-bottom'));
      bubble.style.minHeight = '';
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { top, button };
    })()`);
    check(
      'chat-autoscroll-keeps-position-when-scrolled-up-on-late-growth',
      lateGrowthUp.top <= 2 && lateGrowthUp.button === true,
      JSON.stringify(lateGrowthUp),
    );
    await clickSelector(page, `document.querySelector('.chat-scroll-bottom')`);
    await page.waitFor(`!document.querySelector('.chat-scroll-bottom')`, 'scroll-to-bottom button hidden after late growth');
    await sleep(60);

    // ---------- assistant message copy ----------
    await waitIdle(page);
    await page.eval(`(() => {
      window.__copyAttempts = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.__copyAttempts.push(String(text)); } },
      });
      return true;
    })()`);
    const copyPrompt = '**copy-bold** and \`copy-code\` check';
    await sendChat(page, copyPrompt);
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant')).some((el) => (el.querySelector('.chat-bubble')?.textContent ?? '').includes('copy-bold'))`,
      'copy-check assistant reply',
      12000,
    );
    await waitIdle(page);
    const copyPresent = await page.eval(`(() => {
      const last = Array.from(document.querySelectorAll('.chat-msg.chat-assistant')).pop();
      const btn = last?.querySelector('.chat-copy-btn');
      return {
        assistants: document.querySelectorAll('.chat-msg.chat-assistant').length,
        buttons: document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn').length,
        userButtons: document.querySelectorAll('.chat-msg.chat-user .chat-copy-btn').length,
        aria: btn?.getAttribute('aria-label') ?? '',
        label: btn?.textContent ?? '',
      };
    })()`);
    check(
      'assistant-copy-button-present',
      copyPresent.assistants > 0 &&
        copyPresent.buttons === copyPresent.assistants &&
        copyPresent.userButtons === 0 &&
        copyPresent.aria === '复制这条回复' &&
        copyPresent.label === '复制',
      JSON.stringify(copyPresent),
    );
    await clickSelector(
      page,
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()`,
    );
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()?.textContent === '已复制'`,
      'copy feedback shown',
      3000,
    );
    const copyDone = await page.eval(`({
      attempts: window.__copyAttempts,
      label: Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()?.textContent ?? '',
    })`);
    check(
      'assistant-copy-text-and-feedback',
      copyDone.label === '已复制' &&
        copyDone.attempts.length === 1 &&
        copyDone.attempts[0] === 'MVP1 faux reply: **copy-bold** and \`copy-code\` check',
      JSON.stringify(copyDone),
    );
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()?.textContent === '复制'`,
      'copy feedback reverted',
      4000,
    );
    await page.eval(`(() => {
      window.__origExecCommand = document.execCommand;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new Error('clipboard denied'); } },
      });
      document.execCommand = () => false;
      return true;
    })()`);
    await clickSelector(
      page,
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()`,
    );
    await page.waitFor(
      `Array.from(document.querySelectorAll('.chat-msg.chat-assistant .chat-copy-btn')).pop()?.textContent === '复制失败'`,
      'copy failure feedback shown',
      3000,
    );
    await page.eval(`(() => {
      document.execCommand = window.__origExecCommand;
      return true;
    })()`);
  } finally {
    if (chrome) await chrome.stop().catch(() => {});
    if (staticServer) {
      await new Promise((resolve) => staticServer.close(() => resolve()));
    }
    if (sidecar) await sidecar.stop().catch(() => {});
    await Promise.all([...children].map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGKILL');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    })));
    children.clear();
    if (process.env.RUNTIME_CHAT_E2E_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  if (failures.length > 0) {
    console.log(JSON.stringify({ failures }, null, 2));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
