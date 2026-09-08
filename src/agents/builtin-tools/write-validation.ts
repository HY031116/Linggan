/*
 * 写后验证钩子（docs/DESIGN-TASK.md §3 决策 4，M1）
 *
 * 设计约束：
 * - 只跑零 LLM 成本的本地校验：scanExactConflicts（KeySettings 硬冲突）+ parseDesignCoverage（覆盖度解析）
 * - 结果以 warnings 追加进写工具的 tool result（Agent 必读通道），不引入新消息类型，前缀缓存结构不受影响
 * - 任何校验异常都不阻塞写结果（写已成功，校验是附加反馈）——各段独立 try/catch
 * - 输出紧凑化 + 截断上限，防 token 膨胀（这是每轮写操作都会回喂的内容）
 */
import { scanExactConflicts } from '../../services/key-settings.js';
import {
  loadFramework,
  detectGenre,
  parseDesignCoverage,
  type CoverageReport,
} from '../../services/design-coverage.js';
import { logger } from '../../utils/logger.js';

const MAX_WARNINGS_CHARS = 600;
const MAX_LISTED_CONFLICTS = 3;
const MAX_LISTED_QUESTIONS = 5;

export interface PostWriteWarnings {
  /** 格式化后的警告文本（干净时为空串） */
  warnings: string;
  /** KeySettings 硬冲突数 */
  conflictCount: number;
  /** 未答必答问题数 */
  missingMustCount: number;
}

const emptyResult: PostWriteWarnings = { warnings: '', conflictCount: 0, missingMustCount: 0 };

/**
 * 单条硬冲突的紧凑行格式。
 * @param c 冲突条目（key/expected_value/found_in_new_content）
 * @param idx 序号（1 起）
 */
const formatConflictLine = (
  c: { key: string; expected_value: string; found_in_new_content: string },
  idx: number,
): string => `  ${idx}. 「${c.key}」应为 ${c.expected_value}，文中出现 ${c.found_in_new_content}`;

/**
 * 覆盖度段紧凑格式：必答完成率 + 未覆盖维度 + 未答必答问题清单。
 * 仅在有缺口时返回非空文本。
 * @param report 覆盖度报告
 */
const formatCoverageSection = (report: CoverageReport): string => {
  const lines: string[] = [];
  const { answered, total } = report.must_answer_completion;
  if (answered >= total) return '';

  lines.push(`⚠ 覆盖度：必答问题 ${answered}/${total} 已答`);
  const uncovered = report.dimensions.filter((d) => d.status === 'empty').map((d) => d.name);
  if (uncovered.length > 0) {
    lines.push(`  未覆盖维度：${uncovered.join('、')}`);
  }
  const missing = report.dimensions.flatMap((d) =>
    d.questions
      .filter((q) => q.must_answer && q.status === 'unanswered')
      .map((q) => `${d.name}：${q.question}`),
  );
  if (missing.length > 0) {
    const shown = missing.slice(0, MAX_LISTED_QUESTIONS);
    lines.push(`  未答必答：${shown.join('；')}`);
    if (missing.length > shown.length) {
      lines.push(`  …等共 ${missing.length} 个`);
    }
  }
  return lines.join('\n');
};

/**
 * 写后验证：对刚写入的文档全文跑零成本本地校验，返回紧凑警告文本。
 * 永不抛错；任一段校验异常时跳过该段并 log warn。
 *
 * @param projectId 当前项目 ID（KeySettings 检索范围）
 * @param docId 刚写入的文档 ID（硬冲突扫描时排除该文档来源的约束，防自引用）
 * @param content 写入后的文档全文
 */
export const runPostWriteValidation = (
  projectId: string,
  docId: string,
  content: string,
): PostWriteWarnings => {
  const result: PostWriteWarnings = { ...emptyResult };

  // ---- 1. KeySettings 硬冲突扫描（排除本文档来源的约束，防自引用） ----
  try {
    const conflicts = scanExactConflicts(projectId, content, [docId]);
    result.conflictCount = conflicts.length;
    if (conflicts.length > 0) {
      const shown = conflicts.slice(0, MAX_LISTED_CONFLICTS);
      const lines = [`⚠ 一致性：${conflicts.length} 处与项目已审核关键设定不一致`];
      shown.forEach((c, i) => lines.push(formatConflictLine(c, i + 1)));
      if (conflicts.length > shown.length) {
        lines.push(`  …等共 ${conflicts.length} 处`);
      }
      result.warnings += lines.join('\n') + '\n';
    }
  } catch (error) {
    logger.warn({ error, docId }, '写后一致性校验异常，跳过该段');
  }

  // ---- 2. 覆盖度解析（品类经内容关键词检测，零 LLM 成本） ----
  try {
    const framework = loadFramework();
    const genre = detectGenre(content, framework);
    const report = parseDesignCoverage(content, framework, genre ? { genre } : undefined);
    // 全部维度 empty = 非 GDD 结构文档（笔记/拆解报告等），覆盖度警告是噪音，跳过
    const hasRecognized = report.dimensions.some((d) => d.status !== 'empty');
    if (hasRecognized) {
      const section = formatCoverageSection(report);
      if (section) {
        result.missingMustCount =
          report.must_answer_completion.total - report.must_answer_completion.answered;
        result.warnings += section + '\n';
      }
    }
  } catch (error) {
    logger.warn({ error, docId }, '写后覆盖度解析异常，跳过该段');
  }

  // ---- 3. 组装 + 截断 ----
  if (!result.warnings) return result;
  let text = `[写后校验]\n${result.warnings.trim()}`;
  if (text.length > MAX_WARNINGS_CHARS) {
    text =
      text.substring(0, MAX_WARNINGS_CHARS) +
      '\n…（截断，完整报告可用 analyze_coverage / check_consistency 查看）';
  }
  result.warnings = text;
  return result;
};
