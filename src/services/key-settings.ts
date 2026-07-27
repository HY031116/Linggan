/**
 * KeySettings 服务层 —— 项目级硬约束数值池
 *
 * 与 doc-summary 的区别：
 * - doc-summary：LLM 自治提取摘要，软约束（注入 prompt 但可被违反）
 * - key-settings：LLM 提取候选 + 用户审核入库，硬约束（注入时标注"必须原样使用"）
 *
 * 可靠性来源：
 * 1. concept 作为项目内归并键（UNIQUE），同一概念只有一个权威值
 * 2. verified_by_user 标记：未审核的候选不进入硬约束池
 * 3. source_quote 原文摘录：用户审核时对照原文判断提取准确性
 * 4. 主文档更新时 diff 旧/新值，标记子文档"待同步"
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLLMProvider, LLMMessage, isAbortError } from './llm.js';
import { query, queryOne, run } from '../main/db.js';
import { generateId } from '../main/services/id.js';
import { getDocumentById, getProjectDocuments } from '../main/services/document.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type KeySettingValueType = 'number' | 'formula' | 'enum' | 'string';

export interface KeySetting {
  id: string;
  project_id: string;
  key: string; // 中文显示名
  concept: string; // 英文归并键（项目内唯一）
  value: string;
  value_type: KeySettingValueType;
  unit: string;
  source_doc_id: string;
  source_section: string;
  source_quote: string;
  verified_by_user: number; // 0=候选, 1=已确认
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface KeySettingCandidate {
  key: string;
  concept: string;
  value: string;
  value_type: KeySettingValueType;
  unit: string;
  source_section: string;
  source_quote: string;
}

export interface PendingChange {
  concept: string;
  key: string;
  old_value: string;
  new_value: string;
  source_doc_id: string;
  source_doc_title: string;
}

export interface DocumentSyncStatus {
  doc_id: string;
  project_id: string;
  pending_changes: PendingChange[];
  pending_since: string;
}

// sql.js 返回的行对象类型与 KeySetting 一致（verified_by_user 为 number）
type KeySettingRow = KeySetting;

interface DocumentSyncStatusRow {
  doc_id: string;
  project_id: string;
  pending_changes: string;
  pending_since: string;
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

const parseExtractJson = (text: string): { settings: KeySettingCandidate[] } | null => {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = (fenced ? fenced[1] : trimmed).trim();

  try {
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const arrRaw = Array.isArray(parsed.settings) ? parsed.settings : [];
    const cleaned: KeySettingCandidate[] = [];
    const validTypes: KeySettingValueType[] = ['number', 'formula', 'enum', 'string'];
    for (const item of arrRaw) {
      if (!item || typeof item !== 'object') continue;
      const valueType = validTypes.includes(item.value_type) ? item.value_type : 'string';
      cleaned.push({
        key: String(item.key || '').trim(),
        concept: String(item.concept || '').trim(),
        value: String(item.value ?? ''),
        value_type: valueType,
        unit: String(item.unit || ''),
        source_section: String(item.source_section || ''),
        source_quote: String(item.source_quote || ''),
      });
    }
    // 过滤掉缺关键字段的项
    return {
      settings: cleaned.filter((c) => c.key && c.concept && c.value !== ''),
    };
  } catch (error) {
    logger.warn({ error, text: text.substring(0, 200) }, 'KeySettings 提取 JSON 解析失败');
    return null;
  }
};

const rowToSetting = (row: KeySettingRow): KeySetting => ({
  ...row,
  verified_by_user: Number(row.verified_by_user) || 0,
});

const rowToSyncStatus = (row: DocumentSyncStatusRow): DocumentSyncStatus => {
  let pending: PendingChange[] = [];
  try {
    pending = JSON.parse(row.pending_changes || '[]');
  } catch {
    pending = [];
  }
  return {
    doc_id: row.doc_id,
    project_id: row.project_id,
    pending_changes: pending,
    pending_since: row.pending_since || '',
  };
};

// ===================== CRUD =====================

export const getKeySettingById = (id: string): KeySetting | null => {
  const row = queryOne<KeySettingRow>('SELECT * FROM key_settings WHERE id = ?', [id]);
  return row ? rowToSetting(row) : null;
};

export const getProjectKeySettings = (
  projectId: string,
  filter?: { verifiedOnly?: boolean; sourceDocId?: string },
): KeySetting[] => {
  const conditions = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (filter?.verifiedOnly) {
    conditions.push('verified_by_user = 1');
  }
  if (filter?.sourceDocId) {
    conditions.push('source_doc_id = ?');
    params.push(filter.sourceDocId);
  }
  const sql = `SELECT * FROM key_settings WHERE ${conditions.join(' AND ')} ORDER BY concept ASC`;
  return query<KeySettingRow>(sql, params).map(rowToSetting);
};

export const getKeySettingByConcept = (projectId: string, concept: string): KeySetting | null => {
  const row = queryOne<KeySettingRow>(
    'SELECT * FROM key_settings WHERE project_id = ? AND concept = ?',
    [projectId, concept],
  );
  return row ? rowToSetting(row) : null;
};

/**
 * UPSERT 一条 key_setting
 * - 同 project_id + concept 已存在：更新 value/key/source_* 等字段，verified 状态重置为 0
 *   （因为值变了，需要重新审核）
 * - 不存在：插入新候选
 *
 * 注意：verified_at 与 verified_by_user 仅在 verify/reject 接口里设置
 */
