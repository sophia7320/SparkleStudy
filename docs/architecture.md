# SparkelStudy 软件架构

本文描述仓库当前代码的架构事实、模块边界与约束。设计与交付范围见 [design.md](design.md)，pi 依赖升级约束见 [pi-upgrade.md](pi-upgrade.md)。

## 1. 概览与定位

SparkelStudy 是单人自用的 agent-native 学习桌面应用：Tauri 2 桌面壳 + React 19/Vite/TypeScript 前端 + Node sidecar；sidecar 内以 pi（`pi-ai`、`pi-durable`）运行聊天 agent loop 与工具执行。

核心原则：
- 系统只提供能力（文件/资源锁/事件/面板/子代理/素材/外部只读引用/外部代理/git/bash/技能），不提供教学流程、规则引擎或固定学习法；教学偏好维护在工作区根 `preferences.md`。
- AI 通过工具维护工作区：`AGENTS.md`、`SOUL.md`、`preferences.md`、根与科目的 `KNOWLEDGE.jsonl`、各科目 `STRUCTURE.md` 以及笔记/掌握度/面板代码；用户可直接查看和编辑普通文件。
- 宿主只硬编码少数保留位置：根与科目目录下的 `.sparkel/`（事件、资源元数据、上传原件、抽取缓存）及根文件/知识点/结构文件名；其余结构由 AI 在 `STRUCTURE.md` 中说明。
- 唯一可写状态源是 sidecar 单进程：HTTP RPC 处理请求，SSE 推送归一化事件；前端是固定外壳 + 可编程面板工作区。

技术栈（以 `package.json` / `src-tauri/Cargo.toml` / `tauri.conf.json` 为准）：

| 层 | 依赖与版本 |
|---|---|
| 桌面壳 | Tauri 2（`tauri = "2"`、`@tauri-apps/api ^2.13.0`、`@tauri-apps/cli ^2.13.1`、`tauri-plugin-dialog "2"` / `@tauri-apps/plugin-dialog ^2.9.0`）；Rust `base64 0.22`、`serde/serde_json 1`（Linux 的 webkit2gtk 4.1/Cairo 依赖由 Tauri 传递引入） |
| 前端 | React `^19.3.1`、Vite `^7.0.0`、TypeScript `^5.9.0`、`react-markdown ^10.1.0`、`remark-gfm ^4.0.1`、`remark-math ^6.0.0`、`rehype-katex ^7.0.1`、`rehype-highlight ^7.0.2`、`katex ^0.16.47`、`mermaid ^13.0.0` |
| sidecar | Node（README 要求 ≥ 22.19；`server.mjs` ESM）、`pdfjs-dist ^6.5.438`、pi 三包**精确锁版** `@earendil-works/pi-ai@1.12.0`、`pi-agent-core@1.12.0`（已安装但未直接导入）、`pi-durable@1.12.0`；传递依赖 `@earendil-works/chord@1.12.0` |
| Provider | 经 `pi-ai` 内置 provider 目录解析；`config.json` 的 `provider`/`model` 与 `providers.<id>{base_url,api_key_env}` 可切换；开发/测试内置 `faux` provider（模型 `faux-1`） |

## 2. 进程与拓扑

```mermaid
flowchart LR
  subgraph Tauri["Tauri 2 Rust 壳 (src-tauri/src/main.rs)"]
    R["spawn_sidecar / SidecarState<br/>sidecar_info · close_app"]
  end
  subgraph Web["WebView 前端 (src/, React 19 + Vite)"]
    FE["Shell / PanelWorkspace / ChatPage<br/>sidecar-rpc.ts (HTTP+SSE)"]
    IF["面板 iframe<br/>sandbox=allow-scripts + CSP"]
  end
  subgraph SC["Node sidecar (sidecar/server.mjs, 单进程 127.0.0.1:随机端口)"]
    HTTP["HTTP: /rpc/:method · /health · /echo<br/>仅头 token 鉴权; CORS 限应用/本地源; /poc/* release 关闭"]
    SSE["SSE: /events (chat/panel/approval/subagent)"]
    HOST["host/*: Workspace(Config/Secrets) · ResourceStore · PanelHost<br/>EventLog · Ingest · RefStore · GitService · BashRunner · skills"]
    ADP["pi-adapter/*: Harness(pi-durable) · resolveChatSetup(pi-ai)<br/>chat-session · tools · subagents · approvals · EventNormalizer"]
  end
  FS["工作区文件夹<br/>(用户选择; .git + 文件 + .sparkel)"]
  APP["appdata<br/>~/.local/share/com.sparkelstudy.app"]
  NET["外部网络<br/>(仅 external.fetch 宿主代理 / provider API)"]
  LLM["模型 Provider"]

  FE -->|"invoke sidecar_info → {port,token,pid}"| R
  SC -->|"stdout PORT/TOKEN (启动握手)"| R
  FE <-->|"postMessage v1/ns=ss"| IF
  FE -->|"HTTP RPC: POST /rpc/* + Bearer token"| HTTP
  FE -->|"SSE: GET /events + Authorization 头（fetch 流）"| SSE
  HTTP --> HOST
  HTTP --> ADP
  ADP -->|"工具 execute"| HOST
  ADP --> SSE
  HOST --> FS
  HOST --> APP
  ADP --> APP
  HOST -->|allowlist + 私网拦截| NET
  ADP -->|pi-ai provider 请求| LLM
  R -.->|"release 注入 SPARKEL_RELEASE=1"| SC
```

**启动与打包**
- dev（`tauri dev`）：`beforeDevCommand` 为 `node scripts/stage-sidecar.mjs && npm run dev`，Vite 监听 `localhost:1420`。Rust debug 模式用系统 `node`、`cwd=<项目根>` 启动 `<项目根>/sidecar/server.mjs`；`sidecar_info()` 返回 `{port, token, pid}`。浏览器/dev 模式可用 `VITE_SIDECAR_PORT` + `VITE_SIDECAR_TOKEN`。
- release（`tauri build`）：`beforeBuildCommand` 为 `npm run build && node scripts/stage-sidecar.mjs`。Rust release 模式使用可执行文件同目录的 `sparkelstudy-node` 与 `<resource_dir>/sidecar/server.mjs`（cwd `<resource_dir>/sidecar`）。`bundle.externalBin=["binaries/sparkelstudy-node"]`，`resources.sidecar-runtime → sidecar`。
- `scripts/stage-sidecar.mjs`：仅识别 `linux-x64 → x86_64-unknown-linux-gnu`、`linux-arm64 → aarch64-unknown-linux-gnu`；复制当前 `process.execPath` 为 `src-tauri/binaries/sparkelstudy-node-<triple>`；复制 `server.mjs`、`external.mjs`、`host/`、`pi-adapter/`、`skills/` 到 `src-tauri/sidecar-runtime/`；随后校验关键文件存在、扫描 staged `.mjs` 的相对 import 闭包（缺失或逃出目录即失败）、对 `server.mjs`/`external.mjs`/`host/index.mjs`/`pi-adapter/index.mjs` 执行 `node --check`；从 `package-lock.json` 解析 `pi-ai`、`pi-durable`、`pi-agent-core`、`chord`、`pdfjs-dist` 的生产依赖闭包一并复制。`src-tauri/binaries/`、`src-tauri/sidecar-runtime/` 被仓库 `.gitignore` 忽略，由 staging 重新生成。
- Rust `spawn_sidecar` 从 stdout 读取首个含 `PORT=`/`TOKEN=` 的行（token 为 ≥32 字符偶数长度十六进制），超时 10s；stdin 置空、stderr 继承；release 构建启动 sidecar 时注入环境变量 `SPARKEL_RELEASE=1`（关闭 `/poc/*` 测试路由）；`RunEvent::Exit` 时 kill 并 wait 子进程。token 为 `crypto.randomBytes(32).toString('hex')`。
- 主窗口（`tauri.conf.json`）：label `main`，1240×860；`app.security.csp = null`（已知风险接受项：srcdoc 面板继承父 CSP，严格策略会阻断面板内联脚本/样式；放宽到 `unsafe-inline` 又失去主窗口内联保护且需验证 dev HMR/Tauri 注入；补偿控制与残余风险见 §7 与 `docs/design.md` §12.1）；`onNewWindow = {action:"allowDefault", urls:["https://*","http://*"]}`；capability `default` 授予 `core:default`、`dialog:default`。

## 3. 模块分解

