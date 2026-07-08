# 灵感 Linggan IPC 接口文档

## 1. 概述

灵感 Linggan 使用 Electron 的 IPC（进程间通信）在渲染进程和主进程之间通信。渲染进程通过 [preload.ts](file:///d:/My%20Project/SOLO/Linggan/src/main/preload.ts) 暴露的 `window.api` 具名方法调用，禁止直接访问 `ipcRenderer`。

### 1.1 设计原则

- **Request/Response 模式**：类似 HTTP，渲染进程发请求，主进程返回结果
- **统一返回格式**：所有接口返回 `{ success: boolean, data?: T, error?: string, code?: string }`
- **命名约定**：`domain:action`，如 `project:list`、`chat:send`
- **通道隔离**：按功能模块分组注册，共 7 个模块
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

### 4.1 conversation