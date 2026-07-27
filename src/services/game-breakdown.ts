/**
 * 游戏拆解服务（Game Breakdown Service）
 *
 * 核心职责：加载拆解框架 + 生成拆解文档结构。
 *
 * 与 design-coverage.ts 的区别：
 * - design-coverage 是自审（规范性 should-be），计算覆盖度 %
 * - 本服务是拆解（描述性 as-is + 推断性 why），生成结构化文档骨架
 *
 * 设计决策（详见 docs/GAME-BREAKDOWN.md）：
 * - 双层维度：6 描述维度（事实层）+ 4 推断维度（决策还原层）
 * - 信息源标注：每条信息强制标注 [事实]/[推断]/[未知]
 * - 完整度 = confirmed / total（三态标注，需用户校准）
 * - 拆解深度限定 2 层（决策→理由，不追问理由的理由）
 */
import yaml from 'js-yaml';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============ 类型定义 ============

const BreakdownKeyQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  must_answer: z.boolean(),
});

const BreakdownDimensionSchema = z.object({
  id: z.string(),
  name: z.string(),
  doc_sections: z.array(z.string()),
  key_questions: z.array(BreakdownKeyQuestionSchema),
});

const BreakdownFrameworkSchema = z.object({
  descriptive_dimensions: z.array(BreakdownDimensionSchema),
  inference_dimensions: z.array(BreakdownDimensionSchema),
});

export type BreakdownKeyQuestion = z.infer<typeof BreakdownKeyQuestionSchema>;
export type BreakdownDimension = z.infer<typeof BreakdownDimensionSchema>;
export type BreakdownFramework = z.infer<typeof BreakdownFrameworkSchema>;

/**
 * 信息源标注三态
 * - fact: 用户明确提供 / 游戏内可直接观察
 * - inferred: Agent 基于 LLM 知识推断，需用户校准
 * - unknown: LLM 知识不足，待用户补全
 */
export type InfoSource = 'fact' | 'inferred' | 'unknown';

/**
 * 拆解问题状态（与自审系统的 answered/unanswered 不同）
 * - confirmed: 用户已确认（信息源为 fact，或 inferred 被用户认可）
 * - inferred: Agent 推断，待用户校准
 * - unknown: 未知，待访谈补全
 */
export type BreakdownQuestionStatus = 'confirmed' | 'inferred' | 'unknown';

export interface BreakdownQuestion {
  id: string;
  question: string;
  must_answer: boolean;
  status: BreakdownQuestionStatus;
  source: InfoSource;
  content?: string; // 拆解内容（confirmed/inferred 时有值）
}

export interface BreakdownDimensionReport {
  id: string;
  name: string;
  layer: 'descriptive' | 'inference';
  questions: BreakdownQuestion[];
  confirmed_count: number;
  total_count: number;
}

export interface BreakdownReport {
  game_name: string;
  dimensions: BreakdownDimensionReport[];
  overall_completion: number; // confirmed / total，0-100
  must_answer_completion: { confirmed: number; total: number };
}

// ============ 框架加载 ============

let cachedBreakdownFramework: BreakdownFramework | null = null;

/**
 * 加载拆解维度骨架 YAML，带 Zod schema 验证 + 缓存。
 * 查找顺序：process.cwd()/src/config → __dirname/../config（打包后）
 */
export const loadBreakdownFramework = (): BreakdownFramework => {
  if (cachedBreakdownFramework) return cachedBreakdownFramework;

  const candidates = [
    path.resolve(process.cwd(), 'src', 'config', 'game-breakdown-framework.yaml'),
    path.resolve(__dirname, '..', 'config', 'game-breakdown-framework.yaml'),
  ];

  let filePath = '';
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      filePath = p;
      break;
    }
  }
  if (!filePath) {
    throw new Error('找不到 game-breakdown-framework.yaml');
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const raw = yaml.load(content);
  const parsed = BreakdownFrameworkSchema.parse(raw);
  cachedBreakdownFramework = parsed;
  logger.info(
    {
      descriptive: parsed.descriptive_dimensions.length,
      inference: parsed.inference_dimensions.length,
    },
    '游戏拆解维度骨架已加载',
  );
  return parsed;
};

