# SparkelStudy 最小设计定稿 (v1)

## 1. 范围与非目标

**v1 交付**：通用文件 + 资源模型、可编程面板（含读回与截图）、通用子代理、根文件（AGENTS.md / SOUL.md / preferences.md）、掌握度（事件层 + 判断层）、资料摄入（图片 / 文本 / PDF）、工作区选择与 git 初始化（宿主 `git init` + 默认 `.gitignore`）、git 工具（提交由 AI 决定）、Provider 可切换的单用户桌面应用。

**非目标 / 后置**：多用户、登录、家长 / 教师角色；系统级教学流程或规则引擎；代码沙箱（`bash` 工具非沙箱执行，见 §4/§12）；定时 / 提醒 / 时间触发；跨平台打包（仅验证 Linux WebKitGTK）；OCR（扫描版 PDF 暂不抽取）；掌握度历史快照；自动保存；git 远端与推送同步。

## 2. 架构总览

```
┌─────────────────────────── Tauri 2 (Rust 壳) ───────────────────────────┐
│  spawn node sidecar → 读 stdout: PORT=<n> TOKEN=<hex>                    │
│  command: sidecar_info() → { port, token, pid }                          │
│  ┌──────────────────────── WebView (React 19 + Vite) ────────────────┐  │
│  │  固定外壳：顶栏 / 文件窄栏 / 根文件查看编辑 / 面板 tabs / 聊天页    │  │
│  │  iframe sandbox="allow-scripts" srcdoc ← postMessage ↔ 宿主前端    │  │
│  └─────────────────────────────┬──────────────────────────────────────┘  │
└────────────────────────────────┼─────────────────────────────────────────┘
                 HTTP RPC (127.0.0.1:<port>) + SSE /events（仅 Authorization/x-sparkel-token 头鉴权）
                                 │
┌───────────────────────────────▼── sidecar (Node, 单进程) ────────────────┐
│  pi 适配层：pi-ai（provider 可换）· pi-durable Harness（GenerationTask/   │
│             ToolTask 驱动 agent loop，JSONL 持久化，精确锁版）            │
│  宿主服务：ResourceStore（锁/租约/原子提交/版本）· Workspace（根文件/科目）│
│           PanelHost（草稿/热重载/保存闸门/截图协调）· Ingest（上传/抽取）  │
│           EventLog（append-only）· SubagentManager（task 子会话包装）      │
│           Git（init/.gitignore/提交，串行）· Config（provider/模型/路径）  │
│           EventBus（归一化事件 → SSE）                                    │
└───────────────────────────────────────────────────────────────────────────┘
```

- 单 sidecar 进程是唯一写入者（pi 为单进程单 writer）。所有工具调用经适配层中间件：路径边界检查 → 资源锁（git 工具走宿主串行队列）→ 审计事件 → 执行。
- 前端 ↔ sidecar：`POST /rpc/<method>`（JSON，返回 `{ok:true,result}` 或 `{ok:false,error:{code,message,data?}}`）；`GET /events`（SSE，经 `fetch` 流 + `Authorization` 头，不用 EventSource/query token）单向推送 agent 归一化事件、面板指令、子代理状态。
- iframe 不直接接触 sidecar；所有面板消息由前端 `PanelBridge` 经该 SSE 事件流与 RPC 转发。

## 3. 目录与数据位置

**应用数据目录 (appdata)**：Linux `~/.local/share/com.sparkelstudy.app/`（sidecar 使用；`SPARKEL_APPDATA` 可覆盖）
```
config.json                 # provider、模型、workspace_dir、theme、limits
secrets.json                # API key，chmod 0600、appdata 目录 0700（加载时收紧；细节见 §14）
sessions/                   # pi-durable JSONL 会话存储（openNodeJsonlStorage + fsync）
chat-sessions.json          # 聊天会话元数据：按科目（根用 "."）记录会话列表、标题与标题来源 title_source（default|auto|agent|user）、自动命名尝试标记、时间、当前 conversation_id 与可选 knowledge 字段
ref-extracts/               # 外部只读引用的 PDF 抽取缓存（按授权文件 realpath 的 sha256 分目录；记录 source/size/mtime，变化时重建；授权本身只存 sidecar 内存，不持久化）
```

appdata 内固定文件与子目录（`config.json`、`secrets.json`、`chat-sessions.json`、`sessions/`、`ref-extracts/`）的读写全部经安全内部路径 helper：逐段 lstat/realpath 校验，拒绝 appdata 根或任一路径段为 symlink；写入使用随机 `.sparkel-tmp`（`O_CREAT|O_EXCL|O_NOFOLLOW`）+ fsync + rename，失败时不跟随 symlink、不写 appdata 外部。

**工作区 (workspace_dir)**：无默认位置。`config.json` 未设置 `workspace_dir` 时，首次启动进入工作区选择界面（选择已有文件夹或新建文件夹，指定路径）；选定后写入 `config.json`，未选定前不创建任何工作区。以后可在顶栏“切换工作区”更改（最小实现）。选定/创建时宿主执行 `git init`（已是 git 仓库则复用；非空目录允许使用但需确认），并在工作区根写入默认 `.gitignore`（已存在则不覆盖）。
```
<workspace>/
  .git/                                # 宿主 git init；提交由 AI（git 工具）或用户终端发起
  .gitignore                           # 宿主写入默认规则
  .sparkel/                            # 根级宿主保留数据（根文件 meta；subject 缺省的 events/uploads/extracts）
    meta/<sha256(rel)>.json            # 根文件资源元数据（git 忽略）
  AGENTS.md  SOUL.md  preferences.md   # 根文件，AI 维护，用户可改
  KNOWLEDGE.jsonl                      # 固定文件名，AI 维护，宿主只读解析（根科目知识点）
  <subject>/                           # 科目目录，AI 创建命名
    STRUCTURE.md                       # 固定文件名，AI 维护，用户只读
    KNOWLEDGE.jsonl                    # 固定文件名，AI 维护，宿主只读解析（科目知识点）
    ...                                # 其余全部由 AI 组织：笔记/题目/掌握度/panel 代码等
    .sparkel/                          # 宿主保留的本机数据（固定内部结构）
      events.jsonl                     # 宿主 + AI append-only 事件日志（git 忽略）
      events/archive-<ts>-<seq>.jsonl  # 轮转归档事件日志（git 忽略）
      meta/<relpath_hash>.json         # 资源元数据（writing/version/updated_at/writer）（git 忽略）
      uploads/<asset_id>.<ext>         # 上传原始素材（git 跟踪）
      extracts/<asset_id>/meta.json    # 抽取缓存：kind/page_count/status（git 忽略）
      extracts/<asset_id>/p<NNN>.txt
```
- 资源元数据按顶层路径归属：根文件写 `<workspace>/.sparkel/meta/<sha256(relpath)>.json`，科目内文件写 `<subject>/.sparkel/meta/<sha256(relpath)>.json`。
- 默认 `.gitignore`：忽略 `**/.sparkel/events.jsonl`、`**/.sparkel/events*.jsonl`、`**/.sparkel/events/`、`**/.sparkel/meta/`、`**/.sparkel/extracts/`（带 `**/` 前缀，匹配根及各级科目目录下的 `.sparkel/`；gitignore 不支持花括号展开，故逐条列出）；跟踪所有 AI/用户文件与 `.sparkel/uploads/`。
- 张力解决：**宿主硬编码的保留目录仅为根及科目目录下的 `.sparkel/`**（系统产生的事实数据：自动事件、上传原件、抽取缓存、资源元数据）；其余一律 AI 自组织，并在每个科目 `STRUCTURE.md` 中说明（含 `.sparkel/` 用途、panel 代码路径、掌握度判断文件位置）。
- 可见性：用户界面可列出并读取工作区全部文件（含根及科目目录下的 `.sparkel/`）；`.sparkel/` 内容在 UI 中只读，`.git/` 始终隐藏且不可读。AI 文件工具（`fs_*`）仍禁止访问 `.sparkel/`、`.git/`（§4）。
- 面板代码存放在工作区内 AI 选定路径（STRUCTURE.md 说明布局；清单以工作区 `*.html` 扫描为准），不走 `.sparkel/`。
- 掌握度判断层是普通文件（AI 用通用文件工具写），无宿主专用接口。
- 知识点固定文件 `KNOWLEDGE.jsonl`：根科目为 `<workspace>/KNOWLEDGE.jsonl`，科目为 `<subject>/KNOWLEDGE.jsonl`；由 AI 通过现有 `fs_*` 工具写/追加，**宿主只读解析，不提供写 RPC**。JSONL 每行一个知识点对象：必填 `id`（科目内唯一字符串）、`statement`（高信息密度的语句）；可选 `detail`（工作区相对路径的详细解释文件）、`panel`（工作区相对路径的 `.html` 展示页）、`tags`（字符串数组）、`links`（同科目知识点引用数组，元素 `{to, type?, label?}`，`to` 为同科目知识点 `id`；跨科目引用不支持）、`path`（字符串数组，分类路径，如 `["函数","二次函数"]`；最多 8 段，每段 `trim` 后非空且不超过 64 字符；分类节点不必是知识点）、`parent`（同科目父知识点 `id`）、`created_at`、`updated_at`。容错：无效 JSON 行、非对象行、缺必填字段或字段为空的行、重复 `id` 的行（首个有效记录生效）跳过并计入 `skipped`（不报错）；`detail`/`panel` 越出工作区、含 `.git`/`.sparkel`、为绝对路径或 `panel` 非 `.html` 时忽略该字段并计入 `invalid_paths`（记录保留）；结构非法的 `links` 元素丢弃并计入 `invalid_links`；指向同科目不存在 `id` 的链接保留并标记 `unresolved:true`（不视为解析失败）；`backlinks` 由已解析链接派生为 `{from, type?, label?}`。层级字段容错：`path` 非数组、含非字符串段、任一 `trim` 后为空、段超 64 字符或超过 8 段时忽略该字段（`path: []`）并计入 `invalid_hierarchy`；`parent` 非字符串或 `trim` 后为空时忽略（`parent: null`）并计入 `invalid_hierarchy`；`parent` 自引用、指向同科目不存在 `id` 或成环时保留条目并降级为顶层（`parent: null`），环上每个知识点各计一次 `invalid_hierarchy`；上述情况在条目 `hierarchy_warnings` 记录 `path_invalid`/`parent_invalid`/`parent_missing`/`parent_self`/`parent_cycle`。`path: []`（含空数组）与无 `parent` 的旧条目均视为顶层。`detail_exists`/`panel_exists` 按读取时工作区内是否为普通文件计算。
- 端口发现：Rust `spawn node` 后读取 stdout 首行 `PORT=<n> TOKEN=<hex>`，存入 `SidecarState`，前端启动时 `invoke("sidecar_info")` 取得；开发模式可用 `VITE_SIDECAR_PORT/TOKEN`。sidecar 异常退出时 Rust 回报 `error` 给顶栏。

- 鉴权传递：sidecar 全部 HTTP 业务路由（CORS 预检 OPTIONS 除外）校验启动 token（定时安全比较）：仅接受请求头 `Authorization: Bearer <hex>` 或 `x-sparkel-token`；不接受 URL query token（SSE `/events` 也由前端用 `fetch` 流携带 `Authorization` 头）。缺失或错误返回 401 JSON。CORS 仅回显允许的应用源（`tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`、`http://localhost:1420`、`http://127.0.0.1:1420` 及 `http://localhost|127.0.0.1|[::1]`（任意端口）本地测试源，本地测试源仅允许 `http:`，`https:` 仅限显式白名单中的 `https://tauri.localhost`）；带非允许 `Origin` 的请求返回 403 且无 CORS 头；无 `Origin` 的本地/测试请求照常处理。

## 4. 工具面（AI 可用工具，全部经适配层）

所有工具返回 `{ ok: true, ... }` 或 `{ ok:false, error:{ code, message, data? } }`；错误码：`E_PATH_OUTSIDE`、`E_NOT_FOUND`、`E_LOCK_TIMEOUT`、`E_LEASE_LOST`、`E_CONFLICT`、`E_INVALID_ARG`、`E_LIMIT`、`E_CANCELLED`、`E_NO_ASSET`、`E_GIT`（`data.stderr` 附 stderr 摘要）、`E_BASH`（bash 进程启动失败）、`E_CONFIRM_REQUIRED`（非空目录初始化需确认）、`E_NOT_ALLOWED`（主机不在白名单或为 loopback/私网）、`E_BAD_URL`、`E_TOO_LARGE`、`E_TIMEOUT`、`E_FETCH`（外部资源代理）、`E_SKILL_NOT_FOUND`（内置技能不存在）、`E_INTERNAL`（未归类异常）；外部只读引用：`E_REF_NOT_FOUND`、`E_REF_PATH_OUTSIDE`、`E_REF_NOT_DIR`、`E_REF_TOO_LARGE`、`E_REF_UNSUPPORTED`、`E_REF_UNREADABLE`、`E_REF_CHANGED`；内置技能只读工具 `skill_list` / `skill_read` 见 §15。

