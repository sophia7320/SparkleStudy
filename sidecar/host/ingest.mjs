import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, queryEvents, resolveSubject, ulid } from './events.mjs';
import { AppError, fail } from './errors.mjs';
import {
  assertInternalPath,
  mkdirInternal,
  readInternalFile,
  writeInternalFile,
} from './paths.mjs';

const ASSET_ID_RE = /^ast_[0-9A-HJKMNP-TV-Z]{26}$/;
const PDF_PREVIEW_CHARS = 400;
const TEXT_PREVIEW_CHARS = 400;

function envLimit(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** PDF size/page/text/time caps shared by ingest PDF extraction and ref_read PDF extraction. */
export function pdfLimits() {
  return {
    maxBytes: envLimit('SPARKEL_PDF_MAX_BYTES', 50 * 1024 * 1024),
    maxPages: envLimit('SPARKEL_PDF_MAX_PAGES', 500),
    maxTextBytes: envLimit('SPARKEL_PDF_MAX_TEXT_BYTES', 10 * 1024 * 1024),
    timeoutMs: envLimit('SPARKEL_PDF_EXTRACT_TIMEOUT_MS', 30000),
  };
}

/** Asset read caps (env-overridable so tests can exercise limits with small fixtures). */
export function assetReadLimits() {
  return {
    textMaxBytes: envLimit('SPARKEL_ASSET_TEXT_MAX_BYTES', 1024 * 1024),
    imageMaxBytes: envLimit('SPARKEL_ASSET_IMAGE_MAX_BYTES', 10 * 1024 * 1024),
    pdfPageRangeMax: envLimit('SPARKEL_ASSET_PDF_PAGE_RANGE_MAX', 10),
    pdfTextMaxBytes: envLimit('SPARKEL_ASSET_PDF_TEXT_MAX_BYTES', 1024 * 1024),
  };
}

const MIME_EXT = {
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/css': 'css',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/x-yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_MIME = {
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/x-yaml',
  yml: 'application/x-yaml',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function kindForMime(mime) {
  if (mime === 'application/pdf') return 'pdf';
  if (IMAGE_MIMES.has(mime)) return 'image';
  if (mime.startsWith('text/')) return 'text';
  if (Object.hasOwn(MIME_EXT, mime)) return 'text';
  return null;
}

export function kindForExt(ext) {
  if (ext === 'pdf') return 'pdf';
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'gif') return 'image';
  if (Object.hasOwn(EXT_MIME, ext)) return 'text';
  return null;
}

function normalizeMime(raw, name) {
  let mime = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (!mime || mime === 'application/octet-stream') {
    const ext = typeof name === 'string' ? name.toLowerCase().split('.').pop() : '';
    mime = EXT_MIME[ext] ?? '';
  }
  if (!mime) fail('E_INVALID_ARG', 'unsupported or missing mime type');
  let kind = kindForMime(mime);
  if (!kind && mime.startsWith('text/')) {
    mime = 'text/plain';
    kind = 'text';
  }
  if (!kind) fail('E_INVALID_ARG', `unsupported mime type: ${mime}`);
  return { mime, kind, ext: MIME_EXT[mime] ?? (kind === 'text' ? 'txt' : 'bin') };
}

function validateName(raw) {
  if (typeof raw !== 'string' || raw.length === 0) fail('E_INVALID_ARG', 'name must be a non-empty string');
  if (raw.length > 255) fail('E_INVALID_ARG', 'name is too long');
  if (/[\0-\x1f\x7f]/.test(raw)) fail('E_INVALID_ARG', 'name contains control characters');
  if (raw === '.' || raw === '..') fail('E_INVALID_ARG', 'invalid file name');
  if (raw.includes('/') || raw.includes('\\')) fail('E_INVALID_ARG', 'name must not contain path separators');
  return raw;
}

function subjectDir(root, subject) {
  return subject ? path.join(root, subject) : root;
}

function sparkelDir(root, subject) {
  return path.join(subjectDir(root, subject), '.sparkel');
}

function pageMarker(assetId, page) {
  return `[asset:${assetId}#p${String(page).padStart(3, '0')}]`;
}

function readUploadEvents(root, subject) {
  const map = new Map();
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    let events;
    try {
      events = queryEvents(root, { ...(subject ? { subject } : {}), kind: 'system.upload', limit: pageSize, offset });
    } catch (e) {
      if (e?.code === 'E_PATH_OUTSIDE') throw e;
      return map;
    }
    if (events.length === 0) break;
    for (const entry of events) {
      if (entry?.payload?.asset_id) map.set(entry.payload.asset_id, entry.payload);
    }
    if (events.length < pageSize) break;
  }
  return map;
}

