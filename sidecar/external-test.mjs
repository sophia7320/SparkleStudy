#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXTERNAL_MAX_BYTES,
  EXTERNAL_MAX_REDIRECTS,
  EXTERNAL_TIMEOUT_MS,
  fetchExternal,
  hostAllowed,
  isPrivateHostname,
  normalizeAllowlist,
} from './external.mjs';
import { buildPanelDocument, PANEL_CSP } from './host/panel-template.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function expectCode(name, promise, code) {
  try {
    await promise;
    check(name, false, `expected ${code}, got success`);
  } catch (e) {
    check(name, e?.code === code, `code=${e?.code ?? 'none'} message=${e?.message ?? ''}`);
  }
}

async function mockServer() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello-external');
    } else if (url.pathname === '/bytes') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from([0, 1, 2, 255]));
    } else if (url.pathname === '/no-type') {
      res.writeHead(200);
      res.end('raw');
    } else if (url.pathname === '/redirect-ok') {
      res.writeHead(302, { location: '/ok' });
      res.end();
    } else if (url.pathname === '/redirect-abs') {
      res.writeHead(301, { location: 'http://other.example.test/ok' });
      res.end();
    } else if (url.pathname === '/redirect-bad') {
      res.writeHead(302, { location: 'http://evil.test/steal' });
      res.end();
    } else if (url.pathname === '/redirect-private') {
      res.writeHead(302, { location: 'http://127.0.0.1/secret' });
      res.end();
    } else if (url.pathname === '/redirect-ipv6-private') {
      res.writeHead(302, { location: 'http://[::ffff:a9fe:a9fe]/latest/meta-data' });
      res.end();
    } else if (url.pathname.startsWith('/redirect-loop/')) {
      const n = Number(url.pathname.split('/').pop()) || 0;
      res.writeHead(302, { location: `/redirect-loop/${n + 1}` });
      res.end();
    } else if (url.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(4096));
    } else if (url.pathname === '/slow') {
      // never respond; client timeout should fire
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function mockDeps(port, overrides = {}) {
  return {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request: (options) => {
      const { lookup: _lookup, ...rest } = options;
      return http.request({ ...rest, hostname: '127.0.0.1', port });
    },
    ...overrides,
  };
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
        reject(new Error(`sidecar exited early code=${code} stderr=${err.slice(0, 800)}`));
      }
    });
  });
}

function rpcClient(port, token) {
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
  return { ok, err };
}

const tmpDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function main() {
  // ---- 1) pure allowlist / private checks ----
  check(
    'constants',
    EXTERNAL_TIMEOUT_MS === 10000 && EXTERNAL_MAX_BYTES === 5 * 1024 * 1024 && EXTERNAL_MAX_REDIRECTS === 5,
  );
  check(
    'allowlist-matching',
    hostAllowed('example.com', ['example.com']) === true &&
      hostAllowed('a.example.com', ['example.com']) === false &&
      hostAllowed('a.example.com', ['*.example.com']) === true &&
      hostAllowed('a.b.example.com', ['*.example.com']) === true &&
      hostAllowed('example.com', ['*.example.com']) === false &&
      hostAllowed('badexample.com', ['*.example.com']) === false &&
      hostAllowed('api.example.com', []) === false,
  );
  const normalized = normalizeAllowlist(['Example.COM', '*.Example.org', 'example.com']);
  check(
    'allowlist-normalize',
    normalized.length === 2 && normalized[0] === 'example.com' && normalized[1] === '*.example.org',
  );
  const invalidEntries = ['http://example.com', 'example.com/path', 'example.com:80', '*', '*.', 'a..b', '', 7, null];
  let invalidOk = true;
  for (const bad of invalidEntries) {
    try {
      normalizeAllowlist([bad]);
      invalidOk = false;
    } catch (e) {
      if (e.code !== 'E_INVALID_ARG') invalidOk = false;
    }
  }
  check('allowlist-invalid-rejected', invalidOk);
  check(
    'private-hostnames',
    isPrivateHostname('localhost') &&
      isPrivateHostname('foo.localhost') &&
      isPrivateHostname('127.0.0.1') &&
      isPrivateHostname('10.1.2.3') &&
      isPrivateHostname('172.16.0.1') &&
      isPrivateHostname('172.31.255.255') &&
      isPrivateHostname('192.168.1.1') &&
      isPrivateHostname('169.254.169.254') &&
      isPrivateHostname('::1') &&
      isPrivateHostname('::ffff:127.0.0.1') &&
      isPrivateHostname('fe80::1') &&
      !isPrivateHostname('93.184.216.34') &&
      !isPrivateHostname('example.com'),
  );
  const privateIpv6 = [
    '::',
    '::1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:127.0.0.1',
    '::127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '100::1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00:1::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '3fff::1',
  ];
  const publicIpv6 = ['2606:4700:4700::1111', '2001:4860:4860::8888', '2400:cb00::1'];
  check(
    'private-ipv6-full-128-bit',
    privateIpv6.every((ip) => isPrivateHostname(ip)) &&
      publicIpv6.every((ip) => !isPrivateHostname(ip)),
    `privateMiss=${privateIpv6.filter((ip) => !isPrivateHostname(ip)).join(',')} publicMiss=${publicIpv6.filter((ip) => isPrivateHostname(ip)).join(',')}`,
  );

  // ---- 2) external fetch against local mock (injected transport) ----
  const mock = await mockServer();
  const allow = ['mock.example.test', 'other.example.test', '*.wild.example.test'];
  const base = (p) => `http://mock.example.test:${mock.port}${p}`;
  const run = (p, opts = {}) =>
    fetchExternal(base(p), { allowlist: allow, ...mockDeps(mock.port), ...opts });

  try {
    useSuccess: {
      const r = await run('/ok');
      check(
        'fetch-ok',
        r.status === 200 &&
          r.mime === 'text/plain; charset=utf-8' &&
          Buffer.from(r.base64, 'base64').toString('utf8') === 'hello-external' &&
          r.final_url === base('/ok'),
        `status=${r.status} mime=${r.mime}`,
      );
    }
    {
      const r = await run('/bytes');
      const bytes = Buffer.from(r.base64, 'base64');
      check(
        'fetch-binary-base64',
        r.status === 200 && r.mime === 'application/octet-stream' && bytes.equals(Buffer.from([0, 1, 2, 255])),
      );
    }
    {
      const r = await run('/no-type');
      check('fetch-default-mime', r.mime === 'application/octet-stream', `mime=${r.mime}`);
    }
    {
      const r = await run('/ok', { allowlist: ['*.example.test'] });
      const wildOk = r.status === 200;
      let bareErr = null;
      try {
        await fetchExternal(`http://example.test:${mock.port}/ok`, {
          allowlist: ['*.example.test'],
          ...mockDeps(mock.port),
        });
      } catch (e) {
        bareErr = e;
      }
      check('fetch-wildcard-subdomain-only', wildOk && bareErr?.code === 'E_NOT_ALLOWED');
    }
    await expectCode('fetch-empty-allowlist-denied', run('/ok', { allowlist: [] }), 'E_NOT_ALLOWED');
    await expectCode('fetch-host-not-allowed', run('/ok', { allowlist: ['other.test'] }), 'E_NOT_ALLOWED');

    {
      const r = await run('/redirect-ok');
      check(
        'fetch-redirect-relative-allowed',
        r.status === 200 &&
          Buffer.from(r.base64, 'base64').toString('utf8') === 'hello-external' &&
          r.final_url === base('/ok'),
        `final=${r.final_url}`,
      );
    }
    {
      const r = await run('/redirect-abs');
      check(
        'fetch-redirect-abs-allowed',
        r.status === 200 &&
          r.final_url === `http://other.example.test/ok` &&
          Buffer.from(r.base64, 'base64').toString('utf8') === 'hello-external',
        `final=${r.final_url}`,
      );
    }
    await expectCode('fetch-redirect-to-not-allowed', run('/redirect-bad'), 'E_NOT_ALLOWED');
    await expectCode('fetch-redirect-to-private', run('/redirect-private'), 'E_NOT_ALLOWED');
    await expectCode('fetch-redirect-to-ipv6-private', run('/redirect-ipv6-private'), 'E_NOT_ALLOWED');
    await expectCode('fetch-redirect-limit', run('/redirect-loop/0'), 'E_FETCH');

    await expectCode('fetch-too-large', run('/big', { maxBytes: 1024 }), 'E_TOO_LARGE');
    await expectCode('fetch-timeout', run('/slow', { timeoutMs: 150 }), 'E_TIMEOUT');

    await expectCode('fetch-dns-private', run('/ok', {
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    }), 'E_NOT_ALLOWED');
    await expectCode('fetch-dns-aaaa-mapped-private', run('/ok', {
      lookup: async () => [{ address: '::ffff:7f00:1', family: 6 }],
    }), 'E_NOT_ALLOWED');
    await expectCode('fetch-dns-aaaa-nat64-private', run('/ok', {
      lookup: async () => [{ address: '64:ff9b::a9fe:a9fe', family: 6 }],
    }), 'E_NOT_ALLOWED');
    {
      const r = await run('/ok', {
        lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }],
      });
      check('fetch-dns-aaaa-public-allowed', r.status === 200);
    }
    await expectCode('fetch-dns-failure', run('/ok', {
      lookup: async () => {
        const e = new Error('nope');
        e.code = 'ENOTFOUND';
        throw e;
      },
    }), 'E_FETCH');

    const badUrls = [
      '',
      'not a url',
      'file:///etc/passwd',
      'ftp://mock.example.test/x',
      'http://user:pass@mock.example.test/ok',
    ];
    let badOk = true;
    for (const bad of badUrls) {
      try {
        await fetchExternal(bad, { allowlist: allow, ...mockDeps(mock.port) });
        badOk = false;
      } catch (e) {
        if (e.code !== 'E_BAD_URL') badOk = false;
      }
    }
    check('fetch-bad-urls', badOk);

    const privateUrls = [
      'http://localhost/',
      'http://foo.localhost/',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://172.16.5.5/',
      'http://192.168.1.10/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'http://0.0.0.0/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[64:ff9b:1::1]/',
      'http://[fd12::1]/',
      'http://[ff02::1]/',
      'http://[2001:db8::1]/',
      'http://[fec0::1]/',
      'http://[100::1]/',
    ];
    let privOk = true;
    for (const u of privateUrls) {
      const host = new URL(u).hostname;
      try {
        await fetchExternal(u, {
          allowlist: ['localhost', 'foo.localhost', '127.0.0.1', host],
          ...mockDeps(mock.port),
        });
        privOk = false;
      } catch (e) {
        if (e.code !== 'E_NOT_ALLOWED') privOk = false;
      }
    }
    check('fetch-private-never-allowed', privOk);
  } finally {
    await mock.close();
  }

  // ---- 3) panel template carries helper and unchanged CSP ----
  {
    const doc = buildPanelDocument({ code: '<div>x</div>', panelId: 'math/p.html', theme: 'mocha' });
    const meta = `<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">`;
    const scriptMatch = /<script id="ss-bridge">([\s\S]*?)<\/script>/.exec(doc);
    let parses = false;
    try {
      if (scriptMatch) {
        new Function(scriptMatch[1]);
        parses = Boolean(scriptMatch[1]);
      }
    } catch {
      parses = false;
    }
    check(
      'panel-template-helper',
      doc.includes(meta) &&
        PANEL_CSP.includes("connect-src 'none'") &&
        PANEL_CSP.includes("form-action 'none'") &&
        PANEL_CSP.includes("base-uri 'none'") &&
        parses &&
        doc.includes('window.sparkel') &&
        doc.includes('fetchDataUrl') &&
        doc.includes("type === 'fetch.reply'") &&
        doc.includes("bridgeMsg('fetch'"),
    );
    const fakeHeadDoc = buildPanelDocument({
      code: '<!-- <head> -->\n<html><head><title>real</title></head><body><p>hi</p></body></html>',
      panelId: 'math/p.html',
      theme: 'mocha',
      nonce: 'testnonce123',
    });
    const nonceDoc = buildPanelDocument({ code: '<p>a</p>', theme: 'mocha' });
    const nonceA = /var NONCE = "([0-9a-f]{32})"/.exec(nonceDoc);
    check(
      'panel-template-csp-first-and-nonce',
      fakeHeadDoc.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"') &&
        fakeHeadDoc.indexOf('Content-Security-Policy') < fakeHeadDoc.indexOf('<!-- <head> -->') &&
        fakeHeadDoc.includes('var NONCE = "testnonce123"') &&
        nonceA !== null &&
        nonceDoc.includes(`var NONCE = "${nonceA[1]}"`),
      `start=${fakeHeadDoc.slice(0, 90)}`,
    );
  }

  // ---- 4) sidecar RPC: config validation/persistence + external.fetch guard rails ----
  const appdata = tempDir('sparkel-external-');
  let sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
  try {
    let A = rpcClient(sidecar.port, sidecar.token);
    const cfg0 = await A.ok('config.get');
    check('config-default-allowlist', Array.isArray(cfg0.external_allowlist) && cfg0.external_allowlist.length === 0);

    const emptyDenied = await A.err('external.fetch', { url: 'https://example.com/' });
    check('rpc-empty-allowlist-denied', emptyDenied.code === 'E_NOT_ALLOWED', `code=${emptyDenied.code}`);

    const badUpdates = [
      { external_allowlist: 'example.com' },
      { external_allowlist: ['http://example.com'] },
      { external_allowlist: ['example.com/path'] },
      { external_allowlist: ['*'] },
      { external_allowlist: ['ok.com', 5] },
      { external_allowlist: ['a..b'] },
    ];
    let badUpdatesOk = true;
    for (const patch of badUpdates) {
      const e = await A.err('config.update', patch);
      if (e.code !== 'E_INVALID_ARG') badUpdatesOk = false;
    }
    const unchanged = await A.ok('config.get');
    check(
      'rpc-config-invalid-rejected',
      badUpdatesOk && Array.isArray(unchanged.external_allowlist) && unchanged.external_allowlist.length === 0,
    );

    const updated = await A.ok('config.update', {
      external_allowlist: ['Example.COM', '*.Example.org', 'example.com', 'localhost', '127.0.0.1', '10.0.0.1'],
    });
    check(
      'rpc-config-update-allowlist',
      updated.external_allowlist?.join(',') === 'example.com,*.example.org,localhost,127.0.0.1,10.0.0.1',
      (updated.external_allowlist ?? []).join(','),
    );

    const guardUrls = [
      ['http://localhost/', 'E_NOT_ALLOWED'],
      ['http://127.0.0.1/', 'E_NOT_ALLOWED'],
      ['http://10.0.0.1/', 'E_NOT_ALLOWED'],
      ['http://169.254.169.254/latest/meta-data', 'E_NOT_ALLOWED'],
      ['http://[::1]/', 'E_NOT_ALLOWED'],
      ['http://192.168.1.1/', 'E_NOT_ALLOWED'],
      ['file:///etc/passwd', 'E_BAD_URL'],
      ['ftp://example.com/file', 'E_BAD_URL'],
      ['', 'E_BAD_URL'],
    ];
    let guardsOk = true;
    for (const [url, expected] of guardUrls) {
      const e = await A.err('external.fetch', { url });
      if (e.code !== expected) {
        guardsOk = false;
        console.log(`  guard mismatch url=${url} expected=${expected} got=${e.code}`);
      }
    }
    check('rpc-external-fetch-guards', guardsOk);

    const stillAllowed = await A.ok('config.get');
    check('rpc-config-get-persisted-shape', stillAllowed.external_allowlist?.includes('example.com'));

    await sidecar.stop();
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
    A = rpcClient(sidecar.port, sidecar.token);
    const reloaded = await A.ok('config.get');
    check(
      'rpc-config-persisted-across-restart',
      reloaded.external_allowlist?.join(',') === 'example.com,*.example.org,localhost,127.0.0.1,10.0.0.1',
      (reloaded.external_allowlist ?? []).join(','),
    );
  } finally {
    await sidecar.stop();
  }
}

main()
  .catch((e) => {
    failures.push(`uncaught: ${e?.stack || e}`);
    console.error(e);
  })
  .finally(async () => {
    for (const child of children) child.kill('SIGKILL');
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    if (failures.length > 0) {
      console.error(`\n${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
      process.exit(1);
    }
    console.log('\nAll external proxy checks passed.');
    process.exit(0);
  });