**路径边界**：所有 path 相对 `workspace_dir`，规范化后必须落在工作区内（拒绝 `..`、绝对路径、symlink 逃逸）；realpath 校验后再检查真实路径段，禁止经工作区内 symlink 别名访问 `.git/`（永远）或 `.sparkel/`（未显式允许时），均返回 `E_PATH_OUTSIDE`；变更类文件操作（`fs_write`/`fs_edit`/`fs_delete`）在获取租约与写入/删除前拒绝路径上任一 symlink 组件（含工作区内目录别名），返回 `E_PATH_OUTSIDE`；AI 文件工具（`fs_*`）禁止访问 `.sparkel/`、`.git/`（返回 `E_PATH_OUTSIDE`），`.sparkel/` 仅允许工具内经专用接口访问；用户界面只读 RPC `user_list`/`user_read` 允许 `.sparkel/`、始终拒绝 `.git/`。`fs_grep`/`fs_list`（含递归）遇到 symlink 条目先校验 realpath 仍在工作区内且不在 `.git`/`.sparkel` 内，否则跳过；`fs_read`（committed/live）不跟随最终组件的 symlink（`O_NOFOLLOW`，返回 `E_PATH_OUTSIDE`）；`fs_write`/`fs_edit` 写临时文件为 `<path>.<随机>.sparkel-tmp`，以 `O_CREAT|O_EXCL|O_NOFOLLOW` 打开。提示词读取的根文件/`STRUCTURE.md` 与 `knowledge` 读取的 `KNOWLEDGE.jsonl` 先做同样 containment 校验，失败按缺失处理（不注入/不存在）。宿主内部路径（`.sparkel/`、`.gitignore`、`uploads/`、`extracts/`、`meta/`、`events.jsonl` 及归档）逐段 lstat/realpath 校验：任一现有段或目标为 symlink、解析出工作区外或父段非目录均返回 `E_PATH_OUTSIDE`（拒绝读写外部文件）；内部目录创建逐段非递归进行，内部写入用 `O_CREAT|O_EXCL|O_NOFOLLOW` 随机 `.sparkel-tmp` 临时文件 + fsync + rename 原子替换；工作区 `.sparkel`/`.gitignore` 或上传/抽取目录为 symlink 时 `workspace.use`、事件/元数据/上传读取与 git 操作均拒绝。外部只读引用（`ref_*`）的 `path` 一律相对该 `ref_id` 的授权根：绝对路径返回 `E_REF_PATH_OUTSIDE`，`..` 逃出授权根返回 `E_REF_PATH_OUTSIDE`；授权根在授予时 realpath 并校验存在、是目录、可读，同时记录 realpath + `dev`/`ino`；每次访问校验路径与目录身份未变（被替换为 symlink 或其他目录则返回 `E_REF_CHANGED`，需重新授权），并对目标 realpath 后再次确认仍在授权根内（symlink 逃逸拒绝）；`ref_*` 只有读取工具，无任何写/删/新建/重命名外部文件能力，`fs_*` 仍只允许工作区路径。

| 工具 | 参数 | 返回关键字段 |
|---|---|---|
| `fs_read` | `path`, `mode?: "live"\|"committed"`(默认 committed), `range?:{start,end}` | `content`, `version`, `writing:{writer,expires_at}\|null`, `truncated`（先 stat/fd 只读请求区间；默认最多读 256KB；symlink 不跟随；range 超 8MB 返回 `E_LIMIT`） |
| `fs_write` | `path`, `content`, `mode?: "create"\|"replace"`, `wait_ms?: 30000` | `version`, `updated_at`（内部：拿租约——同 writer 已持该路径活跃租约则复用不重新获取——→写 `<path>.<随机>.sparkel-tmp`（`O_CREAT\|O_EXCL\|O_NOFOLLOW`）→fsync→rename→提交） |
| `fs_edit` | `path`, `edits:[{old,new}\|{hashline,lines}]`, `wait_ms?` | `version`, `applied`（先以 `O_NOFOLLOW` 打开并 fstat；文件 >8MB 返回 `E_LIMIT`） |
| `fs_grep` | `pattern`(regex), `glob?`, `path?`, `max_results?: 50` | `matches:[{path,line,text}]`；单文件 >2MB 跳过并计入 `skipped_large`；symlink 条目校验 realpath 后不合法则跳过 |
| `fs_list` | `path`, `recursive?: false` | `entries:[{name,type,size}]` |
| `fs_delete` | `path`（仅工作区普通文件，需租约） | `deleted:true` |
| `bash` | `command`, `cwd?`（相对工作区根，默认工作区根，解析后须在工作区内）, `timeout_ms?: 1000–600000`（默认 config `bash_timeout_ms`=60000） | `exit_code`, `signal`, `stdout`, `stderr`, `timed_out`, `duration_ms`, `truncated`, `stdout_truncated`, `stderr_truncated`（非零退出码正常返回；stdout/stderr 各保留头尾共 200KB 并带截断说明标记） |
| `res_lock` | `path`, `wait_ms?: 30000` | `lease_id`, `expires_at`（长写任务手动续期用） |
| `res_renew` | `lease_id`（AI 工具自动注入 `writer`） | `expires_at`（缺 writer `E_INVALID_ARG`，非 owner `E_CONFLICT`） |
| `res_release` | `lease_id`（AI 工具自动注入 `writer`） | `released:true`（缺 writer `E_INVALID_ARG`，非 owner `E_CONFLICT`） |
| `res_status` | `path?`（AI 工具自动注入 `writer`） | 带 path：`{path, version, writing, writer, updated_at}`（仅当当前写租约属于该 writer 时返回 `writing`/`writer`，否则 `writing:null, writer:null`，不含 `lease_id`）；不带 path：仅该 writer 的 `leases:[...]`（缺 writer `E_INVALID_ARG`，不泄露他人 `writer`/`lease_id`） |
| `panel_edit` | `panel_path`, `edits:[{old,new}\|{hashline,lines}]` | `draft_id`, `bytes`（即时热重载，不落盘） |
| `panel_get` | `panel_path` | `draft_id`, `code`, `dirty`, `committed_version`（面板文件 >2MB 返回 `E_LIMIT`） |
| `panel_save` | `panel_path` | `version`, `updated_at`（走资源模型提交） |
| `panel_reload` | `panel_path`, `discard_draft:true` | `committed_version` |
| `panel_capture` | `panel_path`, `reason?` | `{ image: base64_png, width, height }`（面板内 iframe rasterizer 截图当前视口，失败回落 `state`；工具结果图片回传模型；无图时返回 `state` 并带 `image_unavailable:true`） |
| `task` | `prompt`, `name?`, `context_files?:[path]`, `grants?:[lease_id]`, `wait?: true` | `subagent_id`, `status`, `result?`, `events?` |
| `task_status` / `task_wait` / `task_cancel` | `subagent_id` / `ids, timeout_ms` | `status`, `result`, `error?` |
| `chat_rename` | `title` | 将当前主聊天会话标题设为 trim 后 1–80 字的 `title` 并置 `title_source:"agent"`，返回 `{conversation_id, title, title_source}`；子代理会话调用、空标题、超长标题返回 `E_INVALID_ARG`，会话不存在返回 `E_NOT_FOUND` |
| `event_append` | `subject`, `kind`, `payload` | `id`, `ts`（actor 固定 `"ai"`） |
| `event_query` | `subject`, `since_id?`, `kind?`, `from_ts?`, `to_ts?`, `limit?: 100`, `offset?: 0` | `events:[...]`（读取当前日志 + `.sparkel/events/` 归档，最新在前；`since_id` 按追加顺序定位，不漏后续事件） |
| `asset_list` | `subject?` | `assets:[{asset_id, name, mime, kind, size, extract_status, page_count?, subject?}]`（`extract_status`：`ok\|partial\|no_text\|missing\|none`） |
| `asset_read` | `asset_id`, `page?: n`, `page_range?:[a,b]` | 文本/图片内容块 + 引用标记 `[asset:<id>#pN]`；`kind:"pdf"` 返回对应页文本 |
| `ref_list` | `ref_id`, `path?` | 列出授权根内目录（缺省根）：`entries:[{name,type:"dir"\|"file",size,kind:"dir"\|"text"\|"image"\|"pdf"\|"other",path}]`，目录优先、名称升序，单目录最多 500 条（`total`/`truncated`/`limit`）；指向授权根外或 symlink 逃逸的条目不出现在列表中；授权根身份变化返回 `E_REF_CHANGED` |
| `ref_read` | `ref_id`, `path`, `page?`, `offset?` | 文本：UTF-8，单次上限 200KB（截断落在 UTF-8 字符边界，`offset` 按字节续读，`truncated`/`next_offset`/`hint`），含 NUL 视为二进制拒绝；图片：≤10MB，模型支持视觉返回 image content block，否则 `notice:"model_no_vision"`；PDF：pdfjs 按页抽取，`page` 缺省返回第 1 页 + `page_count` + `hint`，受大小（默认 50MB）/页数（500）/总文本（10MB）/抽取超时（30s）上限约束，超限返回 `E_REF_TOO_LARGE`；抽取缓存于 appdata `ref-extracts/`（不写授权目录）；其他/二进制文件返回 `E_REF_UNSUPPORTED`；授权根身份变化返回 `E_REF_CHANGED` |
| `git_status` | 无 | `staged:[path]`, `modified:[path]`, `untracked:[path]` |
| `git_diff` | `paths?: string[]`, `commit?: string`（缺省为工作区 vs HEAD；指定 `commit` 返回该提交的 patch） | `diff`(unified diff 文本), `truncated` |
| `git_log` | `limit?: 20`, `path?` | `entries:[{sha, message, ts, author}]` |
| `git_commit` | `message`, `paths?: string[]`（默认全部已跟踪变更 + 未跟踪非忽略文件） | `commit`, `sha`, `files:[path]` |

**bash 工具**：以 `/bin/bash -c <command>` 在独立进程组（`detached`）中运行，stdin 关闭（读 stdin 的命令立即得到 EOF）。非沙箱：以当前用户身份运行并继承宿主环境变量；`cwd` 只约束工作目录（相对工作区根解析，默认工作区根；拒绝绝对路径、`..` 与 symlink 逃逸、`.git`/`.sparkel`），命令本身可访问该用户可访问的一切路径。`timeout_ms` 范围 1000–600000，默认取 config `bash_timeout_ms`（60000）；超时先向进程组发送 SIGTERM，500ms 后 SIGKILL；run 取消或会话关闭同样杀进程组；命令结束时清理进程组内残留后台进程。stdout/stderr 各自超过 200KB 时保留头尾各约 100KB 并插入 `[... output truncated: N of M bytes omitted; head H + tail T bytes kept ...]` 标记；非零退出码作为 `ok:true` 结果返回，取消返回 `E_CANCELLED`，启动失败返回 `E_BASH`。复杂文件解析/读取/理解推荐用本机 `uv run python ...`（临时依赖可用 `uv run --with <pkg> python ...`）。
**面板与子代理工具**：`panel_*` 工具操作 §6 的 PanelHost（草稿/保存/截图）；面板清单由宿主 RPC `panel_list` 递归扫描工作区 `*.html` 生成（排除 `.sparkel/`、`.git/`）；面板桥的 `state`/`event`/`error` 追加写入对应 `events.jsonl`（§5）。子代理工具集为 `task`/`task_status`/`task_wait`/`task_cancel`（§7）。

