# 灵感 Linggan 架构设计文档

## 1. 概述

### 1.1 产品定位

**灵感 Linggan** 是一款面向游戏制作人/主策划的**桌面端本地 AI 助手**，核心能力是生成、管理和迭代游戏设计文档（GDD）。

- **形态**：Electron 桌面应用（Windows / macOS / Linux）
- **用户**：游戏制作人、主策划、资深策划
- **数据存储**：完全本地（SQLite + Markdown/JSON/Excel/CSV/TSV/DOCX 项目文件）
- **AI 能力**：接入大语言模型 API，支持 GDD 生成、智能问答、文档迭代和结构化项目文件的受控读写

#### 阶段定位（2026-07 决策）

产品采用**分阶段演进**策略，避免一次性引入团队协作复杂度稀释单机体验：

| 阶段                    | 定位                | 核心能力                                                           | 状态      |
| ----------------------- | ------------------- | ------------------------------------------------------------------ | --------- |
| **当前阶段（Phase 1）** | 个人 AI Agent 助手  | GDD 生成、文档管理、知识库问答（RAG）、文档迭代                    | ✅ 进行中 |
| **未来阶段（Phase 2）** | 团队协作 GDD 工作台 | 在个人能力基础上叠加：GDD 流转到团队（飞书等）、多人评审、任务联动 | 📋 规划中 |

> **决策依据**：GDD 的终极价值在团队对齐，但"生成+迭代"的高频痛点在个人。先用 Phase 1 把个人 Agent 体验做到极致（含选区级编辑），再以已沉淀的文档资产为锚点引入协作，避免过早陷入权限/同步/冲突合并的复杂度泥潭。团队协作**确定要做**，但不是现阶段重点。

架构优化执行记录与当前批次：[ARCHITECTURE-OPTIMIZATION-EXECUTION.md](ARCHITECTURE-OPTIMIZATION-EXECUTION.md)；设计决策索引：[adr/README.md](adr/README.md)。

### 1.2 设计原则（第一性原则推导）

| 原则                                               | 推导过程                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本地优先**                                       | 事实1：GDD 是游戏团队的核心资产，数据敏感<br>事实2：本地应用不需要服务器，部署成本为零<br>结论：业务数据存于本地；调用 LLM、Tavily 搜索/抓取或 AI 生图服务时按功能联网                                                                                                                                                           |
| **个人优先，团队演进**                             | 事实1：制作人/主策划的个人深度使用是高频痛点，团队协作是低频但终极价值<br>事实2：一次性引入多用户体系会大幅增加复杂度（权限/同步/冲突），稀释单机体验<br>事实3：已沉淀的文档资产是引入协作的最佳锚点<br>结论：Phase 1 聚焦个人 Agent 体验做到极致，Phase 2 再叠加团队协作                   |
| **对话即操作（生成阶段），选区即编辑（迭代阶段）** | 事实1：AI 时代最自然的"从 0 到 1"交互是对话<br>事实2：但 GDD 迭代是"从 1 到 100"的高频操作，用户心智是"改这一段"而非"描述我想改什么"<br>事实3：Cursor 的 Inline Edit 比 Chat 更高频，证明迭代场景选区编辑优于纯对话<br>结论：生成阶段以对话为主界面；迭代阶段引入选区级 AI 编辑作为一等交互 |
| **文档常驻**                                       | 事实1：用户的核心工作对象是 GDD 文档<br>事实2：每次生成/迭代后，用户都想看文档<br>结论：右侧文档预览常驻，减少切换成本                                                                                                                                                                      |
| **渐进式复杂度**                                   | 事实1：新用户需要简单上手<br>事实2：老用户需要深度功能<br>结论：基础功能直接可见，高级功能通过菜单/快捷键/对话指令触达                                                                                                                                                                      |

### 1.3 技术栈选择

| 层            | 技术                                               | 选择理由                                                        |
| ------------- | -------------------------------------------------- | --------------------------------------------------------------- |
| 桌面框架      | Electron 43                                        | 100% 复用现有 Node.js 代码，开发速度最快                        |
| 主进程        | Node.js v20+ + TypeScript 5.5 (strict)             | ESM 模块，现代特性支持                                          |
| 渲染进程      | 原生 HTML/CSS/JS                                   | 多文件模块化架构，零构建，修改即生效（2026-07-12 从单文件拆分） |
| 数据库        | SQL.js (SQLite WASM)                               | 纯文件数据库，零编译依赖，500ms debounce 写入                   |
| LLM 接入      | OpenAI 兼容协议                                    | 通用于 DeepSeek/OpenAI/本地 Ollama 等，流式输出                 |
| Embedding     | @xenova/transformers                               | 本地运行向量模型，异步索引，不阻塞主流程                        |
| 参数验证      | Zod                                                | 所有 IPC 参数验证、配置 Schema 验证                             |
| 日志          | Pino + pino-pretty                                 | 结构化日志                                                      |
| Markdown 渲染 | marked.js + highlight.js                           | 固定版本并随应用本地交付，离线可渲染                                          |
| 结构化文件    | jsonc-parser + ExcelJS/SheetJS + docx/JSZip/xmldom | JSON 定点编辑、Excel/CSV 读写、旧 XLS 只读、DOCX OOXML 定点修改 |
| 取消控制      | AbortController                                    | 用户可中断 LLM 生成                                             |
| 配置          | js-yaml                                            | YAML 格式配置文件                                               |
| 打包工具      | electron-builder                                   | 社区最成熟，支持 NSIS/DMG/AppImage 多平台打包                   |

> **为什么不选 Tauri？**
> 第一性原则推导：
>
> - 事实1：我们的后端全是 Node.js，Tauri 需要用 Rust 重写
> - 事实2：当前阶段的核心目标是「快速验证产品」，不是「优化安装包体积」
> - 事实3：游戏制作人的电脑都是 512GB/1TB 起步，100MB 的安装包完全不是问题
> - 结论：Electron 的开发效率优势（≈快 3-5 倍）远大于体积劣势

---

## 2. 系统架构

