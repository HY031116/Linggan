# Agent 质量评测记录

此目录保存显式 opt-in 的真实模型评测结果。默认 `npm test` 不发网络请求；运行评测会向所选模型 API 发送 fixture 内容并产生费用，必须由操作者在命令行明确启动。

## 已有提示词对比（2026-09-15）

`../../scripts/eval-agent-writing.ts` 按 Git 基准提交读取 `SYSTEM_PROMPT`，与工作树版本比较三道固定合成题；通过非流式 `llm.chat` 请求，不调用 Agent 工具、不构建项目上下文、不读取文档或挂接技能。它适合复查提示词文本，但不能证明技能注入、工具轨迹或完整 Agent 质量。既有结果见 `2026-09-15-writing-initial.json` 与 `2026-09-15-writing-revised.json`，不要覆盖。

## X0 新基线准备

fixture manifest 模板见 [`fixture-template/manifest.json`](fixture-template/manifest.json)。按用户选择，可复制到仓库内的 `docs/evaluations/private-fixture/`；该目录由 `.gitignore` 排除，放入前仍须完成脱敏审核，禁止提交或推送原始文档。也可使用 OS 临时/专用隔离目录。将 10～15 个 Markdown 文档放入 `documents/`、固定挂接技能放入 `skills/`。本地校验（不调用模型/API）：`npm run validate:eval-fixture -- <fixture 目录>`；命令仅打印 ID、哈希和长度，不输出正文。之后可运行 `npm run evaluate:agent-quality -- --dry-run <fixture 目录>`，在 OS 临时目录构建隔离 SQL.js 项目，按三类任务调用生产 `buildContextMessages`，检查挂接技能的直接注入/目录模式和评审目标附件。dry-run 只输出哈希、计数和上下文长度，不运行 Agent、模型或外部工具，并在结束时关闭数据库、删除临时目录；它验证 fixture 到上下文的本地链路，不能替代 Agent 工具轨迹或质量基线。

X0 需要用户提供或审核：

- 10～15 篇脱敏的真实 GDD/设计文档；删除人名、公司/项目身份、联系方式、未公开商业信息和不必要的玩家数据。不要直接复制 `data/` 中的原始用户文档。
- 对应项目级、已审核的 KeySettings；挂接技能清单固定，并注明其版本/内容哈希。
- 三类代表任务各一题：新案撰写、指定文档评审、已上线游戏拆解。题目和文档的对应关系固定。
- 明确供应商/模型、temperature、上下文窗口、API 预算上限，以及是否允许评测中触发 Tavily/其他外部工具。未明确外部工具范围时，禁止评测流量调用额外服务。

在这些条件齐备前不调用真实模型 API。评测 fixture 应放在 OS 临时/专用隔离目录，不把原始文档或凭据写入 Git；可跟踪结果需经过脱敏复核。

## 结果记录口径

每个 task × variant × repeat 记录：模型供应商和 ID、非秘密配置快照、日期、temperature、预算参数、fixture 内容哈希与文档数、已审核 KeySettings ID、挂接技能 ID/哈希、技能注入模式/已注入与仅目录列表、system 字符数、原始输出、finish reason、模型 usage、工具名/顺序/结果状态/耗时。不得保存 API key、Authorization header 或环境变量快照。

同一模型、温度、fixture、技能集与工具权限下，每道任务每个 variant 运行两次。输出事实，不生成自动“质量分”。人工复核分别记录：发现条数、可回查原文引用数、落到具体玩家情境的条数、读完即可删除的空句数；每条计数须能由原始回答复算。输出可能复述 fixture 内容，提交/分享前需要做脱敏复核。

X1 只与同配置的 X0 原始输出作样本级观察对照。X2 曾中断且原始检查点丢失，不纳入完整基线。X3 使用新的纯合成题目，并分别保存了 DeepSeek 的 0/6 partial 尝试和方舟 Agent Plan 的 6/6 完成结果；两者不合并、不用于跨模型优劣或改动因果归因。方舟逐题人工核对和用量见 [`../AGENT-QUALITY.md`](../AGENT-QUALITY.md)。所有真实模型调用都是显式命令，不加入默认测试或 CI。

## 后续轮次的留档

每轮结束后，将脱敏的运行状态、fixture/manifest 哈希、模型与非秘密预算参数、请求数、供应商 usage（若有）、人工核对结论和未解决问题写入 [`../AGENT-QUALITY.md`](../AGENT-QUALITY.md)。原始回答与隐藏 rubric 留在仓库外；不能只依赖可能过期的临时目录来证明评测结果。中断运行必须标为 `partial`/`interrupted`，单元测试通过不等于真实模型样本通过。

2026-10-05 的 X3 DeepSeek 尝试使用10篇纯合成文档、1项来源可回查的已审核 KeySetting、1个固定 Skill，起草/评审/拆解各一题并重复两次；manifest SHA-256 为 `ddc90ed33211c648194c47ff59b8e8654b6d5cf1503eb1013f883c0327cc951f`。该次因网络权限及随后 API `402 Insufficient Balance` 停在0/6，没有可评分回答，不能作为模型质量失败。2026-10-06 根据用户应用设置截图确认方舟 Agent Plan（`custom / ark-code-latest`）后，在相同 fixture 上新建独立运行，六份输出均完整结束；12次请求，供应商 usage 135,063 tokens，本地估算预留175,795 tokens。结果及独立人工复核记录见 [`../AGENT-QUALITY.md`](../AGENT-QUALITY.md)。原始输出和 rubric 留在系统临时目录，不入库；该定向合成集只支持样本级观察，不代表总体能力或因果提升。

## 显式 opt-in 的 Agent 运行

