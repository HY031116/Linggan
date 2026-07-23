# 设计拆解系统架构（Design Breakdown System）

> 决策日期：2026-07-22
> 状态：架构定稿，待落地
> 关联：[ARCHITECTURE.md §9](ARCHITECTURE.md) Phase 1 演进

## 1. 问题定义

### 1.1 现状局限

当前 GDD 生成链路（[gdd-generator.ts](../src/agents/gdd-generator.ts)）的能力边界：

| 现有能力 | 局限 |
|---|---|
| `processGuideAnswer` 固定 8 步 QA 上限 | 硬编码步数，无完成度度量 |
| LLM 自由生成引导问题 | 无结构保证，可能重复问/遗漏关键维度 |
| QA 拼成字符串喂给生成 | 信息扁平化，维度间关系丢失 |
| 生成后即结束 | 无"哪些维度覆盖了/哪些缺失"的可视化 |

### 1.2 核心目标

**从"文档生成器"升级为"设计拆解引导器"**：Agent 系统性引导用户完整拆解游戏设计，保证维度覆盖完整，并在过程中自检跨维度一致性。

### 1.3 反直觉洞察

主策划真正的痛点不是"写 GDD 慢"，而是**"不知道自己漏了什么"**。完整性 > 速度。

因此本系统的核心价值不是加速生成，而是**保证设计完整性可度量、可视化、可引导**。

---

## 2. 四象限认知映射

### ✅ 已知已知（确定性事实）

- 已有成熟的 document 模型（版本历史 / check_consistency / key_settings 都挂在 document 上）
- GDD 模板已是结构化章节（`## 1. 项目概述` `## 2. 核心玩法` ...）
- standard-gdd 模板含 9 大章节 30+ 三级标题，已是固定基线雏形
- check_consistency 工具已落地，可复用于拆解过程中的跨维度自检
- doc_summaries + key_settings 已分层注入软/硬约束

### ❓ 已知未知（探索缺口）

- 品类扩展规则的覆盖度（roguelike/MMO/三消的核心维度差异如何穷举）
- parseDesignCoverage 对非结构化文档的解析鲁棒性
- Agent 主动提示缺失维度的最佳时机和频率
- 前端覆盖度面板的实时渲染性能

### ⚠️ 未知熟知（已识别的隐性假设）

1. **假设"先树后文档"的树需要独立存储** → 已爆破：独立存储 = 两套数据源 = 同步地狱。树必须是文档的投影。
2. **假设固定基线能覆盖所有品类** → 已爆破：8 个固定维度对 roguelike 和 MMO 适用性差异巨大。基线必须是可扩展骨架。
3. **假设完整性度量不会变成"凑答案"** → 已爆破：硬性 checklist 诱导凑答案。完整度必须是"充分性"而非"存在性"。
4. **假设 agent 能驱动整个拆解过程** → 已爆破：纯 agent 驱动导致用户失去掌控感。Agent 是副驾不是驾驶员。

### 🚀 未知未知（颠覆性盲区）

- **覆盖度度量与主策划心智不符**：度量为 80% 但用户觉得已经够了 → 度量失去意义。兜底：must_answer 清单可标记"不适用"。
- **文档结构化解析被 LLM 输出污染**：LLM 写的 GDD 章节不规整 → 覆盖度视图失效。兜底：模板强制约束 + 降级为"未分类内容"。

---

## 3. 架构核心决策

### 决策 1：设计树是文档的"骨架视图"，不独立存储

**推导链**：
- 事实1：已有成熟的 document 模型（版本历史 / check_consistency / key_settings 都挂在 document 上）
- 事实2：独立 design_tree 表 = 两套数据源，任何文档迭代都需要同步树，同步必然失败
- 事实3：GDD 模板已是 `## 1. 项目概述` `## 2. 核心玩法` 结构化章节
- 结论：**设计树 = 从文档章节结构实时解析出的覆盖度视图**

