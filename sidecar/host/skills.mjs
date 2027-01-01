import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './errors.mjs';

// Built-in skills ship next to host/ in dev (sidecar/skills) and in the staged
// release runtime (<resource_dir>/sidecar/skills).
const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    if (key) meta[key] = value;
  }
  return meta;
}

function readSkillFile(dir, name) {
  try {
    const text = fs.readFileSync(path.join(dir, name, 'SKILL.md'), 'utf8');
    const meta = parseFrontmatter(text);
    if (!meta || meta.name !== name || typeof meta.description !== 'string' || meta.description.length === 0) {
      return null;
    }
    return { name, description: meta.description, content: text };
  } catch {
    return null;
  }
}

export function listSkills(dir = SKILLS_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue;
    const skill = readSkillFile(dir, entry.name);
    if (skill) skills.push({ name: skill.name, description: skill.description });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export function readSkill(rawName, dir = SKILLS_DIR) {
  if (typeof rawName !== 'string' || !SKILL_NAME_RE.test(rawName)) {
    fail('E_INVALID_ARG', 'name must match [a-z0-9][a-z0-9-]*');
  }
  const skill = readSkillFile(dir, rawName);
  if (!skill) fail('E_SKILL_NOT_FOUND', `skill not found: ${rawName}`, { name: rawName });
  return skill;
}
