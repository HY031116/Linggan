# Project Context (项目上下文)

## 1. 核心概述 (Overview)

- **项目名称**: 灵感 Linggan
- **一句话简介**: 面向游戏制作人/主策划的本地桌面端 AI 助手，用于生成、管理和迭代游戏设计文档（GDD）。
- **阶段定位（2026-07 决策）**: 分阶段演进。**Phase 1（当前）** 聚焦个人 AI Agent 助手（GDD 生成、文档管理、知识库问答、文档迭代、选区级编辑、Skills 复用）；**Phase 2（未来）** 叠加团队协作（GDD 流转、多人评审、任务联动）。详见 [docs/ARCHITECTURE.md §9](docs/ARCHITECTURE.md)。
- **当前重点**: 选区级 AI 编辑（对标 Cursor Inline Edit）已落地；Skills 系统（可复用 Prompt 模板，默认挂接到新对话）已落地；关键设定数值池（KeySettings，项目级硬约束数值，LLM 提取 + 用户审核）已落地；设计拆解系统（Design Breakdown，维度骨架 + 覆盖度分析 + Agent 副驾引导 + 跨文档项目级聚合）已落地；游戏拆解系统（Game Breakdown，逆向还原已上线游戏设计决策，双层维度 + 混合驱动 + 信息源标注）已落地 Phase 1；**长期记忆系统（Agent Memory，跨会话累积用户偏好/设计决策/历史教训/项目脉络，Agent 主动保存 + 用户审核 + 三层优先级召回）已落地**；**备份与导出系统（启动/每 2h 定时/手动三触发，保留最近 7 份，支持按项目导出）已落地**；**Tavily 联网搜索（web_search / fetch_url 工具，突破 LLM 知识截止）已落地**；**check_terminology 术语一致性校验（命名同义对，与 check_consistency 数值校验互补）已落地**；**AI 生图工具（generate_image，智谱 CogView + 通义万相，用户自带 API Key，图片转存项目 assets 并可插入文档）已落地**；**模型快速切换器（输入区工具栏按供应商分组切换模型，在线拉取模型列表 + 手动兜底，全局即时生效）已落地**；**Embedding ONNX 推理已隔离到 Worker Thread（根治主进程 4.7G 内存占用）**；**多智能体协作（spawn_agent 单点派发 + run_roundtable 圆桌推演，内置 skill 经 `role: agent` 升级为只读专家，共享讨论板互相回应，内嵌讨论时间线，详见 [docs/MULTI-AGENT.md](docs/MULTI-AGENT.md)）已落地**；**ask_user 交互问答（主 Agent 向用户提问的交互卡片：选项点选 + 自由输入 + 跳过，阻塞等待回答后作为工具结果回喂，AbortSignal 级联取消，仅主 Agent 可用，Ask/Edit 均可用）已落地**；**消息图片附件与识图模型路由（本条消息级附件 ≤4 张 PNG/JPEG/WebP，落盘项目 assets/，含图那一轮整轮 fail-closed 路由到专用视觉模型，像素只发一次、历史图片按需 view_image 回看，详见 [docs/IMAGE-ATTACHMENTS.md](docs/IMAGE-ATTACHMENTS.md)）已落地**；**delete_document 危险删除工具（复用 ask_user 确认卡片，仅 Edit 模式，删除后广播 document:deleted 清理挂接）已落地**。
- **主要业务目标**: 对话为核心交互（生成），选区编辑为迭代一等交互（迭代），三栏统一工作台；多对话管理、Ask/Edit 双权限模式、文档附件上下文；所有数据本地存储，仅调用 LLM API 时联网。

## 2. 技术栈明细 (Tech Stack)

- **Runtime**: Node.js v20+ (ESM `"type": "module"`)
- **Desktop Framework**: Electron 43 (无边框窗口 `frame: false`)
- **Language**: TypeScript 5.5 (strict mode)
- **Frontend**: 原生 HTML/CSS/JS（多文件模块化，零构建，修改即生效）
- **Database**: SQL.js (SQLite WASM)，500ms debounce 写入，原子写（`.tmp` + rename）
- **Validation**: Zod（IPC 入参 + 配置 Schema + Skill frontmatter）
- **LLM**: OpenAI 兼容协议；Provider 预设注册表（`src/services/providers.ts`：deepseek/openai/ollama/custom），流式输出
- **Embedding**: @xenova/transformers（本地向量模型，异步索引）
- **Config**: js-yaml (YAML 配置文件)
- **Logging**: Pino + pino-pretty
- **Markdown**: marked.js + highlight.js（固定版本、本地随包交付；开发与构建 renderer 禁网冒烟已通过）
- **Cancellation**: AbortController（用户可中断 LLM 生成）
- **Test**: Vitest 4.x（globals 模式，环境 node），CI 通过 GitHub Actions
- **Lint/Format**: ESLint 8 + @typescript-eslint + Prettier（singleQuote / 100 cols / trailingComma all）
- **Package Manager**: npm（存在 package-lock.json，禁止使用 yarn/pnpm）
- **Build**: electron-builder（NSIS / DMG / AppImage）

## 3. 目录结构与职责 (Directory Structure)

- `/src/main/`: Electron 主进程（Node.js 环境，所有业务逻辑）
  - `main.ts`: 应用入口、窗口管理、生命周期、系统/窗口 IPC
  - `preload.ts`: 预加载脚本，通过 contextBridge 安全暴露 `window.api`
  - `db.ts`: SQLite 初始化、迁移、query/queryOne/run 封装、原子写
  - `/ipc/`: **13 个 IPC 模块**（`index.ts` 统一注册）
    - `project.ts` / `document.ts` / `conversation.ts` / `template.ts` / `skill.ts` / `key-settings.ts` / `memory.ts` / `backup.ts`（备份创建/列表/项目导出，通道 `backup:create` / `backup:list` / `backup:export-project`）/ `project-file.ts` / `design-task.ts` / `ask-user.ts`
    - `config.ts`: 配置读写与连接测试（`config:get` / `config:update` / `config:testConnection` / `config:pickExportDir`）+ **模型快速切换通道**（`config:listSwitchable` 列凭据完整供应商 / `config:listModels` 拉取 OpenAI 兼容模型列表 / `config:switchModel` 切换生效模型）
    - `chat.ts`: 聊天主入口（拆分为 `chat-context.ts` 上下文构建 / `chat-gdd.ts` GDD 流程 / `chat-shared.ts` 共享 / `dialog-helper.ts` 模态框 / `validate.ts` Zod 校验）+ **图片附件通道**（`chat:upload-image` 上传 data URL 到项目 assets、`chat:stream` 的 `imagePaths` 参数与视觉闸口，详见 [docs/IMAGE-ATTACHMENTS.md](docs/IMAGE-ATTACHMENTS.md)）
    - `conversation-state.ts`: **对话内存状态管理**（核心模块）
  - `/services/`: 持久化层
    - `project.ts` / `document.ts` / `conversation.ts`（`conversation.ts` 另含 `message_attachments` 图片附件写入与读取回填，`getMessagesByConversationId` 按消息分组挂 `msg.attachments`）
    - `backup.ts`: **备份与导出服务**（触发：启动 / 每 2h 定时 / 手动 IPC；保留最近 7 份；核心数据 = `linggan.db` + `projects/` + `config.yaml`，indexes/logs/models 等衍生物不备份，备份目录自身不递归；`backup-worker.ts` 开发测试通过 `.mjs` bootstrap 在 Worker 内注册 TSX，生产使用编译后的 `.js`；`exportProject` 按项目导出）
    - `id.ts`: UUID 生成（`{prefix}_{uuidSlice16}`）
    - `selection-edit-matcher.ts`: 选区文本→Markdown 源码定位（四级回退匹配）
- `/src/agents/`: Agent 编排层（ReAct 模式）
  - `agent.ts`: ReAct 循环、工具调度、流式回调
  - `tools.ts`: 工具注册系统、Function Calling Schema
  - `builtin-tools.ts`: 内置工具**注册门面**（`registerBuiltinTools` 导出不变）；实现在 `/builtin-tools/` 目录按工具域拆分（doc-read / doc-write / doc-delete / skill-tool / consistency / breakdown / coverage / memory-tools / web-tools / image-tools / vision-tools / agent-team / ask-user + shared）；READ_ONLY_TOOLS / WRITE_TOOLS / SUB_AGENT_TOOLS 分组在 `tools.ts`
  - `gdd-generator.ts`: GDD 快速/引导式生成、模板渲染
  - `/skills/`: **Skills 系统**（`index.ts` / `skill-loader.ts` / `skill-registry.ts` / `skill-types.ts`）：用户可复用 Prompt 模板，frontmatter + markdown 正文
  - `/team/`: **多智能体协作**（`session.ts` TeamSession 共享讨论板 + chat:team-update 事件广播 + 快照/finalize；`experts.ts` 专家注册，role: agent 技能 → 只读专家；`minutes.ts` 圆桌结构化纪要提取；`player-personas.ts` 模拟玩家画像注册表；`convergence.ts` 收敛检测（全员复读提前结束），详见 docs/MULTI-AGENT.md）
