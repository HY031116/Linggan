/**
 * 设计覆盖度解析服务
 *
 * 核心职责：将 GDD 文档内容解析为维度覆盖度报告。
 *
 * 设计决策（详见 docs/DESIGN-BREAKDOWN.md）：
 * - 设计树是文档的"骨架视图"，不独立存储（单一数据源原则）
 * - parseDesignCoverage 是纯函数，输入文档内容 + 框架，输出覆盖度报告
 * - 章节标题归一化匹配（带编号/不带编号/带空格都能识别）
 * - 未识别章节降级为"未分类内容"，不崩溃
 * - 内容充分性初判：字数粗筛（< 30 字 vague，≥ 30 字 sufficient），精确判断交 agent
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

const KeyQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  must_answer: z.boolean(),
});

const DimensionSchema = z.object({
  id: z.string(),
  name: z.string(),
  required: z.boolean(),
  doc_sections: z.array(z.string()),
  key_questions: z.array(KeyQuestionSchema),
  genre_extensions: z.record(z.array(KeyQuestionSchema)).optional(),
});

const FrameworkSchema = z.object({
  dimensions: z.array(DimensionSchema),
  genre_keywords: z.record(z.array(z.string())),
});

export type KeyQuestion = z.infer<typeof KeyQuestionSchema>;
export type Dimension = z.infer<typeof DimensionSchema>;
export type DesignFramework = z.infer<typeof FrameworkSchema>;

export type QuestionStatus = 'answered' | 'unanswered' | 'skipped';
export type QuestionAdequacy = 'sufficient' | 'vague' | 'missing';
export type DimensionStatus = 'complete' | 'partial' | 'empty';

export interface CoverageQuestion {
  id: string;
  question: string;
  must_answer: boolean;
  status: QuestionStatus;
  content_preview?: string;
  adequacy: QuestionAdequacy;
}

export interface CoverageDimension {
  id: string;
  name: string;
  status: DimensionStatus;
  coverage: number; // 0-100
  questions: CoverageQuestion[];
  // 跨文档扩展：该维度命中的章节来自哪些文档（单文档调用时为单元素或空）
  sections_by_doc?: { docId: string; docTitle: string; sections: string[] }[];
}

export interface CoverageReport {
  dimensions: CoverageDimension[];
  uncategorized_sections: string[]; // 未映射到任何维度的章节标题
  overall_coverage: number; // 0-100
  must_answer_completion: { answered: number; total: number };
  genre?: string; // 识别到的品类（未识别时 undefined）
  // 跨文档扩展：参与分析的文档列表（单文档调用时为单元素）
  source_docs?: { id: string; title: string }[];
}

// ============ 框架加载 ============

let cachedFramework: DesignFramework | null = null;

/**
 * 加载维度骨架 YAML，带 Zod schema 验证 + 缓存。
 * 查找顺序：process.cwd()/src/config → __dirname/../config（打包后）
 */
export const loadFramework = (): DesignFramework => {
  if (cachedFramework) return cachedFramework;

  const candidates = [
    path.resolve(process.cwd(), 'src', 'config', 'design-framework.yaml'),
    path.resolve(__dirname, '..', 'config', 'design-framework.yaml'),
  ];

  let filePath = '';
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      filePath = p;
      break;
    }
  }
  if (!filePath) {
    throw new Error('找不到 design-framework.yaml');
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const raw = yaml.load(content);
  const parsed = FrameworkSchema.parse(raw);
  cachedFramework = parsed;
  logger.info({ dimensions: parsed.dimensions.length }, '设计维度骨架已加载');
  return parsed;
};

/** 供测试重置缓存 */
export const _resetFrameworkCache = (): void => {
  cachedFramework = null;
};

// ============ 品类识别 ============

/**
 * 根据用户描述识别品类。
 * 多品类匹配时取第一个匹配的（避免扩展问题叠加过多）。
 * 英文关键词加词边界（避免 "ammo" 命中 "mmo"），中文关键词维持子串匹配。
 */
