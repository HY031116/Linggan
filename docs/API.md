# 灵感 Linggan IPC 接口文档

## 1. 概述

灵感 Linggan 使用 Electron 的 IPC（进程间通信）在渲染进程和主进程之间通信。渲染进程通过 [preload.ts](file:///d:/My%20Project/SOLO/Linggan/src/main/preload.ts) 暴露的 `window.api` 具名方法调用，禁止直接访问 `ipcRenderer`。

### 1.1 设计原则

- **Request/Response 模式**：类似 HTTP，渲染进程发请求，主进程返回结果
- **统一返回格式**：所有接口返回 `{ success: boolean, data?: T, error?: string, code?: string }`
- **命名约定**：`domain:action`，如 `project:list`、`chat:send`
- **通道隔离**：按功能模块分组注册，共 6 个 IPC 模块（conversation-state 为内部状态管理模块，不直接注册 IPC 通道）
- **参数验证**：所有 IPC 入参必须使用 Zod schema 验证
- **事件推送**：主进程→渲染进程使用 `webContents.send()`，通道名同 IPC 命名规范

### 1.2 调用方式

**渲染进程调用**：
```javascript
// 通过 preload 暴露的 window.api 调用
const result = await window.api.project.create('我的游戏', '一个像素风 Roguelike');

// 处理结果
if (result.success) {
  console.log('成功', result.data);
} else {
  console.error('失败', result.error, result.code);
}
```

**事件监听（主→渲染推送）**：
```javascript
// 监听流式 token
const unbind = window.api.chat.onStreamToken((data) => {
  appendContent(data.content);
});

// 不需要时取消监听
unbind();
```

**统一响应格式**：
```typescript
interface IpcResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;  // 错误码，如 NOT_FOUND / VALIDATION_ERROR
}
```

### 1.3 API 结构总览

```
window.api
├── app          # 应用信息
├── window       # 窗口控制
├── project      # 项目管理
├── document     # 文档管理 + 版本历史
├── chat         # AI 对话 + 权限模式 + 附件管理
├── conversation # 多对话管理
├── config       # 配置管理
└── template     # GDD 模板
```

---

## 2. 应用与窗口（app/window）

### 2.1 app:info — 获取应用信息

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: {
    name: string;        // 应用名称: "灵感 Linggan"
    version: string;     // 版本号
    platform: string;    // 平台: win32 / darwin / linux
    dataPath: string;    // 数据目录绝对路径
  }
}
```

### 2.2 app:openDataFolder — 打开数据目录

在系统文件管理器中打开数据目录。

**请求参数**：无

**响应数据**：
```typescript
{ success: true, data: { opened: true } }
```

### 2.3 app:openExternal — 用外部浏览器打开链接

仅允许 `http:` / `https:` 协议，白名单校验防止安全风险。

**请求参数**：
```typescript
{
  url: string;  // 要打开的 URL（必须是 http/https）
}
```

**响应数据**：
```typescript
{ success: true, data: { opened: true } }
```

### 2.4 窗口控制接口

| 方法 | 通道 | 说明 | 参数 |
|------|------|------|------|
| `window.api.window.minimize()` | `window:minimize` | 最小化窗口 | 无 |
| `window.api.window.maximize()` | `window:maximize` | 最大化/还原窗口（切换） | 无 |
| `window.api.window.close()` | `window:close` | 关闭窗口 | 无 |
| `window.api.window.isMaximized()` | `window:isMaximized` | 查询窗口是否最大化 | 无 |

**isMaximized 响应**：
```typescript
{ success: true, data: { isMaximized: boolean } }
```

### 2.5 窗口事件

| 事件监听方法 | 通道 | 触发时机 | 数据 |
|-------------|------|----------|------|
| `window.api.window.onMaximizedChange(cb)` | `window:maximized-changed` | 窗口最大化状态变化 | `{ isMaximized: boolean }` |

---

## 3. 项目管理（project）

### 3.1 project:list — 获取项目列表

获取所有项目，按最后打开时间倒序排序。

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;           // 项目 ID (proj_ 前缀)
      name: string;         // 项目名称
      description: string;  // 项目描述
      created_at: string;   // 创建时间 (ISO)
      updated_at: string;   // 更新时间 (ISO)
      last_opened_at: string; // 最后打开时间 (ISO)
    }
  ]
}
```

