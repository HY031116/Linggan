# 多智能体协作系统（Multi-Agent，专家派发 + 圆桌推演）

> 2026-08-30 落地。主 Agent（灵感 GDD）可派发只读专家子 Agent 独立调研，也可召开多专家圆桌推演——专家之间通过共享讨论板互相回应，模拟方案"上线后会发生什么"。

## 1. 定位与形态

结合两种多智能体范式：

| 形态         | 参考范式                                                | 工具             | 适用场景                                                               |
| :----------- | :------------------------------------------------------ | :--------------- | :--------------------------------------------------------------------- |
| **单点派发** | Claude Code 的 subagent 派发                            | `spawn_agent`    | 需要某类专业深度分析（对抗性评审、系统五问、试玩归因），不需要多方讨论 |
| **圆桌推演** | 多 Agent 模拟事件发展（Generative Agents 式多角色会议） | `run_roundtable` | 重大设计决策需要多方视角互相碰撞；专家轮流发言、读讨论板互相回应       |

主 Agent 是唯一的用户对话入口与协调者：会前布置任务简报，会后汇总讨论板结论。专家不直接面向用户。

## 2. 核心概念

### 2.1 专家（Expert）= role: agent 的技能

**内置专家随应用分发**（2026-09-02）：4 个内置专家（恶魔代言人/创意发散/试玩分析官/系统五问）的 SKILL.md 收录在仓库 `src/builtin-skills/`（build 时复制到 `dist/builtin-skills/`）；`initSkillRegistry` 启动时按 mtime 增量播种到 `data/skills/`——内置文件更新后用户数据目录随之更新，用户删除的内置专家下次启动恢复，用户自建技能不受影响。内置专家 frontmatter 带 `author: 灵感 GDD` 标记来源（面板显示"第三方"）。克隆仓库或换机后专家开箱即用，不再依赖本地 `data/` 目录。

专家复用 Skills 体系（文件即专家）：`data/skills/<id>/SKILL.md` 的 frontmatter 声明 `role: agent` 即成为可派发专家。

```yaml
---
name: 恶魔代言人评审
description: 对游戏设计/机制/文档做对抗性审查……
role: agent # 可被 spawn_agent / run_roundtable 派发
icon: swords # lucide 图标名（讨论时间线头像），缺省 user-round
---
```

- **persona 就是 SKILL.md 正文**（角色剧本）；专家 system prompt = `src/prompts/expert-spawn-prompt.md` 模板 + persona，模板中的「协作纪律」覆盖正文中与之冲突的操作要求（如"用 create_document 落盘"→ 改为在发言中输出，由主 Agent 执行）。
- 专家在**独立上下文**运行：persona + 任务简报 + 讨论板快照，不继承主对话历史（隔离 + 省 token）。
- 枚举不走 skills 表缓存：`listExperts()` 直接读文件目录（通常 <10 个），避免为 role/icon 扩 DB schema。
- 未配置任何专家时工具返回明确错误并列出可用专家；系统提示仅在花名册非空时注入「可派发专家」章节。

### 2.2 共享讨论板（TeamSession，blackboard 模式）

专家之间通过共享讨论板交流，专家用 `post_message` 写入正式发言。`rounds` 模式按轮次注入快照；`live` 模式按落板事件触发回应：

```
R1: spawn(专家A, 简报=主题+材料)  ──post_message──→ 讨论板
R2: spawn(专家A, 简报=主题+材料+快照[R1]) ──→ 读到 B 的发言 → 回应

live: 专家A正式发言落板 ──主持调度──→ 相关/反方专家B立即回应消息A
```

- 一个 `TeamSession` = 主 Agent 一次回复流中的一次协作（单点派发或一场圆桌），内存按 conversationId 管理（`src/agents/team/session.ts`）。
- 快照超长（>6000 字符）从最早开始截断，保留最近发言（后轮回应依赖前轮内容）。
- 每次专家运行分配稳定 `turnId`；同一 turn 最多一条正式发言。专家忘发 `post_message` 时，最终回答自动兜底上板，不会把工具后的“ok”重复写入。
- 正式发言可携带 `replyToMessageId`、回应深度、触发来源和证据来源；这些元数据随会议快照持久化，不进入主对话上下文。
- 正常会议按所选轮次运行，不因超过 12 条而压缩轮次。实时模式计划专家调用预算为人数 × 轮次；主持人输入可使用额外最多 3 × 人数的回应预算。异常保护上限为 96 条专家发言，系统提示和主持人输入不占额度。

