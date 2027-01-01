import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import {
  appendInternalFile,
  assertInternalPath,
  mkdirInternal,
  readInternalFile,
  renameInternal,
  resolveWorkspacePath,
} from './paths.mjs';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_RAND_MAX = (1n << 80n) - 1n;
let lastUlidMs = -1;
let lastUlidRand = 0n;

/** Monotonic ULID: same-millisecond IDs increment the 80-bit random segment and stay lexicographically ordered. */
export function ulid(now = Date.now()) {
  let ms = Math.floor(Number(now));
  if (!Number.isFinite(ms) || ms < 0) ms = Date.now();
  let acc;
  if (ms <= lastUlidMs) {
    ms = lastUlidMs;
    if (lastUlidRand < ULID_RAND_MAX) {
      acc = lastUlidRand + 1n;
    } else {
      ms += 1;
      acc = BigInt(`0x${crypto.randomBytes(10).toString('hex')}`);
    }
  } else {
    acc = BigInt(`0x${crypto.randomBytes(10).toString('hex')}`);
  }
  lastUlidMs = ms;
  lastUlidRand = acc;
  let ts = BigInt(ms);
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[Number(ts & 31n)] + time;
    ts >>= 5n;
  }
  let rand = '';
  for (let i = 0; i < 16; i++) {
    rand = CROCKFORD[Number(acc & 31n)] + rand;
    acc >>= 5n;
  }
  return `${time}${rand}`;
}

export function resolveSubject(root, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') fail('E_INVALID_ARG', 'subject must be a string');
  const { rel } = resolveWorkspacePath(root, raw);
  if (!rel || rel.includes('/') || rel.startsWith('.')) {
    fail('E_INVALID_ARG', 'subject must be a single directory name', { subject: raw });
  }
  return rel;
}

export const DEFAULT_EVENTS_MAX_BYTES = 2000000;

export function eventsFilePath(root, subject) {
  return path.join(subject ? path.join(root, subject) : root, '.sparkel', 'events.jsonl');
}

export function eventsArchiveDir(root, subject) {
  return path.join(subject ? path.join(root, subject) : root, '.sparkel', 'events');
}

function rotateIfNeeded(root, file, archiveDir, maxBytes) {
  const info = assertInternalPath(root, file, { allowMissing: true });
  if (!info.exists) return;
  if (info.stat.size <= maxBytes) return;
  mkdirInternal(root, archiveDir);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  let seq = 1;
  let target = path.join(archiveDir, `archive-${ts}-${seq}.jsonl`);
  while (assertInternalPath(root, target, { allowMissing: true }).exists) {
    seq += 1;
    target = path.join(archiveDir, `archive-${ts}-${seq}.jsonl`);
  }
  renameInternal(root, file, target);
}

export function appendEvent(
  root,
  subject,
  kind,
  payload,
  { actor = 'system', source = 'host', maxBytes = DEFAULT_EVENTS_MAX_BYTES } = {},
) {
  const file = eventsFilePath(root, subject);
  const archiveDir = eventsArchiveDir(root, subject);
  mkdirInternal(root, path.dirname(file));
  rotateIfNeeded(root, file, archiveDir, maxBytes);
  const entry = {
    id: `evt_${ulid()}`,
    ts: new Date().toISOString(),
    subject: subject ?? '.',
    kind,
    actor,
    source,
    payload,
  };
  appendInternalFile(root, file, `${JSON.stringify(entry)}\n`);
  return entry;
}

function parseTimeBound(raw, name) {
  if (raw === undefined || raw === null) return null;
  let ms;
  if (typeof raw === 'number') ms = raw;
  else if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    ms = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  } else {
    fail('E_INVALID_ARG', `${name} must be an ISO timestamp or epoch milliseconds`);
  }
  if (!Number.isFinite(ms)) fail('E_INVALID_ARG', `${name} is not a valid timestamp`);
  return ms;
}

function parseEventLines(raw) {
  const entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') entries.push(entry);
    } catch {
      // skip malformed log lines
    }
  }
  return entries;
}

function readArchiveFiles(root, archiveDir) {
  if (!assertInternalPath(root, archiveDir, { allowMissing: true }).exists) return [];
  let names;
  try {
    names = fs.readdirSync(archiveDir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .map((name) => {
      const match = /^archive-(.+)-(\d+)\.jsonl$/.exec(name);
      return match ? { name, ts: match[1], seq: Number(match[2]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.ts === b.ts ? a.seq - b.seq : a.ts < b.ts ? -1 : 1))
    .map((x) => path.join(archiveDir, x.name));
}

export function queryEvents(root, args = {}) {
  const subject = resolveSubject(root, args.subject);
  const file = eventsFilePath(root, subject);
  const archiveDir = eventsArchiveDir(root, subject);
  const entries = [];
  for (const archive of readArchiveFiles(root, archiveDir)) {
    entries.push(...parseEventLines(readInternalFile(root, archive)));
  }
  try {
    entries.push(...parseEventLines(readInternalFile(root, file)));
  } catch (e) {
    if (e.code !== 'E_NOT_FOUND') throw e;
  }
  let filtered = entries;
  if (args.since_id !== undefined && args.since_id !== null) {
    if (typeof args.since_id !== 'string') fail('E_INVALID_ARG', 'since_id must be a string');
    // entries are chronological; position-based slicing never misses later events even for same-ms ULIDs.
    const sinceIndex = entries.findIndex((entry) => entry.id === args.since_id);
    filtered =
      sinceIndex >= 0
        ? entries.slice(sinceIndex + 1)
        : entries.filter((entry) => typeof entry.id === 'string' && entry.id > args.since_id);
  }
  if (args.kind !== undefined && args.kind !== null) {
    if (typeof args.kind !== 'string') fail('E_INVALID_ARG', 'kind must be a string');
    filtered = filtered.filter((entry) => entry.kind === args.kind);
  }
  const fromMs = parseTimeBound(args.from_ts, 'from_ts');
  const toMs = parseTimeBound(args.to_ts, 'to_ts');
  if (fromMs !== null) filtered = filtered.filter((entry) => Date.parse(entry.ts) >= fromMs);
  if (toMs !== null) filtered = filtered.filter((entry) => Date.parse(entry.ts) <= toMs);
  const limit = args.limit === undefined || args.limit === null ? 100 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    fail('E_INVALID_ARG', 'limit must be an integer between 1 and 1000');
  }
  const offset = args.offset === undefined || args.offset === null ? 0 : args.offset;
  if (!Number.isInteger(offset) || offset < 0) {
    fail('E_INVALID_ARG', 'offset must be an integer >= 0');
  }
  filtered.reverse();
  return filtered.slice(offset, offset + limit);
}
