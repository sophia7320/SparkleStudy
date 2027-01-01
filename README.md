# SparkelStudy

SparkelStudy 是一个面向单个学习者的 agent-native 学习桌面应用：Tauri 2 桌面壳 + React 19/Vite 前端 + Node sidecar，由 pi（`@earendil-works/pi-ai`、`pi-agent-core`、`pi-durable`）驱动对话与工具调用。应用提供固定外壳（文件/事件浏览、聊天、知识点视图、设置、工作区切换）与可编程面板工作区；工作区内的 `AGENTS.md`、`SOUL.md`、`preferences.md`、根/各科目的 `KNOWLEDGE.jsonl` 以及各科目的 `STRUCTURE.md`、资料与掌握度文件由 AI 自组织维护，宿主提供文件、资源锁、面板、知识点只读解析、外部只读引用、外部资源代理、事件日志、资料摄入、高危确认、子代理、git 与 bash 等能力。宿主另提供内置技能机制：`sidecar/skills/<name>/SKILL.md`（frontmatter `name`/`description`）随软件打包，AI 用只读工具 `skill_list`/`skill_read` 按需读取，系统提示词默认只列名称与简介（渐进披露）；当前内置 `sparkelstudy` 技能介绍软件本身。完整设计与约束见 [docs/design.md](docs/design.md)。

架构文档：[docs/architecture.md](docs/architecture.md)。

## 前置

 - Node.js ≥ 22.19、npm（自带 npm 脚本；无需全局安装 Tauri CLI，`@tauri-apps/cli` 在 devDependencies）。
 - Rust 1.95 及 cargo；**不要删除 `src-tauri/Cargo.lock`**。
 - Linux 桌面开发依赖：webkit2gtk 4.1、libsoup 3、GTK 3、Cairo 及 `pkg-config`、C 编译工具（Arch：`webkit2gtk-4.1`、`libsoup3`、`gtk3`、`cairo`、`pkgconf`、`base-devel`；Debian/Ubuntu 对应 `libwebkit2gtk-4.1-dev`、`libsoup-3.0-dev`、`libgtk-3-dev`、`libcairo2-dev` 等）。
 - 可选但推荐：`/bin/bash`（AI 的 `bash` 工具使用；缺失时命令启动返回 `E_BASH`）与 `uv` + Python 3（推荐安装 uv 管理的 Python 环境；系统提示词与工具描述推荐用 `uv run python ...` 做 PDF/表格/编码/大文件等复杂文件解析，临时依赖可用 `uv run --with <pkg> python ...`，需要时从网络取包）。缺失 uv/python 不影响文件、面板、git 等其余功能。
 - 测试额外前置（`npm test`）：Node ≥22.19；headless Chromium（默认 `/usr/bin/google-chrome-stable`，或用 `CHROME_BIN` 指定）用于 `knowledge-e2e`、`thinking-e2e`、`panel-canvas-e2e`、`file-preview-e2e`、`session-names-e2e`、`runtime-chat-e2e`；`uv` 可选（缺失时 `bash-test` 跳过两项 uv/python 检查并在汇总标 skipped）；无需 `pgrep`（进程残留检查扫描 `/proc`，`/proc` 不可用才回退 `pgrep`，两者都没有则报错而非静默通过）。真实 DeepSeek 调用是显式 opt-in（`MVP1_REAL_DEEPSEEK=1` 且设置 `DEEPSEEK_API_KEY`），默认测试不访问外部 API/网络。

## 运行

```bash
npm ci
npm run tauri dev
```

`tauri dev` 会先运行 `scripts/stage-sidecar.mjs` 准备 sidecar 运行目录、启动 Vite 开发服务器，然后由 Rust 壳启动 Node sidecar；sidecar 监听 `127.0.0.1` 随机端口并打印 `PORT=<n> TOKEN=<hex>`，Rust 读取后交给前端。前端只通过 `Authorization: Bearer`/`x-sparkel-token` 请求头鉴权（SSE 也走 fetch 流 + 头，不把 token 放进 URL）；CORS 仅允许应用自身源与本地测试源；release 启动注入 `SPARKEL_RELEASE=1` 关闭 `/poc/*`。