| 路径 | 职责与关键符号 |
|---|---|
| `src-tauri/src/main.rs` | Tauri 命令 `sidecar_info`、`write_results`、`save_screenshot`、`close_app`（已移除隐藏 WebView `capture_panel`/窗口快照）；`spawn_sidecar`（release 注入 `SPARKEL_RELEASE=1`）/ `parse_sidecar_line` / `SidecarState`；`verification/` 输出目录取自 `CARGO_MANIFEST_DIR` 上级 |
| `src/App.tsx`、`src/main.tsx`、`src/VerifyApp.tsx`、`src/verify.ts`、`src/panel.html` | 入口按 `?verify=1` 或 `VITE_AUTOCLOSE=1` 切换自检页；`verify.ts` 三项检查（iframe 沙箱/CSP/无 Tauri 访问、截图读回、sidecar `/health`+`/echo`+`/events` hello）；`main.tsx` 按 `prefers-color-scheme` 设初始主题 |
| `src/sidecar-rpc.ts` | `resolveSidecarBase()`（Tauri `invoke('sidecar_info')` 或 `VITE_SIDECAR_*`）、`rpc<T>(base, method, params)`（`POST /rpc/<method>`，解析 `{ok,result,error}`，抛 `SidecarRpcError{code,data}`）、`sidecarFetch`（Authorization 头）、`readSidecarSse`（fetch 流解析 SSE，替代 EventSource/query token）、`isTauri` |
| `src/shell/Shell.tsx` | 固定外壳：顶栏（工作区、科目选择、「＋ 新建科目」内联创建输入（`workspace.create_subject`，成功后刷新科目列表并选中新科目，失败内联报错）、模型、设置、运行状态/停止、主题）、侧栏、主区三标签 `panel/chat/knowledge`、文件/事件视图切换、引导卡片（缺根文件或科目时写 localStorage `sparkel.onboarding.dismissed:<dir>` 并发送固定消息）、设置弹窗、工作区选择器；从 `config.get`/`workspace.get`/`fs_list .` 读取状态；仅打开工作区选择器不停止当前 run，确认 `workspace.use` 成功（`onConfigured`）后才调用 `control.current.stop()`、清空 `queuedPrompt` 并重置状态（`queuedPrompt` 绑定发起科目 `{subject,text}`，切换科目/工作区时清空） |
| `src/PanelWorkspace.tsx` | 按科目过滤面板 tabs；`panel_list`/`panel_render`（返回 `bridge_nonce`）/`panel_save`（`writer:'user'`）/`panel_reload`；iframe `sandbox="allow-scripts"` `srcDoc`（key 含 nonce）；桥通道：窗口 `postMessage` 只接受当前 iframe 的首次 `boot`（来源、v/ns、nonce 校验，随消息转移私有 `MessagePort`）与 `navigating` 通知，宿主保存端口并只在端口上收发 `ready/state/event/error/fetch/capture.reply` ↔ `init/theme.change/capture/fetch.reply`；收到 `navigating` 立即置导航失效（关闭端口、清 nonce/队列、拒绝后续消息、在途 rasterizer 回复 `panel_navigated` 并提示重载）；端口绑定即原文档证明，端口上到达的 `ready` 即使早于 iframe 首次 `load` 也接受（置 `bridgeReady`），首次 `load` 与其配合不判导航；`ready` 前及首次 `load` 前到达的合法桥消息排队（≤64 条）并在 `ready && loadedOnce` 后回放处理；仅同一文档第二次及以后 `load`、`navigating` 通知、或非绑定端口/非当前 iframe 的消息判导航或拒收；`fetch.reply`/`capture` 仅在 `loadedOnce && ready && !navigated` 且 generation/端口/nonce 匹配时经端口发出；`resetBridge` 对在途捕获回复 `panel_reloaded`；桥未 ready 的 capture 请求回复 `panel_not_ready`；`refreshToken` 变化时重扫列表，仅当当前激活面板 `committed_version`/`dirty`/`srcdoc`（忽略 nonce）变化时重挂 iframe 并 reset bridge，否则保持 iframe 与交互状态；保存按钮 `dirty=false` 时禁用；经 `readSidecarSse`（fetch 流 + Authorization）订阅 `/events` 处理 `panel.capture.request`（仅 iframe `capture`）与 `panel.draft/saved/reload/bridge`；保存/重载/全屏按钮 |
| `src/shell/ChatPage.tsx` | 科目 1:N 会话（`chat.sessions.list/create/select`）、`chat.history` 懒加载、`chat.run`、`run.cancel`、SSE 事件归并到线程（`pending` 期间缓冲直到拿到 `run_id`）、未加载线程事件按 conversation 缓存并在 `loadHistory` 后回放、`applyEvent` 处理 `run.started`、`E_CONFLICT data.run_id` 自动附着 running（恢复用户输入文本、按 `run_id` 回放线程 pending 缓冲事件、流内提示「已附着到进行中的运行」）、停止按钮在 `run_id` 未返回时先标记 `cancelRequested` 返回后补发 `run.cancel`、按本轮游标 `runItemStart` 只标记本轮 assistant 为已取消、新建会话忙碌锁+请求序号+科目/工作区校验、`send` 使用 conversation 所属科目、切换会话清空 `pendingAssets`、`queuedPrompt` 校验发起科目、`submitRename` await 后校验请求序号/科目/工作区/当前会话过期即丢弃、切换/新建会话递增序号时复位 `renameSaving`、SSE 重连成功后拉取 `chat.sessions.list` 并按 `active_run_id` 对账所有已加载线程（当前会话与后台运行线程）：服务端仍有活动 run 则附着，服务端无活动 run 而本地 running/activeRunId 非空时逐个 `chat.history` 对账，清 running/停止按钮并用历史 messages 重建/补全断线期间完成的 assistant 回复；图片缓存仅在工具路径命中图片或 `run.ended` 节流（150ms）时失效，重取期间保留旧图；审批弹窗 `approval.respond` 失败保留并显示错误可重试（仅成功/`E_NOT_FOUND` 移除）、工作区变化重置线程/审批/图片缓存、证据/工具块/图片/子代理状态、`ref.grant/list/revoke`、`asset.upload/asset_list`、附件标记 `[asset:<id>#p001]`、`subagent.status` 匹配 `parent_run_id`、互斥工具成功后 `onWorkspaceChanged` 刷新外壳 |
| `src/shell/MarkdownText.tsx` | `react-markdown` + `remarkGfm` + `remarkMath` + `remarkDisplayDollars`，`normalizeMathDelimiters` 支持 `$`/`$$`/`\(...\)`/`\[...\]`（跳过代码块/行内码，未闭合保持字面量）；`rehypeKatex`、`rehypeHighlight`、`safeUrlTransform`（仅 `#`、http/https、相对路径）；外链 `target="_blank" rel="noopener noreferrer"`、锚点滚动（`decodeURIComponent` 失败回退原文）、其它协议阻断；图片仅工作区相对路径经 `user_read` 转 data URL（上限 12MB，`imageCache` TTL 60s、容量 32 项，`clearWorkspaceImageCache()` 清空并递增缓存代际、`invalidateWorkspaceImage(path)` 仅定向失效匹配路径，`MarkdownImage` 通过 `useSyncExternalStore` 订阅代际变化并重新取图，重取期间保留已加载图片直到新图到达），远程图片不加载；`CodeBlock` 复制/换行；Mermaid 完成后动态 `import('mermaid')`、串行队列、`securityLevel:'strict'`、Catppuccin 变量映射、失败回退源码 |
| `src/shell/FileView.tsx` | `user_read` 展示文本/图片/二进制；可编辑：根文件与普通文件；只读：`.sparkel/`、`STRUCTURE.md`；`.git` 禁止；保存走 `fs_write mode:'upsert'`（无 `writer` → 事件 actor `user`）；删除走 `fs_delete`（需路径含 `/`，二次确认）；文本截断提示 256KB；读取/保存/删除用递增请求序号，切换路径作废旧响应，旧路径保存成功不覆盖新路径状态 |
| `src/shell/EventView.tsx` | `events.query {subject?, kind?, limit:100, offset?}` 只读列表与 kind 过滤；「加载更多」按服务端原始页长度累计的 offset 追加分页并按事件 id 去重，kind 选项跨页累积（整页 100 才显示，加载中禁用，失败保留已加载并内联报错，无更多时提示） |
| `src/shell/KnowledgePage.tsx`、`KnowledgeGraph.tsx` | `knowledge.list` 单科目或 `all:true` 全科目；清单/关系图切换、搜索、标签过滤、无效行统计提示；操作：打开 `detail` 文件、打开 `panel`、新建带知识点元数据的会话提问；`KnowledgeGraph` 用确定性原生力导向布局（无第三方布局依赖），悬空链接显示为 ghost 节点；滚轮缩放通过 `addEventListener('wheel', fn, {passive:false})` + `preventDefault` 实现 |
| `src/shell/Sidebar.tsx` | `user_list {path:'.', recursive:true}` 构造可展开文件树（排除 `.git`）；根文件固定入口、事件入口、科目列表 |
| `src/shell/SettingsModal.tsx` | `providers.list` 选择 provider/model、Base URL、API Key（非空时 `secrets.set`）、字号 12–22、思考等级、`external_allowlist` 增删；保存调用 `config.update` |
| `src/WorkspacePanel.tsx`、`src/AssetPanel.tsx` | 工作区选择/确认对话框（`workspace.inspect`→`workspace.use{confirm}`，Tauri 目录选择器；「从 Git 仓库载入」表单调用 `workspace.clone {url, dest}` 并在成功后走同一 `onConfigured`）；`AssetPanel` 是自检页用的独立素材上传/列表组件（聊天页自带素材区） |
| `src/styles.css` | Catppuccin Mocha/Latte CSS 变量（`data-theme`）、`--font-size-base`、全部外壳/聊天/Markdown/面板/知识点样式 |
| `sidecar/server.mjs` | HTTP 服务与 `RPC_METHODS` 映射（租约管理 `res_*` 不在公开映射中；仅测试在非 release 且 `SPARKEL_TEST_RPC_HOOKS=1` 时挂载钩子）；token 鉴权仅接受请求头 `Authorization: Bearer`/`x-sparkel-token`（不接受 query token；SHA-256 + `timingSafeEqual`）；CORS 仅回显允许的应用源（tauri/localhost/本地测试源）与 `Vary: Origin`，非允许 `Origin` 返回 403；无 `/capture/*` 路由；`/events` SSE（`retry: 60000`，连接首条 `hello`）；`/poc/events`、`/poc/run` 开发测试路由在 `SPARKEL_RELEASE=1` 下返回 404；`readBody` 按 Buffer 字节计数/限额后 `Buffer.concat().toString('utf8')`（默认 60MB、`asset.upload` 72MB）；全路由 try/catch，畸形 percent-encoding pathname 返回 400 且进程存活；`broadcastEvent` 广播至全部 SSE 连接；`onChatEvent` 在 `run.ended` 时 `releaseByOwner(run_id)`，取消时级联取消子代理；`shutdown` 顺序关闭 chat/poc 会话与 Host |
| `sidecar/host/workspace.mjs` | `Host`：组合 ConfigStore/SecretStore/ResourceStore/PanelHost/GitService/BashRunner/RefStore；`createSubject({name})` 校验名称（trim 后 1–64 字、无 `/`/`\`/控制字符、不以 `.` 开头）并在工作区根创建科目目录与占位 `STRUCTURE.md`（`mkdirInternal`/`writeInternalFile` 逐段拒 symlink；冲突 `E_CONFLICT`），写根事件 `system.subject_create`（actor 按 writer 为 `ai` 或 `user`），返回 `{subject, structure_path}`；`init` 读取已存工作区并 `initCleanup`；`workspaceEpoch`/`writerEpochs`/`workspaceGuards`（`registerWorkspaceGuard`、`bindWriterEpoch`/`unbindWriterEpoch`/`checkWriterEpoch`）；`workspaceUse` 经 `workspaceQueue` 串行（并发调用 FIFO，不交叉状态），顺序：校验目标 `.sparkel`/`.gitignore`/`.git` 非 symlink → 独立 `GitService` 在目标目录准备 git（不改 active；失败清理新建 `.git`/`.gitignore`/目录）→ `await` 全部 guard（中止 chat/poc run、子代理、审批；guard 抛错则放弃切换）→ 构造新 ResourceStore 与 `initCleanup` → 同一同步段递增 epoch、切换 root/ResourceStore/GitService 并最后 `config.setWorkspaceDir` 原子持久化（持久化失败同步回滚 active 与目标 git 痕迹，persisted/active 无中间窗口）；新 ResourceStore 的 `defaultWaitMs` 取 `limits.lease_wait_ms`；切换后重置 PanelHost/BashRunner；RPC 方法委托（`workspace.*`、`fs*`、`user*`、`res*`、`panel*`、`asset*`、`ref*`、`git*`、`events`、`knowledge`、`external.fetch`、`bash`）；`panelEdit` 与 `panelSave` 校验 writer epoch；`recordFsChange` 写 `system.save`/`system.preference_edit`/`system.root_file_edit`；`fs*`/`resLock`/`resRenew`/`resRelease`/`panelSave`/`eventAppend`/`assetUpload`/`gitStatus`/`gitDiff`/`gitLog`/`gitCommit` 校验调用 writer 的 epoch（git 队列执行时再校验），过期返回 `E_CONFLICT`；`fsWrite`/`fsEdit`/`fsDelete`/`resLock`/`panelSave` 接收工具传入的 `{signal}` 并透传租约/队列等待；`resRenew`/`resRelease`/`resStatus` 强制非空 `writer`（缺省 `E_INVALID_ARG`），`resStatus` 无 path 只列 own leases，带 path 仅当 writing 属于该 writer 时返回否则 null；`workspaceClone({url, dest})` 同样经 `workspaceQueue` 串行：校验 url（非空、非 `-` 开头、无控制字符）与 dest（绝对路径、非 symlink、非文件、非空目录返回 `E_CONFLICT`，空目录复用，不存在时创建父目录），`cloneRepo` 以 `execFile('git', ['clone', '--', url, dest])` 克隆（`GIT_ALLOW_PROTOCOL=https:http:ssh:git:file`、`GIT_TERMINAL_PROMPT=0`，超时取 `SPARKEL_CLONE_TIMEOUT_MS` 默认 120s），失败返回 `E_GIT`（`data:{action:'clone',code,signal,timed_out,stderr}`）且仅清理本次新建的 dest，成功后调用 `_workspaceUse({path:dest, confirm:true})` 走 guards 与原子切换并返回 `{...use结果, clone:{url}}`，切换失败时旧状态不变、克隆目录保留 |
| `sidecar/host/config.mjs` | `appDataDir()`（`SPARKEL_APPDATA` 或 `~/.local/share/com.sparkelstudy.app`）、`defaultConfig()`、`ConfigStore`（appdata 安全内部路径读写 + 工作区根 `sparkel.config.json` 分层合并：默认值 ← 全局 ← 工作区，排除 `workspace_dir` 与密钥字段，非法层/键回落；`update(patch, {scope:'global'|'workspace'})`；逐段 lstat/realpath 拒 symlink，随机 `.sparkel-tmp`（`O_CREAT|O_EXCL|O_NOFOLLOW`）+ fsync + rename，读取时校验/回落）、`SecretStore`（同样经安全内部路径，`secrets.json` 0600、目录 0700，加载时若存在则经 `O_NOFOLLOW` fd fchmod 收紧，原子写）、`THINKING_LEVELS`、`DEFAULT_THINKING_LEVEL='medium'`、`LIMIT_SPECS`/`DEFAULT_LIMITS`/`normalizeLimits`（`limits` 子键类型与范围校验，导出供资源层读取） |
| `sidecar/host/paths.mjs` | `resolveWorkspacePath(root, raw, {allowRoot, allowSparkel, rejectSymlinkDirs})`：拒绝绝对路径/NUL/`..` 逃出/任何 `.git` 段/默认 `.sparkel` 段；realpath 后重查真实路径段（防工作区内 symlink 别名 `.git`/`.sparkel`）；`rejectSymlinkDirs` 供变更类操作前置拒绝任一路径段为 symlink；`isAllowedRealPath`/`confinedRealPath` 供 symlink containment 复用；`toPosixRel`；`assertInternalPath`/`mkdirInternal`/`writeInternalFile`/`readInternalFile`/`appendInternalFile`/`renameInternal` 对宿主内部路径逐段 lstat+realpath、拒绝任一 symlink 段，内部写入用随机 `.sparkel-tmp`（`O_CREAT|O_EXCL|O_NOFOLLOW`）+ fsync + rename，`appendInternalFile` 校验父路径/目标后以 `O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW` 打开并 fstat 确认常规文件直接追加（不读全文件重写），`readFileBounded` 提供 `O_NOFOLLOW` 有界读 |
| `sidecar/host/resources.mjs` | `ResourceStore`：按路径互斥租约（记录 owner=`writer`）、FIFO 等待队列、心跳（默认 10s，`ttl/3` 上限）、60s TTL、默认 wait 取构造参数 `defaultWaitMs`（默认 30000）、`acquire/renew({writer})/release({writer})/transferGrant({from})/releaseSubagent/releaseByOwner/status/listLeases({writer})/getLease/initCleanup/shutdown`；`enqueueWriterOp` 按 `(writer,path)` 串行写事务，`withPinnedLease` 引用计数 pin（`res_release` 在事务中延迟释放，自动事务结束不释 manual lease）；`renew`/`release` 校验 owner（否则 `E_CONFLICT`）、`transferGrant` 带 `from` 校验；`releaseByOwner` 记录 endedOwners、清理 grant_stack 中该 owner 并拒绝其等待者；`releaseSubagent` 同样把结束的子代理记入 endedOwners 并在弹栈归还前清理其所有 grant_stack 记录（嵌套链不回弹给已结束子代理；正常归还仍回到存活父），心跳跳过/释放已结束 owner 的租约（不永久续期）；`initCleanup` 只把遗留 `*.sparkel-tmp` 重命名为 `.orphan-<ts>`（不碰用户 `*.tmp`）；meta 路径 `<顶层>/.sparkel/meta/<sha256(rel)>.json`（根文件落根 `.sparkel/meta/`），读写经 `assertInternalPath` 拒绝 `.sparkel`/meta symlink，写入用原子临时文件 |
| `sidecar/host/events.mjs` | `ulid()`（同毫秒单调递增，固定前缀 + 递增随机段）、`resolveSubject()`、`appendEvent()`（超 `events_max_bytes` 先轮转为 `.sparkel/events/archive-<ts>-<seq>.jsonl`）、`queryEvents()`（归档+当前聚合，最新在前，`since_id` 按追加顺序定位，过滤 `kind/since_id/from_ts/to_ts`，`limit` 1–1000 默认 100，`offset`）；事件文件/归档路径经 `assertInternalPath` 逐段拒绝 symlink，当前日志追加用 `O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW` + fstat 直接写入（O(1)，不读全文件重写），归档 rename 前后校验源/目标 |
| `sidecar/host/files.mjs` | `fsRead`（committed/live、`O_NOFOLLOW` 不跟随 symlink、range 按 fd 只读请求区间、默认 256KB 截断、range ≤8MB）、`fsWrite`/`fsEdit`/`fsDelete` 在路径解析阶段即拒绝任一路径段为 symlink（`E_PATH_OUTSIDE`，不先写后报 meta 错）；`fsWrite`（lease→`<abs>.<随机>.sparkel-tmp`（O_CREAT\|O_EXCL\|O_NOFOLLOW）→fsync→rename→version+1，`mode upsert/create/replace`）、`fsEdit`（`O_NOFOLLOW`+fstat，文件 >8MB 返回 `E_LIMIT`；`old/new` 唯一替换或 `hashline` 行哈希）、`fsGrep`（单文件 >2MB 跳过并计 `skipped_large`，symlink 校验 realpath/隐藏目录）、`fsList`/`userList`（symlink 条目校验 realpath/隐藏目录）、`userRead`（text/image/binary，≤256KB，图片 >10MB 返回 `E_LIMIT`）、`fsDelete`（仅普通文件，lstat 拒符号链接）；`writeWithLease`、`withLease`（按 `(writer,path)` 串行；子代理必须已持租约否则 `E_CONFLICT`；同 writer 已持租约则复用并 pin，事务结束不释放 manual lease） |
| `sidecar/host/panels.mjs`、`panel-template.mjs` | `PanelHost`：`list/get/edit/save/reload/render/setTheme/bridge/events/capture/captureReply`；内存草稿 `drafts`、最近状态 `states`、`pendingCaptures`、`bridgeLog`（200 条）+ 桥限流窗口；面板读取经 `readFileBounded`（`O_NOFOLLOW`，>2MB 返回 `E_LIMIT`）；`resolvePanel` 在写操作（`panel_edit`/`panel_save`）启用 `rejectSymlinkDirs`，`panel_save` 写前用 `assertInternalPath` 校验 `store.metaPath(rel)`（拒绝 symlink 路径与 symlink meta），再经共享 `withLease`（透传 `AbortSignal`）按 `(writer,path)` 串行并 pin 租约，临时写走 `writeWithLease` 的 `.<random>.sparkel-tmp`（`O_CREAT\|O_EXCL\|O_NOFOLLOW`）；`render` 生成随机 `bridge_nonce` 并返回；`bridge` 校验 panel 真实存在、payload ≤16KB、50 次/秒限流，`state/event/error` 统一走 `appendEvent`（轮转/字节上限/ULID）；`capture` 仅 rasterizer + state 回落（`mode` 只接受 `rasterizer`/`state`）；`buildPanelDocument` 生成 srcdoc（CSP meta+主题+桥脚本置于文档最前 `doctype` 后，不按 `<head>` 正则注入；CSP 含 `form-action 'none'; base-uri 'none'`；桥脚本含 nonce 并在解析最前发 `boot` 转移私有 `MessagePort`、在面板代码前注册 `beforeunload`/`pagehide` 捕获监听发 `navigating`）；真实 HTML body 由轻量状态机扫描（跳过注释、标签属性、`script/style` raw text）定位后才插入 `#sparkel-viewport`/`#sparkel-world`，片段则整体包裹，避免误插 JS 字符串/注释中的 `<body>` |
| `sidecar/host/ingest.mjs` | `assetUpload/assetList/assetRead`、`loadPdfjs`、`pageTextFromContent`、`kindForExt`、`pdfLimits()`/`assetReadLimits()`（大小/页数/文本/超时上限，环境变量可覆盖）；上传存 `<subject?>/.sparkel/uploads/<asset_id>.<ext>`；PDF 抽取到 `.sparkel/extracts/<asset_id>/`（`meta.json` + `pNNN.txt`，状态 `ok|partial|no_text`，超限 `E_LIMIT` 并删上传文件）；uploads/extracts 及每个条目经 `assertInternalPath` 逐段拒绝 symlink，上传/抽取写入用原子临时文件，metadata/资产读取用 `readInternalFile`；`assetList`/`assetRead` 经 `queryEvents` 跨归档读取 `system.upload` 事件保留原始 `name`/`mime`；`assetRead` 文本 ≤1MB、图片 ≤10MB、PDF `page_range` 跨度 ≤10 页且单次文本 ≤1MB（超限 `E_LIMIT`）；引用标记 `[asset:<id>#pNNN]` |
| `sidecar/host/refs.mjs` | `RefStore`：会话内存授权 `grant/listGrants/revoke/clearConversation/promptGrants/read/listDir`；grant 记录 realpath + `dev`/`ino`，每次访问校验身份（变更/被替换返回 `E_REF_CHANGED`）、realpath 边界校验、目录列表（≤500，目录优先）、文本 200KB 分页按 UTF-8 字符边界续读（NUL 视为二进制）、图片 ≤10MB、PDF 按页抽取（大小/页数/文本/超时上限，超限 `E_REF_TOO_LARGE`）缓存到 `appdata/ref-extracts/<sha256(realpath)>/`（经 appdata 安全内部路径读写，逐段拒 symlink，随机 `.sparkel-tmp` 原子写） |
| `sidecar/host/knowledge.mjs` | `readKnowledgeSubject` / `listKnowledge`：只读解析 `KNOWLEDGE.jsonl`（读取前 symlink containment 校验，失败按缺失；经 `readFileBounded` 限 8MB，超限 `E_LIMIT`），容错计数 `skipped/invalid_paths/invalid_links/invalid_hierarchy`，归一化 `path`/`parent` 并降级悬空/自引用/成环父链（`hierarchy_warnings`），派生 `backlinks` 与 `unresolved` |
| `sidecar/host/bash.mjs` | `BashRunner.run`：`/bin/bash -c`、`detached` 进程组、stdin ignore、环境继承、工作区 cwd 校验、超时/取消 SIGTERM→500ms→SIGKILL、输出头尾各保留约 100KB（总 200KB/流）；常量 `DEFAULT/MIN/MAX_BASH_TIMEOUT_MS` |
| `sidecar/host/git.mjs` | `GitService`（单队列 `enqueue` 串行）：`initRepo`（校验 `.git`/`.gitignore` 非 symlink，默认 `.gitignore` 用安全原子写且不覆盖已有；在 `.git/info/exclude` 同步受管忽略块 `# sparkelstudy internal (managed)` … `# end sparkelstudy internal`，与 `DEFAULT_GITIGNORE` 同组模式，幂等追加/更新并保留用户内容，`.git/info`/exclude 为 symlink 返回 `E_PATH_OUTSIDE`）、`status/diff/log/commit`（入队后执行 writer epoch guard）；无 identity 兜底 `SparkelStudy <sparkel@localhost>`；diff 截断 64KB；`DEFAULT_GITIGNORE` |
| `sidecar/host/skills.mjs` | `listSkills`/`readSkill`：解析 `sidecar/skills/<name>/SKILL.md` frontmatter（`name` 匹配 `[a-z0-9][a-z0-9-]*` 等于目录名、`description` 非空）；只读，无写入口 |
| `sidecar/host/prompt.mjs` | `buildSystemPrompt(root, subject, {maxFileChars, refs})`：基础身份/工具约定/知识点约定/本机工具/技能摘要/工作区现状 + 注入根文件与 `<subject>/STRUCTURE.md`（读取前 symlink containment 校验，失败按缺失；`readFileBounded` 最多读 `maxFileChars×4` 字节，超限截断并提示 `fs_read`），含当前会话 `ref_id` 授权行 |
| `sidecar/external.mjs` | `fetchExternal`、`normalizeAllowlist`、`sanitizeAllowlist`、`hostAllowed`、`isPrivateIp`、`isPrivateHostname`：仅 http/https GET、白名单、私网拒绝、DNS 钉住、逐跳重定向（≤5）、总超时 10s、响应 ≤5MB、返回 `{status,mime,base64,final_url}` |
| `sidecar/pi-adapter/` | 唯一导入 `@earendil-works/*` 的位置：`provider.mjs`（POC provider 解析/faux）、`providers.mjs`（`listProviders` 内置目录）、`chat-provider.mjs`（`resolveChatSetup`）、`chat-session.mjs`（`openChatSession`：工作区 `<workspace>/.sparkel/sessions/` 与 `.sparkel/chat-sessions.json` 经安全内部路径（拒 symlink、随机 `.sparkel-tmp` 原子写），关闭时中止活动运行并释放 Harness/存储；Harness/root/watch/run/history/reset/sessions/approvals/subagents；`states`/`attaches` 以 String conversation key 规范存取，`getRunWriter` 双查并回退 currentRunId，恢复 live run 时 `run.started` 置 `busy=true`/`currentRunId`，`run.ended` 仅 reject start waiter 并复位，`list` 对未附着会话用 `LiveDoc` snapshot 补 `active_run_id`）、`tools.mjs`（`createWorkspaceTools`；writer 注入覆盖写工具与 `res_status`/`git_*`/`event_append`，snapshot/getTask 失败回退 currentRunId）、`subagents.mjs`（`createSubagentManager`/`createSubagentTools`/`SubagentAnchorTask`；parent_run_id 解析失败回退 root currentRunId，回收时触发 grant 归还/释放）、`approvals.mjs`（`createApprovalGate`）、`poc-session.mjs`（`EventNormalizer`、`openPocSession`、`replayEventsFromEntries`）、`chat-faux-script.mjs`/`poc4-script.mjs`（faux 脚本）、`index.mjs` |
| `sidecar/skills/sparkelstudy/SKILL.md` | 内置软件介绍技能（渐进披露：提示词仅列名称+简介，正文经 `skill_read` 读取） |
| `scripts/stage-sidecar.mjs` | release 运行时 staging（见 §2） |
| `sidecar/*-test.mjs` | 测试脚本：`poc1..5`、`mvp1`、`external`、`server-hardening`、`risk-confirm`、`knowledge`(+`knowledge-e2e`)、`ref-read`、`bash`、`host-hardening`（ULID 单调、租约复用、symlink 边界/临时文件、大文件预检、ref 分块/PDF/身份、config limits、secrets 权限）、`skill`、`thinking`(+`thinking-e2e`)、`panel-canvas-e2e`、`session-names`(+`session-names-e2e`)、`runtime-chat`(+`runtime-chat-e2e`)、`r3-hardening-test.mjs`（N3/N7/N8/R-02/R-03/R-04/R-07）、`r4-runtime-test.mjs`（N10/R-04/R-07：workspace.use 串行与顺序/回滚、租约等待 AbortSignal、并发切换、失败无副作用、panel_save symlink/meta 前置拒绝、sidecar run 等锁时切换快速）、`state-in-repo-test.mjs`（工作区本地聊天会话存储/切换隔离/`E_NO_WORKSPACE`/gitignore、分层配置与 workspace scope 更新、密钥不入仓库、克隆载入配置与会话）、`git-exclude-test.mjs`（`.git/info/exclude` 受管块：新建工作区、已有仓库保留自有 `.gitignore` 且真实 `git add -A` 不暂存内部数据、幂等与旧模式更新、保留用户内容、symlink 拒绝）、`subject-create-test.mjs`（科目创建 RPC/工具、占位 STRUCTURE.md、`system.subject_create` 事件、名称校验、冲突与 symlink、未选工作区）、`workspace-clone-test.mjs`（本地 git 仓库克隆切换、guard 先于切换与失败保留旧状态、非空/文件/symlink 目标拒绝、选项注入与非法参数、克隆失败/超时清理与 `E_GIT` 形状、workspace.use 串行、RPC） |