### 2.3 圆桌编排是确定性代码，不是 LLM 自由发挥

`run_roundtable` 的主持层由确定性代码控制。`mode=rounds` 保持传统的“每轮全员并行，整轮结束后进入下一轮”；`mode=live` 则首批专家并行启动，任一正式发言落板后立即触发调度，无需等待同批慢专家结束。

实时主持调度遵循以下规则：点名或用户输入安排直接回应；无点名时按专家职责相关度选择一位反方验证，要求寻找反例、失败条件或可证伪条件；自动反方启用一次调度冷却，有其他可用人选时不连续选同一专家，点名和主持人输入不受此限制；同一专家内部严格串行，每位专家只保留一个待回应任务，高优先级用户输入可替换普通待回应；每位专家的运行次数受所选轮次约束（主持人触发允许额外 3 次）；同一“专家 + 被回应消息”只调度一次；回应链受用户选择的深度、单场计划预算和 96 条专家发言安全上限约束；新回应与本人旧观点或目标发言高度重复时停止继续传播。

每次回应启动时冻结自己的讨论板快照并按该专家游标提取增量，完成后写回实际返回的 `cursor`。因此并发期间新落板的消息不会被误算为本次已读，也不会因统一批次游标而丢失。每位专家保留压缩的上一轮立场、未解决问题和已用工具摘要，不复制完整 ReAct/tool 历史。

正式发言的 `post_message.content` 工具参数支持只读流式预览：前端实时显示草稿，但工具仍要等待完整 JSON 和 `finishReason` 后才执行，不绕过 B4 截断保护，也不会用草稿触发其他专家。事件载荷包含距会议开始耗时与专家执行耗时，用于观测首反馈和首观点延迟。

## 3. 工具与权限

| 工具                                                          | 暴露给   | 权限分组             | 说明                                                                            |
| :------------------------------------------------------------ | :------- | :------------------- | :------------------------------------------------------------------------------ |
| `spawn_agent(expert, task, background?)`                      | 主 Agent | READ_ONLY_TOOLS      | Ask/Edit 均可用；专家只读所以派发链路安全                                       |
| `run_roundtable(experts[], topic, rounds?, mode?, material?)` | 主 Agent | READ_ONLY_TOOLS      | mode=`rounds`（默认）或 `live`；专家数 ≤4；live 按正式发言事件立即调度回应      |
| `post_message(content, evidence?)`                            | 仅专家   | 不进 READ/WRITE 分组 | 正式发言及证据来源；主 Agent schema 永远不可见                                  |

**专家子 Agent 白名单 `SUB_AGENT_TOOLS`**（tools.ts）：search_docs / get_document / list_documents / get_current_project / check_consistency / check_terminology / analyze_coverage / recall_memory / web_search / fetch_url / post_message。

**三重递归防护**：

1. `SUB_AGENT_TOOLS` 不含 spawn_agent / run_roundtable（专家 schema 看不到）；
2. `executeToolCall` 权限闸的 `isSubAgent` 分支（专家上下文硬闸）；
3. handler 内 `guardCoordinatorContext` 二次校验。

**专家只读**：不接触任何写工具，写操作建议在发言中输出、由主 Agent 汇总执行（符合 Ask/Edit 权限模型的审计习惯）。

**取消级联**：子 Agent signal = `AbortSignal.any([父 signal])`；父 signal 通过 `AgentContext.signal` 传入（chat.ts 构造 context 时注入）。用户点取消/发新消息 → 全场子 Agent 终止。

## 4. 事件与前端呈现

### 4.1 事件通道 `chat:team-update`

由工具 handler 内直接广播（`emitToRenderer` 模式，动态 import main.ts getter），**不经** chat.ts 的 onStatus 链路（那是有序单流语义，多路并发会交错）。核心事件：`session_start / round_snapshot / expert_brief / expert_spawn / expert_stream / expert_tool / expert_done / host_action / message / round_start / round_end / session_end`，payload 按事件携带 sessionId、kind、topic、rounds、currentRound、agent、message、delta、audit 与耗时信息。`host_action` 记录调度、启动、重复抑制、深度停止和预算停止及其原因。

> 实现细节：`emitToRenderer` 必须缓存 import promise——圆桌会在同一 tick 内连续 emit 多条事件，每次重新 import 会因模块加载竞态导致只有第一条事件送达（key-settings.ts 的无缓存版本无此问题，因其 emit 是低频离散调用）。

