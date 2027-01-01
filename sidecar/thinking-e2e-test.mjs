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
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env: { ...process.env, ...GIT_OFF, ...env },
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
      if (process.env.THINK_E2E_DEBUG) process.stderr.write(chunk);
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

  async waitFor(expression, label = expression, timeoutMs = 8000) {
    return waitFor(async () => {
      try {
        return await this.eval(expression);
      } catch {
        return false;
      }
    }, timeoutMs, label);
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
    const proto = HTMLSelectElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`field not found: ${selectorExpr}`);
}

function readTrace(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-thinking-e2e-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  const tracePath = path.join(rootDir, 'chat-trace.jsonl');
  fs.mkdirSync(path.join(ws, 'math'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\n', 'utf8');

  let sidecar = null;
  let staticServer = null;
  let chrome = null;
  let exitCode = 0;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath });
    const rpc = rpcClient(sidecar.port, sidecar.token);
    await rpc.ok('workspace.use', { path: ws, confirm: true });
    await rpc.ok('config.update', { provider: 'deepseek', model: 'deepseek-flash' });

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
      `document.querySelector('.shell-model')?.textContent?.includes('deepseek/deepseek-flash')`,
      'config loaded in shell',
    );
    await clickSelector(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '设置')`);
    await page.waitFor(`Boolean(document.getElementById('settings-thinking-level'))`, 'thinking select');

    const modalState = await page.eval(`(() => {
      const select = document.getElementById('settings-thinking-level');
      const label = [...document.querySelectorAll('.ws-label')].find((el) => el.textContent.trim() === '思考等级');
      const hint = [...document.querySelectorAll('.ws-hint')].map((el) => el.textContent.trim()).join(' ');
      return {
        values: [...select.options].map((o) => o.value),
        labels: [...select.options].map((o) => o.textContent.trim()),
        selected: select.value,
        hasLabel: Boolean(label),
        hint,
      };
    })()`);
    check(
      'e2e-settings-thinking-control',
      modalState.hasLabel &&
        modalState.values.join(',') === 'off,minimal,low,medium,high,xhigh,max' &&
        modalState.labels.join('|') ===
          '关（off）|最低（minimal）|低（low）|中（medium）|高（high）|超高（xhigh）|最高（max）' &&
        modalState.selected === 'medium' &&
        modalState.hint.includes('当前：中（medium）') &&
        modalState.hint.includes('下一次聊天运行'),
      `values=${modalState.values.join(',')} selected=${modalState.selected}`,
    );

    await setField(page, `document.getElementById('settings-thinking-level')`, 'low');
    await clickSelector(
      page,
      `[...document.querySelectorAll('.ws-actions button')].find((b) => b.textContent.trim() === '保存')`,
    );
    await waitFor(async () => {
      const cfg = await rpc.ok('config.get');
      return cfg.thinking_level === 'low';
    }, 5000, 'config thinking_level low');
    const disk = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
    await page.waitFor(`!document.querySelector('.ws-overlay')`, 'settings closed');
    check(
      'e2e-settings-save-persist',
      disk.thinking_level === 'low',
      `disk=${disk.thinking_level}`,
    );

    // Reopen: control reflects saved config.
    await clickSelector(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '设置')`);
    await page.waitFor(`Boolean(document.getElementById('settings-thinking-level'))`, 'thinking select reopen');
    const reopened = await page.eval(`document.getElementById('settings-thinking-level').value`);
    await clickSelector(
      page,
      `[...document.querySelectorAll('.ws-actions button')].find((b) => b.textContent.trim() === '取消')`,
    );
    check('e2e-settings-reopen-value', reopened === 'low', `value=${reopened}`);

    // The modal's provider/model selects only list builtin providers; restore the faux test provider
    // and verify the saved level survives an unrelated config.update.
    await rpc.ok('config.update', { provider: 'faux', model: 'faux-1' });
    const cfgBeforeRun = await rpc.ok('config.get', {});
    check('e2e-settings-thinking-survives-update', cfgBeforeRun.thinking_level === 'low', `value=${cfgBeforeRun.thinking_level}`);

    // Saved level takes effect on the next chat run (via real sidecar + faux trace).
    await rpc.ok('chat.run', { message: 'THINK_E2E' });
    await waitFor(() => readTrace(tracePath).some((entry) => entry.userText === 'THINK_E2E'), 8000, 'THINK_E2E trace');
    const reasoning = readTrace(tracePath)
      .filter((entry) => entry.userText === 'THINK_E2E')
      .map((entry) => entry.reasoning);
    const history = await waitFor(async () => {
      const res = await rpc.ok('chat.history', {});
      const text = res.messages
        .flatMap((message) => message.blocks ?? [])
        .map((block) => block.text ?? '')
        .join('');
      return text.includes('MVP1 faux reply: THINK_E2E') ? res : null;
    }, 8000, 'THINK_E2E history');
    check(
      'e2e-thinking-effective-next-run',
      reasoning.length > 0 && reasoning.every((value) => value === 'low') && history.messages.length > 0,
      `reasoning=${reasoning.join(',')}`,
    );
  } catch (e) {
    failures.push(`unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`FAIL unexpected — ${e instanceof Error ? e.message : String(e)}`);
    exitCode = 1;
  } finally {
    if (chrome) await chrome.stop().catch(() => {});
    if (staticServer) {
      await new Promise((resolve) => staticServer.close(() => resolve()));
    }
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    if (sidecar) await sidecar.stop().catch(() => {});
    if (process.env.THINKING_E2E_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.log(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nAll thinking e2e checks passed.');
  process.exit(exitCode);
}

await main();
