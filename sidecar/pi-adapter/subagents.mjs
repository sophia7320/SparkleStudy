import crypto from 'node:crypto';
import { configure, defineTask, defineTool, LiveDoc, UsageDoc } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { DEFAULT_THINKING_LEVEL } from '../host/config.mjs';
import { AppError, fail, toErrorPayload } from '../host/errors.mjs';

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_STEPS = 50;

/**
 * A trivial durable task that owns one subagent conversation. It finishes immediately and stays
 * `completing` until the child conversation is idle; aborting it cancels the child run.
 */
export const SubagentAnchorTask = defineTask({
  name: 'sparkel.subagent_anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: async (task, runtime, context) => {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed' } }), context);
    },
  },
  abort: async (task, runtime, context) => {
    await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
  },
});

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

function summarize(text, max = 200) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function okResult(result) {
  const body = { ok: true, ...result };
  return { output: [{ type: 'text', text: JSON.stringify(body) }], details: body };
}

function errorResult(err, extra = {}) {
  const body = { ok: false, error: toErrorPayload(err), ...extra };
  return { output: [{ type: 'text', text: JSON.stringify(body) }], isError: true, details: body };
}

function subagentFailure(entry) {
  return {
    ok: false,
    error: entry.error ?? { code: 'E_SUBAGENT_FAILED', message: 'subagent failed' },
    subagent_id: entry.subagent_id,
    name: entry.name,
    status: entry.status,
    usage: entry.usage ?? null,
  };
}

