# pi 依赖升级检查单

## 当前版本与锁版位置

- 精确锁版：`package.json` 的 `dependencies` 中 `@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-durable` 均为 `1.12.0`（无 `^`/`~`）。
- 锁文件：`package-lock.json` 锁定三包及传递依赖（`@earendil-works/pi-codemode` 1.12.0、`@earendil-works/pi-schema` 1.12.0、`@earendil-works/pi-telemetry` 1.12.0、`@earendil-works/pi-images` 0.1.1、`@earendil-works/chord` 1.12.0）。
- 打包闭包：`scripts/stage-sidecar.mjs` 以 `@earendil-works/pi-ai`、`@earendil-works/pi-durable`、`@earendil-works/pi-agent-core`、`@earendil-works/chord`、`pdfjs-dist` 为根，按 lockfile 复制依赖闭包到 `src-tauri/sidecar-runtime/`，并复制 `server.mjs`、`external.mjs`、`host/`、`pi-adapter/`、`skills/`、校验 staged `.mjs` 相对 import 闭包（该目录被 `.gitignore` 忽略，由 `tauri dev`/`tauri build` 重新生成）。
- `@earendil-works/chord/context` 被适配层直接导入，但未在 `package.json` 声明为直接依赖；当前由 `pi-durable` 传递安装，`stage-sidecar.mjs` 显式作为根。升级时须确认该导入路径与版本仍可用。
- `pi-durable` 为 Experimental 依赖，周更且可能包含 breaking change；仓库依赖保持手工升级与精确锁版，不自动跟随。

## 导入边界与升级必改文件

- 唯一允许导入 `@earendil-works/*` 的位置是 `sidecar/pi-adapter/`；`sidecar/host/`、`sidecar/server.mjs` 只通过适配层接口调用，`src/` 不导入 pi 包。
- 升级时必须检查/修改的文件：

| 文件 | 导入/职责 | 升级关注点 |
| --- | --- | --- |
| `sidecar/pi-adapter/chat-session.mjs` | `pi-ai`：`createModels`；`pi-durable`：`Harness`、`createRegistry`、`defineExtension`；`pi-durable/storage/jsonl/node`：`openNodeJsonlStorage`；`chord/context`：`BACKGROUND_CONTEXT`。聊天会话管理：打开/恢复 Harness、root/conversation、watch、submit、configure、abort、reset、close，挂接子代理与事件归一化。 | Harness 打开/恢复签名、conversation 句柄方法、watch 事件形状、`createConversation` ownership、submission 语义。 |
| `sidecar/pi-adapter/chat-provider.mjs` | `pi-ai`：`InMemoryCredentialStore`、`createModels`、`defaultProviderAuthContext`、`fauxProvider`。按 `config.json`/环境变量/`secrets.json` 解析 provider/model/key，包装 `base_url`。 | 认证上下文、凭据存储、`models.getAuth`、`fauxProvider`、provider 包装假设。 |
| `sidecar/pi-adapter/chat-faux-script.mjs` | `pi-ai`：`fauxAssistantMessage`、`fauxToolCall`、`getSystemMessageText`。 | faux 脚本 API 与系统消息提取。 |
| `sidecar/pi-adapter/provider.mjs` | `pi-ai`：`createModels`、`fauxAssistantMessage`、`fauxProvider`、`fauxText`、`fauxToolCall`；动态导入 `pi-ai/providers/{deepseek,openai,anthropic,google,openrouter,groq,mistral,xai,together,fireworks,cerebras,moonshotai,opencode}` 的 `*Provider()`；`models.completeSimple` 真实连通性探测。 | provider 工厂导出名、目录查询、`completeSimple` 签名、faux `setResponses` 行为。 |
| `sidecar/pi-adapter/providers.mjs` | `pi-ai/providers/all`：`builtinModels`；构造 `providers.list` 内置目录。 | 内置 provider/model 目录接口与过滤。 |
| `sidecar/pi-adapter/poc-session.mjs` | `pi-durable`：`AssistantEntry`、`ToolResultEntry`、`Harness`、`createRegistry`、`defineExtension`、`defineTool`；`pi-durable/storage/jsonl/node`：`openNodeJsonlStorage`；`chord/context`：`BACKGROUND_CONTEXT`；POC 会话、`EventNormalizer`、`replayEventsFromEntries`。 | durable 条目守卫/视图结构、`docs['pi.live']`、工具槽位与结果条目、重放重建。 |
| `sidecar/pi-adapter/subagents.mjs` | `pi-durable`：`configure`、`defineTask`、`defineTool`、`LiveDoc`、`UsageDoc`；`chord/context`：`BACKGROUND_CONTEXT`；`SubagentAnchorTask`、子代理管理、`task*` 工具。 | `defineTask` 生命周期、事务内 `tx.createTask`/`tx.createConversation`、`configure(tx, ...)`、`harness.snapshot`/`abortTask`、任务 ownership。 |
| `sidecar/pi-adapter/tools.mjs` | `pi-durable`：`LiveDoc`、`defineTool`；工作区工具封装、`replay: 'safe'` 标记、工具结果文本/图片块。 | 工具 `execute(args, api, context)` 签名、`api.taskId`/`api.conversationId`、`api.snapshot`/`api.getTask`、结果块形状。 |
| `sidecar/pi-adapter/poc4-script.mjs` | `pi-ai`：`fauxAssistantMessage`、`fauxToolCall`；POC4 mock 脚本。 | faux 构造与 stopReason。 |
| `sidecar/pi-adapter/index.mjs` | 仅重导出适配层接口，不直接导入 pi。 | 导出面是否需随升级调整。 |
| `sidecar/poc1-test.mjs`…`sidecar/poc5-test.mjs`、`sidecar/mvp1-test.mjs` | 测试脚本通过适配层/宿主接口间接使用 pi，不直接导入；是升级回归主体。 | 适配层接口变化后检查测试覆盖的契约是否仍成立。 |