export const detectGenre = (
  description: string,
  framework: DesignFramework,
): string | undefined => {
  const lowerDesc = description.toLowerCase();
  const isAsciiWord = (s: string) => /^[a-z0-9]+$/i.test(s);
  for (const [genre, keywords] of Object.entries(framework.genre_keywords)) {
    const matched = keywords.some((kw) => {
      const lowerKw = kw.toLowerCase();
      if (isAsciiWord(lowerKw)) {
        // 英文关键词加词边界，避免 "ammo" 命中 "mmo"
        const escaped = lowerKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b${escaped}\\b`).test(lowerDesc);
      }
      return lowerDesc.includes(lowerKw);
    });
    if (matched) return genre;
  }
  return undefined;
};

// ============ 文档章节解析 ============

interface DocSection {
  title: string; // 章节标题（去掉 ## 前缀和编号）
  rawTitle: string; // 原始标题行
  content: string; // 章节内容（含 ### 子标题行，供 splitSubSections 处理）
  // 跨文档扩展：章节来源文档（单文档调用时为 undefined）
  docId?: string;
  docTitle?: string;
}

/**
 * 解析 Markdown 文档为章节列表。
 * 只按 ## (level 2) 切分章节，### (level 3) 保留在章节内容中供 splitSubSections 处理。
 * 这样父章节的内容不会被 ### 子标题"抢走"。
 *
 * 降级：若文档无任何 ## 章节但有 ### 章节时，把 ### 当作伪章节，
 * 避免纯 ### 文档内容静默丢失（设计文档已预警：未识别章节归入未分类内容，不崩溃）。
 */
const parseDocSections = (docContent: string, docId?: string, docTitle?: string): DocSection[] => {
  const lines = docContent.split('\n');
  const sections: DocSection[] = [];
  let currentSection: DocSection | null = null;

  for (const line of lines) {
    // 只匹配 ## 级标题（不匹配 ### 及更深层）
    const headerMatch = line.match(/^##\s+(.+)/);
    if (headerMatch) {
      if (currentSection) {
        sections.push(currentSection);
      }
      const rawTitle = headerMatch[1].trim();
      // 归一化：去掉开头编号（如 "1. " / "2.1 " / "2.1.3 "）
      const title = rawTitle.replace(/^\d+(\.\d+)*\s*/, '').trim();
      currentSection = { title, rawTitle, content: '', docId, docTitle };
    } else if (currentSection) {
      // ### 及更深层标题保留在 content 中
      currentSection.content += line + '\n';
    }
  }
  if (currentSection) {
    sections.push(currentSection);
  }

  // 降级：无 ## 章节但有 ### 章节时，把 ### 当作伪章节
  if (sections.length === 0) {
    currentSection = null;
    for (const line of lines) {
      const h3Match = line.match(/^###\s+(.+)/);
      if (h3Match) {
        if (currentSection) sections.push(currentSection);
        const rawTitle = h3Match[1].trim();
        const title = rawTitle.replace(/^\d+(\.\d+)*\s*/, '').trim();
        currentSection = { title, rawTitle, content: '', docId, docTitle };
      } else if (currentSection) {
        currentSection.content += line + '\n';
      }
    }
    if (currentSection) sections.push(currentSection);
  }

  return sections;
};

/**
 * 判断文档章节标题是否匹配维度的 doc_sections 关键词。
 * 匹配规则：章节标题包含任一关键词（忽略大小写）。
 */
const sectionMatchesDimension = (sectionTitle: string, dimension: Dimension): boolean => {
  const lowerTitle = sectionTitle.toLowerCase();
  return dimension.doc_sections.some((kw) => lowerTitle.includes(kw.toLowerCase()));
};

/**
 * 将章节内容按三级标题进一步切分（用于问题级匹配）。
 * 返回子章节映射：{ 子标题 → 内容 }
 */
const splitSubSections = (sectionContent: string): Map<string, string> => {
  const subSections = new Map<string, string>();
  const lines = sectionContent.split('\n');
  let currentTitle = '';
  let currentContent = '';

  for (const line of lines) {
    const h3Match = line.match(/^###\s+(.+)/);
    if (h3Match) {
      if (currentTitle) {
        subSections.set(currentTitle, currentContent);
      }
      currentTitle = h3Match[1]
        .trim()
        .replace(/^\d+(\.\d+)*\s*/, '')
        .trim();
      currentContent = '';
    } else {
      currentContent += line + '\n';
    }
  }
  if (currentTitle) {
    subSections.set(currentTitle, currentContent);
  }
  return subSections;
};

/**
 * 判断子章节标题是否匹配某个 key_question。
 * 匹配规则（按优先级）：
 * 1. question id 出现在子标题中（如 "core_loop" 出现在 "### core_loop 核心循环"）
 * 2. 2-gram 模糊匹配：子标题的 2-gram 片段至少 50% 出现在 question 文本中
 *    （如 "核心系统" → "核心"+"系统" 出现在 "游戏包含哪些核心系统？" 中）
 */
const subSectionMatchesQuestion = (subTitle: string, question: KeyQuestion): boolean => {
  const lowerSub = subTitle.toLowerCase();
  const lowerQ = question.question.toLowerCase();
  // 规则1: id 直接匹配
  if (lowerSub.includes(question.id.toLowerCase())) return true;

  // 规则2: 2-gram 模糊匹配
  const cleanSub = lowerSub.replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
  if (cleanSub.length < 2) return false;
  const grams: string[] = [];
  for (let i = 0; i < cleanSub.length - 1; i++) {
    grams.push(cleanSub.slice(i, i + 2));
  }
  const matchedGrams = grams.filter((g) => lowerQ.includes(g)).length;
  return matchedGrams / grams.length >= 0.5;
};

// ============ 充分性初判 ============

const VAGUE_THRESHOLD = 30; // 字符数，<30 字视为笼统

/**
 * 内容充分性初判（粗筛）。
 * - 空内容 → missing
 * - < 30 字 → vague
 * - ≥ 30 字 → sufficient
 * 精确判断交 agent。
 */
const judgeAdequacy = (content: string): QuestionAdequacy => {
  const trimmed = content.trim();
  if (trimmed.length === 0) return 'missing';
  if (trimmed.length < VAGUE_THRESHOLD) return 'vague';
  return 'sufficient';
};

// ============ 核心函数 ============

export interface ParseOptions {
  genre?: string; // 指定品类（不传则不激活扩展）
  skippedQuestions?: string[]; // 用户主动跳过的问题 id 列表
}

/**
 * 核心分析逻辑：已解析的章节列表 + 框架 → 覆盖度报告。
 * 单文档与多文档共用此路径。
 */
const analyzeSections = (
  sections: DocSection[],
  framework: DesignFramework,
  options: ParseOptions,
  sourceDocs?: { id: string; title: string }[],
): CoverageReport => {
  const { genre, skippedQuestions = [] } = options;

  // 收集所有已识别的章节标题（用于检测未分类章节）
  const matchedSectionTitles = new Set<string>();
  const uncategorizedSections: string[] = [];

  // 预计算每个 ## 章节命中的维度（父维度），用于跨维度子章节归集
  // 规则：### 子章节若命中"其他维度"的 doc_sections，则内容追加到对应维度
  const sectionToDims = new Map<number, Dimension[]>(); // section index → 命中维度列表
  sections.forEach((s, idx) => {
    const dims = framework.dimensions.filter((d) => sectionMatchesDimension(s.title, d));
    if (dims.length > 0) sectionToDims.set(idx, dims);
  });

  // 跨维度子章节归集：扫所有 ## 章节下的 ### 子章节
  // 若 ### 标题命中某维度 doc_sections，且该维度不是父章节维度，则归入对应维度
  // 结构：dimId → (subTitle → { content, docId, docTitle, subTitle })
  // 保留来源 docId/docTitle 用于 sections_by_doc 的跨维度子章节来源标注（S1 修复）
  interface CrossSubEntry {
    content: string;
    subTitle: string;
    docId?: string;
    docTitle?: string;
  }
  const crossDimSubSections = new Map<string, Map<string, CrossSubEntry>>();
  sections.forEach((s, idx) => {
    const parentDims = sectionToDims.get(idx) || [];
    const parentDimIds = new Set(parentDims.map((d) => d.id));
    const subs = splitSubSections(s.content);
    for (const [subTitle, subContent] of subs) {
      for (const dim of framework.dimensions) {
        // 跳过父章节维度，避免重复归集（父维度会通过 dimContent 自然包含）
        if (parentDimIds.has(dim.id)) continue;
        if (sectionMatchesDimension(subTitle, dim)) {
          if (!crossDimSubSections.has(dim.id)) {
            crossDimSubSections.set(dim.id, new Map());
          }
          // 同一子章节可能命中多维度，归第一个（避免叠加）；但若已被本维度收录则跳过
          if (!crossDimSubSections.get(dim.id)!.has(subTitle)) {
            crossDimSubSections.get(dim.id)!.set(subTitle, {
              content: subContent,
              subTitle,
              docId: s.docId,
              docTitle: s.docTitle,
            });
          }
          // 一个子章节只归一个跨维度，避免内容被多维度重复统计
          break;
        }
      }
    }
  });

  const dimensions: CoverageDimension[] = [];

  for (const dim of framework.dimensions) {
    // 找到属于该维度的章节（## 级匹配）
    const dimSections = sections.filter((s) => sectionMatchesDimension(s.title, dim));

    dimSections.forEach((s) => matchedSectionTitles.add(s.rawTitle));

    // 合并该维度所有章节的内容
    const dimContent = dimSections.map((s) => s.content).join('\n');

    // 收集该维度的问题（基线 + 品类扩展）
    const allQuestions: KeyQuestion[] = [...dim.key_questions];
    if (genre && dim.genre_extensions?.[genre]) {
      allQuestions.push(...dim.genre_extensions[genre]);
    }

    // 按三级标题切分子章节（父章节内的 ###）
    const subSections = splitSubSections(dimContent);

    // 合并跨维度归集来的子章节（### 命中本维度但父章节属于其他维度）
    const crossSubs = crossDimSubSections.get(dim.id);
    if (crossSubs) {
      for (const [subTitle, entry] of crossSubs) {
        // 避免覆盖父维度已有的同名子章节
        if (!subSections.has(subTitle)) {
          subSections.set(subTitle, entry.content);
        }
      }
    }

    // 评估每个问题的覆盖状态
    const coverageQuestions: CoverageQuestion[] = allQuestions.map((q) => {
      const skipped = skippedQuestions.includes(q.id);

      // 尝试匹配子章节
      let matchedContent = '';
      for (const [subTitle, subContent] of subSections) {
        if (subSectionMatchesQuestion(subTitle, q)) {
          matchedContent = subContent;
          break;
        }
      }

      // 仅当文档无 ### 子章节时（扁平内容），用维度内容兜底。
      // 有子章节时按子章节精确匹配，避免未匹配问题被维度内容误判为已答。
      if (!matchedContent && subSections.size === 0 && dimContent.trim()) {
        matchedContent = dimContent;
      }

      const adequacy = skipped ? 'missing' : judgeAdequacy(matchedContent);
      const status: QuestionStatus = skipped
        ? 'skipped'
        : adequacy === 'missing'
          ? 'unanswered'
          : 'answered';

      return {
        id: q.id,
        question: q.question,
        must_answer: q.must_answer,
        status,
        content_preview: matchedContent ? matchedContent.trim().slice(0, 80) : undefined,
        adequacy,
      };
    });

    // 计算维度覆盖度
    const answeredCount = coverageQuestions.filter((q) => q.status === 'answered').length;
    const coverage =
      allQuestions.length > 0 ? Math.round((answeredCount / allQuestions.length) * 100) : 0;

    // 维度状态
    let status: DimensionStatus;
    if (coverage === 0) {
      status = 'empty';
    } else if (coverage === 100) {
      status = 'complete';
    } else {
      status = 'partial';
    }

    // 跨文档来源标注：该维度命中的章节来自哪些文档
    // 合并两类来源：(1) ## 级章节命中 (2) 跨维度归集的 ### 子章节命中（S1 修复）
    // 仅多文档调用（sourceDocs 有值）时计算，单文档调用不输出 sections_by_doc（向后兼容）
    const sectionsByDoc = sourceDocs
      ? (() => {
          const acc = new Map<string, { docId: string; docTitle: string; sections: string[] }>();
          // (1) ## 级章节来源
          for (const s of dimSections) {
            if (!s.docId) continue;
            if (!acc.has(s.docId)) {
              acc.set(s.docId, { docId: s.docId, docTitle: s.docTitle || '', sections: [] });
            }
            acc.get(s.docId)!.sections.push(s.rawTitle);
          }
          // (2) 跨维度 ### 子章节来源
          if (crossSubs) {
            for (const entry of crossSubs.values()) {
              if (!entry.docId) continue;
              if (!acc.has(entry.docId)) {
                acc.set(entry.docId, {
                  docId: entry.docId,
                  docTitle: entry.docTitle || '',
                  sections: [],
                });
              }
              acc.get(entry.docId)!.sections.push(entry.subTitle);
            }
          }
          return acc;
        })()
      : new Map();

    dimensions.push({
      id: dim.id,
      name: dim.name,
      status,
      coverage,
      questions: coverageQuestions,
      ...(sourceDocs ? { sections_by_doc: Array.from(sectionsByDoc.values()) } : {}),
    });
  }

  // 检测未分类章节（## 级标题未匹配到任何维度）
  for (const section of sections) {
    if (!matchedSectionTitles.has(section.rawTitle)) {
      uncategorizedSections.push(section.rawTitle);
    }
  }

  // 总覆盖度
  const totalQuestions = dimensions.reduce((sum, d) => sum + d.questions.length, 0);
  const totalAnswered = dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.status === 'answered').length,
    0,
  );
  const overallCoverage =
    totalQuestions > 0 ? Math.round((totalAnswered / totalQuestions) * 100) : 0;

  // must_answer 完成率
  const mustAnswerTotal = dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.must_answer).length,
    0,
  );
  const mustAnswerAnswered = dimensions.reduce(
    (sum, d) => sum + d.questions.filter((q) => q.must_answer && q.status === 'answered').length,
    0,
  );

  return {
    dimensions,
    uncategorized_sections: uncategorizedSections,
    overall_coverage: overallCoverage,
    must_answer_completion: {
      answered: mustAnswerAnswered,
      total: mustAnswerTotal,
    },
    genre,
    ...(sourceDocs ? { source_docs: sourceDocs } : {}),
  };
};

/**
 * 解析文档内容，生成维度覆盖度报告（单文档）。
 *
 * @param docContent GDD 文档 Markdown 内容
 * @param framework 维度骨架（loadFramework() 返回值）
 * @param options 品类 + 跳过的问题
 * @returns 覆盖度报告
 */
export const parseDesignCoverage = (
  docContent: string,
  framework: DesignFramework,
  options: ParseOptions = {},
): CoverageReport => {
  const sections = parseDocSections(docContent);
  return analyzeSections(sections, framework, options);
};

/**
 * 解析多文档内容，生成项目级覆盖度报告（跨文档）。
 *
 * @param docs 文档数组（id + title + content）
 * @param framework 维度骨架
 * @param options 品类 + 跳过的问题
 * @returns 覆盖度报告（含 source_docs + sections_by_doc）
 */
export interface MultiDocInput {
  id: string;
  title: string;
  content: string;
}

export const parseMultiDocCoverage = (
  docs: MultiDocInput[],
  framework: DesignFramework,
  options: ParseOptions = {},
): CoverageReport => {
  // 聚合所有文档的章节，带来源标注
  const allSections: DocSection[] = [];
  const sourceDocs: { id: string; title: string }[] = [];

  for (const doc of docs) {
    sourceDocs.push({ id: doc.id, title: doc.title });
    const docSections = parseDocSections(doc.content, doc.id, doc.title);
    allSections.push(...docSections);
  }

  return analyzeSections(allSections, framework, options, sourceDocs);
};

export default {
  loadFramework,
  detectGenre,
  parseDesignCoverage,
  parseMultiDocCoverage,
  _resetFrameworkCache,
};
