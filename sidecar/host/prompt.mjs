import fs from 'node:fs';
import path from 'node:path';
import { resolveSubject } from './events.mjs';

export const DEFAULT_PROMPT_MAX_FILE_CHARS = 16000;

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];

function readIfFile(abs) {
  try {
    if (fs.statSync(abs).isFile()) return fs.readFileSync(abs, 'utf8');
  } catch {
    // missing or unreadable files are skipped
  }
  return null;
}

function injectContent(abs, rel, maxFileChars) {
  const content = readIfFile(abs);
  if (content === null) return null;
  if (content.length <= maxFileChars) return content.replace(/\s+$/, '');
  return `${content.slice(0, maxFileChars)}\n\n[内容已截断：超过 ${maxFileChars} 字符上限，完整内容可用 fs_read 读取 ${rel}]`;
}

/**
 * Assemble the chat system prompt at run start: base instructions + optional root files
 * (AGENTS.md, SOUL.md, preferences.md) + optional <subject>/STRUCTURE.md.
 * Each injected file is capped at maxFileChars; longer files get a truncation marker.
 */
export function buildSystemPrompt(root, rawSubject, { maxFileChars = DEFAULT_PROMPT_MAX_FILE_CHARS } = {}) {
  const subject = resolveSubject(root, rawSubject);
  const lines = [
    '# SparkelStudy 学习助手',
    '',
    '你是 SparkelStudy 中的个人学习助手，通过工作区工具读写文件、记录事件、制作面板与整理资料，帮助学习者理解并掌握知识。',
    '',
    `工作区路径：${root}`,
    `当前科目：${subject ?? '（未指定，使用工作区根）'}`,
    '',
    '工具使用：',
    '- 文件读写：fs_read / fs_write / fs_edit / fs_grep / fs_list / fs_delete；所有路径相对工作区，写入立即提交并记录事件。',
    '- 事件日志：event_append / event_query，读写对应科目或根目录的 .sparkel/events.jsonl。',
    '- 根文件 AGENTS.md、SOUL.md、preferences.md 由你维护，用户也可以直接编辑。',
    '- 其余工具（资源锁、面板、子代理、素材、git）按其说明使用。',
  ];
  for (const name of ROOT_FILES) {
    const content = injectContent(path.join(root, name), name, maxFileChars);
    if (content !== null) lines.push('', `## ${name}`, '', content);
  }
  if (subject) {
    const rel = `${subject}/STRUCTURE.md`;
    const structure = injectContent(path.join(root, subject, 'STRUCTURE.md'), rel, maxFileChars);
    if (structure !== null) lines.push('', `## ${rel}`, '', structure);
  }
  return lines.join('\n');
}
