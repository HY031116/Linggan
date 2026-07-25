# 长期记忆系统架构（Agent Memory System）

> 决策日期：2026-07-25
> 状态：已落地，全链路验证通过（504 tests + tsc + lint + build）
> 关联：[ARCHITECTURE.md §9](ARCHITECTURE.md) Phase 1 演进；与 [KeySettings](../src/services/key-settings.ts) 硬约束、[doc_summaries](../src/services/doc-summary.ts) 软摘要构成三层 prompt 注入体系

## 1. 问题定义

### 1.1 现状局限

Agent 在长期记忆系统落地前的能力边界：

| 现有能力 | 局限 |
|---|---|
| ConversationState 内存态保留对话上下文 | 跨会话失忆，每次新对话从零开始 |
| KeySettings 提取项目硬约束数值 | 只覆盖"数值"，无法记住"方向"（如"战斗采用回合制"） |
| doc_summaries 文档摘要缓存 | 只摘要当前文档，无法跨文档/跨项目累积用户偏好 |
| RAG 向量检索（doc_chunks） | 只检索文档片段，无法检索"用户曾经的决定"或"历史教训" |
| Skills 可复用 prompt 模板 | 用户手动维护，Agent 不会自动从对话中学习 |

### 1.2 核心目标

**让 Agent 跨会话累积用户偏好、设计决策、历史教训、项目脉络，并在合适时机召回注入上下文**，使 Agent 越用越懂用户，而非每次对话都像第一次见面。

### 1.3 反直觉洞察

主策划真正的痛点不是"Agent 记不住我说过什么"，而是**"Agent 记住了一堆无关紧要的细节，反而干扰了核心决策"**。记忆的质量 > 记忆的数量。

因此本系统的核心价值不是"全量记忆"，而是**分层记忆 + 主动召回 + 用户审核**——只有用户确认过的记忆才能进入 prompt 注入，且只注入与当前任务相关的记忆。

第二个反直觉点：**记忆不是约束**。KeySettings 是"必须原样使用"的硬约束（数值一致性），Memory 是"参考背景"的软背景（影响风格/方向）。混淆这两者会导致 Agent 把用户偏好当成数值约束，反而限制生成。

---

## 2. 四象限认知映射

### ✅ 已知已知（确定性事实）

- KeySettings 已建立 `verified_by_user` + LLM 提取候选 + 用户审核入库 的可信度模式，可复用
- doc_summaries 已建立"软约束"prompt 注入模式（标注"参考"而非"必须"），可复用
- chat-context.ts 已有动态拼接 system prompt 的能力（buildConstraintsContext 等）
- IPC + Zod 校验 + preload 具名 API 的安全模式已是项目标准
- SQLite + 外键级联 + 500ms 防抖写入已是项目标准

### ❓ 已知未知（探索缺口）

- 召回反馈信号（use_count + last_used_at）是否真的能改善排序——需真实场景长周期验证
- LLM 从对话提取记忆候选的精度（`extractMemoriesFromConversation`）——可能提取出无价值内容
- 三层召回优先级的权重是否合理——当前是固定顺序，未做加权
- 记忆过时清理策略——当前无 TTL，依赖用户手动删除

### ⚠️ 未知熟知（已识别的隐性假设）

1. **假设"Agent 能自评重要性"** → 已爆破：Agent 倾向高估自己说的话的重要性。强制 Agent 保存默认 importance=3，用户手动新增默认 4。
2. **假设"记忆越多越智能"** → 已爆破：记忆池污染会导致召回噪声放大。强制 Agent 保存为候选（verified_by_user=0），用户审核后才进入硬召回池；单对话 save_memory 上限 5 次。
3. **假设"preference 应该按项目存"** → 已爆破：用户偏好（如"喜欢简洁文档"）天然跨项目。强制 preference 类型 project_id=NULL，在服务层 + 工具层 + IPC 层三重保障。
4. **假设"记忆和文档摘要是一回事"** → 已爆破：doc_summaries 是文档的客观摘要（可被 check_consistency 校验），Memory 是用户的主观偏好/决策（不可校验）。混淆会导致 Agent 把偏好当事实校验，产生误报。
5. **假设"Agent 应该自动提取记忆"** → 已爆破：自动提取会污染记忆池（LLM 会把每次对话都"提取"出点什么）。改为 Agent 主动 save_memory（场景化判断）+ 用户主动 memory:extract（明确意图）双通道。

