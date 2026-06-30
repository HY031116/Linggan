# GDD Agent 部署与配置指南

## 1. 环境要求

| 依赖 | 最低版本 | 说明 |
|------|----------|------|
| Node.js | >= 20.0.0 | 运行时环境 |
| npm | 随 Node 自带 | 包管理 |
| 操作系统 | Windows / macOS / Linux | 跨平台 |
| 内存 | >= 512MB | 基础运行（启用本地 Embedding 建议 >= 2GB） |
| 磁盘 | >= 100MB | 代码 + 数据库 + 模型 |

> **为什么选 Node.js 20+？**
> 第一性原则推导：
> - 事实1：项目使用 ESM 模块（`"type": "module"`）
> - 事实2：使用了顶级 await、动态 import 等现代特性
> - 事实3：Fastify v4、sql.js 等依赖要求 Node 18+
> - 结论：Node 20 是当前 LTS，稳定性和特性平衡最优

---

## 2. 快速开始

### 2.1 本地运行

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量
cp .env.example .env
# 编辑 .env，填入真实配置

# 3. 构建
npm run build

# 4. 启动
npm start
```

服务启动后：
- 管理后台：http://localhost:3000/admin/
- 健康检查：http://localhost:3000/health
- 飞书 Webhook：http://localhost:3000/feishu/webhook

### 2.2 开发模式

```bash
npm run dev
```

使用 `tsx watch` 监听文件变化，自动重启。

---

## 3. 配置说明

配置优先级：**环境变量 > .env 文件 > config.yaml > 默认值**

### 3.1 环境变量（.env）

完整配置项：

```env
# ===== 服务配置 =====
PORT=3000
HOST=0.0.0.0

# ===== 飞书配置 =====
FEISHU_APP_ID=cli_xxxxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxx
FEISHU_WEBHOOK_VERIFY_TOKEN=your_verify_token
FEISHU_WEBHOOK_ENCRYPT_KEY=your_encrypt_key

# ===== 大模型配置 =====
LLM_PROVIDER=deepseek
LLM_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-chat
LLM_TEMPERATURE=0.7
LLM_MAX_TOKENS=2000

# ===== 管理后台认证 =====
ADMIN_USERNAME=admin
ADMIN_PASSWORD=admin123

# ===== 数据目录 =====
DATA_DIR=./data
BACKUP_DIR=./backups

# ===== 日志 =====
LOG_LEVEL=info
```

### 3.2 配置详解

#### 飞书配置

| 变量 | 必填 | 说明 |
|------|------|------|
| `FEISHU_APP_ID` | 是 | 飞书应用 App ID，形如 `cli_xxx` |
| `FEISHU_APP_SECRET` | 是 | 飞书应用 App Secret |
| `FEISHU_WEBHOOK_VERIFY_TOKEN` | 否 | 事件订阅验证 Token |
| `FEISHU_WEBHOOK_ENCRYPT_KEY` | 否 | 事件加密密钥（AES） |

> 💡 验证 Token 和加密密钥在飞书事件订阅页面配置，用于确保回调请求来自飞书。

#### 大模型配置

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `LLM_PROVIDER` | `deepseek` | 提供商名称（仅作标识用） |
| `LLM_API_KEY` | （空） | API 密钥 |
| `LLM_BASE_URL` | `https://api.deepseek.com` | API 地址（OpenAI 兼容协议） |
| `LLM_MODEL` | `deepseek-chat` | 模型名称 |
| `LLM_TEMPERATURE` | `0.7` | 温度（0-1，越高越随机） |
| `LLM_MAX_TOKENS` | `2000` | 最大生成长度 |

> **OpenAI 兼容协议说明**
> 本系统使用 OpenAI Chat Completions 协议格式。任何兼容该协议的服务都可以接入，只需修改 `LLM_BASE_URL` 和 `LLM_API_KEY`。
>
> 已验证可用：DeepSeek、OpenAI、本地 Ollama（设置 `LLM_BASE_URL=http://localhost:11434/v1`）

#### 管理后台

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `ADMIN_USERNAME` | `admin` | 管理员用户名 |
| `ADMIN_PASSWORD` | `change_me_in_production` | 管理员密码 |

> ⚠️ **生产环境必须修改默认密码！**

---

## 4. 飞书应用配置

### 4.1 创建应用

1. 访问 https://open.feishu.cn/
2. 登录后点击「创建应用」→「企业自建应用」
3. 填写应用名称（如「GDD 助手」）和描述
4. 进入应用后台，获取 **App ID** 和 **App Secret**

### 4.2 添加权限

在「权限管理」中开通以下权限：

| 权限 | 说明 |
|------|------|
| `im:message` | 获取与发送单聊、群组消息 |
| `im:message:send_as_bot` | 以应用的身份发消息 |
| `im:resource` | 获取消息中的资源文件（图片、文件等） |

### 4.3 配置事件订阅

1. 进入「事件订阅」
2. 设置「请求网址」为：`https://你的域名/feishu/webhook`
3. （可选）设置「验证 Token」和「加密密钥」，同步到 `.env`
4. 添加事件：`im.message.receive_v1`（接收消息）
5. 保存配置，等待审核（自建应用一般即时生效）

### 4.4 内网开发调试