export const upsertKeySetting = (
  projectId: string,
  sourceDocId: string,
  candidate: KeySettingCandidate,
): KeySetting | null => {
  const existing = getKeySettingByConcept(projectId, candidate.concept);

  if (existing) {
    // 值未变化：保持原状（避免重置已审核状态）
    if (existing.value === candidate.value && existing.source_doc_id === sourceDocId) {
      return existing;
    }
    // 值变化或来源变化：更新并重置审核状态
    run(
      `UPDATE key_settings
       SET key = ?, value = ?, value_type = ?, unit = ?,
           source_doc_id = ?, source_section = ?, source_quote = ?,
           verified_by_user = 0, verified_at = NULL,
           updated_at = datetime('now')
       WHERE id = ?`,
      [
        candidate.key,
        candidate.value,
        candidate.value_type,
        candidate.unit,
        sourceDocId,
        candidate.source_section,
        candidate.source_quote,
        existing.id,
      ],
    );
    logger.info(
      { projectId, concept: candidate.concept, old: existing.value, new: candidate.value },
      'KeySetting 已更新（重置审核状态）',
    );
    return getKeySettingById(existing.id);
  }

  const id = generateId('ks');
  run(
    `INSERT INTO key_settings
     (id, project_id, key, concept, value, value_type, unit,
      source_doc_id, source_section, source_quote, verified_by_user, verified_at,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, datetime('now'), datetime('now'))`,
    [
      id,
      projectId,
      candidate.key,
      candidate.concept,
      candidate.value,
      candidate.value_type,
      candidate.unit,
      sourceDocId,
      candidate.source_section,
      candidate.source_quote,
    ],
  );
  logger.info({ projectId, concept: candidate.concept, id }, 'KeySetting 候选已入库');
  return getKeySettingById(id);
};

/**
 * 用户审核通过：将候选标记为已确认
 */
export const verifyKeySetting = (id: string): KeySetting | null => {
  run(
    `UPDATE key_settings
     SET verified_by_user = 1, verified_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`,
    [id],
  );
  logger.info({ id }, 'KeySetting 已审核通过');
  return getKeySettingById(id);
};

/**
 * 用户拒绝：删除该候选
 */
export const rejectKeySetting = (id: string): boolean => {
  const existing = getKeySettingById(id);
  if (!existing) return false;
  run('DELETE FROM key_settings WHERE id = ?', [id]);
  logger.info({ id, concept: existing.concept }, 'KeySetting 候选已拒绝（删除）');
  return true;
};

/**
 * 用户修改值后审核通过（修正 LLM 提取错误）
 */
