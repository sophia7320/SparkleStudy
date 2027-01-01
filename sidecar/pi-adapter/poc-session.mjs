import fs from 'node:fs';
import path from 'node:path';
import {
  AssistantEntry,
  Harness,
  ToolResultEntry,
  createRegistry,
  defineExtension,
  defineTool,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createPocModels, resolvePocProvider } from './provider.mjs';
import { createWorkspaceTools } from './tools.mjs';
import { createApprovalGate, DEFAULT_APPROVAL_TIMEOUT_MS } from './approvals.mjs';
import {
  SubagentAnchorTask,
  createSubagentManager,
  createSubagentTools,
} from './subagents.mjs';

function safeFileName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error(`invalid POC file name: ${JSON.stringify(name)}`);
  }
  return name;
}

function createPocTools(filesDir) {
  fs.mkdirSync(filesDir, { recursive: true });

  const echoTool = defineTool({
    name: 'poc_echo',
    label: 'POC Echo',
    description: 'Echo back the given text. POC verification tool.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (args) => {
      const text = String(args.text ?? '');
      return {
        output: [{ type: 'text', text: `echo:${text}` }],
        details: { length: text.length },
      };
    },
  });

  const writeTool = defineTool({
    name: 'poc_fs_write',
    label: 'POC FS Write',
    description: 'Write a small text file into the POC temp files directory.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'File name inside the POC temp files directory' },
        content: { type: 'string', description: 'UTF-8 text content' },
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
    replay: 'safe',
    execute: async (args) => {
      const name = safeFileName(args.name);
      const filePath = path.join(filesDir, name);
      const content = String(args.content ?? '');
      fs.writeFileSync(filePath, content, 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      return {
        output: [{ type: 'text', text: `wrote ${name} (${bytes} bytes)` }],
        details: { name, bytes },
      };
    },
  });

  const readTool = defineTool({
    name: 'poc_fs_read',
    label: 'POC FS Read',
    description: 'Read a small text file from the POC temp files directory.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'File name inside the POC temp files directory' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    execute: async (args) => {
      const name = safeFileName(args.name);
      const filePath = path.join(filesDir, name);
      let content;
      try {
        content = fs.readFileSync(filePath, 'utf8');
      } catch (e) {
        throw new Error(`cannot read ${name}: ${e.code ?? e.message}`);
      }
      return {
        output: [{ type: 'text', text: content }],
        details: { name, bytes: Buffer.byteLength(content, 'utf8') },
      };
    },
  });

  return [echoTool, writeTool, readTool];
}

export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

export function messageBlocks(message) {
  if (!message) return [];
  if (typeof message.content === 'string') {
    return message.content.length > 0 ? [{ type: 'text', text: message.content }] : [];
  }
  if (!Array.isArray(message.content)) return [];
  const blocks = [];
  for (const block of message.content) {
    if (!block) continue;
    if (block.type === 'text') blocks.push({ type: 'text', text: block.text ?? '' });
    else if (block.type === 'thinking') blocks.push({ type: 'thinking', text: block.thinking ?? '' });
    else if (block.type === 'toolCall') {
      blocks.push({ type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments ?? {} });
    }
  }
  return blocks;
}