function listUploadDirs(root, subject) {
  const existingDir = (dir) => {
    const info = assertInternalPath(root, dir, { allowMissing: true });
    return info.exists && info.stat.isDirectory();
  };
  if (subject) {
    const dir = path.join(sparkelDir(root, subject), 'uploads');
    return existingDir(dir) ? [{ subject, dir }] : [];
  }
  const dirs = [];
  const rootDir = path.join(root, '.sparkel', 'uploads');
  if (existingDir(rootDir)) dirs.push({ subject: null, dir: rootDir });
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(root, entry.name, '.sparkel', 'uploads');
    if (existingDir(dir)) dirs.push({ subject: entry.name, dir });
  }
  return dirs;
}

function readMeta(root, subject, assetId) {
  const metaPath = path.join(sparkelDir(root, subject), 'extracts', assetId, 'meta.json');
  try {
    return JSON.parse(readInternalFile(root, metaPath));
  } catch (e) {
    if (e?.code === 'E_PATH_OUTSIDE') throw e;
    return null;
  }
}

function listAssets(root, subject) {
  const assets = [];
  for (const { subject: subj, dir } of listUploadDirs(root, subject)) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const events = readUploadEvents(root, subj);
    for (const fileName of names) {
      const match = /^(ast_[0-9A-HJKMNP-TV-Z]{26})\.([A-Za-z0-9]+)$/.exec(fileName);
      if (!match) continue;
      const assetId = match[1];
      const ext = match[2].toLowerCase();
      const kind = kindForExt(ext);
      if (!kind) continue;
      let size = 0;
      try {
        const info = assertInternalPath(root, path.join(dir, fileName), { allowMissing: true });
        if (!info.exists || !info.stat.isFile()) continue;
        size = info.stat.size;
      } catch {
        continue;
      }
      const ev = events.get(assetId);
      const item = {
        asset_id: assetId,
        name: ev?.name ?? fileName,
        mime: ev?.mime ?? EXT_MIME[ext] ?? 'application/octet-stream',
        kind,
        size,
      };
      if (kind === 'pdf') {
        const meta = readMeta(root, subj, assetId);
        item.extract_status = meta?.status ?? 'missing';
        if (meta?.page_count !== undefined) item.page_count = meta.page_count;
      } else {
        item.extract_status = kind === 'text' ? 'ok' : 'none';
      }
      if (subj) item.subject = subj;
      assets.push(item);
    }
  }
  assets.sort((a, b) => (a.asset_id < b.asset_id ? -1 : a.asset_id > b.asset_id ? 1 : 0));
  return assets;
}

function locateAsset(root, assetId) {
  for (const { subject, dir } of listUploadDirs(root, null)) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const fileName of names) {
      const match = /^(ast_[0-9A-HJKMNP-TV-Z]{26})\.([A-Za-z0-9]+)$/.exec(fileName);
      if (!match || match[1] !== assetId) continue;
      const ext = match[2].toLowerCase();
      const kind = kindForExt(ext);
      if (!kind) continue;
      const abs = path.join(dir, fileName);
      const info = assertInternalPath(root, abs, { allowMissing: true });
      if (!info.exists || !info.stat.isFile()) continue;
      const ev = readUploadEvents(root, subject).get(assetId);
      return {
        assetId,
        subject,
        kind,
        ext,
        abs,
        size: info.stat.size,
        name: ev?.name ?? fileName,
        mime: ev?.mime ?? EXT_MIME[ext] ?? 'application/octet-stream',
      };
    }
  }
  return null;
}

let pdfjsPromise = null;
export function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const base = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = fileURLToPath(new URL('./pdf.worker.mjs', base));
      return { pdfjs, standardFonts: fileURLToPath(new URL('../../standard_fonts/', base)) };
    })();
  }
  return pdfjsPromise;
}

export function pageTextFromContent(content) {
  let text = '';
  for (const item of content?.items ?? []) {
    if (typeof item?.str !== 'string') continue;
    text += item.str;
    if (item.hasEOL) text += '\n';
    else if (item.str && !/\s$/.test(item.str)) text += ' ';
  }
  return text.replace(/[ \t]+\n/g, '\n').trim();
}