**RPC 方法（`POST /rpc/<method>`）**：`config.get/update`、`secrets.set`、`providers.list`；`workspace.get/inspect/use/clone/create_subject`；`chat.run/reset/history`、`chat.sessions.list/create/select/rename/delete`、`approval.respond`、`run.cancel`；`fs_read/write/edit/grep/list/delete`、`user_list/user_read`（租约管理 `res_lock/renew/release/status` 不暴露为公开 RPC，仅 AI 工具直接调用宿主方法；测试仅在非 release 且 `SPARKEL_TEST_RPC_HOOKS=1` 时挂载内部钩子）；`git_status/diff/log/commit`；`panel_list/get/edit/save/reload/render/theme/bridge/events/capture/capture_reply`；`events.query`；`asset.upload/asset_list/asset_read`；`ref.grant/list/revoke`；`knowledge.list`；`external.fetch`。错误信封 `{ok:false,error:{code,message,data?}}`（`AppError` 映射；未知方法 HTTP 404，非法 JSON HTTP 400，其余业务错误 HTTP 200）。

**AI 工具（`createWorkspaceTools` + `createSubagentTools`）**：`fs_read/fs_write/fs_edit/fs_grep/fs_list/fs_delete`、`res_lock/res_renew/res_release/res_status`、`subject_create`、`event_append/event_query`、`panel_get/panel_edit/panel_save/panel_reload/panel_capture`、`asset_list/asset_read`、`ref_list/ref_read`、`bash`、`skill_list/skill_read`、`git_status/git_diff/git_log/git_commit`、`task/task_status/task_wait/task_cancel`。只读工具标 `replay:'safe'`（`task*`、写类与 `panel_edit` 等未标）；每次 `execute` 将 `writer` 注入可变/写上下文字段工具参数（主 run 为 `run-<taskId>`/当前会话 `currentRunId`，子代理为 `subagent_id`；`res_status` 与 `git_status/diff/log/commit`、`event_append` 同样带 writer）；`getRunWriter` 按规范化的 conversation key 双查，snapshot/getTask 失败时回退当前 run id，保持与 `run.ended` 的 `releaseByOwner` 一致。

## 4. 关键数据流

### 4.1 `chat.run` 一轮

```mermaid
sequenceDiagram
  participant FE as ChatPage
  participant SRV as server.mjs
  participant CS as chat-session.mjs
  participant PD as pi-durable Harness
  participant PA as pi-ai provider
  participant TL as tools.mjs / host
  participant SSE as /events SSE

  FE->>SRV: POST /rpc/chat.run {message, conversation_id?, subject?}
  SRV->>CS: run(params)
  CS->>CS: resolveState（归属校验，busy→E_CONFLICT）
  CS->>CS: resolveChatSetup(config, secrets, env)
  CS->>TL: host.buildSystemPrompt(subject, conversation_id)
  CS->>PD: handle.configure({model, thinkingLevel, instructions})
  CS->>PD: handle.submit({type:'input', content:message})
  PD->>PA: 调用模型（toolCall 循环）
  PA-->>PD: assistant/toolCall
  PD->>TL: defineTool.execute(args, api, context)
  TL->>TL: 注入 writer; fs_delete 走审批门(approval.request)
  TL-->>PD: {output:[text/image], details}
  PD-->>CS: watch value 提交
  CS->>CS: EventNormalizer → handleNormalized（附加 conversation_id/subject）
  CS->>SSE: broadcastEvent(run.started / message.delta / message.completed / tool.started / tool.ended / tool.image / run.ended)
  CS-->>SRV: run 返回 {run_id, conversation_id, subject, provider, model_id, mode}
  SRV-->>FE: HTTP 响应（FE 此时套用之前缓冲的 SSE 事件）
  SSE-->>FE: 实时事件渲染 MarkdownText/工具块/审批/ref
  SRV->>TL: run.ended 时 host.releaseByOwner(run_id)；cancelled 时级联取消子代理
```