### 2.1 总体架构图

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Electron 主进程                              │
│  （Node.js 环境，所有业务逻辑）                                    │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │                    初始化顺序（强制）                        │   │
│  │  setDataPath → loadConfig → initDatabase                    │   │
│  │    → registerIpcHandlers → registerBuiltinTools             │   │
│  │    → createWindow                                           │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │              对话内存状态管理 (conversation-state)          │   │
│  │  ┌─────────────────────────────────────────────────────┐   │   │
│  │  │  Map<conversationId, ConversationState>             │   │   │
│  │  │  • messages: LLMMessage[] (含system prompt)         │   │   │
│  │  │  • permissionMode: 'ask' | 'edit' (权限模式)        │   │   │
│  │  │  • attachedDocIds: string[] (附件文档)              │   │   │
│  │  │  • guideState/guideMode (GDD引导状态)               │   │   │
│  │  │  • abortController (取消控制)                       │   │   │
│  │  │  • lastCreatedDocId/lastUpdatedDocIds               │   │   │
│  │  └─────────────────────────────────────────────────────┘   │   │
│  │  并发保护：新消息到达时先abort()上一个请求                  │   │
│  │  状态清理：删除对话/项目时同步abort并清理内存               │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                           │                                         │
│  ┌────────────────────────▼───────────────────────────────────┐   │
│  │                      业务服务层                              │   │
│  │                                                             │   │
│  │  ┌─────────────────────────────────────────────────────┐   │   │
│  │  │              Agent 编排（流式ReAct循环）              │   │   │
│  │  │  • 增量解析tool_calls：id+name就绪即触发UI spinner  │   │   │
│  │  │  • 参数JSON解析成功立即执行工具（无需等待完整响应）  │   │   │
│  │  │  • 内容缓冲：检测到tool_call时flush为thinking文本   │   │   │
│  │  │  • executionMode 调度：按需串行或 Promise.all + 有序 tool 消息组装     │   │   │
│  │  │  • 错误自修复：参数错误重试/文档错误重查（最多2次）  │   │   │
│  │  │  Ask模式（只读工具）/ Edit模式（读写工具）            │   │   │
│  │  └──────────────────────┬──────────────────────────────┘   │   │
│  │                         │                                   │   │
│  │  ┌──────────────────────▼──────────────────────────────┐   │   │
│  │  │                    工具系统（动态注册）                │   │   │
│  │  │  只读(ASK): 文档搜索/读取 + 项目文件列出/读取       │   │   │
│  │  │  写(EDIT): 上述 + Markdown/JSON/表格/DOCX 定点改写  │   │   │
│  │  │  项目: get_current_project                           │   │   │
│  │  └──────┬───────────┬───────────┬──────────────────────┘   │   │
│  │         │           │           │                          │   │
│  │  ┌──────▼──┐  ┌─────▼─────┐  ┌──▼──────────────┐          │   │
│  │  │GDD生成器│  │ LLM 服务   │  │  RAG 检索       │          │   │
│  │  │引导式  │  │(统一接口)  │  │ (向量检索)      │          │   │
│  │  │模板渲染│  │流式/非流式 │  │ 异步索引        │          │   │
│  │  └─────────┘  └───────────┘  └─────────────────┘          │   │
│  │                                                             │   │
│  │  ┌─────────────────────────────────────────────────────┐   │   │
│  │  │ 项目/文档/对话管理  CRUD + 版本历史 + 向量索引触发   │   │   │
│  │  └─────────────────────────────────────────────────────┘   │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                           │                                         │
│  ┌────────────────────────▼───────────────────────────────────┐   │
│  │                      数据层                                 │   │
│  │                                                             │   │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────┐     │   │
│  │  │ SQLite      │  │ Embedding   │  │ Markdown        │     │   │
│  │  │ (sql.js)    │  │ (本地模型)  │  │ 文件存储         │     │   │
│  │  │ 500ms防抖   │  │ indexes/    │  │ projects/       │     │   │
│  │  │ 外键CASCADE │  │ 异步索引    │  │  安全文件名处理  │     │   │
│  │  └─────────────┘  └─────────────┘  └─────────────────┘     │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                           │                                         │
│  ┌────────────────────────▼───────────────────────────────────┐   │
│  │                   IPC 服务层                                │   │
│  │  （6个模块：project/document/chat/conversation/            │   │
│  │    config/template；conversation-state为内部状态模块）       │   │
│  └─────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
                              │
                     IPC (进程间通信)
                              │
┌─────────────────────────────────────────────────────────────────────┐
│                      Electron 渲染进程                              │
│  （Chromium 环境，负责 UI 渲染和用户交互，contextIsolation: true）  │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │              统一工作台（单文件 index.html）                │   │
│  │                                                             │   │
│  │  ┌─────────────────────────────────────────────────────┐   │   │
│  │  │ 自定义标题栏 (无边框窗口 frame:false)                │   │   │
│  │  │ [≡ 菜单] [Logo] [项目切换器] [🔍搜索] [⚙设置] [─□✕] │   │   │
│  │  ├──────────┬──────────────────────────┬─────────────────┤   │   │
│  │  │ 左栏     │   中栏                    │   右栏          │   │   │
│  │  │ 对话导航  │   AI 对话                 │   文档预览/编辑  │   │   │
│  │  │ (可折叠)  │   (流式渲染+思考动画)     │   (Markdown+编辑)│   │   │
│  │  │ 项目切换  │   Ask/Edit模式切换        │   AI编辑预览    │   │   │
│  │  │          │   📎附件区域(Edit模式)     │   版本历史      │   │   │
│  │  └──────────┴──────────────────────────┴─────────────────┘   │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ 模态框层：新建项目 / 设置 / 版本历史 / 确认框 / 欢迎页     │   │
│  └─────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

### 2.2 模块职责

#### 主进程模块

| 模块               | 路径                                                                                                 | 核心职责                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **应用入口**       | [main.ts](../src/main/main.ts)                                     | Electron 应用初始化、窗口管理、生命周期、全局错误处理                                                             |
| **预加载脚本**     | [preload.ts](../src/main/preload.ts)                               | contextBridge 安全暴露 window.api，禁止暴露通用 ipcRenderer                                                       |
| **数据库**         | [db.ts](../src/main/db.ts)                                         | SQLite 初始化、迁移、query/queryOne/run 封装、500ms防抖写入                                                       |
| **IPC 入口**       | [ipc/index.ts](../src/main/ipc/index.ts)                           | 统一注册 13 个业务 IPC 处理模块                                                                                      |
| **项目IPC**        | [ipc/project.ts](../src/main/ipc/project.ts)                       | 项目 CRUD、当前项目切换                                                                                           |
| **文档IPC**        | [ipc/document.ts](../src/main/ipc/document.ts)                     | 文档 CRUD、版本历史、版本回滚                                                                                     |
| **聊天IPC**        | [ipc/chat.ts](../src/main/ipc/chat.ts)                             | 聊天消息分发、Agent 调度、流式响应、斜杠命令、权限模式、附件管理                                                  |
| **对话IPC**        | [ipc/conversation.ts](../src/main/ipc/conversation.ts)             | 多对话 CRUD（列表/创建/重命名/删除）                                                                              |
| **对话状态**       | [ipc/conversation-state.ts](../src/main/ipc/conversation-state.ts) | **对话内存状态管理**（核心内部模块，不直接注册IPC通道，被chat/conversation/project模块内部使用），见下方详细说明  |
| **配置IPC**        | [ipc/config.ts](../src/main/ipc/config.ts)                         | 配置读取/更新/LLM 连接测试                                                                                        |
| **模板IPC**        | [ipc/template.ts](../src/main/ipc/template.ts)                     | GDD 模板列表/读取                                                                                                 |
| **Skills IPC**     | [ipc/skill.ts](../src/main/ipc/skill.ts)                                 | Skill 列表、读取、保存与会话挂接 |
| **关键设定 IPC**  | [ipc/key-settings.ts](../src/main/ipc/key-settings.ts)                   | 项目数值候选审核与查询 |
| **记忆 IPC**       | [ipc/memory.ts](../src/main/ipc/memory.ts)                               | Agent 长期记忆管理与候选审核 |
| **备份 IPC**       | [ipc/backup.ts](../src/main/ipc/backup.ts)                               | 手动备份、备份列表与按项目导出 |
| **项目文件 IPC**  | [ipc/project-file.ts](../src/main/ipc/project-file.ts)                 | 项目内 JSON、表格和 DOCX 文件操作 |
| **设计任务 IPC**  | [ipc/design-task.ts](../src/main/ipc/design-task.ts)                   | 结构化设计任务与阶段推进 |
| **用户提问 IPC**  | [ipc/ask-user.ts](../src/main/ipc/ask-user.ts)                          | Agent 交互式提问、回答与取消 |
| **Agent 编排**     | [agents/agent.ts](../src/agents/agent.ts)                          | 流式 ReAct 循环、增量工具调用解析、按 executionMode 串并行调度、错误自修复                                                       |
| **工具系统**       | [agents/tools.ts](../src/agents/tools.ts)                          | 工具注册、调用、Function Calling Schema 生成                                                                      |
| **内置工具**       | [agents/builtin-tools.ts](../src/agents/builtin-tools.ts)          | READ_ONLY_TOOLS / WRITE_TOOLS 分组，按权限模式隔离                                                                |
| **GDD 生成器**     | [agents/gdd-generator.ts](../src/agents/gdd-generator.ts)          | 快速生成、引导式生成、模板渲染                                                                                    |
| **项目服务**       | [services/project.ts](../src/services/project.ts)                  | 项目数据库操作                                                                                                    |
| **文档服务**       | [services/document.ts](../src/services/document.ts)                | 文档 CRUD + 文件读写 + 版本快照 + 向量索引触发                                                                    |
| **项目文件边界**   | [services/project-file.ts](../src/main/services/project-file.ts)                                     | 项目根目录解析、路径/符号链接校验、文件与 OOXML 上限、哈希和原子写                                                |
| **结构化文件服务** | [structured-files/](../src/services/structured-files/)                                               | JSON、XLSX/XLS/CSV/TSV、DOCX 的格式化读取与受控改写                                                               |
| **备份服务**       | [services/backup.ts](../src/main/services/backup.ts) + `backup-worker.ts`                            | 主线程序列化不可变数据库字节并快照项目清单，串行 Worker 执行目录备份、列表统计和原子发布式项目导出；保留最近 7 份 |
| **对话服务**       | [services/conversation.ts](../src/services/conversation.ts)        | 对话/消息数据库操作（含首条用户消息自动命名对话）                                                                 |
| **LLM 服务**       | [services/llm.ts](../src/services/llm.ts)                          | 统一大模型接口，多 Provider 适配，流式/非流式调用，增量tool_call解析                                              |
| **向量检索**       | [services/doc-chunks.ts](../src/services/doc-chunks.ts)            | 文档分块、向量索引、RAG 检索、索引清理                                                                            |
| **Embedding**      | [services/embedding.ts](../src/services/embedding.ts)              | 本地向量嵌入计算                                                                                                  |
| **模板服务**       | [services/template.ts](../src/services/template.ts)                | GDD 模板管理、变量替换、渲染                                                                                      |
| **配置管理**       | [config/index.ts](../src/config/index.ts)                          | 应用配置加载与持久化（YAML）、数据路径管理                                                                        |
| **日志**           | [utils/logger.ts](../src/utils/logger.ts)                          | Pino 结构化日志输出                                                                                               |

