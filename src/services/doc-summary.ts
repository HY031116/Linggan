/**
 * 文档摘要服务
 *
 * 维护每份 GDD 文档的"关键设定摘要"，用于：
 * 1. 生成新文档前注入项目级"设计约束清单"（避免跨文档矛盾）
 * 2. 生成完成后做一致性校验
 *
 * 摘要提取为异步：文档创建/更新后触发，不阻塞主流程。
 * 摘要缺失/失败时，生成流程降级为无约束生成，不报错。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLLMProvider, LLMMessage, isAbortError } from './llm.js';
import { query, queryOne, run } from '../main/db.js';
import { getDocumentById, getProjectDocuments } from '../main/services/document.js';
// 注意：key-settings.ts 不 import doc-summary.ts，无循环依赖
import { scanExactConflicts, type ExactMatchConflict } from './key-settings.js';
import { logger } from '../utils/logger.js';
import { trackBackgroundTask } from '../utils/background-tasks.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface KeySetting {
  key: string;
  value: string;
  concept: string;
}

export interface DocSummary {
  doc_id: string;
  project_id: string;
  summary: string;
  key_settings: KeySetting[];
  extracted_from_version: string;
  updated_at: string;
}

export interface ConsistencyConflict {
  severity: 'critical' | 'warning' | 'info';
  existing_doc: string;
  existing_setting: string;
  new_content: string;
  description: string;
  suggestion: string;
}

interface DocSummaryRow {
  doc_id: string;
  project_id: string;
  summary: string;
  key_settings: string;
  extracted_from_version: string;
  updated_at: string;
}

const loadPrompt = (fileName: string): string => {
  let filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', 'prompts', fileName);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    logger.error({ error, fileName }, '加载提示词失败');
    return '';
  }
};

/**
 * 解析 LLM 返回的 JSON，容忍 markdown 代码块包裹和前后空白
 */
const parseSummaryJson = (text: string): { summary: string; key_settings: KeySetting[] } | null => {
  const trimmed = text.trim();
  // 去除可能的 markdown 代码块包裹
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = (fenced ? fenced[1] : trimmed).trim();

  try {
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
    const keySettings = Array.isArray(parsed.key_settings) ? parsed.key_settings : [];
    const cleaned: KeySetting[] = [];
    for (const item of keySettings) {
      if (
        item &&
        typeof item === 'object' &&
        typeof item.key === 'string' &&
        typeof item.value === 'string' &&
        typeof item.concept === 'string'
      ) {
        cleaned.push({ key: item.key, value: item.value, concept: item.concept });
      }
    }
    return { summary, key_settings: cleaned };
  } catch (error) {
    logger.warn({ error, text: text.substring(0, 200) }, '解析摘要 JSON 失败');
    return null;
  }
};

const parseConsistencyJson = (
  text: string,
): { conflicts: ConsistencyConflict[]; confidence: number } | null => {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = (fenced ? fenced[1] : trimmed).trim();

  try {
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const conflictsRaw = Array.isArray(parsed.conflicts) ? parsed.conflicts : [];
    const conflicts: ConsistencyConflict[] = [];
    for (const c of conflictsRaw) {
      if (!c || typeof c !== 'object') continue;
      const severity = c.severity;
      if (severity !== 'critical' && severity !== 'warning' && severity !== 'info') continue;
      conflicts.push({
        severity,
        existing_doc: String(c.existing_doc || ''),
        existing_setting: String(c.existing_setting || ''),
        new_content: String(c.new_content || ''),
        description: String(c.description || ''),
        suggestion: String(c.suggestion || ''),
      });
    }
    const confidence = typeof parsed.confidence === 'number' ? parsed.confidence : 0.5;
    return { conflicts, confidence };
  } catch (error) {
    logger.warn({ error, text: text.substring(0, 200) }, '解析一致性校验 JSON 失败');
    return null;
  }
};

const rowToSummary = (row: DocSummaryRow): DocSummary => {
  let keySettings: KeySetting[] = [];
  try {
    keySettings = JSON.parse(row.key_settings || '[]');
  } catch {
    keySettings = [];
  }
  return {
    doc_id: row.doc_id,
    project_id: row.project_id,
    summary: row.summary || '',
    key_settings: keySettings,
    extracted_from_version: row.extracted_from_version || '',
    updated_at: row.updated_at || '',
  };
};

