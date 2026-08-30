# UI/UX 全面评审报告（2026-08-29）

> 评审对象：灵感 Linggan 渲染层（`src/renderer/`，三栏工作台 + 9 模态 + 3 抽屉 + 选区编辑浮层）。
> 方法：`design-review`（6 加权维度 + Nielsen 10 启发式）为主框架，`better-typography` / `better-colors` / `better-ui` / `a11y-audit`（WCAG 2.2）/ `ux-writing` 分项。
> 证据：真实运行应用逐屏截图 17 张（`docs/ui-review-2026-08/screens/`）+ 对比度程序实测（`scripts/contrast-check.mjs`）+ CSS 静态审计（`scripts/css-audit.cjs`）。
> 约束：UI-UX-DESIGN.md §9 四条裁决（Draft Desk 暗色、黄钢单强调色、mono 三场景、语义色仅状态反馈）为不可违背前提，本评审在裁决框架内评审执行质量。

---

## 1. 总评

**六维加权总分：5.5 / 10（Adequate — 出货前需处理若干问题）**

| # | 维度 | 权重 | 得分 | 一句话结论 |
|---|------|------|------|-----------|
| 1 | 视觉层级 Visual Hierarchy | 20% | 7 | Draft Desk 语言统一，文档衬线正文层级好；但层级过度依赖「更小的字」，9-11px 微缩字泛滥 |
| 2 | 一致性 Consistency | 20% | 5 | token 骨架正规但执行约六成：40 处 transition 失效、61 处 rgba 绕过、z-index 双轨、按钮体系冲突 |
| 3 | 可访问性 Accessibility | 20% | 4 | 结构基础好（aria 217 处、焦点陷阱），但 10 组颜色对不达 WCAG AA，键盘存在死角 |
| 4 | 可用性 Usability | 20% | 5 | 覆盖度面板功能完全不可用（P0）、新对话空态空白、确认模态主按钮渲染破损 |
| 5 | 响应式 Responsiveness | 10% | 6 | 断点 480/600/768/900 四处散布 + ui.js 硬编码 768，窄窗口行为未系统验证 |
| 6 | 性能 Performance | 10% | 7 | 9 个模态常驻 DOM 占布局；CDN 字体离线回退链未验证；渲染本身无明显问题 |

**总体判断**：这套 UI 的「设计系统骨架」出乎意料地正规——120 个 token、字体 100% 走 3 个变量、aria/焦点管理有真实投入，说明方向正确。失分几乎全部在**执行层**：样式逻辑约 1/3 散落在 JS 字符串里（88 处内联样式 + 34 处 HTML 内联），组件层存在幽灵类与类冲突，且**四个在真实运行中才能暴露的功能级缺陷**（覆盖度死、空态空白、确认按钮破损、微缩字+低对比）说明缺少「跑起来看」的验收环节。本次重构（B1-B6）不需要推翻视觉语言，需要把执行度从六成提到九成。

---

## 2. P0 — 功能缺陷 / 严重不达标（本次必修）

### P0-1 覆盖度面板完全无法打开（功能死亡）
- **现象**：点击「单文档覆盖度 / 项目级覆盖度」按钮，面板永不出现，控制台报 `Uncaught TypeError: window.toast is not a function`。
- **根因**：`utils.js:33` 用 `const toast = …` 顶层声明（不挂 `window`），`coverage-panel.js` 全部 7 处用 `window.toast(...)` 调用（46/59/63/288/318/324 行附近），首个前置校验即抛错。`window.state` 同样存在风险（state.js 顶层 const）。
- **影响**：设计拆解系统的核心自查入口（analyze_coverage）在 UI 上不可达。
- **修复**：coverage-panel.js 改用裸 `toast()` / `state` 引用（或在 utils.js 显式 `window.toast = toast`），重构后回归截图。证据：`screens/09-coverage-panel.png`、`zz-devtools-inspect.png`（控制台报错可见）。

