import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, fail } from './errors.mjs';
import { ulid } from './events.mjs';
import { kindForExt, loadPdfjs, pageTextFromContent } from './ingest.mjs';

export const REF_TEXT_MAX_BYTES = 200 * 1024;
export const REF_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const REF_LIST_MAX_ENTRIES = 500;

const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function conversationKey(raw) {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  fail('E_INVALID_ARG', 'conversation_id must be a non-empty string');
}

function expandGrantPath(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('E_INVALID_ARG', 'path must be a non-empty string');
  }
  let p = raw.trim();
  if (p.includes('\0')) fail('E_INVALID_ARG', 'path contains NUL byte');
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) fail('E_INVALID_ARG', 'path must be an absolute path', { path: raw });
  return path.resolve(p);
}

function extOf(name) {
  const base = path.basename(name);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx + 1).toLowerCase();
}

function inferKind(name) {
  return kindForExt(extOf(name)) ?? 'other';
}

function readTextChunk(real, base, rawOffset) {
  let offset = 0;
  if (rawOffset !== undefined && rawOffset !== null) {
    if (!Number.isInteger(rawOffset) || rawOffset < 0) {
      fail('E_INVALID_ARG', 'offset must be an integer >= 0');
    }
    offset = rawOffset;
  }
  const size = base.size;
  if (offset > size) {
    fail('E_INVALID_ARG', `offset ${offset} exceeds file size ${size}`);
  }
  let buffer = Buffer.alloc(0);
  if (offset < size) {
    const len = Math.min(REF_TEXT_MAX_BYTES, size - offset);
    let fd;
    try {
      fd = fs.openSync(real, 'r');
      buffer = Buffer.alloc(len);
      const read = fs.readSync(fd, buffer, 0, len, offset);
      buffer = buffer.subarray(0, read);
    } catch {
      fail('E_REF_UNREADABLE', 'file is not readable', { path: base.path });
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // close is best-effort
        }
      }
    }
  }
  if (buffer.includes(0)) {
    fail('E_REF_UNSUPPORTED', 'binary file is not supported by ref_read', { path: base.path });
  }
  const text = buffer.toString('utf8');
  const consumed = offset + buffer.length;
  const truncated = consumed < size;
  const result = { ...base, kind: 'text', mime: 'text/plain', offset, text, truncated };
  if (truncated) {
    result.next_offset = consumed;
    result.hint = `text truncated at ${REF_TEXT_MAX_BYTES} bytes per read; pass offset=${consumed} to continue`;
  }
  return result;
}