function summarize(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function firstMessage(entry) {
  const msg = entry?.model?.[0];
  return msg && typeof msg === 'object' && 'role' in msg ? msg : undefined;
}

/**
 * Normalizes pi-durable conversation view commits into the POC event stream:
 * run.started, message.delta, message.completed, tool.started, tool.ended, run.ended.
 */
export class EventNormalizer {
  constructor({ info, onEvent, emitUsers = false, onUserMessage = null }) {
    this.info = info;
    this.onEvent = onEvent;
    this.emitUsers = emitUsers;
    this.onUserMessage = onUserMessage;
    this.seq = 0;
    this.run = null;
    this.lastEntryId = -1;
    this.toolCalls = new Map();
    this.toolResults = new Map();
    this.emittedToolStart = new Set();
    this.emittedToolEnd = new Set();
  }

  emit(type, data = {}, runId) {
    this.seq += 1;
    const event = {
      type,
      seq: this.seq,
      ts: Date.now(),
      run_id: runId ?? this.run?.runId ?? null,
      ...data,
    };
    this.onEvent?.(event);
    return event;
  }

  attach(view) {
    this.lastEntryId = view.entries.reduce((max, entry) => Math.max(max, entry.id), -1);
    const live = view.docs?.['pi.live'];
    if (live?.run) {
      this.ensureRun(live);
      this.consumePartial(live.generation?.message);
      this.processTools(live, view);
    }
  }

  ensureRun(live) {
    if (this.run) return;
    const taskId = live.run.taskId;
    const runId = `run-${taskId}`;
    this.run = { runId, taskId, streamText: '' };
    this.toolCalls = new Map();
    this.toolResults = new Map();
    this.emittedToolStart = new Set();
    this.emittedToolEnd = new Set();
    this.emit(
      'run.started',
      {
        model: `${this.info.provider}/${this.info.modelId}`,
        provider: this.info.provider,
        model_id: this.info.modelId,
        mode: this.info.mode,
        task_id: taskId,
      },
      runId,
    );
  }

  consumePartial(message) {
    if (!this.run || !message || message.role !== 'assistant') return;
    const text = contentText(message.content);
    if (!text) return;
    const prev = this.run.streamText;
    if (text.startsWith(prev)) {
      if (text.length > prev.length) {
        const delta = text.slice(prev.length);
        this.run.streamText = text;
        this.emit('message.delta', { role: 'assistant', text_delta: delta });
      }
      return;
    }
    // A new attempt/response can restart the partial text.
    this.run.streamText = text;
    this.emit('message.delta', { role: 'assistant', text_delta: text });
  }

  handle(view) {
    const live = view.docs?.['pi.live'] ?? {};
    const newEntries = [];
    for (const entry of view.entries) {
      if (entry.id > this.lastEntryId) newEntries.push(entry);
      if (entry.id > this.lastEntryId) this.lastEntryId = entry.id;
    }
    newEntries.sort((a, b) => a.id - b.id);

    if (live.run) this.ensureRun(live);

    // Stream deltas before final entries so a single folded commit still yields delta(s) then completed.
    if (live.run) this.consumePartial(live.generation?.message);

    // Register tool call arguments from new assistant entries before tool slots are processed.
    for (const entry of newEntries) {
      if (entry.kind !== 'pi.assistant' && !AssistantEntry.is(entry)) continue;
      const msg = firstMessage(entry);
      if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'toolCall') {
            this.toolCalls.set(block.id, { name: block.name, arguments: block.arguments ?? {} });
          }
        }
      }
    }

    for (const entry of newEntries) {
      if (this.emitUsers && entry.kind === 'pi.user') {
        const msg = firstMessage(entry);
        if (msg?.role === 'user') {
          const messageId = `entry-${entry.id}`;
          this.emit('message.completed', { message_id: messageId, role: 'user', blocks: messageBlocks(msg) });
          this.onUserMessage?.({ message_id: messageId, entry_id: entry.id, text: contentText(msg.content) });
        }
        continue;
      }
      if (entry.kind === 'pi.assistant' || AssistantEntry.is(entry)) {
        const msg = firstMessage(entry);
        if (msg?.role !== 'assistant') continue;
        if (this.run) {
          const finalText = contentText(msg.content);
          if (finalText) {
            const prev = this.run.streamText;
            if (finalText.startsWith(prev)) {
              if (finalText.length > prev.length) {
                this.run.streamText = finalText;
                this.emit('message.delta', { role: 'assistant', text_delta: finalText.slice(prev.length) });
              }
            } else if (!prev) {
              this.run.streamText = finalText;
              this.emit('message.delta', { role: 'assistant', text_delta: finalText });
            }
          }
          this.emit('message.completed', {
            message_id: `entry-${entry.id}`,
            role: 'assistant',
            blocks: messageBlocks(msg),
            stop_reason: msg.stopReason,
          });
          this.run.streamText = '';
        }
        continue;
      }

      if (entry.kind === 'pi.tool-result' || ToolResultEntry.is(entry)) {
        const msg = firstMessage(entry);
        if (msg?.role === 'toolResult') {
          this.toolResults.set(msg.toolCallId, msg);
        }
      }
    }

    if (live.run) {
      this.processTools(live, view);
    }

    // Tool results whose slots already left pi.live still get an end event.
    for (const [callId, result] of this.toolResults) {
      if (this.emittedToolEnd.has(callId)) continue;
      this.emitToolStart(callId, result.toolName);
      this.emitToolEnd(callId, result.toolName, result);
    }

    if (!live.run && this.run) {
      const failure = live.runFailure;
      const status = !failure ? 'completed' : failure.reason === 'aborted' ? 'cancelled' : 'error';
      this.emit('run.ended', {
        status,
        ...(failure ? { error: failure.detail ?? failure.reason, reason: failure.reason } : {}),
      });
      this.run = null;
      this.toolCalls = new Map();
      this.toolResults = new Map();
      this.emittedToolStart = new Set();
      this.emittedToolEnd = new Set();
    }
  }

  emitToolStart(callId, fallbackName) {
    if (this.emittedToolStart.has(callId)) return;
    const call = this.toolCalls.get(callId);
    this.emit('tool.started', {
      tool_call_id: callId,
      name: call?.name ?? fallbackName ?? 'unknown',
      args_summary: summarize(call?.arguments ?? {}),
    });
    this.emittedToolStart.add(callId);
  }

  emitToolEnd(callId, name, result) {
    if (this.emittedToolEnd.has(callId)) return;
    let status = 'ok';
    let resultSummary = '';
    let error;
    if (result) {
      const text = contentText(result.content).trim();
      resultSummary = summarize(text);
      if (result.isError) {
        status = 'error';
        error = resultSummary || 'tool error';
      }
    } else {
      status = 'error';
      error = 'no tool result recorded';
    }
    this.emit('tool.ended', {
      tool_call_id: callId,
      name: name ?? 'unknown',
      status,
      result_summary: resultSummary,
      ...(error !== undefined ? { error } : {}),
    });
    for (const block of Array.isArray(result?.content) ? result.content : []) {
      if (block && block.type === 'image' && typeof block.data === 'string') {
        this.emit('tool.image', {
          tool_call_id: callId,
          mime: block.mimeType ?? 'image/png',
          data_base64: block.data,
        });
      }
    }
    this.emittedToolEnd.add(callId);
  }

  processTools(live, view) {
    for (const slot of live.tools ?? []) {
      if (!slot || typeof slot.callId !== 'string') continue;
      this.emitToolStart(slot.callId, slot.name);
      let result = this.toolResults.get(slot.callId);
      if (!result && slot.entry !== undefined) {
        const resultEntry = view.entries.find((entry) => entry.id === slot.entry);
        const msg = firstMessage(resultEntry);
        if (msg?.role === 'toolResult') result = msg;
      }
      if (result) {
        this.emitToolEnd(slot.callId, slot.name, result);
      } else if (slot.status === 'done') {
        this.emitToolEnd(slot.callId, slot.name, null);
      }
    }
  }
}

