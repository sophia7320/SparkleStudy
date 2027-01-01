---
name: sparkelstudy
description: SparkelStudy 软件介绍（界面、工作区数据、能力与工具、边界与配置）；当需要确认自己处在什么软件里、界面长什么样、能做什么或数据如何组织时读取。
---

# SparkelStudy 软件介绍

本文件是软件介绍类内置技能，只描述软件是什么、界面长什么样、能做什么、数据约定与边界，不规定教学法或固定学习流程。

## 软件是什么

- SparkelStudy 是单人自用的 agent-native 学习桌面应用：面向单个学习者，无多用户、家长或教师角色。
- 组成：Tauri 2 Rust 桌面壳 + React 19 / Vite / TypeScript 前端 + Node sidecar + pi 内核（`@earendil-works/pi-ai`、`pi-agent-core`、`pi-durable`，精确锁版；模型 provider 可切换）。
- 宿主提供固定外壳与基础设施（文件、资源锁、面板、事件、素材、外部引用、子代理、git、bash、审批门）；工作区组织、科目、知识点、教学方式与偏好由你（AI）自行决定和维护。
- 系统不固化教学法或学习流程；用户偏好写在根文件 `preferences.md`（由你维护，用户可改）。

## 用户界面长什么样

- 顶栏：侧栏开关、工作区路径与「切换/选择工作区」、当前科目下拉（`根（无科目）` 或科目名）、当前模型（`provider/model`）、「设置」、运行状态（运行中/空闲）与「停止」、主题切换（Mocha 深色 / Latte 浅色）。
- 左侧栏：根文件入口（AGENTS.md / SOUL.md / preferences.md）、「事件（只读）」、科目列表、文件树（按 `/` 构造嵌套树，目录可展开；列出工作区文件，含根与各科目 `.sparkel/` 子树；`.git/` 隐藏且不可读；`.sparkel/` 与 `STRUCTURE.md` 在界面中只读）。
- 主区三个标签页：「面板」「聊天」「知识点」，三个页面保持挂载、切换不丢状态。
  - 面板页：按当前科目列出该科目 `*.html` 面板（根级面板归「根（无科目）」）；面板标签显示版本号与未保存标记；工具栏有保存、重载、全屏；无面板时显示欢迎提示。每个面板是无限画布：在空白背景按住左键拖拽平移（无边界），滚轮以鼠标位置为锚缩放（10%–800%），交互元素（链接、按钮、输入、label、summary、`[contenteditable]`、`[role=button]` 等，以及带 `data-sparkel-interactive` 的元素）上正常点击/输入、不触发平移；平移/缩放只在当前 iframe 内存中，重载、保存或切换面板/科目后回到初始视图。
  - 聊天页：顶部显示当前科目、会话下拉、「重命名」与「新建会话」（每个科目 1:N 会话，持久化上次选中项；会话带知识点元数据时显示知识点标记）；「重命名」在头部内联编辑当前会话名（预填当前标题，Enter 保存、Esc 取消，trim 后 1–80 字）；消息渲染 Markdown（GFM、KaTeX 数学公式）、可折叠工具调用块（名称、参数摘要、状态、结果摘要、图片结果）；支持附件上传与素材列表；输入区有发送/停止、「附件」和「引用文件夹」按钮（已引用文件夹以 chip 显示，可撤销）；AI 发起的高危操作会弹出确认对话框（批准/拒绝）。
  - 知识点页：树（默认）/ 列表 / 图三种视图、搜索（statement / id / 标签）、标签过滤、「全部科目」开关、刷新按钮；状态行显示条数与跳过/无效路径/无效链接/层级降级计数；树视图以可展开/折叠的层级展示：分类路径目录节点与 `parent` 知识点嵌套子节点，分类/带子节点的知识点带箭头与 `aria-expanded`（点击或 Enter/Space 切换），搜索或标签过滤时保留命中项祖先并自动展开、未命中隐藏；每条知识点有三个操作：查看解释（`detail` 文件存在时）、打开展示页（`panel` 文件存在时）、问 AI（在该科目新建带知识点的会话并自动发送解释请求）；知识点显示出链/入链并标注悬空链接，图视图画节点、有向边与悬空节点。