- `/src/services/`: 跨进程共享服务
  - `llm.ts`: 统一大模型接口，流式/非流式
  - `providers.ts`: **Provider 预设注册表**（requiresAuth / defaultBaseUrl / defaultModel）
  - `embedding.ts` / `embedding-worker.ts` / `doc-chunks.ts`: 向量嵌入（ONNX 推理在独立 Worker Thread，懒加载 + 闲时 10min 自动销毁）、分块索引、RAG 检索
  - `design-coverage.ts`: 设计覆盖度解析（`parseDesignCoverage` / `parseMultiDocCoverage` 纯函数）
  - `project-summary.ts`: 项目级总览摘要（缓存 + 异步 LLM 提取）
  - `tavily.ts`: **Tavily 联网搜索 API 层**（`web_search` / `fetch_url` 工具后端；免费额度 1000 次/月）
  - `image-gen.ts`: **AI 生图服务层**（`generate_image` 工具后端；智谱 CogView 同步 + 通义万相 DashScope 异步轮询；远端临时 URL 强制下载转存本地 `projects/<projectId>/assets/`）
  - `project-image.ts`: **项目图片存储层**（消息图片附件与识图工具共用：data URL 落盘 `assets/chat_<hash>`、magic bytes/MIME/10 MiB/4 张/路径穿越/符号链接校验、`listProjectImages`、`readProjectImageDataUrl`；`ProjectImageError` 带中文文案与 code）
  - `doc-summary.ts`: 文档摘要生成与缓存（LLM 自治，软约束）
  - `key-settings.ts`: **项目级硬约束数值池**（LLM 提取候选 + 用户审核入库，硬约束；与 doc-summary 软/硬区分）
  - `template.ts`: GDD 模板管理与变量替换
  - `game-breakdown.ts`: **游戏拆解服务**（框架加载 + 拆解报告生成 + Markdown 渲染；双层维度 + 信息源标注）
  - `memory.ts`: **Agent 长期记忆服务**（CRUD + 三层优先级召回 + LLM 提取候选 + 上下文注入；与 KeySettings 软/硬约束区分）
- `/src/config/`: YAML 配置加载与持久化、数据路径管理
- `/src/renderer/`: 渲染进程（Chromium，多文件模块化，**零构建**）
  - **类型检查决策（2026-09-24 更新）**：renderer 有 18 个 `.js` 文件、13,789 行，`ui.js` 3,482 行、`chat.js` 2,649 行；原定“单文件 >2500 行”触发条件已满足。已启用渐进检查：`tsconfig.renderer.json` 的 `checkJs` 仅覆盖 `error-reporter.js` 与契约类型探针，CI 执行 `npm run typecheck:renderer`，`npm run lint:renderer` 检查同一切片。后续按功能文件逐步扩大范围，不一次性全量开启。
  - `index.html` + `styles.css`: 三栏工作台结构与样式
  - `main.js` / `state.js` / `utils.js` / `ui.js` / `chat.js` / `document.js`
  - `selection-edit.js`: 选区级 AI 编辑（便签纸面板、Diff 视图、撤销）
  - `chat-images.js`: **输入区图片附件 UI**（文件选择/粘贴/项目图片库浮层 → `state.pendingImages` 可移除 chip；发送成功才按路径清草稿，校验失败与闸口拒发保留；单条 ≤4 张、单张 ≤10 MiB；换项目/删项目清空）
  - `skills.js`: Skills 管理 UI
  - `key-settings.js`: 关键设定数值池 UI（候选审核、同步状态）
  - `coverage-panel.js`: 设计覆盖度面板 UI（维度完成度、必答问题状态、章节跳转）
  - `memory.js`: **用户记忆管理面板 UI**（抽屉式，列表/筛选/编辑/删除/手动新增/候选审核）
  - `project-summary-panel.js`: **项目级总览摘要面板 UI**（抽屉式，缓存读取/异步提取/Markdown 渲染/重新生成；订阅 `project:summary-extracted` 事件刷新）
  - `error-reporter.js`: 渲染进程错误上报
- `/src/prompts/`: LLM Prompt 模板（system / gdd-generate / gdd-extract / gdd-guide / consistency-check / doc-summary / key-settings-extract / memory-extract / expert-spawn / team-minutes / player-sim）
- `/src/templates/`: GDD 文档模板（mini-gdd / standard-gdd）
- `/src/utils/`: `logger.ts`（Pino 结构化日志）、`error.ts`（错误处理工具）、`escape.ts`（HTML 转义防 XSS）、`memory-sampler.ts`（主进程内存诊断采样，配合 embedding Worker 化验证）
- `/src/types/`: TypeScript 类型声明（`sql.js.d.ts`）
- `/tests/`: **Vitest 单元测试**（83 个文件；规模以 `npm test` 实际发现结果为准）
  - 核心安全路径：`tools-permission.test.ts`（权限隔离）、`providers.test.ts`（Provider 适配）
  - 状态机：`conversation-state.test.ts`
  - 选区匹配：`selection-edit-matcher.test.ts`
  - 上下文构建：`chat-context.test.ts`
  - 持久化：`tool-message-persistence.test.ts`、`db-migrate.test.ts`
  - Skills：`skill-loader.test.ts`、`skill-registry.test.ts`、`use-skill-tool.test.ts`、`skill-context-resolution.test.ts`（真实 fs + 真实 DB：对话级挂接注入回归）
  - 关键设定：`key-settings.test.ts`
  - 流式思考：`agent-thought-stream.test.ts`
  - Agent 调度：`agent-sequential-execution.test.ts`（B5 sequential 调度）
  - 工具：`id.test.ts`、`error.test.ts`、`escape.test.ts`、`get-document-tool.test.ts`、`check-consistency-tool.test.ts`
  - 设计覆盖度：`design-coverage.test.ts`（解析服务）、`analyze-coverage-tool.test.ts`（agent 工具：项目级聚合 + exclude 过滤 + 二选一校验 + 跨项目拒绝）
  - 游戏拆解：`game-breakdown.test.ts`（服务层）、`breakdown-game-tool.test.ts`（agent 工具：双层维度骨架 + 信息源标注格式契约 + sequential 执行）
  - **长期记忆：`memory.test.ts`（服务层：CRUD + 召回 + 提取 + 防滥用）、`recall-memory-tool.test.ts`（agent 工具：READ_ONLY + 召回格式化）、`save-memory-tool.test.ts`（agent 工具：WRITE + 权限隔离 + 防滥用 + preference 强制跨项目）**
  - 备份：`backup.test.ts`（触发/保留策略/项目导出）
  - 术语一致性：`check-terminology-tool.test.ts`（命名同义对候选 + sequential 执行）
  - 联网搜索：`web-search-tool.test.ts`（web_search / fetch_url 工具）
  - 多智能体：`agent-team.test.ts`（专家注册 + SUB_AGENT 权限隔离/递归防护 + spawn_agent 派发 + run_roundtable 圆桌编排/快照注入 + post_message 入板 + 会议纪要提取/降级 + 玩家群像云试玩 + 收敛检测/提前结束 + expert_tool 上屏 + 引导轮注入 + 上限硬闸（兜底/插话路径）+ session 生命周期 + role/icon 写入往返，集成真实 ReAct 循环与工具注册表）
  - AI 生图：`image-gen.test.ts`（服务层：双 provider 请求形状 + 异步轮询 + 落盘 + 路径穿越防御）、`generate-image-tool.test.ts`（agent 工具：WRITE 权限隔离 + 参数校验）
  - **图片附件与识图：`project-image.test.ts`（存储层安全校验）、`message-attachments.test.ts`（附件持久化/分组读取）、`vision-tools.test.ts`（list_project_images + view_image 权限分组与 fail-closed）、`chat-image-gate.test.ts`（chat.ts 闸口码 + 视觉路由 + 像素不重发 + 历史回放 + document:deleted 广播）、`delete-document-tool.test.ts`（确认卡片全路径 + 权限隔离）**
  - 向量嵌入：`embedding.test.ts`（cosineSimilarity 纯计算）
  - 项目总览：`project-summary.test.ts`
  - X0 fixture 校验：`evaluation-fixture.test.ts`（任务/样本结构、KeySettings 原文核验、路径穿越及文档/技能符号链接逃逸）
- `/scripts/`: 辅助脚本（`smoke-chat.ts` 冒烟测试、`smoke-memory.ts` 记忆冒烟、`measure-b1-tokens.ts` Skills 懒加载 token 测量、`measure-c1-baseline.ts` SQL.js/查询/备份性能基线、`measure-electron-startup.mjs` Electron renderer FCP（headless / 可见打包应用）测量、`validate-evaluation-fixture.ts` X0 fixture 本地校验、`evaluate-agent-quality.ts` X0 上下文 dry-run、`run-agent-quality.ts` X0 限额 live harness、`add-aria-hidden.*` / `fix-transition-all.cjs` 一次性修复脚本）
- `/docs/`: 项目文档（ARCHITECTURE / ARCHITECTURE-OPTIMIZATION-EXECUTION / C1-PERFORMANCE-BASELINE / evaluations/README / adr/README / ARCHITECTURE-VS-PI / PI-SOURCE-MINING / DESIGN-BREAKDOWN / GAME-BREAKDOWN / DESIGN-TASK / MULTI-AGENT / MEMORY / CONTEXT-MANAGEMENT / STRUCTURED-FILES / IMAGE-ATTACHMENTS / AGENT-QUALITY / BUILTIN-GAME-DESIGN-SKILLS / API / DEPLOYMENT / USAGE / SKILLS / UI-UX-DESIGN / UI-UX-REVIEW）

## 4. 环境与配置 (Environment)

### 数据存储位置

- **开发环境**: `<项目根目录>/data/`（通过 `process.execPath` 检测，匹配 `/node_modules/electron/`）
- **生产环境（打包后）**: Windows `%APPDATA%/linggan/` · macOS `~/Library/Application Support/linggan/` · Linux `~/.config/linggan/`

### 数据目录结构

