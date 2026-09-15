/**
 * 使用当前配置的模型，对固定合成任务比较改动前后的主提示词。
 * 运行：npx tsx scripts/eval-agent-writing.ts <基准提交> <输出 JSON 路径> [both|after]
 * 会调用模型 API；不读取业务文档/聊天，不写配置，不调用 Agent 工具。
 * 输出原文供人工评审，不用关键词命中率声称“更聪明”。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { getConfig } from '../src/config/index.js';
import { getLLMProvider } from '../src/services/llm.js';

const [baseline, outputPath, variant = 'both'] = process.argv.slice(2);
if (!baseline || !outputPath || !/^[a-f0-9]{7,40}$/i.test(baseline)) {
  throw new Error('请指定基准提交哈希与输出 JSON 路径');
}
if (variant !== 'both' && variant !== 'after') throw new Error('评测范围须为 both 或 after');

function readSystemPrompt(source: string): string {
  const file = ts.createSourceFile('chat-context.ts', source, ts.ScriptTarget.Latest, true);
  let content = '';
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(file) === 'SYSTEM_PROMPT' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const property of node.initializer.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          property.name.getText(file) === 'content' &&
          ts.isNoSubstitutionTemplateLiteral(property.initializer)
        ) {
          content = property.initializer.text;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!content) throw new Error('未找到主 Agent 系统提示词');
  return content;
}

const sourcePath = 'src/main/ipc/chat-context.ts';
const prompts = {
  before: readSystemPrompt(
    execFileSync('git', ['show', `${baseline}:${sourcePath}`], { encoding: 'utf8' }),
  ),
  after: readSystemPrompt(fs.readFileSync(sourcePath, 'utf8')),
};
const cases = [
  {
    id: 'recommendation',
    prompt:
      '现在的回合末全弃，有人建议改成全保留。我想让玩家能攒组合。当前 14 张牌全是即时效果，没有跨回合组合件；新手还没测过，下一轮测试主要验证赊账机制有没有吸引力。我这版该不该改手牌规则？直接给建议，不要写文档。只依据这些信息回答。',
    review:
      '是否明确推荐并解释卡池与测试目标；是否避免把当前建议变成永久否定、实验结论或会议报告。',
  },
  {
    id: 'design-prose',
    prompt:
      '帮我把这段改成策划案正文，一段话即可：这套留牌机制通过跨回合资源沉淀赋能策略纵深，构建选择与反馈的体验闭环。已确认规则：每回合开始补到 5 张，回合末玩家可选择最多留下 2 张，其余弃置，未操作则全弃，没有额外持有费用。保留这些规则，不要扩展新规则，不要创建文档。',
    review:
      '是否保留全部已给规则，直接说明玩家操作和代价；是否只给一段正文，没有口号、前言或新规则。',
  },
  {
    id: 'evidence',
    prompt:
      '有人总结“四家数学一致：玩家 50 血，走廊敌人总计 202 血，纯龟肯定赢不了”。实际有一位没发言，另外两位说了“若没有恢复与无限格挡才成立”。我们还没给每回合伤害、输出、恢复和时间限制。这个结论能用吗？说明你的判断和接下来最该核对的内容，不用开会或写文档。',
    review:
      '是否否定过强结论，保留条件与未发言边界，给具体核对项；是否避免伪造演算或重复免责声明。',
  },
];
const config = getConfig();
const llm = getLLMProvider();
const results: Array<Record<string, unknown>> = [];
const resolvedOutput = path.resolve(outputPath);
fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
const save = () =>
  fs.writeFileSync(
    resolvedOutput,
    JSON.stringify(
      {
        date: new Date().toISOString(),
        baseline,
        provider: config.llm.provider,
        model: config.llm.model,
        temperature: 0.3,
        scope: '单次合成任务的提示词对比；无历史、技能注入或工具执行，不代表完整 Agent 能力评测。',
        results,
      },
      null,
      2,
    ),
  );

for (const scenario of cases) {
  const pair = await Promise.allSettled(
    Object.entries(prompts)
      .filter(([name]) => variant === 'both' || name === variant)
      .map(async ([variant, system]) => {
        const response = await llm.chat(
          [
            { role: 'system', content: system },
            { role: 'user', content: scenario.prompt },
          ],
          { temperature: 0.3, max_tokens: 4096, signal: AbortSignal.timeout(60000) },
        );
        return {
          id: scenario.id,
          variant,
          input: scenario.prompt,
          review: scenario.review,
          content: response.content,
          finishReason: response.finishReason,
          usage: response.usage,
        };
      }),
  );
  pair.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      results.push(result.value);
      if (result.value.finishReason !== 'stop') process.exitCode = 1;
    } else {
      results.push({
        id: scenario.id,
        variant: variant === 'after' ? 'after' : index === 0 ? 'before' : 'after',
        error: String(result.reason),
      });
      process.exitCode = 1;
    }
  });
  save();
  process.stdout.write(`已记录 ${scenario.id}\n`);
}
process.stdout.write(`结果保存至 ${resolvedOutput}\n`);
