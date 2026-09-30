# 灵感 Linggan 部署与开发指南

## 1. 环境要求

| 依赖 | 最低版本 | 说明 |
|------|----------|------|
| Node.js | >= 20.0.0 | Electron 43 内置 Node.js 20，项目使用 ESM/顶级 await 等现代特性 |
| npm | 随 Node 自带 | 包管理（存在 package-lock.json） |
| 操作系统 | Windows 10+ / macOS 11+ / Linux | 桌面应用跨平台 |
| 内存 | >= 2GB | 开发环境建议 4GB+（本地 Embedding 模型需要内存） |
| 磁盘 | >= 1GB | 安装包约 120MB，开发环境 + 模型缓存约 500MB |

> **为什么是 Node.js 20+？**
> - 事实1：Electron 43 内置 Node.js 20
> - 事实2：项目使用 ESM 模块、顶级 await、动态 import 等现代特性
> - 事实3：sql.js、@xenova/transformers 等依赖要求 Node 18+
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
2. 进入应用后，点击右上角「设置」⚙️
3. 填入你的 LLM API Key 和 Base URL
4. 可点击「测试连接」验证
5. 保存配置

支持的大模型（所有 OpenAI 兼容协议）：
- DeepSeek（推荐，性价比高）
- OpenAI（GPT-3.5/4/o1）
- 本地 Ollama（完全离线）
- 任何提供 OpenAI 兼容接口的模型

配置也可以通过环境变量覆盖（优先级高于 config.yaml）：
- `LLM_API_KEY`
- `LLM_BASE_URL`
- `LLM_MODEL`

### 2.3 开发模式运行

```bash
# 构建 TypeScript + 复制资源 + 启动 Electron
npm run dev
```

> 注意：当前 `npm run dev` 是构建+启动，没有热重载。修改主进程代码需要重新 `npm run dev`，修改渲染进程 `index.html` 直接刷新（Ctrl+R）即可。

### 2.4 生产构建

```bash
# 只构建 TypeScript + 复制资源
npm run build

# 构建当前平台安装包
npm run build:win     # Windows (NSIS 安装包)
npm run build:mac     # macOS (DMG)
npm run build:linux   # Linux (AppImage)

# 构建所有平台
npm run build:all
```

构建产物输出到 `dist-build/` 目录（package.json 中配置）：
- Windows: `灵感 Setup x.x.x.exe`（NSIS 有默认图标，无需 build/ 目录）
- macOS: `Linggan-x.x.x.dmg`（需要 `build/icon.icns`）
- Linux: `linggan_x.x.x.AppImage`（需要 `build/icon.png`）

> **注意**：当前项目仓库中不含 `build/` 目录及应用图标。macOS 和 Linux 打包前需自行准备图标文件并放入 `build/` 目录；Windows NSIS 打包可使用默认图标正常工作。

### 2.5 冒烟测试

项目当前无单元测试框架，提供手写冒烟脚本覆盖最高风险路径：

```bash
# 运行核心路径冒烟测试（命令解析、状态机不变式、接口存在性）
npx tsx scripts/smoke-chat.ts
```

---

## 3. 项目结构

