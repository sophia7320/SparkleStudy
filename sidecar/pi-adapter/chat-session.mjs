import fs from 'node:fs';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import {
  Harness,
  createRegistry,
  defineExtension,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fail } from '../host/errors.mjs';
import { resolveSubject } from '../host/events.mjs';
import { resolveChatSetup } from './chat-provider.mjs';
import { EventNormalizer, messageBlocks } from './poc-session.mjs';
import { createWorkspaceTools } from './tools.mjs';
import {
  SubagentAnchorTask,
  createSubagentManager,
  createSubagentTools,
} from './subagents.mjs';

const RUN_START_TIMEOUT_MS = 15000;

function summarizeText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
    .trim();
}

export async function openChatSession({ dataDir, host, onEvent, onReport } = {}) {
  if (!dataDir) throw new Error('openChatSession requires dataDir');
  if (!host) throw new Error('openChatSession requires host');

  const sessionsDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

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

  let currentRunId = null;
  let currentSubject = null;
  let busy = false;
  const startWaiters = [];
  const pendingUserEvents = [];
  const pendingUserMessages = [];

  function appendChatMessage(subject, role, summary, messageId, runId) {
    try {
      host.appendHostEvent(
        subject,
        'chat.message',
        {
          role,
          summary: summary.slice(0, 200),
          message_id: messageId ?? null,
          run_id: runId ?? null,
        },
        { actor: role === 'user' ? 'user' : 'ai', source: 'chat' },
      );
    } catch {
      // chat run must not break if event logging fails
    }
  }

  function handleNormalized(event) {
    if (event.type === 'run.started') {
      currentRunId = event.run_id;
      const out = { ...event, ...(currentSubject ? { subject: currentSubject } : {}) };
      onEvent?.(out);
      while (pendingUserEvents.length > 0) {
        const pending = pendingUserEvents.shift();
        onEvent?.({ ...pending, run_id: currentRunId });
      }
      while (pendingUserMessages.length > 0) {
        const pending = pendingUserMessages.shift();
        appendChatMessage(pending.subject, 'user', pending.summary, pending.message_id, currentRunId);
      }
      const waiter = startWaiters.shift();
      if (waiter) waiter(out);
      return;
    }
    if (event.type === 'message.completed' && event.role === 'user') {
      if (!event.run_id) {
        pendingUserEvents.push(event);
        return;
      }
      onEvent?.(event);
      return;
    }
    if (event.type === 'message.completed' && event.role === 'assistant') {
      const summary = summarizeText(event.blocks);
      if (summary.length > 0) {
        appendChatMessage(currentSubject, 'assistant', summary, event.message_id, event.run_id ?? currentRunId);
      }
      onEvent?.(event);
      return;
    }
    if (event.type === 'run.ended') {
      const runId = event.run_id ?? currentRunId;
      while (pendingUserEvents.length > 0) {
        const pending = pendingUserEvents.shift();
        onEvent?.({ ...pending, run_id: runId });
      }
      while (pendingUserMessages.length > 0) {
        const pending = pendingUserMessages.shift();
        appendChatMessage(pending.subject, 'user', pending.summary, pending.message_id, runId);
      }
      onEvent?.(event);
      currentRunId = null;
      currentSubject = null;
      busy = false;
      if (startWaiters.length > 0) {
        const waiter = startWaiters.shift();
        waiter(event);
      }
      return;
    }
    onEvent?.(event);
  }

  const normalizer = new EventNormalizer({
    info,
    onEvent: handleNormalized,
    emitUsers: true,
    onUserMessage: ({ message_id, text }) => {
      const summary = text ?? '';
      if (currentRunId !== null) appendChatMessage(currentSubject, 'user', summary, message_id, currentRunId);
      else pendingUserMessages.push({ subject: currentSubject, summary, message_id });
    },
  });

  const subagents = createSubagentManager({
    host,
    limits: host.config?.load?.().limits ?? {},
    onEvent: (event) => onEvent?.(event),
  });
  const tools = createWorkspaceTools(host, { subagents, model: () => currentModel });
  tools.push(...createSubagentTools(subagents));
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

  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: modelRef, extensions: [chatExtension], tools, maxTurns: 50 },
  });
  const currentAgent = await root.agent(BACKGROUND_CONTEXT);
  if (currentAgent.model?.provider !== modelRef.provider || currentAgent.model?.modelId !== modelRef.modelId) {
    await root.configure({ model: modelRef }, BACKGROUND_CONTEXT);
  }

  subagents.attach(harness, modelRef, {
    rootConversationId: root.id,
    currentRunId: () => currentRunId,
  });
  const watch = await root.watch(BACKGROUND_CONTEXT, { min: 50, max: 200 });
  let latestView = watch.value;
  normalizer.attach(watch.value);
  watch.start(async (call) => {
    if (call.kind === 'value') {
      latestView = call.value;
      normalizer.handle(call.value);
    }
  });
  harness.resume();

  const closed = { value: false };

  const run = async (args = {}) => {
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) fail('E_INVALID_ARG', 'message must be a non-empty string');
    if (busy) fail('E_CONFLICT', 'a chat run is already in progress', { run_id: currentRunId });
    const { root: workspaceRoot } = host.requireRoot();
    const subject = resolveSubject(workspaceRoot, args.subject);
    let conversation = root;
    if (args.conversation_id !== undefined && args.conversation_id !== null && args.conversation_id !== '') {
      if (String(args.conversation_id) !== String(root.id)) {
        fail('E_NOT_FOUND', 'conversation not found', { conversation_id: args.conversation_id });
      }
    }

    const setup = await resolveChatSetup({
      config: host.config.load(),
      secrets: host.secrets,
      env: process.env,
    });
    currentModels = setup.models;
    currentModel = setup.model;
    modelRef.provider = setup.provider;
    modelRef.modelId = setup.modelId;
    normalizer.info = { provider: setup.provider, modelId: setup.modelId, mode: setup.mode };
    host.setModelVision?.(Array.isArray(setup.model?.input) ? setup.model.input.includes('image') : false);

    const instructions = host.buildSystemPrompt(subject);
    await conversation.configure(
      { model: { provider: setup.provider, modelId: setup.modelId }, instructions },
      BACKGROUND_CONTEXT,
    );

    currentSubject = subject;
    busy = true;
    const started = new Promise((resolve) => startWaiters.push(resolve));
    try {
      await conversation.submit({ type: 'input', content: message }, BACKGROUND_CONTEXT);
    } catch (e) {
      busy = false;
      currentSubject = null;
      startWaiters.pop();
      throw e;
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out waiting for chat run to start')), RUN_START_TIMEOUT_MS);
    });
    let startedEvent;
    try {
      startedEvent = await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (!startedEvent || !startedEvent.run_id) {
      busy = false;
      currentSubject = null;
      fail('E_INTERNAL', 'chat run did not start', startedEvent?.error ? { reason: startedEvent.error } : undefined);
    }
    return {
      run_id: startedEvent.run_id,
      conversation_id: root.id,
      subject: subject ?? null,
      provider: setup.provider,
      model_id: setup.modelId,
      mode: setup.mode,
    };
  };

  const cancelRun = async (runId) => {
    let error = null;
    try {
      await root.abort(BACKGROUND_CONTEXT);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const cancelled = await subagents.cancelAll({ release: true });
    return {
      cancelled: true,
      run_id: runId ?? null,
      subagents_cancelled: cancelled.cancelled,
      ...(error ? { error } : {}),
    };
  };

  const reset = async () => {
    await subagents.cancelAll({ release: true });
    await root.reset(undefined, BACKGROUND_CONTEXT);
    return { reset: true, conversation_id: root.id };
  };

  const history = () => {
    const entries = [...(latestView?.entries ?? [])].sort((a, b) => a.id - b.id);
    const messages = [];
    for (const entry of entries) {
      const msg = entry?.model?.[0];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;
      const blocks = messageBlocks(msg);
      if (blocks.length === 0) continue;
      messages.push({ message_id: `entry-${entry.id}`, role: msg.role, blocks });
    }
    return { conversation_id: root.id, messages };
  };

  const close = async () => {
    if (closed.value) return;
    closed.value = true;
    try {
      await subagents.shutdown();
    } catch {
      // best-effort subagent shutdown
    }
    try {
      await watch.stop();
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  };

  return { root, subagents, run, cancelRun, reset, history, close };
}
