# 灵感 Linggan UI/UX 设计决策文档

> 文档状态：Phase 1 选区编辑视觉落地（2026-07-12）
> 适用范围：Electron 桌面端三栏统一工作台
>
> **设计方向**：Draft Desk · 深夜手稿台
> ——以深夜游戏工作室书桌为隐喻，暖深色桌面 + 黄铜台灯 + 手稿纸质感，
> 让游戏设计师像在深夜写稿一样安静地构思 GDD。
>
> **设计方法论**：frontend-design skill（刻意美学、材质优先、物理动效、拒绝 AI 俗套）
> ——拒绝 generic SaaS 卡片网格和 Inter/紫色渐变等 AI 生成俗套，追求 deliberate, premium, memorable 的界面质感。
>
> **前端架构状态（2026-07-12 更新）**：
> 渲染进程已从单文件 `index.html` 拆分为模块化结构，位于 `src/renderer/`：
> - `index.html`：HTML 骨架 + 资源引入
> - `styles.css`：所有样式（CSS 变量 + 组件样式）
> - `state.js`：全局状态管理
> - `main.js`：初始化入口
> - `ui.js`：通用 UI 渲染（消息、模态框等）
> - `chat.js`：聊天区逻辑
> - `document.js`：文档预览/编辑区逻辑
> - `selection-edit.js`：选区编辑核心逻辑（**当前待视觉落地**）
> - `utils.js`：工具函数

---

## 1. 产品定位与界面范式

### 1.1 核心事实

- Linggan 是**本地桌面生产力工具**，不是网站/落地页/仪表盘
- 用户是游戏制作人/主策划，核心对象是 GDD 文档
- 高频路径只有两条：
  1. **生成**：从想法到文档（对话驱动）
  2. **迭代**：从文档到更好的文档（选区编辑 + 对话）

### 1.2 界面范式选择

基于以上事实，Linggan 采用 **"对话 + 文档"双 pane 生产力界面**，而非仪表盘或营销页。

| 候选范式 | 不适用原因 |
|---------|-----------|
| 仪表盘（dashboard） | GDD 工作不是监控 KPI，不需要数据卡片 |
| 落地页（landing page） | 用户已经打开应用，不需要再次被说服 |
| 全屏沉浸式编辑器 | 会割裂 AI 对话上下文，增加切换成本 |
| 三栏工作台 | ✅ 导航 + 主工作区 + 副上下文，最符合"对话生成、预览迭代"的心智 |

**反直觉结论**：不要把 Linggan 做成"更漂亮的 Notion"或"更强大的聊天机器人"。它是**以文档为终态的对话式生成器**——界面的一切都应该让用户更快地得到更好的文档。

### 1.3 Visual Thesis（视觉命题）

> *"深夜两点的游戏工作室。暖黄的台灯照亮书桌上的手稿和黄铜镇纸，木质桌面在灯光边缘隐入深色。
> 没有屏幕的冷光，没有电子的辉光——只有纸、墨、金属和木头的温度。
> 游戏制作人正拿着笔在 GDD 手稿上修改，旁边是半凉的咖啡。安静，专注，像所有伟大的创意诞生的那个时刻。"*

这是指导所有视觉决策的一句话北极星。拆解为三个维度：
- **Mood（情绪）**：温暖、安静、专注、内敛——像深夜一个人在书桌前写作，灵感在灯光下流淌
- **Material（材质）**：暖棕木面桌面、黄铜金属质感、米白纸张、台灯光晕；无辉光、无扫描线、无网格、无玻璃态；层级靠背景色微差和光影区分
- **Energy（能量）**：台灯的光晕是唯一的"动效"——安静的、持续的、温暖的；按钮交互是克制的位移和透明度变化；所有动效都是"物理的"，像触碰实物而不是点亮像素

**设计推导（第一性原则）**：
- 游戏策划的本质是"写作者"——他们产出的是文档（GDD），不是代码。"手稿"比"终端"更符合这个心智模型
- 千篇一律的深色主题都是冷色调（黑+蓝/绿/紫），暖深色+黄铜在视觉上有极高辨识度
- 暖光在深夜长时间工作时对眼睛更友好（比冷蓝/冷绿更少蓝光刺激）
- 衬线字体（Fraunces）用于文档正文，自带"正式文档"的印刷质感，与游戏策划产出 GDD 的严肃性匹配

**为什么放弃 Neon Codex（霓虹构思台）**：
| Neon Codex 问题 | 第一性原则分析 |
|----------------|---------------|
| CRT 终端命题与"写作"行为矛盾 | 终端是给程序员用的，GDD 是文档不是代码；用终端美学写文档就像用IDE写小说——工具语义不匹配 |
| 磷光辉光+扫描线过于"亮"和"闹" | 深夜创作需要安静；扫描线和辉光是持续的视觉噪音，长时间使用会疲劳 |
| 衬线文档+等宽UI形成"屏幕/纸"对比，但CRT命题要求所有元素都"在屏幕里" | 自洽性矛盾：要么全终端（文档也用等宽），要么全手稿（UI也用温暖字体） |
| 全大写终端文案（`[SYSTEM]`、`NO_PROJECT`）信息密度高但情感温度低 | 工具应该让创作者感到被陪伴，而不是面对一台冰冷的机器 |

---

## 2. 设计原则（frontend-skill 落地版）

### 2.1 这是 App，不是网页

参考 Linear-style restraint：

- 冷静的层级（calm surface hierarchy）
- 强排版与留白
- 少量颜色
- 信息密集但可读
- 最小装饰 chrome
- **卡片只在卡片本身是交互时使用**

### 2.2 四个"减法优先"原则

| 原则 | 推导 | 反例 |
|-----|------|------|
| **边框是最后手段** | 深色主题中，背景色差异足以分割区域；每多一条边框就多一层"格子感" | 三栏每栏都有独立边框 |
| **卡片只在必要时存在** | 卡片用于包裹独立的、可操作的单元；工作区本身不需要被包裹 | `.doc-preview-card` 把整个预览区包成卡片 |
| **一个区域一个主任务** | 用户目光应该被引导到当前最重要的对象 | 输入区同时堆叠附件、GDD 按钮、模式锁、工具栏 |
| **图标必须服务于扫描** | 图标+文字并排在高密度区域会造成视觉噪音 | 文档树每个条目都带图标 |

### 2.3 颜色与排版系统（Draft Desk）

**主题**：暖深棕木面主题，底层画布 `#1A1510`（深棕黑色，像被台灯边缘照亮的深色木桌面）

**主强调色**：`#D4A853`（黄铜色 / Warm Brass）——唯一的主强调色。

> **设计决策推导**：
> 1. **材质映射**：黄铜色直接映射书桌上的金属物件——台灯底座、镇纸、钢笔金属件。它不是"点缀色"，而是材质的一部分。
> 2. **色温科学**：暖黄色（~450nm 附近）在深色背景上的对比度足够但不刺眼，比冷色更符合"深夜灯光"的心理感受。
> 3. **辨识度**：当前 AI 工具普遍使用蓝紫渐变或青绿科技色，暖棕+黄铜形成强烈的视觉差异化，且几乎没有竞品使用这个配色。
>
> **单强调色铁律**：所有"可交互/AI激活/重点标记"元素必须使用黄铜色系，不得引入其他色相的强调色。
> 辅助色仅用于功能区分：
> - 深棕红 `#8B5E3C`：链接、引用、选区（暖色系家族成员）
> - 琥珀 `#C4933D`：警告、提示（黄铜色的深色变体）
> - 砖红 `#B54A4A`：错误标识（极少量使用，保持暖色调）
>
> 语义色独立系统：成功 `#6B8F4E`（墨绿，像植物）、警告 `#C4933D`（琥珀）、错误 `#B54A4A`（砖红）用于状态反馈。

**氛围层（Atmosphere Layers）**：

- **台灯光晕**：聊天输入区和文档预览区顶部有极淡的暖金色径向渐变（`radial-gradient(ellipse at 50% 0%, rgba(212,168,83,0.06) 0%, transparent 60%)`），模拟台灯从上方洒下的光
- **纸张质感**：文档预览区正文背景略暖于侧边栏（`#1F1914` vs `#1A1510`），模拟被灯光照亮的纸张；正文区域居中 max-width 700px，像一页纸放在桌面上
- **无网格、无扫描线、无辉光**：拒绝所有屏幕感装饰，追求"物理桌面"的安静感

**层级策略**：

- `--color-bg-primary` `#1A1510`：底层画布（木面桌面）
- `--color-bg-secondary` `#1F1914`：侧边栏/预览区背景，微亮于桌面（被灯光照亮的区域）
- `--color-bg-tertiary` `#252018`：输入框、按钮、悬浮面板（更亮的纸/金属面）
- `--color-bg-elevated` `#2D271E`：弹出层、模态框
- `--color-border` `#3A3228`：仅在真正需要分割时使用，极细
- `--color-border-subtle` `#2A241C`：列表分割线、输入框边框等弱分割
- `--color-text-primary` `#E8DFD0`：主文字（暖白色，像纸上的墨）
- `--color-text-secondary` `#B8AD9E`：次要文字
- `--color-text-tertiary` `#7A7265`：辅助文字、placeholder
- `--color-accent` `#D4A853`：黄铜强调色
- `--color-accent-hover` `#E0B86A`：黄铜 hover
- `--color-accent-dim` `rgba(212,168,83,0.15)`：黄铜淡色
- `--color-text-link` `#C4956A`：链接色（暖棕铜色）