### 4.2 内嵌讨论时间线

- 当前进行中的圆桌/试玩固定呈现在工作台右侧会议区，会议开始时临时替换文档预览；用户可返回文档，并通过输入区上方状态条随时重新打开会议。窄屏下会议区覆盖工作台，避免压缩对话内容。已结束会议仍内嵌在对应 assistant 消息中回放，保持历史语境完整。
- 前端状态：`chat.js` 模块级 `teamPanels`（同 reactRounds 模式）；`expert_spawn` 建占位卡，`expert_stream` 只读展示各专家 `post_message.content` 草稿，`message` 到达后用已校验的正式发言替换草稿。草稿不会入板、触发回应或持久化。
- 右侧会议区显示主持人当前调度动作；发言卡显示直接回应对象和证据来源，用户可从结果回溯到触发它的具体消息。审计区同步保留主持选择与停止理由。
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

### 4.5 结构化会议纪要（Phase ① 已落地）

圆桌结束后自动把讨论板提炼为四段式结论，打通「讨论 → 沉淀」闭环：

- **提取**：`src/agents/team/minutes.ts` 的 `extractTeamMinutes(session)`——`llm.chat()` 非流式（temperature 0.2）+ Zod 校验（`TeamMinutesSchema`：consensus / disagreements / openQuestions / actionItems，各 ≤6 条、单条 ≤200 字硬截断）+ 代码围栏 JSON 提取；失败返回 null 降级为无纪要，AbortError 走取消语义
- **时机**：`run_roundtable` 轮次循环结束后**同步 await** 提取（几秒级），纪要挂到 `session.minutes` 并随快照持久化到 `agent_meta`——避免流结束后异步补写消息行的竞态；事件序列 `minutes_start`（前端"提炼中…"占位）→ `minutes`（携纪要）
- **前端**：会议结束后先展示共识 / 分歧 / 待验证 / 行动建议，完整讨论记录折叠在其后；提供「保存为文档 / 存入记忆」按钮
- **一键沉淀**：保存为文档 = `document:create`（四段式结论 + 完整讨论板记录，成功后刷新文档树）；存入记忆 = `memory:create`（design_decision 类型、importance 3、tag「圆桌纪要」、用户点击即视为已确认）。按钮点击成功后置灰防重复
- **主 Agent 协作**：纪要生成后工具结果指示主 Agent 总结保持简短（一两句点题 + 提示查看纪要卡），不复述纪要全文，避免重复

### 4.6 会中插话（Phase ② 已落地，用户主持人化）

用户从"只读直播"的观众变为圆桌主持人，讨论进行中可插话并得到专家回应：

- **通道**：新 IPC `chat:interject`（chat.ts）——定位当前对话中最后一个进行中的圆桌（`getActiveRoundtableSession`，spawn 会话与已收口会话不匹配），插话经 `addModeratorInterjection` 写入讨论板：role `moderator`、agentId `user`、署名「主持人（你）」、计数 `session.interjectionCount++`
- **专家如何看到**：讨论板快照包含 moderator 消息；`rounds` 模式在下一轮优先回应，`live` 模式在消息落板后立即调度最多两位专家直接回应，无需等当前批次结束。
- **加时/预算**：`rounds` 模式在插话落于计划最后一轮时追加 1 轮；`live` 模式允许主持人输入使用有限加时预算（最多额外 3 × 人数次调用），但仍受单专家串行和 96 条专家发言安全上限约束。
- **输入生命周期**：`session_start`（roundtable）时输入区显示「插话 / 引导新议题」分段控制；Enter 按当前模式发送。讨论调度队列收口后立即关闭后端输入资格，`minutes_start` 同步收回前端主持控件，避免纪要阶段接受却无人回应；停止会议仍在驾驶舱抬头区可见。插话卡 accent 左边框区分、纯文本正文
- **持久化边界**：插话只入讨论板（随 agent_meta 持久化、历史回放重建主持人卡），不写入对话消息流——避免污染 LLM 上下文与 user 消息计数；取消/失败路径下插话同样不持久化
- **聊天流不中断**：插话不 abort 主循环，主 Agent 的 ReAct 循环继续等待 `run_roundtable` 返回；插话对主 Agent 透明（只体现在讨论板与最终纪要中）

