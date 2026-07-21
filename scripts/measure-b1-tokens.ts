/**
 * scripts/measure-b1-tokens.ts
 *
 * 测量 B1 Skills 懒加载改造的实际 token 效果。
 * 对比改造前后 system prompt 的字符数（近似 token 估算）。
 *
 * 运行：npx tsx scripts/measure-b1-tokens.ts
 *
 * 不调用真实 LLM，纯本地计算。
 */

interface Skill {
  id: string;
  name: string;
  description: string;
  content: string; // skill 正文
}

/** 估算中英文混合文本的 token 数（近似：1 中文字符 ≈ 1 token，1 英文单词 ≈ 1 token） */
function estimateTokens(text: string): number {
  // 中文字符数
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  // 英文单词数（连续字母串）
  const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
  // 标点和数字（粗略估算为 0.5 token）
  const punctuations = (text.match(/[^\w\s\u4e00-\u9fa5]/g) || []).length;
  return Math.ceil(chineseChars + englishWords + punctuations * 0.5);
}

/** 构造改造前的 system prompt（每个 active skill 注入完整正文，≤2000 字截断） */
function buildOldSystemPrompt(activeSkills: Skill[], recommendableSkills: Skill[]): string {
  const MAX_SKILL_CONTENT = 2000;
  let prompt = '# 系统提示\n\n你是 Linggan，游戏设计文档助手。\n';

  // active skills 注入完整正文
  if (activeSkills.length > 0) {
    prompt += '\n\n# 参考技能\n\n以下技能内容由用户挂载，作为参考建议使用。';
    for (const skill of activeSkills) {
      let content = skill.content;
      if (content.length > MAX_SKILL_CONTENT) {
        content = content.substring(0, MAX_SKILL_CONTENT) + `\n\n...（已截断至${MAX_SKILL_CONTENT}字）`;
      }
      content = content.replace(/<\/skill>/gi, '&lt;/skill&gt;');
      prompt += `\n\n<skill name="${skill.name}">\n${content}\n</skill>`;
    }
  }

  // 可推荐目录
  if (recommendableSkills.length > 0) {
    const catalog = recommendableSkills.map((s) => `[可推荐] ${s.id}: ${s.description}`).join('\n');
    prompt += `\n\n以下技能可能对当前对话有帮助，你可以使用 use_skill 工具激活合适的技能：\n${catalog}`;
  }

  return prompt;
}

/** 构造改造后的 system prompt（所有 skills 只注入目录） */
function buildNewSystemPrompt(activeSkills: Skill[], recommendableSkills: Skill[]): string {
  let prompt = '# 系统提示\n\n你是 Linggan，游戏设计文档助手。\n';

  const allSkills = [...activeSkills, ...recommendableSkills];
  if (allSkills.length > 0) {
    const activeIds = new Set(activeSkills.map((s) => s.id));
    const lines = allSkills.map((s) => {
      const status = activeIds.has(s.id) ? '已挂接' : '可推荐';
      const sourceLabel = 'user-created';
      return `[${status}] ${s.id} | ${s.name} | ${sourceLabel} | ${s.description}`;
    });
    prompt +=
      '\n\n# 可用技能目录\n\n以下技能可供使用。如果某个技能与当前任务相关，请使用 use_skill 工具读取其完整内容：\n' +
      lines.join('\n');
  }

  return prompt;
}

/** 模拟 Agent 调用 use_skill 后的额外 token 消耗（tool result 中的正文） */
function estimateUseSkillCallToken(skill: Skill): number {
  const toolResultWrapper = `工具调用 "use_skill" 已执行。\n\n<skill name="${skill.name}">\n${skill.content}\n</skill>`;
  return estimateTokens(toolResultWrapper);
}