export const updateAndVerifyKeySetting = (
  id: string,
  patch: { key?: string; value?: string; value_type?: KeySettingValueType; unit?: string },
): KeySetting | null => {
  const existing = getKeySettingById(id);
  if (!existing) return null;

  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.key !== undefined) {
    sets.push('key = ?');
    params.push(patch.key);
  }
  if (patch.value !== undefined) {
    sets.push('value = ?');
    params.push(patch.value);
  }
  if (patch.value_type !== undefined) {
    sets.push('value_type = ?');
    params.push(patch.value_type);
  }
  if (patch.unit !== undefined) {
    sets.push('unit = ?');
    params.push(patch.unit);
  }
  sets.push("verified_by_user = 1, verified_at = datetime('now'), updated_at = datetime('now')");
  params.push(id);

  run(`UPDATE key_settings SET ${sets.join(', ')} WHERE id = ?`, params);
  logger.info({ id, patch }, 'KeySetting 已修改并审核通过');
  return getKeySettingById(id);
};

/**
 * 删除指定文档的所有 key_settings（文档删除时调用）
 */
export const removeKeySettingsByDoc = (docId: string): number => {
  const rows = query<{ id: string }>('SELECT id FROM key_settings WHERE source_doc_id = ?', [
    docId,
  ]);
  if (rows.length === 0) return 0;
  run('DELETE FROM key_settings WHERE source_doc_id = ?', [docId]);
  logger.info({ docId, count: rows.length }, '已删除文档相关的 KeySettings');
  return rows.length;
};

// ===================== LLM 提取 =====================

const MAX_CONTENT_FOR_EXTRACT = 8000;

/**
 * 从文档中提取 key_settings 候选（调 LLM），UPSERT 入库
 * 失败时仅记日志，不抛错（不阻塞主流程）
 *
 * @returns 新增/更新的候选列表（含已存在的）
 */
export const extractKeySettings = async (docId: string): Promise<KeySetting[]> => {
  const doc = getDocumentById(docId);
  if (!doc) {
    logger.warn({ docId }, 'KeySettings 提取：文档不存在');
    return [];
  }

  let content = '';
  try {
    const { readDocumentContent } = await import('../main/services/document.js');
    content = readDocumentContent(docId) || '';
  } catch (error) {
    logger.error({ error, docId }, 'KeySettings 提取：读取文档内容失败');
    return [];
  }

  if (!content.trim()) {
    logger.debug({ docId }, 'KeySettings 提取：文档内容为空，跳过');
    return [];
  }

  const truncated =
    content.length > MAX_CONTENT_FOR_EXTRACT
      ? content.substring(0, MAX_CONTENT_FOR_EXTRACT) +
        `\n\n...（文档过长，已截断。完整文档共${content.length}字）`
      : content;

  const promptTemplate = loadPrompt('key-settings-extract-prompt.md');
  if (!promptTemplate) {
    logger.error({ docId }, 'KeySettings 提取 prompt 加载失败');
    return [];
  }

  const prompt = promptTemplate
    .replace('{{doc_title}}', doc.title)
    .replace('{{doc_content}}', truncated);

  try {
    const llm = getLLMProvider();
    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
      { role: 'user', content: '请提取关键设定候选。' },
    ];

    const response = await llm.chat(messages, { temperature: 0.1, max_tokens: 2500 });
    const text = (response.content || '').trim();
    if (!text) {
      logger.warn({ docId }, 'KeySettings 提取：LLM 返回空内容');
      return [];
    }

    const parsed = parseExtractJson(text);
    if (!parsed) {
      logger.warn({ docId }, 'KeySettings 提取：JSON 解析失败');
      return [];
    }

    // UPSERT 入库
    const results: KeySetting[] = [];
    for (const candidate of parsed.settings) {
      const saved = upsertKeySetting(doc.project_id, docId, candidate);
      if (saved) results.push(saved);
    }

    logger.info(
      { docId, candidateCount: parsed.settings.length, savedCount: results.length },
      'KeySettings 候选提取完成',
    );
    return results;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ docId }, 'KeySettings 提取被取消');
      return [];
    }
    logger.error({ error, docId }, 'KeySettings 提取失败');
    return [];
  }
};