### 4.7 玩家群像云试玩（Phase ③ 已落地，simulate_players）

把"模拟事件发展"从专家互评推进到玩家模拟——多个内置玩家画像对设计做第一人称"脑内试玩"，模拟上线后玩家的真实反应：

- **玩家画像注册表**（`src/agents/team/player-personas.ts`，代码内置，8 位）：hardcore 硬核玩家阿凯 / casual 休闲玩家小蔓 / f2p 白嫖精算师老K / social 社交玩家糖糖 / competitor 竞技玩家阿泽 / analyst 数据党诸葛 / story 剧情党阿沅 / collector 收集党图图。persona 为第一人称 profile（背景习惯 / 为什么玩 / 什么让你流失）。与设计专家分属两个体系——不进专家花名册、不可被 spawn_agent 派发；前端 roundtable.js 维护 id/name/icon 镜像清单
- **`simulate_players` 工具**（READ_ONLY_TOOLS，Ask/Edit 均可用）：参数 design_brief（设计要点，玩家只看这份材料试玩）+ player_types（默认全部，最多 `MAX_PLAYTEST_PLAYERS`=8，玩家发言短、无工具循环，人数上限高于专家圆桌）+ rounds（默认 2）。复用圆桌全套编排（`runMeetingRounds` 共享：轮次循环 / 插话加时 / 纪要提取 / 快照持久化），kind='playtest'
- **模拟纪律**（`src/prompts/player-sim-prompt.md`）：玩家不是设计师——第一人称口语化反应、不给设计建议、按画像脑补并说明猜测、被其他玩家的反应真实影响（被安利/被劝退）；R2 给出具体最终判断（第几天留/流失、付不付费、一句话理由）
- **与圆桌的差异**：system prompt 走 player-sim 模板（runner 的 systemPrompt 参数泛化）；轮次指令为试玩语义（R1 模拟首周体验 → R2 互相影响 + 最终判断）；纪要复用同一提取（prompt 已泛化为"与会者"，玩家试玩的共识 = 共性流失点，分歧 = 硬核与休闲的偏好差）
- **UI 入口**：圆桌弹层顶部「专家圆桌 / 玩家试玩」模式切换（`roundtable.js`），试玩模式展示内置玩家画像勾选 + design_brief 输入；会中插话对试玩同样生效（用户=策划可中途追问玩家"如果付费墙后移你还会走吗"）

### 4.8 会议模板资产化（阶段④ 已落地）

把常用圆桌配置（参会者 + 轮数 + 议题骨架）保存为可复用模板，圆桌弹层选择即预填、可一键召开：

- **模板结构**：`{ id, name, mode('expert'|'playtest'), participants[], rounds(2|3), topic(议题骨架) }`
- **内置预设**（`roundtable.js` 的 BUILTIN_TEMPLATES）：立项会·灵感可行性评估（发散+恶魔代言人）/ 系统评审会·核心循环体检（五问+恶魔代言人）/ 试玩复盘会·流失归因（分析官+恶魔代言人）/ 玩家试玩·上线首月推演（6 类玩家画像）。内置模板的参会者在应用时按当前可用列表取交集——技能被删不报错，交集为空回退全选
- **用户模板**：面板配置好后「存为模板」→ 命名（弹层内自定义输入行，禁用原生 prompt）→ 存入 localStorage（`linggan.teamTemplates`）；「我的模板」可删除。存储选型：模板属 UI 级偏好数据（非业务数据），localStorage 免 DB 迁移、即时生效，v1 不入 SQLite
- **交互**：模板下拉选中即预填面板（模式/参会者/轮数/议题骨架）；「▶」按钮按模板一键召开（发送前仍可改议题）；「存为模板」展开命名行，Enter/保存确认
- **一键召开语义**：模板只是预填面板配置，实际仍走「结构化请求 → 主 Agent 调用 run_roundtable / simulate_players」的既有链路，不新增编排入口

### 4.9 成本预估确认（阶段④ 已落地）

会议是高消耗操作：`startRoundtable` 发送前弹出确认（`showConfirm`，非 danger 样式，确认按钮「召开圆桌/开始推演」），展示估算：`参会者数 × 轮数 × 1 万 tokens/人/轮 + 5000（汇总与纪要）`（`estimateRoundtableCost`），并注明估算值、实际取决于参会者读取文档的量。模板一键召开路径同样经过确认。主 Agent 自主调用协作工具的成本提示由 system prompt 与工具描述承担（不弹窗）。