**字体系统（三级字体矩阵）**：

- **衬线字体 `--font-display`**：Fraunces (opsz=144, SOFT=30) → Noto Serif SC → 宋体。用于文档标题、文档正文、欢迎标题、Logo——承载"手稿/印刷文档"语义。Fraunces 是一款现代衬线体，既有经典衬线的优雅，又有足够的个性，其可变字体的 opsz 轴在大字时更具展示性。
- **无衬线字体 `--font-body`**：Inter → Noto Sans SC → PingFang SC → 微软雅黑。用于 UI 控件、按钮、侧边栏文字、聊天消息——需要清晰可读的功能性文字。Inter 是专为屏幕设计的几何无衬线体，x-height 大，小字号可读性极佳。
- **等宽字体 `--font-mono`**：JetBrains Mono → Consolas →  monospace。仅用于代码块、斜杠命令——需要等宽对齐的场景。UI 标签不再使用等宽字体。

**字号系统**：
- 标签/辅助文字：11px~12px
- UI 正文：13px（Inter）
- 文档正文：16px（Fraunces），行高 1.8，像阅读排版良好的书籍
- 文档标题：20px~28px（Fraunces Italic），像章节标题
- 欢迎标题：22px~24px（Fraunces）

**动效变量系统（Motion Tokens）**：

时长变量（Duration）：
```css
--dur-instant:  100ms;   /* 即时反馈：按钮 active、光标闪烁 */
--dur-fast:     150ms;   /* 微交互：hover、focus、边框变化 */
--dur-normal:   200ms;   /* 小元素入场：浮层、toast、chip */
--dur-slow:     250ms;   /* 面板过渡：模态框、侧边栏、编辑面板 */
--dur-entrance: 350ms;   /* 大区域入场：欢迎页序列、页面切换 */
```

缓动变量（Easing）——替代旧的 `--transition-fast/normal/slow`，将时长与缓动分离：
```css
--ease-standard: cubic-bezier(0.16, 1, 0.3, 1);    /* 标准：物体在纸上滑动 */
--ease-entrance: cubic-bezier(0.0, 0, 0, 1);       /* 入场：重力加速落下 */
--ease-exit:     cubic-bezier(0.16, 1, 0, 1);      /* 出场：快速抽走 */
--ease-linear:   linear;                            /* 匀速：程序性动画 */
```

**迁移说明**：旧的 `--transition-fast/normal/slow` 将时长和缓动绑定在一起，不符合"时长由重量决定、缓动由运动类型决定"的物理原则。新系统中，所有 `transition` 属性使用 `var(--dur-*) var(--ease-*)` 组合，如：
```css
transition: opacity var(--dur-fast) var(--ease-standard),
            transform var(--dur-normal) var(--ease-entrance);
```

### 2.4 Motion System（动效系统·Draft Desk 版）

#### 2.4.1 Interaction Thesis（动效三原则）

> **Visual Thesis**：深夜的书桌旁，所有运动都有物理原型——纸被放下、抽屉滑开、笔尖轻点、金属按键回弹。动效安静、有重量、可预期，像触碰实物而非点亮像素。
>
> **Content Plan**：
> - 入场：欢迎页序列、消息入场、面板/模态框出现
> - 响应：按钮/输入框/列表项的 hover/active 反馈
> - 状态：AI 思考、生成中、模式切换、文档切换
> - 空间：侧边栏抽屉、下拉菜单、选区浮层、toast 通知
>
> **三个核心动效理念**：
> 1. **物理性**：每个动效必须回答"这在模拟什么物理行为？"，否则删除
> 2. **入场即静**：元素出现时有动效，出现后保持绝对静止——台灯常亮不呼吸，木头静置不脉动
> 3. **时序层级**：不同类型的动效有严格的时长区间，微交互永远快于空间移动

#### 2.4.2 Duration Scale（时长系统）

动效时长不是随意选择的，它决定了"重量感"：

| 时长 | 用途 | 物理隐喻 | CSS 变量 |
|-----|------|---------|---------|
| **0ms** | 直接状态切换（窗口控制按钮、复选框选中） | 电灯开关——瞬间切换 | — |
| **100ms** | 即时反馈（按钮 active、光标闪烁） | 指尖触碰的瞬间 | `--dur-instant` |
| **150ms** | 微交互（hover 状态变化、输入框 focus 边框） | 手指按下到回弹的时间 | `--dur-fast` |
| **200ms** | 小元素入场（tooltip、浮层工具栏、toast） | 一张便签落到桌上 | `--dur-normal` |
| **250ms** | 面板/区域过渡（编辑面板展开、模态框出现、侧边栏切换） | 拉开抽屉 | `--dur-slow` |
| **300ms+** | 大区域移动/复杂编排（页面切换、欢迎页入场序列） | 翻开一本书的封面 | `--dur-entrance` |

**铁律**：响应式动效（hover/active）绝不超过 200ms；任何超过 400ms 的动效必须证明"为什么慢是必要的"。

#### 2.4.3 Easing Curves（缓动曲线系统）

缓动曲线模拟物理世界的加速度：

| 曲线 | CSS | 物理隐喻 | 用途 |
|-----|-----|---------|------|
| **Standard** | `cubic-bezier(0.16, 1, 0.3, 1)` | 物体在纸上滑动——开始有轻微加速度，结束柔和减速 | 绝大多数入场、出场、状态过渡 |
| **Entrance** | `cubic-bezier(0.0, 0, 0, 1)` | 物体从上方落下——重力加速，轻柔落地 | 元素从上方/外入场 |
| **Exit** | `cubic-bezier(0.16, 1, 0, 1)` | 物体被抽走——快速离开，不拖沓 | 元素消失、面板关闭 |
| **Linear** | `linear` | 匀速运动（仅用于程序性动画） | 打字光标闪烁、思考点依次出现 |

**禁止使用**：
- `ease-out-back` / `cubic-bezier(0.34, 1.56, 0.64, 1)`（弹性效果——物体不会穿过终点再弹回）
- `ease-in-out-back`（带回弹的双向弹性）
- `spring` 物理弹簧（书桌上的东西有阻尼，不会来回弹）

#### 2.4.4 Stagger & Choreography（编排规则）

当多个元素需要同时动效时，遵循"主从时序"：

1. **父元素先动**：容器先出现（opacity/scale），子元素再 stagger 入场
2. **Stagger 间隔**：列表项/菜单条目依次出现，间隔 20ms~30ms（不超过 50ms）
3. **最大总时长**：一个序列中所有元素的总入场时间不超过 400ms（避免用户等待）
4. **链式触发**：A 动效结束后再触发 B（如面板展开→内容淡入，间隔 80ms），不要同时开始
5. **出场反向**：元素消失时不需要 stagger，同时消失更快（比入场快 30%~50%）

**反面教材**：侧边栏展开时，里面的 20 个对话条目同时从左滑入——像一排士兵齐步走，不像自然的物理过程。正确做法：侧边栏容器先滑入（200ms），然后对话列表项从上方 stagger 落下（每项 150ms，间隔 20ms，总计不超过 300ms）。

#### 2.4.5 Component Motion Catalog（全组件动效清单）

以下是界面每个元素的动效规范，未列出的元素默认无动效。

##### A. 全局与基础

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| CSS 变量切换 | 主题/模式切换 | 无（颜色瞬间切换） | 0ms | — |
| 窗口控制按钮（最小化/最大化/关闭） | hover | background-color 变化 | 100ms | linear |
| 窗口控制按钮 | active | 无（即时响应） | 0ms | — |
| 滚动 | 用户滚动 | 原生惯性滚动，无自定义动效 | — | — |

##### B. 按钮与控件

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 所有按钮 | hover | background-color 微变，图标颜色变化 | 150ms | standard |
| 所有按钮 | active | `translateY(1px)`（按下 1px） | 100ms | standard |
| `.btn-primary` | hover | 黄铜色变亮（`--color-accent-hover`），金属反光感 | 150ms | standard |
| `.btn-primary` | active | translateY(1px) + 背景色略暗 | 100ms | standard |
| `.btn-secondary` / `.btn-ghost` | hover | 背景色从透明变为 `--color-bg-hover` | 150ms | standard |
| `.btn-danger` | hover | 红色变亮 | 150ms | standard |
| 图标按钮（`.icon-btn`/`.btn-icon`） | hover | 背景色圆角填充 + 图标颜色变亮 | 150ms | standard |
| 复选框/单选框 | 选中 | 颜色填充 + 勾选标记 scale(0)→scale(1) | 150ms | standard |
| 开关（toggle） | 切换 | 圆点 translateX + 背景色渐变 | 200ms | standard |