**宿主 RPC**（`POST /rpc/<method>`，请求/响应信封见 §2；参数与返回同 §4 同名工具，除非另注）：
- 配置与密钥：`config.get`、`config.update`、`secrets.set {provider, api_key}` → `{provider, stored:true}`、`providers.list`（形状见 §11）。
- 外部资源代理：`external.fetch {url}` → `{status, mime, base64, final_url}`。仅 http/https GET，无请求体；主机名须命中 `config.external_allowlist`（精确主机或 `*.example.com` 通配子域，通配不匹配根域）；每跳重定向重新校验目标 URL 与白名单，最多 5 跳；总超时 10s、响应体上限 5MB；loopback/私网地址（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`fc00::/7`、`fe80::/10` 等）无论是否写入白名单都拒绝（防 SSRF），DNS 解析结果同样校验并固定解析后的地址连接。错误码：`E_BAD_URL`、`E_NOT_ALLOWED`（白名单未命中或私网）、`E_TOO_LARGE`、`E_TIMEOUT`、`E_FETCH`（网络/DNS/重定向过多）。
- 会话（科目 1:N 会话；元数据持久化在 appdata `chat-sessions.json`，pi-durable 会话存储按 conversation_id 独立）：`chat.run {message, subject?, conversation_id?}`（带 conversation_id 时在该会话上运行；省略时用该科目当前选中会话，并在必要时创建默认会话；subject 与 conversation_id 归属科目不一致返回 `E_INVALID_ARG`；同一会话忙或存在恢复中的 `currentRunId` 返回 `E_CONFLICT`，不同会话可并行运行）、`chat.history {subject?, conversation_id?}` → `{conversation_id, subject, messages:[{message_id, role, blocks}], active_run}`（只返回该会话 reset 之后的消息；`active_run` 为 `{run_id}` 或 `null`，供前端刷新/重开后附着运行中的 run）、`chat.sessions.list` 的会话项在运行中携带 `active_run_id`、`chat.reset {subject?, conversation_id?}`（只重置该会话）、`run.cancel {run_id}`（按 run_id 定位会话并中止）、`chat.sessions.list {subject?}` → `{subject, active_conversation_id, sessions:[{conversation_id, title, title_source, created_at, updated_at, knowledge?}]}`（`knowledge` 仅在该会话带知识点元数据时出现，形状 `{id, statement}`）、`chat.sessions.create {subject?, knowledge?}`（在科目下新建会话并设为当前；`knowledge` 为可选 `{id, statement}`，两者必须为非空字符串，否则 `E_INVALID_ARG`；元数据存入 `chat-sessions.json` 的会话记录并随 list 返回，重启保留，旧记录不含该字段保持兼容）、`chat.sessions.select {conversation_id}`、`chat.sessions.rename {conversation_id, title}`（trim 后 1–80 字，置 `title_source:"user"`，返回同 list 形状；空/超长 `E_INVALID_ARG`、不存在 `E_NOT_FOUND`）、`chat.sessions.delete {conversation_id}`（删除元数据并中止该会话；会话文件仍留在 durable 存储；删空后自动补一个默认会话）。从 live view 恢复得到的 `run.started` 会置 `busy=true` 与 `currentRunId`，因此 `chat.history.active_run` 与 `chat.sessions.list` 会话项 `active_run_id` 非空、`chat.run` 拒绝并发第二 run；`run.ended` 仅清理状态并复位 `busy=false`，不会把旧 run 的结束当作新 run 的启动完成。会话改名（自动、AI 或用户）经 SSE 广播 `chat.session.renamed {conversation_id, subject, title, title_source}`。
- 工作区：`workspace.get`、`workspace.inspect {path}`、`workspace.use {path, confirm?}`；`workspace.use` 先在目标目录完成 `git initRepo`、构造新资源存储并持久化 `workspace_dir`，全部成功后才等待 workspace guard（中止进行中的 chat run/子代理/审批并取消其挂起工具调用）、递增工作区 epoch 并切换根/资源；初始化或持久化失败时旧工作区、旧资源与旧配置保持不变；旧 run 在切换后调用 `fs_*`、`res_*`、`panel_save`、`panel_edit`、`event_append`、`asset.upload`、`git_status`/`git_diff`/`git_log`/`git_commit`（工具自动注入 writer；git 操作在执行队列内再次校验 epoch）返回 `E_CONFLICT`，不得读写新工作区；`.sparkel`/`.gitignore`/`.git` 为 symlink 的工作区在切换前即被拒绝。
- 文件/资源：`fs_read`、`fs_write`、`fs_edit`、`fs_grep`、`fs_list`、`fs_delete`（租约管理 `res_lock`/`res_renew`/`res_release`/`res_status` 不暴露为公开 RPC，仅 AI 工具与宿主内部使用）；用户界面只读读取：`user_list {path, recursive?}` → `{entries:[{name,type,size}]}`（包含 `.sparkel/`、排除 `.git/`）、`user_read {path}` → 文本 `{kind:"text", content, version, truncated}`｜图片 `{kind:"image", mime, data_base64, size, version}`｜其他二进制 `{kind:"binary", size, version}`（不报错）。
- 面板：`panel_list`、`panel_get`、`panel_edit`、`panel_save`、`panel_reload`、`panel_render`、`panel_theme`、`panel_bridge`、`panel_events`、`panel_capture`、`panel_capture_reply`。
- 素材：`asset.upload`、`asset_list`、`asset_read`。
- 外部只读引用（授权只存 sidecar 内存、按 conversation_id 隔离、不写盘不持久化，sidecar 重启即清空，会话删除时清理）：`ref.grant {conversation_id, path}`（校验路径存在、是目录、可读，解析绝对路径与 realpath；返回 `{ref_id:"ref_<ulid>", name, path}`；内部另记 realpath + `dev`/`ino`；同一会话同一路径且身份相同才去重，身份变化时旧授权失效并在下次访问返回 `E_REF_CHANGED`）、`ref.list {conversation_id}` → `{conversation_id, grants:[{ref_id,name,path}]}`、`ref.revoke {conversation_id, ref_id}` → `{revoked:true, conversation_id, ref_id, path}`；`ref_id` 仅在其所属会话可用，跨会话、撤销后或重启后返回 `E_REF_NOT_FOUND`。授权/撤销写根事件日志 `system.ref_grant` / `system.ref_revoke`（payload 含 conversation_id、ref_id、path、name，不记录文件内容）。
- git：`git_status`、`git_diff`、`git_log`、`git_commit`。
- 事件：`events.query`（复用 `event_query` 逻辑，参数 `subject?`、`kind?`、`limit?` 默认 100、`offset?` 默认 0、`since_id?`、`from_ts?`、`to_ts?`）→ `{events:[{id,ts,subject,kind,actor,source,payload}]}`，读取当前日志 + 归档日志并统一最新在前分页；`subject` 缺省查根事件日志。
- 高危确认：`approval.respond {approval_id, decision:"approve"|"deny"}` → `{approval_id, decision, resolved:true}`；仅 AI 发起的 `fs_delete` 命中审批门时 sidecar 发 `approval.request` SSE 事件（含 `approval_id`、`run_id`、`tool`、`args`/`args_summary`、`tool_call_id`、`timeout_ms`、`ts`）并挂起该工具调用；批准后执行原操作，拒绝/超时/取消返回错误 `E_DENIED` 给 AI。聊天与 POC（`/poc/run`）会话共用同一审批门与 `approval.respond` 路由。前端用户直接调用 `fs_delete` RPC（文件视图已有二次确认）不走此门。
- 知识点（只读解析 `KNOWLEDGE.jsonl`，无写 RPC）：`knowledge.list {subject?, all?}` → 单科目 `{subject, file, exists, items:[{id, statement, detail, panel, detail_exists, panel_exists, tags, links, backlinks, path, parent, hierarchy_warnings, created_at, updated_at}], skipped, invalid_paths, invalid_links, invalid_hierarchy}`（`subject` 缺省为根科目，`file` 为工作区相对路径；`path` 为归一化分类段数组、`parent` 为归一化父 id 或 `null`、`hierarchy_warnings` 为层级降级/忽略原因数组）；`all:true` → `{all:true, groups:[{subject|null, file, exists, items, skipped, invalid_paths, invalid_links, invalid_hierarchy}], total, skipped, invalid_paths, invalid_links, invalid_hierarchy}`（只包含 `KNOWLEDGE.jsonl` 存在的根/科目分组，根在前、科目名升序）。名称合法但不存在的科目返回 `exists:false` 的空列表（无错误）；非法 subject（含 `/`、`..` 等）按路径校验返回 `E_PATH_OUTSIDE` 或 `E_INVALID_ARG`；`all` 非布尔返回 `E_INVALID_ARG`。解析规则见 §3。

**资源语义**：
- 写独占：租约带心跳（宿主每 10s 续期），**60s 无续期自动释放**；持有者崩溃/取消时租约随 run 结束释放。`writer` 取值：主 run 为稳定的 run id `run-<task_id>`（run 级，不随工具轮次变化），子代理为 `subagent_id`。租约记录 owner=`writer`：`res_renew`/`res_release`/`res_status` 必须携带非空 `writer`（宿主调用缺省返回 `E_INVALID_ARG`；AI 工具自动注入 writer），`res_renew`/`res_release` 校验等于 owner（否则 `E_CONFLICT`）；不存在无 `writer` 的管理员操作；租约管理方法不暴露为公开 RPC（直接 RPC 返回未知方法 `E_INVALID_ARG`）。`res_status` 带 `path` 时仅返回调用者自己 `writer` 的 `writing`/`writer`（他人持有时为 `null`，不含 `lease_id`），不带 `path` 时只列出该 writer 自己的租约（不泄露他人 `writer`/`lease_id`）。
- 获取失败（有他人租约）：FIFO 排队，超 `wait_ms` 返回 `E_LOCK_TIMEOUT`（默认取 config `limits.lease_wait_ms`，默认 30000ms）。
- 提交：写 `<path>.<随机>.sparkel-tmp`（`O_CREAT|O_EXCL|O_NOFOLLOW`）→ fsync → `rename(tmp, path)` → version+1、`updated_at=now`、清 `writing`。中断/崩溃遗留的 `.sparkel-tmp` 临时文件由启动清理重命名为 `<path>.orphan-<ts>`（不删数据）；用户合法 `.tmp` 文件不被清理或改名。同 writer+path 的写事务串行执行（按 `(writer, path)` 队列），同 writer 已持有该路径活跃租约时 `fs_write`/`fs_edit`/`fs_delete`/`panel_save` 复用并 pin 该租约（引用计数），事务结束不释放手动租约；事务进行中调用 `res_release` 会延迟到 pin 归零后才真正释放（返回 `deferred:true`），避免并发写版本反转、`fs_delete`/`fs_write` 并发 `E_LEASE_LOST` 或释放仍在使用中的租约。
- 读不持锁，始终成功；`mode` 决定读 committed 还是 live 临时内容（live 只在存在非 symlink 的 `.sparkel-tmp` 常规临时文件时读取它），不跟随 symlink；`writing` 字段告知写入进行中，由读方处理。
- 掌握度判断只保留最新状态（覆盖写）；资源 `version` 仍递增。
- **git 语义**：提交由 AI 决定，宿主不自动提交（`fs_*`/`panel_save`/事件写入都不触发 git commit），用户也可在终端自行 git 操作；所有 git 操作在 sidecar 宿主进程内单队列串行执行，并在队内校验 writer epoch（旧 run 调用返回 `E_CONFLICT`）；`git init` 与操作前拒绝 `.gitignore`/`.git` 为 symlink（`E_PATH_OUTSIDE`）；无 git 仓库或命令失败返回 `E_GIT`（`data.stderr` 摘要）；`paths`/`path` 受同一路径边界约束且仅操作工作区仓库；仓库与全局未配置 identity 时宿主以 `SparkelStudy <sparkel@localhost>` 兜底；不强制远端、不推送。
- git 与资源模型是两层：资源模型的锁/临时文件/原子提交/version 照旧；git commit 是 AI 主动发起的额外历史层，二者互不替代。

## 5. 掌握度两层

**事件层**：`<subject>/.sparkel/events.jsonl`（subject 缺省时为 `<workspace>/.sparkel/events.jsonl`），append-only，每行：
```json
{"id":"evt_<ulid>","ts":"<iso8601>","subject":"math","kind":"...","actor":"user|ai|system","source":"panel|chat|ui|ai|host","payload":{...}}
```
- 宿主自动记录范围与 kind：`panel.state`、`panel.event`、`panel.error`（面板桥 `state`/`event`/`error` 消息，payload 含 panel_path/type/payload，actor=`user`、source=`panel`，写入面板所属 subject 的 `events.jsonl`，根级面板写根 `.sparkel/events.jsonl`）、`chat.message`（用户/助手消息落盘后摘要，payload 含 role/summary/message_id/run_id/conversation_id）、`system.upload`（上传；subject 缺省写根 `.sparkel/events.jsonl`）、`system.ref_grant` / `system.ref_revoke`（外部文件夹授权/撤销，写根 `.sparkel/events.jsonl`，payload 含 conversation_id/ref_id/path/name、不含文件内容）、`system.save`（文件写入/删除，payload 含 path/version/actor，删除附 `deleted:true`；写入对应 subject 或根日志）、`system.preference_edit`、`system.root_file_edit`、`system.panel_saved`（`panel_save` 成功，payload 含 panel_path/version/actor；写面板所属 subject 或根日志）、`system.event_deleted`。
- AI 补记：`event_append`（actor=`ai`）。同一日志，追加锁由单进程内存串行保证。
- 轮转：每次追加前检查当前 `events.jsonl` 大小；若超过配置 `events_max_bytes`（默认 2,000,000 字节），将其改名为 `.sparkel/events/archive-<ts>-<seq>.jsonl`（新建 `events/` 目录，`<ts>` 为 ISO 时间戳的文件名安全形式，`<seq>` 自 1 递增避免同名），随后新建 `events.jsonl` 继续写入；追加统一先做安全内部路径校验（父路径与目标逐段拒绝 symlink），再以 `O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW` 打开并 fstat 确认常规文件后直接追加（不全量读取/重写日志），轮转仍使用安全 rename。宿主与 AI 的全部事件写入共用同一轮转逻辑。`system.upload` 事件轮转后，`asset_list`/`asset_read` 仍跨当前日志与归档读取，保留原始 `name`/`mime`。
- 查询：`event_query` 与 RPC `events.query` 行为一致：读取当前日志与 `.sparkel/events/` 下全部归档，按追加顺序聚合后以最新在前返回；事件 ID 为单调 ULID（同一毫秒内递增随机段，保持字典序），`since_id` 按追加顺序定位该事件后的记录（`since_id` 不存在时回退按 ID 字典序过滤），不漏后续事件；支持 `kind`、`since_id`、`from_ts`、`to_ts` 过滤与 `limit`（默认 100，上限 1000）+ `offset` 分页；无事件时返回空数组。日志不清空旧事件。
- 用户查看/修改/删除：UI 事件浏览（只读列表）仅提供查看；单条删除写 `system.event_deleted` 墓碑行（删除语义与分页见 §14）。判断层文件在文件导航中可直接编辑/删除（因是普通文件）。

**判断层**：AI 自组织文件（位置写入 STRUCTURE.md；默认建议 `<subject>/mastery.json`，仅为默认示例非固定约定）。结构由 AI 自定；宿主仅约定读取工具的通用能力就是 `fs_read/fs_write`。建议字段（非强制）：`{ "knowledge_points": [{ "id", "path":["函数","导数"], "level":0-100, "confidence":0-1, "label?", "notes?", "evidence":["evt_..."], "updated_at" }] }`。覆盖写 = 仅最新状态；git 历史自然保留旧版本文件，但掌握度接口与读取只看最新状态（无历史查询）。用户删除/修改直接改文件；宿主不解释其语义，仅在下一次 AI `fs_read` 时可见。

## 6. 可编程面板