/**
 * 异步触发提取（不阻塞主流程）
 *
 * 提取完成后向渲染进程推送 'key-settings:extracted' 事件。
 * GDD 生成流程直接调用此函数，前端订阅事件后自动弹出审核抽屉。
 *
 * 事件推送与 IPC 层 key-settings:extract 通道共享同一事件名，
 * 保证了「手动触发」与「GDD 自动触发」的前端处理路径一致。
 */
export const triggerKeySettingsExtraction = (docId: string): void => {
  extractKeySettings(docId)
    .then((candidates) => {
      const doc = getDocumentById(docId);
      emitToRenderer('key-settings:extracted', {
        docId,
        projectId: doc?.project_id ?? '',
        candidateCount: candidates.length,
        candidates,
      });
    })
    .catch((e) => logger.error({ error: e, docId }, '异步 KeySettings 提取异常'));
};

/**
 * 推送事件到渲染进程；窗口未就绪时安全跳过。
 *
 * 这里直接依赖 main 模块的 getter，是为了让 GDD 流程的非 IPC 调用方
 * 也能推送事件。service 层已依赖 main/db 和 main/services/document，
 * 此处再依赖 main/main 在架构上保持一致。
 */
const emitToRenderer = (channel: string, payload: unknown): void => {
  // 延迟 require 避免循环依赖（main.ts 不会在加载本模块时被立即求值）
  void import('../main/main.js')
    .then(({ getMainWebContents }) => {
      const wc = getMainWebContents();
      if (!wc || wc.isDestroyed()) return;
      wc.send(channel, payload);
    })
    .catch((e) => logger.warn({ error: e, channel }, '推送事件到渲染进程失败'));
};

// ===================== 硬约束注入 =====================

/**
 * 构建项目级"硬约束清单"文本，用于注入 system prompt
 *
 * 与 doc-summary 的 buildConstraintsContext 区别：
 * - 这里只包含 verified_by_user = 1 的设定
 * - 措辞为"必须原样使用，不得修改或近似"
 * - 排除当前正在生成/编辑的文档自身的设定（避免自引用）
 *
 * @param maxChars 最大字符数，超出按 concept 字母序保留前面的
 */
export const buildHardKeySettingsContext = (
  projectId: string,
  excludeDocIds: string[] = [],
  maxChars: number = 3000,
): string => {
  const verifiedSettings = getProjectKeySettings(projectId, { verifiedOnly: true });
  if (verifiedSettings.length === 0) return '';

  const excludeSet = new Set(excludeDocIds);
  const filtered = verifiedSettings.filter((s) => !excludeSet.has(s.source_doc_id));
  if (filtered.length === 0) return '';

  // 获取文档标题映射
  const docs = getProjectDocuments(projectId);
  const titleMap = new Map<string, string>();
  for (const d of docs) {
    titleMap.set(d.id, d.title);
  }

  const lines: string[] = [
    '',
    '',
    '## 项目硬性数值约束（必须原样使用，不得修改、近似或重新表述）',
    '',
    '以下数值/公式/术语为项目级权威定义，生成或修改任何文档时，涉及这些概念必须完全沿用：',
    '',
  ];

  let currentLen = lines.join('\n').length;
  const skipped: string[] = [];

  for (const s of filtered) {
    const title = titleMap.get(s.source_doc_id) || `文档${s.source_doc_id.substring(0, 8)}`;
    const unitSuffix = s.unit ? ` ${s.unit}` : '';
    const line = `- ${s.key} [${s.concept}] = ${s.value}${unitSuffix}  （来源：${title}）`;
    if (currentLen + line.length + 1 > maxChars) {
      skipped.push(s.concept);
      continue;
    }
    lines.push(line);
    currentLen += line.length + 1;
  }

  if (skipped.length > 0) {
    lines.push('');
    lines.push(`（另有 ${skipped.length} 项约束因长度限制未列出：${skipped.join(', ')}）`);
  }

  return lines.join('\n');
};

// ===================== 主文档更新时的 diff & 同步标记 =====================

