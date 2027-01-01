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
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const SECRET_ALPHA = 'SECRET_ALPHA_CONTENT';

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

async function rpcErrorCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : e?.message ?? String(e);
  }
}

function startSidecar(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...GIT_OFF, ...extraEnv };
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
          stderr: () => err,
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
      if (process.env.REF_DEBUG) process.stderr.write(chunk);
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
      // stream closed
    }
  })();
  return { events, done, close: () => controller.abort() };
}

function makePdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const fontId = 3;
  const pagesId = 2;
  const kidRefs = [];
  for (const text of pages) {
    const esc = String(text).replace(/[\\()]/g, (m) => `\\${m}`);
    const stream = text ? `BT /F1 24 Tf 72 720 Td (${esc}) Tj ET` : '';
    const contentId = objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const pageId = objs.push(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    kidRefs.push(`${pageId} 0 R`);
  }
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${kidRefs.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function readEvents(ws, subject) {
  const file = path.join(ws, ...(subject ? [subject] : []), '.sparkel', 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function snapshotDir(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const lst = fs.lstatSync(childAbs);
      if (lst.isSymbolicLink()) out.set(childRel, { type: 'link', target: fs.readlinkSync(childAbs) });
      else if (lst.isDirectory()) {
        out.set(childRel, { type: 'dir' });
        walk(childAbs, childRel);
      } else out.set(childRel, { type: 'file', size: lst.size });
    }
  };
  walk(dir, '');
  return out;
}

function sameSnapshot(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (!other) return false;
    if (value.type !== other.type) return false;
    if (value.type === 'file' && value.size !== other.size) return false;
    if (value.type === 'link' && value.target !== other.target) return false;
  }
  return true;
}

function toolText(res) {
  const block = (res?.output ?? []).find((b) => b.type === 'text');
  try {
    return JSON.parse(block?.text ?? '{}');
  } catch {
    return null;
  }
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-ref-test-'));
  const appdataTools = path.join(rootDir, 'appdata-tools');
  const appdataSse = path.join(rootDir, 'appdata-sse');
  const wsTools = path.join(rootDir, 'ws-tools');
  const wsSse = path.join(rootDir, 'ws-sse');
  const extName = 'extdir';
  const ext = path.join(rootDir, extName);
  const outside = path.join(rootDir, 'outside');
  const locked = path.join(rootDir, 'locked-dir');
  const tracePath = path.join(rootDir, 'chat-trace.jsonl');
  const bigContent = '0123456789abcdef\n'.repeat(25000);
  let sidecar = null;
  let sse = null;
  try {
    // ---------- fixtures ----------
    fs.mkdirSync(path.join(ext, 'nested'), { recursive: true });
    fs.mkdirSync(path.join(ext, 'many'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(ext, 'alpha.txt'), `hello alpha\n${SECRET_ALPHA}\n`, 'utf8');
    fs.writeFileSync(path.join(ext, 'nested', 'deep.md'), '# deep\nDEEP_MARKER\n', 'utf8');
    fs.writeFileSync(path.join(ext, 'nested', 'inner.txt'), 'inner text\n', 'utf8');
    fs.writeFileSync(path.join(ext, 'page.pdf'), makePdf(['Page one text', 'Page two text', 'Page three text']));
    fs.writeFileSync(path.join(ext, 'broken.pdf'), Buffer.from('not a pdf'));
    fs.writeFileSync(path.join(ext, 'pixel.png'), Buffer.from(PNG_1X1, 'base64'));
    fs.writeFileSync(path.join(ext, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4, 255]));
    fs.writeFileSync(path.join(ext, 'nul.txt'), Buffer.from('abc\0def'));
    fs.writeFileSync(path.join(ext, 'big.txt'), bigContent, 'utf8');
    fs.writeFileSync(path.join(ext, 'imagebig.png'), Buffer.alloc(10 * 1024 * 1024 + 1, 1));
    fs.writeFileSync(path.join(ext, 'unreadable.txt'), 'unreadable content\n', 'utf8');
    fs.chmodSync(path.join(ext, 'unreadable.txt'), 0o000);
    fs.chmodSync(locked, 0o000);
    for (let i = 0; i < 510; i += 1) {
      fs.writeFileSync(path.join(ext, 'many', `f${String(i).padStart(3, '0')}.txt`), 'x');
    }
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'OUTSIDE_SECRET\n', 'utf8');
    fs.symlinkSync(path.join(outside, 'outside.txt'), path.join(ext, 'link-out.txt'));
    fs.symlinkSync(outside, path.join(ext, 'symlink-dir-out'));
    const extReal = fs.realpathSync(ext);
    const extBefore = snapshotDir(ext);

    // ---------- in-process Host + tools ----------
    const host = new Host({ configDir: appdataTools });
    await host.init();
    await host.workspaceUse({ path: wsTools });
    const apiA = { conversationId: 'conv-a' };

    const grant = host.refGrant({ conversation_id: 'conv-a', path: ext });
    check(
      'grant-shape',
      /^ref_[0-9A-HJKMNP-TV-Z]{26}$/.test(grant.ref_id) &&
        grant.name === extName &&
        grant.path === extReal &&
        Object.keys(grant).sort().join(',') === 'name,path,ref_id',
      `id=${grant.ref_id} path=${grant.path}`,
    );
    const relErr = await rpcErrorCode(async () => host.refGrant({ conversation_id: 'conv-a', path: 'relative/dir' }));
    const missingErr = await rpcErrorCode(async () =>
      host.refGrant({ conversation_id: 'conv-a', path: path.join(rootDir, 'does-not-exist') }),
    );
    const notDirErr = await rpcErrorCode(async () =>
      host.refGrant({ conversation_id: 'conv-a', path: path.join(ext, 'alpha.txt') }),
    );
    const unreadableErr = await rpcErrorCode(async () => host.refGrant({ conversation_id: 'conv-a', path: locked }));
    check(
      'grant-validation',
      relErr === 'E_INVALID_ARG' &&
        missingErr === 'E_REF_NOT_FOUND' &&
        notDirErr === 'E_REF_NOT_DIR' &&
        unreadableErr === 'E_REF_UNREADABLE',
      `rel=${relErr} missing=${missingErr} file=${notDirErr} unreadable=${unreadableErr}`,
    );
    const regrant = host.refGrant({ conversation_id: 'conv-a', path: ext });
    check('grant-dedupe', regrant.ref_id === grant.ref_id, `id=${regrant.ref_id}`);

    const hostsTools = createWorkspaceTools(host, { model: { input: ['text', 'image'] } });
    const refList = hostsTools.find((t) => t.name === 'ref_list');
    const refRead = hostsTools.find((t) => t.name === 'ref_read');
    const refNames = createWorkspaceTools(host)
      .map((t) => t.name)
      .filter((name) => name.startsWith('ref_'));
    check(
      'ref-tool-surface-readonly',
      refNames.length === 2 &&
        refNames.includes('ref_list') &&
        refNames.includes('ref_read') &&
        refNames.every((name) => !/write|delete|edit|create|rename|move|mkdir|save|append/i.test(name)),
      `names=${refNames.join(',')}`,
    );

    const listRoot = toolText(await refList.execute({ ref_id: grant.ref_id }, apiA));
    const entryByName = new Map((listRoot?.entries ?? []).map((e) => [e.name, e]));
    const listSorted =
      Array.isArray(listRoot?.entries) &&
      listRoot.entries.every((e, i, arr) => i === 0 || !(arr[i - 1].type === 'file' && e.type === 'dir'));
    const nestedList = toolText(await refList.execute({ ref_id: grant.ref_id, path: 'nested' }, apiA));
    check(
      'ref-list-root',
      listRoot?.ok === true &&
        listRoot.limit === 500 &&
        listRoot.truncated === false &&
        entryByName.get('alpha.txt')?.kind === 'text' &&
        entryByName.get('page.pdf')?.kind === 'pdf' &&
        entryByName.get('pixel.png')?.kind === 'image' &&
        entryByName.get('blob.bin')?.kind === 'other' &&
        entryByName.get('nested')?.type === 'dir' &&
        entryByName.get('nested')?.kind === 'dir' &&
        !entryByName.has('link-out.txt') &&
        !entryByName.has('symlink-dir-out') &&
        listSorted,
      `entries=${listRoot?.total} truncated=${listRoot?.truncated}`,
    );
    check(
      'ref-list-nested',
      nestedList?.ok === true &&
        nestedList.path === 'nested' &&
        nestedList.entries.map((e) => e.name).sort().join(',') === 'deep.md,inner.txt',
      `path=${nestedList?.path}`,
    );
    const listMany = toolText(await refList.execute({ ref_id: grant.ref_id, path: 'many' }, apiA));
    check(
      'ref-list-limit',
      listMany?.ok === true &&
        listMany.entries.length === 500 &&
        listMany.total === 510 &&
        listMany.truncated === true,
      `shown=${listMany?.entries?.length} total=${listMany?.total}`,
    );

    const expectToolErr = async (tool, args, code, name, api = apiA) => {
      const res = await tool.execute(args, api);
      const body = toolText(res);
      check(name, res.isError === true && body?.ok === false && body?.error?.code === code, `code=${body?.error?.code}`);
    };

    await expectToolErr(refList, { ref_id: grant.ref_id, path: 'alpha.txt' }, 'E_REF_NOT_DIR', 'ref-list-not-dir');
    await expectToolErr(refList, { ref_id: grant.ref_id, path: 'nope' }, 'E_REF_NOT_FOUND', 'ref-list-missing');
    await expectToolErr(refList, { ref_id: grant.ref_id, path: '/etc' }, 'E_REF_PATH_OUTSIDE', 'ref-list-absolute');
    await expectToolErr(refList, { ref_id: grant.ref_id, path: '..' }, 'E_REF_PATH_OUTSIDE', 'ref-list-dotdot');
    await expectToolErr(refList, { ref_id: grant.ref_id, path: 'symlink-dir-out' }, 'E_REF_PATH_OUTSIDE', 'ref-list-symlink-out');

    const alpha = toolText(await refRead.execute({ ref_id: grant.ref_id, path: 'alpha.txt' }, apiA));
    check(
      'ref-read-text',
      alpha?.ok === true &&
        alpha.kind === 'text' &&
        alpha.path === 'alpha.txt' &&
        alpha.text.includes(SECRET_ALPHA) &&
        alpha.truncated === false,
      `size=${alpha?.size}`,
    );
    const chunks = [];
    let offset = 0;
    let firstTruncated = null;
    for (let i = 0; i < 6; i += 1) {
      const res = toolText(
        await refRead.execute({ ref_id: grant.ref_id, path: 'big.txt', ...(offset ? { offset } : {}) }, apiA),
      );
      if (!res?.ok) break;
      if (i === 0) firstTruncated = res.truncated;
      chunks.push(res.text);
      if (!res.truncated) break;
      if (res.next_offset !== offset + Buffer.byteLength(res.text)) break;
      offset = res.next_offset;
    }
    check(
      'ref-read-text-truncation',
      firstTruncated === true && chunks.length >= 2 && chunks.join('') === bigContent,
      `chunks=${chunks.length} bytes=${chunks.reduce((n, c) => n + Buffer.byteLength(c), 0)}`,
    );
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'alpha.txt', offset: -1 }, 'E_INVALID_ARG', 'ref-read-bad-offset');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'alpha.txt', offset: 999999 }, 'E_INVALID_ARG', 'ref-read-offset-past-eof');

    const pdfDefault = toolText(await refRead.execute({ ref_id: grant.ref_id, path: 'page.pdf' }, apiA));
    const pdf2 = toolText(await refRead.execute({ ref_id: grant.ref_id, path: 'page.pdf', page: 2 }, apiA));
    const pdf3 = toolText(await refRead.execute({ ref_id: grant.ref_id, path: 'page.pdf', page: 3 }, apiA));
    const cacheDir = path.join(appdataTools, 'ref-extracts');
    const cacheEntries = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
    check(
      'ref-read-pdf',
      pdfDefault?.ok === true &&
        pdfDefault.kind === 'pdf' &&
        pdfDefault.page_count === 3 &&
        pdfDefault.page === 1 &&
        pdfDefault.text.includes('Page one') &&
        typeof pdfDefault.hint === 'string' &&
        pdf2?.text.includes('Page two') &&
        pdf3?.text.includes('Page three') &&
        pdfDefault.status === 'ok' &&
        cacheEntries.length > 0,
      `pages=${pdfDefault?.page_count} cache=${cacheEntries.length}`,
    );
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'page.pdf', page: 0 }, 'E_INVALID_ARG', 'ref-read-pdf-page-zero');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'page.pdf', page: 4 }, 'E_INVALID_ARG', 'ref-read-pdf-page-high');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'page.pdf', page: 1.5 }, 'E_INVALID_ARG', 'ref-read-pdf-page-frac');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'broken.pdf' }, 'E_REF_UNSUPPORTED', 'ref-read-pdf-broken');

    const imgRes = await refRead.execute({ ref_id: grant.ref_id, path: 'pixel.png' }, apiA);
    const imgBlock = (imgRes.output ?? []).find((b) => b.type === 'image');
    const imgMeta = toolText(imgRes);
    check(
      'ref-read-image-block',
      imgRes.output.length === 2 &&
        imgBlock?.type === 'image' &&
        imgBlock?.data === PNG_1X1 &&
        imgBlock?.mimeType === 'image/png' &&
        imgMeta?.ok === true &&
        imgMeta?.kind === 'image' &&
        imgMeta?.mimeType === 'image/png' &&
        imgMeta?.data_base64 === undefined,
      `blocks=${imgRes.output.map((b) => b.type).join(',')}`,
    );
    const noVisionRead = createWorkspaceTools(host, { model: { input: ['text'] } }).find((t) => t.name === 'ref_read');
    const noVisionRes = await noVisionRead.execute({ ref_id: grant.ref_id, path: 'pixel.png' }, apiA);
    const noVisionBody = toolText(noVisionRes);
    check(
      'ref-read-image-no-vision',
      noVisionRes.output.length === 1 &&
        noVisionBody?.notice === 'model_no_vision' &&
        noVisionBody?.data_base64 === undefined,
      `notice=${noVisionBody?.notice}`,
    );
    host.setModelVision(false);
    const hostNoVision = await host.refRead({ conversation_id: 'conv-a', ref_id: grant.ref_id, path: 'pixel.png' });
    host.setModelVision(true);
    check(
      'ref-read-host-no-vision',
      hostNoVision.notice === 'model_no_vision' && hostNoVision.data_base64 === undefined,
      `notice=${hostNoVision.notice}`,
    );
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'imagebig.png' }, 'E_REF_TOO_LARGE', 'ref-read-image-too-large');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'blob.bin' }, 'E_REF_UNSUPPORTED', 'ref-read-binary');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'nul.txt' }, 'E_REF_UNSUPPORTED', 'ref-read-binary-nul');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'nested' }, 'E_REF_NOT_DIR', 'ref-read-directory');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'link-out.txt' }, 'E_REF_PATH_OUTSIDE', 'ref-read-symlink-out');
    await expectToolErr(
      refRead,
      { ref_id: grant.ref_id, path: 'symlink-dir-out/outside.txt' },
      'E_REF_PATH_OUTSIDE',
      'ref-read-symlink-dir-out',
    );
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: '../../../etc/passwd' }, 'E_REF_PATH_OUTSIDE', 'ref-read-dotdot');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: '/etc/passwd' }, 'E_REF_PATH_OUTSIDE', 'ref-read-absolute');
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'nope.txt' }, 'E_REF_NOT_FOUND', 'ref-read-missing');
    await expectToolErr(
      refRead,
      { ref_id: grant.ref_id, path: 'unreadable.txt' },
      'E_REF_UNREADABLE',
      'ref-read-unreadable',
    );
    await expectToolErr(
      refRead,
      { ref_id: grant.ref_id, path: 'alpha.txt' },
      'E_REF_NOT_FOUND',
      'ref-cross-conversation-read',
      { conversationId: 'conv-b' },
    );
    await expectToolErr(
      refList,
      { ref_id: grant.ref_id },
      'E_REF_NOT_FOUND',
      'ref-cross-conversation-list',
      { conversationId: 'conv-b' },
    );
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'alpha.txt' }, 'E_INVALID_ARG', 'ref-no-conversation', {});
    await expectToolErr(
      refRead,
      { ref_id: 'ref_00000000000000000000000000', path: 'alpha.txt' },
      'E_REF_NOT_FOUND',
      'ref-unknown-id',
    );

    const promptA = host.buildSystemPrompt(null, 'conv-a');
    const promptB = host.buildSystemPrompt(null, 'conv-b');
    check(
      'prompt-refs',
      promptA.includes(`ref_id=${grant.ref_id}`) &&
        promptA.includes(`绝对路径=${extReal}`) &&
        promptA.includes('只读') &&
        promptA.includes('不可修改') &&
        !promptB.includes(grant.ref_id),
      `promptLen=${promptA.length}`,
    );

    const fsEscape = await rpcErrorCode(async () => host.fsWrite({ path: `../${extName}/evil.txt`, content: 'evil' }));
    check('fs-still-workspace-bound', fsEscape === 'E_PATH_OUTSIDE' && !fs.existsSync(path.join(ext, 'evil.txt')), `code=${fsEscape}`);

    const removed = host.refRevoke({ conversation_id: 'conv-a', ref_id: grant.ref_id });
    const promptAfter = host.buildSystemPrompt(null, 'conv-a');
    const listAfter = host.refListGrants({ conversation_id: 'conv-a' });
    await expectToolErr(refRead, { ref_id: grant.ref_id, path: 'alpha.txt' }, 'E_REF_NOT_FOUND', 'ref-after-revoke');
    const revokeAgain = await rpcErrorCode(async () => host.refRevoke({ conversation_id: 'conv-a', ref_id: grant.ref_id }));
    check(
      'revoke-clears-access',
      removed.revoked === true &&
        removed.ref_id === grant.ref_id &&
        listAfter.grants.length === 0 &&
        !promptAfter.includes(grant.ref_id) &&
        revokeAgain === 'E_REF_NOT_FOUND',
      `revokeAgain=${revokeAgain}`,
    );

    const hostEvents = readEvents(wsTools, null);
    const grantEvents = hostEvents.filter((e) => e.kind === 'system.ref_grant');
    const revokeEvents = hostEvents.filter((e) => e.kind === 'system.ref_revoke');
    const rawEvents = fs.readFileSync(path.join(wsTools, '.sparkel', 'events.jsonl'), 'utf8');
    check(
      'ref-events',
      grantEvents.length === 1 &&
        grantEvents[0].payload.conversation_id === 'conv-a' &&
        grantEvents[0].payload.ref_id === grant.ref_id &&
        grantEvents[0].payload.path === extReal &&
        revokeEvents.length === 1 &&
        revokeEvents[0].payload.ref_id === grant.ref_id &&
        revokeEvents[0].payload.path === extReal &&
        !rawEvents.includes(SECRET_ALPHA) &&
        !rawEvents.includes('Page one text'),
      `grant=${grantEvents.length} revoke=${revokeEvents.length}`,
    );

    const extAfter = snapshotDir(ext);
    check('external-folder-untouched', sameSnapshot(extBefore, extAfter), `entries=${extAfter.size}`);

    // cleanup chmods for later sidecar use
    fs.chmodSync(path.join(ext, 'unreadable.txt'), 0o644);
    fs.chmodSync(locked, 0o755);
    host.shutdown();

    // ---------- sidecar RPC + faux chat end-to-end ----------
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdataSse, MVP1_TRACE: tracePath });
    const A = client(sidecar.port, sidecar.token);
    await A.ok('workspace.use', { path: wsSse });
    await A.ok('config.update', { provider: 'faux', model: 'faux-1' });
    sse = openSse(sidecar.port, sidecar.token, '/events');
    await waitFor(() => sse.events.some((e) => e.type === 'hello'), 5000, 'SSE hello');

    const listSessions = await A.ok('chat.sessions.list', { subject: 'math' });
    const convA = String(listSessions.active_conversation_id);
    const created = await A.ok('chat.sessions.create', { subject: 'math' });
    const convB = String(created.active_conversation_id);
    await A.ok('chat.sessions.select', { conversation_id: convA });

    const badGrantMissing = await A.err('ref.grant', { conversation_id: convA, path: path.join(rootDir, 'nope-rpc') });
    const badGrantFile = await A.err('ref.grant', { conversation_id: convA, path: path.join(ext, 'alpha.txt') });
    const badGrantRel = await A.err('ref.grant', { conversation_id: convA, path: 'relative' });
    const badGrantConv = await A.err('ref.grant', { conversation_id: '', path: ext });
    const unknownRevoke = await A.err('ref.revoke', { conversation_id: convA, ref_id: 'ref_00000000000000000000000000' });
    check(
      'rpc-ref-validation',
      badGrantMissing.code === 'E_REF_NOT_FOUND' &&
        badGrantFile.code === 'E_REF_NOT_DIR' &&
        badGrantRel.code === 'E_INVALID_ARG' &&
        badGrantConv.code === 'E_INVALID_ARG' &&
        unknownRevoke.code === 'E_REF_NOT_FOUND',
      `missing=${badGrantMissing.code} file=${badGrantFile.code} rel=${badGrantRel.code} conv=${badGrantConv.code} revoke=${unknownRevoke.code}`,
    );

    const rpcGrant = await A.ok('ref.grant', { conversation_id: convA, path: ext });
    const rpcListA = await A.ok('ref.list', { conversation_id: convA });
    const rpcListB = await A.ok('ref.list', { conversation_id: convB });
    check(
      'rpc-ref-grant-list',
      /^ref_[0-9A-HJKMNP-TV-Z]{26}$/.test(rpcGrant.ref_id) &&
        rpcGrant.name === extName &&
        rpcGrant.path === extReal &&
        rpcListA.grants.length === 1 &&
        rpcListA.grants[0].ref_id === rpcGrant.ref_id &&
        rpcListB.grants.length === 0,
      `grantsA=${rpcListA.grants.length} grantsB=${rpcListB.grants.length}`,
    );

    const traceCount = () =>
      fs.existsSync(tracePath)
        ? fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).length
        : 0;
    const traceEntries = () =>
      fs.existsSync(tracePath)
        ? fs
            .readFileSync(tracePath, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];

    const runChat = async (params) => {
      const before = sse.events.length;
      const tBefore = traceCount();
      const run = await A.ok('chat.run', params);
      await waitFor(
        () => sse.events.some((e) => e.type === 'run.ended' && e.run_id === run.run_id),
        10000,
        `run ${params.message}`,
      );
      const events = sse.events.slice(before).filter((e) => e.run_id === run.run_id);
      const assistantText = events
        .filter((e) => e.type === 'message.completed' && e.role === 'assistant')
        .map((e) => (e.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join(''))
        .join('\n');
      const toolStarts = events.filter((e) => e.type === 'tool.started').map((e) => e.name);
      const trace = traceEntries().slice(tBefore);
      const first = trace[0];
      const systemText = first?.systemTexts?.length ? first.systemTexts[first.systemTexts.length - 1] : (first?.systemText ?? '');
      return { run, events, assistantText, toolStarts, trace, systemText };
    };

    const msgA = `REF_LIST|${rpcGrant.ref_id}|nested`;
    const runA = await runChat({ message: msgA, subject: 'math', conversation_id: convA });
    check(
      'chat-ref-tool-and-prompt',
      runA.toolStarts.includes('ref_list') &&
        runA.assistantText.includes('REF_RESULT:') &&
        runA.assistantText.includes('"ok":true') &&
        runA.assistantText.includes('deep.md') &&
        runA.systemText.includes(`ref_id=${rpcGrant.ref_id}`) &&
        runA.systemText.includes(`绝对路径=${extReal}`) &&
        runA.systemText.includes('只读'),
      `tools=${runA.toolStarts.join(',')} trace=${runA.trace.length}`,
    );

    const runB = await runChat({ message: msgA, subject: 'math', conversation_id: convB });
    check(
      'chat-cross-conversation-denied',
      runB.toolStarts.includes('ref_list') &&
        runB.assistantText.includes('E_REF_NOT_FOUND') &&
        !runB.systemText.includes(rpcGrant.ref_id),
      `hasRefPrompt=${runB.systemText.includes(rpcGrant.ref_id)}`,
    );

    // deleting a conversation drops its grants
    const grantB = await A.ok('ref.grant', { conversation_id: convB, path: ext });
    const listBWithGrant = await A.ok('ref.list', { conversation_id: convB });
    await A.ok('chat.sessions.delete', { conversation_id: convB });
    const listBDeleted = await A.ok('ref.list', { conversation_id: convB });
    check(
      'session-delete-clears-grants',
      listBWithGrant.grants.some((g) => g.ref_id === grantB.ref_id) && listBDeleted.grants.length === 0,
      `before=${listBWithGrant.grants.length} after=${listBDeleted.grants.length}`,
    );

    const revoked = await A.ok('ref.revoke', { conversation_id: convA, ref_id: rpcGrant.ref_id });
    const rpcListAfter = await A.ok('ref.list', { conversation_id: convA });
    const runAfter = await runChat({ message: msgA, subject: 'math', conversation_id: convA });
    check(
      'rpc-ref-revoke-and-prompt',
      revoked.revoked === true &&
        revoked.ref_id === rpcGrant.ref_id &&
        rpcListAfter.grants.length === 0 &&
        runAfter.assistantText.includes('E_REF_NOT_FOUND') &&
        !runAfter.systemText.includes(rpcGrant.ref_id),
      `revoked=${revoked.ref_id} grants=${rpcListAfter.grants.length} err=${runAfter.assistantText.includes('E_REF_NOT_FOUND')} promptHasRef=${runAfter.systemText.includes(rpcGrant.ref_id)}`,
    );

    const sseEvents = readEvents(wsSse, null);
    const sseGrantEv = sseEvents.find((e) => e.kind === 'system.ref_grant');
    const sseRevokeEv = sseEvents.find((e) => e.kind === 'system.ref_revoke');
    const rawSseEvents = fs.readFileSync(path.join(wsSse, '.sparkel', 'events.jsonl'), 'utf8');
    check(
      'rpc-ref-events',
      Boolean(sseGrantEv) &&
        sseGrantEv.payload.conversation_id === convA &&
        sseGrantEv.payload.ref_id === rpcGrant.ref_id &&
        sseGrantEv.payload.path === extReal &&
        Boolean(sseRevokeEv) &&
        sseRevokeEv.payload.ref_id === rpcGrant.ref_id &&
        !rawSseEvents.includes(SECRET_ALPHA) &&
        !rawSseEvents.includes('Page one text'),
      `kinds=${sseEvents.filter((e) => e.kind.startsWith('system.ref')).map((e) => e.kind).join(',')}`,
    );

    // restart clears in-memory grants
    const restartGrant = await A.ok('ref.grant', { conversation_id: convA, path: ext });
    const beforeRestart = await A.ok('ref.list', { conversation_id: convA });
    sse.close();
    await sidecar.stop();
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdataSse });
    const B = client(sidecar.port, sidecar.token);
    const afterRestart = await B.ok('ref.list', { conversation_id: convA });
    check(
      'restart-clears-grants',
      /^ref_[0-9A-HJKMNP-TV-Z]{26}$/.test(restartGrant.ref_id) &&
        beforeRestart.grants.length === 1 &&
        afterRestart.grants.length === 0,
      `before=${beforeRestart.grants.length} after=${afterRestart.grants.length}`,
    );
  } finally {
    try {
      if (fs.existsSync(path.join(ext, 'unreadable.txt'))) fs.chmodSync(path.join(ext, 'unreadable.txt'), 0o644);
      if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
    } catch {
      // permission restoration is best-effort
    }
    try {
      sse?.close();
    } catch {
      // ignore
    }
    if (sidecar) await sidecar.stop().catch(() => {});
    for (const child of children) child.kill('SIGKILL');
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} FAILED:`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log('\nALL REF-READ CHECKS PASSED');
}

main().catch((e) => {
  console.error('ref-read-test crashed:', e?.stack ?? e);
  for (const child of children) child.kill('SIGKILL');
  process.exit(1);
});