```
<dataRoot>/
├── config.yaml              # 应用配置
├── linggan.db               # SQLite 数据库
├── projects/<projectId>/<safeTitle>.md   # Markdown 文档
│            └── assets/     # AI 生图输出 + 消息图片附件（generate_image / chat:upload-image 落盘，随 projects/ 整体备份与导出）
├── indexes/                 # 向量索引目录
├── backups/                 # 备份目录（startup/scheduled/manual 三触发，保留最近 7 份）
├── exports/                 # 项目导出目录
├── logs/                    # 日志文件
└── models/                  # 本地 Embedding 模型缓存
```

### 配置文件 Schema（config.yaml，Zod 验证）

- `llm.provider`: `deepseek` | `zhipu` | `moonshot` | `qwen` | `doubao` | `siliconflow` | `openai` | `gemini` | `xai` | `openrouter` | `ollama` | `custom`（默认 `deepseek`；预设注册表在 `src/services/providers.ts`，UI 镜像表在 `renderer/ui.js` PROVIDER_PRESETS，两处需同步维护）
- `llm.providers`: **每服务商独立凭据 vault**（record：provider id → `{api_key, base_url, model}`，schema 不锁键名）。**镜像不变式**：顶层 `llm.api_key/base_url/model` 始终 = 当前生效服务商的值（设置保存时由 renderer 同步写入），`llm.ts`/`config:testConnection`/环境变量覆盖只读顶层字段、不做 vault 解析。设置 UI 切换服务商时按 `草稿 > vault > 预设默认值` 换装各自凭据（`renderer/ui.js` 的 providerVault/providerDrafts，未保存编辑暂存为草稿）；首次升级时 renderer 把顶层凭据种入当前服务商槽位防丢失
- **模型快速切换器（2026-08-30 落地）**：输入框工具栏「当前模型」按钮（`renderer/model-switcher.js`）→ 按供应商分组切换。凭据解析唯一权威规则 = `resolveProviderCredentials`（`llm.ts`：vault 槽位 > 当前生效服务商顶层镜像 > 预设字段级兜底；ollama 免 Key、custom 须 Key+BaseURL），`config:listSwitchable`/`listModels`/`switchModel` 三通道共用；切换走 `applyModelSwitch`（顶层四字段 + 该供应商槽位 model 一次写入 + `resetLLMProvider()`，下一条消息即刻生效）；模型列表 = 主进程 `fetchProviderModels` 请求 `GET {base_url}/models`（10s 超时、401/404/429/超时映射中文），渲染层会话内缓存，拉取失败可手动输入模型名兜底。回归测试 `tests/model-switch.test.ts`
- `llm.api_key` / `llm.base_url` / `llm.model` / `llm.temperature`(0.7) / `llm.max_tokens`(8000)
- `llm.context_window`(256000) / `llm.context_reserve_ratio`(0.25)：上下文窗口 token 数与预留比例，历史消息预算 = context_window × (1 - context_reserve_ratio)
- `app.theme`(`auto`) / `app.last_project_id`(null) / `app.window_size`(1200x800)
- `feishu.enabled`(false) / `feishu.app_id` / `feishu.app_secret`
- `tavily.api_key`：Tavily 联网搜索密钥（可选，无则 web_search/fetch_url 工具报未配置）
- **`vision.provider` / `vision.model`（识图模型，2026-09-18 落地）**：两者任一为空 = 未配置，含图片的消息与 `view_image` 一律 fail-closed 拒发（绝不静默回退文本模型）。**不单独配凭据**——复用该服务商在 `llm.providers` vault 中的 Key/BaseURL；设置 UI 服务商下拉只列凭据完整的服务商（`config:listSwitchable`），模型经自定义模态从 `config:listModels` 候选中点选或手动输入。配置链路与安全边界详见 [docs/IMAGE-ATTACHMENTS.md](docs/IMAGE-ATTACHMENTS.md)
- `imageGen.provider`(`zhipu` | `dashscope`，默认 `zhipu`) / `imageGen.api_key` / `imageGen.model`(留空用服务商默认：`cogview-3-flash` / `wanx2.1-t2i-turbo`)：AI 生图配置（设置 UI 独立区块；预设默认值在 `src/services/image-gen.ts` 的 `IMAGE_GEN_PROVIDER_DEFAULTS` 与 renderer `ui.js` 的 IMAGEGEN_PRESETS 两处需同步维护）
- `logging.level`(`info`) / `logging.pretty`(true)

### 环境变量覆盖

`LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` 覆盖 config.yaml 对应字段；`TAVILY_API_KEY` 覆盖 `tavily.api_key`。

### 遗留 .env.example

`.env.example` 中的 PORT/HOST/ADMIN__/FEISHU_WEBHOOK__ 等为旧 Web 版遗留，当前 Electron 桌面版不使用。

### 开发机环境（2026-08-29 修复记录）

- 本项目从其他开发环境拷贝而来，本机工具链为**便携版安装**（用户无管理员权限，勿用需要 UAC 的 MSI/安装器方案）：
  - Node v22.23.2 + npm 10.9.8 → `%LOCALAPPDATA%\nodejs`（已写入用户 PATH；已运行进程需重启才能看到）
  - Git 2.55.0 → `%LOCALAPPDATA%\PortableGit`（含 Git Credential Manager）
- **GitHub 远程**: `https://github.com/HY031116/Linggan.git`（私有仓库，默认分支 master；OAuth 凭证已存 Windows 凭据管理器）
- **git 代理**: `http.https://github.com/.proxy = http://127.0.0.1:7890`（仅对 github.com 生效，走本机 Clash；git 默认不走系统代理，直连 GitHub 会时通时断或挂起）。**注意：Clash 未运行时 push 会失败**——先启动 Clash，或临时 `git config --global --unset http.https://github.com/.proxy` 走直连；单次命令也可用环境变量 `set HTTPS_PROXY=http://127.0.0.1:7890`
- **CI 已激活**: push 到 master 自动触发（2026-08-29 首次跑通；此前无远程从未运行过）
- 凭据管理器中 `hy-1116` 开头的两条为旧账号遗留凭证（Visual Studio 时代），与本项目推送无关，可清理

## 5. 常用命令手册 (Command Bible)

| 操作                                | 命令                                                 |
| :---------------------------------- | :--------------------------------------------------- |
| 安装依赖                            | `npm install`                                        |
| 本地开发（构建+启动）               | `npm run dev`                                        |
| 仅 TypeScript 类型检查              | `npx tsc --noEmit`                                   |
| 构建（tsc + 复制 renderer/prompts） | `npm run build`                                      |
| 启动已构建的应用                    | `npm start`                                          |
| 代码检查                            | `npm run lint`                                       |
| 代码格式化并自动修复                | `npm run lint:fix`                                   |
| **renderer 类型检查**               | `npm run typecheck:renderer`                         |
| **SYSTEM_PROMPT 镜像校验**          | `npm run check:prompt-mirror`                        |
| **renderer lint**                   | `npm run lint:renderer`                              |
| **运行全部测试**                    | `npm test`                                           |
| **校验评测 fixture**                | `npm run validate:eval-fixture -- <目录>`            |
| **评测上下文 dry-run**              | `npm run evaluate:agent-quality -- --dry-run <目录>` |
| **显式 Agent live 评测**            | `npm run run:agent-quality -- <必填参数>`            |
| **测试 watch 模式**                 | `npm run test:watch`                                 |
| **运行单个测试文件**                | `npx vitest run tests/providers.test.ts`             |
| **运行单个测试用例**                | `npx vitest run -t "用例名称"`                       |
| 冒烟测试（手写脚本）                | `npx tsx scripts/smoke-chat.ts`                      |
| 打包 Windows (NSIS)                 | `npm run build:win`                                  |
| 打包 macOS (DMG)                    | `npm run build:mac`                                  |
| 打包 Linux (AppImage)               | `npm run build:linux`                                |
| 全平台打包                          | `npm run build:all`                                  |

> **CI（`.github/workflows/ci.yml`）**: **ubuntu-latest + windows-latest 双矩阵**，Node 20，执行 `npm ci`、主进程 lint/typecheck、renderer checkJs/lint、评测 harness 类型检查、SYSTEM_PROMPT 镜像校验、全量测试和构建；Ubuntu 在这些 Node 20 检查之后切 Node 22、显式安装 Electron 43，并在 Xvfb 下分别执行开发 renderer 与 Linux 解包应用的离线冒烟（仅 CI 使用 `--no-sandbox`）；push/PR 到 master 触发。`fail-fast: false`，两个 OS 结果都保留。
> **lint 范围**: `npm run lint` 检查 `src/` + `tests/` TypeScript；`npm run lint:renderer` 检查 renderer 受检 JS 与负向契约探针。新增测试代码必须过 prettier。
> **换行符**: `.gitattributes` 强制所有平台 LF 签出（与 prettier `endOfLine: lf` 一致）；Windows CI 全新 clone 若 CRLF 签出会对每行报 `Delete CR` 误报——已由 eol=lf 根治，勿删除该文件。

## 6. 编码规范与命名约定 (Conventions)

### TypeScript 规范

- 严格模式：`strict: true`、`noUnusedLocals`、`noUnusedParameters`、`noImplicitReturns`、`noFallthroughCasesInSwitch`
- 模块系统：ESM，导入路径必须带 `.js` 后缀（TS 编译后）
- 未使用参数前缀 `_` 可忽略 unused 警告
- ESLint 强制：`@typescript-eslint/no-explicit-any: error`、`no-console: warn`、`prettier/prettier: error`

### IPC 通信规范（强制）

