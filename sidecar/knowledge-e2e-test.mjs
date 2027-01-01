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

async function waitFor(predicate, timeoutMs = 15000, label = 'condition') {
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
      if (process.env.KNOWLEDGE_E2E_DEBUG) process.stderr.write(chunk);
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

  async waitFor(expression, label = expression, timeoutMs = 15000) {
    return waitFor(async () => {
      try {
        return await this.eval(expression);
      } catch {
        return false;
      }
    }, timeoutMs, label);
  }

  async mouseMove(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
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

async function nextPaint(page) {
  await page.eval(
    'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
  );
}

async function clickSelector(page, selectorExpr) {
  await page.waitFor(`Boolean(${selectorExpr})`, `click target ${selectorExpr}`);
  const ok = await page.eval(
    `(() => { const el = ${selectorExpr}; if (!el) return false; el.scrollIntoView({ block: 'center', inline: 'center' }); el.click(); return true; })()`,
  );
  if (!ok) throw new Error(`click target not found: ${selectorExpr}`);
}

async function pressKey(page, key) {
  const info = {
    Enter: { code: 'Enter', vk: 13, text: '\r' },
    ' ': { code: 'Space', vk: 32, text: ' ' },
  }[key];
  if (!info) throw new Error(`unsupported key: ${key}`);
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code: info.code,
    text: info.text,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code: info.code,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
  });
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

async function centerOf(page, selectorExpr) {
  let previous = null;
  return await waitFor(async () => {
    const found = await page.eval(`(() => {
      const el = ${selectorExpr};
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      return true;
    })()`);
    if (!found) {
      previous = null;
      return null;
    }
    await nextPaint(page);
    const rect = await page.eval(`(() => {
      const el = ${selectorExpr};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight };
    })()`);
    if (
      !rect ||
      rect.w <= 0 ||
      rect.h <= 0 ||
      rect.x < 0 ||
      rect.y < 0 ||
      rect.x > rect.vw ||
      rect.y > rect.vh
    ) {
      previous = null;
      return null;
    }
    if (previous && previous.x === rect.x && previous.y === rect.y && previous.w === rect.w && previous.h === rect.h) {
      return rect;
    }
    previous = rect;
    return null;
  }, 10000, `element stable bounding box: ${selectorExpr}`);
}

async function domState(page) {
  try {
    return await page.eval(`(() => ({
      url: location.href,
      activeTab: document.querySelector('.shell-page-tab[aria-selected="true"]')?.id ?? null,
      subject: document.querySelector('select[aria-label="当前科目"]')?.value ?? null,
      knowledgeItems: document.querySelectorAll('.knowledge-item').length,
      knowledgeCount: document.querySelector('[data-testid="knowledge-count"]')?.textContent ?? null,
      detailSelected: document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id') ?? null,
      runLabel: document.querySelector('.shell-run-label')?.textContent ?? null,
      viewSwitch: [...document.querySelectorAll('.knowledge-view-switch button')]
        .map((b) => ({ text: b.textContent.trim(), selected: b.getAttribute('aria-selected') })),
      text: (document.body?.innerText ?? '').slice(0, 700),
    }))()`);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function clickNode(page, key) {
  const c = await centerOf(page, `document.querySelector('[data-node-key="${key}"] circle')`);
  await page.clickAt(c.x, c.y);
}

async function hoverNode(page, selectorExpr) {
  const c = await centerOf(page, selectorExpr);
  await page.mouseMove(c.x, c.y);
}

async function waitChatIdle(page) {
  await page.waitFor(`document.querySelector('.shell-run-label')?.textContent === '空闲'`, 'chat idle');
}

async function clickTab(page, tabId) {
  await clickSelector(page, `document.getElementById(${JSON.stringify(tabId)})`);
  await page.waitFor(
    `document.getElementById(${JSON.stringify(tabId)})?.getAttribute('aria-selected') === 'true'`,
    `${tabId} active`,
  );
}

const MATH_LINES = [
  JSON.stringify({
    id: 'k1',
    statement: '导数是瞬时变化率',
    detail: 'math/notes/derivative.md',
    panel: 'math/derivative.html',
    tags: ['微积分'],
    path: ['微积分', '导数'],
    links: [
      { to: 'k2', type: 'related' },
      { to: 'ghost', type: 'prereq' },
    ],
  }),
  JSON.stringify({
    id: 'k2',
    statement: '极限描述趋近行为',
    tags: ['微积分'],
    path: ['微积分'],
    links: [{ to: 'k1', type: 'contrast' }],
  }),
  JSON.stringify({ id: 'k3', statement: '孤立知识点', tags: ['代数'], path: ['代数'], parent: 'k2' }),
];

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  if (!fs.existsSync(CHROME)) {
    throw new Error(`headless Chromium not found at ${CHROME}; set CHROME_BIN`);
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-knowledge-e2e-'));
  let sidecar = null;
  let staticServer = null;
  let chrome = null;
  let page = null;
  let exitCode = 0;
  try {
    const appdata = path.join(rootDir, 'appdata');
    const ws = path.join(rootDir, 'ws');
    for (const d of ['math/notes', 'bio', 'chem']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\nE2E\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\nE2E\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\nE2E\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'math', 'KNOWLEDGE.jsonl'), `${MATH_LINES.join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'math', 'notes', 'derivative.md'), '# 导数解释\nDETAIL_MARKER_导数是变化率\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'math', 'derivative.html'),
      '<!doctype html><html><body>PANEL_MARKER_导数展示</body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'math', 'aaa.html'),
      '<!doctype html><html><body>PANEL_OTHER_aaa</body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'bio', 'KNOWLEDGE.jsonl'),
      `${JSON.stringify({ id: 'b1', statement: '生物一', links: [{ to: 'b2', type: 'part_of' }] })}\n${JSON.stringify({ id: 'b2', statement: '生物二', links: [{ to: 'b1', type: 'related' }] })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'KNOWLEDGE.jsonl'),
      `${JSON.stringify({ id: 'root1', statement: '根知识点', links: [{ to: 'missing-root' }], tags: ['根'] })}\n`,
      'utf8',
    );

    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
    const rpc = rpcClient(sidecar.port, sidecar.token);
    await rpc.ok('workspace.use', { path: ws, confirm: true });
    await rpc.ok('config.update', { provider: 'faux', model: 'faux-1' });

    const staticInfo = await startStaticServer();
    staticServer = staticInfo.server;
    chrome = await launchChrome(path.join(rootDir, 'chrome-profile'));
    page = chrome.page;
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
    const tabTexts = await page.eval(
      `[...document.querySelectorAll('.shell-page-tab')].map((el) => el.textContent.trim())`,
    );
    check('e2e-third-tab', tabTexts.join('|') === '面板|聊天|知识点', `tabs=${tabTexts.join('|')}`);

    // select subject math
    await page.waitFor(
      `[...document.querySelectorAll('select[aria-label="当前科目"] option')].some((o) => o.value === 'math')`,
      'subjects loaded',
    );
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, 'math');
    await page.waitFor(
      `document.querySelector('select[aria-label="当前科目"]')?.value === 'math'`,
      'subject math selected',
    );

    // ---------- list view ----------
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'knowledge rows 3');
    const statements = await page.eval(
      `[...document.querySelectorAll('.knowledge-item .knowledge-statement')].map((el) => el.textContent)`,
    );
    const groupTitle = await page.eval(`document.querySelector('.knowledge-group-title')?.textContent`);
    const groupFile = await page.eval(`document.querySelector('.knowledge-group-file')?.textContent`);
    check(
      'e2e-list-subject',
      statements.join('|') === '导数是瞬时变化率|极限描述趋近行为|孤立知识点' &&
        groupTitle === 'math' &&
        groupFile === 'math/KNOWLEDGE.jsonl',
      `statements=${statements.join('|')} group=${groupTitle}/${groupFile}`,
    );

    // ---------- default tree view: categories + parent children ----------
    const treeInfo = await page.eval(`(() => {
      const daoCat = document.querySelector('.knowledge-cat[data-cat-path="微积分/导数"]');
      return {
        hasTree: Boolean(document.querySelector('[data-testid="knowledge-tree"]')),
        viewSelected: [...document.querySelectorAll('.knowledge-view-switch button')]
          .find((b) => b.getAttribute('aria-selected') === 'true')?.textContent.trim(),
        cats: [...document.querySelectorAll('.knowledge-cat')].map((el) => ({
          path: el.getAttribute('data-cat-path'),
          expanded: el.getAttribute('aria-expanded'),
        })),
        k1UnderDao: Boolean(daoCat?.closest('.knowledge-tree-cat')?.querySelector('[data-knowledge-id="k1"]')),
        k3UnderK2: Boolean(
          document.querySelector('[data-knowledge-id="k2"]')?.closest('.knowledge-tree-node')
            ?.querySelector('.knowledge-tree-children [data-knowledge-id="k3"]'),
        ),
        tk3: document.querySelectorAll('.knowledge-toggle[data-toggle-key="math::k3"]').length,
      };
    })()`);
    check(
      'e2e-tree-default',
      treeInfo.hasTree &&
        treeInfo.viewSelected === '树' &&
        treeInfo.cats.map((c) => c.path).join('|') === '微积分|微积分/导数' &&
        treeInfo.cats.every((c) => c.expanded === 'true') &&
        treeInfo.k1UnderDao &&
        treeInfo.k3UnderK2 &&
        treeInfo.tk3 === 0,
      JSON.stringify(treeInfo),
    );

    // expand / collapse via click
    await clickSelector(page, `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')`);
    await page.waitFor(
      `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded') === 'false' &&
       document.querySelectorAll('.knowledge-item').length === 0`,
      'collapse root category hides all items',
    );
    await clickSelector(page, `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')`);
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'expand root category');
    await clickSelector(page, `document.querySelector('.knowledge-toggle[data-toggle-key="math::k2"]')`);
    await page.waitFor(
      `document.querySelector('.knowledge-toggle[data-toggle-key="math::k2"]')?.getAttribute('aria-expanded') === 'false' &&
       document.querySelectorAll('.knowledge-item').length === 2 &&
       !document.querySelector('[data-knowledge-id="k3"]')`,
      'collapse parent knowledge hides child',
    );
    await clickSelector(page, `document.querySelector('.knowledge-toggle[data-toggle-key="math::k2"]')`);
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'expand parent knowledge');

    // keyboard Enter / Space toggles
    await page.eval(`document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.focus()`);
    await pressKey(page, 'Enter');
    await page.waitFor(
      `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded') === 'false'`,
      'Enter collapses category',
    );
    await pressKey(page, ' ');
    await page.waitFor(
      `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded') === 'true' &&
       document.querySelectorAll('.knowledge-item').length === 3`,
      'Space expands category',
    );
    await page.eval(`document.querySelector('.knowledge-toggle[data-toggle-key="math::k2"]')?.focus()`);
    await pressKey(page, ' ');
    await page.waitFor(
      `document.querySelector('.knowledge-toggle[data-toggle-key="math::k2"]')?.getAttribute('aria-expanded') === 'false' &&
       !document.querySelector('[data-knowledge-id="k3"]')`,
      'Space collapses knowledge children',
    );
    await pressKey(page, 'Enter');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'Enter expands knowledge children');
    check('e2e-tree-expand-collapse-keyboard', true, 'click + Enter/Space toggles category and parent child');

    // filter on tree keeps ancestors, force-expands, restores collapse state
    await clickSelector(page, `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')`);
    await page.waitFor(
      `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded') === 'false'`,
      'collapse before filter',
    );
    await setField(page, `document.querySelector('.knowledge-search')`, '极限');
    await page.waitFor(
      `document.querySelectorAll('.knowledge-item').length === 1 &&
       Boolean(document.querySelector('[data-knowledge-id="k2"]'))`,
      'tree search keeps matched k2',
    );
    const treeSearch1 = await page.eval(`({
      expanded: document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded'),
      cats: [...document.querySelectorAll('.knowledge-cat')].map((el) => el.getAttribute('data-cat-path')),
      ids: [...document.querySelectorAll('.knowledge-item')].map((el) => el.getAttribute('data-knowledge-id')),
      count: document.querySelector('[data-testid="knowledge-count"]')?.textContent,
    })`);
    await setField(page, `document.querySelector('.knowledge-search')`, '代数');
    await page.waitFor(
      `document.querySelectorAll('.knowledge-item:not([data-ancestor="true"])').length === 1 &&
       Boolean(document.querySelector('[data-knowledge-id="k3"]'))`,
      'tree search keeps ancestor k2 for k3',
    );
    const treeSearch2 = await page.eval(`({
      expanded: document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded'),
      cats: [...document.querySelectorAll('.knowledge-cat')].map((el) => el.getAttribute('data-cat-path')),
      matched: [...document.querySelectorAll('.knowledge-item:not([data-ancestor="true"])')].map((el) => el.getAttribute('data-knowledge-id')),
      ancestors: [...document.querySelectorAll('.knowledge-item[data-ancestor="true"]')].map((el) => el.getAttribute('data-knowledge-id')),
      count: document.querySelector('[data-testid="knowledge-count"]')?.textContent,
    })`);
    await setField(page, `document.querySelector('.knowledge-search')`, '');
    await page.waitFor(
      `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')?.getAttribute('aria-expanded') === 'false' &&
       document.querySelectorAll('.knowledge-item').length === 0`,
      'clearing search restores collapsed state',
    );
    await clickSelector(page, `document.querySelector('.knowledge-cat[data-cat-path="微积分"]')`);
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 're-expand after filter');
    check(
      'e2e-tree-filter-ancestors',
      treeSearch1.expanded === 'true' &&
        treeSearch1.cats.join('|') === '微积分' &&
        treeSearch1.ids.join('|') === 'k2' &&
        (treeSearch1.count ?? '').includes('1 / 3') &&
        treeSearch2.expanded === 'true' &&
        treeSearch2.cats.join('|') === '微积分' &&
        treeSearch2.matched.join('|') === 'k3' &&
        treeSearch2.ancestors.join('|') === 'k2' &&
        (treeSearch2.count ?? '').includes('1 / 3'),
      `search1=${JSON.stringify(treeSearch1)} search2=${JSON.stringify(treeSearch2)}`,
    );

    const actionState = await page.eval(`(() => {
      const row = (id) => document.querySelector('.knowledge-item[data-knowledge-id="' + id + '"]');
      const btn = (id, action) => row(id)?.querySelector('[data-action="' + action + '"]');
      return {
        k1Detail: btn('k1', 'detail')?.disabled,
        k1Panel: btn('k1', 'panel')?.disabled,
        k1Ask: Boolean(btn('k1', 'ask')),
        k2Detail: btn('k2', 'detail')?.disabled,
        k2Panel: btn('k2', 'panel')?.disabled,
        k3Detail: btn('k3', 'detail')?.disabled,
        k3Ask: Boolean(btn('k3', 'ask')),
      };
    })()`);
    check(
      'e2e-list-actions-enabled',
      actionState.k1Detail === false &&
        actionState.k1Panel === false &&
        actionState.k1Ask &&
        actionState.k2Detail === true &&
        actionState.k2Panel === true &&
        actionState.k3Detail === true &&
        actionState.k3Ask,
      JSON.stringify(actionState),
    );

    const linksState = await page.eval(`(() => {
      const row = (id) => document.querySelector('.knowledge-item[data-knowledge-id="' + id + '"]');
      const links = (id) => [...row(id).querySelectorAll('[data-link-to]')].map((el) => ({
        to: el.getAttribute('data-link-to'),
        unresolved: el.getAttribute('data-unresolved') === 'true',
        cls: el.classList.contains('unresolved'),
      }));
      const backs = (id) => [...row(id).querySelectorAll('[data-backlink-from]')].map((el) => el.getAttribute('data-backlink-from'));
      return { k1Links: links('k1'), k2Links: links('k2'), k1Backs: backs('k1'), k2Backs: backs('k2') };
    })()`);
    check(
      'e2e-list-links-backlinks',
      linksState.k1Links.length === 2 &&
        linksState.k1Links[0].to === 'k2' &&
        !linksState.k1Links[0].unresolved &&
        linksState.k1Links[1].to === 'ghost' &&
        linksState.k1Links[1].unresolved &&
        linksState.k1Links[1].cls &&
        linksState.k2Links.length === 1 &&
        linksState.k2Links[0].to === 'k1' &&
        linksState.k1Backs.join(',') === 'k2' &&
        linksState.k2Backs.join(',') === 'k1',
      JSON.stringify(linksState),
    );

    // search + tag filter
    await setField(page, `document.querySelector('.knowledge-search')`, '极限');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 1`, 'search filter 1');
    const searchStatement = await page.eval(`document.querySelector('.knowledge-item .knowledge-statement')?.textContent`);
    await setField(page, `document.querySelector('.knowledge-search')`, '');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'search cleared');
    await setField(page, `document.querySelector('.knowledge-tag-filter')`, '代数');
    await page.waitFor(
      `document.querySelectorAll('.knowledge-item:not([data-ancestor="true"])').length === 1`,
      'tag filter 1',
    );
    const tagStatement = await page.eval(
      `document.querySelector('.knowledge-item:not([data-ancestor="true"]) .knowledge-statement')?.textContent`,
    );
    const tagAncestor = await page.eval(
      `document.querySelector('.knowledge-item[data-ancestor="true"]')?.getAttribute('data-knowledge-id')`,
    );
    await setField(page, `document.querySelector('.knowledge-tag-filter')`, '');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'tag cleared');
    check(
      'e2e-list-filters',
      searchStatement === '极限描述趋近行为' && tagStatement === '孤立知识点' && tagAncestor === 'k2',
      `search=${searchStatement} tag=${tagStatement} ancestor=${tagAncestor}`,
    );

    // links click: outlink k2 -> select, backlink k1 -> select, unresolved stays
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k1"] [data-link-to="k2"]')`);
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id') === 'k2'`,
      'select k2 via outlink',
    );
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k2"] [data-backlink-from="k1"]')`);
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id') === 'k1'`,
      'select k1 via backlink',
    );
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k1"] [data-link-to="ghost"]')`);
    await nextPaint(page);
    await nextPaint(page);
    const afterUnresolved = await page.eval(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id')`,
    );
    check('e2e-list-link-click', afterUnresolved === 'k1', `selected=${afterUnresolved}`);

    // open detail file
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k1"] [data-action="detail"]')`);
    await clickTab(page, 'page-tab-panel');
    await page.waitFor(
      `document.querySelector('.file-path')?.textContent === 'math/notes/derivative.md'`,
      'file view derivative',
    );
    await page.waitFor(
      `document.querySelector('.file-md .chat-md')?.textContent.includes('DETAIL_MARKER_导数是变化率') === true`,
      'detail markdown preview',
    );
    const detailText = await page.eval(`document.querySelector('.file-md .chat-md')?.textContent ?? ''`);
    check('e2e-open-detail-file', detailText.includes('DETAIL_MARKER_导数是变化率'), `len=${detailText.length}`);

    // open panel
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'rows after detail back');
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k1"] [data-action="panel"]')`);
    await clickTab(page, 'page-tab-panel');
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('PANEL_MARKER_导数展示') === true`,
      'panel derivative opened',
    );
    const panelInfo = await page.eval(`({
      subject: document.querySelector('.panel-subject-label')?.textContent?.trim(),
      activePath: document.querySelector('.panel-tab-active')?.getAttribute('title'),
      srcdoc: document.querySelector('.panel-frame')?.getAttribute('srcdoc') ?? '',
    })`);
    check(
      'e2e-open-panel-jump',
      panelInfo.subject === 'math' &&
        panelInfo.activePath === 'math/derivative.html' &&
        panelInfo.srcdoc.includes('PANEL_MARKER_导数展示') &&
        !panelInfo.srcdoc.includes('PANEL_OTHER_aaa'),
      `subject=${panelInfo.subject} active=${panelInfo.activePath}`,
    );

    // back to knowledge, graph view
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'rows after panel back');
    await clickSelector(
      page,
      `[...document.querySelectorAll('.knowledge-view-switch button')].find((b) => b.textContent.trim() === '图')`,
    );
    await page.waitFor(`Boolean(document.querySelector('[data-testid="knowledge-graph"]'))`, 'graph rendered');
    const graphInfo = await page.eval(`(() => {
      const svg = document.querySelector('[data-testid="knowledge-graph"]');
      return {
        nodes: svg.getAttribute('data-node-count'),
        edges: svg.getAttribute('data-edge-count'),
        unresolved: svg.getAttribute('data-unresolved-count'),
        realNodes: document.querySelectorAll('.kg-node:not(.kg-node-ghost)').length,
        ghosts: document.querySelectorAll('.kg-node-ghost').length,
        ghostId: document.querySelector('.kg-node-ghost')?.getAttribute('data-ghost-id'),
        isolated: document.querySelectorAll('.kg-node-isolated').length,
        isolatedId: document.querySelector('.kg-node-isolated')?.getAttribute('data-node-id'),
        resolvedEdges: document.querySelectorAll('.kg-edge:not(.kg-edge-unresolved)').length,
        unresolvedEdges: document.querySelectorAll('.kg-edge-unresolved').length,
        stats: document.querySelector('[data-testid="kg-stats"]')?.textContent?.replace(/\\s+/g, ' ').trim(),
      };
    })()`);
    check(
      'e2e-graph-counts',
      graphInfo.nodes === '3' &&
        graphInfo.edges === '2' &&
        graphInfo.unresolved === '1' &&
        graphInfo.realNodes === 3 &&
        graphInfo.ghosts === 1 &&
        graphInfo.ghostId === 'ghost' &&
        graphInfo.isolated === 1 &&
        graphInfo.isolatedId === 'k3' &&
        graphInfo.resolvedEdges === 2 &&
        graphInfo.unresolvedEdges === 1 &&
        (graphInfo.stats ?? '').includes('3 节点') &&
        (graphInfo.stats ?? '').includes('2 边') &&
        (graphInfo.stats ?? '').includes('1 悬空链'),
      JSON.stringify(graphInfo),
    );

    // click node select + detail card with three actions
    await clickNode(page, 'math::k1');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id') === 'k1'`,
      'graph select k1',
    );
    const graphSelection = await page.eval(`(() => {
      const detail = document.querySelector('[data-testid="knowledge-detail"]');
      const btn = (action) => detail?.querySelector('[data-action="' + action + '"]');
      return {
        selectedAttr: document.querySelector('[data-node-key="math::k1"]')?.getAttribute('data-selected'),
        detailDisabled: btn('detail')?.disabled,
        panelDisabled: btn('panel')?.disabled,
        askExists: Boolean(btn('ask')),
      };
    })()`);
    check(
      'e2e-graph-select-actions',
      graphSelection.selectedAttr === 'true' &&
        graphSelection.detailDisabled === false &&
        graphSelection.panelDisabled === false &&
        graphSelection.askExists,
      JSON.stringify(graphSelection),
    );

    // hover adjacency highlight
    await hoverNode(page, `document.querySelector('[data-node-key="math::k1"] circle')`);
    await page.waitFor(`document.querySelectorAll('.kg-node-dim').length === 1`, 'hover k1 dims k3');
    const hoverK1 = await page.eval(`({
      dim: document.querySelectorAll('.kg-node-dim').length,
      dimId: document.querySelector('.kg-node-dim')?.getAttribute('data-node-id'),
      activeEdges: document.querySelectorAll('.kg-edge-active').length,
      dimEdges: document.querySelectorAll('.kg-edge-dim').length,
    })`);
    await hoverNode(page, `document.querySelector('[data-node-key="math::k3"] circle')`);
    await page.waitFor(`document.querySelectorAll('.kg-node-dim').length === 3`, 'hover k3 dims others');
    const hoverK3 = await page.eval(`({
      dim: document.querySelectorAll('.kg-node-dim').length,
      activeEdges: document.querySelectorAll('.kg-edge-active').length,
      dimEdges: document.querySelectorAll('.kg-edge-dim').length,
    })`);
    await page.mouseMove(2, 2);
    await page.waitFor(`document.querySelectorAll('.kg-node-dim').length === 0`, 'hover cleared');
    check(
      'e2e-graph-hover-adjacency',
      hoverK1.dim === 1 &&
        hoverK1.dimId === 'k3' &&
        hoverK1.activeEdges === 3 &&
        hoverK1.dimEdges === 0 &&
        hoverK3.dim === 3 &&
        hoverK3.activeEdges === 0 &&
        hoverK3.dimEdges === 3,
      `k1=${JSON.stringify(hoverK1)} k3=${JSON.stringify(hoverK3)}`,
    );

    // zoom buttons
    const transform0 = await page.eval(`document.querySelector('.kg-svg > g')?.getAttribute('transform')`);
    await clickSelector(
      page,
      `[...document.querySelectorAll('.kg-toolbar button')].find((b) => b.textContent.trim() === '放大')`,
    );
    await page.waitFor(
      `document.querySelector('.kg-svg > g')?.getAttribute('transform')?.includes('scale(1.25)') === true`,
      'graph zoom in',
    );
    const transformZoom = await page.eval(`document.querySelector('.kg-svg > g')?.getAttribute('transform')`);
    await clickSelector(
      page,
      `[...document.querySelectorAll('.kg-toolbar button')].find((b) => b.textContent.trim() === '重置视图')`,
    );
    await page.waitFor(
      `document.querySelector('.kg-svg > g')?.getAttribute('transform')?.includes('scale(1)') === true`,
      'graph zoom reset',
    );
    check(
      'e2e-graph-zoom',
      transform0 === 'translate(0 0) scale(1)' &&
        (transformZoom ?? '').includes('scale(1.25)'),
      `${transform0} -> ${transformZoom}`,
    );

    // graph filters
    await setField(page, `document.querySelector('.knowledge-search')`, '极限');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '1'`,
      'graph search filter',
    );
    const graphSearch = await page.eval(`({
      nodes: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count'),
      edges: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-edge-count'),
      unresolved: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-unresolved-count'),
      ghosts: document.querySelectorAll('.kg-node-ghost').length,
    })`);
    await setField(page, `document.querySelector('.knowledge-search')`, '');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '3'`,
      'graph search cleared',
    );
    await setField(page, `document.querySelector('.knowledge-tag-filter')`, '微积分');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '2'`,
      'graph tag filter',
    );
    const graphTag = await page.eval(`({
      nodes: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count'),
      edges: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-edge-count'),
      unresolved: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-unresolved-count'),
    })`);
    await setField(page, `document.querySelector('.knowledge-tag-filter')`, '');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '3'`,
      'graph tag cleared',
    );
    check(
      'e2e-graph-filters',
      graphSearch.nodes === '1' &&
        graphSearch.edges === '0' &&
        graphSearch.unresolved === '0' &&
        graphSearch.ghosts === 0 &&
        graphTag.nodes === '2' &&
        graphTag.edges === '2' &&
        graphTag.unresolved === '1',
      `search=${JSON.stringify(graphSearch)} tag=${JSON.stringify(graphTag)}`,
    );

    // detail action from graph selection
    const stillSelected = await page.eval(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id')`,
    );
    if (stillSelected !== 'k1') await clickNode(page, 'math::k1');
    await clickSelector(
      page,
      `document.querySelector('[data-testid="knowledge-detail"] [data-action="detail"]')`,
    );
    await clickTab(page, 'page-tab-panel');
    await page.waitFor(
      `document.querySelector('.file-path')?.textContent === 'math/notes/derivative.md'`,
      'graph detail action opens file',
    );
    check('e2e-graph-detail-action', true, 'file view opened from graph selection');

    // ask AI from graph-selected knowledge point
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`Boolean(document.querySelector('[data-testid="knowledge-graph"]'))`, 'graph after detail back');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-detail"]')?.getAttribute('data-selected-id') === 'k1'`,
      'k1 still selected',
    );
    await clickSelector(
      page,
      `document.querySelector('[data-testid="knowledge-detail"] [data-action="ask"]')`,
    );
    await clickTab(page, 'page-tab-chat');
    await page.waitFor(
      `document.querySelector('.chat-knowledge-chip')?.getAttribute('data-knowledge-id') === 'k1'`,
      'chat knowledge chip',
    );
    await page.waitFor(
      `[...document.querySelectorAll('.chat-msg.chat-user')].some((el) => el.textContent.includes('请解释这个知识点（id=k1）：导数是瞬时变化率'))`,
      'auto-sent explain user message',
    );
    await page.waitFor(
      `[...document.querySelectorAll('.chat-msg.chat-assistant')].some((el) => el.textContent.includes('MVP1 faux reply') && el.textContent.includes('id=k1'))`,
      'assistant explain reply',
    );
    await waitChatIdle(page);
    const chatInfo = await page.eval(`({
      chip: document.querySelector('.chat-knowledge-chip')?.textContent,
      users: [...document.querySelectorAll('.chat-msg.chat-user')].map((el) => el.textContent),
      assistants: [...document.querySelectorAll('.chat-msg.chat-assistant')].map((el) => el.textContent),
      options: document.querySelectorAll('.chat-head select option').length,
    })`);
    const sessions1 = await rpc.ok('chat.sessions.list', { subject: 'math' });
    const active1 = sessions1.sessions.find((s) => s.conversation_id === sessions1.active_conversation_id);
    const history1 = await rpc.ok('chat.history', {
      subject: 'math',
      conversation_id: sessions1.active_conversation_id,
    });
    const historyText = (history1.messages ?? [])
      .map((m) => (m.blocks ?? []).map((b) => b.text ?? '').join(''))
      .join('\n');
    check(
      'e2e-ask-ai-session',
      (chatInfo.chip ?? '').includes('知识点：导数是瞬时变化率') &&
        chatInfo.users.length === 1 &&
        chatInfo.users[0].includes('请解释这个知识点（id=k1）：导数是瞬时变化率') &&
        chatInfo.assistants.length >= 1 &&
        chatInfo.options === 2 &&
        sessions1.sessions.length === 2 &&
        active1?.knowledge?.id === 'k1' &&
        active1?.knowledge?.statement === '导数是瞬时变化率' &&
        historyText.includes('请解释这个知识点（id=k1）'),
      `chip=${chatInfo.chip} sessions=${sessions1.sessions.length} active=${sessions1.active_conversation_id}`,
    );
    const firstConvId = sessions1.active_conversation_id;

    // repeated ask from list row -> creates another session
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`Boolean(document.querySelector('[data-testid="knowledge-graph"]'))`, 'graph on return');
    await clickSelector(
      page,
      `[...document.querySelectorAll('.knowledge-view-switch button')].find((b) => b.textContent.trim() === '列表')`,
    );
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'list view rows');
    await clickSelector(page, `document.querySelector('.knowledge-item[data-knowledge-id="k1"] [data-action="ask"]')`);
    await clickTab(page, 'page-tab-chat');
    const sessions2 = await waitFor(async () => {
      const res = await rpc.ok('chat.sessions.list', { subject: 'math' });
      return res.sessions.length === 3 ? res : null;
    }, 6000, 'third session created');
    const active2 = sessions2.sessions.find((s) => s.conversation_id === sessions2.active_conversation_id);
    await page.waitFor(
      `document.querySelector('.chat-head select')?.value === ${JSON.stringify(String(sessions2.active_conversation_id))}`,
      'new session selected in chat',
    );
    await page.waitFor(
      `[...document.querySelectorAll('.chat-msg.chat-assistant')].some((el) => el.textContent.includes('MVP1 faux reply'))`,
      'second explain reply',
    );
    await waitChatIdle(page);
    const history2 = await rpc.ok('chat.history', {
      subject: 'math',
      conversation_id: sessions2.active_conversation_id,
    });
    const history2Text = (history2.messages ?? [])
      .map((m) => (m.blocks ?? []).map((b) => b.text ?? '').join(''))
      .join('\n');
    check(
      'e2e-ask-ai-repeat-new-session',
      sessions2.sessions.length === 3 &&
        sessions2.active_conversation_id !== firstConvId &&
        active2?.knowledge?.id === 'k1' &&
        history2Text.includes('请解释这个知识点（id=k1）：导数是瞬时变化率') &&
        history2Text.includes('MVP1 faux reply'),
      `sessions=${sessions2.sessions.length} active=${sessions2.active_conversation_id}`,
    );

    // refresh on chat run end while knowledge tab is active
    await clickTab(page, 'page-tab-knowledge');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 3`, 'list rows before refresh');
    fs.appendFileSync(
      path.join(ws, 'math', 'KNOWLEDGE.jsonl'),
      `${JSON.stringify({ id: 'k4', statement: '运行结束后刷新的知识点', path: ['孤立分类'], parent: '不存在的父级' })}\n`,
      'utf8',
    );
    const holdRun = await rpc.ok('chat.run', {
      message: 'MVP1_HOLD:500',
      subject: 'math',
      conversation_id: sessions2.active_conversation_id,
    });
    await page.waitFor(
      `document.querySelectorAll('.knowledge-item').length === 4`,
      'knowledge list refreshed after run end',
      6000,
    );
    const refreshStatements = await page.eval(
      `[...document.querySelectorAll('.knowledge-item .knowledge-statement')].map((el) => el.textContent)`,
    );
    const hierarchyWarn = await page.eval(`({
      code: document.querySelector('[data-knowledge-id="k4"] [data-hierarchy-warnings]')?.getAttribute('data-hierarchy-warnings'),
      status: document.querySelector('.knowledge-status')?.textContent ?? '',
    })`);
    check(
      'e2e-refresh-after-run-end',
      refreshStatements.includes('运行结束后刷新的知识点') &&
        Boolean(holdRun.run_id) &&
        hierarchyWarn.code === 'parent_missing' &&
        hierarchyWarn.status.includes('层级字段'),
      `rows=${refreshStatements.length} warn=${JSON.stringify(hierarchyWarn)}`,
    );

    // all subjects toggle: grouped list + graph across subjects
    await clickSelector(page, `document.querySelector('.knowledge-all-toggle input')`);
    await page.waitFor(`document.querySelectorAll('.knowledge-group').length === 3`, 'all mode groups 3');
    const allGroups = await page.eval(`({
      titles: [...document.querySelectorAll('.knowledge-group-title')].map((el) => el.textContent),
      files: [...document.querySelectorAll('.knowledge-group-file')].map((el) => el.textContent),
      rows: document.querySelectorAll('.knowledge-item').length,
    })`);
    await clickSelector(
      page,
      `[...document.querySelectorAll('.knowledge-view-switch button')].find((b) => b.textContent.trim() === '图')`,
    );
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '7'`,
      'all graph nodes 7',
    );
    const allGraph = await page.eval(`({
      nodes: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count'),
      edges: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-edge-count'),
      unresolved: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-unresolved-count'),
      ghosts: document.querySelectorAll('.kg-node-ghost').length,
      isolated: document.querySelectorAll('.kg-node-isolated').length,
    })`);
    check(
      'e2e-all-subjects',
      allGroups.titles.join('|') === '根（无科目）|bio|math' &&
        allGroups.files.join('|') === 'KNOWLEDGE.jsonl|bio/KNOWLEDGE.jsonl|math/KNOWLEDGE.jsonl' &&
        allGroups.rows === 7 &&
        allGraph.nodes === '7' &&
        allGraph.edges === '4' &&
        allGraph.unresolved === '2' &&
        allGraph.ghosts === 2 &&
        allGraph.isolated === 2,
      `groups=${JSON.stringify(allGroups)} graph=${JSON.stringify(allGraph)}`,
    );
    await clickSelector(page, `document.querySelector('.knowledge-all-toggle input')`);
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '4'`,
      'all mode off graph nodes 4',
    );

    // empty state for subject without KNOWLEDGE.jsonl
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, 'chem');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-empty"]')?.textContent?.includes('chem/KNOWLEDGE.jsonl') === true`,
      'chem empty state',
    );
    const emptyText = await page.eval(`document.querySelector('[data-testid="knowledge-empty"]')?.textContent`);
    check('e2e-empty-state', (emptyText ?? '').includes('chem/KNOWLEDGE.jsonl'), `text=${emptyText}`);

    // root subject single view
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, '');
    await page.waitFor(
      `document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count') === '1'`,
      'root graph node 1',
    );
    const rootGraph = await page.eval(`({
      nodes: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-node-count'),
      edges: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-edge-count'),
      unresolved: document.querySelector('[data-testid="knowledge-graph"]')?.getAttribute('data-unresolved-count'),
    })`);
    await clickSelector(
      page,
      `[...document.querySelectorAll('.knowledge-view-switch button')].find((b) => b.textContent.trim() === '列表')`,
    );
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 1`, 'root list row');
    const rootList = await page.eval(`({
      title: document.querySelector('.knowledge-group-title')?.textContent,
      file: document.querySelector('.knowledge-group-file')?.textContent,
      statement: document.querySelector('.knowledge-item .knowledge-statement')?.textContent,
    })`);
    check(
      'e2e-root-subject',
      rootGraph.nodes === '1' &&
        rootGraph.edges === '0' &&
        rootGraph.unresolved === '1' &&
        rootList.title === '根（无科目）' &&
        rootList.file === 'KNOWLEDGE.jsonl' &&
        rootList.statement === '根知识点',
      `graph=${JSON.stringify(rootGraph)} list=${JSON.stringify(rootList)}`,
    );

    // back to math list
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, 'math');
    await page.waitFor(`document.querySelectorAll('.knowledge-item').length === 4`, 'math list restored');
  } catch (e) {
    failures.push(`unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`FAIL unexpected — ${e instanceof Error ? e.message : String(e)}`);
    if (page) console.log(`DOM state at failure: ${JSON.stringify(await domState(page))}`);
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
    if (process.env.KNOWLEDGE_E2E_KEEP === '1') console.log(`INFO kept knowledge-e2e temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log('\nAll knowledge e2e checks passed.');
  process.exit(exitCode);
}

await main();