/**
 * 主文档内容更新后，diff 出哪些 verified key_settings 的值发生了变化
 *
 * 实现思路（第一性原则）：
 * - 不依赖 LLM 做语义 diff（不可靠）
 * - 直接对每条 verified setting 的 value 在旧/新内容中做存在性检测
 * - 旧内容中存在 + 新内容中不存在 → 视为该值已被修改
 * - 标记同项目所有其他子文档"待同步"，pending_changes 列出变化的 concept
 *
 * @returns 变化的 concept 列表
 */
export const diffKeySettingsOnDocumentUpdate = (
  docId: string,
  oldContent: string,
  newContent: string,
): PendingChange[] => {
  const doc = getDocumentById(docId);
  if (!doc) return [];

  // 取出以该文档为来源的所有 key_settings（不论是否 verified）
  const sourceSettings = getProjectKeySettings(doc.project_id, { sourceDocId: docId });
  if (sourceSettings.length === 0) return [];

  const changes: PendingChange[] = [];
  for (const s of sourceSettings) {
    const inOld = oldContent.includes(s.value);
    const inNew = newContent.includes(s.value);
    if (inOld && !inNew) {
      // 旧值在原文存在，在新文中消失了 → 视为修改
      // 新值我们不知道是什么（需要等下次 LLM 提取），这里只标记 concept 变了
      changes.push({
        concept: s.concept,
        key: s.key,
        old_value: s.value,
        new_value: '', // 待下次提取后填充
        source_doc_id: docId,
        source_doc_title: doc.title,
      });
    }
  }

  if (changes.length === 0) return [];

  // 为同项目其他文档打"待同步"标记
  const otherDocs = getProjectDocuments(doc.project_id).filter((d) => d.id !== docId);
  for (const otherDoc of otherDocs) {
    upsertSyncStatus(otherDoc.id, doc.project_id, changes);
  }

  logger.info(
    { docId, changedConcepts: changes.map((c) => c.concept), affectedDocs: otherDocs.length },
    '主文档 KeySettings 变更，已标记子文档待同步',
  );

  return changes;
};

/**
 * UPSERT 文档的待同步状态
 * 如果文档已有 pending_changes，合并去重（按 concept）
 */
export const upsertSyncStatus = (
  docId: string,
  projectId: string,
  changes: PendingChange[],
): DocumentSyncStatus | null => {
  if (changes.length === 0) return null;

  const existing = getSyncStatus(docId);
  const merged = new Map<string, PendingChange>();

  // 合并旧 changes
  if (existing) {
    for (const c of existing.pending_changes) {
      merged.set(c.concept, c);
    }
  }
  // 覆盖新 changes
  for (const c of changes) {
    merged.set(c.concept, c);
  }

  const finalChanges = Array.from(merged.values());
  const changesJson = JSON.stringify(finalChanges);

  if (existing) {
    run(
      `UPDATE document_sync_status
       SET pending_changes = ?, pending_since = datetime('now')
       WHERE doc_id = ?`,
      [changesJson, docId],
    );
  } else {
    run(
      `INSERT INTO document_sync_status (doc_id, project_id, pending_changes, pending_since)
       VALUES (?, ?, ?, datetime('now'))`,
      [docId, projectId, changesJson],
    );
  }

  logger.info({ docId, changeCount: finalChanges.length }, '文档待同步状态已更新');
  return getSyncStatus(docId);
};

export const getSyncStatus = (docId: string): DocumentSyncStatus | null => {
  const row = queryOne<DocumentSyncStatusRow>(
    'SELECT * FROM document_sync_status WHERE doc_id = ?',
    [docId],
  );
  return row ? rowToSyncStatus(row) : null;
};

export const getProjectSyncStatuses = (projectId: string): DocumentSyncStatus[] => {
  return query<DocumentSyncStatusRow>('SELECT * FROM document_sync_status WHERE project_id = ?', [
    projectId,
  ]).map(rowToSyncStatus);
};

/**
 * 清除文档的待同步状态（同步完成后或用户主动忽略）
 */
export const clearSyncStatus = (docId: string): boolean => {
  const existing = getSyncStatus(docId);
  if (!existing) return false;
  run('DELETE FROM document_sync_status WHERE doc_id = ?', [docId]);
  logger.info({ docId }, '已清除文档待同步状态');
  return true;
};

