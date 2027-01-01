import fs from 'node:fs';
import path from 'node:path';
import { resolveSubject } from './events.mjs';
import { knowledgeFilePath, knowledgeRelPath } from './knowledge.mjs';
import { confinedRealPath, readFileBounded } from './paths.mjs';
import { listSkills } from './skills.mjs';

export const DEFAULT_PROMPT_MAX_FILE_CHARS = 16000;
const SKILL_DESCRIPTION_MAX_CHARS = 120;

function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];
const HIDDEN_DIRS = new Set(['.git', '.sparkel']);

function confinedFile(root, abs) {
  // Symlinks must resolve inside the workspace and never alias .git/.sparkel; otherwise treat as missing.
  const real = confinedRealPath(root, abs);
  if (!real) return null;
  try {
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    // missing or unreadable files are skipped
    return null;
  }
}

function injectContent(root, abs, rel, maxFileChars) {
  const real = confinedFile(root, abs);
  if (real === null) return null;
  let read;
  try {
    // UTF-8 uses at most 3 bytes per UTF-16 code unit; cap before reading so huge files cannot OOM.
    read = readFileBounded(real, { maxBytes: maxFileChars * 4, rel, truncate: true });
  } catch {
    return null;
  }
  const content = read.data;
  if (!read.truncated && content.length <= maxFileChars) return content.replace(/\s+$/, '');
  return `${content.slice(0, maxFileChars)}\n\n[内容已截断：超过 ${maxFileChars} 字符上限，完整内容可用 fs_read 读取 ${rel}]`;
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
 * Each injected file is capped at maxFileChars; longer files get a truncation marker.
 */
export function buildSystemPrompt(root, rawSubject, { maxFileChars = DEFAULT_PROMPT_MAX_FILE_CHARS, refs = [] } = {}) {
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
    '- 外部文件夹引用：ref_list / ref_read 只能读取当前会话由用户授权的只读外部文件夹；path 必须为相对授权根的路径。',
    '- 事件日志：event_append / event_query，读写对应科目或根目录的 .sparkel/events.jsonl。',
    '- 根文件 AGENTS.md、SOUL.md、preferences.md 由你维护，用户也可以直接编辑。',
    '- bash：用 /bin/bash -c 执行命令，cwd 默认工作区根且必须位于工作区内，stdin 已关闭；非沙箱，以当前用户身份运行，可访问该用户可访问的一切路径；返回 exit_code、stdout、stderr、timed_out、duration_ms、truncated 等字段。',
    '- 内置技能：skill_list / skill_read 只读列出与读取随软件打包的内置技能正文；默认提示词只给名称与简介，需要时用 skill_read {name} 读取。',
    '- 面板：面板是无限画布（没有固定页面尺寸或篇幅限制），内容位于世界容器 #sparkel-world 中，坐标可为任意值（含负坐标与很大/很小坐标）；可用 position:absolute 把元素放在任意 left/top，普通流式布局也可用（世界初始宽度为视口宽度，原点在视口左上、缩放 1，不裁剪）。window.sparkel.canvas 提供 getView()、setView({x,y,scale})、resetView()、centerOn(wx,wy)、screenToWorld(sx,sy)、worldToScreen(wx,wy)；用户可在空白背景左键拖拽平移（a、button、input、select、textarea、label、summary、option、[contenteditable]、[role=button] 等交互元素与 [data-sparkel-interactive] 元素上不触发平移；给任意元素加 data-sparkel-interactive 可强制为交互元素），滚轮以鼠标位置为锚在 10%–800% 间缩放。panel_capture 截取当前视口（当前平移/缩放视图）。',
    '- 其余工具（资源锁、子代理、素材、git）按其说明使用。',
    '',
    '知识点记录：',
    '- 知识点保存在固定文件 KNOWLEDGE.jsonl（根为 <工作区>/KNOWLEDGE.jsonl，科目为 <科目>/KNOWLEDGE.jsonl），由你用 fs_read / fs_write / fs_edit 维护；宿主只读解析该文件，不提供写接口。',
    '- 每行一个 JSON 对象：必填 id（同科目内唯一的字符串）与 statement（高信息密度的语句）；可选 detail（工作区相对路径的详细解释文件）、panel（工作区相对路径的 .html 展示页）、tags（字符串数组）、links（同科目知识点引用数组，元素 {to, type?, label?}，to 为同科目知识点 id）、path（字符串数组，分类路径，如 ["函数","二次函数"]；最多 8 段、每段 trim 后非空且不超过 64 字符）、parent（同科目父知识点 id）、created_at、updated_at。',
    '- 可用可选的 path 与 parent 组织知识点的层级：path 把知识点归入分类路径，parent 把知识点挂到同科目另一个知识点下；两者可同时使用或省略（省略即顶层）。',
    '- 无效行、缺必填字段的行与重复 id 的行会被宿主跳过；指向不存在 id 的 links 保留并标记为 unresolved；越出工作区或无效的路径字段会被忽略；非法 path/parent 字段被忽略，parent 悬空、自引用或成环时知识点保留并降级为顶层（界面标注警告）。',
    '- 可在合适的时机把高信息密度知识点写入对应科目的 KNOWLEDGE.jsonl；是否记录与何时记录由你判断。',
    '',
    '会话命名：',
    '- 可在合适时（如明确当前对话主题后）调用 chat_rename {title} 为当前会话取一个简短名字（建议不超过 20 字）；仅主聊天会话可用。',
    '- 用户可以随时自行改会话名；用户改名后请尊重用户的选择。',
  ];
  const missingRoot = ROOT_FILES.filter((name) => confinedFile(root, path.join(root, name)) === null);
  const subjectDirs = listSubjectDirs(root);
  const knowledgeRel = knowledgeRelPath(subject);
  const skills = listSkills();
  const skillSummary =
    skills.length > 0
      ? skills
          .map((skill) => `${skill.name} — ${truncate(skill.description, SKILL_DESCRIPTION_MAX_CHARS)}`)
          .join('；')
      : '暂无';
  let knowledgeExists = false;
  {
    const real = confinedRealPath(root, knowledgeFilePath(root, subject));
    try {
      knowledgeExists = Boolean(real) && fs.statSync(real).isFile();
    } catch {
      knowledgeExists = false;
    }
  }
  lines.push(
    '',
    '本机工具（事实）：bash、uv、python3 可用。复杂文件解析、读取与理解（如 PDF、表格、编码、大文件）推荐用 `uv run python ...`；需要临时依赖时可用 `uv run --with <pkg> python ...`。',
    `内置技能（用 skill_read {name} 读取完整正文；skill_list 可列出）：${skillSummary}`,
    '',
    '工作区现状（宿主检测）：',
    `- 根文件：${missingRoot.length > 0 ? `缺少 ${missingRoot.join('、')}` : `${ROOT_FILES.join('、')} 均已存在`}`,
    `- 科目目录：${subjectDirs.length > 0 ? subjectDirs.join('、') : '暂无'}`,
    `- 当前知识点文件：${knowledgeRel}（${knowledgeExists ? '已存在' : '不存在'}）`,
  );
  for (const name of ROOT_FILES) {
    const content = injectContent(root, path.join(root, name), name, maxFileChars);
    if (content !== null) lines.push('', `## ${name}`, '', content);
  }
  if (subject) {
    const rel = `${subject}/STRUCTURE.md`;
    const structure = injectContent(root, path.join(root, subject, 'STRUCTURE.md'), rel, maxFileChars);
    if (structure !== null) lines.push('', `## ${rel}`, '', structure);
  }
  if (Array.isArray(refs) && refs.length > 0) {
    lines.push(
      '',
      '当前会话授权的外部文件夹（只读：只能用 ref_list / ref_read 读取，不可修改、删除、新建或重命名其中的内容）：',
      ...refs.map((ref) => `- ref_id=${ref.ref_id}；名称=${ref.name}；绝对路径=${ref.path}`),
    );
  }
  return lines.join('\n');
}
