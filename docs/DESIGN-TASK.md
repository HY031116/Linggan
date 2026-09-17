# 设计任务系统架构（Design Task System）

> 决策日期：2026-09-08
> 状态：M1-M4 已落地（2026-09-09，tsc / lint / 55 文件 1009 测试全绿）；M5 暂缓，等 M3 实际使用稳定后收编
> 关联：[DESIGN-BREAKDOWN.md](DESIGN-BREAKDOWN.md)（design-framework 复用）、[MULTI-AGENT.md](MULTI-AGENT.md)（圆桌编排经验复用）、[MEMORY.md](MEMORY.md)（裁决沉淀闭环）、[ARCHITECTURE.md](ARCHITECTURE.md) Phase 1 演进

## 1. 问题定义

### 1.1 现状局限

产品定位为"真正可以帮用户进行游戏设计、游戏创作和撰写 GDD 的助手"。对照该定位，当前 Agent（除圆桌外）的能力边界：

| 现状 | 局限 |
|---|---|
| 上下文推送式注入（约束/记忆/Skills 框架预注入） | 上下文决策权在框架不在 Agent，设计任务的动态上下文永远猜不准 |
| maxIterations=10 | 只够"读 2 篇 + 改 1 篇 + 自检一次"，撑不起"通读全项目 → 交叉对比 → 定位矛盾 → 改多篇 → 复检"级任务 |
| 无任务分解层 | "帮我设计战斗系统"这类深任务无承接容器，Agent 只能浅层回应 |
| 验证工具全被动（check_consistency / analyze_coverage 等待 Agent 主动调） | 等价于"祈祷式 prompt"，无强制反馈回路 |
| gdd-generator 单次 LLM 调用生成整篇（max_tokens=8000） | 2-5 万字的标准 GDD 单次生成必然每章浅尝辄止，天花板即单次生成能力上限 |
| GDD 流程绕过 ReAct 循环（框架级特殊路径） | 本身即对"纯 ReAct 撑不起深任务"的默认；但该路径未泛化，其他设计任务无此待遇 |

**例外印证规律**：圆桌是全项目唯一框架级编排 > 纯 ReAct 的设计（轮次循环/快照注入/收敛检测在 handler 内确定性执行，LLM 只做"发言"最小决策单元）。项目里所有强的设计（圆桌、GDD 生成流程、B1 目录注入）都是框架编排，所有平庸的部分都是裸 ReAct——本系统将框架编排泛化为任务承接的通用机制。

### 1.2 核心目标

**从"带工具的对话系统"升级为"设计任务的承接者"**：Agent 能承接"帮我设计这个游戏的战斗系统"级别的任务，自主拉取上下文、按领域骨架分阶段填充、每步写后验证、非阻塞累积未决问题，最终交付经得起推敲的设计文档 + 覆盖度报告 + 未决问题清单。

### 1.3 反直觉洞察

**洞察 1：任务结构是同构的**。Coding agent 的环境红利（运行时真值）在 GDD 领域追不上，但任务结构同构："改战斗数值 → 经济系统崩了" ≈ "改函数签名 → 调用方挂了"。游戏设计是深度耦合的多文件任务，恰好是 coding agent 架构模式（拉取式上下文/任务分解/写后验证）的对口区，不是勉强套用。

**洞察 2：GDD 领域的"测试金字塔"已齐，只差串联**。check_consistency ≈ 类型检查、check_terminology ≈ lint、analyze_coverage ≈ 测试覆盖率、圆桌 ≈ code review——四个真值源全是被动工具。本系统核心不是新建验证能力，而是把它们织进写流程形成强制反馈。

**洞察 3：项目已摸索出正确范式，只是散落各处未升格**。圆桌（轮次框架 + LLM 发言 + 用户插话/纪要）、breakdown_game（维度骨架 + LLM 填充 + 用户校准三态标注）、KeySettings（结构池 + LLM 候选 + 用户审核）共享同一模式：**框架定结构（确定性）→ LLM 填内容（生成）→ 用户裁决（校准）**。本系统将该范式从单点功能升格为任务承接的通用流程。

---

