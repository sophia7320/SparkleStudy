import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_BASH_TIMEOUT_MS,
  MAX_BASH_TIMEOUT_MS,
  MIN_BASH_TIMEOUT_MS,
} from './bash.mjs';
import { fail } from './errors.mjs';
import { DEFAULT_EVENTS_MAX_BYTES } from './events.mjs';
import { DEFAULT_PROMPT_MAX_FILE_CHARS } from './prompt.mjs';
import { normalizeAllowlist, sanitizeAllowlist } from '../external.mjs';
import { assertInternalPath, readInternalFile, writeInternalFile } from './paths.mjs';

const PROMPT_MAX_FILE_CHARS_MIN = 1000;
const PROMPT_MAX_FILE_CHARS_MAX = 200000;
const EVENTS_MAX_BYTES_MIN = 1;
const EVENTS_MAX_BYTES_MAX = 1_000_000_000;
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_THINKING_LEVEL = 'medium';
export const WORKSPACE_CONFIG_FILE = 'sparkel.config.json';

const WORKSPACE_LAYER_KEYS = [
  'provider',
  'model',
  'providers',
  'theme',
  'font_size',
  'thinking_level',
  'confirm_high_risk',
  'prompt_max_file_chars',
  'events_max_bytes',
  'external_allowlist',
  'bash_timeout_ms',
  'limits',
];

