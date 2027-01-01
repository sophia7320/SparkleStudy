import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from './errors.mjs';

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
    limits: {
      max_subagents: 4,
      max_depth: 3,
      lease_wait_ms: 30000,
      tool_output_max: 65536,
      upload_max_mb: 50,
    },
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
      const parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      this.data = { ...base, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      this.data = base;
      this.save();
      return this.data;
    }
    if (!this.data.limits || typeof this.data.limits !== 'object' || Array.isArray(this.data.limits)) {
      this.data.limits = base.limits;
    }
    if (!this.data.providers || typeof this.data.providers !== 'object' || Array.isArray(this.data.providers)) {
      this.data.providers = {};
    }
    const fontOk =
      typeof this.data.font_size === 'number' &&
      Number.isFinite(this.data.font_size) &&
      this.data.font_size >= 12 &&
      this.data.font_size <= 22;
    if (!fontOk) this.data.font_size = base.font_size;
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.path);
  }

  setWorkspaceDir(dir) {
    const cfg = this.load();
    cfg.workspace_dir = dir;
    this.save();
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
    if (patch.limits !== undefined) {
      if (typeof patch.limits !== 'object' || patch.limits === null || Array.isArray(patch.limits)) {
        fail('E_INVALID_ARG', 'limits must be an object');
      }
      next.limits = { ...next.limits, ...patch.limits };
    }
    // workspace_dir is owned by workspace.use; config.update preserves it.
    next.workspace_dir = cfg.workspace_dir;
    this.data = next;
    this.save();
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
    try {
      const parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      this.data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      this.data = {};
    }
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.path);
    fs.chmodSync(this.path, 0o600);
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