#### 渲染进程模块

渲染进程采用**多文件经典脚本架构**，零构建步骤，通过 `<script>` 标签按依赖顺序引入。当前有 18 个 `.js` 文件约 13.8k 行，`ui.js` 3,482 行、`chat.js` 2,649 行、CSS 8,243 行；renderer 的 checkJs 与 lint 已接入 CI，但仅覆盖 `error-reporter.js` 和契约探针，后续按文件扩展：

| 模块           | 路径                                                                                     | 核心职责                                                                |
| -------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **统一工作台** | [index.html](../src/renderer/index.html)               | HTML 骨架 + CSS/JS 资源引入                                             |
| **样式**       | [styles.css](../src/renderer/styles.css)               | 所有 CSS：变量系统、布局、组件样式（当前约 8.2k 行）     |
| **状态管理**   | [state.js](../src/renderer/state.js)                   | 全局状态对象（项目、文档、对话、选区编辑状态等）                        |
| **入口**       | [main.js](../src/renderer/main.js)                     | 初始化：IPC 事件监听、全局快捷键、模块 setup 调用                       |
| **通用 UI**    | [ui.js](../src/renderer/ui.js)                         | 消息渲染、模态框、toast、命令面板等通用 UI 组件                         |
| **聊天模块**   | [chat.js](../src/renderer/chat.js)                     | 中栏聊天区：消息流、流式输出、斜杠命令、输入处理                        |
| **文档模块**   | [document.js](../src/renderer/document.js)             | 右栏文档区：Markdown 预览、手动编辑、版本历史、工具栏                   |
| **选区编辑**   | [selection-edit.js](../src/renderer/selection-edit.js) | 选区级 AI 编辑：浮层工具栏、编辑面板（便签纸样式）、diff 预览、替换逻辑 |
| **工具函数**   | [utils.js](../src/renderer/utils.js)                   | `$()`、escapeHtml、countWords、Markdown 渲染、编辑器工具函数            |
| **资源**       | [assets/](../src/renderer/assets/)                     | 图片等静态资源（如 AI 头像）                                            |

---

## 3. 数据模型

### 3.1 数据存储位置

- **开发环境检测**：使用 `process.execPath` 正则 `/[\\/]node_modules[\\/]electron[\\/]/` 判断，**不要使用 `app.isPackaged`**（Electron 43 兼容性问题）
- **开发环境**：`<项目根目录>/data/`（通过 `process.execPath` 检测，匹配 `/node_modules/electron/`）
- **生产环境（打包后）**：
  - Windows: `%APPDATA%/linggan/`
  - macOS: `~/Library/Application Support/linggan/`
  - Linux: `~/.config/linggan/`

开发环境需在 `app.whenReady()` 前调用 `app.setPath('userData', dataRoot)`。

### 3.2 数据目录结构

```
<dataRoot>/
├── config.yaml              # 应用配置（YAML格式，Zod验证）
├── linggan.db               # SQLite 数据库（500ms防抖写入）
├── projects/                # 默认项目根目录
│   └── <projectId>/
│       ├── <safeTitle>.md   # Markdown 文档（进入 documents 表与版本历史）
│       └── **/*.{json,xlsx,xls,csv,tsv,docx} # Agent 按格式读取/改写的项目文件
├── indexes/                 # 向量索引目录（原embeddings/）
├── backups/                 # 数据库、配置和全部项目目录；最近 7 份
├── exports/                 # 完整项目目录导出
├── logs/                    # 日志文件
│   └── main.log
└── models/                  # 本地模型缓存（Embedding）
```

### 3.3 数据库表结构（当前 19 张表，schema version 1）

SQLite 必须启用外键约束：`PRAGMA foreign_keys = ON`。所有表使用 TEXT 类型 UUID 主键（格式：`{prefix}_{uuidWithoutDashes,slice(0,16)}`，如 `proj_`、`doc_`、`conv_`、`msg_`、`chunk_`、`ver_`）。

#### projects（项目表）

| 字段           | 类型        | 说明                        |
| -------------- | ----------- | --------------------------- |
| id             | TEXT (UUID) | 项目 ID（`proj_` 前缀）     |
| name           | TEXT        | 项目名称（UNIQUE NOT NULL） |
| description    | TEXT        | 项目描述                    |
| created_at     | TEXT        | 创建时间                    |
| updated_at     | TEXT        | 更新时间                    |
| last_opened_at | TEXT        | 最后打开时间                |

#### documents（文档表）

| 字段        | 类型        | 说明                                                       |
| ----------- | ----------- | ---------------------------------------------------------- |
| id          | TEXT (UUID) | 文档 ID（`doc_` 前缀）                                     |
| project_id  | TEXT        | 所属项目 ID（外键 CASCADE）                                |
| title       | TEXT        | 文档标题                                                   |
| template_id | TEXT        | 使用的模板 ID                                              |
| file_path   | TEXT        | Markdown 文件相对路径                                      |
| created_at  | TEXT        | 创建时间                                                   |
| updated_at  | TEXT        | 更新时间                                                   |
| word_count  | INTEGER     | 字数统计（中英文混合：中文字符每字1，英文连续字母串每词1） |

#### conversations（会话表）

| 字段       | 类型        | 说明                                       |
| ---------- | ----------- | ------------------------------------------ |
| id         | TEXT (UUID) | 会话 ID（`conv_` 前缀）                    |
| project_id | TEXT        | 所属项目 ID（外键 CASCADE，可为null）      |
| title      | TEXT        | 会话标题（首条用户消息自动命名，取前20字） |
| created_at | TEXT        | 创建时间                                   |
| updated_at | TEXT        | 更新时间                                   |

#### messages（消息表）

| 字段            | 类型        | 说明                        |
| --------------- | ----------- | --------------------------- |
| id              | TEXT (UUID) | 消息 ID（`msg_` 前缀）      |
| conversation_id | TEXT        | 所属会话 ID（外键 CASCADE） |
| role            | TEXT        | user / assistant / system   |
| content         | TEXT        | 消息内容                    |
| created_at      | TEXT        | 创建时间                    |
| token_count     | INTEGER     | Token 数量                  |