async function extractPdf(root, subject, assetId, buffer) {
  const limits = pdfLimits();
  if (buffer.length > limits.maxBytes) {
    fail('E_LIMIT', `PDF exceeds ${limits.maxBytes} bytes limit`, {
      size: buffer.length,
      max_bytes: limits.maxBytes,
    });
  }
  const { pdfjs, standardFonts } = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    standardFontDataUrl: standardFonts,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  let doc;
  try {
    const deadline = Date.now() + limits.timeoutMs;
    let timer;
    try {
      const promise = loadingTask.promise;
      promise.catch(() => {});
      doc = await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new AppError('E_LIMIT', `PDF extraction timed out after ${limits.timeoutMs}ms`, { timeout_ms: limits.timeoutMs })),
            limits.timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const pageCount = doc.numPages;
    if (pageCount > limits.maxPages) {
      fail('E_LIMIT', `PDF has ${pageCount} pages, exceeding the ${limits.maxPages} page limit`, {
        page_count: pageCount,
        max_pages: limits.maxPages,
      });
    }
    const pages = [];
    let totalTextBytes = 0;
    for (let i = 1; i <= pageCount; i++) {
      if (Date.now() > deadline) {
        fail('E_LIMIT', `PDF extraction timed out after ${limits.timeoutMs}ms`, { timeout_ms: limits.timeoutMs });
      }
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = pageTextFromContent(content);
      totalTextBytes += Buffer.byteLength(text);
      if (totalTextBytes > limits.maxTextBytes) {
        fail('E_LIMIT', `PDF extracted text exceeds ${limits.maxTextBytes} bytes limit`, {
          max_bytes: limits.maxTextBytes,
        });
      }
      pages.push(text);
    }
    const withText = pages.filter((t) => t.length > 0).length;
    const status = withText === 0 ? 'no_text' : withText === pageCount ? 'ok' : 'partial';
    const outDir = path.join(sparkelDir(root, subject), 'extracts', assetId);
    mkdirInternal(root, outDir);
    const meta = { asset_id: assetId, kind: 'pdf', page_count: pageCount, status };
    writeInternalFile(root, path.join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    pages.forEach((text, idx) => {
      const name = `p${String(idx + 1).padStart(3, '0')}.txt`;
      writeInternalFile(root, path.join(outDir, name), text.length > 0 ? `${text}\n` : '');
    });
    return { meta, preview: (pages[0] ?? '').slice(0, PDF_PREVIEW_CHARS) };
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // task cleanup is best-effort
    }
  }
}

function decodeBase64(raw, maxBytes) {
  if (typeof raw !== 'string') fail('E_INVALID_ARG', 'data_base64 must be a string');
  const maxB64 = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxB64) fail('E_LIMIT', `upload exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`, { max_bytes: maxBytes });
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) fail('E_INVALID_ARG', 'data_base64 is not valid base64');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length > maxBytes) fail('E_LIMIT', `upload exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`, { max_bytes: maxBytes });
  return buf;
}

