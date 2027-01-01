import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function relSegments(root, target) {
  const rel = path.relative(root, target).split(path.sep).join('/');
  return rel === '' ? [] : rel.split('/');
}

/** True when `realPath` stays inside `rootReal` and avoids `.git` (and `.sparkel` unless allowed). */
export function isAllowedRealPath(rootReal, realPath, { allowSparkel = false } = {}) {
  if (!isInside(rootReal, realPath)) return false;
  const segments = relSegments(rootReal, realPath);
  if (segments.includes('.git')) return false;
  if (!allowSparkel && segments.includes('.sparkel')) return false;
  return true;
}

/** Resolve `target` with realpath and return it only if it is contained per `isAllowedRealPath`; else null. */
export function confinedRealPath(root, target, opts = {}) {
  try {
    const rootReal = fs.realpathSync(root);
    const real = fs.realpathSync(target);
    return isAllowedRealPath(rootReal, real, opts) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a workspace-relative path. Rejects absolute paths, escapes via `..`,
 * symlinks leaving the workspace or aliasing `.git`/`.sparkel`, and any
 * `.git` segment (and `.sparkel` unless allowed).
 */
export function resolveWorkspacePath(
  root,
  rawPath,
  { allowRoot = false, allowSparkel = false, rejectSymlinkDirs = false } = {},
) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    fail('E_INVALID_ARG', 'path must be a non-empty string');
  }
  if (rawPath.includes('\0')) fail('E_INVALID_ARG', 'path contains NUL byte');
  if (path.isAbsolute(rawPath)) {
    fail('E_PATH_OUTSIDE', 'absolute paths are not allowed', { path: rawPath });
  }
  const abs = path.resolve(root, rawPath);
  if (!isInside(root, abs)) {
    fail('E_PATH_OUTSIDE', 'path escapes the workspace', { path: rawPath });
  }
  const relPosix = path.relative(root, abs).split(path.sep).join('/');
  const segments = relPosix === '' ? [] : relPosix.split('/');
  if (segments.includes('.git')) {
    fail('E_PATH_OUTSIDE', 'access to .git is not allowed', { path: rawPath });
  }
  if (relPosix === '') {
    if (!allowRoot) fail('E_INVALID_ARG', 'path must point inside the workspace');
  } else if (!allowSparkel && segments.includes('.sparkel')) {
    fail('E_PATH_OUTSIDE', 'access to .sparkel is not allowed for file tools', { path: rawPath });
  }

  if (rejectSymlinkDirs) {
    let cur = root;
    for (const segment of segments) {
      cur = path.join(cur, segment);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') break;
        throw e;
      }
      if (st.isSymbolicLink()) {
        fail('E_PATH_OUTSIDE', 'symbolic links are not allowed for write operations', { path: rawPath });
      }
    }
  }

  // Symlink escape: the nearest existing ancestor (or target) must resolve inside the workspace.
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const rootReal = fs.realpathSync(root);
    const realProbe = fs.realpathSync(probe);
    if (!isInside(rootReal, realProbe)) {
      fail('E_PATH_OUTSIDE', 'path resolves outside the workspace via symlink', { path: rawPath });
    }
    // Re-check hidden segments after realpath so an in-workspace symlink cannot alias .git/.sparkel.
    const realSegments = relSegments(rootReal, realProbe);
    if (realSegments.includes('.git')) {
      fail('E_PATH_OUTSIDE', 'access to .git is not allowed', { path: rawPath });
    }
    if (!allowSparkel && realSegments.includes('.sparkel')) {
      fail('E_PATH_OUTSIDE', 'access to .sparkel is not allowed for file tools', { path: rawPath });
    }
  }
  return { abs, rel: relPosix };
}

export function toPosixRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function internalRel(root, abs) {
  const rootAbs = path.resolve(root);
  const target = path.resolve(abs);
  if (!isInside(rootAbs, target)) {
    fail('E_PATH_OUTSIDE', 'internal path escapes the workspace', { path: path.relative(rootAbs, target) });
  }
  return { rootAbs, target, rel: path.relative(rootAbs, target).split(path.sep).join('/') };
}

/**
 * Validate a host-managed path (`root` and every existing segment): reject symlinks and
 * paths resolving outside the workspace. With createDirs, missing directories are created
 * segment by segment; optional allowMissing permits a missing final component.
 */
export function assertInternalPath(root, abs, { createDirs = false, allowMissing = false, expect = null } = {}) {
  const { rootAbs, target, rel } = internalRel(root, abs);
  let rootReal;
  try {
    rootReal = fs.realpathSync(rootAbs);
  } catch (e) {
    if (e.code === 'ENOENT') fail('E_NOT_FOUND', 'workspace root not found', { path: rootAbs });
    throw e;
  }
  if (!isInside(rootReal, target)) {
    fail('E_PATH_OUTSIDE', 'internal path escapes the workspace', { path: rel });
  }
  const segments = rel === '' ? [] : rel.split('/');
  let cur = rootAbs;
  let lastStat = fs.lstatSync(rootAbs);
  if (!lastStat.isDirectory() || lastStat.isSymbolicLink()) {
    fail('E_PATH_OUTSIDE', 'workspace root is not a regular directory');
  }
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    const isLast = i === segments.length - 1;
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    if (!st) {
      if (createDirs && (!isLast || expect === 'dir')) {
        try {
          fs.mkdirSync(cur);
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
        st = fs.lstatSync(cur);
      } else if (isLast) {
        if (allowMissing) return { abs: target, rel, exists: false, stat: null };
        fail('E_NOT_FOUND', 'path not found', { path: rel });
      } else {
        if (allowMissing) return { abs: target, rel, exists: false, stat: null };
        fail('E_NOT_FOUND', 'path not found', { path: rel });
      }
    }
    if (st.isSymbolicLink()) {
      fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', { path: rel });
    }
    const real = fs.realpathSync(cur);
    if (!isInside(rootReal, real)) {
      fail('E_PATH_OUTSIDE', 'internal path resolves outside the workspace', { path: rel });
    }
    if (!isLast) {
      if (!st.isDirectory()) {
        fail('E_PATH_OUTSIDE', 'internal path parent is not a directory', { path: rel });
      }
    } else {
      lastStat = st;
    }
  }
  if (segments.length === 0) lastStat = fs.lstatSync(rootAbs);
  if (expect === 'file' && !lastStat.isFile()) {
    fail('E_PATH_OUTSIDE', 'internal path is not a regular file', { path: rel });
  }
  if (expect === 'dir' && !lastStat.isDirectory()) {
    fail('E_PATH_OUTSIDE', 'internal path is not a directory', { path: rel });
  }
  return { abs: target, rel, exists: true, stat: lastStat };
}