##### C. 输入区与表单

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 输入框/文本域 | focus | 边框色从 `--color-border-subtle` 变为 `--color-border-focus`，无外发光 | 150ms | standard |
| 输入框/文本域 | focus | 背景色微亮（`--color-bg-tertiary` → 亮半级） | 150ms | standard |
| 发送按钮 | 从 disabled→enabled | opacity 0.5→1，可点击 | 200ms | standard |
| 命令建议面板 | 出现 | opacity 0→1 + translateY(-4px)→translateY(0) | 150ms | entrance |
| 命令建议面板 | 消失 | opacity 1→0 + translateY(0)→translateY(-4px) | 100ms | exit |
| 附件 chip | 添加 | opacity 0→1 + scale(0.9)→scale(1) | 150ms | entrance |
| 附件 chip | 移除 | opacity 1→0 + scale(1)→scale(0.9) + width→0 | 200ms | exit |
| 附件 chip | hover | 背景色微亮 | 100ms | standard |
| 模式锁按钮（Ask/Edit 切换） | 点击 | 图标旋转 0→15deg→0（开锁/关锁的物理暗示）+ 颜色变化 | 300ms | standard |

##### D. 侧边栏与导航

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 侧边栏容器 | 展开/收起 | width 0→240px / 240px→0（不使用 translateX，避免 flex 布局问题） | 250ms | standard |
| 侧边栏遮罩（移动端） | 出现 | opacity 0→1 | 200ms | standard |
| 侧边栏遮罩（移动端） | 消失 | opacity 1→0 | 150ms | exit |
| 对话列表项 | hover | 背景色淡入 | 120ms | standard |
| 对话列表项 | 选中 | 左侧 2px 黄铜色边框 width 0→2px（或 opacity 0→1） | 150ms | standard |
| 文档树条目 | hover | 背景色淡入 | 120ms | standard |
| 文档树条目 | 选中 | 左侧黄铜色竖线 + 文字颜色变为 `--color-text-primary` | 150ms | standard |
| 项目下拉菜单 | 出现 | opacity 0→1 + translateY(-4px)→translateY(0) + scale(0.98)→scale(1) | 150ms | entrance |
| 项目下拉菜单 | 消失 | opacity 1→0 + translateY(-2px)→translateY(-4px) + scale(1)→scale(0.98) | 100ms | exit |
| 下拉菜单项 | hover | 背景色淡入 | 100ms | linear |
| 搜索框清除按钮 | 出现/隐藏 | opacity 0→1 / 1→0 + scale(0.8)→scale(1) | 150ms | standard |
| 配置警告徽章 | 出现 | 有内容时 opacity 0→1 | 200ms | standard |

##### E. 聊天区

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 用户消息 | 发送后 | opacity 0.9→1 + translateY(4px)→translateY(0) | 200ms | entrance |
| AI 消息容器 | 开始生成 | opacity 0→1 + translateY(8px)→translateY(0) | 250ms | entrance |
| AI 消息内容 | 流式输出 | 逐 token 追加，无额外动效（打字机效果本身就是动效） | — | — |
| AI 思考指示器 | 显示 | 三个圆点依次 opacity 0→1，间隔 250ms；循环但不"脉动" | 每点 250ms | linear |
| AI 思考指示器 | 完成→内容 | 指示器 opacity 1→0（100ms），然后内容淡入 | 100ms + 150ms | exit → standard |
| 工具调用状态 | 开始 | spinner 旋转（匀速）+ 文字淡入 | 文字 150ms | linear / standard |
| 工具调用状态 | 完成 | 文字变为完成状态（对勾淡入），不消失（保留执行历史） | 对勾 200ms | standard |
| 代码块 | 渲染完成 | 无动效（即时渲染，避免阅读中断） | 0ms | — |
| 引用块/列表 | 渲染完成 | 无动效 | 0ms | — |
| GDD 快速按钮（✨） | hover | 图标微微旋转（-5deg→0→5deg→0），模拟闪光感 | 600ms | standard（仅 hover 时播放一次） |
| 清空按钮 | hover | 图标颜色变为 error 色 | 150ms | standard |
| 聊天面包屑 | 项目/对话切换 | 文字内容 crossfade（旧文字 opacity 1→0，新文字 0→1） | 200ms | standard |

##### F. 文档预览区

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 文档切换 | 点击不同文档 | 内容区 crossfade（旧内容 opacity 1→0.8，新内容 0.8→1）+ 微 translateY(2px) | 200ms | standard |
| 文档加载中 | 首次打开 | 骨架屏或内容 opacity 0→1 | 200ms | standard |
| Markdown 正文 | 渲染 | 无入场动效（内容优先，不要让用户等文字出现） | 0ms | — |
| AI 修改预览卡片 | 出现 | opacity 0→1 + translateY(-4px)→translateY(0)，像一张新纸覆盖 | 200ms | entrance |
| AI 修改预览卡片 | 接受/拒绝 | 向上滑出 translateY(0)→translateY(-8px) + opacity 1→0 | 200ms | exit |
| 文档选区高亮 | 选中 | 背景色从透明变为黄铜色半透明 | 100ms | linear |
| 选区浮层工具栏 | 出现 | opacity 0→1 + translateY(4px)→translateY(0) | 150ms | entrance |
| 选区浮层工具栏 | 消失 | opacity 1→0 + translateY(0)→translateY(-2px) | 100ms | exit |
| 选区编辑面板 | 展开 | 从浮层尺寸展开到面板尺寸（width/height 过渡），内容区延迟 80ms 淡入 | 200ms + 80ms delay | standard |
| 选区编辑面板 | 关闭 | opacity 1→0 + scale(1)→0.98 | 150ms | exit |
| 选区编辑光标 | 生成中 | 黄铜色 `\|` 光标，1Hz 闪烁（opacity 1→0.3→1） | 1000ms 周期 | linear |
| 替换完成效果 | 接受替换 | 面板向上滑出（200ms exit），同时原文位置背景色 0→黄铜高亮→0（500ms） | 200ms + 500ms | exit → standard |
| 滚动同步 | 聊天↔文档 | 无动效（即时滚动） | 0ms | — |

##### G. 模态框与浮层

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 模态框遮罩 | 出现 | opacity 0→1（`--color-overlay`） | 200ms | standard |
| 模态框遮罩 | 消失 | opacity 1→0 | 150ms | exit |
| 模态框容器 | 出现 | opacity 0→1 + scale(0.96)→scale(1) + translateY(8px)→translateY(0) | 250ms | entrance |
| 模态框容器 | 消失 | opacity 1→0 + scale(1)→scale(0.96) + translateY(0)→translateY(4px) | 150ms | exit |
| 模态框内按钮 | hover/active | 同全局按钮规则 | — | — |
| Toast 通知 | 出现 | opacity 0→1 + translateX(20px)→translateX(0)（从右滑入） | 200ms | entrance |
| Toast 通知 | 自动消失 | opacity 1→0 + translateX(0)→translateX(20px)（向右滑出） | 200ms | exit |
| Toast 撤销按钮 | hover | 文字下划线 + 颜色变亮 | 100ms | standard |
| 右键菜单/上下文菜单 | 出现 | opacity 0→1 + scale(0.95)→scale(1) | 150ms | entrance |
| 右键菜单/上下文菜单 | 消失 | opacity 1→0 + scale(1)→scale(0.97) | 100ms | exit |

##### H. 欢迎页与空状态

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| 欢迎标记（✦/✧） | 入场 | opacity 0→1 + scale(0.5)→scale(1) + 轻微旋转（-10deg→0） | 400ms | entrance（延迟 100ms） |
| 欢迎标题 | 入场 | opacity 0→1 + translateY(12px)→translateY(0) | 300ms | entrance（延迟 200ms） |
| 欢迎描述 | 入场 | opacity 0→1 + translateY(8px)→translateY(0) | 300ms | entrance（延迟 300ms） |
| 欢迎 CTA 按钮 | 入场 | opacity 0→1 + translateY(6px)→translateY(0) | 300ms | entrance（延迟 400ms） |
| 快捷提示按钮组 | 入场 | stagger 依次 opacity 0→1 + translateY(4px)→0 | 每项 200ms，间隔 50ms | entrance（延迟 500ms 开始） |
| 页脚注释 | 入场 | opacity 0→1 | 300ms | standard（延迟 700ms） |
| 欢迎→聊天过渡 | 发送第一条消息后 | 欢迎内容 opacity 1→0 + translateY(0)→translateY(-8px)，然后聊天消息流入 | 200ms 退出 + 250ms 入场 | exit → entrance |
| 配置引导卡片 | 入场 | 同欢迎页序列，但更快（总时长 500ms） | — | entrance |
| 快捷提示按钮 | hover | 背景色变为 `--color-accent-bg` + 边框色变为 `--color-accent-border` | 150ms | standard |

