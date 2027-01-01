import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, resolveSubject, ulid } from './events.mjs';
import { fail } from './errors.mjs';

const ASSET_ID_RE = /^ast_[0-9A-HJKMNP-TV-Z]{26}$/;
const PDF_PREVIEW_CHARS = 400;
const TEXT_PREVIEW_CHARS = 400;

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
  const file = path.join(sparkelDir(root, subject), 'events.jsonl');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return map;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.kind === 'system.upload' && entry.payload?.asset_id) {
      map.set(entry.payload.asset_id, entry.payload);
    }
  }
  return map;
}

function listUploadDirs(root, subject) {
  if (subject) {
    return [{ subject, dir: path.join(sparkelDir(root, subject), 'uploads') }];
  }
  const dirs = [{ subject: null, dir: path.join(root, '.sparkel', 'uploads') }];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    dirs.push({ subject: entry.name, dir: path.join(root, entry.name, '.sparkel', 'uploads') });
  }
  return dirs;
}

function readMeta(root, subject, assetId) {
  const metaPath = path.join(sparkelDir(root, subject), 'extracts', assetId, 'meta.json');
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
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
        size = fs.statSync(path.join(dir, fileName)).size;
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
      const ev = readUploadEvents(root, subject).get(assetId);
      return {
        assetId,
        subject,
        kind,
        ext,
        abs,
        size: fs.statSync(abs).size,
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
    doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    const pages = [];
    for (let i = 1; i <= pageCount; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      pages.push(pageTextFromContent(content));
    }
    const withText = pages.filter((t) => t.length > 0).length;
    const status = withText === 0 ? 'no_text' : withText === pageCount ? 'ok' : 'partial';
    const outDir = path.join(sparkelDir(root, subject), 'extracts', assetId);
    fs.mkdirSync(outDir, { recursive: true });
    const meta = { asset_id: assetId, kind: 'pdf', page_count: pageCount, status };
    fs.writeFileSync(path.join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    pages.forEach((text, idx) => {
      const name = `p${String(idx + 1).padStart(3, '0')}.txt`;
      fs.writeFileSync(path.join(outDir, name), text.length > 0 ? `${text}\n` : '', 'utf8');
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
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filePath = path.join(uploadsDir, `${assetId}.${ext}`);
  fs.writeFileSync(filePath, buffer);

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

  const base = { asset_id: asset.assetId, name: asset.name, mime: asset.mime, size: asset.size };
  if (asset.kind === 'text') {
    const content = fs.readFileSync(asset.abs).toString('utf8');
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
    const marker = pageMarker(asset.assetId, 1);
    const explanation = `图片素材 ${asset.name} (${asset.mime}, ${asset.size} bytes)；引用标记 ${marker}`;
    const result = { ...base, kind: 'image', marker, mimeType: asset.mime, explanation };
    if (host.visionSupport === false) {
      return { ...result, notice: 'model_no_vision', message: 'current model does not support image input' };
    }
    result.data_base64 = fs.readFileSync(asset.abs).toString('base64');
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
    pages = [];
    for (let p = args.page_range[0]; p <= args.page_range[1]; p++) pages.push(p);
  } else {
    pages = Array.from({ length: Math.min(3, pageCount) }, (_, i) => i + 1);
    if (pageCount > 3) {
      hint = `PDF has ${pageCount} pages; showing pages 1-3. Pass page or page_range to read more.`;
    }
  }
  const outDir = path.join(sparkelDir(root, asset.subject), 'extracts', asset.assetId);
  const pageBlocks = pages.map((p) => {
    const marker = pageMarker(asset.assetId, p);
    let text = '';
    try {
      text = fs.readFileSync(path.join(outDir, `p${String(p).padStart(3, '0')}.txt`), 'utf8').trimEnd();
    } catch {
      text = '';
    }
    return { page: p, marker, text: `${marker}\n${text}\n${marker}` };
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