- **存放与清单**：面板为单文件 HTML（内联 CSS/JS），存放在工作区内 AI 选定路径，STRUCTURE.md 说明布局；宿主递归扫描工作区全部 `*.html` 生成面板清单（排除 `.sparkel/`、`.git/`，按相对路径排序，经 RPC `panel_list` 返回，每项含 `subject` 字段：路径首段为所属科目，根级 `.html` 归根/无科目 `subject:null`，与事件/文件工具的首段归属一致）。前端按当前科目组织面板 tabs：只显示当前科目的面板，根级面板在「根（无科目）」下显示；每科目记住当前选中的面板与草稿/dirty 状态；切科目后旧科目的在途渲染、桥消息与流式更新不串入当前科目；当前科目无面板时显示欢迎提示（提示 AI 可在该科目目录创建 `*.html` 面板）。
- **运行**：`<iframe sandbox="allow-scripts" srcdoc="...">`（无 `allow-same-origin`、无 `allow-top-navigation`），模板把 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'">`、主题样式与桥脚本放在**文档最前**（保留原 doctype；不依赖正则查找 `<head>`，用户注释/假 `<head>` 不影响注入）；每次 `panel_render` 生成随机 `bridge_nonce` 注入桥脚本（宿主→iframe 消息不带 nonce，避免导航后泄露）。外部资源仅经宿主代管代理：面板发桥消息 `fetch`，前端收到后调 sidecar RPC `external.fetch`，再以 `fetch.reply` 回 postMessage；白名单与限制见 §4/§11/§12。
- **无限画布**：每个面板是无限画布。模板把面板 `<body>` 内的原始内容整体包进根视口容器 `#sparkel-viewport`（`position:fixed; left/top/right/bottom:0; overflow:hidden`）与世界容器 `#sparkel-world`（`position:absolute; left:0; top:0; width:100vw; transform-origin:0 0; overflow:visible`）；真实 `<body>` 标签由轻量 HTML 状态机扫描定位（跳过注释、标签属性引号内容与 `script/style/textarea/title/noscript` raw text；JS 字符串/注释中的 `<body>`、`</body>` 不误判），无真实 body 的片段整体包在 `html/body` 内后再包 world；世界无固定尺寸/不裁剪，内容可位于任意坐标（含负坐标与很大/很小坐标），`position:absolute` 的任意 `left/top` 直接生效。内容需留在 `#sparkel-world` 内（模板已把原有 body 内容包入 world；脚本动态添加节点 append 到 world 或已有元素内，不要整体替换 body；整体替换 body 时退化为屏幕固定内容，不随平移/缩放）；世界坐标之外的 body 直接子节点（world 之外）在 rasterizer 截图中按屏幕坐标绘制，但不随画布变换。视口状态 `{x, y, scale}` 表示世界原点在视口的位置与缩放：世界点 `(wx, wy)` 映射到视口坐标 `(wx*scale + x, wy*scale + y)`。初始视图 `{x:0, y:0, scale:1}`（世界原点在视口左上），旧流式面板照常从视口左上开始排布，世界宽度取视口宽度（`100vw`）作为默认流式宽度；`body` 的 `margin`/`padding`/flex 等盒布局属性不再作用于内容（继承属性如字体/颜色与 `body` 背景仍生效），需要内边距时在内容或 `#sparkel-world` 上设置。视口状态仅存于 iframe 文档内存：面板重载/保存/切换面板或科目/重渲染后回到初始视图。缩放范围固定 `[0.1, 8]`（10%–800%），平移无边界钳制。
- **画布交互**：平移 = 在非交互背景上按下鼠标左键并拖拽（`pointerdown`，`button===0`，`preventDefault`，`setPointerCapture`）；拖动中视口加 `.sparkel-panning`（禁止文本选中，`cursor:grabbing`）并屏蔽 `contextmenu`；`pointerup`/`pointercancel`/`lostpointercapture`/`pointerleave`/窗口 `blur` 或按下状态消失（`buttons` 无左键）时结束平移，拖动后的那次 `click` 被抑制，未拖动则 `click` 照常。不触发平移的交互元素选择器：`a,button,input,select,textarea,label,summary,option,[contenteditable],[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[data-sparkel-interactive]`；其他元素上加 `data-sparkel-interactive` 可强制为交互元素。缩放 = 视口上非被动 `wheel` 监听并 `preventDefault()`（不滚动外层页面）；`deltaY` 按 `deltaMode` 归一后以 `scale * exp(-dy * 0.0015)` 计算新缩放并钳制到 `[0.1, 8]`，以鼠标位置为锚（缩放前后光标下世界点不变：`x' = sx - wx*scale'`，`y' = sy - wy*scale'`）；触控板 pinch（`ctrlKey` wheel）走同一路径。不做触屏手势。
- **面板辅助 API**：面板模板注入 `window.sparkel.fetch(url)`（返回 `Promise<{status, mime, base64, final_url}>`，被拒时 reject 的 `Error` 带 `code`）、`window.sparkel.fetchDataUrl(url)`（返回 `Promise<data: URL>`）与 `window.sparkel.canvas`：`getView() → {x,y,scale}`、`setView({x?,y?,scale?})`（忽略非有限数值，`scale` 钳制到 `[0.1,8]`，返回新视图）、`resetView()`（回到 `{0,0,1}`）、`centerOn(wx, wy)`（保持当前 `scale`，把世界点移到视口中心）、`screenToWorld(sx, sy)`、`worldToScreen(wx, wy)`（视口客户端坐标 ↔ 世界坐标）、常量 `MIN_SCALE=0.1`、`MAX_SCALE=8`。
- **桥消息**（postMessage，统一 `{ "v":1, "ns":"ss", "nonce":"...", "type":"...", "id?":"...", "payload":{...} }`，iframe→前端；前端再经 SSE/RPC 转发给 sidecar。宿主→iframe 消息不带 nonce；宿主只接受来源为当前 iframe、nonce 等于本次 `panel_render` 返回值且未处于导航后状态的消息；`ready` 只在 iframe 首次 `load` 之后接受（脚本在 load 前提前调用 `ss.ready()` 不接受并置预加载 ready 标记）；`ready` 前到达的合法桥消息（`fetch`/`state`/`event`/`error`，上限 64 条）排队，`ready` 后按序回放并处理（`fetch` 收到 `fetch.reply`）；首次 `load` 之后任意 `load`，或 load 前已收到过 `ready` 即置为导航失效：禁用桥、清空队列、不再接受桥消息、不向新文档发送 `fetch.reply`/`capture`，在途 rasterizer 捕获回复 `panel_navigated` 并提示重载；`fetch.reply`/`capture` 仅在 `loadedOnce && ready && !navigated` 时发出；`resetBridge`（切换/重载面板）对在途捕获回复 `panel_reloaded`；`panel.capture.request` 在桥未 ready 时回复 `panel_not_ready`；`panel_bridge` 校验 `panel_path` 真实存在、payload JSON ≤16KB、每面板 50 次/秒限流，`state/event/error` 经统一 `appendEvent` 落盘（轮转/字节上限/ULID））：
  - iframe→宿主：所有消息带本次渲染的 `nonce`：`ready`、`state`（`{state:{...}}` 任意 JSON，宿主落事件）、`event`（`{kind,data}` 用户操作，落 `panel.event`）、`error`（`{message,stack?}`）、`capture.reply`（`{id,mime,png_base64?}` 或 `{error}`）、`fetch`（`{id,payload:{url}}` 由前端转 `external.fetch`）。
  - 宿主→iframe：`init`（`{panelId, theme, data:{}|null}`，仅代码初始状态，不注入上次界面状态）、`state.request`、`capture`（`{id}`）、`theme.change`（`{theme}`）、`fetch.reply`（`{id,payload:{ok:true,status,mime,base64,final_url}}` 或 `{id,payload:{ok:false,error:{code,message}}}`）。
- **截图方案（仅 iframe rasterizer）**：不再使用顶层隐藏 WebView 路径（`capture_panel` 命令、`/capture/<id>` 路由及隐藏窗口加载 HTML 均已移除，URL 中不出现 token）。`panel_capture` 的 `mode` 仅接受 `rasterizer`（默认）或 `state`。
  - `panel_capture` 流程：宿主向在线 SSE 客户端广播 `panel.capture.request {request_id, mode:'rasterizer', panel_path, timeout_ms}`（不含 URL/token），前端仅在桥 ready 时把 `capture` 消息转给当前激活 iframe（否则回 `panel_not_ready`）；iframe 内由面板模板注入（宿主在 srcdoc 前部统一注入，不依赖 AI 编写）自包含 rasterizer：遍历 DOM 计算样式盒模型 → Canvas 2D 绘制文本/背景/边框/渐变 → 克隆 canvas 内容及 data/blob 图片 → 返回 PNG base64，经 `panel_capture_reply` 回传并校验（PNG、宽 ≤1280、base64 ≤2MB、总超时默认/最大 3000ms）。rasterizer 截当前视口（含当前平移/缩放视图）：同步把 `#sparkel-world` 的 transform 暂置 `none` 取世界坐标矩形，再以 `ctx.setTransform(scale, 0, 0, scale, x, y)` 重放世界坐标绘制（文本/字号/边框随变换缩放，可见范围按视口反算裁剪），结束后恢复 transform（同步完成，不触发绘制）。覆盖普通布局、文本、图片、`<canvas>`、表单；不覆盖阴影、滤镜、3D 变换、SVG、异步加载图片。
  - 回落 2（无图像）：返回 `state` JSON 语义快照并在工具结果注明 `image_unavailable:true`。
- **编辑**：`panel_edit` 与 `panel_save` 一样先校验 writer epoch（旧 run 返回 `E_CONFLICT`），支持 `str_replace`（`old` 必须唯一匹配，否则 `E_CONFLICT`）与 `hashline`（`{hashline:"12-3f", lines:[...]}`，格式同 hashline 约定：行号 + 内容哈希前 2 位）；AI 先用 `fs_grep/panel_get` 查影响。
- **即时生效 vs 保存**：`panel_edit` 只改内存草稿并立即热重载 iframe 预览（draft 标记 `dirty=true`）；**不落盘**。`panel_save`（AI）或 UI 保存按钮调用资源模型提交（拿租约→tmp→rename→version+1）。`panel_reload(discard)` 丢弃草稿回到 committed 版本并重载。
- **草稿生命周期**：仅存在于 sidecar 内存；丢失条件 = 下次保存、显式 reload、sidecar 退出/崩溃（UI 保存前提示“未保存”）；重开应用从 committed 代码启动（不恢复界面状态，也不恢复草稿）。
- **与 pi-durable 提交协调**：pi-durable 每步 commit 只持久化会话/事件状态，**不等于**工作区保存；工作区唯一变更入口是工具提交（`panel_save`/`fs_write`/`fs_edit`），draft 永远不随 step commit 落盘。未保存 draft 在 run 结束时保留在内存，直到下次保存、显式 reload 或 sidecar 退出。

## 7. 子代理

- 通用子代理，无固定角色；每个子代理是一个 pi-durable **task-owned 子会话**，由宿主包装为 `task` 工具。不继承父对话/消息历史；上下文只能经参数传入（`prompt`、`context_files` 文件内容或路径、`grants`）。
- 接口：
  - `task({prompt, name?, context_files?, grants?, wait?=true, model?, max_steps?})`：`wait=true` 时阻塞至完成并把结果作为工具结果返回父（`{subagent_id,status:"completed",result,usage}`）；`wait=false` 立即返回 `subagent_id`，父随后用 `task_wait({ids,timeout_ms})` 汇聚，可并发多个实现并行生成。
  - `task_status({subagent_id})`：`{status:"queued|running|completed|failed|cancelled",progress?}`。
  - `task_cancel({subagent_id})`：取消 run、中止工具、释放其全部租约；面板草稿保留；状态 `cancelled`。
- 嵌套：允许，最大深度 3；全局并发上限 4（排队）；单子代理 `max_steps` 默认 50（`limits.max_subagent_steps` 未写入默认 config，显式写入正整数时覆盖默认值；单次 `task` 可传 `max_steps` 覆盖并作为子会话 `maxTurns`）。
- 结果回收：子代理最终输出作为父 tool result（纯文本/Markdown）；子会话只推 `subagent.status` 给 UI（`{subagent_id, parent_run_id, name, status, last_event?}`），不推送子会话的 run/message/tool 事件流。子代理失败把 `{error}` 作为工具结果返回父，不废掉父 run。
- 资源授予：子代理启动时**不持有**任何父租约。读 committed 文件无需授权（工作区路径边界内均可读）。写入需要 `grants`：父传入 `lease_id` 列表；宿主校验 lease 活跃且 `writer` 等于父 run（或父代理）的 writer 后才把 `writer` 转给子代理（不满足返回 `E_LEASE_LOST`/`E_CONFLICT`）；子代理结束后未归还租约自动回滚给父（取消时释放）。父 run 结束时 `releaseByOwner` 记录已结束 owner 并从在途 grant_stack 中移除该 owner，子代理后续归还时直接释放而不回弹给已结束的 run；子代理结束时 `releaseSubagent` 同样记录已结束 owner 并清理该 owner 在所有 grant_stack 中的记录，嵌套子代理（父 run→sub1→sub2）归还时跳过已结束祖先且不把租约回弹给已结束子代理；心跳跳过/释放已结束 owner 的租约，不再永久续期。父工具写入使用 run 级 writer `run-<task_id>`，子代理写入使用 `subagent_id`。直接写未授予的路径 → `E_CONFLICT`（提示先 `res_lock` 或由父授予）。
- 取消/回收：父取消或退出 → 级联 `task_cancel`（`harness.abortTask` 中止锚任务及其子 run）；租约释放、面板草稿保留、子会话保留（可查不续跑）。`task` 工具非 replay-safe；`subagent_id → 子会话` 映射仅在 sidecar 内存，重启后旧 `subagent_id` 不可查（子会话仍在 durable 会话存储中）。

## 8. pi 集成与系统提示词组装