#### doc_chunks（向量分块表）

| 字段       | 类型        | 说明                        |
| ---------- | ----------- | --------------------------- |
| id         | TEXT (UUID) | 分块 ID（`chunk_` 前缀）    |
| doc_id     | TEXT        | 所属文档 ID（外键 CASCADE） |
| project_id | TEXT        | 所属项目 ID（外键 CASCADE） |
| content    | TEXT        | 分块内容                    |
| embedding  | TEXT        | 向量嵌入（JSON序列化）      |
| position   | INTEGER     | 分块位置                    |
| created_at | TEXT        | 创建时间                    |

#### doc_versions（版本历史表）

| 字段       | 类型        | 说明                                                       |
| ---------- | ----------- | ---------------------------------------------------------- |
| id         | TEXT (UUID) | 版本 ID（`ver_` 前缀）                                     |
| doc_id     | TEXT        | 所属文档 ID（外键 CASCADE）                                |
| content    | TEXT        | 版本快照内容                                               |
| reason     | TEXT        | 版本原因：create/manual_edit/ai_edit/gdd_generate/rollback |
| word_count | INTEGER     | 版本字数                                                   |
| created_at | TEXT        | 创建时间                                                   |

> 版本历史规则：内容变化时自动快照，最多保留 30 个版本；回滚时通过 `updateDocument(reason='rollback')` 创建新快照，不直接覆盖历史。

---


其余业务表也由当前 schema 创建（下列清单与 `src/main/db.ts` 的 19 个 `CREATE TABLE` 定义对应）：

| 表 | 用途 |
| --- | --- |
| `message_attachments` | 消息图片附件元数据 |
| `document_file_operations` | Markdown 文件与数据库事务的持久化恢复标记 |
| `skills` / `conversation_skills` | 用户技能及对话级挂接 |
| `doc_summaries` / `project_summaries` | 文档摘要与项目总览缓存 |
| `key_settings` / `document_sync_status` | 项目硬约束数值及文档同步状态 |
| `agent_memories` | 长期记忆及来源关联 |
| `context_notes` / `context_note_coverage` | 对话工作笔记与历史覆盖区间 |
| `design_tasks` / `design_questions` | 结构化设计任务与待决问题 |

## 4. 核心流程

### 4.1 应用启动流程（强制顺序）

```
setDataPath（开发环境设置userData到项目目录data/）
    ↓
loadConfig（加载YAML配置，Zod验证，环境变量覆盖）
    ↓
initDatabase（加载/创建SQLite，启用外键，创建表，启动防抖保存）
    ↓
registerIpcHandlers（按顺序注册6个IPC模块）
    ↓
registerBuiltinTools（注册Agent工具，按权限分组）
    ↓
createWindow（创建无边框窗口frame:false，加载index.html）
    ↓
渲染进程初始化：检查LLM配置 → 加载项目/对话列表 → 设置事件监听
    ↓
工作台显示：左侧对话导航 + 中间对话区 + 右侧预览区
    ↓
若未配置LLM → 显示配置警告引导用户设置
    ↓
用户选择/新建项目 → 选择/新建对话 → 加载对话历史
```

### 4.2 对话内存状态（ConversationState）架构

每个活跃对话在内存中维护一个 `ConversationState` 对象（存储于 `Map<conversationId, ConversationState>`），这是整个应用的核心状态管理模块：

**核心字段**：

- `messages: LLMMessage[]`: 包含 system prompt 的完整消息链
- `guideState: GuideState | null`: GDD 引导式生成状态机
- `guideMode: 'none' | 'guide'`: 是否处于引导问答模式
- `templateId: string`: 当前 GDD 模板（mini/standard）
- `conversationId: string`: 对话 ID
- `projectId: string | null`: 项目 ID
- `permissionMode: 'ask' | 'edit'`: **权限模式**（核心安全机制）
  - `edit`（默认/可写）：Agent 可使用 WRITE_TOOLS，创建/修改 Markdown、JSON、XLSX/CSV/TSV 和 DOCX；`.xls` 始终只读
  - `ask`（只读）：Agent 只能使用 READ_ONLY_TOOLS，包含项目文件的列出/读取，不能创建或修改任何文件；UI 中隐藏在锁图标后，供需要只读的用户显式切换
  - 切换到 ask 模式时自动清空 attachedDocIds
  - 快捷键 Ctrl+E 切换，GDD 生成后自动切到 edit 模式
- `attachedDocIds: string[]`: 用户手动附加到对话上下文的文档 ID 列表
- `attachedFilePaths: string[]`: 用户重点引用的项目文件相对路径；Ask/Edit 均可保留，读取仍经过工具权限与路径校验
- `abortController: AbortController | null`: 当前生成任务的取消控制器
- `lastCreatedDocId: string | null`: 最近创建的文档 ID
- `lastUpdatedDocIds: string[]`: 最近更新的文档 ID 列表

**状态生命周期**：

- **创建**：首次访问对话时 `getOrCreateConvState()` 从数据库加载消息构建状态
- **并发保护**：新消息到达时先 `abort()` 上一个 AbortController 再创建新的
- **清理**：删除对话时调用 `removeConversationState()`（会 abort 正在进行的请求）；删除项目时调用 `removeProjectConversationStates()` 清理所有关联对话状态

### 4.3 LLM 上下文构建规则

- **前缀缓存友好三层结构**：OpenAI 兼容服务商普遍内置自动前缀缓存（命中条件 = 请求消息序列前缀逐字节相同），消息链按稳定性分层——(1) **稳定 system** = 基础提示词 + 低频注入，多轮间逐字节一致；(2) **历史消息**只追加不回写；(3) **易变尾块** = 每轮变化的内容，追加在消息序列末尾，不回写 ConversationState（不持久化、不进 UI 历史）
- **Token 预算截断**: 历史消息预算 = `context_window × (1 - context_reserve_ratio)`，system 与易变尾块始终保留，历史消息从最近向最远累加直至预算耗尽；截断后迭代清理孤立 tool 消息（移除无配对 assistant 的 tool 结果、移除有未配对 tool_call_id 的 assistant）
- **低频注入（稳定 system）**: 项目设计约束、KeySettings 硬约束、用户记忆与项目背景、Skills 内容（B1 自适应）、可派发专家花名册
- **易变尾块注入**: 当前日期、当前权限模式提示（ask/edit）、附件文档内容（每个最多 3000 字，超长截断提示）、当前打开文档内容（最多 2500 字，超长截断提示）
- **工具结果不二次注入**: 工具结果由 tool 消息承载于对话历史（持久化），不再重复注入，避免击穿前缀缓存
- **结构化附件**: 只在易变尾块注入项目内相对路径，Agent 再调用 `read_project_file` 按需读取，避免把整个二进制文件塞入上下文
- **tool 孤立保护**: 截断后若存在无对应 assistant tool_calls 的 tool 消息，回溯补全或过滤
- **缓存命中率观测**: `llm.ts` 读取 usage 的 `prompt_cache_hit_tokens`（DeepSeek 系）/ `prompt_tokens_details.cached_tokens`（OpenAI 系），info 日志输出命中率

### 4.4 流式 ReAct Agent 架构（核心体验升级）

传统 ReAct 是批次处理（等完整 LLM 输出 → 执行工具 → 等下一轮），现在改为**真正的流式处理**：

