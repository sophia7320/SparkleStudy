#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';
import { createWorkspaceTools } from './pi-adapter/tools.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const hosts = [];
const restoreChmod = [];
const children = new Set();
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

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

async function errCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : (e?.message ?? String(e));
  }
}

async function waitFor(fn, timeoutMs = 6000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

function readConfig(host) {
  return JSON.parse(fs.readFileSync(path.join(host.config.dir, 'config.json'), 'utf8'));
}

async function makeHost(rootDir, name) {
  const h = new Host({ configDir: path.join(rootDir, `appdata-${name}`) });
  hosts.push(h);
  await h.init();
  await h.workspaceUse({ path: path.join(rootDir, `ws-${name}`) });
  return h;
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
  return { ok };
}

function openSse(port, token) {
  const controller = new AbortController();
  const events = [];
  const done = (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/events`, {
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
              // ignore malformed frames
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

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-r4-runtime-'));

  try {
    // ---------- N10/R-04 host-level: blocked lease wait is aborted by workspace guard fast ----------
    {
      const h = new Host({ configDir: path.join(rootDir, 'appdata-n10-guard-abort') });
      hosts.push(h);
      await h.init();
      const oldWs = path.join(rootDir, 'ws-n10-old');
      const newWs = path.join(rootDir, 'ws-n10-new');
      await h.workspaceUse({ path: oldWs });
      const oldRoot = fs.realpathSync(oldWs);
      const epochBefore = h.workspaceEpoch;
      await h.fsWrite({ path: 'old.md', content: 'old\n', writer: 'r10' });
      const holder = await h.resLock({ path: 'old.md', writer: 'holder' });

      const fsWriteTool = createWorkspaceTools(h).find((t) => t.name === 'fs_write');
      const ac = new AbortController();
      const writeP = fsWriteTool.execute(
        { path: 'old.md', content: 'new\n', wait_ms: 30000 },
        {},
        { abortSignal: ac.signal },
      );
      const queued = await waitFor(() => (h.resources.waiters.get('old.md')?.length ?? 0) === 1, 1500);
      let writeErr = null;
      const unregister = h.registerWorkspaceGuard(async () => {
        ac.abort();
        try {
          await writeP;
        } catch (e) {
          writeErr = e;
        }
      });
      const switchStart = Date.now();
      const useRes = await h.workspaceUse({ path: newWs });
      const elapsed = Date.now() - switchStart;
      unregister();

      const newRoot = fs.realpathSync(newWs);
      const cfgDisk = readConfig(h);
      const oldContent = fs.readFileSync(path.join(oldRoot, 'old.md'), 'utf8');
      await h.fsWrite({ path: 'active.md', content: 'active\n', writer: 'r10-new' });
      const activeRead = await h.fsRead({ path: 'active.md' });
      check(
        'n10-guard-aborts-blocked-lease-wait-workspace-switch-fast',
        queued === true &&
          writeErr?.code === 'E_CANCELLED' &&
          elapsed < 1500 &&
          useRes.workspace_dir === newRoot &&
          h.root === newRoot &&
          h.workspaceEpoch === epochBefore + 1 &&
          h.workspaceGet().workspace_dir === newRoot &&
          h.workspaceGet().stored === newRoot &&
          cfgDisk.workspace_dir === newRoot &&
          oldContent === 'old\n' &&
          !fs.existsSync(path.join(oldRoot, 'active.md')) &&
          !fs.existsSync(path.join(newRoot, 'old.md')) &&
          activeRead.content === 'active\n',
        `queued=${queued} err=${writeErr?.code} elapsed=${elapsed}ms epoch=${epochBefore}->${h.workspaceEpoch} holder=${Boolean(holder.lease_id)}`,
      );
    }

    // ---------- N10: direct abort -> E_CANCELLED for acquire/opQueues/panel_save + normal wait_ms ----------
    {
      const h = await makeHost(rootDir, 'n10-abort');
      await h.fsWrite({ path: 'f.md', content: '0\n', writer: 'seed' });
      const holder = await h.resLock({ path: 'f.md', writer: 'holder' });

      const ac = new AbortController();
      const writeP = h.fsWrite(
        { path: 'f.md', content: '1\n', writer: 'waiter', wait_ms: 600000 },
        { signal: ac.signal },
      );
      await sleep(25);
      const abortAt = Date.now();
      ac.abort();
      const writeErr = await writeP.then(
        () => null,
        (e) => e,
      );
      const writeElapsed = Date.now() - abortAt;
      const unchanged = fs.readFileSync(path.join(h.root, 'f.md'), 'utf8') === '0\n';

      const acLock = new AbortController();
      const lockP = h.resLock(
        { path: 'f.md', writer: 'waiter2', wait_ms: 600000 },
        { signal: acLock.signal },
      );
      await sleep(25);
      acLock.abort();
      const lockErr = await lockP.then(
        () => null,
        (e) => e,
      );

      await h.fsWrite({ path: 'math/p.html', content: '<!doctype html><p>v0</p>', writer: 'seed' });
      await h.resLock({ path: 'math/p.html', writer: 'holder2' });
      const acPanel = new AbortController();
      const saveP = h.panelSave(
        { panel_path: 'math/p.html', writer: 'panelwaiter', wait_ms: 600000 },
        { signal: acPanel.signal },
      );
      await sleep(25);
      acPanel.abort();
      const panelErr = await saveP.then(
        () => null,
        (e) => e,
      );
      const panelUnchanged =
        fs.readFileSync(path.join(h.root, 'math/p.html'), 'utf8') === '<!doctype html><p>v0</p>';

      let releaseFirst;
      const gate = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      let firstStartedResolve;
      const firstStarted = new Promise((resolve) => {
        firstStartedResolve = resolve;
      });
      let secondRan = false;
      const firstOp = h.resources.enqueueWriterOp('queue.md', 'same', async () => {
        firstStartedResolve();
        await gate;
        return 'first';
      });
      await firstStarted;
      const acOp = new AbortController();
      const secondOp = h.resources.enqueueWriterOp(
        'queue.md',
        'same',
        async () => {
          secondRan = true;
          return 'second';
        },
        { signal: acOp.signal },
      );
      await sleep(20);
      acOp.abort();
      const opErr = await secondOp.then(
        () => null,
        (e) => e,
      );
      releaseFirst();
      const firstVal = await firstOp;
      const thirdVal = await h.resources.enqueueWriterOp('queue.md', 'same', async () => 'third');

      const normalStart = Date.now();
      const normalErr = await errCode(() => h.resLock({ path: 'f.md', writer: 'normal', wait_ms: 60 }));
      const normalElapsed = Date.now() - normalStart;

      check(
        'n10-abort-waits-e-cancelled-and-normal-wait-preserved',
        writeErr?.code === 'E_CANCELLED' &&
          writeElapsed < 500 &&
          unchanged &&
          lockErr?.code === 'E_CANCELLED' &&
          panelErr?.code === 'E_CANCELLED' &&
          panelUnchanged &&
          opErr?.code === 'E_CANCELLED' &&
          secondRan === false &&
          firstVal === 'first' &&
          thirdVal === 'third' &&
          normalErr === 'E_LOCK_TIMEOUT' &&
          normalElapsed >= 40 &&
          normalElapsed < 1500,
        `write=${writeErr?.code}/${writeElapsed}ms lock=${lockErr?.code} panel=${panelErr?.code} op=${opErr?.code} secondRan=${secondRan} normal=${normalErr}/${normalElapsed}ms holder=${Boolean(holder.lease_id)}`,
      );
    }

    // ---------- N10: concurrent workspace.use serialized, results/config/root consistent ----------
    {
      const h = new Host({ configDir: path.join(rootDir, 'appdata-concurrent') });
      hosts.push(h);
      await h.init();
      const ws0 = path.join(rootDir, 'ws-conc-0');
      await h.workspaceUse({ path: ws0 });
      const real0 = fs.realpathSync(ws0);
      const wsA = path.join(rootDir, 'ws-conc-a');
      const wsB = path.join(rootDir, 'ws-conc-b');
      const seenGuards = [];
      let releaseFirstGuard;
      let firstEnteredResolve;
      const firstEntered = new Promise((resolve) => {
        firstEnteredResolve = resolve;
      });
      const gate = new Promise((resolve) => {
        releaseFirstGuard = resolve;
      });
      const unregister = h.registerWorkspaceGuard(async ({ path: target }) => {
        seenGuards.push({ target, root: h.root });
        if (seenGuards.length === 1) {
          firstEnteredResolve();
          await gate;
        }
      });
      const p1 = h.workspaceUse({ path: wsA });
      await firstEntered;
      const p2 = h.workspaceUse({ path: wsB });
      await sleep(40);
      const guardsWhileBlocked = seenGuards.length;
      releaseFirstGuard();
      const [r1, r2] = await Promise.all([p1, p2]);
      unregister();
      const realA = fs.realpathSync(wsA);
      const realB = fs.realpathSync(wsB);
      const cfgDisk = readConfig(h);
      const get = h.workspaceGet();
      check(
        'n10-concurrent-workspace-use-serialized-consistent',
        guardsWhileBlocked === 1 &&
          seenGuards.length === 2 &&
          seenGuards[0].target === realA &&
          seenGuards[0].root === real0 &&
          seenGuards[1].target === realB &&
          seenGuards[1].root === realA &&
          r1.workspace_dir === realA &&
          r2.workspace_dir === realB &&
          h.root === realB &&
          h.workspaceEpoch === 3 &&
          get.workspace_dir === realB &&
          get.stored === realB &&
          cfgDisk.workspace_dir === realB,
        `guardsWhileBlocked=${guardsWhileBlocked} guards=${JSON.stringify(seenGuards)} r1=${r1.workspace_dir} r2=${r2.workspace_dir} root=${h.root} disk=${cfgDisk.workspace_dir}`,
      );
      h.shutdown();
    }

    // ---------- N10: initRepo failure / guard failure / persist failure leave no side effects ----------
    {
      const h = new Host({ configDir: path.join(rootDir, 'appdata-fail') });
      hosts.push(h);
      await h.init();
      const oldWs = path.join(rootDir, 'ws-fail-old');
      await h.workspaceUse({ path: oldWs });
      const oldRoot = fs.realpathSync(oldWs);
      await h.fsWrite({ path: 'old.md', content: 'old\n', writer: 'r10' });
      const epochBefore = h.workspaceEpoch;
      const oldResources = h.resources;
      const oldGit = h.git;
      const preLease = await h.resLock({ path: 'old.md', writer: 'pre' });

      const roTarget = path.join(rootDir, 'ws-fail-readonly');
      fs.mkdirSync(roTarget);
      fs.chmodSync(roTarget, 0o555);
      restoreChmod.push(roTarget);
      const initErr = await errCode(() => h.workspaceUse({ path: roTarget, confirm: true }));
      const roClean = fs.readdirSync(roTarget).length === 0;

      const guardTarget = path.join(rootDir, 'ws-fail-guard');
      fs.mkdirSync(guardTarget);
      const unregister1 = h.registerWorkspaceGuard(async () => {
        throw new Error('guard-boom');
      });
      const guardErr = await errCode(() => h.workspaceUse({ path: guardTarget, confirm: true }));
      unregister1();
      const guardClean =
        !fs.existsSync(path.join(guardTarget, '.git')) &&
        !fs.existsSync(path.join(guardTarget, '.gitignore'));

      const createdTarget = path.join(rootDir, 'ws-fail-created');
      const unregister2 = h.registerWorkspaceGuard(async () => {
        throw new Error('guard-boom');
      });
      const guardErr2 = await errCode(() => h.workspaceUse({ path: createdTarget }));
      unregister2();
      const createdRolledBack = !fs.existsSync(createdTarget);

      const persistTarget = path.join(rootDir, 'ws-fail-persist');
      fs.mkdirSync(persistTarget);
      const configDir = h.config.dir;
      let persistErr;
      try {
        fs.chmodSync(configDir, 0o555);
        persistErr = await errCode(() => h.workspaceUse({ path: persistTarget, confirm: true }));
      } finally {
        try {
          fs.chmodSync(configDir, 0o755);
        } catch {
          // ignore
        }
      }
      const persistClean =
        !fs.existsSync(path.join(persistTarget, '.git')) &&
        !fs.existsSync(path.join(persistTarget, '.gitignore'));

      const cfgDisk = readConfig(h);
      let renewErr = 'E_NONE';
      let oldWriteOk = false;
      let old2 = '';
      try {
        await h.resRenew({ lease_id: preLease.lease_id, writer: 'pre' });
        renewErr = null;
        await h.fsWrite({ path: 'old2.md', content: 'still\n', writer: 'r10' });
        old2 = (await h.fsRead({ path: 'old2.md' })).content;
        oldWriteOk = old2 === 'still\n';
      } catch (e) {
        renewErr = e?.code ?? e?.message ?? String(e);
      }
      check(
        'n10-workspace-use-failures-no-side-effects',
        initErr !== 'E_NONE' &&
          roClean &&
          guardErr === 'guard-boom' &&
          guardClean &&
          guardErr2 === 'guard-boom' &&
          createdRolledBack &&
          persistErr !== 'E_NONE' &&
          persistClean &&
          h.root === oldRoot &&
          h.workspaceEpoch === epochBefore &&
          h.resources === oldResources &&
          h.git === oldGit &&
          h.workspaceGet().workspace_dir === oldRoot &&
          h.workspaceGet().stored === oldRoot &&
          cfgDisk.workspace_dir === oldRoot &&
          renewErr === null &&
          oldWriteOk,
        `init=${initErr} roClean=${roClean} guard=${guardErr}/${guardClean} created=${createdRolledBack} persist=${persistErr}/${persistClean} root=${h.root} epoch=${epochBefore}->${h.workspaceEpoch} renew=${renewErr} oldWrite=${oldWriteOk} content=${JSON.stringify(old2)}`,
      );
    }

    // ---------- R-07: panel_save rejects symlink directory alias and symlinked meta path ----------
    {
      const h = await makeHost(rootDir, 'r07-panel');
      const ws = h.root;
      const original = '<!doctype html><html><body><p>old</p></body></html>';
      fs.mkdirSync(path.join(ws, 'realdir'));
      fs.writeFileSync(path.join(ws, 'realdir', 'p.html'), original, 'utf8');
      fs.symlinkSync('realdir', path.join(ws, 'alias'));
      const aliasErr = await errCode(() => h.panelSave({ panel_path: 'alias/p.html', writer: 'r07' }));
      const aliasEditErr = await errCode(() =>
        h.panelEdit({ panel_path: 'alias/p.html', edits: [{ old: 'old', new: 'evil' }], writer: 'r07' }),
      );
      const aliasUnchanged = fs.readFileSync(path.join(ws, 'realdir', 'p.html'), 'utf8') === original;
      const aliasMetaClean =
        !fs.existsSync(path.join(ws, 'realdir', '.sparkel')) &&
        !h.panels.drafts.has('alias/p.html');

      const outside = path.join(rootDir, 'r07-outside');
      fs.mkdirSync(outside);
      fs.mkdirSync(path.join(ws, 'math'));
      fs.writeFileSync(path.join(ws, 'math', 'q.html'), original, 'utf8');
      fs.symlinkSync(outside, path.join(ws, 'math', '.sparkel'));
      const metaErr = await errCode(() => h.panelSave({ panel_path: 'math/q.html', writer: 'r07' }));
      const metaFileUnchanged = fs.readFileSync(path.join(ws, 'math', 'q.html'), 'utf8') === original;
      const outsideClean = fs.readdirSync(outside).length === 0;
      fs.unlinkSync(path.join(ws, 'math', '.sparkel'));

      fs.writeFileSync(path.join(ws, 'math', 'ok.html'), original, 'utf8');
      await h.panelGet({ panel_path: 'math/ok.html' });
      await h.panelEdit({ panel_path: 'math/ok.html', edits: [{ old: 'old', new: 'new' }], writer: 'r07' });
      const saved = await h.panelSave({ panel_path: 'math/ok.html', writer: 'r07' });
      const savedCode = fs.readFileSync(path.join(ws, 'math', 'ok.html'), 'utf8');
      check(
        'r07-panel-save-rejects-symlink-dir-and-meta-path',
        aliasErr === 'E_PATH_OUTSIDE' &&
          aliasEditErr === 'E_PATH_OUTSIDE' &&
          aliasUnchanged &&
          aliasMetaClean &&
          metaErr === 'E_PATH_OUTSIDE' &&
          metaFileUnchanged &&
          outsideClean &&
          saved.version === 1 &&
          savedCode.includes('new'),
        `alias=${aliasErr} edit=${aliasEditErr} aliasUnchanged=${aliasUnchanged} aliasMetaClean=${aliasMetaClean} meta=${metaErr} outsideClean=${outsideClean} normalSaved=${saved.version}`,
      );
    }

    // ---------- N10/R-04 sidecar integration: run tool blocked on lease, workspace.use stops it fast ----------
    {
      const appdata = path.join(rootDir, 'appdata-sidecar');
      const oldWs = path.join(rootDir, 'ws-sidecar-old');
      const newWs = path.join(rootDir, 'ws-sidecar-new');
      fs.mkdirSync(oldWs);
      fs.writeFileSync(path.join(oldWs, 'MARKER.txt'), 'old\n', 'utf8');
      const sidecar = await startSidecar({
        SPARKEL_APPDATA: appdata,
        SPARKEL_TEST_RPC_HOOKS: '1',
      });
      let sse = null;
      try {
        const A = client(sidecar.port, sidecar.token);
        sse = openSse(sidecar.port, sidecar.token);
        await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000);
        await A.ok('config.update', { provider: 'faux', model: 'faux-1' });
        await A.ok('workspace.use', { path: oldWs, confirm: true });
        const list = await A.ok('chat.sessions.list', { subject: 'math' });
        const cid = String(list.active_conversation_id);
        await A.ok('res_lock', { path: 'locked.md', writer: 'holder' });
        const run = await A.ok('chat.run', {
          message: 'RISK_WRITE:locked.md',
          subject: 'math',
          conversation_id: cid,
        });
        const toolStarted = await waitFor(
          () =>
            sse.events.find(
              (e) => e.type === 'tool.started' && e.name === 'fs_write' && e.run_id === run.run_id,
            ),
          6000,
        );
        const switchStart = Date.now();
        const switched = await A.ok('workspace.use', { path: newWs, confirm: true });
        const elapsed = Date.now() - switchStart;
        const ended = await waitFor(
          () => sse.events.find((e) => e.type === 'run.ended' && e.run_id === run.run_id),
          6000,
        );
        const newRoot = fs.realpathSync(newWs);
        const oldRoot = fs.realpathSync(oldWs);
        const cfgDisk = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
        const oldClean =
          !fs.existsSync(path.join(oldRoot, 'locked.md')) &&
          fs.readFileSync(path.join(oldRoot, 'MARKER.txt'), 'utf8') === 'old\n';
        const newClean = !fs.existsSync(path.join(newRoot, 'locked.md'));
        await A.ok('fs_write', { path: 'active.md', content: 'active\n' });
        const activeRead = await A.ok('fs_read', { path: 'active.md' });
        const wsGet = await A.ok('workspace.get');
        check(
          'n10-sidecar-run-tool-lease-wait-workspace-switch-fast',
          Boolean(toolStarted) &&
            elapsed < 1500 &&
            ended?.status === 'cancelled' &&
            switched.workspace_dir === newRoot &&
            wsGet.workspace_dir === newRoot &&
            wsGet.stored === newRoot &&
            cfgDisk.workspace_dir === newRoot &&
            oldClean &&
            newClean &&
            activeRead.content === 'active\n',
          `tool=${Boolean(toolStarted)} elapsed=${elapsed}ms ended=${ended?.status} oldClean=${oldClean} newClean=${newClean} root=${wsGet.workspace_dir}`,
        );
      } finally {
        try {
          sse?.close();
        } catch {
          // ignore
        }
        await sidecar.stop().catch(() => {});
      }
    }
  } finally {
    for (const dir of restoreChmod) {
      try {
        fs.chmodSync(dir, 0o755);
      } catch {
        // ignore
      }
    }
    for (const child of [...children]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    for (const h of hosts) {
      try {
        h.shutdown();
      } catch {
        // ignore
      }
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} FAILED:`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log('\nALL R4 RUNTIME CHECKS PASSED');
}

main().catch((e) => {
  console.error('r4-runtime-test crashed:', e?.stack ?? e);
  process.exit(1);
});