- **依赖**：`@earendil-works/pi-ai`（模型/流式/provider 抽象）、`@earendil-works/pi-agent-core`（已安装，未直接实例化以避免双 loop）、`@earendil-works/pi-durable`（Harness 的 `GenerationTask`/`ToolTask` 驱动 agent loop，会话/事件持久化）。**不使用** `pi-coding-agent` 作内核主体。`package.json` 对三者用精确版本（`--save-exact`，无 `^`）。
- **适配层** `sidecar/pi-adapter/`：唯一 import pi 包的地方；负责 provider 解析与注册（pi-ai provider 注册表，含 faux 测试 provider）、Harness 会话打开/恢复与事件归一化、工作区工具与子代理任务定义（`defineExtension`/`defineTool`/`defineTask`）。pi-durable 升级只需改这一层（其标记 Experimental 且周更 breaking）。版本锁版位置、API 使用面、已知限制与升级/回滚检查单见 [pi-upgrade.md](pi-upgrade.md)。
- **provider 可换**：所有模型调用经 pi-ai；宿主配置 `{provider, model, baseUrl?, apiKeyRef}` 映射到 pi-ai 对应 provider，不硬编码任何厂商。切换 UI 在顶栏（读写 `config.json`）。
- **pi-durable 约定**：存储用 `openNodeJsonlStorage(appdata/sessions, BACKGROUND_CONTEXT, { fsync: true })`（JSONL + fsync）；Harness 与子代理 API 统一传 `BACKGROUND_CONTEXT`。启动调用 `harness.resume()` 恢复未完成 run；恢复的 live run 在 `run.started` 归一化时置 `busy=true` 与 `currentRunId`，`chat.history`/`chat.sessions.list` 的 `active_run`/`active_run_id` 保持非空且拒绝并发第二 run，`run.ended` 才复位；run 每步 commit 仅作会话恢复用；工具结果记录在 durable 条目中，恢复时跳过已完成步骤（只读工具标记 `replay: 'safe'`；`task` 非 replay-safe，见 §7）。审批门：pi 无内建权限引擎，宿主实现唯一审批门 = 工具中间件（路径边界/租约/上限），默认拒绝工作区外一切操作；高危确认（当前规则：AI 工具调用 `fs_delete`）见 §4 与配置 `confirm_high_risk`（§11），默认启用。
- **思考等级传递**：每次 `chat.run` 在会话 `configure` 中下发当前 config 的 `thinking_level`；根会话启动时若模型或等级与当前配置不一致也 `configure`；新会话创建时 agent 配置直接带上当前等级；子代理创建时在 `configure(tx, child.id, { ... })` 显式传入当前 config 的 `thinking_level`（不依赖默认继承）。pi-durable 的 `AgentState.thinkingLevel` 未设置时默认 `off`，且 `configure` 不校验取值（由宿主 config 校验）；`off` 时不向 pi-ai 传 `reasoning`，其余等级传 `reasoning: <level>`，由 pi-ai 按模型 `reasoning` 标志与 `thinkingLevelMap` 使用 `clampThinkingLevel` 降级（无推理能力的模型回落 `off`，不支持 `xhigh`/`max` 的模型回落到最近受支持等级），不报错。
- **子代理持久化**：单次 `api.commit` 事务内 `tx.createTask(SubagentAnchorTask, { subagent_id }, { ownership: { kind: "conversation" }, conversationId: parentConversationId, background: true })` → `tx.createConversation({ ownership: { kind: "task", taskId: anchorTaskId } })` → `configure(tx, child.id, { maxTurns: max_steps, thinkingLevel: 当前 config 值, model? })`；取消经 `harness.abortTask(anchorTaskId, BACKGROUND_CONTEXT)` 级联；usage 读 `harness.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT)`。
- **接入点**：工作区工具用 `defineTool({ name, parameters, execute(args, api, context) })` 定义，经 `defineExtension({ name, tools, tasks })` 注册进 Harness registry；路径边界/租约/错误封装/结果截断在 `execute` 与宿主方法内完成；运行事件由 Harness 根会话 watch 视图归一化后经 `onEvent` → EventBus → UI；子代理状态由 SubagentManager 回调推送 `subagent.status`。
- **系统提示词组装**：每次 `chat.run` 开始时由 `buildSystemPrompt(root, subject)` 组装并作为会话 `instructions` 下发：基础说明（助手身份、工作区路径、当前科目、工具使用约定（含面板无限画布与 `window.sparkel.canvas` 事实行）、事实性「知识点记录」约定：`KNOWLEDGE.jsonl` 位置/字段/容错、`links` 约定与 `path`/`parent` 层级字段及“可用它们组织层级”的事实、可在适当时机写入高信息密度知识点，不包含教学流程或教学法要求）+ 事实性工作区现状（宿主检测：缺少哪些根文件或三项均存在、科目目录列表或“暂无”、当前知识点文件路径及是否存在）+ 工作区根存在的 `AGENTS.md`、`SOUL.md`、`preferences.md` 原文（各自带 `## <文件名>` 标题）+ 当前科目存在的 `<subject>/STRUCTURE.md` 原文；读取前校验 realpath 仍在工作区内且不在 `.git`/`.sparkel` 内，失败按缺失处理（不注入）；缺失的文件跳过，无当前科目时不加载 `STRUCTURE.md`；`KNOWLEDGE.jsonl` 存在性检测同样做 containment 校验。基础说明包含事实行：本机 `bash`、`uv`、`python3` 可用；复杂文件解析、读取与理解（如 PDF、表格、编码、大文件）推荐用 `uv run python ...`，需要临时依赖时可用 `uv run --with <pkg> python ...`；同时说明 `bash` 非沙箱与返回结构。另含内置技能事实行：列出内置技能名称与截断至 120 字符的 `description`，并提示用 `skill_read {name}` 读取完整正文（`skill_list` 可列出），默认不注入技能正文（§15）。这些是事实与推荐用法，不构成强制规则或教学流程。若当前会话有外部只读引用授权，追加事实性段落列出每个授权的 `ref_id`、名称与绝对路径并说明只读（仅 `ref_list`/`ref_read`，路径相对授权根）；无授权时不输出该段落。每次 `chat.run` 按该会话当前授权重新组装（pi-durable 以 system section 更新形式下发）。宿主不写入任何模板内容或教学规则，现状信息仅供 AI 自行决定是否创建文件。每个注入文件受配置 `prompt_max_file_chars`（默认 16000）限制：超限时只注入前 `prompt_max_file_chars` 字符并在末尾附一行截断标记（说明已截断、完整内容可用 `fs_read` 读取该路径）；未超限文件原样注入。提示词每次运行前重建。
- **会话模型**：每个科目（根用 `.`）可拥有多个会话（科目 1:N 会话），每个会话是一个独立的 pi-durable conversation（根科目首个会话复用 durable root conversation 以兼容旧数据，其余经 `harness.createConversation({ownership:{kind:"ownerless"}})` 创建，agent 配置含 chat 扩展/工具/模型/思考等级/maxTurns）。科目 ↔ conversation 列表及 `active_conversation_id` 存 appdata `chat-sessions.json`，重启后保留；首次访问某科目时懒创建默认会话。run/history/reset 以 conversation_id 为准，system prompt 仍按该会话所属科目（或请求传入的 subject 校验）重建。每个会话独立 watch 归一化、独立 run 状态与待发队列；`attachState` 对同一 conversation 单飞（共享 pending promise，先占位再 await），保证只存在一个 watch/normalizer，并发 `chat.run` 第二次得到 `E_CONFLICT`、并发 history/run 不产生重复事件；不同会话的 run 可并行，cancel 按 run_id 只中止所属会话及其子代理。会话标题来源 `title_source: "default"|"auto"|"agent"|"user"` 随记录持久化，旧数据缺省或非法值读取时视为 `default`：新建会话标题为 `default`（根首个为「默认会话」，其余为「会话 N」）；用户经 `chat.sessions.rename` 改名置 `user`，AI 经 `chat_rename` 改名置 `agent`；`user` 与 `agent` 标题永不被自动命名覆盖。自动命名：会话标题为 `default` 且形如默认标题、尚未尝试过（`title_attempted` 持久化，每会话至多尝试一次）、且首个 completed run 结束并已同时存在用户与助手消息时，在 run 结束后异步用当前配置的 provider/model 单次 `completeSimple` 生成标题（提示词要求不超过 20 字、只输出标题、不要引号/标点/解释）；结果经清理引号与首尾标点、压缩换行、trim、超过 80 字截断后，若标题仍是默认标题则写回并置 `title_source:"auto"`、推 `chat.session.renamed`；模型调用失败或结果为空时静默保留默认标题，不阻塞 run 结束与事件流。
- **事件归一化到前端形状**（SSE JSON，均有 `run_id`、`seq`、`ts`、`conversation_id`、`subject?`）：
  - `run.started {run_id, subject, model}`
  - `message.delta {role, text_delta}` / `message.completed {message_id, role, blocks:[...]}`
  - `reasoning.delta {text}`（可选折叠）
  - `tool.started {tool_call_id, name, args_summary}` / `tool.ended {tool_call_id, name, status:"ok|error", result_summary, error?}`
  - `tool.image {tool_call_id, mime, data_base64, width, height}`（截图/图片结果）
  - `approval.request {approval_id, run_id, conversation_id, subject?, tool, args, args_summary, tool_call_id, timeout_ms}`（AI 高危工具挂起等待用户确认；§4）
  - `panel.draft {panel_path, draft_id, version_preview}` / `panel.saved {panel_path, version}`
  - `subagent.status {subagent_id, parent_run_id, name, status, last_event?}`
  - `chat.session.renamed {conversation_id, subject, title, title_source}`（会话标题变更）
  - `run.ended {run_id, status:"completed|cancelled|error", error?}`
  - 子代理子会话不推 run/message/tool 事件，仅推 `subagent.status`（§7）。
- **显式保存闸门**：面板只有 `panel_save`/UI 保存按钮触发资源提交；durable step commit 不写工作区。`fs_write/fs_edit` 为立即提交（非面板文件无草稿），并在事件中记为 `system.save`。
- **工具集**：§4 全部工具（文件/资源/面板/子代理/事件/素材/git/bash）用 `defineTool` 定义并注册进 Harness 扩展（`defineExtension`）；git 工具在宿主内串行执行（§4 git 语义）。

## 9. 资料摄入 v1

- **上传**：输入框附件或拖入；前端 `POST /rpc/asset.upload {subject?, name, mime, data_base64}`（RPC HTTP body 上限 72MB；素材上限 config `upload_max_mb` 默认 50MB）。`subject` 可缺省：缺省时存入根 `<workspace>/.sparkel/`，否则 `<subject>/.sparkel/`。宿主按 mime 分类：`text`（txt/md/js/json/csv 等）、`image`（png/jpeg/webp/gif）、`pdf`；生成 `asset_id = ast_<ulid>`，存 `.sparkel/uploads/<asset_id>.<ext>`，记事件 `system.upload {asset_id, name, mime, size, subject}`，返回 `{asset_id, kind, name, mime, size, subject, page_count?, extract_status?, extract_preview?}`。`extract_status`：PDF `ok|partial|no_text`、文本 `ok`、图片 `none`。PDF 上传同时受 PDF 上限（大小/页数/总文本量，见下）约束，超限返回 `E_LIMIT` 并删除已写上传文件。
- **抽取**（上传时同步完成，不做异步状态；OCR 不做）：文本 = 直接读取（UTF-8，失败替换字符）；PDF = 用 `pdfjs-dist` 6.5.438 legacy build（`pdfjs-dist/legacy/build/pdf.mjs`，设置 `GlobalWorkerOptions.workerSrc` 指向同目录 `pdf.worker.mjs`，`standardFontDataUrl` 指向 `pdfjs-dist/standard_fonts/`；纯 Node，不依赖本机）逐页抽文本，写 `extracts/<asset_id>/meta.json {asset_id, kind:"pdf", page_count, status:"ok|partial|no_text"}` + `p<NNN>.txt`（页号从 `p001` 起，每页一文件；`ok`=全页有文本、`partial`=部分页有文本、`no_text`=全无文本）。PDF 解析失败返回 `E_INVALID_ARG` 并删除已写上传文件；PDF 大小默认 ≤50MB、页数 ≤500、抽取总文本 ≤10MB、抽取超时 30s（环境变量 `SPARKEL_PDF_MAX_BYTES`/`SPARKEL_PDF_MAX_PAGES`/`SPARKEL_PDF_MAX_TEXT_BYTES`/`SPARKEL_PDF_EXTRACT_TIMEOUT_MS` 可覆盖），超限返回 `E_LIMIT` 并删除已写上传文件。图片 = 不抽取，原图留存。
- **AI 读取**：`asset_list` 返回 `extract_status` 与 PDF `page_count`（同时从当前日志与轮转归档合并上传事件，轮转后仍保留原始 `name`/`mime`）；`asset_read({asset_id, page?|page_range?})`：文本 → 文本块（标记 `[asset:<id>#p001]`）；PDF → 指定页，缺省返回前 3 页（页数 >3 时附 `hint` 提示按需再取）拼接文本块；`status:"no_text"` 时附 `notice:"no_text"` 与不支持 OCR 的说明；图片 → 模型支持视觉时（`model.input.includes('image')`）返回 image content block（`data_base64`）+ 说明，否则返回 `{kind:"image", notice:"model_no_vision"}`，宿主不报错。读取上限（环境变量可覆盖）：文本 ≤1MB、图片 ≤10MB、PDF `page_range` 跨度 ≤10 页、单次 PDF 响应文本 ≤1MB，超限记录大小后返回 `E_LIMIT`（环境变量 `SPARKEL_ASSET_TEXT_MAX_BYTES`/`SPARKEL_ASSET_IMAGE_MAX_BYTES`/`SPARKEL_ASSET_PDF_PAGE_RANGE_MAX`/`SPARKEL_ASSET_PDF_TEXT_MAX_BYTES`）。
- **引用方式（最小）**：文本块首尾附标记 `[asset:<asset_id>#p<NNN>]`；AI 在笔记/回答里引用该标记即可；UI 渲染识别 `[asset:...]` 并链接回原件（如上页懒加载，可后置）。上传事件、抽取结果与 AI 引用共享 asset_id，无需额外索引。

## 10. 前端外壳与关键交互