/** 供测试重置缓存 */
export const _resetBreakdownFrameworkCache = (): void => {
  cachedBreakdownFramework = null;
};

// ============ 拆解文档生成 ============

/**
 * 生成空拆解报告骨架（Agent 填充前的初始状态）。
 * 所有问题初始为 unknown，等待 Agent 推断 + 用户校准。
 */
export const createEmptyBreakdownReport = (gameName: string): BreakdownReport => {
  const framework = loadBreakdownFramework();
  const dimensions: BreakdownDimensionReport[] = [];

  const buildDimension = (
    dim: BreakdownDimension,
    layer: 'descriptive' | 'inference',
  ): BreakdownDimensionReport => ({
    id: dim.id,
    name: dim.name,
    layer,
    questions: dim.key_questions.map((q) => ({
      id: q.id,
      question: q.question,
      must_answer: q.must_answer,
      status: 'unknown' as BreakdownQuestionStatus,
      source: 'unknown' as InfoSource,
    })),
    confirmed_count: 0,
    total_count: dim.key_questions.length,
  });

  for (const dim of framework.descriptive_dimensions) {
    dimensions.push(buildDimension(dim, 'descriptive'));
  }
  for (const dim of framework.inference_dimensions) {
    dimensions.push(buildDimension(dim, 'inference'));
  }

  const mustAnswerTotal = dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.must_answer).length,
    0,
  );

  return {
    game_name: gameName,
    dimensions,
    overall_completion: 0,
    must_answer_completion: { confirmed: 0, total: mustAnswerTotal },
  };
};

/**
 * 计算拆解报告的完整度（confirmed / total）。
 * 在 Agent 填充或用户校准后调用，重新统计。
 *
 * Phase 1 状态（D 修复）：
 * - 本函数在 Phase 1 生产代码中不被调用（breakdown_game 工具只输出空骨架，Agent 填充后直接 create_document 落盘）
 * - 保留本函数是因为 Phase 2 可视化面板需要它：面板解析已落盘的拆解文档，重新计算完整度
 * - Phase 1 的完整度显示策略见 renderBreakdownMarkdown（空骨架显示"待评估"，避免 0% 失真）
 * - 测试覆盖保留（game-breakdown.test.ts 验证计算逻辑正确性，为 Phase 2 保底）
 */
export const recalcBreakdownCompletion = (report: BreakdownReport): BreakdownReport => {
  let confirmed = 0;
  let total = 0;
  let mustConfirmed = 0;
  let mustTotal = 0;

  for (const dim of report.dimensions) {
    dim.confirmed_count = dim.questions.filter((q) => q.status === 'confirmed').length;
    dim.total_count = dim.questions.length;
    confirmed += dim.confirmed_count;
    total += dim.total_count;
    mustConfirmed += dim.questions.filter((q) => q.must_answer && q.status === 'confirmed').length;
    mustTotal += dim.questions.filter((q) => q.must_answer).length;
  }

  return {
    ...report,
    overall_completion: total > 0 ? Math.round((confirmed / total) * 100) : 0,
    must_answer_completion: { confirmed: mustConfirmed, total: mustTotal },
  };
};

// ============ 拆解文档 Markdown 生成 ============

/**
 * 将拆解报告渲染为结构化 Markdown 文档。
 * 含信息源标注、完整度统计、双层维度分区。
 */