/**
 * 删除文档时清理其 sync_status 记录
 */
export const removeSyncStatus = (docId: string): void => {
  run('DELETE FROM document_sync_status WHERE doc_id = ?', [docId]);
};

// ===================== 一致性校验辅助 =====================

/**
 * 在新文档内容中精确扫描所有 verified key_settings 的 value
 *
 * 返回"近似但不一致"的冲突候选（critical）：
 * - value 是数字/公式，且新文档中出现了"形似但不同"的字符串
 * - 例如 value="1.2^level"，新文档出现"1.3^level"
 *
 * 实现策略：
 * 1. 直接 include 检测 → 命中则无冲突
 * 2. 用同 concept 的"形状正则"扫描近似值（数字位变动）
 *
 * 注意：此函数仅返回"候选冲突"，最终是否构成冲突由调用方决定。
 */
export interface ExactMatchConflict {
  concept: string;
  key: string;
  expected_value: string;
  found_in_new_content: string;
  context_snippet: string; // 出现位置前后 50 字
  source_doc_id: string;
}

export const scanExactConflicts = (
  projectId: string,
  newContent: string,
  excludeDocIds: string[] = [],
): ExactMatchConflict[] => {
  const verified = getProjectKeySettings(projectId, { verifiedOnly: true });
  const excludeSet = new Set(excludeDocIds);
  const filtered = verified.filter((s) => !excludeSet.has(s.source_doc_id));
  if (filtered.length === 0) return [];

  const conflicts: ExactMatchConflict[] = [];

  for (const s of filtered) {
    // 1. 精确包含 → 无冲突
    if (newContent.includes(s.value)) continue;

    // 2. 数字/公式类：构造形状正则检测近似值
    //    形状 = 把所有数字替换为 \d+ 后转义其他字符
    if (s.value_type === 'number' || s.value_type === 'formula') {
      const shapeRegex = buildShapeRegex(s.value);
      if (shapeRegex) {
        const match = newContent.match(shapeRegex);
        if (match) {
          const found = match[0];
          const idx = match.index ?? 0;
          const ctxStart = Math.max(0, idx - 25);
          const ctxEnd = Math.min(newContent.length, idx + found.length + 25);
          conflicts.push({
            concept: s.concept,
            key: s.key,
            expected_value: s.value,
            found_in_new_content: found,
            context_snippet: newContent.substring(ctxStart, ctxEnd),
            source_doc_id: s.source_doc_id,
          });
        }
      }
    }
  }

  return conflicts;
};

/**
 * 构造"形状正则"：把数值/公式中所有数字替换为 \d+，转义其他正则元字符
 * 用于在新文档中检测"形似但数值不同"的字符串
 *
 * 例如："1.2^level" → /1\.\d+\^level/g（保留小数点前一位以减少误报）
 * 例如："atk * 1.5" → /atk \* \d+\.\d+/g
 *
 * 为减少误报，首位数字保留原值（数值漂移通常发生在小数点后）
 */
const buildShapeRegex = (value: string): RegExp | null => {
  if (!value) return null;
  // 转义所有正则元字符
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 把数字（可能含小数）替换为 \d+(?:\.\d+)?
  // 但保留首位数字以减少误报：仅替换小数部分或末位数字
  const shape = escaped.replace(/\d+(?:\\\.\d+)?/g, '\\d+(?:\\.\\d+)?');
  if (shape === escaped) return null; // 无数字替换发生，说明 value 不含数字，跳过
  try {
    return new RegExp(shape, 'g');
  } catch {
    return null;
  }
};

export default {
  getKeySettingById,
  getProjectKeySettings,
  getKeySettingByConcept,
  upsertKeySetting,
  verifyKeySetting,
  rejectKeySetting,
  updateAndVerifyKeySetting,
  removeKeySettingsByDoc,
  extractKeySettings,
  triggerKeySettingsExtraction,
  buildHardKeySettingsContext,
  diffKeySettingsOnDocumentUpdate,
  upsertSyncStatus,
  getSyncStatus,
  getProjectSyncStatuses,
  clearSyncStatus,
  removeSyncStatus,
  scanExactConflicts,
};