### 🚀 未知未知（颠覆性盲区）

- **记忆池污染攻击**：恶意/低质量对话诱导 Agent 保存大量错误记忆。兜底：单对话上限 5 次 + 用户审核门 + 用户可删除。
- **记忆过时未清理**：用户偏好已变但旧记忆仍在召回。兜底：用户手动删除 + 编辑后自动标记已确认（用户经手即信任最新值）+ 召回时按 last_used_at DESC 排序（旧的逐渐沉底）。
- **记忆与文档内容冲突**：用户记忆说"战斗用回合制"，但文档已改为"实时动作"。兜底：Memory 是软背景不参与冲突检测，硬约束交给 KeySettings；Agent 看到 prompt 中"参考背景"标注会自行判断。
- **召回 token 占用过高**：记忆过多挤占 context_window。兜底：MAX_MEMORY_CONTEXT_CHARS=1500 硬截断；超限按优先级跳过并提示"另有 N 条未列出"。

---

## 3. 架构核心决策

### 决策 1：Memory 是软背景，与 KeySettings 硬约束严格分界

**推导链**：
- 事实1：KeySettings 已落地，注入 prompt 时标注"必须原样使用"，可被 check_consistency 校验
- 事实2：用户偏好/设计决策不是数值，无法被 check_consistency 校验（"喜欢简洁文档"没有对错）
- 事实3：混淆硬约束与软背景会导致 Agent 把偏好当约束，限制生成空间
- 结论：**Memory 是软背景，注入 prompt 时标注"参考背景，非硬约束"，不参与冲突检测**

**实现**：
- [memory.ts:buildMemoryContext](../src/services/memory.ts) 输出含 `## 用户记忆与项目背景（参考背景，非硬约束）` 标题
- [check_consistency](../src/agents/builtin-tools.ts) 只扫描 KeySettings 的 `scanExactConflicts`，不读 agent_memories
- chat-context.ts 中两者独立注入，互不依赖

**为什么可靠**：边界清晰，职责单一。KeySettings 管"数值一致性"，Memory 管"风格延续性"，各司其职。

**反直觉**：很多人会想"把所有用户信息都塞进 Agent 上下文让它更懂用户"。但混在一起会让 Agent 困惑哪些是必须遵守的、哪些是参考。分层比堆量更重要。

### 决策 2：4 类记忆（preference / design_decision / lesson / project_arc），preference 强制跨项目

**推导链**：
- 事实1：GDD 领域的用户信息天然分四类：偏好（跨项目）、决策（项目级）、教训（项目级或跨项目）、脉络（项目级）
- 事实2：用户偏好（"喜欢简洁文档"）与项目无关，按项目存储会导致重复
- 事实3：设计决策（"战斗采用回合制"）与项目强绑定，跨项目无意义
- 结论：**4 类记忆 + preference 强制 project_id=NULL**