- **布局**：顶栏（当前科目选择下拉、provider/模型显示与切换、agent 运行状态点 + “停止”按钮、主题切换）；左侧可折叠窄栏（宽 240px，可收起；根文件入口 + 事件入口 + 科目列表 + 文件树）；主区顶部为页面标签（「面板」/「聊天」/「知识点」，默认停在「面板」）。「面板」页按当前科目显示面板 tabs（顶部标注当前科目名；每 tab 面板名 + 版本号 + 脏标记；只列当前科目面板，根级面板在「根（无科目）」下；每科目记住当前选中面板与草稿/dirty 状态；工具栏：保存、重载、全屏；当前科目无面板时显示欢迎提示，提示 AI 可在该科目目录创建 `*.html` 面板）；「聊天」页占据整个主区：消息区可滚动，底部固定输入区（文本输入 + 上传附件按钮 + 发送/停止）。三页保持挂载，切页不丢失聊天/流式状态、面板 iframe 交互状态与知识点视图状态。
- **面板无限画布交互**：面板页内每个面板是无限画布（模板见 §6）：在非交互背景左键拖拽平移（无边界，交互元素与 `data-sparkel-interactive` 元素不触发平移、照常点击/输入），滚轮以鼠标位置为锚缩放（10%–800%，不滚动外层页面），`window.sparkel.canvas` 提供 `getView`/`setView`/`resetView`/`centerOn`/`screenToWorld`/`worldToScreen`；视口状态只在 iframe 内存，重载/保存/切换面板或科目后回到初始视图 `{0,0,1}`。`panel_capture` 的 iframe rasterizer 截当前平移/缩放视口。
- **知识点页**：默认显示当前科目（根科目对应根 `KNOWLEDGE.jsonl`），可开启「全部科目」按科目分组显示（根在前、科目名升序；只显示存在文件的分组）。工具条：树/列表/图视图切换（默认树视图）、搜索框（匹配 `statement`/`id`/`tags`）、标签过滤下拉、「全部科目」开关、刷新按钮；状态行显示条数、`skipped`/无效路径/无效链接/层级字段计数与加载态；空状态提示对应 `KNOWLEDGE.jsonl` 路径。每次切到知识点标签、或标签处于激活时刷新 token 变化（聊天 run 结束、写入类工具结束）重新调用 `knowledge.list`，也可手动刷新。树视图成树规则：每个科目独立成树；无 `parent` 的知识点按 `path` 逐段创建分类节点并挂在末段分类下（无 `path` 直接挂在科目根），分类节点按首次出现顺序排列；有 `parent` 的知识点挂在父知识点节点下，递归形成父子树，跨 `path` 时以父所在位置为准（子节点自身 `path` 不另建分类），同层知识点按文件顺序排列；宿主已把悬空/自引用/成环 `parent` 降级为 `null`。分类节点与带子节点的知识点节点带箭头按钮与 `aria-expanded`，点击或键盘 Enter/Space 切换展开/折叠（默认展开）；搜索/标签过滤作用于知识点：命中项保留其全部祖先（分类与父知识点）并强制展开，未命中且非祖先的节点隐藏，清空过滤后恢复原折叠状态；祖先知识点标为 `knowledge-ancestor`；层级降级/忽略项在条目元信息显示警告；关联跳转选中被折叠子树内的知识点时自动展开其祖先；「全部科目」时按科目分组的树。列表视图按科目分组，每条主显示 `statement`，附 `id`、标签（点击过滤）、`detail`/`panel` 文件存在性说明；有出链/入链时分别列出（出链显示 `to`/类型/标签，悬空链接标注「未解析」且不可跳转；点击已解析出链或入链选中对应知识点并滚动到该条；选中后顶部详情卡显示该项与三个操作）。每条（及选中详情卡）三个操作：**查看解释**（`detail_exists` 时启用，在「面板」页的文件视图中打开 `detail` 文件，复用现有查看/编辑/删除路径；否则禁用并带原因 title）；**打开展示页**（`panel_exists` 时启用，切到「面板」标签、把当前科目切到该面板所属科目，并经 `PanelWorkspace` 的 `openRequest {path, seq}` 打开指定面板路径；否则禁用）；**问 AI**（在该知识点所属科目经 `chat.sessions.create {subject?, knowledge:{id, statement}}` 新建带 `knowledge` 元数据的会话并自动发送 `请解释这个知识点（id=<id>）：<statement>`，切到「聊天」页；同一知识点再次点击每次新建一个会话，不复用旧会话）。聊天页会话头部在所属会话带 `knowledge` 时显示知识点标记（含 `id` 与截断 `statement`）。图视图：`<svg>` 确定性力导向布局（无第三方依赖）；每个知识点一个节点（标签为 `statement` 截断，按科目着色），`links` 为有向边（箭头、`type`/`label` 文本与 `<title>` 悬停提示）；悬空链接画到小号虚线幽灵节点（`kg-node-ghost`），孤立节点（无任何入/出/悬空链）以虚线描边与半透明填充区分（`kg-node-isolated`）；点击节点选中并显示详情卡与三个操作；悬停节点高亮自身与邻接节点/相邻边、其余置淡；搜索与标签过滤同样作用于节点集合（目标被过滤掉的边不画）；滚轮与按钮缩放（0.4–2.5）、拖拽背景平移、重置视图；工具条显示节点/边/悬空链计数，空数据显示空状态。
- **根文件**：AGENTS.md / SOUL.md / preferences.md 可查看可编辑（编辑区 + 保存按钮 → `fs_write` 提交并记 `system.preference_edit` / `system.root_file_edit`）；STRUCTURE.md 只读展示。
- **工作区选择**：启动时 `workspace_dir` 未设置 → 整页选择界面：选择已有文件夹 / 新建文件夹（输入路径）；非空目录确认；已有 git 仓库复用（宿主初始化见 §3）；顶栏提供“切换工作区”入口（最小实现）。
- **首次引导空状态**：工作区已配置但缺少任一 `AGENTS.md` / `SOUL.md` / `preferences.md` 或无科目目录（由前端 `fs_list` 根目录结果判定）时，「面板」页显示轻量引导卡片（不阻塞其他操作）：说明缺少的根文件 / 尚无科目目录，提供可编辑的预置首条消息与主按钮「让 AI 初始化工作区」，以及「忽略」关闭（按工作区路径记在 localStorage，不写 config）。点击主按钮切换当前科目为根（无科目）、切到「聊天」页并在根科目发起 `chat.run`（发送预置或编辑后的消息）；宿主不创建任何模板文件，AI 通过现有 `fs_*` 工具自行创建。工作区文件/科目存在后引导自动消失。运行期间与结束后（`tool.ended` 的写入类工具、`run.ended`）左侧科目列表、文件树与面板清单自动刷新。
- **保存/版本**：保存按钮调 `panel_save`；成功后 tab 版本号刷新、脏标记清除；失败显示错误码与原因（`E_LOCK_TIMEOUT` 提示“面板正被 AI 写入”）。
- **停止**：顶栏/聊天输入区“停止”调 `POST /rpc/run.cancel {run_id}`；`chat.run` 尚未返回 `run_id` 时先标记取消，返回后立即补发 `run.cancel`；本轮在首个输出前取消时只标记本轮产生的 assistant 项（不误标上一轮），正在流的消息标注“已取消”，子代理级联取消，未保存草稿保留。
- **聊天**：自写消息流；消息气泡、可折叠工具调用块（name/args 摘要/状态/结果摘要，图片结果内联缩略图）、附件卡片、错误行内展示可重试。
- **高危确认弹窗**：收到 `approval.request` 时前端弹出确认对话框（列出待处理队列、工具、路径与完整参数；经 portal 跨标签页显示）；批准/拒绝调用 `approval.respond`，提交中禁用对应按钮；仅成功或 `E_NOT_FOUND` 时移除该项，其它失败保留弹窗并显示错误供重试；工具结束或运行结束时移除对应待处理项。
- **聊天 Markdown 渲染**：助手消息经 `MarkdownText`（`src/shell/MarkdownText.tsx`）渲染，按消息 `React.memo`，历史消息不随流式增量重解析；不启用 rehype-raw，原始 HTML 标签按文本转义显示，不执行脚本或事件属性。站内锚点 `decodeURIComponent` 失败时回退原文；工作区图片缓存有 60s TTL 与 32 项容量上限；工作区切换/重载清空全部缓存（`clearWorkspaceImageCache()`），AI 写入的 `tool.ended` 仅在参数路径命中图片扩展名时定向失效该图片缓存（`invalidateWorkspaceImage`），`run.ended` 统一节流（150ms 合并）清空一次；重取期间保留已加载图片直到新图到达（不退回加载中占位）。
  - 代码块：`rehype-highlight`（`highlight.js` common 语言集，关闭自动检测）语法高亮，Mocha/Latte 分别提供 Catppuccin 令牌颜色；代码块头部显示语言标签、「换行」切换与「复制」按钮（复制成功/失败反馈）；代码区横向滚动并限制最大高度；行内 code 使用独立背景/边框样式。流式未闭合围栏按尾部代码块稳定渲染。
  - GFM：`remark-gfm` 提供表格（对齐、单元格换行、外层容器横向滚动）、任务列表（checkbox 禁用）、删除线、自动链接与脚注（引用/回链跳转只滚动 `.chat-stream` 并以 `history.replaceState` 更新片段，不移动外壳滚动位置）；标题 h1–h6 样式限定在 `.chat-md` 内，不劫持全局标题层级，并补齐嵌套列表、引用、分隔线、粗斜体样式。
  - 数学：`remark-math` + `rehype-katex` 渲染 `$...$`、`$$...$$`；`normalizeMathDelimiters` 在解析前把 `\(...\)`、`\[...\]` 转为数学定界符，扫描时跳过 fenced code、inline code 与反斜杠转义，并整段跳过已闭合的 `$`/`$$` 数学内容；未闭合的 `\(`、`\[`、`$$` 保持字面文本（流式中 `$$` 不吞掉后续内容），闭合后再渲染；KaTeX 颜色继承消息文本。
  - Mermaid：` ```mermaid ` 流式期间显示待渲染代码块（不调用 mermaid），消息完成后渲染；`mermaid` 通过动态 `import('mermaid')` 拆为懒加载 chunk，不进入主包；配置 `securityLevel: 'strict'`、`suppressErrorRendering: true`，不绑定 click 回调，仅注入 mermaid v13 内置 allow-list 生成的 SVG；主题颜色取自当前 CSS 变量并在 Mocha/Latte 切换时重渲染；渲染失败回退原代码并显示错误摘要。
  - 链接与安全：仅 `http:`/`https:` 链接渲染为外链（`target="_blank" rel="noopener noreferrer"`），`#fragment` 为页内锚点/脚注；`javascript:`、`data:` 与其他协议显示为不可点击文本。Tauri 主窗口配置 `onNewWindow: allowDefault` 且 `urls` 仅允许 `http://*`、`https://*`，外链在独立新窗口打开，不导航主应用页；未引入 opener 插件。Tauri `security.csp` 仍为 `null`，Markdown 自身不发起远程资源加载。
  - 图片：仅允许工作区相对路径，经 `user_read` 读取图片并转为 data URL（宿主 `user_read` 先检查图片 ≤10MB，超限返回 `E_LIMIT`；前端另有 12MB 上限并按路径模块级缓存）；`http(s)`、协议相对、`data:` 与含 `..` 的越界路径一律不加载，显示 alt 与原因占位；显示限制 `max-width: 100%`、`max-height: min(60vh, 480px)`，加载失败显示占位。
  - 字号与主题：Markdown 全部使用主题 CSS 变量与 rem/em，随 `--font-size-base`（12–22 px）与 `data-theme`（Mocha/Latte）变化；复制、换行、链接、脚注交互在两主题和字号范围内可用。
- **字号**：设置弹窗提供「界面字号」（12–22 px，整数/数值输入，默认 16），保存经 `config.update` 写入 `font_size` 并持久化；前端以根字号 CSS 变量 `--font-size-base` 驱动 `html` 字号，其余界面文本统一使用 rem/em，保存后即时生效（不重启），刷新/切换标签后保持；覆盖顶栏、侧栏文件树、文件查看/编辑、事件页、聊天消息（含 Markdown）、工具块与输入框；面板 iframe 内 AI 编写的 HTML 不随调。Mocha/Latte 两主题共用该变量。
- **思考等级**：设置弹窗提供「思考等级」下拉（关 off / 最低 minimal / 低 low / 中 medium / 高 high / 超高 xhigh / 最高 max，默认中 medium），显示当前值与说明一句；保存经 `config.update` 写入 `thinking_level` 并持久化，从下一次 `chat.run` 起生效（无需重启），子代理创建时继承当前配置值；模型不支持时由 pi-ai 按模型能力降级或忽略。
- **错误显示**：顶栏 toast/横幅承载侧车断连、provider 错误；工具错误在对应工具块内展示 code+message。
- **聊天会话**：顶栏科目下拉显示当前科目名；聊天页顶部显示当前科目 + 知识点标记（当前会话带 `knowledge` 时）+ 会话下拉（该科目会话列表，持久化上次选中项）+「重命名」按钮与「新建会话」按钮（创建请求进行中禁用，双击只发一次；请求序号与发起科目/工作区校验失败的结果丢弃；`chatTask` 完成后科目已变则丢弃；`send` 使用 conversation 所属科目）。切换会话清空待发送素材；切换科目/工作区清空绑定发起科目的 `queuedPrompt`；仅打开工作区选择器后取消不停当前 run，确认 `workspace.use` 成功（`onConfigured`）后才停止进行中的 run、清空 `queuedPrompt` 并重置线程/审批/图片缓存。未加载线程的 SSE 事件按 conversation 缓存，`chat.history` 加载后回放当前运行中 run 的事件并附着状态（`run.started`、`E_CONFLICT data.run_id` 均可自动附着）；发送遇 `E_CONFLICT` 附着时恢复输入框文本（不静默丢失），按 `run_id` 回放线程 pending 期间缓冲的事件，并在聊天流中给出「已附着到进行中的运行」提示。文件视图读取/保存使用请求序号，旧路径响应不覆盖新路径。「重命名」点击后在头部内联展开输入框（预填当前标题，Enter 保存、Esc 取消，trim 后 1–80 字，非法输入内联报错，保存中禁用），保存调 `chat.sessions.rename` 并用返回列表更新下拉，不切换当前会话、不干扰流式输出；await 返回后仅在请求序号、科目、工作区与当前会话均未变时才更新会话列表/状态，过期响应丢弃；SSE `chat.session.renamed` 实时更新下拉标题；切换会话/新建会话时递增序号并同步复位 `renameSaving`（改名进行中切会话后再开改名不会卡在保存中）。SSE 重连成功后重新拉取 `chat.sessions.list`，按 `active_run_id` 对账所有已加载线程（当前会话与后台运行线程）：服务端仍有活动 run 时自动附着；服务端无活动 run 而本地仍 running/有 activeRunId 时逐个 `chat.history` 对账，清 running 状态与停止按钮并用历史 messages 重建/补全断线期间完成的 assistant 回复（丢失 `run.ended` 不再永久显示运行中，也不再丢失断线期间完成的回复）。图片缓存按路径定向失效或由 `run.ended` 节流清空，代际变化时已挂载的 `MarkdownImage` 重新取图但保留旧图直至新图到达；一次 run 多次 `fs_write` 不会让已有图片反复退化为加载中。切换科目/会话只切换当前展示的会话：未加载过的会话向 `chat.history` 拉取，已访问过的会话在内存中按 conversation_id 分桶缓存并继续接收 SSE 更新，切回时保留历史与运行中状态；流式事件按 conversation_id + run_id 路由到对应会话桶，别的会话的 delta 不会画进当前聊天页；后台运行结束或切回时该会话状态正确。发送携带当前 conversation_id，`chat.run` 只在该会话运行；`chat.reset` 只重置当前会话。
- **外部只读引用**：聊天输入区「附件」旁提供「引用文件夹」按钮；Tauri 下调用 `@tauri-apps/plugin-dialog` 目录选择器（`open({directory:true})`），浏览器/dev 或调用失败时回退为路径输入框（绝对路径，Enter/确定提交，Esc/取消关闭）。授权结果以 chip 显示在输入区上方（文件夹名 + 完整路径 title + × 撤销），仅当前会话有效；切换会话时按 `ref.list {conversation_id}` 重显对应会话的 chips，刷新页面后向 sidecar 查询重显（sidecar 重启后清空）；授权/撤销失败错误内联显示。
- **当前实现现状**：面板页已按当前科目隔离面板清单、选中面板与渲染内容（根级面板归「根（无科目）」）；面板是无限画布（空白背景左键拖拽平移、滚轮以鼠标位置为锚缩放 10%–800%、`window.sparkel.canvas` helper、交互元素不触发平移、重载/切换后回到初始视图）；聊天已按科目 + 会话隔离（见上条）；主区默认停在「面板」页，通过顶部标签切换到「聊天」或「知识点」页，聊天页取代原右侧抽屉；知识点页已实现默认树视图（分类路径节点 + `parent` 父子嵌套、展开/折叠与键盘/aria-expanded、过滤保留祖先并展开）与列表/图视图、搜索与标签过滤、全部科目分组、层级字段容错警告、出链/入链与悬空链接显示、查看解释/打开展示页/问 AI 三个操作与跳转、切标签与 run 结束刷新；聊天会话可带 `knowledge` 元数据并在头部显示知识点标记；文件视图对根文件与科目内非根文本文件可编辑保存（`fs_write`，actor=`user`），科目内非根文件可删除（`fs_delete`，UI 二次确认，记 `system.save`）；`STRUCTURE.md` 只读；侧栏文件树按 `user_list` 返回的路径以 `/` 构造嵌套树（同层目录在前、名称升序；层级缩进；目录节点带箭头与 `aria-expanded`，点击或键盘可展开/收起，展开状态在重渲染与打开文件时保持；根文件单列入口且不在树中重复出现；含根与各科目 `.sparkel/` 及 `meta`/`uploads`/`extracts` 子树），列出工作区全部文件，`.git/` 隐藏且不可读；`.sparkel/` 内容只读（不可编辑/删除），文本直接显示、图片上传预览、其他二进制提示不可文本显示且不报错；侧栏“事件（只读）”入口打开当前科目或根只读事件列表（`events.query`，limit 100，可按 kind 过滤，显示 ts/kind/actor/source/payload 摘要）。`panel_render` 每次返回新的 `bridge_nonce`，前端只接受来源为当前 iframe 且 nonce 匹配的桥消息；`ready` 仅在首次 load 后接受，ready 前合法消息排队待 ready 后回放；load 前 ready 或首次 load 后任意 load 即禁用桥、清空队列、拒绝消息、不向新文档发送在途回复并提示点「重载」恢复；`refreshToken` 变化时重扫列表，仅当前激活面板内容（`committed_version`/`dirty`/`srcdoc` 忽略 nonce）变化才重挂 iframe，否则保持 iframe 与交互状态；保存按钮在 `dirty=false`（无未保存修改）时禁用。