### P0-2 确认模态「确定」按钮渲染破损（危险操作Confirmation 可信度受损）
- **现象**：删除对话等 danger 确认框中，「确定」按钮呈 27px 宽红色碎片：文字被裁切、无内边距、与「取消」按钮基线错位（`screens/15-confirm-modal.png` + `zoom-danger-btn.png`，CUA 双路径截图交叉确认非截图伪影）。
- **实测数据**：可见态 `width:27px、font-size:13.3333px（浏览器默认）、font-weight:400（浏览器默认）`——`.btn-primary` 的样式整体未生效；隐藏态同按钮却是完整的 `66×57、13px、padding 8px 20px`。CSSOM 中 `.btn-primary` 规则存在且声明完整，`.btn-secondary`（取消）同区域渲染正常。
- **影响**：不可逆操作（删除对话/文档/项目）的确认按钮形似坏掉，直接损害危险操作确认的可用性与信任。
- **修复**：B2 重构确认模态按钮（拆开 `btn-primary btn-danger` 组合类，danger 独立完整定义），修复后逐字重现验证。根因深挖（CSSOM 正确但计算值回退 UA 默认）在重构拆分 CSS 时自然排除。

### P0-3 文本对比度系统性不达标（WCAG 1.4.3，实测 10 组 FAIL）
实测（`scripts/contrast-check.mjs`，WCAG 相对亮度算法）：

| 前景/背景（实际渲染对） | 实测比 | 要求 | 使用位置 |
|---|---|---|---|
| text-tertiary `#6b5d4d` / bg-primary | **2.85** | 4.5 | 大量小标签、表单 hint |
| text-tertiary / bg-secondary | **2.65** | 4.5 | 侧栏、抽屉次级文字 |
| text-tertiary / bg-tertiary | **2.40** | 4.5 | 卡片内次要文字 |
| text-tertiary / bg-hover（按钮 hover 态） | **1.94** | 4.5 | `.btn-secondary-sm`/`.btn-ghost` 文字（3508/3567 行）|
| on-accent `#1a1510` / error `#a84a4a`（danger 按钮文字） | **3.23** | 4.5 | 确认删除按钮 |
| error `#a84a4a` / bg-secondary（删除菜单项） | **3.01** | 4.5 | 文档更多菜单「删除」 |
| neutral `#7a6b5a` / bg-secondary | **3.27** | 4.5 | 中性徽章文字 |
| text-secondary / bg-hover（hover 态） | **4.39** | 4.5 | hover 反白（边缘失败）|
| text-tertiary（图标）/ bg-primary | **2.85** | 3.0（非文本） | icon-btn 图标 |
| border `#3d3128` / bg-primary | **1.44** | 3.0（仅当边界承担识别功能） | 输入框边界（结构性装饰线可豁免，标记 P2 观察）|

- **修复**：text-tertiary 提亮至对 bg-secondary ≥4.5（目标 ≈`#9a8972` 区间，B1 定值后复测）；danger 按钮改用浅色文字（如 note-text `#f2e8d5`，对 error 实测约 4.9:1）；删除菜单项用 error-light 并同步提亮。**全部重测后方可关闭。**

### P0-4 9-10px 字号泛滥（可读性地板之下）
- 实测裸 px 字号 23 种取值共 66 处：**10px×30、9px×7、8px×1**（8/9/10px 合计 38 处）+ 11px×12。token 最小档 11px（`--text-xs`）。
- 典型：chat.js 消息元信息、标签徽章、覆盖图例、editor 状态栏。
- **修复**：B1 全部收敛到 ≥11px；层级改用字重与颜色表达，不再用「更小」表达。

---

## 3. P1 — 重要问题（本次修）

