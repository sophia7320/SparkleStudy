import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BashRunner } from './bash.mjs';
import { ConfigStore, SecretStore } from './config.mjs';
import { fail } from './errors.mjs';
import { appendEvent, queryEvents, resolveSubject } from './events.mjs';
import { buildSystemPrompt } from './prompt.mjs';
import {
  fsDelete,
  fsEdit,
  fsGrep,
  fsList,
  fsRead,
  fsWrite,
  userList,
  userRead,
} from './files.mjs';
import { GitService, cloneRepo } from './git.mjs';
import { PanelHost } from './panels.mjs';
import {
  assertInternalPath,
  mkdirInternal,
  resolveWorkspacePath,
  writeInternalFile,
} from './paths.mjs';
import { RefStore } from './refs.mjs';
import { ResourceStore } from './resources.mjs';
import { listKnowledge } from './knowledge.mjs';
import { listSkills, readSkill } from './skills.mjs';
import { assetList, assetRead, assetUpload } from './ingest.mjs';
import { fetchExternal } from '../external.mjs';

const RESERVED_ROOT_ENTRIES = new Set(['AGENTS.md', 'SOUL.md', 'preferences.md', '.git', '.sparkel']);
const SUBJECT_NAME_MAX = 64;

function validateSubjectName(raw) {
  if (typeof raw !== 'string') fail('E_INVALID_ARG', 'name must be a string');
  const name = raw.trim();
  if (name.length === 0) fail('E_INVALID_ARG', 'name must be a non-empty string');
  if (Array.from(name).length > SUBJECT_NAME_MAX) {
    fail('E_INVALID_ARG', `name must be at most ${SUBJECT_NAME_MAX} characters`);
  }
  if (/[\\/\u0000-\u001f\u007f]/.test(name)) {
    fail('E_INVALID_ARG', 'name must not contain path separators or control characters');
  }
  if (name.startsWith('.')) fail('E_INVALID_ARG', 'name must not start with "."');
  return name;
}

function subjectStructurePlaceholder(name) {
  return `# ${name} 科目结构

本文件由 AI 维护，描述「${name}」科目内的文件组织方式（笔记、资料、掌握度、面板代码等）。

（占位内容：AI 将在此基础上补充实际结构说明。）
`;
}

function expandFolderPath(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('E_INVALID_ARG', 'path must be a non-empty string');
  }
  let p = raw.trim();
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) fail('E_INVALID_ARG', 'path must be an absolute path');
  return path.resolve(p);
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function dirIsNonEmpty(dir) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return true;
  }
}

function validateCloneUrl(raw) {
  if (typeof raw !== 'string') fail('E_INVALID_ARG', 'url must be a non-empty string');
  const url = raw.trim();
  if (url.length === 0) fail('E_INVALID_ARG', 'url must be a non-empty string');
  if (url.startsWith('-')) fail('E_INVALID_ARG', 'url must not start with "-"');
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    fail('E_INVALID_ARG', 'url must not contain control characters');
  }
  return url;
}

