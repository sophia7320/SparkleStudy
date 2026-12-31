import fs from 'node:fs';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function trace(record) {
  const file = process.env.POC4_TRACE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...record })}\n`);
  } catch {
    // tracing is best-effort
  }
}

function toolUse(...calls) {
  return fauxAssistantMessage(calls, { stopReason: 'toolUse' });
}

function stop(text) {
  return fauxAssistantMessage(text, { stopReason: 'stop' });
}

function turn(context) {
  const messages = context.messages ?? [];
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      userIndex = i;
      break;
    }
  }
  const userMessage = userIndex >= 0 ? messages[userIndex] : null;
  const userText = textOf(userMessage?.content).trim();
  const results =
    userIndex >= 0
      ? messages
          .slice(userIndex + 1)
          .filter((m) => m.role === 'toolResult')
          .map((m) => ({ toolName: m.toolName, text: textOf(m.content).trim(), isError: m.isError === true }))
      : [];
  return { messages, userText, results };
}

function call(name, args) {
  return fauxToolCall(name, args);
}

/**
 * Deterministic faux-provider script for POC-4 (subagents). Returns undefined for prompts this
 * script does not recognize so the POC-1/3 mock script keeps handling them.
 */
export async function buildPoc4Response(context, options) {
  const { messages, userText, results } = turn(context);

  if (
    !userText.startsWith('P4_') &&
    !userText.startsWith('CHILD:') &&
    !userText.startsWith('DEPTH:') &&
    !userText.startsWith('HOLD:') &&
    userText !== 'FAIL_CHILD' &&
    userText !== 'LOOP_FOREVER'
  ) {
    return undefined;
  }

  trace({
    userText,
    messageCount: messages.length,
    roles: messages.map((m) => m.role),
    includesParentMarker: messages.some((m) => m.role === 'user' && textOf(m.content).includes('P4_')),
    toolResultCount: results.length,
  });

  // ---------- child prompts ----------
  if (userText.startsWith('HOLD:')) {
    const match = /^HOLD:(\d+)/.exec(userText);
    const delay = match ? Number(match[1]) : 200;
    try {
      await sleep(delay, options?.signal);
    } catch {
      return fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'hold aborted' });
    }
    return stop(`held:${userText}`);
  }

  if (userText === 'FAIL_CHILD') {
    return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'simulated child failure' });
  }

  if (userText === 'LOOP_FOREVER') {
    return toolUse(call('task_status', { subagent_id: 'sub_nonexistent' }));
  }

  if (userText.startsWith('DEPTH:')) {
    const level = Number(userText.slice('DEPTH:'.length));
    if (level <= 3) {
      if (results.length === 0) {
        return toolUse(call('task', { prompt: `DEPTH:${level + 1}`, name: `depth${level + 1}`, wait: true }));
      }
      return stop(`depth-${level}:${results[0].text}`);
    }
    return stop(`unexpected-depth-${level}`);
  }

  if (userText.startsWith('CHILD:')) {
    const suffix = userText.slice('CHILD:'.length);
    if (suffix.startsWith('USE_CONTEXT')) {
      return stop(`context-seen:${userText.includes('context-note-123')}`);
    }
    if (suffix === 'SPAWN_GRANDCHILD') {
      if (results.length === 0) {
        return toolUse(call('task', { prompt: 'CHILD:grandchild-leaf', name: 'grand', wait: true }));
      }
      return stop(`nested-child:${results[0].text}`);
    }
    if (suffix === 'WRITE_AND_EDIT') {
      if (results.length === 0) {
        return toolUse(
          call('fs_write', { path: 'grant/file.txt', content: 'hello from child\n', mode: 'create' }),
        );
      }
      if (results.length === 1) {
        return toolUse(
          call('fs_edit', {
            path: 'grant/file.txt',
            edits: [{ old: 'hello from child', new: 'edited by child' }],
          }),
        );
      }
      if (results.length === 2) {
        return toolUse(call('res_status', { path: 'grant/file.txt' }));
      }
      const status = parseJson(results[2].text);
      return stop(
        `child-writer:${status?.writing?.writer ?? 'none'};write:${results[0].text};edit:${results[1].text}`,
      );
    }
    if (suffix.startsWith('GRANTED_RELEASE:')) {
      const leaseId = suffix.slice('GRANTED_RELEASE:'.length);
      if (results.length === 0) return toolUse(call('res_release', { lease_id: leaseId }));
      return stop(`child-released:${results[0].text}`);
    }
    if (suffix === 'WRITE_UNGRANTED') {
      if (results.length === 0) {
        return toolUse(call('fs_write', { path: 'ungranted/secret.txt', content: 'should fail' }));
      }
      return stop(`ungranted-result:${results[0].text}`);
    }
    if (suffix === 'SELF_LOCK') {
      if (results.length === 0) {
        return toolUse(call('res_lock', { path: 'childself/file.txt', wait_ms: 1000 }));
      }
      if (results.length === 1) {
        const lease = parseJson(results[0].text);
        if (!lease?.lease_id) return stop(`self-lock-failed:${results[0].text}`);
        return toolUse(
          call('fs_write', { path: 'childself/file.txt', content: 'self locked by child', mode: 'create' }),
        );
      }
      return stop(`self-lock-ok:${results[1].text}`);
    }
    return stop(`child:${suffix}`);
  }

  // ---------- parent orchestration prompts ----------
  if (userText === 'P4_PARALLEL') {
    if (results.length === 0) {
      return toolUse(
        call('task', { prompt: 'CHILD:hello A', name: 'A', wait: true }),
        call('task', { prompt: 'CHILD:hello B', name: 'B', wait: true }),
      );
    }
    return stop(`PARENT_PARALLEL:${results.map((r) => r.text).join('|')}`);
  }

  if (userText === 'P4_CONTEXT') {
    if (results.length === 0) {
      return toolUse(
        call('task', {
          prompt: 'CHILD:USE_CONTEXT',
          name: 'ctx-reader',
          context_files: ['ctx/note.md'],
          wait: true,
        }),
      );
    }
    return stop(`PARENT_CONTEXT:${results[0].text}`);
  }

  if (userText === 'P4_NESTED') {
    if (results.length === 0) {
      return toolUse(call('task', { prompt: 'CHILD:SPAWN_GRANDCHILD', name: 'parent-child', wait: true }));
    }
    return stop(`PARENT_NESTED:${results[0].text}`);
  }

  if (userText === 'P4_DEPTH') {
    if (results.length === 0) {
      return toolUse(call('task', { prompt: 'DEPTH:1', name: 'depth1', wait: true }));
    }
    return stop(`PARENT_DEPTH:${results[0].text}`);
  }

  if (userText === 'P4_CONCURRENCY') {
    if (results.length === 0) {
      return toolUse(
        ...[0, 1, 2, 3, 4].map((i) =>
          call('task', { prompt: `HOLD:700 child-${i}`, name: `q${i}`, wait: false }),
        ),
      );
    }
    if (results.length === 5) {
      const ids = results.map((r) => parseJson(r.text)?.subagent_id).filter(Boolean);
      return toolUse(call('task_wait', { ids, timeout_ms: 15000 }));
    }
    return stop(`PARENT_CONCURRENCY:${results[5].text}`);
  }

  if (userText === 'P4_CHILD_FAIL') {
    if (results.length === 0) {
      return toolUse(call('task', { prompt: 'FAIL_CHILD', name: 'failing', wait: true }));
    }
    return stop(`PARENT_FAIL:${results[0].text}`);
  }

  if (userText === 'P4_MAXSTEPS') {
    if (results.length === 0) {
      return toolUse(call('task', { prompt: 'LOOP_FOREVER', name: 'looper', wait: true, max_steps: 2 }));
    }
    return stop(`PARENT_MAXSTEPS:${results[0].text}`);
  }

  if (userText === 'P4_GRANT') {
    if (results.length === 0) {
      return toolUse(call('res_lock', { path: 'grant/file.txt', wait_ms: 2000 }));
    }
    const lease = parseJson(results[0].text)?.lease_id;
    if (results.length === 1) {
      return toolUse(
        call('task', {
          prompt: 'CHILD:WRITE_AND_EDIT',
          name: 'grant-writer',
          grants: [lease],
          wait: true,
        }),
      );
    }
    if (results.length === 2) return toolUse(call('res_status', { path: 'grant/file.txt' }));
    if (results.length === 3) {
      const after = parseJson(results[2].text)?.writing?.writer;
      return toolUse(call('res_release', { lease_id: lease }));
    }
    if (results.length === 4) return toolUse(call('res_status', { path: 'grant/file.txt' }));
    return stop(
      `PARENT_GRANT:${results[1].text}|writer-after:${parseJson(results[2].text)?.writing?.writer ?? 'none'}|release:${results[3].text}|after-release:${JSON.stringify(parseJson(results[4].text)?.writing ?? null)}`,
    );
  }

  if (userText === 'P4_GRANT_RELEASE') {
    if (results.length === 0) return toolUse(call('res_lock', { path: 'grant/release.txt', wait_ms: 2000 }));
    const lease = parseJson(results[0].text)?.lease_id;
    if (results.length === 1) {
      return toolUse(
        call('task', {
          prompt: `CHILD:GRANTED_RELEASE:${lease}`,
          name: 'grant-releaser',
          grants: [lease],
          wait: true,
        }),
      );
    }
    if (results.length === 2) return toolUse(call('res_status', { path: 'grant/release.txt' }));
    return stop(
      `PARENT_GRANT_RELEASE:${results[1].text}|writer:${parseJson(results[2].text)?.writing?.writer ?? 'none'}`,
    );
  }

  if (userText === 'P4_UNGRANTED') {
    if (results.length === 0) {
      return toolUse(call('res_lock', { path: 'ungranted/secret.txt', wait_ms: 2000 }));
    }
    const lease = parseJson(results[0].text)?.lease_id;
    if (results.length === 1) {
      return toolUse(call('task', { prompt: 'CHILD:WRITE_UNGRANTED', name: 'ungranted-writer', wait: true }));
    }
    if (results.length === 2) {
      return toolUse(call('task', { prompt: 'CHILD:SELF_LOCK', name: 'self-locker', wait: true }));
    }
    if (results.length === 3) return toolUse(call('res_status', { path: 'childself/file.txt' }));
    if (results.length === 4) return toolUse(call('res_release', { lease_id: lease }));
    return stop(
      `PARENT_UNGRANTED:${results[1].text}|self:${results[2].text}|childself:${JSON.stringify(parseJson(results[3].text)?.writing ?? null)}|release:${results[4].text}`,
    );
  }

  if (userText === 'P4_CANCEL') {
    if (results.length === 0) return toolUse(call('res_lock', { path: 'cancel/file.txt', wait_ms: 2000 }));
    const lease = parseJson(results[0].text)?.lease_id;
    if (results.length === 1) {
      return toolUse(
        call('task', {
          prompt: 'HOLD:6000 cancel-child',
          name: 'cancelme',
          grants: [lease],
          wait: false,
        }),
      );
    }
    if (results.length === 2) {
      const id = parseJson(results[1].text)?.subagent_id;
      return toolUse(call('task_wait', { ids: [id], timeout_ms: 20000 }));
    }
    return stop(`PARENT_CANCEL_UNEXPECTED:${results[2].text}`);
  }

  if (userText === 'P4_TASKCANCEL') {
    if (results.length === 0) {
      return toolUse(call('task', { prompt: 'HOLD:5000 cancel-tool-child', name: 'tcancel', wait: false }));
    }
    const id = parseJson(results[0].text)?.subagent_id;
    if (results.length === 1) return toolUse(call('task_cancel', { subagent_id: id }));
    if (results.length === 2) return toolUse(call('task_status', { subagent_id: id }));
    return stop(`PARENT_TASKCANCEL:${results[1].text}|status:${results[2].text}`);
  }

  return undefined;
}