### 首次运行与工作区

- 工作区没有默认位置。首次启动弹出工作区选择界面：选择已有文件夹或输入不存在的新路径新建（可使用 Tauri 文件夹选择器，也可直接输入绝对路径）。
- 选定后宿主写入 `config.json`，对尚无 git 仓库的目录执行 `git init`，并在根目录写默认 `.gitignore`（已有 `.gitignore` 不覆盖）。非空目录需要确认。
- 之后可在顶栏“切换工作区”更换。工作区内可创建多个科目目录；根级文件与科目文件在左侧栏查看/编辑（`.md`/`.html` 默认渲染预览，可在头部切换「预览」/「源码」）。顶栏科目选择器旁「＋ 新建科目」可创建新科目目录（在工作区根创建 `<name>/` 并写入占位 `STRUCTURE.md`，由 AI 后续扩展），AI 也可通过 `subject_create` 工具创建；调用的是 `workspace.create_subject {name}` RPC。

应用数据目录默认为 `~/.local/share/com.sparkelstudy.app/`（可用 `SPARKEL_APPDATA` 覆盖），保存 `config.json`、`secrets.json`（权限 0600，appdata 目录 0700）、pi-durable 会话、外部引用 PDF 抽取缓存（`ref-extracts/`）；不创建 `logs/` 目录（sidecar stderr 继承到 Rust 进程终端）。

### 外部文件夹引用（只读）

聊天输入区「附件」旁的「引用文件夹」可为当前会话临时授权一个外部文件夹（只读）：Tauri 下打开目录选择器，浏览器/dev 下输入绝对路径。授权仅对该聊天会话有效、只存 sidecar 内存（重启即清空，刷新页面后按会话重显 chip），不写盘、不持久化；AI 只能通过 `ref_list`/`ref_read` 读取（列目录、文本、图片、PDF 分页抽取），不能写入/删除/新建/重命名授权目录内任何内容，`fs_*` 仍限制在工作区内。

### 面板无限画布

每个面板是无限画布：模板把内容包进 `#sparkel-viewport` > `#sparkel-world`（`transform: translate(x,y) scale(z)`，`transform-origin: 0 0`），世界无固定尺寸、不裁剪，坐标可为任意值（含负坐标与远处坐标），`position: absolute` 的任意 `left/top` 直接生效；旧的流式布局从视口左上开始、世界默认宽度取视口宽度。用户可在空白背景左键拖拽平移（无边界；链接/按钮/输入/`label`/`summary`/`[contenteditable]`/`[role=button]` 等交互元素及 `data-sparkel-interactive` 元素上不触发平移、照常点击），滚轮以鼠标位置为锚在 10%–800% 间缩放（不滚动外层页面）。面板可用 `window.sparkel.canvas`（`getView` / `setView` / `resetView` / `centerOn` / `screenToWorld` / `worldToScreen`）；视口状态只在 iframe 内存，重载/保存/切换后重置。`panel_capture` 的 iframe rasterizer 截当前平移/缩放视口（隐藏 WebView 路径重载文档，截初始视图）。

### 外部资源代理

面板可经宿主代理获取外部资源：`external_allowlist` 为空即拒绝全部请求；在设置弹窗或 `config.json` 中配置精确主机名或 `*.example.com` 通配子域。仅 http/https GET；loopback/私网地址永久拒绝（SSRF 防护），重定向逐跳校验，最多 5 跳、单次超时 10s、响应体上限 5MB。面板通过 `window.sparkel.fetch(url)` / `fetchDataUrl(url)` 调用。

### 高危操作确认

`confirm_high_risk`（默认 `true`）开启时，AI 发起的 `fs_delete` 在执行前弹出确认对话框（120s 无回应自动拒绝；run 取消、会话重置/删除或 sidecar 关闭时自动拒绝），用户批准后才执行；前端直接删除已有二次确认，不走该审批。`bash` 工具不走审批门，见已知限制。

