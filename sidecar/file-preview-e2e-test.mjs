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
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`field not found: ${selectorExpr}`);
}

const clickButtonByText = (page, root, text) =>
  clickSelector(
    page,
    `[...${root}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`,
  );

const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'unsafe-inline'";

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-file-preview-e2e-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(path.join(ws, 'math'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'notes.md'), '# 标题\n\n内容 **加粗**\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'vanishing.md'), '# 临时\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'plain.txt'), 'plain text\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'STRUCTURE.md'), '# 结构\n\n只读内容\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'demo.html'),
    '<!doctype html>\n<html><body><h1 id="hi">HTML 预览</h1><script>\n' +
      "parent.postMessage({sparkelPreview:'ran'}, '*');\n" +
      "fetch('http://127.0.0.1:1/').then(() => parent.postMessage({sparkelPreview:'fetched'}, '*')).catch(() => parent.postMessage({sparkelPreview:'blocked'}, '*'));\n" +
      '</script></body></html>\n',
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
    await page.waitFor(`Boolean(document.querySelector('.sidebar-file[title="notes.md"]'))`, 'file tree loaded');

    // ---------- markdown default preview, toggle, live content, save ----------
    await clickSelector(page, `document.querySelector('.sidebar-file[title="notes.md"]')`);
    await page.waitFor(`Boolean(document.querySelector('.file-md .chat-md h1'))`, 'markdown preview rendered');
    const mdDefault = await page.eval(`(() => ({
      heading: document.querySelector('.file-md .chat-md h1')?.textContent,
      strong: document.querySelector('.file-md .chat-md strong')?.textContent,
      hasEditor: Boolean(document.querySelector('.file-editor')),
      toggleLabels: [...document.querySelectorAll('.file-mode-toggle button')].map((b) => b.textContent.trim()),
      active: document.querySelector('.file-mode-toggle button[aria-pressed="true"]')?.textContent.trim(),
    }))()`);
    check(
      'e2e-md-default-preview',
      mdDefault.heading === '标题' &&
        mdDefault.strong === '加粗' &&
        !mdDefault.hasEditor &&
        mdDefault.toggleLabels.join('/') === '预览/源码' &&
        mdDefault.active === '预览',
      JSON.stringify(mdDefault),
    );

    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '源码');
    await page.waitFor(`Boolean(document.querySelector('.file-editor'))`, 'markdown source editor');
    const sourceValue = await page.eval(`document.querySelector('.file-editor').value`);
    await page.waitFor(`!document.querySelector('.file-md')`, 'markdown preview hidden in source mode');
    check('e2e-md-source-toggle', sourceValue.includes('# 标题'), `source=${JSON.stringify(sourceValue)}`);

    await setField(page, `document.querySelector('.file-editor')`, '# 改后标题\n\n新内容\n');
    await page.waitFor(`document.querySelector('.file-dirty')?.textContent.includes('未保存')`, 'dirty after edit');
    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '预览');
    await page.waitFor(`document.querySelector('.file-md .chat-md h1')?.textContent === '改后标题'`, 'preview reflects edit');
    const livePreview = await page.eval(`({
      heading: document.querySelector('.file-md .chat-md h1')?.textContent,
      dirty: Boolean(document.querySelector('.file-dirty')),
    })`);
    check('e2e-md-preview-live-content', livePreview.heading === '改后标题' && livePreview.dirty, JSON.stringify(livePreview));

    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '源码');
    await page.waitFor(`Boolean(document.querySelector('.file-editor'))`, 'source editor for save');
    await clickButtonByText(page, `document.querySelector('.file-actions')`, '保存');
    await page.waitFor(`document.querySelector('.file-notice')?.textContent.includes('已保存')`, 'save notice');
    const savedMd = fs.readFileSync(path.join(ws, 'notes.md'), 'utf8');
    const afterSave = await page.eval(`({
      notice: document.querySelector('.file-notice')?.textContent,
      dirty: Boolean(document.querySelector('.file-dirty')),
      editor: document.querySelector('.file-editor')?.value,
    })`);
    check(
      'e2e-md-source-save',
      savedMd === '# 改后标题\n\n新内容\n' && afterSave.editor === savedMd && !afterSave.dirty,
      JSON.stringify({ savedMd, afterSave }),
    );

    // ---------- html default iframe preview with sandbox + CSP ----------
    await page.eval(`(() => {
      window.__previewMsgs = [];
      window.addEventListener('message', (e) => {
        if (e.data && typeof e.data === 'object' && 'sparkelPreview' in e.data) {
          window.__previewMsgs.push(e.data.sparkelPreview);
        }
      });
      return true;
    })()`);
    await clickSelector(page, `document.querySelector('.sidebar-file[title="demo.html"]')`);
    await page.waitFor(`Boolean(document.querySelector('.file-html-frame'))`, 'html iframe preview');
    const htmlState = await page.eval(`(() => {
      const frame = document.querySelector('.file-html-frame');
      const srcdoc = frame?.getAttribute('srcdoc') ?? '';
      return {
        sandbox: frame?.getAttribute('sandbox'),
        srcdoc,
        hasEditor: Boolean(document.querySelector('.file-editor')),
        active: document.querySelector('.file-mode-toggle button[aria-pressed="true"]')?.textContent.trim(),
        srcdocTitle: frame?.getAttribute('title'),
      };
    })()`);
    const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_CSP}">`;
    const doctypeIdx = htmlState.srcdoc.indexOf('<!doctype html>');
    const metaIdx = htmlState.srcdoc.indexOf(meta);
    const contentIdx = htmlState.srcdoc.indexOf('<h1 id="hi">');
    check(
      'e2e-html-iframe-sandbox-csp',
      htmlState.sandbox === 'allow-scripts' &&
        !htmlState.hasEditor &&
        htmlState.active === '预览' &&
        doctypeIdx === 0 &&
        metaIdx > doctypeIdx &&
        metaIdx < contentIdx &&
        htmlState.srcdoc.includes('HTML 预览'),
      JSON.stringify({ sandbox: htmlState.sandbox, hasEditor: htmlState.hasEditor, active: htmlState.active, doctypeIdx, metaIdx, contentIdx }),
    );

    await page.waitFor(
      `window.__previewMsgs.includes('ran') && window.__previewMsgs.includes('blocked')`,
      'html preview script ran and fetch blocked',
      8000,
    );
    const msgs = await page.eval(`window.__previewMsgs`);
    check(
      'e2e-html-iframe-csp-enforced',
      msgs.includes('ran') && msgs.includes('blocked') && !msgs.includes('fetched'),
      JSON.stringify(msgs),
    );

    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '源码');
    await page.waitFor(`document.querySelector('.file-editor')?.value.includes('<h1 id="hi">')`, 'html source editor');
    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '预览');
    await page.waitFor(`Boolean(document.querySelector('.file-html-frame'))`, 'html preview restored');
    check('e2e-html-source-toggle', true);

    // ---------- non-preview type unchanged ----------
    await clickSelector(page, `document.querySelector('.sidebar-file[title="plain.txt"]')`);
    await page.waitFor(`document.querySelector('.file-editor')?.value === 'plain text\\n'`, 'plain text editor');
    const plainState = await page.eval(`({
      toggle: Boolean(document.querySelector('.file-mode-toggle')),
      md: Boolean(document.querySelector('.file-md')),
      html: Boolean(document.querySelector('.file-html-frame')),
      editor: Boolean(document.querySelector('.file-editor')),
    })`);
    check(
      'e2e-other-file-unchanged',
      !plainState.toggle && !plainState.md && !plainState.html && plainState.editor,
      JSON.stringify(plainState),
    );

    // ---------- Ctrl+S save shortcut, dirty back guard, beforeunload warning ----------
    await setField(page, `document.querySelector('.file-editor')`, 'ctrl+s saved\n');
    await page.waitFor(`document.querySelector('.file-dirty')?.textContent.includes('未保存')`, 'dirty before ctrl+s');
    await sleep(60);
    const ctrlSPrevented = await page.eval(`(() => {
      const ev = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
      document.querySelector('.file-editor').dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`);
    await page.waitFor(`document.querySelector('.file-notice')?.textContent.includes('已保存')`, 'ctrl+s save notice');
    const ctrlSSaved = fs.readFileSync(path.join(ws, 'plain.txt'), 'utf8');
    const ctrlSState = await page.eval(`({
      notice: document.querySelector('.file-notice')?.textContent,
      dirty: Boolean(document.querySelector('.file-dirty')),
      editor: document.querySelector('.file-editor')?.value,
    })`);
    check(
      'e2e-ctrl-s-save',
      ctrlSPrevented && ctrlSSaved === 'ctrl+s saved\n' && !ctrlSState.dirty && ctrlSState.editor === ctrlSSaved,
      JSON.stringify({ ctrlSPrevented, ctrlSSaved, ctrlSState }),
    );

    await setField(page, `document.querySelector('.file-editor')`, '未保存返回测试\n');
    await page.waitFor(`Boolean(document.querySelector('.file-dirty'))`, 'dirty before back');
    await sleep(60);
    const unloadPrevented = await page.eval(`(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      window.__confirmMsgs = [];
      window.__origConfirm = window.confirm;
      window.confirm = (msg) => { window.__confirmMsgs.push(msg); return false; };
      return ev.defaultPrevented;
    })()`);
    await clickButtonByText(page, `document.querySelector('.file-head')`, '返回面板');
    await sleep(80);
    const stayState = await page.eval(`({
      viewPresent: Boolean(document.querySelector('.file-view')),
      editor: document.querySelector('.file-editor')?.value,
      dirty: Boolean(document.querySelector('.file-dirty')),
      confirmMsgs: window.__confirmMsgs,
    })`);
    check(
      'e2e-dirty-back-guard',
      unloadPrevented &&
        stayState.viewPresent &&
        stayState.editor === '未保存返回测试\n' &&
        stayState.dirty &&
        stayState.confirmMsgs.some((m) => m.includes('未保存')),
      JSON.stringify({ unloadPrevented, stayState }),
    );

    await page.eval(`(() => { window.confirm = () => true; return true; })()`);
    await clickButtonByText(page, `document.querySelector('.file-head')`, '返回面板');
    await page.waitFor(`!document.querySelector('.file-view')`, 'file view closed after confirming back');
    await page.eval(`(() => { window.confirm = window.__origConfirm; return true; })()`);
    check('e2e-dirty-back-confirm-leaves', true);

    // ---------- read-only markdown default preview + source read-only ----------
    await clickSelector(page, `document.querySelector('.sidebar-dir[title="math"]')`);
    await page.waitFor(`Boolean(document.querySelector('.sidebar-file[title="math/STRUCTURE.md"]'))`, 'subject file listed');
    await clickSelector(page, `document.querySelector('.sidebar-file[title="math/STRUCTURE.md"]')`);
    await page.waitFor(`document.querySelector('.file-md .chat-md h1')?.textContent === '结构'`, 'readonly md preview');
    await clickButtonByText(page, `document.querySelector('.file-mode-toggle')`, '源码');
    await page.waitFor(`Boolean(document.querySelector('.file-content'))`, 'readonly md source view');
    const roState = await page.eval(`({
      heading: document.querySelector('.file-md .chat-md h1')?.textContent ?? null,
      content: document.querySelector('.file-content')?.textContent,
      hasEditor: Boolean(document.querySelector('.file-editor')),
    })`);
    check(
      'e2e-readonly-md-preview-source',
      roState.heading === null && roState.content.includes('# 结构') && !roState.hasEditor && roState.content.includes('只读内容'),
      JSON.stringify(roState),
    );

    // ---------- missing file stays in editor without toggle ----------
    await clickSelector(page, `document.querySelector('.sidebar-file[title="vanishing.md"]')`);
    await page.waitFor(`Boolean(document.querySelector('.file-md .chat-md h1'))`, 'vanishing md preview');
    fs.rmSync(path.join(ws, 'vanishing.md'));
    await clickButtonByText(page, `document.querySelector('.file-actions')`, '重新载入');
    await page.waitFor(`Boolean(document.querySelector('.file-notice')?.textContent.includes('文件尚不存在'))`, 'missing notice');
    const missingState = await page.eval(`({
      editor: Boolean(document.querySelector('.file-editor')),
      toggle: Boolean(document.querySelector('.file-mode-toggle')),
      md: Boolean(document.querySelector('.file-md')),
      notice: document.querySelector('.file-notice')?.textContent,
    })`);
    check(
      'e2e-missing-file-editor-default',
      missingState.editor && !missingState.toggle && !missingState.md && missingState.notice.includes('vanishing.md'),
      JSON.stringify(missingState),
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
    if (process.env.FILE_PREVIEW_E2E_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.log(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nAll file preview e2e checks passed.');
}

await main();