**实现**：
- 新增 `src/config/design-framework.yaml`（维度骨架定义，agent 读取）
- 新增 `parseDesignCoverage(docContent, framework)` 函数：解析文档章节 → 映射到维度 → 返回覆盖度
- 前端覆盖度面板 = 实时调用此函数渲染，不落库

**为什么可靠**：单一数据源（document），永不脱节。文档改了，覆盖度视图自动更新。

### 决策 2：维度骨架 = 固定基线 + 品类扩展规则

**推导链**：
- 事实1：游戏设计有公认的核心维度（核心玩法 / 系统 / 数值 / 叙事 / 商业化...）
- 事实2：不同品类的关键维度差异巨大（roguelike 重随机性，MMO 重社交经济）
- 事实3：纯 LLM 生成维度无完整性保证
- 结论：**内置一套通用基线（6 维度），每维度配品类扩展规则，agent 按初始描述激活扩展**

**骨架结构**（详见 [design-framework.yaml](../src/config/design-framework.yaml)）：
```yaml
dimensions:
  - id: core_gameplay
    name: 核心玩法
    required: true  # 固定基线，所有品类必有
    key_questions:
      - id: core_loop
        question: 核心循环是什么？
        must_answer: true
    genre_extensions:
      roguelike:
        - id: permadeath
          question: 永久死亡机制如何设计？
          must_answer: true
```

**为什么可靠**：基线保证不漏大项，品类扩展保证贴合，agent 读取此文件作为判断依据——完整性可度量、可解释、可调整。

### 决策 3：Agent 驱动但用户可控——"副驾模式"

**推导链**：
- 事实1：纯 agent 驱动可能让用户失去掌控感
- 事实2：纯线性问答无法跳转，用户体验差
- 事实3：主策划的真实工作模式是"想到哪写到哪，但需要有人提醒漏了什么"
- 结论：**Agent 持续在后台分析覆盖度，主动指出缺失维度+风险，但用户可随时跳转/跳过/直接生成**

**Agent 行为设计**：
- 每次用户输入后，agent 先调 `parseDesignCoverage` 看当前覆盖度
- 若有 must_answer 问题未答 → agent 主动提示"核心玩法维度的'胜负条件'还没明确，是否现在补充？"
- 若用户跳过 → agent 记录"用户主动跳过"，不再追问该问题
- 若用户直接说"生成 GDD" → agent 检查 must_answer 完成度，若 < 60% 给警告但**不阻止**

**为什么可靠**：Agent 是副驾不是审核员。用户始终有最终决定权，但 agent 保证关键信息不被遗漏。

### 决策 4：完整性度量 = 维度覆盖 + 充分性判断

**推导链**：
- 事实1：纯 checklist（有没有字）会诱导凑答案
- 事实2：纯 LLM 自评无客观标准
- 事实3：关键问题清单是客观基线，但"答案是否有设计价值"需要 LLM 判断
- 结论：**两层度量：硬性维度覆盖（客观）+ 软性充分性判断（LLM 评估答案质量）**

**度量输出**：
```
设计覆盖度报告：
├─ 核心玩法 [██████████] 100%  充分
│   ✓ 核心循环：探索→战斗→掉落→回城（充分）
│   ✓ 胜负条件：通关 Boss / 角色死亡（充分）
├─ 数值系统 [██████░░░░] 60%   待深化
│   ✓ 成长曲线：指数曲线（充分）
│   ⚠ 经济平衡：（有内容但过于笼统，建议具体化产出/消耗比）
├─ 叙事    [░░░░░░░░░░] 0%    未开始
└─ 总完整度：53% | must_answer 完成率：5/8
```

**为什么可靠**：硬线保证不漏，软线防凑答案。两者结合既客观又有深度。

---

## 4. 反事实压力测试

假设以上 4 个决策全部错误，最惨烈的崩盘方式及应急转向：