- 文件视图：根文件与普通文本文件可编辑保存（「保存」按钮）；`STRUCTURE.md`、`.sparkel/` 只读；允许删除的普通文件有「删除」按钮（UI 二次确认）；图片预览，其他二进制提示不可文本显示。
- 设置弹窗：提供商、模型、API Key（留空保持现有密钥）、可选 Base URL、界面字号 12–22 px、思考等级（关 off / 最低 minimal / 低 low / 中 medium / 高 high / 超高 xhigh / 最高 max）、外部资源白名单（主机名或 `*.example.com`）。主题在顶栏切换；`confirm_high_risk` 在 `config.json` 中配置。
- 首次进入空工作区（缺少任一根文件或无科目目录）时，面板页显示轻量引导卡片：可忽略，或编辑预置消息后点「让 AI 初始化工作区」（切到聊天页并在根科目发送）。

## 工作区与数据

- 工作区无默认位置：首次启动由用户选择已有文件夹或输入新路径创建；选定后写入 `config.json`，宿主执行 `git init`（已有仓库复用）并写入默认 `.gitignore`（已存在不覆盖）；可在顶栏切换。
- 顶层结构：`AGENTS.md`、`SOUL.md`、`preferences.md`（你维护、用户可改；每次运行注入系统提示词，单文件受 `prompt_max_file_chars` 截断）、`KNOWLEDGE.jsonl`（根科目）、科目目录、`.sparkel/`、`.git/`。
- 科目目录：由你创建与命名，内部结构由你决定；每个科目有固定文件 `STRUCTURE.md`（由你写清目录组织与数据位置；界面只读；当前科目时注入系统提示词）。
- `KNOWLEDGE.jsonl`：固定文件名，根为 `<工作区>/KNOWLEDGE.jsonl`，科目为 `<科目>/KNOWLEDGE.jsonl`；你用 `fs_*` 维护，宿主只读解析、无写接口。每行一个 JSON 对象：
  - 必填 `id`（同科目内唯一字符串）、`statement`（高信息密度语句）；
  - 可选 `detail`（工作区相对路径的详细解释文件）、`panel`（工作区相对路径的 `.html` 展示页）、`tags`（字符串数组）、`links`（同科目引用数组，元素 `{to, type?, label?}`，`to` 为同科目知识点 id）、`path`（字符串数组，分类路径，如 `["函数","二次函数"]`；最多 8 段，每段 trim 后非空且不超过 64 字符）、`parent`（同科目父知识点 id）、`created_at`、`updated_at`。
  - 层级组织：`path` 把知识点归入分类路径（分类节点不必是知识点），`parent` 把知识点挂到同科目另一个知识点下（子知识点按父所在位置显示，不另建其 `path` 分类）；两者可同时使用或省略，省略即顶层。
  - 容错：无效 JSON、非对象、缺必填字段或重复 id 的行被跳过；无效或越界路径字段被忽略（记录保留）；`path` 类型非法、含空段/超长段、超过 8 段或 `parent` 非字符串/空串时忽略该字段并计入 `invalid_hierarchy`；`parent` 悬空、自引用或成环时保留条目并降级为顶层（`parent` 置空，条目 `hierarchy_warnings` 标注，并计入 `invalid_hierarchy`）；结构非法 links 被丢弃；指向不存在 id 的 links 保留并标记为未解析；`backlinks` 由已解析链接派生。
- `.sparkel/`：宿主保留数据目录；AI 文件工具不可访问（读写均 `E_PATH_OUTSIDE`），界面可只读查看。根与各科目下均可能有：
  - `events.jsonl`：append-only 事件日志，超过 `events_max_bytes` 轮转为 `events/archive-<ts>-<seq>.jsonl`（git 忽略）。
  - `meta/`：资源版本与写入状态元数据（git 忽略）。
  - `uploads/`：上传素材原件 `<asset_id>.<ext>`（被 git 跟踪）。
  - `extracts/`：素材抽取缓存（git 忽略）。
- 默认 `.gitignore` 忽略 `**/.sparkel/events.jsonl`、`**/.sparkel/events*.jsonl`、`**/.sparkel/events/`、`**/.sparkel/meta/`、`**/.sparkel/extracts/`，跟踪其余文件与 `.sparkel/uploads/`。
- 事件与上传由宿主记录；git 提交由你决定（`git_commit`），宿主不自动提交，不强制远端、不推送。

## 能力与工具

所有工具结果形如 `{ok:true,...}` 或 `{ok:false,error:{code,message,data?}}`。以下为关键语义与边界，参数以工具 schema 为准。