- 系统提示词注入（`buildSystemPrompt`）：助手身份/工作区路径/当前科目；工具约定（fs、外部引用、事件、根文件、bash 非沙箱事实、技能、无限画布与 `window.sparkel.canvas`、其余工具）；知识点记录约定（`KNOWLEDGE.jsonl` 位置/字段/容错/links）；`本机工具（事实）：bash、uv、python3 可用`；内置技能名称+简介（截断 120 字符）；工作区现状（缺哪些根文件、科目目录、当前知识点文件是否存在）；`AGENTS.md`、`SOUL.md`、`preferences.md` 原文与 `<subject>/STRUCTURE.md`（各受 `prompt_max_file_chars` 截断）；当前会话的 `ref_id/名称/绝对路径`。不包含教学法或学习流程要求。
- 每轮 `configure` 下发当前 `model`、`thinking_level`、`instructions` 与 `st.handle.submit`；`run()` 等待 `run.started`（`RUN_START_TIMEOUT_MS=15000`）后返回。根会话打开时若 model/thinking 与配置不一致也 `configure`；子代理创建时显式 `configure({maxTurns, thinkingLevel, model?})`。思考等级由宿主校验并存 `config.json`，`off..max` 七级经 `configure` 传递给 pi-durable，实际降级/忽略由 pi-ai 按模型能力处理（见 `pi-upgrade.md`）。
- 会话与恢复：`openChatSession({workspaceRoot})` 在 `<workspace>/.sparkel/` 下创建/读取 `chat-sessions.json`，以 `Harness.open` + `openNodeJsonlStorage(<workspace>/.sparkel/sessions, BACKGROUND_CONTEXT, {fsync:true})` 打开会话存储，调用 `harness.resume()`；工作区切换前守卫中止活动运行并 `harness.close()` 关闭旧存储，下一次访问按新工作区重新打开；`attachState` 懒附着每个 conversation（`states` 按 String key 确认 + `attaches` 单飞 Map 先占位 pending promise，再 `harness.conversation(id)` → `handle.watch(ctx,{min:50,max:200})` → `normalizer.attach(watch.value)` 消费初始值（恢复中的 live run/partial 文本/工具槽）→ `watch.start` 增量归一化），同一 conversation 只有一个 watch/normalizer。恢复 live run 的 `run.started` 会置 `busy=true`/`currentRunId` 并绑定 writer epoch；`run()` 入口同时检查 `busy || currentRunId`；`run.ended` 只复位状态并 reject 未完成的 start waiter，不当作新 run 启动。`history` 读取 `latestView.entries` 中最后一条 `pi.reset` 之后的条目，经 `messageBlocks` 输出 `{message_id:'entry-<id>', role, blocks}`，并返回 `active_run: {run_id}|null`；`chat.sessions.list` 会话项在运行中带 `active_run_id`（未附着会话用 `Harness.snapshot(LiveDoc)` 从 `pi.live.run.taskId` 补出）。`chat-sessions.json` 记录 `subjects[".|科目"] = {active_conversation_id, conversations:[{conversation_id,title,created_at,updated_at,knowledge?}]}`（经 appdata 安全内部路径随机 `.sparkel-tmp` 原子写、拒 symlink）；首次创建 root 会话使用 `harness.root()` 的 id 并写 `默认会话`；新会话 `harness.createConversation({ownership:{kind:'ownerless'}, agent})`，标题 `会话 N`；`rename` 限 80 字符；`delete` 中止 run/取消子代理/停 watch/清理会话 ref 授权，空列表时自动重建默认会话。
- 取消与重置：`run.cancel {run_id}` 在当前会话匹配 `currentRunId`（未给 run_id 时取 busy 会话），`approvals.cancelForRun` → `handle.abort` → `subagents.cancelAll({release:true, conversation_id})`；`run.ended` 触发 `releaseByOwner` 并解绑旧 writer epoch。`chat.reset` 取消该会话审批与子代理、必要时 abort、`handle.reset`，`history` 只返回 reset 之后的消息。工作区切换在目标目录先完成 `git.initRepo`、新 ResourceStore 与 config 持久化，再经 `registerWorkspaceGuard` await 中止全部活跃会话 run、子代理与审批，然后递增 epoch、切换 root/资源（失败保留旧状态）；run 启动时绑定当前 epoch，旧 run 的 fs/res/panel/event/asset/git 工具调用（git 在队列执行时再校验）返回 `E_CONFLICT`。
- 消息事件落盘：`run.started`/`run.ended` 冲刷缓冲的用户消息事件；`message.completed`（user/assistant，assistant 摘要截断 200 字符）由 `appendChatMessage` 写 `chat.message` 事件（actor user/ai，source chat；写失败不阻断 run）。
- 审批：`tools.mjs` 在 AI 调用 `fs_delete` 且 `confirm_high_risk !== false` 时调用 `approvals.request`，经 `onEvent` 发 `approval.request`（带 `subject`）并挂起工具；前端弹窗 `approval.respond`（server 先尝试 POC 审批门再转 chat）；批准执行，拒绝/超时/取消/重置/删除会话/sidecar 关闭返回 `E_DENIED`。POC 会话（`poc-session.mjs`）与 chat 共用审批门，`/poc/run` 下 AI `fs_delete` 同样需审批。前端直接 `fs_delete` RPC 不经审批门。

### 4.2 资源模型与文件读写

```mermaid
flowchart TD
  A["fs_write / fs_edit / fs_delete / panel_save"] --> B{"caller.kind=subagent?"}
  B -- 是 --> C["必须已持有 writer==subagent_id 的活跃租约<br/>否则 E_CONFLICT"]
  B -- 否 --> D{"同 writer 已持该路径活跃租约?<br/>是→复用且结束不释放"}
  D -- 否(新获取) --> D2["ResourceStore.acquire(rel, {writer, wait_ms})<br/>空闲→授予; 占用→FIFO 排队; 超时 E_LOCK_TIMEOUT"]
  D2 --> E["lease 写入内存 + meta.writing{writer,expires_at}"]
  D -- 是 --> F
  C --> F["writeWithLease: 写 <abs>.<随机>.sparkel-tmp（O_CREAT|O_EXCL|O_NOFOLLOW）→ fsync"]
  E --> F
  F --> G{"提交前检查 lease 仍活跃?"}
  G -- 否 --> H["E_LEASE_LOST, 删除 .sparkel-tmp"]
  G -- 是 --> I["rename(tmp, abs) → fsync(dir)"]
  I --> J["meta.version+1, updated_at, writing=null"]
  J --> K["本次新获取的租约 finally 释放 (启动 FIFO 下一位); 复用租约不释放"]
  K --> L["Host 记录事件 system.save / system.root_file_edit / system.preference_edit"]
  M["fs_read mode=committed|live"] --> N["fd 只读 abs 或非 symlink 的 .sparkel-tmp（writing 时）<br/>默认截断 256KB / range 最大 8MB / 不跟随 symlink"]
  O["启动 initCleanup"] --> P["清 meta.writing；遗留 .sparkel-tmp 重命名 .orphan-<ts>（用户 .tmp 不动）"]
```

- 路径边界：所有工作区路径经 `resolveWorkspacePath`（realpath 后重查真实路径段，symlink 别名 `.git`/`.sparkel` 拒绝；导出 `isAllowedRealPath`/`confinedRealPath` 供 prompt/knowledge/文件遍历复用）；`fs_*` 禁止 `.sparkel` 与 `.git`；`user_list/user_read` 允许 `.sparkel` 始终拒绝 `.git`；`git`、`bash.cwd` 同样经边界校验；`fs_grep`/`fs_list` 的 symlink 条目先校验 realpath 仍在工作区且非隐藏目录，否则跳过；`fs_read` 以 `O_NOFOLLOW` 打开、不跟随 symlink；`fs_grep` 单文件 >2MB 跳过并计入 `skipped_large`。
- 租约：默认 TTL 60s；心跳每 `min(10000, max(20, ttl/3))` ms 续期所有活跃租约；`sweep` 每 `max(10,min(ttl,250))` ms 清理过期；`wait_ms` 缺省取 `ResourceStore.defaultWaitMs`（`Host` 传入 config `limits.lease_wait_ms`，默认 30000）；`ResourceStore.acquire` 与 `enqueueWriterOp` 接受可选 `AbortSignal`（工具执行传入当前 run 的 `context.abortSignal`，run 取消/workspace 切换时 abort）：排队/等租约期间 abort 立即移除等待者、清理定时器与 listener 并以 `E_CANCELLED` 拒绝；未传 signal 时保持原 `wait_ms` 行为；`res_renew`/`res_release`/`res_status` 一律必须携带非空 `writer`（缺失/空串返回 `E_INVALID_ARG`，不存在无 writer 的管理员路径）；`res_renew`/`res_release` 校验 `writer` 等于 owner（否则 `E_CONFLICT`）；`res_status` 仅列该 writer 自己的租约，带 `path` 时仅当写租约属于该 writer 才返回 `writing`/`writer`（否则 `writing:null, writer:null`，不含 `lease_id`）；租约管理方法不暴露为公开 RPC（直接 RPC 返回未知方法）；`transferGrant(leaseId, toWriter, {from})` 带 `from` 校验当前 owner，把 writer 压栈转给子代理，`release`/`releaseSubagent` 弹栈归还存活父；`releaseSubagent`/`releaseByOwner` 把结束 owner 记入 endedOwners 并清理所有 grant_stack 中该 owner（嵌套链跳过已结束祖先），心跳跳过/释放已结束 owner 的租约；子代理 `grants` 校验父持有 lease；`releaseByOwner(owner)` 按 writer 释放并拒绝该 writer 的等待者（`E_CANCELLED`）。
- 提交语义：只有 `writeWithLease` 落盘（`fs_write`/`fs_edit`/`panel_save`）；临时文件命名 `<abs>.<随机>.sparkel-tmp`，以 `O_CREAT|O_EXCL|O_NOFOLLOW` 打开（防 `.tmp` symlink 劫持），rename 覆盖目标不跟随 symlink；`fs_delete` 直接 unlink 并 version+1、meta `deleted:true`；读不持锁，`writing` 字段告知正在写入；meta 位于 `<顶层>/.sparkel/meta/<sha256(rel)>.json`，version 从 0 起。
- `fs_edit` 支持 `{old,new}`（`old` 唯一匹配否则 `E_CONFLICT`）与 `{hashline:"LINE-HH",lines:[...]}`（`sha256(行).slice(0,2)` 校验）；`fs_write` `mode` 默认 `upsert`，`create` 已存在→`E_CONFLICT`、`replace` 不存在→`E_NOT_FOUND`。
- 事件：`recordFsChange` 按路径决定科目与事件类型（`preferences.md`→`system.preference_edit`，`AGENTS.md`/`SOUL.md`→`system.root_file_edit`，其余→`system.save`，含 `applied`）；`fs_delete` 写 `system.save {deleted:true}`；`panel_save` 写 `system.panel_saved`；actor 由是否带 `writer` 决定（无 writer 为 `user`）。

### 4.3 面板运行时

```mermaid
sequenceDiagram
  participant FE as PanelWorkspace
  participant SRV as server.mjs
  participant PH as PanelHost
  participant IF as iframe (srcdoc)

  FE->>SRV: panel_list {panels:[{path,subject,version,dirty}]}
  FE->>SRV: panel_render {panel_path}
  SRV->>PH: render → buildPanelDocument(draft.code, theme, nonce)
  SRV-->>FE: {srcdoc, bridge_nonce, draft_id, dirty, committed_version, csp, theme}
  FE->>IF: iframe sandbox="allow-scripts" srcDoc(srcdoc)（key 含 nonce）
  IF->>FE: window postMessage boot（带 nonce + 转移 MessagePort）+ port ready / state / event / error / fetch（均带 nonce）
  FE->>FE: 校验 boot 来源/首次/nonce 后保存私有端口；特权消息仅认该端口且未导航
  Note over FE,IF: beforeunload/pagehide → navigating（置导航失效并关闭端口）；端口绑定即原文档证明，ready 即使早于首次 load 也接受；ready 与首次 load 前的合法消息排队，ready && loadedOnce 后按序回放（fetch 收到 reply）；仅额外 load 判为导航；外域带 nonce 的窗口消息被拒
  FE->>SRV: panel_bridge {panel_path,type,id,payload}
  SRV->>PH: bridge() → 校验 panel 存在/payload≤16KB/限流 → appendEvent（轮转）+ 广播 panel.bridge
  FE->>SRV: external.fetch {url}（fetch 桥转发）
  SRV-->>FE: {status,mime,base64,final_url} → FE 经私有端口发 fetch.reply
  Note over PH,IF: AI panel_edit → 内存草稿 dirty + 广播 panel.draft(含 code) → FE refreshActive 仅在内容/版本变化时重载 srcdoc（新 nonce），AI 写其它文件时保持当前 iframe 与交互状态
  FE->>SRV: panel_save {panel_path, writer:'user'} 或 AI panel_save（同 writer 已持租约时复用）
  SRV->>PH: save() → writeWithLease(.sparkel-tmp) → version+1 → panel.saved
  SRV->>PH: panel_capture(panel_path)
  PH-->>FE: SSE panel.capture.request {request_id, mode:'rasterizer', panel_path, timeout_ms}（无 url/token）
  FE->>IF: postMessage {type:'capture', id}
  IF-->>FE: postMessage capture.reply {nonce, png_base64,width,height,view?,diagnostics?}
  FE->>SRV: panel_capture_reply {request_id, ok, image_base64, width, height, mode, view?, diagnostics?}
  SRV->>PH: captureReply → validateCaptureReply
  Note over PH: 无客户端/失败/超时 → 返回 {image_unavailable:true, mode:'state', state, reason, attempts}
```

