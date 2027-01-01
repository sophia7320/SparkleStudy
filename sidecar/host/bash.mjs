import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { AppError, fail } from './errors.mjs';
import { resolveWorkspacePath } from './paths.mjs';

export const DEFAULT_BASH_TIMEOUT_MS = 60000;
export const MIN_BASH_TIMEOUT_MS = 1000;
export const MAX_BASH_TIMEOUT_MS = 600000;
export const BASH_OUTPUT_MAX_BYTES = 200 * 1024;
const KILL_GRACE_MS = 500;

/** Keeps the head and tail of a byte stream so a flood of output stays bounded. */
class OutputCollector {
  constructor(limitBytes) {
    this.limit = limitBytes;
    this.total = 0;
    this.chunks = [];
    this.truncated = false;
    this.head = null;
    this.tail = null;
  }

  push(chunk) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (!buf || buf.length === 0) return;
    this.total += buf.length;
    if (!this.truncated) {
      this.chunks.push(buf);
      if (this.total <= this.limit) return;
      const all = Buffer.concat(this.chunks);
      this.chunks = null;
      this.truncated = true;
      const keep = Math.floor(this.limit / 2);
      this.head = all.subarray(0, keep);
      this.tail = all.subarray(all.length - keep);
      return;
    }
    const keep = Math.floor(this.limit / 2);
    const combined = Buffer.concat([this.tail, buf]);
    this.tail = combined.length > keep ? combined.subarray(combined.length - keep) : combined;
  }

  result() {
    if (!this.truncated) {
      return { text: Buffer.concat(this.chunks).toString('utf8'), truncated: false };
    }
    const headText = this.head.toString('utf8');
    const tailText = this.tail.toString('utf8');
    const omitted = Math.max(0, this.total - this.head.length - this.tail.length);
    return {
      text: `${headText}\n[... output truncated: ${omitted} of ${this.total} bytes omitted; head ${this.head.length} + tail ${this.tail.length} bytes kept ...]\n${tailText}`,
      truncated: true,
    };
  }
}

function signalGroup(pid, signal) {
  if (typeof pid !== 'number' || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group already gone.
  }
}

export class BashRunner {
  constructor() {
    this.active = new Map();
  }

  async run(args = {}, { root, defaultTimeoutMs = DEFAULT_BASH_TIMEOUT_MS, signal } = {}) {
    if (!root) fail('E_INVALID_ARG', 'workspace_dir is not configured');
    const command = args?.command;
    if (typeof command !== 'string' || command.length === 0) {
      fail('E_INVALID_ARG', 'command must be a non-empty string');
    }
    if (command.includes('\0')) fail('E_INVALID_ARG', 'command contains NUL byte');

    let cwd = root;
    const rawCwd = args?.cwd;
    if (rawCwd !== undefined && rawCwd !== null) {
      if (typeof rawCwd !== 'string' || rawCwd.length === 0) {
        fail('E_INVALID_ARG', 'cwd must be a non-empty string');
      }
      const resolved = resolveWorkspacePath(root, rawCwd, { allowRoot: true });
      cwd = resolved.abs;
      let stat;
      try {
        stat = fs.statSync(cwd);
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail('E_NOT_FOUND', 'cwd not found', { path: rawCwd });
        throw e;
      }
      if (!stat.isDirectory()) fail('E_INVALID_ARG', 'cwd is not a directory', { path: rawCwd });
    }

    let timeoutMs =
      Number.isInteger(defaultTimeoutMs) &&
      defaultTimeoutMs >= MIN_BASH_TIMEOUT_MS &&
      defaultTimeoutMs <= MAX_BASH_TIMEOUT_MS
        ? defaultTimeoutMs
        : DEFAULT_BASH_TIMEOUT_MS;
    if (args?.timeout_ms !== undefined && args?.timeout_ms !== null) {
      const value = args.timeout_ms;
      if (!Number.isInteger(value) || value < MIN_BASH_TIMEOUT_MS || value > MAX_BASH_TIMEOUT_MS) {
        fail(
          'E_INVALID_ARG',
          `timeout_ms must be an integer between ${MIN_BASH_TIMEOUT_MS} and ${MAX_BASH_TIMEOUT_MS}`,
        );
      }
      timeoutMs = value;
    }
    if (signal?.aborted) fail('E_CANCELLED', 'bash command cancelled');

    const startedAt = Date.now();
    const stdout = new OutputCollector(BASH_OUTPUT_MAX_BYTES);
    const stderr = new OutputCollector(BASH_OUTPUT_MAX_BYTES);

    let child;
    try {
      child = spawn('/bin/bash', ['-c', command], {
        cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
    } catch (err) {
      fail('E_BASH', 'failed to start bash', { message: err instanceof Error ? err.message : String(err) });
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let timeoutTimer = null;
      let killTimer = null;
      let abortedCleanup = null;
      const pid = child.pid;

      const terminate = () => {
        signalGroup(pid, 'SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = null;
            signalGroup(pid, 'SIGKILL');
          }, KILL_GRACE_MS);
        }
      };

      const onAbort = () => {
        if (settled || cancelled) return;
        cancelled = true;
        terminate();
      };

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (signal && abortedCleanup) signal.removeEventListener('abort', abortedCleanup);
        abortedCleanup = null;
        if (pid !== undefined) this.active.delete(pid);
      };

      if (pid !== undefined) {
        this.active.set(pid, {
          cancel: () => {
            if (settled || cancelled) return;
            cancelled = true;
            terminate();
          },
          stop: () => {
            cancelled = true;
            signalGroup(pid, 'SIGKILL');
          },
        });
      }

      child.stdout.on('data', (chunk) => stdout.push(chunk));
      child.stderr.on('data', (chunk) => stderr.push(chunk));

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminate();
      }, timeoutMs);

      if (signal) {
        abortedCleanup = onAbort;
        signal.addEventListener('abort', abortedCleanup, { once: true });
        if (signal.aborted) onAbort();
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new AppError('E_BASH', `failed to run bash: ${err instanceof Error ? err.message : String(err)}`, {
            code: err?.code,
          }),
        );
      });

      child.on('close', (code, closeSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        // Do not leave background descendants behind in the command's process group.
        signalGroup(pid, 'SIGKILL');
        if (cancelled) {
          reject(new AppError('E_CANCELLED', 'bash command cancelled'));
          return;
        }
        const out = stdout.result();
        const err = stderr.result();
        resolve({
          exit_code: typeof code === 'number' ? code : null,
          signal: closeSignal ?? null,
          stdout: out.text,
          stderr: err.text,
          timed_out: timedOut,
          duration_ms: Date.now() - startedAt,
          truncated: out.truncated || err.truncated,
          stdout_truncated: out.truncated,
          stderr_truncated: err.truncated,
        });
      });
    });
  }

  cancelAll() {
    for (const entry of [...this.active.values()]) entry.cancel();
  }

  shutdown() {
    for (const entry of [...this.active.values()]) entry.stop();
  }
}