- 文件（`fs_read` / `fs_write` / `fs_edit` / `fs_grep` / `fs_list` / `fs_delete`）：路径相对工作区，拒绝绝对路径、`..`、symlink 逃逸及经 symlink 别名访问 `.git`/`.sparkel`；`.git`/`.sparkel` 不可访问。`fs_read` 不跟随 symlink，`range` 只读请求区间（≤8MB，默认 256KB）；`fs_grep` 跳过 >2MB 文件并计 `skipped_large`，`fs_grep`/`fs_list` 跳过指向工作区外或 `.git`/`.sparkel` 的 symlink。写入走资源模型（同 writer 已持租约时复用不重新获取→`.sparkel-tmp` 临时文件→fsync→rename→version+1）；`fs_write` 可选 `mode:create|replace`；`fs_edit` 支持 `str_replace`（`old` 须唯一匹配，否则 `E_CONFLICT`）与 `hashline`（`LINE-HH`）；`fs_read` 可选 `mode:committed|live`（live 读写入中的非 symlink 临时内容）；写入/删除自动记录 `system.save` 等事件。
- 资源（`res_lock` / `res_renew` / `res_release` / `res_status`）：独占写租约（心跳 10s，60s 无续期自动释放）；竞争按 FIFO 排队，超 `wait_ms` 返回 `E_LOCK_TIMEOUT`（默认 30000ms）；提交原子递增 version；读不持锁；`fs_write`/`fs_edit`/`fs_delete`/`panel_save` 内部会取租约（若当前 writer 已持有该路径活跃租约则复用，不会自锁，结束时也不释放该租约）；长写任务可手动 `res_renew`。
- 事件（`event_append` / `event_query`）：`event_append` 追加事件（`actor`/`source` 固定为 `ai`）；事件 ID 为同毫秒单调 ULID；`event_query` 读取当前日志与归档（最新在前），支持 `kind`/`since_id`/`from_ts`/`to_ts` 过滤与 `limit`/`offset` 分页，`since_id` 按追加顺序定位不漏后续事件。宿主自动记录：`panel.state`/`panel.event`/`panel.error`、`chat.message`、`system.upload`（轮转后资产仍保留原 name/mime）、`system.ref_grant`/`system.ref_revoke`、`system.save`、`system.preference_edit`/`system.root_file_edit`、`system.panel_saved`。事件只追加。
- 面板（`panel_get` / `panel_edit` / `panel_save` / `panel_reload` / `panel_capture`）：面板是工作区内单文件 HTML，由宿主扫描 `*.html`（排除 `.git`/`.sparkel`）并在 sandbox iframe（`allow-scripts`，无 same-origin）运行，CSP `default-src 'none'; ... connect-src 'none'; form-action 'none'; base-uri 'none'` 禁止直连网络/表单提交；每次渲染带随机 bridge nonce，iframe 导航后桥被禁用。`panel_capture` 只使用 iframe rasterizer 截当前视口，无法出图时回落 `state` JSON。**面板是无限画布**：模板把 `<body>` 原始内容包进 `#sparkel-viewport`（视口，`overflow:hidden`）> `#sparkel-world`（世界，`transform: translate(x,y) scale(z)`，`transform-origin:0 0`，`overflow:visible`，无固定尺寸/不裁剪，没有篇幅限制）。坐标无边界（可负、可很大/很小），`position:absolute` 的任意 `left/top` 直接生效（内容须留在 `#sparkel-world` 内：模板已把原有 body 内容包入 world，脚本动态添加节点请 append 到 `#sparkel-world` 或已有元素内，不要整体替换 body）；普通流式布局仍可用（世界初始宽度 = 视口宽度，初始视图 `{x:0,y:0,scale:1}`，原点在视口左上；`body` 的 margin/padding/flex 等盒布局不作用于内容，继承样式与 body 背景仍生效，需要内边距时写到内容或 `#sparkel-world` 上）。`window.sparkel.canvas` 提供 `getView()`、`setView({x?,y?,scale?})`（scale 钳制到 0.1–8）、`resetView()`、`centerOn(wx,wy)`、`screenToWorld(sx,sy)`、`worldToScreen(wx,wy)`、`MIN_SCALE`/`MAX_SCALE`。视口状态仅在 iframe 内存，重载/保存/切换面板或科目后回到初始视图。改面板代码前先用 `fs_grep`/`panel_get` 查清上下文，再 `str_replace`/`hashline`。`panel_edit` 只改内存草稿并热重载（不落盘）；`panel_save` 才提交落盘（版本+1）；`panel_reload` 需 `discard_draft:true` 丢弃草稿回到已保存版本。面板通过桥消息 `ready`/`state`/`event`/`error` 与 `window.sparkel.fetch(url)`/`fetchDataUrl(url)`（经宿主外部资源代理）交互。`panel_capture` 返回 PNG 图片块（截当前视口：iframe rasterizer 按当前平移/缩放视图出图），失败时返回状态 JSON 并带 `image_unavailable:true`。保存只提交代码，不保存界面状态（重开只从 committed 代码的初始状态开始，草稿仅存 sidecar 内存）。
- 素材（`asset_list` / `asset_read`）：上传素材分 `text` / `image` / `pdf`，单文件上限 `limits.upload_max_mb`（默认 50MB）；`asset_list` 返回元数据、`extract_status` 与 PDF `page_count`；`asset_read` 文本返回内容与引用标记 `[asset:<id>#pNNN]`，PDF 按 `page`/`page_range` 返回页文本（缺省前 3 页；无 OCR，扫描版可能 `no_text`），图片在模型支持视觉时返回图片块，否则 `notice:"model_no_vision"`。读取上限：文本 1MB、图片 10MB、PDF `page_range` 跨度 ≤10 页且单次文本 ≤1MB（超限 `E_LIMIT`）；PDF 上传/抽取上限大小 50MB、页数 500、总文本 10MB、超时 30s（超限 `E_LIMIT`）。
- 外部只读引用（`ref_list` / `ref_read`）：由用户在聊天输入区「引用文件夹」为当前会话临时授权外部文件夹（只读；授权仅存 sidecar 内存，重启清空）；系统提示词列出可用的 `ref_id` 与路径。`path` 必须相对授权根，拒绝绝对路径、`..` 与 symlink 逃逸；授权根目录被替换/身份变化返回 `E_REF_CHANGED`，需用户重新授权；只能读取，不能写入/删除/新建/重命名；文本 200KB/次按 UTF-8 字符边界分块续读；图片 ≤10MB；PDF 上限大小 50MB、页数 500、总文本 10MB、超时 30s（超限 `E_REF_TOO_LARGE`），抽取缓存在 appdata `ref-extracts/`，不写授权目录。
- `bash`：以当前用户身份用 `/bin/bash -c` 运行，**非沙箱**（继承环境变量，可访问该用户可访问的一切路径）；`cwd` 相对工作区根且必须位于工作区内（默认工作区根）；stdin 已关闭；`timeout_ms` 1000–600000（默认 `bash_timeout_ms` 60000），超时/取消杀整个进程组；stdout/stderr 各自约 200KB 截断（保留头尾并加省略标记）；非零退出码是正常结果（`ok:true`）。复杂文件解析、读取与理解推荐 `uv run python ...`；临时依赖可用 `uv run --with <pkg> python ...`。
- 子代理（`task` / `task_status` / `task_wait` / `task_cancel`）：通用子代理，不继承父对话；上下文只经 `prompt`、`context_files`（工作区文件）与 `grants`（转移父租约）传入；`wait:false` 可并行后用 `task_wait` 汇聚，最终结果作为父工具结果返回；允许嵌套，默认并发上限 `limits.max_subagents` 4、深度上限 `limits.max_depth` 3、单次 `max_steps` 默认 50（`limits.max_subagent_steps` 未写入默认配置，显式写入正整数可覆盖）。子代理不自动继承父的资源租约，写文件需显式授予租约或自行 `res_lock`；取消父 run 会级联取消；子代理状态只以 `subagent.status` 事件通知界面。
- git（`git_status` / `git_diff` / `git_log` / `git_commit`）：仅操作工作区仓库，宿主内单队列串行；无仓库或失败返回 `E_GIT`；未配置 identity 时以 `SparkelStudy <sparkel@localhost>` 兜底；`git_commit` 默认提交全部变更，可用 `paths` 限定。
- 内置技能（`skill_list` / `skill_read`）：只读列出与读取随软件打包的内置技能，包括本文件；`skill_read` 返回含 frontmatter 的完整 `SKILL.md` 文本；不存在任何创建、写入或修改技能的工具。
- 会话命名（`chat_rename {title}`）：将当前主聊天会话标题设为 trim 后 1–80 字的 `title` 并标记 `title_source:"agent"`；仅主聊天会话可用，子代理调用返回 `E_INVALID_ARG`。可在合适时（如明确当前对话主题后）为当前会话取一个简短名字（建议不超过 20 字）。用户可随时在聊天页顶部「重命名」自行改名（`title_source:"user"`）；用户与 AI 命名的标题不会被自动命名覆盖。会话仍是默认标题（`default`）时，首个 completed run 结束后宿主会用当前配置的模型自动生成一次简短标题（`title_source:"auto"`，失败静默），无需你干预。
- 外部资源代理：面板不能直连网络，只能经 `window.sparkel.fetch(url)` / `fetchDataUrl(url)` 请求宿主代理。仅 http/https GET；主机必须在 `external_allowlist`（精确主机或 `*.example.com` 通配子域，默认空即全部拒绝）；loopback/私网地址永久拒绝（即使写入白名单）；逐跳重定向校验、最多 5 跳；总超时 10s、响应体上限 5MB；错误码 `E_NOT_ALLOWED`、`E_BAD_URL`、`E_TOO_LARGE`、`E_TIMEOUT`、`E_FETCH`。
- 高危确认：`confirm_high_risk`（默认 `true`）开启时，AI 调用 `fs_delete` 前需用户在界面确认（默认 120s 无回应自动拒绝，返回 `E_DENIED`；run 取消、会话重置/删除或 sidecar 关闭也会拒绝）；界面直接删除只走 UI 二次确认；`bash` 不走审批门。

