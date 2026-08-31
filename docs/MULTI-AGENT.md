# 多智能体协作系统（Multi-Agent，专家派发 + 圆桌推演）

> 2026-08-30 落地。主 Agent（灵感 GDD）可派发只读专家子 Agent 独立调研，也可召开多专家圆桌推演——专家之间通过共享讨论板互相回应，模拟方案"上线后会发生什么"。

## 1. 定位与形态

结合两种多智能体范式：

| 形态 | 参考范式 | 工具 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **单点派发** | Claude Code 的 subagent 派发 | `spawn_agent` | 需要某类专业深度分析（对抗性评审、系统五问、试玩归因），不需要多方讨论 |
| **圆桌推演** | 多 Agent 模拟事件发展（Generative Agents 式多角色会议） | `run_roundtable` | 重大设计决策需要多方视角互相碰撞；专家轮流发言、读讨论板互相回应 |

主 Agent 是唯一的用户对话入口与协调者：会前布置任务简报，会后汇总讨论板结论。专家不直接面向用户。

## 2. 核心概念

### 2.1 专家（Expert）= role: agent 的技能

专家复用 Skills 体系（文件即专家）：`data/skills/<id>/SKILL.md` 的 frontmatter 声明 `role: agent` 即成为可派发专家。

```yaml
---
name: 恶魔代言人评审
description: 对游戏设计/机制/文档做对抗性审查……
role: agent      # 可被 spawn_agent / run_roundtable 派发
icon: swords     # lucide 图标名（讨论时间线头像），缺省 user-round
---
```

- **persona 就是 SKILL.md 正文**（角色剧本）；专家 system prompt = `src/prompts/expert-spawn-prompt.md` 模板 + persona，模板中的「协作纪律」覆盖正文中与之冲突的操作要求（如"用 create_document 落盘"→ 改为在发言中输出，由主 Agent 执行）。
- 专家在**独立上下文**运行：persona + 任务简报 + 讨论板快照，不继承主对话历史（隔离 + 省 token）。
- 枚举不走 skills 表缓存：`listExperts()` 直接读文件目录（通常 <10 个），避免为 role/icon 扩 DB schema。
- 未配置任何专家时工具返回明确错误并列出可用专家；系统提示仅在花名册非空时注入「可派发专家」章节。

### 2.2 共享讨论板（TeamSession，blackboard 模式）

专家之间的交流机制——**每轮派发专家时把讨论板快照注入其任务简报，专家用 `post_message` 发言写入讨论板**：

```
R1: spawn(专家A, 简报=主题+材料)  ──post_message──→ 讨论板
R2: spawn(专家A, 简报=主题+材料+快照[R1]) ──→ 读到 B 的发言 → 回应
```

- 一个 `TeamSession` = 主 Agent 一次回复流中的一次协作（单点派发或一场圆桌），内存按 conversationId 管理（`src/agents/team/session.ts`）。
- 快照超长（>6000 字符）从最早开始截断，保留最近发言（后轮回应依赖前轮内容）。
- 专家忘发 post_message 时，最终回答自动兜底上板（按专家+轮次去重）。
- 单 session 发言上限 12 条（含系统占位），防 token 失控。

### 2.3 圆桌编排是确定性代码，不是 LLM 自由发挥

`run_roundtable` 在工具 handler 内确定性循环：`R1 并行 spawn → 收发言 → R2 并行 spawn（简报含快照+回应纪律）→ …`。这样保证"多轮互相回应"不被主 Agent 偷懒缩水成单轮；主 Agent 只负责会前简报与会后总结。轮内专家并行（`Promise.all`），轮间同步。

## 3. 工具与权限

| 工具 | 暴露给 | 权限分组 | 说明 |
| :--- | :--- | :--- | :--- |
| `spawn_agent(expert, task, background?)` | 主 Agent | READ_ONLY_TOOLS | Ask/Edit 均可用；专家只读所以派发链路安全 |
| `run_roundtable(experts[], topic, rounds?, material?)` | 主 Agent | READ_ONLY_TOOLS | rounds 默认 2、clamp 1-3；专家数 ≤4 |
| `post_message(content)` | 仅专家 | 不进 READ/WRITE 分组 | 主 Agent schema 永远不可见 |

**专家子 Agent 白名单 `SUB_AGENT_TOOLS`**（tools.ts）：search_docs / get_document / list_documents / get_current_project / check_consistency / check_terminology / analyze_coverage / recall_memory / web_search / fetch_url / post_message。

