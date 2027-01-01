import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import {
  Harness,
  LiveDoc,
  createRegistry,
  defineExtension,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AppError, fail } from '../host/errors.mjs';
import { resolveSubject } from '../host/events.mjs';
import {
  mkdirInternal,
  readInternalFile,
  writeInternalFile,
} from '../host/paths.mjs';
import { resolveChatSetup } from './chat-provider.mjs';
import { EventNormalizer, messageBlocks } from './poc-session.mjs';
import { createWorkspaceTools, createChatRenameTool } from './tools.mjs';
import { createApprovalGate, DEFAULT_APPROVAL_TIMEOUT_MS } from './approvals.mjs';
import {
  SubagentAnchorTask,
  createSubagentManager,
  createSubagentTools,
} from './subagents.mjs';

const RUN_START_TIMEOUT_MS = 15000;
const TITLE_MAX_CHARS = 80;
const AUTO_NAME_PROMPT_PREFIX = '你是会话标题生成器。';
const DEFAULT_TITLE_PATTERN = /^(?:默认会话|会话 \d+)$/;
const TITLE_SOURCES = new Set(['default', 'auto', 'agent', 'user']);

export function cleanAutoTitle(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r?\n+/g, ' ').trim();
  text = text.replace(/^(?:会话标题|标题|title)\s*[:：]\s*/i, '');
  for (let i = 0; i < 4; i += 1) {
    const before = text;
    text = text.trim();
    text = text.replace(/^[\s"'\u0060“”‘’「」『』《》【】\[\]()<>]+|[\s"'\u0060“”‘’「」『』《》【】\[\]()<>]+$/g, '');
    text = text.replace(/[。.!！?？；;，,、]+$/g, '').trim();
    if (text === before) break;
  }
  return Array.from(text).slice(0, TITLE_MAX_CHARS).join('').trim();
}

function titleSourceOf(record) {
  const source = record?.title_source;
  return TITLE_SOURCES.has(source) ? source : 'default';
}

function isDefaultTitle(title) {
  return DEFAULT_TITLE_PATTERN.test(String(title ?? '').trim());
}

function summarizeText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
    .trim();
}

function subjectKey(subject) {
  return subject ?? '.';
}

function defaultMeta() {
  return { schema_version: 1, subjects: {} };
}

function normalizeKnowledgeArg(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('E_INVALID_ARG', 'knowledge must be an object with id and statement');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) fail('E_INVALID_ARG', 'knowledge.id must be a non-empty string');
  if (typeof raw.statement !== 'string' || raw.statement.trim().length === 0) {
    fail('E_INVALID_ARG', 'knowledge.statement must be a non-empty string');
  }
  return { id, statement: raw.statement };
}

function publicKnowledge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || typeof raw.statement !== 'string' || raw.statement.trim().length === 0) return null;
  return { id, statement: raw.statement };
}

