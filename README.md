# 灵感 Linggan

[![CI](https://github.com/HY031116/Linggan/actions/workflows/ci.yml/badge.svg)](https://github.com/HY031116/Linggan/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **⚠️ 已停止维护（2026-12）**
>
> 这是个人实验项目，作者已不再使用，**不计划继续开发，也不保证处理 Issue / PR**。仓库按当前快照保留，仅供学习与参考；CI 可能处于失败状态。如需创作 GDD，建议使用通用 AI Agent 配合你自己的文档工作流。

面向游戏制作人 / 主策划的**本地桌面端 AI 助手**，用于生成、管理和迭代游戏设计文档（GDD）。

- **本地优先**：项目、文档、对话、记忆全部存在本机 SQLite 与 Markdown 文件中，只有调用大模型 API 时才联网。
- **对话即创作**：在聊天中描述想法，Agent 自动检索资料、生成或改写文档，右侧实时预览。
- **可审计**：每一步工具调用都有状态提示，写操作仅在 Edit 模式下可用，文档改动带版本历史与回滚。

## 功能特性

- **GDD 生成与迭代**：`mini` / `standard` 模板、引导式生成，生成后可继续用对话迭代；选中文档片段可就地 AI 编辑（类 Cursor Inline Edit，带 Diff 与撤销）。
- **Ask / Edit 双权限**：Ask 模式只读、Edit 模式可写，`Ctrl/Cmd+E` 切换；权限隔离在主进程与工具注册两层强制执行。
- **多对话与文档管理**：项目下多对话独立上下文、文档附件、搜索、Markdown 预览 / 源码编辑、版本快照与回滚、按项目导出。
- **Skills 系统**：用户可创建可复用 Prompt 模板（frontmatter + Markdown），支持默认挂接与按对话挂接；9 个内置技能随应用分发。
- **多智能体协作**：`spawn_agent` 派发只读专家，`run_roundtable` 召开多轮专家圆桌，`simulate_players` 做玩家群像云试玩；共享讨论板、主持人插话、结构化会议纪要，专家可绑定不同模型。
- **长期记忆与硬约束**：Agent 跨会话保存偏好 / 设计决策 / 教训 / 项目脉络（需用户审核）；关键设定数值池（KeySettings）作为硬约束参与一致性校验。
- **设计拆解与游戏拆解**：按维度骨架分析自有文档的覆盖度与必答问题；逆向还原已上线游戏的设计决策，并对每条信息做 `[事实] / [推断] / [未知]` 标注。
- **联网与多模态**：Tavily 联网搜索（`web_search` / `fetch_url`）、AI 生图（智谱 CogView / 通义万相）、消息图片附件与独立识图模型路由（未配置时 fail-closed，不回退文本模型）。
- **模型快速切换**：多服务商凭据 vault，输入框工具栏按供应商分组切换模型，下一条消息即刻生效；支持 DeepSeek / OpenAI / 通义 / 智谱 / Moonshot / 豆包 / Gemini / xAI / OpenRouter / Ollama / 自定义等 OpenAI 兼容接口。
- **备份与安全**：启动 / 每 2 小时 / 手动三种备份触发，保留最近 7 份；本地 token 预算、前缀缓存友好的上下文管理、路径穿越与 XSS 防护。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面运行时 | Electron 43（无边框窗口） |
| 主进程 | TypeScript 5.5（strict）、Node.js 20+ ESM |
| 渲染进程 | 原生 HTML / CSS / JS，多文件模块化、零构建 |
| 存储 | sql.js（SQLite WASM），500ms 防抖写入 + 原子写 |
| 校验 / 日志 | Zod、Pino |
| 大模型 | OpenAI 兼容协议，流式输出，多 Provider 预设注册表 |
| 向量检索 | @xenova/transformers，ONNX 推理隔离在 Worker Thread |
| 测试 / 质量 | Vitest、ESLint、Prettier，GitHub Actions（Ubuntu + Windows 双矩阵） |
| 打包 | electron-builder（NSIS / DMG / AppImage） |

## 快速开始

环境要求：Node.js ≥ 20、npm、Windows 10+ / macOS 11+ / Linux。

```bash
git clone https://github.com/HY031116/Linggan.git
cd Linggan
npm install
npm run dev          # 构建 TypeScript + 复制资源 + 启动 Electron
```

> `npm run dev` 不含热重载：改主进程代码需重新执行，改渲染进程文件在应用内 `Ctrl+R` 刷新即可。

首次使用：

1. 启动后点右上角「设置」，填入 LLM API Key / Base URL / Model（可用「测试连接」验证）。
2. 新建项目，输入一句游戏构想，例如「做一个像素风 Roguelike 地牢探险游戏」。
3. 生成完成后即可在对话中继续迭代；`Ctrl/Cmd+E` 可在 Ask（只读）与 Edit（可写）间切换。

其他常用命令：

```bash
npm run build        # 仅构建（tsc + 复制 renderer / prompts / templates / config / skills）
npm start            # 启动已构建的应用
npm test             # 运行全部 Vitest 测试
npm run test:watch   # watch 模式
npm run lint         # ESLint 检查 src/ 与 tests/
npx tsc --noEmit     # 仅类型检查
npm run build:win    # Windows NSIS 安装包
npm run build:mac    # macOS DMG
npm run build:linux  # Linux AppImage
```

环境变量 `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` / `TAVILY_API_KEY` 可覆盖配置文件中的对应值。

## 数据存储

- 开发环境：项目根目录 `data/`
- 打包后：Windows `%APPDATA%/linggan/` · macOS `~/Library/Application Support/linggan/` · Linux `~/.config/linggan/`

目录中包括 `config.yaml`、`linggan.db`、`projects/<项目ID>/`（Markdown 文档与 `assets/` 图片）、`indexes/`、`backups/`、`exports/`、`logs/`、`models/`。

## 项目结构

```
src/
├── main/        Electron 主进程：入口、preload、数据库、IPC 模块、持久化服务
├── agents/      ReAct Agent 循环、工具注册、内置工具、Skills、多智能体团队
├── services/    跨进程共享服务：LLM、Embedding、RAG、记忆、生图、备份等
├── config/      YAML 配置加载、数据路径、Zod schema
├── renderer/    渲染进程：三栏工作台与各功能面板（原生 JS）
├── prompts/     LLM Prompt 模板
├── templates/   GDD 文档模板
├── builtin-skills/ 随应用分发的内置技能
└── utils/       日志、错误处理、转义等
tests/           Vitest 单元测试（含权限隔离等核心安全路径）
docs/            架构、使用、部署及各子系统详细文档
scripts/         冒烟测试与一次性辅助脚本
```

## 文档

- [使用指南](docs/USAGE.md) · [部署与开发](docs/DEPLOYMENT.md) · [架构设计](docs/ARCHITECTURE.md) · [API 参考](docs/API.md)
- [Skills](docs/SKILLS.md) · [多智能体](docs/MULTI-AGENT.md) · [长期记忆](docs/MEMORY.md) · [上下文管理](docs/CONTEXT-MANAGEMENT.md)
- [设计拆解](docs/DESIGN-BREAKDOWN.md) · [游戏拆解](docs/GAME-BREAKDOWN.md) · [图片附件与识图](docs/IMAGE-ATTACHMENTS.md)
- [UI/UX 设计](docs/UI-UX-DESIGN.md) · [UI/UX 评审](docs/UI-UX-REVIEW.md) · [Agent 质量](docs/AGENT-QUALITY.md)

贡献代码前请先阅读 [`AGENTS.md`](AGENTS.md)，其中包含编码规范、IPC 约定、权限隔离、路径铁律与测试策略。

## 许可证

[MIT](LICENSE)
