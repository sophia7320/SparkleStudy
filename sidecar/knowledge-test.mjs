#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt } from './host/prompt.mjs';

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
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
      if (process.env.KNOWLEDGE_DEBUG) process.stderr.write(chunk);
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
              // ignore malformed SSE frames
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

const MATH_LINES = [
  JSON.stringify({
    id: 'k1',
    statement: '导数是瞬时变化率',
    detail: 'math/notes/derivative.md',
    panel: 'math/derivative.html',
    tags: ['微积分', '导数'],
    links: [
      { to: 'k2', type: 'related', label: '相关' },
      { to: 'ghost', type: 'prereq' },
    ],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
  }),
  JSON.stringify({ id: 'k2', statement: '极限描述趋近行为', tags: ['微积分'], links: [{ to: 'k1', type: 'contrast' }] }),
  JSON.stringify({ id: 'k3', statement: '孤立知识点', tags: ['x', 1, 'x', ' ', 'y'] }),
  JSON.stringify({ id: 'k1', statement: '重复 id 应跳过' }),
  JSON.stringify({ id: 'k4' }),
  JSON.stringify({ statement: '无 id' }),
  '{broken json',
  'null',
  '"just a string"',
  '',
  JSON.stringify({
    id: 'k5',
    statement: '越界路径与无效链接被忽略',
    detail: '../outside.md',
    panel: '/etc/passwd',
    links: [{ to: '' }, 'bad', { type: 'x' }],
  }),
  JSON.stringify({ id: 'k6', statement: '解释文件不存在', detail: 'math/notes/missing.md' }),
  JSON.stringify({ id: 'k7', statement: '面板文件不存在', panel: 'math/nope.html' }),
  JSON.stringify({
    id: 'k8',
    statement: '保留目录与非 html 面板被忽略',
    detail: 'math/.sparkel/secret.md',
    panel: 'math/notes/a.txt',
  }),
];