### 3.2 project:get — 获取单个项目

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：同 `project:list` 的单个项目对象。

**错误码**：
- `NOT_FOUND` - 项目不存在

### 3.3 project:create — 创建项目

**请求参数**：
```typescript
{
  name: string;           // 项目名称（必填）
  description?: string;   // 项目描述（可选）
}
```

**响应数据**：同 `project:get`

**错误码**：
- `VALIDATION_ERROR` - 项目名称不能为空
- `ALREADY_EXISTS` - 项目名称已存在

### 3.4 project:update — 更新项目信息

**请求参数**：
```typescript
{
  id: string;             // 项目 ID
  name?: string;          // 新名称（可选）
  description?: string;   // 新描述（可选）
}
```

**响应数据**：同 `project:get`

### 3.5 project:delete — 删除项目

⚠️ 删除项目会**级联删除**所有关联的文档、对话、消息、向量分块、版本历史，不可恢复。同时会清理磁盘上的项目文档目录，并abort所有关联对话的正在进行的请求。

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{ success: true, data: { deleted: true } }
```

### 3.6 project:switch — 切换当前项目

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    projectId: string;
    projectName: string;
  }
}
```

---

## 4. 对话管理（conversation）

### 4.1 conversation:list — 获取对话列表

获取指定项目下的所有对话，按更新时间倒序。

**请求参数**：
```typescript
{
  projectId?: string | null;  // 项目 ID，不传则使用当前项目
}
```

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;           // 对话 ID (conv_ 前缀)
      project_id: string | null; // 所属项目 ID
      title: string;        // 对话标题（首条消息自动命名）
      created_at: string;   // 创建时间
      updated_at: string;   // 更新时间
    }
  ]
}
```

### 4.2 conversation:get — 获取单个对话（含消息）

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    project_id: string | null;
    title: string;
    created_at: string;
    updated_at: string;
    messages: Array<{     // 消息列表（不含 system 消息）
      id: string;
      role: 'user' | 'assistant';
      content: string;
      created_at: string;
      token_count?: number;
    }>;
  }
}
```

**错误码**：
- `NOT_FOUND` - 对话不存在

### 4.3 conversation:create — 创建新对话

**请求参数**：
```typescript
{
  projectId?: string | null;  // 项目 ID，不传则使用当前项目
  title?: string;             // 初始标题，默认"新对话"
}
```

**响应数据**：同 `conversation:list` 的单个对话对象（不含 messages）。

### 4.4 conversation:rename — 重命名对话

**请求参数**：
```typescript
{
  id: string;
  title: string;  // 新标题
}
```

**响应数据**：更新后的对话对象。

### 4.5 conversation:delete — 删除对话

删除对话会：1) abort当前对话正在进行的LLM请求 2) 清理内存中的ConversationState 3) 级联删除所有消息。

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{ success: true, data: { deleted: true } }
```

---

## 5. 文档管理（document）

### 5.1 document:list — 获取项目文档列表

**请求参数**：
```typescript
{ projectId: string }
```

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;           // 文档 ID (doc_ 前缀)
      project_id: string;   // 所属项目 ID
      title: string;        // 文档标题
      template_id: string;  // 使用的模板 ID
      file_path: string;    // Markdown 文件路径
      created_at: string;
      updated_at: string;
      word_count: number;   // 字数统计
    }
  ]
}
```