##### I. 文档 AI 操作反馈

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| "AI 正在创建/修改文档"提示 | 出现 | 顶部横条从上方滑入（translateY -100%→0） | 200ms | entrance |
| "AI 正在创建/修改文档"提示 | 完成 | 横条向上滑出（translateY 0→-100%） | 200ms | exit |
| 字数变化指示器 | 更新 | 数字 crossfade（旧数字淡出，新数字淡入） | 200ms | standard |
| 版本回滚 | 执行后 | 文档内容 crossfade（同文档切换） | 200ms | standard |
| 文档创建成功 | 侧边栏出现新文档 | 新条目 stagger 插入（opacity 0→1 + translateX(-4px)→0） | 200ms | entrance |

##### J. GDD 流式生成

| 元素 | 触发 | 动效 | 时长 | 缓动 |
|-----|------|------|------|------|
| GDD 生成开始 | 触发 `/gdd` | 聊天区显示"正在生成 GDD..."提示 + 预览区出现加载状态 | 200ms | standard |
| 流式内容更新 | token 到达 | 内容直接追加（无逐字淡入——流式输出本身就是最自然的动效） | 0ms | — |
| GDD 生成完成 | 最后一个 token | 生成提示横条滑出 + 文档标题/内容 settle（无额外动效） | 200ms | exit |

#### 2.4.6 动效铁律（书桌版）

1. **物理性铁律**：每个动效必须能在真实书桌上找到对应行为。找不到的，删掉。
2. **无永久动效**：界面不能有永远在动的元素。台灯常亮不呼吸，木头静置不脉动，图标不旋转，背景不流动。
3. **微交互速度铁律**：hover/active 反馈 ≤ 150ms。超过 200ms 的响应让人感觉"卡"。
4. **禁止清单**：
   - ❌ 辉光/发光 box-shadow 动画（物体不发光）
   - ❌ 弹性/弹跳动画（书桌上的东西有重量，不弹）
   - ❌ 3D 翻转/旋转（除了装饰性胶带和图标微旋转）
   - ❌ 扫描线/网格滚动/粒子效果（这是物理桌面，不是屏幕）
   - ❌ 持续旋转的 spinner（AI 思考用三个依次点，不用转圈）
   - ❌ 模糊背景叠加大量动画（模糊已经很昂贵了，不要加动效）
   - ❌ 多个元素同时做不同方向的动效（视觉混乱）
5. **可中断性**：所有动效必须可被用户操作中断（Esc 关闭面板、输入新消息打断 AI 等），中断时动效立即跳到最终状态或平滑反向，不要让用户等动效结束。
6. **prefers-reduced-motion**：尊重系统 `prefers-reduced-motion: reduce` 设置。开启时：
   - 所有入场/出场动效改为 opacity 0↔1 切换（无位移、无缩放），时长 100ms
   - 关闭所有 stagger 编排
   - 关闭思考指示器的点动画（改为静态文字"思考中..."）
   - 关闭欢迎页入场序列（直接显示）
   - 保留 hover/active 反馈（这些对可用性至关重要）

#### 2.4.7 核心动效（具象命名）

为方便沟通，以下高频动效使用具象命名：

1. **台灯常亮（Desk Lamp Glow）**：输入区和文档区的暖光晕是静态 CSS radial-gradient，不脉动、不闪烁
2. **按键回弹（Key Press）**：按钮 active 时 `translateY(1px)`，释放后回弹，模拟物理按键
3. **纸张落下（Page Fall）**：新消息/浮层/小元素入场——opacity + 微 translateY，无弹性，像纸落到桌上
4. **抽屉滑动（Drawer Slide）**：侧边栏、面板展开——宽度/transform 过渡，像拉开抽屉
5. **笔尖轻点（Pen Tap）**：AI 思考时三个圆点依次出现，像笔尖在纸上轻点思考
6. **便签贴上（Note Place）**：选区编辑面板展开——从浮层尺寸展开，像在纸上贴一张便签
7. **新纸覆盖（Sheet Replace）**：接受 AI 替换时——旧内容位置高亮后渐隐为新内容，像用新纸盖住旧纸
8. **台灯照亮（Lamp Reveal）**：欢迎页 stagger 入场序列——从上到下依次亮起，像台灯逐渐照亮桌面

### 2.5 文案风格（Desk Copy）

所有界面文案遵循**手稿式写作风格**：

- 像人对人说话，不像机器对人输出
- 直接、简洁、有温度，避免技术术语
- 不用 `[SYSTEM]`、`>`、`//` 等终端符号
- 不用全大写常量名（`NO_DOCUMENT`）
- 欢迎语是自然语言（"构思你的游戏"），不是系统通告（"SYSTEM READY"）
- 按钮是动作动词（"创建项目"、"生成 GDD"），不是命令（"INIT"、"GDD"）
- 辅助说明用小写中文，不用代码注释风格
- ✦ 和 ✧ 星标符号作为唯一装饰性符号，像手稿上的标记

**对比示例**：

| 位置 | Neon Codex（旧） | Draft Desk（新） |
|-----|-----------------|-----------------|
| 欢迎标题 | `[SYSTEM] LINGGAN CONSOLE v0.1.0` | 构思你的游戏 |
| 无项目按钮 | `> INIT 初始化第一个项目` | 创建第一个项目 |
| 无文档提示 | `NO_DOCUMENTS > 生成第一个GDD文档` | 开始对话生成第一个文档 |
| 对话列表空 | `> 点击 + 新建会话` | 点击 + 新建会话 |
| AI欢迎 | `[SYSTEM] LINGGAN AI CORE v0.1 ONLINE` | 你好！我是灵感 GDD 助手 |
| 页脚注释 | `// 所有数据本地存储 · 仅LLM调用时联网` | 数据完全存储在本地，仅在调用 AI 时联网 |

### 2.6 Hard Rules（硬性规则·禁止清单）

以下是基于 frontend-skill 结合 Draft Desk 美学的绝对禁止项，任何 UI 决策违反以下规则都需要重新论证：

1. **默认不用卡片**（No cards by default）
   - 卡片仅用于"卡片本身就是交互单元"的场景（如附件 chip、可拖拽的文档块）
   - 工作区、预览区、侧边栏等布局区域禁止用卡片包裹
   - 如果一个区域去掉卡片边框/阴影后仍然意义清晰，必须去掉卡片

2. **默认不用边框**（Borders are last resort）
   - 优先使用背景色差异（10~20 亮度差）、留白、对齐来分割区域
   - 仅在两个区域背景色无法区分时，才使用极细（1px）的 `--color-border-subtle`
   - 禁止多层边框嵌套（边框内再套边框）

3. **单一强调色铁律**（One accent color only）
   - 所有交互、选中、AI 激活、重点标记统一使用黄铜色系（`#D4A853` 及其变体）
   - 语义色（成功/警告/错误）仅用于状态反馈，不用于装饰或交互
   - 禁止引入蓝、紫、青、绿等"科技感"色相作为点缀

4. **一个区域一个核心想法**（One dominant idea per section）
   - 每个面板/区块在同一时间只能有一个视觉焦点
   - 禁止在输入区同时堆叠多个 primary 按钮
   - 禁止在空状态同时展示多个主要 CTA

5. **无永久动效**（No perpetual motion）
   - 界面不能有永远在动的元素（呼吸灯、脉动、持续旋转、扫描线）
   - 台灯是常亮的，不闪烁；木头是静止的，不呼吸
   - 所有动效必须有明确的开始和结束，且可被中断

6. **无辉光/无弹跳**（No glow, no bounce）
   - 禁止 `box-shadow` 发光效果（物理世界中物体不发光）
   - 禁止弹性动画（`ease-out-back`、spring）——书桌上的东西有重量，不弹
   - 禁止大面积渐变背景作为装饰

7. **文案必须是产品语言**（Utility copy over marketing copy）
   - 工作台界面不说"赋能""智能""革命性"这类营销词
   - 按钮是动作动词（"创建项目""替换"），不是抽象概念
   - 说明文字解释"这是什么/能做什么"，不是"为什么我们很棒"
   - 如果一句话删掉不影响功能，考虑删掉

8. **衬线/无衬线分工明确**（Two typefaces max）
   - 衬线（Fraunces）：文档正文、大标题、Logo、欢迎语——承载"手稿/印刷"语义
   - 无衬线（Inter）：UI 控件、按钮、侧边栏、聊天消息、输入框——承载"功能/交互"语义
   - 等宽（JetBrains Mono）：仅代码块、命令、技术标识
   - 禁止在 UI 控件上使用衬线体，禁止在文档正文中使用无衬线体

### 2.7 Litmus Checks（石蕊测试·设计验收清单）

每次 UI 改动完成后，用以下问题快速验证：

