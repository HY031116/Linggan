# Linggan Skill 系统 设计文档

> 状态：v1 设计评审稿（2026-07-12）
> 关联文档：ARCHITECTURE.md（总体架构）、AGENTS.md（项目上下文）

---

## 1. 概述与目标

### 1.1 背景

Linggan 当前 Agent 能力全部硬编码在 `src/agents/` 的工具与 Prompt 中（ReAct + `builtin-tools.ts` 的 READ_ONLY / WRITE 分组）。随着品类知识、分析例程、工作流的积累，硬塞进核心会导致 Agent 臃肿、迭代成本高。

**目标**：引入一层轻量、可扩展的 **Skill（技能）** 抽象，让领域知识以「数据 + 文件」形式存在，而非写死在代码里。

### 1.2 产品形态（经讨论确定的范围）

| 维度 | 决策 |
|------|------|
| 用户能做什么 | 用户可**自行制作** skill，也可从任何渠道**下载** skill 文件夹放入即用（bring-your-own / drop-in） |
| 中心市场 | **不做**。无应用内从网一键安装、无中心注册表 |
| Agent 支持 | 原生支持：手动调用 + 自动识别 |
| 管理模块 | 配套提供：列表 / 启停 / 新建 / 编辑 / 删除 / 设激活方式 |
| 脚本执行 | **v1 仅 markdown 注入**（安全默认）；带脚本的 skill 检测并禁止/警告，执行能力留 v2 |

### 1.3 设计原则（第一性原则推导）

| 原则 | 推导 |
|------|------|
| **文件即技能** | 事实1：用户希望不重建应用就能增删 skill<br>事实2：单文件 + frontmatter 最易读、易分享、易审查<br>结论：每个 skill = `data/skills/<id>/SKILL.md`，drop-in 即用 |
| **本地优先不动摇** | 事实：skill 存于本地 `data/skills/`，与现有「数据完全本地」原则一致<br>结论：不引入任何云端 skill 仓库 |
| **安全默认（open-by-default 但要可见可信）** | 事实1：用户可引入第三方 skill，纯 markdown 风险低（至多 prompt 注入）<br>事实2：若 skill 带脚本 = 本地 RCE 面<br>结论：v1 markdown-only 安全；脚本检测 + 启用前显式确认 + 内容可读审查，绝不自动执行未信任脚本 |
| **复用现有架构** | 事实：已有 IPC(`domain:action`) / DB(sql.js) / 动态 system prompt / Zod 校验 / contextBridge<br>结论：skill 系统全部基于既有模式搭建，不另起炉灶 |
| **不抢占主线** | 事实：Phase 1 主线是选区级 AI 编辑<br>结论：skill 是叠加能力，激活/管理路径不干扰选区编辑交互 |

---

## 2. Skill 文件规范

### 2.1 目录结构

```
<dataRoot>/skills/
├── <skill-id>/
│   ├── SKILL.md            # 必需：frontmatter + markdown 指令正文
│   ├── references/         # 可选：参考文档（v1 不自动加载，供用户/未来检索）
│   ├── scripts/            # 可选：可执行脚本（v1 检测但不执行）
│   └── assets/             # 可选：图片等资源（v1 不处理）
```

- `<dataRoot>`：开发环境 `<项目根>/data/`；生产环境按平台 `APPDATA/linggan/` 等（见 ARCHITECTURE.md §数据存储）。
- `<skill-id>`：URL 安全的唯一标识（如 `gdd-roguelike`、`balance-sheet`）。

### 2.2 SKILL.md 格式

参考 Codex / Claude Code 的 `SKILL.md` 单文件格式：**YAML frontmatter + markdown 正文**。

```markdown
---
name: Roguelike 品类包
description: 生成/迭代 Roguelike 游戏的 GDD，涵盖房间循环、Build 多样性、元进度与难度曲线设计知识
trigger: manual              # manual | auto
enabled: true
version: 1.0.0
author: HY
tags: [gdd, genre, roguelike]
---

# Roguelike 品类包

当用户在生成或迭代 Roguelike 类 GDD 时，遵循以下设计约束：
1. 房间循环必须包含「探索—战斗—资源—回溯」四阶段...
2. Build 多样性以「武器/祝福/遗物」三轴正交组合评估...
...
```

### 2.3 Frontmatter Schema（Zod）