### 5.2 document:get — 获取文档详情（含内容）

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    project_id: string;
    title: string;
    template_id: string;
    file_path: string;
    created_at: string;
    updated_at: string;
    word_count: number;
    content: string;  // Markdown 完整内容
  }
}
```

### 5.3 document:create — 创建文档

**请求参数**：
```typescript
{
  projectId: string;    // 项目 ID（必填）
  title: string;        // 文档标题（必填）
  content?: string;     // 初始 Markdown 内容（可选）
  templateId?: string;  // 模板 ID（可选）
}
```

**响应数据**：同 `document:get`

### 5.4 document:update — 更新文档

支持部分更新（只传 title 或只传 content）。通过 IPC 调用时，内容变化自动创建版本快照（reason='manual_edit'）。文件名非法字符 `<>:"/\|?*` 自动替换为 `_`。

> **注意**：`reason` 和 `skipSnapshot` 参数仅在主进程内部（Agent 工具调用）使用，不通过 IPC 暴露给渲染进程。GDD 流式生成通过内部服务层调用 `createDocument(skipSnapshot=true)` 跳过初始快照。

**请求参数**：
```typescript
{
  id: string;           // 文档 ID（必填）
  title?: string;       // 新标题（可选）
  content?: string;     // 新 Markdown 内容（可选）
}
```

**响应数据**：同 `document:get`（更新后的值）

### 5.5 document:delete — 删除文档

级联删除：向量分块、版本历史。同时同步清理磁盘Markdown文件。

**请求参数**：
```typescript
{ id: string }
```

**响应数据**：
```typescript
{ success: true, data: { deleted: true } }
```

### 5.6 document:export — 导出文档

将文档复制为 Markdown 文件到用户指定的位置（弹出系统保存对话框，预填「默认导出目录」配置，未设置时回退系统下载目录）。

**请求参数**：
```typescript
{
  id: string;         // 文档 ID
  format?: 'md';      // 导出格式（目前只支持 md，默认 md）
}
```

**响应数据**：
```typescript
// 成功
{
  success: true,
  data: {
    path: string;     // 实际导出的文件绝对路径
  }
}
// 用户取消
{ success: false, code: 'CANCELLED' }
```

### 5.7 document:exportProject — 导出整个项目

将项目下所有文档复制为 Markdown 文件，写入用户在对话框中选择的目录下的「<项目名>/」子文件夹（同名文件自动追加 `(2)` 等后缀）。仅导出文档正文，不含对话与版本历史。

**请求参数**：
```typescript
{
  projectId: string;  // 项目 ID
}
```

**响应数据**：
```typescript
// 成功
{
  success: true,
  data: {
    dir: string;      // 项目导出文件夹的绝对路径
    count: number;    // 成功导出的文档数量
  }
}
// 用户取消
{ success: false, code: 'CANCELLED' }
```

### 5.8 config:pickExportDir — 选择默认导出目录

弹出系统目录选择对话框，返回用户选择的目录路径（不落库，由 `config:update` 统一保存）。

**请求参数**：
```typescript
{
  current?: string;   // 可选，对话框预填的当前目录
}
```

**响应数据**：
```typescript
// 成功
{ success: true, data: { path: string } }
// 用户取消
{ success: false, code: 'CANCELLED' }
```

### 5.9 版本历史接口

#### document:versions — 获取版本列表

