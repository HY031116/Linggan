# GDD Agent 架构设计文档

## 1. 系统概述

GDD Agent 是一个面向中小游戏团队的游戏设计文档（Game Design Document）智能助手，以飞书机器人为交互入口，支持本地/内网部署。

### 1.1 核心设计原则

基于第一性原则推导的设计决策：

| 设计选择 | 底层原理 | 为什么传统方案次优 |
|----------|----------|-------------------|
| 本地部署 + SQLite | 数据主权 + 零运维成本 | 云服务需要持续付费，且游戏策划数据敏感 |
| 飞书机器人作为入口 | 团队已有协作工具，零学习成本 | 独立 App 需要额外下载、账号体系、培训 |
| 本地 Markdown 存文档 | 文本可读、Git 可管理、工具链成熟 | 富文本/专有格式锁定，迁移成本高 |
| RAG + 模板双模式 | 生成靠模板保结构，问答靠检索保准确 | 纯生成容易幻觉，纯检索不够灵活 |
| 无状态 Agent + DB 持久化 | 内存快、易扩展，数据落盘可靠 | 全内存方案丢数据，全落盘方案性能差 |

### 1.2 技术栈

| 层 | 技术 | 选择理由 |
|----|------|----------|
| 运行时 | Node.js 20+ | 前后端统一语言，生态成熟 |
| 语言 | TypeScript | 类型安全，减少运行时错误 |
| Web 框架 | Fastify | 高性能，插件体系清晰 |
| 数据库 | SQL.js (SQLite WASM) | 纯文件数据库，零部署，兼容 Windows 无编译环境 |
| LLM 接入 | OpenAI 兼容协议 | 通用于 DeepSeek/OpenAI/本地 Ollama 等 |
| Embedding | @xenova/transformers | 本地运行，不依赖外部 Embedding API |
| 飞书 SDK | @larksuiteoapi/node-sdk | 官方 SDK，功能完整 |
| 前端 | 原生 HTML/CSS/JS | 管理后台轻量，无需构建工具链 |

---

## 2. 系统架构

### 2.1 总体架构图

```
┌─────────────────────────────────────────────────────────┐
│                     飞书平台                              │
│  ┌──────────┐    ┌───────────┐    ┌─────────────────┐   │
│  │ 用户对话  │───▶│ 飞书服务器 │───▶│ 事件回调 Webhook│   │
│  └──────────┘    └───────────┘    └────────┬────────┘   │
└─────────────────────────────────────────────│────────────┘
                                              │
                      HTTPS (公网/内网穿透)   │
                                              ▼
┌─────────────────────────────────────────────────────────┐
│                  GDD Agent 服务 (Node.js)                │
│                                                          │
│  ┌──────────────────────────────────────────────────┐   │
│  │                   接入层                           │   │
│  │  ┌───────────┐  ┌────────────┐  ┌────────────┐ │   │
│  │  │ 飞书 Webhook │  │ 管理后台 API │  │ 健康检查  │ │   │
│  │  └─────┬─────┘  └──────┬─────┘  └────────────┘ │   │
│  └────────┼───────────────┼──────────────────────────┘   │
│           │               │                              │
│  ┌────────▼───────────────▼──────────────────────────┐   │
│  │                   服务层                            │   │
│  │                                                      │   │
│  │  ┌─────────────┐  ┌─────────────┐  ┌────────────┐ │   │
│  │  │ 消息处理器   │  │ Agent 编排   │  │ 工具系统   │ │   │
│  │  │ (message-   │  │  (ReAct     │  │ (动态注册) │ │   │
│  │  │  handler)   │  │   循环)     │  │            │ │   │
│  │  └──────┬──────┘  └──────┬──────┘  └─────┬──────┘ │   │
│  │         │                │                 │        │   │
│  │  ┌──────▼──────┐  ┌──────▼──────┐  ┌──────▼──────┐ │   │
│  │  │ GDD 生成器   │  │ LLM 服务     │  │ RAG 检索    │ │   │
│  │  │ (模板+引导)  │  │ (统一接口)   │  │ (向量检索)  │ │   │
│  │  └──────┬──────┘  └─────────────┘  └──────┬──────┘ │   │
│  └─────────┼─────────────────────────────────┼──────────┘   │
│            │                                 │              │
│  ┌─────────▼─────────────────────────────────▼──────────┐   │
│  │                    数据层                             │   │
│  │                                                        │   │
│  │  ┌─────────────┐  ┌─────────────┐  ┌────────────┐ │   │
│  │  │ SQLite      │  │ Embedding   │  │ Markdown   │ │   │
│  │  │ (sql.js)    │  │ (本地模型)  │  │ 文件存储    │ │   │
│  │  └─────────────┘  └─────────────┘  └────────────┘ │   │
│  └──────────────────────────────────────────────────┘   │
│                                                          │
│  ┌──────────────────────────────────────────────────┐   │
│  │                管理后台 (静态页面)                  │   │
│  │  统计概览 · 项目管理 · 模型配置 · 白名单 · 日志    │   │
│  └──────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────┘
```