- **通道命名**: `domain:action`（如 `project:list`、`chat:send`、`document:update`、`skill:create`）
- **返回格式**: `{ success: boolean, data?: T, error?: string, code?: string }`
- **Preload 安全**: `contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`
- **禁止暴露通用 IPC**: preload.ts 不得暴露 `ipcRenderer.invoke/on`，必须封装为具名 API
- **Preload API 结构**: `window.api.{app, window, project, document, chat, conversation, config, template, skill, keySettings, memory, backup}`
- **参数验证**: 所有 IPC 入参必须用 Zod schema 验证（见 `ipc/validate.ts`）
- **事件推送**: 主→渲染用 `webContents.send()`，通道名同命名规范

### 对话内存状态（ConversationState）

每个活跃对话在内存 `Map<conversationId, ConversationState>`：

- `messages: LLMMessage[]`（含 system prompt）、`guideState` / `guideMode`、`templateId`
- `permissionMode: 'ask' | 'edit'`（**核心安全机制**）
  - `edit`（默认/可写）：Agent 可用 WRITE_TOOLS（create/update/edit_document）
  - `ask`（只读）：仅 READ_ONLY_TOOLS；切换时自动清空 attachedDocIds；Ctrl+E 切换；GDD 生成后自动切 edit
- `attachedDocIds: string[]`、`abortController`、`lastCreatedDocId`、`lastUpdatedDocIds`
- **状态清理**: 删对话调 `removeConversationState()`（abort 进行中请求）；删项目调 `removeProjectConversationStates()`
- **并发保护**: 新消息到达先 `abort()` 上一个 AbortController

### LLM 上下文构建规则

- **任务笔记与逐请求容量（2026-09-09）**：主 Agent 不再预先丢弃旧历史；`ContextNotebook` 持久化带来源的工作笔记，并提供当前对话原始历史搜索/分页读取。每次模型请求（含专家、工具续轮、笔记提取与最终兜底）在服务层校验输入、工具 schema、输出预留及安全余量；完整工具交换按组裁减，原文保留。模型容量独立配置于 `llm.model_contexts`，未知模型不继承旧模型窗口。本地 token 数为估算，结合供应商 usage 收紧校准，不能视为精确 tokenizer；详见 [docs/CONTEXT-MANAGEMENT.md](docs/CONTEXT-MANAGEMENT.md)。下面的比例截断规则仅保留于兼容构建路径。`record_context_note` 是内部工作状态，Ask/专家可用，但不会写入业务文档、长期记忆或硬约束；专家档案仅限本次执行。
- **前缀缓存友好三层结构（2026-09-02 改造，`chat-context.ts`）**：OpenAI 兼容服务商普遍内置自动前缀缓存（命中条件 = 请求消息序列前缀逐字节相同，命中部分约 1/10~1/31 价），消息链按稳定性分层——(1) **稳定 system** = 基础提示词 + 低频注入（约束/硬约束/记忆/Skills/专家花名册），多轮间逐字节一致；(2) **历史消息**只追加不回写；(3) **易变尾块** = 每轮都变的内容（当前日期、权限模式提示、附件文档、当前打开文档），追加在消息序列末尾，不回写 `conv.messages`（不持久化、不进 UI 历史）。工具结果不再单独注入（已由 tool 消息承载于历史，重复注入会击穿前缀缓存）
- **缓存命中率观测**：`llm.ts` 在 chat/chatStream 成功后读取 usage 的 `prompt_cache_hit_tokens`（DeepSeek 系）或 `prompt_tokens_details.cached_tokens`（OpenAI 系），info 日志输出命中率；供应商中立，无相关字段则静默跳过
- Token 预算截断：历史消息预算 = `context_window × (1 - context_reserve_ratio)`，system 与易变尾块始终保留，历史消息从最近向最远累加直至预算耗尽；截断后迭代清理孤立 tool 消息（移除无配对 assistant 的 tool 结果、移除有未配对 tool_call_id 的 assistant）
- B4 截断保护：LLM 响应因 `max_tokens` 截断（`finishReason=length`）时，所有 `tool_call` 不执行并返回错误结果，禁止执行可能含截断参数的写工具
- 工具消息持久化：`tool_calls` / `tool_call_id` 存入 DB messages 表，跨轮次/跨重启保留完整工具调用上下文；Agent 延迟持久化（所有工具成功后才原子写入 assistant+tool 整组）
- **图片消息与像素预算（2026-09-18）**：`LLMMessage.attachments`（路径 + 元数据）与 `activeImageDataUrls`（**仅本次视觉运行**填充）都是本地字段，`wireMessages` 出网前剥离前者、按后者生成 `image_url` part（相对路径连本地结构都不外泄）。`prepareVisionContext` 只给**最新**用户消息编码 data URL，更早的带图消息降级为文本尾注 `[本消息附带图片：assets/xxx.png；如需查看请调用 view_image]`——**像素只发一次**，回看是 Agent 的按需动作。图片容量按 `IMAGE_TOKEN_ESTIMATE`(1000/张) 计，`countMessageImages`（activeImageDataUrls 优先，否则 attachments）保证同批图不重复计费，`countRequestTokens`（逐请求预算）与 `estimateMessagesTokens`（历史截断估算）共用该口径
- 多智能体元数据持久化：`agent_meta` 列（JSON）存最终 assistant 消息附带的团队讨论 transcript 快照，仅供前端历史回放重建讨论时间线，不进 LLM 上下文；`chat:history` 按「内存消息 ↔ DB 行 index + role 双重校验」zip 挂载
- 孤儿消息防御：Agent 中断/失败时 `trimOrphanToolMessages` 从末尾回溯清理未配对的 tool 消息
- 低频注入（稳定 system）：项目设计约束（`buildConstraintsContext`）、KeySettings 硬约束（排除当前/附件文档防自引用）、**用户记忆与项目背景（`buildMemoryContext`，三层优先级召回，总字数 ≤1500，标注"参考背景，非硬约束"；排序末位 id 决胜保顺序跨请求稳定）**、Skills 内容（B1 自适应：挂接 skills 总正文 ≤4000 字直接注入 XML 标签隔离正文；>4000 字只注入目录，Agent 用 use_skill 工具读取）、可派发专家花名册

### 斜杠命令

`/gdd [mini|standard] [描述]` · `/roundtable [议题]`（打开专家圆桌配置面板）· `/new` · `/clear` · `/help` · `/cancel`（引导模式退出）

### Agent 工具分组

