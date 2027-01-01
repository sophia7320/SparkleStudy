# SparkelStudy

面向单个学习者的 agent-native 学习桌面应用：AI 通过宿主暴露的文件、面板、知识点、bash 等能力，在自组织的工作区里持续学习与教学。

应用由固定的桌面外壳（文件/事件浏览、聊天、知识点、设置、工作区切换）和一个可编程面板工作区组成；工作区内除 `.sparkel/` 与少数固定文件外，结构由 AI 自行决定。详细设计见 [docs/design.md](docs/design.md)，实现架构见 [docs/architecture.md](docs/architecture.md)。

## 特性一览

- **AI 自组织工作区**：根级 `AGENTS.md`、`SOUL.md`、`preferences.md`，各科目 `STRUCTURE.md` 与 `KNOWLEDGE.jsonl`，其余目录结构由 AI 维护；宿主提供通用文件工具（资源租约、原子提交、版本元数据）。
- **多科目 1:N 聊天**：会话命名/重命名/删除/自动命名、思考等级、流式输出、Markdown + KaTeX + 代码高亮 + Mermaid 渲染、会话级只读外部文件夹引用。
- **可编程面板**：沙箱 iframe 内运行 AI 编写的 HTML/CSS/JS，MessagePort 桥、无限画布、显式保存、截图读回；运行时错误/未处理 Promise/`console.error`/CSP 违规自动回传为 `panel.error`（本地限流去重）；外部资源经白名单代理。
- **知识点视图**：只读解析 `KNOWLEDGE.jsonl`，提供树/列表/力导向图视图，知识点可链接至展示页与说明文件。
- **AI 能力**：子代理、资料摄入（文本/图片/PDF 文本抽取）、bash 与 `uv run python`、git 工具、高危操作确认、内置只读技能（`sidecar/skills/<name>/SKILL.md`）。
- **桌面集成**：Tauri 2 壳启动本地 Node sidecar，随机端口 + 仅请求头 token 鉴权，`secrets.json` 0600 存储密钥。
- **从 Git 仓库载入工作区**：在工作区选择器输入 git 仓库地址或本地路径并克隆到空目标文件夹；载入时先中止运行中的 agent 运行、子代理与审批，再安全退出当前学习空间并切换（无需重启）。

## 技术栈

- **桌面壳**：Tauri 2（Rust）
- **前端**：React 19 + Vite + TypeScript
- **sidecar**：Node.js（原生 ESM），HTTP RPC + SSE 事件流
- **AI 内核**：pi（`@earendil-works/pi-ai`、`pi-agent-core`、`pi-durable` 1.12.0 精确锁版），仅在 `sidecar/pi-adapter/` 内导入
- **提供商**：pi-ai 内置注册表（如 DeepSeek），开发/测试另含 `faux` 测试 provider

## 前置要求

- Node.js ≥ 22.19、npm（Tauri CLI 在 devDependencies，无需全局安装）
- Rust 1.95 及 cargo；**不要删除 `src-tauri/Cargo.lock`**
- Linux 桌面开发依赖：webkit2gtk 4.1、libsoup 3、GTK 3、Cairo、`pkg-config`、C 编译工具（Arch：`webkit2gtk-4.1`、`libsoup3`、`gtk3`、`cairo`、`pkgconf`、`base-devel`；Debian/Ubuntu 对应 `libwebkit2gtk-4.1-dev` 等）
- 可选：`/bin/bash`（AI 的 `bash` 工具；缺失时启动命令返回 `E_BASH`）、`uv` + Python 3（推荐用于复杂文件解析与临时依赖）
- 测试额外需要：headless Chromium（默认 `/usr/bin/google-chrome-stable`，可用 `CHROME_BIN` 指定）

## 快速开始

```bash
npm ci
npm run tauri dev
```

`tauri dev` 先执行 `scripts/stage-sidecar.mjs` 准备 sidecar 运行目录，再启动 Vite（`http://localhost:1420`），由 Rust 壳拉起 sidecar。sidecar 监听 `127.0.0.1` 随机端口并输出 `PORT=<n> TOKEN=<hex>`；请求通过 `Authorization: Bearer` 或 `x-sparkel-token` 头鉴权。

### 首次运行