export async function assetUpload(host, args = {}) {
  const { root } = host.requireRoot();
  const name = validateName(args.name);
  const subject = resolveSubject(root, args.subject);
  const { mime, kind, ext } = normalizeMime(args.mime, name);
  const maxMb = host.config?.load?.().limits?.upload_max_mb ?? 50;
  const buffer = decodeBase64(args.data_base64, maxMb * 1024 * 1024);
  const assetId = `ast_${ulid()}`;
  const uploadsDir = path.join(sparkelDir(root, subject), 'uploads');
  mkdirInternal(root, uploadsDir);
  const filePath = path.join(uploadsDir, `${assetId}.${ext}`);
  writeInternalFile(root, filePath, buffer);

  const result = { asset_id: assetId, kind, name, mime, size: buffer.length, subject };
  if (kind === 'text') {
    const text = buffer.toString('utf8');
    result.extract_preview = text.slice(0, TEXT_PREVIEW_CHARS);
    result.extract_status = 'ok';
  } else if (kind === 'pdf') {
    try {
      const { meta, preview } = await extractPdf(root, subject, assetId, buffer);
      result.page_count = meta.page_count;
      result.extract_status = meta.status;
      result.extract_preview = preview;
    } catch (e) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // best-effort cleanup
      }
      if (e instanceof AppError) throw e;
      fail('E_INVALID_ARG', `failed to extract PDF: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    result.extract_status = 'none';
  }

  appendEvent(
    root,
    subject,
    'system.upload',
    {
      asset_id: assetId,
      name,
      mime,
      size: buffer.length,
      subject: subject ?? null,
    },
    { maxBytes: host.config?.load?.().events_max_bytes },
  );
  return result;
}

export function assetList(host, args = {}) {
  const { root } = host.requireRoot();
  const subject = resolveSubject(root, args.subject);
  return { assets: listAssets(root, subject) };
}

export function assetRead(host, args = {}) {
  const { root } = host.requireRoot();
  const assetId = args.asset_id;
  if (typeof assetId !== 'string' || !ASSET_ID_RE.test(assetId)) {
    fail('E_NO_ASSET', 'asset not found', { asset_id: assetId ?? null });
  }
  const asset = locateAsset(root, assetId);
  if (!asset) fail('E_NO_ASSET', 'asset not found', { asset_id: assetId });

  const limits = assetReadLimits();
  const base = { asset_id: asset.assetId, name: asset.name, mime: asset.mime, size: asset.size };
  if (asset.kind === 'text') {
    if (asset.size > limits.textMaxBytes) {
      fail('E_LIMIT', `asset text exceeds ${limits.textMaxBytes} bytes limit`, {
        size: asset.size,
        max_bytes: limits.textMaxBytes,
      });
    }
    const content = readInternalFile(root, asset.abs, { maxBytes: limits.textMaxBytes });
    const marker = pageMarker(asset.assetId, 1);
    return {
      ...base,
      kind: 'text',
      page: 1,
      marker,
      text: `${marker}\n${content}\n${marker}`,
      truncated: false,
    };
  }

  if (asset.kind === 'image') {
    if (asset.size > limits.imageMaxBytes) {
      fail('E_LIMIT', `asset image exceeds ${limits.imageMaxBytes} bytes limit`, {
        size: asset.size,
        max_bytes: limits.imageMaxBytes,
      });
    }
    const marker = pageMarker(asset.assetId, 1);
    const explanation = `图片素材 ${asset.name} (${asset.mime}, ${asset.size} bytes)；引用标记 ${marker}`;
    const result = { ...base, kind: 'image', marker, mimeType: asset.mime, explanation };
    if (host.visionSupport === false) {
      return { ...result, notice: 'model_no_vision', message: 'current model does not support image input' };
    }
    result.data_base64 = readInternalFile(root, asset.abs, {
      encoding: null,
      maxBytes: limits.imageMaxBytes,
    }).toString('base64');
    return result;
  }

  // PDF
  const meta = readMeta(root, asset.subject, asset.assetId);
  if (!meta) {
    fail('E_NOT_FOUND', 'PDF extraction not found for asset', { asset_id: assetId });
  }
  const pageCount = meta.page_count;
  let pages;
  let hint = null;
  const hasPage = args.page !== undefined && args.page !== null;
  const hasRange = args.page_range !== undefined && args.page_range !== null;
  if (hasPage && hasRange) fail('E_INVALID_ARG', 'pass either page or page_range, not both');
  if (hasPage) {
    if (!Number.isInteger(args.page) || args.page < 1 || args.page > pageCount) {
      fail('E_INVALID_ARG', `page must be an integer between 1 and ${pageCount}`);
    }
    pages = [args.page];
  } else if (hasRange) {
    if (
      !Array.isArray(args.page_range) ||
      args.page_range.length !== 2 ||
      !args.page_range.every(Number.isInteger) ||
      args.page_range[0] < 1 ||
      args.page_range[1] < args.page_range[0] ||
      args.page_range[1] > pageCount
    ) {
      fail('E_INVALID_ARG', `page_range must be [start, end] within 1..${pageCount}`);
    }
    if (args.page_range[1] - args.page_range[0] + 1 > limits.pdfPageRangeMax) {
      fail('E_LIMIT', `page_range spans more than ${limits.pdfPageRangeMax} pages`, {
        max_pages: limits.pdfPageRangeMax,
      });
    }
    pages = [];
    for (let p = args.page_range[0]; p <= args.page_range[1]; p++) pages.push(p);
  } else {
    pages = Array.from({ length: Math.min(3, pageCount) }, (_, i) => i + 1);
    if (pageCount > 3) {
      hint = `PDF has ${pageCount} pages; showing pages 1-3. Pass page or page_range to read more.`;
    }
  }
  const outDir = path.join(sparkelDir(root, asset.subject), 'extracts', asset.assetId);
  let totalTextBytes = 0;
  const pageBlocks = pages.map((p) => {
    const marker = pageMarker(asset.assetId, p);
    let text = '';
    try {
      text = readInternalFile(root, path.join(outDir, `p${String(p).padStart(3, '0')}.txt`)).trimEnd();
    } catch (e) {
      if (e.code !== 'E_NOT_FOUND') throw e;
      text = '';
    }
    const blockText = `${marker}\n${text}\n${marker}`;
    totalTextBytes += Buffer.byteLength(blockText);
    if (totalTextBytes > limits.pdfTextMaxBytes) {
      fail('E_LIMIT', `PDF pages exceed ${limits.pdfTextMaxBytes} bytes response limit`, {
        max_bytes: limits.pdfTextMaxBytes,
      });
    }
    return { page: p, marker, text: blockText };
  });
  const result = {
    ...base,
    kind: 'pdf',
    page_count: pageCount,
    status: meta.status,
    pages: pageBlocks,
    text: pageBlocks.map((b) => b.text).join('\n\n'),
  };
  if (hint) result.hint = hint;
  if (meta.status === 'no_text') {
    result.notice = 'no_text';
    result.message = 'PDF contains no extractable text (scanned image? OCR is not supported).';
  }
  return result;
}
