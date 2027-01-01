#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';
import { resolveChatSetup } from './pi-adapter/chat-provider.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const skipped = [];
const evidence = {};
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const POC_ENV_KEYS = ['POC_PROVIDER', 'POC_MODEL', 'POC_CONFIG', 'POC_DATA_DIR', 'POC_MOCK_TPS'];

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function info(name, detail = '') {
  console.log(`INFO ${name}${detail ? ` — ${detail}` : ''}`);
}

function skip(name, detail = '') {
  skipped.push({ name, detail });
  console.log(`SKIP ${name}${detail ? ` — ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

function readEvents(ws, subject) {
  const file = path.join(ws, ...(subject ? [subject] : []), '.sparkel', 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function startSidecar(extraEnv = {}, { stripKeys = [] } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of POC_ENV_KEYS) delete env[key];
    for (const key of stripKeys) delete env[key];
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
          child,
          stderr: () => err,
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
      if (process.env.MVP1_DEBUG) process.stderr.write(chunk);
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
              // ignore malformed SSE frames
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

async function rpcErrorCode(promise) {
  try {
    await promise;
    return 'E_NONE';
  } catch (e) {
    if (typeof e?.code === 'string') return e.code;
    const match = /failed: (E_[A-Z_]+)/.exec(e.message ?? '');
    return match ? match[1] : e.message;
  }
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-mvp1-test-'));
  const appdata = path.join(rootDir, 'appdata');
  try {
  const ws = path.join(rootDir, 'ws');
  const tracePath = path.join(rootDir, 'chat-trace.jsonl');
  const sidecarEnv = { SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath, ...GIT_OFF };
  const stripProviderKeys = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];

  // ---------- in-process key resolution order ----------
  const secretsStub = (map) => ({ get: (id) => map[id] });
  const cfgMissing = await rpcErrorCode(resolveChatSetup({ config: { provider: null, model: null }, env: {} }));
  const modelMissing = await rpcErrorCode(
    resolveChatSetup({ config: { provider: 'deepseek', model: null }, env: {} }),
  );
  check('resolve-config-missing', cfgMissing === 'E_CONFIG' && modelMissing === 'E_CONFIG', `provider=${cfgMissing} model=${modelMissing}`);

  const envCustom = await resolveChatSetup({
    config: { provider: 'deepseek', model: 'deepseek-flash', providers: { deepseek: { api_key_env: 'MVP1_KEY' } } },
    secrets: secretsStub({ deepseek: 'from-secrets' }),
    env: { MVP1_KEY: 'from-custom-env', DEEPSEEK_API_KEY: 'from-default-env' },
  });
  const envDefault = await resolveChatSetup({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    secrets: secretsStub({ deepseek: 'from-secrets' }),
    env: { DEEPSEEK_API_KEY: 'from-default-env' },
  });
  const fromSecrets = await resolveChatSetup({
    config: { provider: 'deepseek', model: 'deepseek-flash' },
    secrets: secretsStub({ deepseek: 'from-secrets' }),
    env: {},
  });
  const noCred = await rpcErrorCode(
    resolveChatSetup({ config: { provider: 'deepseek', model: 'deepseek-flash' }, secrets: secretsStub({}), env: {} }),
  );
  const pocIgnored = await rpcErrorCode(
    resolveChatSetup({
      config: { provider: 'deepseek', model: 'deepseek-flash' },
      secrets: secretsStub({}),
      env: { POC_PROVIDER: 'faux', POC_MODEL: 'faux-1' },
    }),
  );
  const fauxSetup = await resolveChatSetup({ config: { provider: 'faux', model: 'faux-1' }, env: {} });
  check(
    'resolve-key-order',
    envCustom.auth_source === 'env:MVP1_KEY' &&
      envDefault.auth_source === 'DEEPSEEK_API_KEY' &&
      fromSecrets.auth_source === 'secrets.json' &&
      noCred === 'E_NO_CREDENTIAL' &&
      pocIgnored === 'E_NO_CREDENTIAL' &&
      fauxSetup.mode === 'faux',
    `custom=${envCustom.auth_source} default=${envDefault.auth_source} secrets=${fromSecrets.auth_source} none=${noCred} poc=${pocIgnored} faux=${fauxSetup.mode}`,
  );

  // ---------- event_query filter checks (in-process) ----------
  const filterAppdata = path.join(rootDir, 'filter-appdata');
  const filterWs = path.join(rootDir, 'filter-ws');
  const filterHost = new Host({ configDir: filterAppdata });
  await filterHost.init();
  await filterHost.workspaceUse({ path: filterWs });
  const fe1 = filterHost.eventAppend({ subject: 'math', kind: 'k1', payload: { n: 1 } });
  await sleep(5);
  const fe2 = filterHost.eventAppend({ subject: 'math', kind: 'k2', payload: { n: 2 } });
  await sleep(5);
  const fe3 = filterHost.eventAppend({ kind: 'k3', payload: { n: 3 } });
  const qAll = filterHost.eventQuery({ subject: 'math' }).events;
  const qRoot = filterHost.eventQuery({}).events;
  const qKind = filterHost.eventQuery({ subject: 'math', kind: 'k2' }).events;
  const qSince = filterHost.eventQuery({ subject: 'math', since_id: fe1.id }).events;
  const qLimit = filterHost.eventQuery({ subject: 'math', limit: 1 }).events;
  const mathEventsRaw = readEvents(filterWs, 'math');
  const e2Ts = mathEventsRaw.find((e) => e.id === fe2.id)?.ts;
  const e1Ts = mathEventsRaw.find((e) => e.id === fe1.id)?.ts;
  const qFrom = filterHost.eventQuery({ subject: 'math', from_ts: e2Ts }).events;
  const qTo = filterHost.eventQuery({ subject: 'math', to_ts: e1Ts }).events;
  check(
    'event-query-filters',
    qAll.length === 2 &&
      qRoot.length === 1 &&
      qRoot[0].id === fe3.id &&
      qRoot[0].subject === '.' &&
      qKind.length === 1 &&
      qKind[0].id === fe2.id &&
      qSince.length === 1 &&
      qSince[0].id === fe2.id &&
      qLimit.length === 1 &&
      qLimit[0].id === fe2.id &&
      qFrom.length >= 1 &&
      qFrom.every((e) => Date.parse(e.ts) >= Date.parse(e2Ts)) &&
      qTo.length === 1 &&
      qTo[0].id === fe1.id &&
      /^evt_[0-9A-Z]{26}$/.test(fe1.id) &&
      mathEventsRaw.every((e) => e.actor === 'ai' && e.source === 'ai'),
    `all=${qAll.length} root=${qRoot.length} kind=${qKind.length} since=${qSince.length} limit=${qLimit.length} from=${qFrom.length} to=${qTo.length}`,
  );
  filterHost.shutdown();

  // ---------- system prompt file cap checks (in-process) ----------
  const capAppdata = path.join(rootDir, 'cap-appdata');
  const capWs = path.join(rootDir, 'cap-ws');
  const capHost = new Host({ configDir: capAppdata });
  await capHost.init();
  await capHost.workspaceUse({ path: capWs });
  fs.mkdirSync(path.join(capWs, 'math'), { recursive: true });
  fs.writeFileSync(path.join(capWs, 'AGENTS.md'), '# AGENTS\nCAP_SMALL_AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(capWs, 'SOUL.md'), '# SOUL\nCAP_SMALL_SOUL\n', 'utf8');
  fs.writeFileSync(path.join(capWs, 'preferences.md'), '# PREF\nCAP_SMALL_PREFS\n', 'utf8');
  fs.writeFileSync(path.join(capWs, 'math', 'STRUCTURE.md'), '# layout\nCAP_SMALL_STRUCTURE\n', 'utf8');
  const capCfg0 = capHost.configGet();
  const promptSmall = capHost.buildSystemPrompt('math');
  check(
    'prompt-cap-under-limit',
    capCfg0.prompt_max_file_chars === 16000 &&
      promptSmall.includes('CAP_SMALL_AGENTS') &&
      promptSmall.includes('CAP_SMALL_SOUL') &&
      promptSmall.includes('CAP_SMALL_PREFS') &&
      promptSmall.includes('CAP_SMALL_STRUCTURE') &&
      !promptSmall.includes('内容已截断'),
    `cap=${capCfg0.prompt_max_file_chars} len=${promptSmall.length}`,
  );
  const bigAgents = `AGENTS_HEAD_MARKER\n${'x'.repeat(17000)}\nAGENTS_TAIL_MARKER\n`;
  fs.writeFileSync(path.join(capWs, 'AGENTS.md'), bigAgents, 'utf8');
  const promptDefaultCap = capHost.buildSystemPrompt('math');
  check(
    'prompt-cap-truncate-marker',
    promptDefaultCap.includes('AGENTS_HEAD_MARKER') &&
      !promptDefaultCap.includes('AGENTS_TAIL_MARKER') &&
      promptDefaultCap.includes('内容已截断') &&
      promptDefaultCap.includes('16000') &&
      promptDefaultCap.includes('fs_read') &&
      promptDefaultCap.includes('CAP_SMALL_SOUL') &&
      promptDefaultCap.includes('CAP_SMALL_STRUCTURE'),
    `len=${promptDefaultCap.length}`,
  );
  const capCfgUpdated = await capHost.configUpdate({ prompt_max_file_chars: 2000 });
  const promptCustomCap = capHost.buildSystemPrompt('math');
  const promptBadLow = await rpcErrorCode(
    (async () => capHost.configUpdate({ prompt_max_file_chars: 999 }))(),
  );
  const promptBadHigh = await rpcErrorCode(
    (async () => capHost.configUpdate({ prompt_max_file_chars: 200001 }))(),
  );
  const promptBadType = await rpcErrorCode(
    (async () => capHost.configUpdate({ prompt_max_file_chars: '2000' }))(),
  );
  check(
    'prompt-cap-config',
    capCfgUpdated.prompt_max_file_chars === 2000 &&
      promptCustomCap.includes('AGENTS_HEAD_MARKER') &&
      !promptCustomCap.includes('AGENTS_TAIL_MARKER') &&
      promptCustomCap.includes('2000') &&
      promptCustomCap.includes('内容已截断') &&
      promptBadLow === 'E_INVALID_ARG' &&
      promptBadHigh === 'E_INVALID_ARG' &&
      promptBadType === 'E_INVALID_ARG',
    `cap=${capCfgUpdated.prompt_max_file_chars} low=${promptBadLow} high=${promptBadHigh} type=${promptBadType}`,
  );
  capHost.shutdown();

  // ---------- event log rotation + cross-archive paginated query (in-process) ----------
  const rotAppdata = path.join(rootDir, 'rot-appdata');
  const rotWs = path.join(rootDir, 'rot-ws');
  const rotHost = new Host({ configDir: rotAppdata });
  await rotHost.init();
  await rotHost.workspaceUse({ path: rotWs });
  const rotCfg0 = rotHost.configGet();
  const rotCfgSet = await rotHost.configUpdate({ events_max_bytes: 400 });
  const badEventsLow = await rpcErrorCode((async () => rotHost.configUpdate({ events_max_bytes: 0 }))());
  const badEventsType = await rpcErrorCode((async () => rotHost.configUpdate({ events_max_bytes: '400' }))());
  const totalRot = 30;
  const appendedIds = [];
  for (let i = 0; i < totalRot; i += 1) {
    appendedIds.push(
      rotHost.eventAppend({ subject: 'math', kind: 'k', payload: { i, pad: 'x'.repeat(60) } }).id,
    );
  }
  const rotSparkel = path.join(rotWs, 'math', '.sparkel');
  const rotArchiveDir = path.join(rotSparkel, 'events');
  const archiveNames = fs.existsSync(rotArchiveDir)
    ? fs.readdirSync(rotArchiveDir).filter((name) => name.endsWith('.jsonl'))
    : [];
  const currentEvents = readEvents(rotWs, 'math');
  const archiveIds = [];
  let archiveValid = true;
  for (const name of archiveNames) {
    const lines = fs
      .readFileSync(path.join(rotArchiveDir, name), 'utf8')
      .split('\n')
      .filter((line) => line.trim());
    try {
      for (const line of lines) archiveIds.push(JSON.parse(line).id);
    } catch {
      archiveValid = false;
    }
  }
  check(
    'events-rotation-files',
    rotCfg0.events_max_bytes === 2000000 &&
      rotCfgSet.events_max_bytes === 400 &&
      badEventsLow === 'E_INVALID_ARG' &&
      badEventsType === 'E_INVALID_ARG' &&
      archiveNames.length >= 2 &&
      archiveNames.every((name) => /^archive-.+-\d+\.jsonl$/.test(name)) &&
      archiveValid &&
      archiveIds.length + currentEvents.length === totalRot &&
      archiveIds.length > 0 &&
      currentEvents.length > 0 &&
      currentEvents.length < totalRot &&
      fs.existsSync(path.join(rotSparkel, 'events.jsonl')),
    `archives=${archiveNames.length} archived=${archiveIds.length} current=${currentEvents.length}`,
  );
  const rotAll = rotHost.eventQuery({ subject: 'math', limit: 1000 }).events;
  const expectedNewestFirst = [...appendedIds].reverse();
  check(
    'events-query-cross-archive-order',
    rotAll.length === totalRot &&
      rotAll.map((e) => e.id).join(',') === expectedNewestFirst.join(',') &&
      rotAll[0].payload.i === totalRot - 1 &&
      rotAll[totalRot - 1].payload.i === 0 &&
      archiveIds.includes(rotAll[0].id) === false &&
      rotAll.some((e) => archiveIds.includes(e.id)),
    `len=${rotAll.length} first=${rotAll[0]?.payload?.i} last=${rotAll[totalRot - 1]?.payload?.i}`,
  );
  const pageSize = 7;
  const pages = [];
  for (let offset = 0; offset < totalRot; offset += pageSize) {
    pages.push(rotHost.eventQuery({ subject: 'math', limit: pageSize, offset }).events);
  }
  const pagedIds = pages.flat().map((e) => e.id);
  const emptyRes = rotHost.eventQuery({ subject: 'empty' }).events;
  const emptyRoot = rotHost.eventQuery({}).events;
  check(
    'events-query-pagination',
    pages.length === Math.ceil(totalRot / pageSize) &&
      pages.every((page, idx) => page.length === (idx === pages.length - 1 ? totalRot % pageSize : pageSize)) &&
      pagedIds.length === totalRot &&
      new Set(pagedIds).size === totalRot &&
      pagedIds.join(',') === expectedNewestFirst.join(',') &&
      rotHost.eventQuery({ subject: 'math', limit: pageSize, offset: totalRot }).events.length === 0 &&
      Array.isArray(emptyRes) &&
      emptyRes.length === 0 &&
      Array.isArray(emptyRoot) &&
      emptyRoot.length === 0,
    `pages=${pages.length} paged=${pagedIds.length} empty=${emptyRes.length}/${emptyRoot.length}`,
  );
  rotHost.shutdown();

  let sidecarA = null;
  let sidecarB = null;
  let sidecarC = null;
  let sidecarD = null;
  let sidecarE = null;
  let sseA = null;
  let sseB = null;
  let sseC = null;
  let sseD = null;
  let sseE = null;

  try {
    sidecarA = await startSidecar(sidecarEnv, { stripKeys: stripProviderKeys });
    const A = client(sidecarA.port, sidecarA.token);
    const authA = await checkAuth(sidecarA.port, sidecarA.token);
    check(
      'auth-token-required',
      authA.missing === 401 && authA.wrong === 401 && authA.good === 200,
      `noToken=${authA.missing} wrongToken=${authA.wrong} token=${authA.good}`,
    );

    // ---------- workspace + config.get/update ----------
    const wsUsed = await A.ok('workspace.use', { path: ws });
    const cfg0 = await A.ok('config.get', {});
    check(
      'config-get-initial',
      cfg0.provider === null &&
        cfg0.model === null &&
        cfg0.workspace_dir === wsUsed.workspace_dir &&
        cfg0.theme === 'mocha' &&
        cfg0.font_size === 16 &&
        cfg0.prompt_max_file_chars === 16000 &&
        cfg0.events_max_bytes === 2000000 &&
        cfg0.limits?.upload_max_mb === 50 &&
        cfg0.providers &&
        typeof cfg0.providers === 'object',
      `workspace=${cfg0.workspace_dir} theme=${cfg0.theme}`,
    );
    const cfg1 = await A.ok('config.update', {
      provider: 'deepseek',
      model: 'deepseek-flash',
      providers: {
        deepseek: { api_key_env: 'MVP1_TEST_KEY' },
        dummy: { base_url: 'https://example.invalid', api_key_env: 'DUMMY_KEY' },
      },
    });
    const cfg2 = await A.ok('config.update', {
      providers: { deepseek: { base_url: 'https://example.invalid/v1' } },
    });
    const cfg3 = await A.ok('config.update', { theme: 'latte' });
    const cfg4 = await A.ok('config.update', { theme: 'mocha', providers: { dummy: null } });
    const cfgFont = await A.ok('config.update', { font_size: 18 });
    const fontOutOfRange = await rpcErrorCode(A.ok('config.update', { font_size: 30 }));
    const fontNotNumber = await rpcErrorCode(A.ok('config.update', { font_size: '18' }));
    check(
      'config-font-size',
      cfgFont.font_size === 18 &&
        cfgFont.workspace_dir === wsUsed.workspace_dir &&
        fontOutOfRange === 'E_INVALID_ARG' &&
        fontNotNumber === 'E_INVALID_ARG',
      `font_size=${cfgFont.font_size} outOfRange=${fontOutOfRange} notNumber=${fontNotNumber}`,
    );
    const cfgCaps = await A.ok('config.update', { prompt_max_file_chars: 12000, events_max_bytes: 500000 });
    const cfgCapsRestored = await A.ok('config.update', {
      prompt_max_file_chars: 16000,
      events_max_bytes: 2000000,
    });
    const badPromptCap = await rpcErrorCode(A.ok('config.update', { prompt_max_file_chars: 500 }));
    const badEventsMax = await rpcErrorCode(A.ok('config.update', { events_max_bytes: 0 }));
    check(
      'config-prompt-events-fields',
      cfgCaps.prompt_max_file_chars === 12000 &&
        cfgCaps.events_max_bytes === 500000 &&
        cfgCapsRestored.prompt_max_file_chars === 16000 &&
        cfgCapsRestored.events_max_bytes === 2000000 &&
        badPromptCap === 'E_INVALID_ARG' &&
        badEventsMax === 'E_INVALID_ARG',
      `prompt=${cfgCaps.prompt_max_file_chars} events=${cfgCaps.events_max_bytes} badPrompt=${badPromptCap} badEvents=${badEventsMax}`,
    );
    check(
      'config-update-merge',
      cfg1.provider === 'deepseek' &&
        cfg1.model === 'deepseek-flash' &&
        cfg1.workspace_dir === wsUsed.workspace_dir &&
        cfg2.providers.deepseek.api_key_env === 'MVP1_TEST_KEY' &&
        cfg2.providers.deepseek.base_url === 'https://example.invalid/v1' &&
        cfg2.providers.dummy?.api_key_env === 'DUMMY_KEY' &&
        cfg3.theme === 'latte' &&
        cfg3.workspace_dir === wsUsed.workspace_dir &&
        cfg4.theme === 'mocha' &&
        cfg4.workspace_dir === wsUsed.workspace_dir &&
        cfg4.limits?.upload_max_mb === 50 &&
        !Object.hasOwn(cfg4.providers, 'dummy'),
      `provider=${cfg2.provider} model=${cfg2.model} theme=${cfg4.theme}`,
    );
    const cfgDisk = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
    check(
      'config-disk-merge',
      cfgDisk.workspace_dir === wsUsed.workspace_dir &&
        cfgDisk.provider === 'deepseek' &&
        cfgDisk.providers?.deepseek?.api_key_env === 'MVP1_TEST_KEY' &&
        cfgDisk.theme === 'mocha' &&
        cfgDisk.font_size === 18 &&
        cfgDisk.limits?.upload_max_mb === 50,
      'config.json includes merged provider fields and preserves workspace/theme/limits',
    );

    // ---------- providers.list ----------
    const providers = await A.ok('providers.list', {});
    const deepseek = Array.isArray(providers) ? providers.find((p) => p.id === 'deepseek') : null;
    check(
      'providers-list',
      Array.isArray(providers) &&
        providers.length > 0 &&
        Boolean(deepseek) &&
        deepseek.models.some((m) => m.id === 'deepseek-flash') &&
        providers.every((p) => typeof p.id === 'string' && Array.isArray(p.models) && p.models.length > 0),
      `providers=${providers.length} deepseekModels=${deepseek?.models?.length ?? 0}`,
    );

    // ---------- chat.run missing config/key via sidecar ----------
    const cfgNull = await A.ok('config.update', { provider: null, model: null });
    const errConfig = await A.err('chat.run', { message: 'hi' });
    check('chat-run-e-config', cfgNull.provider === null && errConfig.code === 'E_CONFIG', `code=${errConfig.code}`);
    await A.ok('config.update', {
      provider: 'deepseek',
      model: 'deepseek-flash',
      providers: { deepseek: { api_key_env: 'MVP1_MISSING_KEY', base_url: null } },
    });
    const errNoCred = await A.err('chat.run', { message: 'hi' });
    check('chat-run-e-no-credential', errNoCred.code === 'E_NO_CREDENTIAL', `code=${errNoCred.code}`);

    // ---------- secrets.json (0600) ----------
    const sec1 = await A.ok('secrets.set', { provider: 'deepseek', api_key: 'sk-first-test-secret' });
    await A.ok('config.update', { providers: { deepseek: { api_key: 'sk-second-test-secret' } } });
    const secretsPath = path.join(appdata, 'secrets.json');
    const secretsMode = fs.statSync(secretsPath).mode & 0o777;
    const secretsDisk = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    const cfgAfterSecret = await A.ok('config.get', {});
    const cfgText = fs.readFileSync(path.join(appdata, 'config.json'), 'utf8');
    check(
      'secrets-file-0600',
      sec1.stored === true &&
        secretsMode === 0o600 &&
        secretsDisk.deepseek === 'sk-second-test-secret' &&
        !cfgText.includes('sk-second-test-secret') &&
        !cfgText.includes('sk-first-test-secret') &&
        !Object.hasOwn(cfgAfterSecret.providers.deepseek ?? {}, 'api_key'),
      `mode=${secretsMode.toString(8)} provider=${sec1.provider}`,
    );

    // ---------- root files + automatic fs events (user edits) ----------
    await A.ok('fs_write', { path: 'AGENTS.md', content: '# AGENTS\nROOT_AGENTS_MARKER\n' });
    await A.ok('fs_write', { path: 'SOUL.md', content: '# SOUL\nROOT_SOUL_MARKER\n' });
    await A.ok('fs_write', { path: 'preferences.md', content: '# Preferences\nROOT_PREFS_MARKER\n' });
    await A.ok('fs_edit', {
      path: 'preferences.md',
      edits: [{ old: 'ROOT_PREFS_MARKER', new: 'ROOT_PREFS_MARKER_V2' }],
    });
    await A.ok('fs_write', { path: 'math/STRUCTURE.md', content: '# math layout\nSTRUCTURE_MARKER\n' });
    await A.ok('fs_write', { path: 'math/notes.md', content: 'note body\n' });
    await A.ok('fs_write', { path: 'root-note.md', content: 'root note\n' });

    const rootEvents = readEvents(ws);
    const mathEvents = readEvents(ws, 'math');
    const agentsEvent = rootEvents.find((e) => e.kind === 'system.root_file_edit' && e.payload.path === 'AGENTS.md');
    const soulEvent = rootEvents.find((e) => e.kind === 'system.root_file_edit' && e.payload.path === 'SOUL.md');
    const prefsEvents = rootEvents.filter((e) => e.kind === 'system.preference_edit');
    const rootSave = rootEvents.find((e) => e.kind === 'system.save' && e.payload.path === 'root-note.md');
    const mathSave = mathEvents.find((e) => e.kind === 'system.save' && e.payload.path === 'math/notes.md');
    check(
      'fs-user-events',
      Boolean(agentsEvent) &&
        agentsEvent.actor === 'user' &&
        agentsEvent.source === 'host' &&
        agentsEvent.subject === '.' &&
        agentsEvent.payload.actor === 'user' &&
        agentsEvent.payload.version >= 1 &&
        Boolean(soulEvent) &&
        soulEvent.payload.path === 'SOUL.md' &&
        prefsEvents.length === 2 &&
        prefsEvents.every((e) => e.actor === 'user' && e.payload.path === 'preferences.md') &&
        prefsEvents[1].payload.version >= 2 &&
        Boolean(rootSave) &&
        rootSave.actor === 'user' &&
        Boolean(mathSave) &&
        mathSave.subject === 'math' &&
        mathSave.actor === 'user',
      `root=${rootEvents.length} math=${mathEvents.length} prefs=${prefsEvents.length}`,
    );

    // ---------- non-root file edit/delete -> system.save events ----------
    await A.ok('fs_write', { path: 'math/mastery.json', content: '{"level":1}\n' });
    await A.ok('fs_delete', { path: 'math/mastery.json' });
    const mathFsEvents = readEvents(ws, 'math').filter(
      (e) => e.kind === 'system.save' && e.payload.path === 'math/mastery.json',
    );
    const masteryEditEv = mathFsEvents.find((e) => e.payload.deleted !== true);
    const masteryDeleteEv = mathFsEvents.find((e) => e.payload.deleted === true);
    const masteryReadAfter = await A.err('fs_read', { path: 'math/mastery.json' });
    check(
      'non-root-file-edit-delete-events',
      Boolean(masteryEditEv) &&
        Boolean(masteryDeleteEv) &&
        masteryEditEv.actor === 'user' &&
        masteryEditEv.source === 'host' &&
        masteryEditEv.subject === 'math' &&
        masteryEditEv.payload.actor === 'user' &&
        masteryEditEv.payload.version === 1 &&
        masteryDeleteEv.actor === 'user' &&
        masteryDeleteEv.source === 'host' &&
        masteryDeleteEv.subject === 'math' &&
        masteryDeleteEv.payload.actor === 'user' &&
        masteryDeleteEv.payload.version === 2 &&
        masteryDeleteEv.payload.deleted === true &&
        masteryReadAfter.code === 'E_NOT_FOUND',
      `events=${mathFsEvents.length} deleteVersion=${masteryDeleteEv?.payload?.version ?? 'none'}`,
    );

    // ---------- panel_save -> system.panel_saved events (subject + root) ----------
    await A.ok('fs_write', { path: 'math/poc-panel.html', content: '<!doctype html><html><body>p</body></html>' });
    await A.ok('fs_write', { path: 'root-panel.html', content: '<!doctype html><html><body>r</body></html>' });
    const panelSaveMath = await A.ok('panel_save', { panel_path: 'math/poc-panel.html', writer: 'user' });
    const panelSaveRoot = await A.ok('panel_save', { panel_path: 'root-panel.html' });
    const mathPanelEv = readEvents(ws, 'math').find(
      (e) => e.kind === 'system.panel_saved' && e.payload.panel_path === 'math/poc-panel.html',
    );
    const rootPanelEv = readEvents(ws).find(
      (e) => e.kind === 'system.panel_saved' && e.payload.panel_path === 'root-panel.html',
    );
    check(
      'panel-saved-event',
      Boolean(mathPanelEv) &&
        mathPanelEv.actor === 'user' &&
        mathPanelEv.source === 'host' &&
        mathPanelEv.subject === 'math' &&
        mathPanelEv.payload.version === panelSaveMath.version &&
        mathPanelEv.payload.actor === 'user' &&
        Boolean(rootPanelEv) &&
        rootPanelEv.actor === 'ai' &&
        rootPanelEv.source === 'host' &&
        rootPanelEv.subject === '.' &&
        rootPanelEv.payload.version === panelSaveRoot.version &&
        rootPanelEv.payload.actor === 'ai',
      `math=${mathPanelEv?.payload?.version ?? 'none'} root=${rootPanelEv?.payload?.version ?? 'none'}`,
    );

    // ---------- events.query RPC (subject/root/kind/since_id/limit) ----------
    const eqMath = await A.ok('events.query', { subject: 'math', limit: 100 });
    const eqRoot = await A.ok('events.query', { limit: 100 });
    const eqKind = await A.ok('events.query', { subject: 'math', kind: 'system.panel_saved' });
    const firstMath = eqMath.events[0];
    const eqSince = firstMath
      ? await A.ok('events.query', { subject: 'math', since_id: firstMath.id })
      : { events: [] };
    const eqLimit = await A.ok('events.query', { subject: 'math', limit: 2 });
    check(
      'events-query-rpc',
      Array.isArray(eqMath.events) &&
        eqMath.events.length >= 3 &&
        eqMath.events.every(
          (e) =>
            e.subject === 'math' &&
            typeof e.ts === 'string' &&
            typeof e.kind === 'string' &&
            typeof e.actor === 'string' &&
            typeof e.source === 'string' &&
            'payload' in e,
        ) &&
        eqRoot.events.some((e) => e.subject === '.') &&
        eqKind.events.length === 1 &&
        eqKind.events[0].kind === 'system.panel_saved' &&
        eqSince.events.every((e) => e.id > firstMath.id) &&
        eqLimit.events.length === 2,
      `math=${eqMath.events.length} root=${eqRoot.events.length} kind=${eqKind.events.length} since=${eqSince.events.length} limit=${eqLimit.events.length}`,
    );

    // ---------- switch to faux and test chat ----------
    await A.ok('config.update', { provider: 'faux', model: 'faux-1' });
    sseA = openSse(sidecarA.port, sidecarA.token, '/events');
    await waitFor(() => sseA.events.some((e) => e.type === 'hello'), 5000, 'SSE hello');
    const beforeA = sseA.events.length;

    const runHello = await A.ok('chat.run', { message: 'MVP1_HELLO system prompt', subject: 'math' });
    await waitFor(
      () => sseA.events.some((e) => e.type === 'run.ended' && e.run_id === runHello.run_id),
      10000,
      'MVP1_HELLO run.ended',
    );
    const helloEvents = sseA.events.slice(beforeA).filter((e) => e.run_id === runHello.run_id);
    const helloStart = helloEvents.find((e) => e.type === 'run.started');
    const helloEnd = helloEvents.find((e) => e.type === 'run.ended');
    const helloAssistant = helloEvents.filter(
      (e) => e.type === 'message.completed' && e.role === 'assistant',
    );
    const helloUser = helloEvents.find((e) => e.type === 'message.completed' && e.role === 'user');
    const helloText = helloAssistant.map((e) => (e.blocks ?? []).map((b) => b.text ?? '').join('')).join('\n');
    check(
      'chat-run-faux-sse',
      /^run-\d+$/.test(runHello.run_id) &&
        runHello.conversation_id !== undefined &&
        runHello.provider === 'faux' &&
        runHello.mode === 'faux' &&
        helloStart?.subject === 'math' &&
        helloStart?.mode === 'faux' &&
        helloStart?.provider === 'faux' &&
        helloEnd?.status === 'completed' &&
        helloEvents.some((e) => e.type === 'message.delta' && e.role === 'assistant') &&
        Boolean(helloUser) &&
        helloUser?.run_id === runHello.run_id &&
        helloAssistant.length >= 1 &&
        helloText.includes('MVP1 faux reply: MVP1_HELLO system prompt') &&
        helloEvents.every((e) => typeof e.seq === 'number' && typeof e.ts === 'number'),
      `run=${runHello.run_id} events=${helloEvents.length} types=${[...new Set(helloEvents.map((e) => e.type))].join(',')}`,
    );

    const traceLines = fs
      .readFileSync(tracePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const helloTrace = traceLines.find((entry) => entry.userText.startsWith('MVP1_HELLO'));
    const sysText = helloTrace?.systemText ?? '';
    check(
      'system-prompt-assembly',
      Boolean(helloTrace) &&
        sysText.includes(wsUsed.workspace_dir) &&
        sysText.includes('math') &&
        sysText.includes('ROOT_AGENTS_MARKER') &&
        sysText.includes('ROOT_SOUL_MARKER') &&
        sysText.includes('ROOT_PREFS_MARKER_V2') &&
        sysText.includes('STRUCTURE_MARKER') &&
        sysText.includes('工作区现状（宿主检测）') &&
        sysText.includes('AGENTS.md、SOUL.md、preferences.md 均已存在') &&
        sysText.includes('科目目录：math') &&
        !sysText.includes('root-note.md content that is not a root file'),
      `systemTextLen=${sysText.length} roles=${(helloTrace?.roles ?? []).join(',')}`,
    );

    const mathChatEvents = readEvents(ws, 'math').filter(
      (e) => e.kind === 'chat.message' && e.payload.run_id === runHello.run_id,
    );
    const userChatEv = mathChatEvents.find((e) => e.payload.role === 'user');
    const assistantChatEv = mathChatEvents.find((e) => e.payload.role === 'assistant');
    check(
      'chat-message-events',
      Boolean(userChatEv) &&
        userChatEv.actor === 'user' &&
        userChatEv.source === 'chat' &&
        userChatEv.subject === 'math' &&
        userChatEv.payload.summary.includes('MVP1_HELLO system prompt') &&
        /^entry-\d+$/.test(userChatEv.payload.message_id ?? '') &&
        userChatEv.payload.run_id === runHello.run_id &&
        Boolean(assistantChatEv) &&
        assistantChatEv.actor === 'ai' &&
        assistantChatEv.source === 'chat' &&
        assistantChatEv.payload.summary.includes('MVP1 faux reply: MVP1_HELLO system prompt') &&
        /^entry-\d+$/.test(assistantChatEv.payload.message_id ?? ''),
      `chatEvents=${mathChatEvents.length}`,
    );

    // ---------- event tools via faux (event_append / event_query) ----------
    const beforeTool = sseA.events.length;
    const runTools = await A.ok('chat.run', { message: 'MVP1_EVENT_TOOLS', subject: 'math' });
    await waitFor(
      () => sseA.events.some((e) => e.type === 'run.ended' && e.run_id === runTools.run_id),
      10000,
      'MVP1_EVENT_TOOLS run.ended',
    );
    const toolEvents = sseA.events.slice(beforeTool).filter((e) => e.run_id === runTools.run_id);
    const toolStarts = toolEvents.filter((e) => e.type === 'tool.started').map((e) => e.name);
    const toolEnds = toolEvents.filter((e) => e.type === 'tool.ended');
    const finalToolText = toolEvents
      .filter((e) => e.type === 'message.completed' && e.role === 'assistant')
      .flatMap((e) => e.blocks ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const noteEvent = readEvents(ws, 'math').find((e) => e.kind === 'note.test');
    const rootTestEvent = readEvents(ws).find((e) => e.kind === 'root.test');
    check(
      'event-tools-via-chat',
      toolStarts.includes('event_append') &&
        toolStarts.includes('event_query') &&
        toolStarts.filter((n) => n === 'event_append').length === 2 &&
        toolEnds.filter((e) => e.name === 'event_append' || e.name === 'event_query').every((e) => e.status === 'ok') &&
        finalToolText.includes('EVENT_QUERY_RESULT') &&
        finalToolText.includes(noteEvent?.id ?? 'missing-id') &&
        finalToolText.includes('from ai') &&
        noteEvent?.actor === 'ai' &&
        noteEvent?.source === 'ai' &&
        noteEvent?.subject === 'math' &&
        noteEvent?.payload?.value === 42 &&
        rootTestEvent?.actor === 'ai' &&
        rootTestEvent?.source === 'ai' &&
        rootTestEvent?.subject === '.' &&
        rootTestEvent?.payload?.root === true,
      `starts=${toolStarts.join(',')} note=${noteEvent?.id ?? 'none'}`,
    );

    // ---------- root file edit by AI tool -> actor ai ----------
    const beforeRootEdit = sseA.events.length;
    const runRootEdit = await A.ok('chat.run', { message: 'MVP1_ROOT_EDIT', subject: 'math' });
    await waitFor(
      () => sseA.events.some((e) => e.type === 'run.ended' && e.run_id === runRootEdit.run_id),
      10000,
      'MVP1_ROOT_EDIT run.ended',
    );
    const aiRootEvents = readEvents(ws).filter(
      (e) => e.kind === 'system.root_file_edit' || e.kind === 'system.preference_edit',
    );
    const aiAgentsEvent = aiRootEvents.find(
      (e) => e.kind === 'system.root_file_edit' && e.actor === 'ai' && e.payload.path === 'AGENTS.md',
    );
    const aiPrefsEvent = aiRootEvents.find(
      (e) => e.kind === 'system.preference_edit' && e.actor === 'ai' && e.payload.path === 'preferences.md',
    );
    const rootEditEnded = sseA.events.find((e) => e.type === 'run.ended' && e.run_id === runRootEdit.run_id);
    const agentsAfter = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
    const prefsAfter = fs.readFileSync(path.join(ws, 'preferences.md'), 'utf8');
    check(
      'root-file-ai-events',
      rootEditEnded?.status === 'completed' &&
        Boolean(aiAgentsEvent) &&
        aiAgentsEvent.source === 'host' &&
        aiAgentsEvent.subject === '.' &&
        aiAgentsEvent.payload.actor === 'ai' &&
        /^run-\d+$/.test(aiAgentsEvent.payload.writer ?? '') &&
        Boolean(aiPrefsEvent) &&
        aiPrefsEvent.payload.actor === 'ai' &&
        agentsAfter.includes('AI_UPDATED_AGENTS_MARKER') &&
        prefsAfter.includes('AI_UPDATED_PREFS_MARKER') &&
        sseA.events.slice(beforeRootEdit).some((e) => e.type === 'tool.ended' && e.name === 'fs_write' && e.status === 'ok'),
      `agentsActor=${aiAgentsEvent?.payload.actor ?? 'none'} prefsActor=${aiPrefsEvent?.payload.actor ?? 'none'}`,
    );

    // ---------- cancel ----------
    const cancelStart = Date.now();
    const runHold = await A.ok('chat.run', { message: 'MVP1_HOLD:5000', subject: 'math' });
    await sleep(150);
    const cancelRes = await A.ok('run.cancel', { run_id: runHold.run_id });
    await waitFor(
      () => sseA.events.some((e) => e.type === 'run.ended' && e.run_id === runHold.run_id),
      5000,
      'cancelled run.ended',
    );
    const cancelEnded = sseA.events.find((e) => e.type === 'run.ended' && e.run_id === runHold.run_id);
    check(
      'chat-cancel',
      cancelRes.cancelled === true &&
        cancelRes.run_id === runHold.run_id &&
        cancelEnded?.status === 'cancelled' &&
        Date.now() - cancelStart < 4500,
      `status=${cancelEnded?.status} elapsedMs=${Date.now() - cancelStart}`,
    );

    // capture conversation id + session jsonl content before restart
    const sessionsMain = path.join(wsUsed.workspace_dir, '.sparkel', 'sessions', 'main.jsonl');
    const beforeRestartJsonl = fs.existsSync(sessionsMain) ? fs.readFileSync(sessionsMain, 'utf8') : '';

    // ---------- restart persistence ----------
    sseA.close();
    await sidecarA.stop();
    sidecarA = null;

    sidecarB = await startSidecar(sidecarEnv, { stripKeys: stripProviderKeys });
    const B = client(sidecarB.port, sidecarB.token);
    const wsAfterRestart = await B.ok('workspace.get', {});
    sseB = openSse(sidecarB.port, sidecarB.token, '/events');
    await waitFor(() => sseB.events.some((e) => e.type === 'hello'), 5000, 'SSE B hello');
    const runRestart = await B.ok('chat.run', { message: 'MVP1_AFTER_RESTART', subject: 'math' });
    await waitFor(
      () => sseB.events.some((e) => e.type === 'run.ended' && e.run_id === runRestart.run_id),
      10000,
      'restart run.ended',
    );
    const restartEnded = sseB.events.find((e) => e.type === 'run.ended' && e.run_id === runRestart.run_id);
    const restartText = sseB.events
      .filter((e) => e.type === 'message.completed' && e.role === 'assistant' && e.run_id === runRestart.run_id)
      .flatMap((e) => e.blocks ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const afterRestartJsonl = fs.readFileSync(sessionsMain, 'utf8');
    const restartChatEvents = readEvents(ws, 'math').filter(
      (e) => e.kind === 'chat.message' && e.payload.run_id === runRestart.run_id,
    );
    check(
      'chat-restart-recovery',
      wsAfterRestart.configured === true &&
        wsAfterRestart.workspace_dir === wsUsed.workspace_dir &&
        runRestart.conversation_id === runHello.conversation_id &&
        restartEnded?.status === 'completed' &&
        restartText.includes('MVP1 faux reply: MVP1_AFTER_RESTART') &&
        beforeRestartJsonl.includes('MVP1_HELLO system prompt') &&
        afterRestartJsonl.includes('MVP1_HELLO system prompt') &&
        afterRestartJsonl.includes('MVP1_AFTER_RESTART') &&
        restartChatEvents.some((e) => e.actor === 'user') &&
        restartChatEvents.some((e) => e.actor === 'ai'),
      `conversation=${runRestart.conversation_id} status=${restartEnded?.status} sessionBytes=${afterRestartJsonl.length}`,
    );

    // ---------- subject chat sessions: 1:N per subject, isolation, reset, restart ----------
    const runAndWait = async (C, sse, params, label) => {
      const before = sse.events.length;
      const run = await C.ok('chat.run', params);
      await waitFor(
        () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === run.run_id),
        10000,
        label,
      );
      const events = sse.events
        .slice(before)
        .filter((e) => e.run_id === run.run_id || (e.type === 'subagent.status' && e.parent_run_id === run.run_id));
      const ended = sse.events.find((e) => e.type === 'run.ended' && e.run_id === run.run_id);
      return { run, events, ended };
    };
    fs.mkdirSync(path.join(ws, 'bio'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'chem'), { recursive: true });

    const bioList1 = await B.ok('chat.sessions.list', { subject: 'bio' });
    const bioConv1 = bioList1.sessions[0]?.conversation_id;
    const bioRun1 = await runAndWait(B, sseB, { message: 'BIO_ONE', subject: 'bio' }, 'BIO_ONE ended');
    const chemRun1 = await runAndWait(B, sseB, { message: 'CHEM_ONE', subject: 'chem' }, 'CHEM_ONE ended');
    const chemList1 = await B.ok('chat.sessions.list', { subject: 'chem' });
    const chemConv1 = chemList1.sessions[0]?.conversation_id;
    const chemText1 = (e) => (e.blocks ?? []).map((b) => b.text ?? '').join('');
    check(
      'chat-sessions-isolation',
      bioList1.subject === 'bio' &&
        bioList1.sessions.length === 1 &&
        bioList1.active_conversation_id === bioConv1 &&
        chemList1.subject === 'chem' &&
        chemList1.sessions.length === 1 &&
        chemConv1 !== bioConv1 &&
        bioRun1.run.conversation_id === bioConv1 &&
        chemRun1.run.conversation_id === chemConv1 &&
        bioRun1.ended?.status === 'completed' &&
        chemRun1.ended?.status === 'completed' &&
        bioRun1.events.every((e) => e.conversation_id === bioConv1 && e.subject === 'bio') &&
        chemRun1.events.every((e) => e.conversation_id === chemConv1 && e.subject === 'chem') &&
        bioRun1.events.some((e) => e.type === 'message.completed' && e.role === 'assistant' && chemText1(e).includes('BIO_ONE')) &&
        chemRun1.events.some((e) => e.type === 'message.completed' && e.role === 'assistant' && chemText1(e).includes('CHEM_ONE')) &&
        !bioRun1.events.some((e) => e.type === 'message.completed' && chemText1(e).includes('CHEM_ONE')) &&
        !chemRun1.events.some((e) => e.type === 'message.completed' && chemText1(e).includes('BIO_ONE')),
      `bio=${bioConv1} chem=${chemConv1} bioEvents=${bioRun1.events.length} chemEvents=${chemRun1.events.length}`,
    );

    const bioHist1 = await B.ok('chat.history', { subject: 'bio' });
    const chemHist1 = await B.ok('chat.history', { subject: 'chem' });
    const bioHistText = (h) => (h.messages ?? []).map((m) => (m.blocks ?? []).map((b) => b.text ?? '').join('')).join('\n');
    const mismatch = await B.err('chat.history', { subject: 'chem', conversation_id: bioConv1 });
    check(
      'chat-history-per-subject',
      bioHist1.conversation_id === bioConv1 &&
        bioHist1.subject === 'bio' &&
        bioHistText(bioHist1).includes('BIO_ONE') &&
        !bioHistText(bioHist1).includes('CHEM_ONE') &&
        chemHist1.conversation_id === chemConv1 &&
        bioHistText(chemHist1).includes('CHEM_ONE') &&
        !bioHistText(chemHist1).includes('BIO_ONE') &&
        mismatch.code === 'E_INVALID_ARG',
      `bioMsgs=${bioHist1.messages.length} chemMsgs=${chemHist1.messages.length} mismatch=${mismatch.code}`,
    );

    const bioList2 = await B.ok('chat.sessions.create', { subject: 'bio' });
    const bioConv2 = bioList2.active_conversation_id;
    const bioRun2 = await runAndWait(B, sseB, { message: 'BIO_TWO', subject: 'bio' }, 'BIO_TWO ended');
    const bioHistBySubject2 = await B.ok('chat.history', { subject: 'bio' });
    const bioHistConv1 = await B.ok('chat.history', { conversation_id: bioConv1, subject: 'bio' });
    const bioHistConv2 = await B.ok('chat.history', { conversation_id: bioConv2 });
    check(
      'chat-sessions-1n',
      bioList2.sessions.length === 2 &&
        bioConv2 !== bioConv1 &&
        bioRun2.run.conversation_id === bioConv2 &&
        bioHistBySubject2.conversation_id === bioConv2 &&
        bioHistText(bioHistBySubject2).includes('BIO_TWO') &&
        !bioHistText(bioHistBySubject2).includes('BIO_ONE') &&
        bioHistConv1.conversation_id === bioConv1 &&
        bioHistText(bioHistConv1).includes('BIO_ONE') &&
        !bioHistText(bioHistConv1).includes('BIO_TWO') &&
        bioHistConv2.conversation_id === bioConv2 &&
        bioHistText(bioHistConv2).includes('BIO_TWO') &&
        !bioHistText(bioHistConv2).includes('BIO_ONE'),
      `bioConv1=${bioConv1} bioConv2=${bioConv2} sessions=${bioList2.sessions.length}`,
    );

    const bioSel = await B.ok('chat.sessions.select', { conversation_id: bioConv1 });
    const bioHistSelected = await B.ok('chat.history', { subject: 'bio' });
    const bioRenamed = await B.ok('chat.sessions.rename', { conversation_id: bioConv2, title: '生物二轮' });
    const chemList2 = await B.ok('chat.sessions.create', { subject: 'chem' });
    const chemRenamedList = await B.ok('chat.sessions.delete', { conversation_id: chemList2.active_conversation_id });
    check(
      'chat-sessions-select-rename-delete',
      bioSel.active_conversation_id === bioConv1 &&
        bioHistSelected.conversation_id === bioConv1 &&
        bioHistText(bioHistSelected).includes('BIO_ONE') &&
        bioRenamed.sessions.some((x) => x.conversation_id === bioConv2 && x.title === '生物二轮') &&
        chemList2.sessions.length === 2 &&
        chemRenamedList.sessions.length === 1 &&
        chemRenamedList.active_conversation_id === chemConv1 &&
        chemRenamedList.sessions[0]?.conversation_id === chemConv1 &&
        bioRenamed.sessions.length === 2,
      `active=${bioSel.active_conversation_id} chemAfterDelete=${chemRenamedList.sessions.length}`,
    );

    // concurrent runs in two conversations stay isolated; same conversation conflicts
    const holdBefore = sseB.events.length;
    const holdRun = await B.ok('chat.run', { message: 'MVP1_HOLD:400', subject: 'bio' });
    const busyErr = await B.err('chat.run', { message: 'BIO_BUSY', subject: 'bio' });
    const chemDuring = await runAndWait(B, sseB, { message: 'CHEM_WITH_BIO_HOLD', subject: 'chem' }, 'CHEM_WITH_BIO_HOLD ended');
    await waitFor(
      () => sseB.events.some((e) => e.type === 'run.ended' && e.run_id === holdRun.run_id),
      10000,
      'bio hold run.ended',
    );
    const chemDuringEvents = sseB.events.slice(holdBefore).filter((e) => e.run_id === chemDuring.run.run_id);
    check(
      'chat-concurrent-run-isolation',
      holdRun.conversation_id === bioConv1 &&
        busyErr.code === 'E_CONFLICT' &&
        chemDuring.run.conversation_id === chemConv1 &&
        chemDuring.ended?.status === 'completed' &&
        chemDuringEvents.length > 0 &&
        chemDuringEvents.every((e) => e.conversation_id === chemConv1 && e.subject === 'chem') &&
        !chemDuringEvents.some((e) => e.type === 'message.completed' && chemText1(e).includes('held:400')),
      `busy=${busyErr.code} chemDuring=${chemDuring.run.run_id} events=${chemDuringEvents.length}`,
    );

    const resetRes = await B.ok('chat.reset', { conversation_id: bioConv1, subject: 'bio' });
    let bioHistReset = null;
    for (let i = 0; i < 60; i += 1) {
      bioHistReset = await B.ok('chat.history', { conversation_id: bioConv1, subject: 'bio' });
      if (bioHistReset.messages.length === 0) break;
      await sleep(50);
    }
    const chemHistAfterReset = await B.ok('chat.history', { subject: 'chem' });
    const bioConv2HistAfterReset = await B.ok('chat.history', { conversation_id: bioConv2, subject: 'bio' });
    check(
      'chat-reset-per-conversation',
      resetRes.reset === true &&
        resetRes.conversation_id === bioConv1 &&
        bioHistReset.messages.length === 0 &&
        bioHistText(chemHistAfterReset).includes('CHEM_ONE') &&
        bioHistText(chemHistAfterReset).includes('CHEM_WITH_BIO_HOLD') &&
        bioHistText(bioConv2HistAfterReset).includes('BIO_TWO'),
      `bioAfterReset=${bioHistReset.messages.length} chemMsgs=${chemHistAfterReset.messages.length}`,
    );

    const rootList1 = await B.ok('chat.sessions.list', {});
    const rootCreated = await B.ok('chat.sessions.create', {});
    const rootConvNew = rootCreated.active_conversation_id;
    check(
      'chat-root-multi-session',
      rootList1.subject === null &&
        rootList1.sessions.length >= 1 &&
        rootCreated.sessions.length === rootList1.sessions.length + 1 &&
        rootConvNew !== rootList1.active_conversation_id &&
        rootCreated.sessions.some((x) => x.conversation_id === rootConvNew),
      `rootSessions=${rootList1.sessions.length}->${rootCreated.sessions.length}`,
    );

    // restart: session lists, titles, active selections and histories persist
    sseB.close();
    await sidecarB.stop();
    sidecarB = null;
    sidecarD = await startSidecar(sidecarEnv, { stripKeys: stripProviderKeys });
    const D = client(sidecarD.port, sidecarD.token);
    sseD = openSse(sidecarD.port, sidecarD.token, '/events');
    await waitFor(() => sseD.events.some((e) => e.type === 'hello'), 5000, 'SSE D hello');
    const bioListAfterRestart = await D.ok('chat.sessions.list', { subject: 'bio' });
    const chemListAfterRestart = await D.ok('chat.sessions.list', { subject: 'chem' });
    const rootListAfterRestart = await D.ok('chat.sessions.list', {});
    const bioConv1After = await D.ok('chat.history', { conversation_id: bioConv1, subject: 'bio' });
    const chemAfterRestart = await D.ok('chat.history', { subject: 'chem' });
    const bioRunAfterRestart = await runAndWait(
      D,
      sseD,
      { message: 'BIO_TWO_AFTER_RESTART', subject: 'bio', conversation_id: bioConv2 },
      'BIO_TWO_AFTER_RESTART ended',
    );
    const bioConv2AfterRestart = await D.ok('chat.history', { conversation_id: bioConv2, subject: 'bio' });
    check(
      'chat-sessions-restart-persistence',
      bioListAfterRestart.sessions.length === 2 &&
        bioListAfterRestart.active_conversation_id === bioConv1 &&
        bioListAfterRestart.sessions.some((x) => x.conversation_id === bioConv2 && x.title === '生物二轮') &&
        chemListAfterRestart.sessions.length === 1 &&
        chemListAfterRestart.active_conversation_id === chemConv1 &&
        rootListAfterRestart.sessions.length === rootCreated.sessions.length &&
        rootListAfterRestart.active_conversation_id === rootConvNew &&
        bioConv1After.messages.length === 0 &&
        bioHistText(chemAfterRestart).includes('CHEM_ONE') &&
        bioRunAfterRestart.run.conversation_id === bioConv2 &&
        bioRunAfterRestart.ended?.status === 'completed' &&
        bioHistText(bioConv2AfterRestart).includes('BIO_TWO') &&
        bioHistText(bioConv2AfterRestart).includes('BIO_TWO_AFTER_RESTART') &&
        !bioHistText(bioConv2AfterRestart).includes('BIO_ONE'),
      `bioAfter=${bioListAfterRestart.sessions.length} active=${bioListAfterRestart.active_conversation_id} chem=${chemListAfterRestart.sessions.length}`,
    );
    sseD.close();
    await sidecarD.stop();
    sidecarD = null;

    // ---------- real deepseek small chat.run only when explicitly opted in ----------
    const realOptIn = process.env.MVP1_REAL_DEEPSEEK === '1';
    const hasDeepseekKey =
      typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.length > 0;
    if (realOptIn && hasDeepseekKey) {
      const realAppdata = path.join(rootDir, 'real-appdata');
      const realWs = path.join(rootDir, 'real-ws');
      sidecarC = await startSidecar({ SPARKEL_APPDATA: realAppdata, ...GIT_OFF });
      const C = client(sidecarC.port, sidecarC.token);
      await C.ok('workspace.use', { path: realWs });
      const realProviders = await C.ok('providers.list', {});
      const realDeepseek = realProviders.find((p) => p.id === 'deepseek');
      const realModel = realDeepseek?.models?.some((m) => m.id === 'deepseek-flash')
        ? 'deepseek-flash'
        : realDeepseek?.models?.[0]?.id;
      await C.ok('config.update', { provider: 'deepseek', model: realModel });
      sseC = openSse(sidecarC.port, sidecarC.token, '/events');
      await waitFor(() => sseC.events.some((e) => e.type === 'hello'), 5000, 'SSE C hello');
      const realStart = Date.now();
      const realRun = await C.ok('chat.run', { message: 'Reply with the single word OK.' });
      let realEnded = null;
      let realError = null;
      try {
        await waitFor(
          () => sseC.events.some((e) => e.type === 'run.ended' && e.run_id === realRun.run_id),
          45000,
          'real run.ended',
        );
        realEnded = sseC.events.find((e) => e.type === 'run.ended' && e.run_id === realRun.run_id);
      } catch (e) {
        realError = e.message;
      }
      const realStartEv = sseC.events.find((e) => e.type === 'run.started' && e.run_id === realRun.run_id);
      const realText = sseC.events
        .filter((e) => e.type === 'message.completed' && e.role === 'assistant' && e.run_id === realRun.run_id)
        .flatMap((e) => e.blocks ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();
      evidence.realCall = {
        provider: realRun.provider,
        model: realRun.model_id,
        mode: realRun.mode,
        status: realEnded?.status ?? null,
        error: realEnded?.error ?? realError,
        text: realText.slice(0, 120),
        latencyMs: Date.now() - realStart,
      };
      const realOk =
        realRun.provider === 'deepseek' &&
        realRun.mode === 'real' &&
        realStartEv?.mode === 'real' &&
        realEnded?.status === 'completed' &&
        realText.length > 0;
      check(
        'chat-run-real-deepseek',
        realOk,
        realOk
          ? `model=${realRun.model_id} latencyMs=${Date.now() - realStart} text=${JSON.stringify(realText.slice(0, 40))}`
          : `mode=${realRun.mode} status=${realEnded?.status ?? 'timeout'} error=${realEnded?.error ?? realError ?? 'none'}`,
      );
      sseC.close();
      await sidecarC.stop();
      sidecarC = null;
    } else {
      const reason = !realOptIn
        ? 'MVP1_REAL_DEEPSEEK=1 not set; real provider call skipped (opt-in)'
        : 'MVP1_REAL_DEEPSEEK=1 but DEEPSEEK_API_KEY not set; real provider call skipped';
      skip('chat-run-real-deepseek', reason);
      evidence.realCall = { skipped: true, reason };
    }

    // ---------- empty workspace onboarding: root chat.run + factual prompt + AI-created files ----------
    const onboardAppdata = path.join(rootDir, 'onboard-appdata');
    const onboardWs = path.join(rootDir, 'onboard-ws');
    const onboardTrace = path.join(rootDir, 'onboard-trace.jsonl');
    sidecarE = await startSidecar(
      { SPARKEL_APPDATA: onboardAppdata, MVP1_TRACE: onboardTrace, ...GIT_OFF },
      { stripKeys: stripProviderKeys },
    );
    const E = client(sidecarE.port, sidecarE.token);
    await E.ok('workspace.use', { path: onboardWs });
    await E.ok('config.update', { provider: 'faux', model: 'faux-1' });
    sseE = openSse(sidecarE.port, sidecarE.token, '/events');
    await waitFor(() => sseE.events.some((e) => e.type === 'hello'), 5000, 'SSE E hello');
    const onboardBefore = await E.ok('fs_list', { path: '.' });
    const onboardPanelsBefore = await E.ok('panel_list', {});
    const onboardMessage =
      '请查看当前工作区，按你的理解创建 AGENTS.md、SOUL.md、preferences.md，并建立第一个科目目录与 STRUCTURE.md';
    const onboardRun = await E.ok('chat.run', { message: onboardMessage });
    await waitFor(
      () => sseE.events.some((e) => e.type === 'run.ended' && e.run_id === onboardRun.run_id),
      10000,
      'onboard run.ended',
    );
    const onboardEnded = sseE.events.find((e) => e.type === 'run.ended' && e.run_id === onboardRun.run_id);
    const onboardTraceEntry = fs
      .readFileSync(onboardTrace, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.userText === onboardMessage);
    const onboardSysText = onboardTraceEntry?.systemText ?? '';
    const onboardAfter = await E.ok('fs_list', { path: '.' });
    const onboardUserAfter = await E.ok('user_list', { path: '.', recursive: true });
    const onboardPanelsAfter = await E.ok('panel_list', {});
    const onboardAgentsRead = await E.ok('fs_read', { path: 'AGENTS.md' });
    const beforeNames = onboardBefore.entries.map((e) => e.name);
    const afterNames = onboardAfter.entries.map((e) => e.name);
    const userAfterNames = onboardUserAfter.entries.map((e) => e.name);
    check(
      'system-prompt-empty-workspace',
      onboardRun.subject === null &&
        onboardEnded?.status === 'completed' &&
        onboardSysText.includes('工作区现状（宿主检测）') &&
        onboardSysText.includes('缺少 AGENTS.md、SOUL.md、preferences.md') &&
        onboardSysText.includes('科目目录：暂无') &&
        !onboardSysText.includes('## AGENTS.md') &&
        !onboardSysText.includes('## math/STRUCTURE.md') &&
        !onboardSysText.includes('STRUCTURE_MARKER'),
      `sysLen=${onboardSysText.length} subject=${String(onboardRun.subject)}`,
    );
    check(
      'empty-workspace-onboarding-flow',
      !beforeNames.includes('AGENTS.md') &&
        !beforeNames.includes('SOUL.md') &&
        !beforeNames.includes('preferences.md') &&
        !beforeNames.includes('math') &&
        onboardPanelsBefore.panels.length === 0 &&
        afterNames.includes('AGENTS.md') &&
        afterNames.includes('SOUL.md') &&
        afterNames.includes('preferences.md') &&
        afterNames.includes('math') &&
        userAfterNames.includes('math/STRUCTURE.md') &&
        userAfterNames.includes('math/welcome.html') &&
        onboardPanelsAfter.panels.some((p) => p.path === 'math/welcome.html' && p.subject === 'math') &&
        onboardAgentsRead.content.includes('ONBOARD_AGENTS_MARKER'),
      `before=${beforeNames.join(',')} after=${afterNames.join(',')} panels=${onboardPanelsAfter.panels.length}`,
    );
    sseE.close();
    sseE = null;
    await sidecarE.stop();
    sidecarE = null;

    evidence.providers = {
      count: providers.length,
      deepseekModels: deepseek?.models?.slice(0, 3).map((m) => m.id) ?? [],
    };
    evidence.chat = {
      runHello,
      systemPromptLen: sysText.length,
      eventTools: {
        noteEventId: noteEvent?.id ?? null,
        rootEventId: rootTestEvent?.id ?? null,
      },
      restart: { conversationId: runRestart.conversation_id, status: restartEnded?.status ?? null },
    };

    if (process.env.MVP1_EVIDENCE) {
      fs.writeFileSync(process.env.MVP1_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    }

    const skipSummary = skipped.length
      ? ` skipped=${skipped.length} (${skipped.map((entry) => entry.name).join(', ')})`
      : '';
    console.log(
      `\n${failures.length === 0 ? 'MVP1 TEST OK' : 'MVP1 TEST FAILED'} — failures=${failures.length}${skipSummary}`,
    );
    if (failures.length > 0) {
      for (const failure of failures) console.log(`  - ${failure}`);
      process.exitCode = 1;
    }
  } finally {
    sseA?.close();
    sseB?.close();
    sseC?.close();
    sseD?.close();
    sseE?.close();
    for (const sidecar of [sidecarA, sidecarB, sidecarC, sidecarD, sidecarE]) {
      if (sidecar) await sidecar.stop().catch(() => {});
    }
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
  } finally {
    if (process.env.MVP1_KEEP === '1') console.log(`INFO kept mvp1-test temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`FAIL mvp1-test crashed — ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
