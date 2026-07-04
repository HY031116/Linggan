# 灵感 Linggan 部署与开发指南

## 1. 环境要求

| 依赖 | 最低版本 | 说明 |
|------|----------|------|
| Node.js | >= 20.0.0 | Electron 主进程运行时 |
| npm | 随 Node 自带 | 包管理 |
| 操作系统 | Windows 10+ / macOS 11+ / Linux | 桌面应用跨平台 |
| 内存 | >= 2GB | 开发环境建议 4GB+ |
| 磁盘 | >= 500MB | 安装包约 100MB，开发环境约 300MB |

> **为什么是 Node.js 20+？**
> 第一性原则推导：
> - 事实1：Electron 28+ 内置 Node.js 18/20
> - 事实2：项目使用 ESM 模块、顶级 await、动态 import 等现代特性
> - 事实3：sql.js、Fastify 等依赖要求 Node 18+
> - 结论：Node 20 LTS 是稳定性和特性的最优平衡点

---

## 2. 快速开始（开发环境）

### 2.1 克隆并安装

```bash
# 克隆代码
git clone <repository-url>
cd linggan

# 安装依赖
npm install
```

### 2.2 配置模型

首次使用需要配置大模型 API：

1. 启动开发模式（见下一节）
2. 进入应用后，打开「设置」
3. 填入你的 LLM API Key 和 Base URL
4. 保存配置

支持的大模型：
- DeepSeek（推荐，性价比高）
- OpenAI
- 任何 OpenAI 兼容 API（如本地 Ollama）

### 2.3 开发模式运行

```bash
npm run dev
```

这会同时启动：
- Electron 主进程（TypeScript 编译 + 监听）
- 渲染进程（直接加载 HTML，实时刷新）

### 2.4 生产构建

```bash
# 只构建当前平台
npm run build:win     # Windows
npm run build:mac     # macOS
npm run build:linux   # Linux

# 构建所有平台
npm run build:all
```

构建产物在 `dist/` 目录：
- Windows: `灵感 Setup x.x.x.exe`
- macOS: `Linggan-x.x.x.dmg`
- Linux: `linggan_x.x.x.AppImage`

---

## 3. 项目结构

```
linggan/
├── src/
│   ├── main/                     # Electron 主进程
│   │   ├── main.ts               # 应用入口
│   │   ├── ipc/                  # IPC 通信层
│   │   │   ├── index.ts          # IPC 注册入口
│   │   │   ├── project.ts        # 项目相关 IPC
│   │   │   ├── document.ts       # 文档相关 IPC
│   │   │   ├── chat.ts           # 聊天相关 IPC
│   │   │   └── config.ts         # 配置相关 IPC
│   │   ├── agents/               # Agent 系统
│   │   │   ├── agent.ts          # Agent 编排（ReAct 循环）
│   │   │   ├── tools.ts          # 工具系统
│   │   │   ├── builtin-tools.ts  # 内置工具
│   │   │   └── gdd-generator.ts  # GDD 生成器
│   │   ├── services/             # 业务服务
│   │   │   ├── project.ts        # 项目管理
│   │   │   ├── document.ts       # 文档管理
│   │   │   ├── template.ts       # 模板系统
│   │   │   ├── llm.ts            # LLM 服务
│   │   │   └── conversation.ts   # 会话管理
│   │   ├── db/                   # 数据库
│   │   │   └── index.ts          # SQLite 初始化与查询封装
│   │   ├── config/               # 配置管理
│   │   │   └── index.ts          # 配置加载与持久化
│   │   ├── templates/            # GDD 模板
│   │   ├── prompts/              # Prompt 模板
│   │   ├── types/                # 类型定义
│   │   └── utils/                # 工具函数
│   └── renderer/                 # Electron 渲染进程
│       ├── index.html            # 主窗口（三栏布局）
│       ├── welcome.html          # 欢迎页
│       ├── settings.html         # 设置页
│       ├── css/                  # 样式文件
│       │   ├── main.css          # 全局样式
│       │   ├── chat.css          # 聊天样式
│       │   ├── sidebar.css       # 侧边栏样式
│       │   └── document.css      # 文档样式
│       └── js/                   # 前端脚本
│           ├── ipc.js            # IPC 客户端封装
│           ├── app.js            # 应用主逻辑
│           ├── sidebar.js        # 侧边栏逻辑
│           ├── chat.js           # 聊天逻辑
│           └── document.js       # 文档逻辑
├── public/                       # 静态资源（图标等）
├── build/                        # electron-builder 配置资源
├── package.json
├── tsconfig.yaml
├── electron-builder.yml          # 打包配置
└── docs/                         # 文档
```

---

## 4. 数据存储

### 4.1 数据目录位置

**开发环境**（`npm start`）：数据存储在项目根目录的 `data/` 文件夹下。

**生产环境**（打包安装后）：应用数据存储在系统的用户数据目录：

