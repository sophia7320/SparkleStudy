import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import { confinedRealPath, resolveWorkspacePath } from './paths.mjs';

const READ_LIMIT_BYTES = 256 * 1024;
const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const USER_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const EDIT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const TMP_SUFFIX = '.sparkel-tmp';
const HIDDEN_NAMES = new Set(['.sparkel', '.git']);
const IMAGE_EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeDelayMs() {
  const raw = Number(process.env.SPARKEL_WRITE_DELAY_MS ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // directory fsync is best-effort on platforms that support it
  }
}

function formatWriting(store, rel) {
  const writing = store.writingFor(rel);
  return writing ? { writer: writing.writer, expires_at: writing.expires_at } : null;
}

function resolvePathArg(host, rawPath, opts) {
  const { root } = host.requireRoot();
  return resolveWorkspacePath(root, rawPath, opts);
}

/** Open a regular file for reading without following a symlink at the final component. */
function openReadNoFollow(abs, rel) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(abs, flags);
  } catch (e) {
    if (e.code === 'ELOOP') fail('E_PATH_OUTSIDE', 'reads do not follow symbolic links', { path: rel });
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail('E_NOT_FOUND', 'file not found', { path: rel });
    if (e.code === 'EISDIR') fail('E_INVALID_ARG', 'not a regular file', { path: rel });
    throw e;
  }
  let st;
  try {
    st = fs.fstatSync(fd);
    if (!st.isFile()) fail('E_INVALID_ARG', 'not a regular file', { path: rel });
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
  return { fd, st };
}

function readExact(fd, start, length) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const n = fs.readSync(fd, buf, off, length - off, start + off);
    if (n <= 0) break;
    off += n;
  }
  return buf.subarray(0, off);
}

/** Find the newest regular (non-symlink) in-flight temp file for `abs`. */
function findLiveTemp(abs) {
  const dir = path.dirname(abs);
  const prefix = `${path.basename(abs)}.`;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(TMP_SUFFIX)) continue;
    const candidate = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { path: candidate, mtimeMs: st.mtimeMs };
  }
  return best ? best.path : null;
}

