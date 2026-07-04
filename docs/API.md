# 灵感 Linggan IPC 接口文档

## 1. 概述

灵感 Linggan 使用 Electron 的 IPC（进程间通信）在渲染进程和主进程之间通信。

### 1.1 设计原则

- **Request/Response 模式**：类似 HTTP，渲染进程发请求，主进程返回结果
- **统一返回格式**：所有接口返回 `{ success: boolean, data?: any, error?: string }`
- **命名约定**：`domain:action`，如 `project:list`、`chat:send`
- **通道隔离**：按功能模块分组注册

### 1.2 调用方式

**渲染进程调用**：
```javascript
// 引入 ipc 客户端
import { ipc } from './js/ipc.js';

// 调用接口
const result = await ipc.invoke('project:create', {
  name: '我的游戏',
  description: '一个像素风 Roguelike'
});

// 处理结果
if (result.success) {
  console.log('成功', result.data);
} else {
  console.error('失败', result.error);
}
```

**统一响应格式**：
```typescript
interface IpcResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}
```

---

## 2. 项目管理（project）

### 2.1 project:list — 获取项目列表

获取所有项目，按最后打开时间排序。

**请求参数**：
```typescript
// 无参数
```

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;           // 项目 ID (UUID)
      name: string;         // 项目名称
      description: string;  // 项目描述
      created_at: string;   // 创建时间 (ISO)
      updated_at: string;   // 更新时间 (ISO)
      last_opened_at: string; // 最后打开时间 (ISO)
      isCurrent: boolean;   // 是否是当前项目
    }
  ]
}
```

### 2.2 project:get — 获取单个项目

**请求参数**：
```typescript
{
  id: string;  // 项目 ID
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    name: string;
    description: string;
    created_at: string;
    updated_at: string;
    last_opened_at: string;
  }
}
```

### 2.3 project:create — 创建项目

**请求参数**：
```typescript
{
  name: string;           // 项目名称（必填）
  description?: string;   // 项目描述（可选）
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    name: string;
    description: string;
    created_at: string;
    updated_at: string;
    last_opened_at: string;
  }
}
```

**错误场景**：
- `项目名称不能为空`
- `项目名称已存在`

### 2.4 project:update — 更新项目

**请求参数**：
```typescript
{
  id: string;             // 项目 ID
  name?: string;          // 新名称（可选）
  description?: string;   // 新描述（可选）
}
```

**响应数据**：同 `project:get`

### 2.5 project:delete — 删除项目

⚠️ 删除项目会同时删除所有关联的文档和对话，不可恢复。

**请求参数**：
```typescript
{
  id: string;  // 项目 ID
}
```

**响应数据**：
```typescript
{
  success: true,
  data: { deleted: true }
}
```

### 2.6 project:switch — 切换当前项目

**请求参数**：
```typescript
{
  id: string;  // 项目 ID
}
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

## 3. 文档管理（document）

### 3.1 document:list — 获取项目文档列表

**请求参数**：
```typescript
{
  projectId: string;  // 项目 ID
}
```

**响应数据**：
```typescript
{
  success: true,
  data: [
    {
      id: string;           // 文档 ID
      project_id: string;   // 所属项目 ID
      title: string;        // 文档标题
      template_id: string;  // 使用的模板 ID
      file_path: string;    // 文件相对路径
      created_at: string;   // 创建时间
      updated_at: string;   // 更新时间
      word_count: number;   // 字数
    }
  ]
}
```

### 3.2 document:get — 获取文档详情

**请求参数**：
```typescript
{
  id: string;  // 文档 ID
}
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
    content: string;  // Markdown 内容
  }
}
```

### 3.3 document:create — 创建文档

**请求参数**：
```typescript
{
  projectId: string;    // 项目 ID
  title: string;        // 文档标题
  content?: string;     // 初始内容（可选，默认为空）
  templateId?: string;  // 模板 ID（可选）
}
```

**响应数据**：同 `document:get`

### 3.4 document:update — 更新文档内容

**请求参数**：
```typescript
{
  id: string;       // 文档 ID
  content: string;  // 新的 Markdown 内容
  title?: string;   // 新标题（可选）
}
```

**响应数据**：同 `document:get`

### 3.5 document:delete — 删除文档

**请求参数**：
```typescript
{
  id: string;  // 文档 ID
}
```

**响应数据**：
```typescript
{
  success: true,
  data: { deleted: true }
}
```

### 3.6 document:export — 导出文档

**请求参数**：
```typescript
{
  id: string;         // 文档 ID
  format: 'md';       // 导出格式（目前只支持 md）
  savePath?: string;  // 保存路径（可选，默认弹出保存对话框）
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    filePath: string;  // 导出的文件路径
  }
}
```

---

## 4. AI 对话（chat）

### 4.1 chat:send — 发送消息（完整返回）

发送一条消息，等待完整回复后返回。

**请求参数**：
```typescript
{
  message: string;   // 用户消息内容
  projectId?: string; // 项目 ID（可选，使用当前项目）
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    content: string;                    // AI 回复内容
    type: 'text' | 'gdd_generated' | 'command' | 'error';
    projectId: string | null;           // 当前项目 ID
    documentId?: string;                // 如果生成了文档，返回文档 ID
    toolCalls: number;                  // 工具调用次数
  }
}
```