export function createSubagentManager({ host = null, limits = {}, onEvent = null } = {}) {
  const maxConcurrent =
    Number.isInteger(limits.max_subagents) && limits.max_subagents > 0
      ? limits.max_subagents
      : DEFAULT_MAX_CONCURRENT;
  const maxDepth =
    Number.isInteger(limits.max_depth) && limits.max_depth > 0 ? limits.max_depth : DEFAULT_MAX_DEPTH;
  const defaultMaxSteps =
    Number.isInteger(limits.max_subagent_steps) && limits.max_subagent_steps > 0
      ? limits.max_subagent_steps
      : DEFAULT_MAX_STEPS;

  const entries = new Map();
  const byConversation = new Map();
  const queue = [];
  const active = new Set();
  let harness = null;
  let rootModelRef = null;
  let rootConversationId = null;
  let currentRunId = null;
  let resolveRunId = null;
  let seq = 0;
  let closed = false;

  function attach(h, modelRef, options = {}) {
    harness = h;
    rootModelRef = modelRef ?? null;
    rootConversationId = options.rootConversationId ?? null;
    currentRunId = typeof options.currentRunId === 'function' ? options.currentRunId : null;
    resolveRunId = typeof options.resolveRunId === 'function' ? options.resolveRunId : null;
  }

  function emit(entry, status, lastEvent) {
    seq += 1;
    onEvent?.({
      type: 'subagent.status',
      seq,
      ts: Date.now(),
      subagent_id: entry.subagent_id,
      parent_run_id: entry.parent_run_id,
      ...(entry.parent_conversation_id ? { conversation_id: entry.parent_conversation_id } : {}),
      name: entry.name,
      status,
      ...(lastEvent !== undefined && lastEvent !== null ? { last_event: String(lastEvent) } : {}),
    });
  }

  function resultOf(entry) {
    const base = { subagent_id: entry.subagent_id, name: entry.name, status: entry.status };
    if (entry.status === 'completed') {
      return { ...base, result: entry.result ?? '', usage: entry.usage ?? null };
    }
    if (entry.status === 'failed') {
      return {
        ...base,
        error: entry.error ?? { code: 'E_SUBAGENT_FAILED', message: 'subagent failed' },
        usage: entry.usage ?? null,
      };
    }
    if (entry.status === 'cancelled') {
      return {
        ...base,
        error: entry.error ?? { code: 'E_CANCELLED', message: 'subagent cancelled' },
        usage: entry.usage ?? null,
      };
    }
    return base;
  }

  async function readUsage(conversationId) {
    if (!harness) return null;
    try {
      const state = await harness.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT);
      return state ? JSON.parse(JSON.stringify(state)) : null;
    } catch {
      return null;
    }
  }

  async function readAnswerText(conv, answerId) {
    try {
      const page = await conv.entries(
        { minEntryId: answerId, maxEntryId: answerId, order: 'ascending' },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const entry = page.items?.[0];
      const msg = entry?.model?.[0];
      const text = msg ? contentText(msg.content) : '';
      if (text) return text;
    } catch {
      // fall through to context read
    }
    try {
      const view = await conv.context(BACKGROUND_CONTEXT);
      for (let i = view.messages.length - 1; i >= 0; i -= 1) {
        const msg = view.messages[i];
        if (msg?.role === 'assistant') {
          const text = contentText(msg.content);
          if (text) return text;
        }
      }
    } catch {
      // ignore
    }
    return '';
  }

  function schedule(entry) {
    if (active.size < maxConcurrent) start(entry);
    else queue.push(entry.subagent_id);
  }

  function start(entry) {
    active.add(entry.subagent_id);
    entry.status = 'running';
    emit(entry, 'running', `depth:${entry.depth}`);
    entry.done = runEntry(entry);
  }

  async function runEntry(entry) {
    try {
      if (entry.cancelRequested) {
        entry.status = 'cancelled';
        entry.last_event = 'cancelled';
        return;
      }
      const conv = await harness.conversation(entry.conversation_id, BACKGROUND_CONTEXT);
      if (!conv) throw new Error('subagent conversation missing');
      const submission = await conv.submit(
        { type: 'input', content: entry.child_prompt, requestId: `subagent:${entry.subagent_id}` },
        BACKGROUND_CONTEXT,
      );
      entry.submission_id = submission.id;
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (settled.status === 'done') {
        entry.result = await readAnswerText(conv, settled.answer);
        entry.usage = await readUsage(entry.conversation_id);
        entry.status = 'completed';
        entry.last_event = summarize(entry.result, 160);
      } else {
        const reason = settled.reason ?? 'unanswered';
        entry.usage = await readUsage(entry.conversation_id);
        if (entry.cancelRequested || reason === 'aborted') {
          entry.status = 'cancelled';
          entry.last_event = 'cancelled';
        } else {
          entry.status = 'failed';
          entry.error = {
            code: 'E_SUBAGENT_FAILED',
            message: `${reason}${settled.detail !== undefined ? `: ${JSON.stringify(settled.detail)}` : ''}`,
          };
          entry.last_event = entry.error.message;
        }
      }
    } catch (err) {
      entry.usage = await readUsage(entry.conversation_id);
      if (entry.cancelRequested) {
        entry.status = 'cancelled';
        entry.last_event = 'cancelled';
      } else {
        entry.status = 'failed';
        entry.error = {
          code: 'E_SUBAGENT_FAILED',
          message: err instanceof Error ? err.message : String(err),
        };
        entry.last_event = entry.error.message;
      }
    } finally {
      await finalizeEntry(entry);
    }
  }

  async function finalizeEntry(entry) {
    if (entry.terminal) return;
    entry.terminal = true;
    host?.unbindWriterEpoch?.(entry.subagent_id);
    if (host?.resources) {
      try {
        entry.lease_cleanup = host.resources.releaseSubagent(entry.subagent_id, {
          releaseGrants: entry.releaseGrantsOnCleanup === true,
        });
      } catch {
        // best-effort cleanup
      }
    }
    if (harness && entry.anchor_task_id !== null && entry.anchor_task_id !== undefined) {
      try {
        await harness.abortTask(entry.anchor_task_id, BACKGROUND_CONTEXT);
      } catch {
        // anchor may already be terminal
      }
    }
    active.delete(entry.subagent_id);
    emit(entry, entry.status, entry.last_event);
    for (const fn of [...entry.waiters]) {
      try {
        fn();
      } catch {
        // waiter errors are reported by its own promise
      }
    }
    entry.waiters.clear();
    kick();
  }

  function kick() {
    while (!closed && active.size < maxConcurrent && queue.length > 0) {
      const id = queue.shift();
      const next = entries.get(id);
      if (!next || next.status !== 'queued' || next.cancelRequested || next.terminal) continue;
      start(next);
    }
  }

  async function spawn(args, api, context) {
    if (!harness) fail('E_INVALID_ARG', 'subagent manager is not attached');
    if (closed) fail('E_CANCELLED', 'subagents are shutting down');
    const prompt = args?.prompt;
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      fail('E_INVALID_ARG', 'prompt must be a non-empty string');
    }
    const parentConversationId = api?.conversationId;
    if (parentConversationId === undefined) fail('E_INVALID_ARG', 'task requires a conversation context');
    const parentEntry = byConversation.get(parentConversationId) ?? null;
    const depth = (parentEntry?.depth ?? 0) + 1;
    if (depth > maxDepth) {
      fail('E_LIMIT', `subagent depth limit reached (max ${maxDepth})`, { max_depth: maxDepth, depth });
    }
    const nameArg = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null;
    let maxSteps = defaultMaxSteps;
    if (args.max_steps !== undefined) {
      if (!Number.isInteger(args.max_steps) || args.max_steps < 1) {
        fail('E_INVALID_ARG', 'max_steps must be a positive integer');
      }
      maxSteps = args.max_steps;
    }
    let modelRef = null;
    if (args.model !== undefined) {
      if (typeof args.model !== 'string' || !args.model.trim()) {
        fail('E_INVALID_ARG', 'model must be a non-empty string');
      }
      const raw = args.model.trim();
      const slash = raw.indexOf('/');
      modelRef =
        slash > 0
          ? { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) }
          : { provider: rootModelRef?.provider ?? 'faux', modelId: raw };
    }
    const contextFiles = args.context_files ?? [];
    if (!Array.isArray(contextFiles) || !contextFiles.every((p) => typeof p === 'string' && p)) {
      fail('E_INVALID_ARG', 'context_files must be an array of workspace paths');
    }
    const grantIds = args.grants ?? [];
    if (!Array.isArray(grantIds) || !grantIds.every((g) => typeof g === 'string' && g)) {
      fail('E_INVALID_ARG', 'grants must be an array of lease_id strings');
    }

    const isRootConversation =
      rootConversationId !== null &&
      parentConversationId !== undefined &&
      String(parentConversationId) === String(rootConversationId);
    let parent_run_id = resolveRunId?.(parentConversationId) ?? null;
    if (!parent_run_id && isRootConversation) {
      parent_run_id = currentRunId?.() ?? null;
    }
    if (!parent_run_id) {
      try {
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        if (live?.run?.taskId !== undefined) parent_run_id = `run-${live.run.taskId}`;
      } catch {
        parent_run_id = null;
      }
    }
    if (!parent_run_id) {
      let ownerTaskId;
      try {
        const record = await api.getTask(api.taskId, context);
        ownerTaskId = record?.owner;
      } catch {
        ownerTaskId = undefined;
      }
      if (ownerTaskId !== undefined) parent_run_id = `run-${ownerTaskId}`;
    }
    if (!parent_run_id && isRootConversation) {
      parent_run_id = currentRunId?.() ?? null;
    }
    if (!parent_run_id) parent_run_id = `run-${api.taskId}`;
    const parentWriter = parentEntry ? parentEntry.subagent_id : parent_run_id;

    let childPrompt = prompt;
    if (contextFiles.length > 0) {
      if (!host) fail('E_INVALID_ARG', 'context_files require a workspace host');
      const parts = [];
      for (const p of contextFiles) {
        const read = await host.fsRead({ path: p, mode: 'committed' });
        parts.push(`### ${p}\n${read.content}${read.truncated ? '\n(truncated)' : ''}`);
      }
      childPrompt = `${prompt}\n\n## Context files\n${parts.join('\n\n')}`;
    }

    let store = null;
    if (grantIds.length > 0) {
      if (!host) fail('E_INVALID_ARG', 'grants require a workspace host');
      store = host.requireRoot().store;
      for (const id of grantIds) {
        const lease = store.getLease(id);
        if (!lease) {
          fail('E_LEASE_LOST', 'grant lease not found or expired', { lease_id: id });
        }
        if (lease.writer !== parentWriter) {
          fail('E_CONFLICT', 'grant lease is not held by the caller', {
            lease_id: id,
            owner: lease.writer,
          });
        }
      }
    }

    const subagent_id = `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const name = nameArg ?? subagent_id;

    const entry = {
      subagent_id,
      name,
      prompt,
      child_prompt: childPrompt,
      depth,
      parent_run_id,
      parent_conversation_id: parentConversationId,
      parent_subagent_id: parentEntry?.subagent_id ?? null,
      status: 'queued',
      result: null,
      error: null,
      usage: null,
      last_event: null,
      anchor_task_id: null,
      conversation_id: null,
      grants: [],
      cancelRequested: false,
      terminal: false,
      releaseGrantsOnCleanup: false,
      waiters: new Set(),
    };
    entries.set(subagent_id, entry);

    const thinkingLevel = host?.config?.load?.().thinking_level ?? DEFAULT_THINKING_LEVEL;
    let created;
    try {
      created = await api.commit(async (tx) => {
        const anchorId = await tx.createTask(
          SubagentAnchorTask,
          { subagent_id },
          {
            ownership: { kind: 'conversation' },
            conversationId: parentConversationId,
            background: true,
          },
        );
        const child = await tx.createConversation({ ownership: { kind: 'task', taskId: anchorId } });
        await configure(tx, child.id, {
          maxTurns: maxSteps,
          thinkingLevel,
          ...(modelRef ? { model: modelRef } : {}),
        });
        return { anchorId, childId: child.id };
      }, context);
    } catch (err) {
      entries.delete(subagent_id);
      throw err;
    }
    entry.anchor_task_id = created.anchorId;
    entry.conversation_id = created.childId;
    byConversation.set(entry.conversation_id, entry);
    host?.bindWriterEpoch?.(subagent_id);

    if (grantIds.length > 0) {
      try {
        for (const leaseId of grantIds) {
          const grant = store.transferGrant(leaseId, subagent_id, { from: parentWriter });
          entry.grants.push({ lease_id: leaseId, path: grant.path, from: grant.from });
        }
      } catch (err) {
        entry.cancelRequested = true;
        entry.status = 'cancelled';
        entry.last_event = 'grant_failed';
        await finalizeEntry(entry);
        throw err;
      }
    }

    emit(
      entry,
      'queued',
      entry.grants.length > 0 ? `grants:${entry.grants.map((g) => g.path).join(',')}` : undefined,
    );
    schedule(entry);
    return entry;
  }

  function waitEntry(entry, context, timeoutMs = null) {
    if (entry.terminal) return Promise.resolve(resultOf(entry));
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const signal = context?.abortSignal;
      let abortFn = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && abortFn) signal.removeEventListener('abort', abortFn);
        entry.waiters.delete(doneFn);
      };
      const doneFn = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(resultOf(entry));
      };
      abortFn = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new AppError('E_CANCELLED', 'subagent wait aborted'),
        );
      };
      entry.waiters.add(doneFn);
      if (timeoutMs !== null && timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ ...resultOf(entry), timed_out: true });
        }, timeoutMs);
      }
      if (signal) {
        if (signal.aborted) abortFn();
        else signal.addEventListener('abort', abortFn, { once: true });
      }
    });
  }

  async function waitMany(ids, timeoutMs, context) {
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id)) {
      fail('E_INVALID_ARG', 'ids must be a non-empty array of subagent_id strings');
    }
    const targets = ids.map((id) => {
      const entry = entries.get(id);
      if (!entry) fail('E_NOT_FOUND', 'unknown subagent', { subagent_id: id });
      return entry;
    });
    const waitMs = timeoutMs === undefined ? 30000 : timeoutMs;
    if (!Number.isInteger(waitMs) || waitMs < 0) {
      fail('E_INVALID_ARG', 'timeout_ms must be a non-negative integer');
    }
    const pending = targets.filter((entry) => !entry.terminal);
    if (pending.length === 0) {
      return { timed_out: false, results: ids.map((id) => resultOf(entries.get(id))) };
    }
    const signal = context?.abortSignal;
    const timedOut = await new Promise((resolve, reject) => {
      let remaining = pending.length;
      let settled = false;
      let timer = null;
      let abortFn = null;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && abortFn) signal.removeEventListener('abort', abortFn);
        for (const entry of pending) entry.waiters.delete(onDone);
        if (error) reject(error);
        else resolve(value);
      };
      const onDone = () => {
        remaining -= 1;
        if (remaining <= 0) finish(false);
      };
      abortFn = () =>
        finish(
          null,
          signal?.reason instanceof Error
            ? signal.reason
            : new AppError('E_CANCELLED', 'subagent wait aborted'),
        );
      for (const entry of pending) entry.waiters.add(onDone);
      timer = setTimeout(() => finish(true), waitMs);
      if (signal) {
        if (signal.aborted) abortFn();
        else signal.addEventListener('abort', abortFn, { once: true });
      }
    });
    return { timed_out: timedOut, results: ids.map((id) => resultOf(entries.get(id))) };
  }

  function status(id) {
    const entry = entries.get(id);
    if (!entry) fail('E_NOT_FOUND', 'unknown subagent', { subagent_id: id });
    return {
      subagent_id: entry.subagent_id,
      name: entry.name,
      status: entry.status,
      depth: entry.depth,
      parent_run_id: entry.parent_run_id,
      ...(entry.last_event !== null && entry.last_event !== undefined
        ? { last_event: entry.last_event }
        : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.status === 'completed' ? { result: entry.result } : {}),
    };
  }

  async function cancelOne(entry, { release = false } = {}) {
    if (entry.terminal) return { subagent_id: entry.subagent_id, status: entry.status };
    if (release) entry.releaseGrantsOnCleanup = true;
    if (entry.status === 'queued') {
      entry.cancelRequested = true;
      entry.status = 'cancelled';
      entry.last_event = 'cancelled';
      const idx = queue.indexOf(entry.subagent_id);
      if (idx >= 0) queue.splice(idx, 1);
      await finalizeEntry(entry);
      return { subagent_id: entry.subagent_id, status: entry.status };
    }
    entry.cancelRequested = true;
    if (harness && entry.anchor_task_id !== null && entry.anchor_task_id !== undefined) {
      try {
        await harness.abortTask(entry.anchor_task_id, BACKGROUND_CONTEXT);
      } catch {
        // ignore anchor abort failure
      }
    }
    if (entry.done) await entry.done.catch(() => {});
    if (!entry.terminal) await finalizeEntry(entry);
    return { subagent_id: entry.subagent_id, status: entry.status };
  }

  function collectSubtree(id) {
    const ids = [];
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || ids.includes(cur) || !entries.has(cur)) continue;
      ids.push(cur);
      for (const entry of entries.values()) {
        if (entry.parent_subagent_id === cur) stack.push(entry.subagent_id);
      }
    }
    return ids;
  }

  async function cancel(id, options = {}) {
    if (!entries.has(id)) fail('E_NOT_FOUND', 'unknown subagent', { subagent_id: id });
    const ids = collectSubtree(id);
    for (const cur of ids) {
      const entry = entries.get(cur);
      if (!entry) continue;
      try {
        await cancelOne(entry, options);
      } catch {
        // best-effort cascade
      }
    }
    return { subagent_id: id, status: entries.get(id)?.status ?? 'unknown' };
  }

  async function cancelAll(options = {}) {
    const ids = [...entries.values()]
      .filter(
        (entry) =>
          !entry.terminal &&
          (options.conversation_id === undefined || entry.parent_conversation_id === options.conversation_id),
      )
      .map((entry) => entry.subagent_id);
    let cancelled = 0;
    await Promise.all(
      ids.map(async (id) => {
        const entry = entries.get(id);
        if (!entry || entry.terminal) return;
        await cancelOne(entry, options).catch(() => {});
        cancelled += 1;
      }),
    );
    return { cancelled };
  }

  async function shutdown() {
    closed = true;
    const queuedIds = queue.splice(0);
    for (const id of queuedIds) {
      const entry = entries.get(id);
      if (entry && !entry.terminal) await cancelOne(entry, { release: true }).catch(() => {});
    }
    await cancelAll({ release: true }).catch(() => {});
  }

  return {
    attach,
    maxDepth,
    maxConcurrent,
    defaultMaxSteps,
    forConversation: (conversationId) => byConversation.get(conversationId) ?? null,
    spawn,
    waitEntry,
    waitMany,
    status,
    cancel,
    cancelAll,
    shutdown,
    list: () =>
      [...entries.values()].map((entry) => ({
        subagent_id: entry.subagent_id,
        name: entry.name,
        status: entry.status,
        depth: entry.depth,
        parent_run_id: entry.parent_run_id,
        parent_subagent_id: entry.parent_subagent_id,
      })),
  };
}

export function createSubagentTools(manager) {
  const tool = (name, label, description, parameters, run) =>
    defineTool({
      name,
      label,
      description,
      parameters,
      execute: async (args, api, context) => {
        try {
          return await run(args ?? {}, api, context);
        } catch (err) {
          return errorResult(err);
        }
      },
    });

  return [
    tool(
      'task',
      'Task (Subagent)',
      'Delegate a self-contained task to a subagent conversation owned by a durable task. The child does not inherit the parent transcript; context arrives only via prompt, context_files (workspace paths read as committed files) or grants (parent lease_ids transferred to the child). wait=true (default) blocks and returns {subagent_id,status,result,usage}; wait=false returns subagent_id at once for task_wait.',
      {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          name: { type: 'string' },
          context_files: { type: 'array', items: { type: 'string' } },
          grants: { type: 'array', items: { type: 'string' } },
          wait: { type: 'boolean' },
          model: { type: 'string' },
          max_steps: { type: 'integer' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      async (args, api, context) => {
        const entry = await manager.spawn(args, api, context);
        if (args.wait === false) {
          return okResult({ subagent_id: entry.subagent_id, name: entry.name, status: entry.status });
        }
        let result;
        try {
          result = await manager.waitEntry(entry, context);
        } catch (err) {
          await manager.cancel(entry.subagent_id).catch(() => {});
          throw err;
        }
        if (result.status === 'failed' || result.status === 'cancelled') {
          const body = subagentFailure(entry);
          return { output: [{ type: 'text', text: JSON.stringify(body) }], isError: true, details: body };
        }
        return okResult(result);
      },
    ),
    tool(
      'task_status',
      'Task Status',
      'Show a subagent status: queued|running|completed|failed|cancelled with last_event and depth.',
      {
        type: 'object',
        properties: { subagent_id: { type: 'string' } },
        required: ['subagent_id'],
        additionalProperties: false,
      },
      async (args) => okResult(manager.status(args.subagent_id)),
    ),
    tool(
      'task_wait',
      'Task Wait',
      'Wait for subagents to reach a terminal state. Returns results in ids order plus timed_out.',
      {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' } },
          timeout_ms: { type: 'integer' },
        },
        required: ['ids'],
        additionalProperties: false,
      },
      async (args, _api, context) => okResult(await manager.waitMany(args.ids, args.timeout_ms, context)),
    ),
    tool(
      'task_cancel',
      'Task Cancel',
      'Cancel a subagent and its descendants: aborts its child run, returns or releases its leases, keeps panel drafts.',
      {
        type: 'object',
        properties: { subagent_id: { type: 'string' } },
        required: ['subagent_id'],
        additionalProperties: false,
      },
      async (args) => okResult(await manager.cancel(args.subagent_id)),
    ),
  ];
}