/**
 * 提取文档的关键设定摘要（调 LLM），并写入 doc_summaries 表
 * 失败时仅记日志，不抛错
 */
export const extractSummary = async (
  docId: string,
  versionId?: string | null,
  signal?: AbortSignal,
): Promise<DocSummary | null> => {
  if (signal?.aborted) return null;
  const doc = getDocumentById(docId);
  if (!doc) {
    logger.warn({ docId }, '摘要提取：文档不存在');
    return null;
  }

  // 读取文档内容
  // 用动态 import 打破循环依赖：document.ts 静态 import 本模块，若本模块也静态 import document.ts 会成环
  let content = '';
  try {
    const { readDocumentContent } = await import('../main/services/document.js');
    content = readDocumentContent(docId) || '';
  } catch (error) {
    logger.error({ error, docId }, '摘要提取：读取文档内容失败');
    return null;
  }

  if (!content.trim()) {
    logger.debug({ docId }, '摘要提取：文档内容为空，跳过');
    return null;
  }

  // 截断超长文档，避免 LLM 调用成本过高
  const MAX_CONTENT_FOR_SUMMARY = 8000;
  const truncatedContent =
    content.length > MAX_CONTENT_FOR_SUMMARY
      ? content.substring(0, MAX_CONTENT_FOR_SUMMARY) +
        `\n\n...（文档过长，已截断。完整文档共${content.length}字）`
      : content;

  const promptTemplate = loadPrompt('doc-summary-prompt.md');
  if (!promptTemplate) {
    logger.error({ docId }, '摘要提取 prompt 加载失败');
    return null;
  }

  const prompt = promptTemplate
    .replace('{{doc_title}}', doc.title)
    .replace('{{doc_content}}', truncatedContent);

  try {
    const llm = getLLMProvider();
    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
      { role: 'user', content: '请提取关键设定摘要。' },
    ];

    const response = await llm.chat(messages, { temperature: 0.2, max_tokens: 2000, signal });
    if (signal?.aborted) return null;
    const text = (response.content || '').trim();
    if (!text) {
      logger.warn({ docId }, '摘要提取：LLM 返回空内容');
      return null;
    }

    const parsed = parseSummaryJson(text);
    if (!parsed) {
      logger.warn({ docId }, '摘要提取：JSON 解析失败');
      return null;
    }

    const keySettingsJson = JSON.stringify(parsed.key_settings);
    const extractedFromVersion = versionId || '';

    // UPSERT：存在则更新，不存在则插入
    const existing = queryOne<{ doc_id: string }>(
      'SELECT doc_id FROM doc_summaries WHERE doc_id = ?',
      [docId],
    );

    if (existing) {
      run(
        `UPDATE doc_summaries
         SET summary = ?, key_settings = ?, extracted_from_version = ?, updated_at = datetime('now')
         WHERE doc_id = ?`,
        [parsed.summary, keySettingsJson, extractedFromVersion, docId],
      );
    } else {
      run(
        `INSERT INTO doc_summaries (doc_id, project_id, summary, key_settings, extracted_from_version, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        [docId, doc.project_id, parsed.summary, keySettingsJson, extractedFromVersion],
      );
    }

    const result: DocSummary = {
      doc_id: docId,
      project_id: doc.project_id,
      summary: parsed.summary,
      key_settings: parsed.key_settings,
      extracted_from_version: extractedFromVersion,
      updated_at: new Date().toISOString(),
    };

    logger.info({ docId, settingCount: parsed.key_settings.length }, '文档摘要已提取并保存');
    return result;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ docId }, '摘要提取被取消');
      return null;
    }
    logger.error({ error, docId }, '摘要提取失败');
    return null;
  }
};

/**
 * 异步触发摘要提取（不阻塞主流程，失败仅记日志）
 */
export const triggerSummaryExtraction = (docId: string, versionId?: string | null): void => {
  const controller = new AbortController();
  const task = extractSummary(docId, versionId, controller.signal).catch((e) =>
    logger.error({ error: e, docId }, '异步摘要提取异常'),
  );
  trackBackgroundTask(task, () => controller.abort());
};

/**
 * 删除文档的摘要记录
 */
export const removeSummary = (docId: string): void => {
  run('DELETE FROM doc_summaries WHERE doc_id = ?', [docId]);
  logger.debug({ docId }, '文档摘要已删除');
};

/**
 * 获取项目下所有文档的摘要（不含当前正在生成的文档）
 */
export const getProjectSummaries = (
  projectId: string,
  excludeDocIds: string[] = [],
): DocSummary[] => {
  const rows = query<DocSummaryRow>(
    'SELECT doc_id, project_id, summary, key_settings, extracted_from_version, updated_at FROM doc_summaries WHERE project_id = ?',
    [projectId],
  );

  const excludeSet = new Set(excludeDocIds);
  return rows.filter((r) => !excludeSet.has(r.doc_id)).map(rowToSummary);
};

/**
 * 构建项目级"设计约束清单"文本，用于注入 system prompt
 *
 * 格式：
 *   ## 项目已有设计约束（必须遵守）
 *
 *   ### 战斗系统 GDD
 *   - 战斗类型: 实时动作
 *   - 伤害公式: atk * skill_multiplier - def * 0.5
 *
 *   ### 数值框架 GDD
 *   - 攻击力成长: 1.2^level
 */
export const buildConstraintsContext = (
  projectId: string,
  excludeDocIds: string[] = [],
  maxChars: number = 3000,
): string => {
  const summaries = getProjectSummaries(projectId, excludeDocIds);
  if (summaries.length === 0) return '';

  // 获取文档标题映射
  const docs = getProjectDocuments(projectId);
  const titleMap = new Map<string, string>();
  for (const d of docs) {
    titleMap.set(d.id, d.title);
  }

  const parts: string[] = ['\n\n## 项目已有设计约束（创建或编辑文档时必须遵守，不能与之矛盾）'];

  for (const s of summaries) {
    const title = titleMap.get(s.doc_id) || `文档${s.doc_id.substring(0, 8)}`;
    if (s.key_settings.length === 0 && !s.summary) continue;

    const settingLines = s.key_settings.map((k) => `- ${k.key}: ${k.value}`);
    const block = [`\n### ${title}`];
    if (s.summary) {
      block.push(s.summary);
    }
    if (settingLines.length > 0) {
      block.push(settingLines.join('\n'));
    }
    parts.push(block.join('\n'));
  }

  let result = parts.join('\n');

  if (result.length > maxChars) {
    result =
      result.substring(0, maxChars) +
      `\n\n...（约束清单过长，已截断。完整清单共${result.length}字）`;
  }

  return result;
};

/** 文档导航目录单项目最大列出条数 */
const MAX_NAV_DOCS = 30;
/** 导航目录最大字符数 */
const MAX_NAV_CHARS = 1500;
/** 导航目录单行摘要最大长度 */
const NAV_SUMMARY_CHARS = 60;

/**
 * 构建项目文档导航目录（拉取式上下文的"发现层"，docs/DESIGN-TASK.md M2 决策 5）。
 *
 * 与 buildConstraintsContext（软约束注入，防跑偏）的边界：
 * - 约束清单只含已提取摘要的文档且截断 3000 字，不提供 doc_id——Agent 无法据此直接取用
 * - 导航目录列出全部文档（含无摘要的），每行带 doc_id/标题/字数/更新日期/一行摘要，
 *   Agent 发现目标后自主 get_document 细读（分页已有），上下文决策权从框架交回 Agent
 *
 * 注入位置：稳定 system（文档列表变化频率低，前缀缓存仅在建/删文档时失效一次）
 *
 * @param projectId 当前项目 ID
 */
export const buildDocNavigationContext = (projectId: string): string => {
  const docs = getProjectDocuments(projectId);
  if (docs.length === 0) return '';

  const summaries = new Map(getProjectSummaries(projectId).map((s) => [s.doc_id, s.summary]));

  // 更新时间倒序：最近迭代过的文档排前面（设计任务最常引用近期文档）
  const sorted = [...docs].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  const shown = sorted.slice(0, MAX_NAV_DOCS);

  const lines = shown.map((d) => {
    // 一行摘要：取摘要正文首个非空行，剥离 markdown 标题符号，截断到上限
    const summaryRaw = summaries.get(d.id) || '';
    const firstLine =
      summaryRaw
        .split('\n')
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find((l) => l.length > 0) || '（无摘要）';
    const brief =
      firstLine.length > NAV_SUMMARY_CHARS
        ? firstLine.substring(0, NAV_SUMMARY_CHARS) + '…'
        : firstLine;
    const date = (d.updated_at || '').substring(0, 10);
    return `- ${d.id} | ${d.title} | ${d.word_count}字 | ${date} | ${brief}`;
  });

  const header =
    '\n\n## 项目文档目录（发现层）\n\n以下是当前项目的全部文档。需要某篇的具体内容时直接调用 get_document（doc_id），长文档支持 section / offset / max_length 分段读取；不确定是否相关时先看摘要判断：\n';
  /** 裁行后的统一计数提示（条数超限与字符超限共用，保证提示不被字符截断切掉） */
  const overflowNote = (listed: number): string =>
    `\n…（共 ${sorted.length} 篇，已列最近更新的 ${listed} 篇，其余用 list_documents 查看）`;

  // 长度兜底：总长超限时从末尾逐行收缩，计数提示始终保留在末尾
  let listedCount = lines.length;
  let body = lines.join('\n');
  while (
    header.length + body.length + overflowNote(listedCount).length > MAX_NAV_CHARS &&
    listedCount > 1
  ) {
    listedCount--;
    body = lines.slice(0, listedCount).join('\n');
  }

  let result = header + body;
  if (listedCount < sorted.length) {
    result += overflowNote(listedCount);
  }
  return result;
};

/**
 * 一致性校验：检查新生成的文档内容与项目已有约束是否冲突
 *
 * 校验策略：
 * 1. LLM 语义校验（主路径）：基于 buildConstraintsContext 构建的软约束清单
 * 2. 精确匹配兜底（scanExactConflicts）：基于已审核的 KeySettings（硬约束）
 *    用形状正则检测"形似但数值漂移"的字符串，弥补 LLM 可能漏判的数值差异
 *
 * 合并去重：以 concept 为键，LLM 已识别的冲突优先，兜底冲突仅作为补充
 *
 * 失败时返回 null（不阻塞生成流程）
 */
export const validateConsistency = async (
  projectId: string,
  newContent: string,
  excludeDocIds: string[] = [],
): Promise<{ conflicts: ConsistencyConflict[]; confidence: number } | null> => {
  // 先构建约束清单
  const constraintsText = buildConstraintsContext(projectId, excludeDocIds);
  if (!constraintsText.trim()) {
    // 无已有约束，直接通过
    return { conflicts: [], confidence: 1.0 };
  }

  const promptTemplate = loadPrompt('consistency-check-prompt.md');
  if (!promptTemplate) {
    logger.error('一致性校验 prompt 加载失败');
    return null;
  }

  // 截断新文档内容，避免 token 过长
  const MAX_NEW_CONTENT = 8000;
  const truncatedNew =
    newContent.length > MAX_NEW_CONTENT
      ? newContent.substring(0, MAX_NEW_CONTENT) +
        `\n\n...（新文档过长，已截断。完整内容共${newContent.length}字）`
      : newContent;

  const prompt = promptTemplate
    .replace('{{existing_constraints}}', constraintsText)
    .replace('{{new_document_content}}', truncatedNew);

  let llmResult: { conflicts: ConsistencyConflict[]; confidence: number } | null = null;
  try {
    const llm = getLLMProvider();
    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
      { role: 'user', content: '请检查一致性并输出 JSON。' },
    ];

    const response = await llm.chat(messages, { temperature: 0.1, max_tokens: 1500 });
    const text = (response.content || '').trim();
    if (!text) {
      logger.warn('一致性校验：LLM 返回空内容');
      return null;
    }

    const parsed = parseConsistencyJson(text);
    if (!parsed) {
      logger.warn('一致性校验：JSON 解析失败');
      return null;
    }
    llmResult = parsed;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info('一致性校验被取消');
      return null;
    }
    logger.error({ error }, '一致性校验失败');
    return null;
  }

  // 精确匹配兜底：扫描已审核 KeySettings 的形状漂移
  // LLM 可能漏判"1.5 → 1.3"这类数值漂移，正则匹配更可靠
  let exactConflicts: ExactMatchConflict[] = [];
  try {
    exactConflicts = scanExactConflicts(projectId, newContent, excludeDocIds);
  } catch (error) {
    logger.warn({ error }, '精确匹配兜底扫描失败，跳过');
  }

  // 获取文档标题映射，用于构造 ConsistencyConflict.existing_doc
  const docs = getProjectDocuments(projectId);
  const titleMap = new Map<string, string>();
  for (const d of docs) titleMap.set(d.id, d.title);

  // 合并去重：LLM 已识别的 concept 不再追加兜底冲突
  // LLM 的 ConsistencyConflict 没有 concept 字段，但 description 通常会提及 key
  // 简化策略：用 expected_value 字符串包含匹配作为去重键
  const llmExistingValues = new Set(
    llmResult.conflicts.map((c) => c.existing_setting).filter(Boolean),
  );

  const mergedConflicts = [...llmResult.conflicts];
  for (const ec of exactConflicts) {
    // 若 LLM 已识别该 expected_value，跳过
    if (llmExistingValues.has(ec.expected_value)) continue;
    // 若 LLM 结果中已包含 found_in_new_content 字符串，也跳过
    const foundAlready = llmResult.conflicts.some(
      (c) => c.new_content && c.new_content.includes(ec.found_in_new_content),
    );
    if (foundAlready) continue;

    const docTitle = titleMap.get(ec.source_doc_id) || `文档${ec.source_doc_id.substring(0, 8)}`;
    mergedConflicts.push({
      severity: 'critical', // 硬约束漂移视为 critical
      existing_doc: docTitle,
      existing_setting: ec.expected_value,
      new_content: ec.found_in_new_content,
      description: `【硬约束漂移】${ec.key}（${ec.concept}）的权威值为「${ec.expected_value}」，但新文档中出现「${ec.found_in_new_content}」。上下文：${ec.context_snippet}`,
      suggestion: `请改回「${ec.expected_value}」，或在 KeySettings 抽屉中更新权威值后再同步。`,
    });
  }

  logger.info(
    {
      llmConflictCount: llmResult.conflicts.length,
      exactConflictCount: exactConflicts.length,
      mergedCount: mergedConflicts.length,
      confidence: llmResult.confidence,
    },
    '一致性校验完成（含精确匹配兜底）',
  );

  return { conflicts: mergedConflicts, confidence: llmResult.confidence };
};