### 2.2 模块职责

| 模块 | 文件 | 核心职责 |
|------|------|----------|
| **接入层** | | |
| 飞书 Webhook | `src/app.ts` | 接收飞书事件回调，验证签名，分发消息 |
| 管理后台 API | `src/routes/index.ts` | 提供管理后台的 REST API |
| 静态文件服务 | `src/app.ts` | 托管管理后台前端页面 |
| **服务层** | | |
| 消息处理器 | `src/services/message-handler.ts` | 指令解析、白名单检查、会话管理、消息分发 |
| Agent 编排 | `src/agents/agent.ts` | ReAct 循环、思考-行动-观察流程 |
| 工具系统 | `src/agents/tools.ts` | 工具注册、调用、Function Calling Schema 生成 |
| 内置工具 | `src/agents/builtin-tools.ts` | search_docs、get_document、list_documents 等 |
| GDD 生成器 | `src/agents/gdd-generator.ts` | 快速生成 + 引导式问答两种模式 |
| LLM 服务 | `src/services/llm.ts` | 统一大模型调用接口（OpenAI 兼容协议） |
| RAG 检索 | `src/services/rag.ts` | 文档切片、向量化、相似度搜索 |
| Embedding | `src/services/embedding.ts` | 本地 Embedding 模型调用 |
| 模板服务 | `src/services/template.ts` | GDD 模板加载、变量渲染 |
| 项目管理 | `src/services/project.ts` | 项目 CRUD |
| 文档服务 | `src/services/document.ts` | 文档 CRUD、内容读写 |
| 会话服务 | `src/services/conversation.ts` | 会话状态、消息历史 |
| **数据层** | | |
| 数据库 | `src/db/index.ts` | SQLite 初始化、查询封装、自动保存 |
| **前端** | | |
| 管理后台 | `public/index.html` | 单页面管理后台 |

---

## 3. 核心数据流

### 3.1 消息处理流程

```
飞书用户发消息
    │
    ▼
飞书服务器 → Webhook 回调
    │
    ▼
app.ts: /feishu/webhook
    │
    ├─ 签名验证（可选）
    ├─ URL 验证（首次配置时）
    └─ 消息事件分发
          │
          ▼
feishu.ts: handleReceivedMessage()
    │
    ▼
message-handler.ts: initMessageHandler()
    │
    ├─ 提取文本内容
    ├─ 白名单检查 ── 不在白名单 → 返回提示
    ├─ 首次对话欢迎
    ├─ 指令判断（以 / 开头）
    │     │
    │     ├─ /help → 帮助卡片
    │     ├─ /project → 项目管理
    │     ├─ /gdd → GDD 生成
    │     ├─ /clear → 清空会话
    │     └─ /feedback → 反馈
    │
    └─ 普通消息 → handleNormalMessage()
                │
                ▼
          Agent 编排 (ReAct 循环)
                │
                ├─ 构造 System Prompt
                ├─ 调用 LLM
                ├─ 解析 Function Call
                ├─ 执行工具（检索文档等）
                ├─ 结果回传给 LLM
                └─ 生成最终回答 → 发送给用户
```

### 3.2 GDD 生成流程

