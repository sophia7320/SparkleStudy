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
const children = new Set();
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function errorCode(fn) {
  try {
    fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : 'E_UNKNOWN';
  }
}

async function toolCall(tool, args = {}) {
  return tool.execute(args, {}, {});
}

function toolErrorCode(result) {
  return result?.isError === true ? result.details?.error?.code ?? 'E_UNKNOWN' : 'E_NONE';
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

async function rpcCall(port, token, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(params ?? {}),
  });
  return res.json();
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-subject-create-'));
  const ws = path.join(rootDir, 'ws');
  const outside = path.join(rootDir, 'outside');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'notes.md'), '# notes\n', 'utf8');
  fs.symlinkSync(outside, path.join(ws, 'escape-link'));

  let host = null;
  let sidecar = null;
  try {
    const noWsHost = new Host({ configDir: path.join(rootDir, 'appdata-nows') });
    await noWsHost.init();
    const noWsCode = errorCode(() => noWsHost.createSubject({ name: 'math' }));
    check(
      'rejects-without-workspace',
      noWsCode === 'E_INVALID_ARG' && !fs.existsSync(path.join(ws, 'math')),
      `code=${noWsCode}`,
    );
    noWsHost.shutdown();

    host = new Host({ configDir: path.join(rootDir, 'appdata-host') });
    await host.init();
    await host.workspaceUse({ path: ws, confirm: true });

    // ---------- success: directory + placeholder STRUCTURE.md + event ----------
    const created = host.createSubject({ name: ' math ' });
    const mathDir = path.join(ws, 'math');
    const structureFile = path.join(mathDir, 'STRUCTURE.md');
    const content = fs.existsSync(structureFile) ? fs.readFileSync(structureFile, 'utf8') : '';
    check(
      'host-creates-subject-and-placeholder',
      created.subject === 'math' &&
        created.structure_path === 'math/STRUCTURE.md' &&
        fs.existsSync(mathDir) &&
        fs.statSync(mathDir).isDirectory() &&
        fs.readdirSync(mathDir).join(',') === 'STRUCTURE.md' &&
        content.includes('AI') &&
        content.includes('文件组织') &&
        content.includes('math'),
      `subject=${created.subject} files=${fs.existsSync(mathDir) ? fs.readdirSync(mathDir).join(',') : 'missing'}`,
    );

    const eventsAfterCreate = host.eventQuery({ kind: 'system.subject_create' }).events;
    const createEvent = eventsAfterCreate.find((e) => e.payload?.name === 'math');
    check(
      'subject-create-event-recorded',
      eventsAfterCreate.length === 1 &&
        createEvent?.actor === 'user' &&
        createEvent?.source === 'host' &&
        createEvent?.payload?.name === 'math',
      `events=${eventsAfterCreate.length} actor=${createEvent?.actor} source=${createEvent?.source}`,
    );

    // ---------- validation failures leave the workspace untouched ----------
    const entriesBeforeInvalid = fs.readdirSync(ws).sort().join(',');
    const invalidNames = [
      '',
      '   ',
      'a/b',
      'a\\b',
      '.',
      '..',
      '.hidden',
      'a\u0000b',
      'line\nbreak',
      'x'.repeat(65),
    ];
    const invalidCodes = invalidNames.map((name) => errorCode(() => host.createSubject({ name })));
    const nonStringCodes = [null, undefined, 123, {}].map((name) =>
      errorCode(() => host.createSubject({ name })),
    );
    check(
      'rejects-invalid-names',
      invalidCodes.every((code) => code === 'E_INVALID_ARG') &&
        nonStringCodes.every((code) => code === 'E_INVALID_ARG') &&
        fs.readdirSync(ws).sort().join(',') === entriesBeforeInvalid,
      `invalid=${invalidCodes.join(',')} nonString=${nonStringCodes.join(',')}`,
    );

    const maxName = 'x'.repeat(64);
    const maxCreated = host.createSubject({ name: maxName });
    check(
      'accepts-64-char-name',
      maxCreated.subject === maxName && fs.existsSync(path.join(ws, maxName, 'STRUCTURE.md')),
      `subject=${maxCreated.subject?.length}`,
    );

    // ---------- collisions, reserved names, symlink target escaping ----------
    const entriesBeforeCollisions = fs.readdirSync(ws).sort().join(',');
    const collisionCases = [
      { name: 'math', label: 'existing subject' },
      { name: 'AGENTS.md', label: 'existing root file' },
      { name: 'SOUL.md', label: 'reserved root file' },
      { name: 'preferences.md', label: 'reserved root file' },
      { name: 'notes.md', label: 'existing file' },
      { name: 'escape-link', label: 'existing symlink' },
    ];
    const collisionCodes = collisionCases.map(({ name }) => errorCode(() => host.createSubject({ name })));
    const hiddenCodes = ['.git', '.sparkel'].map((name) => errorCode(() => host.createSubject({ name })));
    check(
      'rejects-collisions-and-hidden',
      collisionCodes.every((code) => code === 'E_CONFLICT') &&
        hiddenCodes.every((code) => code === 'E_INVALID_ARG') &&
        fs.readdirSync(ws).sort().join(',') === entriesBeforeCollisions &&
        fs.readdirSync(outside).length === 0,
      `collisions=${collisionCodes.join(',')} hidden=${hiddenCodes.join(',')} outside=${fs.readdirSync(outside).length}`,
    );

    // ---------- AI tool subject_create ----------
    const tools = createWorkspaceTools(host);
    const subjectTool = tools.find((t) => t.name === 'subject_create');
    check('tool-registered', Boolean(subjectTool), `tools=${tools.length}`);
    const toolResult = await toolCall(subjectTool, { name: 'physics' });
    const physicsStructure = path.join(ws, 'physics', 'STRUCTURE.md');
    check(
      'tool-creates-subject',
      toolResult.isError !== true &&
        toolResult.details?.ok === true &&
        toolResult.details?.subject === 'physics' &&
        toolResult.details?.structure_path === 'physics/STRUCTURE.md' &&
        fs.existsSync(physicsStructure),
      `isError=${toolResult.isError} body=${JSON.stringify(toolResult.details)}`,
    );
    const toolEvent = host
      .eventQuery({ kind: 'system.subject_create' })
      .events.find((e) => e.payload?.name === 'physics');
    const toolBad = await toolCall(subjectTool, { name: '../bad' });
    const toolDuplicate = await toolCall(subjectTool, { name: 'math' });
    check(
      'tool-validates-and-records-ai-actor',
      toolEvent?.actor === 'ai' &&
        toolEvent?.source === 'host' &&
        toolErrorCode(toolBad) === 'E_INVALID_ARG' &&
        toolErrorCode(toolDuplicate) === 'E_CONFLICT',
      `actor=${toolEvent?.actor} bad=${toolErrorCode(toolBad)} duplicate=${toolErrorCode(toolDuplicate)}`,
    );

    host.shutdown();
    host = null;

    // ---------- RPC workspace.create_subject integration ----------
    const wsRpc = path.join(rootDir, 'ws-rpc');
    fs.mkdirSync(wsRpc, { recursive: true });
    sidecar = await startSidecar({ SPARKEL_APPDATA: path.join(rootDir, 'appdata-rpc') });
    const noWs = await rpcCall(sidecar.port, sidecar.token, 'workspace.create_subject', { name: 'early' });
    check(
      'rpc-rejects-without-workspace',
      noWs?.ok === false && noWs?.error?.code === 'E_INVALID_ARG',
      `body=${JSON.stringify(noWs)}`,
    );
    await rpcCall(sidecar.port, sidecar.token, 'workspace.use', { path: wsRpc });
    const rpcCreated = await rpcCall(sidecar.port, sidecar.token, 'workspace.create_subject', { name: 'chemistry' });
    const rpcEvent = await rpcCall(sidecar.port, sidecar.token, 'events.query', {
      kind: 'system.subject_create',
    });
    const rpcInvalid = await rpcCall(sidecar.port, sidecar.token, 'workspace.create_subject', { name: 'bad/name' });
    const rpcDuplicate = await rpcCall(sidecar.port, sidecar.token, 'workspace.create_subject', {
      name: 'chemistry',
    });
    check(
      'rpc-creates-subject-and-records-event',
      rpcCreated?.ok === true &&
        rpcCreated.result?.subject === 'chemistry' &&
        rpcCreated.result?.structure_path === 'chemistry/STRUCTURE.md' &&
        fs.readFileSync(path.join(wsRpc, 'chemistry', 'STRUCTURE.md'), 'utf8').includes('AI') &&
        rpcEvent?.ok === true &&
        rpcEvent.result?.events?.some(
          (e) => e.kind === 'system.subject_create' && e.payload?.name === 'chemistry' && e.actor === 'user',
        ),
      `created=${JSON.stringify(rpcCreated)} events=${rpcEvent?.result?.events?.length ?? 'n/a'}`,
    );
    check(
      'rpc-validation-errors',
      rpcInvalid?.ok === false &&
        rpcInvalid?.error?.code === 'E_INVALID_ARG' &&
        rpcDuplicate?.ok === false &&
        rpcDuplicate?.error?.code === 'E_CONFLICT',
      `invalid=${JSON.stringify(rpcInvalid)} dup=${JSON.stringify(rpcDuplicate)}`,
    );
  } finally {
    if (sidecar) await sidecar.stop().catch(() => {});
    if (host) host.shutdown();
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
  console.log('\nAll subject create checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