- 新增直接导入的 `@earendil-works/*` 包必须同时进入 `package.json` 精确锁版与 `scripts/stage-sidecar.mjs` roots；`src-tauri/sidecar-runtime/` 是生成物，不手改。

## API 使用面清单

### `@earendil-works/pi-ai`

- `createModels(config?)`：配置 `authContext`（`{ env, fileExists }`）与 `InMemoryCredentialStore` 凭据。
- models 对象：`setProvider(provider)`、`getProvider(id)`、`getModel(providerId, modelId)`、`getModels(providerId)`、`getAuth(providerId)`、`completeSimple(model, { messages }, { maxTokens, signal })`。
- provider 对象：`{ id, name?, baseUrl?, getModels(), getAllModels?() }`；自定义 `base_url` 通过复制 provider 并覆盖 `baseUrl`/`getModels`/`getAllModels` 实现；内置目录由 `builtinModels()` 提供，`getProviders()`/`getModels(id)` 用于 `providers.list`。
- 内置 provider 工厂：`pi-ai/providers/<id>` 的 `*Provider()`；faux：`fauxProvider({ tokensPerSecond })` 返回 `{ provider, getModel(), setResponses(...) }`。
- faux 构造：`fauxAssistantMessage(contentOrBlocks, { stopReason })`、`fauxToolCall(name, args)`、`fauxText(text)`、`getSystemMessageText(...)`。
- 消息内容块：`text`、`thinking`、`toolCall`（含 `id`/`name`/`arguments`/`toolCallId`/`isError` 等）；工具结果可返回图片内容 `{ type: 'image', data, mimeType }`（`pi-ai` 的 `ImageContent` 形状）。
- 未导入也不实例化 `@earendil-works/pi-agent-core`（仅作为依赖与打包闭包存在）。

### `@earendil-works/pi-durable`