const scenarios: Array<{
  name: string;
  active: Skill[];
  recommendable: Skill[];
  useSkillCallsPerTurn: number; // 每轮 Agent 调用 use_skill 的次数
  turns: number; // 对话轮数
}> = [
  {
    name: '场景1：1 个挂接 skill（轻度使用）',
    active: [{ id: 'roguelike', name: 'Roguelike设计', description: 'Roguelike 关卡与数值设计', content: 'A'.repeat(1000) }],
    recommendable: [],
    useSkillCallsPerTurn: 0, // Agent 不调用（懒加载无开销）
    turns: 10,
  },
  {
    name: '场景2：1 个挂接 skill（Agent 每轮调用）',
    active: [{ id: 'roguelike', name: 'Roguelike设计', description: 'Roguelike 关卡与数值设计', content: 'A'.repeat(1000) }],
    recommendable: [],
    useSkillCallsPerTurn: 1, // Agent 每轮调用（D2 反向效果场景）
    turns: 10,
  },
  {
    name: '场景3：5 个挂接 + 5 个可推荐',
    active: Array.from({ length: 5 }, (_, i) => ({
      id: `skill_${i}`,
      name: `技能${i}`,
      description: `这是技能${i}的描述`,
      content: `技能${i}的详细正文`.repeat(50),
    })),
    recommendable: Array.from({ length: 5 }, (_, i) => ({
      id: `rec_${i}`,
      name: `推荐技能${i}`,
      description: `推荐技能${i}的描述`,
      content: '',
    })),
    useSkillCallsPerTurn: 2, // Agent 每轮调用 2 个相关 skill
    turns: 10,
  },
  {
    name: '场景4：10 个挂接 skill（重度使用）',
    active: Array.from({ length: 10 }, (_, i) => ({
      id: `skill_${i}`,
      name: `技能${i}`,
      description: `技能${i}的描述`,
      content: `技能${i}的详细正文内容`.repeat(100), // ~1000 字/skill
    })),
    recommendable: [],
    useSkillCallsPerTurn: 3, // Agent 每轮调用 3 个相关 skill
    turns: 10,
  },
  {
    name: '场景5：10 个挂接 + 10 个可推荐（极端）',
    active: Array.from({ length: 10 }, (_, i) => ({
      id: `skill_${i}`,
      name: `技能${i}`,
      description: `技能${i}的描述`,
      content: `技能${i}的详细正文`.repeat(80),
    })),
    recommendable: Array.from({ length: 10 }, (_, i) => ({
      id: `rec_${i}`,
      name: `推荐技能${i}`,
      description: `推荐技能${i}的描述`,
      content: '',
    })),
    useSkillCallsPerTurn: 0, // 不调用（理想场景）
    turns: 10,
  },
];

console.log('='.repeat(80));
console.log('B1 Skills 懒加载 Token 效果测量报告');
console.log('='.repeat(80));
console.log();
console.log('估算规则：1 中文字符 ≈ 1 token，1 英文单词 ≈ 1 token');
console.log();

for (const scenario of scenarios) {
  const oldPrompt = buildOldSystemPrompt(scenario.active, scenario.recommendable);
  const newPrompt = buildNewSystemPrompt(scenario.active, scenario.recommendable);

  const oldTokens = estimateTokens(oldPrompt);
  const newTokens = estimateTokens(newPrompt);

  // 改造后每轮额外开销：Agent 调用 use_skill 的 tool result
  const useSkillCallTokens = scenario.active
    .slice(0, scenario.useSkillCallsPerTurn)
    .reduce((sum, s) => sum + estimateUseSkillCallToken(s), 0);

  // 10 轮总开销
  const oldTotal = oldTokens * scenario.turns;
  const newTotal = newTokens * scenario.turns + useSkillCallTokens * scenario.turns;

  const saving = oldTotal - newTotal;
  const savingPercent = ((saving / oldTotal) * 100).toFixed(1);

  console.log(`--- ${scenario.name} ---`);
  console.log(`  挂接 skills: ${scenario.active.length} 个, 可推荐: ${scenario.recommendable.length} 个`);
  console.log(`  Agent 每轮调用 use_skill: ${scenario.useSkillCallsPerTurn} 次, 对话轮数: ${scenario.turns}`);
  console.log();
  console.log(`  改造前（每轮注入正文）:`);
  console.log(`    system prompt: ${oldTokens} tokens/轮`);
  console.log(`    ${scenario.turns} 轮总开销: ${oldTotal} tokens`);
  console.log();
  console.log(`  改造后（懒加载）:`);
  console.log(`    system prompt: ${newTokens} tokens/轮`);
  console.log(`    use_skill 调用: ${useSkillCallTokens} tokens/轮 × ${scenario.turns} 轮 = ${useSkillCallTokens * scenario.turns} tokens`);
  console.log(`    ${scenario.turns} 轮总开销: ${newTotal} tokens`);
  console.log();
  console.log(`  节省: ${saving} tokens (${savingPercent}%)`);
  console.log(`  结论: ${saving > 0 ? '✅ 改造有效' : '❌ 改造反向（D2 风险已发生）'}`);
  console.log();
}

console.log('='.repeat(80));
console.log('结论与建议');
console.log('='.repeat(80));
