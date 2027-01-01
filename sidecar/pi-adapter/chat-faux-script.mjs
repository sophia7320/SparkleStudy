import fs from 'node:fs';
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText } from '@earendil-works/pi-ai';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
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
          .filter((message) => message.role === 'toolResult')
          .map((message) => ({ toolName: message.toolName, text: textOf(message.content).trim(), isError: message.isError === true }))
      : [];
  return { messages, userText, results };
}

function trace(record) {
  const file = process.env.MVP1_TRACE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...record })}\n`);
  } catch {
    // trace is best-effort test instrumentation
  }
}

function toolUse(...calls) {
  return fauxAssistantMessage(calls, { stopReason: 'toolUse' });
}

function stop(text) {
  return fauxAssistantMessage(text, { stopReason: 'stop' });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => resolve(true), ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

export function installChatFauxScript(faux) {
  const step = async (context, options) => {
    const { messages, userText, results } = turn(context);
    const systemTexts = messages
      .filter((message) => message.role === 'system')
      .map((message) => getSystemMessageText(message));
    const systemText = systemTexts.join('\n');
    trace({
      userText,
      systemText,
      systemTexts,
      roles: messages.map((message) => message.role),
      resultCount: results.length,
      reasoning: options?.reasoning ?? null,
    });

    if (userText.startsWith('你是会话标题生成器')) {
      if (userText.includes('AUTO_NAMING_EMPTY_TITLE')) return stop('「」。');
      return stop('「自动标题测试」。');
    }

    if (userText.startsWith('RENAME_AGENT_EMPTY')) {
      if (results.length === 0) return toolUse(fauxToolCall('chat_rename', { title: '   ' }));
      return stop(`RENAME_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RENAME_AGENT_LONG')) {
      if (results.length === 0) return toolUse(fauxToolCall('chat_rename', { title: 'X'.repeat(81) }));
      return stop(`RENAME_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RENAME_AGENT|')) {
      const title = userText.slice('RENAME_AGENT|'.length).trim();
      if (results.length === 0) return toolUse(fauxToolCall('chat_rename', { title }));
      return stop(`RENAME_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RENAME_SUBAGENT')) {
      if (results.length === 0) return toolUse(fauxToolCall('task', { prompt: 'RENAME_CHILD', name: 'rename-child' }));
      return stop(`RENAME_SUBAGENT_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RENAME_CHILD')) {
      if (results.length === 0) return toolUse(fauxToolCall('chat_rename', { title: '子代理标题' }));
      return stop(`RENAME_CHILD_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RISK_DELETE:')) {
      const target = userText.slice('RISK_DELETE:'.length).trim();
      if (results.length === 0) {
        return toolUse(fauxToolCall('fs_delete', { path: target }));
      }
      return stop(`RISK_DELETE_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('RISK_WRITE:')) {
      const target = userText.slice('RISK_WRITE:'.length).trim();
      if (results.length === 0) {
        return toolUse(fauxToolCall('fs_write', { path: target, content: 'RISK_WRITE_CONTENT\n' }));
      }
      return stop(`RISK_WRITE_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('MVP1_HOLD:')) {
      const match = /^MVP1_HOLD:(\d+)/.exec(userText);
      const ms = match ? Number(match[1]) : 200;
      const completed = await sleep(ms, options?.signal);
      if (!completed || options?.signal?.aborted) {
        return fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'hold aborted' });
      }
      return stop(`held:${ms}`);
    }

    if (userText.startsWith('BASH_TOOL_CHECK')) {
      if (results.length === 0) {
        return toolUse(
          fauxToolCall('bash', {
            command: "printf 'BASH_FAUX_FILE' > bash-ai.txt; printf 'BASH_FAUX_OUT'; printf 'BASH_FAUX_ERR' >&2",
          }),
        );
      }
      return stop(`BASH_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('TOOL_MD_CHECK')) {
      if (results.length === 0) {
        return toolUse(fauxToolCall('fs_read', { path: 'md-tool.md' }));
      }
      return stop(`TOOL_MD_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('TOOL_JSON_CHECK')) {
      if (results.length === 0) {
        return toolUse(fauxToolCall('fs_read', { path: 'json-tool.md' }));
      }
      if (results.length === 1) {
        return toolUse(fauxToolCall('skill_list', {}));
      }
      return stop(`TOOL_JSON_RESULT:${results[1]?.text ?? ''}`);
    }

    if (userText.startsWith('BASH_CANCEL_CHECK')) {
      if (results.length === 0) {
        return toolUse(fauxToolCall('bash', { command: 'sleep 31.737 & wait' }));
      }
      return stop('BASH_CANCEL_FINISHED');
    }

    if (userText.startsWith('THINK_SUBAGENT')) {
      if (results.length === 0) {
        return toolUse(fauxToolCall('task', { prompt: 'THINK_CHILD', name: 'think-child' }));
      }
      return stop(`THINK_SUBAGENT_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('MVP1_EVENT_TOOLS')) {
      if (results.length === 0) {
        return toolUse(fauxToolCall('event_append', { subject: 'math', kind: 'note.test', payload: { value: 42, note: 'from ai' } }));
      }
      if (results.length === 1) {
        return toolUse(fauxToolCall('event_append', { kind: 'root.test', payload: { root: true } }));
      }
      if (results.length === 2) {
        return toolUse(fauxToolCall('event_query', { subject: 'math', kind: 'note.test', limit: 10 }));
      }
      return stop(`EVENT_QUERY_RESULT:${results[2]?.text ?? ''}`);
    }

    if (userText.startsWith('REF_LIST|')) {
      const [, refId, pathArg] = userText.split('|');
      if (results.length === 0) {
        const args = { ref_id: refId };
        if (pathArg) args.path = pathArg;
        return toolUse(fauxToolCall('ref_list', args));
      }
      return stop(`REF_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('REF_READ|')) {
      const [, refId, pathArg, pageArg] = userText.split('|');
      if (results.length === 0) {
        const args = { ref_id: refId, path: pathArg };
        if (pageArg) args.page = Number(pageArg);
        return toolUse(fauxToolCall('ref_read', args));
      }
      return stop(`REF_RESULT:${results[0]?.text ?? ''}`);
    }

    if (userText.startsWith('MVP1_ROOT_EDIT')) {
      if (results.length === 0) {
        return toolUse(
          fauxToolCall('fs_write', { path: 'AGENTS.md', content: '# AGENTS\nAI_UPDATED_AGENTS_MARKER\n' }),
          fauxToolCall('fs_write', { path: 'preferences.md', content: '# Preferences\nAI_UPDATED_PREFS_MARKER\n' }),
        );
      }
      return stop('root files updated');
    }

    if (userText.startsWith('ONBOARD_INIT') || userText.includes('请查看当前工作区')) {
      if (results.length === 0) {
        return toolUse(
          fauxToolCall('fs_write', { path: 'AGENTS.md', content: '# AGENTS\nONBOARD_AGENTS_MARKER\n' }),
          fauxToolCall('fs_write', { path: 'SOUL.md', content: '# SOUL\nONBOARD_SOUL_MARKER\n' }),
          fauxToolCall('fs_write', { path: 'preferences.md', content: '# Preferences\nONBOARD_PREFS_MARKER\n' }),
        );
      }
      if (results.length === 3) {
        return toolUse(
          fauxToolCall('fs_write', { path: 'math/STRUCTURE.md', content: '# math layout\nONBOARD_STRUCTURE_MARKER\n' }),
          fauxToolCall('fs_write', {
            path: 'math/welcome.html',
            content: '<!doctype html><html><body>welcome</body></html>',
          }),
        );
      }
      return stop('onboarded');
    }

    return stop(`MVP1 faux reply: ${userText}`);
  };
  faux.setResponses(Array.from({ length: 5000 }, () => step));
}
