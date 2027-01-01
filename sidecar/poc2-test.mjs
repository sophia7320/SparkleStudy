#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const evidence = {};
const children = new Set();

function check(name, pass, detail = '') {
  if (pass) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function gitCli(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_OFF },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function startSidecar(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env: { ...process.env, ...env },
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
        const port = Number(portMatch[1]);
        resolve({
          port,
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
      if (process.env.POC2_DEBUG) process.stderr.write(chunk);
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

function client(port, token) {
  const rpc = async (method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(params ?? {}),
    });
    return res.json();
  };
  const ok = async (method, params) => {
    const body = await rpc(method, params);
    if (!body || body.ok !== true) {
      throw new Error(
        `RPC ${method} failed: ${body?.error?.code ?? 'unknown'} ${body?.error?.message ?? ''}`,
      );
    }
    return body.result;
  };
  const err = async (method, params) => {
    const body = await rpc(method, params);
    if (body && body.ok === true) return { code: 'E_NONE', message: 'unexpected success', data: body.result };
    return body?.error ?? { code: 'E_UNKNOWN', message: 'malformed error response' };
  };
  return { rpc, ok, err };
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

function metaFile(root, rel) {
  const parts = rel.split('/');
  const dir =
    parts.length > 1
      ? path.join(root, parts[0], '.sparkel', 'meta')
      : path.join(root, '.sparkel', 'meta');
  return path.join(dir, `${sha256(rel)}.json`);
}

function orphanNames(dir, base) {
  return fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.sparkel-tmp.orphan-`));
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-poc2-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const mainWs = path.join(rootDir, 'ws-main');
  const nonEmptyDir = path.join(rootDir, 'ws-nonempty');
  const repoDir = path.join(rootDir, 'ws-existing-repo');
  const outsideDir = path.join(rootDir, 'outside');
  const appdataExp = path.join(rootDir, 'appdata-exp');
  const expWs = path.join(rootDir, 'ws-exp');
  const ws2 = path.join(rootDir, 'ws-second');

  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret');
  fs.mkdirSync(nonEmptyDir, { recursive: true });
  fs.writeFileSync(path.join(nonEmptyDir, 'existing.txt'), 'existing');
  fs.mkdirSync(repoDir, { recursive: true });
  gitCli(['init', '-q'], repoDir);
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'custom-ignore\n');
  fs.writeFileSync(path.join(repoDir, 'keep.txt'), 'keep');

  let sidecarA = null;
  let sidecarB = null;
  let sidecarC = null;
  try {
    sidecarA = await startSidecar({
      SPARKEL_APPDATA: appdata,
      SPARKEL_TEST_RPC_HOOKS: '1',
      SPARKEL_LEASE_TTL_MS: '800',
      SPARKEL_LEASE_HEARTBEAT_MS: '200',
      SPARKEL_WRITE_DELAY_MS: '250',
      ...GIT_OFF,
    });
    const A = client(sidecarA.port, sidecarA.token);
    const authA = await checkAuth(sidecarA.port, sidecarA.token);
    check(
      'auth-token-required',
      authA.missing === 401 && authA.wrong === 401 && authA.good === 200,
      `noToken=${authA.missing} wrongToken=${authA.wrong} token=${authA.good}`,
    );

    // ---- 1. workspace selection / initialization ----
    const get0 = await A.ok('workspace.get');
    check(
      'workspace-initial-null',
      get0.workspace_dir === null && get0.configured === false,
      `workspace_dir=${get0.workspace_dir} configured=${get0.configured}`,
    );
    const cfg0 = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
    check(
      'config-initial-null',
      cfg0.schema_version === 1 && cfg0.workspace_dir === null && cfg0.limits?.lease_wait_ms === 30000,
      `schema=${cfg0.schema_version} workspace_dir=${cfg0.workspace_dir}`,
    );

    const inspect0 = await A.ok('workspace.inspect', { path: mainWs });
    check(
      'workspace-inspect-missing',
      inspect0.path === path.resolve(mainWs) && inspect0.exists === false,
      JSON.stringify(inspect0),
    );
    const inspectNonEmpty = await A.ok('workspace.inspect', { path: nonEmptyDir });
    check(
      'workspace-inspect-nonempty',
      inspectNonEmpty.exists === true &&
        inspectNonEmpty.is_dir === true &&
        inspectNonEmpty.non_empty === true &&
        inspectNonEmpty.is_git_repo === false,
      JSON.stringify(inspectNonEmpty),
    );

    const confirmErr = await A.err('workspace.use', { path: nonEmptyDir });
    check(
      'nonempty-requires-confirm',
      confirmErr.code === 'E_CONFIRM_REQUIRED' && confirmErr.data?.non_empty === true,
      `code=${confirmErr.code}`,
    );
    check(
      'nonempty-not-modified-without-confirm',
      !fs.existsSync(path.join(nonEmptyDir, '.git')) &&
        !fs.existsSync(path.join(nonEmptyDir, '.gitignore')),
      `entries=${fs.readdirSync(nonEmptyDir).join(',')}`,
    );

    const useConfirm = await A.ok('workspace.use', { path: nonEmptyDir, confirm: true });
    const ignoreNonEmpty = fs.readFileSync(path.join(nonEmptyDir, '.gitignore'), 'utf8');
    check(
      'nonempty-confirm-init',
      useConfirm.git.initialized === true &&
        useConfirm.git.reused === false &&
        useConfirm.gitignore.created === true &&
        fs.existsSync(path.join(nonEmptyDir, '.git')) &&
        ignoreNonEmpty.includes('.sparkel/events.jsonl') &&
        ignoreNonEmpty.includes('.sparkel/meta/') &&
        ignoreNonEmpty.includes('.sparkel/extracts/') &&
        !ignoreNonEmpty.includes('uploads'),
      JSON.stringify(useConfirm),
    );

    const useRepo = await A.ok('workspace.use', { path: repoDir, confirm: true });
    check(
      'existing-repo-reused',
      useRepo.git.reused === true &&
        useRepo.git.initialized === false &&
        useRepo.gitignore.created === false &&
        fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8') === 'custom-ignore\n',
      JSON.stringify(useRepo.git),
    );

    const useMain = await A.ok('workspace.use', { path: mainWs });
    const mainReal = fs.realpathSync(mainWs);
    check(
      'workspace-created-and-init',
      useMain.workspace_dir === mainReal &&
        useMain.created === true &&
        useMain.git.initialized === true &&
        useMain.git.reused === false &&
        useMain.gitignore.created === true &&
        fs.existsSync(path.join(mainWs, '.git')) &&
        useMain.workspace_dir === mainReal,
      JSON.stringify(useMain),
    );
    const get1 = await A.ok('workspace.get');
    const cfg1 = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
    check(
      'workspace-persisted',
      get1.workspace_dir === mainReal && get1.configured === true && cfg1.workspace_dir === mainReal,
      `workspace_dir=${get1.workspace_dir}`,
    );

    // fixtures: ignored .sparkel files and tracked upload
    fs.mkdirSync(path.join(mainWs, 'subject/.sparkel/meta'), { recursive: true });
    fs.mkdirSync(path.join(mainWs, 'subject/.sparkel/extracts'), { recursive: true });
    fs.mkdirSync(path.join(mainWs, 'subject/.sparkel/uploads'), { recursive: true });
    fs.writeFileSync(path.join(mainWs, 'subject/.sparkel/events.jsonl'), '{"id":"evt_1","kind":"test"}\n');
    fs.writeFileSync(path.join(mainWs, 'subject/.sparkel/meta/manual.json'), '{}');
    fs.writeFileSync(path.join(mainWs, 'subject/.sparkel/extracts/e.txt'), 'extract');
    fs.writeFileSync(path.join(mainWs, 'subject/.sparkel/uploads/asset_1.txt'), 'uploaded asset');

    // ---- 2. fs read/write/edit/version ----
    const w1 = await A.ok('fs_write', { path: 'subject/notes.md', content: 'hello\nworld\nworld\n' });
    check(
      'fs-write-v1',
      w1.version === 1 && typeof w1.updated_at === 'string' && w1.updated_at.length > 0,
      JSON.stringify(w1),
    );
    const r1 = await A.ok('fs_read', { path: 'subject/notes.md' });
    check(
      'fs-read-committed',
      r1.content === 'hello\nworld\nworld\n' &&
        r1.version === 1 &&
        r1.writing === null &&
        r1.truncated === false,
      `v=${r1.version} writing=${JSON.stringify(r1.writing)}`,
    );
    const subjectMetaDir = path.join(mainWs, 'subject/.sparkel/meta');
    check(
      'meta-in-subject-sparkel',
      fs.readdirSync(subjectMetaDir).includes(`${sha256('subject/notes.md')}.json`),
      `files=${fs.readdirSync(subjectMetaDir).length}`,
    );

    const wRoot = await A.ok('fs_write', { path: 'AGENTS.md', content: 'root agents\n' });
    check(
      'root-file-meta-at-workspace-sparkel',
      wRoot.version === 1 &&
        fs.existsSync(path.join(mainWs, '.sparkel/meta')) &&
        fs.readdirSync(path.join(mainWs, '.sparkel/meta')).includes(`${sha256('AGENTS.md')}.json`),
      `version=${wRoot.version}`,
    );

    const e1 = await A.ok('fs_edit', { path: 'subject/notes.md', edits: [{ old: 'hello', new: 'hi' }] });
    const conflictAmb = await A.err('fs_edit', {
      path: 'subject/notes.md',
      edits: [{ old: 'world', new: 'W' }],
    });
    const conflictMiss = await A.err('fs_edit', {
      path: 'subject/notes.md',
      edits: [{ old: 'not-there', new: 'X' }],
    });
    const rAfterConflict = await A.ok('fs_read', { path: 'subject/notes.md' });
    check(
      'fs-edit-str-replace-unique',
      e1.version === 2 && e1.applied === 1 && rAfterConflict.version === 2,
      JSON.stringify(e1),
    );
    check(
      'fs-edit-conflicts',
      conflictAmb.code === 'E_CONFLICT' &&
        conflictMiss.code === 'E_CONFLICT' &&
        rAfterConflict.content === 'hi\nworld\nworld\n',
      `${conflictAmb.code}/${conflictMiss.code} content=${JSON.stringify(rAfterConflict.content)}`,
    );
    const hash = crypto.createHash('sha256').update('hi').digest('hex').slice(0, 2);
    const eh = await A.ok('fs_edit', {
      path: 'subject/notes.md',
      edits: [{ hashline: `1-${hash}`, lines: ['hello'] }],
    });
    const rHash = await A.ok('fs_read', { path: 'subject/notes.md' });
    check(
      'fs-edit-hashline',
      eh.version === 3 && rHash.content === 'hello\nworld\nworld\n',
      `v=${eh.version} content=${JSON.stringify(rHash.content)}`,
    );

    const rRange = await A.ok('fs_read', { path: 'subject/notes.md', range: { start: 0, end: 5 } });
    check(
      'fs-read-range',
      rRange.content === 'hello' && rRange.truncated === false,
      JSON.stringify(rRange),
    );

    const big = 'x'.repeat(262144 + 32);
    await A.ok('fs_write', { path: 'big.bin', content: big });
    const rBig = await A.ok('fs_read', { path: 'big.bin' });
    const rBigTail = await A.ok('fs_read', { path: 'big.bin', range: { start: 262144, end: 262144 + 32 } });
    check(
      'fs-read-truncated',
      rBig.truncated === true &&
        rBig.content.length === 262144 &&
        rBigTail.truncated === false &&
        rBigTail.content === 'x'.repeat(32),
      `len=${rBig.content.length} truncated=${rBig.truncated}`,
    );
    const deletedBig = await A.ok('fs_delete', { path: 'big.bin' });
    check('fs-delete-big', deletedBig.deleted === true);

    // ---- 3. committed vs live read + atomic commit ----
    const liveWrite = A.rpc('fs_write', { path: 'subject/notes.md', content: 'live-content\n', writer: 'user' });
    let sawLive = false;
    let liveRead = null;
    let committedDuring = null;
    let tmpSeenDuringWrite = false;
    const liveDeadline = Date.now() + 2500;
    while (Date.now() < liveDeadline) {
      const st = await A.ok('res_status', { path: 'subject/notes.md', writer: 'user' });
      if (st.writing) {
        const lr = await A.ok('fs_read', { path: 'subject/notes.md', mode: 'live' });
        if (lr.content === 'live-content\n') {
          liveRead = lr;
          tmpSeenDuringWrite = fs
            .readdirSync(path.join(mainWs, 'subject'))
            .some((n) => n.startsWith('notes.md.') && n.endsWith('.sparkel-tmp'));
          committedDuring = await A.ok('fs_read', { path: 'subject/notes.md', mode: 'committed' });
          sawLive = true;
          break;
        }
      }
      await sleep(15);
    }
    const liveWriteRes = await liveWrite;
    check(
      'fs-read-live-during-write',
      sawLive &&
        liveRead &&
        liveRead.version === 3 &&
        liveRead.writing &&
        typeof liveRead.writing.writer === 'string' &&
        typeof liveRead.writing.expires_at === 'number' &&
        tmpSeenDuringWrite === true,
      `sawLive=${sawLive} liveContent=${JSON.stringify(liveRead?.content)} tmp=${tmpSeenDuringWrite} writing=${JSON.stringify(liveRead?.writing)}`,
    );
    check(
      'fs-read-committed-unchanged-during-write',
      committedDuring &&
        committedDuring.content === 'hello\nworld\nworld\n' &&
        committedDuring.version === 3 &&
        committedDuring.writing !== null,
      `content=${JSON.stringify(committedDuring?.content)} v=${committedDuring?.version}`,
    );
    check(
      'atomic-commit-version-increment',
      liveWriteRes.ok === true && liveWriteRes.result.version === 4,
      JSON.stringify(liveWriteRes),
    );
    const rFinal = await A.ok('fs_read', { path: 'subject/notes.md' });
    check(
      'atomic-commit-final-no-tmp',
      rFinal.content === 'live-content\n' &&
        rFinal.version === 4 &&
        rFinal.writing === null &&
        !fs.existsSync(path.join(mainWs, 'subject/notes.md.tmp')) &&
        fs
          .readdirSync(path.join(mainWs, 'subject'))
          .every((n) => !n.endsWith('.tmp') && !n.endsWith('.sparkel-tmp')),
      `v=${rFinal.version} content=${JSON.stringify(rFinal.content)}`,
    );

    // ---- 4. lock contention: queue timeout + FIFO ----
    const lockA = await A.ok('res_lock', { path: 'subject/locked.md', writer: 'writerA' });
    check(
      'res-lock-acquired',
      typeof lockA.lease_id === 'string' &&
        lockA.lease_id.startsWith('lease_') &&
        lockA.expires_at > Date.now(),
      JSON.stringify(lockA),
    );
    const t0 = Date.now();
    const timeoutErr = await A.err('res_lock', {
      path: 'subject/locked.md',
      writer: 'writerB',
      wait_ms: 220,
    });
    const elapsed = Date.now() - t0;
    check(
      'lock-contention-wait-timeout',
      timeoutErr.code === 'E_LOCK_TIMEOUT' &&
        elapsed >= 180 &&
        timeoutErr.data?.writer === 'writerA' &&
        typeof timeoutErr.data?.expires_at === 'number',
      `code=${timeoutErr.code} elapsed=${elapsed}ms writer=${timeoutErr.data?.writer}`,
    );
    const writeTimeout = await A.err('fs_write', {
      path: 'subject/locked.md',
      content: 'blocked',
      wait_ms: 150,
    });
    check(
      'fs-write-waits-and-times-out',
      writeTimeout.code === 'E_LOCK_TIMEOUT',
      `code=${writeTimeout.code}`,
    );
    const statusLocked = await A.ok('res_status', { path: 'subject/locked.md', writer: 'writerA' });
    check(
      'res-status-shows-writer',
      statusLocked.writing?.writer === 'writerA' &&
        statusLocked.writer === 'writerA' &&
        statusLocked.path === 'subject/locked.md',
      JSON.stringify(statusLocked),
    );

    let bDone = false;
    let cDone = false;
    const pB = A.rpc('res_lock', { path: 'subject/locked.md', writer: 'writerB', wait_ms: 5000 }).then(
      (r) => {
        bDone = true;
        return r;
      },
    );
    await sleep(40);
    const pC = A.rpc('res_lock', { path: 'subject/locked.md', writer: 'writerC', wait_ms: 5000 }).then(
      (r) => {
        cDone = true;
        return r;
      },
    );
    await sleep(40);
    const releaseA = await A.ok('res_release', { lease_id: lockA.lease_id, writer: 'writerA' });
    check('res-release-holder', releaseA.released === true);
    const bRes = await pB;
    await sleep(80);
    const cWasPending = cDone === false;
    const statusB = await A.ok('res_status', { path: 'subject/locked.md', writer: 'writerB' });
    check(
      'fifo-first-waiter-granted',
      bRes.ok === true && bRes.result.lease_id && bDone === true && cWasPending === true,
      `bDone=${bDone} cDone=${cDone}`,
    );
    check(
      'fifo-first-waiter-holds-lock',
      statusB.writing?.writer === 'writerB' && cWasPending === true,
      JSON.stringify(statusB.writing),
    );
    await A.ok('res_release', { lease_id: bRes.result.lease_id, writer: 'writerB' });
    const cRes = await pC;
    const statusC = await A.ok('res_status', { path: 'subject/locked.md', writer: 'writerC' });
    check(
      'fifo-second-waiter-after-release',
      cRes.ok === true && statusC.writing?.writer === 'writerC',
      `cWriter=${statusC.writing?.writer}`,
    );
    await A.ok('res_release', { lease_id: cRes.result.lease_id, writer: 'writerC' });
    const statusFree = await A.ok('res_status', { path: 'subject/locked.md', writer: 'user' });
    check(
      'res-status-released',
      statusFree.writing === null && statusFree.writer === null,
      JSON.stringify(statusFree),
    );

    // ---- 5. heartbeat renewal ----
    const lockH = await A.ok('res_lock', { path: 'subject/heartbeat.md', writer: 'heartbeat' });
    const exp0 = lockH.expires_at;
    await sleep(360);
    const stH = await A.ok('res_status', { path: 'subject/heartbeat.md', writer: 'heartbeat' });
    const exp1 = stH.writing?.expires_at;
    check(
      'lease-heartbeat-extends-expiry',
      stH.writing?.writer === 'heartbeat' && typeof exp1 === 'number' && exp1 > exp0,
      `exp0=${exp0} exp1=${exp1}`,
    );
    const renewed = await A.ok('res_renew', { lease_id: lockH.lease_id, writer: 'heartbeat' });
    check(
      'res-renew-manual',
      typeof renewed.expires_at === 'number' && renewed.expires_at >= exp1,
      `renewed=${renewed.expires_at}`,
    );
    await sleep(900);
    const stH2 = await A.ok('res_status', { path: 'subject/heartbeat.md', writer: 'heartbeat' });
    check(
      'lease-alive-past-ttl-via-heartbeat',
      stH2.writing?.writer === 'heartbeat',
      `writing=${JSON.stringify(stH2.writing)}`,
    );
    await A.ok('res_release', { lease_id: lockH.lease_id, writer: 'heartbeat' });

    // ---- 6. paths: escape, symlink, .sparkel ----
    fs.symlinkSync(outsideDir, path.join(mainWs, 'link-out'));
    const pathCases = [
      ['parent-dotdot', 'fs_read', { path: '../outside/secret.txt' }],
      ['absolute', 'fs_read', { path: path.join(outsideDir, 'secret.txt') }],
      ['symlink-read', 'fs_read', { path: 'link-out/secret.txt' }],
      ['symlink-write', 'fs_write', { path: 'link-out/escape.txt', content: 'bad' }],
      ['symlink-list', 'fs_list', { path: 'link-out' }],
      ['symlink-grep', 'fs_grep', { pattern: 'secret', path: 'link-out' }],
      ['symlink-delete', 'fs_delete', { path: 'link-out/secret.txt' }],
      ['sparkel-root', 'fs_read', { path: '.sparkel/meta/x.json' }],
      ['sparkel-subject', 'fs_read', { path: 'subject/.sparkel/events.jsonl' }],
      ['res-lock-escape', 'res_lock', { path: '../outside/x' }],
      ['git-diff-escape', 'git_diff', { paths: ['../outside/secret.txt'] }],
    ];
    for (const [label, method, params] of pathCases) {
      const e = await A.err(method, params);
      check(`path-escape-${label}`, e.code === 'E_PATH_OUTSIDE', `code=${e.code} method=${method}`);
    }
    check(
      'path-escape-no-outside-write',
      !fs.existsSync(path.join(outsideDir, 'escape.txt')) &&
        fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8') === 'outside secret',
      'outside untouched',
    );
    fs.unlinkSync(path.join(mainWs, 'link-out'));

    // ---- 7. grep / list / delete ----
    const grep1 = await A.ok('fs_grep', { pattern: 'live', glob: '*.md', path: 'subject' });
    check(
      'fs-grep-glob',
      grep1.matches.length === 1 &&
        grep1.matches[0].path === 'subject/notes.md' &&
        grep1.matches[0].line === 1 &&
        grep1.matches[0].text === 'live-content',
      JSON.stringify(grep1),
    );
    const grep2 = await A.ok('fs_grep', { pattern: 'root agents', max_results: 5 });
    const grepSecret = await A.ok('fs_grep', { pattern: 'evt_1' });
    check(
      'fs-grep-workspace-and-hides-sparkel',
      grep2.matches.some((m) => m.path === 'AGENTS.md' && m.line === 1) && grepSecret.matches.length === 0,
      `rootMatches=${grep2.matches.length} sparkelMatches=${grepSecret.matches.length}`,
    );
    const listRoot = await A.ok('fs_list', { path: '.' });
    const rootNames = listRoot.entries.map((e) => e.name);
    const listRec = await A.ok('fs_list', { path: '.', recursive: true });
    check(
      'fs-list-root',
      rootNames.includes('AGENTS.md') &&
        rootNames.includes('subject') &&
        rootNames.includes('.gitignore') &&
        !rootNames.includes('.git') &&
        !rootNames.includes('.sparkel') &&
        listRoot.entries.find((e) => e.name === 'subject')?.type === 'dir',
      `names=${rootNames.join(',')}`,
    );
    check(
      'fs-list-recursive',
      listRec.entries.some((e) => e.name === 'subject/notes.md' && e.type === 'file' && e.size > 0),
      `entries=${listRec.entries.length}`,
    );

    // ---- 7b. user-facing read/list: .sparkel readable, .git denied, AI tools unchanged ----
    const userListRoot = await A.ok('user_list', { path: '.' });
    const userRootNames = userListRoot.entries.map((e) => e.name);
    const userListRec = await A.ok('user_list', { path: '.', recursive: true });
    const userRecNames = userListRec.entries.map((e) => e.name);
    check(
      'user-list-includes-sparkel-excludes-git',
      userRootNames.includes('.sparkel') &&
        !userRootNames.includes('.git') &&
        !userRecNames.some((n) => n.split('/').includes('.git')) &&
        userRecNames.some((n) => n.startsWith('.sparkel/meta/')) &&
        userRecNames.includes('subject/.sparkel/events.jsonl') &&
        userRecNames.includes('subject/.sparkel/meta/manual.json') &&
        userRecNames.includes('subject/.sparkel/extracts/e.txt') &&
        userRecNames.includes('subject/.sparkel/uploads/asset_1.txt'),
      `root=${userRootNames.join(',')} rec=${userRecNames.length}`,
    );
    const userEvents = await A.ok('user_read', { path: 'subject/.sparkel/events.jsonl' });
    const userMeta = await A.ok('user_read', { path: 'subject/.sparkel/meta/manual.json' });
    const userNote = await A.ok('user_read', { path: 'subject/notes.md' });
    check(
      'user-read-sparkel-text',
      userEvents.kind === 'text' &&
        userEvents.content.includes('"evt_1"') &&
        userMeta.kind === 'text' &&
        userMeta.content === '{}' &&
        userNote.kind === 'text' &&
        typeof userNote.content === 'string',
      `events=${userEvents.kind} meta=${userMeta.kind} note=${userNote.kind}`,
    );
    const pngPixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const uploadsDir = path.join(mainWs, 'subject', '.sparkel', 'uploads');
    const pixelPath = path.join(uploadsDir, 'ast_pixel.png');
    const blobPath = path.join(uploadsDir, 'blob.bin');
    fs.writeFileSync(pixelPath, pngPixel);
    fs.writeFileSync(blobPath, Buffer.from([0, 1, 2, 3, 255, 0]));
    const userImg = await A.ok('user_read', { path: 'subject/.sparkel/uploads/ast_pixel.png' });
    const userBin = await A.ok('user_read', { path: 'subject/.sparkel/uploads/blob.bin' });
    check(
      'user-read-image-and-binary',
      userImg.kind === 'image' &&
        userImg.mime === 'image/png' &&
        typeof userImg.data_base64 === 'string' &&
        userImg.data_base64.length > 0 &&
        userBin.kind === 'binary' &&
        userBin.size === 6,
      `img=${userImg.kind} bin=${userBin.kind}`,
    );
    fs.unlinkSync(pixelPath);
    fs.unlinkSync(blobPath);
    const userGitRead = await A.err('user_read', { path: '.git/HEAD' });
    const userGitList = await A.err('user_list', { path: '.git' });
    const aiSparkelRead = await A.err('fs_read', { path: 'subject/.sparkel/events.jsonl' });
    const aiSparkelList = await A.ok('fs_list', { path: '.', recursive: true });
    check(
      'user-git-denied-ai-sparkel-denied',
      userGitRead.code === 'E_PATH_OUTSIDE' &&
        userGitList.code === 'E_PATH_OUTSIDE' &&
        aiSparkelRead.code === 'E_PATH_OUTSIDE' &&
        !aiSparkelList.entries.some((e) => e.name.split('/').includes('.sparkel')),
      `gitRead=${userGitRead.code} gitList=${userGitList.code} aiSparkel=${aiSparkelRead.code}`,
    );

    await A.ok('fs_write', { path: 'to-delete.txt', content: 'bye' });
    const del = await A.ok('fs_delete', { path: 'to-delete.txt' });
    const readDeleted = await A.err('fs_read', { path: 'to-delete.txt' });
    const delDir = await A.err('fs_delete', { path: 'subject' });
    check(
      'fs-delete-regular-file',
      del.deleted === true && readDeleted.code === 'E_NOT_FOUND',
      `deleted=${del.deleted} read=${readDeleted.code}`,
    );
    check('fs-delete-rejects-directory', delDir.code === 'E_INVALID_ARG', `code=${delDir.code}`);

    // ---- 8. git status / commit / log / diff / no auto commit ----
    const log0 = await A.ok('git_log', {});
    const status0 = await A.ok('git_status', {});
    const allUntracked = [
      ...status0.staged,
      ...status0.modified,
      ...status0.untracked,
    ];
    check(
      'git-log-empty-before-commit',
      Array.isArray(log0.entries) && log0.entries.length === 0,
      `entries=${log0.entries?.length}`,
    );
    check(
      'git-status-untracked',
      status0.untracked.includes('AGENTS.md') &&
        status0.untracked.includes('subject/notes.md') &&
        status0.untracked.includes('.gitignore') &&
        status0.staged.length === 0 &&
        status0.modified.length === 0,
      `untracked=${status0.untracked.join(',')}`,
    );
    check(
      'gitignore-excludes-sparkel-internals',
      !allUntracked.some(
        (p) =>
          p.includes('.sparkel/events.jsonl') ||
          p.includes('.sparkel/meta/') ||
          p.includes('.sparkel/extracts/') ||
          p.startsWith('.sparkel/'),
      ),
      `all=${allUntracked.join(',')}`,
    );
    check(
      'gitignore-keeps-uploads-tracked',
      status0.untracked.includes('subject/.sparkel/uploads/asset_1.txt'),
      `untracked=${status0.untracked.join(',')}`,
    );

    const commit1 = await A.ok('git_commit', { message: 'first commit' });
    check(
      'git-commit-first',
      typeof commit1.sha === 'string' &&
        commit1.sha.length === 40 &&
        commit1.commit === commit1.sha &&
        commit1.files.includes('AGENTS.md') &&
        commit1.files.includes('subject/notes.md') &&
        commit1.files.includes('subject/.sparkel/uploads/asset_1.txt') &&
        !commit1.files.some((p) => p.includes('events.jsonl') || p.includes('/meta/') || p.includes('/extracts/')),
      `files=${commit1.files?.join(',')}`,
    );
    const log1 = await A.ok('git_log', { limit: 5 });
    check(
      'git-log-after-commit',
      log1.entries.length === 1 &&
        log1.entries[0].sha === commit1.sha &&
        log1.entries[0].message === 'first commit' &&
        log1.entries[0].author === 'SparkelStudy' &&
        typeof log1.entries[0].ts === 'string',
      JSON.stringify(log1.entries[0]),
    );
    const statusClean = await A.ok('git_status', {});
    check(
      'git-status-clean-after-commit',
      statusClean.staged.length === 0 &&
        statusClean.modified.length === 0 &&
        statusClean.untracked.length === 0,
      JSON.stringify(statusClean),
    );

    // host never auto-commits: write/delete/edit leave changes uncommitted
    await A.ok('fs_write', { path: 'subject/notes.md', content: 'auto commit check\n' });
    await A.ok('fs_write', { path: 'AGENTS.md', content: 'root agents v2\n' });
    const logStill1 = await A.ok('git_log', { limit: 5 });
    const statusDirty = await A.ok('git_status', {});
    const diffDefault = await A.ok('git_diff', {});
    check(
      'no-auto-commit-after-fs-write',
      logStill1.entries.length === 1 &&
        statusDirty.modified.includes('subject/notes.md') &&
        statusDirty.modified.includes('AGENTS.md') &&
        statusDirty.staged.length === 0,
      `log=${logStill1.entries.length} modified=${statusDirty.modified.join(',')}`,
    );
    check(
      'git-diff-working-tree',
      diffDefault.truncated === false &&
        diffDefault.diff.includes('-live-content') &&
        diffDefault.diff.includes('+auto commit check') &&
        diffDefault.diff.includes('+root agents v2'),
      `truncated=${diffDefault.truncated} chars=${diffDefault.diff.length}`,
    );

    const commit2 = await A.ok('git_commit', { message: 'update notes', paths: ['subject/notes.md'] });
    const status2 = await A.ok('git_status', {});
    const log2 = await A.ok('git_log', { limit: 5 });
    check(
      'git-commit-paths-subset',
      commit2.sha !== commit1.sha &&
        commit2.files.length === 1 &&
        commit2.files[0] === 'subject/notes.md' &&
        status2.modified.includes('AGENTS.md') &&
        !status2.modified.includes('subject/notes.md') &&
        log2.entries.length === 2 &&
        log2.entries[0].sha === commit2.sha &&
        log2.entries[0].message === 'update notes',
      `files=${commit2.files?.join(',')} remaining=${status2.modified.join(',')}`,
    );
    const diffCommit = await A.ok('git_diff', { commit: commit2.sha });
    check(
      'git-diff-single-commit',
      diffCommit.diff.includes('+auto commit check') && diffCommit.truncated === false,
      `chars=${diffCommit.diff.length}`,
    );
    const commit3 = await A.ok('git_commit', { message: 'update agents' });
    check(
      'git-commit-default-all',
      commit3.files.includes('AGENTS.md') && commit3.files.length === 1,
      `files=${commit3.files?.join(',')}`,
    );
    const noopErr = await A.err('git_commit', { message: 'nothing to commit' });
    check(
      'git-commit-nothing-errors',
      noopErr.code === 'E_GIT' && String(noopErr.data?.stderr ?? '').includes('nothing to commit'),
      `code=${noopErr.code} stderr=${noopErr.data?.stderr}`,
    );
    const logNotes = await A.ok('git_log', { path: 'subject/notes.md', limit: 10 });
    check(
      'git-log-path-filter',
      logNotes.entries.length === 2 &&
        logNotes.entries[0].message === 'update notes' &&
        logNotes.entries[1].message === 'first commit',
      `messages=${logNotes.entries.map((e) => e.message).join('|')}`,
    );

    // staged detection
    fs.writeFileSync(path.join(mainWs, 'staged.txt'), 'staged content\n');
    gitCli(['add', '--', 'staged.txt'], mainWs);
    const statusStaged = await A.ok('git_status', {});
    check(
      'git-status-staged',
      statusStaged.staged.includes('staged.txt') && !statusStaged.untracked.includes('staged.txt'),
      `staged=${statusStaged.staged.join(',')}`,
    );
    gitCli(['reset', '-q', '--', 'staged.txt'], mainWs);
    fs.unlinkSync(path.join(mainWs, 'staged.txt'));

    // ---- 9. startup cleanup after simulated crash ----
    await sidecarA.stop();
    sidecarA = null;
    const orphanRel = 'subject/orphan-target.txt';
    fs.writeFileSync(path.join(mainWs, orphanRel), 'old committed\n');
    const orphanMeta = metaFile(mainWs, orphanRel);
    fs.writeFileSync(
      orphanMeta,
      JSON.stringify({
        path: orphanRel,
        version: 7,
        updated_at: '2026-01-01T00:00:00.000Z',
        writing: { writer: 'dead-run', expires_at: Date.now() - 1000 },
      }),
    );
    fs.writeFileSync(path.join(mainWs, 'subject/orphan-target.txt.sparkel-tmp'), 'partial live');
    fs.writeFileSync(path.join(mainWs, 'subject/stray.txt.sparkel-tmp'), 'stray partial');
    fs.writeFileSync(path.join(mainWs, 'subject/user-note.tmp'), 'user owns .tmp');
    fs.writeFileSync(path.join(mainWs, 'subject/notes.tmp'), 'user tmp content');

    sidecarB = await startSidecar({ SPARKEL_APPDATA: appdata, SPARKEL_TEST_RPC_HOOKS: '1', ...GIT_OFF });
    const B = client(sidecarB.port, sidecarB.token);
    const getB = await B.ok('workspace.get');
    check(
      'restart-restores-workspace',
      getB.workspace_dir === mainReal && getB.configured === true,
      `workspace_dir=${getB.workspace_dir}`,
    );
    const stOrphan = await B.ok('res_status', { path: orphanRel, writer: 'user' });
    check(
      'startup-clears-residual-writing',
      stOrphan.writing === null && stOrphan.writer === null && stOrphan.version === 7,
      JSON.stringify(stOrphan),
    );
    const readOrphan = await B.ok('fs_read', { path: orphanRel });
    check(
      'startup-residual-content-committed',
      readOrphan.content === 'old committed\n' && readOrphan.version === 7 && readOrphan.writing === null,
      JSON.stringify({ content: readOrphan.content, version: readOrphan.version }),
    );
    const subjectDir = path.join(mainWs, 'subject');
    const entriesAfter = fs.readdirSync(subjectDir);
    const orphanMetaAfter = JSON.parse(fs.readFileSync(orphanMeta, 'utf8'));
    check(
      'startup-renames-tmp-to-orphan',
      entriesAfter.every((n) => !n.endsWith('.sparkel-tmp')) &&
        orphanNames(subjectDir, 'orphan-target.txt').length === 1 &&
        orphanNames(subjectDir, 'stray.txt').length === 1 &&
        orphanMetaAfter.writing === null &&
        fs.readFileSync(path.join(subjectDir, orphanNames(subjectDir, 'orphan-target.txt')[0]), 'utf8') ===
          'partial live' &&
        fs.readFileSync(path.join(subjectDir, 'user-note.tmp'), 'utf8') === 'user owns .tmp' &&
        !entriesAfter.some((n) => n.startsWith('user-note.tmp.orphan-')),
      `orphans=${entriesAfter.filter((n) => n.includes('.orphan-')).join(',')}`,
    );
    check(
      'startup-keeps-user-tmp-files',
      fs.readFileSync(path.join(subjectDir, 'notes.tmp'), 'utf8') === 'user tmp content',
      `entries=${entriesAfter.join(',')}`,
    );

    // workspace switch: topbar switch uses workspace.use on a different directory
    const switchRes = await B.ok('workspace.use', { path: ws2 });
    const get2 = await B.ok('workspace.get');
    const readOld = await B.err('fs_read', { path: 'AGENTS.md' });
    await B.ok('fs_write', { path: 'ws2-note.md', content: 'second workspace' });
    const readNew = await B.ok('fs_read', { path: 'ws2-note.md' });
    check(
      'workspace-switch',
      switchRes.workspace_dir === fs.realpathSync(ws2) &&
        switchRes.created === true &&
        get2.workspace_dir === switchRes.workspace_dir &&
        readOld.code === 'E_NOT_FOUND' &&
        readNew.content === 'second workspace' &&
        fs.existsSync(path.join(ws2, '.git')),
      `dir=${get2.workspace_dir} oldRead=${readOld.code}`,
    );
    // no-repo E_GIT after deleting .git in current workspace
    fs.rmSync(path.join(ws2, '.git'), { recursive: true, force: true });
    const noRepoStatus = await B.err('git_status', {});
    const noRepoCommit = await B.err('git_commit', { message: 'x' });
    check(
      'git-no-repo-returns-E_GIT',
      noRepoStatus.code === 'E_GIT' &&
        noRepoCommit.code === 'E_GIT' &&
        String(noRepoStatus.data?.stderr ?? '').length > 0,
      `status=${noRepoStatus.code} stderr=${noRepoStatus.data?.stderr}`,
    );
    await sidecarB.stop();
    sidecarB = null;

    // ---- 10. lease TTL expiry (short TTL, heartbeat disabled) ----
    sidecarC = await startSidecar({
      SPARKEL_APPDATA: appdataExp,
      SPARKEL_TEST_RPC_HOOKS: '1',
      SPARKEL_LEASE_TTL_MS: '300',
      SPARKEL_LEASE_HEARTBEAT_MS: '0',
      ...GIT_OFF,
    });
    const C = client(sidecarC.port, sidecarC.token);
    await C.ok('workspace.use', { path: expWs });
    const expStart = Date.now();
    const lockE = await C.ok('res_lock', { path: 'expiring.md', writer: 'expiring' });
    const stE0 = await C.ok('res_status', { path: 'expiring.md', writer: 'expiring' });
    await sleep(460);
    const stE1 = await C.ok('res_status', { path: 'expiring.md', writer: 'expiring' });
    const renewE = await C.err('res_renew', { lease_id: lockE.lease_id, writer: 'expiring' });
    const releaseE = await C.err('res_release', { lease_id: lockE.lease_id, writer: 'expiring' });
    check(
      'lease-expires-without-heartbeat',
      stE0.writing?.writer === 'expiring' &&
        stE0.writing?.expires_at > expStart &&
        stE1.writing === null &&
        stE1.writer === null,
      `before=${JSON.stringify(stE0.writing)} after=${JSON.stringify(stE1.writing)}`,
    );
    check(
      'expired-lease-returns-E_LEASE_LOST',
      renewE.code === 'E_LEASE_LOST' && releaseE.code === 'E_LEASE_LOST',
      `renew=${renewE.code} release=${releaseE.code}`,
    );

    const expHolder = await C.ok('res_lock', { path: 'expire-queue.md', writer: 'short' });
    const waiterP = C.rpc('res_lock', { path: 'expire-queue.md', writer: 'waiter', wait_ms: 3000 });
    await sleep(480);
    const waiterRes = await waiterP;
    const stQueue = await C.ok('res_status', { path: 'expire-queue.md', writer: 'waiter' });
    check(
      'lease-expiry-releases-queue',
      expHolder.lease_id !== waiterRes?.result?.lease_id &&
        waiterRes.ok === true &&
        stQueue.writing?.writer === 'waiter',
      `waiterOk=${waiterRes.ok} holder=${stQueue.writing?.writer}`,
    );
    if (waiterRes.ok) await C.ok('res_release', { lease_id: waiterRes.result.lease_id, writer: 'waiter' });
    await sidecarC.stop();
    sidecarC = null;

    evidence.sidecar = {
      main: mainReal,
      switched: fs.realpathSync(ws2),
      expiryTtlMs: 300,
    };
    evidence.liveRead = {
      writing: liveRead?.writing,
      committedContentDuring: committedDuring?.content,
      liveContent: liveRead?.content,
    };
    evidence.git = {
      commit1: commit1.sha,
      commit2: commit2.sha,
      commit3: commit3.sha,
      author: log1.entries[0]?.author,
      ignoreFiles: commit1.files,
    };
    evidence.cleanup = {
      writingCleared: stOrphan.writing === null,
      orphans: entriesAfter.filter((n) => n.includes('.orphan-')),
    };
  } finally {
    for (const child of [...children]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (process.env.POC2_KEEP === '1') {
      console.log(`INFO kept POC-2 temp dir: ${rootDir}`);
    } else {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }

  evidence.pass = failures.length === 0;
  if (failures.length > 0) evidence.failures = failures;
  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  console.log(JSON.stringify(evidence, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