**实现**：
- DB 表 `agent_memories.type` CHECK 约束 4 个枚举值
- [memory.ts:createMemory](../src/services/memory.ts#L242-L244) 服务层强制 `input.type === 'preference' ? null : input.projectId`
- [builtin-tools.ts:save_memory](../src/agents/builtin-tools.ts#L1584) 工具层冗余保障
- [ipc/memory.ts:memory:create](../src/main/ipc/memory.ts#L123) IPC 层第三重保障

**为什么可靠**：领域规则在服务层强制，所有调用点（Agent 工具 / IPC / 未来扩展）无需重复判断。三层冗余防单点失效。

**反直觉**：很多人会想"让用户选择是否跨项目"。但 preference 天然跨项目，让用户选反而增加心智负担。强制规则比配置选项更可靠。

### 决策 3：三层召回优先级（项目决策 > 跨项目偏好 > 项目教训）

**推导链**：
- 事实1：GDD 场景下，当前项目的设计决策直接影响生成内容（"战斗采用回合制" → 战斗系统 GDD 必须按回合制写）
- 事实2：用户偏好影响生成风格但不决定方向（"喜欢简洁文档" → 篇幅短，但战斗系统还是回合制）
- 事实3：历史教训是负面清单（"上次用了实时战斗导致平衡崩盘" → 避免重蹈覆辙）
- 结论：**召回顺序：项目 design_decision + project_arc → 跨项目 preference → 项目 lesson**

**实现**：
- [memory.ts:buildMemoryContext](../src/services/memory.ts#L446-L464) 三次调用 recallMemories，分别取三类
- 总字数上限 MAX_MEMORY_CONTEXT_CHARS=1500，超限按优先级跳过
- 排序：importance DESC, last_used_at DESC, use_count DESC

**为什么可靠**：匹配 GDD 实际工作流——主策划在写战斗系统 GDD 时，最需要的是"这个项目战斗用回合制"（项目决策），其次是"我喜欢简洁文档"（偏好），最后是"上次实时战斗崩盘"（教训）。

**反直觉**：很多人会想"按 importance 全局排序就够了"。但 importance=5 的偏好不应盖过 importance=3 的项目决策。分层比单一权重更准确。

### 决策 4：Agent 保存为候选 + 用户审核（verified_by_user 双态）

**推导链**：
- 事实1：Agent（LLM）会高估自己说的话的重要性，且可能保存无价值内容
- 事实2：用户手动新增的记忆天然可信（用户主动行为）
- 事实3：未审核的记忆直接注入 prompt 会污染生成
- 结论：**Agent save_memory 默认 verified_by_user=0（候选），用户 memory:create 默认 verified_by_user=1（已确认）；recallMemories 默认 includeUnverified=false**

**实现**：
- [builtin-tools.ts:save_memory](../src/agents/builtin-tools.ts#L1601) handler 固定 `verifiedByUser: false`
- [ipc/memory.ts:memory:create](../src/main/ipc/memory.ts#L129) 固定 `verifiedByUser: true`
- [memory.ts:recallMemories](../src/services/memory.ts#L388) 默认 `includeUnverified = false`
- 用户在记忆面板 verify / edit / delete 候选

**为什么可靠**：复用 KeySettings 已验证的可信度模式，用户对记忆池有完全掌控。Agent 不会偷偷注入未审核内容。

**反直觉**：很多人会想"让 Agent 自动学习就是自动保存自动注入"。但无人审核的自动学习 = 记忆池污染 = 召回噪声放大 = Agent 越用越蠢。用户审核门是质量保障。

### 决策 5：防滥用——单对话 save_memory 上限 5 次

**推导链**：
- 事实1：Agent 在一轮对话中可能多次调用 save_memory（每次觉得"这个值得记"就保存）
- 事实2：单对话保存过多记忆会快速污染记忆池
- 事实3：跨对话的累积才有意义，单对话的密集保存通常是 Agent 误判
- 结论：**MAX_SAVE_PER_CONVERSATION=5，基于 source_conversation_id 持久化计数**

**实现**：
- [memory.ts:countMemoriesByConversation](../src/services/memory.ts#L115) 查询 DB 计数
- [builtin-tools.ts:save_memory](../src/agents/builtin-tools.ts#L1572) handler 先检查计数，超限返回错误
- 跨重启生效（基于 DB 持久化，非内存态）

**为什么可靠**：硬上限防 LLM 滥用，用户审核门防内容污染，双保险。

**反直觉**：很多人会想"上限太低会漏掉重要信息"。但单对话 5 条已足够覆盖典型场景（1-2 个决策 + 1-2 个偏好 + 1 个教训）。真正重要的信息会在后续对话中重复出现，那时再保存也不迟。

### 决策 6：召回反馈信号（use_count + last_used_at）

**推导链**：
- 事实1：同一项目长期使用后，记忆池会有几十上百条记忆
- 事实2：importance 是用户/Agent 主观评定，可能与实际使用频率脱节
- 事实3：常被召回的记忆应该更靠前（正反馈），从未被召回的记忆应该沉底（负反馈）
- 结论：**每次召回成功后更新 use_count = use_count + 1 和 last_used_at = now**

**实现**：
- [memory.ts:recallMemories](../src/services/memory.ts#L410-L419) 召回后循环 UPDATE
- 排序权重：importance DESC, (last_used_at IS NULL) ASC, last_used_at DESC, use_count DESC

**为什么可靠**：自适应排序，长期使用后召回质量会自然提升。无需复杂 ML 模型，SQL 即可。

**反直觉**：很多人会想"用向量相似度召回"。但用户偏好/决策是短文本（<500字），向量相似度区分度低；且记忆召回是基于"项目+类型"的结构化过滤，不是语义匹配。简单 SQL 排序比向量召回更适合这个场景。

---

## 4. 反事实压力测试

假设上述"未知熟知"全部错误，本系统最惨烈的崩盘方式：

**场景 1：Agent 自评重要性假设错误**
- 假设：Agent 保存的 importance 都是 5（满分）
- 崩盘：所有记忆 importance 相同，排序失效，召回质量退化
- 应急转向：强制 Agent 保存默认 importance=3（已实现）；用户审核时可调整 importance；召回排序有多重权重（importance + last_used_at + use_count），单维度失效不会全崩

**场景 2：记忆池污染假设错误**
- 假设：单对话上限 5 次仍被绕过（Agent 跨多对话持续保存垃圾）
- 崩盘：记忆池被污染，召回注入 prompt 后 Agent 生成质量下降
- 应急转向：用户审核门（verified_by_user=0 不注入）；用户可批量删除；可加 TTL 自动清理（Phase 2）

**场景 3：preference 跨项目假设错误**
- 假设：某些 preference 其实是项目级的（如"这个项目用 Unity，下个项目用 UE"）
- 崩盘：跨项目 preference 注入错误项目，干扰生成
- 应急转向：用户编辑记忆时可改 type（preference → design_decision），编辑后自动标记已确认；召回时 Agent 看到"参考背景"标注会自行判断是否适用当前项目

**场景 4：召回反馈信号假设错误**
- 假设：use_count 更新失败或被篡改
- 崩盘：排序退化，但不会崩盘（importance 仍是主排序键）
- 应急转向：排序权重有多重，单字段失效不影响整体；用户可手动调整 importance

---

## 5. 落地拆解

### 5.1 数据层（[db.ts](../src/main/db.ts)）

```sql
CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  project_id TEXT,                       -- NULL=跨项目（preference）
  type TEXT NOT NULL CHECK(type IN ('preference','design_decision','lesson','project_arc')),
  content TEXT NOT NULL,
  source_conversation_id TEXT,           -- Agent 保存时记录来源对话
  importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  verified_by_user INTEGER NOT NULL DEFAULT 0,  -- 0=候选, 1=用户确认
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',       -- JSON 数组
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);
-- 索引：project_id / type / importance DESC
```

**关键决策**：
- `project_id` 允许 NULL（preference 跨项目），外键级联删除（项目删除→记忆级联清理）
- `verified_by_user` 默认 0（候选），Agent 保存的都需用户审核
- `importance` CHECK 约束 1-5，DB 层兜底（即使代码 bug 也不会写入越界值）
- `tags` 用 JSON 字符串存储，避免额外表

### 5.2 服务层（[memory.ts](../src/services/memory.ts)）

核心函数：

| 函数 | 职责 |
|---|---|
| `createMemory` | 创建记忆（preference 强制 project_id=NULL；importance 截断 1-5；内容截断 500 字） |
| `getMemoryById` / `listMemories` | 查询（支持 projectId=null/字符串/undefined 三态过滤） |
| `updateMemory` | 用户编辑（自动标记 verified_by_user=1） |
| `verifyMemory` / `deleteMemory` | 用户审核通过 / 删除 |
| `recallMemories` | 召回（三层优先级在 buildMemoryContext 编排；单层召回按 importance+last_used_at+use_count 排序） |
| `buildMemoryContext` | 构建 prompt 注入文本（三层召回 + 总字数截断 + "参考背景"标注） |
| `extractMemoriesFromConversation` | LLM 从对话历史提取候选（JSON 容错解析；AbortError 不抛错） |
| `countMemoriesByConversation` | 防滥用计数 |
| `getMemoryStats` | 前端面板统计 |

**关键决策**：
- `recallMemories` 召回后同步 UPDATE use_count（非异步），保证计数准确
- `buildMemoryContext` 三次调用 recallMemories 而非一次复杂 SQL，可读性 > 微优化
- `extractMemoriesFromConversation` JSON 解析容错（兼容 ```json 包裹、裸 JSON、无效 type 过滤）

### 5.3 Agent 工具（[builtin-tools.ts](../src/agents/builtin-tools.ts)）

| 工具 | 权限 | executionMode | 职责 |
|---|---|---|---|
| `recall_memory` | READ_ONLY_TOOLS（Ask/Edit 均可用） | parallel | Agent 检索记忆，支持 type/keyword/limit 过滤 |
| `save_memory` | WRITE_TOOLS（仅 Edit 可用） | parallel | Agent 主动保存候选，单对话上限 5 次 |

**关键决策**：
- `save_memory` 归入 WRITE_TOOLS：保存记忆是写操作，Ask 模式不可用（与项目"Ask 严格只读"原则一致）
- `recall_memory` 归入 READ_ONLY_TOOLS：检索是读操作，Ask 模式也可用（Agent 在 Ask 模式也需要参考用户偏好）
- 两个工具都默认 `executionMode: 'parallel'`（独立操作，无依赖）

### 5.4 IPC + 前端面板（[ipc/memory.ts](../src/main/ipc/memory.ts) + [memory.js](../src/renderer/memory.js)）

**IPC 通道**（9 个）：
- `memory:list` / `memory:stats` / `memory:get` / `memory:create` / `memory:update` / `memory:verify` / `memory:delete` / `memory:recall` / `memory:extract`

**事件推送**（2 个）：
- `memory:extracted`（从对话提取候选完成）
- `memory:changed`（列表变化：create/update/verify/delete/extract）

**前端面板**（[memory.js](../src/renderer/memory.js)）：
- 抽屉式 UI（参考 KeySettings 抽屉模式）
- 列表 + 按类型筛选 + 关键词搜索
- 编辑表单（type/content/importance/tags）
- 候选审核按钮（verify）
- 手动新增（直接已确认）
- 订阅 `memory:extracted` / `memory:changed` 实时刷新

### 5.5 系统 prompt 注入（[chat-context.ts](../src/main/ipc/chat-context.ts)）

```typescript
// 注入长期记忆（用户偏好/设计决策/历史教训/项目脉络）
try {
  const memoryContext = buildMemoryContext(projectId);
  if (memoryContext) {
    contextAdditions += memoryContext;
  }
} catch (error) {
  // 记忆注入失败不阻塞对话，降级为无记忆
  logger.warn({ error, projectId }, '长期记忆注入失败，降级为无记忆');
}
```

**关键决策**：
- try/catch 降级保护——记忆注入失败不阻塞对话（与硬约束注入同样的降级模式）
- 仅在 projectId 存在时注入（无项目时无项目级记忆，跨项目 preference 单独召回但 buildMemoryContext 入口要求 projectId）
- 注入位置在硬约束之后、附件文档之前（硬约束优先级 > 记忆 > 文档）

---

## 6. 不做的事（边界划定）

| 不做 | 原因 |
|---|---|
| 记忆自动 TTL 清理 | 用户偏好可能长期有效；Phase 2 再考虑按 use_count=0 且 last_used_at 过旧自动清理 |
| 向量相似度召回 | 记忆是短文本（<500字），结构化过滤（项目+类型）比语义匹配更准；Phase 2 若记忆量级到千条再考虑 |
| 跨设备同步 | Phase 1 是本地桌面端，所有数据本地存储；Phase 2 团队协作时再考虑 |
| 记忆版本历史 | 记忆是用户编辑的，编辑即覆盖（标记已确认）；无需像文档那样保留 30 个版本 |
| Agent 自动提取记忆（每轮对话结束自动 extractMemoriesFromConversation） | 自动提取会污染记忆池；改为 Agent 主动 save_memory（场景化判断）+ 用户主动 memory:extract（明确意图）双通道 |
| 记忆冲突检测 | Memory 是软背景，不参与 check_consistency；用户偏好可变，无需"冲突"概念 |
| 记忆分享/导入导出 | Phase 1 个人助手；Phase 2 团队协作再考虑 |

---

## 7. 与现有系统的关系

| 系统 | 关系 | 边界 |
|---|---|---|
| **KeySettings** | 同属"prompt 注入体系" | KeySettings=硬约束数值（必须原样使用，可校验）；Memory=软背景（参考，不校验） |
| **doc_summaries** | 同属"软约束"层 | doc_summaries=文档客观摘要（文档级）；Memory=用户主观偏好/决策（跨文档/跨项目） |
| **Skills** | 互补 | Skills=用户显式维护的 prompt 模板；Memory=Agent 隐式累积的上下文背景 |
| **RAG (doc_chunks)** | 互补 | RAG=文档片段语义检索；Memory=用户记忆结构化召回 |
| **ConversationState** | 互补 | ConversationState=单对话内存态；Memory=跨对话持久态 |
| **check_consistency** | 不交互 | check_consistency 只读 KeySettings，不读 agent_memories（Memory 不参与冲突检测） |

**三层 prompt 注入体系**（按优先级）：
1. **硬约束**（KeySettings，"必须原样使用"）→ check_consistency 可校验
2. **软摘要**（doc_summaries，"参考"）→ 文档级客观摘要
3. **软背景**（agent_memories，"参考背景，非硬约束"）→ 用户级主观偏好/决策

---

## 8. 已知局限

| 局限 | 影响 | 缓解 |
|---|---|---|
| 召回反馈信号未长期验证 | use_count 排序效果未知 | importance 仍是主排序键，单维度失效不会全崩 |
| LLM 提取记忆精度未知 | extractMemoriesFromConversation 可能提取无价值内容 | 用户审核门 + 单对话上限 + 用户可删除 |
| 无 TTL 自动清理 | 记忆池可能膨胀 | 用户手动删除；Phase 2 可加按 use_count=0 自动清理 |
| 三层召回固定顺序 | 无法自适应权重 | 当前匹配 GDD 场景；Phase 2 可考虑加权排序 |
| `extractMemoriesFromConversation` 未在对话结束自动触发 | 用户需手动触发提取 | 有意为之（防自动污染）；可在 Phase 2 加"对话结束提示用户提取" |
| buildMemoryContext 三次 recallMemories | 三次 SQL 查询 + 三次 use_count UPDATE | 短期可接受（记忆量级 <1000）；Phase 2 可优化为单 SQL UNION |

---

## 9. 验收标准

| 标准 | 状态 |
|---|---|
| 数据层：agent_memories 表 + 索引 + 外键级联 | ✓ |
| 服务层：CRUD + recallMemories + buildMemoryContext + extractMemoriesFromConversation | ✓ |
| Agent 工具：recall_memory (READ_ONLY) + save_memory (WRITE) | ✓ |
| 权限隔离：save_memory Ask 模式不可调用 | ✓（测试覆盖） |
| 防滥用：单对话上限 5 次 | ✓（测试覆盖） |
| preference 强制跨项目（服务层 + 工具层 + IPC 层三重保障） | ✓（测试覆盖） |
| IPC：9 通道 + Zod 校验 + 2 事件推送 | ✓ |
| 前端面板：抽屉式 + 列表/筛选/编辑/删除/手动新增/候选审核 | ✓ |
| 系统 prompt 注入：try/catch 降级保护 | ✓ |
| 测试：3 文件 69 用例（CRUD/召回/提取/防滥用/工具权限） | ✓ |
| 全链路验证：504 tests + tsc + lint + build 全绿 | ✓ |

---

## 10. 置信度

**整体置信度：85/100**

**扣分项**：
- -10：真实场景长周期验证缺口（召回反馈信号、LLM 提取精度、三层优先级权重都需要真实使用 1-2 周才能验证）
- -5：无 TTL 自动清理（记忆池膨胀风险，但短期可接受）

**加分项**：
- 复用 KeySettings 已验证的可信度模式（verified_by_user + 用户审核门）
- 三层保障防单点失效（preference 强制跨项目在服务层 + 工具层 + IPC 层）
- 降级保护（记忆注入失败不阻塞对话）
- 边界清晰（与 KeySettings/doc_summaries/RAG/Skills 职责不重叠）

**下一步建议**：
1. 真实场景验证（npm run dev，用 3-5 个项目跨 1-2 周使用，观察召回质量与记忆池增长）
2. 若记忆池膨胀过快，加 TTL 自动清理（use_count=0 且 last_used_at 超 30 天）
3. 若 LLM 提取精度不足，优化 [memory-extract-prompt.md](../src/prompts/memory-extract-prompt.md)（加 few-shot 示例）
