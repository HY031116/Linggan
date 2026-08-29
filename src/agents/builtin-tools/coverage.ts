/*
 * analyze_coverage tool: design coverage report (single-doc / project-wide)
 */
import { registerTool } from '../tools.js';
import {
  getDocumentById,
  readDocumentContent,
  getProjectDocuments,
} from '../../main/services/document.js';
import {
  loadFramework,
  detectGenre,
  parseDesignCoverage,
  parseMultiDocCoverage,
  type CoverageReport,
} from '../../services/design-coverage.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

/**
 * 格式化覆盖度报告为 Markdown 输出（单文档/项目级共用）。
 * S5 修复：抽取自 analyze_coverage 工具的两个分支，消除 ~60 行重复。
 *
 * @param report 覆盖度报告
 * @param headerTitle 报告头标题前缀（如"项目级·N 篇文档"或"文档「title」"）
 * @param genre 可选品类，附加到报告头
 */
const formatCoverageReport = (
  report: CoverageReport,
  headerTitle: string,
  genre?: string,
): string => {
  let output = `## 设计覆盖度报告（${headerTitle}${genre ? `，品类：${genre}` : ''}）\n\n`;
  output += `**总覆盖度：${report.overall_coverage}%** | 必答问题完成率：${report.must_answer_completion.answered}/${report.must_answer_completion.total}\n\n`;

  for (const dim of report.dimensions) {
    const statusIcon = dim.status === 'complete' ? '✅' : dim.status === 'partial' ? '⚠️' : '❌';
    output += `### ${statusIcon} ${dim.name} [${dim.coverage}%]\n`;

    // 跨文档来源标注（仅项目级多文档时 sections_by_doc 有值）
    if (dim.sections_by_doc && dim.sections_by_doc.length > 0) {
      const sources = dim.sections_by_doc
        .map((s) => `${s.docTitle}（${s.sections.length}章）`)
        .join('、');
      output += `> 来源文档：${sources}\n`;
    }

    for (const q of dim.questions) {
      const mustTag = q.must_answer ? '（必答）' : '（可选）';
      if (q.status === 'answered') {
        const adequacyTag =
          q.adequacy === 'sufficient' ? '✓ 充分' : q.adequacy === 'vague' ? '⚠ 待深化' : '✗ 缺失';
        output += `- ${adequacyTag} ${q.question} ${mustTag}\n`;
        if (q.content_preview) {
          output += `  > ${q.content_preview}...\n`;
        }
      } else if (q.status === 'skipped') {
        output += `- ⏭ 已跳过 ${q.question} ${mustTag}\n`;
      } else {
        output += `- ❌ 未答 ${q.question} ${mustTag}\n`;
      }
    }
    output += '\n';
  }

  if (report.uncategorized_sections.length > 0) {
    output += `### 📝 未分类章节\n`;
    output += `以下章节未匹配到任何设计维度：${report.uncategorized_sections.join('、')}\n\n`;
  }

  const missingMust = report.dimensions.flatMap((d) =>
    d.questions
      .filter((q) => q.must_answer && q.status !== 'answered')
      .map((q) => ({ dimension: d.name, question: q.question })),
  );

  if (missingMust.length > 0) {
    output += `### 建议下一步\n`;
    output += `还有 ${missingMust.length} 个必答问题未覆盖，建议优先补充：\n`;
    missingMust.slice(0, 5).forEach((m, i) => {
      output += `${i + 1}. 【${m.dimension}】${m.question}\n`;
    });
    if (missingMust.length > 5) {
      output += `...等共 ${missingMust.length} 个问题\n`;
    }
  } else if (report.overall_coverage === 100) {
    output += `### 建议\n所有维度已覆盖，建议使用 check_consistency 检查跨维度一致性。\n`;
  }

  return output;
};

