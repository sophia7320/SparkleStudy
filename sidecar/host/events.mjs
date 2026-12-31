import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import { resolveWorkspacePath } from './paths.mjs';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(now = Date.now()) {
  let ts = BigInt(now);
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[Number(ts & 31n)] + time;
    ts >>= 5n;
  }
  let acc = 0n;
  for (const byte of crypto.randomBytes(10)) acc = (acc << 8n) | BigInt(byte);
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

export function eventsFilePath(root, subject) {
  return path.join(subject ? path.join(root, subject) : root, '.sparkel', 'events.jsonl');
}

export function appendEvent(root, subject, kind, payload, { actor = 'system', source = 'host' } = {}) {
  const file = eventsFilePath(root, subject);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = {
    id: `evt_${ulid()}`,
    ts: new Date().toISOString(),
    subject: subject ?? '.',
    kind,
    actor,
    source,
    payload,
  };
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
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

export function queryEvents(root, args = {}) {
  const subject = resolveSubject(root, args.subject);
  const file = eventsFilePath(root, subject);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  let entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') entries.push(entry);
    } catch {
      // skip malformed log lines
    }
  }
  if (args.kind !== undefined && args.kind !== null) {
    if (typeof args.kind !== 'string') fail('E_INVALID_ARG', 'kind must be a string');
    entries = entries.filter((entry) => entry.kind === args.kind);
  }
  if (args.since_id !== undefined && args.since_id !== null) {
    if (typeof args.since_id !== 'string') fail('E_INVALID_ARG', 'since_id must be a string');
    entries = entries.filter((entry) => typeof entry.id === 'string' && entry.id > args.since_id);
  }
  const fromMs = parseTimeBound(args.from_ts, 'from_ts');
  const toMs = parseTimeBound(args.to_ts, 'to_ts');
  if (fromMs !== null) entries = entries.filter((entry) => Date.parse(entry.ts) >= fromMs);
  if (toMs !== null) entries = entries.filter((entry) => Date.parse(entry.ts) <= toMs);
  const limit = args.limit === undefined || args.limit === null ? 100 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    fail('E_INVALID_ARG', 'limit must be an integer between 1 and 1000');
  }
  return entries.slice(0, limit);
}