**请求参数**：
```typescript
{ id: string }  // 文档 ID
```

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;         // 版本 ID (ver_ 前缀)
      doc_id: string;     // 文档 ID
      reason: string;     // 版本原因：create/manual_edit/ai_edit/gdd_generate/rollback
      word_count: number; // 版本字数
      created_at: string;
    }
  ]
}
```

最多保留 30 个版本。

#### document:version:get — 获取指定版本内容

**请求参数**：
```typescript
{ versionId: string }
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    doc_id: string;
    content: string;  // 该版本的完整 Markdown 内容
    reason: string;
    word_count: number;
    created_at: string;
  }
}
```

#### document:version:rollback — 回滚到指定版本

⚠️ 回滚**不会覆盖历史**，而是创建一个新的版本快照（reason='rollback'），内容为指定版本的内容。

**请求参数**：
```typescript
{ versionId: string }
```

**响应数据**：回滚后的文档对象（同 document:get）。

### 5.8 文档相关事件（主→渲染推送）

| 事件监听方法 | 通道 | 触发时机 | 数据 |
|-------------|------|----------|------|
| `window.api.document.onCreated(cb)` | `document:created` | 新文档创建完成 | `{ id, title, project_id }` |
| `window.api.document.onUpdated(cb)` | `document:updated` | 文档更新完成 | `{ id, title, word_count }` |
| `window.api.document.onStreamingStart(cb)` | `document:streaming-start` | GDD流式生成开始 | `{ documentId, title }` |
| `window.api.document.onStreamingUpdate(cb)` | `document:streaming-update` | GDD流式token推送 | `{ content, documentId }` |
| `window.api.document.onStreamingError(cb)` | `document:streaming-error` | GDD流式生成出错 | `{ error, documentId }` |
| `window.api.document.onAiUpdating(cb)` | `document:ai-updating` | AI即将修改文档 | `{ isCreating, isOnlyRename, editSummary }` |
| `window.api.document.onAiPreview(cb)` | `document:ai-preview` | AI修改实时预览 | `{ content, documentId }` |
| `window.api.document.onAiDone(cb)` | `document:ai-done` | AI文档操作完成 | `{ documentId, isCreated, wordCount, prevWordCount }` |

---

## 6. AI 对话（chat）

### 6.1 chat:send — 发送消息（流式，推荐）

发送一条消息，通过事件通道流式返回结果。这是主要的聊天入口。

**请求参数**：
```typescript
{
  message: string;                     // 用户消息内容（必填）
  projectId?: string;                  // 项目 ID（可选，使用当前项目）
  conversationId?: string;             // 对话 ID（可选，使用当前对话）
  documentId?: string;                 // 当前打开的文档 ID（可选，自动注入上下文）
}
```

**响应数据**（invoke立即返回，真正的内容通过事件推送）：
```typescript
{ success: true, data: { accepted: true } }
```

**流式输出通过以下事件监听接收**，见 6.7 节。

### 6.2 chat:cancel — 取消当前生成

abort当前对话的AbortController，停止LLM生成和工具执行。

**请求参数**：
```typescript
{
  projectId?: string;
  conversationId?: string;
}
```

**响应数据**：
```typescript
{ success: true, data: { cancelled: true } }
```

### 6.3 chat:history — 获取对话历史

**请求参数**：
```typescript
{
  projectId?: string;
  conversationId?: string;
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    messages: Array<{
      id: string;
      role: 'user' | 'assistant' | 'system';
      content: string;
      created_at: string;
      token_count?: number;
    }>;
    conversationId: string;
    permissionMode: 'ask' | 'edit';
  }
}
```

### 6.4 chat:clear — 清空当前对话

清空对话消息（不删除对话本身），同时清空recentToolResults缓存。

**请求参数**：
```typescript
{
  projectId?: string;
  conversationId?: string;
}
```

**响应数据**：
```typescript
{ success: true, data: { cleared: true } }
```

### 6.5 权限模式接口

#### chat:set-mode — 切换权限模式

**请求参数**：
```typescript
{
  mode: 'ask' | 'edit';  // 目标模式
  projectId?: string;
  conversationId?: string;
}
```

切换到 `ask` 模式时会自动清空 attachedDocIds。GDD生成后自动切换到 `edit`。

**响应数据**：
```typescript
{ success: true, data: { mode: 'ask' | 'edit' } }
```

#### chat:get-mode — 获取当前权限模式

**请求参数**：
```typescript
{
  projectId?: string;
  conversationId?: string;
}
```

**响应数据**：
```typescript
{ success: true, data: { mode: 'ask' | 'edit' } }
```

### 6.6 文档附件接口（Edit模式）

#### chat:attach-doc — 添加文档到附件

**请求参数**：
```typescript
{
  docId: string;        // 要附件的文档 ID
  projectId?: string;
  conversationId?: string;
}
```

#### chat:detach-doc — 移除文档附件

**请求参数**：
```typescript
{
  docId: string;        // 要移除的文档 ID
  projectId?: string;
  conversationId?: string;
}
```

#### chat:clear-attachments — 清空所有附件

**请求参数**：
```typescript
{
  projectId?: string;
  conversationId?: string;
}
```

### 6.7 聊天相关事件（主→渲染推送）

| 事件监听方法 | 通道 | 触发时机 | 数据 |
|-------------|------|----------|------|
| `window.api.chat.onStreamToken(cb)` | `chat:stream-token` | 逐token流式输出 | `{ content: string }` |
| `window.api.chat.onStreamDone(cb)` | `chat:stream-done` | 回复完成 | `{ content, type, createdDocIds, updatedDocIds, toolCalls, usedTools, truncated, conversationId }` |
| `window.api.chat.onStreamError(cb)` | `chat:stream-error` | 回复出错 | `{ error: string }` |
| `window.api.chat.onThinkingUpdate(cb)` | `chat:thinking-update` | Agent思考/工具状态更新 | `{ phase, toolName?, thinking_text? }` |
| `window.api.chat.onModeChanged(cb)` | `chat:mode-changed` | 权限模式切换 | `{ mode: 'ask' | 'edit' }` |

**chat:thinking-update phase 说明**：
- `thinking_text` - 正在输出思考文本，data.thinking_text 为增量内容
- `tool_start` - 工具开始执行，data.toolName 为工具名（如"搜索文档"、"读取文档"）
- `tool_call` - 工具调用就绪（并行执行时可能连续触发多个）

**chat:stream-done type 说明**：
- `text` - 普通文本回复
- `gdd_generated` - GDD生成完成
- `command` - 斜杠命令执行结果
- `error` - 出错

**chat:stream-done 字段说明**：
- `truncated: boolean` - 是否因 max_tokens 被截断（前端显示"继续生成"按钮）
- `createdDocIds: string[]` - 本轮创建的文档ID列表
- `updatedDocIds: string[]` - 本轮更新的文档ID列表
- `usedTools: string[]` - 本轮使用的工具名列表
- `toolCalls: number` - 工具调用次数

---

## 7. 配置管理（config）

### 7.1 config:get — 获取配置

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: {
    llm: {
      provider: string;       // 提供商: deepseek / openai / custom
      api_key: string;        // API Key（YAML用下划线）
      base_url: string;       // Base URL
      model: string;          // 模型名称
      temperature: number;    // 温度 (0-1，默认0.7)
      max_tokens: number;     // 最大生成Token（默认8000）
    },
    app: {
      theme: string;          // 主题: auto / dark（仅支持暗色）
      window_size: {
        width: number;
        height: number;
      };
      last_project_id: string | null;
    },
    feishu: {
      enabled: boolean;       // 是否启用飞书（默认false，可选）
      app_id?: string;
      app_secret?: string;
    },
    logging: {
      level: string;          // 日志级别: info/debug/warn/error
      pretty: boolean;        // 是否美化输出
    }
  }
}
```