```ts
const SkillFrontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),          // 用于列表展示 + 自动识别匹配
  trigger: z.enum(['manual', 'auto']).default('manual'),
  enabled: z.boolean().default(true),
  version: z.string().optional(),
  author: z.string().optional(),
  tags: z.array(z.string()).optional(),
});
```

> 正文（frontmatter 之后）即注入 system prompt 的指令内容。v1 不做模板变量替换（保持简单）。

### 2.4 安全字段：`containsScripts`

Loader 在加载时**主动检测** skill 目录是否含 `scripts/`（或任意可执行扩展名文件，如 `.js/.py/.sh/.exe`）。命中则标记 `containsScripts = true`。该标记用于：
- 管理模块显示**警告徽标**；
- 启用该 skill 前强制**显式确认对话框 + 风险说明**；
- v1 直接**禁止执行**其脚本（仅允许 markdown 注入），执行能力留 v2。

---

## 3. 系统架构

### 3.1 模块划分

```
src/agents/skills/
├── skill-types.ts        # Skill 接口 + Frontmatter Zod schema
├── skill-loader.ts       # 扫 data/skills/，解析、containsScripts 检测、reload
├── skill-registry.ts     # 内存注册表 + 启停(落库) + resolveForConversation()
└── index.ts              # 初始化入口（main.ts 启动时调用）

src/main/ipc/skill.ts     # IPC 处理：list/get/create/update/delete/toggle/setConversationSkills
src/main/db.ts            # 新增 skills / conversation_skills 两表
src/agents/agent.ts       # 动态 system prompt 拼接点注入 skill 内容
src/agents/conversation-state.ts  # ConversationState 增加 activeSkillIds
src/main/preload.ts       # 暴露 window.api.skill
src/renderer/skills.js     # 管理模块 + 对话面板 skill 切换逻辑
```

### 3.2 数据流

```
启动 → skill-loader 扫 data/skills/ → 解析每个 SKILL.md → 写入 registry + 同步 metadata 到 DB(skills 表)
                                                              │
用户/对话操作                                                │
  ├─ 管理模块启停 skill ──────────────────────────→ registry.setEnabled() → DB.skills.enabled
  └─ 对话内手动挂 skill ─────────────────────────→ ConversationState.activeSkillIds → DB.conversation_skills
                                                              │
每条用户消息                                                  │
  └─ agent.ts 构建 system prompt                              │
       ├─ 手动：注入 activeSkillIds 对应 skill 正文           │
       └─ 自动：在 catalog 中列出 trigger=auto 的 skill，LLM 经 use_skill 工具按需注入
```

### 3.3 数据库 Schema

```sql
-- skill 元数据缓存（内容仍在文件，DB 仅缓存便于免读文件列出 + 存启用态）
CREATE TABLE IF NOT EXISTS skills (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL,
  trigger         TEXT NOT NULL DEFAULT 'manual',
  enabled         INTEGER NOT NULL DEFAULT 1,
  contains_scripts INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);

-- 对话级手动挂接的 skill
CREATE TABLE IF NOT EXISTS conversation_skills (
  conversation_id TEXT NOT NULL,
  skill_id        TEXT NOT NULL,
  PRIMARY KEY (conversation_id, skill_id),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
);
```

> `skills` 表为**缓存层**：loader 启动时全量重扫目录并 UPSERT，保证 DB 与文件系统一致。`enabled` 与 `contains_scripts` 为权威持久化字段。

### 3.4 IPC 契约（`skill:*`）

所有 IPC 返回统一 `{ success, data?, error?, code? }`，入参经 Zod 校验。

| 通道 | 入参 | 返回 | 说明 |
|------|------|------|------|
| `skill:list` | `{ conversationId? }` | `SkillMeta[]`（含 `activeInConv` 标记） | 列出全部 skill |
| `skill:get` | `{ id }` | `{ meta, content }` | 取完整内容（管理模块编辑/审查用） |
| `skill:create` | `{ id?, name, description, trigger?, content }` | `SkillMeta` | 新建 SKILL.md 文件 |
| `skill:update` | `{ id, name?, description?, trigger?, content? }` | `SkillMeta` | 写回 SKILL.md |
| `skill:delete` | `{ id }` | `void` | 删目录 + 清 DB |
| `skill:toggle` | `{ id, enabled }` | `SkillMeta` | 启停（带脚本时由前端先确认） |
| `skill:setConversationSkills` | `{ conversationId, skillIds }` | `void` | 设当前对话手动挂接集 |