## 2. 四象限认知映射

### ✅ 已知已知（确定性事实）

- design-framework.yaml 的 6 维度排列（core_gameplay → systems → economy_numbers → content_narrative → monetization → technical）本身就是依赖链，天然阶段序
- key_questions 带 must_answer 标记 + parseDesignCoverage 可判定回答与否 = 现成的阶段验收标准
- scanExactConflicts（数值硬冲突）与 parseDesignCoverage（覆盖度解析）均为零 LLM 成本本地计算，可无条件挂写后钩子
- 圆桌 runMeetingRounds 已验证"确定性编排 + LLM 最小决策单元"模式（轮次循环/快照注入/收敛检测/插话加时）
- B1 自适应（>4000 字只注入目录 + use_skill 按需读）已验证拉取式上下文在 Skills 域可行
- doc_summaries 表已有（拉取化发现层的数据源现成）；get_document 已有分页（max 20000 字/页）
- 前缀缓存三层结构（稳定 system + 追加式历史 + 易变尾块，2026-09-02 改造）为长任务成本控制提供基础
- KeySettings 已验证"LLM 候选 → 用户审核 → 入库沉淀"模式，可复用为裁决沉淀通道

### ❓ 已知未知（探索缺口）

- 骨架裁剪精度：增量任务（"设计战斗系统"）的主维度/牵连维度判断（doc_sections 匹配 + Agent 判断）准确率
- 30+ 轮骨架会话的前缀缓存实际命中率（阶段摘要固化策略的 token 收益需实测）
- openQuestions 产生频率与质量（过低 = 骨架没起作用；过高 = 决策疲劳）
- 设计任务与普通对话的用户切换心智（何时触发任务模式、如何在任务中闲聊）

### ⚠️ 未知熟知（已识别的隐性假设）

1. **假设"需要通用 plan/todo 机制"** → 已爆破：设计任务的分解结构是领域知识，design-framework 已承载（维度 + 必答问题 + 品类扩展）。框架定结构优于 LLM 自由规划——LLM 自由规划会缩水（跳过不想做的维度），且每次从零规划浪费领域沉淀。
2. **假设"设计分叉应立即问用户"** → 已爆破：阻塞式问答把长任务切碎成碎片对话。非阻塞（产出带 [待定] 标注方案继续 + 收尾交付 openQuestions 清单）更符合交付物思维——"哪些决策待定"本身就是设计状态的诚实呈现。**例外**：与 KeySettings 直接矛盾的硬约束冲突必须阻塞（那是硬伤不是分叉）。
3. **假设"任务状态挂 agent_meta（学圆桌）"** → 已爆破：圆桌讨论随对话走是对的（一次性推演）；设计任务是核心资产，跨会话续作（今天设计一半明天继续）是核心场景，agent_meta 绑死单对话，续作时状态重建成本高于重来。一步到位独立表。
4. **假设"验证靠 Agent 想起来调工具"** → 已爆破：被动工具 = 没有反馈回路。写后钩子 + tool result 回喂（warnings 字段）才让 Agent 被迫面对自己的产出缺口。
5. **假设"maxIterations 提高就够了"** → 已爆破：循环深度没有任务容器配套就是空转——10 轮变 20 轮，Agent 依然没有"我在执行一个多阶段任务"的自觉。迭代深度必须与任务骨架配套交付。
6. **假设"gdd-generator 独立路径需保留"** → 已爆破（长期）：单次 8000 token 生成是天花板本身。M5 收编为"整本 GDD"预设任务，单次生成路径退役。过渡期并存（骨架先接增量任务，避开整本生成的模板复杂度）。

### 🚀 未知未知（颠覆性盲区）

- **用户实际高频场景可能是"改"而非"设计"**：增量任务假设成立的前提是用户日常在迭代既有设计而非从零设计新系统。若实测相反，骨架生成（用户过目裁剪）环节权重需上调。兜底：M3 前用 M1/M2 的使用数据验证。
- **骨架阶段摘要固化导致上下文失真**：已完成阶段压缩为摘要进稳定 system，可能丢失后续阶段需要的细节（如 S1 的某个机制细节 S3 填数值时才需要）。兜底：拉取化已就位，Agent 可随时 get_document 重读原文；摘要只是导航不是唯一来源。
- **多任务并发资源竞争**：用户同时开两个设计任务（或任务中夹普通对话）的 ConversationState/DB 写竞争。兜底：M3 单任务串行先行，并发在 M4 后评估。