- **CONTEXT_TOOLS**（工作笔记三件套，主 Agent 与专家均可用）：search_context_history、read_context_history、record_context_note
- **READ_ONLY_TOOLS**（ask 模式可用）：CONTEXT_TOOLS + search_docs、get_document、list_documents、get_current_project、use_skill、check_consistency、check_terminology、analyze_coverage、recall_memory、web_search、fetch_url、list_project_files、read_project_file、**list_project_images、view_image**（识图，见 docs/IMAGE-ATTACHMENTS.md）、spawn_agent、run_roundtable、simulate_players、ask_user
- **WRITE_TOOLS**（edit 模式可用）：上述 + create_document、edit_document、update_document、update_project、breakdown_game、save_memory、generate_image、edit_json_file、edit_spreadsheet、edit_docx_file、**delete_document**（危险删除，工具内确认卡片）、start_design_task、confirm_design_task、advance_design_stage、resume_task、record_design_question
- **SUB_AGENT_TOOLS**（专家子 Agent 白名单）：CONTEXT_TOOLS + search_docs、get_document、list_documents、get_current_project、check_consistency、check_terminology、analyze_coverage、recall_memory、web_search、fetch_url、list_project_files、read_project_file、post_message——不含派发工具（防递归）与 use_skill，**无任何写工具（专家只读），也不含 list_project_images/view_image/ask_user**（专家不并发改着触发视觉 API，问题统一由主 Agent 汇聚）；同时用于 agent.ts 的 effectiveAllowedTools（isSubAgent 分支）与 executeToolCall 权限闸
- **Tool executionMode**：Tool 接口含 `executionMode` 字段（`parallel` 默认 / `sequential`），Agent 据此决定并行或串行执行
- **check_consistency**：主动一致性自检工具，复用 `scanExactConflicts`（硬约束冲突）+ `buildConstraintsContext`（软约束摘要）。补齐 agent "能改也能审"闭环——edit_document/update_document 修改后可主动调用自检跨文档矛盾。归入 READ_ONLY_TOOLS，`executionMode: 'sequential'`（与同轮写工具串行，保证读到写入后的最新内容）
- **check_terminology**：术语/命名一致性校验（如"血量"vs"生命值"同义对候选），与 check_consistency（数值硬约束）互补；工具准备候选，Agent 用 LLM 判断同义关系后输出报告。归入 READ_ONLY_TOOLS，`executionMode: 'sequential'`
- **web_search / fetch_url**：READ_ONLY_TOOLS，Ask/Edit 均可用。基于 Tavily API（`src/services/tavily.ts`），突破 LLM 知识截止日期（典型场景：游戏拆解时搜集已上线游戏资料）。`executionMode: 'parallel'`；未配置 `tavily.api_key` 时返回明确错误
- **recall_memory**：READ_ONLY_TOOLS，Ask/Edit 模式均可用。Agent 检索长期记忆（用户偏好/设计决策/历史教训/项目脉络），支持 type/keyword/limit 过滤。默认只召回已确认记忆（includeUnverified=false）。归入 READ_ONLY_TOOLS
- **save_memory**：WRITE_TOOLS，仅 Edit 模式可用。Agent 主动保存值得记忆的信息（候选状态 verified_by_user=0，需用户审核）。防滥用：单对话上限 MAX_SAVE_PER_CONVERSATION=5。preference 类型强制 project_id=NULL（服务层 + 工具层双重保障）。归入 WRITE_TOOLS
- **generate_image**：AI 生图（智谱 CogView 同步 + 通义万相 DashScope 异步任务轮询，`src/services/image-gen.ts`），参数 prompt（≤800 字符）+ orientation（square/landscape/portrait，各 provider 尺寸预设映射）。按张计费——仅限用户明确要求时调用（工具描述防滥用软约束）。生成后强制下载转存 `projects/<projectId>/assets/`（远端 URL 临时链接会过期），返回相对引用 `assets/<file>` 供 edit_document 插入文档；渲染端 `renderMarkdown` 的 `resolveAssetImages` 将相对引用升级为 file:// URL 显示（文件名白名单防路径穿越，projectId 服务端白名单校验）。归入 WRITE_TOOLS，`executionMode: 'parallel'`；未配置 `imageGen.api_key` 时返回明确错误
- **list_project_images / view_image**：项目图片只读识图两件套（`src/agents/builtin-tools/vision-tools.ts` + 存储层 `src/services/project-image.ts`）。均归 READ_ONLY_TOOLS（Ask/Edit 可用）、**不进 SUB_AGENT_TOOLS**；`view_image` `executionMode: 'sequential'`。`view_image(path, question?)` 用 `vision.provider/model` 独立视觉模型识别一张 assets 图片，未配置或凭据不全时 `createLLMProviderFor(..., {required:true})` **fail-closed 返回中文指引**（不回退文本模型）。工具描述明确"当前消息已附带的图片模型能直接看到，不要重复调用"，历史图片与素材才需 list→view 按需读取。详见 [docs/IMAGE-ATTACHMENTS.md](docs/IMAGE-ATTACHMENTS.md)
- **delete_document**：危险写工具（`src/agents/builtin-tools/doc-delete.ts`）。归 WRITE_TOOLS（仅 Edit 模式），不进 SUB_AGENT_TOOLS（权限闸 + schema 双重拒绝），`executionMode: 'sequential'`。前置校验：有项目 / 文档存在 / 文档归属当前项目（跨项目删除拒绝）；删除前工具自己经 `requestAskUserReply`（复用 `chat:ask-user` 交互通道）弹确认卡片，取消/跳过/停止一律不删。成功返回 `documentDeleted: true` 并回调 `context.onDocumentDeleted(docId)`，chat.ts 据此清 `attachedDocIds` 并广播 `document:deleted`；`assets/` 图片不删
- **get_document 分页**：`max_length` 默认 8000（max 20000），支持 `offset` 参数分页读取超长文档；工具结果缓存上限 8000 字（agent.ts `MAX_TOOL_RESULT_CACHE`）
- **spawn_agent / run_roundtable / post_message**：多智能体协作三件套（`src/agents/builtin-tools/agent-team.ts`，详见 [docs/MULTI-AGENT.md](docs/MULTI-AGENT.md)）。spawn_agent 单点派发只读专家（Claude Code 式）；run_roundtable 确定性编排多轮圆桌（每轮专家并行、读讨论板快照互相回应，模拟事件发展）；simulate_players 玩家群像云试玩（内置 4 类玩家画像第一人称脑内试玩，kind=playtest，复用圆桌编排链路）；post_message 仅专家可用（主 Agent schema 永远不可见）。专家子 Agent 复用 `runAgentStream` 纯函数（独立上下文、maxIterations=6、`AbortSignal.any([父 signal])` 级联取消）；讨论过程经 `chat:team-update` 事件实时上屏，快照持久化到 `messages.agent_meta`（仅供前端回放，不进 LLM 上下文）；Ask 模式可用（专家只读所以链路安全）；取消/失败路径 `cancelTeamSessions` 不持久化讨论板
- **maxIterations 默认值**：20（原 5 → 10 → 20，docs/DESIGN-TASK.md M1 为任务级工作流加深）。Agent ReAct 循环最多迭代 20 轮，配合 get_document 分页与上下文工作笔记，让 Agent 能读全项目→写→自检→复检。注意：最坏情况下 maxIterations × max_length = 20 × 20000 = 400K 字工具结果可能入上下文，远超中文场景 context_window，逐请求预算（docs/CONTEXT-MANAGEMENT.md）与工具结果缓存上限是实际护栏，需监控长对话 token 消耗

### 设计拆解系统（Design Breakdown）

- **定位**：Agent 系统性引导用户完整拆解游戏设计，保证维度覆盖完整。详见 [docs/DESIGN-BREAKDOWN.md](docs/DESIGN-BREAKDOWN.md)
- **核心原则**：设计树是文档的"骨架视图"，不独立存储（单一数据源原则）；覆盖度是文档的投影，永不脱节
- **维度骨架**：`src/config/design-framework.yaml`（6 固定基线维度 + 5 品类扩展 roguelike/mmo/card/strategy/casual）；Zod schema 验证；core_gameplay 含 must_answer 的 `unique_hook` 问题（Unique Hook 删除测试："删掉它游戏还成立吗"，2026-08-29 加入——存量文档该项会显示未答，属预期行为）
- **parseDesignCoverage()**：纯函数，输入文档内容 + 框架 → 输出覆盖度报告。章节标题归一化匹配（带编号/不带编号）；2-gram 模糊匹配子章节到 key_question；未识别章节降级为"未分类"；充分性初判（<30 字 vague，≥30 字 sufficient）
- **parseMultiDocCoverage()**：跨文档聚合版本，输入 `MultiDocInput[]`（id+title+content）→ 聚合所有文档章节后统一分析。`DocSection` 带 `docId`/`docTitle` 来源标注；同维度多文档命中全部保留（不去重，重复本身是冗余信号）；输出 `sections_by_doc` 按文档分组便于前端展示来源
- **analyze_coverage 工具**：READ_ONLY_TOOLS。`doc_id`（单文档）或 `project_id`（项目级聚合，二选一）+ 可选 `exclude_doc_ids`（临时排除废弃草稿/笔记，不持久化）+ 可选 `genre`/`project_description`。Agent 据此引导用户补全缺失维度和未答必答问题
- **前端覆盖度面板**：`coverage-panel.js`，文档预览区按钮触发单文档分析；项目级入口触发 `document:analyze-coverage(projectId)` 跨文档聚合；展示维度完成度条形图 + 必答问题状态 + 来源文档标签 + 排除文档切换 + 点击跳转章节
- **副驾模式**：Agent 主动提示缺失维度但用户可跳过/直接生成；must_answer 完成度 < 60% 给警告但不阻止
- **跨文档决策要点**（详见 [docs/DESIGN-BREAKDOWN.md §5.5](docs/DESIGN-BREAKDOWN.md)）：(1) 默认全量项目文档 + 手动排除，不做多选 UI（80% 场景不需排除）；(2) 重复内容标注来源不去重（中文相似度判断不可靠 + 重复是冗余信号）；(3) 合并 `project_id` 参数到 `analyze_coverage` 而非新增独立工具（减少 Agent 工具选择负担）

### 游戏拆解系统（Game Breakdown，逆向还原已上线游戏）

- **定位**：与设计拆解（自审）逆向——拆解已上线游戏的设计决策，还原设计师心智模型。详见 [docs/GAME-BREAKDOWN.md](docs/GAME-BREAKDOWN.md)
- **与自审的本质区别**：自审是规范性（should-be，"该写的写了没"）；拆解是描述性（as-is）+ 推断性（why，"设计师为什么这么决策"）
- **双层维度框架**：`src/config/game-breakdown-framework.yaml`（6 描述维度 + 4 推断维度，Zod schema 验证）
  - 描述层（事实）：核心玩法/系统设计/数值/内容叙事/商业模型/技术实现
  - 推断层（决策还原，核心价值）：设计意图/权衡取舍/创新点/风险点
- **信息源标注机制**（混合驱动的可信度基础）：每条信息强制标注 `[事实]`/`[推断]`/`[未知]`。没有这个机制，拆解就变成 LLM 编故事
- **混合驱动工作流**：用户提供种子信息（游戏名+体验要点）→ Agent 用 LLM 知识填充并标注信息源 → 用户校准 [推断] → 补全 [未知] → 输出结构化文档
- **完整度衡量**：不能用覆盖度 %（决策还原度不可量化），改用三态标注 + 已确认比例（confirmed/total，需用户校准）
- **拆解深度限定 2 层**（决策→理由，不追问理由的理由），防止无限递归
- **game-breakdown.ts**：框架加载（`loadBreakdownFramework`）+ 空报告生成（`createEmptyBreakdownReport`）+ 完整度计算（`recalcBreakdownCompletion`）+ Markdown 渲染（`renderBreakdownMarkdown`）
- **breakdown_game 工具**：WRITE_TOOLS，Edit 模式可用（需创建文档）。工具只初始化拆解任务结构（输出框架维度清单 + 引导 Agent 填充），实际内容由 Agent 在对话中调用 LLM 完成，最后用 create_document 落盘。归入 WRITE_TOOLS
- **Ask 模式拆解**：Ask 模式不能调用 breakdown_game（写操作）。若用户只想分析不落盘，可用 Skills 引导 Agent 用对话形式输出
- **分阶段实施**：Phase 1（已落地）= 核心闭环（框架+工具+服务+测试）；Phase 2（未来）= 拆解完整度面板（三态可视化）+ 拆解与 GDD 关联 + 批量对比；Phase 3（未来）= 联网搜集补充（底层能力 `web_search` / `fetch_url` 已于 2026-08 落地，可直接复用）

### 多智能体协作系统（Multi-Agent，专家派发 + 圆桌推演）