| # | 发现 | 位置 | 修复方向 |
|---|------|------|---------|
| P1-1 | **新对话空态完全空白**：有文档的项目中新建对话，聊天区无任何引导（欢迎语/快捷提问只在「无文档项目」分支渲染） | chat.js:182 + ui.js updateEmptyState else 分支 | 空态补「描述想法或 /gdd 生成」引导 + 快捷入口（ux-writing：value→action） |
| P1-2 | **转圈 spinner 违反裁决**（§2.4.6 禁 spinner）：记忆抽屉加载用 `loader-2 + spin 1s infinite` | memory.js:63（key-settings 同款待查） | 改三点依次或骨架占位 |
| P1-3 | **40 处 transition 简写失效**：`transition: a, b var(--dur)` 只有末属性获得时长，前面的属性瞬跳 | styles.css 40 处（445/517/…/5314，含 .btn-secondary:3482） | 逐处改 `a var(), b var()` 完整形式；顺带修复 `opacity, visibility` 三处（visibility 可保留 discrete） |
| P1-4 | **幽灵类 `.btn-sm`**：HTML/JS 5 处在用、CSS 无定义，按钮静默渲染成全尺寸 | index.html:963、ui.js:420/444、project-summary-panel.js:165/194 | 定义 `.btn-sm` 或改 `.btn-secondary-sm` |
| P1-5 | **按钮类冲突**：`btn-ghost btn-secondary-sm` 同挂，后者 padding 被前者覆盖 | skills.js:51 | 统一按钮类规范：尺寸类后置或拆分修饰符 |
| P1-6 | **未定义 token 被 JS 引用**：`--color-danger`×7、`--color-text`×4（回退继承色，颜色失控） | coverage-panel.js、skills.js、memory.js、project-summary-panel.js、index.html:962 | 补 `--color-danger` 别名或改 `--color-error`；`--color-text`→`--color-text-primary` |
| P1-7 | **对话删除/重命名按钮键盘不可达**：`.conv-item__actions` `display:none` 仅 hover 显示（818-825 行），Tab 无法触达 | styles.css:818 + ui.js:1275 | 焦点进入 conv-item 时同样展开 actions（`:focus-within`），或提供菜单替代 |
| P1-8 | **确认按钮文案不复述动作**：「确定/取消」违反 confirmation 规范（应「删除对话/取消」）；配合 P0-2 一并修 | ui.js showConfirm 调用方 | 按钮传动作短语，默认「确认」→ 具体动词 |
| P1-9 | **版本历史模态布局失控**：面板未居中、列表行无内边距、无面板边界感 | screens/17-version-history.png；document.js 版本历史渲染 | 归入标准 modal 容器；行 padding/分隔线 |
| P1-10 | **错误文案 dead-end**：「加载失败」「操作失败」无原因无下一步 | skills.js:263/258 等 | 按 what→why→how 补写（如「技能列表加载失败，检查 data/skills 目录后重试」）|
| P1-11 | **文档快捷键与实现不符**：USAGE.md 写 `Ctrl+,` 打开设置，代码无此绑定 | docs/USAGE.md vs ui.js:183-258 | 补绑定或改文档（建议补绑定，成本低）|
| P1-12 | **KeySettings 抽屉无稳定入口**：仅同步徽标 + N 次生成后的弹窗提醒两个动态入口 | key-settings.js:744、ui.js:475 | 文档工具栏或设置内加常驻入口 |

---

## 4. P2 — 改进项（重构顺带 / 短期跟进）

| # | 发现 | 说明 |
|---|------|------|
| P2-1 | 61 处 rgba() 绕过 token（:root 之外） | 收编为 `--color-accent-*`/`--color-overlay` 等 alpha 变体（B1）|
| P2-2 | z-index 双轨：token 200-600 之外存在裸值 0×3、1×10、10×2、20、1000、1001、1050、1051 | 归一进 token 层级（下拉/浮层/便签层补档），4762 行错误注释一并修 |
| P2-3 | 行高 10 种散值（1.2-1.85+1），token 5 档采纳率低 | 收敛到 `--leading-*` |
| P2-4 | 46 处标尺外 padding（1px×10、2px×10、3px×4、5/6/7px） | 4px 网格化 |
| P2-5 | 三个抽屉模块复制粘贴 open/close/互斥逻辑（各 ~35 行） | 抽公共 `drawer.js` helper（B4）|
| P2-6 | 冗余 token：`--color-surface`≡`--color-bg-tertiary`；`--color-success-strong`≡`--color-success`≡`--color-check` | 合并别名（保留一个规范名，其余做显式别名过渡）|
| P2-7 | toast 无点击关闭、无堆叠上限、固定 3s | 补手动关闭 + 上限 3 条 |
| P2-8 | 断点散布（480/600/768/900）+ ui.js:112 JS 硬编码 768 | 收敛为注释化断点表 + CSS 变量单一来源说明 |
| P2-9 | tabular-nums 未用于动态数字（字数统计、时间戳、倒计时类） | `font-variant-numeric: tabular-nums` |
| P2-10 | 9 个模态常驻 DOM（visibility 方案占布局） | 低优先：改 `hidden` 属性惰性渲染（需回归焦点管理，谨慎）|
| P2-11 | CDN 依赖（lucide/marked/highlight/Google Fonts）离线回退未验证 | 断网启动截图验证 |
| P2-12 | 覆盖度面板关闭后 `visibility` 复用 spinner；空态文案「暂无项目总览」可以但按钮「生成项目总览」前的说明字号 10px | 随 B4 修 |