- [ ] **品牌识别**：第一眼看到界面，能否认出是"灵感"而非其他 AI 工具？（暖棕+黄铜+衬线三要素必须同时存在）
- [ ] **视觉锚点**：当前页面有一个明确的视觉焦点吗？用户第一眼知道该看哪里吗？
- [ ] **扫描可读性**：只看标题、按钮、图标，不读正文，能理解页面结构吗？
- [ ] **卡片必要性**：每个卡片去掉边框/阴影后，界面是否仍然清晰？如果是，去掉卡片。
- [ ] **动效价值**：每个动效是否在模拟物理行为？如果去掉它，用户会困惑"发生了什么"吗？如果不会，去掉动效。
- [ ] **去装饰测试**：把所有阴影、渐变、装饰线都去掉，设计仍然成立吗？如果依赖装饰才好看，说明层级有问题。
- [ ] **长时间舒适**：注视界面 30 秒，眼睛有疲劳感吗？有元素在"跳"或者"抢注意力"吗？
- [ ] **书桌隐喻一致性**：这个元素像书桌上的物理物件吗？如果是屏幕/数字世界特有（辉光、扫描线、霓虹），删掉它。

---

## 3. 当前问题诊断与优化决策

> ✅ 标记表示已实施完成。

### 3.1 问题 P0：文档预览区被包成卡片 ✅ 已完成（2026-07-11）

**现状**：`.doc-preview-card` 把右侧整个文档预览区包成卡片。

**问题**：
- 右侧预览区本身就是工作区，不是需要浮起的独立单元
- 卡片边框/阴影与中间聊天区形成割裂，破坏"文档常驻"的沉浸感
- 与 frontend-skill "No cards by default" 冲突

**决策**：移除 `.doc-preview-card` 外壳，将右侧改为干净的滚动区域 + 顶部工具栏。

**实施**：
- 删除 `.doc-preview-card` 的边框/背景/阴影
- 保留 `.doc-preview-header` 作为顶部工具栏
- 工具栏与内容区用 1px 底部分隔线或仅背景色差异分隔

**代价/风险**：
- 需要调整选区编辑面板、AI 预览卡片的定位基准
- 部分用户可能觉得"没有边界"，但长期使用会获得更大视野

---

### 3.2 问题 P0：三栏边框过多 ✅ 已完成（2026-07-11）

**现状**：侧边栏、聊天区、预览区都有独立边框。

**问题**：
- 深色界面变成"格子界面"
- 边框抢夺了用户对内容的注意力

**决策**：用背景色差异替代大部分边框。

**实施**：
- 侧边栏使用 `--color-bg-secondary`
- 主聊天区使用 `--color-bg-primary`
- 右侧预览区使用 `--color-bg-secondary`
- 只保留侧边栏与主工作区之间的一条分隔线

**验证标准**：
- 关闭所有边框后，三栏仍然能被清晰识别
- 注视界面 3 秒后，视线自然落在聊天内容或文档内容上

---

### 3.3 问题 P1：消息气泡卡片化 ✅ 已完成（2026-07-11）

**现状**：`.message-bubble` 有圆角、背景色、padding，像聊天气泡卡片。

**决策**：
- 用户消息右对齐但无气泡背景，仅文字
- AI 消息左对齐，头像+文字，无气泡
- 移除消息之间的多余分割线

---

### 3.4 问题 P1：输入区边框过重 ✅ 已完成（2026-07-11）

**现状**：输入框有明显边框和阴影。

**决策**：
- 输入区使用 `--color-bg-tertiary` 背景，仅 1px `--color-border-subtle` 底边线
- Focus 时边线变为黄铜色，无外发光（改为微亮背景）
- 移除 box-shadow

---

## 4. 实施优先级（2026-07-12 更新）

### P0 — 已完成（Draft Desk 视觉重构，2026-07-11）

- ✅ 定义 Draft Desk 视觉命题（颜色/字体/材质/动效）
- ✅ 重构 CSS 变量（暖棕色系 + 黄铜 Accent）
- ✅ 引入 Fraunces + Inter + JetBrains Mono 字体
- ✅ 文档正文改用 Fraunces 衬线体
- ✅ 移除所有辉光（glow）效果
- ✅ 移除 CRT 扫描线和网格背景
- ✅ 添加台灯光晕氛围层
- ✅ 更新所有 JS 文案（终端→手稿风格）
- ✅ 更新 HTML 空状态内容
- ✅ 移除文档预览区卡片外壳
- ✅ 移除三栏多余边框
- ✅ 消息气泡去卡片化
- ✅ 输入区边框轻量化
- ✅ 前端模块化拆分（单文件 → 多 JS 模块）

### P0 — 进行中：选区编辑视觉落地（Selection Edit Visual Polish）

> 选区编辑交互逻辑已实现（selection-edit.js），当前需要将视觉升级为"便签纸"样式，
> 这是 Draft Desk 美学在核心交互场景的最高优先级应用。
> 设计规格详见第 6.8 节「便签纸视觉规范（精确实现稿）」。

核心视觉任务：
- [ ] 浮层工具栏（Bubble Toolbar）升级为"金属边便签"样式
- [ ] 编辑面板升级为"米黄色便签纸 + 胶带"视觉（打破暗色主题）
- [ ] Diff 预览区域双栏布局（原文/新文）
- [ ] AI 思考/生成状态的"笔尖轻点"动效
- [ ] 替换动效："新纸覆盖"过渡
- [ ] Ask/Edit 模式视觉差异化（Ask 模式显示🔒）
- [ ] 撤销 toast 样式（"角落小标签"）

### P1 — 排版与留白精细化

- [ ] 文档 Markdown 排版审计（标题层级、段落间距、引用块、列表密度）
- [ ] 聊天消息流排版（行高、回复间距、工具调用结果样式）
- [ ] 侧边栏信息密度优化（对话列表项、文档树条目高度与间距）
- [ ] 欢迎页/空状态构图优化（更强视觉锚点、品牌名第一焦点、单一主 CTA）
- [ ] 对话列表项 hover/active 状态微调（更柔和的背景变化）
- [ ] 文档树条目选中状态优化（黄铜色左边框而非背景高亮）
- [ ] 思考指示器从脉冲动画改为三个点依次出现
- [ ] 模态框圆角微调（从 8px 改为 6px，更"实物"感）
- [ ] 滚动条样式细化（更细、更暗）

### P2 — 去卡片化审计与视觉清理

- [ ] 审计所有 `.card`/`.panel` 类元素，移除不必要的边框/阴影
- [ ] 下拉菜单、项目切换器轻量化（减少阴影厚度，用层级替代）
- [ ] 按钮系统一致性检查（确保所有按钮遵循 `.btn-primary`/`.btn-secondary` 规范）
- [ ] 文档标题使用 Fraunces Italic
- [ ] AI 头像重新设计（暖色调手稿风格，非霓虹感）

### P3 — 系统性动效与氛围增强

- [ ] 侧边栏展开/收起的抽屉滑动动效（已基础实现，需微调缓动曲线）
- [ ] 文档创建/切换的淡入过渡
- [ ] 模态框出现/消失的 Presence 动效
- [ ] 欢迎页书桌一角极简线条插画（装饰性，低优先级）
- [ ] 主题切换（预留，但 Phase 1 仅做暗色）

---

## 5. 验证标准

### 5.1 视觉自洽性检查

- [ ] 界面中所有颜色都来自 CSS 变量，无硬编码颜色
- [ ] 所有强调色元素都是黄铜色系，无其他"跳色"
- [ ] 衬线体仅用于文档正文和大标题，UI 控件统一使用 Inter
- [ ] 等宽字体仅出现在代码块中
- [ ] 无辉光、无扫描线、无网格、无大写终端文案
- [ ] 所有文案读起来像自然语言，不像系统输出
- [ ] 所有动效时长/缓动都使用 CSS 变量（`--dur-*`、`--ease-*`），无硬编码 `transition: 200ms`

### 5.2 体验检查

- [ ] 第一眼能区分三栏（侧边栏/聊天/预览），不需要看边框
- [ ] 长时间注视（30秒）不觉得刺眼或疲劳
- [ ] 所有可交互元素（按钮、链接、输入框）都有明确的视觉反馈
- [ ] 空状态文案清晰告知用户下一步该做什么
- [ ] 响应式动效（hover/active）≤ 150ms，没有持续的动画干扰阅读
- [ ] 没有元素永远在动（无呼吸灯、无脉动、无旋转 spinner）
- [ ] 所有动效可被 Esc 或用户操作即时中断

### 5.3 主题契合度检查

- [ ] 界面让人联想到"深夜写作"而非"操作电脑"
- [ ] 文档区看起来像"被灯光照亮的手稿"而非"屏幕上的文字"
- [ ] 黄铜色让人想到金属物件（台灯、镇纸、钢笔），而非"科技感点缀色"
- [ ] 整体气质是安静内敛的，不是炫酷张扬的
- [ ] 每个动效都能说出"这在模拟什么物理行为"

### 5.4 动效石蕊测试（Motion Litmus）

对每个动效回答以下问题，任何一个答案是"否"则删除或修改该动效：

1. **物理性**：这个动效能在真实书桌上找到对应行为吗？
2. **必要性**：如果去掉这个动效，用户会困惑"发生了什么"吗？
3. **速度感**：hover/active 反馈是否在 150ms 内完成？
4. **安静度**：动效停止后界面是否完全静止（无余震、无脉动）？
5. **可中断性**：用户能否在动效进行中打断它？
6. **无弹跳**：是否使用了任何弹性/回弹/spring 曲线？（必须是"否"）
7. **无辉光**：是否使用了发光 box-shadow 动画？（必须是"否"）
8. **prefers-reduced-motion**：在系统开启"减少动态效果"时，动效是否优雅降级？

