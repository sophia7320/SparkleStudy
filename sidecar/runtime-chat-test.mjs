#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];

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

async function waitFor(fn, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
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
          async kill() {
            if (child.exitCode !== null) return;
            await new Promise((res) => {
              child.once('exit', res);
              child.kill('SIGKILL');
            });
            children.delete(child);
          },
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
      if (process.env.RUNTIME_CHAT_DEBUG) process.stderr.write(chunk);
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
  return { call, rpc: call, ok, err };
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

function eventText(events, runId, role = 'assistant') {
  return events
    .filter((e) => e.type === 'message.completed' && e.role === role && (!runId || e.run_id === runId))
    .flatMap((e) => e.blocks ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

async function unitChecks(rootDir) {
  const dir = path.join(rootDir, 'unit');
  const cfgDir = path.join(dir, 'appdata');
  const ws1 = path.join(dir, 'ws1');
  const ws2 = path.join(dir, 'ws2');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  const host = new Host({ configDir: cfgDir });
  try {
    await host.init();
    await host.workspaceUse({ path: ws1, confirm: true });
    host.bindWriterEpoch('run-old');
    const first = await host.fsWrite({ path: 'old.md', content: 'old\n', writer: 'run-old' });
    await host.workspaceUse({ path: ws2, confirm: true });
    let staleErr = null;
    try {
      await host.fsWrite({ path: 'new.md', content: 'new\n', writer: 'run-old' });
    } catch (e) {
      staleErr = e;
    }
    check(
      'bf12-stale-writer-rejected',
      first.version === 1 &&
        staleErr?.code === 'E_CONFLICT' &&
        !fs.existsSync(path.join(ws2, 'new.md')) &&
        fs.existsSync(path.join(ws1, 'old.md')),
      `err=${staleErr?.code} newExists=${fs.existsSync(path.join(ws2, 'new.md'))}`,
    );
    host.bindWriterEpoch('run-new');
    await host.fsWrite({ path: 'new.md', content: 'new\n', writer: 'run-new' });
    check(
      'bf12-new-writer-allowed',
      fs.readFileSync(path.join(ws2, 'new.md'), 'utf8') === 'new\n',
      'new writer wrote after workspace switch',
    );

    const store = host.resources;
    const lease = store.acquire('sub/owned.md', { writer: 'run-parent', waitMs: 0 });
    let wrongRenew = null;
    let wrongRelease = null;
    let wrongTransfer = null;
    try {
      store.renew(lease.lease_id, { writer: 'run-other' });
    } catch (e) {
      wrongRenew = e;
    }
    try {
      store.release(lease.lease_id, { writer: 'run-other' });
    } catch (e) {
      wrongRelease = e;
    }
    try {
      store.transferGrant(lease.lease_id, 'sub_wrong', { from: 'run-other' });
    } catch (e) {
      wrongTransfer = e;
    }
    const stillHeld = store.getLease(lease.lease_id)?.writer === 'run-parent';
    const grant = store.transferGrant(lease.lease_id, 'sub_child', { from: 'run-parent' });
    let parentRenewGranted = null;
    let parentReleaseGranted = null;
    try {
      store.renew(lease.lease_id, { writer: 'run-parent' });
    } catch (e) {
      parentRenewGranted = e;
    }
    try {
      store.release(lease.lease_id, { writer: 'run-parent' });
    } catch (e) {
      parentReleaseGranted = e;
    }
    const childRenewed = store.renew(lease.lease_id, { writer: 'sub_child' });
    const childReleased = store.release(lease.lease_id, { writer: 'sub_child' });
    const returnedToParent = store.getLease(lease.lease_id)?.writer === 'run-parent';
    const parentReleased = store.release(lease.lease_id, { writer: 'run-parent' });
    check(
      'sf07-resource-store-ownership',
      wrongRenew?.code === 'E_CONFLICT' &&
        wrongRelease?.code === 'E_CONFLICT' &&
        wrongTransfer?.code === 'E_CONFLICT' &&
        stillHeld &&
        grant.from === 'run-parent' &&
        parentRenewGranted?.code === 'E_CONFLICT' &&
        parentReleaseGranted?.code === 'E_CONFLICT' &&
        typeof childRenewed.expires_at === 'number' &&
        childReleased.returned_to === 'run-parent' &&
        returnedToParent &&
        parentReleased.released === true,
      `renew=${wrongRenew?.code} release=${wrongRelease?.code} transfer=${wrongTransfer?.code} returned=${childReleased.returned_to}`,
    );
  } finally {
    host.shutdown();
  }
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-runtime-chat-'));
  const appdata = path.join(rootDir, 'appdata');
  const wsA = path.join(rootDir, 'wsA');
  const wsB = path.join(rootDir, 'wsB');
  const pocData = path.join(rootDir, 'poc-data');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  let sidecar = null;
  let sidecarR = null;
  let sse = null;
  let pocSse = null;

  try {
    await unitChecks(rootDir);

    sidecar = await startSidecar({
      SPARKEL_APPDATA: appdata,
      POC_PROVIDER: 'mock',
      POC_MODEL: 'faux-1',
      POC_MOCK_TPS: '3000',
      POC_DATA_DIR: pocData,
      SPARKEL_APPROVAL_TIMEOUT_MS: '6000',
      SPARKEL_TEST_RPC_HOOKS: '1',
    });
    const A = client(sidecar.port, sidecar.token);
    sse = openSse(sidecar.port, sidecar.token, '/events');
    pocSse = openSse(sidecar.port, sidecar.token, '/poc/events');
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000);
    await waitFor(() => pocSse.events.length > 0, 5000);

    await A.ok('config.update', { provider: 'faux', model: 'faux-1' });
    await A.ok('workspace.use', { path: wsA, confirm: true });

    // ---------- B-F2: single-flight attach, one normalizer per conversation ----------
    const list = await A.ok('chat.sessions.list', { subject: 'math' });
    const cid = String(list.active_conversation_id);

    const attachMark = sse.events.length;
    const [h1, h2, attachRun] = await Promise.all([
      A.rpc('chat.history', { subject: 'math', conversation_id: cid }),
      A.rpc('chat.history', { subject: 'math', conversation_id: cid }),
      A.rpc('chat.run', { message: 'MVP1_HOLD:350', subject: 'math', conversation_id: cid }),
    ]);
    const attachRunId = attachRun.ok ? attachRun.result.run_id : null;
    await waitFor(
      () => sse.events.slice(attachMark).some((e) => e.type === 'run.ended' && e.run_id === attachRunId),
      8000,
    );
    const attachEvents = sse.events.slice(attachMark).filter((e) => e.run_id === attachRunId);
    const attachCounts = {
      started: attachEvents.filter((e) => e.type === 'run.started').length,
      completed: attachEvents.filter((e) => e.type === 'message.completed' && e.role === 'assistant').length,
      ended: attachEvents.filter((e) => e.type === 'run.ended').length,
    };
    check(
      'bf2-concurrent-attach-single-normalizer',
      h1.ok === true &&
        h2.ok === true &&
        attachRun.ok === true &&
        Boolean(attachRunId) &&
        attachCounts.started === 1 &&
        attachCounts.completed === 1 &&
        attachCounts.ended === 1,
      `counts=${JSON.stringify(attachCounts)}`,
    );

    const conflictMark = sse.events.length;
    const [c1, c2] = await Promise.all([
      A.rpc('chat.run', { message: 'MVP1_HOLD:400', subject: 'math', conversation_id: cid }),
      A.rpc('chat.run', { message: 'MVP1_HOLD:400', subject: 'math', conversation_id: cid }),
    ]);
    const okRuns = [c1, c2].filter((r) => r.ok === true);
    const errRuns = [c1, c2].filter((r) => r.ok !== true);
    const conflictRunId = okRuns[0]?.result?.run_id ?? null;
    await waitFor(
      () => sse.events.slice(conflictMark).some((e) => e.type === 'run.ended' && e.run_id === conflictRunId),
      8000,
    );
    const conflictEvents = sse.events.slice(conflictMark).filter((e) => e.run_id === conflictRunId);
    const conflictCounts = {
      started: conflictEvents.filter((e) => e.type === 'run.started').length,
      completed: conflictEvents.filter((e) => e.type === 'message.completed' && e.role === 'assistant').length,
      ended: conflictEvents.filter((e) => e.type === 'run.ended').length,
    };
    check(
      'bf2-concurrent-run-e-conflict-no-dup-events',
      okRuns.length === 1 &&
        errRuns.length === 1 &&
        errRuns[0].error?.code === 'E_CONFLICT' &&
        conflictCounts.started === 1 &&
        conflictCounts.completed === 1 &&
        conflictCounts.ended === 1,
      `ok=${okRuns.length} err=${errRuns[0]?.error?.code} counts=${JSON.stringify(conflictCounts)}`,
    );

    // history exposes the active run for reload/reattach
    const historyRun = await A.ok('chat.run', { message: 'MVP1_HOLD:600', subject: 'math', conversation_id: cid });
    const histActive = await A.ok('chat.history', { subject: 'math', conversation_id: cid });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === historyRun.run_id),
      8000,
    );
    const histIdle = await A.ok('chat.history', { subject: 'math', conversation_id: cid });
    check(
      'ff2-history-active-run',
      histActive.active_run?.run_id === historyRun.run_id && histIdle.active_run === null,
      `active=${JSON.stringify(histActive.active_run)} idle=${JSON.stringify(histIdle.active_run)}`,
    );

    // ---------- S-F07: lease owner validation / own-lease status ----------
    const lockA = await A.ok('res_lock', { path: 'lease-owner-a.md', writer: 'wA' });
    const lockB = await A.ok('res_lock', { path: 'lease-owner-b.md', writer: 'wB' });
    const renewWrong = await A.err('res_renew', { lease_id: lockA.lease_id, writer: 'wB' });
    const releaseWrong = await A.err('res_release', { lease_id: lockA.lease_id, writer: 'wB' });
    const renewMissing = await A.err('res_renew', { lease_id: lockA.lease_id });
    const releaseMissing = await A.err('res_release', { lease_id: lockA.lease_id });
    const statusMissing = await A.err('res_status', {});
    const renewOk = await A.ok('res_renew', { lease_id: lockA.lease_id, writer: 'wA' });
    const statusOwn = await A.ok('res_status', { writer: 'wA' });
    const statusOther = await A.ok('res_status', { writer: 'wOther' });
    const statusPath = await A.ok('res_status', { path: 'lease-owner-a.md', writer: 'wOther' });
    const statusPathText = JSON.stringify(statusPath);
    check(
      'sf07-rpc-owner-checks-and-status-filter',
      renewWrong.code === 'E_CONFLICT' &&
        releaseWrong.code === 'E_CONFLICT' &&
        typeof renewOk.expires_at === 'number' &&
        statusOwn.leases?.length === 1 &&
        statusOwn.leases[0].lease_id === lockA.lease_id &&
        statusOther.leases?.length === 0 &&
        statusPath.writing === null &&
        statusPath.writer === null &&
        !statusPathText.includes(lockA.lease_id) &&
        !statusPathText.includes(lockB.lease_id),
      `renew=${renewWrong.code} release=${releaseWrong.code} own=${statusOwn.leases?.length} other=${statusOther.leases?.length} pathWriting=${statusPath.writing?.writer}`,
    );
    check(
      'n7-direct-rpc-lease-writer-required',
      renewMissing.code === 'E_INVALID_ARG' &&
        releaseMissing.code === 'E_INVALID_ARG' &&
        statusMissing.code === 'E_INVALID_ARG' &&
        lockA.lease_id !== lockB.lease_id,
      `renew=${renewMissing.code} release=${releaseMissing.code} status=${statusMissing.code}`,
    );
    await A.ok('res_release', { lease_id: lockA.lease_id, writer: 'wA' });
    await A.ok('res_release', { lease_id: lockB.lease_id, writer: 'wB' });

    // ---------- B-F13: default waitMs reads config limits.lease_wait_ms ----------
    await A.ok('config.update', { limits: { lease_wait_ms: 250 } });
    await A.ok('workspace.use', { path: wsA, confirm: true });
    const waitHolder = await A.ok('res_lock', { path: 'wait-config.md', writer: 'holder' });
    const waitStart = Date.now();
    const waitErr = await A.err('res_lock', { path: 'wait-config.md', writer: 'waiter' });
    const waitElapsed = Date.now() - waitStart;
    await A.ok('res_release', { lease_id: waitHolder.lease_id, writer: 'holder' });
    check(
      'bf13-lease-wait-ms-from-config',
      waitErr.code === 'E_LOCK_TIMEOUT' && waitElapsed >= 150 && waitElapsed < 1500,
      `code=${waitErr.code} elapsed=${waitElapsed}ms`,
    );

    // ---------- B-F12: workspace switch aborts active runs ----------
    const switchRun = await A.ok('chat.run', { message: 'MVP1_HOLD:5000', subject: 'math', conversation_id: cid });
    const switchMark = sse.events.length;
    const switchStart = Date.now();
    const switched = await A.ok('workspace.use', { path: wsB, confirm: true });
    const switchElapsed = Date.now() - switchStart;
    const cancelledEnd = await waitFor(
      () => sse.events.slice(switchMark).find((e) => e.type === 'run.ended' && e.run_id === switchRun.run_id),
      4000,
    );
    const wsBEntries = fs
      .readdirSync(wsB)
      .filter((n) => n !== '.git' && n !== '.gitignore' && n !== '.sparkel');
    check(
      'bf12-workspace-use-aborts-running-chat',
      switched.workspace_dir === fs.realpathSync(wsB) &&
        cancelledEnd?.status === 'cancelled' &&
        switchElapsed < 3000 &&
        wsBEntries.length === 0,
      `status=${cancelledEnd?.status ?? 'none'} elapsed=${switchElapsed}ms entries=${wsBEntries.join(',')}`,
    );

    // New runs after the switch bind the new epoch and may write the new workspace
    const newRootRun = await A.ok('chat.run', { message: 'MVP1_ROOT_EDIT' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === newRootRun.run_id),
      8000,
    );
    check(
      'bf12-new-run-writes-new-workspace',
      fs.existsSync(path.join(wsB, 'AGENTS.md')) && !fs.existsSync(path.join(wsA, 'AGENTS.md')),
      `wsB=${fs.existsSync(path.join(wsB, 'AGENTS.md'))} wsA=${fs.existsSync(path.join(wsA, 'AGENTS.md'))}`,
    );
    const rootEventsFile = path.join(wsB, '.sparkel', 'events.jsonl');
    const rootEditEvents = fs.existsSync(rootEventsFile)
      ? fs
          .readFileSync(rootEventsFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((e) => e.kind === 'system.root_file_edit' || e.kind === 'system.preference_edit')
      : [];
    check(
      'n6-root-run-writer-matches-run-id',
      rootEditEvents.length >= 2 &&
        rootEditEvents.every((e) => e.payload?.writer === newRootRun.run_id),
      `events=${rootEditEvents.length} writers=${rootEditEvents.map((e) => e.payload?.writer).join(',')} run=${newRootRun.run_id}`,
    );

    // ---------- S-F05: POC fs_delete goes through the approval gate ----------
    const postPoc = async (prompt) => {
      const res = await fetch(`http://127.0.0.1:${sidecar.port}/poc/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sidecar.token}` },
        body: JSON.stringify({ prompt }),
      });
      return res.json();
    };

    await A.ok('fs_write', { path: 'poc-deny.md', content: 'deny me\n' });
    const denyMark = pocSse.events.length;
    await postPoc('POC_DELETE:poc-deny.md');
    const denyApproval = await waitFor(
      () => pocSse.events.slice(denyMark).find((e) => e.type === 'approval.request'),
      6000,
    );
    const denyPendingIntact = fs.existsSync(path.join(wsB, 'poc-deny.md'));
    const denyRespond = denyApproval
      ? await A.ok('approval.respond', { approval_id: denyApproval.approval_id, decision: 'deny' })
      : null;
    const denyEnded = await waitFor(
      () => pocSse.events.slice(denyMark).find((e) => e.type === 'run.ended'),
      6000,
    );
    await sleep(60);
    const denyText = eventText(pocSse.events.slice(denyMark));
    check(
      'sf05-poc-delete-approval-deny',
      Boolean(denyApproval) &&
        denyApproval.tool === 'fs_delete' &&
        denyApproval.args?.path === 'poc-deny.md' &&
        denyPendingIntact &&
        denyRespond?.resolved === true &&
        fs.existsSync(path.join(wsB, 'poc-deny.md')) &&
        denyText.includes('E_DENIED'),
      `tool=${denyApproval?.tool} intact=${fs.existsSync(path.join(wsB, 'poc-deny.md'))} text=${denyText.slice(0, 120)}`,
    );
    check('sf05-poc-delete-approval-deny-ends', Boolean(denyEnded), `status=${denyEnded?.status ?? 'none'}`);

    await A.ok('fs_write', { path: 'poc-approve.md', content: 'approve me\n' });
    const approveMark = pocSse.events.length;
    await postPoc('POC_DELETE:poc-approve.md');
    const approveApproval = await waitFor(
      () => pocSse.events.slice(approveMark).find((e) => e.type === 'approval.request'),
      6000,
    );
    const approveRespond = approveApproval
      ? await A.ok('approval.respond', { approval_id: approveApproval.approval_id, decision: 'approve' })
      : null;
    const approveEnded = await waitFor(
      () => pocSse.events.slice(approveMark).find((e) => e.type === 'run.ended'),
      6000,
    );
    const approveText = eventText(pocSse.events.slice(approveMark));
    check(
      'sf05-poc-delete-approval-approve',
      Boolean(approveApproval) &&
        approveRespond?.resolved === true &&
        approveEnded?.status === 'completed' &&
        !fs.existsSync(path.join(wsB, 'poc-approve.md')) &&
        approveText.includes('"deleted":true'),
      `status=${approveEnded?.status ?? 'none'} deleted=${!fs.existsSync(path.join(wsB, 'poc-approve.md'))}`,
    );

    // ---------- S-F07: task grants must belong to the parent run ----------
    const foreignLease = await A.ok('res_lock', { path: 'poc-steal.md', writer: 'other-writer' });
    const stealMark = pocSse.events.length;
    await postPoc(`POC_GRANT_STEAL:${foreignLease.lease_id}`);
    const stealEnded = await waitFor(
      () => pocSse.events.slice(stealMark).find((e) => e.type === 'run.ended'),
      6000,
    );
    const stealText = eventText(pocSse.events.slice(stealMark));
    await A.ok('res_release', { lease_id: foreignLease.lease_id, writer: 'other-writer' });
    check(
      'sf07-task-grants-parent-owner-check',
      stealEnded?.status === 'completed' &&
        stealText.includes('POC_GRANT_STEAL_RESULT') &&
        stealText.includes('E_CONFLICT') &&
        !pocSse.events.slice(stealMark).some((e) => e.type === 'subagent.status'),
      `status=${stealEnded?.status ?? 'none'} text=${stealText.slice(0, 160)}`,
    );

    // ---------- N2: SIGKILL during chat run -> restored run busy, no concurrent run ----------
    {
      const restartRoot = path.join(rootDir, 'restart');
      const restartWs = path.join(restartRoot, 'ws');
      fs.mkdirSync(restartWs, { recursive: true });
      const restartEnv = {
        SPARKEL_APPDATA: path.join(restartRoot, 'appdata'),
        POC_PROVIDER: 'mock',
        POC_MODEL: 'faux-1',
        POC_MOCK_TPS: '3000',
        POC_DATA_DIR: path.join(restartRoot, 'poc-data'),
        SPARKEL_APPROVAL_TIMEOUT_MS: '6000',
      };
      sidecarR = await startSidecar(restartEnv);
      const R1 = client(sidecarR.port, sidecarR.token);
      await R1.ok('config.update', { provider: 'faux', model: 'faux-1' });
      await R1.ok('workspace.use', { path: restartWs, confirm: true });
      const rList1 = await R1.ok('chat.sessions.list', { subject: 'math' });
      const rCid = String(rList1.active_conversation_id);
      const held = await R1.ok('chat.run', {
        message: 'MVP1_HOLD:2500',
        subject: 'math',
        conversation_id: rCid,
      });
      await sleep(80);
      await sidecarR.kill();
      sidecarR = null;

      sidecarR = await startSidecar(restartEnv);
      const R2 = client(sidecarR.port, sidecarR.token);
      const listAfter = await R2.ok('chat.sessions.list', { subject: 'math' });
      const sessionAfter = listAfter.sessions.find((s) => String(s.conversation_id) === rCid);
      const listActive = sessionAfter?.active_run_id ?? null;
      const histAfter = await R2.ok('chat.history', { subject: 'math', conversation_id: rCid });
      const histActive = histAfter.active_run?.run_id ?? null;
      const secondRun = await R2.err('chat.run', {
        message: 'MVP1_HOLD:100',
        subject: 'math',
        conversation_id: rCid,
      });
      const ended = await waitFor(async () => {
        const hist = await R2.ok('chat.history', { subject: 'math', conversation_id: rCid });
        return hist.active_run === null ? hist : null;
      }, 12000);
      const afterRun = await R2.ok('chat.run', {
        message: 'MVP1_HOLD:50',
        subject: 'math',
        conversation_id: rCid,
      });
      const afterEnded = await waitFor(async () => {
        const hist = await R2.ok('chat.history', { subject: 'math', conversation_id: rCid });
        return hist.active_run === null ? hist : null;
      }, 8000);
      check(
        'n2-recovered-run-busy-and-single-flight',
        Boolean(held.run_id) &&
          Boolean(listActive) &&
          histActive === listActive &&
          secondRun.code === 'E_CONFLICT' &&
          Boolean(ended) &&
          Boolean(afterRun.run_id) &&
          Boolean(afterEnded),
        `run=${held.run_id} listActive=${listActive} histActive=${histActive} second=${secondRun.code} ended=${Boolean(ended)} after=${afterRun.run_id ?? 'none'} afterEnded=${Boolean(afterEnded)}`,
      );
      await sidecarR.stop();
      sidecarR = null;
    }
  } finally {
    sse?.close();
    pocSse?.close();
    if (sidecar) await sidecar.stop().catch(() => {});
    if (sidecarR) await sidecarR.stop().catch(() => {});
    for (const child of [...children]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (process.env.RUNTIME_CHAT_KEEP === '1') console.log(`INFO kept temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }

  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  if (failures.length > 0) {
    console.log(JSON.stringify({ failures }, null, 2));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