---

## 5. P3 — 打磨项（记录，不阻塞）

- lucide 默认 2px stroke 搭配 400 字重正文略重（better-ui 建议 1.5px）。
- 确认模态内容居中 + 按钮右对齐的混排（`modal--confirm` text-align:center vs `.modal-actions` justify-end）。
- `.modal-overlay` 隐藏用 opacity+visibility（不脱布局），9 个模态叠加成本可控但语义上 `hidden` 更干净（与 P2-10 合并考虑）。
- 文档预览 h1 在侧栏收起状态左侧被裁（screens/09 左缘），疑似横向溢出，待复现确认。
- 设置模态无右上角 ✕（只能 Esc 或滚至底部「关闭」）；技能管理同。建议模态统一右上角关闭位（H3 用户控制）。

---

## 6. Nielsen 10 启发式速览

| # | 启发式 | 结论 |
|---|--------|------|
| 1 | 系统状态可见 | ✅ 基本达标（流式指示、工具步骤折叠、审核角标）；⚠ 加载态用 spinner 违反裁决（P1-2）|
| 2 | 贴近真实世界 | ✅ 「深夜书桌」隐喻贯穿（便签纸选区编辑、卡片命名）|
| 3 | 用户控制与自由 | ⚠ 模态缺右上角关闭；确认按钮破损打击信心（P0-2）；有确认+不可撤销提示（好）|
| 4 | 一致性与标准 | ❌ 本报告最大失分项（P0-3/P0-4/P1-3/4/5/6）|
| 5 | 错误预防 | ✅ 删除类均有确认 +「不可撤销」明示 |
| 6 | 识别而非回忆 | ❌ 空态无引导（P1-1）、KeySettings 无入口（P1-12）、快捷键文档不符（P1-11）|
| 7 | 灵活与效率 | ✅ 快捷键体系完整、斜杠命令、Ctrl+K 选区编辑 |
| 8 | 美学与简约 | ✅ Draft Desk 语言统一克制；⚠ 微缩字损害易读性（P0-4）|
| 9 | 错误恢复 | ⚠ toast 有分级但文案 dead-end（P1-10）|
| 10 | 帮助与文档 | ⚠ 设置项说明完善；USAGE 快捷键表需与实现对账（P1-11）|

---

## 7. 分项评审要点（按 skill）

### better-typography
- **通过**：3 套字体栈 139 处引用 100% 走变量；衬线（文档正文 Fraunces/Noto Serif SC）与无衬线（UI 控件 Inter）分工严格执行，符合 §2.3 裁决。
- **违规**：字号 23 种散值（P0-4）；行高 10 种散值（P2-3）；小字号 (<12px) 50 处；`text-wrap: balance/pretty` 未用于标题/描述；动态数字未用 tabular-nums（P2-9）；截断处理仅 12 处 ellipsis，其余靠 overflow 硬裁。

### better-colors
- **通过**：token 按角色命名（`--color-text-secondary` 语义层 + 原语层分离思路正确）；暖棕色相全程一致；error `#a84a4a` 与 accent `#d4a853` 色相远离无冲突；暗色唯一（裁决）；note 便签纸浅色面板语义独立成立（实测对比 12.4/5.2 PASS）。
- **违规**：对比度 10 组 FAIL（P0-3）；61 处 rgba 绕过（P2-1）；冗余 token（P2-6）；未定义引用（P1-6）。

### better-ui
- **通过**：焦点陷阱 + 焦点栈恢复（ui.js:19-105）工程质量高；`:focus-visible` 覆盖补丁存在；动效 token 体系（dur/ease）符合物理性裁决。
- **违规**：40 处 transition 失效（P1-3，最高频交互——按钮 hover——恰好大面积命中）；按压反馈不统一；spinner（P1-2）；抽屉三胞胎（P2-5）。

### a11y-audit（WCAG 2.2）
- **通过**：1.3.1 结构（role/aria 齐全，模态 aria-modal+labelledby）；2.1.2 无键盘陷阱（focus trap 实现正确）；4.1.3 toast aria-live=polite；Esc 全局关闭。
- **FAIL**：1.4.3 对比度（P0-3）；2.1.1/2.4.7 键盘可达+焦点可见死角（P1-7 conv 操作按钮、模态右上角无关闭按钮的等价键盘路径问题——Esc 可关闭故降级 P3）；2.5.8 目标尺寸：conv-item__action-btn 18px（<24px 最小值）、win-btn 待测（P2）。
- **待验证**：1.4.4/1.4.10 应用级 200% 缩放与 320px 重排（Electron 桌面场景弱相关，记录不阻塞）。