### 4.10 专家库 UI（阶段④ 已落地）

在技能管理面板内完成专家的创建/识别/筛选，无需手改文件：

- **创建/编辑**：技能编辑器新增「作为可派发专家（多智能体）」勾选 + 头像图标输入（lucide 图标名，默认 user-round）；勾选后 create/update 携带 role/icon 写入 SKILL.md frontmatter（`skill:create`/`skill:update` IPC + `createSkill`/`updateSkill`/`writeSkillFile` 扩展；update 传空串 role = 取消专家身份）
- **识别**：面板卡片显示「图标+专家」徽标（数据来自 `skill:listExperts` overlay，不经 DB）
- **筛选**：列表顶部「全部 N / 可派发专家 M」筛选芯片
- 编辑器预填：编辑已有技能时勾选态与图标来自 listExperts 实时读盘结果

### 4.11 收敛检测（阶段⑤ 已落地）

问题：确定性编排保证"多轮互相回应"，但专家吵透后仍走完固定轮数——全员复读空转一轮白烧数千 token。

- **纯函数**（`src/agents/team/convergence.ts`）：`isRoundAllRepeat(session, round)` 判定该轮是否所有专家都只是复读——与本人此前所有发言的最高字符 bigram Dice 相似度 ≥0.82 才算这一位复读，**任何一位有新观点就继续**（保守，宁可多谈一轮不误杀）；系统失败占位使结果为 false（信息不完整）
- **编排接入**：`runMeetingRounds` 在每轮 `round_end` 后调用 `detectRoundConvergence`——`converged` 时上板系统提示「讨论已收敛…会议提前结束」并 return；**加时轮（round > plannedRounds）不适用**（那是专门回应主持人的）；相似度归一化含标点/空白/大小写，中英混合友好（bigram 免分词）
- **R1 永不触发**：首轮全是首次发言，检测天然为 false

### 4.12 专家工具调用实时上屏（阶段⑤ 已落地）

并行发言的专家此前只显示"发言中…"占位，用户不知道他们在做什么。现在：

- **事件**：`runExpertAgent` 给 `runAgentStream` 传入 onStatus 回调，仅转发 `tool_start`/`tool_call` 两个 phase 为 `expert_tool` 事件（payload.message.content = 工具名，agent 携带专家身份）；不落讨论板（messages 数组不含），不持久化
- **前端**：`chat.js` 的 expert_tool 处理器更新对应专家占位卡的 `toolStatus`（pending 不变，发言完成仍以 message 事件为准）；`ui.js` 占位卡渲染时经 `getToolLabel` 转中文（如"读取文档中…"）+ spinner，无状态时退回三点动画
- token 开销：每事件约 100 字节，专家一场通常 2-6 次工具调用，可忽略

### 4.13 主持人引导轮（阶段⑥ 已落地）

用户不仅能在讨论中插话（回应式），还能**注入新的讨论方向**——编排器追加一轮围绕该议题的讨论：

- **与插话的分工**：插话 = 对进行中讨论的即时发言（下一轮被回应，加时轮语义）；引导 = 新讨论线（专门开一轮，所有参会者围绕新议题重新表态）。两者都入板为 moderator 消息，专家均可见
- **注入通道**：`chat:guide` IPC → `addModeratorGuidance`——入板消息带【引导新议题】前缀；`rounds` 模式另入 `session.pendingGuidance` 队列（单条截断 500 字），`live` 模式由落板事件直接消费；已收口会议/发言上限已满时返回 false
- **编排语义**：`rounds` 模式每轮开始从队列取 1 条引导，计划轮已跑完则追加引导轮（上限 2 轮）；`live` 模式在引导消息落板后立即调度最多两位专家，且可替换其尚未开始的普通回应。简报声明新议题优先级最高，并要求结合此前立场重新判断。
- **收敛检测跳过引导轮**：新议题下的首轮发言相对旧议题可能"高度相似"（其实是在表态新议题），判定复读会误杀——引导轮不调用收敛检测
- **前端**：圆桌/试玩进行中通过显式分段控制选择「插话」或「引导新议题」，不依赖文本前缀；聊天流分别回显〔插话〕与〔引导新议题〕

### 4.14 轮数自定义与上限口径（阶段⑥ 收尾）