---

## 3. 架构核心决策

### 决策 1：执行模型 = C 分层编排

**推导链**：
- 事实 1：A（框架全编排，圆桌式逐维度调 Agent）可控可算成本，但维度间依赖（数值依赖核心玩法先定）需预定义死顺序，僵硬
- 事实 2：B（agent 自主 todo 式）灵活但 LLM 会缩水（跳过不想做的维度）
- 事实 3：圆桌"轮次框架 + 发言自由"与 GDD 引导式阶段推进已验证折中模式的可靠性
- 事实 4：design-framework 维度天然有层级（core_gameplay 最上游），分层不是外加约束而是领域结构映射
- 结论：**框架强制阶段顺序（先全局后局部），阶段内 Agent 自主**

### 决策 2：设计分叉 = 非阻塞为主，硬约束冲突阻塞

- 软分叉（如"基础血量未定义"）：产出带 `[待定]` 标注的方案继续推进，记入 design_questions，收尾交付清单
- 硬伤（与 KeySettings 已审核数值直接矛盾）：阻塞并报告，那是错误不是待决策
- `[待定]` 是 breakdown_game `[事实/推断/未知]` 三态标注在正向设计里的镜像

### 决策 3：存储 = 独立表，任务与对话解绑

- design_tasks + design_questions 两张表（见 §5）
- conversation_id 只作弱引用（last_conversation_id，无 FK），续作在新对话 resume_task(task_id)，从表重建骨架与进度，不依赖历史消息回放
- abort 不删产出（区别于 gdd-generator 失败路径的 deleteDocument 清理）：设计任务是增量的，半成品有价值，状态标 paused

### 决策 4：写后验证钩子只跑零 LLM 成本本地校验

- 自动跑：scanExactConflicts（数值硬冲突）+ parseDesignCoverage（覆盖度解析），挂 create/update_document 的 tool result 以 warnings 字段回喂
- 不自动跑：check_terminology（需 LLM 判断同义）、深度一致性分析——保持 Agent 主动调用，否则 token 成本失控
- 回喂走 tool result 扩展而非虚拟消息：tool result 本来就是 Agent 必读通道，不引入新消息类型，前缀缓存结构不受影响

### 决策 5：上下文拉取化只做文档域"发现层"

- 区分两个用途：**软约束注入**（doc_summaries 现有注入，防跑偏，保留不动）与**导航发现**（新增轻量目录：标题 + 字数 + 更新时间 + 一行摘要 + doc_id）
- Agent 发现目标后自主 get_document 细读（分页已有）
- 记忆域不动（≤1500 字上限，推送成本可控）；Skills 域已完成（B1）

### 决策 6：骨架引用 id 而非拷贝文本

design-framework.yaml 从"评审标准"首次升级为"生产模板"。骨架中 dimension_ids / question_ids 引用框架条目 id，不拷贝问题文本——框架更新后任务不漂移，覆盖率解析与任务骨架共用同一套 id 语义。

---

## 4. 目标态：设计任务生命周期

```
用户下任务
  → 骨架生成（按 design-framework 裁剪：主维度 + 牵连维度 + 品类扩展）
  → [用户过目/编辑骨架]                          ← 裁决点 1
  → 分阶段填充（框架推进 S1→S5，阶段内 Agent 自主）
       ├─ 拉取上下文（文档目录发现 → get_document 细读）
       ├─ 产出内容 → 写入文档
       └─ 写后验证（本地校验 warnings 回喂，缺口驱动下一步） ← 反馈回路
  → 软分叉 → [待定] 标注 + design_questions（非阻塞）
  → 硬约束冲突 → 阻塞报告                          ← 裁决点 2（唯一阻塞点）
  → S5 交叉验证（一致性 + 覆盖度 diff + openQuestions 汇总）
  → 交付：文档 + 覆盖度报告 + 未决问题清单
  → [用户逐项裁决 openQuestions → 沉淀 KeySettings/memory] ← 裁决点 3
```

