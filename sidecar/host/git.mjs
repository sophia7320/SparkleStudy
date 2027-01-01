import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, fail } from './errors.mjs';
import { assertInternalPath, readInternalFile, resolveWorkspacePath, writeInternalFile } from './paths.mjs';

// `**/` is required: a slash in `.sparkel/meta/` anchors it to the root and misses subject dirs.
// Gitignore has no brace alternation, so the set is spelled out.
const INTERNAL_IGNORE_PATTERNS = [
  '**/.sparkel/events.jsonl',
  '**/.sparkel/events*.jsonl',
  '**/.sparkel/events/',
  '**/.sparkel/meta/',
  '**/.sparkel/extracts/',
  '**/.sparkel/chat-sessions.json',
  '**/.sparkel/sessions/',
];
export const DEFAULT_GITIGNORE = [...INTERNAL_IGNORE_PATTERNS, ''].join('\n');

const EXCLUDE_BEGIN = '# sparkelstudy internal (managed)';
const EXCLUDE_END = '# end sparkelstudy internal';

// Local-only ignore rules so existing repos with their own .gitignore still ignore internal data.
function syncExcludeBlock(root) {
  assertInternalPath(root, path.join(root, '.git', 'info'), { createDirs: true, expect: 'dir' });
  const excludePath = path.join(root, '.git', 'info', 'exclude');
  const prior = assertInternalPath(root, excludePath, { allowMissing: true });
  if (prior.exists && !prior.stat.isFile()) {
    fail('E_PATH_OUTSIDE', '.git/info/exclude must be a regular file', { path: '.git/info/exclude' });
  }
  const existing = prior.exists ? readInternalFile(root, excludePath) : '';
  const block = [EXCLUDE_BEGIN, ...INTERNAL_IGNORE_PATTERNS, EXCLUDE_END, ''].join('\n');
  const start = existing.indexOf(EXCLUDE_BEGIN);
  let next;
  if (start >= 0) {
    const endAt = existing.indexOf(EXCLUDE_END, start + EXCLUDE_BEGIN.length);
    const tail =
      endAt >= 0 ? existing.slice(endAt + EXCLUDE_END.length).replace(/^\n/, '') : '';
    next = existing.slice(0, start) + block + tail;
  } else if (existing === '') {
    next = block;
  } else {
    next = (existing.endsWith('\n') ? existing : `${existing}\n`) + block;
  }
  if (next === existing) return { excludePath, updated: false };
  writeInternalFile(root, excludePath, next);
  return { excludePath, updated: true };
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF_LIMIT = 64 * 1024;

function gitExec(root, args, { maxBuffer = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: root, encoding: 'utf8', maxBuffer },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          signal: err?.signal ?? null,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          spawnError: err && err.code === 'ENOENT' ? err.message : null,
        });
      },
    );
  });
}

export function cloneRepo(url, dest, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['clone', '--', url, dest],
      {
        cwd: path.dirname(dest),
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          signal: err?.signal ?? null,
          timedOut: Boolean(err && err.killed === true),
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          spawnError: err && err.code === 'ENOENT' ? err.message : null,
        });
      },
    );
  });
}

function gitFail(res, action) {
  const stderr = res.spawnError || res.stderr.trim() || `git ${action} failed`;
  fail('E_GIT', `git ${action} failed`, {
    action,
    code: res.code,
    stderr: stderr.slice(0, 2000),
  });
}

