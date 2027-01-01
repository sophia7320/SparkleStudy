import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, fail } from './errors.mjs';
import { assertInternalPath, readInternalFile, writeInternalFile } from './paths.mjs';

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function envIntAllowZero(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/**
 * Leases, FIFO wait queues, metadata (version/updated_at/writing) and crash cleanup.
 * Metadata lives in `<subject>/.sparkel/meta/<sha256(relpath)>.json`; root files use
 * `<workspace>/.sparkel/meta/<sha256(relpath)>.json`.
 */
export class ResourceStore {
  constructor({ root, ttlMs, heartbeatMs, defaultWaitMs } = {}) {
    if (!root) throw new Error('ResourceStore requires root');
    this.root = root;
    this.ttlMs = ttlMs ?? envInt('SPARKEL_LEASE_TTL_MS', 60_000);
    this.defaultWaitMs =
      typeof defaultWaitMs === 'number' && Number.isFinite(defaultWaitMs) && defaultWaitMs >= 0
        ? Math.floor(defaultWaitMs)
        : 30_000;
    this.heartbeatMs =
      heartbeatMs ??
      envIntAllowZero(
        'SPARKEL_LEASE_HEARTBEAT_MS',
        Math.min(10_000, Math.max(20, Math.floor(this.ttlMs / 3))),
      );
    this.leases = new Map();
    this.waiters = new Map();
    this.opQueues = new Map();
    this.endedOwners = new Set();
    this.heartbeatTimer =
      this.heartbeatMs > 0 ? setInterval(() => this.heartbeat(), this.heartbeatMs) : null;
    this.sweepTimer = setInterval(() => this.sweep(), Math.max(10, Math.min(this.ttlMs, 250)));
    this.heartbeatTimer?.unref?.();
    this.sweepTimer?.unref?.();
  }

  absPath(rel) {
    return path.join(this.root, ...rel.split('/'));
  }

  metaPath(rel) {
    const parts = rel.split('/');
    const dir =
      parts.length > 1
        ? path.join(this.root, parts[0], '.sparkel', 'meta')
        : path.join(this.root, '.sparkel', 'meta');
    const hash = crypto.createHash('sha256').update(rel).digest('hex');
    return path.join(dir, `${hash}.json`);
  }

  getMeta(rel) {
    const file = this.metaPath(rel);
    try {
      const parsed = JSON.parse(readInternalFile(this.root, file));
      if (!parsed || typeof parsed !== 'object') throw new Error('bad meta');
      return {
        path: rel,
        version: Number.isInteger(parsed.version) ? parsed.version : 0,
        updated_at: parsed.updated_at ?? null,
        writing: parsed.writing ?? null,
        ...(parsed.deleted === true ? { deleted: true } : {}),
      };
    } catch {
      return { path: rel, version: 0, updated_at: null, writing: null };
    }
  }

  putMeta(rel, meta) {
    const file = this.metaPath(rel);
    const data = {
      path: rel,
      version: meta.version,
      updated_at: meta.updated_at ?? null,
      writing: meta.writing ?? null,
      ...(meta.deleted === true ? { deleted: true } : {}),
    };
    writeInternalFile(this.root, file, JSON.stringify(data));
  }

  /** Serialize transactions for the same owner + path so lease reuse cannot race. */
  enqueueWriterOp(rel, writer, fn, { signal } = {}) {
    const key = `${writer}\0${rel}`;
    const cancelled = () =>
      new AppError('E_CANCELLED', 'operation cancelled while waiting', { path: rel });
    if (signal?.aborted) return Promise.reject(cancelled());
    const prev = this.opQueues.get(key) ?? Promise.resolve();
    let slotStarted = false;
    const run = prev.then(() => {
      slotStarted = true;
      if (signal?.aborted) throw cancelled();
      return fn();
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.opQueues.set(key, tail);
    tail.finally(() => {
      if (this.opQueues.get(key) === tail) this.opQueues.delete(key);
    });
    if (!signal) return run;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (slotStarted || settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(cancelled());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      run.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  _detachWaiter(waiter) {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.signal = null;
    waiter.onAbort = null;
  }

  _removeWaiter(rel, waiter) {
    const queue = this.waiters.get(rel);
    if (queue) {
      const idx = queue.indexOf(waiter);
      if (idx >= 0) queue.splice(idx, 1);
      if (queue.length === 0) this.waiters.delete(rel);
    }
    this._detachWaiter(waiter);
  }

  _setWriting(rel, lease) {
    const meta = this.getMeta(rel);
    meta.writing = lease ? { writer: lease.writer, expires_at: lease.expires_at } : null;
    this.putMeta(rel, meta);
  }

  _grant(rel, writer) {
    const now = Date.now();
    const lease = {
      lease_id: `lease_${crypto.randomUUID().replace(/-/g, '')}`,
      path: rel,
      writer,
      expires_at: now + this.ttlMs,
      created_at: now,
    };
    this.leases.set(rel, lease);
    try {
      this._setWriting(rel, lease);
    } catch (e) {
      this.leases.delete(rel);
      throw e;
    }
    return lease;
  }

  acquire(rel, { writer = 'ai', waitMs, signal } = {}) {
    const wait = waitMs === undefined || waitMs === null ? this.defaultWaitMs : waitMs;
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      fail('E_INVALID_ARG', 'wait_ms must be a non-negative number');
    }
    if (typeof writer !== 'string' || writer.length === 0) {
      fail('E_INVALID_ARG', 'writer must be a non-empty string');
    }
    const cancelled = () => new AppError('E_CANCELLED', 'resource wait cancelled', { path: rel });
    if (signal?.aborted) throw cancelled();
    this.sweep();
    const holder = this.leases.get(rel);
    if (!holder) {
      const lease = this._grant(rel, writer);
      return { lease_id: lease.lease_id, expires_at: lease.expires_at };
    }
    if (wait === 0) {
      fail('E_LOCK_TIMEOUT', `resource is locked by ${holder.writer}`, {
        path: rel,
        writer: holder.writer,
        expires_at: holder.expires_at,
      });
    }
    return new Promise((resolve, reject) => {
      const waiter = { writer, resolve, reject, timer: null, signal: signal ?? null, onAbort: null };
      waiter.timer = setTimeout(() => {
        const current = this.leases.get(rel);
        this._removeWaiter(rel, waiter);
        reject(
          new AppError('E_LOCK_TIMEOUT', `resource is locked by ${current?.writer ?? 'unknown'}`, {
            path: rel,
            writer: current?.writer ?? null,
            expires_at: current?.expires_at ?? null,
          }),
        );
      }, wait);
      if (signal) {
        waiter.onAbort = () => {
          this._removeWaiter(rel, waiter);
          reject(cancelled());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      if (!this.waiters.has(rel)) this.waiters.set(rel, []);
      this.waiters.get(rel).push(waiter);
    });
  }

  _findLease(leaseId) {
    for (const lease of this.leases.values()) {
      if (lease.lease_id === leaseId) return lease;
    }
    return null;
  }

  isLeaseActive(leaseId) {
    this.sweep();
    return this._findLease(leaseId) !== null;
  }

  /** Pin a lease for the duration of a transaction; manual release is deferred until unpinned. */
  withPinnedLease(leaseId, fn) {
    this.sweep();
    const lease = this._findLease(leaseId);
    if (!lease) fail('E_LEASE_LOST', 'lease not found or expired', { lease_id: leaseId });
    lease.pins = (lease.pins ?? 0) + 1;
    const unpin = () => {
      const current = this._findLease(leaseId);
      if (!current) return;
      current.pins = Math.max(0, (current.pins ?? 0) - 1);
      if (current.pins === 0 && current.release_pending) {
        delete current.release_pending;
        this._finishRelease(current);
      }
    };
    let result;
    try {
      result = fn(lease);
    } catch (e) {
      unpin();
      throw e;
    }
    if (result && typeof result.then === 'function') {
      return result.finally(unpin);
    }
    unpin();
    return result;
  }

  activeLease(rel) {
    this.sweep();
    return this.leases.get(rel) ?? null;
  }

  renew(leaseId, { writer } = {}) {
    this.sweep();
    const lease = this._findLease(leaseId);
    if (!lease) fail('E_LEASE_LOST', 'lease not found or expired', { lease_id: leaseId });
    if (writer !== undefined && lease.writer !== writer) {
      fail('E_CONFLICT', 'lease is held by another writer', { lease_id: leaseId, writer: lease.writer });
    }
    lease.expires_at = Date.now() + this.ttlMs;
    this._setWriting(lease.path, lease);
    return { expires_at: lease.expires_at };
  }

  /** Transfer a held lease to a child writer; the previous writer is stacked for automatic rollback. */
  transferGrant(leaseId, toWriter, { from: expectedFrom } = {}) {
    this.sweep();
    if (typeof toWriter !== 'string' || toWriter.length === 0) {
      fail('E_INVALID_ARG', 'toWriter must be a non-empty string');
    }
    const lease = this._findLease(leaseId);
    if (!lease) fail('E_LEASE_LOST', 'lease not found or expired', { lease_id: leaseId });
    if (expectedFrom !== undefined && lease.writer !== expectedFrom) {
      fail('E_CONFLICT', 'lease is not held by the caller', { lease_id: leaseId, writer: lease.writer });
    }
    const from = lease.writer;
    lease.grant_stack = [...(lease.grant_stack ?? []), from];
    lease.writer = toWriter;
    this._setWriting(lease.path, lease);
    return { lease_id: lease.lease_id, path: lease.path, from, to: toWriter };
  }

  /**
   * Release a lease. A granted lease returns to its previous writer (pop the grant stack)
   * instead of being freed, so the parent keeps holding it after the child returns it.
   */
  _finishRelease(lease) {
    if (this.leases.get(lease.path)?.lease_id !== lease.lease_id) return { released: true };
    if (this.endedOwners.has(lease.writer)) {
      this._releaseLease(lease.path, lease);
      return { released: true };
    }
    while (lease.grant_stack && lease.grant_stack.length > 0) {
      const returnedTo = lease.grant_stack.pop();
      if (this.endedOwners.has(returnedTo)) continue;
      if (lease.grant_stack.length === 0) delete lease.grant_stack;
      lease.writer = returnedTo;
      this._setWriting(lease.path, lease);
      return { released: true, returned_to: returnedTo };
    }
    delete lease.grant_stack;
    this._releaseLease(lease.path, lease);
    return { released: true };
  }

  release(leaseId, { writer } = {}) {
    this.sweep();
    const lease = this._findLease(leaseId);
    if (!lease) fail('E_LEASE_LOST', 'lease not found or expired', { lease_id: leaseId });
    if (writer !== undefined && lease.writer !== writer) {
      fail('E_CONFLICT', 'lease is held by another writer', { lease_id: leaseId, writer: lease.writer });
    }
    if ((lease.pins ?? 0) > 0) {
      lease.release_pending = true;
      return { released: true, deferred: true };
    }
    return this._finishRelease(lease);
  }

  /** End-of-subagent cleanup: return granted leases to their parents and release all self-held leases. */
  releaseSubagent(writer, { releaseGrants = false } = {}) {
    this.sweep();
    for (const lease of this.leases.values()) {
      if (lease.grant_stack && lease.grant_stack.includes(writer)) {
        const stack = lease.grant_stack.filter((w) => w !== writer);
        if (stack.length > 0) lease.grant_stack = stack;
        else delete lease.grant_stack;
      }
    }
    let released = 0;
    let returned = 0;
    for (const [rel, lease] of [...this.leases]) {
      if (lease.writer !== writer) continue;
      if (lease.grant_stack && lease.grant_stack.length > 0) {
        if (releaseGrants) {
          this._releaseLease(rel, lease);
          released += 1;
        } else {
          const result = this._finishRelease(lease);
          if (result.returned_to !== undefined) returned += 1;
          else released += 1;
        }
      } else {
        this._releaseLease(rel, lease);
        released += 1;
      }
    }
    if (typeof writer === 'string' && writer) this.endedOwners.add(writer);
    for (const [rel, queue] of [...this.waiters]) {
      const kept = [];
      for (const waiter of queue) {
        if (waiter.writer === writer) {
          this._detachWaiter(waiter);
          waiter.reject(new AppError('E_CANCELLED', 'subagent ended before acquiring lease', { path: rel }));
        } else {
          kept.push(waiter);
        }
      }
      if (kept.length > 0) this.waiters.set(rel, kept);
      else this.waiters.delete(rel);
    }
    return { released, returned };
  }

  _releaseLease(rel, lease) {
    if (this.leases.get(rel)?.lease_id !== lease.lease_id) return;
    this.leases.delete(rel);
    try {
      this._setWriting(rel, null);
    } catch {
      // metadata cleanup is best-effort; never keep a dead lease in memory
    }
    this._dispatchNext(rel);
  }

  _dispatchNext(rel) {
    const queue = this.waiters.get(rel);
    if (!queue || queue.length === 0) return;
    if (this.leases.has(rel)) return;
    const waiter = queue.shift();
    if (queue.length === 0) this.waiters.delete(rel);
    this._detachWaiter(waiter);
    try {
      const lease = this._grant(rel, waiter.writer);
      waiter.resolve({ lease_id: lease.lease_id, expires_at: lease.expires_at });
    } catch (e) {
      waiter.reject(e);
    }
  }

  _expire(rel, lease) {
    if (this.leases.get(rel)?.lease_id !== lease.lease_id) return;
    this.leases.delete(rel);
    try {
      this._setWriting(rel, null);
    } catch {
      // metadata cleanup is best-effort
    }
    this._dispatchNext(rel);
  }

  sweep() {
    const now = Date.now();
    for (const [rel, lease] of [...this.leases]) {
      if (lease.expires_at <= now) this._expire(rel, lease);
    }
  }

  heartbeat() {
    const now = Date.now();
    for (const [rel, lease] of [...this.leases]) {
      if (this.endedOwners.has(lease.writer)) {
        this._releaseLease(rel, lease);
        continue;
      }
      if (lease.expires_at <= now) {
        this._expire(rel, lease);
        continue;
      }
      lease.expires_at = now + this.ttlMs;
      try {
        this._setWriting(rel, lease);
      } catch {
        // do not crash the timer when metadata became inaccessible
      }
    }
  }

  releaseByOwner(owner) {
    if (owner) this.endedOwners.add(owner);
    this.sweep();
    let released = 0;
    for (const [rel, lease] of [...this.leases]) {
      if (lease.grant_stack && lease.grant_stack.includes(owner)) {
        const stack = lease.grant_stack.filter((w) => w !== owner);
        if (stack.length > 0) lease.grant_stack = stack;
        else delete lease.grant_stack;
      }
      if (lease.writer === owner) {
        if ((lease.pins ?? 0) > 0) {
          lease.release_pending = true;
        } else {
          this._releaseLease(rel, lease);
          released += 1;
        }
      }
    }
    for (const [rel, queue] of [...this.waiters]) {
      const kept = [];
      for (const waiter of queue) {
        if (waiter.writer === owner) {
          this._detachWaiter(waiter);
          waiter.reject(new AppError('E_CANCELLED', 'run ended before acquiring lease', { path: rel }));
        } else {
          kept.push(waiter);
        }
      }
      if (kept.length > 0) this.waiters.set(rel, kept);
      else this.waiters.delete(rel);
    }
    return { released };
  }

  writingFor(rel) {
    const lease = this.leases.get(rel);
    if (lease) return { writer: lease.writer, expires_at: lease.expires_at };
    const meta = this.getMeta(rel);
    return meta.writing ?? null;
  }

  status(rel) {
    this.sweep();
    const lease = this.leases.get(rel);
    const meta = this.getMeta(rel);
    const writing = lease
      ? { writer: lease.writer, expires_at: lease.expires_at }
      : (meta.writing ?? null);
    return {
      path: rel,
      version: meta.version,
      writing,
      writer: writing?.writer ?? null,
      updated_at: meta.updated_at ?? null,
    };
  }

  listLeases({ writer } = {}) {
    this.sweep();
    return [...this.leases.values()]
      .filter((lease) => writer === undefined || lease.writer === writer)
      .map((lease) => ({
        path: lease.path,
        lease_id: lease.lease_id,
        writer: lease.writer,
        expires_at: lease.expires_at,
      }));
  }

  getLease(leaseId) {
    this.sweep();
    const lease = this._findLease(leaseId);
    if (!lease) return null;
    return {
      lease_id: lease.lease_id,
      path: lease.path,
      writer: lease.writer,
      expires_at: lease.expires_at,
    };
  }

  /** Startup cleanup: clear residual `writing` in meta and rename leftover `.sparkel-tmp` files. */
  initCleanup() {
    let writingCleared = 0;
    let orphans = 0;
    const metaDirs = [path.join(this.root, '.sparkel', 'meta')];
    let top = [];
    try {
      top = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      top = [];
    }
    for (const entry of top) {
      if (!entry.isDirectory() || entry.name === '.git' || entry.name === '.sparkel') continue;
      metaDirs.push(path.join(this.root, entry.name, '.sparkel', 'meta'));
    }
    for (const dir of metaDirs) {
      let files = [];
      try {
        if (!assertInternalPath(this.root, dir, { allowMissing: true }).exists) continue;
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of files) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        try {
          const parsed = JSON.parse(readInternalFile(this.root, file));
          if (parsed && parsed.writing) {
            parsed.writing = null;
            writeInternalFile(this.root, file, JSON.stringify(parsed));
            writingCleared += 1;
          }
        } catch {
          // ignore corrupt/unsafe meta; it is recreated lazily
        }
      }
    }

    const stack = [this.root];
    const ts = Date.now();
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === '.sparkel') continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
        } else if (entry.isFile() && entry.name.endsWith('.sparkel-tmp')) {
          let target = `${abs}.orphan-${ts}`;
          let n = 1;
          while (fs.existsSync(target)) target = `${abs}.orphan-${ts}-${n++}`;
          try {
            fs.renameSync(abs, target);
            orphans += 1;
          } catch {
            // ignore rename failures
          }
        }
      }
    }
    return { writing_cleared: writingCleared, orphans };
  }

  shutdown() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.heartbeatTimer = null;
    this.sweepTimer = null;
    for (const [rel, lease] of [...this.leases]) {
      this.leases.delete(rel);
      try {
        const meta = this.getMeta(rel);
        if (meta.writing) {
          meta.writing = null;
          this.putMeta(rel, meta);
        }
      } catch {
        // best effort
      }
    }
    this.opQueues.clear();
    this.endedOwners.clear();
    for (const [, queue] of [...this.waiters]) {
      for (const waiter of queue) {
        this._detachWaiter(waiter);
        waiter.reject(new AppError('E_CANCELLED', 'resource store shut down'));
      }
    }
    this.waiters.clear();
  }
}
