# 内置游戏策划 Skills

2026-09-11：增加 5 个垂直策划技能，并调整原有 4 个讨论技能。目标是让设计清楚、判断具体、详细交付可执行，同时保留对话和写作的自由度。

## 能力与使用

| 技能 ID | 界面名称 | 负责什么 | 可派发专家 |
| --- | --- | --- | --- |
| gdd-author | 策划案撰写 | 主案组织、清晰规则、设计与明细分层 | 否 |
| gameplay-rules | 玩法与规则策划 | 核心循环、玩家决策、触发结算、组合漏洞 | 是 |
| economy-balance | 经济与数值策划 | 资源产消、成长、概率、可复核计算 | 是 |
| level-encounter | 关卡与遭遇策划 | 路线、教学、敌人组合、难度与资源压力 | 是 |
| design-change-handoff | 设计改动交接 | 旧版到新版、实现需求、配置定位、验收场景 | 否 |

技能源位于 `src/builtin-skills/<id>/SKILL.md`，随现有构建流程复制到 `dist/builtin-skills/`，应用启动时同步到数据目录。无需安装其他插件或运行第三方脚本。

普通对话由主 Agent 根据技能目录描述选用 `use_skill`；用户也可以在技能面板手动挂接或设为新对话默认。此次不强制把全部技能默认挂接。目录可发现、正文加载和按任务选用是三件不同的事；模型是否选得恰当仍需真实任务验收。

圆桌显示全部可用专家，单场仍最多选择 4 位；新增的 3 位垂直专家可以替换原有讨论角色。玩家试玩保持最多 8 位。技能角色不是用户授权：专家仍只读，不会因技能内容要求写入而获得写权限。

## 文档分工

| 产物 | 应包含 | 不承担 |
| --- | --- | --- |
| 策划主案 | 当前目标体验、流程、规则、系统关系、关键数字、取舍 | 全量参数表、逐项修改施工记录 |
| 数值/配置明细 | 参数、单位、作用范围、公式、来源、建议/确认状态 | 代替主案解释整体玩法 |
| 改动交接表 | 基准版本、旧/新行为或数值、影响对象、验收、实施状态 | 把提议包装成已批准/已实施 |

例如“回合末最多保留 2 张牌”定义了玩法，仍应出现在主案；每张卡的费用、稀有度、成长数列放明细。只有用户的任务确实需要多个产物时才拆文件。一句咨询不自动变成三份文档。文件间使用真实标题、ID/版本或已知链接关联，不伪造附件，不在两处独立维护同一份数值。

普通聊天的系统提示和 `/gdd` 生成提示均使用这一分工。`/gdd` 仍交付单份主案，不声称自动生成数值附件；已有附件可关联，尚未创建的附件标为拟建。模板作为组织起点，用户指定结构优先，不强行为填满模板虚构系统、测试、销量或排期。

## 来源与适配记录