- **定位**：主 Agent 可派发只读专家子 Agent（`spawn_agent`，Claude Code 式单点派发），或召开多专家圆桌（`run_roundtable`，确定性编排多轮会议，专家读共享讨论板互相回应，模拟方案推演）。详见 [docs/MULTI-AGENT.md](docs/MULTI-AGENT.md)
- **专家 = `role: agent` 的技能**：persona 即 SKILL.md 正文；9 个内置 skill 中 7 个已声明 `role: agent` + `icon`（恶魔代言人/创意发散/试玩分析官/系统五问/玩法与规则策划/经济与数值策划/关卡与遭遇策划）；策划案撰写与设计改动交接由主 Agent 使用；专家 system prompt = `src/prompts/expert-spawn-prompt.md` 模板（含协作纪律：只读沙盒、回应他人、不替用户决策）+ persona
- **内置技能随应用分发**：SKILL.md 收录在仓库 `src/builtin-skills/`（build 经 `copy-builtin-skills` 复制到 dist），`initSkillRegistry` 启动时按内容差异播种到 `data/skills/`（mtime 仅作技能扫描元数据，避免跨文件系统 1ms 舍入造成重复覆盖）（用户删除会恢复，自建技能不受影响）；frontmatter 带作者及适用时的上游来源
- **专家级模型绑定（两级，不同模型协作开会）**：技能 frontmatter `llm_provider`/`llm_model`（技能级默认，技能编辑器 UI 供应商下拉+模型输入）+ spawn/roundtable 参数对象 `{id, provider?, model?}`（会议级覆盖，圆桌面板逐专家配置；`expertRefSchema` = `z.union([字符串, 对象])`）。覆盖语义：对象带 provider 才接管（并清技能级 model 防跨供应商错配），provider 缺省时 model 单独传不生效。执行链路：`resolveExpertWithOverride`（experts.ts）写入 expert.llmProvider/llmModel → runExpertAgent 传 `providerId`/`model` → agent.ts runAgentStream 调 `createLLMProviderFor`（llm.ts，按供应商凭据构建**独立** LLMProvider 实例，凭据解析复用 `resolveProviderCredentials` 槽位 > 顶层镜像 > 预设兜底，temperature/max_tokens 沿用全局）→ 供应商未知/凭据缺失/缺模型名返回 ok:false → 回退主模型（`modelBinding.fallback=true`），agent-team.ts 上板系统消息「已回退主模型参会」+ 快照 `experts[].provider/model` 回写**实际生效**绑定（回退时=主模型），会议不中断；前端时间线专家名旁显示模型徽标。测试：`tests/create-llm-provider.test.ts`（工厂三分支+槽位优先级）、`tests/agent-team.test.ts` 模型绑定 describe（绑定成功/frontmatter/回退上板/roundtable 混合参数）、`tests/skill-loader.test.ts`（frontmatter 解析+写入往返）
- **专家间交流 = 共享讨论板（blackboard）**：每轮 spawn 专家时把讨论板快照注入任务简报，专家用 post_message 发言入板；快照 >6000 字符保留最近发言；专家忘发言时最终回答自动兜底上板（按专家+轮次去重）
- **确定性编排**：圆桌轮次循环在工具 handler 内实现（轮内专家并行、轮间同步），保证"多轮互相回应"不被 LLM 缩水成单轮；主 Agent 只做会前简报与会后汇总
- **安全边界**：专家只读（SUB_AGENT_TOOLS，无写工具）；三重递归防护（schema 不暴露 + isSubAgent 权限闸 + handler 校验）；`AbortSignal.any` 级联取消；Ask 模式可派发
- **成本控制**：专家 maxIterations=6、发言 ≤500 字纪律 + 2000 字硬截断、快照 6000 字符、专家发言异常保护上限 96 条（MAX_TEAM_MESSAGES，2026-09-10 起轮数不再按 12 条压缩）、圆桌 rounds ≤6 且专家数 ≤4 / 玩家试玩 ≤8（MAX_PLAYTEST_PLAYERS）；session.totalTokens 累计并在工具结果中提示
- **前端**：内嵌讨论时间线（chat.js `teamPanels` + ui.js `syncTeamPanels` 增量同步，`.team-panel`/`.team-msg` 暖棕系样式守单强调色铁律）；发言按"完成即整条上屏"，不做并行交错逐 token 流
- **结构化会议纪要（Phase ①）**：圆桌结束后 `run_roundtable` 同步 await `extractTeamMinutes`（`minutes.ts`，llm.chat + Zod 校验，失败降级无纪要），纪要随快照持久化到 agent_meta 并经 minutes 事件上屏；前端纪要卡三段式（共识/分歧/行动项）+ 一键「保存为文档」（document:create）/「存入记忆」（memory:create，design_decision）；纪要生成后主 Agent 总结保持简短不复述全文
- **玩家群像云试玩（Phase ③）**：`simulate_players` 工具 + `player-personas.ts` 内置画像（hardcore/casual/f2p/social，第一人称 profile）；runMeetingRounds 共享编排（圆桌/试玩同构：轮次循环+插话加时+纪要）；玩家 sim 模板纪律=玩家不是设计师、口语化真实反应、R2 互相影响后给留存/付费最终判断；圆桌弹层「专家圆桌/玩家试玩」模式切换
- **收敛检测（阶段⑤）**：`convergence.ts` 纯函数——每轮结束判定是否全员复读（字符 bigram Dice ≥0.82 视为复读，任何一位有新观点就继续，系统占位保守继续），`runMeetingRounds` 据此提前结束圆桌（加时轮不适用）；收敛提示作为系统消息上板
- **专家工具调用上屏（阶段⑤）**：`runExpertAgent` 转发 tool_start/tool_call 为 `expert_tool` 事件（不落讨论板/不持久化），前端占位卡经 getToolLabel 显示"读取文档中…"等活动状态 + spinner
- **主持人引导轮（阶段⑥）**：`chat:guide` IPC → `addModeratorGuidance`（【引导新议题】入板 + pendingGuidance 队列，截断 500 字）；`runMeetingRounds` 计划轮跑完后追加引导轮（上限 2，简报任务=原议题+新议题附注，指令声明新议题优先）；引导轮跳过收敛检测（防新议题误杀）；前端插话模式 `>` 前缀路由发引导
- **轮数自定义与上限口径（阶段⑥ 收尾）**：圆桌面板轮数可自定义 1-6（`run_roundtable` schema max 6；`simulate_players` 保持 max 3，超 MAX_TEAM_MESSAGES 组合自动压轮）；成本预估按"参会者 ×（计划轮+0.5）"含加时期望；发言上限硬闸覆盖全部路径——专家自动兜底上板满员即拦（返回失败占位），主持人插话满员挤掉最早专家发言（插话保证可见）
- **会议模板（Phase ④）**：圆桌弹层模板行——内置 4 预设（立项会/系统评审会/试玩复盘会/玩家试玩）+ 用户自定义模板（localStorage `linggan.teamTemplates`，UI 级偏好数据不入 SQLite）；选中即预填（参会者按可用列表取交集）、「▶」按模板一键召开（仍走结构化请求→主 Agent 既有链路）；发送前成本预估确认弹窗（参会者×轮数×1万 tokens/人/轮 粗估）
- **专家库 UI（Phase ④）**：技能编辑器「作为可派发专家」勾选 + 图标输入（skill:create/update 携带 role/icon 写 frontmatter，update 空串 role=取消身份）；技能面板「图标+专家」徽标（listExperts overlay）+「全部/可派发专家」筛选芯片
- **UI/UX 设计规范（2026-09-02 固化，详见 docs/MULTI-AGENT.md §5）**：team/roundtable 系禁 10px 字号与 spinner（脉动点/三点动画替代）；取消保留半场讨论（快照挂取消消息 agent_meta，session_end 带 status）；历史纪要可补沉淀（伪面板注册）；面板可折叠（完成自动折叠/回放默认折叠）；插话模式有徽标+可见发送按钮；状态条 role=status
- **会中插话（Phase ②，用户主持人化）**：圆桌进行中经 `chat:interject` IPC 把用户发言以 moderator 角色写入讨论板（`addModeratorInterjection`，署名「主持人（你）」），下一轮专家简报自动携带并优先回应；插话落在计划最后一轮时编排器自动加时 1 轮（rounds+1 封顶）；前端在圆桌活跃期把输入框切到插话模式（Enter 走插话、发送按钮仍是停止）；插话只入讨论板（随 agent_meta 回放），不进对话消息流
- **UI 快捷入口**：输入区工具栏「圆桌」按钮（`roundtable.js`，模型切换器旁）弹层配置参会专家（勾选，`skill:listExperts` 实时读盘）/ 轮数（2/3）/ 议题（留空取输入框内容）→ 发送结构化请求由主 Agent 调用 run_roundtable（不走独立编排 IPC，保持单一编排入口 + 复用流式/持久化/汇总链路）；`/roundtable [议题]` 斜杠命令与 /help 文案同步

### Skills 系统

- **判断与表达（2026-09-15）**：主 Agent 可给明确推荐，但不代用户批准；文案改写直接交付正文，工具进度不逐次套话。纪要读取完整已保存发言与未完成状态、正文回传主 Agent；共识须明确支持，系统通知不算发言失败。设计原则、成本边界与真实模型评测方式见 [docs/AGENT-QUALITY.md](docs/AGENT-QUALITY.md)。