1. 选择已有目录或新建不存在的路径作为工作区（无默认位置；非空目录需确认）。
2. 宿主写入 `config.json`，对非 git 目录执行 `git init`，并写入默认 `.gitignore`（已有则不覆盖）与 `.git/info/exclude` 受管忽略块（内部运行数据始终忽略）。
3. 或在同一选择器的「从 Git 仓库载入」中填写仓库地址/本地路径与目标文件夹，克隆完成后自动切换为当前工作区（会先中止当前运行、子代理与审批）。
4. 打开「设置」选择提供商与模型并填写 API Key，或在环境变量中提供密钥（如 DeepSeek 用 `DEEPSEEK_API_KEY`）。
5. 顶栏「＋ 新建科目」创建科目目录与占位 `STRUCTURE.md`；之后即可在聊天页开始使用。

## 配置

状态分为两层：设备全局目录默认 `~/.local/share/com.sparkelstudy.app/`（可用 `SPARKEL_APPDATA` 覆盖）包含 `config.json`、`secrets.json`（0600）、`ref-extracts/`；学习状态随工作区仓库走，聊天会话位于 `<workspace>/.sparkel/chat-sessions.json` 与 `<workspace>/.sparkel/sessions/`（由默认 `.gitignore` 与 `.git/info/exclude` 受管忽略块忽略，不入库；切换工作区时旧会话随旧工作区关闭并保留在其 `.sparkel/`，不同工作区互不可见；未加载工作区时聊天 RPC 返回 `E_NO_WORKSPACE`）。旧版 appdata 内的 `chat-sessions.json`/`sessions/` 不再读取，原样保留。

`config.json` 主要字段：

| 字段 | 说明 |
| --- | --- |
| `provider` / `model` | 当前提供商与模型 |
| `providers.<id>` | `base_url`、`api_key_env`（自定义密钥环境变量名） |
| `workspace_dir` | 当前工作区路径，未设置时首次启动进入选择界面 |
| `theme` / `font_size` | 界面主题（`mocha`/`latte`）与字号 |
| `thinking_level` | `off` / `minimal` / `low` / `medium`（默认）/ `high` / `xhigh` / `max` |
| `confirm_high_risk` | 默认 `true`；开启时 AI 的 `fs_delete` 需确认 |
| `external_allowlist` | 面板外部资源精确主机名或 `*.example.com`；为空则全部拒绝 |
| `bash_timeout_ms` | bash 默认超时，默认 60000 |
| `prompt_max_file_chars` / `events_max_bytes` | 提示词单文件上限（默认 16000）/ 事件日志轮转阈值（默认 2000000） |
| `limits` | `max_subagents`（4）、`max_depth`（3）、`lease_wait_ms`（30000）、`tool_output_max`（65536）、`upload_max_mb`（50）等 |

配置分层：生效配置按「内置默认 ← 设备全局 `config.json` ← 工作区根 `sparkel.config.json`」合并。`sparkel.config.json` 是仓库内被 git 跟踪的普通文件（用户与 AI 均可编辑），支持与 `config.json` 相同的非密钥键（`provider`、`model`、`providers`、`theme`、`font_size`、`thinking_level`、`confirm_high_risk`、`prompt_max_file_chars`、`events_max_bytes`、`external_allowlist`、`bash_timeout_ms`、`limits` 等）；`workspace_dir` 仅存全局，`api_key`/`secrets.json`/环境变量等密钥始终只从设备侧解析，绝不从仓库配置读取或写入。缺失或非法 JSON 视为空层，单键非法值回落下一层。切换工作区会重新读取生效配置，下一次 `chat.run` 即生效。

`config.update` 缺省写设备全局配置；传 `scope: "workspace"` 会写入/合并工作区根 `sparkel.config.json`（拒绝写入 `workspace_dir`）。设置弹窗只写设备全局配置；项目级配置作为仓库文件编辑。

密钥来源：环境变量优先于 `secrets.json`（设置弹窗保存）；`providers.<id>.api_key_env` 可指定环境变量名，否则使用 pi-ai 提供商默认变量（如 `DEEPSEEK_API_KEY`）。

工作区规则：根级 `AGENTS.md`、`SOUL.md`、`preferences.md` 与各科目 `STRUCTURE.md`、`KNOWLEDGE.jsonl` 由 AI 维护、用户可改；`.sparkel/` 为宿主保留数据（事件、上传原件、抽取缓存、资源元数据），AI 文件工具不可访问。git 仅本地使用。

## 测试与构建

```bash
npm test
```