### bash 与 uv/python

AI 可调用 `bash` 工具（`/bin/bash -c`，默认超时由 `bash_timeout_ms` 控制，默认 60000ms；stdout/stderr 各约 200KB 截断保留头尾）；复杂文件解析推荐 `uv run python ...`，临时依赖可用 `uv run --with <pkg> python ...`。`bash` 为非沙箱强能力，见已知限制。

### Provider / 模型 / API Key

两种配置方式（环境变量优先于 `secrets.json`）：

1. **设置弹窗**：顶栏“设置”中选择提供商与模型，填写 API Key（可选 Base URL、界面字号与思考等级）；API Key 经 `secrets.set` 保存到 appdata 的 `secrets.json`。
2. **环境变量**：为对应 provider 设置其默认环境变量，例如 DeepSeek 使用 `DEEPSEEK_API_KEY`；也可在 `config.json` 的 `providers.<id>.api_key_env` 指定其他变量名。密钥不会写入日志。

模型与提供商目录来自 pi-ai 内置注册表（`providers.list`）。开发/测试还内置 `faux` 测试 provider（非真实模型）。

### 思考等级

设置弹窗的「思考等级」下拉控制模型思考深度，可选 `off`（关）/ `minimal`（最低）/ `low`（低）/ `medium`（中，默认）/ `high`（高）/ `xhigh`（超高）/ `max`（最高），对应 `config.json` 的 `thinking_level`；非法值 `config.update` 返回 `E_INVALID_ARG`，缺省或非法持久化值读取时回落 `medium`。保存后从下一次 `chat.run` 起生效（根会话、已有会话、新建会话都会重新下发），子代理创建时继承当前配置值；模型不支持该等级时由 pi-ai 按模型能力降级或忽略（无推理能力的模型回落 `off`）。

### 会话命名

每个科目 1:N 会话的标题带来源 `title_source`（`default` / `auto` / `agent` / `user`），持久化在 appdata `chat-sessions.json`，`chat.sessions.list/create/rename` 返回 `title_source`，旧数据缺失或非法时读取为 `default`。新建会话为默认标题（根首个「默认会话」、其余「会话 N」，`default`）；用户可随时在聊天页顶部会话下拉旁点「重命名」内联编辑（预填当前标题，Enter 保存、Esc 取消，trim 后 1–80 字，非法输入内联报错，保存中禁用；成功后更新下拉并持久化，不切换当前会话、不打断流式输出），改名置 `user`；AI 可用 `chat_rename {title}` 为当前主聊天会话命名（`agent`，子代理会话调用返回 `E_INVALID_ARG`）。`user` 与 `agent` 标题不会被自动命名覆盖。自动命名：当默认标题会话（`default` 且标题形如默认标题）首个 completed run 结束并已有用户与助手消息时，在 run 结束后异步使用当前配置的 provider/model 单次调用生成简短标题（提示词要求不超过 20 字、只输出标题、不要引号/标点；结果清理引号与首尾标点、trim、超过 80 字截断），写回 `auto` 并推 SSE `chat.session.renamed`；调用失败或结果为空时静默保留默认标题，不阻塞 run；每个会话至多自动尝试一次（`title_attempted` 持久化）。

### 聊天 Markdown 渲染