function cloneTimeoutMs() {
  const raw = Number(process.env.SPARKEL_CLONE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 120000;
}

export class Host {
  constructor({ configDir } = {}) {
    this.config = new ConfigStore(configDir);
    this.secrets = new SecretStore(this.config.dir);
    this.root = null;
    this.resources = null;
    this.git = new GitService();
    this.panels = new PanelHost(this);
    this.refStore = new RefStore();
    this.bashRunner = new BashRunner();
    this.visionSupport = null;
    this.workspaceEpoch = 0;
    this.writerEpochs = new Map();
    this.workspaceGuards = new Set();
    this.workspaceQueue = Promise.resolve();
  }

  setModelVision(supported) {
    this.visionSupport = typeof supported === 'boolean' ? supported : null;
  }

  registerWorkspaceGuard(fn) {
    this.workspaceGuards.add(fn);
    return () => this.workspaceGuards.delete(fn);
  }

  bindWriterEpoch(writer, epoch = this.workspaceEpoch) {
    if (typeof writer === 'string' && writer) this.writerEpochs.set(writer, epoch);
  }

  unbindWriterEpoch(writer) {
    if (typeof writer === 'string' && writer) this.writerEpochs.delete(writer);
  }

  checkWriterEpoch(writer) {
    if (typeof writer !== 'string' || !writer) return;
    const bound = this.writerEpochs.get(writer);
    if (bound !== undefined && bound !== this.workspaceEpoch) {
      fail('E_CONFLICT', 'workspace changed since this run started', { writer });
    }
  }

  leaseWaitMs() {
    const raw = this.config.load().limits?.lease_wait_ms;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  }

  async init() {
    const cfg = this.config.load();
    const stored = cfg.workspace_dir;
    if (stored && isDirectory(stored)) {
      const realRoot = fs.realpathSync(stored);
      this.workspaceEpoch += 1;
      this.root = realRoot;
      this.git.setRoot(realRoot);
      this.config.setWorkspaceRoot(realRoot);
      this.resources = new ResourceStore({ root: realRoot, defaultWaitMs: this.leaseWaitMs() });
      this.resources.initCleanup();
    } else {
      this.config.setWorkspaceRoot(null);
    }
  }

  requireRoot() {
    if (!this.root || !this.resources) {
      fail('E_INVALID_ARG', 'workspace_dir is not configured');
    }
    return { root: this.root, store: this.resources };
  }

  // ---------- config / secrets ----------
  configGet() {
    return JSON.parse(JSON.stringify(this.config.load()));
  }

  configUpdate(args = {}) {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      fail('E_INVALID_ARG', 'config patch must be an object');
    }
    const { scope = 'global', ...patch } = args;
    if (scope !== 'global' && scope !== 'workspace') {
      fail('E_INVALID_ARG', 'scope must be "workspace" or "global"');
    }
    const secretUpdates = [];
    if (patch.providers && typeof patch.providers === 'object' && !Array.isArray(patch.providers)) {
      patch.providers = { ...patch.providers };
      for (const [id, raw] of Object.entries(patch.providers)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'api_key')) continue;
        const { api_key, ...rest } = raw;
        patch.providers[id] = rest;
        secretUpdates.push([id, api_key]);
      }
    }
    const updated = this.config.update(patch, { scope });
    for (const [id, key] of secretUpdates) {
      if (typeof key === 'string') this.secrets.set(id, key);
      else if (key === null) this.secrets.set(id, '');
    }
    return updated;
  }

  secretSet(args = {}) {
    const provider = typeof args.provider === 'string' ? args.provider.trim() : '';
    if (!provider) fail('E_INVALID_ARG', 'provider must be a non-empty string');
    if (typeof args.api_key !== 'string' || args.api_key.length === 0) {
      fail('E_INVALID_ARG', 'api_key must be a non-empty string');
    }
    this.secrets.set(provider, args.api_key);
    return { provider, stored: true };
  }

  // ---------- events ----------
  eventAppend(args = {}) {
    this.checkWriterEpoch(args?.writer);
    const { root } = this.requireRoot();
    const subject = resolveSubject(root, args.subject);
    if (typeof args.kind !== 'string' || args.kind.trim().length === 0) {
      fail('E_INVALID_ARG', 'kind must be a non-empty string');
    }
    const payload = args.payload === undefined ? {} : args.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      fail('E_INVALID_ARG', 'payload must be an object');
    }
    const maxBytes = this.config.load().events_max_bytes;
    const entry = appendEvent(root, subject, args.kind, payload, { actor: 'ai', source: 'ai', maxBytes });
    return { id: entry.id, ts: entry.ts };
  }

  eventQuery(args = {}) {
    const { root } = this.requireRoot();
    return { events: queryEvents(root, args) };
  }

  appendHostEvent(subject, kind, payload, options) {
    const { root } = this.requireRoot();
    const maxBytes = this.config.load().events_max_bytes;
    return appendEvent(root, subject, kind, payload, { ...options, maxBytes });
  }

  buildSystemPrompt(rawSubject, conversationId = null) {
    const { root } = this.requireRoot();
    const { prompt_max_file_chars: maxFileChars } = this.config.load();
    const refs = conversationId === null || conversationId === undefined ? [] : this.refStore.promptGrants(conversationId);
    return buildSystemPrompt(root, rawSubject, { maxFileChars, refs });
  }

  // ---------- read-only external folder references ----------
  refGrant(args = {}) {
    const { root } = this.requireRoot();
    const { grant, created, conversation_id } = this.refStore.grant(args);
    if (created) {
      appendEvent(
        root,
        null,
        'system.ref_grant',
        { conversation_id, ref_id: grant.ref_id, name: grant.name, path: grant.path },
        { actor: 'user', source: 'host', maxBytes: this.config.load().events_max_bytes },
      );
    }
    return grant;
  }

  refListGrants(args = {}) {
    return this.refStore.listGrants(args);
  }

  refRevoke(args = {}) {
    const { root } = this.requireRoot();
    const removed = this.refStore.revoke(args);
    appendEvent(
      root,
      null,
      'system.ref_revoke',
      { conversation_id: removed.conversation_id, ref_id: removed.ref_id, path: removed.path },
      { actor: 'user', source: 'host', maxBytes: this.config.load().events_max_bytes },
    );
    return {
      revoked: true,
      conversation_id: removed.conversation_id,
      ref_id: removed.ref_id,
      path: removed.path,
    };
  }

  refDirList(args = {}) {
    return this.refStore.listDir(args);
  }

  async refRead(args = {}) {
    return this.refStore.read(args, {
      vision: this.visionSupport,
      cacheDir: path.join(this.config.dir, 'ref-extracts'),
      cacheRoot: this.config.dir,
    });
  }

  clearConversationRefs(conversationId) {
    this.refStore.clearConversation(conversationId);
  }

  clearAllRefs() {
    this.refStore.clearAll();
  }

  // ---------- workspace ----------
  workspaceGet() {
    const stored = this.config.load().workspace_dir ?? null;
    return {
      workspace_dir: this.root,
      configured: Boolean(this.root),
      stored,
    };
  }

  workspaceInspect(args = {}) {
    const target = expandFolderPath(args.path);
    const exists = fs.existsSync(target);
    if (!exists) {
      return { path: target, exists: false, is_dir: false, non_empty: false, is_git_repo: false };
    }
    const isDir = isDirectory(target);
    return {
      path: target,
      exists: true,
      is_dir: isDir,
      non_empty: isDir ? dirIsNonEmpty(target) : false,
      is_git_repo: isDir && fs.existsSync(path.join(target, '.git')),
    };
  }

  workspaceUse(args = {}) {
    const run = this.workspaceQueue.then(
      () => this._workspaceUse(args),
      () => this._workspaceUse(args),
    );
    this.workspaceQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  workspaceClone(args = {}) {
    const run = this.workspaceQueue.then(
      () => this._workspaceClone(args),
      () => this._workspaceClone(args),
    );
    this.workspaceQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _workspaceClone(args = {}) {
    const url = validateCloneUrl(args.url);
    const target = expandFolderPath(args.dest);
    let dest = target;
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) {
        fail('E_PATH_OUTSIDE', 'clone destination must not be a symbolic link', { path: target });
      }
      if (!st.isDirectory()) {
        fail('E_INVALID_ARG', 'clone destination exists and is not a directory', { path: target });
      }
      if (dirIsNonEmpty(target)) {
        fail('E_CONFLICT', 'clone destination is not empty', {
          path: target,
          exists: true,
          is_dir: true,
          non_empty: true,
          is_git_repo: fs.existsSync(path.join(target, '.git')),
        });
      }
      dest = fs.realpathSync(target);
    } else {
      const parent = path.dirname(target);
      fs.mkdirSync(parent, { recursive: true });
      dest = path.join(fs.realpathSync(parent), path.basename(target));
    }
    const created = !fs.existsSync(dest);
    const timeoutMs = cloneTimeoutMs();
    const res = await cloneRepo(url, dest, { timeoutMs });
    if (!res.ok) {
      if (created) {
        try {
          fs.rmSync(dest, { recursive: true, force: true });
        } catch {
          // best-effort cleanup of a dest we created
        }
      }
      const stderr =
        res.spawnError ||
        res.stderr.trim() ||
        (res.timedOut ? `git clone timed out after ${timeoutMs}ms` : 'git clone failed');
      fail('E_GIT', res.timedOut ? 'git clone timed out' : 'git clone failed', {
        action: 'clone',
        code: res.code,
        signal: res.signal,
        timed_out: res.timedOut,
        stderr: stderr.slice(0, 2000),
      });
    }
    // Reuse the safe switch path: guards abort active runs before the atomic swap.
    const switched = await this._workspaceUse({ path: dest, confirm: true });
    return { ...switched, clone: { url } };
  }

  async _workspaceUse(args = {}) {
    const target = expandFolderPath(args.path);
    const exists = fs.existsSync(target);
    let nonEmpty = false;
    let created = false;
    let realRoot = null;
    let gitInfo = null;
    let nextResources = null;
    let hadGit = true;
    let gitPrepared = false;
    try {
      if (exists) {
        if (!isDirectory(target)) fail('E_INVALID_ARG', 'path exists and is not a directory', { path: target });
        nonEmpty = dirIsNonEmpty(target);
        if (nonEmpty && args.confirm !== true) {
          fail('E_CONFIRM_REQUIRED', 'directory is not empty; confirmation required', {
            path: target,
            non_empty: true,
            is_git_repo: fs.existsSync(path.join(target, '.git')),
          });
        }
      } else {
        fs.mkdirSync(target, { recursive: true });
        created = true;
      }
      realRoot = fs.realpathSync(target);
      // Reject symlinked reserved entries before preparing git or switching roots.
      assertInternalPath(realRoot, path.join(realRoot, '.sparkel'), {
        allowMissing: true,
        expect: 'dir',
      });
      const preIgnore = assertInternalPath(realRoot, path.join(realRoot, '.gitignore'), {
        allowMissing: true,
      });
      if (preIgnore.exists && !preIgnore.stat.isFile()) {
        fail('E_PATH_OUTSIDE', '.gitignore must be a regular file', { path: '.gitignore' });
      }
      let preGit = null;
      try {
        preGit = fs.lstatSync(path.join(realRoot, '.git'));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (preGit?.isSymbolicLink()) {
        fail('E_PATH_OUTSIDE', 'workspace .git must not be a symbolic link', { path: '.git' });
      }
      hadGit = Boolean(preGit);
      // Prepare git on the target without touching active state.
      const nextGit = new GitService();
      gitPrepared = true;
      gitInfo = await nextGit.initRepo(realRoot);
      // Abort active runs/subagents/approvals before touching active state.
      for (const guard of [...this.workspaceGuards]) {
        await guard({ path: realRoot });
      }
      nextResources = new ResourceStore({ root: realRoot, defaultWaitMs: this.leaseWaitMs() });
      const cleanup = nextResources.initCleanup();
      const prev = {
        root: this.root,
        resources: this.resources,
        git: this.git,
        epoch: this.workspaceEpoch,
      };
      // Switch in one synchronous turn with the config persist; roll back both on persist failure.
      this.workspaceEpoch += 1;
      this.root = realRoot;
      this.git = nextGit;
      this.resources = nextResources;
      try {
        this.config.setWorkspaceDir(realRoot);
        const nextWaitMs = this.leaseWaitMs();
        if (typeof nextWaitMs === 'number') nextResources.defaultWaitMs = nextWaitMs;
      } catch (e) {
        this.root = prev.root;
        this.resources = prev.resources;
        this.git = prev.git;
        this.workspaceEpoch = prev.epoch;
        throw e;
      }
      nextResources = null;
      try {
        prev.resources?.shutdown();
      } catch {
        // old store cleanup is best-effort after the switch committed
      }
      try {
        this.bashRunner.shutdown();
      } catch {
        // best-effort
      }
      try {
        this.panels.reset();
      } catch {
        // best-effort
      }
      return {
        workspace_dir: realRoot,
        created,
        non_empty: nonEmpty,
        git: { reused: gitInfo.reused, initialized: gitInfo.initialized },
        gitignore: { created: gitInfo.gitignore_created },
        exclude: { updated: gitInfo.exclude_updated },
        cleanup,
      };
    } catch (e) {
      nextResources?.shutdown();
      if (realRoot) {
        if (gitInfo?.gitignore_created) {
          try {
            fs.unlinkSync(path.join(realRoot, '.gitignore'));
          } catch {
            // best-effort rollback
          }
        }
        if (
          gitInfo?.initialized ||
          (gitPrepared && !hadGit && fs.existsSync(path.join(realRoot, '.git')))
        ) {
          try {
            fs.rmSync(path.join(realRoot, '.git'), { recursive: true, force: true });
          } catch {
            // best-effort rollback
          }
        }
      }
      if (created) {
        try {
          fs.rmSync(realRoot ?? target, { recursive: true, force: true });
        } catch {
          // best-effort rollback
        }
      }
      throw e;
    }
  }

  // ---------- subjects ----------
  createSubject(args = {}) {
    this.checkWriterEpoch(args?.writer);
    const { root } = this.requireRoot();
    const name = validateSubjectName(args.name);
    if (RESERVED_ROOT_ENTRIES.has(name)) {
      fail('E_CONFLICT', `top-level entry already exists: ${name}`, { name });
    }
    const dir = path.join(root, name);
    try {
      fs.lstatSync(dir);
      fail('E_CONFLICT', `top-level entry already exists: ${name}`, { name });
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    mkdirInternal(root, dir);
    const structurePath = path.join(dir, 'STRUCTURE.md');
    try {
      writeInternalFile(root, structurePath, subjectStructurePlaceholder(name));
    } catch (e) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // best-effort rollback of the just-created directory
      }
      throw e;
    }
    const actor = typeof args?.writer === 'string' && args.writer ? 'ai' : 'user';
    const maxBytes = this.config.load().events_max_bytes;
    appendEvent(root, null, 'system.subject_create', { name }, { actor, source: 'host', maxBytes });
    return { subject: name, structure_path: `${name}/STRUCTURE.md` };
  }

  // ---------- fs tools ----------
  fsRead(args) {
    return fsRead(this, args);
  }
  async fsWrite(args, options) {
    this.checkWriterEpoch(args?.writer);
    const result = await fsWrite(this, args, options);
    this.recordFsChange(args, result);
    return result;
  }
  async fsEdit(args, options) {
    this.checkWriterEpoch(args?.writer);
    const result = await fsEdit(this, args, options);
    this.recordFsChange(args, result, result.applied);
    return result;
  }

  recordFsChange(args, result, applied) {
    const { root } = this.requireRoot();
    const { rel } = resolveWorkspacePath(root, args.path);
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : null;
    const actor = writer ? 'ai' : 'user';
    let kind = 'system.save';
    let subject = null;
    if (rel === 'preferences.md') kind = 'system.preference_edit';
    else if (rel === 'AGENTS.md' || rel === 'SOUL.md') kind = 'system.root_file_edit';
    else if (rel.includes('/')) subject = rel.split('/')[0];
    const payload = { path: rel, version: result.version, actor };
    if (writer) payload.writer = writer;
    if (applied !== undefined) payload.applied = applied;
    const maxBytes = this.config.load().events_max_bytes;
    appendEvent(root, subject, kind, payload, { actor, source: 'host', maxBytes });
  }
  fsGrep(args) {
    return fsGrep(this, args);
  }
  fsList(args) {
    return fsList(this, args);
  }
  userList(args) {
    return userList(this, args);
  }
  userRead(args) {
    return userRead(this, args);
  }
  async fsDelete(args, options) {
    this.checkWriterEpoch(args?.writer);
    const result = await fsDelete(this, args, options);
    const { root } = this.requireRoot();
    const { rel } = resolveWorkspacePath(root, args.path);
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : null;
    const actor = writer ? 'ai' : 'user';
    const subject = rel.includes('/') ? rel.split('/')[0] : null;
    const payload = { path: rel, version: result.version, actor, deleted: true };
    if (writer) payload.writer = writer;
    const maxBytes = this.config.load().events_max_bytes;
    appendEvent(root, subject, 'system.save', payload, { actor, source: 'host', maxBytes });
    return result;
  }

  // ---------- resource tools ----------
  async resLock(args = {}, options = {}) {
    const { root, store } = this.requireRoot();
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : 'ai';
    this.checkWriterEpoch(writer);
    const { rel } = resolveWorkspacePath(root, args.path);
    const lease = await store.acquire(rel, {
      writer,
      waitMs: args.wait_ms,
      signal: options?.signal,
    });
    return { lease_id: lease.lease_id, expires_at: lease.expires_at };
  }

  async resRenew(args = {}) {
    const { store } = this.requireRoot();
    if (typeof args.lease_id !== 'string' || args.lease_id.length === 0) {
      fail('E_INVALID_ARG', 'lease_id must be a non-empty string');
    }
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : '';
    if (!writer) fail('E_INVALID_ARG', 'writer is required for lease operations');
    this.checkWriterEpoch(writer);
    return store.renew(args.lease_id, { writer });
  }

  async resRelease(args = {}) {
    const { store } = this.requireRoot();
    if (typeof args.lease_id !== 'string' || args.lease_id.length === 0) {
      fail('E_INVALID_ARG', 'lease_id must be a non-empty string');
    }
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : '';
    if (!writer) fail('E_INVALID_ARG', 'writer is required for lease operations');
    this.checkWriterEpoch(writer);
    return store.release(args.lease_id, { writer });
  }

  resStatus(args = {}) {
    const { root, store } = this.requireRoot();
    const writer = typeof args.writer === 'string' && args.writer ? args.writer : '';
    if (!writer) fail('E_INVALID_ARG', 'writer is required for lease status');
    if (args.path !== undefined && args.path !== null) {
      const { rel } = resolveWorkspacePath(root, args.path);
      const status = store.status(rel);
      if (status.writing && status.writing.writer !== writer) {
        return { ...status, writing: null, writer: null };
      }
      return status;
    }
    return {
      path: null,
      version: null,
      writing: null,
      writer: null,
      updated_at: null,
      leases: store.listLeases({ writer }),
    };
  }

  releaseByOwner(owner) {
    if (!this.resources || !owner) return { released: 0 };
    return this.resources.releaseByOwner(owner);
  }

  // ---------- knowledge ----------
  knowledgeList(args) {
    const { root } = this.requireRoot();
    return listKnowledge(root, args ?? {});
  }

  // ---------- built-in skill tools (read-only) ----------
  skillList() {
    return { skills: listSkills() };
  }
  skillRead(args = {}) {
    return readSkill(args.name);
  }

  // ---------- asset tools ----------
  assetUpload(args) {
    this.checkWriterEpoch(args?.writer);
    return assetUpload(this, args);
  }
  assetList(args) {
    return assetList(this, args);
  }
  assetRead(args) {
    return assetRead(this, args);
  }

  // ---------- panel tools ----------
  panelList() {
    return this.panels.list();
  }
  panelGet(args) {
    return this.panels.get(args ?? {});
  }
  panelEdit(args) {
    this.checkWriterEpoch(args?.writer);
    return this.panels.edit(args ?? {});
  }
  panelSave(args, options) {
    this.checkWriterEpoch(args?.writer);
    return this.panels.save(args ?? {}, options);
  }
  panelReload(args) {
    return this.panels.reload(args ?? {});
  }
  panelRender(args) {
    return this.panels.render(args ?? {});
  }
  panelTheme(args) {
    return this.panels.setTheme(args ?? {});
  }
  panelBridge(args) {
    return this.panels.bridge(args ?? {});
  }
  async externalFetch(args = {}) {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      fail('E_INVALID_ARG', 'params must be an object');
    }
    const cfg = this.config.load();
    const allowlist = Array.isArray(cfg.external_allowlist) ? cfg.external_allowlist : [];
    return fetchExternal(args.url, { allowlist });
  }
  panelEvents() {
    return this.panels.events();
  }
  panelCapture(args) {
    return this.panels.capture(args ?? {});
  }
  panelCaptureReply(args) {
    return this.panels.captureReply(args ?? {});
  }

  // ---------- bash tool ----------
  bash(args = {}, { signal } = {}) {
    const { root } = this.requireRoot();
    const { bash_timeout_ms: defaultTimeoutMs } = this.config.load();
    return this.bashRunner.run(args, { root, defaultTimeoutMs, signal });
  }

  cancelBash() {
    this.bashRunner.shutdown();
  }

  // ---------- git tools ----------
  gitStatus(args = {}) {
    return this.git.status(() => this.checkWriterEpoch(args?.writer));
  }
  gitDiff(args) {
    return this.git.diff({ ...(args ?? {}), guard: () => this.checkWriterEpoch(args?.writer) });
  }
  gitLog(args) {
    return this.git.log({ ...(args ?? {}), guard: () => this.checkWriterEpoch(args?.writer) });
  }
  gitCommit(args) {
    return this.git.commit({ ...(args ?? {}), guard: () => this.checkWriterEpoch(args?.writer) });
  }

  shutdown() {
    this.bashRunner.shutdown();
    this.panels.shutdown();
    this.resources?.shutdown();
    this.resources = null;
    this.refStore.clearAll();
    this.writerEpochs.clear();
    this.workspaceGuards.clear();
    this.config.setWorkspaceRoot(null);
    this.root = null;
  }
}
