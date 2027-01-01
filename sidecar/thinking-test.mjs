#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigStore, THINKING_LEVELS } from './host/config.mjs';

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

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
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
      if (process.env.THINK_DEBUG) process.stderr.write(chunk);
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

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function reasoningOf(trace, userText) {
  return trace.filter((entry) => entry.userText === userText).map((entry) => entry.reasoning);
}

async function runChat(C, sse, params, label) {
  const started = await C.ok('chat.run', params);
  await waitFor(
    () => sse.events.some((event) => event.type === 'run.ended' && event.run_id === started.run_id),
    10000,
    label,
  );
  return started;
}

async function configUnitChecks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-thinking-cfg-'));
  try {
    const store = new ConfigStore(dir);
    const initial = store.load();
    const invalidErrors = [];
    for (const bad of ['ultra', 'HIGH', 5, null, {}]) {
      try {
        store.update({ thinking_level: bad });
        invalidErrors.push('E_NONE');
      } catch (e) {
        invalidErrors.push(e?.code ?? 'E_UNKNOWN');
      }
    }
    check(
      'config-thinking-default-invalid',
      initial.thinking_level === 'medium' && invalidErrors.every((code) => code === 'E_INVALID_ARG'),
      `default=${initial.thinking_level} invalid=${invalidErrors.join(',')}`,
    );

    const accepted = [];
    for (const level of THINKING_LEVELS) {
      const updated = store.update({ thinking_level: level });
      const reloaded = new ConfigStore(dir).load();
      accepted.push(updated.thinking_level === level && reloaded.thinking_level === level ? level : `bad:${level}`);
    }
    check(
      'config-thinking-allowed-persisted',
      accepted.length === THINKING_LEVELS.length && accepted.every((level) => THINKING_LEVELS.includes(level)),
      `levels=${accepted.join(',')}`,
    );

    const missingPath = path.join(dir, 'config.json');
    fs.writeFileSync(missingPath, JSON.stringify({ theme: 'mocha' }), 'utf8');
    const missing = new ConfigStore(dir).load();
    fs.writeFileSync(missingPath, JSON.stringify({ thinking_level: 'bogus' }), 'utf8');
    const invalid = new ConfigStore(dir).load();
    check(
      'config-thinking-load-fallback',
      missing.thinking_level === 'medium' && invalid.thinking_level === 'medium',
      `missing=${missing.thinking_level} invalid=${invalid.thinking_level}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await configUnitChecks();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-thinking-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  const tracePath = path.join(rootDir, 'chat-trace.jsonl');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');

  let sidecar = null;
  let sse = null;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath });
    const C = client(sidecar.port, sidecar.token);
    sse = openSse(sidecar.port, sidecar.token);
    await waitFor(() => sse.events.some((event) => event.type === 'hello'), 5000, 'SSE hello');

    const cfg0 = await C.ok('config.get', {});
    const badValues = ['ultra', 'HIGH', 5, null];
    const badCodes = [];
    for (const bad of badValues) {
      const e = await C.err('config.update', { thinking_level: bad });
      badCodes.push(e.code);
    }
    const cfgAfterBad = await C.ok('config.get', {});
    check(
      'rpc-config-thinking-validation',
      cfg0.thinking_level === 'medium' &&
        badCodes.every((code) => code === 'E_INVALID_ARG') &&
        cfgAfterBad.thinking_level === 'medium',
      `default=${cfg0.thinking_level} bad=${badCodes.join(',')} after=${cfgAfterBad.thinking_level}`,
    );

    await C.ok('workspace.use', { path: ws, confirm: true });
    await C.ok('config.update', { provider: 'faux', model: 'faux-1', thinking_level: 'high' });
    const cfgHigh = await C.ok('config.get', {});
    const diskHigh = JSON.parse(fs.readFileSync(path.join(appdata, 'config.json'), 'utf8'));
    check(
      'rpc-config-thinking-persist',
      cfgHigh.thinking_level === 'high' && diskHigh.thinking_level === 'high',
      `get=${cfgHigh.thinking_level} disk=${diskHigh.thinking_level}`,
    );

    // Root session created with config value.
    const run1 = await runChat(C, sse, { message: 'THINK_PARENT_1' }, 'THINK_PARENT_1 run.ended');
    const trace1 = readTrace(tracePath);
    const r1 = reasoningOf(trace1, 'THINK_PARENT_1');
    check(
      'root-session-thinking-level',
      r1.length > 0 && r1.every((value) => value === 'high') && run1.conversation_id !== undefined,
      `reasoning=${r1.join(',')} conversation=${run1.conversation_id}`,
    );

    // Existing session picks up config change on the next run.
    await C.ok('config.update', { thinking_level: 'low' });
    await runChat(C, sse, { message: 'THINK_PARENT_2' }, 'THINK_PARENT_2 run.ended');
    const r2 = reasoningOf(readTrace(tracePath), 'THINK_PARENT_2');
    check(
      'existing-session-next-run-thinking-level',
      r2.length > 0 && r2.every((value) => value === 'low'),
      `reasoning=${r2.join(',')}`,
    );

    // New session uses current config at creation and run.
    await C.ok('config.update', { thinking_level: 'xhigh' });
    const created = await C.ok('chat.sessions.create', {});
    const newSession = created.sessions[created.sessions.length - 1];
    await runChat(
      C,
      sse,
      { message: 'THINK_PARENT_3', conversation_id: newSession.conversation_id },
      'THINK_PARENT_3 run.ended',
    );
    const r3 = reasoningOf(readTrace(tracePath), 'THINK_PARENT_3');
    check(
      'new-session-thinking-level',
      r3.length > 0 && r3.every((value) => value === 'xhigh'),
      `reasoning=${r3.join(',')} conversation=${newSession.conversation_id}`,
    );

    // Subagent configure explicitly inherits current config value.
    await C.ok('config.update', { thinking_level: 'max' });
    await runChat(C, sse, { message: 'THINK_SUBAGENT' }, 'THINK_SUBAGENT run.ended');
    const traceSub = readTrace(tracePath);
    const rParent = reasoningOf(traceSub, 'THINK_SUBAGENT');
    const rChild = reasoningOf(traceSub, 'THINK_CHILD');
    check(
      'subagent-thinking-level',
      rParent.length > 0 &&
        rParent.every((value) => value === 'max') &&
        rChild.length > 0 &&
        rChild.every((value) => value === 'max'),
      `parent=${rParent.join(',')} child=${rChild.join(',')}`,
    );

    // Config persists across sidecar restart.
    await sidecar.stop();
    sse.close();
    sse = null;
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath });
    const C2 = client(sidecar.port, sidecar.token);
    const cfgRestart = await C2.ok('config.get', {});
    check(
      'thinking-level-restart-persist',
      cfgRestart.thinking_level === 'max',
      `value=${cfgRestart.thinking_level}`,
    );
  } finally {
    if (sse) sse.close();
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
  console.log('\nAll thinking level checks passed.');
}

await main();
