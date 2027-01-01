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

function near(a, b, eps = 1e-6) {
  return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= eps;
}

const isRed = (p) => p && p[0] > 200 && p[1] < 60 && p[2] < 60;
const isGreen = (p) => p && p[1] > 200 && p[0] < 60 && p[2] < 60;
const isBlue = (p) => p && p[2] > 200 && p[0] < 60 && p[1] < 60;
const isWhite = (p) => p && p[0] > 240 && p[1] > 240 && p[2] > 240;
const isLegacyBg = (p) => p && Math.abs(p[0] - 253) <= 4 && Math.abs(p[1] - 246) <= 4 && Math.abs(p[2] - 227) <= 4;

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
      if (process.env.PANEL_CANVAS_E2E_DEBUG) process.stderr.write(chunk);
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
    if (url.pathname === '/navigated.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><html><body data-nav="1"><script>
window.__gotFetchReply = null;
window.__gotCapture = null;
window.addEventListener('message', function (ev) {
  var d = ev.data || {};
  if (d.type === 'fetch.reply') window.__gotFetchReply = d;
  if (d.type === 'capture') window.__gotCapture = d;
});
parent.postMessage({ v: 1, ns: 'ss', nonce: 'forged-after-nav', type: 'event', payload: { kind: 'after_nav_forged', nonce: 'forged-after-nav' } }, '*');
setTimeout(function () { parent.postMessage({ v: 1, ns: 'ss', type: 'event', payload: { kind: 'after_nav_nonce' } }, '*'); }, 120);
</script></body></html>`);
      return;
    }
    if (url.pathname === '/external_steal.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><html><body data-steal="1"><script>
var nonce = new URLSearchParams(location.search).get('nonce') || '';
window.__nonceLen = nonce.length;
window.__gotFetchReply = null;
window.__gotCapture = null;
window.__hostLeak = null;
window.__stealAttemptsDone = false;
window.addEventListener('message', function (ev) {
  var d = ev.data || {};
  if (d.type === 'fetch.reply') window.__gotFetchReply = d;
  if (d.type === 'capture') window.__gotCapture = d;
  if (d.type === 'init' || d.type === 'theme.change') window.__hostLeak = d;
});
function attempt() {
  parent.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'ready', payload: {} }, '*');
  parent.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'state', payload: { state: { after_nav_steal_state: 1 } } }, '*');
  parent.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'event', payload: { kind: 'after_nav_steal_event', data: {} } }, '*');
  parent.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'fetch', id: 'steal-after', payload: { url: 'http://127.0.0.1:9/after-nav-steal' } }, '*');
  try {
    var channel = new MessageChannel();
    channel.port1.onmessage = function (ev) {
      var d = ev.data || {};
      if (d.type === 'fetch.reply') window.__gotFetchReply = d;
      if (d.type === 'capture') window.__gotCapture = d;
      window.__hostLeak = d;
    };
    parent.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'boot', payload: {} }, '*', [channel.port2]);
    setTimeout(function () {
      try {
        channel.port1.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'ready', payload: {} });
        channel.port1.postMessage({ v: 1, ns: 'ss', nonce: nonce, type: 'fetch', id: 'steal-port', payload: { url: 'http://127.0.0.1:9/after-nav-steal-port' } });
      } catch (e) {}
    }, 60);
  } catch (e) {}
}
attempt();
setTimeout(function () { attempt(); window.__stealAttemptsDone = true; }, 220);
</script></body></html>`);
      return;
    }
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
    this.handlers = [];
    this.contexts = new Map();
    this.mainFrameId = null;
    this.childSessions = new Set();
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
        return;
      }
      const sessionId = msg.sessionId ?? '';
      if (msg.method === 'Runtime.executionContextCreated') {
        const ctx = msg.params.context;
        const aux = ctx.auxData ?? {};
        this.contexts.set(`${sessionId}:${ctx.id}`, {
          id: ctx.id,
          frameId: aux.frameId ?? null,
          isDefault: aux.isDefault === true,
          sessionId: msg.sessionId ?? null,
        });
      } else if (msg.method === 'Runtime.executionContextDestroyed') {
        this.contexts.delete(`${sessionId}:${msg.params.executionContextId}`);
      } else if (msg.method === 'Runtime.executionContextsCleared') {
        for (const [key, ctx] of [...this.contexts]) {
          if ((ctx.sessionId ?? '') === sessionId) this.contexts.delete(key);
        }
      } else if (msg.method === 'Target.attachedToTarget') {
        this.childSessions.add(msg.params.sessionId);
        this.send('Runtime.enable', {}, msg.params.sessionId).catch(() => undefined);
      } else if (msg.method === 'Target.detachedFromTarget') {
        const detached = msg.params.sessionId;
        this.childSessions.delete(detached);
        for (const [key, ctx] of [...this.contexts]) {
          if (ctx.sessionId === detached) this.contexts.delete(key);
        }
      }
      for (const handler of this.handlers) handler(msg);
    });
  }

  onEvent(handler) {
    this.handlers.push(handler);
  }

  send(method, params = {}, sessionId = null) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      this.ws.send(JSON.stringify(message));
    });
  }

  async evalContext(expression, context) {
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (context) params.contextId = context.id;
    const res = await this.send('Runtime.evaluate', params, context?.sessionId ?? null);
    if (res.exceptionDetails) {
      throw new Error(
        `page eval error: ${res.exceptionDetails.text ?? ''} ${res.exceptionDetails.exception?.description ?? ''} :: ${expression.slice(0, 160)}`,
      );
    }
    return res.result?.value;
  }

  async eval(expression) {
    return this.evalContext(expression);
  }

  iframeContextId() {
    let last = null;
    for (const ctx of this.contexts.values()) {
      if (ctx.isDefault && (ctx.sessionId || (ctx.frameId && ctx.frameId !== this.mainFrameId))) last = ctx;
    }
    return last;
  }

  async iframeEval(expression) {
    const ctx = this.iframeContextId();
    if (!ctx) throw new Error('no iframe execution context');
    return this.evalContext(expression, ctx);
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

  async waitForIframe(expression, label = expression, timeoutMs = 8000) {
    return waitFor(async () => {
      try {
        return await this.iframeEval(expression);
      } catch {
        return false;
      }
    }, timeoutMs, label);
  }

  async mouseMove(x, y, buttons = 0) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: buttons ? 'left' : 'none',
      buttons,
    });
  }

  async mouseDown(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
  }

  async mouseUp(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async clickAt(x, y) {
    await this.mouseMove(x, y);
    await this.mouseDown(x, y);
    await this.mouseUp(x, y);
    await sleep(40);
  }

  async drag(x1, y1, x2, y2, steps = 5) {
    await this.mouseMove(x1, y1);
    await this.mouseDown(x1, y1);
    for (let i = 1; i <= steps; i += 1) {
      await this.mouseMove(x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps, 1);
      await sleep(10);
    }
    await this.mouseUp(x2, y2);
    await sleep(50);
  }

  async wheel(x, y, deltaY) {
    await this.mouseMove(x, y);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY,
      modifiers: 0,
    });
    await sleep(50);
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