## 11. 配置与密钥

- `config.json`（位于 `~/.local/share/com.sparkelstudy.app/`，§3）：`{ schema_version:1, provider, model, providers:{ [id]: { base_url?, api_key_env? } }, workspace_dir, theme:"mocha"|"latte", font_size:16, thinking_level:"medium", confirm_high_risk:true, prompt_max_file_chars:16000, events_max_bytes:2000000, bash_timeout_ms:60000, limits:{ max_subagents:4, max_depth:3, lease_wait_ms:30000, tool_output_max:65536, upload_max_mb:50 } }`。`font_size` 为界面字号（px，数值 12–22，默认 16），由设置弹窗经 `config.update` 修改；缺省或越界值读取时回落默认 16，`config.update` 传入范围外值返回 `E_INVALID_ARG`。`prompt_max_file_chars` 为系统提示词单文件字符上限（整数 1000–200000，默认 16000；`config.get` 可见，`config.update` 可改，越界/非整数返回 `E_INVALID_ARG`，读取到非法持久化值时回落默认）。`events_max_bytes` 为事件日志轮转阈值（整数 1–1,000,000,000 字节，默认 2,000,000；`config.get`/`config.update` 同上校验）。`bash_timeout_ms` 为 bash 工具默认超时毫秒数（整数 1000–600000，默认 60000；`config.get`/`config.update` 同上校验，非法持久化值读取时回落默认）。`workspace_dir` 初始未设置（`null`），无默认值，由首次启动选择写入（§10）；首次启动生成其余默认值（provider/model 让用户选，见 §14）。`max_subagent_steps` 未入 config（固定默认 50，§7）。`asset.upload` RPC 的 HTTP body 上限 72MB。`limits` 子键在 `config.update` 时校验为整数并限范围（`max_subagents` 1–32、`max_depth` 1–10、`max_subagent_steps` 1–500、`lease_wait_ms` 0–600000、`tool_output_max` 256–10000000、`upload_max_mb` 1–1024），非法值返回 `E_INVALID_ARG`；读取持久化配置时按子键校验，非法/缺失回落各自默认（其余合法子键保留）。`DEFAULT_LIMITS`/`LIMIT_SPECS`/`normalizeLimits` 由 `config.mjs` 导出供资源层读取。
- `limits.max_subagent_steps`：未写入默认配置；显式写入正整数时作为子代理默认 `maxTurns`（否则 50），单次 `task.max_steps` 覆盖。
- `external_allowlist`：`string[]`，默认 `[]`（空列表拒绝对外代理全部请求）；条目为主机名（如 `api.example.com`，精确匹配）或 `*.example.com`（仅匹配子域，不匹配 `example.com` 本身）；`config.update` 校验格式（去空白、转小写、去重，非法项返回 `E_INVALID_ARG`），非法/损坏值读取时回落 `[]`；设置弹窗提供列表、添加与删除。
- `confirm_high_risk`：布尔值，默认 `true`；为 `true` 时 AI 发起的 `fs_delete` 执行前需用户经确认弹窗批准（§4）；`config.update` 传入非布尔返回 `E_INVALID_ARG`，读取到非法持久化值时回落 `true`。
- `thinking_level`：思考等级，允许值 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（与 pi-durable `AgentState.thinkingLevel` 一致），默认 `medium`；设置弹窗经 `config.update` 修改，非法值返回 `E_INVALID_ARG`，读取到缺省或非法持久化值时回落默认 `medium`；改动从下一次 `chat.run` 起生效，子代理创建时继承当前配置值。
- 密钥：v1 默认 `secrets.json`（0600，appdata 目录 0700，不入手工 git，工作区外）；首次/后续加载时若文件或目录存在则收紧权限为 0600/0700；`api_key_env` 支持从环境变量读取优先。OS keyring 作为增强候选（细节见 §14）。
- 主题：Catppuccin Mocha（深）/ Latte（浅）CSS 变量，`<html data-theme>` 切换，iframe `theme.change` 同步；面板模板注入 `--ctp-*` 变量。
- `providers.list` RPC 返回 `[{ id, name, models: [{ id, name }] }]`（pi-ai 内置 provider/model 目录，过滤无模型的 provider）。
- 首次引导空状态的“忽略”只存前端 localStorage（按工作区路径为键），不写入 `config.json`；没有新增配置项，也没有新增 RPC。

## 12. 错误处理、并发与边界

- 锁竞争：FIFO 队列 + 超时失败（`E_LOCK_TIMEOUT` 带当前 writer 与 `expires_at`），AI 可重试或先读 live。
- git：所有 git 操作在宿主进程内单队列串行；无仓库/命令失败返回 `E_GIT`（`data.stderr` 摘要）；git 工具受路径边界约束，仅操作工作区仓库。
- 租约心跳 10s，TTL 60s；进程崩溃后 meta 中残留 `writing` 在下次启动清理为 `null`，遗留 `.sparkel-tmp` 转 orphan（用户 `.tmp` 不动）。（写事务临时文件与租约/面板保存的同 writer 复用见 §4/§6。）
- 取消：run 取消信号经 Harness abort（`harness.abortTask` / `root.abort`）→ 中断工具、释放租约（未保存面板草稿保留）；已完成的原子提交不回滚；bash 工具在取消信号或会话/sidecar 关闭时杀掉其独立进程组（先 SIGTERM，500ms 后 SIGKILL；关闭时直接 SIGKILL）；bash 超时同样先 SIGTERM 进程组、500ms 后 SIGKILL。
- 上限：单工具结果 64KB 截断（bash 工具结果声明 1MB 上限以容纳结构化 stdout/stderr）；上传素材 50MB（config `upload_max_mb`）；子代理并发 4 / 深度 3 / `max_steps` 50；单次 `fs_read` 默认 256KB（超出需 range，range 只按 fd 读取请求区间且 ≤8MB），`fs_grep` 单文件 >2MB 跳过并计数，`user_read` 图片 ≤10MB（超限 `E_LIMIT`），`fs_edit` 文件 ≤8MB、`knowledge.list` 解析的 `KNOWLEDGE.jsonl` ≤8MB、面板读取 ≤2MB（均先 `O_NOFOLLOW` 打开并 fstat，超限 `E_LIMIT`），提示词读取先做 symlink containment 并按 `prompt_max_file_chars × 4` 字节有界读取后截断；bash stdout/stderr 各 200KB（保留头尾并插入截断标记），`timeout_ms` 1000–600000；系统提示词单文件 `prompt_max_file_chars`（默认 16000）；事件日志按 `events_max_bytes`（默认 2,000,000 字节）轮转归档；外部代理单次 GET 超时 10s、响应体 5MB、重定向最多 5 跳；外部只读引用：`ref_list` 单目录 500 条、`ref_read` 文本单次 200KB（按 UTF-8 字符边界分块）、图片 ≤10MB、PDF 默认 ≤50MB/≤500 页/抽取文本 ≤10MB/抽取超时 30s（超限 `E_REF_TOO_LARGE`），PDF 抽取缓存在 appdata `ref-extracts/`（授权目录永不写入）；素材读取文本 ≤1MB、图片 ≤10MB、PDF `page_range` 跨度 ≤10 页且单次文本 ≤1MB（超限 `E_LIMIT`）；PDF 上限可用环境变量 `SPARKEL_PDF_*`、素材读取上限可用 `SPARKEL_ASSET_*` 覆盖（见 §9）。
- 安全隔离：面板 iframe 无 same-origin、无网络、无宿主导入；AI 的文件/资源/git/面板工具限制在工作区路径边界内（`.sparkel`/`.git` 对 AI 文件工具拒绝；UI 可只读查看 `.sparkel`，`.git` 对 UI 与工具均隐藏/拒绝）；sidecar 仅监听 `127.0.0.1` 随机端口 + 启动随机 token（仅请求头校验，SSE 亦走 `Authorization` 头）；HTTP body 按字节计数（UTF-8 Buffer 分片后解码）；CORS 仅允许应用源与本地测试源；畸形 percent-encoding 路径返回 400 且不崩溃；外部资源代理只能访问 `external_allowlist` 中的 http/https 主机，完整 128 位解析 IPv6 并拒绝 loopback/私网/链路本地/ULA/组播/保留/IPv4-mapped（含十六进制 `::ffff:7f00:1`）/IPv4-compatible/NAT64（`64:ff9b::/96`、`64:ff9b:1::/48`）等地址（SSRF 防护），DNS AAAA 与重定向逐跳同样校验；外部只读引用按会话授权仅存 sidecar 内存，授权根在授予时记录 realpath + `dev`/`ino`，每次访问校验身份未变（被替换返回 `E_REF_CHANGED`）且目标 realpath 仍在根内（拒绝 symlink/`..` 越界与绝对路径）；路径解析在 realpath 后重查 `.git`/`.sparkel` 段，`fs_read` 不跟随 symlink；事件 ID 为同毫秒单调 ULID，`ref_*` 仅 `ref_list`/`ref_read` 只读工具，`fs_*` 仍只允许工作区路径。
- 高危确认：仅 AI 工具调用（当前规则：`fs_delete`，`confirm_high_risk=true`）走审批门；待处理审批只存 sidecar 内存、不持久化，进程退出即丢失并视为拒绝。默认 120s 无回应自动拒绝（工具返回 `E_DENIED`）；run 取消、会话重置/删除或 sidecar 关闭时挂起审批自动拒绝；前端用户直接 `fs_delete` RPC 不走此门。
- bash 非沙箱：bash 是强能力，风险高于 `fs_*`。命令以当前用户身份运行、继承宿主环境变量，可读写该用户可访问的一切路径（与工作区路径边界无关）；`cwd` 仅约束工作目录（默认工作区根，解析后须在工作区内），命令可通过 `cd` 或绝对路径访问工作区外。stdin 关闭（立即 EOF）；不注入 sidecar token 到子进程环境（token 仅存在于 sidecar 进程内存与启动 stdout，不写入 `process.env`）。无审批门（本分支不依赖 `approvals` 模块），命令风险由用户控制；面板仍只跑在无 same-origin、无网络的 iframe 内；无系统级沙箱/容器隔离。

### 12.1 已知风险接受项：主窗口 `security.csp = null` 与安全说明

