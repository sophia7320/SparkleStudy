#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';
import { BASH_OUTPUT_MAX_BYTES, DEFAULT_BASH_TIMEOUT_MS } from './host/bash.mjs';
import { createWorkspaceTools } from './pi-adapter/tools.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const skipped = [];
const children = new Set();

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function skip(name, detail = '') {
  skipped.push({ name, detail });
  console.log(`SKIP ${name}${detail ? ` — ${detail}` : ''}`);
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

async function errorCode(promise) {
  try {
    await promise;
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : 'E_UNKNOWN';
  }
}

function procExists(pattern) {
  if (fs.existsSync('/proc')) {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let cmd = '';
      try {
        cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ');
      } catch {
        continue;
      }
      if (cmd.includes(pattern)) return true;
    }
    return false;
  }
  const res = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' });
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    throw new Error(`cannot inspect processes: no /proc and pgrep failed (${res.error?.message ?? `status=${res.status}`})`);
  }
  return res.status === 0 && res.stdout.trim().length > 0;
}

function startSidecar(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    for (const key of ['POC_PROVIDER', 'POC_MODEL', 'POC_CONFIG', 'POC_DATA_DIR', 'POC_MOCK_TPS', 'DEEPSEEK_API_KEY']) {
      delete env[key];
    }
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
      if (process.env.BASH_TEST_DEBUG) process.stderr.write(chunk);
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
  return { call, ok };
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
      // aborted on close
    }
  })();
  return { events, done, close: () => controller.abort() };
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-bash-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  const host = new Host({ configDir: appdata });
  let sidecar = null;
  let sse = null;
  const uvAvailable = spawnSync('uv', ['--version'], { encoding: 'utf8' }).status === 0;
  try {
    await host.init();
    await host.workspaceUse({ path: ws });
    const root = fs.realpathSync(ws);
    fs.mkdirSync(path.join(root, 'math'), { recursive: true });
    fs.writeFileSync(path.join(root, 'math', 'data.json'), JSON.stringify({ answer: 42, name: 'sparkel' }), 'utf8');
    fs.writeFileSync(path.join(root, 'math', 'data.csv'), 'name,score\nalice,7\nbob,9\n', 'utf8');

    // ---------- basic execution ----------
    const rEcho = await host.bash({ command: "printf 'OUT_OK\\n'; printf 'ERR_OK\\n' >&2" });
    check(
      'bash-echo-stderr',
      rEcho.exit_code === 0 &&
        rEcho.stdout === 'OUT_OK\n' &&
        rEcho.stderr === 'ERR_OK\n' &&
        rEcho.timed_out === false &&
        rEcho.truncated === false &&
        rEcho.stdout_truncated === false &&
        rEcho.stderr_truncated === false &&
        rEcho.duration_ms >= 0,
      `exit=${rEcho.exit_code} out=${JSON.stringify(rEcho.stdout)} err=${JSON.stringify(rEcho.stderr)}`,
    );

    const rNonZero = await host.bash({ command: "printf 'before'; exit 7" });
    check(
      'bash-nonzero-exit',
      rNonZero.exit_code === 7 && rNonZero.stdout === 'before' && rNonZero.timed_out === false,
      `exit=${rNonZero.exit_code}`,
    );

    // ---------- cwd ----------
    const rPwdDefault = await host.bash({ command: 'pwd' });
    const rPwdSub = await host.bash({ command: 'pwd', cwd: 'math' });
    check(
      'bash-cwd-default-and-relative',
      rPwdDefault.exit_code === 0 &&
        fs.realpathSync(rPwdDefault.stdout.trim()) === root &&
        rPwdSub.exit_code === 0 &&
        fs.realpathSync(rPwdSub.stdout.trim()) === path.join(root, 'math'),
      `default=${rPwdDefault.stdout.trim()} sub=${rPwdSub.stdout.trim()}`,
    );

    const escParent = await errorCode(host.bash({ command: 'pwd', cwd: '../' }));
    const escAbs = await errorCode(host.bash({ command: 'pwd', cwd: '/tmp' }));
    const escGit = await errorCode(host.bash({ command: 'pwd', cwd: '.git' }));
    const emptyCwd = await errorCode(host.bash({ command: 'pwd', cwd: '' }));
    const missingCwd = await errorCode(host.bash({ command: 'pwd', cwd: 'no-such-dir' }));
    const fileCwd = await errorCode(host.bash({ command: 'pwd', cwd: 'math/data.json' }));
    check(
      'bash-cwd-boundary',
      escParent === 'E_PATH_OUTSIDE' &&
        escAbs === 'E_PATH_OUTSIDE' &&
        escGit === 'E_PATH_OUTSIDE' &&
        emptyCwd === 'E_INVALID_ARG' &&
        missingCwd === 'E_NOT_FOUND' &&
        fileCwd === 'E_INVALID_ARG',
      `parent=${escParent} abs=${escAbs} git=${escGit} empty=${emptyCwd} missing=${missingCwd} file=${fileCwd}`,
    );

    // ---------- validation ----------
    const emptyCommand = await errorCode(host.bash({ command: '' }));
    const lowTimeout = await errorCode(host.bash({ command: 'true', timeout_ms: 999 }));
    const highTimeout = await errorCode(host.bash({ command: 'true', timeout_ms: 600001 }));
    const badTimeoutType = await errorCode(host.bash({ command: 'true', timeout_ms: '1000' }));
    const maxTimeoutOk = await host.bash({ command: 'true', timeout_ms: 600000 });
    check(
      'bash-invalid-args',
      emptyCommand === 'E_INVALID_ARG' &&
        lowTimeout === 'E_INVALID_ARG' &&
        highTimeout === 'E_INVALID_ARG' &&
        badTimeoutType === 'E_INVALID_ARG' &&
        maxTimeoutOk.exit_code === 0,
      `empty=${emptyCommand} low=${lowTimeout} high=${highTimeout} type=${badTimeoutType}`,
    );

    // ---------- stdin is closed (EOF, no hang) ----------
    const stdinStart = Date.now();
    const rStdin = await host.bash({ command: 'cat', timeout_ms: 2000 });
    const stdinElapsed = Date.now() - stdinStart;
    check(
      'bash-stdin-eof',
      rStdin.exit_code === 0 && rStdin.stdout === '' && rStdin.timed_out === false && stdinElapsed < 1500,
      `exit=${rStdin.exit_code} elapsedMs=${stdinElapsed} timedOut=${rStdin.timed_out}`,
    );

    // ---------- environment inheritance ----------
    process.env.SPARKEL_BASH_TEST_MARKER = 'env-marker-42';
    const rEnv = await host.bash({ command: "printf '%s' \"$SPARKEL_BASH_TEST_MARKER\"" });
    delete process.env.SPARKEL_BASH_TEST_MARKER;
    check('bash-env-inherited', rEnv.exit_code === 0 && rEnv.stdout === 'env-marker-42', rEnv.stdout);

    // ---------- output truncation (head + tail + marker) ----------
    const rTrunc = await host.bash({ command: 'yes Z | head -c 300000' });
    const rTruncErr = await host.bash({ command: 'yes E | head -c 300000 >&2' });
    check(
      'bash-output-truncated',
      rTrunc.exit_code === 0 &&
        rTrunc.truncated === true &&
        rTrunc.stdout_truncated === true &&
        rTrunc.stderr_truncated === false &&
        rTrunc.stdout.length < BASH_OUTPUT_MAX_BYTES + 1024 &&
        rTrunc.stdout.startsWith('Z\n') &&
        rTrunc.stdout.includes('output truncated') &&
        rTrunc.stdout.includes('of 300000 bytes omitted') &&
        rTrunc.stderr === '' &&
        rTruncErr.stderr_truncated === true &&
        rTruncErr.stdout_truncated === false &&
        rTruncErr.stderr.includes('output truncated') &&
        rTruncErr.stderr.endsWith('\n'),
      `len=${rTrunc.stdout.length}/${rTruncErr.stderr.length} marker=${rTrunc.stdout.includes('output truncated')}`,
    );

    // ---------- timeout kills the process group ----------
    const timeoutStart = Date.now();
    const timeoutMarker = 'sleep 31.733';
    const rTimeout = await host.bash({ command: `${timeoutMarker} & wait`, timeout_ms: 1000 });
    const timeoutElapsed = Date.now() - timeoutStart;
    await sleep(100);
    check(
      'bash-timeout-kills-group',
      rTimeout.timed_out === true &&
        rTimeout.exit_code === null &&
        timeoutElapsed >= 1000 &&
        timeoutElapsed < 4000 &&
        !procExists(timeoutMarker),
      `timedOut=${rTimeout.timed_out} exit=${rTimeout.exit_code} elapsedMs=${timeoutElapsed} leftover=${procExists(timeoutMarker)}`,
    );

    // ---------- config bash_timeout_ms ----------
    const cfg0 = host.configGet();
    const badCfgLow = await errorCode((async () => host.configUpdate({ bash_timeout_ms: 999 }))());
    const badCfgHigh = await errorCode((async () => host.configUpdate({ bash_timeout_ms: 600001 }))());
    const badCfgType = await errorCode((async () => host.configUpdate({ bash_timeout_ms: '1000' }))());
    const cfgSet = await host.configUpdate({ bash_timeout_ms: 1000 });
    const cfgMarker = 'sleep 31.734';
    const cfgStart = Date.now();
    const rCfgTimeout = await host.bash({ command: `${cfgMarker} & wait` });
    const cfgElapsed = Date.now() - cfgStart;
    await sleep(100);
    await host.configUpdate({ bash_timeout_ms: DEFAULT_BASH_TIMEOUT_MS });
    check(
      'bash-config-timeout-default',
      cfg0.bash_timeout_ms === DEFAULT_BASH_TIMEOUT_MS &&
        cfgSet.bash_timeout_ms === 1000 &&
        badCfgLow === 'E_INVALID_ARG' &&
        badCfgHigh === 'E_INVALID_ARG' &&
        badCfgType === 'E_INVALID_ARG' &&
        rCfgTimeout.timed_out === true &&
        cfgElapsed >= 1000 &&
        cfgElapsed < 4000 &&
        !procExists(cfgMarker),
      `default=${cfg0.bash_timeout_ms} set=${cfgSet.bash_timeout_ms} elapsedMs=${cfgElapsed}`,
    );

    // ---------- abort signal kills the process group ----------
    const abortMarker = 'sleep 31.735';
    const controller = new AbortController();
    const abortPending = host.bash({ command: `${abortMarker} & wait` }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    const abortCode = await errorCode(abortPending);
    await sleep(100);
    check(
      'bash-abort-kills-group',
      abortCode === 'E_CANCELLED' && !procExists(abortMarker),
      `code=${abortCode} leftover=${procExists(abortMarker)}`,
    );

    // ---------- cancelBash (session close) kills the process group ----------
    const cancelMarker = 'sleep 31.736';
    const cancelPending = host.bash({ command: `${cancelMarker} & wait` });
    await sleep(150);
    host.cancelBash();
    const cancelCode = await errorCode(cancelPending);
    await sleep(100);
    check(
      'bash-cancel-bash-kills-group',
      cancelCode === 'E_CANCELLED' && !procExists(cancelMarker),
      `code=${cancelCode} leftover=${procExists(cancelMarker)}`,
    );

    // ---------- uv + python stdlib parsing ----------
    if (!uvAvailable) {
      skip('bash-uv-python', 'uv not available');
      skip('bash-python-parse-json-csv', 'uv not available');
    } else {
      const rUv = await host.bash({ command: "uv run python -c 'print(1+1)'", timeout_ms: 30000 });
      check('bash-uv-python', rUv.exit_code === 0 && rUv.stdout.trim() === '2', `exit=${rUv.exit_code} out=${JSON.stringify(rUv.stdout)} err=${rUv.stderr.slice(0, 120)}`);

      const rPyParse = await host.bash({
        command:
          "uv run python -c \"import csv,json; d=json.load(open('math/data.json')); rows=list(csv.DictReader(open('math/data.csv'))); print(d['name'], d['answer'], rows[0]['name'], rows[1]['score'])\"",
        timeout_ms: 30000,
      });
      check(
        'bash-python-parse-json-csv',
        rPyParse.exit_code === 0 && rPyParse.stdout.trim() === 'sparkel 42 alice 9',
        `exit=${rPyParse.exit_code} out=${JSON.stringify(rPyParse.stdout)} err=${rPyParse.stderr.slice(0, 120)}`,
      );
    }

    // ---------- tool definition ----------
    const tools = createWorkspaceTools(host);
    const bashTool = tools.find((t) => t.name === 'bash');
    const props = bashTool?.parameters?.properties ?? {};
    const toolOk = await bashTool.execute({ command: "printf 'TOOL_OUT'" }, {}, {});
    const toolErr = await bashTool.execute({ command: 'pwd', cwd: '../' }, {}, {});
    check(
      'bash-tool-registered',
      Boolean(bashTool) &&
        bashTool.parameters.required?.includes('command') &&
        props.command?.type === 'string' &&
        props.cwd?.type === 'string' &&
        props.timeout_ms?.type === 'integer' &&
        props.timeout_ms?.minimum === 1000 &&
        props.timeout_ms?.maximum === 600000 &&
        bashTool.description.includes('NOT sandboxed') &&
        bashTool.description.includes('uv run python') &&
        toolOk.isError !== true &&
        toolOk.details?.ok === true &&
        toolOk.details?.stdout === 'TOOL_OUT' &&
        toolOk.details?.exit_code === 0 &&
        toolErr.isError === true &&
        toolErr.details?.ok === false &&
        toolErr.details?.error?.code === 'E_PATH_OUTSIDE',
      `tools=${tools.length} props=${Object.keys(props).join(',')}`,
    );

    // ---------- AI tool call through faux chat + SSE stream ----------
    const aiAppdata = path.join(rootDir, 'ai-appdata');
    const aiWs = path.join(rootDir, 'ai-ws');
    sidecar = await startSidecar({ SPARKEL_APPDATA: aiAppdata });
    const C = client(sidecar.port, sidecar.token);
    await C.ok('workspace.use', { path: aiWs });
    await C.ok('config.update', { provider: 'faux', model: 'faux-1' });
    sse = openSse(sidecar.port, sidecar.token, '/events');
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000, 20);

    const aiRun = await C.ok('chat.run', { message: 'BASH_TOOL_CHECK' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === aiRun.run_id),
      10000,
      20,
    );
    const aiEnded = sse.events.find((e) => e.type === 'run.ended' && e.run_id === aiRun.run_id);
    const aiToolStart = sse.events.find((e) => e.type === 'tool.started' && e.name === 'bash');
    const aiToolEnd = sse.events.find((e) => e.type === 'tool.ended' && e.name === 'bash');
    const aiAssistantText = sse.events
      .filter((e) => e.type === 'message.completed' && e.role === 'assistant' && e.run_id === aiRun.run_id)
      .flatMap((e) => e.blocks ?? [])
      .filter((b) => b?.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    const aiFile = path.join(fs.realpathSync(aiWs), 'bash-ai.txt');
    check(
      'bash-ai-faux-tool-and-stream',
      aiEnded?.status === 'completed' &&
        Boolean(aiToolStart) &&
        aiToolStart.args_summary?.includes('bash-ai.txt') &&
        aiToolEnd?.status === 'ok' &&
        aiToolEnd.result_summary?.includes('BASH_FAUX_OUT') &&
        aiAssistantText.includes('BASH_FAUX_OUT') &&
        aiAssistantText.includes('BASH_FAUX_ERR') &&
        aiAssistantText.includes('"exit_code":0') &&
        fs.existsSync(aiFile) &&
        fs.readFileSync(aiFile, 'utf8') === 'BASH_FAUX_FILE',
      `status=${aiEnded?.status} started=${Boolean(aiToolStart)} ended=${aiToolEnd?.status} file=${fs.existsSync(aiFile)}`,
    );

    // ---------- run.cancel kills a running bash process group ----------
    const cancelStartIndex = sse.events.length;
    const aiCancelRun = await C.ok('chat.run', { message: 'BASH_CANCEL_CHECK' });
    const cancelStarted = await waitFor(
      () => sse.events.slice(cancelStartIndex).some((e) => e.type === 'tool.started' && e.name === 'bash'),
      5000,
      20,
    );
    const runMarker = 'sleep 31.737';
    const running = await waitFor(() => procExists(runMarker), 5000, 20);
    await C.ok('run.cancel', { run_id: aiCancelRun.run_id });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === aiCancelRun.run_id),
      5000,
      20,
    );
    await sleep(150);
    const aiCancelEnded = sse.events.find((e) => e.type === 'run.ended' && e.run_id === aiCancelRun.run_id);
    check(
      'bash-run-cancel-kills-group',
      Boolean(cancelStarted) &&
        Boolean(running) &&
        aiCancelEnded?.status === 'cancelled' &&
        !procExists(runMarker),
      `started=${Boolean(cancelStarted)} running=${Boolean(running)} status=${aiCancelEnded?.status} leftover=${procExists(runMarker)}`,
    );
  } finally {
    sse?.close();
    if (sidecar) await sidecar.stop().catch(() => {});
    host.shutdown();
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (process.env.BASH_KEEP === '1') console.log(`INFO kept bash-test temp dir: ${rootDir}`);
    else fs.rmSync(rootDir, { recursive: true, force: true });
  }

  const skipSummary = skipped.length
    ? ` skipped=${skipped.length} (${skipped.map((entry) => entry.name).join(', ')})`
    : '';
  console.log(`\n${failures.length === 0 ? 'BASH TEST OK' : 'BASH TEST FAILED'} — failures=${failures.length}${skipSummary}`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`FAIL bash-test crashed — ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
