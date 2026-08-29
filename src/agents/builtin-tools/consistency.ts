/*
 * consistency tools: check_consistency / check_terminology (READ_ONLY, sequential)
 */
import { registerTool } from '../tools.js';
import {
  getDocumentById,
  readDocumentContent,
  getProjectDocuments,
} from '../../main/services/document.js';
import { scanExactConflicts, getProjectKeySettings } from '../../services/key-settings.js';
import { buildConstraintsContext } from '../../services/doc-summary.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

/**
 * check_consistency 工具：主动一致性自检
 *
 * 复用 key-settings 的 scanExactConflicts（硬约束数值冲突扫描）+ doc-summary 的 buildConstraintsContext（软约束摘要）。
 * 设计动机：agent 用 edit_document/update_document 改文档后，原先只在 GDD 生成时触发一致性校验，
 * 改动后无法自检是否引入跨文档矛盾。此工具补齐"能改也能审"的闭环。
 *
 * 权限：归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读检查，不修改文档）。
 * 建议调用时机：重要内容修改后、生成新文档后、跨文档引用调整后。
 *
 * executionMode: 'sequential'——与同轮写工具串行执行，保证读到的是 edit_document/update_document 写入后的最新内容。
 * 若走默认 parallel，同轮并行调用 edit_document + check_consistency 时后者会读到旧内容，返回假阴性。
 */