/** Integer ranges for `config.limits` sub-keys; also read by ResourceStore. */
export const LIMIT_SPECS = Object.freeze({
  max_subagents: { min: 1, max: 32 },
  max_depth: { min: 1, max: 10 },
  max_subagent_steps: { min: 1, max: 500 },
  lease_wait_ms: { min: 0, max: 600000 },
  tool_output_max: { min: 256, max: 10000000 },
  upload_max_mb: { min: 1, max: 1024 },
});
export const DEFAULT_LIMITS = Object.freeze({
  max_subagents: 4,
  max_depth: 3,
  lease_wait_ms: 30000,
  tool_output_max: 65536,
  upload_max_mb: 50,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validLimit(key, value) {
  const spec = LIMIT_SPECS[key];
  if (!spec) return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max;
}

/** Merge persisted limits over defaults, falling back per-key to defaults when invalid. */
export function normalizeLimits(raw) {
  const out = { ...DEFAULT_LIMITS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(LIMIT_SPECS, key)) {
      if (validLimit(key, value)) out[key] = value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function validFontSize(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 12 && value <= 22;
}

function validPromptMaxFileChars(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= PROMPT_MAX_FILE_CHARS_MIN &&
    value <= PROMPT_MAX_FILE_CHARS_MAX
  );
}

function validEventsMaxBytes(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= EVENTS_MAX_BYTES_MIN &&
    value <= EVENTS_MAX_BYTES_MAX
  );
}

function validBashTimeoutMs(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_BASH_TIMEOUT_MS &&
    value <= MAX_BASH_TIMEOUT_MS
  );
}

function validThinkingLevel(value) {
  return typeof value === 'string' && THINKING_LEVELS.includes(value);
}

export function appDataDir(env = process.env) {
  if (env.SPARKEL_APPDATA) return path.resolve(env.SPARKEL_APPDATA);
  return path.join(os.homedir(), '.local', 'share', 'com.sparkelstudy.app');
}

export function defaultConfig() {
  return {
    schema_version: 1,
    provider: null,
    model: null,
    providers: {},
    workspace_dir: null,
    theme: 'mocha',
    font_size: 16,
    thinking_level: DEFAULT_THINKING_LEVEL,
    confirm_high_risk: true,
    prompt_max_file_chars: DEFAULT_PROMPT_MAX_FILE_CHARS,
    events_max_bytes: DEFAULT_EVENTS_MAX_BYTES,
    external_allowlist: [],
    bash_timeout_ms: DEFAULT_BASH_TIMEOUT_MS,
    limits: { ...DEFAULT_LIMITS },
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Non-secret provider fields; anything else (notably `api_key`) is dropped from repo config. */
function sanitizeWorkspaceProviderEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const entry = {};
  for (const key of ['base_url', 'api_key_env']) {
    if (typeof raw[key] === 'string' && raw[key].trim().length > 0) {
      entry[key] = raw[key].trim();
    }
  }
  return entry;
}

/**
 * Apply a persisted layer over `base`: only known keys with valid values replace base fields,
 * except `workspace_dir` (global-only, never read from a workspace layer). Invalid/missing keys
 * leave the lower layer's value intact.
 */
function applyConfigLayer(base, raw, { fromWorkspace = false } = {}) {
  if (!isPlainObject(raw)) return base;
  const out = { ...base, limits: { ...base.limits }, providers: { ...base.providers } };
  if (raw.provider === null) out.provider = null;
  else if (typeof raw.provider === 'string' && raw.provider.trim()) out.provider = raw.provider.trim();
  if (raw.model === null) out.model = null;
  else if (typeof raw.model === 'string' && raw.model.trim()) out.model = raw.model.trim();
  if (!fromWorkspace && isPlainObject(raw.providers)) {
    out.providers = clone(raw.providers);
  } else if (fromWorkspace && isPlainObject(raw.providers)) {
    for (const [id, entry] of Object.entries(raw.providers)) {
      if (!id || !id.trim()) continue;
      if (entry === null) continue;
      const clean = sanitizeWorkspaceProviderEntry(entry);
      if (!clean || Object.keys(clean).length === 0) continue;
      out.providers[id] = { ...(out.providers[id] ?? {}), ...clean };
    }
  }
  if (raw.theme === 'mocha' || raw.theme === 'latte') out.theme = raw.theme;
  if (validFontSize(raw.font_size)) out.font_size = raw.font_size;
  if (validThinkingLevel(raw.thinking_level)) out.thinking_level = raw.thinking_level;
  if (typeof raw.confirm_high_risk === 'boolean') out.confirm_high_risk = raw.confirm_high_risk;
  if (validPromptMaxFileChars(raw.prompt_max_file_chars)) {
    out.prompt_max_file_chars = raw.prompt_max_file_chars;
  }
  if (validEventsMaxBytes(raw.events_max_bytes)) out.events_max_bytes = raw.events_max_bytes;
  if (raw.external_allowlist !== undefined) {
    if (fromWorkspace) {
      try {
        out.external_allowlist = normalizeAllowlist(raw.external_allowlist);
      } catch {
        // invalid workspace allowlist falls back to the lower layer
      }
    } else {
      out.external_allowlist = sanitizeAllowlist(raw.external_allowlist);
    }
  }
  if (validBashTimeoutMs(raw.bash_timeout_ms)) out.bash_timeout_ms = raw.bash_timeout_ms;
  if (isPlainObject(raw.limits)) {
    for (const [key, value] of Object.entries(raw.limits)) {
      if (!Object.hasOwn(LIMIT_SPECS, key) || validLimit(key, value)) out.limits[key] = value;
    }
  }
  // workspace_dir is global-only: never adopted from a workspace layer.
  if (!fromWorkspace && 'workspace_dir' in raw) out.workspace_dir = raw.workspace_dir ?? null;
  return out;
}

function mergeProviderEntry(current, raw, id) {
  if (raw === null) return null;
  if (!isPlainObject(raw)) {
    fail('E_INVALID_ARG', `providers.${id} must be an object or null`);
  }
  const entry = { ...(current ?? {}) };
  for (const key of ['base_url', 'api_key_env']) {
    if (raw[key] === undefined) continue;
    if (raw[key] === null || raw[key] === '') {
      delete entry[key];
      continue;
    }
    if (typeof raw[key] !== 'string' || raw[key].trim().length === 0) {
      fail('E_INVALID_ARG', `providers.${id}.${key} must be a non-empty string or null`);
    }
    entry[key] = raw[key].trim();
  }
  return entry;
}

function applyConfigPatch(cfg, patch, { scope = 'global' } = {}) {
  if (!isPlainObject(patch)) {
    fail('E_INVALID_ARG', 'config patch must be an object');
  }
  if (scope === 'workspace' && patch.workspace_dir !== undefined) {
    fail('E_INVALID_ARG', 'workspace_dir can only be set in the global (device) config');
  }
  const next = clone(cfg);
  if (patch.provider !== undefined) {
    if (patch.provider === null) next.provider = null;
    else if (typeof patch.provider === 'string' && patch.provider.trim()) next.provider = patch.provider.trim();
    else fail('E_INVALID_ARG', 'provider must be a non-empty string or null');
  }
  if (patch.model !== undefined) {
    if (patch.model === null) next.model = null;
    else if (typeof patch.model === 'string' && patch.model.trim()) next.model = patch.model.trim();
    else fail('E_INVALID_ARG', 'model must be a non-empty string or null');
  }
  if (patch.providers !== undefined) {
    if (patch.providers === null) {
      next.providers = {};
    } else if (!isPlainObject(patch.providers)) {
      fail('E_INVALID_ARG', 'providers must be an object or null');
    } else {
      for (const [id, raw] of Object.entries(patch.providers)) {
        if (!id || !id.trim()) fail('E_INVALID_ARG', 'provider id must be a non-empty string');
        const merged = mergeProviderEntry(cfg.providers?.[id], raw, id);
        if (merged === null) delete next.providers[id];
        else next.providers[id] = merged;
      }
    }
  }
  if (patch.theme !== undefined) {
    if (patch.theme !== 'mocha' && patch.theme !== 'latte') {
      fail('E_INVALID_ARG', 'theme must be "mocha" or "latte"');
    }
    next.theme = patch.theme;
  }
  if (patch.font_size !== undefined) {
    if (!validFontSize(patch.font_size)) {
      fail('E_INVALID_ARG', 'font_size must be a number between 12 and 22');
    }
    next.font_size = patch.font_size;
  }
  if (patch.thinking_level !== undefined) {
    if (!validThinkingLevel(patch.thinking_level)) {
      fail('E_INVALID_ARG', `thinking_level must be one of ${THINKING_LEVELS.join(', ')}`);
    }
    next.thinking_level = patch.thinking_level;
  }
  if (patch.confirm_high_risk !== undefined) {
    if (typeof patch.confirm_high_risk !== 'boolean') {
      fail('E_INVALID_ARG', 'confirm_high_risk must be a boolean');
    }
    next.confirm_high_risk = patch.confirm_high_risk;
  }
  if (patch.prompt_max_file_chars !== undefined) {
    if (!validPromptMaxFileChars(patch.prompt_max_file_chars)) {
      fail(
        'E_INVALID_ARG',
        `prompt_max_file_chars must be an integer between ${PROMPT_MAX_FILE_CHARS_MIN} and ${PROMPT_MAX_FILE_CHARS_MAX}`,
      );
    }
    next.prompt_max_file_chars = patch.prompt_max_file_chars;
  }
  if (patch.events_max_bytes !== undefined) {
    if (!validEventsMaxBytes(patch.events_max_bytes)) {
      fail(
        'E_INVALID_ARG',
        `events_max_bytes must be an integer between ${EVENTS_MAX_BYTES_MIN} and ${EVENTS_MAX_BYTES_MAX}`,
      );
    }
    next.events_max_bytes = patch.events_max_bytes;
  }
  if (patch.external_allowlist !== undefined) {
    next.external_allowlist = normalizeAllowlist(patch.external_allowlist);
  }
  if (patch.bash_timeout_ms !== undefined) {
    if (!validBashTimeoutMs(patch.bash_timeout_ms)) {
      fail(
        'E_INVALID_ARG',
        `bash_timeout_ms must be an integer between ${MIN_BASH_TIMEOUT_MS} and ${MAX_BASH_TIMEOUT_MS}`,
      );
    }
    next.bash_timeout_ms = patch.bash_timeout_ms;
  }
  if (patch.limits !== undefined) {
    if (!isPlainObject(patch.limits)) {
      fail('E_INVALID_ARG', 'limits must be an object');
    }
    const merged = { ...next.limits };
    for (const [key, value] of Object.entries(patch.limits)) {
      const spec = LIMIT_SPECS[key];
      if (spec && !validLimit(key, value)) {
        fail('E_INVALID_ARG', `limits.${key} must be an integer between ${spec.min} and ${spec.max}`);
      }
      merged[key] = value;
    }
    next.limits = merged;
  }
  // workspace_dir is owned by workspace.use; config.update preserves it.
  if (scope === 'global') next.workspace_dir = cfg.workspace_dir;
  return next;
}

/** Build the workspace layer file content from existing raw overlay + patch keys only. */
function buildWorkspaceLayerFile(raw, patch, next) {
  const out = {};
  for (const key of WORKSPACE_LAYER_KEYS) {
    if (key === 'providers') {
      if (isPlainObject(raw.providers)) {
        const clean = {};
        for (const [id, entry] of Object.entries(raw.providers)) {
          if (!id || !id.trim() || entry === null) continue;
          const sanitized = sanitizeWorkspaceProviderEntry(entry);
          if (sanitized && Object.keys(sanitized).length > 0) clean[id] = sanitized;
        }
        if (Object.keys(clean).length > 0) out.providers = clean;
      }
    } else if (key === 'limits') {
      if (isPlainObject(raw.limits)) {
        const clean = {};
        for (const [k, v] of Object.entries(raw.limits)) {
          if (!Object.hasOwn(LIMIT_SPECS, k) || validLimit(k, v)) clean[k] = v;
        }
        if (Object.keys(clean).length > 0) out.limits = clean;
      }
    } else if (raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  if (patch.providers !== undefined) {
    if (patch.providers === null) {
      delete out.providers;
    } else {
      const merged = { ...(out.providers ?? {}) };
      for (const [id, entry] of Object.entries(patch.providers)) {
        if (entry === null) delete merged[id];
        else if (next.providers?.[id]) merged[id] = sanitizeWorkspaceProviderEntry(next.providers[id]);
      }
      if (Object.keys(merged).length > 0) out.providers = merged;
      else delete out.providers;
    }
  }
  if (patch.limits !== undefined) {
    const merged = { ...(out.limits ?? {}) };
    for (const key of Object.keys(patch.limits)) merged[key] = next.limits[key];
    if (Object.keys(merged).length > 0) out.limits = merged;
    else delete out.limits;
  }
  for (const key of [
    'provider',
    'model',
    'theme',
    'font_size',
    'thinking_level',
    'confirm_high_risk',
    'prompt_max_file_chars',
    'events_max_bytes',
    'external_allowlist',
    'bash_timeout_ms',
  ]) {
    if (patch[key] !== undefined) out[key] = next[key];
  }
  return out;
}

export class ConfigStore {
  constructor(dir = appDataDir(), workspaceRoot = null) {
    this.dir = dir;
    this.path = path.join(dir, 'config.json');
    this.workspaceRoot = workspaceRoot ?? null;
    this.data = null;
  }

  setWorkspaceRoot(root) {
    this.workspaceRoot = root ?? null;
  }

  _loadGlobal() {
    if (this.data) return this.data;
    const base = defaultConfig();
    let raw;
    try {
      raw = readInternalFile(this.dir, this.path);
    } catch (e) {
      if (e.code !== 'E_NOT_FOUND') throw e;
      this.data = base;
      this.save(this.data);
      return this.data;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (!isPlainObject(parsed)) {
      this.data = base;
      this.save(this.data);
      return this.data;
    }
    this.data = applyConfigLayer(base, parsed);
    return this.data;
  }

  _readWorkspaceRaw() {
    if (!this.workspaceRoot) return null;
    const abs = path.join(this.workspaceRoot, WORKSPACE_CONFIG_FILE);
    let raw;
    try {
      raw = readInternalFile(this.workspaceRoot, abs);
    } catch (e) {
      if (e.code === 'E_NOT_FOUND') return null;
      throw e;
    }
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      // Invalid JSON in a project config falls back to the lower layers.
      return null;
    }
  }

  /** Effective config: defaults < global appdata config.json < workspace root sparkel.config.json. */
  load() {
    const global = this._loadGlobal();
    const workspaceRaw = this._readWorkspaceRaw();
    if (!workspaceRaw) return global;
    return applyConfigLayer(global, workspaceRaw, { fromWorkspace: true });
  }

  save(data = this.data) {
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
    writeInternalFile(this.dir, this.path, JSON.stringify(data, null, 2));
  }

  setWorkspaceDir(dir) {
    const cfg = this._loadGlobal();
    const next = clone(cfg);
    next.workspace_dir = dir;
    this.save(next);
    this.data = next;
    this.workspaceRoot = dir;
  }

  update(patch = {}, options = {}) {
    const scope = typeof options === 'string' ? options : options?.scope ?? 'global';
    if (scope !== 'global' && scope !== 'workspace') {
      fail('E_INVALID_ARG', 'scope must be "workspace" or "global"');
    }
    if (!isPlainObject(patch)) {
      fail('E_INVALID_ARG', 'config patch must be an object');
    }
    if (scope === 'workspace') {
      if (!this.workspaceRoot) fail('E_NO_WORKSPACE', 'no workspace loaded');
      const raw = this._readWorkspaceRaw() ?? {};
      const base = applyConfigLayer(defaultConfig(), raw, { fromWorkspace: true });
      const next = applyConfigPatch(base, patch, { scope: 'workspace' });
      const file = buildWorkspaceLayerFile(raw, patch, next);
      writeInternalFile(
        this.workspaceRoot,
        path.join(this.workspaceRoot, WORKSPACE_CONFIG_FILE),
        JSON.stringify(file, null, 2),
      );
      return clone(this.load());
    }
    const cfg = this._loadGlobal();
    const next = applyConfigPatch(cfg, patch, { scope: 'global' });
    this.save(next);
    this.data = next;
    return clone(this.load());
  }
}

export class SecretStore {
  constructor(dir = appDataDir()) {
    this.dir = dir;
    this.path = path.join(dir, 'secrets.json');
    this.data = null;
  }

  load() {
    if (this.data) return this.data;
    let raw = null;
    let existed = false;
    try {
      raw = readInternalFile(this.dir, this.path);
      existed = true;
    } catch (e) {
      if (e.code !== 'E_NOT_FOUND') throw e;
    }
    if (raw === null) {
      this.data = {};
    } else {
      try {
        const parsed = JSON.parse(raw);
        this.data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        this.data = {};
      }
    }
    // Tighten an existing secrets file/directory even when it was created with looser permissions.
    if (existed) {
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
        const fd = fs.openSync(this.path, flags);
        try {
          fs.fchmodSync(fd, 0o600);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // best-effort tightening; never follow a swapped symlink
      }
    }
    try {
      const st = fs.lstatSync(this.dir);
      if (st.isDirectory() && !st.isSymbolicLink()) fs.chmodSync(this.dir, 0o700);
    } catch {
      // directory not present yet
    }
    return this.data;
  }

  save() {
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    assertInternalPath(this.dir, this.path, { allowMissing: true });
    try {
      fs.chmodSync(this.dir, 0o700);
    } catch {
      // best effort
    }
    writeInternalFile(this.dir, this.path, JSON.stringify(this.data, null, 2), {
      mode: 0o600,
      exactMode: true,
    });
  }

  get(providerId) {
    const value = this.load()[providerId];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  set(providerId, apiKey) {
    if (typeof providerId !== 'string' || providerId.trim().length === 0) {
      fail('E_INVALID_ARG', 'provider must be a non-empty string');
    }
    if (typeof apiKey !== 'string') fail('E_INVALID_ARG', 'api_key must be a string');
    this.load();
    if (apiKey.length === 0) delete this.data[providerId.trim()];
    else this.data[providerId.trim()] = apiKey;
    this.save();
  }
}