```
LLM 流式输出 token
    ↓
增量解析 SSE 数据
    ↓
┌─ 检测到普通文本 content → 缓冲，暂不输出（思考阶段）
├─ 检测到 tool_call id + name → 立即触发 onToolCallStart（UI显示spinner）
├─ 检测到 tool_call arguments JSON 完整 → 立即触发 onToolCallReady（执行工具！）
│     ↓
│   无需等待LLM输出完成！参数解析成功就执行
│     ↓
│   全部工具为 parallel：Promise.all；有任一写/顺序工具：按 LLM 顺序串行
│     ↓
│   工具执行完成 → 补发 tool_start 事件（UI更新）+ ai-preview 文档预览
└─ LLM 输出结束（[DONE]）→ flush 缓冲的content作为thinking文本
    ↓
有序组装 tool 消息（按LLM输出顺序，而非执行完成顺序）
    ↓
继续下一轮 ReAct 循环（如果还有工具调用）
    ↓
最终回复 → 流式输出到聊天区
```

**关键优化点**：

- **边思考边输出**：thinking 文本实时显示，用户看到"💭 思考中..."的增量内容
- **工具就绪即执行**：不用等整个响应结束，参数 JSON 一完整就跑工具，大幅减少多轮工具调用的延迟
- **工具串并行调度**：默认 parallel 工具用 Promise.all；只要一轮含写工具或 `executionMode: sequential`，整轮按 LLM 输出顺序串行，避免同轮写后读/并发改写读到旧内容。tool 消息仍按 LLM 顺序组装。
- **错误自修复**：参数错误自动重试、文档不存在自动重查，最多失败 2 次
- **DSML 过滤**：DeepSeek 模型在流式时可能输出内部 DSML 标记，自动 sanitize 防止泄露到 UI

### 4.5 斜杠命令（Slash Commands）

- `/gdd [mini|standard] [描述]` — 快速生成 GDD；无描述则进入引导式问答模式
- `/new` — 创建新对话
- `/clear` — 清空当前对话消息（不删除对话本身）
- `/help` — 显示帮助信息
- `/cancel` 或「取消」— 在引导模式下退出引导

### 4.6 GDD 流式生成流程

```
用户输入"/gdd"或描述游戏想法，或点击"生成GDD"
    ↓
Agent判断需要创建文档 → 调用GDD生成器提取信息/进入引导
    ↓
流式输出生成内容 → document:streaming-start 通知UI
    ↓
token 逐字推送 → document:streaming-update 右栏实时预览
    ↓
最终一次性调用 updateDocument(skipSnapshot: true, reason='gdd_generate')
    ↓
（跳过初始快照，最终写入完整内容后才创建版本快照）
    ↓
文档自动保存为Markdown文件 + 数据库记录
    ↓
自动切换到Edit模式 → 新文档自动加入上下文附件
    ↓
document:ai-done 通知UI完成
    ↓
聊天区显示结果 + 右栏显示最终文档
    ↓
用户可直接继续在Edit模式下修改文档
```

### 4.7 文档 AI 编辑流程（Edit模式）

```
用户切换到Edit模式 + 附件相关文档（或AI自动搜索）
    ↓
用户描述修改需求
    ↓
document:ai-updating 事件通知UI（显示"AI正在修改..."）
    ↓
Agent ReAct循环（流式）：
  1. 判断需要修改哪些文档
  2. 调用search_docs/get_document读取当前内容
  3. 流式生成新内容 → document:ai-preview 实时预览修改
  4. 调用update_document保存（创建版本快照 reason='ai_edit'）
    ↓
document:ai-done 事件通知UI完成，显示预览卡片（字数变化+回滚按钮）
    ↓
聊天区显示修改摘要 + 右栏显示更新后的文档
    ↓
撤销：点击回滚按钮 → 调用version:rollback创建新快照（reason='rollback'）
继续修改：直接输入新需求，无需重新进入模式
```

### 4.8 智能问答流程（Ask模式）

```
用户提问（Ask模式）
    ↓
Agent ReAct循环启动（流式思考可见）
    ↓
判断需要检索 → 调用search_docs语义搜索（RAG向量检索）
    ↓
拿到相关片段 → 如需更多细节调用get_document读取
    ↓
构建上下文 → 调用LLM生成回答（流式输出）
    ↓
聊天区显示回答（可引用相关文档段落）
```

### 4.9 选区级 AI 编辑流程（Draft Desk 便签纸交互）

选区级编辑是**迭代阶段的一等交互**，对标 Cursor Inline Edit，走"单轮 LLM 调用"轻量路径（不走 ReAct 循环）。

```
用户在文档预览区选中文本（≥2字）
    ↓
300ms 延迟检测 → 显示浮层气泡 [🪄 AI 改写]
或快捷键 Ctrl+K / Ctrl+Shift+E 直接触发
    ↓
打开便签纸编辑面板（fixed 定位，选区高亮保留）
    ↓
用户输入修改意图（textarea 自动撑高，Enter 提交，Esc 关闭）
    ↓
调用 chat:edit-selection IPC → 单轮 LLM 流式调用
    ├─ 上下文：文档标题 + 选区前50字 + 选区文本 + 选区后50字 + 用户意图
    ├─ Ask 模式：system prompt 指示仅生成建议不修改
    └─ Edit 模式：同上，但按钮直接替换
    ↓
流式返回 → chat:edit-selection:token 逐 token 推送
    ├─ 显示思考动画（三点依次淡入 250ms stagger）
    └─ 新文本实时追加 + AI 闪烁光标（blink 动画）
    ↓
生成完成 → chat:edit-selection:done → 双栏 Diff 视图
    ├─ 左栏原文（砖红边线）/ 右栏新文（墨绿边线）
    ├─ Ask 模式：[放弃] [插入到文档]，需点击确认
    └─ Edit 模式：[放弃] [替换]（默认焦点，Enter 直接替换）
    ↓
[替换/插入] → chat:apply-selection-edit
    ├─ 精确文本匹配替换（prefix+suffix 定位，防止误替换）
    ├─ 创建版本快照 reason='ai_edit'
    └─ 返回 versionId 用于撤销
    ↓
替换成功 → 关闭便签面板，新文本位置触发 replaceHighlight 动画（500ms 黄铜色高亮）
    ↓
显示 3 秒撤销 toast → 点击撤销 → versionRollback(versionId) 精确回滚
```

**视觉系统（Draft Desk 草稿台美学）**：

- 便签纸面板：米黄色背景 `#F2E8D5`、深棕色墨迹文字、顶部黄铜色胶带装饰（-3° 旋转，不居中）
- 多层阴影模拟真实纸张堆叠，打破暗色主题的唯一亮色
- 动效 token 化：`--dur-instant(100)/fast(150)/normal(200)/slow(250)` + `--ease-standard/entrance/exit`
- 展开动画 `noteUnfold`(scale+translateY)，收起 `noteFold`
- 移动端 ≤768px 转为底部抽屉（noteSlideUp/noteSlideDown）
- 尊重 `prefers-reduced-motion: reduce`，降级为无动画

### 4.10 结构化项目文件流程

结构化文件不进入 Markdown 文档表和版本历史。Agent 先通过 `list_project_files` 定位项目内相对路径，再通过 `read_project_file` 按 JSON Pointer、表格范围或 DOCX 内容块读取；读取结果携带 SHA-256。Edit 模式写回时必须提交该哈希，底层在校验后使用同目录临时文件和原子重命名落盘，文件已被外部程序修改时返回 `FILE_CHANGED`。

格式能力、OOXML 安全上限、保真边界以及备份/导出策略详见 [STRUCTURED-FILES.md](STRUCTURED-FILES.md)。

启动、定时和手动备份、备份列表体积统计、完整项目导出共用一条串行的一次性 Worker 队列。主进程同步序列化 SQL.js 为不可变字节并取得项目行快照，Worker 不重新打开活动数据库；文件系统任务设 120 秒上限，备份与导出都通过带所有权和期限的点号暂存目录原子发布，部分项目不可用时返回显式 `partial` 状态。用户导出目标与整个数据目录及全部项目根做双向隔离校验。