async function loadOrExtractPdf(real, size, mtimeMs, cacheDir) {
  const key = crypto.createHash('sha256').update(real).digest('hex');
  const dir = path.join(cacheDir, key);
  const metaPath = path.join(dir, 'meta.json');
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    meta = null;
  }
  if (
    meta &&
    meta.source === real &&
    meta.size === size &&
    meta.mtime_ms === mtimeMs &&
    Number.isInteger(meta.page_count) &&
    meta.page_count > 0
  ) {
    const pages = [];
    let ok = true;
    for (let i = 1; i <= meta.page_count; i++) {
      try {
        const raw = fs.readFileSync(path.join(dir, `p${String(i).padStart(3, '0')}.txt`), 'utf8');
        pages.push(raw.endsWith('\n') ? raw.slice(0, -1) : raw);
      } catch {
        ok = false;
        break;
      }
    }
    if (ok) return pages;
  }

  const { pdfjs, standardFonts } = await loadPdfjs();
  const buffer = fs.readFileSync(real);
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    standardFontDataUrl: standardFonts,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  let pages;
  try {
    const doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      fail('E_REF_UNSUPPORTED', 'PDF has no pages');
    }
    pages = [];
    for (let i = 1; i <= pageCount; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      pages.push(pageTextFromContent(content));
    }
    const withText = pages.filter((text) => text.length > 0).length;
    const status = withText === 0 ? 'no_text' : withText === pageCount ? 'ok' : 'partial';
    try {
      fs.mkdirSync(dir, { recursive: true });
      const metaOut = { source: real, size, mtime_ms: mtimeMs, page_count: pageCount, status };
      fs.writeFileSync(metaPath, `${JSON.stringify(metaOut, null, 2)}\n`, 'utf8');
      pages.forEach((text, idx) => {
        const name = `p${String(idx + 1).padStart(3, '0')}.txt`;
        fs.writeFileSync(path.join(dir, name), text.length > 0 ? `${text}\n` : '', 'utf8');
      });
    } catch {
      // cache writes are best-effort; the authorized folder is never written
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    fail('E_REF_UNSUPPORTED', `failed to extract PDF: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // task cleanup is best-effort
    }
  }
  return pages;
}

async function readPdf(real, st, base, rawPage, cacheDir) {
  const pages = await loadOrExtractPdf(real, st.size, Math.floor(st.mtimeMs), cacheDir);
  const pageCount = pages.length;
  const hasPage = rawPage !== undefined && rawPage !== null;
  let page = 1;
  let hint = null;
  if (hasPage) {
    if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > pageCount) {
      fail('E_INVALID_ARG', `page must be an integer between 1 and ${pageCount}`, { page_count: pageCount });
    }
    page = rawPage;
  } else if (pageCount > 1) {
    hint = `PDF has ${pageCount} pages; showing page 1. Pass page to read other pages.`;
  }
  const withText = pages.filter((text) => text.length > 0).length;
  const status = withText === 0 ? 'no_text' : withText === pageCount ? 'ok' : 'partial';
  let text = pages[page - 1] ?? '';
  let truncated = false;
  if (text.length > REF_TEXT_MAX_BYTES) {
    text = text.slice(0, REF_TEXT_MAX_BYTES);
    truncated = true;
  }
  const result = {
    ...base,
    kind: 'pdf',
    mime: 'application/pdf',
    page,
    page_count: pageCount,
    status,
    text,
    truncated,
  };
  if (hint) result.hint = hint;
  if (status === 'no_text') {
    result.notice = 'no_text';
    result.message = 'PDF contains no extractable text (scanned image? OCR is not supported).';
  }
  return result;
}

/**
 * In-memory, conversation-scoped read-only folder grants. Never persisted:
 * a sidecar restart clears every grant; deletion clears the conversation bucket.
 */
export class RefStore {
  constructor() {
    this.byConversation = new Map();
  }

  grant(args = {}) {
    const conversationId = conversationKey(args.conversation_id);
    const target = expandGrantPath(args.path);
    let lst;
    try {
      lst = fs.statSync(target);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        fail('E_REF_NOT_FOUND', 'path does not exist', { path: target });
      }
      fail('E_REF_UNREADABLE', 'path is not readable', { path: target });
    }
    if (!lst.isDirectory()) fail('E_REF_NOT_DIR', 'path is not a directory', { path: target });
    let real;
    try {
      real = fs.realpathSync(target);
    } catch {
      fail('E_REF_NOT_FOUND', 'path does not exist', { path: target });
    }
    try {
      fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      fail('E_REF_UNREADABLE', 'directory is not readable', { path: real });
    }
    let map = this.byConversation.get(conversationId);
    if (!map) {
      map = new Map();
      this.byConversation.set(conversationId, map);
    }
    for (const existing of map.values()) {
      if (existing.path === real) {
        return { grant: { ...existing }, created: false, conversation_id: conversationId };
      }
    }
    const grant = { ref_id: `ref_${ulid()}`, name: path.basename(real) || real, path: real };
    map.set(grant.ref_id, grant);
    return { grant: { ...grant }, created: true, conversation_id: conversationId };
  }

  listGrants(args = {}) {
    const conversationId = conversationKey(args.conversation_id);
    const map = this.byConversation.get(conversationId);
    const grants = map ? [...map.values()].map((g) => ({ ref_id: g.ref_id, name: g.name, path: g.path })) : [];
    return { conversation_id: conversationId, grants };
  }

  revoke(args = {}) {
    const conversationId = conversationKey(args.conversation_id);
    const refId = args.ref_id;
    if (typeof refId !== 'string' || refId.length === 0) {
      fail('E_INVALID_ARG', 'ref_id must be a non-empty string');
    }
    const map = this.byConversation.get(conversationId);
    const grant = map?.get(refId);
    if (!grant) fail('E_REF_NOT_FOUND', 'reference grant not found for this conversation', { ref_id: refId });
    map.delete(refId);
    if (map.size === 0) this.byConversation.delete(conversationId);
    return { conversation_id: conversationId, ref_id: refId, path: grant.path, name: grant.name };
  }

  clearConversation(conversationId) {
    if (conversationId === undefined || conversationId === null || conversationId === '') return;
    this.byConversation.delete(String(conversationId).trim());
  }

  clearAll() {
    this.byConversation.clear();
  }

  promptGrants(conversationId) {
    if (conversationId === undefined || conversationId === null || conversationId === '') return [];
    const map = this.byConversation.get(String(conversationId).trim());
    if (!map) return [];
    return [...map.values()].map((g) => ({ ref_id: g.ref_id, name: g.name, path: g.path }));
  }

  getGrant(conversationId, rawRefId) {
    if (typeof rawRefId !== 'string' || rawRefId.length === 0) {
      fail('E_INVALID_ARG', 'ref_id must be a non-empty string');
    }
    const cid = conversationKey(conversationId);
    const grant = this.byConversation.get(cid)?.get(rawRefId);
    if (!grant) {
      fail('E_REF_NOT_FOUND', 'reference grant not found for this conversation', { ref_id: rawRefId });
    }
    return grant;
  }

  resolveRoot(grant) {
    let real;
    try {
      real = fs.realpathSync(grant.path);
    } catch {
      fail('E_REF_NOT_FOUND', 'authorized folder no longer exists', { ref_id: grant.ref_id });
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      fail('E_REF_NOT_FOUND', 'authorized folder no longer exists', { ref_id: grant.ref_id });
    }
    if (!st.isDirectory()) {
      fail('E_REF_NOT_DIR', 'authorized path is no longer a directory', { ref_id: grant.ref_id });
    }
    try {
      fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      fail('E_REF_UNREADABLE', 'authorized folder is not readable', { ref_id: grant.ref_id });
    }
    return real;
  }

  resolveRelative(rootReal, rawPath, { allowEmpty }) {
    const relRaw = rawPath === undefined || rawPath === null ? '' : rawPath;
    if (typeof relRaw !== 'string') fail('E_INVALID_ARG', 'path must be a string');
    if (relRaw.includes('\0')) fail('E_INVALID_ARG', 'path contains NUL byte');
    if (!allowEmpty && relRaw.trim() === '') {
      fail('E_INVALID_ARG', 'path must be a non-empty relative path');
    }
    if (path.isAbsolute(relRaw)) {
      fail('E_REF_PATH_OUTSIDE', 'path must be relative to the authorized root', { path: relRaw });
    }
    const target = path.resolve(rootReal, relRaw === '' ? '.' : relRaw);
    if (!isInside(rootReal, target)) {
      fail('E_REF_PATH_OUTSIDE', 'path escapes the authorized root', { path: relRaw });
    }
    let real;
    try {
      real = fs.realpathSync(target);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        fail('E_REF_NOT_FOUND', 'path not found in authorized folder', { path: relRaw });
      }
      fail('E_REF_UNREADABLE', 'path is not readable', { path: relRaw });
    }
    if (!isInside(rootReal, real)) {
      fail('E_REF_PATH_OUTSIDE', 'path resolves outside the authorized root via symlink', { path: relRaw });
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      fail('E_REF_NOT_FOUND', 'path not found in authorized folder', { path: relRaw });
    }
    const rel = path.relative(rootReal, real).split(path.sep).join('/');
    return { real, st, rel };
  }

  listDir(args = {}) {
    const grant = this.getGrant(args.conversation_id, args.ref_id);
    const rootReal = this.resolveRoot(grant);
    const { real, st, rel } = this.resolveRelative(rootReal, args.path, { allowEmpty: true });
    if (!st.isDirectory()) fail('E_REF_NOT_DIR', 'path is not a directory', { path: args.path ?? '' });
    let dirents;
    try {
      dirents = fs.readdirSync(real, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') fail('E_REF_NOT_FOUND', 'path no longer exists', { path: args.path ?? '' });
      fail('E_REF_UNREADABLE', 'directory is not readable', { path: args.path ?? '' });
    }
    const entries = [];
    for (const dirent of dirents) {
      const abs = path.join(real, dirent.name);
      let stEntry;
      try {
        const lst = fs.lstatSync(abs);
        if (lst.isSymbolicLink()) {
          const realEntry = fs.realpathSync(abs);
          if (!isInside(rootReal, realEntry)) continue;
          stEntry = fs.statSync(abs);
        } else {
          stEntry = lst;
        }
      } catch {
        continue;
      }
      let type;
      if (stEntry.isDirectory()) type = 'dir';
      else if (stEntry.isFile()) type = 'file';
      else continue;
      const relPath = rel ? `${rel}/${dirent.name}` : dirent.name;
      entries.push({
        name: dirent.name,
        type,
        size: type === 'file' ? stEntry.size : 0,
        kind: type === 'dir' ? 'dir' : inferKind(dirent.name),
        path: relPath,
      });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    const total = entries.length;
    const truncated = total > REF_LIST_MAX_ENTRIES;
    return {
      ref_id: grant.ref_id,
      path: rel,
      entries: entries.slice(0, REF_LIST_MAX_ENTRIES),
      total,
      truncated,
      limit: REF_LIST_MAX_ENTRIES,
    };
  }

  async read(args = {}, { vision = null, cacheDir } = {}) {
    const grant = this.getGrant(args.conversation_id, args.ref_id);
    const rootReal = this.resolveRoot(grant);
    const { real, st, rel } = this.resolveRelative(rootReal, args.path, { allowEmpty: false });
    if (st.isDirectory()) fail('E_REF_NOT_DIR', 'path is a directory, not a file', { path: args.path });
    if (!st.isFile()) fail('E_REF_UNSUPPORTED', 'path is not a regular file', { path: args.path });
    const name = path.basename(real);
    const kind = inferKind(name);
    const base = { ref_id: grant.ref_id, path: rel, name, size: st.size };
    if (kind === 'text') return readTextChunk(real, base, args.offset);
    if (kind === 'image') {
      if (st.size > REF_IMAGE_MAX_BYTES) {
        fail('E_REF_TOO_LARGE', `image exceeds ${REF_IMAGE_MAX_BYTES / (1024 * 1024)}MB limit`, {
          size: st.size,
          max_bytes: REF_IMAGE_MAX_BYTES,
        });
      }
      const ext = extOf(name);
      const mime = IMAGE_MIME[ext] ?? 'application/octet-stream';
      const explanation = `图片文件 ${name} (${mime}, ${st.size} bytes)`;
      const result = { ...base, kind: 'image', mime, mimeType: mime, explanation };
      if (vision === false) {
        return { ...result, notice: 'model_no_vision', message: 'current model does not support image input' };
      }
      result.data_base64 = fs.readFileSync(real).toString('base64');
      return result;
    }
    if (kind === 'pdf') return readPdf(real, st, base, args.page, cacheDir);
    fail('E_REF_UNSUPPORTED', `unsupported file type for ref_read: ${kind}`, { path: args.path });
  }
}