飞书要求 Webhook 地址必须**公网可访问**。本地开发时可用内网穿透工具：

| 工具 | 免费版 | 说明 |
|------|--------|------|
| ngrok | 有流量限制 | 国际知名，速度可能慢 |
| cpolar | 有免费额度 | 国内节点，速度较快 |
| 飞书开放平台代理 | - | 飞书官方提供的开发调试代理 |

示例（使用 cpolar）：
```bash
cpolar http 3000
# 得到公网地址，如 https://abc123.cpolar.cn
# 填入飞书事件订阅: https://abc123.cpolar.cn/feishu/webhook
```

### 4.5 发布版本

配置完成后，在飞书开放平台「版本管理与发布」中创建版本并发布：
- 可用范围：选择「全员可用」或指定部门/人员
- 审核通过后，用户即可在飞书中搜索到机器人

---

## 5. Docker 部署

### 5.1 Dockerfile

```dockerfile
FROM node:20-alpine

WORKDIR /app

# 安装依赖
COPY package*.json ./
RUN npm ci --only=production

# 复制代码
COPY . .
RUN npm run build

# 暴露端口
EXPOSE 3000

# 数据卷
VOLUME ["/app/data", "/app/backups"]

# 启动
CMD ["npm", "start"]
```

### 5.2 docker-compose.yml

```yaml
version: '3.8'

services:
  gdd-agent:
    build: .
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
      - ./backups:/app/backups
      - ./.env:/app/.env:ro
    restart: unless-stopped
    environment:
      - NODE_ENV=production
```

启动：
```bash
docker-compose up -d
```

---

## 6. 数据管理

### 6.1 数据目录结构

```
data/
├── gdd-agent.db          # SQLite 数据库（所有结构化数据）
├── projects/             # GDD 文档（Markdown 格式）
│   ├── proj_xxx/
│   │   └── 游戏名称.md
│   └── proj_yyy/
│       └── 游戏名称.md
└── indexes/              # 预留：向量索引目录
```

### 6.2 备份

**手动备份**：直接复制 `data/` 目录即可。

```bash
# 备份整个数据目录
cp -r data backups/data-$(date +%Y%m%d)
```

**恢复**：停止服务 → 替换 `data/` 目录 → 启动服务。

### 6.3 数据库说明

使用 **SQL.js**（SQLite 的 WebAssembly 版本），原因：
- 事实1：Windows 环境下 `better-sqlite3` 需要 Visual Studio 编译环境
- 事实2：中小团队数据量不大，WASM 性能完全够用
- 事实3：纯 JS 实现，零原生依赖，跨平台一致

数据库会在每次写入操作后自动保存到文件。

---

## 7. 安全建议

### 7.1 必须做

- [ ] 修改默认管理员密码
- [ ] 飞书 Webhook 配置加密密钥
- [ ] `.env` 文件权限设置为仅管理员可读
- [ ] 生产环境使用 HTTPS（反向代理 + SSL）

### 7.2 建议做

- [ ] 配置 Nginx 反向代理（缓存、限流、HTTPS）
- [ ] 设置定时备份
- [ ] 监控服务健康状态
- [ ] 限制管理后台访问 IP

### 7.3 Nginx 反向代理示例

```nginx
server {
    listen 443 ssl;
    server_name gdd-agent.yourcompany.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## 8. 故障排查

### 8.1 服务启动失败

| 现象 | 可能原因 | 解决方法 |
|------|----------|----------|
| 端口被占用 | 3000 端口已被其他进程使用 | 修改 `PORT` 环境变量，或停止占用进程 |
| 数据库初始化失败 | 数据目录无写入权限 | 检查 `data/` 目录权限 |
| 缺少依赖 | `node_modules` 未安装 | 运行 `npm install` |

### 8.2 飞书机器人不回复

排查步骤（按顺序）：

1. **检查服务是否运行**
   ```bash
   curl http://localhost:3000/health
   # 应该返回 {"status":"ok",...}
   ```

2. **检查 Webhook 是否可达**
   - 飞书后台「事件订阅」页面是否显示「已验证」
   - 公网地址是否能正常访问

3. **查看服务日志**
   - 收到消息时应该有日志：`收到飞书消息`
   - 如果没有日志，说明飞书的请求没到服务端
   - 如果有日志但没回复，检查后续处理报错

4. **检查白名单**
   - 用户是否在白名单中
   - 不在白名单会收到提示消息

5. **检查 LLM 配置**
   - API Key 是否正确
   - Base URL 是否可访问
   - 模型名称是否正确

### 8.3 生成 GDD 质量差

- 尝试更详细的描述（玩法、风格、目标用户等）
- 改用引导式生成（`/gdd` 不带参数），一步步补充信息
- 调整 `LLM_TEMPERATURE`（0.3-0.5 更严谨，0.7-1.0 更有创意）

### 8.4 问答不相关

- 确保当前项目已生成 GDD 文档
- 问题尽量具体（避免"这个游戏怎么样"这类太宽泛的）
- 试试 `/clear` 清空上下文再问

---

## 9. 常用命令

```bash
# 安装依赖
npm install

# 开发模式（热重载）
npm run dev

# 构建
npm run build

# 生产启动
npm start

# 代码检查
npm run lint

# 运行测试
node dist/test-demo.js
```