### 3.5 Agent 集成（system prompt 拼接）

在 `agent.ts` 现有动态注入点（当前文档 / 附件之后）追加：

```
# 启用的技能
<对每个激活 skill，拼接其 markdown 正文，单 skill 超长则截断至 ~2000 字并提示>
```

预算约束复用现有文档截断逻辑，避免挤占 GDD 正文。

**自动识别机制（v1 轻量，无 embedding）**：
- system prompt 稳定段附「可用技能目录」：`[auto] gdd-roguelike: <description>`。
- 注册一个只读工具 `use_skill({ id })`（归入 READ_ONLY_TOOLS，ask/edit 均可用）：Agent 判定需要某 auto skill 时调用，运行时将该 skill 正文注入后续上下文。
- 这等价于 Claude Code 的「Agent 自选 skill」玩法，零额外基础设施。
- 另注册写工具 `create_skill({ id?, name, description, trigger?, content })`（归入 WRITE_TOOLS，仅 edit 权限）：供 `/create-skill` 命令让 Agent 在对话中帮用户生成并落盘新 skill（见 §5）。内部复用 `skill:create` IPC 的落盘/校验/DB 同步实现。

---

## 4. 管理模块 UI

### 4.1 入口
- 主设置面板新增 **「技能」标签页**（与现有配置/项目切换并列）。

### 4.2 列表项
每行展示：`名称` · `trigger 徽标(手动/自动)` · `启用开关` · `containsScripts 警告徽标(🔒 含脚本)` · 操作（编辑 / 删除）。

### 4.3 编辑器（新建/编辑）
- 表单字段：`name` / `description` / `trigger(manual|auto)`。
- 大文本框编辑 SKILL.md 正文（frontmatter 由表单字段生成，正文单独编辑，保存时合并写回）。
- **查看模式下完整渲染 SKILL.md 内容**，供用户下载的第三方 skill 先审再信。

### 4.4 启用含脚本 skill 的确认
- 用户切换 `containsScripts=true` 的 skill 为启用时，弹确认框：
  > ⚠️ 该技能包含可执行脚本。在 v1 中脚本不会被执行，仅注入说明文本；若未来启用脚本执行，将可能在本机运行代码。是否仍启用其说明内容？
- 确认后才写入 `enabled=1`。

### 4.5 对话面板快速切换
- 聊天输入框附近增加 **「技能」下拉/标签**：列出当前对话已手动挂接的 skill，支持快速增删（等价于 `skill:setConversationSkills`）。

---

## 5. 创建技能命令（/create-skill）

### 5.1 目的
让项目 Agent 直接协助用户创建自定义 skill——把「写 SKILL.md」这件有格式门槛的事变成对话式引导。用户不必懂 frontmatter 格式，描述需求即可由 Agent 产出规范 skill 并落盘。

### 5.2 触发
- 斜杠命令：`/create-skill [可选描述]`
- 示例：`/create-skill 一个帮我检查 GDD 数值平衡性的技能`

### 5.3 流程（复用 GuideState 模式）
1. 用户输入命令（可带初始描述）。
2. Agent 进入「skill 创建」引导态（新增 `skillCreationState`，类比现有 `guideState`）：
   - 命令带描述 → 直接进入草案生成；
   - 无描述 → Agent 依次追问 2–3 个关键问题：技能用途 / 适用场景 / 激活方式(手动或自动)。
3. Agent 生成 `SKILL.md` 草案（frontmatter + 正文），在对话中以可读形式展示。
4. **显式确认**：Agent 不直接落盘，先请用户确认（"确认创建？"）。确认前不调用写盘工具。
5. 用户确认后，Agent 调用 `create_skill` 工具 → IPC `skill:create` 写入 `data/skills/<id>/SKILL.md` 并同步 DB。
6. 完成告知：skill 已创建，可在「技能」管理标签页查看/启停；`trigger=auto` 则后续对话 Agent 自动按需调用。

### 5.4 工具：create_skill
归入 WRITE_TOOLS（仅 edit 权限可创建，符合现有安全模型）。Schema：
```ts
create_skill({ id?, name, description, trigger?, content })
```
内部直接复用 `skill:create` IPC 逻辑（同一落盘/校验/DB 同步实现），避免重复。

