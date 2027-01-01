#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanAutoTitle } from './pi-adapter/chat-session.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const STRIP_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
const AUTO_PROMPT_PREFIX = '你是会话标题生成器';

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
    await sleep(25);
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
      if (process.env.SESSION_NAMES_DEBUG) process.stderr.write(chunk);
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

function unitChecks() {
  check(
    'clean-auto-title-sanitize',
    cleanAutoTitle(' 「自动标题测试」。 ') === '自动标题测试' &&
      cleanAutoTitle('标题：线性代数复习\n补充说明') === '线性代数复习 补充说明' &&
      cleanAutoTitle('" 导数与变化率 "') === '导数与变化率' &&
      cleanAutoTitle(null) === '' &&
      cleanAutoTitle('   ') === '',
    `sample=${JSON.stringify(cleanAutoTitle(' 「自动标题测试」。 '))}`,
  );
  const long = cleanAutoTitle('长'.repeat(120));
  check('clean-auto-title-max80', Array.from(long).length === 80, `len=${Array.from(long).length}`);
}

async function main() {
  unitChecks();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-session-names-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  const tracePath = path.join(rootDir, 'chat-trace.jsonl');
  for (const d of ['math', 'bio', 'chem']) fs.mkdirSync(path.join(ws, d), { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');

  const readTrace = () => {
    if (!fs.existsSync(tracePath)) return [];
    return fs
      .readFileSync(tracePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  const namingCalls = () => readTrace().filter((entry) => String(entry.userText ?? '').startsWith(AUTO_PROMPT_PREFIX)).length;

  let sidecar = null;
  let sse = null;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath });
    const C = client(sidecar.port, sidecar.token);
    sse = openSse(sidecar.port, sidecar.token);
    await waitFor(() => sse.events.some((event) => event.type === 'hello'), 5000, 'SSE hello');
    await C.ok('workspace.use', { path: ws, confirm: true });
    await C.ok('config.update', { provider: 'faux', model: 'faux-1' });

    const runChat = async (params, label) => {
      const before = sse.events.length;
      const started = await C.ok('chat.run', params);
      await waitFor(
        () => sse.events.some((event) => event.type === 'run.ended' && event.run_id === started.run_id),
        10000,
        label,
      );
      return { started, before };
    };
    const findSession = (list, id) => list.sessions.find((s) => s.conversation_id === id);

    // ---------- default title rule ----------
    const rootList0 = await C.ok('chat.sessions.list', {});
    const rootConv = rootList0.active_conversation_id;
    const rootSession0 = findSession(rootList0, rootConv);
    const rootCreated = await C.ok('chat.sessions.create', {});
    const rootNewId = rootCreated.active_conversation_id;
    const rootNewSession = findSession(rootCreated, rootNewId);
    check(
      'default-title-source',
      rootList0.sessions.length === 1 &&
        rootSession0?.title === '默认会话' &&
        rootSession0?.title_source === 'default' &&
        rootNewSession?.title === '会话 2' &&
        rootNewSession?.title_source === 'default',
      `root=${rootSession0?.title}/${rootSession0?.title_source} new=${rootNewSession?.title}/${rootNewSession?.title_source}`,
    );

    // ---------- RPC rename validation + user source ----------
    const renameEmpty = await C.err('chat.sessions.rename', { conversation_id: rootNewId, title: '   ' });
    const renameLong = await C.err('chat.sessions.rename', { conversation_id: rootNewId, title: '长'.repeat(81) });
    const renameMissing = await C.err('chat.sessions.rename', { conversation_id: 'missing-conv', title: '新标题' });
    const renameUserId = rootNewId;
    const renameUser = await C.ok('chat.sessions.rename', { conversation_id: renameUserId, title: '用户标题' });
    const renamedUserSession = findSession(renameUser, renameUserId);
    const renameEvent = await waitFor(
      () => sse.events.find((e) => e.type === 'chat.session.renamed' && e.conversation_id === renameUserId),
      2000,
      'user rename SSE event',
    );
    check(
      'rpc-rename-validation-and-source',
      renameEmpty.code === 'E_INVALID_ARG' &&
        renameLong.code === 'E_INVALID_ARG' &&
        renameMissing.code === 'E_NOT_FOUND' &&
        renamedUserSession?.title === '用户标题' &&
        renamedUserSession?.title_source === 'user' &&
        renameEvent?.title === '用户标题' &&
        renameEvent?.title_source === 'user',
      `errors=${renameEmpty.code}/${renameLong.code}/${renameMissing.code} title=${renamedUserSession?.title}/${renamedUserSession?.title_source}`,
    );

    // ---------- auto naming after first completed exchange ----------
    const namingBefore = namingCalls();
    const autoRun = await runChat({ message: 'AUTO_NAMING_FIRST', conversation_id: rootConv }, 'auto naming run');
    const autoList = await waitFor(async () => {
      const list = await C.ok('chat.sessions.list', {});
      const s = findSession(list, rootConv);
      return s?.title === '自动标题测试' ? list : null;
    }, 5000, 'auto title applied');
    const autoSession = findSession(autoList, rootConv);
    const autoEvent = await waitFor(
      () => sse.events.find((e) => e.type === 'chat.session.renamed' && e.conversation_id === rootConv && e.title === '自动标题测试'),
      2000,
      'auto rename SSE event',
    );
    check(
      'auto-name-after-first-run',
      autoSession?.title === '自动标题测试' &&
        autoSession?.title_source === 'auto' &&
        autoEvent?.title_source === 'auto' &&
        namingCalls() === namingBefore + 1 &&
        sse.events.some((e) => e.type === 'run.ended' && e.run_id === autoRun.started.run_id),
      `title=${autoSession?.title}/${autoSession?.title_source} namingCalls=${namingCalls() - namingBefore}`,
    );

    // Second run does not attempt naming again.
    await runChat({ message: 'AUTO_NAMING_SECOND', conversation_id: rootConv }, 'second run');
    await sleep(350);
    const afterSecond = findSession(await C.ok('chat.sessions.list', {}), rootConv);
    check(
      'auto-name-once-only',
      afterSecond?.title === '自动标题测试' &&
        afterSecond?.title_source === 'auto' &&
        namingCalls() === namingBefore + 1,
      `title=${afterSecond?.title}/${afterSecond?.title_source} namingCalls=${namingCalls() - namingBefore}`,
    );

    // Empty/failed auto title is silent, keeps default title, and is not retried.
    const emptyCreated = await C.ok('chat.sessions.create', {});
    const emptyConv = emptyCreated.active_conversation_id;
    const emptyBefore = namingCalls();
    await runChat({ message: 'AUTO_NAMING_EMPTY_TITLE', conversation_id: emptyConv }, 'empty auto title run');
    await sleep(400);
    const emptyAfter = findSession(await C.ok('chat.sessions.list', {}), emptyConv);
    await runChat({ message: 'AUTO_NAMING_EMPTY_FOLLOWUP', conversation_id: emptyConv }, 'empty auto title followup');
    await sleep(350);
    const emptyAfterFollowup = findSession(await C.ok('chat.sessions.list', {}), emptyConv);
    check(
      'auto-name-failure-silent-once',
      emptyAfter?.title === '会话 3' &&
        emptyAfter?.title_source === 'default' &&
        namingCalls() === emptyBefore + 1 &&
        emptyAfterFollowup?.title === '会话 3' &&
        emptyAfterFollowup?.title_source === 'default' &&
        namingCalls() === emptyBefore + 1,
      `title=${emptyAfterFollowup?.title}/${emptyAfterFollowup?.title_source} namingCalls=${namingCalls() - emptyBefore}`,
    );

    // User rename of auto-titled session switches source to user and stays.
    const userOverride = await C.ok('chat.sessions.rename', { conversation_id: rootConv, title: '用户覆盖标题' });
    const overrideSession = findSession(userOverride, rootConv);
    check(
      'user-rename-overrides-auto',
      overrideSession?.title === '用户覆盖标题' && overrideSession?.title_source === 'user',
      `title=${overrideSession?.title}/${overrideSession?.title_source}`,
    );

    // ---------- user rename prevents auto naming even for default-looking titles ----------
    const mathCreated = await C.ok('chat.sessions.create', { subject: 'math' });
    const mathConv = mathCreated.active_conversation_id;
    const mathUserRename = await C.ok('chat.sessions.rename', { conversation_id: mathConv, title: '会话 1' });
    const mathBefore = namingCalls();
    await runChat({ message: 'USER_NAMED_RUN', subject: 'math', conversation_id: mathConv }, 'user-named run');
    await sleep(400);
    const mathAfter = findSession(await C.ok('chat.sessions.list', { subject: 'math' }), mathConv);
    check(
      'user-source-not-overwritten',
      findSession(mathUserRename, mathConv)?.title_source === 'user' &&
        mathAfter?.title === '会话 1' &&
        mathAfter?.title_source === 'user' &&
        namingCalls() === mathBefore,
      `title=${mathAfter?.title}/${mathAfter?.title_source} namingCalls=${namingCalls() - mathBefore}`,
    );

    // ---------- chat_rename tool: main conversation succeeds ----------
    const bioCreated = await C.ok('chat.sessions.create', { subject: 'bio' });
    const bioConv = bioCreated.active_conversation_id;
    const bioRun = await runChat(
      { message: 'RENAME_AGENT|生物主题', subject: 'bio', conversation_id: bioConv },
      'agent rename run',
    );
    const bioList = await waitFor(async () => {
      const list = await C.ok('chat.sessions.list', { subject: 'bio' });
      const s = findSession(list, bioConv);
      return s?.title === '生物主题' ? list : null;
    }, 5000, 'agent title applied');
    const bioSession = findSession(bioList, bioConv);
    const bioToolEnd = sse.events.find(
      (e) => e.run_id === bioRun.started.run_id && e.type === 'tool.ended' && e.name === 'chat_rename',
    );
    check(
      'chat-rename-tool-main-success',
      bioSession?.title === '生物主题' &&
        bioSession?.title_source === 'agent' &&
        bioToolEnd?.status === 'ok' &&
        String(bioToolEnd?.result_summary ?? '').includes('"ok":true') &&
        String(bioToolEnd?.result_summary ?? '').includes('"title_source":"agent"'),
      `title=${bioSession?.title}/${bioSession?.title_source} tool=${bioToolEnd?.status} ${bioToolEnd?.result_summary ?? ''}`,
    );

    // agent title is not auto-overwritten by later runs.
    const namingBeforeAgent = namingCalls();
    await runChat({ message: 'BIO_FOLLOWUP', subject: 'bio', conversation_id: bioConv }, 'bio followup');
    await sleep(400);
    const bioAfter = findSession(await C.ok('chat.sessions.list', { subject: 'bio' }), bioConv);
    check(
      'agent-source-not-overwritten',
      bioAfter?.title === '生物主题' &&
        bioAfter?.title_source === 'agent' &&
        namingCalls() === namingBeforeAgent,
      `title=${bioAfter?.title}/${bioAfter?.title_source} namingCalls=${namingCalls() - namingBeforeAgent}`,
    );

    // invalid tool args are rejected without changing the title.
    const emptyRun = await runChat(
      { message: 'RENAME_AGENT_EMPTY', subject: 'bio', conversation_id: bioConv },
      'empty title run',
    );
    await sleep(100);
    const longRun = await runChat(
      { message: 'RENAME_AGENT_LONG', subject: 'bio', conversation_id: bioConv },
      'long title run',
    );
    await sleep(100);
    const emptyTool = sse.events.find(
      (e) => e.run_id === emptyRun.started.run_id && e.type === 'tool.ended' && e.name === 'chat_rename',
    );
    const longTool = sse.events.find(
      (e) => e.run_id === longRun.started.run_id && e.type === 'tool.ended' && e.name === 'chat_rename',
    );
    const bioAfterInvalid = findSession(await C.ok('chat.sessions.list', { subject: 'bio' }), bioConv);
    check(
      'chat-rename-tool-validation',
      emptyTool?.status === 'error' &&
        String(emptyTool?.error ?? '').includes('E_INVALID_ARG') &&
        longTool?.status === 'error' &&
        String(longTool?.error ?? '').includes('E_INVALID_ARG') &&
        bioAfterInvalid?.title === '生物主题' &&
        bioAfterInvalid?.title_source === 'agent',
      `empty=${emptyTool?.error ?? ''} long=${longTool?.error ?? ''}`,
    );

    // ---------- chat_rename tool: subagent is rejected ----------
    const chemCreated = await C.ok('chat.sessions.create', { subject: 'chem' });
    const chemConv = chemCreated.active_conversation_id;
    await C.ok('chat.sessions.rename', { conversation_id: chemConv, title: '化学标题' });
    const subRun = await runChat(
      { message: 'RENAME_SUBAGENT', subject: 'chem', conversation_id: chemConv },
      'subagent rename run',
    );
    const chemAfterSub = findSession(await C.ok('chat.sessions.list', { subject: 'chem' }), chemConv);
    const subAssistant = sse.events
      .filter((e) => e.run_id === subRun.started.run_id && e.type === 'message.completed' && e.role === 'assistant')
      .map((e) => (e.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join(''))
      .join('\n');
    check(
      'chat-rename-tool-subagent-rejected',
      subAssistant.includes('E_INVALID_ARG') &&
        subAssistant.includes('only available in the main chat conversation') &&
        chemAfterSub?.title === '化学标题' &&
        chemAfterSub?.title_source === 'user',
      `assistantHasError=${subAssistant.includes('only available in the main chat conversation')} title=${chemAfterSub?.title}/${chemAfterSub?.title_source}`,
    );

    // ---------- legacy data compat + restart persistence ----------
    await sidecar.stop();
    sse.close();
    sse = null;
    const metaFile = path.join(ws, '.sparkel', 'chat-sessions.json');
    const disk = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const findDisk = (id) => {
      for (const bucket of Object.values(disk.subjects)) {
        const rec = bucket.conversations.find((c) => c.conversation_id === id);
        if (rec) return rec;
      }
      return null;
    };
    // Legacy records without title_source: default-looking title and custom title.
    const diskMath = findDisk(mathConv);
    const diskRootNew = findDisk(renameUserId);
    delete diskMath.title_source;
    delete diskRootNew.title_source;
    fs.writeFileSync(metaFile, JSON.stringify(disk, null, 2), 'utf8');

    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath });
    const C2 = client(sidecar.port, sidecar.token);
    const sse2 = openSse(sidecar.port, sidecar.token);
    sse = sse2;
    await waitFor(() => sse2.events.some((event) => event.type === 'hello'), 5000, 'SSE hello 2');
    const legacyList = await C2.ok('chat.sessions.list', {});
    const legacyMath = (await C2.ok('chat.sessions.list', { subject: 'math' })).sessions.find((s) => s.conversation_id === mathConv);
    const legacyRootNew = legacyList.sessions.find((s) => s.conversation_id === renameUserId);
    const restartedRoot = legacyList.sessions.find((s) => s.conversation_id === rootConv);
    const restartedBio = findSession(await C2.ok('chat.sessions.list', { subject: 'bio' }), bioConv);
    const restartedChem = findSession(await C2.ok('chat.sessions.list', { subject: 'chem' }), chemConv);
    check(
      'legacy-missing-source-default',
      legacyMath?.title === '会话 1' &&
        legacyMath?.title_source === 'default' &&
        legacyRootNew?.title === '用户标题' &&
        legacyRootNew?.title_source === 'default',
      `math=${legacyMath?.title}/${legacyMath?.title_source} new=${legacyRootNew?.title}/${legacyRootNew?.title_source}`,
    );
    check(
      'restart-persists-title-source',
      restartedRoot?.title === '用户覆盖标题' &&
        restartedRoot?.title_source === 'user' &&
        restartedBio?.title === '生物主题' &&
        restartedBio?.title_source === 'agent' &&
        restartedChem?.title === '化学标题' &&
        restartedChem?.title_source === 'user',
      `root=${restartedRoot?.title}/${restartedRoot?.title_source} bio=${restartedBio?.title}/${restartedBio?.title_source} chem=${restartedChem?.title}/${restartedChem?.title_source}`,
    );

    // Legacy custom title (missing source, not a default pattern) must not be auto-overwritten.
    const beforeLegacyCustom = namingCalls();
    const legacyCustomRun = await C2.ok('chat.run', { message: 'LEGACY_CUSTOM_RUN', conversation_id: renameUserId });
    await waitFor(
      () => sse2.events.some((e) => e.type === 'run.ended' && e.run_id === legacyCustomRun.run_id),
      10000,
      'legacy custom run ended',
    );
    await sleep(350);
    const legacyCustomAfter = (await C2.ok('chat.sessions.list', {})).sessions.find((s) => s.conversation_id === renameUserId);
    check(
      'legacy-custom-title-preserved',
      legacyCustomAfter?.title === '用户标题' &&
        legacyCustomAfter?.title_source === 'default' &&
        namingCalls() === beforeLegacyCustom,
      `title=${legacyCustomAfter?.title}/${legacyCustomAfter?.title_source} namingCalls=${namingCalls() - beforeLegacyCustom}`,
    );

    // Legacy default-looking title is auto named after a completed run.
    const beforeLegacyAuto = namingCalls();
    const legacyAutoRun = await C2.ok('chat.run', { subject: 'math', message: 'LEGACY_AUTO_RUN', conversation_id: mathConv });
    await waitFor(
      () => sse2.events.some((e) => e.type === 'run.ended' && e.run_id === legacyAutoRun.run_id),
      10000,
      'legacy auto run ended',
    );
    const legacyMathAfter = await waitFor(async () => {
      const list = await C2.ok('chat.sessions.list', { subject: 'math' });
      const s = list.sessions.find((x) => x.conversation_id === mathConv);
      return s?.title === '自动标题测试' ? s : null;
    }, 5000, 'legacy auto title applied');
    check(
      'legacy-default-title-auto-named',
      legacyMathAfter?.title_source === 'auto' && namingCalls() === beforeLegacyAuto + 1,
      `title=${legacyMathAfter?.title}/${legacyMathAfter?.title_source} namingCalls=${namingCalls() - beforeLegacyAuto}`,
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
  console.log('\nAll session names checks passed.');
}

await main();
