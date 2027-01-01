import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import { resolveSubject } from './events.mjs';
import { resolveWorkspacePath } from './paths.mjs';

const HIDDEN_DIRS = new Set(['.git', '.sparkel']);

export function knowledgeRelPath(subject) {
  return subject ? `${subject}/KNOWLEDGE.jsonl` : 'KNOWLEDGE.jsonl';
}

export function knowledgeFilePath(root, subject) {
  return path.join(subject ? path.join(root, subject) : root, 'KNOWLEDGE.jsonl');
}

function isFile(abs) {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

function listSubjectDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !HIDDEN_DIRS.has(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function normalizePathField(root, raw, { htmlOnly = false } = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const { rel } = resolveWorkspacePath(root, trimmed);
    if (!rel) return null;
    if (htmlOnly && !rel.toLowerCase().endsWith('.html')) return null;
    return rel;
  } catch {
    return null;
  }
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const tag = entry.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeString(raw) {
  if (typeof raw !== 'string') return null;
  return raw.trim().length > 0 ? raw : null;
}

function normalizeLinks(raw) {
  const links = [];
  let invalid = 0;
  if (raw === undefined || raw === null) return { links, invalid };
  if (!Array.isArray(raw)) return { links, invalid: 1 };
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalid += 1;
      continue;
    }
    const to = typeof entry.to === 'string' ? entry.to.trim() : '';
    if (!to) {
      invalid += 1;
      continue;
    }
    const link = { to };
    if (typeof entry.type === 'string' && entry.type.trim()) link.type = entry.type.trim();
    if (typeof entry.label === 'string' && entry.label.trim()) link.label = entry.label.trim();
    links.push(link);
  }
  return { links, invalid };
}

/**
 * Parse one subject's KNOWLEDGE.jsonl (host read-only). Tolerant of bad lines:
 * malformed JSON / missing required fields / duplicate ids are skipped and counted;
 * invalid path fields are dropped (record kept) and counted; links to unknown ids
 * are kept with `unresolved: true`; backlinks are derived from resolved links.
 */
export function readKnowledgeSubject(root, subject) {
  const file = knowledgeFilePath(root, subject);
  const rel = knowledgeRelPath(subject);
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  }
  const result = {
    subject: subject ?? null,
    file: rel,
    exists: raw !== null,
    items: [],
    skipped: 0,
    invalid_paths: 0,
    invalid_links: 0,
  };
  if (raw === null) return result;

  const seen = new Set();
  const staged = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      result.skipped += 1;
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      result.skipped += 1;
      continue;
    }
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const statement = typeof obj.statement === 'string' ? obj.statement : '';
    if (!id || statement.trim().length === 0) {
      result.skipped += 1;
      continue;
    }
    if (seen.has(id)) {
      result.skipped += 1;
      continue;
    }
    seen.add(id);
    const detail = normalizePathField(root, obj.detail);
    if (obj.detail !== undefined && obj.detail !== null && detail === null) result.invalid_paths += 1;
    const panel = normalizePathField(root, obj.panel, { htmlOnly: true });
    if (obj.panel !== undefined && obj.panel !== null && panel === null) result.invalid_paths += 1;
    const { links, invalid } = normalizeLinks(obj.links);
    result.invalid_links += invalid;
    staged.push({
      id,
      statement,
      detail,
      panel,
      detail_exists: detail ? isFile(path.join(root, detail)) : false,
      panel_exists: panel ? isFile(path.join(root, panel)) : false,
      tags: normalizeTags(obj.tags),
      links,
      backlinks: [],
      created_at: normalizeString(obj.created_at),
      updated_at: normalizeString(obj.updated_at),
    });
  }

  const byId = new Map(staged.map((item) => [item.id, item]));
  for (const item of staged) {
    for (const link of item.links) {
      const target = byId.get(link.to);
      if (!target) {
        link.unresolved = true;
        continue;
      }
      const back = { from: item.id };
      if (link.type !== undefined) back.type = link.type;
      if (link.label !== undefined) back.label = link.label;
      target.backlinks.push(back);
    }
  }
  result.items = staged;
  return result;
}

export function listKnowledge(root, args = {}) {
  if (args.all !== undefined && args.all !== null && typeof args.all !== 'boolean') {
    fail('E_INVALID_ARG', 'all must be a boolean');
  }
  if (args.all === true) {
    const groups = [];
    const rootGroup = readKnowledgeSubject(root, null);
    if (rootGroup.exists) groups.push(rootGroup);
    for (const subject of listSubjectDirs(root)) {
      const group = readKnowledgeSubject(root, subject);
      if (group.exists) groups.push(group);
    }
    return {
      all: true,
      groups,
      total: groups.reduce((n, g) => n + g.items.length, 0),
      skipped: groups.reduce((n, g) => n + g.skipped, 0),
      invalid_paths: groups.reduce((n, g) => n + g.invalid_paths, 0),
      invalid_links: groups.reduce((n, g) => n + g.invalid_links, 0),
    };
  }
  const subject = resolveSubject(root, args.subject);
  return readKnowledgeSubject(root, subject);
}