`npm test` 先执行 `npm run build`（`tsc --noEmit` + `vite build`），再依次运行 `sidecar/*-test.mjs`：宿主与 sidecar 加固、文件/租约/事件、工作区 git 克隆载入、工作区本地会话与分层配置（`state-in-repo-test.mjs`）、内部数据忽略（`git-exclude-test.mjs`）、面板画布与桥安全、文件预览、知识点、会话命名、思考等级、bash、技能等；其中 e2e 用例由 headless Chromium 驱动。无 `uv` 时相关检查标记 skipped；真实 DeepSeek 调用为显式 opt-in（`MVP1_REAL_DEEPSEEK=1` 且存在 `DEEPSEEK_API_KEY`），默认测试不访问外部网络。

开发自检页：`VITE_AUTOCLOSE=1 npm run tauri dev`（或应用 URL 加 `?verify=1`）运行 iframe 沙箱、截图读回、sidecar 连接三项检查，结果写入本地 `verification/results.json` 与 `verification/panel-screenshot.png`（已 `.gitignore`）。

发布构建：

```bash
npm run tauri build
```

构建前会执行 `npm run build` 与 `scripts/stage-sidecar.mjs`，将当前 Node 拷贝为 `externalBin` 并打包 sidecar 源码与生产依赖闭包，同时校验 staged 文件与相对 import 闭包；release 版以 `SPARKEL_RELEASE=1` 启动并关闭 `/poc/*`，不依赖系统 Node。产物位于 `src-tauri/target/release/bundle/`。

## 文档

- [docs/architecture.md](docs/architecture.md)：进程拓扑、模块分解、数据流、存储布局、并发与安全边界
- [docs/design.md](docs/design.md)：范围与非目标、工具面、知识点、面板、子代理、配置与已知风险
- [docs/pi-upgrade.md](docs/pi-upgrade.md)：pi 依赖锁版位置、升级检查单与回滚方式

## 目录结构

```
src/                      React 前端（外壳、面板、聊天、文件/事件、知识点、设置、自检页）
sidecar/
  server.mjs              HTTP RPC 与 SSE 入口（仅头 token 鉴权、CORS 限源）
  external.mjs            外部资源代理（白名单、SSRF 防护、重定向校验）
  host/                   宿主服务（配置/密钥、工作区、文件/租约、面板、事件、知识点、git、bash）
  pi-adapter/             pi 适配层（provider、会话、工具、子代理、审批）
  skills/<name>/SKILL.md  内置只读技能
  *-test.mjs              测试脚本
src-tauri/                Tauri 2 Rust 壳、打包配置与 Cargo.lock
scripts/stage-sidecar.mjs 准备发布用 Node 二进制与 sidecar 依赖闭包
docs/                     架构、设计与 pi 升级文档
```

## 已知限制

- 仅 Linux x64 经过验证；macOS / Windows 的打包与 WebView 行为未验证。
- 主窗口 `security.csp = null` 为已知风险接受项（原因见 [docs/design.md](docs/design.md) §12.1）。
- 截图仅走 iframe rasterizer，不覆盖阴影、滤镜、3D 变换、SVG 与异步加载图片；面板画布不支持触屏手势。
- 面板草稿仅存 sidecar 内存，需显式保存落盘；sidecar 退出后草稿丢失。
- 无 OCR：扫描版 PDF 不抽取文本；外部文件夹引用为会话级临时内存授权，重启即失效。
- 聊天会话随工作区仓库的 `.sparkel/` 保存（新建仓库写默认 `.gitignore`；已有仓库保留其 `.gitignore` 并由 `.git/info/exclude` 受管忽略块忽略内部数据）；不迁移旧版 appdata 会话；`sparkel.config.json` 不参与密钥存储。
- `bash` 工具非沙箱，以当前用户身份执行任意命令；面板运行于无 same-origin、无网络权限的 iframe。
- 单用户、单机；不提供远端/推送同步、多用户或家长/教师角色。
- 知识点 `links` 仅支持同科目引用；`KNOWLEDGE.jsonl` 由 AI 通过文件工具维护，宿主只读。
- 从 Git 仓库载入仅允许 https/http/ssh/git/file 协议，默认 120s 超时；目标文件夹必须不存在或为空，克隆失败时仅清理本次调用新建的目标文件夹。
- `@earendil-works/pi-durable` 1.12.0 为精确锁版 Experimental 依赖，升级需经 `sidecar/pi-adapter/`。
