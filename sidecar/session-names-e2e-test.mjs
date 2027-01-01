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
      if (process.env.SESSION_NAMES_E2E_DEBUG) process.stderr.write(chunk);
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

  async pressKey(key, code, keyCode) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      ...(key === 'Enter' ? { text: '\r' } : {}),
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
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

async function waitChatIdle(page) {
  await page.waitFor(`document.querySelector('.shell-run-label')?.textContent === '空闲'`, 'chat idle');
}

const SELECTED_TITLE = `(document.querySelector('.chat-session-select')?.selectedOptions?.[0]?.textContent?.trim() ?? '')`;

async function renameViaUi(page, title, useEnter = true) {
  await page.waitFor(
    `Boolean(document.querySelector('.chat-rename-btn')) && !document.querySelector('.chat-rename-btn').disabled`,
    'rename button enabled',
  );
  await clickSelector(page, `document.querySelector('.chat-rename-btn')`);
  await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'rename input open');
  await setField(page, `document.querySelector('.chat-rename-input')`, title);
  if (useEnter) {
    await page.eval(`document.querySelector('.chat-rename-input').focus()`);
    await page.pressKey('Enter', 'Enter', 13);
  } else {
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
  }
  await page.waitFor(`!document.querySelector('.chat-rename-input')`, 'rename input closed');
}

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-session-names-e2e-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\n', 'utf8');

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
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 1 && ${SELECTED_TITLE} === '默认会话'`,
      'default session loaded',
    );

    // ---------- open rename prefilled + accessibility ----------
    await page.waitFor(`!document.querySelector('.chat-rename-btn').disabled`, 'rename button enabled');
    const btnLabel = await page.eval(`document.querySelector('.chat-rename-btn')?.getAttribute('aria-label')`);
    await clickSelector(page, `document.querySelector('.chat-rename-btn')`);
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'rename input open');
    const openState = await page.eval(`(() => {
      const input = document.querySelector('.chat-rename-input');
      return {
        value: input?.value,
        ariaLabel: input?.getAttribute('aria-label'),
        focused: document.activeElement === input,
        btnLabel: ${JSON.stringify(btnLabel)},
      };
    })()`);
    check(
      'e2e-rename-open-prefill',
      openState.value === '默认会话' &&
        openState.ariaLabel === '会话名称' &&
        openState.focused === true &&
        openState.btnLabel === '重命名当前会话',
      JSON.stringify(openState),
    );

    // ---------- invalid input inline errors ----------
    await setField(page, `document.querySelector('.chat-rename-input')`, '   ');
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
    await page.waitFor(
      `document.querySelector('.chat-rename-error')?.textContent?.includes('标题不能为空')`,
      'empty title error',
    );
    const afterEmpty = await page.eval(`({
      error: document.querySelector('.chat-rename-error')?.textContent,
      invalid: document.querySelector('.chat-rename-input')?.getAttribute('aria-invalid'),
      selected: ${SELECTED_TITLE},
    })`);
    await setField(page, `document.querySelector('.chat-rename-input')`, 'x'.repeat(81));
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="submit"]')`);
    await page.waitFor(
      `document.querySelector('.chat-rename-error')?.textContent?.includes('标题不能超过 80 个字符')`,
      'long title error',
    );
    const afterLong = await page.eval(`({
      error: document.querySelector('.chat-rename-error')?.textContent,
      selected: ${SELECTED_TITLE},
    })`);
    check(
      'e2e-rename-invalid-inline',
      afterEmpty.error?.includes('标题不能为空') &&
        afterEmpty.invalid === 'true' &&
        afterEmpty.selected === '默认会话' &&
        afterLong.error?.includes('标题不能超过 80 个字符') &&
        afterLong.selected === '默认会话',
      `empty=${afterEmpty.error} long=${afterLong.error}`,
    );

    // ---------- Enter key saves; dropdown updates; sidecar persists user source ----------
    await setField(page, `document.querySelector('.chat-rename-input')`, '概率论复习');
    await page.eval(`document.querySelector('.chat-rename-input').focus()`);
    await page.pressKey('Enter', 'Enter', 13);
    await page.waitFor(
      `!document.querySelector('.chat-rename-input') && ${SELECTED_TITLE} === '概率论复习'`,
      'title saved via Enter',
    );
    const list1 = await rpc.ok('chat.sessions.list', {});
    const firstConvId = list1.active_conversation_id;
    const firstSession = list1.sessions.find((s) => s.conversation_id === firstConvId);
    check(
      'e2e-rename-enter-save',
      firstSession?.title === '概率论复习' && firstSession?.title_source === 'user',
      `title=${firstSession?.title}/${firstSession?.title_source}`,
    );

    // ---------- theme + font compatibility while editing ----------
    await clickSelector(page, `document.querySelector('.chat-rename-btn')`);
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'rename input reopen');
    await clickSelector(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '浅色')`);
    await page.waitFor(`document.documentElement.dataset.theme === 'latte'`, 'latte theme');
    const themeState = await page.eval(`(() => {
      const input = document.querySelector('.chat-rename-input');
      const btn = document.querySelector('.chat-rename-form button[type="submit"]');
      const ir = input.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const style = getComputedStyle(input);
      return {
        theme: document.documentElement.dataset.theme,
        inputVisible: ir.width > 0 && ir.height > 0,
        buttonVisible: br.width > 0 && br.height > 0,
        color: style.color,
        background: style.backgroundColor,
      };
    })()`);
    await clickSelector(page, `document.querySelector('.chat-rename-form button[type="button"]')`);
    await page.waitFor(`!document.querySelector('.chat-rename-input')`, 'rename cancelled');
    check(
      'e2e-rename-theme-visible',
      themeState.theme === 'latte' &&
        themeState.inputVisible &&
        themeState.buttonVisible &&
        themeState.color !== themeState.background,
      JSON.stringify(themeState),
    );
    await clickSelector(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '深色')`);
    await page.waitFor(`document.documentElement.dataset.theme === 'mocha'`, 'mocha theme restored');

    // ---------- Esc cancels without saving ----------
    await clickSelector(page, `document.querySelector('.chat-rename-btn')`);
    await page.waitFor(`Boolean(document.querySelector('.chat-rename-input'))`, 'rename input for Esc');
    await setField(page, `document.querySelector('.chat-rename-input')`, '不应保存');
    await page.eval(`document.querySelector('.chat-rename-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await page.waitFor(`!document.querySelector('.chat-rename-input')`, 'rename closed via Esc');
    const afterEsc = await page.eval(SELECTED_TITLE);
    const listEsc = await rpc.ok('chat.sessions.list', {});
    check(
      'e2e-rename-esc-cancel',
      afterEsc === '概率论复习' &&
        listEsc.sessions.find((s) => s.conversation_id === firstConvId)?.title === '概率论复习',
      `selected=${afterEsc}`,
    );

    // ---------- reload keeps title ----------
    await page.send('Page.reload');
    await page.waitFor(`document.querySelectorAll('.shell-page-tab').length === 3`, 'shell tabs after reload');
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 1 && ${SELECTED_TITLE} === '概率论复习'`,
      'title persisted after reload',
    );
    check('e2e-rename-reload-persist', true, 'title=概率论复习');

    // ---------- multi-session switch + rename via button ----------
    await clickSelector(page, `[...document.querySelectorAll('.chat-head button')].find((b) => b.textContent.trim() === '新建会话')`);
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 2 && ${SELECTED_TITLE} === '会话 2'`,
      'second session created',
    );
    const list2 = await rpc.ok('chat.sessions.list', {});
    const secondConvId = list2.active_conversation_id;
    await renameViaUi(page, '第二个会话', false);
    await page.waitFor(`${SELECTED_TITLE} === '第二个会话'`, 'second session renamed');
    await setField(page, `document.querySelector('.chat-session-select')`, firstConvId);
    await page.waitFor(
      `document.querySelector('.chat-session-select').value === ${JSON.stringify(String(firstConvId))} && ${SELECTED_TITLE} === '概率论复习'`,
      'switched back to first session',
    );
    await setField(page, `document.querySelector('.chat-session-select')`, secondConvId);
    await page.waitFor(`${SELECTED_TITLE} === '第二个会话'`, 'switched to second session');
    const options = await page.eval(
      `[...document.querySelectorAll('.chat-session-select option')].map((o) => o.textContent.trim())`,
    );
    check(
      'e2e-multi-session-titles',
      options.includes('概率论复习') && options.includes('第二个会话') && options.length === 2,
      `options=${options.join('|')}`,
    );

    // ---------- new default session auto-named after first run, SSE updates dropdown ----------
    await clickSelector(page, `[...document.querySelectorAll('.chat-head button')].find((b) => b.textContent.trim() === '新建会话')`);
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 3 && ${SELECTED_TITLE} === '会话 3'`,
      'third session created',
    );
    await setField(page, `document.querySelector('.chat-input')`, 'E2E_AUTO_NAME');
    await clickSelector(page, `[...document.querySelectorAll('.chat-composer-actions button')].find((b) => b.textContent.trim() === '发送')`);
    await page.waitFor(
      `[...document.querySelectorAll('.chat-msg.chat-assistant')].some((el) => el.textContent.includes('MVP1 faux reply: E2E_AUTO_NAME'))`,
      'auto naming reply',
    );
    await waitChatIdle(page);
    await page.waitFor(`${SELECTED_TITLE} === '自动标题测试'`, 'auto title in dropdown');
    const autoList = await rpc.ok('chat.sessions.list', {});
    const autoSession = autoList.sessions.find((s) => s.conversation_id === autoList.active_conversation_id);
    check(
      'e2e-auto-title-sse',
      autoSession?.title === '自动标题测试' &&
        autoSession?.title_source === 'auto' &&
        autoSession?.conversation_id !== firstConvId &&
        autoSession?.conversation_id !== secondConvId,
      `title=${autoSession?.title}/${autoSession?.title_source}`,
    );

    // ---------- delete session: confirm cancel, inline error, active switch, last-session replacement ----------
    const thirdConvId = String(autoSession?.conversation_id ?? '');
    await page.eval(`(() => {
      window.__confirmCalls = [];
      window.__confirmResult = false;
      window.confirm = (msg) => { window.__confirmCalls.push(msg); return window.__confirmResult; };
      return true;
    })()`);
    await page.waitFor(
      `Boolean(document.querySelector('.chat-delete-btn')) && !document.querySelector('.chat-delete-btn').disabled`,
      'delete button enabled',
    );
    await clickSelector(page, `document.querySelector('.chat-delete-btn')`);
    await sleep(150);
    const afterDeleteCancel = await page.eval(`({
      confirmCalls: [...window.__confirmCalls],
      options: Array.from(document.querySelectorAll('.chat-session-select option')).map((o) => o.textContent.trim()),
      selected: document.querySelector('.chat-session-select')?.value ?? '',
    })`);
    check(
      'e2e-delete-confirm-cancel',
      afterDeleteCancel.confirmCalls.length === 1 &&
        afterDeleteCancel.confirmCalls[0] === '确认删除会话「自动标题测试」？此操作不可撤销。' &&
        afterDeleteCancel.options.length === 3 &&
        afterDeleteCancel.selected === thirdConvId,
      JSON.stringify(afterDeleteCancel),
    );

    await page.eval(`(() => {
      window.__confirmResult = true;
      window.__confirmCalls = [];
      window.__deleteBaseFetch = window.fetch;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/chat.sessions.delete')) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'E_CONFLICT', message: 'conversation is busy' } }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          });
        }
        return window.__deleteBaseFetch(...args);
      };
      return true;
    })()`);
    await clickSelector(page, `document.querySelector('.chat-delete-btn')`);
    await page.waitFor(
      `document.querySelector('.chat-session-error')?.textContent?.includes('删除会话失败：E_CONFLICT: conversation is busy')`,
      'delete error inline',
    );
    const afterDeleteError = await page.eval(`({
      options: Array.from(document.querySelectorAll('.chat-session-select option')).map((o) => o.textContent.trim()),
      selected: document.querySelector('.chat-session-select')?.value ?? '',
      deleteDisabled: document.querySelector('.chat-delete-btn')?.disabled === true,
    })`);
    await page.eval(`window.fetch = window.__deleteBaseFetch; true`);
    check(
      'e2e-delete-error-inline-keeps-session',
      afterDeleteError.options.length === 3 &&
        afterDeleteError.selected === thirdConvId &&
        afterDeleteError.deleteDisabled === false,
      JSON.stringify(afterDeleteError),
    );

    await page.eval(`window.__confirmCalls = []; true`);
    await clickSelector(page, `document.querySelector('.chat-delete-btn')`);
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 2 && document.querySelector('.chat-session-select')?.value === ${JSON.stringify(String(secondConvId))}`,
      'active session deleted and selection moved',
    );
    const afterDelete = await page.eval(`({
      confirmCalls: [...window.__confirmCalls],
      options: Array.from(document.querySelectorAll('.chat-session-select option')).map((o) => o.textContent.trim()),
      selected: document.querySelector('.chat-session-select')?.value ?? '',
      selectedTitle: ${SELECTED_TITLE},
      deleteDisabled: document.querySelector('.chat-delete-btn')?.disabled === true,
      error: document.querySelector('.chat-session-error')?.textContent ?? '',
    })`);
    const listAfterDelete = await rpc.ok('chat.sessions.list', {});
    check(
      'e2e-delete-active-session-preserves-others',
      afterDelete.confirmCalls.length === 1 &&
        afterDelete.confirmCalls[0] === '确认删除会话「自动标题测试」？此操作不可撤销。' &&
        afterDelete.options.length === 2 &&
        afterDelete.options.includes('概率论复习') &&
        afterDelete.options.includes('第二个会话') &&
        !afterDelete.options.includes('自动标题测试') &&
        afterDelete.selected === String(secondConvId) &&
        afterDelete.selectedTitle === '第二个会话' &&
        afterDelete.deleteDisabled === false &&
        afterDelete.error === '' &&
        listAfterDelete.sessions.length === 2 &&
        listAfterDelete.sessions.every((s) => String(s.conversation_id) !== thirdConvId) &&
        listAfterDelete.sessions.some((s) => String(s.conversation_id) === String(firstConvId)) &&
        listAfterDelete.sessions.some((s) => String(s.conversation_id) === String(secondConvId)) &&
        String(listAfterDelete.active_conversation_id) === String(secondConvId),
      JSON.stringify({ afterDelete, list: listAfterDelete }),
    );

    await page.send('Page.reload');
    await page.waitFor(`document.querySelectorAll('.shell-page-tab').length === 3`, 'shell tabs after delete reload');
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 2 && ${SELECTED_TITLE} === '第二个会话'`,
      'deleted session stayed gone after reload',
    );
    check('e2e-delete-reload-persist', true, 'sessions=2');

    await page.eval(`window.confirm = () => true; true`);
    await page.waitFor(
      `Boolean(document.querySelector('.chat-delete-btn')) && !document.querySelector('.chat-delete-btn').disabled`,
      'delete button enabled after reload',
    );
    await clickSelector(page, `document.querySelector('.chat-delete-btn')`);
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 1 && ${SELECTED_TITLE} === '概率论复习'`,
      'second-to-last session deleted',
    );
    await page.waitFor(
      `!document.querySelector('.chat-delete-btn').disabled`,
      'delete button enabled for last session',
    );
    await clickSelector(page, `document.querySelector('.chat-delete-btn')`);
    await page.waitFor(
      `document.querySelectorAll('.chat-session-select option').length === 1 && ${SELECTED_TITLE} === '会话 1' && document.querySelector('.chat-session-select')?.value !== ${JSON.stringify(String(firstConvId))}`,
      'last session replaced by fresh default session',
    );
    const afterDeleteLast = await page.eval(`({
      options: Array.from(document.querySelectorAll('.chat-session-select option')).map((o) => o.textContent.trim()),
      selected: document.querySelector('.chat-session-select')?.value ?? '',
      selectedTitle: ${SELECTED_TITLE},
      error: document.querySelector('.chat-session-error')?.textContent ?? '',
      head: Boolean(document.querySelector('.chat-head')),
    })`);
    const listAfterDeleteLast = await rpc.ok('chat.sessions.list', {});
    check(
      'e2e-delete-last-session-auto-replacement',
      afterDeleteLast.options.length === 1 &&
        afterDeleteLast.options[0] === '会话 1' &&
        afterDeleteLast.selectedTitle === '会话 1' &&
        afterDeleteLast.selected !== String(firstConvId) &&
        afterDeleteLast.selected === String(listAfterDeleteLast.active_conversation_id) &&
        afterDeleteLast.error === '' &&
        afterDeleteLast.head === true &&
        listAfterDeleteLast.sessions.length === 1 &&
        listAfterDeleteLast.sessions[0].title === '会话 1',
      JSON.stringify({ afterDeleteLast, list: listAfterDeleteLast }),
    );
  } catch (e) {
    failures.push(`unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`FAIL unexpected — ${e instanceof Error ? e.message : String(e)}`);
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
    if (process.env.SESSION_NAMES_E2E_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.log(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nAll session names e2e checks passed.');
}

await main();