- `Harness.open(storage, { models, registry, settings, onReport }, BACKGROUND_CONTEXT)`；`settings` 使用 `progress: { partialIntervalMs, outputIntervalMs, persistWithinMs }` 与 `afterFailedRun: 'keep'`。
- 根会话：`harness.root(BACKGROUND_CONTEXT, { agent })` → `{ id, agent(ctx), configure(change, ctx), submit(input, ctx), entries(query, limit, ?, ctx), waitForIdle(ctx), watch(ctx, { min, max }), abort(ctx) }`。
- 会话句柄：`harness.conversation(id, ctx)`；`harness.createConversation({ ownership, agent? }, ctx)`；`ownership` 使用 `{ kind: 'ownerless' }` 或 `{ kind: 'task', taskId }`。
- 会话句柄方法：`configure({ model, instructions }, ctx)`、`submit({ type: 'input', content, requestId? }, ctx)` → `submission { id, wait(ctx) }`、`abort(ctx)`、`reset(undefined, ctx)`、`watch(ctx, { min, max })` → `{ value, start(cb), stop() }`、`entries({ minEntryId, maxEntryId, order }, limit, ?, ctx)`、`context(ctx)`、`agent(ctx)`。
- Harness 生命周期与文档：`harness.resume()`、`harness.snapshot(UsageDoc | LiveDoc, conversationId, ctx)`、`harness.abortTask(taskId, ctx)`、`harness.close(ctx)`。
- 扩展与工具：`createRegistry()`、`registry.install(extension)`、`defineExtension({ name, tools, tasks })`、`defineTool({ name, label, description, parameters, replay?, execute(args, api, context) })`；结果 `{ output: [{ type, ... }], details?, isError? }`（文本/图片块）；`api` 使用 `api.conversationId`、`api.taskId`、`api.snapshot(LiveDoc, cid, ctx)`、`api.getTask(taskId, ctx)`、`api.commit(async (tx) => ...)`。
- 任务与事务：`defineTask({ name, version, initial, phases, abort })`；`SubagentAnchorTask` 使用 `phases.done` 的 `runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed' } }), ctx)` 与 `abort` 分支；`tx.createTask(Task, args, { ownership: { kind: 'conversation' }, conversationId, background: true })`、`tx.createConversation({ ownership: { kind: 'task', taskId } })`、`configure(tx, childId, { maxTurns, model? })`。
- 视图/条目：`AssistantEntry.is(entry)`、`ToolResultEntry.is(entry)`；条目 `id`、`kind`（`pi.user`/`pi.assistant`/`pi.tool-result`）、`model[0]`；`view.entries`、`view.docs['pi.live']`（`run.taskId`、`generation.message`、`tools[]` 的 `{ callId, name, entry?, status }`、`runFailure`）；`LiveDoc`/`UsageDoc` 快照。
- 存储：`openNodeJsonlStorage(sessionsDir, BACKGROUND_CONTEXT, { fsync: true })`；所有 durable API 传递 `BACKGROUND_CONTEXT`（来自 `@earendil-works/chord/context`）。

## 已遇到的 API 偏差与实现约束

- agent loop 由 `pi-durable` 的 `GenerationTask`/`ToolTask`（经 Harness）驱动，而非 `pi-agent-core` 的 `Agent`；`pi-agent-core` 已安装但未导入/实例化，以避免双 loop。
- `configure` 存在两种形态：事务内自由函数 `configure(tx, childId, config)` 与会话句柄 `handle.configure(config, ctx)`。
- 子代理锚任务在单次 `api.commit` 事务内创建 task-owned 子会话并 `configure`；`abortTask(anchorId, ctx)` 级联中止子 run；子代理完成/取消后调用 `abortTask` 结束锚任务。
- watch 仅消费 `call.kind === 'value'` 的全量视图，再用 `EventNormalizer` 与 `lastEntryId` 增量归一化；启动时以 `watch.value` 初始化并 `harness.resume()`。
- 工具图片结果：`panel_capture`/`asset_read` 返回 `output: [{ type: 'text', text }, { type: 'image', data, mimeType }]` 可行；`EventNormalizer` 从工具结果内容提取图片并发出 `tool.image` 事件；`poc3-test.mjs` 覆盖。
- `submission.wait(ctx)` 结算为 `done`（含 `answer`）或 `aborted`/`unanswered` 等 reason；子代理用固定 `requestId` 提交子会话输入。
- `UsageDoc` 快照可 JSON 序列化用于 usage；`LiveDoc` 提供 `run.taskId`，失败时回退 `api.getTask(...).owner` 推断 run writer；任务/会话 ownership 与 abort 行为是升级高风险点。
- provider 目录与包装依赖 `builtinModels` 的对象形状及 `fauxProvider.setResponses` 的按请求消耗语义（mock 脚本预填 5000 份以支持并发）；升级须复测并发 mock。

## 已知行为与限制