### ux-writing
- **通过**：空态有价值的场景（项目总览抽屉）文案合格；确认框含后果说明（「所有消息将被永久删除，此操作不可撤销」）。
- **违规**：错误文案 dead-end（P1-10）；确认按钮不复述动作（P1-8）；「暂无可用技能」类空态偏裸；文档与实现行为不符（P1-11）。

---

## 8. 重构执行映射（本报告 → B1-B6）

| 批次 | 内容 | 覆盖发现 |
|------|------|---------|
| B1 系统层 | token 补齐/合并/别名、rgba 收编、z-index 归一、字阶收敛 ≥11px、行高/间距归标尺、transition 全修、danger/error 对比度色值调整 | P0-3、P0-4、P1-3、P1-6、P2-1/2/3/4/6 |
| B2 组件层 | `.btn-sm` 落地、按钮类规范（尺寸修饰符后置）、确认模态重建（含按钮文案）、版本历史模态归位、toast 增强、`:focus-within` 展开、模态右上角 ✕ | P0-2、P1-4/5/7/8/9、P2-7、P3 |
| B3 结构层 | styles.css 拆分 tokens/base/components/panels（零构建多 link）、HTML 内联样式收编 | 结构性债（P2-10 顺带评估）|
| B4 JS 收编 | 88 处内联样式→类、抽屉公共 helper、断点单一来源、window.toast/state 修复、覆盖度面板回归、空态引导、spinner 换三点、错误文案重写、tabular-nums | P0-1、P1-1/2/10、P2-5/8/9/12 |
| B5 文档同步 | USAGE 快捷键对账（补 Ctrl+,）、ARCHITECTURE §6.2 旧主题色修正、AGENTS.md 记录 | P1-11 |
| B6 验证 | test/lint/tsc + 重启逐屏截图对比基线 + judge 视觉验收（对比度复测脚本随跑）| 全部 P0 关闭凭据 |

---

## 9. 截图证据索引（docs/ui-review-2026-08/screens/）

| 文件 | 内容 |
|------|------|
| 01/02 | 工作台（侧栏收起/展开）、对话流、文档预览 |
| 03 | 设置模态（表单布局、按钮排布）|
| 04/05 | 长期记忆抽屉（候选审核卡）/ 项目总览抽屉（空态）|
| 06/07 | 技能选择器 / 技能管理器 |
| 08 | 文档目录浮层 |
| 09 | 覆盖度按钮点击无响应（P0-1 现场）|
| 10/11/12 | 编辑器模式 / 预览模式选区 / AI 选区改写便签面板 |
| 13 | 新对话空态空白（P1-1 现场）|
| 14 | 对话项 hover 操作按钮 |
| 15 ×2 + zoom-danger-btn ×2 | 确认模态破损按钮（P0-2 现场，双截图路径交叉验证）|
| 16/17 | 文档更多菜单 / 版本历史模态布局失控（P1-9 现场）|
| zz-devtools-inspect* | P0-1 控制台报错、P0-2 计算样式探针证据 |

---

## 修订（重构执行后）

- **B3 styles.css 物理拆分推迟**：文件分节注释稀疏（仅 7 处强标记），在无构建管线下盲拆有级联顺序风险且对用户零可见价值。已改为「先补分节注释、再拆分」的后续项，记录于 AGENTS.md。其余 B1/B2/B4/B5 项已执行，B6 验证见末次截图。
- 评审中「58 处 transition 失效」修正为实测 40 处（+2 处 --dur 族漏网，合计 42 处已修）。
- 新增发现（执行期）：`.doc-ai-banner` 霓虹绿 shimmer 扫光 + 3 处永久 pulse 动画（违反单强调色铁律与 §2.4.6 无永久动效），已随 B2 清除。

**对比度复测终态**：核心文字对全部达 AA。残留 3 项记录在案：(1) text-tertiary/bg-hover 3.85:1——防御性配对，实际 UI 中 hover 态文字会切换为 text-secondary（4.53:1 达标）；(2)(3) border/border-subtle 发丝线 1.44/1.15:1——纯装饰性结构线，不承担组件识别职能（WCAG 1.4.11 豁免范围），保留设计判断。