三个组件角色：**拉取化是眼睛，验证钩子是反射弧，任务骨架是工作记忆**。三者正交——验证钩子与拉取化是基础设施层（互不依赖），任务骨架是编排层（依赖前两者）。

---

## 5. 数据模型

```sql
-- 设计任务主表
design_tasks (
  id                    TEXT PRIMARY KEY,   -- 前缀 task_
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  goal                  TEXT NOT NULL,      -- 任务目标原文
  genre                 TEXT,               -- 激活的品类扩展（roguelike/mmo/card/strategy/casual）
  status                TEXT NOT NULL,      -- draft / running / paused / done / aborted
  skeleton              TEXT NOT NULL,      -- JSON: [{stage, dimension_ids[], question_ids[], status}]
  current_stage         INTEGER NOT NULL DEFAULT 0,
  target_doc_ids        TEXT NOT NULL,      -- JSON: 产出文档 id 数组（新建或改既有，支持多个）
  last_conversation_id  TEXT,               -- 弱引用（无 FK），跨会话续作回跳锚点
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
)

-- 未决设计问题表（openQuestions）
design_questions (
  id                  TEXT PRIMARY KEY,     -- 前缀 q_
  task_id             TEXT NOT NULL REFERENCES design_tasks(id) ON DELETE CASCADE,
  project_id          TEXT NOT NULL,        -- 冗余：支持项目级未决问题聚合视图
  question            TEXT NOT NULL,
  context             TEXT,                 -- 产生背景与选项分析
  options             TEXT,                 -- JSON: 可选项
  status              TEXT NOT NULL,        -- open / resolved / dismissed / superseded
  resolution          TEXT,                 -- 决议内容
  resolution_target   TEXT,                 -- key_setting / memory / none（裁决沉淀去向）
  source_stage        INTEGER,              -- 产生阶段
  created_at          TEXT NOT NULL,
  resolved_at         TEXT
)
```

设计意图：

- **任务与对话解绑**：续作不依赖消息回放，从表重建状态；对话删除不影响任务
- **openQuestions 独立表而非 JSON 挂任务**：它是用户裁决的主要交互对象（独立 UI 清单 + 逐项裁决），且项目级聚合（多任务未决问题合并视图）需要独立查询能力
- **维度状态内嵌 skeleton JSON**：维度数量有限（十几个），不过度规范化

---

## 6. 阶段映射（骨架 = 框架裁剪，非发明）

| 阶段 | 维度 | 性质 | 验收 |
|---|---|---|---|
| S1 定核心 | core_gameplay（含 unique_hook 灵魂问题） | 全局决策，用户参与度最高 | must_answer 全答 |
| S2 搭系统 | systems | 结构设计 | must_answer 全答 |
| S3 填数值 | economy_numbers | 依赖 S1/S2 的下游 | must_answer 全答 |
| S4 外围收束 | content_narrative + monetization + technical | 相对独立 | must_answer 全答 |
| S5 交叉验证 | 纯验证阶段，不产内容 | 一致性 + 覆盖度 diff + openQuestions 汇总 | 无冲突 + 清单完整 |

**增量任务裁剪**："设计战斗系统" → 主维度 systems（doc_sections 匹配"战斗系统"）+ Agent 判断牵连维度（economy_numbers，战斗数值）→ 生成裁剪后骨架 → 用户过目确认。整本 GDD = 全维度骨架（M5 后 gdd-generator 成为该预设）。

---

## 7. openQuestions 状态机与裁决沉淀闭环

```
open ──用户裁决──→ resolved（决议写入 resolution）
 │                     └─→ 数值类一键转 KeySettings / 方向类转 memory
 ├──用户说不用管──→ dismissed
 └──后续阶段覆盖──→ superseded
```