- `pi-durable` 为 Experimental、周更且可能 breaking；三包精确锁版，无自动升级。
- `task` 工具未标记 `replay: 'safe'`，属非 replay-safe：中断恢复时只跳过已完成的 replay-safe 工具；子代理 `subagent_id → 子会话` 映射仅在 sidecar 内存，重启后旧 `subagent_id` 不可查（子会话仍留在 durable 会话存储中）。
- 子代理只向 UI 推送 `subagent.status`（`subagent_id`、`parent_run_id`、`name`、`status`、`last_event?`，聊天路径附加 `conversation_id`/`subject`）；子会话的 run/message/tool 事件流不推送；结果在完成时从会话条目/上下文读取。
- 子代理默认并发上限 `DEFAULT_MAX_CONCURRENT = 4`、默认嵌套深度 `DEFAULT_MAX_DEPTH = 3`、超过并发进入队列；`config.limits.max_subagents`/`max_depth` 可覆盖。子代理默认 `DEFAULT_MAX_STEPS = 50`；`config.json` 的 `limits.max_subagent_steps` 未被默认配置写入，显式写入正整数可覆盖 50，否则使用 50（设计 §7/§11 记载）；单次 `task` 可传 `max_steps` 覆盖并写入子会话 `maxTurns`。
- `grants` 校验父持有：启动时要求 `lease_id` 活跃且 writer 等于父 run（`transferGrant(leaseId, subagent_id, {from: parentWriter})` 校验通过才转交并压入 grant stack），失败返回 `E_CONFLICT`/`E_LEASE_LOST`；子代理直接写未持有租约路径返回 `E_CONFLICT`，可自行 `res_lock`；结束时未归还的授予租约回滚给父，取消/释放时释放。
- 保存门禁：durable 每步 commit 只持久化会话/事件，不写工作区；唯一工作区写入入口是 `panel_save`/`fs_write`/`fs_edit`（及工具提交）；面板草稿仅在 sidecar 内存，sidecar 退出/崩溃丢失，必须显式保存。
- 审批门：pi 无内建权限引擎；宿主工具中间件（路径边界、租约、上限）是唯一审批门，默认拒绝工作区外操作；高危确认只覆盖 AI 工具 `fs_delete` 且 `confirm_high_risk` 默认 `true`（`SPARKEL_APPROVAL_TIMEOUT_MS` 默认 120s 无回应自动拒绝；run 取消/会话重置删除/sidecar 关闭同样拒绝；`bash`、`fs_write`、`fs_edit`、`git_commit` 不审批，见设计 §4/§11/§12）。
- 上下文压缩：当前代码未调用 `Conversation.compact`，无自动压缩实现；`instructions` 每次 `chat.run` 由宿主重建并经 `configure` 下发。升级若引入自动压缩/裁剪，需回归长会话与恢复行为。
- 凭据来源顺序：环境变量（`api_key_env` 或 provider 默认环境变量，经 `getAuth`）优先于 `secrets.json`；密钥不写入日志。
- 存储与恢复：JSONL + `fsync: true`；启动调用 `harness.resume()`；durable 条目格式随版本可能变化，升级前需备份各工作区 `<workspace>/.sparkel/sessions/`、`.sparkel/chat-sessions.json` 以及 appdata 的 `config.json`、`secrets.json`。
- 测试默认使用 faux/mock provider，不依赖外部 API；`mvp1-test.mjs` 仅在显式 `MVP1_REAL_DEEPSEEK=1` 且存在 `DEEPSEEK_API_KEY` 时追加真实 DeepSeek 对话，否则输出 `SKIP` 且不记为通过；`bash-test.mjs` 缺 `uv` 时跳过两项并计入 skipped；端到端脚本需要 headless Chromium（默认 `/usr/bin/google-chrome-stable`，可用 `CHROME_BIN` 覆盖）。
- sidecar 运行时来自 `scripts/stage-sidecar.mjs` 复制的源码（`server.mjs`、`external.mjs`、`host/`、`pi-adapter/`、`skills/`）与按 lockfile 复制的依赖闭包；升级后必须重新 staging，旧 `src-tauri/sidecar-runtime/` 不会自动更新。

## 升级步骤检查单

