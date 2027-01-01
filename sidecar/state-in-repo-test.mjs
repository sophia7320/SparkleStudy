#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'REPO_KEY'];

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
    await sleep(30);
  }
}

function startSidecar(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of STRIP_KEYS) delete env[key];
    Object.assign(env, GIT_OFF, extraEnv);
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

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_OFF },
    encoding: 'utf8',
  });
}

function metaFile(ws) {
  return path.join(ws, '.sparkel', 'chat-sessions.json');
}

function readMeta(ws) {
  return fs.readFileSync(metaFile(ws), 'utf8');
}

function sessionFiles(ws) {
  const dir = path.join(ws, '.sparkel', 'sessions');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function historyText(history) {
  return (history.messages ?? [])
    .map((m) => (m.blocks ?? []).map((b) => b.text ?? '').join(''))
    .join('\n');
}

async function runAndWait(C, params, needle) {
  const res = await C.ok('chat.run', params);
  await waitFor(async () => {
    const hist = await C.ok('chat.history', {
      conversation_id: res.conversation_id,
      ...(params.subject ? { subject: params.subject } : {}),
    });
    return historyText(hist).includes(needle) && hist.messages.some((m) => m.role === 'assistant') ? hist : null;
  }, 10000, `run ${needle}`);
  return res;
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-state-in-repo-'));
  const appdata = path.join(rootDir, 'appdata');
  const wsA = path.join(rootDir, 'wsA');
  const wsB = path.join(rootDir, 'wsB');
  for (const ws of [wsA, wsB]) {
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  }
  const appdataConfigPath = path.join(appdata, 'config.json');
  const secretsPath = path.join(appdata, 'secrets.json');

  let sidecar = null;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
    const A = client(sidecar.port, sidecar.token);

    // ---------- chat RPCs require a loaded workspace ----------
    const noWsCodes = {};
    for (const method of ['chat.sessions.list', 'chat.history', 'chat.reset', 'chat.run']) {
      const e = await A.err(method, method === 'chat.run' ? { message: 'x' } : {});
      noWsCodes[method] = e.code;
    }
    const noWsCfg = await A.err('config.update', { scope: 'workspace', font_size: 18 });
    check(
      'chat-rpcs-require-workspace',
      Object.values(noWsCodes).every((code) => code === 'E_NO_WORKSPACE') &&
        noWsCfg.code === 'E_NO_WORKSPACE' &&
        !fs.existsSync(path.join(appdata, 'chat-sessions.json')) &&
        !fs.existsSync(path.join(appdata, 'sessions')),
      `codes=${JSON.stringify(noWsCodes)} cfg=${noWsCfg.code}`,
    );

    // ---------- workspace A: sessions under .sparkel, layered config ----------
    await A.ok('workspace.use', { path: wsA, confirm: true });
    await A.ok('config.update', {
      provider: 'deepseek',
      model: 'deepseek-flash',
      font_size: 18,
      thinking_level: 'low',
      limits: { upload_max_mb: 60 },
      external_allowlist: ['global.example.com'],
      bash_timeout_ms: 7000,
    });
    fs.writeFileSync(
      path.join(wsA, 'sparkel.config.json'),
      JSON.stringify(
        {
          provider: 'faux',
          model: 'faux-1',
          font_size: 20,
          thinking_level: 'high',
          theme: 'latte',
          limits: { upload_max_mb: 80 },
          external_allowlist: ['repo.example.com'],
          workspace_dir: wsB,
          providers: {
            deepseek: {
              base_url: 'https://repo.invalid',
              api_key_env: 'REPO_KEY',
              api_key: 'sk-repo-secret',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const cfgA = await A.ok('config.get', {});
    const cfgAText = JSON.stringify(cfgA);
    check(
      'config-layering-defaults-global-workspace',
      cfgA.provider === 'faux' &&
        cfgA.model === 'faux-1' &&
        cfgA.font_size === 20 &&
        cfgA.thinking_level === 'high' &&
        cfgA.theme === 'latte' &&
        cfgA.limits?.upload_max_mb === 80 &&
        cfgA.limits?.lease_wait_ms === 30000 &&
        cfgA.bash_timeout_ms === 7000 &&
        cfgA.confirm_high_risk === true &&
        Array.isArray(cfgA.external_allowlist) &&
        cfgA.external_allowlist.length === 1 &&
        cfgA.external_allowlist[0] === 'repo.example.com' &&
        cfgA.workspace_dir === fs.realpathSync(wsA) &&
        cfgA.providers?.deepseek?.base_url === 'https://repo.invalid' &&
        cfgA.providers?.deepseek?.api_key_env === 'REPO_KEY' &&
        !Object.hasOwn(cfgA.providers?.deepseek ?? {}, 'api_key') &&
        !cfgAText.includes('sk-repo-secret'),
      `provider=${cfgA.provider} font=${cfgA.font_size} thinking=${cfgA.thinking_level} upload=${cfgA.limits?.upload_max_mb} bash=${cfgA.bash_timeout_ms} ws=${cfgA.workspace_dir}`,
    );

    // Workspace provider/model overrides global and drives chat execution.
    const listA0 = await A.ok('chat.sessions.list', {});
    const convA = String(listA0.active_conversation_id);
    await runAndWait(A, { message: 'STATELOCAL_A', conversation_id: convA }, 'STATELOCAL_A');
    const renamedA = await A.ok('chat.sessions.rename', { conversation_id: convA, title: 'A专属会话' });
    const histA1 = await A.ok('chat.history', { conversation_id: convA });
    const gitignoreText = fs.readFileSync(path.join(wsA, '.gitignore'), 'utf8');
    const statusA = await A.ok('git_status', {});
    check(
      'workspace-chat-sessions-stored-and-gitignored',
      fs.existsSync(path.join(wsA, '.sparkel', 'chat-sessions.json')) &&
        sessionFiles(wsA).length > 0 &&
        renamedA.sessions.some((s) => String(s.conversation_id) === convA && s.title === 'A专属会话') &&
        !fs.existsSync(path.join(appdata, 'chat-sessions.json')) &&
        !fs.existsSync(path.join(appdata, 'sessions')) &&
        gitignoreText.includes('**/.sparkel/chat-sessions.json') &&
        gitignoreText.includes('**/.sparkel/sessions/') &&
        ![...statusA.staged, ...statusA.modified, ...statusA.untracked].some(
          (p) => p.includes('.sparkel/chat-sessions.json') || p.includes('.sparkel/sessions/'),
        ) &&
        historyText(histA1).includes('STATELOCAL_A'),
      `files=${sessionFiles(wsA).length} untracked=${statusA.untracked.join(',')}`,
    );
    const metaA1 = readMeta(wsA);
    const sessionsA1 = sessionFiles(wsA);

    // ---------- workspace B: invalid repo config falls back, workspace update writes root file ----------
    await A.ok('workspace.use', { path: wsB, confirm: true });
    fs.writeFileSync(path.join(wsB, 'sparkel.config.json'), '{ not valid json', 'utf8');
    const cfgBInvalid = await A.ok('config.get', {});
    check(
      'invalid-workspace-config-falls-back',
      cfgBInvalid.provider === 'deepseek' &&
        cfgBInvalid.model === 'deepseek-flash' &&
        cfgBInvalid.font_size === 18 &&
        cfgBInvalid.thinking_level === 'low' &&
        cfgBInvalid.limits?.upload_max_mb === 60 &&
        cfgBInvalid.bash_timeout_ms === 7000 &&
        cfgBInvalid.external_allowlist?.[0] === 'global.example.com' &&
        cfgBInvalid.workspace_dir === fs.realpathSync(wsB),
      `provider=${cfgBInvalid.provider} font=${cfgBInvalid.font_size} upload=${cfgBInvalid.limits?.upload_max_mb}`,
    );

    // Invalid per-key values are ignored; workspace_dir/secrets in repo config are never honored.
    fs.writeFileSync(
      path.join(wsB, 'sparkel.config.json'),
      JSON.stringify({
        font_size: 99,
        thinking_level: 'high',
        workspace_dir: wsA,
        external_allowlist: 'not-an-array',
        providers: { custom: { base_url: 'https://custom.invalid', api_key: 'sk-hidden-repo-key' } },
      }),
      'utf8',
    );
    const cfgBPartial = await A.ok('config.get', {});
    check(
      'workspace-config-ignores-invalid-and-secrets',
      cfgBPartial.font_size === 18 &&
        cfgBPartial.thinking_level === 'high' &&
        cfgBPartial.workspace_dir === fs.realpathSync(wsB) &&
        cfgBPartial.external_allowlist?.[0] === 'global.example.com' &&
        cfgBPartial.providers?.custom?.base_url === 'https://custom.invalid' &&
        !Object.hasOwn(cfgBPartial.providers?.custom ?? {}, 'api_key') &&
        !JSON.stringify(cfgBPartial).includes('sk-hidden-repo-key'),
      `font=${cfgBPartial.font_size} thinking=${cfgBPartial.thinking_level} allow=${JSON.stringify(cfgBPartial.external_allowlist)}`,
    );

    const wsUpdated = await A.ok('config.update', {
      scope: 'workspace',
      provider: 'faux',
      model: 'faux-1',
      font_size: 15,
      thinking_level: 'max',
      limits: { upload_max_mb: 90 },
    });
    const wsBFile = JSON.parse(fs.readFileSync(path.join(wsB, 'sparkel.config.json'), 'utf8'));
    const globalDisk = JSON.parse(fs.readFileSync(appdataConfigPath, 'utf8'));
    check(
      'config-update-scope-workspace-writes-repo-file',
      wsUpdated.provider === 'faux' &&
        wsUpdated.font_size === 15 &&
        wsUpdated.thinking_level === 'max' &&
        wsUpdated.limits?.upload_max_mb === 90 &&
        wsUpdated.limits?.lease_wait_ms === 30000 &&
        wsBFile.provider === 'faux' &&
        wsBFile.model === 'faux-1' &&
        wsBFile.font_size === 15 &&
        wsBFile.thinking_level === 'max' &&
        wsBFile.limits?.upload_max_mb === 90 &&
        !('workspace_dir' in wsBFile) &&
        !('bash_timeout_ms' in wsBFile) &&
        globalDisk.provider === 'deepseek' &&
        globalDisk.font_size === 18 &&
        globalDisk.thinking_level === 'low' &&
        globalDisk.workspace_dir === fs.realpathSync(wsB),
      `effective=${wsUpdated.font_size}/${wsUpdated.thinking_level} file=${JSON.stringify(wsBFile)} global=${globalDisk.font_size}/${globalDisk.thinking_level}`,
    );

    // Default config.update scope stays global; workspace override still wins in effective config.
    const globalPatched = await A.ok('config.update', { font_size: 19 });
    const globalDisk2 = JSON.parse(fs.readFileSync(appdataConfigPath, 'utf8'));
    const wsBFileAfter = JSON.parse(fs.readFileSync(path.join(wsB, 'sparkel.config.json'), 'utf8'));
    const badScope = await A.err('config.update', { scope: 'nope', font_size: 18 });
    const wsDirInWorkspace = await A.err('config.update', {
      scope: 'workspace',
      workspace_dir: wsA,
    });
    check(
      'config-update-default-global-scope-and-validation',
      globalPatched.font_size === 15 &&
        globalDisk2.font_size === 19 &&
        wsBFileAfter.font_size === 15 &&
        badScope.code === 'E_INVALID_ARG' &&
        wsDirInWorkspace.code === 'E_INVALID_ARG',
      `returned=${globalPatched.font_size} global=${globalDisk2.font_size} file=${wsBFileAfter.font_size} bad=${badScope.code}/${wsDirInWorkspace.code}`,
    );

    // ---------- switch isolation: sessions per workspace, old state untouched, disposed on leave ----------
    const listB0 = await A.ok('chat.sessions.list', {});
    const convB = String(listB0.active_conversation_id);
    const histB0 = await A.ok('chat.history', { conversation_id: convB });
    await runAndWait(A, { message: 'STATELOCAL_B', conversation_id: convB }, 'STATELOCAL_B');
    const histB1 = await A.ok('chat.history', { conversation_id: convB });
    check(
      'workspace-switch-isolates-sessions',
      listB0.sessions.length === 1 &&
        listB0.sessions[0]?.title === '默认会话' &&
        !listB0.sessions.some((s) => s.title === 'A专属会话') &&
        !historyText(histB0).includes('STATELOCAL_A') &&
        historyText(histB1).includes('STATELOCAL_B') &&
        !historyText(histB1).includes('STATELOCAL_A') &&
        fs.existsSync(metaFile(wsB)) &&
        readMeta(wsB).includes(convB) &&
        readMeta(wsA) === metaA1 &&
        sessionFiles(wsA).join(',') === sessionsA1.join(','),
      `convA=${convA} convB=${convB} listB=${listB0.sessions.map((s) => s.title).join(',')} histB=${historyText(histB1).slice(0, 80)}`,
    );

    // Switch back to A: its sessions/history reappear; B's history is inaccessible; config re-read.
    await A.ok('workspace.use', { path: wsA, confirm: true });
    const listA1 = await A.ok('chat.sessions.list', {});
    const histA2 = await A.ok('chat.history', { conversation_id: convA });
    const cfgBackA = await A.ok('config.get', {});
    fs.writeFileSync(
      path.join(wsA, 'sparkel.config.json'),
      JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(wsA, 'sparkel.config.json'), 'utf8')), font_size: 21 }),
      'utf8',
    );
    const cfgReread = await A.ok('config.get', {});
    check(
      'workspace-switch-back-restores-sessions-and-config',
      listA1.sessions.some((s) => String(s.conversation_id) === convA && s.title === 'A专属会话') &&
        historyText(histA2).includes('STATELOCAL_A') &&
        !historyText(histA2).includes('STATELOCAL_B') &&
        cfgBackA.provider === 'faux' &&
        cfgBackA.font_size === 20 &&
        cfgReread.font_size === 21,
      `sessionsA=${listA1.sessions.length} cfg=${cfgBackA.font_size}->${cfgReread.font_size}`,
    );

    // ---------- secrets never read from or written into repo config ----------
    fs.writeFileSync(
      path.join(wsA, 'sparkel.config.json'),
      JSON.stringify({
        provider: 'deepseek',
        model: 'deepseek-flash',
        providers: {
          deepseek: { base_url: 'https://repo.invalid', api_key: 'sk-repo-leak' },
        },
      }),
      'utf8',
    );
    const cfgSecretTry = await A.ok('config.get', {});
    const noCred = await A.err('chat.run', { message: 'NO_CREDENTIAL_CHECK' });
    check(
      'workspace-config-secrets-never-read',
      cfgSecretTry.provider === 'deepseek' &&
        !Object.hasOwn(cfgSecretTry.providers?.deepseek ?? {}, 'api_key') &&
        !JSON.stringify(cfgSecretTry).includes('sk-repo-leak') &&
        noCred.code === 'E_NO_CREDENTIAL' &&
        (!fs.existsSync(secretsPath) || !fs.readFileSync(secretsPath, 'utf8').includes('sk-repo-leak')),
      `provider=${cfgSecretTry.provider} chat=${noCred.code}`,
    );

    const secretUpdated = await A.ok('config.update', {
      scope: 'workspace',
      providers: { deepseek: { api_key: 'sk-rpc-workspace-secret' } },
    });
    const secretFileText = fs.existsSync(secretsPath) ? fs.readFileSync(secretsPath, 'utf8') : '';
    const wsAFileText = fs.readFileSync(path.join(wsA, 'sparkel.config.json'), 'utf8');
    check(
      'secrets-stay-global-not-in-repo-config',
      !wsAFileText.includes('sk-rpc-workspace-secret') &&
        secretFileText.includes('sk-rpc-workspace-secret') &&
        !Object.hasOwn(secretUpdated.providers?.deepseek ?? {}, 'api_key') &&
        JSON.parse(wsAFileText).providers?.deepseek?.base_url === 'https://repo.invalid',
      `repoHasSecret=${wsAFileText.includes('sk-rpc-workspace-secret')} secretsHas=${secretFileText.includes('sk-rpc-workspace-secret')}`,
    );

    // ---------- clone-load loads cloned repo's config and fresh sessions ----------
    const fixture = path.join(rootDir, 'fixture-repo');
    fs.mkdirSync(fixture);
    gitSync(fixture, ['init', '-q']);
    gitSync(fixture, ['config', 'user.name', 'Fixture']);
    gitSync(fixture, ['config', 'user.email', 'fixture@localhost']);
    fs.writeFileSync(path.join(fixture, 'AGENTS.md'), '# CLONED AGENTS\n', 'utf8');
    fs.writeFileSync(
      path.join(fixture, 'sparkel.config.json'),
      JSON.stringify({ provider: 'faux', model: 'faux-1', font_size: 14, thinking_level: 'max', theme: 'latte' }),
      'utf8',
    );
    gitSync(fixture, ['add', '-A']);
    gitSync(fixture, ['commit', '-q', '-m', 'fixture init']);

    const cloneDest = path.join(rootDir, 'cloned-ws');
    const cloned = await A.ok('workspace.clone', { url: fixture, dest: cloneDest });
    const cloneReal = fs.realpathSync(cloneDest);
    const cfgCloned = await A.ok('config.get', {});
    const listCloned = await A.ok('chat.sessions.list', {});
    const cloneHistory = await A.ok('chat.history', {});
    const cloneIgnore = fs.readFileSync(path.join(cloneDest, '.gitignore'), 'utf8');
    const cloneStatus = await A.ok('git_status', {});
    check(
      'clone-loads-cloned-config-and-fresh-sessions',
      cloned.workspace_dir === cloneReal &&
        cfgCloned.workspace_dir === cloneReal &&
        cfgCloned.provider === 'faux' &&
        cfgCloned.model === 'faux-1' &&
        cfgCloned.font_size === 14 &&
        cfgCloned.thinking_level === 'max' &&
        cfgCloned.theme === 'latte' &&
        cfgCloned.bash_timeout_ms === 7000 &&
        cfgCloned.external_allowlist?.[0] === 'global.example.com' &&
        fs.existsSync(path.join(cloneDest, '.sparkel', 'chat-sessions.json')) &&
        listCloned.sessions.length === 1 &&
        !listCloned.sessions.some((s) => s.title === 'A专属会话') &&
        !historyText(cloneHistory).includes('STATELOCAL_A') &&
        !historyText(cloneHistory).includes('STATELOCAL_B') &&
        cloneIgnore.includes('**/.sparkel/chat-sessions.json') &&
        cloneIgnore.includes('**/.sparkel/sessions/') &&
        ![...cloneStatus.staged, ...cloneStatus.modified, ...cloneStatus.untracked].some(
          (p) => p.includes('.sparkel/chat-sessions.json') || p.includes('.sparkel/sessions/'),
        ) &&
        fs.existsSync(metaFile(wsA)) &&
        fs.existsSync(metaFile(wsB)),
      `root=${cloned.workspace_dir} font=${cfgCloned.font_size} thinking=${cfgCloned.thinking_level} sessions=${listCloned.sessions.length}`,
    );
  } catch (e) {
    failures.push(`unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`FAIL unexpected — ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (sidecar) await sidecar.stop().catch(() => {});
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.log(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nAll state-in-repo checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