裁决不只是清空待办：**用户做的每个设计决策沉淀进现有约束池**——数值类（血量=150）→ KeySettings（硬约束），方向类（战斗用回合制）→ agent_memories（软背景），下个任务自动受益。复用 KeySettings 已验证的"LLM 候选 → 用户审核 → 入库"模式为"LLM 提问 → 用户裁决 → 决策入库"。

---

## 8. 前缀缓存纪律（骨架会话硬约束）

骨架会话 30+ 轮，每轮消息序列必须延续三层结构：

| 层 | 内容 | 纪律 |
|---|---|---|
| 稳定 system | 基础提示词 + 骨架定义 + **已完成阶段的产出摘要** | 阶段完成后其产出压缩为摘要固化，之后逐字节不变 |
| 追加式历史 | 进行中阶段的 assistant/tool 消息 | 只追加不回写 |
| 易变尾块 | 当前问题、相关文档目录、每轮变化内容 | 不回写 conv.messages |

这是 token 成本生命线：不守纪律，30 轮 × 全量上下文会把任务成本推到不可用。骨架产出细节被摘要固化后若需重访，Agent 经拉取化通道 get_document 重读原文——摘要是导航不是唯一来源。

---

## 9. 与现有系统的关系

| 现有系统 | 关系 |
|---|---|
| gdd-generator | 过渡期并存；M5 收编为"整本 GDD"预设任务，单次生成路径退役。其"生成后一致性兜底 + KeySettings 异步提取"被验证的孤岛能力，恰好焊接进任务骨架的 S5 |
| 圆桌 | 编排经验复用（runMeetingRounds 的确定性轮次循环 → 任务骨架的阶段推进）；远期可成为任务收尾的自动评审步骤（设计任务 S5 后触发圆桌评审，分歧进 openQuestions） |
| KeySettings / Memory | openQuestions 裁决沉淀的去向（见 §7） |
| design-framework.yaml | 从评审标准升级为生产模板（决策 6）；coverage 面板与任务骨架共用 id 语义 |
| maxIterations | 10 → 20+，与任务骨架配套交付（单独提高无意义，见 §2 假设 5） |

---

## 10. 里程碑

| 里程碑 | 内容 | 依赖 |
|---|---|---|
| M1 验证钩子 | scanExactConflicts + parseDesignCoverage 挂写工具 result warnings 回喂；maxIterations → 20 | 无（正交，日常 Edit 模式立刻受益） |
| M2 拉取化 | 文档导航目录（轻量发现层）注入，Agent 按需 get_document | 无（与 M1 正交，可并行） |
| M3 任务骨架 | 两张表 + 骨架生成（用户过目裁剪）+ S1-S5 编排器（复用圆桌编排模式） | M1 + M2 |
| M4 续作与裁决 | resume_task 机制 + openQuestions 面板 + 裁决沉淀（→ KeySettings/memory） | M3 |
| M5 收编 | gdd-generator 迁移为"整本 GDD"预设任务，单次生成路径退役 | M3 稳定后 |

**开工闸门**：M3 动工前需用户确认本设计文档（本文件即该确认对象）；M1/M2 不依赖任务骨架，确认后即可先行。


## 2026-09-18：明确入口与草稿恢复

任务抽屉增加“新建设计任务”：输入目标、选择范围，直接通过 IPC 创建草稿；不依赖模型自动选择工具。草稿卡展示阶段安排，点击“确认骨架并开始”后原子确认并绑定当前对话，再发送执行请求（保留输入框草稿）。已确认任务可“继续执行”。Ask 或对话权限未就绪时不允许创建/启动；主进程校验真实对话归属与 Edit 权限，确认/续作不覆盖当前对话的其他运行任务。

列表和未决问题读取失败显示错误与重新加载按钮，不能伪装为空列表；忽略过期和跨项目请求结果。当前对话及未绑定草稿恢复进上下文，主提示词规定完整系统设计优先创建任务、简单讨论和局部改动直接处理。/gdd 保留快速生成路径。

回归覆盖：design-task-ipc.test.ts（真实 DB 创建→列表→确认→上下文、权限与重复启动）、design-task-ui.test.ts（交互与竞态）、chat-context.test.ts（草稿恢复）。对话表达评估见 DIALOGUE-STYLE-EVAL.md。