完成真实样本脱敏审核、确认模型与费用预算后，才运行 live harness。远程 Provider 的 Key 只从 `LINGGAN_EVAL_API_KEY` 环境变量读取，harness 仅在进程内将其用于 LLM 配置；独立临时配置文件中的 `api_key` 始终为空，避免进程异常终止后在磁盘残留 Key。应用配置不会由 harness 自动读取。若用户明确授权复用当前应用 Key，本机包装进程可从本地配置文件读取，并只通过子进程的 `LINGGAN_EVAL_API_KEY` 环境变量交给 harness；不得打印 Key、放进命令行或结果 JSON。其他环境变量不参与。Ollama 可不设 Key。结果文件必须是仓库外的新路径，包含原始模型回答，分享或提交前需人工脱敏。

```powershell
$env:LINGGAN_EVAL_API_KEY = '<用户自行设置，不要写进命令记录或文件>'
npm run run:agent-quality -- `
  --fixture '<fixture 目录>' `
  --provider deepseek `
  --model '<固定模型 ID>' `
  --base-url 'https://api.deepseek.com' `
  --temperature 0.7 `
  --context-window 64000 `
  --max-iterations-per-task 5 `
  --max-run-duration-seconds 1500 `
  --max-llm-requests 30 `
  --max-output-tokens 2000 `
  --max-estimated-tokens 100000 `
  --variant X0 `
  --output "$env:TEMP\linggan-X0-baseline.json"
```

`--max-llm-requests` 是整次六个 task/repeat 的总请求硬上限，主 Agent 和 ContextNotebook 提取请求共用；`--max-output-tokens` 限制每次请求的输出上限。`--max-estimated-tokens` 在发请求前按本地估算的输入 token + 输出预留拦截超额运行，是 token 预算而非美元账单保证，供应商 tokenizer、缓存和价格仍需按实际 usage/账单复核。达到任一上限后停止后续任务，并保存部分结果。

如因时限、进程中断或预算闸门只完成部分样本，可用 `--resume <仓库外的 live 检查点>` 续跑，并指定另一个全新 `--output` 路径。续跑会校验 fixture 哈希及模型、温度、上下文、输出上限和迭代上限；配置不一致时拒绝运行。它保留已完成 task/repeat，不重复发请求，从未完成样本的开头重试，并把累计请求数与估算 token 继续计入本次硬上限。中断前的失败/未完成尝试会放在 `priorAttempts` 供审计。`runStatus=partial` 表示命令正常退出但六个样本未全部跑完；只有六项都产生记录才是 `finished`。`--max-run-duration-seconds` 在续跑时限制本次续跑阶段的总时长。

`--max-iterations-per-task` 限制每个 task/repeat 的工具轮数，范围为 1～8，省略时为 8；到达轮数后 Agent 会再请求一次最终回答，该请求仍受全局 request/token 硬上限约束。 --max-run-duration-seconds 限制 Agent 任务阶段的总时长，范围为 1～86400 秒，省略时为 1800 秒；到时会取消当前任务、保存 runStatus=interrupted 检查点并以 124 退出。评测输出会在请求开始/结束和工具完成时原子更新检查点。进程被中断时，JSON 保留 `runStatus: "running"` 或 `"interrupted"`、已完成回答和当前任务的请求/工具轨迹；这类文件只能作为部分运行记录，不能当作完整 X0 基线。SIGINT/SIGTERM 会取消当前请求、写入中断状态并清理隔离数据库与临时配置；外部强制终止时，检查点可能仍标记为 running。

Harness 只允许本地文档/技能/覆盖度/一致性/记忆工具；游戏拆解任务可使用纯本地 `breakdown_game` 骨架工具。它不开放 Tavily、URL 抓取、生图、图片、Agent 派发或文档写入工具，因此不会触发这些额外服务或文档摘要后台模型调用。撰写结果保存在输出 JSON，不落入 fixture 项目。所有 task 固定重复两次，并保存变体名、非秘密模型配置、fixture/manifest 哈希、技能注入模式、请求 token usage 与工具名/顺序/状态/耗时。

截至 2026-09-25，用户指定的本地 fixture 已完成脱敏审核：15 篇文档、4 项当前 KeySettings、4 个固定 Skill 与 3 类任务；正式 validator 和无网络 dry-run 均通过。fixture 留在 Git 忽略的本地目录，没有写入 PR 或仓库。用户随后明确授权用应用当前 Key 运行 X0；live X0 尚未形成六样本基线；早期试跑得到一个空回答，最近一次限额运行留下检查点后触发 25 分钟时限，仅完成 2/6 个 task×repeat 样本，且完成项均为 task-draft。参数、检查点及用量不确定性见 fixture 本地 `REVIEW.md`。本次限额运行记录了 16 次请求启动、15 次返回和 472,693 个本地估算预留 token；这些不是供应商 usage 或费用。API Key 未打印，临时配置目录已清理。X1 仍须等完整、可审核的 X0 基线。

运行结果中 `status=complete` 表示 Agent 调用有返回；必须单独读取 `deliveryStatus`：`complete`、`empty`、`truncated`、`error`。finishReason=length 即使正文附带截断警告也属于不完整；采集齐六条记录不等于六条完整，更不等于质量通过。X0/X1 原始用户资料及回答仅存本机临时隔离目录，不入库。

Agent 在最终生成遇到 `finishReason=length` 时会尝试一次工具禁用的续写。续写仍计入总请求/估算Token/上下文预算；预算拦截或再次截断则原答案保留并标记 `truncated`。评测应另行审核合并后的语义与重复内容；单次续写不等于自动证明完整或正确。