## 掌握度与偏好（不固化）

- 掌握度分两层：事件层由宿主自动记录在 `.sparkel/events.jsonl`（面板事件、对话、上传、文件写入等）；判断层是你自组织的普通文件（位置写在 `STRUCTURE.md`），宿主不解释其语义、不校验格式，只按普通文件读写并保留最新状态。
- 没有系统级教学规则或流程；是否记录知识点、如何组织笔记/题目/掌握度文件、采用什么教学方式由你根据用户情况决定。
- 教学偏好、语言风格等维护在 `preferences.md`；`AGENTS.md`、`SOUL.md` 同为根文件，由你维护、用户可改。

## 常见上限与配置（`config.json`）

- `provider` / `model`：当前提供商与模型；`providers.<id>` 可带 `base_url`、`api_key_env`；API Key 经设置弹窗保存到 appdata `secrets.json`（0600），环境变量优先（如 `DEEPSEEK_API_KEY`）。
- `theme`：`"mocha"`（深色，默认）或 `"latte"`（浅色）；`font_size`：界面字号 12–22，默认 16。
- `thinking_level`：思考等级，允许值 `off|minimal|low|medium|high|xhigh|max`，默认 `medium`；设置弹窗可切换，保存后从下一次聊天运行起生效，子代理创建时继承当前值；模型不支持该等级时由模型层自动降级或忽略。
- `prompt_max_file_chars`：系统提示词单文件注入上限 1000–200000，默认 16000；超限截断并提示可用 `fs_read` 读取。
- `events_max_bytes`：事件日志轮转阈值 1–1,000,000,000，默认 2,000,000。
- `bash_timeout_ms`：bash 默认超时 1000–600000，默认 60000。
- `external_allowlist`：外部资源代理主机白名单，默认 `[]`（全部拒绝）。
- `confirm_high_risk`：布尔，默认 `true`。
- `limits`：`max_subagents` 4、`max_depth` 3、`lease_wait_ms` 30000、`tool_output_max` 65536、`upload_max_mb` 50（均为整数并按范围校验，非法 `config.update` 返回 `E_INVALID_ARG`，读取时非法回落默认）；`max_subagent_steps` 未写入默认配置（显式正整数可覆盖子代理默认步数 50）。
- 应用数据目录默认 `~/.local/share/com.sparkelstudy.app/`（`SPARKEL_APPDATA` 覆盖）：`config.json`、`secrets.json`（0600，appdata 目录 0700）、`sessions/`、`chat-sessions.json`、`ref-extracts/`（不创建 `logs/` 目录）。

