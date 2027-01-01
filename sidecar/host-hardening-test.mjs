#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from './host/index.mjs';
import { ulid, appendEvent, queryEvents } from './host/events.mjs';
import { ConfigStore, SecretStore, DEFAULT_LIMITS, LIMIT_SPECS } from './host/config.mjs';

const failures = [];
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
async function errCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : e?.message ?? String(e);
  }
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

async function makeHost(rootDir, name) {
  const host = new Host({ configDir: path.join(rootDir, `appdata-${name}`) });
  await host.init();
  await host.workspaceUse({ path: path.join(rootDir, `ws-${name}`) });
  return host;
}

async function main() {
  // ---------- B-F6: monotonic ULID ----------
  const ids = [];
  for (let i = 0; i < 1000; i += 1) ids.push(ulid(1000));
  const prefixes = new Set(ids.map((id) => id.slice(0, 10)));
  const strictlyIncreasing = ids.every((id, i) => i === 0 || id > ids[i - 1]);
  check(
    'ulid-monotonic-same-ms',
    prefixes.size === 1 &&
      ids.every((id) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) &&
      strictlyIncreasing,
    `prefixes=${prefixes.size} first=${ids[0]} last=${ids[999]}`,
  );

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-host-hardening-'));
  const hosts = [];
  const outside = path.join(rootDir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET_MARKER\n', 'utf8');
  try {
    const host = await makeHost(rootDir, 'fs');
    hosts.push(host);
    const ws = host.root;

    // ---------- B-F6: append two events in same ms, query since_id ----------
    const origNow = Date.now;
    try {
      Date.now = () => 1900000000000;
      const e1 = host.eventAppend({ subject: 'math', kind: 'k', payload: { n: 1 } });
      const e2 = host.eventAppend({ subject: 'math', kind: 'k', payload: { n: 2 } });
      const e3 = host.eventAppend({ subject: 'math', kind: 'k', payload: { n: 3 } });
      const qSince = host.eventQuery({ subject: 'math', since_id: e1.id, limit: 100 }).events;
      const qSinceKind = host.eventQuery({ subject: 'math', since_id: e2.id, kind: 'k' }).events;
      check(
        'events-since-id-same-ms',
        e1.id < e2.id &&
          e2.id < e3.id &&
          qSince.length === 2 &&
          qSince[0].id === e3.id &&
          qSince[1].id === e2.id &&
          qSinceKind.length === 1 &&
          qSinceKind[0].id === e3.id,
        `ids=${e1.id},${e2.id},${e3.id} since=${qSince.length}`,
      );
    } finally {
      Date.now = origNow;
    }

    // ---------- B-F3: lease reuse for same writer ----------
    const lock = await host.resLock({ path: 'lease.md', writer: 'ai' });
    const leaseWrite = await host.fsWrite({ path: 'lease.md', content: 'v1\n', writer: 'ai', wait_ms: 50 });
    const stHeld = host.resStatus({ path: 'lease.md' });
    const otherConflict = await errCode(() =>
      host.fsWrite({ path: 'lease.md', content: 'blocked\n', writer: 'other', wait_ms: 30 }),
    );
    await host.resRelease({ lease_id: lock.lease_id });
    const stFreed = host.resStatus({ path: 'lease.md' });
    const untouched = host.fsRead({ path: 'lease.md' });
    const untouchedContent = (await untouched).content;
    check(
      'lease-reuse-same-writer',
      leaseWrite.version === 1 &&
        stHeld.writing?.writer === 'ai' &&
        otherConflict === 'E_LOCK_TIMEOUT' &&
        stFreed.writing === null &&
        untouchedContent === 'v1\n',
      `version=${leaseWrite.version} held=${stHeld.writing?.writer} other=${otherConflict}`,
    );

    // ---------- B-F4/S-F06: symlink containment + no-follow reads + temp suffix ----------
    fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'notes.md'), 'notes content\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'sub', 'real.md'), 'INTERNAL_MARKER\n', 'utf8');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'link-out.txt'));
    fs.symlinkSync(outside, path.join(ws, 'link-out-dir'));
    fs.symlinkSync('.git', path.join(ws, 'alias-git'));
    fs.symlinkSync('.sparkel', path.join(ws, 'alias-sparkel'));
    fs.symlinkSync('notes.md', path.join(ws, 'inlink.md'));
    fs.symlinkSync('sub/real.md', path.join(ws, 'inlink.md2'));
    fs.symlinkSync('sub', path.join(ws, 'indir'));

    const readLinkOut = await errCode(() => host.fsRead({ path: 'link-out.txt' }));
    const readAliasGit = await errCode(() => host.fsRead({ path: 'alias-git/config' }));
    const readAliasSparkel = await errCode(() => host.fsRead({ path: 'alias-sparkel/events.jsonl' }));
    const readInLink = await errCode(() => host.fsRead({ path: 'inlink.md' }));
    const readInLinkLive = await errCode(() => host.fsRead({ path: 'inlink.md', mode: 'live' }));

    const list = await host.fsList({ path: '.', recursive: true });
    const listNames = list.entries.map((e) => e.name);
    const grepOutside = await host.fsGrep({ pattern: 'OUTSIDE_SECRET_MARKER' });
    const grepInternal = await host.fsGrep({ pattern: 'INTERNAL_MARKER' });
    const grepSparkel = await host.fsGrep({ pattern: 'evt_' });
    check(
      'symlink-boundary-read-list-grep',
      readLinkOut === 'E_PATH_OUTSIDE' &&
        readAliasGit === 'E_PATH_OUTSIDE' &&
        readAliasSparkel === 'E_PATH_OUTSIDE' &&
        readInLink === 'E_PATH_OUTSIDE' &&
        readInLinkLive === 'E_PATH_OUTSIDE' &&
        !listNames.includes('link-out.txt') &&
        !listNames.includes('link-out-dir') &&
        !listNames.includes('alias-git') &&
        !listNames.includes('alias-sparkel') &&
        listNames.includes('inlink.md') &&
        listNames.includes('indir') &&
        !listNames.includes('indir/real.md') &&
        grepOutside.matches.length === 0 &&
        grepInternal.matches.some((m) => m.path === 'sub/real.md') &&
        grepInternal.matches.some((m) => m.path === 'inlink.md2') &&
        grepSparkel.matches.length === 0,
      `read=${readLinkOut}/${readAliasGit}/${readAliasSparkel}/${readInLink}/${readInLinkLive} list=${listNames.join(',')} grep=${grepOutside.matches.length}/${grepInternal.matches.length}/${grepSparkel.matches.length}`,
    );

    // .tmp link hijack: pre-created symlink is untouched and not used by atomic writes.
    const outsideVictim = path.join(outside, 'victim-target.txt');
    fs.writeFileSync(outsideVictim, 'ORIGINAL_OUTSIDE\n', 'utf8');
    fs.symlinkSync(outsideVictim, path.join(ws, 'victim.md.tmp'));
    await host.fsWrite({ path: 'victim.md', content: 'new victim\n' });
    check(
      'tmp-symlink-hijack-not-followed',
      fs.readFileSync(outsideVictim, 'utf8') === 'ORIGINAL_OUTSIDE\n' &&
        fs.readFileSync(path.join(ws, 'victim.md'), 'utf8') === 'new victim\n' &&
        fs.lstatSync(path.join(ws, 'victim.md.tmp')).isSymbolicLink(),
      'outside victim untouched',
    );

    // Live read ignores spoofed symlink temp and uses the real `.sparkel-tmp` file.
    fs.writeFileSync(path.join(ws, 'live.md'), 'committed\n', 'utf8');
    fs.symlinkSync(outsideVictim, path.join(ws, 'live.md.aaaaaaaaaaaaaaaa.sparkel-tmp'));
    process.env.SPARKEL_WRITE_DELAY_MS = '180';
    let sawLive = false;
    let committedDuring = null;
    let pending;
    try {
      pending = host.fsWrite({ path: 'live.md', content: 'live-new\n', writer: 'livew' });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const temps = fs
          .readdirSync(ws)
          .filter((n) => n.startsWith('live.md.') && n.endsWith('.sparkel-tmp'))
          .filter((n) => {
            const st = fs.lstatSync(path.join(ws, n));
            return st.isFile() && !st.isSymbolicLink();
          });
        if (temps.length > 0) {
          const lr = await host.fsRead({ path: 'live.md', mode: 'live' });
          if (lr.content === 'live-new\n') {
            sawLive = true;
            committedDuring = await host.fsRead({ path: 'live.md', mode: 'committed' });
            break;
          }
        }
        await sleep(10);
      }
      await pending;
    } finally {
      delete process.env.SPARKEL_WRITE_DELAY_MS;
    }
    const leftoverTemps = fs
      .readdirSync(ws)
      .filter((n) => n.endsWith('.sparkel-tmp'))
      .filter((n) => !fs.lstatSync(path.join(ws, n)).isSymbolicLink());
    const finalLive = await host.fsRead({ path: 'live.md' });
    check(
      'live-read-uses-regular-sparkel-tmp',
      sawLive &&
        committedDuring?.content === 'committed\n' &&
        finalLive.content === 'live-new\n' &&
        leftoverTemps.length === 0,
      `sawLive=${sawLive} committed=${JSON.stringify(committedDuring?.content)} final=${JSON.stringify(finalLive.content)} leftovers=${leftoverTemps.length}`,
    );

    // ---------- S-F12: large-file prechecks ----------
    const sparseSize = 64 * 1024 * 1024;
    const sparsePath = path.join(ws, 'sparse.bin');
    {
      const fd = fs.openSync(sparsePath, 'w');
      fs.ftruncateSync(fd, sparseSize);
      fs.writeSync(fd, Buffer.from('TAIL_MARKER'), 0, 11, sparseSize - 11);
      fs.closeSync(fd);
    }
    const rangeTail = await host.fsRead({
      path: 'sparse.bin',
      range: { start: sparseSize - 11, end: sparseSize },
    });
    const rangeOver = await errCode(() =>
      host.fsRead({ path: 'sparse.bin', range: { start: 0, end: 9 * 1024 * 1024 } }),
    );
    const sparseHead = await host.fsRead({ path: 'sparse.bin' });
    {
      const fd = fs.openSync(path.join(ws, 'huge.png'), 'w');
      fs.ftruncateSync(fd, 10 * 1024 * 1024 + 1);
      fs.closeSync(fd);
    }
    const imageTooBig = await errCode(() => host.userRead({ path: 'huge.png' }));
    const textUser = await host.userRead({ path: 'notes.md' });
    check(
      'fs-read-range-and-large-file-limits',
      rangeTail.content === 'TAIL_MARKER' &&
        rangeTail.truncated === false &&
        rangeOver === 'E_LIMIT' &&
        sparseHead.truncated === true &&
        sparseHead.content.length === 262144 &&
        imageTooBig === 'E_LIMIT' &&
        textUser.kind === 'text' &&
        textUser.content === 'notes content\n',
      `tail=${JSON.stringify(rangeTail.content)} over=${rangeOver} image=${imageTooBig} textKind=${textUser.kind}`,
    );

    process.env.SPARKEL_ASSET_TEXT_MAX_BYTES = '64';
    let assetTextLimit;
    let assetTextOk;
    try {
      const up = await host.assetUpload({
        name: 'big-text.txt',
        mime: 'text/plain',
        data_base64: Buffer.from('x'.repeat(100)).toString('base64'),
      });
      assetTextLimit = await errCode(() => host.assetRead({ asset_id: up.asset_id }));
      delete process.env.SPARKEL_ASSET_TEXT_MAX_BYTES;
      assetTextOk = host.assetRead({ asset_id: up.asset_id });
    } finally {
      delete process.env.SPARKEL_ASSET_TEXT_MAX_BYTES;
    }
    check(
      'asset-read-text-limit',
      assetTextLimit === 'E_LIMIT' && assetTextOk.kind === 'text',
      `limit=${assetTextLimit} ok=${assetTextOk.kind}`,
    );

    // ---------- B-F8: prompt/knowledge symlink containment ----------
    const hp = await makeHost(rootDir, 'prompt');
    hosts.push(hp);
    const ws2 = hp.root;
    const secretAgents = path.join(outside, 'secret-agents.md');
    fs.writeFileSync(secretAgents, 'EXTERNAL_AGENTS_SECRET\n', 'utf8');
    fs.symlinkSync(secretAgents, path.join(ws2, 'AGENTS.md'));
    fs.writeFileSync(path.join(ws2, 'SOUL.md'), 'REAL_SOUL_MARKER\n', 'utf8');
    fs.mkdirSync(path.join(ws2, 'math'), { recursive: true });
    const secretStructure = path.join(outside, 'secret-structure.md');
    fs.writeFileSync(secretStructure, 'EXTERNAL_STRUCT_SECRET\n', 'utf8');
    fs.symlinkSync(secretStructure, path.join(ws2, 'math', 'STRUCTURE.md'));
    const secretKnowledge = path.join(outside, 'secret-knowledge.jsonl');
    fs.writeFileSync(
      secretKnowledge,
      `${JSON.stringify({ id: 'k1', statement: 'EXTERNAL_KNOWLEDGE_SECRET' })}\n`,
      'utf8',
    );
    fs.symlinkSync(secretKnowledge, path.join(ws2, 'math', 'KNOWLEDGE.jsonl'));
    fs.mkdirSync(path.join(ws2, '.sparkel'), { recursive: true });
    fs.writeFileSync(
      path.join(ws2, '.sparkel', 'hidden-knowledge.jsonl'),
      `${JSON.stringify({ id: 'k2', statement: 'HIDDEN_KNOWLEDGE_SECRET' })}\n`,
      'utf8',
    );
    fs.symlinkSync('.sparkel/hidden-knowledge.jsonl', path.join(ws2, 'KNOWLEDGE.jsonl'));
    const prompt = hp.buildSystemPrompt('math');
    const mathKnowledge = hp.knowledgeList({ subject: 'math' });
    const rootKnowledge = hp.knowledgeList({});
    check(
      'prompt-knowledge-symlink-containment',
      prompt.includes('REAL_SOUL_MARKER') &&
        !prompt.includes('EXTERNAL_AGENTS_SECRET') &&
        !prompt.includes('EXTERNAL_STRUCT_SECRET') &&
        prompt.includes('缺少 AGENTS.md') &&
        prompt.includes('KNOWLEDGE.jsonl（不存在）') &&
        mathKnowledge.exists === false &&
        mathKnowledge.items.length === 0 &&
        rootKnowledge.exists === false &&
        rootKnowledge.items.length === 0,
      `missing=${prompt.includes('缺少 AGENTS.md')} mathExists=${mathKnowledge.exists} rootExists=${rootKnowledge.exists}`,
    );

    // ---------- B-F9: upload events survive rotation ----------
    const hrot = await makeHost(rootDir, 'rot');
    hosts.push(hrot);
    await hrot.configUpdate({ events_max_bytes: 20 });
    const u1 = await hrot.assetUpload({
      name: 'original-note.md',
      mime: 'text/markdown',
      data_base64: Buffer.from('# title\nBODY\n').toString('base64'),
    });
    hrot.eventAppend({ kind: 'filler', payload: { pad: 'x'.repeat(100) } });
    const u2 = await hrot.assetUpload({
      name: 'second.txt',
      mime: 'text/plain',
      data_base64: Buffer.from('second body').toString('base64'),
    });
    hrot.eventAppend({ kind: 'filler', payload: { pad: 'y'.repeat(100) } });
    hrot.eventAppend({ kind: 'filler', payload: { pad: 'z'.repeat(100) } });
    const archiveDir = path.join(hrot.root, '.sparkel', 'events');
    const archiveNames = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [];
    const archiveRaw = archiveNames.map((n) => fs.readFileSync(path.join(archiveDir, n), 'utf8')).join('');
    const listed = hrot.assetList({}).assets;
    const listed1 = listed.find((a) => a.asset_id === u1.asset_id);
    const listed2 = listed.find((a) => a.asset_id === u2.asset_id);
    const read1 = hrot.assetRead({ asset_id: u1.asset_id });
    const read2 = hrot.assetRead({ asset_id: u2.asset_id });
    check(
      'ingest-upload-events-across-archives',
      archiveNames.length >= 1 &&
        archiveRaw.includes(u1.asset_id) &&
        archiveRaw.includes(u2.asset_id) &&
        listed1?.name === 'original-note.md' &&
        listed1?.mime === 'text/markdown' &&
        listed2?.name === 'second.txt' &&
        listed2?.mime === 'text/plain' &&
        read1.name === 'original-note.md' &&
        read1.mime === 'text/markdown' &&
        read1.text.includes('BODY') &&
        read2.name === 'second.txt',
      `archives=${archiveNames.length} listed1=${listed1?.name}/${listed1?.mime} read1=${read1.name}/${read1.mime}`,
    );

    // ---------- B-F10/B-F11/S-F10: refs ----------
    const hr = await makeHost(rootDir, 'refs');
    hosts.push(hr);
    const extHan = path.join(rootDir, 'ext-han');
    fs.mkdirSync(extHan, { recursive: true });
    const hanText = '汉'.repeat(100000);
    fs.writeFileSync(path.join(extHan, 'han.txt'), hanText, 'utf8');
    const gHan = hr.refGrant({ conversation_id: 'c1', path: extHan });
    const chunks = [];
    let offset = 0;
    let firstTruncated = null;
    let offsetsConsistent = true;
    for (let i = 0; i < 8; i += 1) {
      const res = await hr.refRead({
        conversation_id: 'c1',
        ref_id: gHan.ref_id,
        path: 'han.txt',
        ...(offset ? { offset } : {}),
      });
      chunks.push(res.text);
      if (i === 0) firstTruncated = res.truncated;
      if (!res.truncated) break;
      if (res.next_offset !== offset + Buffer.byteLength(res.text)) offsetsConsistent = false;
      offset = res.next_offset;
    }
    const joinedHan = chunks.join('');
    check(
      'ref-text-utf8-chunk-boundary',
      firstTruncated === true &&
        offsetsConsistent &&
        chunks.length === 2 &&
        chunks.every((c) => !c.includes('\uFFFD')) &&
        joinedHan === hanText &&
        joinedHan.length === 100000,
      `chunks=${chunks.length} lens=${chunks.map((c) => c.length).join(',')} eq=${joinedHan === hanText}`,
    );

    const extPdf = path.join(rootDir, 'ext-pdf');
    fs.mkdirSync(extPdf, { recursive: true });
    const pdfBuf = makePdf(['Page one text', 'Page two text', 'Page three text']);
    fs.writeFileSync(path.join(extPdf, 'page.pdf'), pdfBuf);
    fs.writeFileSync(path.join(extPdf, 'fresh.pdf'), pdfBuf);
    const gPdf = hr.refGrant({ conversation_id: 'c2', path: extPdf });
    const pdfOk = await hr.refRead({ conversation_id: 'c2', ref_id: gPdf.ref_id, path: 'page.pdf' });
    let pdfPagesErr;
    let pdfBytesErr;
    let pdfTextErr;
    process.env.SPARKEL_PDF_MAX_PAGES = '2';
    pdfPagesErr = await errCode(() =>
      hr.refRead({ conversation_id: 'c2', ref_id: gPdf.ref_id, path: 'fresh.pdf' }),
    );
    delete process.env.SPARKEL_PDF_MAX_PAGES;
    process.env.SPARKEL_PDF_MAX_BYTES = '50';
    pdfBytesErr = await errCode(() =>
      hr.refRead({ conversation_id: 'c2', ref_id: gPdf.ref_id, path: 'page.pdf' }),
    );
    delete process.env.SPARKEL_PDF_MAX_BYTES;
    process.env.SPARKEL_PDF_MAX_TEXT_BYTES = '5';
    pdfTextErr = await errCode(() =>
      hr.refRead({ conversation_id: 'c2', ref_id: gPdf.ref_id, path: 'page.pdf' }),
    );
    delete process.env.SPARKEL_PDF_MAX_TEXT_BYTES;
    const freshOk = await hr.refRead({ conversation_id: 'c2', ref_id: gPdf.ref_id, path: 'fresh.pdf' });
    check(
      'ref-pdf-limits',
      pdfOk.page_count === 3 &&
        pdfOk.text.includes('Page one') &&
        pdfPagesErr === 'E_REF_TOO_LARGE' &&
        pdfBytesErr === 'E_REF_TOO_LARGE' &&
        pdfTextErr === 'E_REF_TOO_LARGE' &&
        freshOk.page_count === 3,
      `pages=${pdfPagesErr} bytes=${pdfBytesErr} text=${pdfTextErr} fresh=${freshOk.page_count}`,
    );

    // ingest PDF upload/extract + asset_read limits
    process.env.SPARKEL_PDF_MAX_PAGES = '2';
    const upPages = await errCode(() =>
      hr.assetUpload({
        name: 'upload.pdf',
        mime: 'application/pdf',
        data_base64: pdfBuf.toString('base64'),
      }),
    );
    delete process.env.SPARKEL_PDF_MAX_PAGES;
    process.env.SPARKEL_PDF_MAX_BYTES = '50';
    const upBytes = await errCode(() =>
      hr.assetUpload({
        name: 'upload.pdf',
        mime: 'application/pdf',
        data_base64: pdfBuf.toString('base64'),
      }),
    );
    delete process.env.SPARKEL_PDF_MAX_BYTES;
    process.env.SPARKEL_PDF_MAX_TEXT_BYTES = '5';
    const upText = await errCode(() =>
      hr.assetUpload({
        name: 'upload.pdf',
        mime: 'application/pdf',
        data_base64: pdfBuf.toString('base64'),
      }),
    );
    delete process.env.SPARKEL_PDF_MAX_TEXT_BYTES;
    const uploadsDir = path.join(hr.root, '.sparkel', 'uploads');
    const uploadsAfterFailures = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
    const pdfAsset = await hr.assetUpload({
      name: 'upload.pdf',
      mime: 'application/pdf',
      data_base64: pdfBuf.toString('base64'),
    });
    let rangeSpanErr;
    let rangeOk;
    let assetTextErr;
    process.env.SPARKEL_ASSET_PDF_PAGE_RANGE_MAX = '2';
    rangeSpanErr = await errCode(() =>
      hr.assetRead({ asset_id: pdfAsset.asset_id, page_range: [1, 3] }),
    );
    rangeOk = hr.assetRead({ asset_id: pdfAsset.asset_id, page_range: [1, 2] });
    delete process.env.SPARKEL_ASSET_PDF_PAGE_RANGE_MAX;
    process.env.SPARKEL_ASSET_PDF_TEXT_MAX_BYTES = '10';
    assetTextErr = await errCode(() => hr.assetRead({ asset_id: pdfAsset.asset_id }));
    delete process.env.SPARKEL_ASSET_PDF_TEXT_MAX_BYTES;
    check(
      'ingest-pdf-and-asset-read-limits',
      upPages === 'E_LIMIT' &&
        upBytes === 'E_LIMIT' &&
        upText === 'E_LIMIT' &&
        uploadsAfterFailures.filter((n) => n.endsWith('.pdf')).length === 0 &&
        pdfAsset.page_count === 3 &&
        rangeSpanErr === 'E_LIMIT' &&
        rangeOk.pages.length === 2 &&
        assetTextErr === 'E_LIMIT',
      `up=${upPages}/${upBytes}/${upText} range=${rangeSpanErr}/${rangeOk.pages.length} text=${assetTextErr}`,
    );

    // S-F10: grant identity binding
    const extSwap = path.join(rootDir, 'ext-swap');
    fs.mkdirSync(extSwap, { recursive: true });
    fs.writeFileSync(path.join(extSwap, 'a.txt'), 'ORIGINAL_SWAP\n', 'utf8');
    const gSwap = hr.refGrant({ conversation_id: 'c3', path: extSwap });
    const swapListOk = hr.refDirList({ conversation_id: 'c3', ref_id: gSwap.ref_id });
    fs.renameSync(extSwap, `${extSwap}-old`);
    fs.mkdirSync(extSwap);
    fs.writeFileSync(path.join(extSwap, 'a.txt'), 'REPLACED_SWAP\n', 'utf8');
    const listChanged = await errCode(() => hr.refDirList({ conversation_id: 'c3', ref_id: gSwap.ref_id }));
    const readChanged = await errCode(() =>
      hr.refRead({ conversation_id: 'c3', ref_id: gSwap.ref_id, path: 'a.txt' }),
    );
    fs.rmSync(extSwap, { recursive: true, force: true });
    fs.symlinkSync(outside, extSwap);
    const readReplacedBySymlink = await errCode(() =>
      hr.refRead({ conversation_id: 'c3', ref_id: gSwap.ref_id, path: 'secret.txt' }),
    );
    const regrant = hr.refGrant({ conversation_id: 'c3', path: extSwap });
    const readNew = await hr.refRead({
      conversation_id: 'c3',
      ref_id: regrant.ref_id,
      path: 'secret.txt',
    });
    check(
      'ref-grant-identity-unchanged-required',
      swapListOk.entries.length === 1 &&
        listChanged === 'E_REF_CHANGED' &&
        readChanged === 'E_REF_CHANGED' &&
        readReplacedBySymlink === 'E_REF_CHANGED' &&
        regrant.ref_id !== gSwap.ref_id &&
        readNew.text.includes('OUTSIDE_SECRET_MARKER'),
      `list=${listChanged} read=${readChanged} symlink=${readReplacedBySymlink} newId=${regrant.ref_id !== gSwap.ref_id}`,
    );

    // ---------- B-F13: config limits validation ----------
    const cfgDir = path.join(rootDir, 'cfg');
    const cs = new ConfigStore(cfgDir);
    cs.load();
    const invalidPatches = [
      { limits: { upload_max_mb: '50' } },
      { limits: { upload_max_mb: 0 } },
      { limits: { upload_max_mb: 1.5 } },
      { limits: { lease_wait_ms: -1 } },
      { limits: { max_subagents: 0 } },
      { limits: { max_depth: '3' } },
      { limits: { tool_output_max: 10 } },
      { limits: [] },
    ];
    const invalidCodes = [];
    for (const patch of invalidPatches) invalidCodes.push(await errCode(() => cs.update(patch)));
    const updated = cs.update({ limits: { upload_max_mb: 100 } });
    const diskCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8'));
    const reloaded = new ConfigStore(cfgDir).load();
    const cfgFiles = fs.readdirSync(cfgDir);
    check(
      'config-limits-validation',
      invalidCodes.every((c) => c === 'E_INVALID_ARG') &&
        updated.limits.upload_max_mb === 100 &&
        updated.limits.lease_wait_ms === 30000 &&
        diskCfg.limits.upload_max_mb === 100 &&
        reloaded.limits.upload_max_mb === 100 &&
        reloaded.limits.lease_wait_ms === 30000 &&
        typeof DEFAULT_LIMITS.lease_wait_ms === 'number' &&
        LIMIT_SPECS.upload_max_mb.max >= 100 &&
        cfgFiles.every((n) => !n.endsWith('.tmp') && !n.endsWith('.sparkel-tmp')),
      `invalid=${invalidCodes.join(',')} upload=${reloaded.limits.upload_max_mb}/${reloaded.limits.lease_wait_ms} files=${cfgFiles.join(',')}`,
    );
    const corruptDir = path.join(rootDir, 'cfg-corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(
      path.join(corruptDir, 'config.json'),
      JSON.stringify({
        provider: 'deepseek',
        limits: { upload_max_mb: '999', lease_wait_ms: -5, max_depth: 7 },
      }),
      'utf8',
    );
    const corruptLoaded = new ConfigStore(corruptDir).load();
    check(
      'config-limits-load-fallback',
      corruptLoaded.provider === 'deepseek' &&
        corruptLoaded.limits.upload_max_mb === 50 &&
        corruptLoaded.limits.lease_wait_ms === 30000 &&
        corruptLoaded.limits.max_depth === 7 &&
        corruptLoaded.limits.max_subagents === 4,
      `upload=${corruptLoaded.limits.upload_max_mb} wait=${corruptLoaded.limits.lease_wait_ms} depth=${corruptLoaded.limits.max_depth}`,
    );

    // ---------- S-F11: SecretStore tightens permissions on load ----------
    const secDir = path.join(rootDir, 'sec');
    fs.mkdirSync(secDir, { mode: 0o755 });
    fs.chmodSync(secDir, 0o755);
    const secPath = path.join(secDir, 'secrets.json');
    fs.writeFileSync(secPath, JSON.stringify({ deepseek: 'sk-test-secret' }), { mode: 0o644 });
    fs.chmodSync(secPath, 0o644);
    const ss = new SecretStore(secDir);
    const loadedSecret = ss.load();
    const fileMode = fs.statSync(secPath).mode & 0o777;
    const dirMode = fs.statSync(secDir).mode & 0o777;
    ss.set('openai', 'sk-second-secret');
    const fileMode2 = fs.statSync(secPath).mode & 0o777;
    const dirMode2 = fs.statSync(secDir).mode & 0o777;
    const secFiles = fs.readdirSync(secDir);
    check(
      'secrets-load-chmod',
      loadedSecret.deepseek === 'sk-test-secret' &&
        fileMode === 0o600 &&
        dirMode === 0o700 &&
        fileMode2 === 0o600 &&
        dirMode2 === 0o700 &&
        secFiles.every((n) => !n.endsWith('.tmp') && !n.endsWith('.sparkel-tmp')),
      `file=${fileMode.toString(8)} dir=${dirMode.toString(8)} after=${fileMode2.toString(8)}/${dirMode2.toString(8)}`,
    );
  } finally {
    for (const h of hosts) {
      try {
        h.shutdown();
      } catch {
        // ignore
      }
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} FAILED:`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log('\nALL HOST-HARDENING CHECKS PASSED');
}

main().catch((e) => {
  console.error('host-hardening-test crashed:', e?.stack ?? e);
  process.exit(1);
});
