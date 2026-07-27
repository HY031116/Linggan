/**
 * 项目级总览摘要服务
 *
 * 定位：跨文档综合，输出项目整体蓝图（项目定位/核心玩法/主要系统/关键设计决策/覆盖状态）。
 * 区别于：
 *   - doc_summaries（单文档关键设定摘要，用于跨文档约束注入，硬约束）
 *   - KeySettings（数值硬约束池）
 *   - agent_memories（跨会话用户偏好/决策，软背景）
 * 项目级总览是"项目级认知"层，帮助用户快速回忆项目全貌，不参与约束检测。
 *
 * 缓存策略：
 *   - project_summaries 表缓存，文档 create/update/delete 时失效（删除缓存行）
 *   - 下次 getProjectSummary 返回 null，由调用方决定是否触发 extract
 *   - source_doc_ids 记录生成时的文档清单，用于判断缓存是否过期
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLLMProvider, LLMMessage, isAbortError } from './llm.js';
import { queryOne, run } from '../main/db.js';
import { getProjectById } from '../main/services/project.js';
import { getProjectDocuments } from '../main/services/document.js';
import { getProjectSummaries } from './doc-summary.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ProjectSummary {
  project_id: string;
  summary: string;
  doc_count: number;
  source_doc_ids: string[];
  updated_at: string;
}

interface ProjectSummaryRow {
  project_id: string;
  summary: string;
  doc_count: number;
  source_doc_ids: string;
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

const rowToSummary = (row: ProjectSummaryRow): ProjectSummary => {
  let sourceDocIds: string[] = [];
  try {
    sourceDocIds = JSON.parse(row.source_doc_ids || '[]');
  } catch {
    sourceDocIds = [];
  }
  return {
    project_id: row.project_id,
    summary: row.summary || '',
    doc_count: row.doc_count || 0,
    source_doc_ids: sourceDocIds,
    updated_at: row.updated_at || '',
  };
};

/**
 * 构建文档清单文本（标题 + 单文档摘要），供 LLM 综合
 */
const buildDocsOverview = (
  projectId: string,
): {
  overview: string;
  docIds: string[];
} => {
  const docs = getProjectDocuments(projectId);
  const summaries = getProjectSummaries(projectId);
  const summaryMap = new Map(summaries.map((s) => [s.doc_id, s]));

  const lines: string[] = [];
  const docIds: string[] = [];
  for (const doc of docs) {
    docIds.push(doc.id);
    const s = summaryMap.get(doc.id);
    const summaryText = s?.summary || '（暂无摘要）';
    // 限制单文档摘要长度，避免总输入过长
    const truncated =
      summaryText.length > 500 ? summaryText.substring(0, 500) + '...' : summaryText;
    lines.push(`#### ${doc.title}\n${truncated}\n`);
  }
  return { overview: lines.join('\n'), docIds };
};

/**
 * 提取项目级总览摘要（调 LLM），并写入 project_summaries 表
 *
 * 输入：项目所有文档的标题 + 单文档摘要（来自 doc_summaries）
 * 输出：项目级总览（项目定位/核心玩法/主要系统/关键设计决策/覆盖状态）
 *
 * 失败时仅记日志，不抛错（遵循 doc-summary 模式）
 */
export const extractProjectSummary = async (projectId: string): Promise<ProjectSummary | null> => {
  const project = getProjectById(projectId);
  if (!project) {
    logger.warn({ projectId }, '项目总览提取：项目不存在');
    return null;
  }

  const docs = getProjectDocuments(projectId);
  if (docs.length === 0) {
    logger.debug({ projectId }, '项目总览提取：项目无文档，跳过');
    return null;
  }

  const { overview, docIds } = buildDocsOverview(projectId);
  if (!overview.trim()) {
    logger.debug({ projectId }, '项目总览提取：文档清单为空，跳过');
    return null;
  }

  const promptTemplate = loadPrompt('project-summary-prompt.md');
  if (!promptTemplate) {
    logger.error({ projectId }, '项目总览 prompt 加载失败');
    return null;
  }

  const prompt = promptTemplate
    .replace('{{project_name}}', project.name)
    .replace('{{project_description}}', project.description || '（无描述）')
    .replace('{{docs_overview}}', overview);

  try {
    const llm = getLLMProvider();
    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
      { role: 'user', content: '请生成项目级总览摘要。' },
    ];

    const response = await llm.chat(messages, { temperature: 0.3, max_tokens: 2000 });
    const text = (response.content || '').trim();
    if (!text) {
      logger.warn({ projectId }, '项目总览提取：LLM 返回空内容');
      return null;
    }

    const sourceDocIdsJson = JSON.stringify(docIds);

    // UPSERT
    const existing = queryOne<{ project_id: string }>(
      'SELECT project_id FROM project_summaries WHERE project_id = ?',
      [projectId],
    );

    if (existing) {
      run(
        `UPDATE project_summaries
         SET summary = ?, doc_count = ?, source_doc_ids = ?, updated_at = datetime('now')
         WHERE project_id = ?`,
        [text, docs.length, sourceDocIdsJson, projectId],
      );
    } else {
      run(
        `INSERT INTO project_summaries (project_id, summary, doc_count, source_doc_ids, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
        [projectId, text, docs.length, sourceDocIdsJson],
      );
    }

    const result: ProjectSummary = {
      project_id: projectId,
      summary: text,
      doc_count: docs.length,
      source_doc_ids: docIds,
      updated_at: new Date().toISOString(),
    };

    logger.info({ projectId, docCount: docs.length }, '项目总览摘要已提取并保存');
    return result;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ projectId }, '项目总览提取被取消');
      return null;
    }
    logger.error({ error, projectId }, '项目总览提取失败');
    return null;
  }
};

/**
 * 读取缓存的项目总览摘要（不调 LLM）
 *
 * 返回 null 的情况：
 *   - 项目无缓存
 *   - 缓存的 source_doc_ids 与当前项目文档清单不一致（缓存过期）
 */
export const getProjectSummary = (projectId: string): ProjectSummary | null => {
  const row = queryOne<ProjectSummaryRow>(
    'SELECT project_id, summary, doc_count, source_doc_ids, updated_at FROM project_summaries WHERE project_id = ?',
    [projectId],
  );
  if (!row) return null;

  const summary = rowToSummary(row);

  // 缓存过期检查：source_doc_ids 与当前项目文档清单不一致则视为过期
  const currentDocs = getProjectDocuments(projectId);
  const currentDocIds = new Set(currentDocs.map((d) => d.id));
  const cachedDocIds = new Set(summary.source_doc_ids);

  if (currentDocIds.size !== cachedDocIds.size) {
    return null;
  }
  for (const id of currentDocIds) {
    if (!cachedDocIds.has(id)) return null;
  }

  return summary;
};

/**
 * 失效项目总览缓存（文档 create/update/delete 时调用）
 */
export const invalidateProjectSummary = (projectId: string): void => {
  run('DELETE FROM project_summaries WHERE project_id = ?', [projectId]);
  logger.debug({ projectId }, '项目总览缓存已失效');
};

export default {
  extractProjectSummary,
  getProjectSummary,
  invalidateProjectSummary,
};