```
linggan/
├── src/
│   ├── main/                     # Electron 主进程（Node.js 环境）
│   │   ├── main.ts               # 应用入口、窗口管理、生命周期
│   │   ├── preload.ts            # 预加载脚本，contextBridge 暴露 window.api
│   │   ├── db.ts                 # SQLite 初始化、查询封装、500ms防抖写入
│   │   ├── ipc/                  # IPC 通信层（6个注册模块 + 1个内部状态模块）
│   │   │   ├── index.ts          # IPC 注册入口（统一注册6个模块）
│   │   │   ├── project.ts        # 项目 CRUD、当前项目切换
│   │   │   ├── document.ts       # 文档 CRUD、版本历史、版本回滚
│   │   │   ├── chat.ts           # 聊天消息分发、Agent调度、流式响应、斜杠命令
│   │   │   ├── conversation.ts   # 多对话 CRUD（列表/创建/重命名/删除）
│   │   │   ├── conversation-state.ts # 对话内存状态管理（核心内部模块，不注册IPC通道）
│   │   │   ├── config.ts         # 配置读取/更新/LLM连接测试
│   │   │   └── template.ts       # GDD模板列表/读取
│   │   └── services/             # 主进程业务服务层（持久化层）
│   │       ├── project.ts        # 项目数据库操作
│   │       ├── document.ts       # 文档CRUD + 文件读写 + 版本快照 + 向量索引触发
│   │       └── conversation.ts   # 对话/消息数据库操作
│   ├── agents/                   # Agent 编排层（ReAct模式，与main/平级）
│   │   ├── agent.ts              # 流式ReAct循环、增量工具解析、并行执行
│   │   ├── tools.ts              # 工具注册系统、Function Calling Schema
│   │   ├── builtin-tools.ts      # 内置工具（READ_ONLY_TOOLS/WRITE_TOOLS分组）
│   │   └── gdd-generator.ts      # GDD快速生成、引导式生成、模板渲染
│   ├── services/                 # 跨进程共享服务（与main/平级）
│   │   ├── llm.ts                # 统一大模型接口、多Provider适配、流式/非流式
│   │   ├── embedding.ts          # 本地向量嵌入计算（@xenova/transformers）
│   │   ├── doc-chunks.ts         # 文档分块、向量索引、RAG检索、索引清理
│   │   └── template.ts           # GDD模板管理与变量替换
│   ├── config/                   # 应用配置加载与持久化（YAML）
│   │   └── index.ts              # 数据路径管理、Zod schema验证、环境变量覆盖
│   ├── renderer/                 # Electron 渲染进程（Chromium 环境）
│   │   ├── index.html            # 🎯 三栏统一工作台（单文件包含所有HTML/CSS/JS）
│   │   └── assets/               # 静态资源（AI头像等图片）
│   ├── prompts/                  # LLM Prompt 模板
│   │   ├── system-prompt.md      # Agent系统prompt
│   │   ├── gdd-generate-prompt.md # GDD生成prompt
│   │   ├── gdd-extract-prompt.md # GDD信息提取prompt
│   │   └── gdd-guide-prompt.md   # 引导式生成prompt
│   ├── templates/                # GDD 文档模板
│   │   ├── mini-gdd.md           # 迷你模板
│   │   └── standard-gdd.md       # 标准模板
│   ├── utils/                    # 工具函数
│   │   └── logger.ts             # Pino 结构化日志
│   └── types/                    # TypeScript 类型声明（sql.js补丁等）
├── scripts/
│   └── smoke-chat.ts             # 冒烟测试脚本
├── docs/                         # 项目文档（你正在看的）
├── data/                         # 开发环境数据目录（gitignore）
│   ├── config.yaml               # 应用配置
│   ├── linggan.db                # SQLite数据库
│   ├── projects/                 # Markdown文档
│   ├── indexes/                  # 向量索引
│   ├── logs/                     # 日志
│   └── models/                   # 本地Embedding模型缓存
├── package.json
├── package-lock.json
├── tsconfig.json
├── .eslintrc.cjs
└── .gitignore
```

> **重要**：渲染进程是**单文件架构**，所有 HTML/CSS/JS 都在 `src/renderer/index.html` 中，零构建步骤，修改刷新即生效。没有多页面、没有 CSS/JS 拆分。

---

## 4. 数据存储

### 4.1 数据目录位置

- **开发环境检测**：使用 `process.execPath` 正则 `/[\\/]node_modules[\\/]electron[\\/]/` 判断，**不要使用 `app.isPackaged`**（Electron 43 存在兼容性问题）
- **开发环境**：`<项目根目录>/data/`（开发环境需在 `app.whenReady()` 前调用 `app.setPath('userData', dataRoot)`）
- **生产环境（打包后）**：

| 系统 | 路径 |
|------|------|
| **Windows** | `%APPDATA%\linggan\` |
| **macOS** | `~/Library/Application Support/linggan/` |
| **Linux** | `~/.config/linggan/` |

### 4.2 数据目录结构

```
<dataRoot>/
├── config.yaml              # 应用配置（YAML格式，Zod验证）
├── linggan.db               # SQLite 数据库（500ms防抖写入）
├── projects/                # Markdown 文档文件
│   └── <projectId>/
│       └── <safeTitle>.md   # 文件名安全处理：<>:"/\|?* 替换为 _
├── indexes/                 # 向量索引目录（注意：不是embeddings/）
├── logs/                    # 日志文件
│   └── main.log
└── models/                  # 本地模型缓存（Embedding）
```

### 4.3 数据库说明

- **SQL.js (SQLite WASM)**：纯文件数据库，零编译依赖
- **6张表**：projects / documents / conversations / messages / doc_chunks / doc_versions
- **外键约束**：必须启用 `PRAGMA foreign_keys = ON`，所有外键使用 `ON DELETE CASCADE`
- **UUID主键**：格式 `{prefix}_{uuidWithoutDashes,slice(0,16)}`（proj_/doc_/conv_/msg_/chunk_/ver_）
- **写入防抖**：修改后 500ms debounce 自动持久化，退出时 flush，失败最多重试5次
- **版本历史**：每文档最多保留30个版本，回滚创建新快照（reason='rollback'）

### 4.4 备份与迁移

**备份**：直接复制整个数据目录即可。

**迁移**：把备份的数据目录放到新电脑的对应位置，启动应用即可。所有数据完全本地，不依赖云端。

---

## 5. 配置说明

配置文件是 **YAML 格式**（`config.yaml`），不是 JSON。所有字段通过 Zod schema 验证，支持环境变量覆盖。

### 5.1 完整配置示例

```yaml
llm:
  provider: deepseek
  api_key: "sk-xxx"
  base_url: "https://api.deepseek.com"
  model: "deepseek-chat"
  temperature: 0.7
  max_tokens: 32000