function truncate(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

export class GitService {
  constructor() {
    this.root = null;
    this.queue = Promise.resolve();
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Initialize/reuse repo + default .gitignore, then make `root` the active repo. */
  initRepo(root) {
    return this.enqueue(async () => {
      const gitDir = path.join(root, '.git');
      try {
        const st = fs.lstatSync(gitDir);
        if (st.isSymbolicLink()) {
          fail('E_PATH_OUTSIDE', 'workspace .git must not be a symbolic link', { path: '.git' });
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const ignorePath = path.join(root, '.gitignore');
      const ignoreInfo = assertInternalPath(root, ignorePath, { allowMissing: true });
      if (ignoreInfo.exists && !ignoreInfo.stat.isFile()) {
        fail('E_PATH_OUTSIDE', '.gitignore must be a regular file', { path: '.gitignore' });
      }
      const existing = fs.existsSync(gitDir);
      let reused = false;
      let initialized = false;
      if (existing) {
        reused = true;
      } else {
        const res = await gitExec(root, ['init', '-q']);
        if (!res.ok) gitFail(res, 'init');
        initialized = true;
      }
      let gitignoreCreated = false;
      if (!ignoreInfo.exists) {
        writeInternalFile(root, ignorePath, DEFAULT_GITIGNORE);
        gitignoreCreated = true;
      }
      const exclude = syncExcludeBlock(root);
      this.root = root;
      return {
        reused,
        initialized,
        gitignore_created: gitignoreCreated,
        gitignore_path: ignorePath,
        exclude_updated: exclude.updated,
        exclude_path: exclude.excludePath,
      };
    });
  }

  setRoot(root) {
    this.root = root;
  }

  _requireRepo() {
    if (!this.root) fail('E_INVALID_ARG', 'workspace_dir is not configured');
    const gitDir = path.join(this.root, '.git');
    let gitStat = null;
    try {
      gitStat = fs.lstatSync(gitDir);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (gitStat?.isSymbolicLink()) {
      fail('E_PATH_OUTSIDE', 'workspace .git must not be a symbolic link', { path: '.git' });
    }
    if (!gitStat) {
      fail('E_GIT', 'workspace is not a git repository', {
        action: 'repo-check',
        stderr: 'not a git repository',
      });
    }
    const ignoreInfo = assertInternalPath(this.root, path.join(this.root, '.gitignore'), {
      allowMissing: true,
    });
    if (ignoreInfo.exists && !ignoreInfo.stat.isFile()) {
      fail('E_PATH_OUTSIDE', '.gitignore must be a regular file', { path: '.gitignore' });
    }
    return this.root;
  }

  async _run(args, action) {
    const root = this._requireRepo();
    const res = await gitExec(root, args);
    if (!res.ok) gitFail(res, action ?? args[0]);
    return res.stdout;
  }

  _resolvePaths(root, paths, { allowEmpty = false } = {}) {
    if (paths === undefined || paths === null) return null;
    if (!Array.isArray(paths)) fail('E_INVALID_ARG', 'paths must be an array of strings');
    if (paths.length === 0 && !allowEmpty) fail('E_INVALID_ARG', 'paths must not be empty');
    return paths.map((p) => resolveWorkspacePath(root, p).rel);
  }

  status(guard = null) {
    return this.enqueue(async () => {
      guard?.();
      const stdout = await this._run(
        ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
        'status',
      );
      const staged = [];
      const modified = [];
      const untracked = [];
      for (const line of stdout.split('\n')) {
        if (line.length < 3) continue;
        const xy = line.slice(0, 2);
        let file = line.slice(3);
        const arrow = file.indexOf(' -> ');
        if (arrow >= 0) file = file.slice(arrow + 4);
        if (xy === '??') {
          untracked.push(file);
        } else if (xy === '!!') {
          continue;
        } else {
          if (xy[0] !== ' ' && xy[0] !== '?') staged.push(file);
          if (xy[1] !== ' ' && xy[1] !== '?') modified.push(file);
        }
      }
      return { staged, modified, untracked };
    });
  }

  diff({ paths, commit, guard } = {}) {
    return this.enqueue(async () => {
      guard?.();
      const root = this._requireRepo();
      const rels = this._resolvePaths(root, paths);
      let args;
      if (commit !== undefined && commit !== null) {
        if (typeof commit !== 'string' || commit.length === 0 || commit.startsWith('-')) {
          fail('E_INVALID_ARG', 'commit must be a revision string');
        }
        args = ['show', '--format=', '--patch', commit];
      } else {
        const head = await gitExec(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
        args = ['diff', head.ok ? 'HEAD' : EMPTY_TREE];
      }
      if (rels && rels.length > 0) args.push('--', ...rels);
      const res = await gitExec(root, args, { maxBuffer: 32 * 1024 * 1024 });
      if (!res.ok) gitFail(res, commit ? 'show' : 'diff');
      const cut = truncate(res.stdout, DIFF_LIMIT);
      return { diff: cut.text, truncated: cut.truncated };
    });
  }

  log({ limit, path: filePath, guard } = {}) {
    return this.enqueue(async () => {
      guard?.();
      const root = this._requireRepo();
      const n = limit === undefined || limit === null ? 20 : limit;
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        fail('E_INVALID_ARG', 'limit must be an integer between 1 and 500');
      }
      let rel = null;
      if (filePath !== undefined && filePath !== null) {
        rel = resolveWorkspacePath(root, filePath).rel;
      }
      const head = await gitExec(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (!head.ok) return { entries: [] };
      const args = ['log', '-n', String(n), '--format=%H%x1f%s%x1f%aI%x1f%an%x1e'];
      if (rel) args.push('--', rel);
      const res = await gitExec(root, args);
      if (!res.ok) gitFail(res, 'log');
      const entries = [];
      for (const record of res.stdout.split('\x1e')) {
        const chunk = record.replace(/^\n+/, '');
        if (!chunk) continue;
        const [sha, message, ts, author] = chunk.split('\x1f');
        entries.push({ sha, message, ts, author });
      }
      return { entries };
    });
  }

  commit({ message, paths, guard } = {}) {
    return this.enqueue(async () => {
      guard?.();
      const root = this._requireRepo();
      if (typeof message !== 'string' || message.trim().length === 0) {
        fail('E_INVALID_ARG', 'message must be a non-empty string');
      }
      const rels = this._resolvePaths(root, paths);
      const addArgs = rels && rels.length > 0 ? ['add', '-A', '--', ...rels] : ['add', '-A'];
      const addRes = await gitExec(root, addArgs);
      if (!addRes.ok) gitFail(addRes, 'add');
      const stagedRes = await gitExec(root, ['diff', '--cached', '--name-only']);
      if (!stagedRes.ok) gitFail(stagedRes, 'diff');
      if (stagedRes.stdout.trim().length === 0) {
        fail('E_GIT', 'nothing to commit', { action: 'commit', stderr: 'nothing to commit' });
      }
      const nameRes = await gitExec(root, ['config', '--get', 'user.name']);
      const emailRes = await gitExec(root, ['config', '--get', 'user.email']);
      const name = nameRes.ok ? nameRes.stdout.trim() : '';
      const email = emailRes.ok ? emailRes.stdout.trim() : '';
      const cfg = [];
      if (!name) cfg.push('-c', 'user.name=SparkelStudy');
      if (!email) cfg.push('-c', 'user.email=sparkel@localhost');
      const commitRes = await gitExec(root, [...cfg, 'commit', '-m', message]);
      if (!commitRes.ok) gitFail(commitRes, 'commit');
      const sha = (await this._run(['rev-parse', 'HEAD'], 'rev-parse')).trim();
      const filesOut = await this._run(
        ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', 'HEAD'],
        'diff-tree',
      );
      const files = filesOut
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      return { commit: sha, sha, files };
    });
  }
}