| 系统 | 路径 |
|------|------|
| **Windows** | `%APPDATA%\linggan\` |
| **macOS** | `~/Library/Application Support/linggan/` |
| **Linux** | `~/.config/linggan/` |

> **为什么存在 AppData 而不是应用目录？**
> 第一性原则推导：
> - 事实1：正规桌面应用应该把用户数据和应用程序分开
> - 事实2：应用升级时不应该覆盖用户数据
> - 事实3：Windows 的 Program Files 目录默认不可写
> - 结论：存在系统 AppData 目录是正确的桌面应用做法

### 4.2 数据目录结构

```
Linggan/
├── config.yaml              # 应用配置（模型、主题等）
├── linggan.db             # SQLite 数据库
├── projects/                # 项目文档
│   ├── <project-id>/
│   │   ├── <doc-id>.md
│   │   └── ...
│   └── ...
├── embeddings/              # 向量索引
├── logs/                    # 日志文件
│   └── main.log
└── models/                  # 本地模型缓存（Embedding）
```

### 4.3 备份与迁移

**备份**：直接复制整个数据目录即可。

**迁移**：把备份的数据目录放到新电脑的对应位置，启动应用即可。

---

## 5. 配置说明

### 5.1 配置项

应用配置存储在 `config.yaml` 中，也可以在应用的「设置」页面修改。

```json
{
  "llm": {
    "provider": "deepseek",
    "apiKey": "sk-xxx",
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-chat",
    "temperature": 0.7
  },
  "app": {
    "theme": "auto",
    "windowSize": {
      "width": 1200,
      "height": 800
    },
    "lastProjectId": null
  },
  "feishu": {
    "enabled": false
  }
}
```

### 5.2 配置详解

#### LLM 配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `llm.provider` | string | `deepseek` | LLM 提供商：deepseek / openai / custom |
| `llm.apiKey` | string | `""` | API Key |
| `llm.baseUrl` | string | `https://api.deepseek.com` | API 基础地址 |
| `llm.model` | string | `deepseek-chat` | 模型名称 |
| `llm.temperature` | number | `0.7` | 温度（0-1，越高越随机） |

#### 应用配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `app.theme` | string | `auto` | 主题：light / dark / auto |
| `app.windowSize.width` | number | `1200` | 窗口宽度 |
| `app.windowSize.height` | number | `800` | 窗口高度 |
| `app.lastProjectId` | string \| null | `null` | 最后打开的项目 ID |

#### 飞书配置（可选）

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `feishu.enabled` | boolean | `false` | 是否启用飞书接入 |
| `feishu.appId` | string | `""` | 飞书应用 App ID |
| `feishu.appSecret` | string | `""` | 飞书应用 App Secret |

> **飞书接入是可选的**
> 默认关闭，只有团队协作场景才需要开启。个人使用完全不需要配置飞书。

---

## 6. 开发指南

### 6.1 开发命令

| 命令 | 说明 |
|------|------|
| `npm run dev` | 启动开发模式（主进程 + 渲染进程热重载） |
| `npm run build` | 编译 TypeScript |
| `npm run build:win` | 打包 Windows 安装包 |
| `npm run build:mac` | 打包 macOS 安装包 |
| `npm run build:linux` | 打包 Linux 安装包 |
| `npm run lint` | 代码检查 |
| `npm run test` | 运行测试 |

### 6.2 添加新功能的一般流程

1. **主进程**：在 `src/main/services/` 添加业务逻辑
2. **IPC 层**：在 `src/main/ipc/` 注册 IPC 通道
3. **渲染进程**：在 `src/renderer/js/` 添加前端调用
4. **UI**：在对应 HTML/CSS 中添加界面

### 6.3 IPC 开发约定

所有 IPC 调用遵循统一格式：

**请求**：
```javascript
// 渲染进程
const result = await ipc.invoke('project:create', { name: '我的游戏' });
```

**响应**：
```typescript
// 主进程返回
{
  success: true,
  data: { id: 'xxx', name: '我的游戏' }
}
// 或
{
  success: false,
  error: '项目名称已存在'
}
```

### 6.4 调试

**主进程调试**：
- 使用 VS Code 的「Attach to Electron Main」配置
- 或查看控制台日志输出

**渲染进程调试**：
- 打开 DevTools：`Ctrl+Shift+I` (Windows/Linux) / `Cmd+Option+I` (mac)
- 或者菜单 → 视图 → 切换开发者工具

---

## 7. 打包与发布

### 7.1 electron-builder 配置

配置文件：`electron-builder.yml`

关键配置项：
- `appId`: 应用唯一标识（如 `com.linggan.app`）
- `productName`: 应用显示名称（灵感 Linggan）
- `directories.output`: 打包输出目录（`dist`）
- `win.target`: Windows 目标格式（nsis 安装包）
- `mac.target`: macOS 目标格式（dmg）
- `linux.target`: Linux 目标格式（AppImage）

### 7.2 应用图标

图标文件放在 `build/icons/` 目录：
- `icon.ico` — Windows 图标
- `icon.icns` — macOS 图标
- `icon.png` — Linux 图标

---

## 8. 故障排查

### 8.1 应用启动失败

**检查日志**：
- Windows: `%APPDATA%\Linggan\logs\main.log`
- macOS: `~/Library/Application Support/Linggan/logs/main.log`

**常见原因**：
1. **数据目录损坏**：备份后删除数据目录，重启应用
2. **配置格式错误**：检查 `config.yaml` 是否为合法 JSON
3. **端口占用**：如果启用了内置 HTTP 服务，检查 3000 端口

### 8.2 AI 不回复

排查顺序：
1. 检查 API Key 是否正确
2. 检查网络是否能访问 LLM API
3. 检查 API 余额是否充足
4. 查看日志中的错误信息

### 8.3 文档丢失

1. 先检查回收站/废纸篓
2. 检查数据目录下的 `projects/` 文件夹
3. 如果有备份，直接替换数据目录

---

## 9. 飞书接入（可选）

> ⚠️ 这是高级功能，个人使用不需要。只有团队协作场景才需要。

### 9.1 启用飞书

1. 打开设置 → 飞书接入 → 开启
2. 填入飞书应用的 App ID 和 App Secret
3. 保存并重启应用

### 9.2 飞书应用配置

需要在飞书开放平台创建应用并配置：
- 开通机器人能力
- 订阅消息事件
- 配置事件回调（或用 lark-cli 模式）

详细步骤参考飞书开放平台文档。