该备份契约是逐项目稳定窗口而非全局同一时点：数据库字节固定于请求发起时，每个项目在自己的复制前后核对清单、文件身份和元数据；不同项目之间仍可能对应略有差异的时刻。严格统一时点恢复要求用户先暂停外部 Office、同步盘或其他进程写入。

---

## 5. IPC 接口设计

### 5.1 设计原则

- **Request/Response 模式**：类似 HTTP，渲染进程发请求，主进程返回结果
- **统一返回格式**：所有 IPC 必须返回 `{ success: boolean, data?: T, error?: string, code?: string }`
- **命名约定**：`domain:action`，如 `project:list`、`chat:send`
- **通道注册**：主进程集中注册，渲染进程通过 preload 暴露的 `window.api` 具名方法调用
- **参数验证**：所有 IPC 入参必须使用 Zod schema 验证
- **禁止暴露通用 IPC**：preload.ts 不得暴露 `ipcRenderer.invoke`/`ipcRenderer.on` 等通用方法
- **Preload API 结构**：`window.api.{app,window,project,document,chat,conversation,config,template}`

### 5.2 流式事件通道（主→渲染推送）

所有主进程到渲染进程的事件推送通道：

| 通道                        | 触发时机              | 数据                                                                               |
| --------------------------- | --------------------- | ---------------------------------------------------------------------------------- |
| `chat:stream-token`         | 逐 token 流式输出     | `{ content: string }`                                                              |
| `chat:stream-done`          | 回复完成              | `{ content, type, createdDocIds, updatedDocIds, toolCalls, usedTools, truncated }` |
| `chat:stream-error`         | 回复出错              | `{ error: string }`                                                                |
| `chat:thinking-update`      | Agent 思考状态更新    | `{ phase: 'thinking_text'/'tool_start'/'tool_call', toolName?, thinking_text? }`   |
| `chat:mode-changed`         | 权限模式切换          | `{ mode: 'ask'/'edit' }`                                                           |
| `document:streaming-start`  | GDD 流式生成开始      | `{ documentId, title }`                                                            |
| `document:streaming-update` | GDD 流式 token 推送   | `{ content, documentId }`                                                          |
| `document:streaming-error`  | GDD 流式生成出错      | `{ error, documentId }`                                                            |
| `document:ai-updating`      | AI 即将创建/修改文档  | `{ isCreating, isOnlyRename, editSummary }`                                        |
| `document:ai-preview`       | AI 修改文档的预览内容 | `{ content, documentId }`                                                          |
| `document:ai-done`          | AI 文档操作完成       | `{ documentId, isCreated, wordCount, prevWordCount }`                              |
| `document:created`          | 新文档已创建          | `{ id, title, project_id }`                                                        |
| `document:updated`          | 文档已更新            | `{ id, title, word_count }`                                                        |
| `window:maximized-changed`  | 窗口最大化状态变化    | `{ isMaximized: boolean }`                                                         |
| `chat:edit-selection:token` | 选区编辑逐 token 输出 | `{ content: string }`                                                              |
| `chat:edit-selection:done`  | 选区编辑完成          | `{ content: string }`                                                              |
| `chat:edit-selection:error` | 选区编辑出错          | `{ error: string }`                                                                |

---

## 6. 前端界面设计

### 6.1 三栏统一工作台布局

```
┌─────────────────────────────────────────────────────────────────┐
│ [≡] 灵感 GDD │ ●当前项目 ▼ │  🔍 搜索对话...⌘K  │ ⚙ │ ─ □ ✕ │ ← 自定义标题栏（拖拽区）
├──────────┬──────────────────────────────┬───────────────────────┤
│          │                              │                       │
│  对话导航 │        对话工作区             │    文档预览/编辑区     │
│ (可折叠)  │                              │                       │
│  ┌──────┐│  [Ask ✅] [Edit ✏️]           │  ┌─────────────────┐  │
│  │ 💬对话1││  [+新对话] [清空]            │  │ 📄 文档标题      │  │
│  │ 💬对话2│├──────────────────────────────┤  │ [编辑][版本历史] │  │
│  │ 💬对话3││  📎文档1 × 📎文档2 × [+]     │  │ [导出]          │  │
│  │      ││  (Edit模式附件区)            │  ├─────────────────┤  │
│  │      │├──────────────────────────────┤  │ # 游戏名称      │  │
│  │      ││                              │  │ ## 核心玩法     │  │
│  │      ││  ┌──────────────────────┐    │  │ - ...           │  │
│  │      ││  │ 💭 思考中...         │    │  │                 │  │
│  │      ││  │ 🔍 搜索文档...      │    │  │                 │  │
│  │      ││  │ 🤖 AI: 这是回复...  │    │  │                 │  │
│  │      ││  └──────────────────────┘    │  │                 │  │
│  │      ││  ┌──────────────────────┐    │  │                 │  │
│  │      ││  │ 👤 用户: 我的输入...│    │  │                 │  │
│  │      ││  └──────────────────────┘    │  │                 │  │
│  │ [+新建]│                              │  └─────────────────┘  │
│ ╚══════╝│  💬 输入消息...  [继续][发送⏹]│                       │
└──────────┴──────────────────────────────┴───────────────────────┘
```

**Ask/Edit权限模式**：

- Edit（可写默认）：输入框边框为accent色，发送按钮显示✏️图标，AI可以创建/修改文档；显示📎附件区域
- Ask（只读）：蓝色发送按钮，AI只能搜索和阅读文档，不能修改
- 模式切换不重置对话上下文，可以随时切换（Ctrl+E）

**斜杠命令**：

- `/gdd [mini|standard] [描述]`：快速生成GDD文档
- `/new`：开始新对话
- `/clear`：清空当前对话历史
- `/help`：查看帮助
- `/cancel`：在引导模式下退出

**快捷键**：

- `Ctrl/Cmd+K`: 文档预览区有选区时启动 AI 选区编辑；无选区时聚焦文档搜索
- `Ctrl/Cmd+Shift+E`: 启动 AI 选区编辑（Ctrl+K 的备选快捷键）
- `Ctrl/Cmd+B`: 切换侧边栏
- `Ctrl/Cmd+N`: 新建对话
- `Ctrl/Cmd+E`: 切换Ask/Edit权限模式
- `Esc`: 关闭模态框/取消编辑/清除搜索
- 编辑器快捷键 `Ctrl+B/I/E/K/S/Enter` 必须调用 `e.stopPropagation()` 防止冲突
- 选区编辑结果面板中，`Enter` 接受替换（Edit 模式），`Escape` 关闭面板

**文档编辑器**：

- 支持 Markdown 源码编辑
- URL 插入：使用 `[链接文字](https://)` 占位符，自动选中"链接文字"可直接替换
- 无选中时插入占位符，选中整个占位符文本（类似 VSCode/Typora 行为）

**响应式断点**：

- `>1024px`：三栏完整显示
- `768px~1024px`：隐藏右侧预览面板
- `<768px`：侧边栏变为抽屉式覆盖层

### 6.2 设计风格与 UI 规范

**主题**：Draft Desk 暗色主题（暖深棕画布 `#1A1510` + 黄铜强调 `#D4A853`，单强调色铁律；唯一显式例外为 reasoning-card 低饱和冷灰蓝），当前仅支持暗色模式。详见 [UI-UX-DESIGN.md §2.3/§9](UI-UX-DESIGN.md)。（2026-08-29 修正：本节此前残留旧 Neon Codex 主题色 `#0B0E14`/`#00D4AA`）

**设计 Token 系统**（CSS 变量，2026-08-29 与代码实态对齐）：