app:
  theme: auto
  window_size:
    width: 1200
    height: 800
  last_project_id: null

feishu:
  enabled: false
  app_id: ""
  app_secret: ""

logging:
  level: info
  pretty: true
```

### 5.2 配置项详解

#### LLM 配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `llm.provider` | string | `deepseek` | LLM 提供商标识（仅用于UI显示） |
| `llm.api_key` | string | `""` | API Key |
| `llm.base_url` | string | `https://api.deepseek.com` | API Base URL |
| `llm.model` | string | `deepseek-chat` | 模型名称 |
| `llm.temperature` | number | `0.7` | 温度参数（0-1，越高越随机） |
| `llm.max_tokens` | number | `32000` | 最大生成 Token 数 |

#### 应用配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `app.theme` | string | `auto` | 主题（当前仅支持暗色主题，保留auto/dark/light兼容） |
| `app.window_size.width` | number | `1200` | 窗口宽度 |
| `app.window_size.height` | number | `800` | 窗口高度 |
| `app.last_project_id` | string \| null | `null` | 上次打开的项目 ID（自动恢复） |

#### 飞书配置（可选，默认关闭）

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `feishu.enabled` | boolean | `false` | 是否启用飞书接入（团队协作场景） |
| `feishu.app_id` | string | `""` | 飞书应用 App ID |
| `feishu.app_secret` | string | `""` | 飞书应用 App Secret |

> 💡 个人用户完全不需要配置飞书，默认关闭即可。

#### 日志配置

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `logging.level` | string | `info` | 日志级别：debug/info/warn/error |
| `logging.pretty` | boolean | `true` | 是否美化输出（pino-pretty） |

---

## 6. 开发指南

### 6.1 常用命令

| 命令 | 说明 |
|------|------|
| `npm install` | 安装依赖 |
| `npm run build` | 编译 TypeScript + 复制 renderer/prompts 资源 |
| `npm run dev` | 构建 + 启动 Electron（开发） |
| `npm start` | 直接启动已构建的应用 |
| `npm run lint` | ESLint 代码检查 |
| `npm run lint:fix` | ESLint 自动修复 |
| `npx tsx scripts/smoke-chat.ts` | 运行冒烟测试（核心路径） |
| `npm run build:win` | 打包 Windows NSIS 安装包 |
| `npm run build:mac` | 打包 macOS DMG |
| `npm run build:linux` | 打包 Linux AppImage |
| `npm run build:all` | 打包所有平台 |

### 6.2 初始化顺序（强制遵守）

```
setDataPath → loadConfig → initDatabase → registerIpcHandlers → registerBuiltinTools → createWindow
```

必须严格按此顺序，防止竞态条件。

### 6.3 IPC 开发约定

