#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
const APPROVAL_TIMEOUT_MS = 1200;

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
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

function startSidecar(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of STRIP_KEYS) delete env[key];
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
      if (process.env.RISK_DEBUG) process.stderr.write(chunk);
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

function readRootEvents(ws) {
  const file = path.join(ws, '.sparkel', 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function assistantText(events, runId) {
  return events
    .filter((e) => e.type === 'message.completed' && e.role === 'assistant' && e.run_id === runId)
    .flatMap((e) => e.blocks ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-risk-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');

  let sidecar = null;
  let sse = null;
  try {
    sidecar = await startSidecar({
      SPARKEL_APPDATA: appdata,
      SPARKEL_APPROVAL_TIMEOUT_MS: String(APPROVAL_TIMEOUT_MS),
      ...GIT_OFF,
    });
    const A = client(sidecar.port, sidecar.token);
    sse = openSse(sidecar.port, sidecar.token);
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000, 'SSE hello');

    const cfgDefault = await A.ok('config.get', {});
    const cfgBad = await A.err('config.update', { confirm_high_risk: 'yes' });
    check(
      'config-confirm-high-risk',
      cfgDefault.confirm_high_risk === true && cfgBad.code === 'E_INVALID_ARG',
      `default=${String(cfgDefault.confirm_high_risk)} bad=${cfgBad.code}`,
    );

    await A.ok('workspace.use', { path: ws, confirm: true });
    await A.ok('config.update', { provider: 'faux', model: 'faux-1' });

    // Direct user RPC delete stays outside the AI approval gate.
    await A.ok('fs_write', { path: 'direct.md', content: 'direct\n' });
    const directBefore = sse.events.length;
    await A.ok('fs_delete', { path: 'direct.md' });
    check(
      'user-direct-delete-no-approval',
      !fs.existsSync(path.join(ws, 'direct.md')) &&
        sse.events.slice(directBefore).every((e) => e.type !== 'approval.request'),
      `events=${sse.events.length - directBefore}`,
    );

    // ---------- deny ----------
    await A.ok('fs_write', { path: 'target.md', content: 'keep me\n' });
    const runDeny = await A.ok('chat.run', { message: 'RISK_DELETE:target.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'approval.request' && e.run_id === runDeny.run_id),
      8000,
      'deny approval.request',
    );
    const reqDeny = sse.events.find((e) => e.type === 'approval.request' && e.run_id === runDeny.run_id);
    await sleep(120);
    const pendingIntact = fs.existsSync(path.join(ws, 'target.md'));
    const badDecision = await A.err('approval.respond', { approval_id: reqDeny.approval_id, decision: 'maybe' });
    await A.ok('approval.respond', { approval_id: reqDeny.approval_id, decision: 'deny' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runDeny.run_id),
      8000,
      'deny run.ended',
    );
    const denyRunEvents = sse.events.filter((e) => e.run_id === runDeny.run_id);
    const denyToolEnd = denyRunEvents.find((e) => e.type === 'tool.ended' && e.name === 'fs_delete');
    const denyText = assistantText(sse.events, runDeny.run_id);
    check(
      'approval-request-shape',
      typeof reqDeny.approval_id === 'string' &&
        reqDeny.approval_id.startsWith('apr_') &&
        reqDeny.tool === 'fs_delete' &&
        reqDeny.args?.path === 'target.md' &&
        typeof reqDeny.args_summary === 'string' &&
        reqDeny.args_summary.includes('target.md') &&
        typeof reqDeny.ts === 'number' &&
        reqDeny.conversation_id !== undefined &&
        reqDeny.tool_call_id !== undefined &&
        reqDeny.timeout_ms === APPROVAL_TIMEOUT_MS &&
        badDecision.code === 'E_INVALID_ARG',
      `id=${reqDeny.approval_id} tool=${reqDeny.tool} args=${reqDeny.args_summary}`,
    );
    check(
      'approval-deny',
      pendingIntact &&
        fs.existsSync(path.join(ws, 'target.md')) &&
        denyToolEnd?.status === 'error' &&
        String(denyToolEnd?.error ?? '').includes('E_DENIED') &&
        denyText.includes('E_DENIED') &&
        !readRootEvents(ws).some(
          (e) => e.kind === 'system.save' && e.payload?.path === 'target.md' && e.payload?.deleted === true,
        ),
      `toolStatus=${denyToolEnd?.status} file=${fs.existsSync(path.join(ws, 'target.md'))}`,
    );

    // ---------- approve ----------
    await A.ok('fs_write', { path: 'target2.md', content: 'delete me\n' });
    const runApprove = await A.ok('chat.run', { message: 'RISK_DELETE:target2.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'approval.request' && e.run_id === runApprove.run_id),
      8000,
      'approve approval.request',
    );
    const reqApprove = sse.events.find((e) => e.type === 'approval.request' && e.run_id === runApprove.run_id);
    const approveRes = await A.ok('approval.respond', {
      approval_id: reqApprove.approval_id,
      decision: 'approve',
    });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runApprove.run_id),
      8000,
      'approve run.ended',
    );
    const approveToolEnd = sse.events.find(
      (e) => e.run_id === runApprove.run_id && e.type === 'tool.ended' && e.name === 'fs_delete',
    );
    const approveText = assistantText(sse.events, runApprove.run_id);
    const approveEvent = readRootEvents(ws).find(
      (e) => e.kind === 'system.save' && e.payload?.path === 'target2.md' && e.payload?.deleted === true,
    );
    check(
      'approval-approve-deletes',
      approveRes.resolved === true &&
        !fs.existsSync(path.join(ws, 'target2.md')) &&
        approveToolEnd?.status === 'ok' &&
        approveText.includes('"deleted":true') &&
        approveEvent?.payload?.actor === 'ai' &&
        approveEvent?.payload?.deleted === true,
      `toolStatus=${approveToolEnd?.status} actor=${approveEvent?.payload?.actor}`,
    );

    // ---------- timeout auto-deny ----------
    await A.ok('fs_write', { path: 'target3.md', content: 'timeout\n' });
    const runTimeout = await A.ok('chat.run', { message: 'RISK_DELETE:target3.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'approval.request' && e.run_id === runTimeout.run_id),
      8000,
      'timeout approval.request',
    );
    const reqTimeout = sse.events.find((e) => e.type === 'approval.request' && e.run_id === runTimeout.run_id);
    const timeoutStart = Date.now();
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runTimeout.run_id),
      APPROVAL_TIMEOUT_MS + 5000,
      'timeout run.ended',
    );
    const timeoutElapsed = Date.now() - timeoutStart;
    const timeoutToolEnd = sse.events.find(
      (e) => e.run_id === runTimeout.run_id && e.type === 'tool.ended' && e.name === 'fs_delete',
    );
    const timeoutText = assistantText(sse.events, runTimeout.run_id);
    const lateResponse = await A.err('approval.respond', {
      approval_id: reqTimeout.approval_id,
      decision: 'approve',
    });
    check(
      'approval-timeout-denies',
      fs.existsSync(path.join(ws, 'target3.md')) &&
        timeoutToolEnd?.status === 'error' &&
        timeoutText.includes('E_DENIED') &&
        timeoutText.includes('timeout') &&
        timeoutElapsed >= APPROVAL_TIMEOUT_MS / 2 &&
        timeoutElapsed < APPROVAL_TIMEOUT_MS + 3000 &&
        lateResponse.code === 'E_NOT_FOUND',
      `elapsedMs=${timeoutElapsed} late=${lateResponse.code} file=${fs.existsSync(path.join(ws, 'target3.md'))}`,
    );

    // ---------- run.cancel rejects pending approval ----------
    await A.ok('fs_write', { path: 'target4.md', content: 'cancel\n' });
    const runCancel = await A.ok('chat.run', { message: 'RISK_DELETE:target4.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'approval.request' && e.run_id === runCancel.run_id),
      8000,
      'cancel approval.request',
    );
    const reqCancel = sse.events.find((e) => e.type === 'approval.request' && e.run_id === runCancel.run_id);
    const cancelStart = Date.now();
    const cancelRes = await A.ok('run.cancel', { run_id: runCancel.run_id });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runCancel.run_id),
      5000,
      'cancel run.ended',
    );
    const cancelElapsed = Date.now() - cancelStart;
    const cancelEnded = sse.events.find((e) => e.type === 'run.ended' && e.run_id === runCancel.run_id);
    const cancelRespond = await A.err('approval.respond', {
      approval_id: reqCancel.approval_id,
      decision: 'approve',
    });
    check(
      'approval-run-cancel-denies',
      cancelRes.cancelled === true &&
        cancelEnded?.status === 'cancelled' &&
        fs.existsSync(path.join(ws, 'target4.md')) &&
        cancelRespond.code === 'E_NOT_FOUND' &&
        cancelElapsed < APPROVAL_TIMEOUT_MS - 100,
      `status=${cancelEnded?.status} elapsedMs=${cancelElapsed} file=${fs.existsSync(path.join(ws, 'target4.md'))}`,
    );

    // ---------- non-delete tool does not trigger approval ----------
    const runWrite = await A.ok('chat.run', { message: 'RISK_WRITE:by-ai.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runWrite.run_id),
      8000,
      'write run.ended',
    );
    const writeEvents = sse.events.filter((e) => e.run_id === runWrite.run_id);
    const writeToolEnd = writeEvents.find((e) => e.type === 'tool.ended' && e.name === 'fs_write');
    check(
      'non-delete-tool-no-approval',
      writeEvents.every((e) => e.type !== 'approval.request') &&
        writeToolEnd?.status === 'ok' &&
        fs.existsSync(path.join(ws, 'by-ai.md')) &&
        fs.readFileSync(path.join(ws, 'by-ai.md'), 'utf8').includes('RISK_WRITE_CONTENT'),
      `approvalEvents=${writeEvents.filter((e) => e.type === 'approval.request').length}`,
    );

    // ---------- confirm_high_risk=false skips approval ----------
    const cfgOff = await A.ok('config.update', { confirm_high_risk: false });
    await A.ok('fs_write', { path: 'target5.md', content: 'skip\n' });
    const runSkip = await A.ok('chat.run', { message: 'RISK_DELETE:target5.md' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === runSkip.run_id),
      8000,
      'skip run.ended',
    );
    const skipEvents = sse.events.filter((e) => e.run_id === runSkip.run_id);
    const skipToolEnd = skipEvents.find((e) => e.type === 'tool.ended' && e.name === 'fs_delete');
    check(
      'confirm-high-risk-false-skips',
      cfgOff.confirm_high_risk === false &&
        skipEvents.every((e) => e.type !== 'approval.request') &&
        skipToolEnd?.status === 'ok' &&
        !fs.existsSync(path.join(ws, 'target5.md')),
      `config=${String(cfgOff.confirm_high_risk)} approvalEvents=${skipEvents.filter((e) => e.type === 'approval.request').length}`,
    );

    console.log(`\n${failures.length === 0 ? 'RISK CONFIRM TEST OK' : 'RISK CONFIRM TEST FAILED'} — failures=${failures.length}`);
    if (failures.length > 0) {
      for (const failure of failures) console.log(`  - ${failure}`);
      process.exitCode = 1;
    }
  } finally {
    sse?.close();
    if (sidecar) await sidecar.stop().catch(() => {});
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // temp cleanup is best-effort
    }
  }
}

main().catch((e) => {
  console.error(`FAIL risk-confirm-test crashed — ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