export const registerCheckConsistencyTool = (): void => {
  registerTool({
    definition: {
      name: 'check_consistency',
      description:
        '检查指定文档与项目内其他文档的已审核硬约束是否一致。扫描文档内容，找出违反已审核设定值的地方（如必须出现的数值/枚举值缺失或被改动）。用于修改文档后主动自检，或生成新文档后验证一致性。Ask/Edit模式均可用（只读检查）。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要检查的文档ID',
          required: true,
        },
        {
          name: 'section',
          type: 'string',
          description: '只检查包含此关键词的章节（匹配## 标题），不填则检查全文',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      doc_id: z.string().min(1, '文档ID不能为空'),
      section: z.string().optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      const docId = args.doc_id as string;
      const section = args.section as string | undefined;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const doc = getDocumentById(docId);
        if (!doc) {
          return {
            success: false,
            content: '',
            error: `找不到文档: ${docId}`,
          };
        }
        if (doc.project_id !== context.projectId) {
          return {
            success: false,
            content: '',
            error: '无权检查其他项目的文档',
          };
        }

        let content = readDocumentContent(docId) || '文档内容为空';

        // 章节过滤（逻辑与 get_document 一致，不抽取以避免过早抽象）
        if (section && section.trim()) {
          const lines = content.split('\n');
          const matchingLines: string[] = [];
          let inSection = false;
          let sectionLevel = 0;
          for (const line of lines) {
            const headerMatch = line.match(/^(#{1,4})\s+(.+)/);
            if (headerMatch) {
              const level = headerMatch[1].length;
              const title = headerMatch[2];
              if (title.includes(section)) {
                inSection = true;
                sectionLevel = level;
                matchingLines.push(line);
                continue;
              }
              if (inSection && level <= sectionLevel) {
                break;
              }
            }
            if (inSection) {
              matchingLines.push(line);
            }
          }
          if (matchingLines.length > 0) {
            content = matchingLines.join('\n');
          }
        }

        // 硬约束冲突扫描：排除文档自身的来源约束，避免自引用
        const conflicts = scanExactConflicts(context.projectId, content, [docId]);

        if (conflicts.length > 0) {
          let report = `发现 ${conflicts.length} 处硬约束冲突（文档「${doc.title}」与项目已审核设定不一致）：\n\n`;
          conflicts.forEach((c, i) => {
            report += `【冲突 ${i + 1}】概念：${c.concept}（${c.key}）\n`;
            report += `  应为：${c.expected_value}\n`;
            report += `  实际发现：${c.found_in_new_content || '（未找到匹配值）'}\n`;
            report += `  上下文：${c.context_snippet}\n`;
            report += `  约束来源文档ID：${c.source_doc_id}\n\n`;
          });
          report +=
            '建议：修正文档内容使其包含已审核的设定值，或与项目主策划确认是否需要更新约束。';
          return {
            success: true,
            content: report,
          };
        }

        // 无硬冲突：返回软约束清单供 LLM 自行对照检查语义层一致性
        const softConstraints = buildConstraintsContext(context.projectId, [docId]);
        if (softConstraints) {
          return {
            success: true,
            content: `文档「${doc.title}」未发现硬约束冲突（已审核数值设定均已正确包含）。以下是项目其他文档的软约束摘要，请自行对照检查是否存在语义层面的不一致：\n${softConstraints}`,
          };
        }

        return {
          success: true,
          content: `文档「${doc.title}」一致性检查通过：项目暂无已审核的硬约束或其他文档的软约束摘要，无需对照检查。`,
        };
      } catch (error) {
        return handleToolError(error, 'check_consistency');
      }
    },
  });
};

// ============ 术语/风格一致性校验工具 ============

/**
 * check_terminology 工具：术语/命名一致性校验
 *
 * 设计动机：GDD 文档中同一概念用了不同命名（如"血量"与"生命值"混用）会导致团队理解分歧、
 * 数值平衡概念错位、程序字段映射混乱。此工具补齐"命名一致性"检测能力，与 check_consistency
 * （数值硬约束冲突）形成互补——后者是确定性数值扫描，本工具是命名层面的语义候选准备。
 *
 * 与 check_consistency 的边界：
 *   - check_consistency：硬约束**数值**冲突（血量=100，文档写了 200）→ 确定性检测
 *   - check_terminology：**命名**一致性（血量 vs 生命值）→ 工具准备候选，Agent 用 LLM 判断同义对
 *
 * 工具不直接调 LLM（遵循 agent 工具模式：工具只准备数据，LLM 判断交给 Agent 在对话中完成，
 * 与 breakdown_game 一致）。工具提取候选术语清单：
 *   1. key_settings 表的已审核 concept（项目内权威术语）
 *   2. 文档中的加粗词（**xxx**，作者强调的术语）
 *   3. 文档中的行内代码（`xxx`，技术性术语）
 *
 * 权限：归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读分析，不修改文档）
 * executionMode: 'sequential'——与同轮写工具串行执行，保证读到编辑后的最新内容
 *
 * 参数：doc_id（单文档）或 project_id（项目级聚合，二选一）+ 可选 section 章节过滤
 */
export const registerCheckTerminologyTool = (): void => {
  registerTool({
    definition: {
      name: 'check_terminology',
      description:
        '扫描文档提取术语候选清单（含 key_settings 权威术语、加粗词、代码块术语），用于分析项目内同一概念是否使用了不同命名（如"血量"与"生命值"混用）。工具只准备候选清单，需在回复中分析同义术语对并建议统一命名。Ask/Edit模式均可用（只读分析）。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要检查的单个文档ID（与 project_id 二选一）',
          required: false,
        },
        {
          name: 'project_id',
          type: 'string',
          description: '项目级聚合：检查项目内所有文档的术语一致性（与 doc_id 二选一）',
          required: false,
        },
        {
          name: 'section',
          type: 'string',
          description:
            '只检查包含此关键词的章节（匹配## 标题），不填则检查全文。仅 doc_id 模式生效',
          required: false,
        },
      ],
    },
    paramSchema: z
      .object({
        doc_id: z.string().min(1).optional(),
        project_id: z.string().min(1).optional(),
        section: z.string().optional(),
      })
      .refine((data) => !!data.doc_id !== !!data.project_id, {
        message: 'doc_id 和 project_id 必须二选一',
      }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      const docId = args.doc_id as string | undefined;
      const projectIdArg = args.project_id as string | undefined;
      const section = args.section as string | undefined;

      // 项目级模式必须显式传 project_id；单文档模式用 context.projectId 校验归属
      const projectId = projectIdArg || context.projectId;
      if (!projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      // 二选一校验（refine 已保证，这里做运行时兜底）
      if (!docId && !projectIdArg && !context.projectId) {
        return {
          success: false,
          content: '',
          error: '必须提供 doc_id 或 project_id 之一',
        };
      }

      try {
        // 1. 确定文档范围
        const docs: Array<{ id: string; title: string; content: string }> = [];
        if (docId) {
          const doc = getDocumentById(docId);
          if (!doc) {
            return { success: false, content: '', error: `找不到文档: ${docId}` };
          }
          if (doc.project_id !== projectId) {
            return { success: false, content: '', error: '无权检查其他项目的文档' };
          }
          let content = readDocumentContent(docId) || '';
          if (section && section.trim()) {
            content = filterSection(content, section);
          }
          docs.push({ id: doc.id, title: doc.title, content });
        } else {
          const projectDocs = getProjectDocuments(projectId);
          for (const d of projectDocs) {
            const content = readDocumentContent(d.id) || '';
            docs.push({ id: d.id, title: d.title, content });
          }
        }

        if (docs.length === 0) {
          return {
            success: true,
            content: '项目内没有文档可供检查术语一致性。',
          };
        }

        // 2. 提取 key_settings 已审核 concept 作为权威术语
        const keySettings = getProjectKeySettings(projectId, { verifiedOnly: true });
        const authoritativeTerms = new Set(
          keySettings.map((k) => k.concept).filter((c): c is string => !!c && c.trim().length > 0),
        );

        // 3. 从每个文档提取候选术语
        const termMap = new Map<
          string, // 归一化后的术语
          {
            raw: string; // 原始形态
            occurrences: Array<{ docId: string; docTitle: string; line: number; context: string }>;
            isAuthoritative: boolean; // 是否来自 key_settings
          }
        >();

        for (const doc of docs) {
          extractTermsFromContent(doc.content, doc.id, doc.title, termMap);
        }

        // 4. 标记权威术语
        for (const [normalized, entry] of termMap) {
          if (authoritativeTerms.has(normalized) || authoritativeTerms.has(entry.raw)) {
            entry.isAuthoritative = true;
          }
        }

        // 5. 格式化输出
        return formatTerminologyReport(termMap, docs, authoritativeTerms);
      } catch (error) {
        return handleToolError(error, 'check_terminology');
      }
    },
  });
};