```
用户: /gdd 做一个像素风 Roguelike
    │
    ▼
handleGDDCommand()
    │
    ├─ 有描述 → 快速生成模式 (generateGDDQuick)
    └─ 无描述 → 引导式生成 (initGuideState)

快速生成模式:
    │
    ├─ 1. 调用 LLM 提取关键信息（游戏名、类型、玩法...）
    ├─ 2. 创建项目
    ├─ 3. 渲染 GDD 模板（变量替换）
    ├─ 4. 保存 Markdown 文件
    ├─ 5. 向量化存储（用于后续问答）
    └─ 6. 返回生成结果卡片

引导式生成模式:
    │
    ├─ 1. 初始化引导状态（按模板章节顺序）
    ├─ 2. 逐个章节提问
    ├─ 3. 收集用户回答
    └─ 4. 全部完成后生成完整 GDD
```

### 3.3 RAG 问答流程

```
用户: 游戏的核心玩法是什么？
    │
    ▼
Agent 收到问题
    │
    ├─ 构造检索查询
    ▼
search_docs 工具被调用
    │
    ├─ 1. 问题向量化（本地 Embedding）
    ├─ 2. 向量相似度搜索（从 doc_chunks 表）
    ├─ 3. 取 Top-K 相关片段
    └─ 4. 返回检索结果
    │
    ▼
Agent 拿到上下文
    │
    ├─ 把检索结果拼入 Prompt
    ├─ 调用 LLM 生成回答
    └─ 返回给用户
```

---

## 4. 数据模型

### 4.1 数据库表结构

```sql
-- 项目表
CREATE TABLE projects (
  id TEXT PRIMARY KEY,           -- proj_xxx
  name TEXT NOT NULL UNIQUE,     -- 项目名称
  description TEXT DEFAULT '',   -- 项目描述
  feishu_folder_token TEXT,      -- 飞书文件夹 token（预留）
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- 文档表
CREATE TABLE documents (
  id TEXT PRIMARY KEY,           -- doc_xxx
  project_id TEXT NOT NULL,      -- 所属项目
  title TEXT NOT NULL,           -- 文档标题
  feishu_doc_token TEXT,         -- 飞书文档 token（预留）
  file_path TEXT,                -- 本地文件路径
  status TEXT DEFAULT 'draft',   -- 状态: draft/active/archived
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- 文档切片表（用于 RAG 检索）
CREATE TABLE doc_chunks (
  id TEXT PRIMARY KEY,           -- chunk_xxx
  doc_id TEXT NOT NULL,          -- 所属文档
  project_id TEXT NOT NULL,      -- 所属项目
  content TEXT,                  -- 切片内容
  embedding TEXT,                -- 向量（JSON 数组字符串）
  position INTEGER,              -- 在原文中的位置
  created_at TEXT DEFAULT (datetime('now'))
);

-- 会话表
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,           -- conv_xxx
  user_id TEXT NOT NULL,         -- 飞书用户 ID
  chat_id TEXT,                  -- 群聊 ID（单聊时为 null）
  project_id TEXT,               -- 当前关联的项目
  state TEXT DEFAULT 'idle',     -- 会话状态: idle/gdd_guide/...
  state_data TEXT,               -- 状态数据（JSON）
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- 消息历史表
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL, -- 所属会话
  role TEXT NOT NULL,            -- user/assistant/system/function
  content TEXT,                  -- 消息内容
  created_at TEXT DEFAULT (datetime('now'))
);

-- 用户白名单
CREATE TABLE whitelist (
  user_id TEXT PRIMARY KEY,      -- 飞书用户 ID
  name TEXT,                     -- 用户名
  added_at TEXT DEFAULT (datetime('now'))
);

-- 用户反馈
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

-- 审计日志
CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,          -- 操作类型
  detail TEXT,                   -- 详情
  created_at TEXT DEFAULT (datetime('now'))
);

-- 统计数据表
CREATE TABLE statistics (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL UNIQUE,     -- 日期 YYYY-MM-DD
  llm_calls INTEGER DEFAULT 0,   -- LLM 调用次数
  active_users INTEGER DEFAULT 0,-- 活跃用户数
  tokens_used INTEGER DEFAULT 0  -- Token 消耗量
);

-- 飞书绑定表（预留）
CREATE TABLE chat_bindings (
  chat_id TEXT PRIMARY KEY,      -- 飞书 chat_id
  project_id TEXT,               -- 绑定的项目
  created_at TEXT DEFAULT (datetime('now'))
);
```

