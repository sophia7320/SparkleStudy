import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.mjs';
import { resolveSubject } from './events.mjs';
import { confinedRealPath, readFileBounded, resolveWorkspacePath } from './paths.mjs';

const HIDDEN_DIRS = new Set(['.git', '.sparkel']);
const KNOWLEDGE_MAX_BYTES = 8 * 1024 * 1024;

const MAX_PATH_SEGMENTS = 8;
const MAX_PATH_SEGMENT_CHARS = 64;

export function knowledgeRelPath(subject) {
  return subject ? `${subject}/KNOWLEDGE.jsonl` : 'KNOWLEDGE.jsonl';
}

export function knowledgeFilePath(root, subject) {
  return path.join(subject ? path.join(root, subject) : root, 'KNOWLEDGE.jsonl');
}

function isFile(root, abs) {
  const real = confinedRealPath(root, abs);
  if (!real) return false;
  try {
    return fs.statSync(real).isFile();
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

function normalizeKnowledgePath(raw) {
  if (raw === undefined || raw === null) return { path: [], invalid: false };
  if (!Array.isArray(raw) || raw.length > MAX_PATH_SEGMENTS) return { path: [], invalid: true };
  const path = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return { path: [], invalid: true };
    const segment = entry.trim();
    if (!segment || segment.length > MAX_PATH_SEGMENT_CHARS) return { path: [], invalid: true };
    path.push(segment);
  }
  return { path, invalid: false };
}

function normalizeParentField(raw) {
  if (raw === undefined || raw === null) return { parent: null, invalid: false };
  if (typeof raw !== 'string') return { parent: null, invalid: true };
  const parent = raw.trim();
  if (!parent) return { parent: null, invalid: true };
  return { parent, invalid: false };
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
 * invalid detail/panel path fields are dropped (record kept) and counted; links to
 * unknown ids are kept with `unresolved: true`; backlinks are derived from resolved
 * links. Optional hierarchy fields: `path` (<= 8 trimmed non-empty segments, each
 * <= 64 chars) and `parent` (same-subject knowledge id). Invalid path/parent values
 * are ignored (`path: []` / `parent: null`) and counted in `invalid_hierarchy`;
 * self-referencing, dangling or cyclic parent links are downgraded to top-level
 * (`parent: null`) and recorded in the item's `hierarchy_warnings` + counter.
 */
export function readKnowledgeSubject(root, subject) {
  const file = knowledgeFilePath(root, subject);
  const rel = knowledgeRelPath(subject);
  let raw = null;
  // Symlinked KNOWLEDGE.jsonl must stay inside the workspace and never alias .git/.sparkel; else treat as missing.
  const real = confinedRealPath(root, file);
  if (real) {
    try {
      raw = readFileBounded(real, { maxBytes: KNOWLEDGE_MAX_BYTES, rel }).data;
    } catch (e) {
      if (e.code !== 'E_NOT_FOUND') throw e;
    }
  }
  const result = {
    subject: subject ?? null,
    file: rel,
    exists: raw !== null,
    items: [],
    skipped: 0,
    invalid_paths: 0,
    invalid_links: 0,
    invalid_hierarchy: 0,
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
    const hierarchyPath = normalizeKnowledgePath(obj.path);
    const hierarchyParent = normalizeParentField(obj.parent);
    const hierarchy_warnings = [];
    if (hierarchyPath.invalid) {
      hierarchy_warnings.push('path_invalid');
      result.invalid_hierarchy += 1;
    }
    if (hierarchyParent.invalid) {
      hierarchy_warnings.push('parent_invalid');
      result.invalid_hierarchy += 1;
    }
    staged.push({
      id,
      statement,
      detail,
      panel,
      detail_exists: detail ? isFile(root, path.join(root, detail)) : false,
      panel_exists: panel ? isFile(root, path.join(root, panel)) : false,
      tags: normalizeTags(obj.tags),
      links,
      backlinks: [],
      path: hierarchyPath.path,
      parent: hierarchyParent.parent,
      hierarchy_warnings,
      created_at: normalizeString(obj.created_at),
      updated_at: normalizeString(obj.updated_at),
    });
  }

  const byId = new Map(staged.map((item) => [item.id, item]));
  for (const item of staged) {
    if (!item.parent) continue;
    if (item.parent === item.id) {
      item.parent = null;
      item.hierarchy_warnings.push('parent_self');
      result.invalid_hierarchy += 1;
    } else if (!byId.has(item.parent)) {
      item.parent = null;
      item.hierarchy_warnings.push('parent_missing');
      result.invalid_hierarchy += 1;
    }
  }
  const settled = new Set();
  for (const item of staged) {
    if (!item.parent || settled.has(item.id)) continue;
    const chain = [];
    const index = new Map();
    let cursor = item;
    while (cursor && cursor.parent && !settled.has(cursor.id)) {
      const at = index.get(cursor.id);
      if (at !== undefined) {
        for (let i = at; i < chain.length; i += 1) {
          chain[i].parent = null;
          chain[i].hierarchy_warnings.push('parent_cycle');
          result.invalid_hierarchy += 1;
        }
        break;
      }
      index.set(cursor.id, chain.length);
      chain.push(cursor);
      cursor = byId.get(cursor.parent);
    }
    for (const node of chain) settled.add(node.id);
  }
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
      invalid_hierarchy: groups.reduce((n, g) => n + g.invalid_hierarchy, 0),
    };
  }
  const subject = resolveSubject(root, args.subject);
  return readKnowledgeSubject(root, subject);
}