- **轮数自定义**：圆桌面板轮数行支持「自定义」（1-6，数字输入，Enter 确认）；主进程 `run_roundtable` 的 rounds schema 放宽到 max 6（`simulate_players` 保持 max 3——玩家推演无需过深）；不会再按 12 条压缩所选轮数，仍保留专家发言异常保护（96 条）
- **成本预估口径补齐**：确认弹窗从"参会者 × 计划轮数"改为"参会者 × 约（计划轮数 + 0.5）"（插话加时期望折算），文案注明"会中引导新议题会再加轮数"
- **发言上限硬闸补齐**：此前 `post_message` 有上限检查，但两条旁路不受控——(1) 专家忘发言时的自动兜底上板：`runExpertAgent` 现在计入 contentCount（系统占位不计），满员时不兜底、返回失败占位；(2) 主持人插话：满员时挤掉最早一条专家发言（插话保证可见，总数不超限）

## 5. UI/UX 设计规范（2026-09-04 会议驾驶舱）

圆桌/试玩 UI 的体验裁决（后续迭代必须遵守）：

- **字号红线**：team/roundtable 系禁止 10px 字号，关键信息最低 `--text-xs`(11px)，层级靠颜色/字重区分
- **禁 spinner**：进行中状态一律用脉动圆点（teamPulse）或三点动画（thinking-dot），与全局裁决一致
- **取消语义**：取消不再无痕——半场讨论快照挂取消消息的 agent_meta 可回看，面板灰化 + 「已取消」徽标；session_end 事件必须携带 status（done/cancelled）
- **主持人输入反馈对称**：插话回显〔插话〕前缀、引导回显〔引导新议题〕前缀；面板内 moderator 卡按内容前缀推导种类徽标
- **历史沉淀**：回放中带 minutes 的快照注册历史伪面板（done=true），纪要卡 live 渲染保存按钮——任何时候都能补沉淀
- **信息层级**：右侧抬头固定议题、阶段与停止/返回；其后依次为参会者状态、主持调度、会后结论、讨论记录、过程审计
- **因果时间线**：回应标签可定位原发言并高亮；回复深度只做有限缩进，窄屏最多两级，避免挤压正文
- **专家状态**：参会者轨道明确等待、排队、思考、取证、发言、完成；当前活动同步到抬头和主持状态
- **依据透明度**：依据默认收起；匹配到当前项目文档时可直接打开，未声明依据与外部背景材料分别标识
- **完成态**：共识 / 分歧 / 待验证 / 行动建议优先展示，讨论记录默认折叠；过程审计始终位于末尾且默认收起
- **主持输入**：显式「插话 / 引导新议题」分段控制，支持鼠标、Tab、方向键和 Enter，不解析正文前缀

## 6. Token 成本控制

- 专家 `maxIterations = 6`（低于主 Agent 默认 10）；专家上下文 = persona + 简报 + 快照，天然小。
- 单条发言建议简洁（500 字为软建议），正式提交与兜底回答均保留全文，不按 2000 字符拒绝或截断；超过 2000 字符时界面默认折叠，可展开全文。专家简报对长发言使用首尾摘录并标注消息 ID，6000 字符快照预算与全文存储分离；专家通过 read_context_history 读取本次执行开始前的会议原文，同轮共享冻结快照，不跨会议读取；材料截断 4000 字符；专家发言异常保护上限为 96 条，不限制存储历史；主持人插话不再删除早期发言。实时模式计划运行数为“人数 × 轮次”，并由主持调度继续执行深度、重复和预算停止。
- session 累计子 Agent token 估算（`totalTokens`），圆桌返回值附消耗提示；主 Agent system prompt 明确"圆桌约数万 token，仅重大决策使用"。
- 主 Agent 自己的 token_warning 阈值只统计主循环（子 Agent 消耗通过工具结果告知）。

## 7. 文件清单