**三重递归防护**：
1. `SUB_AGENT_TOOLS` 不含 spawn_agent / run_roundtable（专家 schema 看不到）；
2. `executeToolCall` 权限闸的 `isSubAgent` 分支（专家上下文硬闸）；
3. handler 内 `guardCoordinatorContext` 二次校验。

**专家只读**：不接触任何写工具，写操作建议在发言中输出、由主 Agent 汇总执行（符合 Ask/Edit 权限模型的审计习惯）。

**取消级联**：子 Agent signal = `AbortSignal.any([父 signal])`；父 signal 通过 `AgentContext.signal` 传入（chat.ts 构造 context 时注入）。用户点取消/发新消息 → 全场子 Agent 终止。

## 4. 事件与前端呈现

### 4.1 事件通道 `chat:team-update`

由工具 handler 内直接广播（`emitToRenderer` 模式，动态 import main.ts getter），**不经** chat.ts 的 onStatus 链路（那是有序单流语义，多路并发会交错）。事件：`session_start / expert_spawn / message / round_start / round_end / session_end`，payload 含 sessionId、kind、topic、rounds、currentRound、agent、message。

> 实现细节：`emitToRenderer` 必须缓存 import promise——圆桌会在同一 tick 内连续 emit 多条事件，每次重新 import 会因模块加载竞态导致只有第一条事件送达（key-settings.ts 的无缓存版本无此问题，因其 emit 是低频离散调用）。

### 4.2 内嵌讨论时间线

- 前端状态：`chat.js` 模块级 `teamPanels`（同 reactRounds 模式）；`expert_spawn` 建占位卡（"发言中…"三点），`message` 整条填充——**不做并行交错逐 token 流**，规避多路流式渲染复杂度。
- 渲染：`ui.js` 的 `syncTeamPanels` 挂进 `flushRender` 增量同步链（按 data-session-id / data-msg-id 定位，新卡才建 DOM）。
- 样式：`.team-panel` / `.team-msg`（styles.css「Team Panel」节）。**守单强调色铁律**：延续暖棕系 token（`--color-team-*`），身份靠图标区分（swords/sparkles/git-branch/gamepad-2），不引入彩色专家标签。
- 工具步骤联动：spawn_agent / run_roundtable 的 tool_start/tool_call 照常走 tool-steps（`getToolLabel` 有中文文案），讨论细节在 team-panel 展开。

### 4.3 持久化与历史回放

- `messages` 表新增 `agent_meta TEXT` 列（旧库由 `migrateMessagesToolColumns` 的 needCols 清单自动补列）。
- 圆桌/派发结束后，chat.ts 在流成功结束时 `finalizeTeamSessions(conversationId)`：对 active session 补发 `session_end`，快照数组 JSON 存入**最终 assistant 消息**的 agent_meta。
- agent_meta **仅供前端历史回放**重建时间线（`addChatMessage` 第 7 参 → `buildHistoryTeamPanelsHtml`），不进 LLM 上下文（`getMessagesByConversationId` 不读该列）。
- `chat:history` 按「内存消息 ↔ DB 行 index + role 双重校验」zip 挂载 agentMeta。
- 取消/失败路径走 `cancelTeamSessions`：标记 cancelled、补发 session_end（前端停止占位动画），**不持久化**——半截讨论只保留在当前前端面板中，刷新后不回放。
- 会话生命周期清理：删对话/删项目时 `clearTeamSessions`（conversation-state.ts 钩子）。

### 4.4 UI 快捷入口（工具栏「圆桌」按钮 + /roundtable）

对话输入区工具栏的「圆桌」按钮（users-round 图标，位于模型切换器旁）打开配置弹层：

- **参会专家**：勾选列表（默认全选，上限 4 位），数据来自 `skill:listExperts` IPC（实时读磁盘，与专家注册同源）；未配置专家时显示空态引导（提示在 SKILL.md frontmatter 加 `role: agent`）
- **轮数**：2 轮（默认）/ 3 轮
- **议题**：面板内输入框，可留空（自动取聊天输入框当前内容）；`/roundtable <议题>` 斜杠命令的附带参数会预填

点击「召开圆桌」后，前端生成一条结构化请求发送给主 Agent（指定专家 ID / topic / rounds，并要求会前传 material、会后汇总共识/分歧/行动项），由主 Agent 调用 `run_roundtable` 执行。