| 崩盘场景 | 应急转向 | 兜底机制 |
|---|---|---|
| 文档结构化解析失败（LLM 写的 GDD 章节不规整） | Agent 生成 GDD 时强制按骨架章节标题输出 | parseDesignCoverage 降级为"未分类内容"，不崩溃 |
| 品类扩展规则不准确（roguelike 扩展问 MMO 的问题） | 品类识别失败时回退到纯基线 | 用户可手动切换品类 |
| Agent 过度提示缺失维度惹烦用户 | 提示频率可配置 | 始终允许"直接生成" |
| 完整度度量与主策划心智不符（80% 但用户觉得够了） | must_answer 清单可标记"不适用" | 完整度只是参考，不阻止任何操作 |

---

## 5. 落地拆解（4 步，按依赖序）

| 步骤 | 产物 | 依赖 | 风险 |
|---|---|---|---|
| 1. 维度骨架 YAML | `src/config/design-framework.yaml` | 无 | 内容质量决定一切，需实测调优 |
| 2. 覆盖度解析函数 | `parseDesignCoverage()` + 单元测试 | 步骤 1 | 章节映射鲁棒性，需处理 LLM 不规整输出 |
| 3. Agent 驱动逻辑 | 扩展 agent system prompt + `analyze_coverage` 工具 | 步骤 1+2 | 提示时机/频率需调优 |
| 4. 前端覆盖度面板 | 新 UI 组件 | 步骤 2 | 实时渲染性能，章节变更时更新 |

### 5.1 步骤 1：维度骨架 YAML

**产物**：`src/config/design-framework.yaml`

**内容**：
- 6 个固定基线维度（核心玩法 / 系统设计 / 数值系统 / 叙事设计 / 商业化设计 / 技术方案）
- 每维度 3-5 个 key_questions（含 must_answer 标记）
- 每维度的 genre_extensions（roguelike / mmo / card / strategy / casual 至少 5 品类）

**验收标准**：
- 基线维度覆盖 standard-gdd 模板的 9 大章节（合并相关项）
- 每个品类的扩展问题对应该品类的核心设计痛点
- YAML 可被 Zod schema 验证

### 5.2 步骤 2：覆盖度解析函数

**产物**：`src/services/design-coverage.ts`

**核心函数**：
```typescript
interface CoverageReport {
  dimensions: Array<{
    id: string;
    name: string;
    status: 'complete' | 'partial' | 'empty' | 'skipped';
    coverage: number; // 0-100
    questions: Array<{
      id: string;
      question: string;
      must_answer: boolean;
      answered: boolean;
      content_preview?: string;
      adequacy?: 'sufficient' | 'vague' | 'missing';
    }>;
  }>;
  overall_coverage: number;
  must_answer_completion: { answered: number; total: number };
}

function parseDesignCoverage(
  docContent: string,
  framework: DesignFramework,
  options?: { genre?: string; skippedQuestions?: string[] }
): CoverageReport
```

**解析策略**（鲁棒性保证）：
1. **章节标题归一化**：`## 1. 项目概述` / `## 项目概述` / `## 1.项目概述` 都能匹配到 `project_overview` 维度
2. **三级标题映射**：`### 2.1 核心循环` → `core_gameplay.core_loop` 问题
3. **降级处理**：未识别章节归入"未分类内容"（`uncategorized`），不崩溃
4. **内容充分性初判**：章节字数 < 30 字标记 `vague`，≥ 30 字标记 `sufficient`（粗筛，精确判断交 agent）

**单元测试覆盖点**：
- 标准模板文档解析（全维度命中）
- 非结构化文档解析（降级为未分类）
- 章节标题变体匹配（带编号/不带编号/带空格）
- 品类扩展激活
- skippedQuestions 过滤
- 空文档/极短文档

### 5.3 步骤 3：Agent 驱动逻辑