1. 阅读上游 changelog/release notes（`pi-ai`、`pi-durable`、`pi-agent-core` 及传递的 `chord`/`pi-schema`/`pi-telemetry`/`pi-codemode` 等），列出 breaking change 与迁移说明；核对 `package.json`、`package-lock.json`、`scripts/stage-sidecar.mjs` 版本与 roots。
2. 备份持久数据（各工作区 `.sparkel/sessions/`、`.sparkel/chat-sessions.json`，以及 appdata 的 `config.json`、`secrets.json`），保留旧 `package-lock.json` 以便回滚。
3. 修改 `package.json` 中三包为精确目标版本（无 `^`/`~`，保持三包版本一致或按上游兼容要求），更新 `package-lock.json`（`npm install --save-exact` 或等价操作）；确认 `@earendil-works/chord` 仍可解析且 `stage-sidecar.mjs` roots 完整；执行 `npm ci` 验证干净安装。
4. 运行 `npm test`：`npm run build` + 全部 `sidecar/*-test.mjs`（依次：`poc1-test.mjs`、`poc2-test.mjs`、`poc3-test.mjs`、`poc4-test.mjs`、`poc5-test.mjs`、`mvp1-test.mjs`、`external-test.mjs`、`server-hardening-test.mjs`、`risk-confirm-test.mjs`、`knowledge-test.mjs`、`knowledge-e2e-test.mjs`、`ref-read-test.mjs`、`host-hardening-test.mjs`、`bash-test.mjs`、`skill-test.mjs`、`thinking-test.mjs`、`thinking-e2e-test.mjs`、`panel-canvas-e2e-test.mjs`、`session-names-test.mjs`、`session-names-e2e-test.mjs`、`runtime-chat-test.mjs`、`runtime-chat-e2e-test.mjs`、`r3-hardening-test.mjs`、`r4-runtime-test.mjs`）。前置：Node ≥22.19、headless Chromium（默认 `/usr/bin/google-chrome-stable` 或 `CHROME_BIN`）；`uv` 可选（缺失时 `bash-test.mjs` 跳过两项 uv/python 检查并计入 skipped）；真实 provider 路径为显式 opt-in：`MVP1_REAL_DEEPSEEK=1 DEEPSEEK_API_KEY=... node sidecar/mvp1-test.mjs`，区分真实通过/SKIP。
5. 重点验证项：
   - 会话重启恢复/中断重放：`mvp1-test.mjs` 的 `chat-restart-recovery`、`chat-sessions-restart-persistence`、`cancel`；`poc1-test.mjs` 的 `replayEventsFromEntries`；确认 `harness.resume()`、watch 初始视图、replay-safe 工具跳过、`task` 非 replay-safe 行为与取消后的状态。
   - 子代理并行/嵌套/取消级联：`poc4-test.mjs` 的 parallel two subagents、nested one level、`task_cancel`、父 run 取消级联、租约 grant/rollback/未授权拒绝、深度与并发上限；确认子事件仅为 `subagent.status`。
   - 面板图片工具结果：`poc3-test.mjs` 的 pi tool image content block、`tool.image` 事件、`panel_capture` 状态回退；`poc5-test.mjs` 的 `asset_read` 视觉开关与 `model_no_vision`。
   - 压缩/审批：检查新版本对上下文窗口/压缩/裁剪、`Conversation.compact` 与 `instructions` 配置的影响（当前代码未调用 `Conversation.compact`、无自动压缩实现），长会话回归；确认工具中间件（路径边界/租约/上限）仍是唯一审批门、高危确认默认开启（仅 AI `fs_delete`，默认 120s 超时拒绝）。
   - sidecar token/port 启动：验证 sidecar 输出 `PORT=<n> TOKEN=<hex>`，无 token/错 token 被拒绝，SSE 与 `chat.run` 可用；`mvp1-test.mjs` 启动真实 sidecar 服务器。
   - 打包闭包：`npm run build`；`scripts/stage-sidecar.mjs` 能按新 lockfile 生成完整 `src-tauri/sidecar-runtime/`（含 `external.mjs` 且相对 import 闭包校验通过，`skill-test.mjs` 的 staged 启动冒烟通过）；Tauri Rust/打包验证在 main 执行（不在 worktree 编 Rust）。
6. 更新文档：`docs/pi-upgrade.md` 的版本、API 使用面与限制；行为/接口变化同步 `docs/design.md` §8/§14；版本或风险变化同步 `README.md` 的已知限制。
7. 检查 `git status` 干净，只提交文档/必要适配层代码；不提交 `node_modules` 符号链接或生成的 `src-tauri/sidecar-runtime/`。

## 回滚方式

- 升级前备份 appdata 与旧 lockfile；回滚时恢复 `package.json` 与 `package-lock.json` 到旧版本，执行 `npm ci`，重启 sidecar/应用。
- 若新版本写入了旧版不识别的 durable JSONL 会话格式，恢复备份的工作区 `.sparkel/sessions/` 与 `.sparkel/chat-sessions.json`；工作区用户文件不受 pi 升级影响。
- 删除或重新生成 `src-tauri/sidecar-runtime/`（或重跑 `node scripts/stage-sidecar.mjs`），避免 release 继续使用新闭包而源码已回退。
- 回滚后在旧版本上重跑 `npm test`，确认会话列表/历史、面板 committed 文件与事件流正常；面板草稿本身不持久化，无法回滚。

## 平台验证提醒

- 仅 Linux x64 当前验证；macOS/Windows 的打包、WebView 行为与原生截图未实现或未验证。Tauri Rust 构建与真实打包在 main 验证，worktree 阶段只做文档/前端构建与 sidecar 脚本验证。
- sidecar 运行要求 Node.js ≥ 22.19；release 通过 staging 打包 Node 与依赖闭包，不依赖系统 Node。真实 provider 验证依赖外部网络与 API Key（可选环境变量，密钥不落日志）。