> 注意：YAML配置使用下划线命名（`api_key`、`base_url`），但preload层可能做了驼峰转换，以实际Zod schema为准。

### 7.2 config:update — 更新配置

支持部分更新，只传需要修改的字段。更新前通过Zod schema验证。

**请求参数**：
```typescript
{
  llm?: {
    provider?: string;
    api_key?: string;
    base_url?: string;
    model?: string;
    temperature?: number;
    max_tokens?: number;
  },
  app?: {
    theme?: string;
    window_size?: { width: number; height: number };
    last_project_id?: string | null;
  },
  feishu?: {
    enabled?: boolean;
    app_id?: string;
    app_secret?: string;
  }
}
```

**环境变量覆盖**（优先级高于config.yaml）：
- `LLM_API_KEY`
- `LLM_BASE_URL`
- `LLM_MODEL`

**响应数据**：同 `config:get`（返回完整配置）

### 7.3 config:testConnection — 测试LLM连接

**请求参数**：
```typescript
{
  api_key?: string;     // 临时API Key（可选，不传则用当前配置）
  base_url?: string;    // 临时Base URL（可选）
  model?: string;       // 临时模型（可选）
}
```

发送一个极简的测试请求验证连接是否正常。

**响应数据**：
```typescript
{ success: true, data: { ok: true, message?: string } }
// 或
{ success: false, error: "连接失败: ..." }
```