| 文件                                                                                     | 职责                                                                                                          |
| :--------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `src/agents/team/session.ts`                                                             | TeamSession 内存管理、讨论板、快照渲染、事件广播、finalize/cancel                                             |
| `src/agents/team/experts.ts`                                                             | 专家枚举（role: agent 技能）、persona/花名册、formatModelInventory 可用模型清单                               |
| `src/agents/team/player-personas.ts`                                                     | 模拟玩家画像注册表（hardcore/casual/f2p/social/competitor/analyst/story/collector，第一人称 profile）         |
| `src/agents/team/minutes.ts`                                                             | 圆桌会议纪要提取（LLM + Zod）与文本/Markdown 渲染                                                             |
| `src/agents/team/convergence.ts`                                                         | 收敛检测纯函数（bigram 相似度，全员复读提前结束）                                                             |
| `src/agents/builtin-tools/agent-team.ts`                                                 | spawn_agent / run_roundtable / simulate_players / post_message 工具 + 共享多轮编排 + 专家/玩家子 Agent runner |
| `src/prompts/expert-spawn-prompt.md` / `player-sim-prompt.md` / `team-minutes-prompt.md` | 专家 system 模板 / 玩家试玩模板 / 纪要提取提示词                                                              |
| `src/agents/tools.ts`                                                                    | SUB_AGENT_TOOLS 分组、AgentContext 扩展（isSubAgent/teamSessionId/teamAgent/signal）、权限闸                  |
| `src/agents/agent.ts`                                                                    | effectiveAllowedTools 的 isSubAgent 分支                                                                      |
| `src/main/db.ts`                                                                         | messages.agent_meta 列 + 旧库迁移                                                                             |
| `src/main/services/conversation.ts` / `src/main/ipc/chat-shared.ts`                      | addMessage agentMeta 透传                                                                                     |
| `src/main/ipc/chat.ts`                                                                   | 上下文注入 signal、finalize/cancel 收口、chat:history 回放 zip                                                |
| `src/main/ipc/chat-context.ts`                                                           | SYSTEM_PROMPT 多智能体协作章节 + 可派发专家花名册 + 专家派发可用模型清单动态注入                              |
| `src/main/ipc/skill.ts`                                                                  | `skill:listExperts` 通道；`skill:create`/`skill:update` 支持 role/icon（专家库 UI 写入路径）                  |
| `src/main/preload.ts`                                                                    | `onTeamUpdate` + `skill.listExperts`                                                                          |
| `src/renderer/chat.js`                                                                   | teamPanels 状态 + onTeamUpdate 订阅 + `/roundtable` 命令分支                                                  |
| `src/renderer/roundtable.js`                                                             | 工具栏「圆桌」按钮弹层（模式/模板/专家勾选/轮数/议题/成本确认 → 结构化请求发送）                              |
| `src/renderer/index.html` / `state.js`                                                   | 工具栏按钮与面板容器 + 脚本引入；SLASH_COMMANDS `/roundtable`                                                 |
| `src/renderer/ui.js`                                                                     | 团队面板构建/增量同步/历史回放 + 工具文案 + 占位卡活动状态                                                    |
| `src/renderer/skills.js`                                                                 | 专家徽标/筛选芯片/编辑器专家字段（专家库 UI）                                                                 |
| `src/renderer/styles.css`                                                                | `.team-panel*` / `.team-msg*` / `.team-minutes*`（--color-team-* token）                                      |
| `tests/agent-team.test.ts`                                                               | 多智能体集成用例（见 §8，含事件时序/去重/取消/主持调度/持久化/上限）                                          |
| `tests/skill-loader.test.ts`                                                             | 含 role/icon 写入与取消身份往返（+2 用例）                                                                    |

## 8. 测试（tests/agent-team.test.ts）

集成测试：真实 fs 临时目录（os.tmpdir + 唯一后缀，跨平台铁律）+ 脚本化 LLM（按专家 persona 与轮次路由）+ 真实工具注册表/权限闸/agent.ts ReAct 循环，`vi.mock` 捕获 chat:team-update 事件。

- 专家注册：role 过滤、icon 兜底、非法目录跳过、花名册格式
- 权限：分组归属、post_message 主 Agent 不可见、ask 模式拦截、递归防护两层
- spawn_agent：报告返回 + 自动上板、专家不存在、abort 取消语义、post_message 去重
- post_message：署名入板 + 事件、回应/证据元数据、同 turn 重复抑制、同层不同 turn 可独立发言、无讨论板报错
- run_roundtable：轮次模式快照；live 发言落板即回应、主持动作、反方验证、重复传播停止、取消级联、深度与成本上限；单专家失败不炸全场、参数校验
- session 生命周期：finalize/cancel、空 session 不持久化、快照截断、发言上限

## 9. 演进路线（未实现部分）

多智能体系统的当前形态不是终点（2026-09-01 评审确立的演进优先级，阶段①②③④⑤⑥ 及配套项均已落地）：

- 专家可写模式（Edit 下直接创建文档 + 写入仲裁）
