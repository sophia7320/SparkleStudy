#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const evidence = {};
const children = new Set();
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

async function waitFor(fn, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

function startSidecar(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, 'sidecar', 'server.mjs')], {
      cwd: projectRoot,
      env: { ...process.env, POC_PROVIDER: 'mock', POC_MODEL: 'faux-1', POC_MOCK_TPS: '3000', ...env },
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
      reject(new Error(`sidecar start timeout; stderr=${err.slice(0, 600)}`));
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
      if (process.env.POC4_DEBUG) process.stderr.write(chunk);
    });
    child.once('exit', (code) => {
      children.delete(child);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`sidecar exited early code=${code} stderr=${err.slice(0, 900)}`));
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

function openSse(port, token, pathname = '/poc/events') {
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
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              events.push(JSON.parse(raw));
            } catch {
              // ignore malformed frames
            }
          }
        }
      }
    } catch {
      // aborted on close
    }
  })();
  return { events, close: () => controller.abort(), done };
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

function completedAnswerText(events) {
  const completed = events.filter(
    (ev) => ev.type === 'message.completed' && ev.role === 'assistant' && ev.stop_reason === 'stop',
  );
  const last = completed.at(-1);
  if (!last) return '';
  return (last.blocks ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function subEvents(events) {
  return events.filter((ev) => ev.type === 'subagent.status');
}

function maxConcurrentRunning(events) {
  const active = new Set();
  let max = 0;
  const order = [];
  for (const ev of subEvents(events)) {
    if (ev.status === 'running') {
      active.add(ev.subagent_id);
      order.push({ id: ev.subagent_id, ev: 'running' });
    } else if (['completed', 'failed', 'cancelled'].includes(ev.status)) {
      active.delete(ev.subagent_id);
      order.push({ id: ev.subagent_id, ev: ev.status });
    }
    if (active.size > max) max = active.size;
  }
  return { max, order };
}

function parseParallelResults(finalText) {
  const prefix = 'PARENT_PARALLEL:';
  if (!finalText.startsWith(prefix)) return [];
  return finalText
    .slice(prefix.length)
    .split('|')
    .map((part) => {
      try {
        return JSON.parse(part);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-poc4-'));
  const appdata = path.join(rootDir, 'appdata');
  const workspace = path.join(rootDir, 'workspace');
  const traceFile = path.join(rootDir, 'poc4-trace.jsonl');
  let sidecar = null;
  let sse = null;

  try {
    sidecar = await startSidecar({
      SPARKEL_APPDATA: appdata,
      POC_DATA_DIR: path.join(rootDir, 'poc-data'),
      POC4_TRACE: traceFile,
      SPARKEL_TEST_RPC_HOOKS: '1',
      ...GIT_OFF,
    });
    const A = client(sidecar.port, sidecar.token);
    const authCheck = await checkAuth(sidecar.port, sidecar.token);
    check(
      'auth-token-required',
      authCheck.missing === 401 && authCheck.wrong === 401 && authCheck.good === 200,
      `noToken=${authCheck.missing} wrongToken=${authCheck.wrong} token=${authCheck.good}`,
    );
    await A.ok('workspace.use', { path: workspace });
    sse = openSse(sidecar.port, sidecar.token);

    const runPoc = async (prompt, timeoutMs = 20000) => {
      const before = sse.events.length;
      const res = await fetch(`http://127.0.0.1:${sidecar.port}/poc/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sidecar.token}` },
        body: JSON.stringify({ prompt }),
      });
      const body = await res.json();
      if (!res.ok || body?.ok !== true) throw new Error(`poc/run failed: ${JSON.stringify(body)}`);
      const ended = await waitFor(
        () => sse.events.slice(before).find((ev) => ev.type === 'run.ended'),
        timeoutMs,
      );
      const slice = sse.events.slice(before);
      const started = slice.find((ev) => ev.type === 'run.started');
      return {
        runId: started?.run_id ?? null,
        ended: ended ?? null,
        events: slice,
        text: completedAnswerText(slice),
      };
    };

    // ---- 1) parallel 2 subagents, wait=true, result recycled as parent tool result ----
    const par = await runPoc('P4_PARALLEL');
    const parSubs = subEvents(par.events);
    const parResults = parseParallelResults(par.text);
    const names = parSubs.map((ev) => ev.name);
    const parIds = [...new Set(parSubs.map((ev) => ev.subagent_id))];
    check(
      'p4-parallel-two-subagents',
      par.ended?.status === 'completed' &&
        parIds.length === 2 &&
        names.includes('A') &&
        names.includes('B') &&
        ['A', 'B'].every((name) => {
          const evs = parSubs.filter((e) => e.name === name).map((e) => e.status);
          return evs.includes('queued') && evs.includes('running') && evs.includes('completed');
        }),
      `run=${par.ended?.status} ids=${parIds.length} statuses=${parSubs.map((e) => `${e.name}:${e.status}`).join(',')}`,
    );
    check(
      'p4-result-recycled-as-parent-tool-result',
      parResults.length === 2 &&
        parResults.every(
          (r) =>
            r.ok === true &&
            r.status === 'completed' &&
            typeof r.result === 'string' &&
            r.result.startsWith('child:hello ') &&
            r.usage &&
            r.usage.models &&
            typeof r.usage.models['faux/faux-1'] === 'object' &&
            typeof r.subagent_id === 'string' &&
            r.subagent_id.startsWith('sub_'),
        ),
      `results=${JSON.stringify(parResults.map((r) => ({ status: r.status, result: r.result, usageModels: Object.keys(r.usage?.models ?? {}) })))}`,
    );
    const taskToolEnds = par.events.filter((ev) => ev.type === 'tool.ended' && ev.name === 'task');
    check(
      'p4-task-tool-results-ok',
      taskToolEnds.length === 2 && taskToolEnds.every((ev) => ev.status === 'ok'),
      `taskToolEnds=${taskToolEnds.map((e) => e.status).join(',')}`,
    );
    check(
      'p4-events-parent-run-id',
      parSubs.length > 0 && parSubs.every((ev) => ev.parent_run_id === par.runId) && typeof par.runId === 'string',
      `runId=${par.runId} parentRunIds=${[...new Set(parSubs.map((e) => e.parent_run_id))].join(',')}`,
    );

    // ---- 2) child does not inherit parent conversation ----
    const traceLines = fs.existsSync(traceFile)
      ? fs
          .readFileSync(traceFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(Boolean)
      : [];
    const childTraces = traceLines.filter((t) => t.userText === 'CHILD:hello A');
    const parentTraces = traceLines.filter((t) => t.userText === 'P4_PARALLEL');
    check(
      'p4-child-no-parent-history',
      childTraces.length > 0 &&
        childTraces.every((t) => t.includesParentMarker === false && t.messageCount <= 4) &&
        parentTraces.some((t) => t.includesParentMarker === true),
      `childRequests=${childTraces.length} childMessages=${childTraces.map((t) => t.messageCount).join(',')} parentHasMarker=${parentTraces.some((t) => t.includesParentMarker)}`,
    );

    // ---- 2b) context_files delivered only via parameters ----
    await A.ok('fs_write', { path: 'ctx/note.md', content: 'context-note-123', mode: 'create' });
    const ctxRun = await runPoc('P4_CONTEXT');
    const ctxSubs = subEvents(ctxRun.events);
    const ctxTrace = (fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean) : [])
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .find((t) => t.userText.startsWith('CHILD:USE_CONTEXT'));
    check(
      'p4-context-files-via-params',
      ctxRun.ended?.status === 'completed' &&
        ctxRun.text.startsWith('PARENT_CONTEXT:') &&
        ctxRun.text.includes('context-seen:true') &&
        ctxSubs.some((ev) => ev.name === 'ctx-reader' && ev.status === 'completed') &&
        Boolean(ctxTrace) &&
        ctxTrace.messageCount <= 4,
      `run=${ctxRun.ended?.status} text=${ctxRun.text.slice(0, 140)} childMsgs=${ctxTrace?.messageCount ?? 'n/a'}`,
    );

    // ---- 3) nested 1 layer ----
    const nest = await runPoc('P4_NESTED');
    const nestSubs = subEvents(nest.events);
    const nestIds = [...new Set(nestSubs.map((ev) => ev.subagent_id))];
    const grand = nestSubs.find((ev) => ev.name === 'grand' && ev.status === 'running');
    const childEntry = nestSubs.find((ev) => ev.name === 'parent-child' && ev.status === 'running');
    check(
      'p4-nested-one-level',
      nest.ended?.status === 'completed' &&
        nest.text.includes('PARENT_NESTED:') &&
        nest.text.includes('nested-child:') &&
        nest.text.includes('child:grandchild-leaf') &&
        nestIds.length === 2 &&
        Boolean(grand) &&
        grand.last_event === 'depth:2' &&
        childEntry?.last_event === 'depth:1' &&
        grand.parent_run_id !== nest.runId,
      `ids=${nestIds.length} grandParentRun=${grand?.parent_run_id} rootRun=${nest.runId} depth=${grand?.last_event}`,
    );

    // ---- 4) depth limit 3 (4th level rejected with E_LIMIT) ----
    const depth = await runPoc('P4_DEPTH');
    const depthSubs = subEvents(depth.events);
    const depthNames = new Set(depthSubs.map((ev) => ev.name));
    check(
      'p4-depth-limit',
      depth.ended?.status === 'completed' &&
        depth.text.includes('E_LIMIT') &&
        depth.text.includes('depth-3:') &&
        depthNames.has('depth1') &&
        depthNames.has('depth2') &&
        depthNames.has('depth3') &&
        !depthNames.has('depth4'),
      `names=${[...depthNames].join(',')} hasLimit=${depth.text.includes('E_LIMIT')}`,
    );

    // ---- 5) global concurrency 4 with queueing ----
    const conc = await runPoc('P4_CONCURRENCY', 25000);
    const concSubs = subEvents(conc.events);
    const concIds = [...new Set(concSubs.map((ev) => ev.subagent_id))];
    const concStamp = maxConcurrentRunning(conc.events);
    const firstTerminalIdx = concStamp.order.findIndex((o) => o.ev !== 'running');
    const runningAfterTerminal = concStamp.order.slice(firstTerminalIdx + 1).filter((o) => o.ev === 'running');
    check(
      'p4-concurrency-4-queued',
      conc.ended?.status === 'completed' &&
        concIds.length === 5 &&
        concIds.every((id) => {
          const evs = concSubs.filter((e) => e.subagent_id === id).map((e) => e.status);
          return evs.includes('queued') && evs.includes('running') && evs.includes('completed');
        }) &&
        concStamp.max === 4 &&
        runningAfterTerminal.length >= 1 &&
        conc.text.includes('PARENT_CONCURRENCY') &&
        (conc.text.match(/child-\d/g) ?? []).length >= 5,
      `ids=${concIds.length} maxConcurrent=${concStamp.max} runningAfterTerminal=${runningAfterTerminal.length} statuses=${concSubs.map((e) => `${e.name}:${e.status}`).join(',')}`,
    );

    // ---- 6) child failure returned as tool error, parent run survives ----
    const failRun = await runPoc('P4_CHILD_FAIL');
    const failSubs = subEvents(failRun.events);
    check(
      'p4-child-failure-isolated',
      failRun.ended?.status === 'completed' &&
        failRun.text.includes('PARENT_FAIL:') &&
        failRun.text.includes('"status":"failed"') &&
        failRun.text.includes('"code":"E_SUBAGENT_FAILED"') &&
        failRun.text.includes('model_error') &&
        failSubs.some((ev) => ev.name === 'failing' && ev.status === 'failed'),
      `parent=${failRun.ended?.status} failed=${failSubs.filter((e) => e.status === 'failed').length} text=${failRun.text.slice(0, 160)}`,
    );

    // ---- 7) max_steps maps to child maxTurns ----
    const maxSteps = await runPoc('P4_MAXSTEPS');
    const maxStepsSubs = subEvents(maxSteps.events);
    check(
      'p4-max-steps-limit',
      maxSteps.ended?.status === 'completed' &&
        maxSteps.text.includes('PARENT_MAXSTEPS:') &&
        maxSteps.text.includes('turn_limit') &&
        maxSteps.text.includes('"status":"failed"') &&
        maxStepsSubs.some((ev) => ev.name === 'looper' && ev.status === 'failed'),
      `parent=${maxSteps.ended?.status} text=${maxSteps.text.slice(0, 160)}`,
    );

    // ---- 8) lease grant, child write/edit, auto rollback to parent ----
    const grant = await runPoc('P4_GRANT');
    const grantFile = await A.ok('fs_read', { path: 'grant/file.txt' });
    const grantStatus = await A.ok('res_status', { path: 'grant/file.txt', writer: 'user' });
    const grantSub = subEvents(grant.events);
    const grantRunId = grant.runId;
    const grantParts = grant.text.startsWith('PARENT_GRANT:')
      ? grant.text.slice('PARENT_GRANT:'.length).split('|')
      : [];
    let grantTask = null;
    try {
      grantTask = JSON.parse(grantParts[0] ?? '');
    } catch {
      grantTask = null;
    }
    const childWriterMatch = /child-writer:(sub_[0-9a-f]+)/.exec(grantTask?.result ?? '');
    check(
      'p4-grant-write-edit-rollback',
      grant.ended?.status === 'completed' &&
        grantTask?.ok === true &&
        grantTask?.status === 'completed' &&
        Boolean(childWriterMatch) &&
        grantSub.some((ev) => ev.subagent_id === childWriterMatch?.[1]) &&
        (grantTask?.result ?? '').includes('"version":2') &&
        grantFile.content === 'edited by child\n' &&
        grantParts[1] === `writer-after:${grantRunId}` &&
        grantParts[2] === 'release:{"ok":true,"released":true}' &&
        grantParts[3] === 'after-release:null' &&
        grantStatus.writing === null,
      `childWriter=${childWriterMatch?.[1] ?? 'none'} runId=${grantRunId} afterWriter=${grantParts[1] ?? 'none'} release=${grantParts[2] ?? 'none'} afterRelease=${grantParts[3] ?? 'none'} file=${JSON.stringify(grantFile.content)} finalWriting=${JSON.stringify(grantStatus.writing)} task=${grantTask?.status} result=${(grantTask?.result ?? '').slice(0, 200)}`,
    );

    // ---- 9) child explicit res_release returns lease to parent ----
    const grantRel = await runPoc('P4_GRANT_RELEASE');
    const relStatus = await A.ok('res_status', { path: 'grant/release.txt', writer: 'user' });
    const grantRelParts = grantRel.text.startsWith('PARENT_GRANT_RELEASE:')
      ? grantRel.text.slice('PARENT_GRANT_RELEASE:'.length).split('|')
      : [];
    let grantRelTask = null;
    try {
      grantRelTask = JSON.parse(grantRelParts[0] ?? '');
    } catch {
      grantRelTask = null;
    }
    check(
      'p4-grant-explicit-release',
      grantRel.ended?.status === 'completed' &&
        grantRelTask?.ok === true &&
        (grantRelTask?.result ?? '').includes('child-released:') &&
        (grantRelTask?.result ?? '').includes(`"returned_to":"${grantRel.runId}"`) &&
        grantRelParts[1] === `writer:${grantRel.runId}` &&
        relStatus.writing === null,
      `run=${grantRel.ended?.status} writer=${grantRelParts[1] ?? 'none'} finalWriting=${JSON.stringify(relStatus.writing)}`,
    );

    // ---- 10) ungranted write rejected, self res_lock write succeeds and releases on exit ----
    const ungranted = await runPoc('P4_UNGRANTED');
    const ungrantedFile = await A.err('fs_read', { path: 'ungranted/secret.txt' });
    const selfFile = await A.ok('fs_read', { path: 'childself/file.txt' });
    const selfStatus = await A.ok('res_status', { path: 'childself/file.txt', writer: 'user' });
    const ungrantedParts = ungranted.text.startsWith('PARENT_UNGRANTED:')
      ? ungranted.text.slice('PARENT_UNGRANTED:'.length).split('|')
      : [];
    const parsePart = (prefix, part) => {
      try {
        return JSON.parse(part.startsWith(prefix) ? part.slice(prefix.length) : part);
      } catch {
        return null;
      }
    };
    const ungrantedTask = parsePart('', ungrantedParts[0] ?? '');
    const selfLockTask = parsePart('self:', ungrantedParts[1] ?? '');
    check(
      'p4-ungranted-rejected-selflock-ok',
      ungranted.ended?.status === 'completed' &&
        ungrantedTask?.ok === true &&
        (ungrantedTask?.result ?? '').includes('ungranted-result:') &&
        (ungrantedTask?.result ?? '').includes('"code":"E_CONFLICT"') &&
        selfLockTask?.ok === true &&
        (selfLockTask?.result ?? '').includes('self-lock-ok:') &&
        (selfLockTask?.result ?? '').includes('"version":1') &&
        ungrantedParts[2] === 'childself:null' &&
        ungrantedParts[3] === 'release:{"ok":true,"released":true}' &&
        ungrantedFile.code === 'E_NOT_FOUND' &&
        selfFile.content === 'self locked by child' &&
        selfStatus.writing === null,
      `ungrantedRead=${ungrantedFile.code} selfContent=${JSON.stringify(selfFile.content)} selfWriting=${JSON.stringify(selfStatus.writing)} parts=${ungrantedParts.map((p) => p.slice(0, 60)).join(' || ')}`,
    );

    // ---- 11) task_cancel aborts child quickly, parent run continues ----
    const tCancelStart = Date.now();
    const tCancel = await runPoc('P4_TASKCANCEL');
    const tCancelMs = Date.now() - tCancelStart;
    const tcSubs = subEvents(tCancel.events);
    check(
      'p4-task-cancel',
      tCancel.ended?.status === 'completed' &&
        tCancel.text.includes('"status":"cancelled"') &&
        tCancel.text.includes('PARENT_TASKCANCEL:') &&
        tcSubs.some((ev) => ev.name === 'tcancel' && ev.status === 'cancelled') &&
        tCancelMs < 4000,
      `ms=${tCancelMs} parent=${tCancel.ended?.status} sub=${tcSubs.map((e) => `${e.name}:${e.status}`).join(',')}`,
    );

    // ---- 12) parent run cancel cascades cancel to children and releases leases ----
    const cancelBefore = sse.events.length;
    const cancelRes = await fetch(`http://127.0.0.1:${sidecar.port}/poc/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sidecar.token}` },
      body: JSON.stringify({ prompt: 'P4_CANCEL' }),
    });
    const cancelBody = await cancelRes.json();
    if (!cancelRes.ok || cancelBody?.ok !== true) throw new Error(`poc/run P4_CANCEL failed: ${JSON.stringify(cancelBody)}`);
    const cancelStarted = await waitFor(
      () => sse.events.slice(cancelBefore).find((ev) => ev.type === 'run.started'),
      5000,
    );
    const cancelRunId = cancelStarted?.run_id ?? null;
    const runningEv = await waitFor(
      () =>
        sse.events
          .slice(cancelBefore)
          .find((ev) => ev.type === 'subagent.status' && ev.name === 'cancelme' && ev.status === 'running'),
      8000,
    );
    const cancelT0 = Date.now();
    const cancelRpc = await A.ok('run.cancel', { run_id: cancelRunId });
    const cancelEnded = await waitFor(
      () =>
        sse.events.slice(cancelBefore).find((ev) => ev.type === 'run.ended' && ev.run_id === cancelRunId),
      6000,
    );
    const cancelSubEv = await waitFor(
      () =>
        sse.events
          .slice(cancelBefore)
          .find((ev) => ev.type === 'subagent.status' && ev.name === 'cancelme' && ev.status === 'cancelled'),
      6000,
    );
    const cancelMs = Date.now() - cancelT0;
    let leaseCleared = null;
    for (let i = 0; i < 60 && !leaseCleared; i += 1) {
      const status = await A.ok('res_status', { path: 'cancel/file.txt', writer: 'user' });
      const all = await A.ok('res_status', { writer: 'user' });
      if (status.writing === null && (all.leases ?? []).length === 0) leaseCleared = all;
      else await sleep(50);
    }
    const cancelAll = await A.ok('res_status', { writer: 'user' });
    const cancelSlice = sse.events.slice(cancelBefore);
    check(
      'p4-parent-cancel-cascade',
      cancelRpc.cancelled === true &&
        cancelEnded?.status === 'cancelled' &&
        Boolean(runningEv) &&
        runningEv.parent_run_id === cancelRunId &&
        Boolean(cancelSubEv) &&
        cancelSubEv.parent_run_id === cancelRunId &&
        cancelMs < 3000 &&
        cancelAll.leases?.length === 0 &&
        (await A.ok('res_status', { path: 'cancel/file.txt', writer: 'user' })).writing === null,
      `cancelMs=${cancelMs} ended=${cancelEnded?.status ?? 'none'} sub=${cancelSubEv?.status ?? 'none'} leases=${cancelAll.leases?.length ?? 'n/a'} cleared=${Boolean(leaseCleared)} runningParent=${runningEv?.parent_run_id} subParent=${cancelSubEv?.parent_run_id} cancelRunId=${cancelRunId} rpc=${JSON.stringify(cancelRpc)} subs=${cancelSlice.filter((e) => e.type === 'subagent.status').map((e) => `${e.name}:${e.status}`).join(',')}`,
    );

    evidence.parallel = {
      runId: par.runId,
      ids: parIds,
      finalTextLength: par.text.length,
      results: parResults.map((r) => ({ status: r.status, result: r.result, usage: r.usage })),
      statuses: parSubs.map((e) => ({ name: e.name, status: e.status })),
    };
    evidence.traceRequests = traceLines.length;
    evidence.childContextMessages = childTraces.map((t) => t.messageCount);
    evidence.nested = { runId: nest.runId, ids: nestIds, statuses: nestSubs.map((e) => `${e.name}:${e.status}`) };
    evidence.depth = { names: [...depthNames], limited: depth.text.includes('E_LIMIT') };
    evidence.concurrency = { ids: concIds.length, max: concStamp.max, order: concStamp.order };
    evidence.grant = {
      childWriter: childWriterMatch?.[1] ?? null,
      runId: grantRunId,
      afterRelease: grant.text.includes('after-release:null'),
    };
    evidence.ungrantedFile = ungrantedFile.code;
    evidence.taskCancelMs = tCancelMs;
    evidence.parentCancel = {
      cancelMs,
      runEnded: cancelEnded?.status ?? null,
      subStatus: cancelSubEv?.status ?? null,
      leases: cancelAll.leases?.length ?? null,
    };
    evidence.pass = failures.length === 0;
    if (failures.length > 0) evidence.failures = failures;

    sse.close();
    await sidecar.stop();
    sidecar = null;
  } finally {
    try {
      sse?.close();
    } catch {
      // ignore
    }
    for (const child of [...children]) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (process.env.POC4_KEEP === '1') console.log(`INFO kept POC-4 temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }

  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  console.log(JSON.stringify(evidence, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
