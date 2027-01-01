#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';
import { ConfigStore, SecretStore } from './host/config.mjs';
import { ResourceStore } from './host/resources.mjs';
import { appendEvent, queryEvents } from './host/events.mjs';
import { appendInternalFile } from './host/paths.mjs';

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function errCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : e?.message ?? String(e);
  }
}

const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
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
      reject(new Error(`sidecar start timeout; stderr=${err.slice(0, 500)}`));
    }, 10_000);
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

async function rpc(port, token, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(params ?? {}),
  });
  return { status: res.status, body: await res.json() };
}

async function makeHost(rootDir, name) {
  const host = new Host({ configDir: path.join(rootDir, `appdata-${name}`) });
  await host.init();
  await host.workspaceUse({ path: path.join(rootDir, `ws-${name}`) });
  return host;
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-r3-hardening-'));
  const hosts = [];
  let sidecar = null;
  const restoreChmod = [];
  try {
    // ---------- N3: nested subagent grant cleanup + endedOwners ----------
    {
      const storeRoot = path.join(rootDir, 'store-n3');
      fs.mkdirSync(storeRoot, { recursive: true });
      const store = new ResourceStore({ root: storeRoot, ttlMs: 2000, heartbeatMs: 40 });
      try {
        const lease1 = await store.acquire('a.md', { writer: 'run1' });
        store.transferGrant(lease1.lease_id, 'sub1', { from: 'run1' });
        store.transferGrant(lease1.lease_id, 'sub2', { from: 'sub1' });
        store.releaseByOwner('run1');
        const rSub1 = store.releaseSubagent('sub1');
        const rSub2 = store.releaseSubagent('sub2');
        await sleep(120);
        store.heartbeat();
        const gone = store.listLeases().length === 0 && store.getMeta('a.md').writing === null;

        const lease2 = await store.acquire('b.md', { writer: 'runB' });
        store.transferGrant(lease2.lease_id, 'subB1', { from: 'runB' });
        store.transferGrant(lease2.lease_id, 'subB2', { from: 'subB1' });
        store.releaseSubagent('subB1');
        store.releaseSubagent('subB2');
        const afterNested = store.listLeases();
        const returnedToParent =
          afterNested.length === 1 &&
          afterNested[0].writer === 'runB' &&
          afterNested[0].lease_id === lease2.lease_id;
        store.releaseByOwner('runB');
        const clearedB = store.listLeases().length === 0;

        const lease3 = await store.acquire('c.md', { writer: 'parentC' });
        store.transferGrant(lease3.lease_id, 'subC', { from: 'parentC' });
        const rC = store.releaseSubagent('subC');
        const afterC = store.getLease(lease3.lease_id);
        const waitTrueOk =
          rC.returned === 1 &&
          afterC?.writer === 'parentC' &&
          store.release(lease3.lease_id, { writer: 'parentC' }).released === true;

        check(
          'n3-nested-ended-subagent-grants-released',
          rSub1.released === 0 &&
            rSub2.released === 1 &&
            gone &&
            returnedToParent &&
            clearedB &&
            waitTrueOk,
          `sub1=${JSON.stringify(rSub1)} sub2=${JSON.stringify(rSub2)} gone=${gone} returnedToParent=${returnedToParent} clearedB=${clearedB} waitTrue=${waitTrueOk}`,
        );
      } finally {
        store.shutdown();
      }
    }

    // ---------- N7: workspace.use failure keeps old workspace intact ----------
    {
      const h = new Host({ configDir: path.join(rootDir, 'appdata-n7') });
      hosts.push(h);
      await h.init();
      const oldWs = path.join(rootDir, 'ws-n7-old');
      await h.workspaceUse({ path: oldWs });
      await h.fsWrite({ path: 'old.md', content: 'old\n', writer: 'n7' });
      const oldRoot = fs.realpathSync(oldWs);
      const epochBefore = h.workspaceEpoch;
      const roTarget = path.join(rootDir, 'ws-n7-readonly');
      fs.mkdirSync(roTarget);
      fs.chmodSync(roTarget, 0o555);
      restoreChmod.push(roTarget);
      const useErr = await errCode(() => h.workspaceUse({ path: roTarget, confirm: true }));
      const afterGet = h.workspaceGet();
      const cfgDisk = JSON.parse(fs.readFileSync(path.join(h.config.dir, 'config.json'), 'utf8'));
      const oldRead = await h.fsRead({ path: 'old.md' });
      await h.fsWrite({ path: 'still.md', content: 'still\n', writer: 'n7' });
      const stillRead = await h.fsRead({ path: 'still.md' });
      check(
        'n7-workspace-use-failure-no-half-switch',
        useErr !== 'E_NONE' &&
          afterGet.workspace_dir === oldRoot &&
          afterGet.stored === oldRoot &&
          cfgDisk.workspace_dir === oldRoot &&
          h.root === oldRoot &&
          h.workspaceEpoch === epochBefore &&
          oldRead.content === 'old\n' &&
          stillRead.content === 'still\n',
        `err=${useErr} dir=${afterGet.workspace_dir} stored=${afterGet.stored} disk=${cfgDisk.workspace_dir} epoch=${epochBefore}->${h.workspaceEpoch} still=${JSON.stringify(stillRead.content)}`,
      );
    }

    // ---------- N8 / R-06: O(1) event append + symlink reject + rotation ----------
    {
      const evRoot = path.join(rootDir, 'ws-n8');
      fs.mkdirSync(path.join(evRoot, '.sparkel'), { recursive: true });
      const eventsFile = path.join(evRoot, '.sparkel', 'events.jsonl');
      fs.writeFileSync(eventsFile, `${'x'.repeat(2 * 1024 * 1024)}\n`, 'utf8');
      const origReadSync = fs.readSync;
      const origReadFileSync = fs.readFileSync;
      let readCalls = 0;
      let readBytes = 0;
      fs.readSync = function (...args) {
        readCalls += 1;
        readBytes += Number(args[3]) || 0;
        return origReadSync.apply(this, args);
      };
      fs.readFileSync = function (...args) {
        readCalls += 1;
        const out = origReadFileSync.apply(this, args);
        readBytes += Buffer.isBuffer(out) ? out.length : Buffer.byteLength(String(out));
        return out;
      };
      let appendedEntry = null;
      try {
        appendedEntry = appendEvent(evRoot, null, 'perf.append', { n: 1 }, { maxBytes: 10_000_000 });
      } finally {
        fs.readSync = origReadSync;
        fs.readFileSync = origReadFileSync;
      }
      const sizeAfter = fs.statSync(eventsFile).size;
      const tail = origReadFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).pop();
      let tailEntry = null;
      try {
        tailEntry = JSON.parse(tail);
      } catch {
        tailEntry = null;
      }
      check(
        'n8-append-2mb-log-without-full-read',
        readCalls === 0 &&
          appendedEntry.id === tailEntry?.id &&
          tailEntry?.kind === 'perf.append' &&
          sizeAfter > 2 * 1024 * 1024,
        `readCalls=${readCalls} readBytes=${readBytes} size=${sizeAfter} kind=${tailEntry?.kind}`,
      );

      const victim = path.join(rootDir, 'n8-victim.jsonl');
      fs.writeFileSync(victim, 'ORIGINAL\n', 'utf8');
      const link = path.join(evRoot, '.sparkel', 'events-link.jsonl');
      fs.symlinkSync(victim, link);
      const linkErr = await errCode(() => appendInternalFile(evRoot, link, 'bad\n'));
      const symRoot = path.join(rootDir, 'ws-n8-sym');
      fs.mkdirSync(path.join(symRoot, '.sparkel'), { recursive: true });
      const symEvents = path.join(symRoot, '.sparkel', 'events.jsonl');
      fs.symlinkSync(victim, symEvents);
      const eventErr = await errCode(() => appendEvent(symRoot, null, 'k', {}, { maxBytes: 100000 }));
      check(
        'n8-append-symlink-still-rejected',
        linkErr === 'E_PATH_OUTSIDE' &&
          eventErr === 'E_PATH_OUTSIDE' &&
          origReadFileSync(victim, 'utf8') === 'ORIGINAL\n',
        `link=${linkErr} event=${eventErr}`,
      );

      const rotRoot = path.join(rootDir, 'ws-n8-rot');
      fs.mkdirSync(rotRoot, { recursive: true });
      appendEvent(rotRoot, null, 'first', { n: 1 }, { maxBytes: 40 });
      appendEvent(rotRoot, null, 'second', { n: 2 }, { maxBytes: 40 });
      const archiveDir = path.join(rotRoot, '.sparkel', 'events');
      const archives = fs.readdirSync(archiveDir).filter((n) => /^archive-.*-\d+\.jsonl$/.test(n));
      const currentLines = fs
        .readFileSync(path.join(rotRoot, '.sparkel', 'events.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean);
      const queried = queryEvents(rotRoot, {});
      check(
        'n8-rotation-still-uses-safe-rename',
        archives.length === 1 &&
          currentLines.length === 1 &&
          JSON.parse(currentLines[0]).kind === 'second' &&
          queried.length === 2 &&
          queried[0].kind === 'second' &&
          queried[1].kind === 'first',
        `archives=${archives.length} current=${currentLines.length} queried=${queried.map((e) => e.kind).join(',')}`,
      );
    }

    // ---------- R-02: appdata paths reject symlinks ----------
    {
      const outside = path.join(rootDir, 'r02-outside');
      fs.mkdirSync(outside, { recursive: true });
      const cfgVictim = path.join(outside, 'config.json');
      fs.writeFileSync(cfgVictim, '{"provider":"victim"}', 'utf8');
      const cfgDir = path.join(rootDir, 'r02-cfg');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.symlinkSync(cfgVictim, path.join(cfgDir, 'config.json'));
      const cfgLoadErr = await errCode(() => new ConfigStore(cfgDir).load());

      const cfgDir2 = path.join(rootDir, 'r02-cfg2');
      const cfg = new ConfigStore(cfgDir2);
      cfg.load();
      fs.unlinkSync(path.join(cfgDir2, 'config.json'));
      const cfgVictim2 = path.join(outside, 'config2.json');
      fs.writeFileSync(cfgVictim2, '{"provider":"victim2"}', 'utf8');
      fs.symlinkSync(cfgVictim2, path.join(cfgDir2, 'config.json'));
      const cfgSaveErr = await errCode(() => cfg.update({ theme: 'latte' }));

      const secVictim = path.join(outside, 'secrets.json');
      fs.writeFileSync(secVictim, '{"deepseek":"OUTSIDE_SECRET"}', 'utf8');
      const secDir = path.join(rootDir, 'r02-sec');
      fs.mkdirSync(secDir, { recursive: true });
      fs.symlinkSync(secVictim, path.join(secDir, 'secrets.json'));
      const secLoadErr = await errCode(() => new SecretStore(secDir).load());

      const secDir2 = path.join(rootDir, 'r02-sec2');
      const sec = new SecretStore(secDir2);
      sec.load();
      sec.set('deepseek', 'sk-initial');
      fs.unlinkSync(path.join(secDir2, 'secrets.json'));
      const secVictim2 = path.join(outside, 'secrets2.json');
      fs.writeFileSync(secVictim2, '{}', 'utf8');
      fs.symlinkSync(secVictim2, path.join(secDir2, 'secrets.json'));
      const secSaveErr = await errCode(() => sec.set('openai', 'sk-outside'));
      const noTmp = fs
        .readdirSync(cfgDir2)
        .concat(fs.readdirSync(secDir2))
        .every((n) => !n.endsWith('.tmp') && !n.endsWith('.sparkel-tmp'));
      check(
        'r02-appdata-config-secrets-symlink-rejected',
        cfgLoadErr === 'E_PATH_OUTSIDE' &&
          cfgSaveErr === 'E_PATH_OUTSIDE' &&
          secLoadErr === 'E_PATH_OUTSIDE' &&
          secSaveErr === 'E_PATH_OUTSIDE' &&
          origFile(cfgVictim) === '{"provider":"victim"}' &&
          origFile(cfgVictim2) === '{"provider":"victim2"}' &&
          origFile(secVictim) === '{"deepseek":"OUTSIDE_SECRET"}' &&
          origFile(secVictim2) === '{}' &&
          noTmp,
        `cfg=${cfgLoadErr}/${cfgSaveErr} sec=${secLoadErr}/${secSaveErr} noTmp=${noTmp}`,
      );

      const hRef = await makeHost(rootDir, 'r02-ref');
      hosts.push(hRef);
      const extDir = path.join(rootDir, 'r02-ext');
      fs.mkdirSync(extDir, { recursive: true });
      const pdfPath = path.join(extDir, 'page.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4 dummy', 'utf8');
      const refGrant = hRef.refGrant({ conversation_id: 'r02conv', path: extDir });
      const realPdf = fs.realpathSync(pdfPath);
      const cacheRoot = path.join(hRef.config.dir, 'ref-extracts');
      const keyDir = path.join(cacheRoot, sha256(realPdf));
      fs.mkdirSync(keyDir, { recursive: true });
      const metaVictim = path.join(outside, 'ref-meta.json');
      fs.writeFileSync(metaVictim, 'ORIGINAL_META', 'utf8');
      fs.symlinkSync(metaVictim, path.join(keyDir, 'meta.json'));
      const refErr = await errCode(() =>
        hRef.refRead({ conversation_id: 'r02conv', ref_id: refGrant.ref_id, path: 'page.pdf' }),
      );
      check(
        'r02-ref-extracts-symlink-rejected',
        refErr === 'E_PATH_OUTSIDE' && origFile(metaVictim) === 'ORIGINAL_META',
        `err=${refErr} victim=${origFile(metaVictim)}`,
      );
    }

    // ---------- R-03: lease RPC surface removed + path status redaction ----------
    {
      const h = await makeHost(rootDir, 'r03');
      hosts.push(h);
      const lockA = await h.resLock({ path: 'owner.md', writer: 'ownerA' });
      const statusOther = h.resStatus({ path: 'owner.md', writer: 'ownerB' });
      const listOther = h.resStatus({ writer: 'ownerB' });
      const statusOwn = h.resStatus({ path: 'owner.md', writer: 'ownerA' });
      const listOwn = h.resStatus({ writer: 'ownerA' });
      const otherText = JSON.stringify({ statusOther, listOther });
      h.resRelease({ lease_id: lockA.lease_id, writer: 'ownerA' });
      check(
        'r03-status-path-hides-other-writer',
        statusOther.writing === null &&
          statusOther.writer === null &&
          listOther.leases.length === 0 &&
          !otherText.includes('ownerA') &&
          !otherText.includes(lockA.lease_id) &&
          statusOwn.writing?.writer === 'ownerA' &&
          listOwn.leases.length === 1 &&
          listOwn.leases[0].lease_id === lockA.lease_id,
        `other=${otherText.slice(0, 160)} own=${JSON.stringify(statusOwn.writing)}`,
      );

      const rpcAppdata = path.join(rootDir, 'r03-appdata');
      sidecar = await startSidecar({ SPARKEL_APPDATA: rpcAppdata });
      const results = {};
      for (const method of ['res_lock', 'res_renew', 'res_release', 'res_status']) {
        const r = await rpc(sidecar.port, sidecar.token, method, {
          path: 'x.md',
          writer: 'ownerA',
          lease_id: lockA.lease_id,
        });
        results[method] = `${r.status}:${r.body?.error?.code ?? r.body?.ok}`;
      }
      const live = await rpc(sidecar.port, sidecar.token, 'workspace.get', {});
      await sidecar.stop();
      sidecar = null;
      check(
        'r03-direct-rpc-cannot-manage-leases',
        Object.values(results).every((r) => r === '404:E_INVALID_ARG') && live.body?.ok === true,
        `results=${JSON.stringify(results)} live=${live.body?.ok}`,
      );
    }

    // ---------- R-02: chat-sessions.json symlink rejected on sidecar chat access ----------
    {
      const appdata = path.join(rootDir, 'r02-chat-appdata');
      const chatWs = path.join(rootDir, 'r02-chat-ws');
      fs.mkdirSync(appdata, { recursive: true });
      fs.mkdirSync(path.join(chatWs, '.sparkel'), { recursive: true });
      fs.writeFileSync(
        path.join(appdata, 'config.json'),
        JSON.stringify({ provider: 'faux', model: 'faux-1', workspace_dir: chatWs }),
        'utf8',
      );
      const victim = path.join(rootDir, 'r02-chat-victim.json');
      fs.writeFileSync(victim, '{"subjects":{}}', 'utf8');
      fs.symlinkSync(victim, path.join(chatWs, '.sparkel', 'chat-sessions.json'));
      sidecar = await startSidecar({ SPARKEL_APPDATA: appdata });
      const res = await rpc(sidecar.port, sidecar.token, 'chat.sessions.list', {});
      await sidecar.stop();
      sidecar = null;
      check(
        'r02-chat-sessions-symlink-rejected',
        res.body?.ok === false &&
          res.body?.error?.code === 'E_PATH_OUTSIDE' &&
          origFile(victim) === '{"subjects":{}}' &&
          !fs.readdirSync(path.join(chatWs, '.sparkel')).some((n) => n.endsWith('.tmp') || n.endsWith('.sparkel-tmp')) &&
          !fs.readdirSync(appdata).some((n) => n.endsWith('.tmp') || n.endsWith('.sparkel-tmp')),
        `body=${JSON.stringify(res.body).slice(0, 200)} victim=${origFile(victim)}`,
      );
    }

    // ---------- R-04: panel_edit checks writer epoch ----------
    {
      const h = await makeHost(rootDir, 'r04');
      hosts.push(h);
      const panelHtml = '<!doctype html><html><body><p>old</p></body></html>';
      await h.fsWrite({ path: 'math/p.html', content: panelHtml, writer: 'r04-old' });
      h.bindWriterEpoch('r04-old');
      await h.workspaceUse({ path: path.join(rootDir, 'ws-r04-next') });
      const staleErr = await errCode(() =>
        h.panelEdit({
          panel_path: 'math/p.html',
          edits: [{ old: 'old', new: 'stale' }],
          writer: 'r04-old',
        }),
      );
      await h.fsWrite({ path: 'math/p.html', content: panelHtml, writer: 'r04-new' });
      h.bindWriterEpoch('r04-new');
      const fresh = await h.panelEdit({
        panel_path: 'math/p.html',
        edits: [{ old: 'old', new: 'fresh' }],
        writer: 'r04-new',
      });
      const draft = h.panelGet({ panel_path: 'math/p.html' });
      check(
        'r04-panel-edit-checks-writer-epoch',
        staleErr === 'E_CONFLICT' && fresh.bytes > 0 && draft.code.includes('fresh'),
        `stale=${staleErr} bytes=${fresh.bytes} code=${draft.code}`,
      );
    }

    // ---------- R-07: symlink directory alias rejected before mutation ----------
    {
      const h = await makeHost(rootDir, 'r07');
      hosts.push(h);
      const ws = h.root;
      fs.mkdirSync(path.join(ws, 'realdir'));
      fs.writeFileSync(path.join(ws, 'realdir', 'keep.txt'), 'keep\n', 'utf8');
      fs.symlinkSync('realdir', path.join(ws, 'alias'));
      const writeErr = await errCode(() =>
        h.fsWrite({ path: 'alias/file.txt', content: 'bad\n', writer: 'r07' }),
      );
      const editErr = await errCode(() =>
        h.fsEdit({
          path: 'alias/keep.txt',
          edits: [{ old: 'keep', new: 'evil' }],
          writer: 'r07',
        }),
      );
      const deleteErr = await errCode(() => h.fsDelete({ path: 'alias/keep.txt', writer: 'r07' }));
      const noNewFile = !fs.existsSync(path.join(ws, 'realdir', 'file.txt'));
      const untouched = fs.readFileSync(path.join(ws, 'realdir', 'keep.txt'), 'utf8') === 'keep\n';
      const cleanMeta = !fs.existsSync(path.join(ws, 'realdir', '.sparkel', 'meta'));
      check(
        'r07-symlink-dir-alias-rejected-before-write',
        writeErr === 'E_PATH_OUTSIDE' &&
          editErr === 'E_PATH_OUTSIDE' &&
          deleteErr === 'E_PATH_OUTSIDE' &&
          noNewFile &&
          untouched &&
          cleanMeta,
        `write=${writeErr} edit=${editErr} delete=${deleteErr} noNew=${noNewFile} untouched=${untouched} cleanMeta=${cleanMeta}`,
      );
    }
  } finally {
    for (const dir of restoreChmod) {
      try {
        fs.chmodSync(dir, 0o755);
      } catch {
        // ignore
      }
    }
    if (sidecar) {
      try {
        await sidecar.stop();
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
  console.log('\nALL R3 HARDENING CHECKS PASSED');
}

function origFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

main().catch((e) => {
  console.error('r3-hardening-test crashed:', e?.stack ?? e);
  process.exit(1);
});