**设计决策**：入口不走独立编排 IPC，而是经主 Agent 消息触发工具——保持「编排逻辑只在 run_roundtable 一处」的单一入口，且完整复用流式思考、讨论时间线、消息持久化、取消与专家报告汇总链路。`/roundtable` 已加入斜杠命令建议列表与 /help 文案（`selectCommandByIndex` 对其做特殊分支：不填输入框，直接打开面板）。

## 5. Token 成本控制

- 专家 `maxIterations = 6`（低于主 Agent 默认 10）；专家上下文 = persona + 简报 + 快照，天然小。
- 单条发言 persona 纪律 ≤500 字 + 硬截断 2000 字符；快照截断 6000 字符；材料截断 4000 字符；发言总数上限 12 条（超限压轮数）。
- session 累计子 Agent token 估算（`totalTokens`），圆桌返回值附消耗提示；主 Agent system prompt 明确"圆桌约数万 token，仅重大决策使用"。
- 主 Agent 自己的 token_warning 阈值只统计主循环（子 Agent 消耗通过工具结果告知）。

## 6. 文件清单

| 文件 | 职责 |
| :--- | :--- |
| `src/agents/team/session.ts` | TeamSession 内存管理、讨论板、快照渲染、事件广播、finalize/cancel |
| `src/agents/team/experts.ts` | 专家枚举（role: agent 技能）、persona/花名册 |
| `src/agents/builtin-tools/agent-team.ts` | spawn_agent / run_roundtable / post_message 工具 + 专家子 Agent runner |
| `src/prompts/expert-spawn-prompt.md` | 专家 system 模板（persona 槽位 + 协作纪律） |
| `src/agents/tools.ts` | SUB_AGENT_TOOLS 分组、AgentContext 扩展（isSubAgent/teamSessionId/teamAgent/signal）、权限闸 |
| `src/agents/agent.ts` | effectiveAllowedTools 的 isSubAgent 分支 |
| `src/main/db.ts` | messages.agent_meta 列 + 旧库迁移 |
| `src/main/services/conversation.ts` / `src/main/ipc/chat-shared.ts` | addMessage agentMeta 透传 |
| `src/main/ipc/chat.ts` | 上下文注入 signal、finalize/cancel 收口、chat:history 回放 zip |
| `src/main/ipc/chat-context.ts` | SYSTEM_PROMPT 多智能体协作章节 + 可派发专家花名册动态注入 |
| `src/main/ipc/skill.ts` | `skill:listExperts` 通道（UI 入口的专家清单，元数据不含 persona） |
| `src/main/preload.ts` | `onTeamUpdate` + `skill.listExperts` |
| `src/renderer/chat.js` | teamPanels 状态 + onTeamUpdate 订阅 + `/roundtable` 命令分支 |
| `src/renderer/roundtable.js` | 工具栏「圆桌」按钮弹层（专家勾选/轮数/议题 → 结构化请求发送） |
| `src/renderer/index.html` / `state.js` | 工具栏按钮与面板容器 + 脚本引入；SLASH_COMMANDS `/roundtable` |
| `src/renderer/ui.js` | 团队面板构建/增量同步/历史回放 + 工具文案 |
| `src/renderer/styles.css` | `.team-panel*` / `.team-msg*`（--color-team-* token） |
| `tests/agent-team.test.ts` | 26 用例（见 §7） |

## 7. 测试（tests/agent-team.test.ts）

集成测试：真实 fs 临时目录（os.tmpdir + 唯一后缀，跨平台铁律）+ 脚本化 LLM（按专家 persona 与轮次路由）+ 真实工具注册表/权限闸/agent.ts ReAct 循环，`vi.mock` 捕获 chat:team-update 事件。

- 专家注册：role 过滤、icon 兜底、非法目录跳过、花名册格式
- 权限：分组归属、post_message 主 Agent 不可见、ask 模式拦截、递归防护两层
- spawn_agent：报告返回 + 自动上板、专家不存在、abort 取消语义、post_message 去重
- post_message：署名入板 + 事件、无讨论板报错
- run_roundtable：轮次事件、R2 简报含 R1 快照（互相交流的核心机制）、单专家失败不炸全场、参数校验
- session 生命周期：finalize/cancel、空 session 不持久化、快照截断、发言上限

## 8. Phase 2 规划（未实现）

- 专家可写模式（Edit 下直接创建文档 + 写入仲裁）
- UI 自由组队（用户手动挑选参会专家）
- 圆桌模板保存与复用
- 圆桌结论自动沉淀 save_memory 候选（lesson/design_decision）
- 专家内部工具调用的实时上屏（当前只展示发言占位与结果）