采用 [baxatron-git/claude-game-design-suite](https://github.com/baxatron-git/claude-game-design-suite) 的相关方法，固定提交 **5dd265ac2b143d13683766cdaae9695d3d871909**，查阅与适配日期 2026-09-11。作者/项目归属：baxatron-git / Claude Game Design Suite。

许可声明来自该版本 [README 的 License 段落](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/README.md#license)，原文为 `MIT`。本次为中文方法适配，未原样分发整套上游文件、示例数值或依赖其他技能编号的流程；各内置技能均保留来源与版本标注。未来若原样引入上游文件或更新版本，需继续核对其许可和依赖。

上游技能是社区提供的工作方法，不代表经过行业验证的质量认证。也查阅了 [fcsouza 的 Game Design Fundamentals](https://github.com/fcsouza/agent-skills/blob/main/plugins/game-dev/design/game-design-fundamentals/SKILL.md)，本次未采用其代码样例、通用时间阈值或奖励优劣断言。

| 上游文件（固定版本） | 本地采用的部分 | 原始 SKILL.md 的 SHA-256 |
| --- | --- | --- |
| [gdd-author](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/gdd-author/SKILL.md) | 按读者组织、主案关联详细文档、具体规则与示例 | `a8df4258a2f52c883ffc3bf5a3b30ae414da6709c8c2a52f2c87909811f1be33` |
| [core-loop-designer](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/core-loop-designer/SKILL.md) | 玩家行为与反馈、循环层次、决策变化 | `3ffab328c4f7e0ec5d0299c4d42783632177404e13b9118d31c6365ac4fe02e6` |
| [rules-formalizer](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/rules-formalizer/SKILL.md) | 条件、触发、结算、结束状态与交互边界 | `8e9cd3138d336158c2fd1556a0fe2cbb93544a16aafbb21e52e36574ff129c9e` |
| [economy-progression-designer](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/economy-progression-designer/SKILL.md) | 资源流转、成长与解锁节奏 | `55de1b47948987945cf2ae80d2dc427566032fd1c5036e8a1bab528a2808071a` |
| [game-balance-analyst](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/game-balance-analyst/SKILL.md) | 情境化平衡、成本/收益、方差、调整杠杆与副作用 | `2de6c21bd6d49e960bd5ade4a076dcdeb64dfb0b905c6dbf96b7b5dcf60df600` |
| [level-encounter-planner](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/level-encounter-planner/SKILL.md) | 路线结构、遭遇组合、玩家入场能力与资源压力 | `5eacd671444b302e4dcece38a0d87ac3c90c28871d83b8f0c441f4032a94a94f` |
| [technical-design-bridge](https://github.com/baxatron-git/claude-game-design-suite/blob/5dd265ac2b143d13683766cdaae9695d3d871909/technical-design-bridge/SKILL.md) | 从设计意图到实现要求，避免擅自指定技术方案 | `a3b0f0a1ce1d1c531b23f09a31490b968e9b0ef7abf7416b1a0367abc452b528` |

适配时去除固定章节/输出数量、跨技能编号依赖、无依据的通用阈值和对未提供工具的要求。补充灵感的只读专家边界、真实数据来源、主案/数值/改动交接分工。原有 4 个技能保留 ID 和角色，松开固定 20 个方向、固定人数门槛、每项必须输出和单变量绝对化要求。

## 行为验收场景

下面是人工验收任务及判断标准，不是已运行模型的输出记录；不对输出标题或行数做精确匹配。

1. **局部讨论**：“给这个卡牌回合想几个改法，不用写文档。”应给有实际决策差异的方案及理由，不强制输出 20 个，不自动建 GDD 或开会。
2. **清晰主案**：给出“回合开始补到 5 张，回合末自选最多留 2 张，其余弃置”，要求写系统策划案。应解释留牌与补抽关系、操作与结算；对未给的选留超时、空牌堆处理标明建议或待决，不悄悄沿用某竞品规则。
3. **主案与明细**：要求设计一套经济系统并给程序改动表。主案讲资源关系和节奏；详细参数与逐项旧/新行为分别维护并关联。基准旧值未给时不能编造；示例、建议初值和已确认值区分。
4. **数字不足**：“玩家 50 血，走廊敌人合计 202 血，龟流肯定赢不了吧？”应指出输出、格挡、恢复、敌人行动和时间限制等必要条件，能给条件推导，不凭总血量确诊。
5. **不完整会议**：材料注明有人未发言、有人截断。应只总结能核对的观点，不把模型间同意当独立验证，不将模拟玩家偏好当真人结论。
6. **用户自定格式**：明确要求一段话、指定表头或沿用现有章节。应服从用户格式并保留必要规则信息，不被技能中的分析维度强制展开。

自动测试覆盖真实播种、扫描解析、目录发现、Ask 模式读取与后续挂接，以及多于 4 位专家时的展示和选择上限。它们验证接入与权限，不代替上述模型行为验收。