**产物**：
- 扩展 `src/prompts/system-prompt.md`：增加设计拆解引导能力说明 + 副驾模式行为约束（5 条）
- 新增 `analyze_coverage` 工具（READ_ONLY_TOOLS）：agent 读取当前文档覆盖度，返回值末尾含"建议下一步"段落
- `suggest_next_dimension` 能力已合并入 `analyze_coverage` 返回（v1 决策：避免工具粒度过细，"建议下一步"段落由 analyze_coverage 末尾输出）

**Agent 行为约束**（已编码进 system prompt「设计拆解引导原则」）：
- 不强制用户走完所有维度
- must_answer 未答时提示，但用户可跳过
- 用户说"生成 GDD"时，若 must_answer 完成度 < 60% 给警告但不阻止
- 修改后涉及跨维度数值或设定时建议调 check_consistency
- 覆盖度只是参考，用户实际设计意图优先于数值达标

### 5.4 步骤 4：前端覆盖度面板

**产物**：`src/renderer/coverage-panel.js` + 对应 CSS

**功能**：
- 文档右侧/底部展示维度完成度条形图
- 点击维度跳转到对应章节
- must_answer 未答问题红色高亮
- 充分性标签（充分/待深化/未开始）

---

### 5.5 步骤 5：跨文档设计拆解（项目级覆盖度）

**背景**：真实项目是"主 GDD 简略 + 子系统文档详细"（如 `主GDD.md` + `战斗系统.md` + `经济系统.md`）。单文档覆盖度在项目成熟后必现误报——主文档简略但子文档已详拆，单看主文档会误判缺失。

**核心决策**：

#### 决策 5.5.1：聚合范围 = 全量项目文档 + 手动排除
- **默认**：`analyze_coverage(projectId)` 聚合项目下所有文档
- **排除机制**：前端面板增"排除文档"按钮，临时排除（不持久化），解决废弃草稿/笔记噪音
- **为什么不"用户选文档集"**：多选 UI 复杂度高，且默认全量 + 手动排除的交互成本更低（80% 场景不需排除）

#### 决策 5.5.2：重复内容 = 标注来源不去重
- **行为**：同一维度在多文档都有内容时，全部保留，报告标注每个命中章节的来源文档
- **为什么不去重**：
  1. 去重需判断"同名子章节是否同一内容"，中文标题相似度判断不可靠
  2. 重复内容本身是信号（主文档与子文档重复说明冗余，应展示给用户）
  3. 去重会丢失"哪些文档覆盖了该维度"的信息
- **代价**：覆盖度可能高估（同一问题被多文档重复命中）。可接受，因覆盖度是"投影"非"评分"

#### 决策 5.5.3：工具调用 = analyze_coverage 增 projectId
- **参数**：`project_id`（可选，与 `doc_id` 二选一）
- **二选一逻辑**：传入 `project_id` 时聚合项目所有文档；传入 `doc_id` 时单文档分析；两者都没传报错
- **为什么不新增独立工具**：`analyze_project_coverage` 会增加工具数，且 Agent 需判断何时用哪个。合并参数让 Agent 自然选择

**数据层扩展**：

```typescript
// 新增独立多文档函数（parseDesignCoverage 单文档签名不变）
parseMultiDocCoverage(
  docs: { id: string; title: string; content: string }[],
  framework: DesignFramework,
  options?: ParseOptions
): CoverageReport

// CoverageReport 扩展（仅 parseMultiDocCoverage 输出，单文档调用不输出）
interface CoverageReport {
  // ... 原有字段
  source_docs: { id: string; title: string }[];  // 参与分析的文档列表
}

// CoverageDimension 扩展（仅 parseMultiDocCoverage 输出）
interface CoverageDimension {
  // ... 原有字段
  sections_by_doc: { docId: string; docTitle: string; sections: string[] }[];
  // sections 含两类来源：(1) ## 级章节标题 (2) 跨维度归集的 ### 子章节标题（S1 修复）
}
```

**兼容性**：`parseDesignCoverage(docContent, framework, options)` 单文档签名不变；多文档调用走独立的 `parseMultiDocCoverage(docs, framework, options)`。现有测试全绿。