### 5.5 安全与约束
- v1 仅生成 markdown skill；创建流程不提供生成/写入 `scripts/` 等可执行物的能力。
- 创建即落盘到用户数据目录，属本地写操作，需 edit 权限 + 用户确认（防 Agent 擅自写文件）。
- `id` 由参数或 Agent 从 name 生成 URL 安全 slug；冲突时追加后缀而非覆盖。

### 5.6 与管理模块关系
- 创建后的 skill 立即出现在管理模块列表，享受同样的启用/审查/含脚本检测逻辑（v1 创建出的必为 markdown-only，故无脚本警告）。
- 形成闭环：命令创建 → 管理模块审查/启停 → 对话中激活使用。

---

## 6. v1 实现步骤

1. **类型与 Schema**：`skill-types.ts`（接口 + Zod frontmatter）。
2. **Loader**：`skill-loader.ts` 扫描/解析/`containsScripts` 检测/`reload()`；`index.ts` 初始化。
3. **Registry**：`skill-registry.ts` 内存表 + `setEnabled`（落库）+ `resolveForConversation`（合并手动 + 提供 auto 目录）+ `getContent`。
4. **DB 迁移**：`db.ts` 新增 `skills` / `conversation_skills` 两表 + 启动 UPSERT 同步。
5. **IPC**：`ipc/skill.ts` + 在 `ipc/index.ts` 注册；preload 暴露 `window.api.skill`。
6. **Agent 注入**：`agent.ts` 拼接手动 skill + `use_skill` 工具（READ_ONLY_TOOLS）＋ `create_skill` 工具（WRITE_TOOLS）；`conversation-state.ts` 加 `activeSkillIds`。
7. **渲染层**：`skills.js`（列表/编辑/删除/开关/对话切换）+ `ui.js` 接入设置标签页 + `index.html`/`styles.css` 配套。
8. **冒烟**：扩展 `scripts/smoke-chat.ts` 覆盖 skill 加载/注入/启停不变式。
9. **创建命令**：`/create-skill` 斜杠命令 + `skillCreationState` 引导态 + `create_skill` 工具（WRITE_TOOLS）；并在 AGENTS.md 斜杠命令清单补 `/create-skill`。

---

## 7. v2 / 未来（明确不在 v1）

| 能力 | 说明 | 前置条件 |
|------|------|----------|
| **脚本执行** | skill 经 app 受控 Node 路径运行 `scripts/`，不走裸 shell；需签名/信任模型 | 安全评审 + 用户信任态持久化 |
| **自动识别增强** | 用现有 Embedding（`@xenova/transformers`）对 skill description 做语义匹配，替代纯 LLM 自判 | 评估误判率后决定 |
| **分发（非市场）** | 支持从 URL/压缩包导入 skill 文件夹（仍非中心市场） | 含脚本时的安全门控就绪 |
| **Project 级 skill** | skill 按项目启用/禁用，而非全局 | Phase 2 协作上下文 |

---

## 8. 风险与开放问题

| 风险 | 缓解 |
|------|------|
| 第三方 skill 含恶意脚本 | v1 不执行脚本；`containsScripts` 检测 + 启用前显式确认 + 内容可读审查 |
| prompt 注入（恶意 markdown 指令） | 用户可在管理模块阅读全文；skill 内容视为「建议」而非系统指令优先级高于用户 |
| 自动识别误判（漏召/误召） | v1 手动兜底；auto 仅作辅助，可观测（对话面板显示当前激活 skill） |
| skill 过多撑爆 context | 复用文档预算截断；建议单 skill 正文 ≤ 2000 字 |
| DB 与文件系统不一致 | loader 启动全量重扫 UPSERT；任何 mutate 操作同步两者 |

**开放问题（待评审确认）**
- Q1：`use_skill` 工具 vs 主进程预匹配注入，自动识别最终走哪条？（本设计推荐工具法）
- Q2：skill 正文是否需要模板变量（如 `{{GENRE}}`）？（v1 不做，保持纯文本）
- Q3：管理模块的「下载/导入」入口是否 v1 就要，还是纯手动放文件夹？（v1 仅手动放文件夹 + 应用内新建）