- **垂直策划技能（2026-09-11）**：`src/builtin-skills/` 共 9 个内置技能；新增 `gdd-author` / `gameplay-rules` / `economy-balance` / `level-encounter` / `design-change-handoff`，其中中间 3 个可派发（共 7 位专家）。默认沿用按需读取与用户挂接，不全量强制注入。策划主案、详细数值/配置、逐项改动交接分开维护，主案保留理解规则必需的数字；不强制固定章节、观点数量或额外文件。普通聊天与 `/gdd` 均适用。来源、适配与验收见 [docs/BUILTIN-GAME-DESIGN-SKILLS.md](docs/BUILTIN-GAME-DESIGN-SKILLS.md)。圆桌显示全部专家，单场仍限 4 位；玩家试玩仍限 8 位。
- 用户可创建可复用 Prompt 模板（frontmatter + markdown 正文），支持 `defaultAttached`（新对话默认挂接）和 `conversation_skills`（按对话启用）
- frontmatter Zod schema：`name` / `description`（必填）+ `version` / `author` / `tags` / `role` / `icon`（可选；`role: agent` 表示可作为只读专家被 spawn_agent / run_roundtable 派发，`icon` 为讨论时间线 lucide 图标，见 docs/MULTI-AGENT.md）
- 无 `trigger` / `enabled` 字段（v1 决策：自动挂接是用户偏好非 skill 属性）
- **上下文注入解析契约**：chat-context 经 `resolveConversationSkillContext(conversationId, activeSkillIds)` 获取「挂接组 + 可推荐组」——挂接组按对话挂接集解析（activeSkillIds 优先，兜底查 conversation_skills 表），**不可退化为无参 `resolveForConversation()`**（无参 = 只返回默认挂接集，对话级挂接会全部丢失，2026-08-29 修复的回归）；可推荐组 = 全量技能减挂接集，以目录形式注入供 use_skill 读取。恢复已有对话时 activeSkillIds 以 DB 挂接集为准（跨重启保留手动挂接），无记录时播种默认挂接集

### 长期记忆系统（Agent Memory，跨会话累积）

- **定位**：Agent 跨会话累积用户偏好/设计决策/历史教训/项目脉络，区别于 KeySettings（硬约束数值）与 doc_summaries（文档摘要软约束）。Memory 为"软背景"，影响生成风格/方向，不参与冲突检测，注入 prompt 时标注"参考背景，非硬约束"
- **与 KeySettings 边界铁律**：数值（血量=100）→ key_settings（硬约束，可被 check_consistency 校验）；方向（战斗用回合制）→ agent_memories（软背景）
- **记忆类型（4 类，GDD 领域化）**：
  - `preference` 用户偏好（跨项目，project_id=NULL）：风格/格式/沟通习惯
  - `design_decision` 设计决策（项目级）：方向性选择
  - `lesson` 历史教训（项目级或跨项目）：避免重蹈覆辙
  - `project_arc` 项目脉络（项目级）：项目演化轨迹
- **可靠性来源**：(1) `verified_by_user` 标记：Agent 自动保存的候选（0）vs 用户确认/手动新增（1）；(2) `importance` 1-5：影响召回优先级，Agent 保存默认 3，用户手动新增默认 4；(3) `use_count` + `last_used_at`：召回反馈信号；(4) 单对话 `save_memory` 上限 5 次，防 LLM 滥用污染记忆池
- **领域规则**：`preference` 类型强制 `project_id=NULL`（服务层 `createMemory` + 工具层 `save_memory` 双重保障，避免每个调用点重复判断）
- **召回策略（GDD 场景特化三层优先级）**：
  1. 当前项目的 design_decision + project_arc（最高优先级）
  2. 跨项目 preference（次高）
  3. 当前项目的 lesson（避免重蹈覆辙）
     按 importance DESC, last_used_at DESC, use_count DESC 取 top N，总字数 ≤ `MAX_MEMORY_CONTEXT_CHARS`(1500)
- **召回默认仅已确认**：`includeUnverified=false`，未审核候选不进入上下文注入
- **工作流**：Agent 对话中主动 `save_memory`（候选）→ 用户在记忆面板 `verify`/`edit`/`delete` → 入库后作为软背景注入；或用户手动 `memory:create`（直接已确认）；或 `memory:extract` 从对话历史 LLM 提取候选
- **召回后反馈**：每次召回成功后同步更新 `use_count = use_count + 1` 和 `last_used_at`，作为后续召回排序信号
- **用户记忆管理面板**：`memory.js`，抽屉式 UI（参考 KeySettings 抽屉模式），支持列表/按类型筛选/关键词搜索/编辑/删除/手动新增/候选审核；订阅 `memory:extracted` 和 `memory:changed` 事件实时刷新

### 关键设定数值池（KeySettings，硬约束）

- **定位**：项目级硬约束数值池，区别于 doc_summaries（LLM 自治摘要，软约束）。KeySettings 为 LLM 提取候选 + 用户审核入库，注入 prompt 时标注"必须原样使用"
- **可靠性来源**：(1) `concept` 作为项目内归并键（UNIQUE(project_id, concept)，同一概念只有一个权威值）；(2) `verified_by_user` 标记，未审核候选不进入硬约束池；(3) `source_quote` 原文摘录供用户审核对照；(4) 主文档更新时 diff 旧/新值，标记子文档"待同步"（document_sync_status 表）
- **value_type**: `number` | `formula` | `enum` | `string`
- **工作流**：`key-settings:extract`（LLM 从文档提取候选）→ 用户 `verify`/`reject`/`updateAndVerify` → 入库后作为硬约束注入 Agent 上下文
- **同步状态**：主文档数值变更后，依赖该数值的子文档打"待同步"标记，`syncStatusList` 查询项目级待同步清单

### 项目级总览摘要（ProjectSummary，项目级认知层）

- **定位**：跨文档综合，输出项目整体蓝图（项目定位/核心玩法/主要系统/关键设计决策/覆盖状态），帮助用户快速回忆项目全貌
- **与 doc_summaries 区别**：doc_summaries 是单文档摘要（用于跨文档约束注入，软约束）；ProjectSummary 综合所有文档的标题 + 单文档摘要，输出项目级总览
- **与 KeySettings / agent_memories 区别**：KeySettings 为硬约束数值池；agent_memories 为跨会话软背景；ProjectSummary 不参与约束检测，仅作为"项目级认知"层
- **缓存策略**：`project_summaries` 表缓存；文档 create/update/delete 时调 `invalidateProjectSummary`（document.ts 已接入）删除缓存行；下次 `getProjectSummary` 检测 `source_doc_ids` 与当前项目文档清单不一致则视为过期返回 null，由 UI 决定是否触发重新提取
- **异步提取**：`extractProjectSummary` 调 LLM（temperature=0.3, max_tokens=2000），结果通过 `project:summary-extracted` 事件推送；UI 抽屉 `project-summary-panel.js` 订阅事件刷新
- **入口**：titlebar-right 「项目总览」按钮（与「长期记忆」「设置」同级），抽屉式 UI（复用 `.ks-drawer*` 样式）

### 数据层规范

- SQLite 启用外键：`PRAGMA foreign_keys = ON`
- **数据库表（18 张）**：projects / documents / conversations / messages / doc_chunks（向量分块）/ doc_versions（版本历史）/ **skills** / **conversation_skills** / **doc_summaries**（文档摘要缓存，软约束）/ **key_settings**（项目级硬约束数值池，用户审核入库）/ **document_sync_status**（文档待同步状态）/ **agent_memories**（Agent 长期记忆，跨会话累积，软背景）/ **project_summaries**（项目级总览摘要缓存，文档变更时失效）/ **design_tasks** + **design_questions**（设计任务系统）/ **context_notes** + **context_note_coverage**（任务工作笔记）/ **message_attachments**（消息图片附件）
- **project_summaries 表**：`project_id`(PK，FK→projects ON DELETE CASCADE) / `summary` / `doc_count` / `source_doc_ids`(JSON) / `updated_at`；无独立索引（PK 即查询键）
- **message_attachments 表**：`id`(前缀 `att_`) / `message_id`(FK→messages CASCADE) / `conversation_id`(FK→conversations CASCADE) / `project_id`(FK→projects CASCADE，允许 NULL) / `kind`(CHECK 目前仅 `'image'`) / `path`(项目内相对路径 `assets/xxx.png`) / `media_type` / `size_bytes` / `created_at`；索引 message_id、conversation_id；**只存路径与元数据，base64 像素绝不入库**
- 主键：TEXT 类型 UUID，格式 `{prefix}_{uuidWithoutDashes.slice(0,16)}`（前缀 `proj_` / `doc_` / `ver_` / `conv_` / `msg_` / `mem_` / `att_`）
- 外键级联：projects 删除→documents/conversations/agent_memories 级联；documents 删除→messages/doc_chunks/doc_versions 级联；messages/conversations 删除→message_attachments 级联（磁盘上的图片文件本身不删，可被其他消息与文档复用）
- **agent_memories 表**：`id` / `project_id`(NULL=跨项目) / `type`(preference/design_decision/lesson/project_arc) / `content` / `source_conversation_id` / `importance`(1-5) / `verified_by_user`(0=候选/1=已确认) / `last_used_at` / `use_count` / `tags`(JSON) / `created_at` / `updated_at`；索引：project_id / type / importance DESC
- **写入防抖**：500ms debounce；退出时 `closeDatabase()` flush；失败最多重试 5 次；原子写（`.tmp` + rename）
- 文档文件名：标题非法字符 `<>:"/\|?*` 替换为 `_`
- 版本历史：内容变化自动快照，最多 30 个；回滚通过 `updateDocument(reason='rollback')` 创建新快照；原因标签 `create` / `manual_edit` / `ai_edit` / `gdd_generate` / `rollback`
- GDD 流式生成：`skipSnapshot: true`，最终一次性写入
- 向量索引：create/update 后 `indexDocument()` 异步执行，失败仅 log warn；删除文档必须 `removeDocumentChunks()`
- 对话自动命名：首条用户消息后，若标题为「新对话」取前 20 字

### 流式事件通道（主→渲染）