---

## 6. 选区编辑交互设计（Selection Edit）

> 状态：设计定稿（2026-07-12）
> 目标：实现"选中即改"的迭代一等交互，对标 Cursor Inline Edit
> 核心心智：**在纸上贴便签修改**——不是弹出对话框，不是跳转新页面，而是在选中位置旁放一张可编辑的便签纸

### 6.1 设计命题（Interaction Thesis）

> *"你在稿纸上选中一段文字，在旁边贴一张黄色便签，写上修改建议，然后要么接受建议替换原文，要么把便签撕掉。整个过程中，你的视线不需要离开稿纸。"*

拆解为三个动效/交互原则：
1. **物理性**：选区浮层和编辑面板像纸/便签一样有"出现"和"放置"的感觉，不是数字弹窗
2. **就地性**：所有交互发生在选区附近，不跳转、不弹出全屏模态框、不遮挡核心内容
3. **可逆性**：每一步都有明确的回退路径，接受/拒绝/撤销都是一个点击

### 6.2 交互流程（Interaction Flow）

```
[1. 选区出现] → [2. 浮层工具栏显示] → [3. 用户输入指令] → [4. AI 思考状态] → [5. 建议预览/Diff] → [6. 用户决策]
```

#### 阶段 1：文本选区（Text Selection）
- 用户在文档预览区选中文字
- 选区高亮使用黄铜色半透明背景（`--color-accent-selection`），不是浏览器默认蓝色
- 选中 0.3~0.5 秒后（防止误触），在选区末端出现浮层工具栏
- 鼠标移出选区 2 秒后或点击其他区域，浮层消失（选区保留）

#### 阶段 2：浮层工具栏（Bubble Toolbar）
- **位置**：选区上方或下方（视位置自动翻转，避免超出视口），距选区 8px
- **样式**：
  - 背景：`--color-bg-elevated`（深棕木质，比文档区亮一级）
  - 1px 黄铜色描边（`--color-accent-border`）——模拟金属边框
  - 无模糊阴影，用 2px 向下偏移（`translateY(2px)`）模拟放在纸上的立体感
  - 圆角：6px
  - 内部按钮：图标按钮，hover 时黄铜色背景微亮
- **按钮（从左到右）**：
  1. ✨ AI 改写（主按钮，黄铜色背景）——点击打开编辑面板
  2. ✂️ 剪切 / 📋 复制（标准编辑，按需显示）
  3. （无其他装饰性按钮——一个区域一个核心动作：AI 改写）
- **动效**：
  - 出现：150ms ease-out，opacity 0→1 + translateY(4px)→translateY(0)——像一张便签从上方轻轻落下
  - 消失：100ms ease-in，opacity 1→0 + translateY(0)→translateY(-2px)
  - 禁止弹跳/弹性动画

#### 阶段 3：编辑面板（Edit Panel / "便签纸"）
点击 AI 改写后，浮层工具栏展开为编辑面板：

- **位置**：紧贴选区上方或下方，与选区左对齐（或右对齐，视空间调整）
- **宽度**：min(520px, 视口宽度 - 48px)
- **样式**（核心视觉——"便签纸"）：
  - 背景：`#F5EDE0`（暖米黄色，像真实便签纸，**打破暗色主题**——便签本身是浅色的，贴在深色桌面上）
  - 文字颜色：`#2A2520`（深棕近黑，纸上的墨迹）
  - 左上角贴一张"胶带"：8x20px 的半透明黄铜色条，45 度旋转，模拟纸胶带固定
  - 底部/右侧有极淡的阴影，模拟纸张厚度
  - 边框：无——纸不需要边框
- **内部结构**：
  ```
  ┌─────────────────────────────────────┐
  │  ▯  (胶带)                          │
  │                                     │
  │  [输入框：告诉 AI 如何改写...]       │
  │                                     │
  │  [生成中状态/建议预览区域]           │
  │                                     │
  │  [取消]  [接受并替换] (Ask模式)      │
  │  [取消]  [替换] (Edit模式，默认聚焦) │
  └─────────────────────────────────────┘
  ```
- **字体**：输入框使用 Inter（无衬线），生成预览使用 Fraunces（衬线，与文档一致）
- **动效**：
  - 展开：从浮层工具栏的尺寸，200ms cubic-bezier(0.16, 1, 0.3, 1) 展开为面板尺寸——像拉开一张折叠的便签
  - 关闭：150ms ease-in，opacity 0→1 + scale(0.98)→1
  - 内容区域淡入：面板展开后 80ms，内容开始淡入

#### 阶段 4：AI 思考/生成状态
- **状态 1：思考中（Thinking）**
  - 输入框下方显示三个小圆点依次淡入（每个间隔 250ms），像笔尖在纸上轻点思考
  - 文字："AI 正在思考..."（Inter，13px，深棕灰 `#6B5D4D`）
  - 取消按钮可点击（中断生成）
  - 接受按钮 disabled
  
- **状态 2：生成中（Streaming）**
  - 建议内容以打字机效果逐字出现（20~40ms 间隔，与聊天流式一致）
  - 文字末尾有一个闪烁的黄铜色光标（`|`），1Hz 闪烁——像笔在书写
  - 不显示"AI 说话"的前缀，直接展示改写后的内容
  - 生成过程中，Esc 或点击取消可中断

#### 阶段 5：建议预览（Diff Preview）
- **接受前**：生成的建议内容显示在便签纸内，原文保持不动
- **接受替换时（Edit 模式）**：
  - 便签纸 200ms 向上滑动 4px + 透明度→0
  - 同时原文位置高亮为黄铜色（200ms），然后过渡为新内容
  - 高亮渐隐（300ms）——像用新纸盖住旧内容
- **Ask 模式下**：
  - 便签纸不自动消失
  - 按钮：[复制建议] [插入到文档] [取消]——需要用户手动点击
  - 不支持 Enter 快捷键（Ask 模式核心原则：不自动修改文档）

#### 阶段 6：完成与回退
- 替换完成后，右下角显示一个 3 秒的 toast："已替换 · 撤销"
- 点击"撤销"立即回滚（调用版本回滚或 undo）
- toast 样式：深棕背景 + 黄铜色文字，像贴在角落的小标签

### 6.3 Ask/Edit 模式差异化

| 维度 | Edit 模式（默认） | Ask 模式 |
|-----|------------------|---------|
| 按钮默认聚焦 | "替换"按钮聚焦，支持 Enter 一键确认 | 无默认聚焦，需手动点击 |
| 快捷键 | Enter = 替换，Esc = 取消 | Esc = 取消，Enter = 换行（在输入框） |
| 按钮文字 | "替换"（直接动作） | "插入到文档" / "复制建议"（明确操作） |
| 替换后行为 | 立即替换原文，显示撤销 toast | 不自动替换，用户选择 |
| 面板样式 | 便签纸样式（一致） | 便签纸样式（一致），但顶部有🔒图标 |

### 6.4 快捷键映射

| 快捷键 | 场景 | 行为 |
|-------|------|------|
| Ctrl+K | 文本被选中时 | 直接打开选区编辑面板（不显示浮层工具栏），输入框聚焦 |
| Ctrl+Shift+E | 文本被选中时 | 同上（备用快捷键） |
| Ctrl+K | 无选区时 | 保持原有行为：聚焦搜索框 |
| Esc | 面板打开时 | 关闭面板，取消生成（如果有），选区保留 |
| Enter | Edit 模式+面板打开+生成完成 | 执行替换 |
| Shift+Enter | 面板打开时 | 输入框换行（不触发替换） |

### 6.5 选区匹配策略（后端辅助）

> 这部分是技术实现，非视觉，但影响交互可靠性，必须记录。

- 前端捕获选区时，同时取选区前后各 50 字符作为上下文锚点
- 后端通过四层 fallback 策略定位原文：
  1. 三锚点精确匹配（前50字 + 选中文本 + 后50字）
  2. 双锚点匹配（前+后上下文）
  3. 唯一精确匹配（选中文本在文档中唯一出现）
  4. 评分模糊匹配（上下文相似度最高）
- 如果匹配失败，前端显示"无法定位原文位置，请重新选择"

### 6.6 选区编辑动效清单（Motion Checklist）

> 完整动效规范见 §2.4.5.F 文档预览区，以下为选区编辑专章快速参考。
> 所有动效遵循 §2.4 动效系统的统一时长/缓动/物理隐喻规则。