### 7.4 config:listSwitchable — 列出可切换的模型供应商

**请求参数**：无

供模型快速切换器渲染分组。仅返回凭据完整（API Key / Base URL 齐备，Ollama 免 Key）的供应商，判定规则在主进程 `resolveProviderCredentials`（`src/services/llm.ts`）。

**响应数据**：
```typescript
{
  success: true,
  data: {
    current: { provider: string; model: string },  // 当前生效供应商与模型
    providers: [
      { provider: string; model: string; base_url: string }  // model 为该供应商记录的最后使用模型
    ];
  }
}
```

### 7.5 config:listModels — 拉取供应商模型列表

**请求参数**：
```typescript
{ provider: string }  // 供应商 id
```

主进程解析该供应商凭据后请求 OpenAI 兼容 `GET {base_url}/models`（10s 超时），返回去重排序的模型名列表。未配置凭据返回 `code: 'NOT_CONFIGURED'`；HTTP 401/404/429/超时等映射为中文错误提示。

**响应数据**：
```typescript
{ success: true, data: { models: string[] } }
```

### 7.6 config:switchModel — 切换生效模型

**请求参数**：
```typescript
{
  provider: string;   // 供应商 id
  model?: string;     // 模型名（省略则用该供应商已记录的模型）
}
```

全局生效：更新 config 顶层镜像四字段（`provider/api_key/base_url/model`），下一条消息即刻生效；同时写入该供应商 vault 槽位 `model` 字段记住最后使用模型，并重置 LLM 单例。未配置供应商返回 `code: 'NOT_CONFIGURED'`。

**响应数据**：
```typescript
{ success: true, data: { provider: string; model: string; base_url: string } }
```

---

## 8. GDD 模板（template）

### 8.1 template:list — 获取模板列表

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;          // 模板 ID: mini / standard
      name: string;        // 模板名称
      description: string; // 模板描述
      questionCount: number; // 引导式问题数
      sections: string[];  // 包含的章节列表
    }
  ]
}
```

### 8.2 template:get — 获取模板详情

**请求参数**：
```typescript
{ id: string }  // mini 或 standard
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    name: string;
    description: string;
    content: string;     // 模板内容（Markdown + {{变量}} 占位符）
    variables: string[]; // 变量列表
    questions: string[]; // 引导式问题列表
  }
}
```

---

## 9. 错误处理

### 9.1 错误格式

所有接口失败时返回统一格式：

```typescript
{
  success: false,
  error: string;  // 用户可读的错误信息（已HTML转义）
  code?: string;  // 错误码（机器可读）
}
```

### 9.2 常见错误码

| 错误码 | 说明 |
|--------|------|
| `NOT_FOUND` | 资源不存在（项目/文档/对话/版本找不到） |
| `VALIDATION_ERROR` | Zod 参数验证失败 |
| `ALREADY_EXISTS` | 资源已存在（项目名重复等） |
| `LLM_ERROR` | 大模型调用失败（网络错误、认证失败、余额不足等） |
| `INTERNAL_ERROR` | 内部未预期错误 |

### 9.3 错误处理铁律

- 所有用户可见的error消息必须经过 `escapeHtml()` 转义，防止XSS
- 错误路径必须先持久化assistant错误消息，再返回错误响应，防止用户消息孤立
- 数据库操作失败重试最多5次，记录error日志但不崩溃
- LLM流式错误要清理AbortController和半完成的消息状态
