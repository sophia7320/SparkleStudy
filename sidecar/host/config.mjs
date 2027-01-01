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

function mergeProviderEntry(current, raw, id) {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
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

export class ConfigStore {
  constructor(dir = appDataDir()) {
    this.dir = dir;
    this.path = path.join(dir, 'config.json');
    this.data = null;
  }

  load() {
    if (this.data) return this.data;
    const base = defaultConfig();
    try {
      const parsed = JSON.parse(readInternalFile(this.dir, this.path));
      this.data = { ...base, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    } catch (e) {
      if (e.code !== 'E_NOT_FOUND' && !(e instanceof SyntaxError)) throw e;
      this.data = base;
      this.save();
      return this.data;
    }
    this.data.limits = normalizeLimits(this.data.limits);
    if (!this.data.providers || typeof this.data.providers !== 'object' || Array.isArray(this.data.providers)) {
      this.data.providers = {};
    }
    const fontOk =
      typeof this.data.font_size === 'number' &&
      Number.isFinite(this.data.font_size) &&
      this.data.font_size >= 12 &&
      this.data.font_size <= 22;
    if (!fontOk) this.data.font_size = base.font_size;
    if (!validThinkingLevel(this.data.thinking_level)) {
      this.data.thinking_level = base.thinking_level;
    }
    if (!validPromptMaxFileChars(this.data.prompt_max_file_chars)) {
      this.data.prompt_max_file_chars = base.prompt_max_file_chars;
    }
    if (!validEventsMaxBytes(this.data.events_max_bytes)) {
      this.data.events_max_bytes = base.events_max_bytes;
    }
    this.data.external_allowlist = sanitizeAllowlist(this.data.external_allowlist);
    if (typeof this.data.confirm_high_risk !== 'boolean') {
      this.data.confirm_high_risk = base.confirm_high_risk;
    }
    if (!validBashTimeoutMs(this.data.bash_timeout_ms)) {
      this.data.bash_timeout_ms = base.bash_timeout_ms;
    }
    return this.data;
  }

  save(data = this.data) {
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
    writeInternalFile(this.dir, this.path, JSON.stringify(data, null, 2));
  }

  setWorkspaceDir(dir) {
    const cfg = this.load();
    const next = clone(cfg);
    next.workspace_dir = dir;
    this.save(next);
    this.data = next;
  }

  update(patch = {}) {
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      fail('E_INVALID_ARG', 'config patch must be an object');
    }
    const cfg = this.load();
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
      } else if (typeof patch.providers !== 'object' || Array.isArray(patch.providers)) {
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
      const size = patch.font_size;
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 12 || size > 22) {
        fail('E_INVALID_ARG', 'font_size must be a number between 12 and 22');
      }
      next.font_size = size;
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
      if (typeof patch.limits !== 'object' || patch.limits === null || Array.isArray(patch.limits)) {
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
    next.workspace_dir = cfg.workspace_dir;
    this.save(next);
    this.data = next;
    return clone(next);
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