| 动效 | 时长 | 缓动 | 物理隐喻 | 命名 |
|-----|------|------|---------|------|
| 浮层工具栏出现 | 150ms | entrance | 便签落下 | 纸张落下 |
| 浮层工具栏消失 | 100ms | exit | 便签抽走 | — |
| 面板展开（浮层→便签） | 200ms | standard | 折叠纸展开 | 便签贴上 |
| 面板内内容淡入 | 150ms（延迟80ms） | standard | 墨迹显现 | — |
| 面板关闭 | 150ms | exit | 纸被合上 | — |
| 思考指示器（三点） | 每点 250ms | linear | 笔尖轻点 | 笔尖轻点 |
| 流式生成光标 | 1Hz 闪烁 | linear | 笔在书写 | — |
| 接受替换（面板滑出） | 200ms | exit | 便签抽走 | — |
| 接受替换（原文高亮） | 500ms | standard | 新纸覆盖 | 新纸覆盖 |
| 按钮按下 | 100ms | standard | 按键下沉 | 按键回弹 |
| 胶带装饰（静态） | 无动效 | — | 纸胶带固定便签 | — |

**所有动效共同铁律**：
- 没有弹性/弹跳
- 没有辉光/发光
- 没有 3D 翻转/旋转（除了左上角静态胶带装饰为 45°）
- 所有动效可被 Esc 或用户操作中断
- 状态过渡 ≤ 250ms，响应式反馈 ≤ 150ms
- 遵循 §2.4.6 动效铁律全文

### 6.7 拒绝的设计方案（反模式）

以下方案在设计过程中被考虑但明确拒绝，记录原因避免回退：

| 方案 | 拒绝原因 |
|-----|---------|
| Popover/tooltip 样式的浮层（带箭头指向选区） | 箭头是 UI 控件语言，不是物理书桌语言；便签不需要"指向"什么，它就放在那里 |
| 弹出对话框模态框 | 阻断心流，用户视线离开文档，与"就地编辑"心智矛盾 |
| 右侧/侧边面板展示修改建议 | 割裂选区和修改的空间关系，像在另一个房间改稿子 |
| 辉光/高亮包围选区 | 辉光是屏幕语言，不是物理桌面语言，且长时间注视疲劳 |
| 用蓝色/青色作为选区高亮 | 打破单一黄铜强调色原则，且蓝色是浏览器默认色，无品牌识别 |
| Edit 模式下也要求点击确认 | Edit 模式是"AI 可写"模式，多一次点击是不必要的摩擦；Enter 一键确认是高效工作流 |
| Ask 模式下也允许 Enter 替换 | Ask 模式是安全锁，误触 Enter 自动替换会破坏安全感 |

---

### 6.8 便签纸视觉规范（精确实现稿）

> 本节是选区编辑视觉落地的**精确规格**，所有 CSS 样式必须严格遵循。
> 核心设计决策：**选区编辑面板打破暗色主题**——它是一张贴在深色书桌上的浅色便签纸，
> 这是整个界面中唯一的亮色交互元素，形成强烈的视觉焦点。

#### 6.8.1 新增 CSS 变量（便签纸配色系统）

```css
/* 便签纸系统（Sticky Note System）—— 选区编辑面板专用 */
--color-note-bg:           #F2E8D5;   /* 便签纸米黄底色（略带暖意的旧纸色） */
--color-note-bg-hover:     #EDE2CC;   /* 便签纸 hover 状态（微暗） */
--color-note-text:         #2C2520;   /* 纸上墨迹（深棕近黑，非纯黑） */
--color-note-text-secondary: #6B5D4D; /* 纸上次要文字（铅笔灰） */
--color-note-tape:         rgba(180, 140, 80, 0.55);  /* 半透明纸胶带（黄铜色家族） */
--color-note-border-old:   rgba(139, 94, 60, 0.25);   /* 原文侧删除线颜色（砖红淡色） */
--color-note-border-new:   rgba(107, 143, 78, 0.4);   /* 新文侧添加线颜色（墨绿淡色） */
--color-note-shadow:       rgba(20, 15, 10, 0.4);     /* 纸张投影（深棕，模拟纸的厚度） */
```

**设计推导**：
- 便签纸是物理世界中真实存在的物件（米黄色便利贴），颜色取真实便签纸色温（~3500K 暖黄）
- 不使用纯白（`#FFFFFF`）——白色便签在暖深色桌面上过于刺眼，米黄色更柔和、更像真实旧纸
- 不使用纯黑文字——深棕色（`#2C2520`）在米黄纸上更柔和，像墨水而非像素
- 胶带是半透明的——物理世界中纸胶带贴在纸上是半透明的，不是纯色块

#### 6.8.2 浮层工具栏（Bubble Toolbar）样式

**类名**：`.selection-edit-bubble`

```
位置：absolute，选区下方 6px（或上方，视视口位置自动翻转）
尺寸：高度 34px，宽度自适应内容
```

| 属性 | 值 | 说明 |
|-----|----|------|
| background | `--color-bg-elevated` | 深棕木质面板（与文档区同色系，不是便签色——bubble 是金属工具，不是纸） |
| border | `1px solid var(--color-accent-dim)` | 黄铜色细描边（金属边框） |
| border-radius | `6px` | 实物圆角，不是 UI 控件的大圆角 |
| box-shadow | `0 2px 8px var(--color-note-shadow)` | 向下投影，模拟浮在纸上的金属片 |
| padding | `4px` | 内边距紧凑 |
| z-index | `100` | 高于文档内容 |
| animation | `bubbleAppear 150ms ease-out forwards` | 落下动效 |

**按钮**（`.selection-edit-bubble-btn`）：
- 高度 26px，padding: 4px 10px
- 黄铜色背景 `--color-accent` + 深棕文字 `--color-bg-primary`
- 图标+文字间距 6px，字体 13px Inter
- hover：背景变亮 `--color-accent-hover`，translateY(-1px)
- active：translateY(0)
- 无其他按钮——单一核心动作：AI 改写

**拒绝带箭头的 tooltip 样式**：bubble 不需要"指向"选区的小三角箭头——便签放在纸上不需要指向，箭头是 UI 控件语言，不是物理语言。

#### 6.8.3 编辑面板（Edit Panel / 便签纸主体）样式

**类名**：`.selection-edit-panel`

```
位置：absolute，紧贴选区下方（或上方），与选区左对齐
宽度：min(520px, 视口宽度 - 48px)
最大高度：70vh，超出内部滚动
```

| 属性 | 值 | 说明 |
|-----|----|------|
| background | `var(--color-note-bg)` | 米黄色便签纸——打破暗色主题的唯一亮色 |
| color | `var(--color-note-text)` | 深棕墨迹文字 |
| border-radius | `2px 2px 3px 3px` | 微微不规则圆角，像真实纸张切割（非完美圆角） |
| box-shadow | `0 4px 16px var(--color-note-shadow), 0 1px 3px rgba(0,0,0,0.2)` | 双层阴影：近距离模糊模拟纸的厚度，远距离投影模拟悬浮高度 |
| padding | `0` | 胶带、header、内容区各自管理 padding |
| font-family | `var(--font-body)` | UI 部分用 Inter |
| transform-origin | `top center` | 展开动效起点 |
| z-index | `101` | 高于 bubble |
| overflow | `hidden` | 裁剪胶带旋转溢出 |

**左上角胶带**（`.selection-edit-panel::before` 伪元素）：
```css
content: '';
position: absolute;
top: -8px;
left: 24px;
width: 40px;
height: 18px;
background: var(--color-note-tape);
transform: rotate(-3deg);
border-radius: 1px;
/* 胶带边缘微微不规则，模拟手撕效果 */
box-shadow: 0 1px 2px rgba(0,0,0,0.1);
```

**设计说明**：
- 胶带不在正中间——真实贴便签时胶带会偏一点，不在正上方
- -3 度旋转——微微倾斜，模拟手贴时的不完美
- 半透明——纸胶带是半透明的，可以看到下面的纸色

#### 6.8.4 面板内部布局

**Header 区域**（`.selection-edit-panel-header`）：
- padding: 12px 16px 8px
- display: flex, align-items: center, gap: 8px
- 图标：wand-2，14px，颜色 `--color-accent`（黄铜色，在米黄纸上像金属徽章）
- 标题文字：14px Inter，font-weight 600，`var(--color-note-text)`
- Ask 模式：在标题旁显示 🔒 图标 + "只读预览" 小字（`var(--color-note-text-secondary)`）
- 选中字数：右侧，12px，`var(--color-note-text-secondary)`
- 关闭按钮：右侧，32px 圆形按钮，hover 时背景 `rgba(0,0,0,0.06)`

**输入阶段（无结果时）**：
- 输入框容器：padding: 0 16px 16px
- 输入框（`#selectionEditInput`）：
  - 宽度 100%
  - 背景：`rgba(0,0,0,0.04)`——像铅笔在纸上轻轻画的线框
  - border：`1px solid rgba(0,0,0,0.1)`，focus 时 `var(--color-accent)`
  - border-radius: 4px
  - padding: 10px 12px
  - font-size: 14px Inter
  - color: `var(--color-note-text)`
  - placeholder: `var(--color-note-text-secondary)`
  - outline: none
- 提交按钮：输入框右侧，黄铜色主按钮

**Diff 预览阶段（生成中/完成后）**：
- Diff 容器（`.selection-edit-diff`）：
  - padding: 0 16px 12px
  - display: flex（双栏并排）
  - gap: 12px
  - 小屏（<480px）：flex-direction: column（上下堆叠）