export const renderBreakdownMarkdown = (report: BreakdownReport): string => {
  const lines: string[] = [];

  lines.push(`# 《${report.game_name}》游戏拆解`);
  lines.push('');
  lines.push(`> 本文档由 Agent 拆解生成，含信息源标注。请校准 [推断] 内容，补全 [未知] 内容。`);
  lines.push('');
  // 完整度显示策略（D 修复）：
  // - overall_completion === 0（空骨架 / 全 [推断][未知] 未校准）：统计无意义，显示"待评估"
  // - overall_completion > 0（有 [事实] 或 [推断] 已校准为 confirmed）：显示数字
  // 避免空骨架头部显示"完整度 0%"的信息失真
  if (report.overall_completion === 0) {
    lines.push(
      `**拆解完整度：待 Agent 填充并经用户校准后评估** | 必答共 ${report.must_answer_completion.total} 个`,
    );
  } else {
    lines.push(
      `**拆解完整度：${report.overall_completion}%** | 必答已确认：${report.must_answer_completion.confirmed}/${report.must_answer_completion.total}`,
    );
  }
  lines.push('');
  lines.push(`**信息源说明**：`);
  lines.push(`- \`[事实]\` 用户明确提供 / 游戏内可直接观察`);
  lines.push(`- \`[推断]\` Agent 基于 LLM 知识推断，需用户校准`);
  lines.push(`- \`[未知]\` LLM 知识不足，待用户补全`);
  lines.push('');
  lines.push('---');
  lines.push('');

  // 描述层
  const descriptive = report.dimensions.filter((d) => d.layer === 'descriptive');
  if (descriptive.length > 0) {
    lines.push('## 第一层：描述（游戏实际是什么）');
    lines.push('');
    for (const dim of descriptive) {
      lines.push(`### ${dim.name}（${dim.confirmed_count}/${dim.total_count} 已确认）`);
      lines.push('');
      for (const q of dim.questions) {
        const mustTag = q.must_answer ? '（必答）' : '（可选）';
        const sourceTag = sourceTagLabel(q.source);
        const statusTag = statusTagLabel(q.status);
        lines.push(`#### ${q.question} ${mustTag}`);
        lines.push('');
        lines.push(`> ${sourceTag} ${statusTag}`);
        lines.push('');
        if (q.content) {
          lines.push(q.content);
          lines.push('');
        } else {
          lines.push('_待补全_');
          lines.push('');
        }
      }
    }
  }

  // 推断层
  const inference = report.dimensions.filter((d) => d.layer === 'inference');
  if (inference.length > 0) {
    lines.push('---');
    lines.push('');
    lines.push('## 第二层：推断（设计师为什么这么决策）');
    lines.push('');
    lines.push(
      '> 以下内容为 Agent 推断，需用户校准。推断仅限 2 层（决策→理由），不追问理由的理由。',
    );
    lines.push('');
    for (const dim of inference) {
      lines.push(`### ${dim.name}（${dim.confirmed_count}/${dim.total_count} 已确认）`);
      lines.push('');
      for (const q of dim.questions) {
        const mustTag = q.must_answer ? '（必答）' : '（可选）';
        const sourceTag = sourceTagLabel(q.source);
        const statusTag = statusTagLabel(q.status);
        lines.push(`#### ${q.question} ${mustTag}`);
        lines.push('');
        lines.push(`> ${sourceTag} ${statusTag}`);
        lines.push('');
        if (q.content) {
          lines.push(q.content);
          lines.push('');
        } else {
          lines.push('_待补全_');
          lines.push('');
        }
      }
    }
  }

  lines.push('---');
  lines.push('');
  lines.push('## 校准建议');
  lines.push('');
  const inferredCount = report.dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.status === 'inferred').length,
    0,
  );
  const unknownCount = report.dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.status === 'unknown').length,
    0,
  );
  if (inferredCount > 0) {
    lines.push(`- 有 ${inferredCount} 个 [推断] 项需你校准准确性`);
  }
  if (unknownCount > 0) {
    lines.push(`- 有 ${unknownCount} 个 [未知] 项需你补全（LLM 知识不足）`);
  }
  if (inferredCount === 0 && unknownCount === 0) {
    lines.push('- 所有问题已确认，拆解完成');
  }

  return lines.join('\n');
};

const sourceTagLabel = (source: InfoSource): string => {
  switch (source) {
    case 'fact':
      return '[事实]';
    case 'inferred':
      return '[推断]';
    case 'unknown':
      return '[未知]';
  }
};

const statusTagLabel = (status: BreakdownQuestionStatus): string => {
  switch (status) {
    case 'confirmed':
      return '✓ 已确认';
    case 'inferred':
      return '⚠ 待校准';
    case 'unknown':
      return '✗ 待补全';
  }
};

export default {
  loadBreakdownFramework,
  createEmptyBreakdownReport,
  recalcBreakdownCompletion,
  renderBreakdownMarkdown,
  _resetBreakdownFrameworkCache,
};