- **现状**：`src-tauri/tauri.conf.json` 保持 `app.security.csp = null`；`onNewWindow` 仍为 `allowDefault` 且仅放行 `http://*`、`https://*`。**这是已评审的已知风险接受项，不是遗漏。**
- **原因**：主窗口是固定外壳 + 可编程面板的唯一宿主。面板 iframe 使用 `srcdoc` 且 `sandbox="allow-scripts"`（无 same-origin）；`srcdoc` 文档会继承父窗口 CSP。若给主窗口设置严格 CSP（如 `script-src 'self'`），面板内联脚本/样式会被继承策略阻断；若放宽到 `'unsafe-inline'` 以保面板运行，则主窗口自身的内联脚本保护同样失效，且 Vite dev HMR（inline React Refresh preamble、`ws://localhost:1420`）、Tauri 注入脚本与 `about:srcdoc` 的 `frame-src` 行为需逐一实测，无法在不破坏面板/开发 HMR/截图的前提下得到有意义的最小 CSP。
- **补偿控制（安全说明）**：
  - 面板运行在 `sandbox="allow-scripts"`（无 `allow-same-origin`、无 top-navigation、无表单/弹窗），并在文档最前注入 CSP（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`），禁止面板直连网络、提交表单、改写 base；外部资源只能经宿主 `external.fetch` 白名单代理。
  - 桥消息双向绑定：每次渲染随机 nonce，宿主仅接受来自当前 iframe 且 nonce 正确的消息；`ready` 仅在 iframe 首次 `load` 后接受（load 前伪造 `ready` 被拒并使随后的 `load` 判为导航），`ready` 前到达的合法桥消息排队、`ready` 后按序回放，`fetch.reply`/`capture` 仅在 `loadedOnce && ready && !navigated` 时发出；首次 `load` 之后任意 `load`（或 load 前已收到过 `ready`）即置导航失效、桥禁用、队列清空并拒收消息，不再向新文档发送在途 `fetch.reply`/`capture`；宿主→iframe 消息不带 nonce，避免导航后泄露。
  - 主窗口不加载远程内容：Markdown 远程图片不加载、原始 HTML 转义、外链只以 `http/https` 在独立新窗打开；没有 `unsafe-eval` 需求来源的第三方脚本。
  - sidecar 只监听 `127.0.0.1`，仅头 token 鉴权、CORS 限应用/本地源、URL 不含 token；release 关闭 POC 路由。
  - **残余风险**：主窗口若出现 DOM XSS（例如未来引入未转义 HTML/第三方脚本），无 CSP 兜底，可读取前端内存中的 sidecar token 并调用 RPC（受工作区路径边界与审批门约束，但 AI 工具面权力较大）。升级方向：将外壳与面板拆分到不同 WebView/协议源、或为 srcdoc 面板改用独立 origin 并用 `csp` + nonce 精细化配置，重新评估后启用主窗口 CSP。

## 13. POC 验证项与验收点（按风险排序）

POC 1–9 已跑通。

- **测试入口**：`npm test` 依次执行 `npm run build`、`node sidecar/poc1-test.mjs` … `poc5-test.mjs`、`node sidecar/mvp1-test.mjs`、`node sidecar/external-test.mjs`、`node sidecar/server-hardening-test.mjs`、`node sidecar/risk-confirm-test.mjs`、`node sidecar/knowledge-test.mjs`、`node sidecar/knowledge-e2e-test.mjs`、`node sidecar/ref-read-test.mjs`、`node sidecar/host-hardening-test.mjs`、`node sidecar/bash-test.mjs`、`node sidecar/skill-test.mjs`、`node sidecar/thinking-test.mjs`、`node sidecar/thinking-e2e-test.mjs`、`node sidecar/panel-canvas-e2e-test.mjs`、`node sidecar/session-names-test.mjs`、`node sidecar/session-names-e2e-test.mjs`、`node sidecar/runtime-chat-test.mjs`、`node sidecar/runtime-chat-e2e-test.mjs`，任一失败非零退出。测试默认使用 faux/mock provider，不依赖外部 API；`mvp1-test.mjs` 的真实 DeepSeek 小对话仅在显式 `MVP1_REAL_DEEPSEEK=1` 且存在 `DEEPSEEK_API_KEY` 时执行并断言结果，否则输出 `SKIP` 并在汇总标注跳过（不计为通过）。`bash-test.mjs` 在本机无 `uv` 时跳过两项 uv/python 检查并在汇总标注 skipped、进程残留检查优先扫描 `/proc`（无 `/proc` 才回退 `pgrep`，二者不可用则报错）；端到端脚本需要 headless Chromium（默认 `/usr/bin/google-chrome-stable`，可用 `CHROME_BIN` 覆盖）；全部测试的临时目录在 finally 清理（`BASH_KEEP=1`/`MVP1_KEEP=1`/`KNOWLEDGE_E2E_KEEP=1`/`THINKING_E2E_KEEP=1`/`PANEL_CANVAS_E2E_KEEP=1`/`SESSION_NAMES_E2E_KEEP=1`/`RUNTIME_CHAT_E2E_KEEP=1` 可保留调试）。
- **测试接口与自检页**：`/poc/run`、`/poc/events` 与 `POC_PROVIDER`/`POC_MODEL`/`POC_CONFIG`/`POC_DATA_DIR`/`POC_MOCK_TPS` 环境变量仅用于 poc1/poc3/poc4 测试（faux provider）；`SPARKEL_RELEASE=1`（release 构建由 Rust 启动 sidecar 时注入）下 `/poc/*` 路由关闭返回 404；不存在 POC 演示 UI、`/poc/info` 与 `/poc/client-report` 路由。开发自检页 `VerifyApp`（`src/VerifyApp.tsx`、`src/verify.ts` 三项自检）仅在 `?verify=1` 或 `VITE_AUTOCLOSE=1` 时挂载，输出写入本地 `verification/`（`.gitignore` 忽略，不进版本库）。
- **聊天 Markdown 验证**：headless Chromium + mock sidecar 检查代码高亮/复制/换行、表格对齐/换行/窄屏横向滚动、任务列表、脚注跳转、`$`/`$$`/`\(...\)`/`\[...\]` 数学与代码内排除、Mermaid 渲染/失败回退/注入拦截、外链属性与危险链接拦截、工作区图片与远程/缺失/越界图片占位、原始 HTML 不执行、流式半截 Markdown 与未闭合公式稳定、Mocha/Latte 截图与 12–22 px 字号；结果与截图写入本地 `verification/`（已加入 `.gitignore`，不进版本库）。

1. **pi 接入**（已通过）：三包精确锁版跑通带工具调用的对话；provider 切换（mock/faux 与至少一个真实 provider）成功；pi-durable 重启后恢复会话并跳过已完成工具；`openNodeJsonlStorage`（JSONL + fsync）与 `harness.resume()` 生效。
2. **资源模型**（已通过）：两 writer 争同一路径 → 第二者排队超时 `E_LOCK_TIMEOUT`；租约心跳超 60s 自动释放；`fs_read(mode:"live")` 在写入中读到临时内容；崩溃后 orphan 处理；版本号递增正确。
3. **面板读写与截图**（已通过）：AI 写 HTML→iframe 实时渲染；`panel_edit` 在内容变化时热重载；`state`/`event` 桥接消息经统一 `appendEvent` 落盘（轮转/字节上限/ULID，payload ≤16KB、每秒 50 次限流，panel_path 必须真实存在）；CSP 阻断外网且放在文档最前（假 `<head>` 注释不影响）；保存→版本+1、重载回 committed；面板清单扫描工作区 `*.html`；`panel_capture`：仅 iframe rasterizer 出图（当前视口，无隐藏 WebView、无 token URL），base64 <2MB，失败回落 state JSON + `image_unavailable`；每次 render 随机 nonce 校验，伪造 nonce 与 iframe 导航后消息被拒；ready 前合法消息排队后在 ready 时处理，load 前伪造 ready 后导航时外域 load 被拒且无 reply。无限画布：空白背景左键拖拽平移（无边界）、交互元素不误平移且点击照常、滚轮以鼠标位置为锚缩放并钳制 10%–800%、`window.sparkel.canvas` helper、负坐标/远处内容可平移到可见、平移/缩放后 rasterizer 截图与当前视口一致（headless Chromium 像素校验）、旧简单面板仍渲染（`panel-canvas-e2e-test.mjs`）。
4. **子代理**（已通过）：`task` 并行 2 个子代理、嵌套 1 层；取消父级联取消；租约授予后子代理写、归还；结果回收为父工具结果；子会话仅推 `subagent.status`。
5. **摄入**（已通过）：上传 PDF 用 pdfjs-dist legacy build 抽取分页文本（`p001` 起，状态 `ok|partial|no_text`）；上传图片作为 image tool result（含 `model_no_vision` 分支）；文本直读；引用标记显示；`asset_list` 含 `extract_status`/`page_count`；subject 缺省落根 `.sparkel`。
6. **工作区与 git**（已通过）：首次启动选/建工作区 → `config.workspace_dir` 写入；非空目录返回 `E_CONFIRM_REQUIRED` 需确认；宿主 `git init` + 默认 `.gitignore`（`.sparkel/` 下 `events*.jsonl`、`events/`、`meta/`、`extracts/` 被忽略，`.sparkel/uploads/` 与内容文件被跟踪）；已有仓库复用；AI 调 `git_commit` 成功、`git_status`/`git_diff`（指定 `commit` 返回该提交 patch）/`git_log` 可见；无 identity 时兜底生效；路径越界/无仓库返回 `E_GIT`；appdata 位于 `~/.local/share/com.sparkelstudy.app/`。
7. **外部资源代理**（已通过）：`external_allowlist` 默认空拒、精确/通配匹配、非法项 `E_INVALID_ARG`、配置持久化；`external.fetch` 校验非 http(s)/私网/loopback（即使写入白名单也拒）、完整 128 位 IPv6 解析拒绝 IPv4-mapped/兼容/NAT64/ULA/链路本地/组播/保留地址（含 `::ffff:7f00:1`、`::ffff:a9fe:a9fe` 等十六进制形式）、逐跳重定向白名单与 5 跳上限、5MB 上限、10s 超时、base64/status/mime/final_url 返回、DNS A/AAAA 私网解析拒绝；面板模板注入 `window.sparkel.fetch`/`fetchDataUrl` 且 CSP 保持 `connect-src 'none'`。
8. **外部只读引用**（已通过）：`ref.grant`/`ref.list`/`ref.revoke` 与 `system.ref_grant`/`system.ref_revoke` 事件；`ref_list`（嵌套目录/排序/500 条上限）与 `ref_read`（文本 200KB 分页续读、PDF 按页抽取与 appdata 缓存、图片 image block 与 `model_no_vision`）；越界（`..`、绝对路径、symlink 逃逸）、不可读、超大、二进制/目录拒绝；跨会话、撤销后、会话删除后、重启后 ref_id 不可用；系统提示词授权行与撤销后无授权；`ref_*` 只读工具面与 `fs_*` 工作区边界；授权目录无任何写入。
9. **bash 与 uv/python**（已通过）：`bash` 工具注册进 AI 工具集；echo/退出码/stderr、非零退出不抛异常、stdin EOF 不阻塞、`cwd` 默认工作区根与越界拒绝（`E_PATH_OUTSIDE`/`E_INVALID_ARG`/`E_NOT_FOUND`）、`timeout_ms` 与 `bash_timeout_ms` 超时杀进程组且无残留、取消与 `cancelBash` 杀进程组（`E_CANCELLED`）、stdout/stderr 超 200KB 头尾截断标记、环境继承、`uv run python` 与 json/csv 解析成功；faux chat 经 `bash` 调用写文件并进入 SSE 事件流，`run.cancel` 杀掉运行中的 bash 进程组。
- **未验证风险**：主窗口 `security.csp = null`（已知风险接受项，理由见 §12）；真实 provider 的视觉与子代理（POC 以 faux provider 覆盖）；Tauri 文件选择器真实点选；`externalBin` 打包后的 release 应用整体运行（staging 文件闭包、语法与 staged server 启动冒烟已在 `skill-test.mjs` 验证）；`bash` 工具在真实 provider 与 headless Chromium UI 中的展示（当前以 sidecar faux + SSE 事件流验证）。

## 14. 待定 / 需用户确认（开放问题；POC 验证项见 §13）

1. 默认 `provider`/模型与密钥细节（文件 vs keyring vs 纯环境变量）。
2. 单条事件删除语义（墓碑行 vs 禁止删除）。
3. 扫描版 PDF 是否需要 OCR（v1 后置，依赖本机工具属“缺依赖”风险）。
4. git 远端与推送是否需要（v1 仅本地仓库、由 AI 决定提交）。

pi 依赖升级的检查单、API 使用面与回滚方式见 [pi-upgrade.md](pi-upgrade.md)。

## 15. 内置技能（software skill）

- **路径与格式**：内置技能位于 `sidecar/skills/<name>/SKILL.md`；宿主模块 `sidecar/host/skills.mjs` 基于 `import.meta.url` 解析 `../skills`（dev 为 `sidecar/skills`，release 为 `<resource_dir>/sidecar/skills`）。文件为 Markdown + 头部 frontmatter：`name` 须匹配 `[a-z0-9][a-z0-9-]*` 且与目录名一致，`description` 为非空简介（单句中文，说明技能用途与何时读取）；正文为自由 Markdown。现有内置技能 `sparkelstudy` 介绍软件本身（定位、界面、工作区数据、能力与工具、掌握度与偏好、上限与配置、边界与安全），不写教学法或固定学习流程。
- **只读工具**：`skill_list {}` → `{skills:[{name, description}]}`；`skill_read {name}` → `{name, description, content}`，`content` 为含 frontmatter 的完整 `SKILL.md` 文本。名称缺失或不匹配 `[a-z0-9][a-z0-9-]*` 返回 `E_INVALID_ARG`；未知技能返回 `E_SKILL_NOT_FOUND`。技能目录缺失、为空或 `SKILL.md` 无有效 frontmatter 时跳过并返回空列表/`E_SKILL_NOT_FOUND`，不崩溃。不提供任何创建、写入、修改或删除技能的宿主工具或 RPC。
- **提示词（渐进披露）**：`buildSystemPrompt` 的工具总览含 `skill_list`/`skill_read` 一行；事实区含 `内置技能（用 skill_read {name} 读取完整正文；skill_list 可列出）：<name> — <description 截断至 120 字符>` 一行（无技能时为「暂无」），默认不注入技能正文；每次运行重新读取技能目录。
- **打包**：`scripts/stage-sidecar.mjs` 将 `sidecar/skills` 与 `server.mjs`、`external.mjs`、`host`、`pi-adapter` 一并拷入 `src-tauri/sidecar-runtime`，随后断言关键文件存在、扫描 staged `.mjs` 的相对 import 闭包无缺失、对入口/关键模块执行 `node --check`，随 Tauri `resources` 映射为 `<resource_dir>/sidecar`；release 下宿主由相对模块位置解析到 `<resource_dir>/sidecar/skills`；Rust release 启动 sidecar 时注入 `SPARKEL_RELEASE=1` 关闭 `/poc/*`。
- **测试**：`sidecar/skill-test.mjs`（已注册到 `npm test`）校验内置技能列表与描述、`skill_read` 返回正文及关键章节、未知/非法名称错误码、无写途径、提示词行（不注入正文）、目录缺失/空/畸形容错，以及 staging 产物包含 `skills/sparkelstudy/SKILL.md` 与 `host/skills.mjs`。
