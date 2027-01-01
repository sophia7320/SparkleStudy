import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Resolve a workspace-relative path. Rejects absolute paths, escapes via `..`,
 * symlinks leaving the workspace, any `.git` segment, and (unless allowed)
 * any `.sparkel` segment.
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
  }
  return { abs, rel: relPosix };
}

export function toPosixRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}
