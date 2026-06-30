# GDD Agent API 接口文档

## 1. 概述

Base URL: `http://localhost:3000`

所有管理后台 API 前缀：`/api/admin`

认证方式：Cookie（`admin_token`），登录成功后自动设置。

---

## 2. 通用约定

### 2.1 响应格式

成功响应：
```json
{
  "success": true,
  // 其他数据字段
}
```

失败响应：
```json
{
  "success": false,
  "error": "错误信息"
}
```

### 2.2 状态码

| 状态码 | 说明 |
|--------|------|
| 200 | 请求成功 |
| 401 | 未认证 / 认证失败 |
| 404 | 资源不存在 |
| 500 | 服务器内部错误 |

---

## 3. 基础接口

### 3.1 健康检查

```
GET /health
```

无需认证。

**响应示例：**
```json
{
  "status": "ok",
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 3.2 飞书 Webhook

```
POST /feishu/webhook
GET  /feishu/webhook
```

飞书事件回调接口，用于接收飞书消息事件。

- POST：接收事件回调
- GET：用于飞书 URL 验证

不需要手动调用，由飞书服务器自动触发。

---

## 4. 认证接口

### 4.1 登录

```
POST /api/admin/login
Content-Type: application/json
```

**请求体：**
```json
{
  "username": "admin",
  "password": "admin123"
}
```

**成功响应（200）：**
```json
{
  "success": true
}
```
同时设置 Cookie: `admin_token=authenticated`（HttpOnly，有效期 24 小时）

**失败响应（401）：**
```json
{
  "success": false,
  "error": "Invalid credentials"
}
```

### 4.2 登出

```
POST /api/admin/logout
```

**响应：**
```json
{
  "success": true
}
```

### 4.3 检查认证状态

```
GET /api/admin/check
```

**响应：**
```json
{
  "authenticated": true
}
```

---

## 5. 配置接口

### 5.1 获取配置

```
GET /api/admin/config
```

需要认证。

**响应示例：**
```json
{
  "llm": {
    "provider": "deepseek",
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-chat",
    "temperature": 0.7,
    "max_tokens": 2000
  },
  "server": {
    "port": 3000,
    "host": "0.0.0.0"
  },
  "admin": {
    "username": "admin"
  },
  "data": {
    "dir": "./data"
  }
}
```

> 注意：API Key 等敏感字段不会返回。

### 5.2 保存配置

```
PUT /api/admin/config
Content-Type: application/json
```

需要认证。

**请求体（可部分更新）：**
```json
{
  "llm": {
    "provider": "deepseek",
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-chat",
    "api_key": "sk-xxx",
    "temperature": 0.7,
    "max_tokens": 2000
  },
  "admin": {
    "password": "new_password"
  }
}
```

**响应：**
```json
{
  "success": true,
  "message": "配置已保存，重启服务后生效"
}
```

> ⚠️ 配置修改后需要**重启服务**才能生效。

---

## 6. 项目管理接口

### 6.1 获取项目列表

```
GET /api/admin/projects
```

需要认证。

**响应：**
```json
{
  "projects": [
    {
      "id": "proj_abc123",
      "name": "太空冒险",
      "description": "一款像素风太空探险游戏",
      "doc_count": 2,
      "created_at": "2024-01-01 12:00:00",
      "updated_at": "2024-01-01 12:00:00"
    }
  ]
}
```

### 6.2 获取项目下的文档

```
GET /api/admin/projects/:projectId/documents
```

需要认证。

**路径参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| projectId | string | 项目 ID |

**响应：**
```json
{
  "documents": [
    {
      "id": "doc_abc123",
      "project_id": "proj_abc123",
      "title": "太空冒险 GDD",
      "status": "active",
      "file_path": "data/projects/proj_abc123/太空冒险.md",
      "created_at": "2024-01-01 12:00:00",
      "updated_at": "2024-01-01 12:00:00"
    }
  ]
}
```

---

## 7. 文档接口

### 7.1 获取文档详情

```
GET /api/admin/documents/:docId
```

需要认证。

**路径参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| docId | string | 文档 ID |

**响应（200）：**
```json
{
  "document": {
    "id": "doc_abc123",
    "project_id": "proj_abc123",
    "title": "太空冒险 GDD",
    "status": "active",
    "file_path": "...",
    "created_at": "2024-01-01 12:00:00",
    "updated_at": "2024-01-01 12:00:00"
  },
  "content": "# 太空冒险 游戏设计文档\n\n## 1. 游戏概述\n..."
}
```

**失败（404）：**
```json
{
  "success": false,
  "error": "文档不存在"
}
```

### 7.2 删除文档

```
DELETE /api/admin/documents/:docId
```

需要认证。

**响应：**
```json
{
  "success": true
}
```

> ⚠️ 删除操作不可恢复，请谨慎操作。

---

## 8. 白名单接口

### 8.1 获取白名单列表

```
GET /api/admin/whitelist
```

需要认证。

**响应：**
```json
{
  "users": [
    {
      "user_id": "ou_xxxxxxxxxxxx",
      "name": "张三",
      "added_at": "2024-01-01 12:00:00"
    }
  ]
}
```

### 8.2 添加白名单用户

```
POST /api/admin/whitelist
Content-Type: application/json
```

需要认证。

**请求体：**
```json
{
  "user_id": "ou_xxxxxxxxxxxx",
  "name": "张三"
}
```

**响应：**
```json
{
  "success": true
}
```

### 8.3 删除白名单用户

```
DELETE /api/admin/whitelist/:user_id
```

需要认证。

**路径参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| user_id | string | 飞书用户 ID |

**响应：**
```json
{
  "success": true
}
```

---

## 9. 统计接口

### 9.1 获取统计数据

```
GET /api/admin/statistics
```

需要认证。

**响应：**
```json
{
  "stats": [
    {
      "id": "stat_xxx",
      "date": "2024-01-01",
      "llm_calls": 42,
      "active_users": 5,
      "tokens_used": 12500
    }
  ],
  "totals": {
    "total_calls": 1024,
    "total_tokens": 356000
  }
}
```

字段说明：
- `stats`：最近 30 天的统计数据，按日期倒序
- `totals.total_calls`：累计 LLM 调用次数
- `totals.total_tokens`：累计 Token 消耗量

---

## 10. 反馈接口

### 10.1 获取反馈列表

```
GET /api/admin/feedback
```

需要认证。

**响应：**
```json
{
  "feedback": [
    {
      "id": "fb_abc123",
      "user_id": "ou_xxx",
      "content": "希望增加导出 PDF 功能",
      "created_at": "2024-01-01 12:00:00"
    }
  ]
}
```

最多返回 100 条，按时间倒序。

---

## 11. 审计日志接口

### 11.1 获取审计日志

```
GET /api/admin/audit-logs?page=1&limit=50
```

需要认证。

**查询参数：**
| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| page | number | 1 | 页码 |
| limit | number | 50 | 每页条数 |

**响应：**
```json
{
  "logs": [
    {
      "id": "log_abc123",
      "user_id": "ou_xxx",
      "action": "gdd_generate",
      "detail": "生成了项目「太空冒险」的 GDD",
      "created_at": "2024-01-01 12:00:00"
    }
  ],
  "total": 128,
  "page": 1,
  "limit": 50
}
```

---

## 12. 调用示例

### cURL 示例

```bash
# 登录
curl -X POST http://localhost:3000/api/admin/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}' \
  -c cookies.txt

# 获取配置
curl -b cookies.txt http://localhost:3000/api/admin/config

# 获取项目列表
curl -b cookies.txt http://localhost:3000/api/admin/projects

# 添加白名单
curl -X POST http://localhost:3000/api/admin/whitelist \
  -H "Content-Type: application/json" \
  -b cookies.txt \
  -d '{"user_id":"ou_xxx","name":"张三"}'
```

### JavaScript 示例

```javascript
// 登录
async function login(username, password) {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    credentials: 'include',  // 重要：携带 cookie
  });
  return res.json();
}

// 获取项目列表
async function getProjects() {
  const res = await fetch('/api/admin/projects', {
    credentials: 'include',
  });
  return res.json();
}
```

---

## 13. 错误处理

所有接口在出错时都会返回：

```json
{
  "statusCode": 500,
  "error": "Internal Server Error",
  "message": "具体错误信息"
}
```

常见错误：

| 场景 | 状态码 | message |
|------|--------|---------|
| 用户名或密码错误 | 401 | Invalid credentials |
| 文档不存在 | 404 | 文档不存在 |
| 保存配置失败 | 500 | 保存配置失败 |
| 删除文档失败 | 500 | 删除文档失败 |