export const registerAnalyzeCoverageTool = (): void => {
  registerTool({
    definition: {
      name: 'analyze_coverage',
      description:
        '分析 GDD 文档的设计维度覆盖度，返回哪些维度已覆盖、哪些缺失、哪些关键问题未答。用于引导用户系统性拆解游戏设计，主动指出遗漏的维度和问题。Ask/Edit模式均可用（只读分析）。支持单文档分析（传 doc_id）和项目级跨文档分析（传 project_id，聚合项目所有文档）。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要分析的单个 GDD 文档ID（与 project_id 二选一）',
          required: false,
        },
        {
          name: 'project_id',
          type: 'string',
          description:
            '项目ID，传入时聚合项目所有文档做跨文档覆盖度分析（与 doc_id 二选一）。适合"主GDD+子系统文档"的真实项目结构。',
          required: false,
        },
        {
          name: 'exclude_doc_ids',
          type: 'array',
          description:
            '要排除的文档ID数组（仅 project_id 模式生效），用于临时排除废弃草稿/笔记噪音。不持久化。不能排除全部文档。',
          required: false,
        },
        {
          name: 'genre',
          type: 'string',
          description:
            '游戏品类（如 roguelike/mmo/card/strategy/casual），激活品类扩展问题。不填则只用固定基线维度。',
          required: false,
        },
        {
          name: 'project_description',
          type: 'string',
          description: '项目描述文本，用于自动识别品类（genre 为空时生效）',
          required: false,
        },
      ],
    },
    paramSchema: z
      .object({
        doc_id: z.string().min(1).optional(),
        project_id: z.string().min(1).optional(),
        exclude_doc_ids: z.array(z.string()).optional(),
        genre: z.string().optional(),
        project_description: z.string().optional(),
      })
      .refine((data) => data.doc_id || data.project_id, {
        message: 'doc_id 和 project_id 至少传一个',
      }),
    handler: async (args, context) => {
      const docId = args.doc_id as string | undefined;
      const projectId = args.project_id as string | undefined;
      const excludeDocIds = args.exclude_doc_ids as string[] | undefined;
      const explicitGenre = args.genre as string | undefined;
      const projectDesc = args.project_description as string | undefined;

      const contextProjectId = context.projectId;
      if (!contextProjectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const framework = loadFramework();
        const genre =
          explicitGenre || (projectDesc ? detectGenre(projectDesc, framework) : undefined);

        // 分支1：项目级跨文档分析
        if (projectId) {
          if (projectId !== contextProjectId) {
            return {
              success: false,
              content: '',
              error: '无权分析其他项目',
            };
          }
          let projectDocs = getProjectDocuments(projectId);
          // 排除指定文档（仅 project_id 模式生效，与 IPC 层逻辑一致）
          if (excludeDocIds && excludeDocIds.length > 0) {
            const excludeSet = new Set(excludeDocIds);
            projectDocs = projectDocs.filter((d) => !excludeSet.has(d.id));
          }
          if (projectDocs.length === 0) {
            return {
              success: false,
              content: '',
              error: '项目下没有可分析的文档（可能全部被排除）',
            };
          }

          const docs = projectDocs.map((d) => ({
            id: d.id,
            title: d.title,
            content: readDocumentContent(d.id) || '',
          }));

          const report = parseMultiDocCoverage(docs, framework, { genre });

          const headerTitle = `项目级·${report.source_docs?.length || docs.length} 篇文档`;
          const output = formatCoverageReport(report, headerTitle, genre);

          return {
            success: true,
            content: output,
          };
        }

        // 分支2：单文档分析（向后兼容）
        if (!docId) {
          return {
            success: false,
            content: '',
            error: 'doc_id 和 project_id 至少传一个',
          };
        }

        const doc = getDocumentById(docId);
        if (!doc) {
          return {
            success: false,
            content: '',
            error: `找不到文档: ${docId}`,
          };
        }
        if (doc.project_id !== contextProjectId) {
          return {
            success: false,
            content: '',
            error: '无权分析其他项目的文档',
          };
        }

        const content = readDocumentContent(docId) || '';
        const report = parseDesignCoverage(content, framework, { genre });

        const headerTitle = `文档「${doc.title}」`;
        const output = formatCoverageReport(report, headerTitle, genre);

        return {
          success: true,
          content: output,
        };
      } catch (error) {
        return handleToolError(error, 'analyze_coverage');
      }
    },
  });
};
