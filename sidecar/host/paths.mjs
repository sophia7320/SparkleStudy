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
export function resolveWorkspacePath(root, rawPath, { allowRoot = false, allowSparkel = false } = {}) {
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