**消息类型说明**：
- `text`：普通文本回复
- `gdd_generated`：GDD 生成完成
- `command`：指令执行结果
- `error`：出错了

### 4.2 chat:stream — 发送消息（流式返回）

发送一条消息，以流式方式逐步返回内容（打字机效果）。

**使用方式**：
```javascript
// 渲染进程
const channel = new BroadcastChannel('chat-stream');
channel.onmessage = (event) => {
  const { type, content, done, error } = event.data;
  
  if (type === 'token') {
    // 收到新的 token，追加到显示
    appendContent(content);
  } else if (type === 'done') {
    // 流式输出完成
    onComplete(content);
  } else if (type === 'error') {
    // 出错
    onError(error);
  }
};

// 发起请求
ipc.invoke('chat:stream', { message: '你好' });
```

**请求参数**：同 `chat:send`

**流式事件**：
| 事件类型 | 说明 | 数据 |
|----------|------|------|
| `token` | 新的文本片段 | `{ content: string }` |
| `tool_call` | 开始调用工具 | `{ toolName: string }` |
| `done` | 输出完成 | `{ content: string, documentId?: string }` |
| `error` | 出错 | `{ error: string }` |

### 4.3 chat:history — 获取对话历史

**请求参数**：
```typescript
{
  projectId?: string;  // 项目 ID（可选，使用当前项目）
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    messages: [
      {
        id: string;            // 消息 ID
        role: 'user' | 'assistant' | 'system';
        content: string;       // 消息内容
        timestamp: string;     // 时间
        token_count?: number;  // Token 数
      }
    ],
    currentProjectId: string | null;
  }
}
```

### 4.4 chat:clear — 清空对话

**请求参数**：
```typescript
{
  projectId?: string;  // 项目 ID（可选，使用当前项目）
}
```

**响应数据**：
```typescript
{
  success: true,
  data: { cleared: true }
}
```

---

## 5. 配置管理（config）

### 5.1 config:get — 获取配置

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: {
    llm: {
      provider: string;       // 提供商: deepseek / openai / custom
      apiKey: string;         // API Key
      baseUrl: string;        // Base URL
      model: string;          // 模型名称
      temperature: number;    // 温度 (0-1)
    },
    app: {
      theme: string;          // 主题: light / dark / auto
      windowSize: {
        width: number;
        height: number;
      };
      lastProjectId: string | null;
    },
    feishu: {
      enabled: boolean;       // 是否启用飞书
      appId?: string;         // 飞书 App ID
      appSecret?: string;     // 飞书 App Secret
    }
  }
}
```

### 5.2 config:set — 保存配置

**请求参数**：
```typescript
{
  // 支持部分更新，只传需要修改的字段
  llm?: {
    provider?: string;
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    temperature?: number;
  },
  app?: {
    theme?: string;
    windowSize?: { width: number; height: number };
    lastProjectId?: string | null;
  },
  feishu?: {
    enabled?: boolean;
    appId?: string;
    appSecret?: string;
  }
}
```

**响应数据**：同 `config:get`（返回完整配置）

---

## 6. 应用与系统（app）

### 6.1 app:info — 获取应用信息

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: {
    name: string;        // 应用名称: "灵感 Linggan"
    version: string;     // 版本号: "1.0.0"
    platform: string;    // 平台: win32 / darwin / linux
    dataPath: string;    // 数据目录路径
  }
}
```

### 6.2 app:openDataFolder — 打开数据目录

在系统文件管理器中打开数据目录。

**请求参数**：无

**响应数据**：
```typescript
{
  success: true,
  data: { opened: true }
}
```

### 6.3 app:openExternal — 用外部浏览器打开链接

**请求参数**：
```typescript
{
  url: string;  // 要打开的 URL
}
```

**响应数据**：
```typescript
{
  success: true,
  data: { opened: true }
}
```

---

## 7. 模板管理（template）

### 7.1 template:list — 获取模板列表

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

### 7.2 template:get — 获取模板详情

**请求参数**：
```typescript
{
  id: string;  // 模板 ID
}
```

**响应数据**：
```typescript
{
  success: true,
  data: {
    id: string;
    name: string;
    description: string;
    content: string;     // 模板内容（Markdown + 变量）
    variables: string[]; // 变量列表
  }
}
```

---

## 8. 错误处理

### 8.1 错误格式

所有接口失败时返回统一格式：

```typescript
{
  success: false,
  error: string;  // 错误信息（用户可读）
  code?: string;  // 错误码（可选）
}
```

### 8.2 常见错误码

| 错误码 | 说明 |
|--------|------|
| `NOT_FOUND` | 资源不存在（项目/文档找不到） |
| `VALIDATION_ERROR` | 参数验证失败 |
| `ALREADY_EXISTS` | 资源已存在（项目名重复等） |
| `LLM_ERROR` | 大模型调用失败 |
| `INTERNAL_ERROR` | 内部错误 |

---

## 9. IPC 安全说明

### 9.1 上下文隔离

渲染进程通过 `preload.js` 暴露的 `window.ipc` 对象访问 IPC，不能直接访问 Node.js API。

### 9.2 通道白名单

只有在主进程注册的 IPC 通道才能被调用，防止未授权的访问。

### 9.3 参数校验

所有 IPC 请求在主进程侧进行参数校验，确保类型和范围正确。