## 边界与安全

- 不要用 `fs_*` 读写 `.git/` 或 `.sparkel/`（返回 `E_PATH_OUTSIDE`）；`.sparkel/` 仅界面只读可见。
- `bash` 非沙箱、以当前用户身份运行且继承环境变量，可访问工作区外路径；只执行确有必要且你理解后果的命令，不打印或外传 API Key、`secrets.json` 等密钥。
- 面板 iframe 无 same-origin、不能直连网络；外部访问只能走白名单代理，不要尝试绕过。
- 外部只读文件夹只能读，不能修改、删除、新建或重命名；引用不持久化，sidecar 重启后需用户重新授权。
- `.git/` 对界面与工具均隐藏；git 仅本地仓库，不推送远端。
- 常见错误码：`E_PATH_OUTSIDE`、`E_NOT_FOUND`、`E_LOCK_TIMEOUT`、`E_LEASE_LOST`、`E_CONFLICT`、`E_INVALID_ARG`、`E_LIMIT`、`E_CANCELLED`、`E_NO_ASSET`、`E_GIT`、`E_BASH`、`E_CONFIRM_REQUIRED`、`E_NOT_ALLOWED`、`E_BAD_URL`、`E_TOO_LARGE`、`E_TIMEOUT`、`E_FETCH`、`E_DENIED`、`E_SKILL_NOT_FOUND`、`E_SUBAGENT_FAILED`、`E_INTERNAL`；未确认的行为以工具描述与代码为准。
