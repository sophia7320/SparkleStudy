#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function errorCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : 'E_UNKNOWN';
  }
}

async function errorOf(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_OFF },
    encoding: 'utf8',
  });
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

async function rpcCall(port, token, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(params ?? {}),
  });
  return res.json();
}

async function main() {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-ws-clone-')));

  // ---------- local fixture git repo ----------
  const fixture = path.join(rootDir, 'fixture-repo');
  fs.mkdirSync(fixture);
  gitSync(fixture, ['init', '-q']);
  gitSync(fixture, ['config', 'user.name', 'Fixture']);
  gitSync(fixture, ['config', 'user.email', 'fixture@localhost']);
  fs.writeFileSync(path.join(fixture, '.gitignore'), 'custom-ignore\n', 'utf8');
  fs.writeFileSync(path.join(fixture, 'README.md'), '# fixture\n', 'utf8');
  gitSync(fixture, ['add', '-A']);
  gitSync(fixture, ['commit', '-q', '-m', 'fixture init']);

  let host = null;
  const sidecars = [];
  try {
    // ---------- host-level: safe switch, guards, reuse ----------
    host = new Host({ configDir: path.join(rootDir, 'appdata-host') });
    await host.init();
    const initialWs = path.join(rootDir, 'initial-ws');
    fs.mkdirSync(initialWs);
    fs.writeFileSync(path.join(initialWs, 'AGENTS.md'), '# AGENTS\n', 'utf8');
    await host.workspaceUse({ path: initialWs, confirm: true });

    const guardEvents = [];
    let guardSawOldRoot = null;
    const unregister = host.registerWorkspaceGuard(async ({ path: targetPath }) => {
      guardEvents.push(targetPath);
      guardSawOldRoot = host.workspaceGet().workspace_dir;
    });
    const cloneDest = path.join(rootDir, 'cloned');
    const res = await host.workspaceClone({ url: fixture, dest: cloneDest });
    unregister();

    const cloneReal = fs.realpathSync(cloneDest);
    check(
      'host-clone-switches-and-reuses-git',
      res.workspace_dir === cloneReal &&
        res.created === false &&
        res.non_empty === true &&
        res.git?.reused === true &&
        res.git?.initialized === false &&
        res.gitignore?.created === false &&
        res.clone?.url === fixture &&
        host.workspaceGet().workspace_dir === cloneReal &&
        host.configGet().workspace_dir === cloneReal &&
        fs.existsSync(path.join(cloneDest, '.git')) &&
        fs.readFileSync(path.join(cloneDest, 'README.md'), 'utf8') === '# fixture\n' &&
        fs.readFileSync(path.join(cloneDest, '.gitignore'), 'utf8') === 'custom-ignore\n',
      `result=${JSON.stringify(res)}`,
    );
    check(
      'guards-run-before-switch',
      guardEvents.length === 1 &&
        guardEvents[0] === cloneReal &&
        guardSawOldRoot === fs.realpathSync(initialWs),
      `guards=${guardEvents.length} sawOld=${guardSawOldRoot}`,
    );

    const emptyDest = path.join(rootDir, 'empty-dest');
    fs.mkdirSync(emptyDest);
    const resEmpty = await host.workspaceClone({ url: fixture, dest: emptyDest });
    check(
      'accepts-existing-empty-dest',
      resEmpty.workspace_dir === fs.realpathSync(emptyDest) &&
        resEmpty.git?.reused === true &&
        fs.existsSync(path.join(emptyDest, '.git')),
      `result=${JSON.stringify(resEmpty)}`,
    );

    // guard abort leaves current workspace untouched and cloned dir on disk
    const currentRoot = host.workspaceGet().workspace_dir;
    const guardFailDest = path.join(rootDir, 'guard-fail');
    const unregFail = host.registerWorkspaceGuard(async () => {
      throw Object.assign(new Error('aborted'), { code: 'E_CANCELLED' });
    });
    const guardFailCode = await errorCode(() =>
      host.workspaceClone({ url: fixture, dest: guardFailDest }),
    );
    unregFail();
    check(
      'guard-failure-keeps-current-workspace',
      guardFailCode === 'E_CANCELLED' &&
        host.workspaceGet().workspace_dir === currentRoot &&
        fs.existsSync(path.join(guardFailDest, '.git')),
      `code=${guardFailCode} root=${host.workspaceGet().workspace_dir}`,
    );

    // ---------- validation and error paths ----------
    const currentConfigDir = host.configGet().workspace_dir;
    const invalidCases = [
      { url: '--upload-pack=touch /tmp/pwn', dest: path.join(rootDir, 'inj1') },
      { url: '-u', dest: path.join(rootDir, 'inj2') },
      { url: '   ', dest: path.join(rootDir, 'inj3') },
      { url: 123, dest: path.join(rootDir, 'inj4') },
      { url: 'https://exa\nmple.com/x.git', dest: path.join(rootDir, 'inj5') },
      { url: fixture, dest: 'relative/dest' },
    ];
    const invalidCodes = [];
    for (const c of invalidCases) invalidCodes.push(await errorCode(() => host.workspaceClone(c)));

    const destFile = path.join(rootDir, 'dest-file');
    fs.writeFileSync(destFile, 'x', 'utf8');
    const fileDestCode = await errorCode(() => host.workspaceClone({ url: fixture, dest: destFile }));

    const symlinkTarget = path.join(rootDir, 'symlink-target');
    fs.mkdirSync(symlinkTarget);
    const symlinkDest = path.join(rootDir, 'symlink-dest');
    fs.symlinkSync(symlinkTarget, symlinkDest);
    const symlinkCode = await errorCode(() => host.workspaceClone({ url: fixture, dest: symlinkDest }));

    const nonEmptyDest = path.join(rootDir, 'non-empty-dest');
    fs.mkdirSync(nonEmptyDest);
    fs.writeFileSync(path.join(nonEmptyDest, 'keep.txt'), 'keep', 'utf8');
    const nonEmptyErr = await errorOf(() =>
      host.workspaceClone({ url: fixture, dest: nonEmptyDest }),
    );

    const badUrlDest = path.join(rootDir, 'bad-url-dest');
    const badUrlErr = await errorOf(() =>
      host.workspaceClone({ url: path.join(rootDir, 'no-such-repo'), dest: badUrlDest }),
    );

    check(
      'rejects-invalid-args-and-option-injection',
      invalidCodes.every((code) => code === 'E_INVALID_ARG') &&
        fileDestCode === 'E_INVALID_ARG' &&
        symlinkCode === 'E_PATH_OUTSIDE' &&
        !fs.existsSync(path.join(rootDir, 'inj1')) &&
        !fs.existsSync(path.join(rootDir, 'inj2')),
      `invalid=${invalidCodes.join(',')} file=${fileDestCode} symlink=${symlinkCode}`,
    );
    check(
      'rejects-non-empty-dest-with-conflict',
      nonEmptyErr?.code === 'E_CONFLICT' &&
        nonEmptyErr?.data?.non_empty === true &&
        fs.readFileSync(path.join(nonEmptyDest, 'keep.txt'), 'utf8') === 'keep',
      `code=${nonEmptyErr?.code} data=${JSON.stringify(nonEmptyErr?.data)}`,
    );
    check(
      'git-failure-shape-and-cleanup',
      badUrlErr?.code === 'E_GIT' &&
        badUrlErr?.data?.action === 'clone' &&
        typeof badUrlErr?.data?.stderr === 'string' &&
        badUrlErr.data.stderr.length > 0 &&
        !fs.existsSync(badUrlDest),
      `code=${badUrlErr?.code} data=${JSON.stringify(badUrlErr?.data)} exists=${fs.existsSync(badUrlDest)}`,
    );
    const afterFailuresRoot = host.workspaceGet().workspace_dir;
    check(
      'failures-leave-current-workspace-unchanged',
      afterFailuresRoot === currentRoot && host.configGet().workspace_dir === currentConfigDir,
      `root=${afterFailuresRoot}`,
    );

    // ---------- serialization with workspace.use (FIFO) ----------
    const serialA = path.join(rootDir, 'serial-a');
    const serialB = path.join(rootDir, 'serial-b');
    const pClone = host.workspaceClone({ url: fixture, dest: serialA });
    const pUse = host.workspaceUse({ path: serialB, confirm: true });
    await Promise.all([pClone, pUse]);
    check(
      'clone-serialized-with-use',
      host.workspaceGet().workspace_dir === fs.realpathSync(serialB) &&
        fs.existsSync(path.join(serialA, '.git')),
      `root=${host.workspaceGet().workspace_dir}`,
    );

    host.shutdown();
    host = null;

    // ---------- RPC integration ----------
    const sidecar = await startSidecar({ SPARKEL_APPDATA: path.join(rootDir, 'appdata-rpc') });
    sidecars.push(sidecar);
    const rpcInitial = path.join(rootDir, 'rpc-initial');
    fs.mkdirSync(rpcInitial);
    fs.writeFileSync(path.join(rpcInitial, 'AGENTS.md'), '# AGENTS\n', 'utf8');
    await rpcCall(sidecar.port, sidecar.token, 'workspace.use', { path: rpcInitial, confirm: true });

    const rpcDest = path.join(rootDir, 'rpc-cloned');
    const rpcClone = await rpcCall(sidecar.port, sidecar.token, 'workspace.clone', {
      url: fixture,
      dest: rpcDest,
    });
    const rpcGet = await rpcCall(sidecar.port, sidecar.token, 'workspace.get', {});
    const rpcLog = await rpcCall(sidecar.port, sidecar.token, 'git_log', {});
    check(
      'rpc-clone-switches-workspace',
      rpcClone?.ok === true &&
        rpcClone.result?.workspace_dir === fs.realpathSync(rpcDest) &&
        rpcClone.result?.clone?.url === fixture &&
        rpcClone.result?.git?.reused === true &&
        rpcClone.result?.git?.initialized === false &&
        rpcClone.result?.gitignore?.created === false &&
        rpcGet?.result?.workspace_dir === fs.realpathSync(rpcDest) &&
        fs.existsSync(path.join(rpcDest, '.git')) &&
        fs.readFileSync(path.join(rpcDest, '.gitignore'), 'utf8') === 'custom-ignore\n' &&
        fs.readFileSync(path.join(rpcDest, 'README.md'), 'utf8') === '# fixture\n' &&
        rpcLog?.ok === true &&
        rpcLog.result?.entries?.some((e) => e.message === 'fixture init'),
      `clone=${JSON.stringify(rpcClone)} get=${JSON.stringify(rpcGet)}`,
    );

    const rpcNonEmpty = path.join(rootDir, 'rpc-non-empty');
    fs.mkdirSync(rpcNonEmpty);
    fs.writeFileSync(path.join(rpcNonEmpty, 'x.txt'), 'x', 'utf8');
    const rpcBadDest = await rpcCall(sidecar.port, sidecar.token, 'workspace.clone', {
      url: fixture,
      dest: rpcNonEmpty,
    });
    const rpcBadUrlDest = path.join(rootDir, 'rpc-bad-url');
    const rpcBadUrl = await rpcCall(sidecar.port, sidecar.token, 'workspace.clone', {
      url: path.join(rootDir, 'no-such-repo'),
      dest: rpcBadUrlDest,
    });
    const rpcInjection = await rpcCall(sidecar.port, sidecar.token, 'workspace.clone', {
      url: '--upload-pack=echo',
      dest: path.join(rootDir, 'rpc-inj'),
    });
    const rpcGetAfter = await rpcCall(sidecar.port, sidecar.token, 'workspace.get', {});
    check(
      'rpc-clone-errors-leave-workspace-unchanged',
      rpcBadDest?.ok === false &&
        rpcBadDest?.error?.code === 'E_CONFLICT' &&
        rpcBadUrl?.ok === false &&
        rpcBadUrl?.error?.code === 'E_GIT' &&
        rpcBadUrl?.error?.data?.action === 'clone' &&
        !fs.existsSync(rpcBadUrlDest) &&
        rpcInjection?.ok === false &&
        rpcInjection?.error?.code === 'E_INVALID_ARG' &&
        rpcGetAfter?.result?.workspace_dir === fs.realpathSync(rpcDest) &&
        fs.readFileSync(path.join(rpcNonEmpty, 'x.txt'), 'utf8') === 'x',
      `nonEmpty=${JSON.stringify(rpcBadDest)} badUrl=${JSON.stringify(rpcBadUrl)} injection=${JSON.stringify(rpcInjection)}`,
    );

    // ---------- RPC timeout path (fake git that sleeps) ----------
    const fakeBin = path.join(rootDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'git'), '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 });
    const timeoutSidecar = await startSidecar({
      SPARKEL_APPDATA: path.join(rootDir, 'appdata-timeout'),
      PATH: `${fakeBin}:${process.env.PATH}`,
      SPARKEL_CLONE_TIMEOUT_MS: '250',
    });
    sidecars.push(timeoutSidecar);
    const timeoutDest = path.join(rootDir, 'timeout-dest');
    const timeoutRes = await rpcCall(timeoutSidecar.port, timeoutSidecar.token, 'workspace.clone', {
      url: 'https://example.invalid/repo.git',
      dest: timeoutDest,
    });
    check(
      'rpc-clone-timeout-shape-and-cleanup',
      timeoutRes?.ok === false &&
        timeoutRes?.error?.code === 'E_GIT' &&
        timeoutRes?.error?.data?.timed_out === true &&
        timeoutRes?.error?.data?.action === 'clone' &&
        !fs.existsSync(timeoutDest),
      `res=${JSON.stringify(timeoutRes)} exists=${fs.existsSync(timeoutDest)}`,
    );
    await timeoutSidecar.stop();
    await sidecar.stop();
  } finally {
    if (host) host.shutdown();
    for (const sidecar of sidecars) await sidecar.stop().catch(() => {});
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
  console.log('\nAll workspace clone checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