export function summarizeEntry(entry) {
  const base = { id: entry.id, kind: entry.kind };
  const msg = firstMessage(entry);
  if (!msg) return base;
  if (msg.role === 'user') {
    return { ...base, role: 'user', text: contentText(msg.content) };
  }
  if (msg.role === 'assistant') {
    return {
      ...base,
      role: 'assistant',
      text: contentText(msg.content),
      stopReason: msg.stopReason,
      toolCalls: Array.isArray(msg.content)
        ? msg.content
            .filter((block) => block?.type === 'toolCall')
            .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments ?? {} }))
        : [],
    };
  }
  if (msg.role === 'toolResult') {
    return {
      ...base,
      role: 'toolResult',
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      isError: msg.isError === true,
      text: contentText(msg.content),
    };
  }
  return base;
}

/** Reconstruct normalized message/tool events from persisted pi-durable entries after reopen. */
export function replayEventsFromEntries(entries) {
  const events = [];
  let seq = 0;
  const calls = new Map();
  const started = new Set();
  const ended = new Set();
  const push = (type, data) => {
    seq += 1;
    events.push({ type, seq, ts: 0, run_id: 'replay', ...data });
  };
  const ordered = [...entries].sort((a, b) => a.id - b.id);
  for (const entry of ordered) {
    const msg = firstMessage(entry);
    if (!msg) continue;
    if (msg.role === 'assistant') {
      push('message.completed', {
        message_id: `entry-${entry.id}`,
        role: 'assistant',
        blocks: messageBlocks(msg),
        stop_reason: msg.stopReason,
      });
      for (const block of messageBlocks(msg)) {
        if (block.type !== 'toolCall') continue;
        calls.set(block.id, { name: block.name, arguments: block.arguments ?? {} });
        if (!started.has(block.id)) {
          started.add(block.id);
          push('tool.started', {
            tool_call_id: block.id,
            name: block.name,
            args_summary: summarize(block.arguments ?? {}),
          });
        }
      }
    } else if (msg.role === 'toolResult') {
      const call = calls.get(msg.toolCallId);
      if (!started.has(msg.toolCallId)) {
        started.add(msg.toolCallId);
        push('tool.started', {
          tool_call_id: msg.toolCallId,
          name: call?.name ?? msg.toolName,
          args_summary: summarize(call?.arguments ?? {}),
        });
      }
      if (!ended.has(msg.toolCallId)) {
        ended.add(msg.toolCallId);
        const text = contentText(msg.content).trim();
        push('tool.ended', {
          tool_call_id: msg.toolCallId,
          name: msg.toolName,
          status: msg.isError ? 'error' : 'ok',
          result_summary: summarize(text),
          ...(msg.isError ? { error: summarize(text) || 'tool error' } : {}),
        });
      }
    }
  }
  return events;
}