export async function fsRead(host, args = {}) {
  const { store } = host.requireRoot();
  const { abs, rel } = resolvePathArg(host, args.path);
  const mode = args.mode ?? 'committed';
  if (mode !== 'committed' && mode !== 'live') {
    fail('E_INVALID_ARG', 'mode must be "committed" or "live"');
  }
  let range = null;
  if (args.range !== undefined && args.range !== null) {
    range = args.range;
    if (typeof range !== 'object' || Array.isArray(range)) fail('E_INVALID_ARG', 'range must be an object');
    const start = range.start ?? 0;
    if (!Number.isInteger(start) || start < 0) {
      fail('E_INVALID_ARG', 'range.start/end must be non-negative integers with start <= end');
    }
    if (range.end !== undefined && range.end !== null && !Number.isInteger(range.end)) {
      fail('E_INVALID_ARG', 'range.start/end must be non-negative integers with start <= end');
    }
  }
  let source = abs;
  const writing = formatWriting(store, rel);
  if (mode === 'live' && writing) {
    const tmp = findLiveTemp(abs);
    if (tmp) source = tmp;
  }
  const { fd, st } = openReadNoFollow(source, rel);
  let out;
  let truncated = false;
  try {
    const size = st.size;
    if (range) {
      const start = range.start ?? 0;
      const end = range.end ?? size;
      if (!Number.isInteger(end) || end < start) {
        fail('E_INVALID_ARG', 'range.start/end must be non-negative integers with start <= end');
      }
      if (end - start > MAX_RANGE_BYTES) fail('E_LIMIT', 'requested range exceeds 8MB', { max: MAX_RANGE_BYTES });
      truncated = end > size;
      const limit = Math.min(end, size);
      const len = start < limit ? limit - start : 0;
      out = len > 0 ? readExact(fd, start, len) : Buffer.alloc(0);
    } else {
      const len = Math.min(size, READ_LIMIT_BYTES);
      out = len > 0 ? readExact(fd, 0, len) : Buffer.alloc(0);
      truncated = size > READ_LIMIT_BYTES;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    content: out.toString('utf8'),
    version: store.getMeta(rel).version,
    writing,
    truncated,
  };
}

export async function writeWithLease(store, rel, abs, content, leaseId) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${crypto.randomBytes(8).toString('hex')}${TMP_SUFFIX}`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, flags, 0o644);
  try {
    fs.writeFileSync(fd, Buffer.from(content, 'utf8'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    const delay = writeDelayMs();
    if (delay > 0) await sleep(delay);
    if (!store.isLeaseActive(leaseId)) {
      fail('E_LEASE_LOST', 'lease was lost before commit', { path: rel });
    }
    fs.renameSync(tmp, abs);
    fsyncDir(path.dirname(abs));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw e;
  }
  const meta = store.getMeta(rel);
  meta.version += 1;
  meta.updated_at = new Date().toISOString();
  meta.writing = null;
  delete meta.deleted;
  store.putMeta(rel, meta);
  return { version: meta.version, updated_at: meta.updated_at };
}

/** Run a leased mutation; guarantees lease release and commit-time lease check. */
export async function withLease(host, rel, args, fn, { signal } = {}) {
  const { store } = host.requireRoot();
  const writer = typeof args.writer === 'string' && args.writer ? args.writer : 'ai';
  return store.enqueueWriterOp(
    rel,
    writer,
    async () => {
      const held = store.activeLease(rel);
      if (args.caller?.kind === 'subagent') {
        if (!held || held.writer !== writer) {
          fail('E_CONFLICT', 'subagent has no lease for this path; pass it in grants or call res_lock first', {
            path: rel,
            writer,
          });
        }
        return store.withPinnedLease(held.lease_id, () => fn(held, store));
      }
      // Reuse a lease this writer already holds (e.g. res_lock followed by fs_write) instead of self-deadlocking.
      if (held && held.writer === writer) {
        return store.withPinnedLease(held.lease_id, () => fn(held, store));
      }
      const lease = await store.acquire(rel, { writer, waitMs: args.wait_ms, signal });
      try {
        return await store.withPinnedLease(lease.lease_id, () => fn(lease, store));
      } finally {
        try {
          store.release(lease.lease_id, { writer });
        } catch {
          // already expired/released
        }
      }
    },
    { signal },
  );
}

export async function fsWrite(host, args = {}, { signal } = {}) {
  const { abs, rel } = resolvePathArg(host, args.path, { rejectSymlinkDirs: true });
  if (typeof args.content !== 'string') fail('E_INVALID_ARG', 'content must be a string');
  const mode = args.mode ?? 'upsert';
  if (!['upsert', 'create', 'replace'].includes(mode)) {
    fail('E_INVALID_ARG', 'mode must be "create" or "replace"');
  }
  return withLease(host, rel, args, async (lease, store) => {
    let exists = false;
    let isDir = false;
    try {
      const st = fs.statSync(abs);
      exists = true;
      isDir = st.isDirectory();
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    if (isDir) fail('E_INVALID_ARG', 'path is a directory', { path: rel });
    if (mode === 'create' && exists) fail('E_CONFLICT', 'file already exists', { path: rel });
    if (mode === 'replace' && !exists) fail('E_NOT_FOUND', 'file not found', { path: rel });
    return writeWithLease(store, rel, abs, args.content, lease.lease_id);
  }, { signal });
}

export function applyTextEdits(content, edits, rel) {
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!edit || typeof edit !== 'object') fail('E_INVALID_ARG', `edit[${i}] must be an object`);
    if (typeof edit.old === 'string') {
      if (edit.old.length === 0) fail('E_INVALID_ARG', `edit[${i}].old must not be empty`);
      if (typeof edit.new !== 'string') fail('E_INVALID_ARG', `edit[${i}].new must be a string`);
      const first = content.indexOf(edit.old);
      const last = content.lastIndexOf(edit.old);
      if (first < 0 || first !== last) {
        fail('E_CONFLICT', first < 0 ? 'old text not found' : 'old text is not unique', {
          path: rel,
          edit: i,
          reason: first < 0 ? 'not_found' : 'not_unique',
        });
      }
      content = content.slice(0, first) + edit.new + content.slice(first + edit.old.length);
    } else if (typeof edit.hashline === 'string') {
      const match = /^(\d+)-([0-9a-fA-F]{2})$/.exec(edit.hashline);
      if (!match) fail('E_INVALID_ARG', `edit[${i}].hashline must be "<line>-<2 hex>"`);
      if (!Array.isArray(edit.lines) || !edit.lines.every((l) => typeof l === 'string')) {
        fail('E_INVALID_ARG', `edit[${i}].lines must be an array of strings`);
      }
      const trailing = content.endsWith('\n');
      const rows = content.split('\n');
      if (trailing) rows.pop();
      const lineNo = Number(match[1]);
      if (lineNo < 1 || lineNo > rows.length) {
        fail('E_CONFLICT', 'hashline out of range', { path: rel, edit: i, line: lineNo });
      }
      const actual = sha256(rows[lineNo - 1]).slice(0, 2);
      if (actual !== match[2].toLowerCase()) {
        fail('E_CONFLICT', 'hashline mismatch', {
          path: rel,
          edit: i,
          line: lineNo,
          expected: match[2].toLowerCase(),
          actual,
        });
      }
      rows.splice(lineNo - 1, 1, ...edit.lines);
      content = rows.join('\n') + (trailing ? '\n' : '');
    } else {
      fail('E_INVALID_ARG', `edit[${i}] needs either {old,new} or {hashline,lines}`);
    }
  }
  return content;
}

export async function fsEdit(host, args = {}, { signal } = {}) {
  const { abs, rel } = resolvePathArg(host, args.path, { rejectSymlinkDirs: true });
  if (!Array.isArray(args.edits) || args.edits.length === 0) {
    fail('E_INVALID_ARG', 'edits must be a non-empty array');
  }
  return withLease(host, rel, args, async (lease, store) => {
    const { fd, st } = openReadNoFollow(abs, rel);
    let content;
    try {
      if (st.size > EDIT_MAX_FILE_BYTES) {
        fail('E_LIMIT', `file exceeds ${EDIT_MAX_FILE_BYTES} byte edit limit`, {
          path: rel,
          size: st.size,
          max_bytes: EDIT_MAX_FILE_BYTES,
        });
      }
      const buf = st.size > 0 ? readExact(fd, 0, st.size) : Buffer.alloc(0);
      content = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    content = applyTextEdits(content, args.edits, rel);
    const written = await writeWithLease(store, rel, abs, content, lease.lease_id);
    return { version: written.version, applied: args.edits.length };
  }, { signal });
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export async function fsGrep(host, args = {}) {
  const { root } = host.requireRoot();
  if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
    fail('E_INVALID_ARG', 'pattern must be a non-empty string');
  }
  let regex;
  try {
    regex = new RegExp(args.pattern);
  } catch (e) {
    fail('E_INVALID_ARG', `invalid regex: ${e.message}`);
  }
  const maxResults = args.max_results === undefined ? 50 : args.max_results;
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
    fail('E_INVALID_ARG', 'max_results must be an integer between 1 and 1000');
  }
  let globRe = null;
  if (typeof args.glob === 'string' && args.glob.length > 0) {
    globRe = globToRegExp(args.glob.replace(/^\.\//, ''));
  } else if (args.glob !== undefined && args.glob !== null) {
    fail('E_INVALID_ARG', 'glob must be a string');
  }

  let baseAbs = root;
  let onlyFile = null;
  if (args.path !== undefined && args.path !== null) {
    const resolved = resolveWorkspacePath(root, args.path, { allowRoot: true });
    let st;
    try {
      st = fs.statSync(resolved.abs);
    } catch (e) {
      if (e.code === 'ENOENT') fail('E_NOT_FOUND', 'path not found', { path: args.path });
      throw e;
    }
    if (st.isFile()) {
      onlyFile = resolved;
    } else if (st.isDirectory()) {
      baseAbs = resolved.abs;
    } else {
      fail('E_INVALID_ARG', 'path must be a file or directory', { path: args.path });
    }
  }

  const matches = [];
  let skippedLarge = 0;
  const basePrefix = path.relative(root, baseAbs).split(path.sep).join('/');
  const scanFile = (abs, relPosix) => {
    if (globRe) {
      const relFromBase = basePrefix && relPosix.startsWith(`${basePrefix}/`)
        ? relPosix.slice(basePrefix.length + 1)
        : relPosix;
      if (!globRe.test(relPosix) && !globRe.test(relFromBase)) return;
    }
    let text;
    try {
      if (fs.statSync(abs).size > GREP_MAX_FILE_BYTES) {
        skippedLarge += 1;
        return;
      }
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      return;
    }
    if (text.includes('\0')) return;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!regex.test(lines[i])) continue;
      matches.push({ path: relPosix, line: i + 1, text: lines[i] });
      if (matches.length >= maxResults) return;
    }
  };
  const relOf = (abs) => path.relative(root, abs).split(path.sep).join('/');

  if (onlyFile) {
    scanFile(onlyFile.abs, onlyFile.rel);
  } else {
    const stack = [baseAbs];
    while (stack.length > 0 && matches.length < maxResults) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (HIDDEN_NAMES.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
        } else if (entry.isFile()) {
          scanFile(abs, relOf(abs));
        } else if (entry.isSymbolicLink()) {
          // Only follow in-workspace symlinks that do not alias hidden (.git/.sparkel) paths.
          const real = confinedRealPath(root, abs);
          if (!real) continue;
          try {
            if (fs.statSync(real).isFile()) scanFile(abs, relOf(abs));
          } catch {
            // broken symlink
          }
        }
        if (matches.length >= maxResults) break;
      }
    }
  }
  return { matches, ...(skippedLarge > 0 ? { skipped_large: skippedLarge } : {}) };
}

function isTextBuffer(buf, truncated) {
  if (buf.includes(0)) return false;
  if (isUtf8(buf)) return true;
  if (!truncated) return false;
  for (let trim = 1; trim <= 3 && trim < buf.length; trim++) {
    if (isUtf8(buf.subarray(0, buf.length - trim))) return true;
  }
  return false;
}

async function listFiles(host, args, { allowSparkel }) {
  const { root } = host.requireRoot();
  const rawPath = args.path === undefined || args.path === null ? '.' : args.path;
  const { abs } = resolveWorkspacePath(root, rawPath, { allowRoot: true, allowSparkel });
  const hidden = allowSparkel ? new Set(['.git']) : HIDDEN_NAMES;
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if (e.code === 'ENOENT') fail('E_NOT_FOUND', 'path not found', { path: rawPath });
    throw e;
  }
  if (!st.isDirectory()) fail('E_INVALID_ARG', 'path is not a directory', { path: rawPath });
  const recursive = args.recursive === true;
  const entries = [];

  const walk = (dirAbs, prefix) => {
    let list = [];
    try {
      list = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of list) {
      if (hidden.has(entry.name)) continue;
      const childAbs = path.join(dirAbs, entry.name);
      let isDir = entry.isDirectory();
      let size = 0;
      if (entry.isFile()) {
        try {
          size = fs.statSync(childAbs).size;
        } catch {
          size = 0;
        }
      } else if (entry.isSymbolicLink()) {
        const real = confinedRealPath(root, childAbs, { allowSparkel });
        if (!real) continue;
        try {
          const target = fs.statSync(real);
          isDir = target.isDirectory();
          size = target.isFile() ? target.size : 0;
        } catch {
          continue;
        }
      }
      const display = prefix ? `${prefix}/${entry.name}` : entry.name;
      entries.push({ name: display, type: isDir ? 'dir' : 'file', size });
      if (recursive && isDir && !entry.isSymbolicLink()) {
        walk(childAbs, display);
      }
    }
  };
  walk(abs, '');
  return { entries };
}

export async function fsList(host, args = {}) {
  return listFiles(host, args, { allowSparkel: false });
}

export async function userList(host, args = {}) {
  return listFiles(host, args, { allowSparkel: true });
}

export async function userRead(host, args = {}) {
  const { store } = host.requireRoot();
  const { abs, rel } = resolvePathArg(host, args.path, { allowSparkel: true });
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      fail('E_NOT_FOUND', 'file not found', { path: rel });
    }
    throw e;
  }
  if (!stat.isFile()) fail('E_INVALID_ARG', 'not a regular file', { path: rel });
  const version = store.getMeta(rel).version;
  const imageMime = IMAGE_EXT_MIME.get(path.extname(abs).toLowerCase());
  if (imageMime) {
    if (stat.size > USER_IMAGE_MAX_BYTES) {
      fail('E_LIMIT', `image exceeds ${USER_IMAGE_MAX_BYTES / (1024 * 1024)}MB limit`, {
        size: stat.size,
        max_bytes: USER_IMAGE_MAX_BYTES,
      });
    }
    return {
      kind: 'image',
      mime: imageMime,
      data_base64: fs.readFileSync(abs).toString('base64'),
      size: stat.size,
      version,
    };
  }
  const limit = Math.min(stat.size, READ_LIMIT_BYTES);
  const buf = Buffer.alloc(limit);
  let bytesRead = 0;
  if (limit > 0) {
    const fd = fs.openSync(abs, 'r');
    try {
      bytesRead = fs.readSync(fd, buf, 0, limit, 0);
    } finally {
      fs.closeSync(fd);
    }
  }
  const sample = buf.subarray(0, bytesRead);
  const truncated = stat.size > bytesRead;
  if (!isTextBuffer(sample, truncated)) {
    return { kind: 'binary', size: stat.size, version };
  }
  return {
    kind: 'text',
    content: sample.toString('utf8'),
    truncated,
    version,
  };
}

export async function fsDelete(host, args = {}, { signal } = {}) {
  const { abs, rel } = resolvePathArg(host, args.path, { rejectSymlinkDirs: true });
  return withLease(host, rel, args, async (_lease, store) => {
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (e) {
      if (e.code === 'ENOENT') fail('E_NOT_FOUND', 'file not found', { path: rel });
      throw e;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      fail('E_INVALID_ARG', 'only regular workspace files can be deleted', { path: rel });
    }
    fs.unlinkSync(abs);
    const meta = store.getMeta(rel);
    meta.version += 1;
    meta.updated_at = new Date().toISOString();
    meta.writing = null;
    meta.deleted = true;
    store.putMeta(rel, meta);
    return { deleted: true, version: meta.version, updated_at: meta.updated_at };
  }, { signal });
}