聊天助手消息支持 GFM（表格、任务列表、删除线、自动链接、脚注）、KaTeX 数学（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`）、`rehype-highlight` 代码高亮与代码块复制/换行（`highlight.js` common 语言集），以及按需加载的 Mermaid（`securityLevel: strict`，失败回退源码）。原始 HTML 不渲染为标签；外链在独立新窗口打开（Tauri `onNewWindow` 白名单仅允许 HTTP/HTTPS，不导航主页面）；Markdown 图片仅支持工作区相对路径（经 `user_read` 读取为 data URL），远程图片默认不加载。`mermaid` 通过动态 import 拆为独立懒加载 chunk，不进入主包。

## 测试

```bash
npm test
```

`npm test` 依次执行 `npm run build`（tsc + vite build）、`node sidecar/poc1-test.mjs`、`node sidecar/poc2-test.mjs`、`node sidecar/poc3-test.mjs`、`node sidecar/poc4-test.mjs`、`node sidecar/poc5-test.mjs`、`node sidecar/mvp1-test.mjs`、`node sidecar/external-test.mjs`、`node sidecar/server-hardening-test.mjs`、`node sidecar/risk-confirm-test.mjs`、`node sidecar/knowledge-test.mjs`、`node sidecar/knowledge-e2e-test.mjs`、`node sidecar/ref-read-test.mjs`、`node sidecar/host-hardening-test.mjs`、`node sidecar/bash-test.mjs`、`node sidecar/skill-test.mjs`、`node sidecar/thinking-test.mjs`、`node sidecar/thinking-e2e-test.mjs`、`node sidecar/panel-canvas-e2e-test.mjs`、`node sidecar/file-preview-e2e-test.mjs`、`node sidecar/session-names-test.mjs`、`node sidecar/session-names-e2e-test.mjs`、`node sidecar/runtime-chat-test.mjs`、`node sidecar/runtime-chat-e2e-test.mjs`、`node sidecar/r3-hardening-test.mjs`、`node sidecar/r4-runtime-test.mjs`、`node sidecar/subject-create-test.mjs`；任一步失败即以非零状态退出。默认测试使用 mock/faux provider，不依赖外部 API；端到端脚本用 headless Chromium（默认 `/usr/bin/google-chrome-stable`，可用 `CHROME_BIN` 覆盖）驱动构建后的 `dist/` 与真实 sidecar。真实 DeepSeek 调用需显式 opt-in：`MVP1_REAL_DEEPSEEK=1 DEEPSEEK_API_KEY=... node sidecar/mvp1-test.mjs`（或对 `npm test` 带同名环境变量）。`knowledge-e2e-test.mjs` 驱动构建后的前端与真实 sidecar，验证知识点默认树视图（分类/父子嵌套、展开折叠、键盘与过滤保留祖先）、列表/图视图、搜索过滤、详情与面板跳转、问 AI 新建会话并自动发送、刷新。

- 真实 DeepSeek 调用是显式 opt-in：仅当 `MVP1_REAL_DEEPSEEK=1` 且存在 `DEEPSEEK_API_KEY` 时，`mvp1-test.mjs` 才追加一次真实 DeepSeek 小对话并校验结果；否则该步输出 `SKIP chat-run-real-deepseek — ...`（未开启 opt-in 或缺少 key）并在汇总中标注跳过、不计为通过。默认 `npm test` 不访问外部 API。
- 开发自检页：`VITE_AUTOCLOSE=1 npm run tauri dev`（或在应用 URL 加 `?verify=1`）运行三项检查（iframe 沙箱面板、截图读回、sidecar 连接），结果写入本地 `verification/results.json` 与 `verification/panel-screenshot.png`（`verification/` 已加入 `.gitignore`，本地生成、不进版本库）；`VITE_AUTOCLOSE=1` 时检查完成后自动关闭应用。
- `bash-test.mjs` 覆盖 `bash` 工具（退出码、stderr、stdin EOF、cwd 边界、超时/取消杀进程组、输出截断、`uv run python` 解析、faux provider 工具调用进事件流）。测试不执行 `uv run --with`，不依赖网络下载；本机无 `uv` 时两项 uv/python 检查输出 `SKIP` 并计入汇总 skipped（不失败）。全部测试的临时目录在 finally 统一清理（`BASH_KEEP=1`/`MVP1_KEEP=1`/`KNOWLEDGE_E2E_KEEP=1`/`THINKING_E2E_KEEP=1`/`PANEL_CANVAS_E2E_KEEP=1`/`FILE_PREVIEW_E2E_KEEP=1`/`SESSION_NAMES_E2E_KEEP=1`/`RUNTIME_CHAT_E2E_KEEP=1` 可保留调试）。
- `thinking-test.mjs` 覆盖 `thinking_level` 的默认/允许值/非法值/持久化与加载回落，以及 faux 请求实际携带的思考等级（根会话、已有会话、新建会话、子代理继承、改配置后下一次运行生效）；`thinking-e2e-test.mjs` 用 headless Chromium 验证设置弹窗控件、保存持久化与下一次运行生效。
- `panel-canvas-e2e-test.mjs` 用 headless Chromium 驱动构建后的前端与真实 sidecar：在面板空白背景左键拖拽平移（无边界、负坐标内容可见）、交互元素上点击/拖拽不误平移、滚轮以鼠标位置为锚缩放并钳制 10%–800%、`window.sparkel.canvas` helper、平移/缩放后 `panel_capture` 像素与当前视口一致、旧简单流式面板仍渲染；另验证假 `<head>` 注释下 CSP 仍置于文档最前并阻断 `connect-src`、伪造 nonce 消息被拒、iframe 导航后桥禁用并提示重载、保存按钮在 clean/dirty 间正确禁用/启用。
- `file-preview-e2e-test.mjs` 用 headless Chromium 验证文件视图预览：`.md`/`.markdown` 默认渲染（标题与强调）、编辑后切回预览显示最新内容、保存写回；只读 `.md` 默认预览且源码模式为只读文本；`.html`/`.htm` 默认 iframe 预览（`sandbox="allow-scripts"`、无 `allow-same-origin`、CSP meta 位于 doctype 后且先于内容脚本、内联脚本经 `postMessage` 确认执行、外部 `fetch` 被阻断）；「预览」/「源码」切换、非预览类型无开关、缺失文件回退编辑器。
- `host-hardening-test.mjs` 验证 ULID 同毫秒单调与 `since_id` 顺序、同 writer 租约复用、symlink 边界与 `.sparkel-tmp` 临时文件防劫持、大文件预检、提示词/知识点 symlink containment、上传事件跨归档、ref UTF-8 分块/PDF 上限/授权根身份、`limits` 校验与 secrets 权限。
- `runtime-chat-test.mjs` 覆盖 attachState 单飞、`workspace.use` 中止 run/子代理/审批与旧 writer `E_CONFLICT`、租约 owner 校验与 `limits.lease_wait_ms`、POC 审批门、provider 钩子；`runtime-chat-e2e-test.mjs` 用 headless Chromium 验证重载附着运行中 run、审批失败重试、请求序号与新建会话忙碌锁等交互。
- `server-hardening-test.mjs` 验证 sidecar 认证/边界：仅头 token（query token 拒绝、无/错 token 401）、CORS 限源、`/capture/*` 旧路由移除、畸形 percent-encoding 路径 400 且进程存活、~720KB 中文 JSON 无 U+FFFD、`SPARKEL_RELEASE=1` 关闭 `/poc/*`、面板桥统一 `appendEvent` 轮转/ULID/限流/大小与路径校验、`panel_save` 同 writer 租约复用、SSE 捕获请求不含 token/url；`skill-test.mjs` 追加 staged runtime（含 `external.mjs`）启动冒烟。
- `r3-hardening-test.mjs` 覆盖 N3/N7/N8/R-02/R-03/R-04/R-07 加固项（资源归还/启动清理、`workspace.use` 失败保旧、事件 O(1) 追加与轮转 symlink 拒绝、appdata/ref-extracts/chat-sessions 路径拒 symlink、writer epoch 校验、symlink 目录别名前置拒绝）。
- `r4-runtime-test.mjs` 覆盖 `workspace.use` 串行/顺序/回滚（guards/git/持久化失败无副作用、并发调用 config/root 一致）、租约等待 `AbortSignal`（`fs_write`/`res_lock`/`panel_save`/`enqueueWriterOp` 排队 abort 立即 `E_CANCELLED`，无信号保留 `wait_ms`）、真实 sidecar run 工具等锁时切工作区快速返回、`panel_save` symlink 目录与 symlink meta 路径前置拒绝对照。
- `subject-create-test.mjs` 覆盖科目创建：共享宿主函数（名称 trim、1–64 字与非法字符校验、根保留名/已有文件/目录/符号链接冲突、symlink 目标不逃逸、占位 `STRUCTURE.md`、根事件 `system.subject_create`、未选工作区拒绝）、RPC `workspace.create_subject` 与 AI 工具 `subject_create`。
- `session-names-test.mjs` 覆盖会话标题来源与默认规则、RPC 改名校验与用户来源保护、首轮后自动命名（faux 命名调用、仅一次、失败/空静默规则与清理截断）、`chat_rename` 工具（主会话成功、子代理拒绝、空/超长校验、`agent` 来源不被覆盖）、旧数据缺 `title_source` 兼容与重启持久化、`chat.session.renamed` SSE；`session-names-e2e-test.mjs` 用 headless Chromium 验证「重命名」按钮、内联输入（预填/Enter 保存/Esc 取消/空与超长报错）、刷新与切会话保留、主题切换下可见与自动命名实时更新下拉。
- 聊天 Markdown 渲染的 headless Chromium（mock sidecar）检查结果与截图写入本地 `verification/markdown-results.json` 与 `verification/markdown-*.png`（`verification/` 已 `.gitignore`，不进版本库）。

## 发布构建

```bash
npm run tauri build
```

- 构建前会执行 `npm run build && node scripts/stage-sidecar.mjs`。`stage-sidecar.mjs` 将当前 Node 可执行文件拷贝为 Tauri `externalBin`（`src-tauri/binaries/sparkelstudy-node-<target-triple>`），并把 `server.mjs`、`external.mjs`、`sidecar/host`、`sidecar/pi-adapter`、`sidecar/skills` 及其生产依赖闭包放入 `src-tauri/sidecar-runtime`（打包为资源目录 `sidecar`），随后校验关键 staged 文件存在、staged `.mjs` 相对 import 闭包（缺失或逃逸即失败）与入口语法，`skill-test.mjs` 对 staged server 做启动冒烟（含 `SPARKEL_RELEASE=1`）。release 版从可执行文件同目录的 `sparkelstudy-node` 与资源目录的 `sidecar/server.mjs` 启动 sidecar（注入 `SPARKEL_RELEASE=1`），不依赖系统 Node。产物位于 `src-tauri/target/release/bundle/`。

## 目录结构

```
src/                      React 19 + Vite 前端（固定外壳、面板、聊天、文件/事件、设置、开发自检页）
sidecar/
  server.mjs              sidecar 入口：HTTP RPC、SSE 事件流、仅头 token 鉴权、CORS 限源
  external.mjs            外部资源代理（白名单/私网与 IPv6 SSRF 防护/重定向）
  host/                   宿主服务：配置/密钥、工作区、资源锁、面板、摄入、事件、git、bash
  pi-adapter/             pi 适配层：唯一导入 pi 包的地方（provider、聊天会话、工具、子代理）
  skills/<name>/SKILL.md  内置只读技能（随 staging 打包；skill_list/skill_read 读取）
  poc1-test.mjs … poc5-test.mjs, mvp1-test.mjs   测试脚本
  external-test.mjs, risk-confirm-test.mjs        外部资源代理与高危确认测试脚本
  ref-read-test.mjs                               外部只读引用测试脚本
  bash-test.mjs                                   bash 工具测试脚本
  skill-test.mjs                                  内置技能机制测试脚本
  thinking-test.mjs, thinking-e2e-test.mjs        思考等级 sidecar 与 headless Chromium 端到端测试脚本
  session-names-test.mjs, session-names-e2e-test.mjs  会话命名 sidecar 与 headless Chromium 端到端测试脚本
  knowledge-test.mjs, knowledge-e2e-test.mjs     知识点 sidecar 与 headless Chromium 端到端测试
  panel-canvas-e2e-test.mjs                      面板无限画布与桥安全 headless Chromium 端到端测试
  file-preview-e2e-test.mjs                      文件视图 Markdown/HTML 预览 headless Chromium 端到端测试
  host-hardening-test.mjs                       宿主机加固（路径/租约/限额/事件查询）测试脚本
  server-hardening-test.mjs                     sidecar 加固（鉴权/CORS/UTF-8 body/路由/面板桥/POC 门控）测试脚本
  runtime-chat-test.mjs, runtime-chat-e2e-test.mjs  运行时与聊天交互 sidecar 与 headless Chromium 端到端测试脚本
  r3-hardening-test.mjs                           N3/N7/N8/R-02/R-03/R-04/R-07 加固测试脚本
  r4-runtime-test.mjs                             N10/R-04/R-07 工作区切换、租约 abort 与 panel_save 边界测试脚本
  subject-create-test.mjs                         科目创建（宿主/RPC/AI 工具/事件/校验）测试脚本
src-tauri/                Tauri 2 Rust 壳（启动 sidecar、打包配置与 Cargo.lock）
scripts/stage-sidecar.mjs 准备 release 打包用的 Node 二进制与 sidecar 依赖闭包
docs/design.md            设计与约束文档
```

## 已知限制

- 仅 Linux x64 经过验证；macOS / Windows 的打包与 WebView 行为未验证。
- 截图仅走 iframe rasterizer（截当前平移/缩放视口，不覆盖阴影、滤镜、3D 变换、SVG 与异步加载图片）+ `state` JSON 回落；隐藏 WebView 路径与 `/capture/*` 路由已移除，URL 中不携带 token。
- 主窗口 `security.csp = null` 为已知风险接受项（srcdoc 面板继承父 CSP，严格策略会阻断面板内联脚本/样式；补偿控制与残余风险见 `docs/design.md` §12.1 与 `docs/architecture.md` §7）。
- 面板无限画布不做触屏手势；面板内 `body` 的 `margin`/`padding`/flex 等盒布局属性不再作用于内容（内容位于 `#sparkel-world` 内），旧面板的内边距需移入内容或 `#sparkel-world`；脚本动态添加的节点需 append 到 `#sparkel-world`（或已有元素内）才随画布平移/缩放，整体替换 `body` 会退化为屏幕固定内容。
- `@earendil-works/pi-durable` 1.12.0 为精确锁版的 Experimental 依赖；升级需通过 `sidecar/pi-adapter/` 适配。
- 面板草稿只存于 sidecar 内存，不自动保存（仅显式 `panel_save`/保存按钮落盘），sidecar 退出后草稿丢失。
- 无 OCR：扫描版 PDF 不抽取文本。
- 无代码沙箱：AI 的 `bash` 工具以当前用户身份非沙箱执行任意命令，继承宿主环境变量，可访问该用户可访问的一切路径（`cwd` 只约束工作目录）；面板仅在无 same-origin、无网络权限的 iframe 中运行。
- 单用户、单机；git 仅本地仓库，不提供远端/推送同步；不包含多用户、家长/教师角色或系统级教学流程。
- 知识点固定文件 `KNOWLEDGE.jsonl` 由 AI 通过 `fs_*` 维护，宿主只读解析且不提供写 RPC；`links` 仅支持同科目引用（跨科目不支持），悬空链接保留并标记为未解析；可选 `path`（最多 8 段、每段 ≤64 字符）与 `parent`（同科目知识点 id）用于组织层级，非法字段忽略，`parent` 悬空/自引用/成环时降级为顶层并标记警告；知识点页默认树视图，另提供列表与无第三方依赖的确定性力导向图视图。
- 知识点端到端测试需要本机可用的 headless Chromium（`/usr/bin/google-chrome-stable` 或 `CHROME_BIN`）。
- 思考等级的实际效果取决于模型是否支持推理；无推理能力的模型或不支持 `xhigh`/`max` 的模型由 pi-ai 自动降级或忽略，界面上仍可保存任意允许值。
- 外部文件夹引用授权为会话级临时内存授权，sidecar 重启后清空；不提供上传/复制外部文件夹、公开网络访问或 OCR。