/**
 * 章节过滤：提取包含指定关键词的## 章节内容（逻辑与 check_consistency 一致）
 */
const filterSection = (content: string, section: string): string => {
  const lines = content.split('\n');
  const matchingLines: string[] = [];
  let inSection = false;
  let sectionLevel = 0;
  for (const line of lines) {
    const headerMatch = line.match(/^(#{1,4})\s+(.+)/);
    if (headerMatch) {
      const level = headerMatch[1].length;
      const title = headerMatch[2];
      if (title.includes(section)) {
        inSection = true;
        sectionLevel = level;
        matchingLines.push(line);
        continue;
      }
      if (inSection && level <= sectionLevel) {
        break;
      }
    }
    if (inSection) {
      matchingLines.push(line);
    }
  }
  return matchingLines.length > 0 ? matchingLines.join('\n') : content;
};

/**
 * 术语提取最小长度阈值：低于此长度的候选视为噪声过滤
 */
const MIN_TERM_LENGTH = 2;

/**
 * 噪声术语黑名单：常见非术语词，避免污染候选清单
 */
const NOISE_TERMS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'TODO',
  'FIXME',
  '注意',
  '说明',
  '示例',
  '备注',
  '概述',
  '总结',
  '参考',
  '建议',
  '格式',
  '类型',
  '名称',
  '描述',
  '内容',
]);

/**
 * 从文档内容提取候选术语：
 * - 加粗词 **xxx** 或 __xxx__
 * - 行内代码 `xxx`
 * 记录出现位置（行号 + 上下文片段）
 */