export async function openPocSession({
  dataDir,
  resolvedProvider,
  onEvent,
  onReport,
  tokensPerSecond = 60,
  host = null,
} = {}) {
  if (!dataDir) throw new Error('openPocSession requires dataDir');
  const resolved = resolvedProvider ?? resolvePocProvider();
  const sessionsDir = path.join(dataDir, 'sessions');
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });

  const setup = await createPocModels(resolved, { tokensPerSecond });
  const rawApprovalTimeout = Number(process.env.SPARKEL_APPROVAL_TIMEOUT_MS);
  const approvals = createApprovalGate({
    timeoutMs:
      Number.isFinite(rawApprovalTimeout) && rawApprovalTimeout > 0
        ? rawApprovalTimeout
        : DEFAULT_APPROVAL_TIMEOUT_MS,
    onEvent: (event) => onEvent?.(event),
  });
  const subagents = createSubagentManager({
    host,
    limits: host?.config?.load?.().limits ?? {},
    onEvent: (event) => onEvent?.(event),
  });
  host?.setModelVision?.(Array.isArray(setup.model?.input) ? setup.model.input.includes('image') : false);
  const tools = createPocTools(filesDir);
  const getRunWriter = (conversationId) =>
    conversationId === root?.id ? (normalizer?.run?.runId ?? null) : null;
  if (host) {
    tools.push(...createWorkspaceTools(host, { subagents, model: setup.model ?? null, approvals, getRunWriter }));
  }
  tools.push(...createSubagentTools(subagents));
  const pocExtension = defineExtension({
    name: 'poc-tools',
    tools,
    tasks: [SubagentAnchorTask],
  });
  const registry = createRegistry();
  registry.install(pocExtension);

  const storage = await openNodeJsonlStorage(sessionsDir, BACKGROUND_CONTEXT, { fsync: true });
  const harness = await Harness.open(
    storage,
    {
      models: setup.models,
      registry,
      settings: {
        progress: { partialIntervalMs: 20, outputIntervalMs: 20, persistWithinMs: 100 },
        afterFailedRun: 'keep',
      },
      ...(onReport ? { onReport } : {}),
    },
    BACKGROUND_CONTEXT,
  );

  const modelRef = { provider: setup.provider, modelId: setup.modelId };
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: modelRef, extensions: [pocExtension], tools, maxTurns: 8 },
  });
  const currentAgent = await root.agent(BACKGROUND_CONTEXT);
  if (currentAgent.model?.provider !== modelRef.provider || currentAgent.model?.modelId !== modelRef.modelId) {
    await root.configure({ model: modelRef }, BACKGROUND_CONTEXT);
  }

  const info = {
    mode: setup.mode,
    provider: setup.provider,
    modelId: setup.modelId,
    model: `${setup.provider}/${setup.modelId}`,
    dataDir,
    sessionsDir,
    filesDir,
    conversationId: root.id,
    reason: resolved.reason ?? null,
    configPath: resolved.configPath ?? null,
    presentEnvNames: resolved.presentEnvNames ?? [],
    checkedEnvNames: resolved.checkedEnvNames ?? [],
    presentProviderEnvKeys: resolved.presentProviderEnvKeys ?? [],
    requestedProvider: resolved.requestedProvider ?? null,
    requestedModel: resolved.requestedModel ?? null,
  };

  let pendingEpoch = null;
  const handlePocEvent = (event) => {
    if (event?.type === 'run.started' && event.run_id) {
      host?.bindWriterEpoch?.(event.run_id, pendingEpoch ?? host?.workspaceEpoch);
      pendingEpoch = null;
    } else if (event?.type === 'run.ended') {
      if (event.run_id) host?.unbindWriterEpoch?.(event.run_id);
      approvals.cancelForRun(event.run_id, 'run_ended');
    }
    onEvent?.(event);
  };
  const normalizer = new EventNormalizer({ info, onEvent: handlePocEvent });
  subagents.attach(harness, modelRef, {
    rootConversationId: root.id,
    currentRunId: () => normalizer.run?.runId ?? null,
    resolveRunId: (conversationId) => (conversationId === root.id ? (normalizer.run?.runId ?? null) : null),
  });
  const watch = await root.watch(BACKGROUND_CONTEXT, { min: 50, max: 200 });
  normalizer.attach(watch.value);
  watch.start(async (call) => {
    if (call.kind === 'value') normalizer.handle(call.value);
  });

  harness.resume();

  const closed = { value: false };

  const submit = async (text, { requestId } = {}) => {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('prompt must be a non-empty string');
    }
    pendingEpoch = host?.workspaceEpoch ?? null;
    return root.submit(
      {
        type: 'input',
        content: text,
        ...(requestId ? { requestId } : {}),
      },
      BACKGROUND_CONTEXT,
    );
  };
  const prompt = async (text, options) => {
    const submission = await submit(text, options);
    return { submissionId: submission.id };
  };
  const promptAndWait = async (text, options) => {
    const submission = await submit(text, options);
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    await root.waitForIdle(BACKGROUND_CONTEXT);
    return { submissionId: submission.id, settled };
  };
  const waitForIdle = () => root.waitForIdle(BACKGROUND_CONTEXT);
  const listEntries = async (limit = 500) => {
    const page = await root.entries({ order: 'ascending' }, limit, undefined, BACKGROUND_CONTEXT);
    return page.items;
  };
  const cancelRun = async (runId) => {
    approvals.cancelForRun(runId, 'cancelled');
    approvals.cancelAll('cancelled');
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

  const unregisterWorkspaceGuard = host?.registerWorkspaceGuard?.(async () => {
    approvals.cancelAll('workspace_changed');
    try {
      await root.abort(BACKGROUND_CONTEXT);
    } catch {
      // run may already be idle
    }
    await subagents.cancelAll({ release: true }).catch(() => {});
  });

  const close = async () => {
    if (closed.value) return;
    closed.value = true;
    unregisterWorkspaceGuard?.();
    approvals.cancelAll('shutdown');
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

  return {
    info,
    resolved,
    setup,
    harness,
    root,
    subagents,
    submit,
    prompt,
    promptAndWait,
    waitForIdle,
    cancelRun,
    respondApproval: (args = {}) => approvals.respond(args),
    listEntries,
    close,
  };
}
