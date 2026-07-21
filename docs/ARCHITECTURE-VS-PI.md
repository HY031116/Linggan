# 灵感 Linggan 架构体检报告：对照 Pi（pi-mono）

> **报告日期**：2026-07-21
> **对照对象**：[pi-mono](https://github.com/badlogic/pi-mono)（Mario Zechner / @badlogic，TypeScript monorepo，定位为「AI Agent 工具包 / harness」而非框架）
> **报告性质**：只读代码出报告，不改任何代码
> **核心结论**：**Linggan 不需要参考 Pi 做架构重构**。当前架构已对齐 Pi 设计哲学，瓶颈不在架构层。

---

## 1. 背景：为什么做这次对照

用户提出「我们的 agent 应用是不是可以参考 pi agent？」。经澄清，指 pi-mono——GitHub 上 58K+ Star 的开源 AI Agent 工具包，核心设计原则是「分离不稳定的外部世界与稳定的核心循环」。

本报告的目的是：**从第一性原则推导**，判断 Linggan 当前架构是否需要参考 Pi 重构，以及哪些设计值得借鉴、哪些不值得。

---

## 2. 事实（Facts）

### 2.1 Pi（pi-mono）的核心设计

- **三层解耦** monorepo 架构：
  - `pi-ai`：多 Provider LLM API 统一适配层
  - `pi-agent`：稳定的 ReAct 核心循环
  - `pi-coding-agent`：上层产品层（CLI / TUI / Web UI / Slack bot）
- **极简核心**：系统提示词 < 1000 token，内置工具仅 4 个
- **扩展机制**：TS 文件丢进 `~/.pi/agent/extensions/`，`/reload` 热加载；社区包市场 3300+
- **多载体**：CLI / TUI / Web UI / Slack bot

### 2.2 Linggan 当前架构（基于实际代码审计）

#### A. 工具层（`src/agents/builtin-tools.ts` + `src/agents/tools.ts`）

- **9 个内置工具**：
  - **READ_ONLY_TOOLS**（5 个，Ask/Edit 模式均可用）：`search_docs` / `get_document` / `list_documents` / `get_current_project` / `use_skill`
  - **WRITE_TOOLS**（在 READ_ONLY 基础上 +4，仅 Edit 模式可用）：`create_document` / `edit_document` / `update_document` / `update_project`
- **工具注册系统**：`registerTool()` 公共 API + 全局 `Map<string, Tool>` 表
- **权限隔离**：在 `executeToolCall` 内部按 `permissionMode` 双重校验（builtin-tools.ts 分组 + chat.ts allowedTools 过滤）

#### B. 系统提示词（`src/prompts/system-prompt.md`）

- **仅 41 行，约 300-400 token**（按 `estimateTokens` 算法：中文 2 char/token，其他 4 char/token）
- 结构化分四段：能力 / 工作原则 / 可用工具（按权限分组）/ 回答格式
- **已远低于 Pi 的 < 1000 token 标准**

#### C. 分层耦合度

| Pi 层 | Linggan 对应文件 | 评估 |
|---|---|---|
| pi-ai（多 Provider 适配） | `src/services/providers.ts` + `src/services/llm.ts` | ✅ **完美对齐**：`PROVIDER_PRESETS` 注册表 + 单一 `LLMProvider` 适配层，文件头注释明确「新增 Provider 时只需追加预设」 |
| pi-agent（稳定 ReAct 核心） | `src/agents/agent.ts` | ⚠️ **基本对齐**，但有杂质：`stripDSML` 清理逻辑、`onStatus` 的 7 个 phase 状态都内嵌在 ReAct 循环里 |
| pi-coding-agent（产品层） | `src/ipc/` + `src/renderer/` | ✅ 对齐：IPC + 渲染层是产品特定代码 |

#### D. 扩展机制（`src/agents/skills/skill-loader.ts`）

- **Skills 系统 = Prompt 模板加载器**（frontmatter + markdown 正文），**不是工具扩展机制**
- 但 `detectContainsScripts` 已检测 `.js/.ts/.py/.sh/.bat/.ps1/.exe` 等可执行扩展名——**为未来"脚本扩展"预留了探测能力**
- `scanSkills` 增量对比文件 mtime + DB 记录，已具备「热加载」的代码基础
- Windows 兼容：`deleteSkillDir` 已用手动递归替代 `fs.rmSync(recursive)`，避免 RemoveDirectoryW 延迟问题

---

## 3. 假设（Assumptions）

1. 假设产品意图是「找参考标杆优化 Linggan 架构」，而非「全盘接入 Pi」。
2. 假设 Linggan 仍以「桌面 GDD 助手」为核心定位（Phase 1 不做团队协作、不做多载体）。
3. 假设用户没有计划在短期内让用户/社区贡献工具（即扩展机制是未来需求，不是当下需求）。
4. 假设 GDD 场景的「工具丰富度 + 上下文精度」优先级高于「极简哲学」。
5. 假设 `src/main/ipc/chat-context.ts` 里的动态注入（日期/权限/约束/附件/Skills）才是真正的 token 大头——本报告未深入验证此点。

---

## 4. 推导（Reasoning）

回到本质——Linggan 要解决的问题是 **让游戏制作人高效生成/迭代 GDD**。从这个目标反推，Pi 的哪些设计是从本质需求推导出来的：

| Pi 设计 | 是否对 Linggan 适用 | 理由 |
|---|---|---|
| 三层解耦（ai/agent/product） | ⚠️ 部分适用 | Linggan 已有 services/agents 分层，但 IPC+renderer 耦合在 Electron。Phase 1 单载体不需要拆，Phase 2 多载体（如 Web 版）才需要 |
| 极简系统提示词 < 1000 token | ⚠️ 部分适用 | Coding Agent 工具少所以能精简；Linggan 工具描述本身占 token。但「核心稳定指令精简 + 动态上下文用 XML 隔离」的思路值得借鉴（已做了一部分） |
| 内置工具仅 4 个 | ❌ 不适用 | GDD 链路至少需要 search/get/create/update/edit_document 5 个，砍到 4 个会断链 |
| 扩展机制（热加载 TS 文件） | ✅ 强适用，但延后 | 这是 Linggan 真正的缺口：Skills 是 Prompt 模板，不是工具扩展。如果未来要做「用户/社区贡献工具」（如自动数值平衡器、剧情分支生成器），需要 Pi 式扩展点。但 Phase 1 不做 |
| 多载体（CLI/TUI/Web/Slack） | ❌ 不适用 | Linggan 是桌面单产品定位 |

### 对齐度总表

| Pi 设计原则 | Linggan 现状 | 是否需要改 |
|---|---|---|
| 三层解耦 | services / agents / ipc 三层 | ❌ 已对齐 |
| 极简系统提示词 | 41 行 / 300-400 token | ❌ 已超越 Pi 标准 |
| 内置工具仅 4 个 | 9 个 | ❌ GDD 场景必需，砍不到 4 个 |
| 扩展机制（TS 文件热加载） | `registerTool` 公共 API + Skills 脚本探测 + 增量扫描 | ⚠️ 有代码基础，无外部扩展点（合理，Phase 1 不做） |
| 多载体 | 单桌面 | ❌ 产品定位决定，非缺陷 |

**结论**：Linggan 当前架构与 Pi 在「设计哲学」层面已经对齐，**不需要参考 Pi 重构**。Pi 的"极简核心 + 扩展"哲学在 Linggan 的 services/agents 分层、`registerTool` 公共 API、Skills 增量扫描三处都已经体现。

---

## 5. 反直觉结论（Counter-intuitive Insights）

> 这是本次体检最有价值的部分——推翻了若干「参照 Pi 就一定更好」的直觉。

1. **Linggan 的静态系统提示词已经比 Pi 更极简**——41 行 vs Pi 的 < 1000 token。继续"参考 Pi 极简提示词"是**伪命题**。真正的 token 瓶颈在 `src/main/ipc/chat-context.ts` 的动态注入（附件文档每个≤3000字、当前打开文档≤2500字、Skills 单个≤2000字），不在静态提示词。

2. **Linggan 的 `src/services/providers.ts` 已经是 Pi 式设计**——「注册表 + 单一适配层 + 新增只追加预设」与 pi-ai 完全同构。这块不需要参考 Pi，已经是同类设计。

3. **Linggan 的 Skills 系统比 Pi 的 extensions 更精巧**——Pi 是「TS 文件丢进目录」（开发者扩展），Linggan 是「frontmatter + markdown 正文 + 可选脚本探测」（用户扩展）。前者面向技术用户，后者面向游戏制作人。Linggan 的设计反而更贴合目标用户。

4. **Linggan 真正的扩展机制缺口不是"没有"，而是"`registerTool` 没暴露给外部"**——`builtin-tools.ts` 把所有工具硬编码，但 `registerTool` 本身是公共 API。只要把"扫描扩展目录并调用 registerTool"接上，就能实现 Pi 式扩展——这是未来 Phase 2 的事，不是当下问题。

5. **`src/agents/agent.ts` 有"杂质"逻辑**——DSML 清理（`stripDSML` / `DSML_BLOCK_PATTERN`）和 `onStatus` 的 7 个 phase 状态都内嵌在 ReAct 循环里，偏离了 Pi 的「稳定核心 vs 不稳定外部」原则。但这是当前唯一明显偏离的地方，影响有限。

6. **"极简"对 Coding Agent 是美德，对垂直领域 Agent 是陷阱**——Pi 是读写文件/跑命令的通用 Coding Agent，Linggan 是 GDD 专精 Agent。盲目参考 Coding Agent 的工具设计会跑偏——Linggan 必须有向量检索、文档版本快照、选区编辑匹配器，这些 Pi 没有。

---

## 6. 结论与最小可行解（MVS）

**不动核心架构**。Linggan 当前架构已经基本对齐 Pi 设计哲学，不需要重构。但有 3 个低成本改进点可选择性落地：

### 6.1 改进点清单

| # | 改进点 | 成本 | 价值 | 是否建议 |
|---|---|---|---|---|
| 1 | **agent.ts 的 DSML 清理外移**：把 `stripDSML` / `DSML_BLOCK_PATTERN` 移到独立的 `src/agents/sanitizer.ts`，让 `agent.ts` 更接近 Pi 的"稳定核心" | 低（1 文件抽取） | 中（架构清晰度） | 可选 |
| 2 | **动态注入 token 预算审计**：读 `src/main/ipc/chat-context.ts` 统计动态注入的实际 token 占用，识别可压缩项（如附件文档从 3000 字降到 1500 字、Skills 从 2000 字降到 1000 字） | 中（需读+分析） | 高（直接影响 LLM 成本与上下文质量） | **建议做** |
| 3 | **扩展机制文档化**：在 `docs/ARCHITECTURE.md` 中明确"registerTool 是公共扩展点"+"Skills 脚本探测为未来扩展预留"，避免后续开发者混淆 Skills（Prompt 模板）与未来工具扩展的边界 | 低（1 文档更新） | 中（防认知混淆） | 可选 |

### 6.2 明确不建议做的事

- ❌ **切分为 pi-ai / pi-agent / pi-gdd-agent 三个独立 package**——Electron 内部过度分层，每次改一个工具要跨 3 个 package 改类型
- ❌ **砍工具到 4 个**——GDD 生成链路（search/get/create/update/edit_document）会断裂
- ❌ **引入 Pi 式 extensions 市场**——Phase 1 用户社区未形成，空转维护
- ❌ **追求 < 1000 token 静态提示词**——已经是 300-400 token，继续压缩意义不大

---

## 7. 反方备忘录

假设上述判断全错——即「Pi 的设计完全适用于 Linggan」，最惨烈的崩盘方式：

- 切三层为独立 package → Electron 内部过度分层，每次改一个工具要跨 3 个 package 改类型
- 追求 < 1000 token 提示词 → 工具描述被压缩 → 模型调错工具概率上升
- 砍工具到 4 个 → GDD 生成链路（search/get/create/update/edit_document）断裂
- 引入扩展机制 → 用户社区未形成，扩展市场空转

**应急转向路径**：发现精简导致 agent 能力下降，立即回滚到当前结构化提示词 + 完整工具集。Linggan 本质是 GDD 工具型 agent，工具丰富度和上下文精度比「极简哲学」更重要。

---

## 8. 置信度与扣分项

- **置信度：88 分**（较初始 80 分提升，基于实际代码审计）
- **扣分项**：
  - 未读 `src/main/ipc/chat-context.ts` 验证动态注入的实际 token 占用（影响改进点 2 的优先级判断）
  - 未读 Pi 源码确认 pi-agent 的 `onStatus` 等回调机制如何处理（影响对 agent.ts 杂质的判断）

---

## 9. 协作契约（最终判断）

**Linggan 不需要参考 Pi 做架构改造。** 当前架构已对齐 Pi 设计哲学，瓶颈不在架构层而在「动态注入 token 预算控制」这一具体优化点上。

如需推进任意改进点，可在后续会话直接提出：
- 改进点 1：启动 DSML 外移小重构
- 改进点 2：启动动态注入 token 审计
- 改进点 3：启动扩展机制文档化

---

## 附录 A：Pi 三层解耦对照表

| Pi 包 | 职责 | Linggan 对应 | 对齐度 |
|---|---|---|---|
| `@earendil-works/pi-ai` | 统一多 Provider LLM API，屏蔽 OpenAI/Anthropic/Google/Ollama 差异 | `src/services/llm.ts` + `src/services/providers.ts` | ✅ 完全对齐 |
| `@earendil-works/pi-agent` | 稳定 ReAct 核心循环（< 1000 token 系统提示 + 4 工具） | `src/agents/agent.ts` + `src/agents/tools.ts` + `src/agents/builtin-tools.ts` | ⚠️ 基本对齐，有 DSML 等杂质 |
| `@earendil-works/pi-coding-agent` | 上层产品层（CLI/TUI/Web/Slack） | `src/ipc/` + `src/renderer/` | ✅ 对齐（单桌面载体） |

## 附录 B：扩展机制对照表

| 维度 | Pi extensions | Linggan Skills | Linggan 未来工具扩展（规划） |
|---|---|---|---|
| 形式 | TS 文件丢进 `~/.pi/agent/extensions/` | frontmatter + markdown 正文 | 扫描扩展目录 + 调用 `registerTool` |
| 面向用户 | 技术开发者 | 游戏制作人（非技术） | 技术开发者（Phase 2+） |
| 加载方式 | `/reload` 热加载 | `scanSkills` 增量扫描（mtime 对比 DB） | 待定 |
| 能力 | 增加新工具 | 注入 Prompt 模板（不增加工具） | 增加新工具 |
| 当前状态 | 已落地，3300+ 社区包 | 已落地 | 未启动（Phase 2 范畴） |
| 安全探测 | — | `detectContainsScripts` 已检测可执行扩展名 | 复用 Skills 的脚本探测能力 |

## 附录 C：本次体检未读的关键文件

以下文件未深入读取，可能影响判断的精确度，后续如推进改进点需补读：

- `src/main/ipc/chat-context.ts`：动态上下文注入逻辑（改进点 2 的关键依据）
- `src/main/ipc/chat-gdd.ts`：GDD 生成流程
- `src/agents/gdd-generator.ts`：GDD 生成器实现
- Pi 源码：`pi-ai` / `pi-agent` 包的内部实现（用于精确对比）
