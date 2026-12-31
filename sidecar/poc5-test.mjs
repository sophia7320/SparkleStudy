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

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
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
      if (process.env.POC5_DEBUG) process.stderr.write(chunk);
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

function makePdf(pages) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const fontId = 3;
  const pagesId = 2;
  const kidRefs = [];
  for (const text of pages) {
    const esc = String(text).replace(/[\\()]/g, (m) => `\\${m}`);
    const stream = text ? `BT /F1 24 Tf 72 720 Td (${esc}) Tj ET` : '';
    const contentId = objs.push(
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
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

function readUploadEvents(ws, subject) {
  const file = path.join(ws, ...(subject ? [subject] : []), '.sparkel', 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-poc5-test-'));
  const appdata = path.join(rootDir, 'appdata');
  const ws = path.join(rootDir, 'ws');
  let sidecar = null;
  try {
    sidecar = await startSidecar({ SPARKEL_APPDATA: appdata, ...GIT_OFF });
    const A = client(sidecar.port, sidecar.token);
    const authCheck = await checkAuth(sidecar.port, sidecar.token);
    check(
      'auth-token-required',
      authCheck.missing === 401 && authCheck.wrong === 401 && authCheck.good === 200,
      `noToken=${authCheck.missing} wrongToken=${authCheck.wrong} token=${authCheck.good}`,
    );
    await A.ok('workspace.use', { path: ws });

    // ---- text upload / read / markers / event ----
    const textContent = '# 麦克斯韦方程\n∇·E = ρ/ε0\n第二行';
    const textUp = await A.ok('asset.upload', {
      subject: 'math',
      name: 'notes.md',
      mime: 'text/markdown',
      data_base64: Buffer.from(textContent, 'utf8').toString('base64'),
    });
    check(
      'text-upload',
      /^ast_[0-9A-HJKMNP-TV-Z]{26}$/.test(textUp.asset_id) &&
        textUp.kind === 'text' &&
        textUp.mime === 'text/markdown' &&
        typeof textUp.extract_preview === 'string' &&
        textUp.extract_preview.includes('麦克斯韦'),
      `id=${textUp.asset_id} kind=${textUp.kind}`,
    );
    const textFile = path.join(ws, 'math', '.sparkel', 'uploads', `${textUp.asset_id}.md`);
    check('text-file-stored', fs.existsSync(textFile), path.relative(ws, textFile));
    const textEvents = readUploadEvents(ws, 'math');
    const upEvent = textEvents.find((e) => e.kind === 'system.upload' && e.payload?.asset_id === textUp.asset_id);
    check(
      'system-upload-event',
      Boolean(upEvent) &&
        upEvent.subject === 'math' &&
        upEvent.actor === 'system' &&
        upEvent.source === 'host' &&
        upEvent.payload.name === 'notes.md' &&
        upEvent.payload.mime === 'text/markdown' &&
        upEvent.payload.size === Buffer.byteLength(textContent, 'utf8') &&
        upEvent.payload.subject === 'math' &&
        /^evt_[0-9A-Z]{26}$/.test(upEvent.id),
      JSON.stringify(upEvent?.payload),
    );
    const textRead = await A.ok('asset_read', { asset_id: textUp.asset_id });
    const marker = `[asset:${textUp.asset_id}#p001]`;
    check(
      'text-read-marker',
      textRead.kind === 'text' &&
        textRead.text.startsWith(marker) &&
        textRead.text.trimEnd().endsWith(marker) &&
        textRead.text.includes('∇·E = ρ/ε0'),
      `marker=${marker}`,
    );

    // ---- root (no subject) upload ----
    const rootUp = await A.ok('asset.upload', {
      name: 'root.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('root level file').toString('base64'),
    });
    const rootFile = path.join(ws, '.sparkel', 'uploads', `${rootUp.asset_id}.txt`);
    const rootEvents = readUploadEvents(ws, null);
    check(
      'root-upload',
      fs.existsSync(rootFile) &&
        rootEvents.some((e) => e.kind === 'system.upload' && e.payload?.asset_id === rootUp.asset_id && e.payload.subject === null),
      path.relative(ws, rootFile),
    );

    // ---- asset_list ----
    const listMath = await A.ok('asset_list', { subject: 'math' });
    const listedText = listMath.assets.find((a) => a.asset_id === textUp.asset_id);
    check(
      'asset-list-subject',
      listMath.assets.every((a) => a.subject === 'math') &&
        Boolean(listedText) &&
        listedText.name === 'notes.md' &&
        listedText.mime === 'text/markdown' &&
        listedText.kind === 'text' &&
        listedText.size === Buffer.byteLength(textContent, 'utf8'),
      `count=${listMath.assets.length}`,
    );
    const listAll = await A.ok('asset_list', {});
    check(
      'asset-list-all',
      listAll.assets.some((a) => a.asset_id === textUp.asset_id) &&
        listAll.assets.some((a) => a.asset_id === rootUp.asset_id),
      `count=${listAll.assets.length}`,
    );

    // ---- PDF upload / extraction / paged read ----
    const pdfBuf = makePdf(['Alpha page one', 'Beta page two', 'Gamma page three', 'Delta page four']);
    const pdfUp = await A.ok('asset.upload', {
      subject: 'math',
      name: 'physics.pdf',
      mime: 'application/pdf',
      data_base64: pdfBuf.toString('base64'),
    });
    check(
      'pdf-upload',
      pdfUp.kind === 'pdf' && pdfUp.page_count === 4 && (pdfUp.extract_preview ?? '').includes('Alpha'),
      `page_count=${pdfUp.page_count} preview=${JSON.stringify(pdfUp.extract_preview)}`,
    );
    const extractDir = path.join(ws, 'math', '.sparkel', 'extracts', pdfUp.asset_id);
    const metaPath = path.join(extractDir, 'meta.json');
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      meta = null;
    }
    const pageFilesOk = [1, 2, 3, 4].every((n) => {
      const f = path.join(extractDir, `p${String(n).padStart(3, '0')}.txt`);
      return fs.existsSync(f);
    });
    const pageTextsOk =
      fs.readFileSync(path.join(extractDir, 'p001.txt'), 'utf8').includes('Alpha page one') &&
      fs.readFileSync(path.join(extractDir, 'p004.txt'), 'utf8').includes('Delta page four');
    check(
      'pdf-extract-files',
      meta?.kind === 'pdf' && meta?.page_count === 4 && meta?.status === 'ok' && pageFilesOk && pageTextsOk,
      `meta=${JSON.stringify(meta)}`,
    );
    const pdfDefault = await A.ok('asset_read', { asset_id: pdfUp.asset_id });
    check(
      'pdf-read-default',
      pdfDefault.kind === 'pdf' &&
        pdfDefault.page_count === 4 &&
        pdfDefault.pages.length === 3 &&
        pdfDefault.text.includes(`[asset:${pdfUp.asset_id}#p001]`) &&
        pdfDefault.text.includes(`[asset:${pdfUp.asset_id}#p003]`) &&
        !pdfDefault.text.includes(`[asset:${pdfUp.asset_id}#p004]`) &&
        typeof pdfDefault.hint === 'string' &&
        pdfDefault.hint.includes('4'),
      `pages=${pdfDefault.pages?.map((p) => p.page).join(',')} hint=${pdfDefault.hint}`,
    );
    const pdfPage4 = await A.ok('asset_read', { asset_id: pdfUp.asset_id, page: 4 });
    check(
      'pdf-read-page',
      pdfPage4.pages.length === 1 &&
        pdfPage4.pages[0].page === 4 &&
        pdfPage4.text.includes('Delta page four') &&
        !pdfPage4.hint,
      `page=${pdfPage4.pages?.[0]?.page}`,
    );
    const pdfRange = await A.ok('asset_read', { asset_id: pdfUp.asset_id, page_range: [2, 3] });
    check(
      'pdf-read-range',
      pdfRange.pages.length === 2 &&
        pdfRange.text.includes('Beta page two') &&
        pdfRange.text.includes('Gamma page three') &&
        !pdfRange.text.includes('Alpha'),
      `pages=${pdfRange.pages?.map((p) => p.page).join(',')}`,
    );
    const pdfBadPage = await A.err('asset_read', { asset_id: pdfUp.asset_id, page: 9 });
    check('pdf-read-bad-page', pdfBadPage.code === 'E_INVALID_ARG', `code=${pdfBadPage.code}`);

    const partialBuf = makePdf(['', 'Only second page']);
    const partialUp = await A.ok('asset.upload', {
      subject: 'math',
      name: 'partial.pdf',
      mime: 'application/pdf',
      data_base64: partialBuf.toString('base64'),
    });
    const partialMeta = JSON.parse(
      fs.readFileSync(path.join(ws, 'math', '.sparkel', 'extracts', partialUp.asset_id, 'meta.json'), 'utf8'),
    );
    check(
      'pdf-partial-status',
      partialUp.page_count === 2 && partialMeta.status === 'partial',
      `status=${partialMeta.status}`,
    );
    const blankBuf = makePdf(['']);
    const blankUp = await A.ok('asset.upload', {
      subject: 'math',
      name: 'blank.pdf',
      mime: 'application/pdf',
      data_base64: blankBuf.toString('base64'),
    });
    const blankMeta = JSON.parse(
      fs.readFileSync(path.join(ws, 'math', '.sparkel', 'extracts', blankUp.asset_id, 'meta.json'), 'utf8'),
    );
    const blankRead = await A.ok('asset_read', { asset_id: blankUp.asset_id });
    check(
      'pdf-no-text-status',
      blankMeta.status === 'no_text' && blankRead.notice === 'no_text',
      `status=${blankMeta.status} notice=${blankRead.notice}`,
    );

    // ---- image upload + RPC read ----
    const imgUp = await A.ok('asset.upload', {
      subject: 'math',
      name: 'pixel.png',
      mime: 'image/png',
      data_base64: PNG_1X1,
    });
    const imgFile = path.join(ws, 'math', '.sparkel', 'uploads', `${imgUp.asset_id}.png`);
    const imgExtractsDir = path.join(ws, 'math', '.sparkel', 'extracts', imgUp.asset_id);
    check(
      'image-upload',
      imgUp.kind === 'image' && fs.existsSync(imgFile) && !fs.existsSync(imgExtractsDir),
      path.relative(ws, imgFile),
    );
    const imgRpc = await A.ok('asset_read', { asset_id: imgUp.asset_id });
    check(
      'image-rpc-read',
      imgRpc.kind === 'image' &&
        imgRpc.mimeType === 'image/png' &&
        imgRpc.data_base64 === PNG_1X1 &&
        imgRpc.marker === `[asset:${imgUp.asset_id}#p001]`,
      `mimeType=${imgRpc.mimeType}`,
    );

    // ---- pi tool image content block + model_no_vision (in-process) ----
    const host = new Host({ configDir: path.join(rootDir, 'appdata-tools') });
    host.config.load();
    host.config.setWorkspaceDir(ws);
    await host.init();
    const visionTools = createWorkspaceTools(host, { model: { input: ['text', 'image'] } });
    const visionRead = visionTools.find((t) => t.name === 'asset_read');
    const visionList = visionTools.find((t) => t.name === 'asset_list');
    const toolImg = await visionRead.execute({ asset_id: imgUp.asset_id });
    const imageBlock = toolImg.output.find((b) => b.type === 'image');
    const textBlock = toolImg.output.find((b) => b.type === 'text');
    let textMeta = null;
    try {
      textMeta = JSON.parse(textBlock?.text ?? '{}');
    } catch {
      textMeta = null;
    }
    check(
      'image-tool-block',
      toolImg.output.length === 2 &&
        imageBlock?.type === 'image' &&
        imageBlock?.data === PNG_1X1 &&
        imageBlock?.mimeType === 'image/png' &&
        textMeta?.ok === true &&
        textMeta?.kind === 'image' &&
        textMeta?.data_base64 === undefined &&
        typeof textMeta?.explanation === 'string',
      `blocks=${toolImg.output.map((b) => b.type).join(',')}`,
    );
    const toolList = await visionList.execute({ subject: 'math' });
    check(
      'tool-asset-list',
      toolList.details?.ok === true && toolList.details.assets.some((a) => a.asset_id === imgUp.asset_id),
      `assets=${toolList.details?.assets?.length}`,
    );
    const noVisionTools = createWorkspaceTools(host, { model: { input: ['text'] } });
    const noVisionRead = noVisionTools.find((t) => t.name === 'asset_read');
    const toolNoVision = await noVisionRead.execute({ asset_id: imgUp.asset_id });
    let noVisionBody = null;
    try {
      noVisionBody = JSON.parse(toolNoVision.output[0]?.text ?? '{}');
    } catch {
      noVisionBody = null;
    }
    check(
      'image-tool-no-vision',
      toolNoVision.output.length === 1 &&
        toolNoVision.output[0].type === 'text' &&
        noVisionBody?.notice === 'model_no_vision' &&
        noVisionBody?.data_base64 === undefined,
      JSON.stringify(noVisionBody?.notice),
    );
    host.setModelVision(false);
    const hostNoVision = host.assetRead({ asset_id: imgUp.asset_id });
    check(
      'host-model-no-vision',
      hostNoVision.notice === 'model_no_vision' && hostNoVision.data_base64 === undefined,
      `notice=${hostNoVision.notice}`,
    );
    host.setModelVision(true);

    // ---- >50MB rejected ----
    const big = Buffer.alloc(50 * 1024 * 1024 + 1, 0x61);
    const bigRes = await A.err('asset.upload', {
      subject: 'math',
      name: 'big.txt',
      mime: 'text/plain',
      data_base64: big.toString('base64'),
    });
    check('upload-over-50mb', bigRes.code === 'E_LIMIT', `code=${bigRes.code} msg=${bigRes.message}`);

    // ---- invalid filename / path / unknown asset ----
    const badNameDot = await A.err('asset.upload', {
      subject: 'math',
      name: '../evil.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('evil').toString('base64'),
    });
    const badNameSlash = await A.err('asset.upload', {
      subject: 'math',
      name: 'a/b.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('evil').toString('base64'),
    });
    const badDotName = await A.err('asset.upload', {
      subject: 'math',
      name: '..',
      mime: 'text/plain',
      data_base64: Buffer.from('evil').toString('base64'),
    });
    const badSubject = await A.err('asset.upload', {
      subject: '../escape',
      name: 'escape.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('escape').toString('base64'),
    });
    const badSparkelSubject = await A.err('asset.upload', {
      subject: '.sparkel',
      name: 'x.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('x').toString('base64'),
    });
    const badMime = await A.err('asset.upload', {
      name: 'x.exe',
      mime: 'application/x-msdownload',
      data_base64: Buffer.from('x').toString('base64'),
    });
    const unknown = await A.err('asset_read', { asset_id: `ast_${'0'.repeat(26)}` });
    const traversalId = await A.err('asset_read', { asset_id: '../etc/passwd' });
    check(
      'invalid-name-path',
      badNameDot.code === 'E_INVALID_ARG' &&
        badNameSlash.code === 'E_INVALID_ARG' &&
        badDotName.code === 'E_INVALID_ARG' &&
        (badSubject.code === 'E_PATH_OUTSIDE' || badSubject.code === 'E_INVALID_ARG') &&
        (badSparkelSubject.code === 'E_PATH_OUTSIDE' || badSparkelSubject.code === 'E_INVALID_ARG') &&
        badMime.code === 'E_INVALID_ARG' &&
        !fs.existsSync(path.join(rootDir, 'evil.txt')) &&
        !fs.existsSync(path.join(rootDir, 'escape', 'evil.txt')),
      `dot=${badNameDot.code} slash=${badNameSlash.code} subj=${badSubject.code} sparkel=${badSparkelSubject.code}`,
    );
    check(
      'unknown-asset',
      unknown.code === 'E_NO_ASSET' && traversalId.code === 'E_NO_ASSET',
      `code=${unknown.code}/${traversalId.code}`,
    );
  } finally {
    if (sidecar) await sidecar.stop();
    for (const child of children) child.kill('SIGKILL');
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} FAILED:`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log('\nALL POC-5 CHECKS PASSED');
}

main().catch((e) => {
  console.error('poc5-test crashed:', e?.stack ?? e);
  for (const child of children) child.kill('SIGKILL');
  process.exit(1);
});