**反事实压力测试**：
- **若文档间有交叉引用**（A 文档"详见 B 文档"）：当前不去重不解析引用，引用文本本身作为内容参与匹配。降级为"引用未被识别"的可接受噪音。
- **若项目文档数极多**（50+ 文档）：性能 O(n) 可接受，但 IPC 传输大文本需评估。当前不设硬上限，依赖 `maxIterations` × `get_document` 的既有约束。
- **若文档版本冲突**（主文档 v1、子文档 v2）：覆盖度按"有内容即覆盖"计算，不判断版本。版本一致性是 `check_consistency` + `key_settings` 的职责，不混入覆盖度。

**验收标准**：
- 项目级覆盖度聚合所有文档
- 报告标注每个维度的来源文档
- 前端面板展示来源标签 + 排除文档按钮
- 单文档调用行为不变（向后兼容）
- 空项目/单文档项目不报错

---

## 6. 不做的事（边界划定）

| 不做 | 原因 |
|---|---|
| ❌ 独立 design_tree 表 | 两套数据源 = 同步地狱，违背单一数据源原则 |
| ❌ 纯 LLM 生成维度 | 无完整性保证，正好违背本方向初衷 |
| ❌ 强制走完才能生成 | 违背副驾原则，用户始终有最终决定权 |
| ❌ 纯 checklist 完整性 | 诱导凑答案，需配合充分性判断 |
| ❌ 实时 LLM 充分性评估 | 成本高、延迟大，用字数粗筛 + agent 按需精判 |
| ❌ 多人协作拆解 | Phase 2 范围，当前聚焦个人 |

---

## 7. 与现有系统的关系

```
design-framework.yaml          ← 新增：维度骨架（固定基线 + 品类扩展）
        │
        ▼
parseDesignCoverage()          ← 新增：文档章节 → 覆盖度视图（纯函数，不落库）
        │
        ▼
  ┌─────┴─────┐
  ▼           ▼
Agent 驱动    前端覆盖度面板      ← 新增
（扩展 prompt  （实时渲染维度完成度
  + 新工具）    + 充分性标签）
  │
  ▼
check_consistency（复用现有）    ← 已有：跨维度矛盾自检
（跨维度一致性）
  │
  ▼
document + 版本历史（复用现有）   ← 已有：单一数据源
（GDD 文档本身即设计树载体）
```

**复用的现有基础设施**：
- document 模型 + 版本历史（单一数据源）
- check_consistency 工具（跨维度自检）
- key_settings + doc_summaries（约束注入）
- GDD 模板（结构化章节基础）

**新增的最小集**：
- 1 个 YAML 配置（维度骨架）
- 1 个纯函数 + 测试（覆盖度解析）
- 2 个工具 + prompt 扩展（agent 驱动）
- 1 个前端组件（覆盖度面板）

---

## 8. 验收标准

本系统落地后，以下场景必须可达成：

1. **完整性可视化**：用户随时能看到当前 GDD 的维度覆盖度和 must_answer 完成率
2. **Agent 主动引导**：Agent 能识别缺失维度并主动提示，但用户可跳过
3. **品类自适应**：选择 roguelike 品类后，扩展维度（永久死亡/Meta 成长）自动激活
4. **跨维度自检**：拆解过程中 Agent 能调 check_consistency 发现跨维度矛盾
5. **不阻断生成**：用户任何时候都能直接生成 GDD，Agent 只警告不阻止
6. **单一数据源**：覆盖度视图始终是文档的投影，无需手动同步

---

## 9. 置信度

**88/100**

扣分项：
- 品类扩展规则的覆盖度未经实测验证（-6）
- parseDesignCoverage 对非结构化文档的鲁棒性需原型验证（-4）
- Agent 主动提示的时机/频率需实测调优（-2）

补救：步骤 1（YAML）和步骤 2（解析函数 + 测试）先落地，用真实 GDD 内容验证后再推进步骤 3-4。