export async function openChatSession({ workspaceRoot, host, onEvent, onReport } = {}) {
  if (!workspaceRoot) throw new Error('openChatSession requires workspaceRoot');
  if (!host) throw new Error('openChatSession requires host');

  const dataDir = path.join(workspaceRoot, '.sparkel');
  const sessionsDir = path.join(dataDir, 'sessions');
  const metaFile = path.join(dataDir, 'chat-sessions.json');
  mkdirInternal(workspaceRoot, dataDir);
  mkdirInternal(workspaceRoot, sessionsDir);
  const nowIso = () => new Date().toISOString();

  let metaRaw = null;
  try {
    metaRaw = readInternalFile(workspaceRoot, metaFile);
  } catch (e) {
    if (e.code !== 'E_NOT_FOUND') throw e;
  }
  const metaExisted = metaRaw !== null;
  let meta = defaultMeta();
  if (metaExisted) {
    try {
      const parsed = JSON.parse(metaRaw);
      if (parsed && typeof parsed === 'object' && parsed.subjects && typeof parsed.subjects === 'object') {
        meta = { schema_version: 1, subjects: parsed.subjects };
      }
      if (meta && meta.subjects && typeof meta.subjects === 'object') {
        for (const bucket of Object.values(meta.subjects)) {
          if (!bucket || !Array.isArray(bucket.conversations)) continue;
          for (const record of bucket.conversations) {
            if (record && typeof record === 'object' && !TITLE_SOURCES.has(record.title_source)) {
              record.title_source = 'default';
            }
          }
        }
      }
    } catch {
      meta = defaultMeta();
    }
  }
  let metaDirty = false;

  function saveMeta() {
    if (!metaDirty) return;
    writeInternalFile(workspaceRoot, metaFile, JSON.stringify(meta, null, 2));
    metaDirty = false;
  }

  let currentModels = createModels();
  let currentModel = null;
  const modelRef = { provider: '', modelId: '' };

  const initial = await resolveChatSetup({
    config: host.config.load(),
    secrets: host.secrets,
    env: process.env,
  });
  currentModels = initial.models;
  currentModel = initial.model;
  modelRef.provider = initial.provider;
  modelRef.modelId = initial.modelId;
  host.setModelVision?.(Array.isArray(initial.model?.input) ? initial.model.input.includes('image') : false);

  const info = { provider: initial.provider, modelId: initial.modelId, mode: initial.mode };

  function getBucket(subject, create = true) {
    const key = subjectKey(subject);
    let bucket = meta.subjects[key];
    if (!bucket || typeof bucket !== 'object' || !Array.isArray(bucket.conversations)) {
      if (!create) return null;
      bucket = { active_conversation_id: null, conversations: [] };
      meta.subjects[key] = bucket;
      metaDirty = true;
    }
    return bucket;
  }

  function findRecord(conversationId) {
    if (conversationId === undefined || conversationId === null || conversationId === '') return null;
    const id = String(conversationId);
    for (const [key, bucket] of Object.entries(meta.subjects)) {
      if (!bucket || !Array.isArray(bucket.conversations)) continue;
      const index = bucket.conversations.findIndex((c) => String(c.conversation_id) === id);
      if (index >= 0) {
        return {
          subject: key === '.' ? null : key,
          bucket,
          record: bucket.conversations[index],
          index,
        };
      }
    }
    return null;
  }

  function subjectOfConversation(conversationId) {
    const found = findRecord(conversationId);
    return found ? found.subject : null;
  }

  function resolveSubjectArg(args = {}) {
    const raw = args?.subject;
    if (raw === undefined || raw === null || raw === '') return null;
    const { root: workspaceRoot } = host.requireRoot();
    return resolveSubject(workspaceRoot, raw);
  }

  function emitSessionRenamed(found, source) {
    onEvent?.({
      type: 'chat.session.renamed',
      ts: Date.now(),
      conversation_id: found.record.conversation_id,
      subject: found.subject ?? null,
      title: found.record.title,
      title_source: source,
    });
  }

  function validateTitle(raw) {
    const title = typeof raw === 'string' ? raw.trim() : '';
    if (!title) fail('E_INVALID_ARG', 'title must be a non-empty string');
    if (title.length > TITLE_MAX_CHARS) fail('E_INVALID_ARG', `title must be at most ${TITLE_MAX_CHARS} characters`);
    return title;
  }

  function applyRename(conversationId, rawTitle, source) {
    const found = findRecord(conversationId);
    if (!found) fail('E_NOT_FOUND', 'conversation not found', { conversation_id: conversationId ?? null });
    const title = validateTitle(rawTitle);
    found.record.title = title;
    found.record.title_source = source;
    found.record.updated_at = nowIso();
    metaDirty = true;
    saveMeta();
    emitSessionRenamed(found, source);
    return { found, title };
  }

  function conversationExcerpt(st) {
    const entries = [...(st.latestView?.entries ?? [])].sort((a, b) => a.id - b.id);
    let startIndex = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.kind === 'pi.reset') {
        startIndex = i + 1;
        break;
      }
    }
    const parts = [];
    let hasUser = false;
    let hasAssistant = false;
    for (const entry of entries.slice(startIndex)) {
      const msg = entry?.model?.[0];
      if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
      const text = summarizeText(messageBlocks(msg));
      if (!text) continue;
      if (msg.role === 'user') hasUser = true;
      else hasAssistant = true;
      const label = msg.role === 'user' ? '用户' : '助手';
      parts.push(`${label}：${text.slice(0, 800)}`);
    }
    if (!hasUser || !hasAssistant) return null;
    return { text: parts.slice(-4).join('\n'), hasUser, hasAssistant };
  }

  async function maybeAutoName(st) {
    if (closed.value) return;
    const found = findRecord(st.id);
    if (!found) return;
    const record = found.record;
    if (titleSourceOf(record) !== 'default' || !isDefaultTitle(record.title)) return;
    if (record.title_attempted === true) return;
    const excerpt = conversationExcerpt(st);
    if (!excerpt) return;
    if (!currentModel || !currentModels) return;
    record.title_attempted = true;
    metaDirty = true;
    saveMeta();
    let raw;
    try {
      const response = await currentModels.completeSimple(currentModel, {
        messages: [
          {
            role: 'user',
            content: `${AUTO_NAME_PROMPT_PREFIX}\n根据下面的对话生成一个简短标题：不超过 20 字，只输出标题本身，不要引号、书名号、标点、前缀或解释。\n\n${excerpt.text}`,
            timestamp: Date.now(),
          },
        ],
      });
      raw = summarizeText(response?.content);
    } catch {
      return;
    }
    const title = cleanAutoTitle(raw);
    if (!title || closed.value) return;
    const again = findRecord(st.id);
    if (!again) return;
    if (titleSourceOf(again.record) !== 'default' || !isDefaultTitle(again.record.title)) return;
    again.record.title = title;
    again.record.title_source = 'auto';
    again.record.updated_at = nowIso();
    metaDirty = true;
    saveMeta();
    emitSessionRenamed(again, 'auto');
  }

  function appendChatMessage(subject, role, summary, messageId, runId, conversationId) {
    try {
      host.appendHostEvent(
        subject,
        'chat.message',
        {
          role,
          summary: summary.slice(0, 200),
          message_id: messageId ?? null,
          run_id: runId ?? null,
          conversation_id: conversationId ?? null,
        },
        { actor: role === 'user' ? 'user' : 'ai', source: 'chat' },
      );
    } catch {
      // chat run must not break if event logging fails
    }
  }

  const states = new Map();
  const attaches = new Map();
  const stateKey = (id) => String(id);
  const getState = (id) =>
    id === undefined || id === null ? undefined : states.get(stateKey(id));
  const rawApprovalTimeout = Number(process.env.SPARKEL_APPROVAL_TIMEOUT_MS);
  const approvals = createApprovalGate({
    timeoutMs:
      Number.isFinite(rawApprovalTimeout) && rawApprovalTimeout > 0
        ? rawApprovalTimeout
        : DEFAULT_APPROVAL_TIMEOUT_MS,
    onEvent: (event) => {
      const st = getState(event.conversation_id);
      onEvent?.({
        ...event,
        ...(st?.subject ? { subject: st.subject } : {}),
      });
    },
  });

  const subagentEvents = (event) => {
    const conversationId = event?.conversation_id ?? event?.parent_conversation_id ?? null;
    const subject = conversationId ? subjectOfConversation(conversationId) : null;
    onEvent?.({
      ...event,
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(subject ? { subject } : {}),
    });
  };

  const subagents = createSubagentManager({
    host,
    limits: host.config?.load?.().limits ?? {},
    onEvent: subagentEvents,
  });
  const getRunWriter = (conversationId) => getState(conversationId)?.currentRunId ?? null;
  const tools = createWorkspaceTools(host, {
    subagents,
    model: () => currentModel,
    approvals,
    getRunWriter,
  });
  tools.push(...createSubagentTools(subagents));
  tools.push(
    createChatRenameTool({
      subagents,
      renameConversation: async ({ conversation_id, title }) => {
        const { title: saved } = applyRename(conversation_id, title, 'agent');
        return { conversation_id, title: saved, title_source: 'agent' };
      },
    }),
  );
  const chatExtension = defineExtension({
    name: 'sparkel-chat-tools',
    tools,
    tasks: [SubagentAnchorTask],
  });
  const registry = createRegistry();
  registry.install(chatExtension);

  const storage = await openNodeJsonlStorage(sessionsDir, BACKGROUND_CONTEXT, { fsync: true });
  const harness = await Harness.open(
    storage,
    {
      models: () => currentModels,
      registry,
      settings: {
        progress: { partialIntervalMs: 20, outputIntervalMs: 20, persistWithinMs: 100 },
        afterFailedRun: 'keep',
      },
      onReport:
        onReport ??
        ((report) => {
          if (process.env.SPARKEL_DEBUG) {
            process.stderr.write(`[chat][report] ${JSON.stringify({ kind: report?.kind })}\n`);
          }
        }),
    },
    BACKGROUND_CONTEXT,
  );

  function agentChange() {
    return {
      model: { provider: modelRef.provider, modelId: modelRef.modelId },
      thinkingLevel: host.config.load().thinking_level,
      extensions: [chatExtension],
      tools,
      maxTurns: 50,
    };
  }

  const root = await harness.root(BACKGROUND_CONTEXT, { agent: agentChange() });
  const rootAgent = await root.agent(BACKGROUND_CONTEXT);
  const rootThinkingLevel = host.config.load().thinking_level;
  if (
    rootAgent.model?.provider !== modelRef.provider ||
    rootAgent.model?.modelId !== modelRef.modelId ||
    rootAgent.thinkingLevel !== rootThinkingLevel
  ) {
    await root.configure(
      { model: { provider: modelRef.provider, modelId: modelRef.modelId }, thinkingLevel: rootThinkingLevel },
      BACKGROUND_CONTEXT,
    );
  }

  if (!metaExisted) {
    const bucket = getBucket(null, true);
    const now = nowIso();
    bucket.conversations.push({
      conversation_id: root.id,
      title: '默认会话',
      title_source: 'default',
      created_at: now,
      updated_at: now,
    });
    bucket.active_conversation_id = root.id;
    metaDirty = true;
    saveMeta();
  }

  const watches = new Set();
  const closed = { value: false };

  function handleNormalized(st, event) {
    const base = {
      ...event,
      conversation_id: st.id,
      ...(st.subject ? { subject: st.subject } : {}),
    };
    if (event.type === 'run.started') {
      st.busy = true;
      st.currentRunId = event.run_id;
      host.bindWriterEpoch?.(event.run_id, st.pendingEpoch ?? host.workspaceEpoch);
      st.pendingEpoch = null;
      onEvent?.(base);
      while (st.pendingUserEvents.length > 0) {
        const pending = st.pendingUserEvents.shift();
        onEvent?.({ ...pending, run_id: st.currentRunId });
      }
      while (st.pendingUserMessages.length > 0) {
        const pending = st.pendingUserMessages.shift();
        appendChatMessage(pending.subject, 'user', pending.summary, pending.message_id, st.currentRunId, st.id);
      }
      const waiter = st.startWaiter;
      st.startWaiter = null;
      if (waiter) waiter.resolve(base);
      return;
    }
    if (event.type === 'message.completed' && event.role === 'user') {
      if (!event.run_id) {
        st.pendingUserEvents.push(base);
        return;
      }
      onEvent?.(base);
      return;
    }
    if (event.type === 'message.completed' && event.role === 'assistant') {
      const summary = summarizeText(event.blocks);
      if (summary.length > 0) {
        appendChatMessage(st.subject, 'assistant', summary, event.message_id, event.run_id ?? st.currentRunId, st.id);
      }
      onEvent?.(base);
      return;
    }
    if (event.type === 'run.ended') {
      const runId = event.run_id ?? st.currentRunId;
      if (st.currentRunId) host.unbindWriterEpoch?.(st.currentRunId);
      if (runId && runId !== st.currentRunId) host.unbindWriterEpoch?.(runId);
      approvals.cancelForRun(st.currentRunId ?? runId, 'run_ended');
      while (st.pendingUserEvents.length > 0) {
        const pending = st.pendingUserEvents.shift();
        onEvent?.({ ...pending, run_id: runId });
      }
      while (st.pendingUserMessages.length > 0) {
        const pending = st.pendingUserMessages.shift();
        appendChatMessage(pending.subject, 'user', pending.summary, pending.message_id, runId, st.id);
      }
      onEvent?.(base);
      st.currentRunId = null;
      st.busy = false;
      const waiter = st.startWaiter;
      st.startWaiter = null;
      if (waiter) {
        waiter.reject(
          new AppError('E_CONFLICT', 'chat run ended before the new run started', { run_id: runId }),
        );
      }
      if ((event.status ?? 'completed') === 'completed') {
        void maybeAutoName(st).catch(() => {});
      }
      return;
    }
    onEvent?.(base);
  }

  async function attachState(subject, record) {
    const id = record.conversation_id;
    const existing = getState(id);
    if (existing) return existing;
    const key = stateKey(id);
    const pending = attaches.get(key);
    if (pending) return pending;
    const task = (async () => {
      const handle = await harness.conversation(id, BACKGROUND_CONTEXT);
      if (!handle) {
        fail('E_NOT_FOUND', 'conversation not found', { conversation_id: id });
      }
      const st = {
        id,
        subject,
        record,
        handle,
        watch: null,
        normalizer: null,
        latestView: null,
        busy: false,
        currentRunId: null,
        pendingEpoch: null,
        pendingUserEvents: [],
        pendingUserMessages: [],
        startWaiter: null,
      };
      const normalizer = new EventNormalizer({
        info,
        onEvent: (event) => handleNormalized(st, event),
        emitUsers: true,
        onUserMessage: ({ message_id, text }) => {
          const summary = text ?? '';
          if (st.currentRunId !== null) {
            appendChatMessage(st.subject, 'user', summary, message_id, st.currentRunId, st.id);
          } else {
            st.pendingUserMessages.push({ subject: st.subject, summary, message_id });
          }
        },
      });
      st.normalizer = normalizer;
      const watch = await handle.watch(BACKGROUND_CONTEXT, { min: 50, max: 200 });
      st.watch = watch;
      st.latestView = watch.value;
      watches.add(watch);
      states.set(stateKey(st.id), st);
      normalizer.attach(watch.value);
      watch.start(async (call) => {
        if (call.kind === 'value') {
          st.latestView = call.value;
          normalizer.handle(call.value);
        }
      });
      return st;
    })();
    attaches.set(key, task);
    try {
      return await task;
    } finally {
      if (attaches.get(key) === task) attaches.delete(key);
    }
  }

  subagents.attach(harness, modelRef, {
    rootConversationId: root.id,
    currentRunId: () => getRunWriter(root.id),
    resolveRunId: getRunWriter,
  });
  harness.resume();

  async function createConversationFor(subject, bucket, knowledge = null) {
    const created = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: agentChange(),
      },
      BACKGROUND_CONTEXT,
    );
    const now = nowIso();
    const record = {
      conversation_id: created.id,
      title: `会话 ${bucket.conversations.length + 1}`,
      title_source: 'default',
      created_at: now,
      updated_at: now,
      ...(knowledge ? { knowledge } : {}),
    };
    bucket.conversations.push(record);
    bucket.active_conversation_id = record.conversation_id;
    metaDirty = true;
    saveMeta();
    return record;
  }

  async function ensureBucket(subject) {
    const bucket = getBucket(subject, true);
    if (bucket.conversations.length === 0) {
      await createConversationFor(subject, bucket);
    }
    if (!bucket.conversations.some((c) => c.conversation_id === bucket.active_conversation_id)) {
      bucket.active_conversation_id = bucket.conversations[bucket.conversations.length - 1].conversation_id;
      metaDirty = true;
      saveMeta();
    }
    return bucket;
  }

  async function resolveState(args = {}) {
    const rawSubject = args?.subject;
    const explicitSubject = rawSubject !== undefined && rawSubject !== null && rawSubject !== '';
    const subject = explicitSubject ? resolveSubjectArg(args) : null;
    if (args.conversation_id !== undefined && args.conversation_id !== null && args.conversation_id !== '') {
      const found = findRecord(args.conversation_id);
      if (!found) {
        fail('E_NOT_FOUND', 'conversation not found', { conversation_id: args.conversation_id });
      }
      if (explicitSubject && (found.subject ?? null) !== subject) {
        fail('E_INVALID_ARG', 'conversation belongs to another subject', {
          conversation_id: args.conversation_id,
          subject,
        });
      }
      const st = await attachState(found.subject, found.record);
      return { st, found };
    }
    const bucket = await ensureBucket(subject);
    const record =
      bucket.conversations.find((c) => c.conversation_id === bucket.active_conversation_id) ??
      bucket.conversations[bucket.conversations.length - 1];
    const found = { subject, bucket, record, index: bucket.conversations.indexOf(record) };
    const st = await attachState(subject, record);
    return { st, found };
  }

  async function liveRunIdFor(conversationId) {
    try {
      const live = await harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT);
      if (live?.run?.taskId !== undefined) return `run-${live.run.taskId}`;
    } catch {
      // missing/unavailable durable view means no active run
    }
    return null;
  }

  async function listView(subject, bucket) {
    const sessions = await Promise.all(
      bucket.conversations.map(async (c) => {
        const knowledge = publicKnowledge(c.knowledge);
        const state = getState(c.conversation_id);
        const activeRunId = state
          ? state.currentRunId ?? null
          : await liveRunIdFor(c.conversation_id);
        return {
          conversation_id: c.conversation_id,
          title: c.title,
          title_source: titleSourceOf(c),
          created_at: c.created_at,
          updated_at: c.updated_at,
          ...(knowledge ? { knowledge } : {}),
          ...(activeRunId ? { active_run_id: activeRunId } : {}),
        };
      }),
    );
    return {
      subject: subject ?? null,
      active_conversation_id: bucket.active_conversation_id,
      sessions,
    };
  }

  const run = async (args = {}) => {
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) fail('E_INVALID_ARG', 'message must be a non-empty string');
    const { st, found } = await resolveState(args);
    if (st.busy || st.currentRunId) {
      fail('E_CONFLICT', 'a chat run is already in progress', {
        run_id: st.currentRunId,
        conversation_id: st.id,
      });
    }
    st.busy = true;
    st.pendingEpoch = host.workspaceEpoch ?? null;

    let setup;
    try {
      const config = host.config.load();
      setup = await resolveChatSetup({
        config,
        secrets: host.secrets,
        env: process.env,
      });
      currentModels = setup.models;
      currentModel = setup.model;
      modelRef.provider = setup.provider;
      modelRef.modelId = setup.modelId;
      st.normalizer.info = { provider: setup.provider, modelId: setup.modelId, mode: setup.mode };
      host.setModelVision?.(Array.isArray(setup.model?.input) ? setup.model.input.includes('image') : false);

      const instructions = host.buildSystemPrompt(st.subject, st.id);
      await st.handle.configure(
        {
          model: { provider: setup.provider, modelId: setup.modelId },
          thinkingLevel: config.thinking_level,
          instructions,
        },
        BACKGROUND_CONTEXT,
      );
    } catch (e) {
      st.busy = false;
      st.pendingEpoch = null;
      throw e;
    }

    const started = new Promise((resolve, reject) => {
      st.startWaiter = { resolve, reject };
    });
    try {
      await st.handle.submit({ type: 'input', content: message }, BACKGROUND_CONTEXT);
    } catch (e) {
      st.busy = false;
      st.pendingEpoch = null;
      st.startWaiter = null;
      throw e;
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out waiting for chat run to start')), RUN_START_TIMEOUT_MS);
    });
    let startedEvent;
    try {
      startedEvent = await Promise.race([started, timeout]);
    } catch (e) {
      st.busy = false;
      st.pendingEpoch = null;
      st.startWaiter = null;
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (!startedEvent || !startedEvent.run_id) {
      st.busy = false;
      st.pendingEpoch = null;
      st.startWaiter = null;
      fail('E_INTERNAL', 'chat run did not start', startedEvent?.error ? { reason: startedEvent.error } : undefined);
    }
    found.record.updated_at = nowIso();
    found.bucket.active_conversation_id = st.id;
    metaDirty = true;
    saveMeta();
    return {
      run_id: startedEvent.run_id,
      conversation_id: st.id,
      subject: st.subject ?? null,
      provider: setup.provider,
      model_id: setup.modelId,
      mode: setup.mode,
    };
  };

  const cancelRun = async (runId) => {
    let st = null;
    for (const state of states.values()) {
      if (runId !== undefined && state.currentRunId === runId) {
        st = state;
        break;
      }
    }
    if (!st && (runId === undefined || runId === null)) {
      for (const state of states.values()) {
        if (state.busy) {
          st = state;
          break;
        }
      }
    }
    if (!st) {
      return { cancelled: false, run_id: runId ?? null, error: 'no active run' };
    }
    approvals.cancelForRun(st.currentRunId ?? runId, 'cancelled');
    let error = null;
    try {
      await st.handle.abort(BACKGROUND_CONTEXT);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const cancelled = await subagents.cancelAll({ release: true, conversation_id: st.id });
    return {
      cancelled: true,
      run_id: runId ?? null,
      conversation_id: st.id,
      subagents_cancelled: cancelled.cancelled,
      ...(error ? { error } : {}),
    };
  };

  const reset = async (args = {}) => {
    const { st } = await resolveState(args);
    approvals.cancelForConversation(st.id, 'reset');
    await subagents.cancelAll({ release: true, conversation_id: st.id });
    if (st.busy) {
      try {
        await st.handle.abort(BACKGROUND_CONTEXT);
      } catch {
        // abort is best-effort before reset
      }
    }
    await st.handle.reset(undefined, BACKGROUND_CONTEXT);
    return { reset: true, conversation_id: st.id, subject: st.subject ?? null };
  };

  const history = async (args = {}) => {
    const { st } = await resolveState(args);
    const entries = [...(st.latestView?.entries ?? [])].sort((a, b) => a.id - b.id);
    let startIndex = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.kind === 'pi.reset') {
        startIndex = i + 1;
        break;
      }
    }
    const messages = [];
    for (const entry of entries.slice(startIndex)) {
      const msg = entry?.model?.[0];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;
      const blocks = messageBlocks(msg);
      if (blocks.length === 0) continue;
      messages.push({ message_id: `entry-${entry.id}`, role: msg.role, blocks });
    }
    return {
      conversation_id: st.id,
      subject: st.subject ?? null,
      messages,
      active_run: st.currentRunId ? { run_id: st.currentRunId } : null,
    };
  };

  const sessionsList = async (args = {}) => {
    const subject = resolveSubjectArg(args);
    const bucket = await ensureBucket(subject);
    return listView(subject, bucket);
  };

  const sessionsCreate = async (args = {}) => {
    const subject = resolveSubjectArg(args);
    const knowledge = normalizeKnowledgeArg(args.knowledge);
    const bucket = await ensureBucket(subject);
    await createConversationFor(subject, bucket, knowledge);
    return listView(subject, bucket);
  };

  const sessionsSelect = async (args = {}) => {
    const found = findRecord(args.conversation_id);
    if (!found) fail('E_NOT_FOUND', 'conversation not found', { conversation_id: args.conversation_id ?? null });
    found.bucket.active_conversation_id = found.record.conversation_id;
    metaDirty = true;
    saveMeta();
    return listView(found.subject, found.bucket);
  };

  const sessionsRename = async (args = {}) => {
    const { found } = applyRename(args.conversation_id, args.title, 'user');
    return listView(found.subject, found.bucket);
  };

  const sessionsDelete = async (args = {}) => {
    const found = findRecord(args.conversation_id);
    if (!found) fail('E_NOT_FOUND', 'conversation not found', { conversation_id: args.conversation_id ?? null });
    const st = getState(found.record.conversation_id);
    if (st) {
      approvals.cancelForConversation(st.id, 'session_deleted');
      await subagents.cancelAll({ release: true, conversation_id: st.id }).catch(() => {});
      try {
        await st.handle.abort(BACKGROUND_CONTEXT);
      } catch {
        // abort is best-effort before removing the session
      }
      if (st.watch) {
        watches.delete(st.watch);
        try {
          await st.watch.stop();
        } catch {
          // watch stop is best-effort
        }
      }
      states.delete(stateKey(st.id));
    }
    host.clearConversationRefs?.(found.record.conversation_id);
    found.bucket.conversations.splice(found.index, 1);
    if (found.bucket.active_conversation_id === found.record.conversation_id) {
      const last = found.bucket.conversations[found.bucket.conversations.length - 1];
      found.bucket.active_conversation_id = last ? last.conversation_id : null;
    }
    metaDirty = true;
    saveMeta();
    if (found.bucket.conversations.length === 0) {
      await createConversationFor(found.subject, found.bucket);
    }
    return listView(found.subject, found.bucket);
  };

  const cancelSubagents = async (conversationId) => {
    return subagents.cancelAll({
      release: true,
      ...(conversationId ? { conversation_id: conversationId } : {}),
    });
  };

  const abortActive = async () => {
    approvals.cancelAll('workspace_changed');
    for (const state of [...states.values()]) {
      if (!state.busy && state.currentRunId === null) continue;
      try {
        await state.handle.abort(BACKGROUND_CONTEXT);
      } catch {
        // run may already be idle
      }
    }
    await subagents.cancelAll({ release: true }).catch(() => {});
  };

  const unregisterWorkspaceGuard = host.registerWorkspaceGuard?.(async () => {
    if (closed.value) return;
    await abortActive();
  });

  const close = async () => {
    if (closed.value) return;
    closed.value = true;
    unregisterWorkspaceGuard?.();
    approvals.cancelAll('shutdown');
    for (const state of [...states.values()]) {
      if (!state.busy && state.currentRunId === null) continue;
      try {
        await state.handle.abort(BACKGROUND_CONTEXT);
      } catch {
        // run may already be idle
      }
    }
    try {
      host.cancelBash?.();
    } catch {
      // best-effort bash process-group cleanup
    }
    try {
      await subagents.shutdown();
    } catch {
      // best-effort subagent shutdown
    }
    for (const watch of watches) {
      try {
        await watch.stop();
      } catch {
        // best-effort watch stop
      }
    }
    watches.clear();
    states.clear();
    attaches.clear();
    host.clearAllRefs?.();
    await harness.close(BACKGROUND_CONTEXT);
  };

  return {
    root,
    subagents,
    run,
    cancelRun,
    reset,
    history,
    cancelSubagents,
    respondApproval: (args = {}) => approvals.respond(args),
    sessions: {
      list: sessionsList,
      create: sessionsCreate,
      select: sessionsSelect,
      rename: sessionsRename,
      delete: sessionsDelete,
    },
    close,
  };
}