- 模板（`panel-template.mjs`）：`PANEL_CSP = default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`；不按正则查找 `<head>` 或 `<body>`，保留原 doctype 并把 CSP meta、Catppuccin 主题样式与自包含桥脚本置于**文档最前**（注释/假 `<head>` 不影响）；`wrapWorld` 用轻量 HTML 状态机扫描真实 body 开始/结束标签（跳过注释、标签引号内容、`script/style/textarea/title/noscript` raw text），把真实 `<body>` 内容包进 `#sparkel-viewport`（fixed 满屏 overflow hidden）> `#sparkel-world`（absolute left/top 0、width 100vw、transform-origin 0 0、overflow visible），找不到真实 body 的片段在片段外包；每次 render 生成随机 `bridge_nonce` 注入桥脚本（`var NONCE=...`）。桥脚本在解析最前创建 `MessageChannel`，经窗口 `postMessage(..., [port2])` 发 `boot`（带 nonce），并注册 `beforeunload`/`pagehide` 捕获监听发 `navigating`（端口 + 窗口兜底）；此后收/发宿主消息只走 `port1`，并把收到的宿主消息重放到自身 window message 事件。桥脚本提供 `window.ss`（`theme/post/ready/state/event/error/getState/onInit/onTheme/data/lastInit`）与 `window.sparkel`：`fetch(url)`/`fetchDataUrl(url)`（经 `fetch`/`fetch.reply` 桥走 `external.fetch`）、`canvas.{getView,setView,resetView,centerOn,screenToWorld,worldToScreen,MIN_SCALE=0.1,MAX_SCALE=8}`。无限画布交互：空白背景左键拖拽平移（交互元素选择器 `a,button,input,select,textarea,label,summary,option,[contenteditable],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[data-sparkel-interactive]` 上不触发）、滚轮以光标为锚缩放并钳制 0.1–8、拖拽后的 click 抑制。桥内另含 rasterizer（遍历 DOM 绘制背景/边框/渐变/文本/canvas/img/表单值，按当前 `worldView` 反算可见世界矩形并重放 transform，输出 PNG）。无 hidden 截图模式（`captureMode`/隐藏启动分支已移除）。
- 桥消息信封 `{v:1, ns:'ss', nonce, type, id?, payload}`。窗口 `postMessage` 只承载 `boot`（当前 iframe 首次、来源/v/ns/nonce 校验，转移私有 `MessagePort`）与 `navigating`；iframe→宿主特权消息一律经私有端口且带本次渲染 `nonce`：`ready`、`state{state}`、`event{kind,data}`、`error{message,stack?}`（手动）或 `error{auto:true,kind,message,stack?,source?,lineno?,colno?,reason?,violatedDirective?,effectiveDirective?,blockedURI?,sourceFile?,lineNumber?,columnNumber?}`（桥脚本自动捕获 window `error`、`unhandledrejection`、`console.error` 与 document `securitypolicyviolation`（kind=`csp`，blockedURI ≤300、sourceFile ≤200）；message 截断 500、stack 1500 字符；本地限流 5 条/秒 + 相同 `kind+message` 2 秒去重，避免面板抛错循环触发宿主 50 次/秒桥限流；全部 try/catch 包裹且不阻止默认行为）、`fetch{url}`、`capture.reply{id,mime,png_base64?}|{id,error}`；宿主→iframe 特权消息经端口且不带 nonce（避免导航后向外部页面泄露）：`init{panelId,theme,data}`（data 仅为初始状态，前端传 `null`）、`state.request`、`theme.change{theme}`、`capture{id}`、`fetch.reply{id,payload:{ok,...}}`；桥脚本收到后重放到自身 window message 事件。前端校验 `event.source === iframe.contentWindow`、`v===1/ns==='ss'`、`data.nonce === bridgeNonceRef` 且当前未处于导航后状态；端口绑定即原文档证明，端口上到达的 `ready` 即使早于 iframe 首次 `load` 也接受，首次 `load` 不判导航；`ready` 前及首次 `load` 前的合法消息排队（≤64 条），`ready && loadedOnce` 后按序回放；`fetch.reply`/`capture` 仅在 `loadedOnce && ready && !navigated` 且 generation/端口/nonce 匹配时经端口发出。收到 `navigating` 或同一文档首次 `load` 之后任意额外 load 即置导航状态、关闭端口、清空 nonce/队列、拒绝后续消息、不向新文档发送 `fetch.reply`/`capture`，在途 rasterizer 捕获回复 `panel_navigated` 并提示点「重载」恢复；`resetBridge` 对在途捕获回复 `panel_reloaded`；桥未 ready 的 capture 请求回复 `panel_not_ready`。外域页面即使读到 srcdoc 中的 nonce，因不持有端口且 boot 仅接受一次，窗口伪造的 `ready/fetch/state/event` 一律被拒。
- 即时生效与保存：`panel_edit`（工具）只改内存草稿（`draft.code`，`dirty = code !== 已提交内容`）并广播 `panel.draft`；前端收到后 `refreshActive()` 调用 `panel_render`，仅当 `committed_version`/`dirty`/`srcdoc`（忽略 nonce）变化时重挂 iframe 并 reset bridge，否则保持 iframe 与交互状态；`panel_save` 经资源模型原子提交、删除草稿、广播 `panel.saved`；`panel_reload(discard_draft:true)` 丢草稿回 committed 并广播 `panel.reload`。草稿/最近 state 仅存 sidecar 内存，重启即失；`panel_list` 递归扫描工作区 `*.html`（跳过 `.sparkel`、`.git`），`subject = 路径首段`（根级为 `null`），按路径排序；前端按当前科目过滤并记忆每个科目选中项。`panel_theme` RPC 维护宿主 `theme`（默认 `mocha`）。
- 截图（`PanelHost.capture`）：仅 iframe rasterizer 路径（隐藏 WebView、`capture_panel` Tauri 命令、`/capture/<id>` 路由、`setBaseUrl`/base token 与 `captureDocs` 已全部移除）。`mode` 仅接受 `rasterizer`（默认）或 `state`；若 `clientCount()>0` 且未指定 `state`，经 SSE `panel.capture.request {request_id, mode:'rasterizer', panel_path, timeout_ms}`（无 URL/token）请求前端转发 `capture` 给当前激活 iframe，回传 PNG 并校验（PNG、宽 ≤1280、base64 ≤2MB、总超时默认/最大 3000ms）；无客户端/失败/超时返回 `{image_unavailable:true, mode:'state', state, reason, attempts}`。rasterizer 不覆盖阴影、滤镜、3D 变换、SVG 与异步图片。rasterizer 每次截图附带实际相机 `view {x,y,scale}` 与 `diagnostics {element_count,text_length,non_background_ratio}`（32×32 网格与背景像素比较，约 0 表示空白渲染）；`validateCaptureReply` 仅透传合法字段（`|x|,|y| ≤ 1e9`、`0 < scale ≤ 1000`、`element_count ≤ 1e6`、`text_length ≤ 1e9`、`0 ≤ non_background_ratio ≤ 1`），缺失/非法则忽略不使截图失败；`state` 回落不含元数据。`panel_capture` 工具把图片作为 `{type:'image'}` 内容块返回模型并附带 `view`/`diagnostics` 元数据，并触发 `tool.image` 事件。
- 桥事件写入：`panels.bridge` 先校验 `panel_path` 存在且为工作区内常规 `.html` 文件（否则 `E_NOT_FOUND`/`E_PATH_OUTSIDE`）、payload JSON ≤16KB，并做每面板 50 次/秒限流（超限 `E_LIMIT`）；`state/event/error` 统一走 `host.appendHostEvent` → `appendEvent`（`panel.state`/`panel.event`/`panel.error`，actor `user`、source `panel`，id `evt_<ULID>`，共享 `events_max_bytes` 轮转与归档），`ready/capture.reply` 仅广播不落盘；自动捕获的 `error` 携带 `auto:true` 与 `kind`（`error`/`unhandledrejection`/`console.error`/`csp`），桥消息 payload 原样记录（面板内容为不可信数据，仅记录/转发）；`bridgeLog` 保留最近 200 条。`panel_save` 若当前 writer 已持该路径租约则复用（不重复 acquire、写后不释放调用方租约），否则正常获取/释放；`writeWithLease` 临时文件为 `.<random>.sparkel-tmp`（`O_CREAT|O_EXCL|O_NOFOLLOW`）。

### 4.4 知识点

```mermaid
flowchart LR
  AI["AI 经 fs_write/fs_edit 维护<br/>KNOWLEDGE.jsonl（根 / 科目各一）"] --> KL["knowledge.list {subject?} | {all:true}"]
  KL --> RD["readKnowledgeSubject(root, subject)<br/>只读逐行解析"]
  RD --> OK["合法项: id, statement, detail, panel,<br/>tags, links, backlinks, path, parent, hierarchy_warnings,<br/>detail_exists, panel_exists, created_at, updated_at"]
  RD --> BAD["计数: skipped（坏行/缺必填/重复 id）<br/>invalid_paths（越界/非 .html） invalid_links<br/>invalid_hierarchy（非法 path/parent、悬空/自引用/成环父链）"]
  OK --> PAGE["KnowledgePage: 清单 / 图（原生布局）<br/>搜索 / 标签过滤 / 跨科目全览"]
  PAGE --> ACT["打开 detail 文件 / 打开 panel / 新建带 knowledge 的会话提问"]
```

- 文件：根 `<workspace>/KNOWLEDGE.jsonl`，科目 `<subject>/KNOWLEDGE.jsonl`；宿主只读解析，无写 RPC；AI 用通用文件工具维护。
- 行格式（宿主实际读取字段）：必填 `id`（同科目唯一非空字符串）、`statement`（非空）；可选 `detail`（工作区相对文件路径）、`panel`（工作区相对 `.html` 路径）、`tags`（字符串数组，去重）、`links`（数组，元素 `{to, type?, label?}`，`to` 为同科目知识点 id）、`path`（分类路径，最多 8 段、每段 ≤64 字符）、`parent`（同科目父知识点 id）、`created_at`、`updated_at`。
- 容错：非法 JSON/非对象/缺必填/重复 id 计入 `skipped` 并跳过；越界或非法 `detail`/`panel` 字段置 `null` 并计入 `invalid_paths`（记录保留）；`links` 中非对象或缺 `to` 计入 `invalid_links`；`to` 指向未知 id 的链接保留并标 `unresolved:true`；已解析链接为目标的 `backlinks` 追加 `{from,type?,label?}`；非法 `path`/`parent` 忽略并计入 `invalid_hierarchy`，`parent` 悬空/自引用/成环降级为顶层（`parent:null`）并在条目 `hierarchy_warnings` 标注、计入 `invalid_hierarchy`。
- `knowledge.list`：无 `all` 时 `subject` 缺省为根（返回 `{subject,file,exists,items,skipped,invalid_paths,invalid_links,invalid_hierarchy}`）；`all:true` 返回根（若存在）在前、其余含 `KNOWLEDGE.jsonl` 的科目按名称升序分组，附总计。无效 `subject` 走路径校验返回错误；名称合法但不存在返回 `exists:false` 空列表。
- 前端（`KnowledgePage`）：每项操作由存在性决定——`detail_exists` 打开文件视图、`panel_exists` 切科目打开面板、`onAskAi` 创建带 `knowledge:{id,statement}` 的会话并发送 `请解释这个知识点（id=...）：...`；图视图用确定性斥力布局（`KnowledgeGraph.layoutGraph`），悬空链接为 ghost 节点。

### 4.5 子代理

```mermaid
sequenceDiagram
  participant PT as 父 agent run
  participant SM as SubagentManager
  participant PD as pi-durable
  participant CH as 子会话
  participant RS as ResourceStore
  participant UI as SSE

  PT->>SM: task {prompt, name?, context_files?, grants?, wait?, model?, max_steps?}
  SM->>SM: 深度校验 depth+1 ≤ maxDepth(默认3)<br/>并发检查 ≤ maxConcurrent(默认4) 否则排队
  SM->>SM: context_files 经 host.fsRead(committed) 拼入 child_prompt<br/>grants 校验 lease 活跃
  SM->>PD: api.commit: tx.createTask(SubagentAnchorTask,{ownership:{kind:'conversation'},conversationId,background:true})<br/>tx.createConversation({ownership:{kind:'task',taskId:anchor}})，configure({maxTurns,thinkingLevel,model?})
  SM->>RS: transferGrant(lease_id → subagent_id)（压栈）
  SM->>UI: subagent.status queued/running
  SM->>CH: submit({type:'input', content: child_prompt, requestId:'subagent:<id>'})
  CH->>PD: 子代理自身 run（使用同一工具集，writer=subagent_id）
  CH-->>SM: submission.wait → done/aborted/...
  SM->>CH: 读取最终 assistant 文本与 UsageDoc
  SM->>RS: releaseSubagent(subagent_id)（归还授予租约/释放自持租约）
  SM->>PD: harness.abortTask(anchor_task_id)
  SM->>UI: subagent.status completed/failed/cancelled
  SM-->>PT: wait=true 返回 {subagent_id,status,result,usage} 或错误；wait=false 立即返回 id
```

- 通用子代理无固定角色；不继承父消息历史，只通过 `prompt`、`context_files`（committed 内容追加到子提示）与 `grants` 传上下文。
- 结果：完成时从子会话末条 assistant 条目/上下文读取文本，附 `UsageDoc` 快照；失败/取消以 `{ok:false, error, subagent_id, ...}` 作为工具结果（`isError:true`），不废掉父 run（`wait:false` 时父用 `task_wait`/`task_status` 汇聚）。
- 取消级联：`task_cancel`/`run.cancel`/会话重置删除 → 收集 `parent_subagent_id` 子树逐个取消（queued 直接移除；running `abortTask` 并等结束）；取消时 `releaseGrantsOnCleanup=true` 释放授予租约；`shutdown` 取消全部。
- 状态仅推 `subagent.status {subagent_id, parent_run_id, name, status, last_event?}`（聊天路径附加 `conversation_id`/`subject`），不推子会话的 run/message/tool 事件流。
- `subagent_id → {anchor,conversation}` 映射仅存内存；持久化中的子会话仍在当前工作区 `.sparkel/sessions/`。`limits.max_subagents`/`max_depth` 可覆盖默认 4/3；`limits.max_subagent_steps` 或单次 `max_steps` 可覆盖默认 50（作为 `maxTurns`）。

### 4.6 其余数据通道

- **外部只读引用（`ref.*` RPC + `ref_list/ref_read` 工具）**：`ref.grant {conversation_id, path}` 校验绝对路径存在、是目录、可读并 realpath，记录 realpath + `dev`/`ino`，授予 `{ref_id:'ref_<ulid>', name, path}`（同会话同 realpath 且目录身份相同才去重；身份变化旧授权失效），写根事件 `system.ref_grant`；`ref.list` 列出该会话授权；`ref.revoke` 删除并写 `system.ref_revoke`。授权仅 `RefStore` 内存按 conversation 隔离，不持久化；`chat.sessions.delete`/`close` 清理；每次访问校验授权根 realpath 与 `dev`/`ino` 未变（被替换为 symlink/其他目录返回 `E_REF_CHANGED`，需重新授权）；`ref_list` 目录最多 500 条，过滤 symlink 逃逸条目；`ref_read` 拒绝绝对路径/`..`/symlink 逃逸，每次 realpath 校验在授权根内；文本 200KB/次、截断落在 UTF-8 字符边界、`offset` 续读（含 NUL 视为二进制拒 `E_REF_UNSUPPORTED`）；图片 ≤10MB，模型不支持视觉返回 `notice:'model_no_vision'`；PDF 抽取上限默认大小 50MB/页数 500/总文本 10MB/超时 30s（环境变量 `SPARKEL_PDF_*` 可覆盖，超限 `E_REF_TOO_LARGE`），缓存 `appdata/ref-extracts/<sha256(realpath)>/`，不写授权目录；不支持类型 `E_REF_UNSUPPORTED`。
- **bash / uv**：`bash` 工具 → `Host.bash` → `BashRunner.run`，`/bin/bash -c`，独立进程组，stdin 关闭，继承 sidecar 进程环境；`cwd` 经工作区路径校验；`timeout_ms` 1000–600000（默认 `bash_timeout_ms`，非法回落 60000）；超时/取消/会话关闭杀进程组（SIGTERM→500ms→SIGKILL）；stdout/stderr 各 200KB 头尾保留并插省略标记；非零退出码为正常结果；启动失败 `E_BASH`。系统提示词与工具描述推荐 `uv run python ...`（不探测本机是否安装 uv/python3）。
- **资料摄入**：`asset.upload {subject?, name, mime, data_base64}`（RPC 体上限 72MB；`limits.upload_max_mb` 默认 50MB）→ `asset_id=ast_<ulid>` 存 `<subject?>/.sparkel/uploads/<id>.<ext>`；`name` 拒绝路径分隔符/控制字符，MIME 经白名单映射（文本/图片/pdf），未知 MIME 拒绝；文本返回前 400 字符预览，图片 `extract_status:'none'`，PDF 用 `pdfjs-dist/legacy` 逐页抽取到 `.sparkel/extracts/<id>/meta.json`+`pNNN.txt`（`ok|partial|no_text`，首 400 字符预览；解析失败删上传文件并报 `E_INVALID_ARG`，大小/页数/总文本/超时超限返回 `E_LIMIT` 并删上传文件，上限与 refs 共用 `pdfLimits()`）；写 `system.upload` 事件。`asset_list`/`asset_read` 经 `queryEvents` 跨当前日志与归档读取上传事件，轮转后仍保留原始 `name`/`mime`；`asset_read` 文本 ≤1MB、图片 ≤10MB、PDF `page_range` 跨度 ≤10 页、单次 PDF 文本 ≤1MB（`assetReadLimits()`，环境变量可覆盖，超限 `E_LIMIT`）；`asset_list`/`asset_read` 见 §3；PDF 缺省返回前 3 页并提示，`no_text` 附 OCR 不支持说明；图片在模型视觉不可用时返回 `notice:'model_no_vision'`。
- **外部资源代理**：`external.fetch {url}`（RPC 与面板 `fetch` 桥共用）→ `fetchExternal`：仅 http/https GET、拒绝 URL 内凭据；主机必须在 `external_allowlist`（精确或 `*.example.com` 通配，通配不匹配根域，默认空即全拒）；`localhost`/`*.localhost`/回环/私网/链路本地/CGNAT/组播及 IPv4-mapped IPv6 一律拒绝（即使写入白名单）；DNS 解析全部地址校验且以解析结果钉住连接；每一跳重定向重新解析校验；最多 5 跳；总超时 10s；响应 ≤5MB；返回 `{status,mime,base64,final_url}`；错误 `E_BAD_URL/E_NOT_ALLOWED/E_TOO_LARGE/E_TIMEOUT/E_FETCH`。
- **配置与密钥**：`config.json`（设备全局，`ConfigStore`，原子 `.sparkel-tmp`+rename；键见 §9；`limits` 子键按 `LIMIT_SPECS` 校验整数范围，非法 `config.update` 返回 `E_INVALID_ARG`，读取时按子键回落默认）+ 工作区根 `sparkel.config.json`（同键非密钥子集，`workspace_dir` 仅全局，`api_key` 等密钥字段忽略；`ConfigStore.load()` 按默认←全局←工作区分层合并，`config.update` 缺省写全局、`scope:'workspace'` 写工作区文件）；`secrets.json`（`SecretStore`，mode 0600、目录 0700 原子写，加载时若文件/目录存在则 chmod 收紧，键为 provider id → API Key）；`config.update` 支持 `providers.<id>.api_key` 内联字段并转入 `secrets.set`（不写入 config），`secrets.set {provider, api_key}` 保存非空 key。Provider 解析顺序（`resolveChatSetup`）：`config.providers.<id>.api_key_env` 指定的环境变量 → pi-ai 该 provider 默认认证（读取 `process.env` 的 provider 默认环境变量）→ `secrets.json`；都无则 `E_NO_CREDENTIAL`。`providers.list` 返回 pi-ai 内置 provider/model 目录（过滤空模型列表）。
- **内置技能**：`skill_list {}` / `skill_read {name}` 读 `sidecar/skills/<name>/SKILL.md`（发布时位于 `<resource_dir>/sidecar/skills`）；名称非法 `E_INVALID_ARG`，未知 `E_SKILL_NOT_FOUND`；提示词每轮重新 `listSkills()` 并只列名称+简介（120 字符）。当前内置 `sparkelstudy`；无创建/修改技能入口。