### 4.2 文件存储结构

```
data/
├── gdd-agent.db          # SQLite 数据库
├── projects/             # GDD 文档（Markdown）
│   ├── proj_xxx/
│   │   └── 游戏设计文档.md
│   └── proj_yyy/
│       └── 游戏设计文档.md
└── indexes/              # 向量索引（预留，当前存在数据库里）
```

---

## 5. Agent 设计

### 5.1 ReAct 循环

Agent 采用 ReAct (Reasoning + Acting) 模式：

```
思考 (Thought) → 行动 (Action) → 观察 (Observation) → 再思考... → 最终答案
```

实现位置：`src/agents/agent.ts` → `runAgent()`

最大迭代次数：默认 5 次，可配置。

### 5.2 系统提示词

位置：`src/prompts/system-prompt.md`

核心设定：
- 你是一个专业的游戏设计文档（GDD）助手
- 你可以调用工具来检索项目文档
- 回答要基于检索到的文档内容，不要编造
- 如果文档中没有相关信息，如实告知

### 5.3 内置工具

| 工具名 | 功能 | 参数 |
|--------|------|------|
| `search_docs` | 在当前项目的文档中搜索相关内容 | query: 搜索关键词 |
| `get_document` | 获取完整文档内容 | doc_id: 文档 ID |
| `list_documents` | 列出当前项目的所有文档 | 无 |
| `get_current_project` | 获取当前项目信息 | 无 |

工具系统支持动态注册，新增工具只需：
1. 定义 `ToolDefinition`（名称、描述、参数 Schema）
2. 实现执行函数
3. 调用 `registerTool()` 注册

### 5.4 Function Calling 协议

使用 OpenAI 兼容的 Function Calling 格式：

```json
{
  "name": "search_docs",
  "arguments": {
    "query": "核心玩法"
  }
}
```

Agent 从 LLM 响应中解析 function_call，然后执行对应工具，把结果以 `function` 角色回传。

---

## 6. GDD 模板系统

### 6.1 模板文件

| 模板 | 文件 | 适用场景 |
|------|------|----------|
| 迷你版 | `src/templates/mini-gdd.md` | 快速原型、小型游戏 |
| 标准版 | `src/templates/standard-gdd.md` | 正式项目、中型团队 |

### 6.2 模板语法

使用 `{{变量名}}` 进行变量替换：

```markdown
# {{game_name}} 游戏设计文档

## 1. 游戏概述
{{one_liner}}
```

模板渲染引擎：`src/services/template.ts` → `renderTemplate()`

---

## 7. 扩展点

### 7.1 新增 LLM 提供商

`src/services/llm.ts` 使用 OpenAI 兼容协议，理论上所有兼容 OpenAI API 的服务都可以直接用（改 base_url 和 api_key 即可）。

已验证：DeepSeek、OpenAI

### 7.2 新增 GDD 模板

1. 在 `src/templates/` 下新建 `.md` 文件
2. 在 `src/services/template.ts` 中注册模板
3. 在生成器中添加对应模板 ID 的支持

### 7.3 新增 Agent 工具

1. 实现 `Tool` 接口（见 `src/agents/tools.ts`）
2. 调用 `registerTool()` 注册
3. 工具会自动出现在 Function Calling Schema 中

### 7.4 新增飞书指令

在 `src/services/message-handler.ts` 的 `handleCommand()` switch 中添加新 case。

---

## 8. 设计权衡（Trade-offs）

| 决策 | 收益 | 代价 | 适用场景 |
|------|------|------|----------|
| SQL.js (WASM) 替代 better-sqlite3 | 无编译依赖，Windows 直接跑 | 性能稍低（但足够） | 中小规模数据 |
| 本地 Embedding 模型 | 不依赖外部 API，数据不出本地 | 首次启动下载模型，占内存 | 隐私敏感场景 |
| 原生 HTML 管理后台 | 零构建，打开即用 | 交互复杂时维护成本高 | 简单 CRUD 后台 |
| 单进程部署 | 简单，适合小团队 | 高并发受限 | 中小团队（<50人） |