**铁律**：
1. **通道命名**：`domain:action` 格式（如 `project:list`、`chat:send`）
2. **统一返回格式**：`{ success: boolean, data?: T, error?: string, code?: string }`
3. **Preload 安全**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`（ESM兼容）
4. **禁止暴露通用IPC**：preload.ts 不得暴露 `ipcRenderer.invoke`/`ipcRenderer.on`，必须封装为具名 API
5. **参数验证**：所有 IPC 入参必须使用 Zod schema 验证
6. **错误码**：错误响应包含一致的错误代码（NOT_FOUND/VALIDATION_ERROR等）

**添加新 IPC 的流程**：
1. 在 `src/main/ipc/` 对应模块中注册 `ipcMain.handle('channel:action', handler)`
2. 在 `src/main/preload.ts` 的 `window.api` 中添加对应方法
3. 如果是事件推送，在 preload.ts 添加 `safeOn` 监听方法
4. 在 `src/renderer/index.html` 中通过 `window.api.xxx()` 调用

### 6.4 Windows 路径铁律（必须遵守）

- **禁止手动拼接或判断反斜杠**：所有路径操作必须使用 Node.js `path` 模块
- **禁止字符串字面量直接写 `\`**：如 `dbPath.includes('\')` 会导致 SyntaxError，必须用 `\\` 或 `path` 方法
- **禁止二次拼接路径**：IPC 层统一传递完整路径（含扩展名），服务层不得再次 `path.join(dataDir, xxx)`
- **路径日志必打绝对路径**：遇到路径相关 bug，第一步同时打印前端传入值和后端最终 resolve 后的绝对路径
- **跨平台路径**：代码中硬编码分隔符使用 `/`，Node.js 在 Windows 下自动转换

### 6.5 其他重要约定

- **TypeScript**：`"strict": true`、`noUnusedLocals`、`noUnusedParameters`，未使用参数前缀 `_`
- **模块系统**：ESM (`"type": "module"`)，导入必须带 `.js` 后缀
- **文档文件名安全处理**：`<>:"/\|?*` 替换为 `_`
- **GDD流式生成**：跳过初始快照（`skipSnapshot: true`），最终一次性写入
- **向量索引异步化**：文档 create/update 后异步 `indexDocument()`，失败仅 log warn
- **删除文档**：必须同步调用 `removeDocumentChunks()` 清理向量分块
- **对话自动命名**：首条用户消息后若标题为"新对话"，取前20字自动命名
- **用户可见错误**：必须 HTML 转义（`escapeHtml()`）防止 XSS
- **禁止原生对话框**：不使用 `prompt()`/`alert()`/`confirm()`，用自定义模态框
- **外部URL**：仅允许 http/https，使用 `openExternalSafe()` 白名单校验
- **权限模式隔离**：ask 模式下 Agent 绝不能调用写工具，由工具分组 + allowedTools 双重保障

### 6.6 调试

**主进程调试**：
- VS Code 使用「Attach to Electron Main」配置
- 或直接看控制台日志输出（pino-pretty 美化）

**渲染进程调试**：
- 打开 DevTools：`Ctrl+Shift+I` (Windows/Linux) / `Cmd+Option+I` (mac)
- 或在主进程代码中加 `mainWindow.webContents.openDevTools()`

**日志位置**：
- 开发环境：`data/logs/main.log`
- 生产环境：数据目录下的 `logs/main.log`

---

## 7. 代码质量

### 7.1 Lint

```bash
# 检查
npm run lint

# 自动修复
npm run lint:fix
```

### 7.2 冒烟测试

项目使用手写冒烟脚本覆盖最高风险路径，每次重大改动后必须运行：

```bash
npx tsx scripts/smoke-chat.ts
```

覆盖内容：
- 斜杠命令解析
- ConversationState 状态机不变式
- IPC 接口存在性检查
- 基本 CRUD 流程

### 7.3 提交前检查清单

- [ ] `npm run build` 编译通过，无 TypeScript 错误
- [ ] `npm run lint` 无错误
- [ ] `npx tsx scripts/smoke-chat.ts` 冒烟测试全部通过（7/7）
- [ ] 手动测试核心路径：创建项目、生成GDD、Ask模式问答、Edit模式修改、版本回滚

---

## 8. 故障排查

### 8.1 应用启动失败

**检查日志**：
- Windows: `%APPDATA%\linggan\logs\main.log`
- macOS: `~/Library/Application Support/linggan/logs/main.log`
- 开发环境: `data/logs/main.log`

**常见原因**：
1. **数据目录损坏**：备份后删除数据目录，重启应用（注意：会丢失数据！）
2. **配置格式错误**：检查 `config.yaml` 是否为合法 YAML
3. **端口占用**：项目没有内置 HTTP 服务，一般不是端口问题
4. **Electron 版本不兼容**：确保 Node.js >= 20，重新 `npm install`

### 8.2 AI 不回复 / 报错

排查顺序：
1. 检查 API Key 是否正确
2. 点击「测试连接」验证网络和凭证
3. 检查 LLM API 余额是否充足
4. 查看日志中的具体错误信息
5. 尝试切换到其他模型测试

### 8.3 文档丢失

1. 检查数据目录下的 `projects/` 文件夹
2. 检查版本历史（30个自动快照）
3. 如果有备份，直接替换数据目录
4. ⚠️ 删除项目/文档是级联硬删除，当前没有回收站功能

### 8.4 本地 Embedding 相关问题

- 首次使用会下载向量模型到 `models/` 目录，需要网络
- 模型下载失败可手动放入或删除 `models/` 让其重新下载
- 向量索引是异步构建的，新建/修改文档后可能需要几秒才能被搜索到

---

## 9. 飞书接入（规划中，当前未实现）

> ⚠️ 飞书集成是**规划中的团队协作功能**，目前配置 Schema 已预留但功能代码尚未实现。个人用户完全不需要配置，默认关闭即可。

飞书集成计划实现的功能：
- 在飞书群里 @ 机器人发消息
- 消息同步到灵感进行处理
- 回复同步回飞书

当前状态：config.yaml 中保留了 `feishu.enabled`/`feishu.app_id`/`feishu.app_secret` 配置项，package.json 中包含 `@larksuiteoapi/node-sdk` 依赖，但实际飞书消息收发代码尚未编写。
