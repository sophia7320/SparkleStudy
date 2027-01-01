import fs from 'node:fs';
import path from 'node:path';
import { resolveSubject } from './events.mjs';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];
const HIDDEN_DIRS = new Set(['.git', '.sparkel']);

function readIfFile(abs) {
  try {
    if (fs.statSync(abs).isFile()) return fs.readFileSync(abs, 'utf8');
  } catch {
    // missing or unreadable files are skipped
  }
  return null;
}

function listSubjectDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !HIDDEN_DIRS.has(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Assemble the chat system prompt at run start: base instructions + factual workspace
 * status (missing root files / subject directories) + optional root files
 * (AGENTS.md, SOUL.md, preferences.md) + optional <subject>/STRUCTURE.md.
 */
export function buildSystemPrompt(root, rawSubject) {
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
  const missingRoot = ROOT_FILES.filter((name) => readIfFile(path.join(root, name)) === null);
  const subjectDirs = listSubjectDirs(root);
  lines.push(
    '',
    '工作区现状（宿主检测）：',
    `- 根文件：${missingRoot.length > 0 ? `缺少 ${missingRoot.join('、')}` : `${ROOT_FILES.join('、')} 均已存在`}`,
    `- 科目目录：${subjectDirs.length > 0 ? subjectDirs.join('、') : '暂无'}`,
  );
  for (const name of ROOT_FILES) {
    const content = readIfFile(path.join(root, name));
    if (content !== null) lines.push('', `## ${name}`, '', content.replace(/\s+$/, ''));
  }
  if (subject) {
    const structure = readIfFile(path.join(root, subject, 'STRUCTURE.md'));
    if (structure !== null) lines.push('', `## ${subject}/STRUCTURE.md`, '', structure.replace(/\s+$/, ''));
  }
  return lines.join('\n');
}