/**
 * 将冲突列表格式化为用户可读的提示文本
 */
export const formatConflictsForUser = (conflicts: ConsistencyConflict[]): string => {
  if (conflicts.length === 0) return '';

  const critical = conflicts.filter((c) => c.severity === 'critical');
  const warning = conflicts.filter((c) => c.severity === 'warning');
  const info = conflicts.filter((c) => c.severity === 'info');

  const lines: string[] = [];

  if (critical.length > 0) {
    lines.push(`⚠️ 检测到 ${critical.length} 处严重冲突（建议调整）：`);
    critical.forEach((c, i) => {
      lines.push(`${i + 1}. [${c.existing_doc}] ${c.description}`);
      lines.push(`   已有设定：${c.existing_setting}`);
      lines.push(`   新文档中：${c.new_content}`);
      if (c.suggestion) lines.push(`   建议：${c.suggestion}`);
    });
  }

  if (warning.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(`🔔 检测到 ${warning.length} 处可能的不一致：`);
    warning.forEach((c, i) => {
      lines.push(`${i + 1}. [${c.existing_doc}] ${c.description}`);
    });
  }

  if (info.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(`ℹ️ ${info.length} 处提示：`);
    info.forEach((c, i) => {
      lines.push(`${i + 1}. [${c.existing_doc}] ${c.description}`);
    });
  }

  return lines.join('\n');
};

export default {
  extractSummary,
  triggerSummaryExtraction,
  removeSummary,
  getProjectSummaries,
  buildConstraintsContext,
  validateConsistency,
  formatConflictsForUser,
};