async function clickSelector(page, selectorExpr) {
  const ok = await page.eval(
    `(() => { const el = ${selectorExpr}; if (!el) return false; el.click(); return true; })()`,
  );
  if (!ok) throw new Error(`click target not found: ${selectorExpr}`);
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
async function waitBridgeInitialized(page, label) {
  const state = await waitFor(async () => {
    try {
      const disabled = await page.eval(
        `document.querySelector('.panel-error')?.textContent.includes('桥接已停用') === true`,
      );
      if (disabled) return 'disabled';
      if (await page.iframeEval('Boolean(window.ss && window.ss.lastInit)')) return 'ready';
      return null;
    } catch {
      return null;
    }
  }, 8000, `${label} bridge ready`);
  if (state === 'disabled') throw new Error(`${label} bridge disabled on load (navigation falsely detected)`);
}

const waitChatIdle = (page) =>
  page.waitFor(`document.querySelector('.shell-run-label')?.textContent === '空闲'`, 'chat idle', 12000);

async function sendChat(page, text) {
  await waitChatIdle(page);
  await setField(page, `document.querySelector('.chat-input')`, text);
  await page.waitFor(
    `Boolean(document.querySelector('.chat-composer-actions button[type="submit"]')) && !document.querySelector('.chat-composer-actions button[type="submit"]').disabled`,
    'send enabled',
  );
  await clickSelector(page, `document.querySelector('.chat-composer-actions button[type="submit"]')`);
}

async function iframeRect(page) {
  const rect = await page.eval(`(() => {
    const f = document.querySelector('.panel-frame');
    if (!f) return null;
    const r = f.getBoundingClientRect();
    return { left: r.left + f.clientLeft, top: r.top + f.clientTop, width: f.clientWidth, height: f.clientHeight };
  })()`);
  if (!rect || rect.width <= 0 || rect.height <= 0) throw new Error('panel iframe has no box');
  return rect;
}

async function iframeView(page) {
  return page.iframeEval('window.sparkel.canvas.getView()');
}
async function iframeElementPoint(page, selectorExpr) {
  let previous = null;
  return waitFor(async () => {
    const rect = await iframeRect(page);
    const local = await page.iframeEval(`(async () => {
      const el = ${selectorExpr};
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!local) {
      previous = null;
      return null;
    }
    const pageX = rect.left + local.x;
    const pageY = rect.top + local.y;
    if (previous && Math.abs(previous.x - pageX) < 0.5 && Math.abs(previous.y - pageY) < 0.5) {
      return { x: Math.round(pageX), y: Math.round(pageY) };
    }
    previous = { x: pageX, y: pageY };
    return null;
  }, 8000, `stable iframe element point: ${selectorExpr}`);
}

async function waitIframePointerReady(page, point) {
  await page.iframeEval(`(() => {
    if (window.__sparkelHoverProbe !== undefined) return true;
    window.__sparkelHoverProbe = 0;
    document.addEventListener('mousemove', () => { window.__sparkelHoverProbe += 1; }, true);
    return true;
  })()`);
  await waitFor(async () => {
    try {
      await page.mouseMove(point.x, point.y);
      return (await page.iframeEval('window.__sparkelHoverProbe')) > 0;
    } catch {
      return false;
    }
  }, 5000, 'iframe pointer routing ready');
}

async function decodeCapture(page, base64, samples, region) {
  const expr = `(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(`data:image/png;base64,${base64}`)};
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const px = (x, y) => {
      const i = (Math.round(y) * c.width + Math.round(x)) * 4;
      return [d[i], d[i + 1], d[i + 2], d[i + 3]];
    };
    const samples = ${JSON.stringify(samples)}.map(([x, y]) => px(x, y));
    let regionCount = null;
    const reg = ${JSON.stringify(region || null)};
    if (reg) {
      let count = 0;
      for (let y = Math.max(0, Math.floor(reg.top)); y < Math.min(c.height, Math.ceil(reg.bottom)); y += 1) {
        for (let x = Math.max(0, Math.floor(reg.left)); x < Math.min(c.width, Math.ceil(reg.right)); x += 1) {
          const i = (y * c.width + x) * 4;
          if (reg.test === 'blue' && d[i + 2] > 150 && d[i + 2] - d[i] > 80 && d[i + 2] - d[i + 1] > 80) count += 1;
          if (reg.test === 'dark' && d[i] < 120 && d[i + 1] < 120 && d[i + 2] < 120) count += 1;
        }
      }
      regionCount = count;
    }
    return { width: c.width, height: c.height, samples, regionCount };
  })()`;
  return page.eval(expr);
}

const CANVAS_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#ffffff;color:#111111;font-family:sans-serif;}
.box{position:absolute;width:60px;height:60px;}
#red{left:100px;top:100px;background:#ff0000;}
#neg{left:-300px;top:-200px;background:#00ff00;}
#far{left:5000px;top:4000px;background:#0000ff;}
#btn{position:absolute;left:240px;top:60px;width:80px;height:30px;}
#inp{position:absolute;left:240px;top:110px;width:120px;}
#flag{position:absolute;left:240px;top:160px;width:80px;height:30px;background:#ff00ff;}
#label{position:absolute;left:300px;top:200px;font:700 40px sans-serif;line-height:1;color:#0000ff;}
</style></head>
<body>
<p id="flow" style="margin:16px 0 0 8px;">FLOW_MARKER</p>
<div id="red" class="box"></div>
<div id="neg" class="box"></div>
<div id="far" class="box"></div>
<button id="btn" type="button">ClickMe</button>
<input id="inp" value="abc">
<div id="flag" data-sparkel-interactive></div>
<div id="label">MMMM</div>
<script>
window.__clicks = 0;
window.__flagClicks = 0;
window.__inpDown = 0;
window.__wheelPrevented = null;
document.getElementById('btn').addEventListener('click', function () { window.__clicks += 1; });
document.getElementById('flag').addEventListener('click', function () { window.__flagClicks += 1; });
document.getElementById('inp').addEventListener('pointerdown', function () { window.__inpDown += 1; });
window.addEventListener('wheel', function (ev) { window.__wheelPrevented = ev.defaultPrevented; window.__lastWheel = { x: ev.clientX, y: ev.clientY }; }, false);
</script>
</body></html>`;

const SIMPLE_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#fdf6e3;color:#111111;font-family:sans-serif;}
h1{font-size:28px;}
</style></head>
<body><h1>SIMPLE_MARKER</h1><p>OLD_FLOW_PANEL</p></body></html>`;

const BLANK_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><title>blank</title><style>html,body{margin:0;height:100%;background:#ffffff;}</style></head>
<body data-blank="1"><!-- BLANK_MARKER --></body></html>`;

const PROBE_PANEL = `<!doctype html>
<!-- <head> -->
<html><head><meta charset="utf-8"><title>probe</title></head>
<body><div id="probe">PROBE_MARKER</div>
<script>
window.__fetchResult = 'pending';
window.__cspViolations = [];
document.addEventListener('securitypolicyviolation', function (ev) {
  window.__cspViolations.push(ev.effectiveDirective || ev.violatedDirective || 'csp');
});
try {
  fetch('http://127.0.0.1:9/csp-probe').then(function () {
    window.__fetchResult = 'allowed';
  }, function (e) {
    window.__fetchResult = 'blocked:' + ((e && e.name) || 'err');
  });
} catch (e) {
  window.__fetchResult = 'blocked:' + ((e && e.name) || 'err');
}
</script>
</body></html>`;

const BRIDGE_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#ffffff;color:#111111;font-family:sans-serif;}
</style></head>
<body><div id="bridge">BRIDGE_PANEL</div>
<script>
window.__replies = [];
window.__captures = [];
window.addEventListener('message', function (ev) {
  var d = ev.data || {};
  if (d.type === 'fetch.reply') window.__replies.push(d);
  if (d.type === 'capture') window.__captures.push(d);
});
window.__origReady = window.ss.ready;
window.ss.ready = function () {};
window.ss.state({ pre_ready_state: 1 });
window.ss.post('event', { kind: 'pre_ready_event', data: {} });
window.ss.post('fetch', { url: 'http://127.0.0.1:9/pre-ready' }, 'pre-ready-fetch');
window.__sendReady = function () { window.__origReady.call(window.ss); };
</script></body></html>`;

const AUTO_ERROR_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#ffffff;color:#111111;font-family:sans-serif;}
</style></head>
<body><div id="autoerr">AUTO_ERROR_PANEL</div>
<script>
window.__triggerTimerThrow = function () {
  setTimeout(function () { throw new Error('boom-timer'); }, 0);
};
window.__triggerDupFlood = function () {
  for (var i = 0; i < 10; i++) {
    setTimeout(function () { throw new Error('dup-flood'); }, 0);
  }
};
window.__triggerFlood = function () {
  for (var i = 0; i < 100; i++) {
    (function (n) {
      setTimeout(function () { throw new Error('flood-' + n); }, 0);
    })(i);
  }
};
window.__triggerCsp = function () {
  return fetch('https://example.invalid/csp-probe').catch(function () {});
};
window.ss.ready();
</script>
<script>throw new Error('boom-load');</script>
</body></html>`;

const EARLY_READY_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#ffffff;color:#111111;font-family:sans-serif;}
</style></head>
<body><div id="early">EARLY_READY_PANEL</div>
<script>
window.__earlyReplies = [];
window.addEventListener('message', function (ev) {
  var d = ev.data || {};
  if (d.type === 'fetch.reply') window.__earlyReplies.push(d);
});
window.ss.ready();
window.ss.state({ early_ready_state: 1 });
window.ss.event('early_ready_event', { data: {} });
window.ss.post('fetch', { url: 'http://127.0.0.1:9/early-ready' }, 'early-ready-fetch');
</script></body></html>`;

const N2_TARGET_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#ffffff;color:#111111;font-family:sans-serif;}
</style></head>
<body><div id="n2">N2_TARGET_V1</div>
<script>
window.__n2Marker = 'initial';
</script></body></html>`;

const ATTACK_PANEL = (port) => `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body><div id="attack">ATTACK_PANEL</div>
<script>
window.ss.ready();
window.ss.state({ attack_state: 1 });
window.ss.event('attack_preload_event', { data: {} });
window.ss.post('fetch', { url: 'http://127.0.0.1:9/attack-preload' }, 'attack-preload-fetch');
window.location.href = 'http://127.0.0.1:${port}/navigated.html';
</script></body></html>`;

const ZSTEAL_PANEL = (port) => `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body><div id="zsteal">ZSTEAL_PANEL</div>
<script>
(function () {
  var html = document.documentElement.outerHTML;
  var m = /var NONCE = "([0-9a-f]+)"/.exec(html);
  var nonce = m ? m[1] : '';
  window.ss.state({ steal_pre_state: 1 });
  window.ss.post('event', { kind: 'steal_pre_event', data: {} });
  window.ss.post('fetch', { url: 'http://127.0.0.1:9/steal-pre-nav' }, 'steal-pre-nav');
  window.location.href = 'http://127.0.0.1:${port}/external_steal.html?nonce=' + encodeURIComponent(nonce);
})();
</script></body></html>`;

async function main() {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing: run npm run build first');
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-panel-canvas-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(path.join(ws, 'math'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\nE2E\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'SOUL.md'), '# SOUL\nE2E\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'preferences.md'), '# Preferences\nE2E\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'canvas.html'), CANVAS_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'simple.html'), SIMPLE_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'zzblank.html'), BLANK_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'probe.html'), PROBE_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'zbridge.html'), BRIDGE_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'zerr.html'), AUTO_ERROR_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'early.html'), EARLY_READY_PANEL, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'n2target.html'), N2_TARGET_PANEL, 'utf8');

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
    fs.writeFileSync(path.join(ws, 'math', 'zattack.html'), ATTACK_PANEL(staticInfo.port), 'utf8');
    fs.writeFileSync(path.join(ws, 'math', 'zsteal.html'), ZSTEAL_PANEL(staticInfo.port), 'utf8');
    chrome = await launchChrome(path.join(rootDir, 'chrome-profile'));
    const page = chrome.page;
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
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
    const tree = await page.send('Page.getFrameTree');
    page.mainFrameId = tree.frameTree.frame.id;

    await page.waitFor(
      `[...document.querySelectorAll('select[aria-label="当前科目"] option')].some((o) => o.value === 'math')`,
      'subjects loaded',
    );
    await setField(page, `document.querySelector('select[aria-label="当前科目"]')`, 'math');
    await page.waitFor(`document.querySelector('select[aria-label="当前科目"]')?.value === 'math'`, 'subject math');
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('FLOW_MARKER') === true`,
      'canvas panel iframe',
    );
    await page.waitForIframe(
      `typeof window.sparkel === 'object' && !!window.sparkel.canvas && document.getElementById('label')?.textContent === 'MMMM' && typeof window.__clicks === 'number' && document.readyState === 'complete'`,
      'canvas panel script ready',
    );
    await waitBridgeInitialized(page, 'canvas');
    let rect = await iframeRect(page);

    // ---------- 1) structure / initial view / legacy flow ----------
    const init = await page.iframeEval(`(() => {
      const vp = document.getElementById('sparkel-viewport');
      const world = document.getElementById('sparkel-world');
      const api = window.sparkel.canvas;
      const wr = world.getBoundingClientRect();
      const fr = document.getElementById('flow').getBoundingClientRect();
      const inline = {
        vpPosition: getComputedStyle(vp).position,
        vpOverflow: getComputedStyle(vp).overflow,
        worldTransform: getComputedStyle(world).transform,
        worldWidth: Math.round(wr.width),
        worldLeft: Math.round(wr.left),
        worldTop: Math.round(wr.top),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        flowLeft: fr.left,
        flowTop: fr.top,
        flowWidth: fr.width,
        view: api.getView(),
        methods: ['getView','setView','resetView','centerOn','screenToWorld','worldToScreen'].every((k) => typeof api[k] === 'function'),
        minScale: api.MIN_SCALE,
        maxScale: api.MAX_SCALE,
      };
      window.__savedIframeMarker = 1;
      return inline;
    })()`);
    check(
      'canvas-initial-structure',
      init.vpPosition === 'fixed' &&
        init.vpOverflow === 'hidden' &&
        init.worldTransform === 'matrix(1, 0, 0, 1, 0, 0)' &&
        Math.abs(init.worldWidth - init.innerWidth) <= 1 &&
        init.worldLeft === 0 &&
        init.worldTop === 0 &&
        near(init.view.x, 0) &&
        near(init.view.y, 0) &&
        near(init.view.scale, 1) &&
        init.methods &&
        init.minScale === 0.1 &&
        init.maxScale === 8 &&
        init.flowWidth > 50 &&
        init.flowLeft < 40 &&
        init.flowTop < 60,
      JSON.stringify(init),
    );
    const W = init.innerWidth;
    const H = init.innerHeight;
    const toPage = (x, y) => ({ x: Math.round(rect.left + x), y: Math.round(rect.top + y) });

    // ---------- 2) interactive elements: click + drag do not pan ----------
    const btnPoint = await iframeElementPoint(page, `document.getElementById('btn')`);
    const inpPoint = await iframeElementPoint(page, `document.getElementById('inp')`);
    const flagPoint = await iframeElementPoint(page, `document.getElementById('flag')`);
    await waitIframePointerReady(page, btnPoint);

    await page.clickAt(btnPoint.x, btnPoint.y);
    await page.waitForIframe(`window.__clicks === 1`, 'button click counted');
    const viewAfterClick = await iframeView(page);
    await page.clickAt(inpPoint.x, inpPoint.y);
    await page.waitForIframe(`document.activeElement && document.activeElement.id === 'inp'`, 'input focused');
    const focusOk = await page.iframeEval(`document.activeElement && document.activeElement.id === 'inp'`);
    await page.drag(flagPoint.x, flagPoint.y, flagPoint.x + 50, flagPoint.y + 40, 3);
    const viewAfterFlagDrag = await iframeView(page);
    await page.clickAt(flagPoint.x, flagPoint.y);
    await page.waitForIframe(`window.__flagClicks === 1`, 'flag click counted');
    await page.drag(inpPoint.x, inpPoint.y, inpPoint.x + 60, inpPoint.y + 30, 3);
    const viewAfterInputDrag = await iframeView(page);
    await page.drag(btnPoint.x, btnPoint.y, btnPoint.x + 60, btnPoint.y + 40, 3);
    const viewAfterButtonDrag = await iframeView(page);
    const interactiveState = await page.iframeEval(`({ clicks: window.__clicks, inpDown: window.__inpDown, flagClicks: window.__flagClicks })`);
    check(
      'canvas-interactive-no-pan',
      near(viewAfterClick.x, 0) &&
        near(viewAfterClick.y, 0) &&
        near(viewAfterClick.scale, 1) &&
        focusOk &&
        interactiveState.inpDown >= 1 &&
        near(viewAfterFlagDrag.x, 0) &&
        near(viewAfterFlagDrag.y, 0) &&
        near(viewAfterInputDrag.x, 0) &&
        near(viewAfterInputDrag.y, 0) &&
        near(viewAfterButtonDrag.x, 0) &&
        near(viewAfterButtonDrag.y, 0) &&
        interactiveState.clicks === 1 &&
        interactiveState.flagClicks === 1 &&
        viewAfterFlagDrag.scale === 1,
      `afterClick=${JSON.stringify(viewAfterClick)} flag=${JSON.stringify(viewAfterFlagDrag)} input=${JSON.stringify(viewAfterInputDrag)} btn=${JSON.stringify(viewAfterButtonDrag)} state=${JSON.stringify(interactiveState)}`,
    );

    // ---------- 3) blank-background drag pans (no boundary clamp) ----------
    await page.iframeEval('window.sparkel.canvas.resetView()');
    rect = await iframeRect(page);
    const startX = Math.round(W * 0.55);
    const startY = Math.round(H * 0.55);
    const p1 = toPage(startX, startY);
    const p2 = toPage(startX + 300, startY + 200);
    await page.drag(p1.x, p1.y, p2.x, p2.y, 6);
    const viewAfterDrag = await iframeView(page);
    const negRect = await page.iframeEval(`(() => { const r = document.getElementById('neg').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
    check(
      'canvas-blank-drag-pan-negative-content',
      near(viewAfterDrag.x, 300, 2) &&
        near(viewAfterDrag.y, 200, 2) &&
        near(viewAfterDrag.scale, 1) &&
        negRect.left < W &&
        negRect.left + negRect.width > 0 &&
        negRect.top < H &&
        negRect.top + negRect.height > 0,
      `view=${JSON.stringify(viewAfterDrag)} neg=${JSON.stringify(negRect)}`,
    );

    // accumulate far pan without clamping
    for (let i = 0; i < 3; i += 1) {
      const a = toPage(W - 120, H - 120);
      const b = toPage(W - 720, H - 620);
      await page.drag(a.x, a.y, b.x, b.y, 4);
    }
    const viewFarPan = await iframeView(page);
    const farHelper = await page.iframeEval(`window.sparkel.canvas.setView({ x: -99999, y: 55555, scale: 1 }).x === -99999 && window.sparkel.canvas.getView().y === 55555`);
    await page.iframeEval('window.sparkel.canvas.resetView()');
    check(
      'canvas-pan-unbounded',
      viewFarPan.x < -1000 && viewFarPan.y < -1000 && farHelper === true,
      `view=${JSON.stringify(viewFarPan)} helper=${farHelper}`,
    );

    // pointer leaves iframe mid-drag: no stuck pan
    await page.iframeEval('window.sparkel.canvas.resetView()');
    const leaveStart = toPage(Math.round(W * 0.6), Math.round(H * 0.6));
    await page.mouseMove(leaveStart.x, leaveStart.y);
    await page.mouseDown(leaveStart.x, leaveStart.y);
    await page.mouseMove(leaveStart.x + 20, leaveStart.y + 20, 1);
    await page.mouseMove(leaveStart.x + 30, rect.top - 30, 1);
    await page.mouseUp(leaveStart.x + 30, rect.top - 30);
    await sleep(80);
    await page.mouseMove(leaveStart.x, leaveStart.y);
    await sleep(60);
    const leaveState = await page.iframeEval(`({
      panning: document.getElementById('sparkel-viewport').classList.contains('sparkel-panning'),
      view: window.sparkel.canvas.getView()
    })`);
    const viewAfterLeaveHover = await iframeView(page);
    check(
      'canvas-pan-ends-on-leave-release',
      leaveState.panning === false && near(viewAfterLeaveHover.x, leaveState.view.x) && near(viewAfterLeaveHover.y, leaveState.view.y),
      `state=${JSON.stringify(leaveState)} afterHover=${JSON.stringify(viewAfterLeaveHover)}`,
    );
    await page.iframeEval('window.sparkel.canvas.resetView()');

    // ---------- 4) wheel zoom anchored at cursor + clamp + no outer scroll ----------
    const outerScroll = await page.eval(`(() => {
      const pagePanel = document.getElementById('page-panel');
      if (pagePanel && !pagePanel.__testSpacer) {
        const spacer = document.createElement('div');
        spacer.style.height = '3000px';
        pagePanel.appendChild(spacer);
        pagePanel.__testSpacer = true;
      }
      if (pagePanel) pagePanel.scrollTop = 120;
      return { top: pagePanel ? pagePanel.scrollTop : 0, doc: document.scrollingElement.scrollTop, win: window.scrollY };
    })()`);
    rect = await iframeRect(page);
    const ax = Math.round(W * 0.5);
    const ay = Math.round(H * 0.42);
    const wheelPoint = toPage(ax, ay);
    const localX = wheelPoint.x - rect.left;
    const localY = wheelPoint.y - rect.top;
    const beforeWheel = await page.iframeEval(`({ view: window.sparkel.canvas.getView() })`);
    await page.wheel(wheelPoint.x, wheelPoint.y, -120);
    const afterWheel = await page.iframeEval(`(() => {
      const v = window.sparkel.canvas.getView();
      const ev = window.__lastWheel || { x: 0, y: 0 };
      const beforeWorld = {
        x: (ev.x - ${beforeWheel.view.x}) / ${beforeWheel.view.scale},
        y: (ev.y - ${beforeWheel.view.y}) / ${beforeWheel.view.scale}
      };
      return {
        event: ev,
        view: v,
        beforeWorld,
        afterWorld: window.sparkel.canvas.screenToWorld(ev.x, ev.y),
        prevented: window.__wheelPrevented,
        scrollTop: document.scrollingElement.scrollTop
      };
    })()`);
    const scrollAfter = await page.eval(`(() => {
      const pagePanel = document.getElementById('page-panel');
      return { top: pagePanel ? pagePanel.scrollTop : 0, doc: document.scrollingElement.scrollTop, win: window.scrollY };
    })()`);
    const expectedScale = Math.exp(0.18);
    check(
      'canvas-wheel-zoom-anchor',
      Math.abs(afterWheel.event.x - localX) <= 2 &&
        Math.abs(afterWheel.event.y - localY) <= 2 &&
        Math.abs(afterWheel.view.scale - expectedScale) < 0.02 &&
        near(afterWheel.afterWorld.x, afterWheel.beforeWorld.x, 1e-6) &&
        near(afterWheel.afterWorld.y, afterWheel.beforeWorld.y, 1e-6) &&
        afterWheel.prevented === true &&
        afterWheel.scrollTop === 0 &&
        scrollAfter.top === outerScroll.top &&
        scrollAfter.doc === outerScroll.doc &&
        scrollAfter.win === outerScroll.win,
      `local=${localX.toFixed(2)},${localY.toFixed(2)} after=${JSON.stringify(afterWheel)} scroll=${JSON.stringify(scrollAfter)} initialScroll=${JSON.stringify(outerScroll)}`,
    );

    await page.wheel(wheelPoint.x, wheelPoint.y, -5000);
    const zoomMax = await iframeView(page);
    await page.wheel(wheelPoint.x, wheelPoint.y, 8000);
    const zoomMin = await iframeView(page);
    check(
      'canvas-zoom-clamp',
      near(zoomMax.scale, 8) && near(zoomMin.scale, 0.1),
      `max=${JSON.stringify(zoomMax)} min=${JSON.stringify(zoomMin)}`,
    );
    await page.iframeEval('window.sparkel.canvas.resetView()');

    // ---------- 5) window.sparkel.canvas helper API ----------
    const helper = await page.iframeEval(`(() => {
      const api = window.sparkel.canvas;
      const set1 = api.setView({ x: -100, y: 50, scale: 2 });
      const world = document.getElementById('sparkel-world');
      const transform = getComputedStyle(world).transform;
      const s2w = api.screenToWorld(0, 0);
      const w2s = api.worldToScreen(50, -25);
      const ignored = api.setView({ x: NaN, y: 'bad', scale: NaN });
      const centered = api.centerOn(1000, -500);
      const centerScreen = api.worldToScreen(1000, -500);
      const clampedHigh = api.setView({ scale: 99 }).scale;
      const clampedLow = api.setView({ scale: 0.001 }).scale;
      const reset = api.resetView();
      return {
        set1,
        transform,
        s2w,
        w2s,
        ignoredAfter: ignored,
        centered,
        centerScreen,
        clampedHigh,
        clampedLow,
        reset,
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
    })()`);
    check(
      'canvas-helper-api',
      near(helper.set1.x, -100) &&
        near(helper.set1.y, 50) &&
        near(helper.set1.scale, 2) &&
        helper.transform === 'matrix(2, 0, 0, 2, -100, 50)' &&
        near(helper.s2w.x, 50, 1e-6) &&
        near(helper.s2w.y, -25, 1e-6) &&
        near(helper.w2s.x, 0, 1e-6) &&
        near(helper.w2s.y, 0, 1e-6) &&
        near(helper.ignoredAfter.x, -100) &&
        near(helper.ignoredAfter.y, 50) &&
        near(helper.ignoredAfter.scale, 2) &&
        near(helper.centerScreen.x, helper.vw / 2, 1e-6) &&
        near(helper.centerScreen.y, helper.vh / 2, 1e-6) &&
        near(helper.centered.scale, 2) &&
        near(helper.clampedHigh, 8) &&
        near(helper.clampedLow, 0.1) &&
        near(helper.reset.x, 0) &&
        near(helper.reset.y, 0) &&
        near(helper.reset.scale, 1),
      JSON.stringify(helper),
    );

    // ---------- 6) capture matches current viewport (pan / zoom / far / negative) ----------
    const capW = Math.min(1280, W);
    const capture = async (mode, panelPath = 'math/canvas.html') => {
      const args = { panel_path: panelPath, timeout_ms: 2500 };
      if (mode) args.mode = mode;
      return rpc.ok('panel_capture', args);
    };

    await page.iframeEval('window.sparkel.canvas.resetView()');
    const capDefault = await capture();
    const capDefaultPixels = await decodeCapture(page, capDefault.image, [[130, 130], [40, 80]]);
    check(
      'canvas-capture-default-view',
      capDefault.mode === 'rasterizer' &&
        capDefaultPixels.width === capW &&
        capDefaultPixels.height === H &&
        isRed(capDefaultPixels.samples[0]) &&
        isWhite(capDefaultPixels.samples[1]),
      `mode=${capDefault.mode} size=${capDefaultPixels.width}x${capDefaultPixels.height} samples=${JSON.stringify(capDefaultPixels.samples)}`,
    );

    await page.iframeEval('window.sparkel.canvas.setView({ x: -80, y: -60, scale: 1 })');
    const panView = await iframeView(page);
    const capPan = await capture('rasterizer');
    const capPanPixels = await decodeCapture(page, capPan.image, [[50, 70], [130, 130]]);
    check(
      'canvas-capture-panned',
      capPan.mode === 'rasterizer' &&
        capPanPixels.width === capW &&
        capPanPixels.height === H &&
        isRed(capPanPixels.samples[0]) &&
        isWhite(capPanPixels.samples[1]),
      `mode=${capPan.mode} samples=${JSON.stringify(capPanPixels.samples)}`,
    );
    check(
      'canvas-capture-view-and-diagnostics',
      capPan.width === capW &&
        capPan.height === H &&
        capPan.view &&
        near(capPan.view.x, panView.x) &&
        near(capPan.view.y, panView.y) &&
        near(capPan.view.scale, panView.scale) &&
        capPan.diagnostics &&
        capPan.diagnostics.element_count > 0 &&
        capPan.diagnostics.text_length > 0 &&
        capPan.diagnostics.non_background_ratio > 0 &&
        capPan.diagnostics.non_background_ratio <= 1,
      `view=${JSON.stringify(capPan.view)} panelView=${JSON.stringify(panView)} diagnostics=${JSON.stringify(capPan.diagnostics)}`,
    );

    await page.iframeEval('window.sparkel.canvas.setView({ x: 0, y: 0, scale: 2 })');
    const labelRect = await page.iframeEval(`(() => {
      const r = document.getElementById('label').getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    })()`);
    const capZoom = await capture('rasterizer');
    const capZoomPixels = await decodeCapture(page, capZoom.image, [[260, 260], [130, 130]], {
      left: labelRect.left,
      top: labelRect.top,
      right: labelRect.right,
      bottom: labelRect.bottom,
      test: 'blue',
    });
    check(
      'canvas-capture-zoomed-and-text-scaled',
      capZoom.mode === 'rasterizer' &&
        capZoomPixels.width === capW &&
        capZoomPixels.height === H &&
        isRed(capZoomPixels.samples[0]) &&
        isWhite(capZoomPixels.samples[1]) &&
        capZoomPixels.regionCount > 100,
      `samples=${JSON.stringify(capZoomPixels.samples)} labelRect=${JSON.stringify(labelRect)} bluePixels=${capZoomPixels.regionCount}`,
    );

    await page.iframeEval('window.sparkel.canvas.centerOn(5030, 4030)');
    const capFar = await capture('rasterizer');
    const farCenter = [Math.round(W / 2), Math.round(H / 2)];
    const capFarPixels = await decodeCapture(page, capFar.image, [farCenter, [40, 80]]);
    check(
      'canvas-capture-far-coordinates',
      capFar.mode === 'rasterizer' &&
        isBlue(capFarPixels.samples[0]) &&
        isWhite(capFarPixels.samples[1]),
      `center=${JSON.stringify(farCenter)} samples=${JSON.stringify(capFarPixels.samples)}`,
    );

    await page.iframeEval('window.sparkel.canvas.centerOn(-270, -170)');
    const capNeg = await capture('rasterizer');
    const capNegPixels = await decodeCapture(page, capNeg.image, [farCenter]);
    check('canvas-capture-negative-coordinates', capNeg.mode === 'rasterizer' && isGreen(capNegPixels.samples[0]), `samples=${JSON.stringify(capNegPixels.samples)}`);

    const blankTab = await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/zzblank.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('BLANK_MARKER') === true`,
      'blank panel srcdoc',
    );
    await waitBridgeInitialized(page, 'blank');
    const blankView = await iframeView(page);
    const capBlank = await capture('rasterizer', 'math/zzblank.html');
    check(
      'canvas-capture-blank-diagnostics',
      blankTab &&
        capBlank.mode === 'rasterizer' &&
        capBlank.view &&
        near(capBlank.view.x, blankView.x) &&
        near(capBlank.view.y, blankView.y) &&
        near(capBlank.view.scale, blankView.scale) &&
        capBlank.diagnostics &&
        capBlank.diagnostics.element_count > 0 &&
        capBlank.diagnostics.text_length === 0 &&
        capBlank.diagnostics.non_background_ratio < 0.01,
      `view=${JSON.stringify(capBlank.view)} diagnostics=${JSON.stringify(capBlank.diagnostics)}`,
    );

    // ---------- 7) legacy simple flow panel still renders ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/simple.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('SIMPLE_MARKER') === true`,
      'simple panel srcdoc',
    );
    await page.waitForIframe(`document.querySelector('h1')?.textContent === 'SIMPLE_MARKER'`, 'simple panel ready');
    await waitBridgeInitialized(page, 'simple');
    rect = await iframeRect(page);
    const simpleInfo = await page.iframeEval(`(() => {
      const world = document.getElementById('sparkel-world');
      const wr = world.getBoundingClientRect();
      const hr = document.querySelector('h1').getBoundingClientRect();
      return {
        hasViewport: !!document.getElementById('sparkel-viewport'),
        hasWorld: !!world,
        worldWidth: Math.round(wr.width),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        h1: { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom, width: hr.width, height: hr.height },
        view: window.sparkel.canvas.getView(),
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    })()`);
    const capSimple = await capture('rasterizer', 'math/simple.html');
    const simpleSamples = [[W - 30, H - 30], [Math.round(simpleInfo.h1.left + 10), Math.round(simpleInfo.h1.top + simpleInfo.h1.height / 2)]];
    const simplePixels = await decodeCapture(page, capSimple.image, simpleSamples, {
      left: simpleInfo.h1.left,
      top: simpleInfo.h1.top,
      right: simpleInfo.h1.right,
      bottom: simpleInfo.h1.bottom,
      test: 'dark',
    });
    check(
      'legacy-simple-panel-renders',
      simpleInfo.hasViewport &&
        simpleInfo.hasWorld &&
        Math.abs(simpleInfo.worldWidth - simpleInfo.innerWidth) <= 1 &&
        near(simpleInfo.view.scale, 1) &&
        simpleInfo.h1.width > 100 &&
        simpleInfo.h1.left < 60 &&
        simpleInfo.h1.top < 80 &&
        isLegacyBg(simplePixels.samples[0]) &&
        simplePixels.regionCount > 20 &&
        capSimple.mode === 'rasterizer',
      `info=${JSON.stringify(simpleInfo)} samples=${JSON.stringify(simplePixels.samples)} darkPixels=${simplePixels.regionCount}`,
    );

    // ---------- 8) CSP first-injection survives fake <head>, bridge nonce, navigation lock ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/probe.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('PROBE_MARKER') === true`,
      'probe panel srcdoc',
    );
    const probeDoc = await page.eval(`document.querySelector('.panel-frame')?.getAttribute('srcdoc') || ''`);
    check(
      'probe-csp-meta-before-fake-head',
      probeDoc.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"') &&
        probeDoc.indexOf('Content-Security-Policy') < probeDoc.indexOf('<!-- <head> -->') &&
        probeDoc.includes("form-action 'none'") &&
        probeDoc.includes("base-uri 'none'"),
      `head=${probeDoc.slice(0, 80)}`,
    );
    await page.waitForIframe(`document.getElementById('probe')?.textContent === 'PROBE_MARKER'`, 'probe panel ready');
    await waitBridgeInitialized(page, 'probe');
    const cspProbe = await waitFor(async () => {
      try {
        return await page.iframeEval(`(() => {
          if (!Array.isArray(window.__cspViolations) || window.__cspViolations.length === 0) return null;
          if (String(window.__fetchResult).startsWith('pending')) return null;
          return { violations: window.__cspViolations, fetchResult: window.__fetchResult };
        })()`);
      } catch {
        return null;
      }
    }, 6000, 'CSP probe result');
    check(
      'probe-csp-blocks-connect-despite-fake-head',
      cspProbe.violations.includes('connect-src') && String(cspProbe.fetchResult).startsWith('blocked:'),
      JSON.stringify(cspProbe),
    );

    await page.iframeEval(`(() => {
      window.parent.postMessage({ v: 1, ns: 'ss', nonce: 'deadbeef', type: 'event', payload: { kind: 'forged_nonce', data: {} } }, '*');
      window.ss.event('legit_probe', { ok: true });
      return true;
    })()`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some((e) => e.type === 'event' && e.payload?.kind === 'legit_probe');
    }, 5000, 'legit bridge event');
    await sleep(200);
    const logAfterForge = await rpc.ok('panel_events');
    check(
      'probe-forged-nonce-rejected',
      logAfterForge.events.some((e) => e.type === 'event' && e.payload?.kind === 'legit_probe') &&
        !logAfterForge.events.some((e) => e.type === 'event' && e.payload?.kind === 'forged_nonce'),
      `kinds=${logAfterForge.events.filter((e) => e.type === 'event').map((e) => e.payload?.kind).join(',')}`,
    );

    await page
      .iframeEval(`window.location.href = 'http://127.0.0.1:${staticInfo.port}/navigated.html'`)
      .catch(() => undefined);
    await waitFor(async () => {
      try {
        return await page.iframeEval(`document.body?.dataset?.nav === '1'`);
      } catch {
        return false;
      }
    }, 6000, 'iframe navigation');
    const navErr = await waitFor(
      () => page.eval(`(() => { const el = document.querySelector('.panel-error'); return el && el.textContent.includes('桥接已停用') ? el.textContent : null; })()`),
      5000,
      'navigation error banner',
    );
    await sleep(350);
    const logAfterNav = await rpc.ok('panel_events');
    check(
      'probe-navigation-disables-bridge',
      Boolean(navErr) &&
        !logAfterNav.events.some((e) => e.type === 'event' && String(e.payload?.kind ?? '').startsWith('after_nav')),
      `err=${navErr} kinds=${logAfterNav.events.filter((e) => e.type === 'event').map((e) => e.payload?.kind).join(',')}`,
    );

    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('.panel-actions button')].find((el) => el.textContent.includes('重载'));
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('PROBE_MARKER') === true`,
      'probe panel reloaded after navigation',
    );
    await page.waitForIframe(`document.getElementById('probe')?.textContent === 'PROBE_MARKER'`, 'reloaded probe ready');
    const saveDisabled = await page.eval(`(() => {
      const btn = [...document.querySelectorAll('.panel-actions button')].find((el) => el.textContent.includes('保存'));
      return btn ? btn.disabled : null;
    })()`);
    check('save-button-disabled-when-clean', saveDisabled === true, `disabled=${saveDisabled}`);

    await rpc.ok('panel_edit', {
      panel_path: 'math/probe.html',
      edits: [{ old: 'PROBE_MARKER', new: 'PROBE_MARKER_EDITED' }],
    });
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('PROBE_MARKER_EDITED') === true`,
      'probe panel dirty refresh',
    );
    await waitFor(
      () =>
        page.eval(`(() => {
          const btn = [...document.querySelectorAll('.panel-actions button')].find((el) => el.textContent.includes('保存'));
          return btn ? btn.disabled === false : false;
        })()`),
      5000,
      'save button enabled when dirty',
    );
    const saveEnabled = await page.eval(`(() => {
      const btn = [...document.querySelectorAll('.panel-actions button')].find((el) => el.textContent.includes('保存'));
      return btn ? btn.disabled === false : false;
    })()`);
    check('save-button-enabled-when-dirty', saveEnabled === true, `enabled=${saveEnabled}`);

    // ---------- 9) bridge: messages before ready ignored, ready/Nav locks, capture errors ----------
    await page.eval(`(() => {
      window.__origFetchForBridge = window.fetch;
      window.__externalFetchUrls = [];
      window.__fetchGate = null;
      window.__releaseExternalFetch = null;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/external.fetch')) {
          let target = '';
          try {
            target = JSON.parse(String(args[1]?.body ?? '{}')).url ?? '';
          } catch {
            target = '';
          }
          window.__externalFetchUrls.push(target);
          const gate = window.__fetchGate;
          if (gate && target.includes(gate.match)) await gate.promise;
        }
        return window.__origFetchForBridge(...args);
      };
      return true;
    })()`);
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/zbridge.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('BRIDGE_PANEL') === true`,
      'bridge panel srcdoc',
    );
    await page.waitForIframe(`typeof window.__sendReady === 'function'`, 'bridge panel script loaded');
    await sleep(250);
    const preReadyState = await page.iframeEval(`({ replies: window.__replies.length, captures: window.__captures.length })`);
    const preReadyEvents = await rpc.ok('panel_events');
    const preReadyFetchUrls = await page.eval(`window.__externalFetchUrls.slice()`);
    check(
      'bridge-pre-ready-messages-queued-until-ready',
      preReadyState.replies === 0 &&
        preReadyState.captures === 0 &&
        !preReadyEvents.events.some((e) => e.type === 'event' && e.payload?.kind === 'pre_ready_event') &&
        !preReadyFetchUrls.some((u) => String(u).includes('pre-ready')),
      `state=${JSON.stringify(preReadyState)} urls=${JSON.stringify(preReadyFetchUrls)}`,
    );

    await page.iframeEval(`window.__sendReady()`);
    await page.waitFor(
      `document.querySelector('.panel-bridge')?.textContent.includes('ready') === true`,
      'bridge ready logged',
    );
    await waitFor(async () => {
      const [log, state, urls, replyCount] = await Promise.all([
        rpc.ok('panel_events'),
        page.iframeEval(`window.__replies`),
        page.eval(`window.__externalFetchUrls.slice()`),
        page.iframeEval(`window.__replies.length`),
      ]);
      return (
        log.events.some((e) => e.type === 'event' && e.payload?.kind === 'pre_ready_event') &&
        log.events.some(
          (e) => e.type === 'state' && e.payload?.state?.pre_ready_state === 1,
        ) &&
        urls.some((u) => String(u).includes('pre-ready')) &&
        state.length > 0 &&
        replyCount > 0 &&
        state.some((r) => r.id === 'pre-ready-fetch' && typeof r.payload?.ok === 'boolean')
      );
    }, 5000, 'pre-ready messages replayed after ready');
    const preReadyReplay = await page.iframeEval(`window.__replies`);
    check(
      'bridge-pre-ready-messages-replayed-after-ready',
      preReadyReplay.some((r) => r.id === 'pre-ready-fetch' && typeof r.payload?.ok === 'boolean'),
      JSON.stringify(preReadyReplay.map((r) => ({ id: r.id, ok: r.payload?.ok }))),
    );
    await page.iframeEval(`window.ss.event('post_ready_event', { ok: true })`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some((e) => e.type === 'event' && e.payload?.kind === 'post_ready_event');
    }, 5000, 'post-ready bridge event');

    await page.eval(`(() => {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      window.__fetchGate = { match: 'after-ready', promise };
      window.__releaseExternalFetch = release;
      return true;
    })()`);
    await page.iframeEval(`window.ss.post('fetch', { url: 'http://127.0.0.1:9/after-ready' }, 'nav-fetch')`);
    await page.waitFor(
      `window.__externalFetchUrls.some((u) => String(u).includes('after-ready')) === true`,
      'delayed external.fetch started',
    );
    await page
      .iframeEval(`window.location.href = 'http://127.0.0.1:${staticInfo.port}/navigated.html'`)
      .catch(() => undefined);
    await waitFor(async () => {
      try {
        return await page.iframeEval(`document.body?.dataset?.nav === '1'`);
      } catch {
        return false;
      }
    }, 6000, 'bridge iframe navigation');
    const bridgeNavErr = await waitFor(
      () => page.eval(`(() => { const el = document.querySelector('.panel-error'); return el && el.textContent.includes('桥接已停用') ? el.textContent : null; })()`),
      5000,
      'bridge navigation banner',
    );
    await page.eval(`window.__releaseExternalFetch && window.__releaseExternalFetch(); true`);
    await sleep(350);
    const navBridgeState = await page.iframeEval(`({ fetchReply: window.__gotFetchReply, capture: window.__gotCapture })`);
    const capAfterNav = await rpc.ok('panel_capture', { panel_path: 'math/zbridge.html', timeout_ms: 1500 });
    await sleep(150);
    const navCaptureState = await page.iframeEval(`window.__gotCapture`);
    check(
      'bridge-navigation-blocks-fetch-reply-and-capture',
      Boolean(bridgeNavErr) &&
        navBridgeState.fetchReply === null &&
        navBridgeState.capture === null &&
        capAfterNav.image_unavailable === true &&
        capAfterNav.attempts?.some((a) => a.error === 'panel_navigated') &&
        navCaptureState === null,
      `err=${bridgeNavErr} state=${JSON.stringify(navBridgeState)} cap=${JSON.stringify(capAfterNav)} capture=${JSON.stringify(navCaptureState)}`,
    );

    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('.panel-actions button')].find((el) => el.textContent.includes('重载'));
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('BRIDGE_PANEL') === true`,
      'bridge panel reloaded',
    );
    await page.waitForIframe(`typeof window.__sendReady === 'function'`, 'reloaded bridge script loaded');
    const capNotReady = await rpc.ok('panel_capture', { panel_path: 'math/zbridge.html', timeout_ms: 1500 });
    const notReadyCapture = await page.iframeEval(`window.__captures.length`);
    check(
      'bridge-capture-not-ready-replies-error',
      capNotReady.image_unavailable === true &&
        capNotReady.attempts?.some((a) => a.error === 'panel_not_ready') &&
        notReadyCapture === 0,
      `cap=${JSON.stringify(capNotReady)} captures=${notReadyCapture}`,
    );

    await page.iframeEval(`window.__sendReady()`);
    await waitFor(
      () => page.eval(`document.querySelector('.panel-bridge')?.textContent.includes('ready') === true`),
      5000,
      'reloaded bridge ready',
    );
    await page.eval(`(() => {
      window.__portPostDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'postMessage');
      const orig = MessagePort.prototype.postMessage;
      window.__blockedPortPosts = [];
      MessagePort.prototype.postMessage = function (...args) {
        const data = args[0];
        if (data && data.ns === 'ss' && data.type === 'capture') {
          window.__blockedPortPosts.push(data);
          return;
        }
        return orig.apply(this, args);
      };
      return true;
    })()`);
    const pendingReloadCap = rpc.ok('panel_capture', { panel_path: 'math/zbridge.html', timeout_ms: 2000 });
    await waitFor(
      () => page.eval(`document.querySelector('.panel-bridge')?.textContent.includes('capture.rasterizer request') === true`),
      5000,
      'capture pending',
    );
    await rpc.ok('panel_reload', { panel_path: 'math/zbridge.html', discard_draft: true });
    const capReloaded = await pendingReloadCap;
    await page.eval(`(() => {
      if (window.__portPostDesc) Object.defineProperty(MessagePort.prototype, 'postMessage', window.__portPostDesc);
      window.__fetchGate = null;
      return true;
    })()`);
    check(
      'bridge-reset-replies-pending-capture',
      capReloaded.image_unavailable === true &&
        capReloaded.attempts?.some((a) => a.error === 'panel_reloaded'),
      JSON.stringify(capReloaded),
    );

    // ---------- 9a) auto runtime/console error capture with bridge throttle ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/zerr.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('AUTO_ERROR_PANEL') === true`,
      'auto error panel srcdoc',
    );
    await page.waitForIframe(`typeof window.__triggerFlood === 'function'`, 'auto error panel script loaded');
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some(
        (e) =>
          e.type === 'error' &&
          e.payload?.auto === true &&
          e.payload?.kind === 'error' &&
          String(e.payload?.message).includes('boom-load'),
      );
    }, 5000, 'auto window error from panel load');
    await page.iframeEval(`(() => {
      window.__triggerTimerThrow();
      Promise.reject(new Error('boom-reject'));
      console.error('boom-console', { code: 42 });
      return true;
    })()`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      const auto = log.events.filter((e) => e.type === 'error' && e.payload?.auto === true);
      return (
        auto.some((e) => e.payload?.kind === 'error' && String(e.payload?.message).includes('boom-timer')) &&
        auto.some((e) => e.payload?.kind === 'unhandledrejection' && String(e.payload?.message).includes('boom-reject')) &&
        auto.some((e) => e.payload?.kind === 'console.error' && String(e.payload?.message).includes('boom-console'))
      );
    }, 5000, 'auto timer error, rejection and console.error');
    const autoLog = await rpc.ok('panel_events');
    const autoEvents = autoLog.events.filter((e) => e.type === 'error' && e.payload?.auto === true);
    const loadErr = autoEvents.find((e) => e.payload?.kind === 'error' && String(e.payload?.message).includes('boom-load'));
    const timerErr = autoEvents.find((e) => e.payload?.kind === 'error' && String(e.payload?.message).includes('boom-timer'));
    const rejErr = autoEvents.find(
      (e) => e.payload?.kind === 'unhandledrejection' && String(e.payload?.message).includes('boom-reject'),
    );
    const consoleErr = autoEvents.find(
      (e) => e.payload?.kind === 'console.error' && String(e.payload?.message).includes('boom-console'),
    );
    const autoEventsPath = path.join(ws, 'math', '.sparkel', 'events.jsonl');
    const autoHostLines = fs.existsSync(autoEventsPath)
      ? fs
          .readFileSync(autoEventsPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter(
            (l) =>
              l.kind === 'panel.error' &&
              l.payload?.panel_path === 'math/zerr.html' &&
              l.payload?.payload?.auto === true,
          )
      : [];
    check(
      'bridge-auto-captures-runtime-rejection-console',
      Boolean(loadErr && timerErr && rejErr && consoleErr) &&
        typeof loadErr.payload?.stack === 'string' &&
        loadErr.payload.stack.length > 0 &&
        typeof rejErr.payload?.reason === 'string' &&
        rejErr.payload.reason.includes('boom-reject') &&
        consoleErr.payload?.message.includes('{"code":42}') &&
        ['error', 'unhandledrejection', 'console.error'].every((kind) =>
          autoHostLines.some(
            (l) =>
              l.source === 'panel' &&
              l.actor === 'user' &&
              l.payload?.payload?.kind === kind &&
              l.payload?.payload?.auto === true,
          ),
        ),
      `bridgeKinds=${autoEvents.map((e) => e.payload?.kind).join(',')} hostRecords=${autoHostLines.length}`,
    );

    await page.iframeEval(`window.__triggerDupFlood(); true`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some(
        (e) => e.type === 'error' && e.payload?.auto === true && String(e.payload?.message).includes('dup-flood'),
      );
    }, 5000, 'duplicate flood first error');
    await sleep(300);
    const dupLog = await rpc.ok('panel_events');
    const dupCount = dupLog.events.filter(
      (e) => e.type === 'error' && e.payload?.auto === true && String(e.payload?.message).includes('dup-flood'),
    ).length;
    check('bridge-auto-error-dedupes-identical', dupCount === 1, `dupCount=${dupCount}`);

    await sleep(1100);
    await page.iframeEval(`(() => {
      window.__triggerCsp();
      window.__triggerCsp();
      return true;
    })()`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some(
        (e) =>
          e.type === 'error' &&
          e.payload?.auto === true &&
          e.payload?.kind === 'csp' &&
          String(e.payload?.blockedURI).includes('example.invalid'),
      );
    }, 5000, 'auto csp violation');
    await sleep(300);
    const cspLog = await rpc.ok('panel_events');
    const cspEvents = cspLog.events.filter(
      (e) =>
        e.type === 'error' &&
        e.payload?.auto === true &&
        e.payload?.kind === 'csp' &&
        String(e.payload?.blockedURI).includes('example.invalid'),
    );
    const cspErr = cspEvents[0];
    const cspHostLines = fs.existsSync(autoEventsPath)
      ? fs
          .readFileSync(autoEventsPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter(
            (l) =>
              l.kind === 'panel.error' &&
              l.payload?.panel_path === 'math/zerr.html' &&
              l.payload?.payload?.auto === true &&
              l.payload?.payload?.kind === 'csp',
          )
      : [];
    check(
      'bridge-auto-captures-csp-violation',
      Boolean(cspErr) &&
        cspErr.payload?.violatedDirective === 'connect-src' &&
        cspErr.payload?.effectiveDirective === 'connect-src' &&
        String(cspErr.payload?.blockedURI).includes('example.invalid') &&
        String(cspErr.payload?.message).includes('connect-src blocked') &&
        typeof cspErr.payload?.sourceFile === 'string' &&
        typeof cspErr.payload?.lineNumber === 'number' &&
        typeof cspErr.payload?.columnNumber === 'number' &&
        cspEvents.filter((e) => String(e.payload?.message).includes('example.invalid')).length === 1 &&
        cspHostLines.length === 1 &&
        cspHostLines[0].source === 'panel' &&
        cspHostLines[0].actor === 'user' &&
        cspHostLines[0].payload?.payload?.kind === 'csp' &&
        cspHostLines[0].payload?.payload?.auto === true,
      `cspEvents=${cspEvents.length} hostLines=${cspHostLines.length} payload=${JSON.stringify(cspErr?.payload)}`,
    );

    await sleep(1100);
    await page.iframeEval(`window.__triggerFlood(); true`);
    await waitFor(async () => {
      const log = await rpc.ok('panel_events');
      return log.events.some(
        (e) => e.type === 'error' && e.payload?.auto === true && String(e.payload?.message).includes('flood-'),
      );
    }, 5000, 'flood first error');
    await sleep(400);
    const floodLog = await rpc.ok('panel_events');
    const floodEvents = floodLog.events.filter(
      (e) => e.type === 'error' && e.payload?.auto === true && String(e.payload?.message).includes('flood-'),
    );
    const floodDistinct = floodEvents.filter((e) => !String(e.payload?.message).includes('dup-flood')).length;
    const allFloodDistinct = new Set(
      floodEvents.map((e) => String(e.payload?.message)).filter((m) => m.includes('flood-') && !m.includes('dup-flood')),
    ).size;
    check(
      'bridge-auto-error-flood-throttled',
      allFloodDistinct >= 1 && allFloodDistinct <= 10 && floodDistinct < 100,
      `distinct=${allFloodDistinct} records=${floodDistinct}`,
    );

    await waitFor(
      async () => {
        const title = await page.eval(`document.querySelector('.panel-auto-errors')?.getAttribute('title') ?? null`);
        return typeof title === 'string' && title.includes('（error）') && title.includes('flood-');
      },
      5000,
      'auto error header badge shows latest flood error',
    );
    const autoBadge = await page.eval(`(() => {
      const badge = document.querySelector('.panel-auto-errors');
      return {
        banner: document.querySelector('.panel-error')?.textContent ?? null,
        text: badge?.textContent ?? null,
        title: badge?.getAttribute('title') ?? null,
        ariaLabel: badge?.getAttribute('aria-label') ?? null,
      };
    })()`);
    const autoBadgeCount = Number(/×(\d+)/.exec(autoBadge.text ?? '')?.[1] ?? 0);
    check(
      'panel-auto-errors-use-header-badge-not-banner',
      autoBadge.banner === null &&
        autoBadgeCount > 0 &&
        typeof autoBadge.title === 'string' &&
        autoBadge.title.includes('（error）') &&
        autoBadge.title.includes('flood-') &&
        autoBadge.ariaLabel === `面板自动错误 ${autoBadgeCount} 条，点击清除`,
      JSON.stringify(autoBadge),
    );

    await page.iframeEval(`window.ss.error('manual-boom'); true`);
    const manualBanner = await waitFor(
      async () =>
        page.eval(`(() => {
          const el = document.querySelector('.panel-error');
          return el && el.textContent === 'panel error: manual-boom' ? el.textContent : null;
        })()`),
      5000,
      'manual error banner',
    );
    check('panel-manual-error-shows-banner', manualBanner === 'panel error: manual-boom', String(manualBanner));

    const badgeClicked = await page.eval(`(() => {
      const badge = document.querySelector('.panel-auto-errors');
      if (!badge) return false;
      badge.click();
      return true;
    })()`);
    const badgeCleared = await waitFor(
      async () => (await page.eval(`document.querySelector('.panel-auto-errors') === null`)) === true,
      5000,
      'auto error badge cleared on click',
    );
    check('panel-auto-error-badge-clears-on-click', badgeClicked === true && badgeCleared === true);

    // ---------- 9b) ready on the bound port before host iframe load keeps the bridge usable ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/early.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('EARLY_READY_PANEL') === true`,
      'early ready panel srcdoc',
    );
    await page.eval(`(() => { window.__earlyFrame = document.querySelector('.panel-frame'); return true; })()`);
    await waitBridgeInitialized(page, 'early-ready');
    await waitFor(async () => {
      const [log, urls, replies] = await Promise.all([
        rpc.ok('panel_events'),
        page.eval(`window.__externalFetchUrls.slice()`),
        page.iframeEval(`window.__earlyReplies`),
      ]);
      return (
        log.events.some((e) => e.type === 'state' && e.payload?.state?.early_ready_state === 1) &&
        log.events.some((e) => e.type === 'event' && e.payload?.kind === 'early_ready_event') &&
        urls.some((u) => String(u).includes('early-ready')) &&
        replies.some((r) => r.id === 'early-ready-fetch' && typeof r.payload?.ok === 'boolean')
      );
    }, 5000, 'early ready first-screen messages');
    const earlyState = await page.eval(`(() => ({
      error: document.querySelector('.panel-error')?.textContent ?? null,
      sameFrame: document.querySelector('.panel-frame') === window.__earlyFrame,
    }))()`);
    check(
      'bridge-early-ready-before-load-usable',
      earlyState.error === null && earlyState.sameFrame === true,
      JSON.stringify(earlyState),
    );

    // ---------- 10) R-01: pre-load forged ready then navigate external is rejected ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/zattack.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('ATTACK_PANEL') === true`,
      'attack panel srcdoc',
    );
    await waitFor(async () => {
      try {
        return await page.iframeEval(`document.body?.dataset?.nav === '1'`);
      } catch {
        return false;
      }
    }, 6000, 'attack panel navigated');
    const attackNavErr = await waitFor(
      () => page.eval(`(() => { const el = document.querySelector('.panel-error'); return el && el.textContent.includes('桥接已停用') ? el.textContent : null; })()`),
      5000,
      'attack navigation banner',
    );
    await sleep(400);
    const attackState = await page.iframeEval(`({ reply: window.__gotFetchReply, capture: window.__gotCapture })`);
    const attackEvents = await rpc.ok('panel_events');
    const attackFetchUrls = await page.eval(`window.__externalFetchUrls.slice()`);
    check(
      'bridge-preload-ready-navigation-rejected',
      Boolean(attackNavErr) &&
        attackState.reply === null &&
        attackState.capture === null &&
        !attackEvents.events.some(
          (e) =>
            (e.type === 'event' && e.payload?.kind === 'attack_preload_event') ||
            (e.type === 'state' && e.payload?.state?.attack_state === 1),
        ) &&
        !attackFetchUrls.some((u) => String(u).includes('attack-preload')),
      `err=${attackNavErr} state=${JSON.stringify(attackState)} urls=${JSON.stringify(attackFetchUrls)}`,
    );

    // ---------- 10b) R-01: stolen nonce + external page after pre-load navigation is rejected ----------
    await page.eval(`(() => {
      window.__externalFetchUrls = [];
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/zsteal.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('ZSTEAL_PANEL') === true`,
      'zsteal panel srcdoc',
    );
    await waitFor(async () => {
      try {
        return await page.iframeEval(`document.body?.dataset?.steal === '1'`);
      } catch {
        return false;
      }
    }, 6000, 'zsteal external page');
    await waitFor(async () => {
      try {
        return await page.iframeEval(`window.__stealAttemptsDone === true`);
      } catch {
        return false;
      }
    }, 5000, 'zsteal external attempts');
    const stealNavErr = await waitFor(
      () => page.eval(`(() => { const el = document.querySelector('.panel-error'); return el && el.textContent.includes('桥接已停用') ? el.textContent : null; })()`),
      5000,
      'zsteal navigation banner',
    );
    await sleep(350);
    const stealPage = await page.iframeEval(
      `({ nonceLen: window.__nonceLen, fetchReply: window.__gotFetchReply, capture: window.__gotCapture, hostLeak: window.__hostLeak })`,
    );
    const stealCap = await rpc.ok('panel_capture', { panel_path: 'math/zsteal.html', timeout_ms: 1500 });
    await sleep(150);
    const stealPageAfterCap = await page.iframeEval(
      `({ fetchReply: window.__gotFetchReply, capture: window.__gotCapture, hostLeak: window.__hostLeak })`,
    );
    const stealEvents = await rpc.ok('panel_events');
    const stealFetchUrls = await page.eval(`window.__externalFetchUrls.slice()`);
    check(
      'bridge-stolen-nonce-external-rejected',
      Boolean(stealNavErr) &&
        stealPage.nonceLen === 32 &&
        stealPage.fetchReply === null &&
        stealPage.capture === null &&
        stealPage.hostLeak === null &&
        stealPageAfterCap.fetchReply === null &&
        stealPageAfterCap.capture === null &&
        stealPageAfterCap.hostLeak === null &&
        stealCap.image_unavailable === true &&
        stealCap.attempts?.some((a) => a.error === 'panel_navigated') &&
        !stealEvents.events.some(
          (e) =>
            (e.type === 'event' && ['steal_pre_event', 'after_nav_steal_event'].includes(e.payload?.kind)) ||
            (e.type === 'state' &&
              (e.payload?.state?.steal_pre_state === 1 || e.payload?.state?.after_nav_steal_state === 1)),
        ) &&
        !stealFetchUrls.some((u) =>
          ['steal-pre-nav', 'after-nav-steal', 'after-nav-steal-port'].some((s) => String(u).includes(s)),
        ),
      `page=${JSON.stringify(stealPage)} afterCap=${JSON.stringify(stealPageAfterCap)} cap=${JSON.stringify(stealCap)} urls=${JSON.stringify(stealFetchUrls)}`,
    );

    await page
      .iframeEval(`window.location.href = 'http://127.0.0.1:${staticInfo.port}/navigated.html?second=1'`)
      .catch(() => undefined);
    await waitFor(async () => {
      try {
        return await page.iframeEval(`document.body?.dataset?.nav === '1'`);
      } catch {
        return false;
      }
    }, 6000, 'zsteal second navigation');
    await sleep(350);
    const afterSecondNavLog = await rpc.ok('panel_events');
    await waitFor(
      () => page.eval(`document.querySelector('.panel-error')?.textContent.includes('桥接已停用') === true`),
      5000,
      'zsteal banner persists after extra load',
    );
    check(
      'bridge-extra-load-keeps-bridge-disabled',
      !afterSecondNavLog.events.some((e) => e.type === 'event' && e.payload?.kind === 'after_nav_nonce'),
      `kinds=${afterSecondNavLog.events.filter((e) => e.type === 'event').map((e) => e.payload?.kind).join(',')}`,
    );
    await page.eval(`window.fetch = window.__origFetchForBridge; true`);

    // ---------- 11) N2: refreshToken only remounts the active panel when its content changed ----------
    await page.eval(`(() => {
      const tab = [...document.querySelectorAll('.panel-tab')].find((el) => el.getAttribute('title') === 'math/n2target.html');
      if (tab) tab.click();
      return Boolean(tab);
    })()`);
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('N2_TARGET_V1') === true`,
      'n2 target panel srcdoc',
    );
    await page.waitForIframe(`window.__n2Marker === 'initial'`, 'n2 target panel script');
    await page.iframeEval(`window.__n2Marker = 'KEPT_LIVE'; true`);
    await page.eval(`(() => {
      window.__n2Frame = document.querySelector('.panel-frame');
      window.__n2OrigFetch = window.fetch;
      window.__n2RenderCalls = 0;
      window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/rpc/panel_render')) window.__n2RenderCalls += 1;
        return window.__n2OrigFetch(...args);
      };
      return true;
    })()`);
    await clickSelector(page, `document.getElementById('page-tab-chat')`);
    await page.waitFor(
      `document.getElementById('page-tab-chat')?.getAttribute('aria-selected') === 'true' &&
        Boolean(document.querySelector('.chat-session-select')?.value)`,
      'chat page ready for n2',
      8000,
    );
    await sendChat(page, 'RISK_WRITE:math/n2-note.md');
    await waitFor(async () => {
      try {
        await rpc.ok('fs_read', { path: 'math/n2-note.md' });
        return true;
      } catch {
        return false;
      }
    }, 9000, 'n2 note written by ai');
    await waitChatIdle(page);
    await waitFor(() => page.eval(`window.__n2RenderCalls >= 1`), 5000, 'panel render refresh after note write');
    await sleep(300);
    const n2Kept = await page.eval(`({
      sameFrame: document.querySelector('.panel-frame') === window.__n2Frame,
      srcdocHasTarget: document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('N2_TARGET_V1') === true,
      renders: window.__n2RenderCalls,
    })`);
    const n2Marker = await page.iframeEval(`window.__n2Marker`);
    check(
      'n2-note-write-keeps-active-panel-iframe',
      n2Kept.sameFrame === true &&
        n2Kept.srcdocHasTarget === true &&
        n2Kept.renders >= 1 &&
        n2Marker === 'KEPT_LIVE',
      `kept=${JSON.stringify(n2Kept)} marker=${n2Marker}`,
    );

    await sendChat(page, 'RISK_WRITE:math/n2target.html');
    await page.waitFor(
      `document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('RISK_WRITE_CONTENT') === true`,
      'panel remounted after code change',
      9000,
    );
    await waitChatIdle(page);
    const n2Reloaded = await page.eval(`({
      sameFrame: document.querySelector('.panel-frame') === window.__n2Frame,
      srcdocHas: document.querySelector('.panel-frame')?.getAttribute('srcdoc')?.includes('RISK_WRITE_CONTENT') === true,
    })`);
    check(
      'n2-panel-code-change-reloads-active-panel',
      n2Reloaded.sameFrame === false && n2Reloaded.srcdocHas === true,
      JSON.stringify(n2Reloaded),
    );
    await page.eval(`window.fetch = window.__n2OrigFetch; true`);

    // ---------- 10) workspace switch dirty draft guard ----------
    const dirtyPanels = await rpc.ok('panel_list', {});
    check(
      'workspace-switch-fixture-has-dirty-draft',
      Array.isArray(dirtyPanels.panels) && dirtyPanels.panels.some((p) => p.dirty === true),
      `panels=${JSON.stringify(dirtyPanels.panels.map((p) => ({ path: p.path, dirty: p.dirty })))}`,
    );
    await page.eval(`(() => {
      window.__confirmCalls = [];
      window.__origConfirm = window.confirm;
      window.confirm = (msg) => { window.__confirmCalls.push(msg); return false; };
      return true;
    })()`);
    await clickButtonByText(page, '.shell-topbar button', '切换工作区');
    await waitFor(
      () => page.eval(`window.__confirmCalls.length === 1`),
      5000,
      'dirty draft confirm shown',
    );
    const switchCancel = await page.eval(`({
      overlays: document.querySelectorAll('.ws-overlay').length,
      msg: window.__confirmCalls[0] ?? '',
    })`);
    check(
      'workspace-switch-dirty-cancel-keeps-picker-closed',
      switchCancel.overlays === 0 && /未保存/.test(switchCancel.msg),
      JSON.stringify(switchCancel),
    );
    await page.eval(`(() => {
      window.confirm = (msg) => { window.__confirmCalls.push(msg); return true; };
      return true;
    })()`);
    await clickButtonByText(page, '.shell-topbar button', '切换工作区');
    await page.waitFor(
      `document.querySelectorAll('.ws-overlay').length === 1`,
      'workspace picker opened after confirm',
    );
    const switchConfirm = await page.eval(`({
      overlays: document.querySelectorAll('.ws-overlay').length,
      calls: window.__confirmCalls.length,
    })`);
    check(
      'workspace-switch-dirty-confirm-opens-picker',
      switchConfirm.overlays === 1 && switchConfirm.calls === 2,
      JSON.stringify(switchConfirm),
    );
    await page.eval(`window.confirm = window.__origConfirm; true`);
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
    if (process.env.PANEL_CANVAS_E2E_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log('\nAll panel canvas e2e checks passed.');
  process.exit(0);
}

await main();