## 5. 存储布局

**工作区（`workspace_dir`，无默认位置，由用户选择/新建）**
```
<workspace>/
  .git/                                 # 宿主 git init（已有仓库复用）；info/exclude 含宿主受管忽略块
  .gitignore                            # 宿主写默认规则（已存在不覆盖）
  sparkel.config.json                   # 工作区级配置（git 跟踪，非密钥字段覆盖设备全局配置）
  AGENTS.md  SOUL.md  preferences.md    # 根文件（AI 维护，用户可改）
  KNOWLEDGE.jsonl                       # 根科目知识点（AI 维护，宿主只读）
  .sparkel/
    meta/<sha256(relpath)>.json         # 根文件资源元数据（git 忽略）
    events.jsonl  events/archive-<ts>-<seq>.jsonl   # 根事件日志与轮转归档（git 忽略）
    uploads/<asset_id>.<ext>            # 根素材原件（git 跟踪）
    extracts/<asset_id>/meta.json, pNNN.txt         # 根素材抽取缓存（git 忽略）
    chat-sessions.json                  # 聊天会话元数据（git 忽略）
    sessions/                           # pi-durable JSONL 会话存储（git 忽略）
  <subject>/                            # 科目目录（顶层任意目录，AI 创建）
    STRUCTURE.md                        # 该科目结构说明（AI 维护）
    KNOWLEDGE.jsonl                     # 科目知识点（AI 维护）
    .sparkel/                           # 同上结构：meta/events/events/archive/uploads/extracts
    ...                                 # 其余全部由 AI 组织（panel *.html、掌握度等）
```
- 默认 `.gitignore`（`DEFAULT_GITIGNORE`）逐条：`**/.sparkel/events.jsonl`、`**/.sparkel/events*.jsonl`、`**/.sparkel/events/`、`**/.sparkel/meta/`、`**/.sparkel/extracts/`、`**/.sparkel/chat-sessions.json`、`**/.sparkel/sessions/`；其余内容文件、`sparkel.config.json` 与 `.sparkel/uploads/` 被跟踪。同一组模式在 `.git/info/exclude` 的受管块中同步（本地生效、不被跟踪，已有仓库/自带 `.gitignore` 的仓库同样忽略内部数据；保留用户内容，幂等更新）。git 仅本地，无自动提交、无远端/推送。
- 资源元数据归属：relpath 含 `/` 时归首段科目 `root/<first>/.sparkel/meta/`，否则根 `.sparkel/meta/`；文件名 `sha256(relpath).json`，内容 `{path, version, updated_at, writing, deleted?}`。
- 事件日志行：`{id:"evt_<ulid>", ts, subject: 科目名|'.', kind, actor:'system'|'user'|'ai', source:'host'|'ai'|'chat'|'panel', payload}`。当前写入的 kind：`system.save`、`system.root_file_edit`、`system.preference_edit`、`system.panel_saved`、`system.upload`、`system.ref_grant`、`system.ref_revoke`、`chat.message`、`panel.state`、`panel.event`、`panel.error`，以及 AI 经 `event_append` 写入的任意 kind（actor/source 固定 `ai`）。
- 轮转：`appendEvent` 追加前若当前 `events.jsonl` 大小 > `events_max_bytes`（默认 2,000,000）则把当前文件重命名为 `.sparkel/events/archive-<ISO 安全时间戳>-<seq>.jsonl`，随后新建当前日志；追加经父路径/目标 symlink 校验后以 `O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW` + fstat 直接写入（O(1)，不全量重写）；`queryEvents` 读全部归档（按 ts/seq 排序）+ 当前日志，事件 ID 为同毫秒单调 ULID（同一毫秒递增加数字典序），`since_id` 按追加顺序定位，过滤后倒序（最新在前）分页。`panels.bridge` 的 `panel.state`/`panel.event`/`panel.error` 经 `host.appendHostEvent` → `appendEvent` 走同一轮转/归档与 `events_max_bytes` 字节上限。

**appdata（`SPARKEL_APPDATA` 或 `~/.local/share/com.sparkelstudy.app`）**
```
config.json          # 设备全局配置（原子写；分层配置中的 global 层）
secrets.json         # provider → API Key（0600；仅设备全局，不写入仓库）
ref-extracts/<sha256(realpath)>/{meta.json,pNNN.txt}   # 外部引用 PDF 抽取缓存
# 聊天会话（chat-sessions.json、sessions/）已在工作区 <workspace>/.sparkel/ 下；
# 旧版 appdata 中的同名文件不再读取，保留不动。
```
当前代码不创建 `logs/sidecar.log`（sidecar stderr 继承到 Rust 进程终端）。`workspace_dir` 指向目录失效时 `Host.init` 不加载工作区（`workspace.get` 返回未配置状态）。

## 6. 并发与状态模型

- 单 sidecar 进程是唯一写入者（单 sidecar 可服务一个窗口/一个 Tauri 实例）；所有持久状态变更在 Node 主线程同步/异步串行；`ConfigStore`/meta/事件 append 使用同步文件 API。
- 会话运行：每个 conversation 独立状态（`states` Map 以规范化 String key 存储：`busy`、`currentRunId`、watch、normalizer、pending 缓冲、`startWaiter`）；同一 conversation 并发 `chat.run` 或存在恢复中的 `currentRunId` 返回 `E_CONFLICT`，不同 conversation 可并行；每个 conversation 有独立 watch 与归一化 `seq`。恢复 live run 的 `run.started` 置 `busy=true`/`currentRunId`，`chat.history.active_run` 与 `chat.sessions.list` 的 `active_run_id` 在重启后仍非空；`run.ended` 清理 busy/currentRunId 并仅 reject 未完成的 start waiter（不当作新 run 启动）。`run.cancel` 按 `run_id` 定位；取消触发审批拒绝、run abort、子代理级联取消、结束事件后 `releaseByOwner(run_id)`。
- 锁与队列：路径租约互斥 + FIFO 等待队列（同一路径按申请顺序唤醒）；同一 `(writer,path)` 写事务另按操作队列串行并用租约 pin/引用计数延迟 manual release；git 操作经 `GitService.queue` 全局串行且队内校验 writer epoch；子代理并发上限 4（排队）+ 嵌套深度 3；bash 进程组独立并可被 abort/关闭杀死；`approvals` 挂起表在内存中，超时 120s。
- 内存态（sidecar 重启即失）：面板草稿/最近 state、待处理截图、桥事件缓冲 200 条、`RefStore` 授权、`ApprovalGate` 待决项、子代理映射、活跃租约（启动 `initCleanup` 清 meta.writing 并重命名孤立宿主临时文件；`.sparkel-tmp` 归宿主清理，用户合法 `.tmp` 不改名不清理）。
- 恢复：`Harness.open` + `harness.resume()` 恢复未完成 run；新附着 conversation 时 `normalizer.attach(watch.value)` 以当前 live 视图重建进行中 run/partial/工具状态，恢复的 `run.started` 置 `busy=true`/`currentRunId`，`chat.history.active_run`/`chat.sessions.list.active_run_id` 非空且 `chat.run` 返回 `E_CONFLICT`；`run.ended` 正常复位后才允许下一次 run。`history` 仅源自持久条目（最后 `pi.reset` 之后），返回 `active_run` 供前端附着运行中的 run；SSE `run.started` 与 `E_CONFLICT data.run_id` 也可触发前端附着。
- SSE 语义：`/events` 无事件历史/重放，连接建立只发 `hello`（`seq:1`）；断线期间事件不重发而丢失，前端 `readSidecarSse`（fetch 流 + Authorization 头）每 1s 重连；重连成功后 ChatPage 拉取 `chat.sessions.list`，以 `active_run_id` 对账所有已加载线程（当前会话与后台运行线程）：服务端仍有活动 run 则附着，服务端 active run 为空而本地仍 running/有 activeRunId 时逐个 `chat.history` 对账，清 running 状态与停止按钮并用历史 messages 重建/补全断线期间完成的 assistant 回复；前端切换会话/面板时通过 RPC（`chat.history`、`panel_list`/`panel_render`）恢复状态；截图请求要求至少有一个在线 SSE 客户端（否则记录 `no_client` 并回退 state）；`retry: 60000` 仅由 HTTP 响应头首行 `retry:` 提示，无心跳注释帧。

## 7. 安全与信任边界