- chat: `stream-token` / `stream-done` / `stream-error` / `thinking-update` / `thinking-token` / `reasoning-token` / `mode-changed` / `ask-user`（ask_user 与 delete_document 共用的交互卡片；回答经 `chat:answer-ask-user` 回传）/ `edit-selection:token|done|error` / `team-update`（多智能体协作事件：session_start / expert_spawn / message / round_start / round_end / session_end / minutes_start / minutes（圆桌结构化纪要），由工具 handler 经 emitToRenderer 广播，**emitToRenderer 必须缓存 import promise**——同一 tick 连续 emit 时重复动态 import 有模块加载竞态，只有首条事件能送达）
- **`chat:stream-error` 携带 `code`**：图片相关闸口码 `VISION_NOT_CONFIGURED`（未配置识图模型）/ `IMAGES_UNSUPPORTED_PATH`（斜杠命令、引导模式、专家圆桌带图）/ `PROJECT_REQUIRED` / `INVALID_IMAGE`，前端据此保留输入区图片草稿并给出中文指引
- document: `streaming-start` / `streaming-update` / `streaming-error` / `ai-updating` / `ai-preview` / `ai-done` / `created` / `updated` / **`deleted`**（`delete_document` 删除成功后推送 `{ documentId, title }`，渲染端 `document.js` 据此刷新文档树、关闭该文档、清附件）
- key-settings: `key-settings:extracted` / `key-settings:sync-status-changed`
- memory: `memory:extracted`（从对话提取记忆候选完成）/ `memory:changed`（记忆列表变化：create/update/verify/delete/extract）
- project: `project:summary-extracted`（异步项目总览提取完成，含 `{projectId, success, summary?, error?}`；订阅者：`project-summary-panel.js`）
- window: `maximized-changed`

### 安全规范

- 外部 URL：仅 `http:` / `https:`，走 `openExternalSafe()` 白名单
- 用户可见错误：必须 `escapeHtml()` 防 XSS
- 禁用 Electron 原生 `prompt()`/`alert()`/`confirm()`，用自定义模态框（支持 `danger` 类型）
- **权限模式隔离**: ask 模式绝不能调用写工具（builtin-tools.ts 分组 + chat.ts allowedTools 双重保障）
- `setWindowOpenHandler`: 所有新窗口走 `openExternalSafe`，默认 `action: 'deny'`

### UI 规范（渲染进程）

- CSS 变量优先：`--color-*` / `--radius-*` / `--space-*`，禁止硬编码颜色
- 按钮类名：`.btn-primary` / `.btn-secondary` / `.btn-danger` / `.btn-ghost`，小按钮加 `-sm`
- **按钮执行细则（2026-08-29 评审确立）**：`.btn-danger` 必须自足完整（不得依赖与 `.btn-primary` 组合生效，曾致确认模态主按钮样式整体失效）；danger 文字用 `--color-on-error`、hover 用 `--color-error-hover`（加深而非变浅，保对比度）；`.btn-sm` 为通用小尺寸修饰符（与其他按钮类组合，写在 class 末位）；error 作深底文字一律 `--color-error-text`
- **设置弹窗保存栏（2026-08-31 修复）**：`.settings-footer` 吸附底栏（sticky，`.modal` 自身是滚动容器）常驻「保存配置」，滚动到 Tavily / AI 生图等低处分区时始终可见；`setupSettingsEvents` 的脏检测监听**必须覆盖全部设置字段**（新增设置分区时同步把字段 id 加进 fields 清单，否则改动不会点亮保存按钮，但关闭确认仍会报未保存——Tavily/AI 生图曾踩此坑）
- **对比度红线（WCAG AA）**：正文/控件文字对实际渲染背景 ≥4.5:1，改色后必须跑 `node scripts/contrast-check.mjs` 复测；UI 最小字号 11px（`--text-xs`），禁止 8-10px
- **transition 铁律**：多属性 transition 必须逐属性带时长（`transition: a var(--x), b var(--x)`），裸属性列表不产生过渡（2026-08-29 已修 42 处）
- **模态规范**：右上角 `.modal-close` 关闭按钮 + Esc 双通道；确认按钮文案须复述动作（showConfirm 按标题自动推导，可用 `options.okLabel` 覆盖）
- **抽屉规范**：新抽屉一律用 `openDrawerPanel(id, overlayId)` / `closeDrawerPanel()`（utils.js，含 M6 互斥；projectId 校验须在 helper 之前），禁止复制开关逻辑；加载态用 `.thinking-indicator` 三点（禁 spinner/永久动效）
- **错误文案公式**：发生了什么 → 为什么 → 怎么办，禁止裸「操作失败/加载失败」
- **UI 评审基线**：docs/UI-UX-REVIEW.md（2026-08-29，P0-P3 分级发现 + 证据截图 docs/ui-review-2026-08/screens/）；styles.css 拆分（tokens/base/components/panels 多 link）已评估、因分节标记稀疏有级联顺序风险而推迟，拆分前先补分节注释
- 图标：lucide，`data-lucide` 属性统一渲染
- 模态框：`.modal-overlay` + `.modal-container`，支持点击遮罩 / Esc 关闭
- 消息提示：统一 `toast()`
- 主题：仅暗色（Draft Desk 暖棕画布 `#1A1510` + 黄铜强调 `#D4A853`，详见 docs/UI-UX-DESIGN.md §9 裁决）；**界面禁止终端符号装饰（`//`、`$`）**；等宽字体仅用于代码块/斜杠命令/数值等技术标识，UI 文案一律 `--font-body`；reasoning-card 低饱和冷灰蓝是单强调色铁律的唯一显式例外（2026-08-29 裁决）
- 窗口：无边框，自定义标题栏

### 初始化顺序（强制）

`setDataPath → loadConfig → initDatabase → registerIpcHandlers → registerBuiltinTools → createWindow`，严格按序防竞态。开发环境在 `app.whenReady()` 前调 `app.setPath('userData', dataRoot)`。

### 开发环境检测

用 `process.execPath` 正则 `/[\\/]node_modules[\\/]electron[\\/]/`，**不要用 `app.isPackaged`**（Electron 43 兼容问题）。

### Windows 路径铁律（必须遵守）

- 所有路径操作必须用 Node.js `path` 模块（`path.join` / `path.normalize` / `path.resolve` / `path.dirname` / `path.isAbsolute`）
- 禁止字符串字面量直接写 `\` 判断（会触发 JS SyntaxError），用 `\\` 转义或改用 path 方法
- 禁止二次拼接路径：IPC 层传完整路径（含扩展名），服务层不得再 `path.join(dataDir, xxx)`，避免 `data/data/xxx.db` 重复目录
- **DB 存量绝对路径不可信**：`documents.file_path` 等创建期写入的绝对路径在目录迁移后会全部失效，读取/删除/改名必须实时推导（`resolveDocFilePath`：存量路径存在 > 当前目录推导存在并回写自愈 > 按缺失处理）——2026-08-29 项目 D:→E: 迁移后全库文档读不到的根因
- 路径 bug 第一步：同时打印「前端传入值」和「后端 resolve 后的绝对路径」对比
- 跨平台：代码中硬编码分隔符用 `/`，读写磁盘让 path.join 处理

### 字数统计

中英文混合：中文字符（`\u4e00-\u9fa5`）每字算 1，英文连续字母串每词算 1。

### 快捷键

`Ctrl/Cmd+K`（聚焦搜索 / 选区编辑触发器，有选区时触发选区编辑）· `Ctrl/Cmd+B`（侧边栏）· `Ctrl/Cmd+Shift+B`（文档面板/右预览栏，隐藏时打开文档或选区编辑会自动展开）· `Ctrl/Cmd+N`（新对话）· `Ctrl/Cmd+E`（切换 Ask/Edit）· `Ctrl/Cmd+Shift+E`（选区编辑备选）· `Esc`（关闭模态框/取消编辑/清除搜索）

### 日志

- 主进程用 `pino`，必须监听 `uncaughtException` / `unhandledRejection`
- 渲染进程需 `window.onerror` / `unhandledrejection` 全局处理
- 数据库保存失败记 error 但不崩溃（重试机制）

### 测试策略

- 核心安全路径必须有回归保护：权限隔离、Provider 适配、选区匹配器、对话状态机、上下文构建、孤儿消息清理、DB 迁移、Skills 加载/注册、流式思考、HTML 转义、关键设定提取、设计覆盖度解析、Agent sequential 调度、**长期记忆（CRUD/召回/提取/防滥用/recall_memory 工具/save_memory 工具权限隔离）**、**多智能体（SUB_AGENT 权限隔离/递归防护/圆桌编排/讨论板快照/session 生命周期）**、**备份（触发/保留/导出）、术语一致性、联网搜索工具、生图服务与 generate_image 工具、Embedding 纯计算、图片附件（存储层 magic bytes/大小/张数/路径穿越 + chat.ts 四类闸口码 + 像素只发一次 + 跨重启附件回放）、识图工具 fail-closed、delete_document 确认卡片全路径**
- **跨平台测试铁律（2026-08-29 CI 首跑教训）**：被 mock 的路径若被被测代码用真实 fs 消费，Windows 会按"当前盘符相对路径"解析（`/mock/skills` → `E:\mock\skills` 静默创建成功 = 假通过 + 污染磁盘），Linux CI 上则 EACCES 失败。需要真实 fs 的测试一律用 `os.tmpdir()` 下唯一临时目录（拼 pid + 时间戳），断言目录真实创建，finally 中清理。**换行符同理**：仓库 LF 由 `.gitattributes eol=lf` 保证，测试不要假设工作区换行符
- 新增功能涉及上述路径时，必须同步补测试；CI 红 = 阻塞合并