const HIER_LINES = [
  JSON.stringify({ id: 'h1', statement: '函数总述', path: ['函数'] }),
  JSON.stringify({ id: 'h2', statement: '二次函数顶点', path: ['函数', '二次函数'] }),
  JSON.stringify({ id: 'h3', statement: '配方法', parent: 'h2' }),
  JSON.stringify({ id: 'h4', statement: '跨路径子知识点', path: ['代数', '技巧'], parent: 'h2' }),
  JSON.stringify({ id: 'h5', statement: '悬空父级', parent: 'nope' }),
  JSON.stringify({ id: 'h6', statement: '自引用', parent: 'h6' }),
  JSON.stringify({ id: 'c1', statement: '环一', parent: 'c2' }),
  JSON.stringify({ id: 'c2', statement: '环二', parent: 'c1' }),
  JSON.stringify({ id: 'c3', statement: '指向环', parent: 'c1' }),
  JSON.stringify({ id: 'p1', statement: 'path 类型错', path: '函数' }),
  JSON.stringify({ id: 'p2', statement: 'path 空段', path: ['函数', '  '] }),
  JSON.stringify({ id: 'p3', statement: 'path 段超长', path: ['x'.repeat(65)] }),
  JSON.stringify({ id: 'p4', statement: 'path 段数超限', path: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }),
  JSON.stringify({ id: 'p5', statement: 'path 非字符串段', path: ['a', 3] }),
  JSON.stringify({ id: 'p6', statement: 'path 段边界合法', path: [`  ${'b'.repeat(64)}  `, ' y '] }),
  JSON.stringify({ id: 'p7', statement: 'parent 类型错', parent: 5 }),
  JSON.stringify({ id: 'p8', statement: 'parent 空串', parent: '   ' }),
  JSON.stringify({ id: 'p9', statement: '旧数据无层级' }),
  JSON.stringify({ id: 'p10', statement: '空 path 数组', path: [] }),
  JSON.stringify({ id: 'p11', statement: 'parent 首尾空白', parent: ' h2 ' }),
  JSON.stringify({ id: 'p12', statement: 'path 八段合法', path: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8'] }),
];

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-knowledge-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  const tracePath = path.join(rootDir, 'trace.jsonl');
  const env = { SPARKEL_APPDATA: appdata, MVP1_TRACE: tracePath };

  for (const d of ['math/notes', 'bio', 'chem', 'hier']) fs.mkdirSync(path.join(ws, d), { recursive: true });
  fs.writeFileSync(path.join(ws, 'math', 'KNOWLEDGE.jsonl'), `${MATH_LINES.join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'notes', 'derivative.md'), '# 导数\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'math', 'derivative.html'), '<!doctype html><html><body>derivative</body></html>', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'KNOWLEDGE.jsonl'),
    `${JSON.stringify({
      id: 'root1',
      statement: '根科目知识点',
      links: [{ to: 'root-ghost' }],
      tags: [123, 'root-tag'],
    })}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(ws, 'hier', 'KNOWLEDGE.jsonl'), `${HIER_LINES.join('\n')}\n`, 'utf8');
  fs.writeFileSync(
    path.join(ws, 'bio', 'KNOWLEDGE.jsonl'),
    `${JSON.stringify({ id: 'b1', statement: '生物知识点', links: [{ to: 'b2', type: 'part_of' }] })}\n{bad line\n`,
    'utf8',
  );

  let sidecar = await startSidecar(env);
  let A = client(sidecar.port, sidecar.token);
  let sse = openSse(sidecar.port, sidecar.token);
  let exitCode = 0;
  try {
    await A.ok('workspace.use', { path: ws, confirm: true });
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000, 'SSE hello');

    // ---------- knowledge.list: subject ----------
    const math = await A.ok('knowledge.list', { subject: 'math' });
    const byId = Object.fromEntries(math.items.map((item) => [item.id, item]));
    const k1 = byId.k1;
    const k2 = byId.k2;
    const k3 = byId.k3;
    const k5 = byId.k5;
    const k6 = byId.k6;
    const k7 = byId.k7;
    const k8 = byId.k8;
    check(
      'knowledge-list-basic',
      math.subject === 'math' &&
        math.file === 'math/KNOWLEDGE.jsonl' &&
        math.exists === true &&
        math.items.length === 7 &&
        math.items.map((i) => i.id).join(',') === 'k1,k2,k3,k5,k6,k7,k8' &&
        math.skipped === 6 &&
        math.invalid_paths === 4 &&
        math.invalid_links === 3 &&
        math.invalid_hierarchy === 0 &&
        k1.path.length === 0 &&
        k1.parent === null &&
        k1.hierarchy_warnings.length === 0 &&
        k3.path.length === 0 &&
        k3.parent === null,
      `items=${math.items.map((i) => i.id).join(',')} skipped=${math.skipped} invalidPaths=${math.invalid_paths} invalidLinks=${math.invalid_links}`,
    );

    check(
      'knowledge-exists-flags',
      k1.detail === 'math/notes/derivative.md' &&
        k1.panel === 'math/derivative.html' &&
        k1.detail_exists === true &&
        k1.panel_exists === true &&
        k6.detail === 'math/notes/missing.md' &&
        k6.detail_exists === false &&
        k7.panel === 'math/nope.html' &&
        k7.panel_exists === false &&
        k6.panel === null &&
        k7.detail === null &&
        k6.tags.length === 0,
      `k1=${k1.detail_exists}/${k1.panel_exists} k6=${k6.detail_exists} k7=${k7.panel_exists}`,
    );

    check(
      'knowledge-path-validation',
      k5.detail === null &&
        k5.panel === null &&
        k8.detail === null &&
        k8.panel === null &&
        k1.created_at === '2026-01-01T00:00:00Z' &&
        k1.updated_at === '2026-01-02T00:00:00Z' &&
        k3.created_at === null &&
        k1.tags.join(',') === '微积分,导数' &&
        k3.tags.join(',') === 'x,y',
      `k5=${JSON.stringify([k5.detail, k5.panel])} k8=${JSON.stringify([k8.detail, k8.panel])} k3tags=${k3.tags.join(',')}`,
    );

    check(
      'knowledge-links-backlinks',
      k1.links.length === 2 &&
        k1.links[0].to === 'k2' &&
        k1.links[0].type === 'related' &&
        k1.links[0].label === '相关' &&
        !k1.links[0].unresolved &&
        k1.links[1].to === 'ghost' &&
        k1.links[1].unresolved === true &&
        k2.links.length === 1 &&
        k2.links[0].to === 'k1' &&
        !k2.links[0].unresolved &&
        k1.backlinks.length === 1 &&
        k1.backlinks[0].from === 'k2' &&
        k1.backlinks[0].type === 'contrast' &&
        k2.backlinks.length === 1 &&
        k2.backlinks[0].from === 'k1' &&
        k2.backlinks[0].type === 'related' &&
        k2.backlinks[0].label === '相关' &&
        k3.links.length === 0 &&
        k3.backlinks.length === 0 &&
        k5.links.length === 0,
      `k1links=${k1.links.length} k1backs=${k1.backlinks.length} k2backs=${k2.backlinks.length}`,
    );

    // ---------- hierarchy fields: path / parent ----------
    const hier = await A.ok('knowledge.list', { subject: 'hier' });
    const hById = Object.fromEntries(hier.items.map((item) => [item.id, item]));
    const low = (id) => (hById[id]?.hierarchy_warnings ?? []).join(',');
    check(
      'knowledge-hierarchy-valid',
      hier.items.length === 21 &&
        hier.skipped === 0 &&
        hier.invalid_paths === 0 &&
        hier.invalid_links === 0 &&
        hier.invalid_hierarchy === 11 &&
        hById.h1.path.join('|') === '函数' &&
        hById.h1.parent === null &&
        hById.h2.path.join('|') === '函数|二次函数' &&
        hById.h3.path.length === 0 &&
        hById.h3.parent === 'h2' &&
        low('h3') === '' &&
        hById.h4.path.join('|') === '代数|技巧' &&
        hById.h4.parent === 'h2' &&
        hById.p6.path[0] === 'b'.repeat(64) &&
        hById.p6.path[1] === 'y' &&
        low('p6') === '' &&
        hById.p11.parent === 'h2' &&
        hById.p12.path.length === 8 &&
        low('p12') === '',
      `items=${hier.items.length} invalidHierarchy=${hier.invalid_hierarchy} h4=${JSON.stringify([hById.h4.path, hById.h4.parent])}`,
    );
    check(
      'knowledge-hierarchy-downgrade',
      hById.h5.parent === null &&
        low('h5') === 'parent_missing' &&
        hById.h6.parent === null &&
        low('h6') === 'parent_self' &&
        hById.c1.parent === null &&
        low('c1') === 'parent_cycle' &&
        hById.c2.parent === null &&
        low('c2') === 'parent_cycle' &&
        hById.c3.parent === 'c1' &&
        low('c3') === '',
      `h5=${low('h5')} h6=${low('h6')} c1=${low('c1')} c2=${low('c2')} c3=${hById.c3.parent}/${low('c3')}`,
    );
    check(
      'knowledge-hierarchy-invalid-fields',
      hById.p1.path.length === 0 &&
        low('p1') === 'path_invalid' &&
        hById.p2.path.length === 0 &&
        low('p2') === 'path_invalid' &&
        hById.p3.path.length === 0 &&
        low('p3') === 'path_invalid' &&
        hById.p4.path.length === 0 &&
        low('p4') === 'path_invalid' &&
        hById.p5.path.length === 0 &&
        low('p5') === 'path_invalid' &&
        hById.p7.parent === null &&
        low('p7') === 'parent_invalid' &&
        hById.p8.parent === null &&
        low('p8') === 'parent_invalid' &&
        hById.p9.path.length === 0 &&
        hById.p9.parent === null &&
        low('p9') === '' &&
        hById.p10.path.length === 0 &&
        low('p10') === '',
      `p1=${low('p1')} p7=${low('p7')} p10=${low('p10')} parent=${hById.p10.parent}`,
    );

    // ---------- root subject + unknown/invalid subject ----------
    const rootList = await A.ok('knowledge.list', {});
    check(
      'knowledge-root-subject',
      rootList.subject === null &&
        rootList.file === 'KNOWLEDGE.jsonl' &&
        rootList.exists === true &&
        rootList.items.length === 1 &&
        rootList.items[0].id === 'root1' &&
        rootList.items[0].links[0].to === 'root-ghost' &&
        rootList.items[0].links[0].unresolved === true &&
        rootList.items[0].tags.join(',') === 'root-tag',
      `root=${rootList.items.length} links=${rootList.items[0]?.links?.[0]?.unresolved}`,
    );
    const unknown = await A.ok('knowledge.list', { subject: 'nosuch' });
    check(
      'knowledge-unknown-subject',
      unknown.subject === 'nosuch' &&
        unknown.file === 'nosuch/KNOWLEDGE.jsonl' &&
        unknown.exists === false &&
        unknown.items.length === 0 &&
        unknown.skipped === 0,
      JSON.stringify({ exists: unknown.exists, file: unknown.file }),
    );
    const badSubject1 = await A.err('knowledge.list', { subject: '../escape' });
    const badSubject2 = await A.err('knowledge.list', { subject: 'a/b' });
    const badSubject3 = await A.err('knowledge.list', { subject: 'math' + '/' + '..' });
    const badAll = await A.err('knowledge.list', { all: 'yes' });
    const writeRpc = await A.call('knowledge.write', { subject: 'math', item: {} });
    check(
      'knowledge-invalid-args',
      badSubject1.code === 'E_PATH_OUTSIDE' &&
        badSubject2.code === 'E_INVALID_ARG' &&
        badSubject3.code === 'E_INVALID_ARG' &&
        badAll.code === 'E_INVALID_ARG' &&
        writeRpc.ok === false &&
        /unknown rpc method/.test(writeRpc.error?.message ?? ''),
      `${badSubject1.code}/${badSubject2.code}/${badSubject3.code}/${badAll.code}/${writeRpc.error?.message}`,
    );

    // ---------- all groups ----------
    const all = await A.ok('knowledge.list', { all: true });
    check(
      'knowledge-all-groups',
      all.all === true &&
        all.groups.length === 4 &&
        all.groups.map((g) => g.subject === null ? 'root' : g.subject).join(',') === 'root,bio,hier,math' &&
        all.groups[0].items[0].id === 'root1' &&
        all.groups[1].items[0].id === 'b1' &&
        all.groups[1].items[0].links[0].unresolved === true &&
        all.groups[1].skipped === 1 &&
        all.groups[2].items.length === 21 &&
        all.groups[2].invalid_hierarchy === 11 &&
        all.groups[2].items.find((i) => i.id === 'h3').parent === 'h2' &&
        all.groups[3].items.length === 7 &&
        all.total === 30 &&
        all.skipped === 7 &&
        all.invalid_paths === 4 &&
        all.invalid_links === 3 &&
        all.invalid_hierarchy === 11 &&
        !all.groups.some((g) => g.subject === 'chem'),
      `groups=${all.groups.map((g) => g.subject ?? 'root').join(',')} total=${all.total} skipped=${all.skipped} invalidHierarchy=${all.invalid_hierarchy}`,
    );

    // ---------- system prompt convention ----------
    const promptMath = buildSystemPrompt(ws, 'math');
    const promptRoot = buildSystemPrompt(ws, null);
    check(
      'knowledge-system-prompt',
      promptMath.includes('知识点记录') &&
        promptMath.includes('KNOWLEDGE.jsonl') &&
        promptMath.includes('math/KNOWLEDGE.jsonl（已存在）') &&
        promptMath.includes('links') &&
        promptMath.includes('statement') &&
        promptMath.includes('unresolved') &&
        promptMath.includes('path') &&
        promptMath.includes('parent') &&
        promptMath.includes('层级') &&
        promptRoot.includes('当前知识点文件：KNOWLEDGE.jsonl（已存在）'),
      `len=${promptMath.length}`,
    );

    // ---------- session knowledge metadata ----------
    await A.ok('config.update', { provider: 'faux', model: 'faux-1' });
    const mathSessions0 = await A.ok('chat.sessions.list', { subject: 'math' });
    const created = await A.ok('chat.sessions.create', {
      subject: 'math',
      knowledge: { id: 'k1', statement: '导数是瞬时变化率' },
    });
    const knowledgeConv = created.active_conversation_id;
    const createdSession = created.sessions.find((s) => s.conversation_id === knowledgeConv);
    const badKnowledge1 = await A.err('chat.sessions.create', { subject: 'math', knowledge: { id: '', statement: 'x' } });
    const badKnowledge2 = await A.err('chat.sessions.create', { subject: 'math', knowledge: { id: 'k1' } });
    const badKnowledge3 = await A.err('chat.sessions.create', { subject: 'math', knowledge: 'k1' });
    const rootCreate = await A.ok('chat.sessions.create', {});
    const rootSession = rootCreate.sessions.find((s) => s.conversation_id === rootCreate.active_conversation_id);
    check(
      'chat-session-knowledge-create',
      created.sessions.length === mathSessions0.sessions.length + 1 &&
        createdSession?.knowledge?.id === 'k1' &&
        createdSession?.knowledge?.statement === '导数是瞬时变化率' &&
        badKnowledge1.code === 'E_INVALID_ARG' &&
        badKnowledge2.code === 'E_INVALID_ARG' &&
        badKnowledge3.code === 'E_INVALID_ARG' &&
        rootSession !== undefined &&
        !Object.hasOwn(rootSession, 'knowledge'),
      `conv=${knowledgeConv} knowledge=${JSON.stringify(createdSession?.knowledge)} bad=${badKnowledge1.code}/${badKnowledge2.code}/${badKnowledge3.code}`,
    );

    const traceBefore = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).length : 0;
    const run = await A.ok('chat.run', { message: 'KNOWLEDGE_CHAT_RUN', conversation_id: knowledgeConv, subject: 'math' });
    await waitFor(
      () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === run.run_id),
      10000,
      'KNOWLEDGE_CHAT_RUN ended',
    );
    const traceLines = fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const traceTurn = traceLines.slice(traceBefore).find((entry) => entry.userText.startsWith('KNOWLEDGE_CHAT_RUN'));
    const metaOnDisk = JSON.parse(fs.readFileSync(path.join(ws, '.sparkel', 'chat-sessions.json'), 'utf8'));
    const diskRecord = metaOnDisk.subjects?.math?.conversations?.find((c) => c.conversation_id === knowledgeConv);
    check(
      'chat-session-knowledge-run-persist',
      run.conversation_id === knowledgeConv &&
        run.subject === 'math' &&
        traceTurn !== undefined &&
        traceTurn.systemText.includes('math/KNOWLEDGE.jsonl') &&
        traceTurn.systemText.includes('知识点记录') &&
        diskRecord?.knowledge?.id === 'k1' &&
        diskRecord?.knowledge?.statement === '导数是瞬时变化率',
      `trace=${Boolean(traceTurn)} disk=${JSON.stringify(diskRecord?.knowledge)}`,
    );

    // ---------- restart persistence ----------
    sse.close();
    await sidecar.stop();
    sidecar = await startSidecar(env);
    A = client(sidecar.port, sidecar.token);
    const afterRestart = await A.ok('chat.sessions.list', { subject: 'math' });
    const restartedSession = afterRestart.sessions.find((s) => s.conversation_id === knowledgeConv);
    const mathKnowledgeAgain = await A.ok('knowledge.list', { subject: 'math' });
    check(
      'chat-session-knowledge-restart',
      afterRestart.sessions.length === created.sessions.length &&
        restartedSession?.knowledge?.id === 'k1' &&
        restartedSession?.knowledge?.statement === '导数是瞬时变化率' &&
        afterRestart.sessions.filter((s) => Object.hasOwn(s, 'knowledge')).length === 1 &&
        mathKnowledgeAgain.items.length === 7,
      `sessions=${afterRestart.sessions.length} knowledge=${JSON.stringify(restartedSession?.knowledge)}`,
    );
  } catch (e) {
    failures.push(`unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log(`FAIL unexpected — ${e instanceof Error ? e.message : String(e)}`);
    exitCode = 1;
  } finally {
    sse.close();
    await sidecar.stop().catch(() => {});
    for (const child of children) child.kill('SIGKILL');
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log('\nAll knowledge sidecar checks passed.');
  process.exit(exitCode);
}

await main();