export function mkdirInternal(root, abs) {
  return assertInternalPath(root, abs, { createDirs: true, expect: 'dir' });
}

/** Atomic host-internal write: safe parent chain, O_EXCL|O_NOFOLLOW temp, fsync, rename. */
export function writeInternalFile(root, abs, data, { mode = 0o644, exactMode = false } = {}) {
  const parent = path.dirname(path.resolve(abs));
  assertInternalPath(root, parent, { createDirs: true, expect: 'dir' });
  const target = path.join(parent, path.basename(abs));
  const rel = toPosixRel(root, target);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) {
      fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', { path: rel });
    }
    if (!st.isFile()) {
      fail('E_PATH_OUTSIDE', 'internal path is not a regular file', { path: rel });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const tmp = `${target}.${crypto.randomBytes(8).toString('hex')}.sparkel-tmp`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(tmp, flags, mode);
    if (exactMode) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = undefined;
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { abs: target, rel };
}

/** Bounded O_NOFOLLOW read of a host-internal regular file. Returns string (or Buffer when encoding is null). */
export function readInternalFile(root, abs, { encoding = 'utf8', maxBytes = null } = {}) {
  const info = assertInternalPath(root, abs, { expect: 'file' });
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(info.abs, flags);
  } catch (e) {
    if (e.code === 'ELOOP') fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', { path: info.rel });
    if (e.code === 'ENOENT') fail('E_NOT_FOUND', 'path not found', { path: info.rel });
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('E_PATH_OUTSIDE', 'internal path is not a regular file', { path: info.rel });
    if (maxBytes !== null && st.size > maxBytes) {
      fail('E_LIMIT', `file exceeds ${maxBytes} byte limit`, {
        path: info.rel,
        size: st.size,
        max_bytes: maxBytes,
      });
    }
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    const data = buf.subarray(0, off);
    return encoding ? data.toString(encoding) : data;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Bounded O_NOFOLLOW read for workspace files already path-checked by the caller.
 * Returns { data, size, truncated }; with truncate=false oversized files fail E_LIMIT.
 */
export function readFileBounded(abs, { maxBytes = null, encoding = 'utf8', rel = abs, truncate = false } = {}) {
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
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('E_INVALID_ARG', 'not a regular file', { path: rel });
    if (maxBytes !== null && st.size > maxBytes && !truncate) {
      fail('E_LIMIT', `file exceeds ${maxBytes} byte limit`, {
        path: rel,
        size: st.size,
        max_bytes: maxBytes,
      });
    }
    const want = maxBytes !== null && st.size > maxBytes ? maxBytes : st.size;
    const buf = Buffer.allocUnsafe(want);
    let off = 0;
    while (off < want) {
      const n = fs.readSync(fd, buf, off, want - off, off);
      if (n <= 0) break;
      off += n;
    }
    const data = buf.subarray(0, off);
    return {
      data: encoding ? data.toString(encoding) : data,
      size: st.size,
      truncated: off < st.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Direct O(1) append for host-internal regular files (safe parent chain, O_APPEND|O_NOFOLLOW). */
export function appendInternalFile(root, abs, data) {
  const parent = path.dirname(path.resolve(abs));
  assertInternalPath(root, parent, { createDirs: true, expect: 'dir' });
  const target = path.join(parent, path.basename(abs));
  const rel = toPosixRel(root, target);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) {
      fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', { path: rel });
    }
    if (!st.isFile()) {
      fail('E_PATH_OUTSIDE', 'internal path is not a regular file', { path: rel });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(target, flags, 0o644);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('E_PATH_OUTSIDE', 'internal path is not a regular file', { path: rel });
    fs.writeFileSync(fd, chunk);
    fs.fsyncSync(fd);
  } catch (e) {
    if (e.code === 'ELOOP') {
      fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', { path: rel });
    }
    throw e;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { abs: target, rel };
}

export function renameInternal(root, fromAbs, toAbs) {
  const source = assertInternalPath(root, fromAbs, { expect: 'file' });
  const destParent = path.dirname(path.resolve(toAbs));
  assertInternalPath(root, destParent, { createDirs: true, expect: 'dir' });
  const target = path.join(destParent, path.basename(toAbs));
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) {
      fail('E_PATH_OUTSIDE', 'internal paths must not use symbolic links', {
        path: toPosixRel(root, target),
      });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.renameSync(source.abs, target);
  return { from: source.rel, to: toPosixRel(root, target) };
}