- 原文侧（`.selection-edit-diff-old`）：
  - flex: 1
  - background: `rgba(180, 80, 80, 0.06)`——极淡砖红底
  - border-left: 3px solid `var(--color-note-border-old)`——删除线色
  - padding: 10px 12px
  - border-radius: 0 3px 3px 0
  - font-family: `var(--font-display)`——Fraunces 衬线体，与文档一致
  - font-size: 14px
  - line-height: 1.7
  - color: `var(--color-note-text-secondary)`——灰色，像被划掉的文字
  - text-decoration: line-through 可选（但可能过强，仅在 hover 时显示删除线）

- 新文侧（`.selection-edit-diff-new`）：
  - flex: 1
  - background: `rgba(107, 143, 78, 0.08)`——极淡墨绿底
  - border-left: 3px solid `var(--color-note-border-new)`——添加线色
  - padding: 10px 12px
  - border-radius: 0 3px 3px 0
  - font-family: `var(--font-display)`——Fraunces 衬线体
  - font-size: 14px
  - line-height: 1.7
  - color: `var(--color-note-text)`——深色，新文字清晰可读
  - min-height: 60px

**思考指示器**（生成中，新文侧内）：
- 三个小圆点（`.thinking-dot`），直径 6px，`var(--color-note-text-secondary)`
- 依次淡入：每个点 opacity 0→1，间隔 250ms，循环
- 文字 "AI 正在思考..." 在点右侧，12px，`var(--color-note-text-secondary)`

**流式光标**（`.ai-cursor`，生成中）：
- 宽度 2px，高度 1em
- 背景 `var(--color-accent)`——黄铜色
- display: inline-block
- margin-left: 1px
- animation: `blink 1s step-end infinite`
- vertical-align: text-bottom

**操作按钮区域**（`.selection-edit-actions`）：
- padding: 0 16px 16px
- display: flex, justify-content: flex-end, gap: 8px
- "放弃"按钮：次要按钮，文字颜色 `var(--color-note-text-secondary)`，border `rgba(0,0,0,0.15)`，transparent 背景
- "替换"按钮（Edit 模式）：黄铜色主按钮 `var(--color-accent)`，文字深棕，focus 时 outline 2px solid `var(--color-accent-hover)`
- "插入到文档"按钮（Ask 模式）：同替换按钮样式，但文字是"插入到文档"，无 Enter 快捷键
- Edit 模式下按钮默认 autofocus，支持 Enter 键
- Ask 模式下无默认聚焦按钮，Enter 在输入框内为换行

#### 6.8.5 动效精确规格

> 动效系统规范见 §2.4，本节为选区编辑动效的精确 keyframes 和参数。

```css
/* 浮层落下（纸张落下） */
@keyframes bubbleAppear {
  from { opacity: 0; transform: translateY(4px); }
  to   { opacity: 1; transform: translateY(0); }
}
/* 浮层消失 */
@keyframes bubbleDisappear {
  from { opacity: 1; transform: translateY(0); }
  to   { opacity: 0; transform: translateY(-2px); }
}

/* 便签纸展开（便签贴上） */
@keyframes noteUnfold {
  from { opacity: 0; transform: translateY(6px) scale(0.98); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
/* 便签纸合上 */
@keyframes noteFold {
  from { opacity: 1; transform: translateY(0) scale(1); }
  to   { opacity: 0; transform: translateY(-4px) scale(0.98); }
}

/* 思考点依次出现（笔尖轻点）——三个点使用 animation-delay 错开，不是脉动 */
@keyframes dotAppear {
  from { opacity: 0; }
  to   { opacity: 1; }
}
/* 用法：三个 span.dot，分别设置 animation-delay: 0ms, 250ms, 500ms；保留最后一个点的 opacity 为 1 */

/* 光标闪烁（笔在书写） */
@keyframes blink {
  0%, 50% { opacity: 1; }
  51%, 100% { opacity: 0.3; }
}

/* 替换高亮（新纸覆盖） */
@keyframes replaceHighlight {
  0%   { background-color: transparent; }
  20%  { background-color: var(--color-accent-selection); }
  100% { background-color: transparent; }
}
```

**动效时序表**：

| 动效 | keyframes | 时长 | 缓动 | 延迟 |
|-----|-----------|------|------|------|
| 浮层工具栏出现 | `bubbleAppear` | 150ms | `var(--ease-entrance)` | — |
| 浮层工具栏消失 | `bubbleDisappear` | 100ms | `var(--ease-exit)` | — |
| 便签面板展开 | `noteUnfold` | 200ms | `var(--ease-standard)` | — |
| 面板内容淡入 | opacity 0→1 | 150ms | `var(--ease-standard)` | 80ms |
| 便签面板关闭 | `noteFold` | 150ms | `var(--ease-exit)` | — |
| 思考点依次出现 | `dotAppear` forwards | 200ms/点 | `var(--ease-linear)` | 0/250/500ms |
| 流式光标 | `blink` | 1000ms 循环 | `var(--ease-linear)` | — |
| 接受替换-面板滑出 | `noteFold` | 200ms | `var(--ease-exit)` | — |
| 接受替换-原文高亮 | `replaceHighlight` | 500ms | `var(--ease-standard)` | 与面板同时 |
| 按钮按下 | translateY(1px) | 100ms | `var(--ease-standard)` | — |

**替换动效完整流程**：
1. 用户点击"替换"或按 Enter
2. 便签面板执行 `noteFold`（200ms exit）
3. 同时原文位置触发 `replaceHighlight`（500ms，黄铜高亮渐入渐出）
4. 200ms后面板消失，开始替换文本内容
5. 500ms后高亮消失，显示撤销 toast
6. 总感知时长：~500ms

**拒绝的动效**：
- 便签纸从工具栏"展开"为面板（width/height 变形太数字感，不像纸）——改为 opacity + 微位移 + scale
- 弹性缓动（ease-out-back/spring）——纸有重量，不弹
- 思考点脉冲呼吸动画（所有点同时明暗）——改为依次出现，更像人在思考时的停顿
- 旋转/翻转动画——物理上纸不会翻转贴到文档上
- 辉光/发光效果——纸不发光
- 持续旋转的 spinner——用三个依次点替代

#### 6.8.6 撤销 Toast 样式

替换成功后显示 toast：
- 位置：右下角，距右 24px，距底 24px
- 背景：`var(--color-bg-elevated)` + 1px `var(--color-border-subtle)`
- 文字：13px Inter，"已替换" + 可点击的"撤销"链接（`var(--color-accent)`）
- padding: 10px 16px
- border-radius: 6px
- box-shadow: `0 4px 12px rgba(0,0,0,0.3)`
- 自动消失：3 秒
- 点击"撤销"：立即调用版本回滚，toast 消失

#### 6.8.7 选区高亮样式

浏览器默认选区被覆盖：
```css
::selection {
  background: var(--color-accent-selection);  /* rgba(212,168,83,0.3) 黄铜半透明 */
  color: var(--color-text-primary);
}

.doc-editor-textarea::selection {
  background: var(--color-accent-selection);
}
```

选区激活时（面板打开后），选区保持高亮状态（通过 CSS class 模拟，因为 window.getSelection() 在面板打开时可能被清除）：
- JS 在面板打开前记录选区位置和文本
- 面板打开后，在对应文本范围包裹 `<mark class="selection-active-mark">` 元素
- `.selection-active-mark` 样式：`background: var(--color-accent-selection); border-radius: 2px;`

#### 6.8.8 响应式行为

| 视口宽度 | 面板行为 |
|---------|---------|
| >640px | 双栏 Diff，宽度 min(520px, ...)，定位在选区旁 |
| 480-640px | 双栏 Diff，面板宽度视口-32px |
| <480px | 单栏 Diff（原文在上，新文在下），面板宽度视口-16px |

小屏（<768px）时：
- 面板 fixed 定位在屏幕底部（bottom sheet 样式），而非 absolute 在选区旁
- 宽度 100%，border-radius: 8px 8px 0 0
- 最大高度 70vh
- 从底部滑入动效（translateY(100%) → translateY(0)，250ms ease-out）

#### 6.8.9 实现验收检查清单

- [ ] 便签纸是米黄色 `#F2E8D5`，不是纯白
- [ ] 文字是深棕 `#2C2520`，不是纯黑
- [ ] 左上角有半透明胶带装饰，-3 度旋转
- [ ] Diff 双栏：砖红删除侧 + 墨绿添加侧
- [ ] 新文侧使用 Fraunces 衬线体（与文档一致）
- [ ] 思考指示器是三个依次淡入的小点（非脉冲/旋转）
- [ ] 流式光标是 1Hz 闪烁的黄铜色竖线
- [ ] 所有动效无弹性、无辉光、无弹跳
- [ ] Edit 模式 Enter 可替换，Ask 模式不能
- [ ] Ask 模式面板显示🔒图标
- [ ] 替换后有 3 秒撤销 toast
- [ ] 面板是界面中唯一的亮色元素，视觉焦点明确