| 面 | 当前实现（事实） | 已知限制/风险（当前状态） |
|---|---|---|
| sidecar HTTP | 监听 `127.0.0.1` 随机端口；32 字节随机 token；除 `OPTIONS` 外所有路由（含 `/health`、`/events`、`/poc/*`）校验 token，仅接受头 `Authorization: Bearer` / `x-sparkel-token`（拒绝 query token），SHA-256 + `timingSafeEqual`；`OPTIONS` 204（同样限源） | CORS 仅对允许应用源/本地测试源（本地测试源仅 `http://localhost\|127.0.0.1\|[::1]` 任意端口；`https` 仅显式白名单 `tauri.localhost`）回显 `Access-Control-Allow-Origin` + `Vary: Origin`，其它 `Origin` 403；无 Origin（本地测试脚本）可用；token 只存于前端内存与请求头；`/poc/*` 仅在 `SPARKEL_RELEASE=1` 关闭（dev/测试仍启用） |
| 主窗口 WebView | `tauri.conf.json` 中 `security.csp = null`（已知风险接受项；`docs/design.md` §12.1 记录原因与补偿控制）；`onNewWindow` 仅放行 `http://*`/`https://*`（`allowDefault`）；capability 仅 `core:default`、`dialog:default` | 主窗口无 CSP：面板 srcdoc 继承父 CSP，严格策略会阻断面板内联脚本/样式，宽松 `unsafe-inline` 又削弱主窗口保护且需实测 dev HMR/Tauri 注入；补偿：面板 sandbox+自身 CSP、桥 nonce/导航锁定、Markdown 转义与图片本地化、仅本机 sidecar+仅头鉴权；残余风险：主窗口 DOM XSS 可读前端内存 token；Tauri 命令 `write_results`/`save_screenshot` 固定写入编译期项目根的 `verification/` |
| 面板 iframe | `sandbox="allow-scripts"`（无 same-origin、无 top-navigation、无表单等）；文档最前注入 CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`（不依赖 `<head>` 正则，假 `<head>` 注释不影响）；不能直接访问 sidecar 或 Tauri；网络仅经 `fetch` 桥 → RPC `external.fetch`；前端校验 `event.source`、每次 render 随机 `nonce` 与导航状态；桥脚本在面板代码前发 `boot` 转移私有 `MessagePort` 并注册 `beforeunload`/`pagehide` 导航监听 `navigating`；特权桥消息双向只经该端口，宿主→iframe 消息不带 nonce | srcdoc 为 opaque origin，无 origin 绑定但绑定一次性 boot 能力（私有端口）；iframe 可自行导航到其他页面，端口绑定即原文档证明，`ready` 可早于宿主 iframe 首次 `load`；宿主收到 `navigating` 或同一文档首次 load 后的任意额外 load 即置导航失效、关闭端口、禁用桥、清空队列/拒收消息/不向新文档发送在途回复/取消在途捕获并提示重载；外域页面即使读到 srcdoc 中的 nonce，因 boot 仅接受一次且不持有端口，窗口伪造的 `ready/fetch/state/event` 一律被拒（导航前已发出的捕获 id/fetch reply 无敏感凭据）；面板同文档脚本可读自身 nonce/`window.ss`（同上下文固有），导航通知为尽力而为（丢通知时端口随文档销毁，外域无法 boot）；`panel.state/event/error` payload 限制 ≤16KB 且限流 50/s；rasterizer 可读取渲染 DOM 内容 |
| 路径边界 | `resolveWorkspacePath` 拒绝绝对路径/NUL/`..` 逃出/`.git`/默认 `.sparkel`；realpath 校验目标或最近存在祖先并在 realpath 后重查 `.git`/`.sparkel` 段（防 symlink 别名）；`fs_write`/`fs_edit`/`fs_delete` 路径解析阶段即拒绝任一路径段为 symlink（`E_PATH_OUTSIDE`，不先写后报 meta 错）；`panel_edit`/`panel_save` 同样启用 `rejectSymlinkDirs`，`panel_save` 写前另以 `assertInternalPath` 校验 meta 路径；`fs_delete` 用 `lstat` 拒符号链接；`fs_read` 以 `O_NOFOLLOW` 打开不跟随 symlink；`fs_grep`/`fs_list` 对 symlink 条目校验 realpath 在工作区且非隐藏目录，否则跳过；`fs_write`/`panel_save` 临时文件 `<abs>.<随机>.sparkel-tmp`（`O_CREAT\|O_EXCL\|O_NOFOLLOW`）；宿主内部路径（`.sparkel`/`.gitignore`/uploads/extracts/events/meta）经 `assertInternalPath` 逐段 lstat/realpath 拒绝 symlink，内部写用原子临时文件；appdata 固定文件/子目录（`config.json`/`secrets.json`/`chat-sessions.json`/`sessions/`/`ref-extracts/`）复用同一安全内部路径 helper（逐段拒 symlink、随机 `.sparkel-tmp` 原子写）；提示词/知识点/面板读取先做 symlink containment + 有界读（prompt `maxFileChars×4`、knowledge 8MB、panel 2MB、fs_edit 8MB）；`user_read` 图片 ≤10MB；`fs_grep` 单文件 >2MB 跳过；`git`、`bash.cwd` 复用校验 | `panel_list` 仅按目录扫描不做 realpath；`user_read` 文本仍按 256KB 截断（非文本判定只读头部样本）；`fs_edit` 超过 8MB 拒绝而非分块编辑；`fs_grep` 对截断/超大文件跳过而非分块搜索 |
| 资源租约 | 按路径独占写租约（owner=`writer`）+ 心跳 + 60s TTL + FIFO；主 run/用户写入自动 acquire/release；子代理写入要求已持租约（`E_CONFLICT`）；`res_renew`/`res_release`/`res_status` 强制非空 writer，renew/release 校验 owner（`E_CONFLICT`），`res_status` 仅列自己租约且 path 形态仅显示自己 writer 的 `writing`（他人持有时 `null`、不返回 `lease_id`）；租约管理 RPC 不暴露为公开方法（仅 AI 工具/宿主内部）；`releaseSubagent`/`releaseByOwner` 记录 endedOwners 并清理 grant_stack，心跳跳过已结束 owner；同 `(writer,path)` 事务串行 + pin/引用计数，事务中 manual release 延迟；`transferGrant` 校验 `from` 后压栈归还，已结束 owner 的 grant 直接释放不回转；子代理 `grants` 校验父持有 lease；工具 writer 绑定稳定 run id/`subagent_id`；旧 epoch 写入 `E_CONFLICT` | RPC 直调 `fs_write` 等可传 `writer` 影响事件 actor；`res_lock` 未带 writer 默认 `ai`；`res_status {path}` 仅显示调用者 writer 自己的 writing（他人持有为 null）；AI 工具继续自动注入 writer |
| 审批门 | AI 工具 `fs_delete`（且 `confirm_high_risk !== false`）在 chat 与 POC 会话均挂起并发 `approval.request`；120s 超时默认拒绝（`SPARKEL_APPROVAL_TIMEOUT_MS` 可覆盖）；run 结束/取消、会话重置/删除、sidecar 关闭拒绝；返回 `E_DENIED` | 覆盖范围仅 `fs_delete`；`bash`、`fs_write`、`fs_edit`、`git_commit`、`external.fetch` 不审批；`approval.request` 广播给所有 SSE 客户端；待决项不持久化；前端直接 `fs_delete` RPC 只靠 UI `window.confirm` |
| bash | `/bin/bash -c`，独立进程组，stdin 关闭，超时/取消杀进程组，输出去向截断 200KB/流 | **非沙箱**：以当前用户身份运行、继承全部环境变量（含 provider 密钥），可访问该用户可访问的一切路径；`cwd` 仅约束工作目录 |
| 外部代理 | 默认 allowlist 空拒绝；精确/通配白名单；完整 128 位解析 IPv6：私网/回环/链路本地/ULA/组播/保留/IPv4-mapped（含十六进制 `::ffff:7f00:1`/`::ffff:a9fe:a9fe`）/IPv4-compatible/NAT64（`64:ff9b::/96`、`64:ff9b:1::/48`）/6to4 内嵌私网拒绝（白名单也拒）；DNS A 与 AAAA 全部解析校验并钉住连接；逐跳重定向复检（≤5 跳）；10s/5MB；仅 http/https GET；拒绝 URL 凭据 | 白名单由用户配置（通配 `*.example.com` 可覆盖整个域）；响应以 base64 存入内存（最大 5MB）；RPC `external.fetch` 只要有 token 即可调用，不限于面板 |
| 外部引用 | 会话内存授权、grant 记录 realpath + `dev`/`ino`、每次访问校验目录身份与 realpath 在授权根内（变更 `E_REF_CHANGED`）；只读（无写工具）；列表过滤 symlink 逃逸；文本按 UTF-8 字符边界分块；PDF 大小/页数/文本/超时上限；缓存写 appdata 不写授权目录 | 重启即失；授权本身不持久化；`ref.list`/`ref.grant` RPC 可被任何持有 token 的客户端调用（无会话归属鉴权）；`ref.grant` 接受 `~` 展开路径；`dev`/`ino` 校验对同一文件系统重命名回原路径的极端情况仍以 inode 为准 |
| 密钥与配置 | `secrets.json` 0600、appdata 目录 0700（随机 `.sparkel-tmp` + `O_EXCL|O_NOFOLLOW` + fsync + rename，安全内部路径逐段拒 symlink，加载时若存在则经 `O_NOFOLLOW` fd fchmod 收紧权限）；`config.update` 接收内联 `api_key` 转存 secrets（任何 scope 都不写入仓库）；`limits` 子键整数范围校验；分层配置 `global`/`workspace` scope 校验；日志不写凭据（`SPARKEL_DEBUG` 仅上报 report kind） | `secrets.json` 明文存盘（依赖文件权限）；`config.json` 0644；环境变量优先于 `secrets.json`；`sparkel.config.json` 随仓库被 git 跟踪（只允许非密钥键，`workspace_dir`/`api_key` 被忽略）；`config.update` 不做 provider/model 存在性校验（到 `chat.run` 才报 `E_CONFIG`） |
| 数据与工作区 | `.git` 对 UI 与工具均隐藏/拒绝；`.sparkel` 对工具禁止、UI 只读；资源元数据/事件/抽取缓存/聊天会话存储（`chat-sessions.json`、`sessions/`）在 `.sparkel` 且 git 忽略（新建仓库默认 `.gitignore`；已有仓库经 `.git/info/exclude` 受管块）；上传原件、内容文件与 `sparkel.config.json` 跟踪；内嵌临时文件统一后缀 `.sparkel-tmp`（`O_EXCL|O_NOFOLLOW`），启动清理只重命名遗留 `.sparkel-tmp`，用户 `.tmp` 不动 | `.sparkel` 内 `events.jsonl`/`meta`/`extracts` 仍可被用户终端或 AI `bash` 直接读写（bash 绕过路径边界）；`fs_write` 可覆盖根文件/任意工作区文件（高危确认不覆盖） |

## 8. 扩展点与开发指南

| 要加的能力 | 落点 |
|---|---|
| 新 AI 工具 | 在 `sidecar/pi-adapter/tools.mjs` 用 `defineTool`（或 `makeHostTool`）定义 schema 与 `host.<method>`；在 `sidecar/host/workspace.mjs` 实现方法；只读工具加 `replay:'safe'`；需要审批在工具 `execute` 中调用 `approvals.request`；子代理工具在 `subagents.mjs` 的 `createSubagentTools` 增加并在 `chat-session.mjs` 的 `tools.push(...)` 注册（POC 路径同理 `poc-session.mjs`） |
| 新 RPC | 在 `sidecar/server.mjs` 的 `RPC_METHODS` 加映射；`Host` 暴露方法；前端 `src/sidecar-rpc.ts` 的 `rpc<T>()` 调用；错误经 `fail(code,message,data)` 抛 `AppError` |
| 新 provider / 模型 | pi-ai 内置目录由 `sidecar/pi-adapter/providers.mjs` 暴露；认证解析与 `base_url` 包装在 `chat-provider.mjs` 的 `resolveChatSetup`；`provider.mjs` 的 `PROVIDERS`/`PROVIDER_FACTORY` 仅用于 POC/faux 测试路径；不要在 `host/` 或 `src/` 直接导入 `@earendil-works/*` |
| 新内置技能 | 新建 `sidecar/skills/<name>/SKILL.md`（frontmatter `name` 与目录一致、`description` 非空）；`listSkills` 每轮重新读取；无需改代码，staging 自动复制 `skills/` |
| 新配置字段 | `host/config.mjs` `defaultConfig()` + `applyConfigLayer`/`applyConfigPatch` 校验/回落 + `ConfigStore.update()` 校验（同时考虑 workspace 层：非密钥键可入 `sparkel.config.json`，`workspace_dir` 仅全局）；写默认值避免旧配置缺失；`SettingsModal.tsx` 加控件（若需要 UI）；注意 `limits` 为浅合并、消费者自行校验 |
| 面板 helper / 桥消息 | 修改 `host/panel-template.mjs` 的 `BRIDGE_SCRIPT`（`window.sparkel.*`/`window.ss.*` 与消息分支）；新消息类型若需转发，更新 `BRIDGE_TYPES`（`host/panels.mjs`，仅可落盘类型）与 `PanelWorkspace.tsx` 的 `handleBridgeMessage`；新 RPC 由 `PanelWorkspace` 转发；面板相关工具描述同步 `tools.mjs` |
| 新事件类型 | `EventNormalizer`（`poc-session.mjs`）发出 → `chat-session.mjs` `handleNormalized` 补 `conversation_id`/`subject` → `server.mjs` 广播 → `ChatPage.tsx` `applyEvent`；面板事件经 `PanelHost.broadcast`；持久化字段在 `host/events.mjs` |
| 新宿主服务 | 在 `sidecar/host/` 新增模块并由 `workspace.mjs` 的 `Host` 组合与转发；路径访问统一用 `paths.mjs`，写入统一走 `ResourceStore`/`writeWithLease`，事件统一走 `appendHostEvent` |

**开发与构建命令**
- 环境：Node ≥22.19、Rust 1.95 + cargo（不要删 `src-tauri/Cargo.lock`）、Linux 需 webkit2gtk 4.1、libsoup 3、GTK 3、Cairo、pkg-config、C 编译工具；可选 `/bin/bash`、`uv` + Python 3（供 AI 使用）。
- `npm ci`；`npm run tauri dev`（先 `scripts/stage-sidecar.mjs`，再 Vite 1420 + Rust 启动 sidecar）；`npm run build`（`tsc --noEmit && vite build`）；`npm run tauri build`（先 `npm run build && node scripts/stage-sidecar.mjs`）；产物在 `src-tauri/target/release/bundle/`。
- 自检：`VITE_AUTOCLOSE=1 npm run tauri dev` 或 URL `?verify=1` 进入 `VerifyApp`，写 `verification/results.json` 与 `verification/panel-screenshot.png`（仅 Tauri 内写入；`verification/` 已加入 `.gitignore`，本地生成不进版本库），完成后自动 `close_app`。

**测试结构（`npm test`）**
- 顺序：`npm run build` → `node sidecar/poc1-test.mjs` → `node sidecar/poc2-test.mjs` → `node sidecar/poc3-test.mjs` → `node sidecar/poc4-test.mjs` → `node sidecar/poc5-test.mjs` → `mvp1-test.mjs` → `external-test.mjs` → `server-hardening-test.mjs` → `risk-confirm-test.mjs` → `knowledge-test.mjs` → `knowledge-e2e-test.mjs` → `ref-read-test.mjs` → `host-hardening-test.mjs` → `bash-test.mjs` → `skill-test.mjs` → `thinking-test.mjs` → `thinking-e2e-test.mjs` → `panel-canvas-e2e-test.mjs` → `session-names-test.mjs` → `session-names-e2e-test.mjs` → `runtime-chat-test.mjs` → `runtime-chat-e2e-test.mjs` → `r3-hardening-test.mjs` → `r4-runtime-test.mjs` → `subject-create-test.mjs` → `workspace-clone-test.mjs` → `state-in-repo-test.mjs` → `git-exclude-test.mjs`；任一步失败非零退出。
- 全部默认使用 `faux`/mock provider，不依赖外部 API；`mvp1-test.mjs` 的真实 DeepSeek 对话需显式 `MVP1_REAL_DEEPSEEK=1` 且存在 `DEEPSEEK_API_KEY`，否则输出 SKIP 且不计为通过。测试以 `SPARKEL_APPDATA` 指向临时目录启动 sidecar（部分测试用 `SPARKEL_LEASE_TTL_MS`/`SPARKEL_LEASE_HEARTBEAT_MS`/`SPARKEL_WRITE_DELAY_MS` 缩短时序）；`bash-test.mjs` 缺 `uv` 时将该两项输出 SKIP 并计入汇总 skipped（不失败），进程残留检查优先扫描 `/proc`（无 `/proc` 才回退 `pgrep`，二者不可用时报错而非静默通过）；全部测试的临时目录在 finally 清理（`BASH_KEEP=1`/`MVP1_KEEP=1`/`KNOWLEDGE_E2E_KEEP=1`/`THINKING_E2E_KEEP=1`/`PANEL_CANVAS_E2E_KEEP=1`/`SESSION_NAMES_E2E_KEEP=1`/`RUNTIME_CHAT_E2E_KEEP=1` 可保留调试）。
- 端到端脚本（`knowledge-e2e`、`thinking-e2e`、`panel-canvas-e2e`、`session-names-e2e`、`runtime-chat-e2e`）需要 headless Chromium：默认 `/usr/bin/google-chrome-stable`，可用 `CHROME_BIN` 覆盖；驱动 `dist/` 构建产物与真实 sidecar。`verify.ts` 自检输出写入本地 `verification/`（非 `npm test` 的一部分；`.gitignore` 忽略，不入版本库）。

## 9. 配置与容量限制

**`config.json` 键（`defaultConfig()` / `ConfigStore`）** — 生效配置 = 内置默认 ← 设备全局 appdata `config.json` ← 工作区根 `sparkel.config.json`；工作区层仅接受下表除 `schema_version`/`workspace_dir` 外的非密钥键（`providers.<id>.api_key` 等密钥字段被忽略），缺失或非法 JSON 视为空层，单键非法值回落下一层。`config.get` 返回合并结果；`config.update` 缺省写全局，传 `scope:'workspace'` 写/合并工作区根文件（`workspace_dir` 不可写入）。

| 键 | 默认/范围 | 含义与实现约束 |
|---|---|---|
| `schema_version` | `1` | 配置结构版本；`update` 保留 |
| `provider` / `model` | `null` | 必须非空字符串才可运行；`chat.run` 解析失败报 `E_CONFIG` |
| `providers.<id>` | `{}` | `{base_url?, api_key_env?}`（合并语义，值可置空删除）；`config.update` 也接受内联 `api_key` 并转存 `secrets.json` |
| `workspace_dir` | `null` | 仅由 `workspace.use` 写入；`config.update` 保留原值 |
| `theme` | `"mocha"`（或 `"latte"`） | 非法值 `E_INVALID_ARG` |
| `font_size` | `16`（12–22） | 前端设为 CSS `--font-size-base` |
| `thinking_level` | `"medium"` | 允许 `off, minimal, low, medium, high, xhigh, max`；非法 `E_INVALID_ARG`，持久化非法值读取回落 `medium` |
| `confirm_high_risk` | `true` | 布尔；仅控制 AI `fs_delete` 审批 |
| `prompt_max_file_chars` | `16000`（1000–200000） | 提示词注入单个根文件/STRUCTURE.md 的截断上限 |
| `events_max_bytes` | `2000000`（1–1,000,000,000） | `appendEvent` 轮转阈值 |
| `external_allowlist` | `[]` | 字符串数组，主机名或 `*.domain`，≤253 字符、小写去重；更新校验非法 `E_INVALID_ARG`，读取时 `sanitizeAllowlist` 非法整体回 `[]` |
| `bash_timeout_ms` | `60000`（1000–600000） | `bash` 工具默认超时 |
| `limits.max_subagents` | `4`（1–32） | 子代理并发上限，超出排队；`config.update` 校验整数范围 |
| `limits.max_depth` | `3`（1–10） | 子代理嵌套深度上限；`config.update` 校验整数范围 |
| `limits.max_subagent_steps` | 未写入默认（1–500） | 正整数时作为子代理默认 `maxTurns`，否则 50；单次 `task.max_steps` 覆盖；写入时校验整数范围 |
| `limits.lease_wait_ms` | `30000`（0–600000） | 未传 `wait_ms` 的 `res_lock`/`fs_write`/`fs_edit` 等默认等待毫秒数（`config.mjs` 导出 `LIMIT_SPECS`/`normalizeLimits` 校验；`Host` 建 `ResourceStore` 时把 `limits.lease_wait_ms` 作为 `defaultWaitMs` 传入，非法/缺失回落 30000） |
| `limits.tool_output_max` | `65536`（256–10000000） | 工具输出上限预留配置（当前由各工具及 harness `outputLimits` 决定） |
| `limits.upload_max_mb` | `50`（1–1024） | `asset.upload` 大小上限（MB） |

`config.update` 对 `limits` 逐子键校验整数范围（已知子键非法类型/范围/非整数返回 `E_INVALID_ARG`，未列出的未知子键原样透传），合法子键浅合并；读取配置时 `normalizeLimits` 对每个已知子键校验，非法/缺失回落各自默认（其余合法子键与未知键保留）；`providers` 条目修改逐字段合并并校验非空字符串；读取配置时对 `font_size`/`thinking_level`/`prompt_max_file_chars`/`events_max_bytes`/`confirm_high_risk`/`bash_timeout_ms`/`external_allowlist` 做回落/清洗，其他未知键原样保留。工作区层按同样规则校验但非法键忽略并保留下一层值；`workspace` scope 的 `config.update` 只写 patch 涉及的键（原有工作区层键保留并清理 `api_key`/`workspace_dir`）。

**环境变量（代码读取点）**：`SPARKEL_APPDATA`（appdata）、`SPARKEL_CLONE_TIMEOUT_MS`（`workspace.clone` 超时，默认 120000）、`SPARKEL_LEASE_TTL_MS`（默认 60000）、`SPARKEL_LEASE_HEARTBEAT_MS`（默认 `min(10000, ttl/3)`，可设 0 关闭心跳）、`SPARKEL_WRITE_DELAY_MS`（测试注入写入延迟）、`SPARKEL_CAPTURE_TIMEOUT_MS`（≤3000）、`SPARKEL_APPROVAL_TIMEOUT_MS`（默认 120000）、`SPARKEL_RELEASE`（`1` 时关闭 `/poc/*`；Rust release 启动 sidecar 时注入）、`SPARKEL_TEST_RPC_HOOKS`（仅测试显式设为 `1` 时在非 release 模式挂载租约 RPC 钩子）、`SPARKEL_PDF_MAX_BYTES`/`SPARKEL_PDF_MAX_PAGES`/`SPARKEL_PDF_MAX_TEXT_BYTES`/`SPARKEL_PDF_EXTRACT_TIMEOUT_MS`（PDF 上限，默认 50MB/500 页/10MB/30000ms）、`SPARKEL_ASSET_TEXT_MAX_BYTES`/`SPARKEL_ASSET_IMAGE_MAX_BYTES`/`SPARKEL_ASSET_PDF_PAGE_RANGE_MAX`/`SPARKEL_ASSET_PDF_TEXT_MAX_BYTES`（asset_read 上限，默认 1MB/10MB/10 页/1MB）、`SPARKEL_DEBUG`（chat 报告日志）、`VITE_SIDECAR_PORT`/`VITE_SIDECAR_TOKEN`（dev 浏览器）、`VITE_AUTOCLOSE`、`CHROME_BIN`（e2e）、`POC_PROVIDER`/`POC_MODEL`/`POC_CONFIG`/`POC_DATA_DIR`/`POC_MOCK_TPS`（POC 测试路径）、provider 环境变量（如 `DEEPSEEK_API_KEY`）与 `config.providers.<id>.api_key_env` 指定变量、`MVP1_TRACE`（测试追踪）。

**内置容量/超时上限（代码常量）**

| 项 | 限制 |
|---|---|
| 文件读取 | `fs_read` 默认 256KB（`READ_LIMIT_BYTES`；`range` ≤8MB，按 fd 只读请求区间，不读整文件）；`user_read` 256KB 文本截断、图片 ≤10MB（超限 `E_LIMIT`）；`fs_grep` 默认 50 条（最大 1000）、单文件 >2MB 跳过并计 `skipped_large` |
| 面板截图 | 仅 iframe rasterizer；宽 ≤1280、PNG base64 ≤2MB、总超时默认/最大 3000ms；可选 `view`（x/y 绝对值 ≤ 1e9、`0 < scale ≤ 1000`）与 `diagnostics`（`element_count ≤ 1e6`、`text_length ≤ 1e9`、`non_background_ratio ∈ [0,1]`），非法/缺失忽略；无隐藏档位/Rust 截图窗口 |
| 面板桥 | payload JSON ≤16KB；每面板 50 次/秒（滑动 1s 窗口）；`bridgeLog` 保留 200 条；`state/event/error` 经 `appendEvent` 轮转，反馈到 `events_max_bytes`；`ready`/首次 load 前消息队列 ≤64 条 |
| 面板草稿/桥 | 草稿仅在内存；桥事件缓冲 200 条；`panel_edit`/`fs_edit` 的 `str_replace` 必须唯一匹配 |
| 事件 | 查询 `limit` 1–1000（默认 100）、`offset ≥0`；单日志轮转阈值 `events_max_bytes`（默认 2MB） |
| git | `git_diff` 输出前 64KB（`truncated`）；`git_log` `limit` 1–500（默认 20）；git 命令 `maxBuffer` 默认 10MB（diff 32MB） |
| bash | 超时 1000–600000ms；每流输出 200KB 头尾各半；超时后 500ms 强杀；harness 输出限制 1MB/100000 行 |
| 素材 | `upload_max_mb` 默认 50MB；RPC 请求体默认 60MB（`asset.upload` 72MB）；PDF 预览 400 字符、`asset_read` 缺省前 3 页；文本预览 400 字符；PDF 上传/抽取上限默认 50MB/500 页/10MB 文本/30s 超时（超限 `E_LIMIT` 并删上传文件）；`asset_read` 文本 ≤1MB、图片 ≤10MB、PDF `page_range` 跨度 ≤10 页、单次文本 ≤1MB（超限 `E_LIMIT`） |
| 外部引用 | 文本 200KB/次（UTF-8 字符边界分块，`offset` 续读）；图片 ≤10MB；目录列表 500 条；PDF 每页输出截断 200KB；PDF 抽取上限默认 50MB/500 页/10MB 文本/30s 超时（超限 `E_REF_TOO_LARGE`） |
| 外部代理 | 白名单主机 ≤253 字符；重定向 ≤5 跳；总超时 10s；响应 ≤5MB |
| 会话/子代理 | 会话标题 ≤80 字符；`chat.message` 摘要 ≤200 字符；`run.started` 等待 15s；子代理并发 4、深度 3、步数 50；审批超时默认 120s |
| 提示词 | `prompt_max_file_chars` 默认 16000；技能简介截断 120 字符 |
| Markdown 图片/Mermaid | 工作区相对图片经 `user_read` 读取（宿主先 stat 检查图片 ≤10MB 再读取，超限返回 `E_LIMIT`；前端 Markdown 侧 ≤12MB 检查保留但通常先被宿主拦截）；远程/协议相对图片不加载；Mermaid 流式期间仅显示源码，完成后渲染 |

## 10. 已知限制与不在范围

- **平台**：仅 Linux x64 验证（`stage-sidecar.mjs` 识别 linux-arm64 目标但未验证）；macOS/Windows 的 WebView、打包未验证。
- **截图**：仅 iframe rasterizer（截当前平移/缩放视口，不覆盖阴影/滤镜/3D 变换/SVG/异步图片）+ `state` JSON 回落；rasterizer 结果附带 `view` 相机与 `diagnostics` 空白检测元数据（缺失/非法字段忽略）；隐藏 WebView 路径已移除（无平台原生截图）。
- **无代码沙箱**：`bash` 以当前用户非沙箱运行、继承环境变量；`cwd` 仅约束工作目录；路径边界/审批门只覆盖宿主工具，不约束 `bash` 内命令。
- **审批门范围**：仅 AI `fs_delete`；覆盖/写入/编辑/提交/bash 均无交互确认；RPC 直调 `fs_delete` 仅 UI 确认。
- **持久化与内存态**：面板草稿、面板最近 state、外部引用授权、审批待决项、子代理 `subagent_id` 映射、租约均只在 sidecar 内存；sidecar 退出/崩溃即失（子会话仍保留在 durable 存储中）。SSE 无事件重放（断线期间事件不重发）；客户端 1s 重连后以 `chat.sessions.list`/`chat.history` 做状态对账（见 §6）；`/events` 无心跳注释。
- **审批/引用/租约已知边界**：`ref.grant` 可被任意持 token 客户端为任意 conversation_id 授权；测试钩子 `SPARKEL_TEST_RPC_HOOKS=1` 可在非 release 模式重新暴露租约 RPC（仅测试使用）；`/poc/*` 在 dev/测试启用。已修复项：公开 RPC 不再暴露 `res_lock`/`res_renew`/`res_release`/`res_status`（直接 RPC 返回未知方法 `E_INVALID_ARG`）、`res_status` 路径形态仅返回调用者自己 writer（不泄露他人 `writer`/`lease_id`）、`res_renew`/`res_release` 校验 owner（`E_CONFLICT`）、子代理 `grants` 校验父持有 lease、`releaseSubagent` 记录 endedOwners 并清理 grant_stack；appdata 配置/密钥/chat-sessions/ref-extracts 经安全内部路径拒 symlink；`.git/info`/exclude 为 symlink 时 `initRepo` 返回 `E_PATH_OUTSIDE`；事件追加 O(1) 直写；`workspace.use` 先完成 git 初始化再切换状态；`panel_edit` 校验 writer epoch；变更类 `fs_*` 前置拒绝 symlink 目录别名；`panel_bridge` 走统一 `appendEvent`（轮转/字节上限/ULID）、payload ≤16KB、每面板 50 次/秒限流、`panel_path` 校验；`fs_grep`/`fs_list` 对符号链接条目校验 realpath/隐藏目录（不合法跳过）、`fs_read` 不跟随 symlink、临时文件 `.sparkel-tmp` 防劫持、ref 授权根身份绑定。
- **配置缺口**：`limits.tool_output_max` 仅预留（`limits` 子键含 `lease_wait_ms` 已校验并接入 `ResourceStore.defaultWaitMs`；`tool_output_max` 当前由各工具及 harness `outputLimits` 决定）；`schema_version` 无迁移逻辑；前端未提供会话删除/`chat.reset` 的界面入口（重命名界面与 RPC 已存在）；`config.update` 不校验 provider/model 是否存在；旧版 appdata `chat-sessions.json`/`sessions/` 不迁移，切换工作区后旧会话保留在原工作区 `.sparkel/`。
- **能力范围**：无 OCR（扫描版 PDF 不抽取文本，状态 `no_text`）；无多用户/多租户/登录/家长教师角色；无定时/提醒/时间触发；无自动保存（面板仅显式保存）；git 仅本地（不 push、无远端同步），宿主不自动提交；无掌握度历史快照/专用接口（由 AI 以普通文件维护）。
- **依赖风险**：`@earendil-works/pi-durable` 等为精确锁版的 Experimental 依赖，升级需改 `sidecar/pi-adapter/`；当前未调用 `Conversation.compact`，无自动上下文压缩；`@earendil-works/chord` 经 `pi-durable` 传递安装并被适配层直接导入，staging 显式作为闭包根，未在 `package.json` 声明。
- **UI/行为细节**：面板无限画布无触屏手势；`<body>` 的 margin/padding/flex 不再作用于内容（需移入 `#sparkel-world` 或内容）；脚本须把节点 append 到 `#sparkel-world` 或既有元素内，整体替换 `body` 会退化为屏幕固定内容；系统提示词把 `bash、uv、python3` 写为“可用（事实）”但不探测本机是否安装；`MarkdownText` 外链依赖 Tauri `onNewWindow` 配置；主窗口 `csp: null`（已知风险接受项，见 `docs/design.md` §12.1）；`/poc/*` 在 dev/测试启用、`SPARKEL_RELEASE=1` 下关闭；应用不写 `logs/sidecar.log`。
- **测试相关**：端到端测试依赖本机 headless Chromium（`/usr/bin/google-chrome-stable` 或 `CHROME_BIN`）；`mvp1-test.mjs` 的真实 DeepSeek 步骤需显式 `MVP1_REAL_DEEPSEEK=1` 且有 `DEEPSEEK_API_KEY`，否则跳过且不计通过；`bash-test.mjs` 缺 `uv` 时跳过两项并计入 skipped；`verify.ts` 自检页仅用于开发核验，输出写入本地 `verification/`（`.gitignore` 忽略，不进版本库）。
