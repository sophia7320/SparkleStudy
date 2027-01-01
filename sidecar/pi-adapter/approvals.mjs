import crypto from 'node:crypto';
import { AppError, fail } from '../host/errors.mjs';

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120000;

function denied(approvalId, reason, extra = {}) {
  const err = new AppError('E_DENIED', `high-risk tool call denied (${reason})`, {
    approval_id: approvalId,
    reason,
    ...extra,
  });
  return err;
}

function summarizeArgs(args, max = 300) {
  const text = JSON.stringify(args ?? {});
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * In-memory approval gate for AI-initiated high-risk tool calls.
 * Pending requests are never persisted: process exit drops them => denied.
 */
export function createApprovalGate({ onEvent = null, timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS } = {}) {
  const pending = new Map();
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_APPROVAL_TIMEOUT_MS;

  function settle(entry, approved, reason) {
    if (!entry || entry.settled) return false;
    entry.settled = true;
    pending.delete(entry.approval_id);
    clearTimeout(entry.timer);
    entry.abortSignal?.removeEventListener('abort', entry.onAbort);
    if (approved) entry.resolve(entry.approval_id);
    else entry.reject(denied(entry.approval_id, reason, { tool: entry.tool, decision: 'deny' }));
    return true;
  }

  function request({ tool, args, run_id, conversation_id, tool_call_id, abortSignal } = {}) {
    const approval_id = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const payload = { tool, args: args ?? {}, run_id, conversation_id, tool_call_id, approval_id };
    if (abortSignal?.aborted) {
      return Promise.reject(denied(approval_id, 'cancelled', { tool, decision: 'deny' }));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        approval_id,
        tool,
        run_id,
        conversation_id,
        tool_call_id,
        settled: false,
        resolve,
        reject,
        abortSignal: abortSignal ?? null,
        onAbort: null,
        timer: null,
      };
      pending.set(approval_id, entry);
      entry.timer = setTimeout(() => settle(entry, false, 'timeout'), timeout);
      entry.timer.unref?.();
      if (abortSignal) {
        entry.onAbort = () => settle(entry, false, 'cancelled');
        abortSignal.addEventListener('abort', entry.onAbort, { once: true });
      }
      onEvent?.({
        type: 'approval.request',
        ts: Date.now(),
        approval_id,
        run_id: run_id ?? null,
        conversation_id: conversation_id ?? null,
        tool,
        args: payload.args,
        args_summary: summarizeArgs(payload.args),
        tool_call_id: tool_call_id ?? null,
        timeout_ms: timeout,
      });
    });
  }

  function respond({ approval_id, decision } = {}) {
    if (typeof approval_id !== 'string' || approval_id.length === 0) {
      fail('E_INVALID_ARG', 'approval_id must be a non-empty string');
    }
    if (decision !== 'approve' && decision !== 'deny') {
      fail('E_INVALID_ARG', 'decision must be "approve" or "deny"');
    }
    const entry = pending.get(approval_id);
    if (!entry) fail('E_NOT_FOUND', 'approval is not pending', { approval_id });
    settle(entry, decision === 'approve', decision === 'approve' ? 'approved' : 'user_denied');
    return { approval_id, decision, resolved: true };
  }

  function cancelForRun(runId, reason = 'cancelled') {
    for (const entry of [...pending.values()]) {
      if (runId === undefined || runId === null || entry.run_id === runId) {
        settle(entry, false, reason);
      }
    }
  }

  function cancelForConversation(conversationId, reason = 'cancelled') {
    for (const entry of [...pending.values()]) {
      if (entry.conversation_id === conversationId) settle(entry, false, reason);
    }
  }

  function cancelAll(reason = 'cancelled') {
    for (const entry of [...pending.values()]) settle(entry, false, reason);
  }

  return { request, respond, cancelForRun, cancelForConversation, cancelAll };
}