const extractTermsFromContent = (
  content: string,
  docId: string,
  docTitle: string,
  termMap: Map<
    string,
    {
      raw: string;
      occurrences: Array<{ docId: string; docTitle: string; line: number; context: string }>;
      isAuthoritative: boolean;
    }
  >,
): void => {
  const lines = content.split('\n');
  // 匹配 **xxx** 或 `xxx`（不匹配跨行，避免代码块```干扰）
  const boldRe = /\*\*([^*+\n]{1,40})\*\*/g;
  const codeRe = /`([^`\n]{1,40})`/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matches: Array<{ term: string; col: number }> = [];

    let m: RegExpExecArray | null;
    boldRe.lastIndex = 0;
    while ((m = boldRe.exec(line)) !== null) {
      matches.push({ term: m[1].trim(), col: m.index });
    }
    codeRe.lastIndex = 0;
    while ((m = codeRe.exec(line)) !== null) {
      matches.push({ term: m[1].trim(), col: m.index });
    }

    for (const { term } of matches) {
      if (term.length < MIN_TERM_LENGTH) continue;
      if (NOISE_TERMS.has(term)) continue;
      // 纯数字或纯标点跳过
      if (/^[\d\s\p{P}\p{S}]+$/u.test(term)) continue;

      const normalized = term.toLowerCase();
      const context = line.length > 80 ? line.slice(0, 80) + '...' : line;

      const existing = termMap.get(normalized);
      if (existing) {
        existing.occurrences.push({ docId, docTitle, line: i + 1, context });
      } else {
        termMap.set(normalized, {
          raw: term,
          occurrences: [{ docId, docTitle, line: i + 1, context }],
          isAuthoritative: false,
        });
      }
    }
  }
};

/**
 * 格式化术语候选报告
 *
 * 输出结构：
 * 1. 概览（文档数、候选术语数、权威术语数）
 * 2. 权威术语清单（来自 key_settings，标注出现位置）
 * 3. 全部候选术语（按出现频率降序，单次出现的术语也展示——同义对检测需要看到单次术语）
 * 4. 引导 Agent 分析同义术语对
 */
const formatTerminologyReport = (
  termMap: Map<
    string,
    {
      raw: string;
      occurrences: Array<{ docId: string; docTitle: string; line: number; context: string }>;
      isAuthoritative: boolean;
    }
  >,
  docs: Array<{ id: string; title: string }>,
  authoritativeTerms: Set<string>,
): { success: true; content: string } => {
  const allTerms = Array.from(termMap.values());
  const authoritative = allTerms.filter((t) => t.isAuthoritative);
  // 全部候选按出现次数降序（同义对检测需要看到单次出现的术语）
  const sorted = allTerms.sort((a, b) => b.occurrences.length - a.occurrences.length);

  let report = `## 术语候选清单\n\n`;
  report += `**扫描范围**：${docs.length} 个文档（${docs.map((d) => d.title).join('、')}）\n`;
  report += `**候选术语总数**：${allTerms.length}\n`;
  report += `**权威术语（key_settings 已审核）**：${authoritativeTerms.size}\n\n`;

  // 权威术语清单
  if (authoritative.length > 0) {
    report += `### 权威术语（来自 key_settings，应作为项目内统一命名基准）\n\n`;
    for (const term of authoritative) {
      report += formatTermEntry(term);
    }
    report += '\n';
  }

  // 全部候选术语（限制最多 50 个避免输出过长）
  if (sorted.length > 0) {
    report += `### 候选术语（按出现频率降序，重点检查同义对）\n\n`;
    const top = sorted.slice(0, 50);
    for (const term of top) {
      report += formatTermEntry(term);
    }
    if (sorted.length > 50) {
      report += `\n*（还有 ${sorted.length - 50} 个术语未列出）*\n`;
    }
    report += '\n';
  }

  // 引导 Agent 分析
  report += `### 分析建议\n\n`;
  report += `请基于上述候选术语清单分析：\n`;
  report += `1. **同义术语对**：是否存在同一概念用了不同命名（如"血量"与"生命值"、"攻击力"与"伤害值"）\n`;
  report += `2. **权威术语覆盖**：key_settings 中的权威术语在文档中是否一致使用\n`;
  report += `3. **命名风格**：术语命名风格是否统一（中英文混用、缩写规范、大小写）\n\n`;
  report += `对发现的同义术语对，建议统一命名并说明理由。`;

  return { success: true, content: report };
};

/**
 * 格式化单个术语条目
 */
const formatTermEntry = (entry: {
  raw: string;
  occurrences: Array<{ docId: string; docTitle: string; line: number; context: string }>;
  isAuthoritative: boolean;
}): string => {
  const tag = entry.isAuthoritative ? ' [权威]' : '';
  let line = `- **${entry.raw}**${tag}（${entry.occurrences.length} 次）\n`;
  // 最多展示 3 个出现位置
  const top = entry.occurrences.slice(0, 3);
  for (const occ of top) {
    line += `  - ${occ.docTitle}#L${occ.line}：${occ.context.trim()}\n`;
  }
  if (entry.occurrences.length > 3) {
    line += `  - *（还有 ${entry.occurrences.length - 3} 处出现）*\n`;
  }
  return line;
};