- **颜色**：`--color-bg-primary`(#1A1510) / `--color-bg-secondary` / `--color-bg-tertiary` / `--color-bg-elevated` / `--color-bg-hover`（五级暖棕背景）；`--color-accent`（黄铜 `#D4A853` + 8 个 alpha 变体）；`--color-text-primary` / `--color-text-secondary` / `--color-text-tertiary`（三级暖灰文字，实测全部 ≥4.5:1）；`--color-border`（统一边框色）；`--color-success` / `--color-error`（`--color-danger` 为其别名）/ `--color-warning`（语义色；error 作深底文字用 `--color-error-text`，error 背景上的文字用 `--color-on-error`）
- **便签纸系统**（选区编辑 Draft Desk 美学）：`--color-note-bg`(#F2E8D5 米黄) / `--color-note-text`(#2C2520 深棕墨迹) / `--color-note-tape`(半透明黄铜色胶带) / `--color-note-shadow` / `--color-note-old-bg` / `--color-note-new-bg` / `--color-note-old-border`(砖红删除线) / `--color-note-new-border`(墨绿新增线)
- **动效变量**：`--dur-instant(100ms)` / `--dur-fast(150ms)` / `--dur-normal(200ms)` / `--dur-slow(250ms)`；`--ease-standard`(cubic-bezier(0.16,1,0.3,1)) / `--ease-entrance`(0,0,0,1) / `--ease-exit`(0.16,1,0,1)
- **圆角**：`--radius-sm`(3px) / `--radius-md`(4px) / `--radius-lg`(6px) / `--radius-xl`(8px)，基于 4px 倍数
- **间距**：`--space-1`(4px) ~ `--space-12`(72px)；使用 CSS `gap` 属性（如 `var(--space-2)`）而非 inline margin
- **字号**：`--text-xs`(11px) / `--text-sm`(13px) / `--text-base`(14px) / `--text-lg`(16px) / `--text-xl`(20px) / `--text-2xl`(26px) / `--text-3xl`(34px)；正文 UI 最小 11px
- **过渡**：`--transition-fast`(120ms) / `--transition-normal`(180ms) / `--transition-slow`(280ms)；多属性 transition 必须逐属性带时长（裸属性列表不生效）
- **阴影**：`--shadow-sm` / `--shadow-md` / `--shadow-lg` / `--shadow-modal`

**窗口装饰**：无边框窗口（`frame: false`）+ 自定义标题栏，支持最小化/最大化/关闭按钮和窗口拖拽。

**UI 风格一致性铁律**：

1. 所有颜色必须使用 CSS 变量，禁止硬编码颜色值
2. 按钮统一使用 `.btn-primary` / `.btn-secondary` / `.btn-danger` / `.btn-ghost` 类，小按钮加 `-sm` 后缀
3. 按钮内图标保持 14px 尺寸
4. 模态框统一使用 `.modal-overlay` + `.modal-container` 结构，支持点击遮罩关闭和 Esc 关闭，支持 `danger` 类型红色样式
5. 所有图标使用 lucide，通过 `data-lucide` 属性统一渲染
6. 消息提示统一使用 `toast()` 函数
7. 所有用户可见错误消息必须 HTML 转义（`escapeHtml()`）防止 XSS
8. 禁止使用 Electron 原生 `prompt()`/`alert()`/`confirm()`（现代版本不支持），使用自定义模态框

**安全规范**：

- 外部 URL 打开：仅允许 `http:` / `https:` 协议，禁止 `file:` / `javascript:` 等，使用 `openExternalSafe()` 白名单校验
- `setWindowOpenHandler`：所有新窗口请求走 `openExternalSafe`，默认 `action: 'deny'`

**动画**：

- 微交互优先：hover 状态、淡入效果、模态框过渡使用纯 CSS
- 消息/步骤动画：RAF 批量渲染、流式光标效果、工具步骤活动流

### 6.3 设计优化方向（2026-07-11）

基于 frontend-skill 的 App 设计原则审视，当前界面在"功能正确"的基础上存在"装饰 chrome 偏多"的问题。优化决策已沉淀至 [UI-UX-DESIGN.md](UI-UX-DESIGN.md)。

**核心方向**：

1. **减法优先**：移除 `.doc-preview-card` 外壳，用背景色差异替代三栏边框
2. **卡片只在必要时存在**：欢迎页卡片网格改为单一焦点界面
3. **图标服务扫描**：文档树/对话列表优先纯文字，减少图标+文字并置
4. **简化输入区**：将 GDD 入口从输入区外移，附件以 chips 形式展示
5. **响应式抽屉化**：小屏幕不隐藏预览区，改为可切换覆盖层

**反直觉结论**：界面高级感不来自更多装饰，而来自更少的 chrome、更清晰的层级和更大的内容视野。

---

## 7. 向量检索与 RAG

### 7.1 文档分块与索引

- **触发时机**：文档 create/update 后 `indexDocument()` 异步执行，失败仅 log warn，不阻塞主流程
- **删除同步**：删除文档必须同步调用 `removeDocumentChunks()` 清理向量分块
- **分块策略**：按段落/章节智能分块，每块约 200-500 字
- **Embedding**：使用 @xenova/transformers 本地运行向量模型，模型缓存到 `models/` 目录

### 7.2 RAG 检索流程

```
用户提问（Ask模式）
    ↓
Agent 调用 search_docs 工具
    ↓
查询 doc_chunks 表（向量相似度 + 关键词匹配）
    ↓
返回 Top-K 相关片段（每段≈200字，最多5段）
    ↓
Agent 如需要完整内容，再调用 get_document 读取特定章节
```

---

## 8. 设计权衡（Trade-offs）

| 决策                                | 收益                                                                                                               | 代价                                                                                                                        | 适用场景                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **Electron 而非 Tauri**             | 100% 复用 Node 代码，开发快 3-5 倍                                                                                 | 安装包大（~100MB）                                                                                                          | 快速验证产品阶段                                                                 |
| **原生 JS 多模块而非框架**          | 零构建，开发快，无依赖地狱；模块按职责拆分（chat/document/selection-edit 等）保持可维护性                          | 无组件化/virtual DOM，复杂交互时代码组织需要自律；全局状态共享需注意命名空间                                                | 界面复杂度中等的应用；选区编辑功能触发了从单文件到多模块的拆分（>300行新增）     |
| **单文件→多文件拆分（2026-07-12）** | 保留零构建优势，同时解决单文件 3000+ 行的可维护性问题；按职责域拆分（ui/chat/document/selection-edit/state/utils） | 需要手动管理 script 加载顺序（依赖 state → utils → ui → chat/document → main）；无 ES module import（仍用全局变量共享状态） | 当新增功能使单文件超过 2500 行，或单个功能域 JS >300 行时触发拆分                |
| **SQL.js 而非 better-sqlite3**      | 无编译依赖，Windows 直接跑                                                                                         | 性能稍低（但足够）；需手动防抖写入                                                                                          | 中小规模数据，跨平台兼容                                                         |
| **三栏统一工作台**                  | 文档+对话同屏，无页面切换，工作流不中断                                                                            | 小屏（<1024px）需要折叠预览区                                                                                               | 文档是核心工作对象的深度工作场景                                                 |
| **无边框自定义标题栏**              | UI 完全可控，视觉一致性高                                                                                          | 失去部分原生窗口行为（Aero Snap等）                                                                                         | 追求产品感和统一视觉体验                                                         |
| **个人优先而非一步到位做团队**      | Phase 1 架构简单，无权限/同步/冲突合并问题，专注打磨 Agent 体验                                                    | 团队协作延后到 Phase 2                                                                                                      | 个人深度使用阶段；待个人体验极致后再以文档资产为锚点引入协作                     |
| **选区级编辑作为迭代一等交互**      | 迭代场景"选中即改"比"描述→AI 全文重写"心智更短、更精准，对标 Cursor Inline Edit                                    | 实现复杂度上升（需处理选区定位、diff 预览、部分写入）                                                                       | 高频迭代阶段；当前对话式 Edit 模式作为生成后初版迭代保留，选区编辑承接精细化迭代 |
| **本地存储而非云端**                | 数据安全，零服务器成本                                                                                             | 多设备同步需要额外方案                                                                                                      | 单机深度使用场景                                                                 |
| **Ask/Edit双权限模式**              | 默认Edit可写模式，开箱即用无需额外切换；Ask模式类比Cursor符合用户心智，只读防误操作；Edit模式有明确视觉提示        | 比持续只读模式多一点"防误操作安全感"但需要手动切换到Ask；比全部只读模式更符合开箱即用直觉                                   | 平衡便捷性和安全性的AI文档工具；默认可写降低首次使用门槛                         |
| **流式ReAct而非批次ReAct**          | 思考过程实时可见；工具就绪即执行减少等待；并行工具大幅提速                                                         | 实现复杂度高；需处理增量解析边界case                                                                                        | 追求 Codex/Claude Code 级别的流畅体验                                            |
| **最近一轮工具结果缓存**            | 避免刚读过的文档重复调用工具；节省token和延迟                                                                      | 只有单轮记忆，多轮追问仍需重读；文档更新时需失效缓存                                                                        | 折中token成本、信息衰减、实现复杂度的MVP方案                                     |
| **GDD流式生成跳过快照**             | 避免流式过程中每token都写版本历史造成大量无用快照                                                                  | 生成失败可能丢失内容（但最终是一次性完整写入）                                                                              | 长文档流式生成场景                                                               |
| **本地Embedding而非云端API**        | 零成本、数据不出本地、离线可用                                                                                     | 首次加载模型慢；向量质量不如商用API                                                                                         | 本地优先、隐私敏感场景                                                           |

---

## 9. 产品演进决策（2026-07）

### 9.1 阶段路线图

| 阶段                | 目标                       | 能力范围                                                            | 退出条件（进入下一阶段）                                   |
| ------------------- | -------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Phase 1（当前）** | 个人 AI Agent 助手做到极致 | GDD 生成、文档管理、知识库问答（RAG）、文档迭代、**选区级 AI 编辑** | 选区编辑体验达标 + 个人用户稳定使用 + 前端技术债务治理完成 |
| **Phase 2（未来）** | 团队协作 GDD 工作台        | Phase 1 全部能力 + GDD 流转到团队（飞书等）、多人评审、任务联动     | 待 Phase 1 退出条件满足后启动                              |

### 9.2 决策记录：选区级 AI 编辑作为下一步重点方向

**决策日期**：2026-07-11

**决策内容**：在 Phase 1 阶段，将"选区级 AI 编辑"作为继当前功能完善后的**下一步重点方向**，从"对话式全文重写"升级为"选区级精准编辑"的一等交互。

**决策依据（第一性原则推导）**：

- **事实1**：GDD 生命周期中，"生成"只发生一次，"迭代"发生数十至上百次。当前产品的价值曲线在前 30 分钟（生成）极高，之后陡降（迭代体验未差异化）。
- **事实2**：迭代场景下，用户心智是"改这一段"，而非"描述我想改什么让你去改"。当前 Edit 模式仍是"对话→AI 全文重写/段落替换"，心智路径过长。
- **事实3**：Cursor 的 Inline Edit 比 Chat 更高频，证明迭代场景"选区即编辑"优于纯对话。
- **事实4**：后端已存在 [edit_document](../src/agents/builtin-tools.ts) 工具（精准文本替换、多匹配检测、上下文建议），具备选区编辑的底层能力，但前端 UI 未充分暴露。
- **结论**：引入选区级 AI 编辑，让用户在文档区选中段落→直接输入修改意图→AI 局部改写并 diff 预览，是 Phase 1 内 ROI 最高的体验升级。

**与现有 Edit 模式的关系**：

- 当前对话式 Edit 模式**保留**，适用于"生成后初版大方向调整"和"跨文档批量修改"。
- 选区编辑承接"精细化迭代"场景，二者互补而非替代。

**影响范围（预估）**：

- **前端**：文档区需支持选区高亮、浮动操作气泡、diff 预览面板（受限于当前 index.html 单文件架构，需评估拆分时机）
- **后端**：复用现有 `edit_document` 工具能力，需新增选区上下文构建逻辑
- **Agent**：选区编辑不走完整 ReAct 循环，走"单轮 LLM 调用"的轻量路径（见下方决策）

**关键决策（2026-07-11 确认）**：

1. **调用路径：单轮 LLM 调用**（不走 ReAct）
   - 选区编辑是高频低复杂度操作，无需工具搜索/读取/多轮推理
   - 选区文本 + 用户意图 → 单次 LLM 调用 → 返回改写结果 → diff 预览
   - 优势：延迟低（省去 ReAct 循环开销）、实现简单、成本可控
   - 代价：无法在选区编辑中自动检索相关上下文（但选区本身就是上下文，且当前文档已注入）

2. **权限模式：Ask 模式只生成建议不落盘 + 用户可一键快捷替换**
   - **Ask 模式**：选区编辑只生成改写建议（diff 预览），**不自动落盘**。用户确认后点击"替换"按钮才写入文档（写入时创建版本快照，reason='ai_edit'）
   - **Edit 模式**：选区编辑生成改写结果后，可直接应用（仍展示 diff 预览，但默认聚焦"确认替换"操作，降低操作步数）
   - **设计依据**：Ask 模式的核心语义是"只读"，选区编辑的"建议+用户确认替换"保持了这一语义——AI 不主动改文档，但用户可以便捷地采纳建议。这比"Ask 模式下完全禁用选区编辑"更实用，也比"Ask 模式下选区编辑直接落盘"更安全
   - **快捷替换交互**：diff 预览面板提供"替换"主按钮 + "放弃"次按钮；Ask 模式下"替换"按钮为强调色但需点击确认，Edit 模式下"替换"按钮为默认焦点可直接回车确认

3. **前端拆分时机**（✅ 已实施 2026-07-12）
   - 选区编辑实现需要约 420 行新增 JS（selection-edit.js），触发了前端模块化拆分
   - 从单文件 index.html 拆分为多文件：state.js / utils.js / ui.js / chat.js / document.js / selection-edit.js / main.js
   - 零构建，通过 `<script>` 标签按依赖顺序引入，保留修改即生效的开发体验

**选区编辑流程**（✅ 已实现 2026-07-12）：

- 完整实现：浮层气泡、便签纸面板（Draft Desk 美学）、双栏 Diff、流式输出、思考动画、撤销机制
- 详见 §4.9 和 [UI-UX-DESIGN.md §6.8](UI-UX-DESIGN.md)

### 9.3 决策记录：飞书集成的阶段定位

**决策内容**：飞书集成在 Phase 1 维持**可选、默认关闭**，但需清理依赖管理——当前 `@larksuiteoapi/node-sdk` 作为硬依赖打进包，应在 Phase 1 内评估是否改为按需加载或移至 optionalDependencies，避免为未启用的功能承担包体积成本。Phase 2 启动时再将飞书集成升级为核心协作通道。

---

## 10. 错误处理与可靠性

### 10.1 全局错误处理

- 主进程：监听 `uncaughtException` 和 `unhandledRejection`，Pino 记录 error 日志
- 渲染进程：`window.onerror` 和 `unhandledrejection` 全局监听
- 数据库保存：失败重试 5 次，每次间隔 500ms，记录 error 日志但不崩溃

### 10.2 消息持久化保证

- 用户消息保存后才调用 LLM
- 错误路径必须先保存 assistant 错误消息再返回，防止孤立用户消息
- respond() 返回值必须包含 `{ success: true, data: payload }`，前端使用后端权威版本更新UI，避免 IPC 竞态

### 10.3 取消机制

- 每个对话状态维护独立的 AbortController
- 用户点"停止"或发新消息时 abort 上一个请求
- abort 后清理状态，不残留半完成的消息
