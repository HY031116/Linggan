/**
 * Agent 长期记忆服务层 —— 跨会话累积用户偏好/设计决策/教训/项目脉络
 *
 * 定位（与 KeySettings 的边界铁律）：
 *   - key_settings = 项目内具体数值（硬约束，可被 check_consistency 校验，注入时标注"必须原样使用"）
 *   - agent_memories = 软背景（影响生成风格/方向，不参与冲突检测，注入时标注"参考背景"）
 *
 * 记忆类型（4 类，GDD 领域化）：
 *   - preference      用户偏好（跨项目，project_id=NULL）：风格/格式/沟通习惯
 *   - design_decision 设计决策（项目级）：方向性选择（如"战斗采用回合制"）
 *   - lesson          错误教训（项目级或跨项目）：避免重蹈覆辙
 *   - project_arc     项目脉络（项目级）：项目演化轨迹（如"从 MOCA 转向 RPG"）
 *
 * 可靠性来源（参考 KeySettings 模式）：
 *   1. verified_by_user 标记：Agent 自动保存的候选（0）vs 用户确认/手动新增（1）
 *   2. importance 1-5：影响召回优先级，Agent 保存默认 3，用户手动新增默认 4
 *   3. use_count + last_used_at：召回反馈信号，常被召回的更靠前
 *   4. 单对话 save_memory 调用上限：防 LLM 滥用污染记忆池
 *
 * 召回策略（GDD 场景特化）：
 *   1. 当前项目的 design_decision + project_arc（最高优先级）
 *   2. 跨项目 preference（次高）
 *   3. 当前项目的 lesson（避免重蹈覆辙）
 *   按 importance DESC, last_used_at DESC 取 top N，总字数 ≤ maxChars
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLLMProvider, LLMMessage, isAbortError } from './llm.js';
import { query, queryOne, run } from '../main/db.js';
import { generateId } from '../main/services/id.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ===================== 类型定义 =====================

export type MemoryType = 'preference' | 'design_decision' | 'lesson' | 'project_arc';

export interface AgentMemory {
  id: string;
  project_id: string | null;
  type: MemoryType;
  content: string;
  source_conversation_id: string | null;
  importance: number; // 1-5
  verified_by_user: number; // 0=候选, 1=用户确认
  last_used_at: string | null;
  use_count: number;
  tags: string[]; // JSON 解析后的数组
  created_at: string;
  updated_at: string;
}

/** LLM 提取候选的原始结构 */
export interface MemoryCandidate {
  type: MemoryType;
  content: string;
  importance: number;
  tags?: string[];
}

/** 召回参数 */
export interface RecallParams {
  projectId: string | null;
  type?: MemoryType;
  keyword?: string;
  limit?: number;
  includeUnverified?: boolean; // 默认 false，只召回已确认
}

/** 召回结果（含命中来源标注，用于 prompt 注入） */
export interface RecallResult {
  memories: AgentMemory[];
  truncated: boolean;
  totalMatched: number;
}

interface AgentMemoryRow {
  id: string;
  project_id: string | null;
  type: string;
  content: string;
  source_conversation_id: string | null;
  importance: number;
  verified_by_user: number;
  last_used_at: string | null;
  use_count: number;
  tags: string;
  created_at: string;
  updated_at: string;
}

// ===================== 常量 =====================

/** save_memory 单对话调用上限（防 LLM 滥用污染记忆池） */
export const MAX_SAVE_PER_CONVERSATION = 5;

/** 召回默认上限 */
const DEFAULT_RECALL_LIMIT = 20;

/** 注入 system prompt 的最大字符数 */
const MAX_MEMORY_CONTEXT_CHARS = 1500;

/** 单条记忆内容最大长度（超长截断） */
export const MAX_MEMORY_CONTENT_CHARS = 500;

/** LLM 提取时文档/对话摘要最大字符数 */
const MAX_EXTRACT_INPUT_CHARS = 8000;

/** 有效的记忆类型集合 */
const VALID_TYPES: MemoryType[] = ['preference', 'design_decision', 'lesson', 'project_arc'];

/**
 * 统计指定对话已保存多少条记忆候选（防滥用上限检查）
 */
export const countMemoriesByConversation = (conversationId: string): number => {
  const row = queryOne<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM agent_memories WHERE source_conversation_id = ?',
    [conversationId],
  );
  return Number(row?.cnt || 0);
};

// ===================== 工具函数 =====================

const isValidType = (t: string): t is MemoryType => VALID_TYPES.includes(t as MemoryType);

const parseTags = (raw: string): string[] => {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
};

const rowToMemory = (row: AgentMemoryRow): AgentMemory => ({
  id: row.id,
  project_id: row.project_id,
  type: row.type as MemoryType,
  content: row.content,
  source_conversation_id: row.source_conversation_id,
  importance: Number(row.importance) || 3,
  verified_by_user: Number(row.verified_by_user) || 0,
  last_used_at: row.last_used_at,
  use_count: Number(row.use_count) || 0,
  tags: parseTags(row.tags),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const loadPrompt = (fileName: string): string => {
  let filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', 'prompts', fileName);
  }
  if (!fs.existsSync(filePath)) {
    logger.error({ fileName }, 'Prompt 文件未找到');
    return '';
  }
  return fs.readFileSync(filePath, 'utf-8');
};

/** 安全截断内容 */
const truncateContent = (content: string, max = MAX_MEMORY_CONTENT_CHARS): string => {
  const trimmed = content.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.substring(0, max) + '…';
};

// ===================== CRUD =====================

export const getMemoryById = (id: string): AgentMemory | null => {
  const row = queryOne<AgentMemoryRow>('SELECT * FROM agent_memories WHERE id = ?', [id]);
  return row ? rowToMemory(row) : null;
};

/**
 * 列出记忆（支持按 project_id / type / 关键词过滤）
 * projectId 传 null 表示只查跨项目记忆；传字符串查项目级；传 undefined 查全部
 */
export const listMemories = (filter?: {
  projectId?: string | null;
  type?: MemoryType;
  keyword?: string;
  verifiedOnly?: boolean;
  limit?: number;
}): AgentMemory[] => {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter?.projectId !== undefined) {
    if (filter.projectId === null) {
      conditions.push('project_id IS NULL');
    } else {
      conditions.push('project_id = ?');
      params.push(filter.projectId);
    }
  }
  if (filter?.type) {
    conditions.push('type = ?');
    params.push(filter.type);
  }
  if (filter?.verifiedOnly) {
    conditions.push('verified_by_user = 1');
  }
  if (filter?.keyword) {
    conditions.push('(content LIKE ? OR tags LIKE ?)');
    const kw = `%${filter.keyword}%`;
    params.push(kw, kw);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filter?.limit ?? 200;
  const sql = `SELECT * FROM agent_memories ${where} ORDER BY importance DESC, updated_at DESC LIMIT ${limit}`;
  return query<AgentMemoryRow>(sql, params).map(rowToMemory);
};

/**
 * 创建记忆
 * - verified_by_user: 用户手动新增=1，Agent 保存=0
 * - importance: 用户手动新增默认 4，Agent 保存默认 3
 */
export const createMemory = (input: {
  projectId: string | null;
  type: MemoryType;
  content: string;
  sourceConversationId?: string | null;
  importance?: number;
  verifiedByUser?: boolean;
  tags?: string[];
}): AgentMemory | null => {
  if (!isValidType(input.type)) {
    logger.warn({ type: input.type }, 'Memory 创建失败：无效类型');
    return null;
  }
  const content = truncateContent(input.content);
  if (!content) {
    logger.warn('Memory 创建失败：内容为空');
    return null;
  }

  // preference 类型强制跨项目（领域规则：用户偏好天然跨项目）
  // 在服务层强制，避免每个调用点重复判断
  const projectId = input.type === 'preference' ? null : input.projectId;

  const id = generateId('mem');
  const importance = Math.max(1, Math.min(5, input.importance ?? (input.verifiedByUser ? 4 : 3)));
  const verified = input.verifiedByUser ? 1 : 0;
  const tagsJson = JSON.stringify(input.tags ?? []);
  const sourceConv = input.sourceConversationId ?? null;

  run(
    `INSERT INTO agent_memories
     (id, project_id, type, content, source_conversation_id, importance,
      verified_by_user, last_used_at, use_count, tags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, datetime('now'), datetime('now'))`,
    [id, projectId, input.type, content, sourceConv, importance, verified, tagsJson],
  );

  logger.info({ id, type: input.type, projectId, verified }, 'Memory 已创建');
  return getMemoryById(id);
};

/**
 * 用户编辑记忆内容/类型/重要度/tags
 * 编辑后自动标记为已确认（用户经手即信任）
 */
export const updateMemory = (
  id: string,
  patch: {
    type?: MemoryType;
    content?: string;
    importance?: number;
    tags?: string[];
  },
): AgentMemory | null => {
  const existing = getMemoryById(id);
  if (!existing) return null;

  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.type && isValidType(patch.type)) {
    sets.push('type = ?');
    params.push(patch.type);
  }
  if (patch.content !== undefined) {
    const content = truncateContent(patch.content);
    if (!content) return null;
    sets.push('content = ?');
    params.push(content);
  }
  if (patch.importance !== undefined) {
    const importance = Math.max(1, Math.min(5, patch.importance));
    sets.push('importance = ?');
    params.push(importance);
  }
  if (patch.tags !== undefined) {
    sets.push('tags = ?');
    params.push(JSON.stringify(patch.tags));
  }

  // 用户编辑即确认
  sets.push('verified_by_user = 1');
  sets.push("updated_at = datetime('now')");

  if (sets.length === 0) return existing;

  params.push(id);
  run(`UPDATE agent_memories SET ${sets.join(', ')} WHERE id = ?`, params);
  logger.info({ id }, 'Memory 已更新（用户编辑，自动标记已确认）');
  return getMemoryById(id);
};

/** 用户审核通过：标记为已确认 */
export const verifyMemory = (id: string): AgentMemory | null => {
  run(
    `UPDATE agent_memories
     SET verified_by_user = 1, updated_at = datetime('now')
     WHERE id = ?`,
    [id],
  );
  return getMemoryById(id);
};

/** 删除记忆 */
export const deleteMemory = (id: string): boolean => {
  const existing = getMemoryById(id);
  if (!existing) return false;
  run('DELETE FROM agent_memories WHERE id = ?', [id]);
  logger.info({ id, type: existing.type }, 'Memory 已删除');
  return true;
};

/** 删除项目的全部记忆（项目删除时由外键级联处理，此函数用于显式清理） */
export const removeMemoriesByProject = (projectId: string): number => {
  const before = query<AgentMemoryRow>('SELECT id FROM agent_memories WHERE project_id = ?', [
    projectId,
  ]);
  run('DELETE FROM agent_memories WHERE project_id = ?', [projectId]);
  return before.length;
};

// ===================== 召回 =====================

/**
 * 召回相关记忆（GDD 场景特化优先级）
 *
 * 召回顺序：
 *   1. 项目级 design_decision + project_arc（最高）
 *   2. 跨项目 preference（次高）
 *   3. 项目级 lesson
 *
 * @returns 召回结果（含命中数与截断标记）
 */
export const recallMemories = (params: RecallParams): RecallResult => {
  const {
    projectId,
    type,
    keyword,
    limit = DEFAULT_RECALL_LIMIT,
    includeUnverified = false,
  } = params;

  const conditions: string[] = [];
  const paramsArr: unknown[] = [];

  // 范围：项目级 + 跨项目（preference 类型天然跨项目）
  // 若指定 type，按 type 过滤；否则同时召回项目级 + 跨项目 preference
  if (type) {
    if (type === 'preference') {
      // preference 跨项目：project_id IS NULL
      conditions.push('project_id IS NULL');
      conditions.push('type = ?');
      paramsArr.push(type);
    } else {
      // 其他类型按项目过滤
      conditions.push('project_id = ?');
      paramsArr.push(projectId);
      conditions.push('type = ?');
      paramsArr.push(type);
    }
  } else {
    // 无 type：项目级（所有类型） + 跨项目 preference
    const projectConds = projectId
      ? `(project_id = ? OR (project_id IS NULL AND type = 'preference'))`
      : `project_id IS NULL`;
    conditions.push(projectConds);
    if (projectId) paramsArr.push(projectId);
  }

  if (!includeUnverified) {
    conditions.push('verified_by_user = 1');
  }

  if (keyword) {
    conditions.push('(content LIKE ? OR tags LIKE ?)');
    const kw = `%${keyword}%`;
    paramsArr.push(kw, kw);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  // 召回排序：importance DESC, last_used_at DESC（最近用的优先）, use_count DESC
  // 末位 id ASC 决胜：保证同分记忆的顺序跨请求稳定（上下文注入逐字节一致，保前缀缓存）
  const sql = `SELECT * FROM agent_memories ${where}
               ORDER BY importance DESC,
                        (last_used_at IS NULL) ASC,
                        last_used_at DESC,
                        use_count DESC,
                        id ASC
               LIMIT ${limit}`;

  const memories = query<AgentMemoryRow>(sql, paramsArr).map(rowToMemory);

  // 异步更新 use_count + last_used_at（不阻塞召回）
  if (memories.length > 0) {
    const now = new Date().toISOString();
    for (const m of memories) {
      run(
        `UPDATE agent_memories
         SET use_count = use_count + 1, last_used_at = ?
         WHERE id = ?`,
        [now, m.id],
      );
    }
  }

  return {
    memories,
    truncated: memories.length >= limit,
    totalMatched: memories.length,
  };
};

/**
 * 构建 system prompt 注入文本
 *
 * 三层优先级（GDD 场景特化）：
 *   1. 当前项目的 design_decision + project_arc
 *   2. 跨项目 preference
 *   3. 当前项目的 lesson
 *
 * 实现要点（修复 P1-1 use_count 双倍增加 bug）：
 *   - 使用 listMemories（纯查询，无 use_count 副作用）替代 recallMemories
 *   - JS 层按三层优先级分组 + 排序（importance DESC, last_used_at DESC, use_count DESC）
 *   - 截断后对最终入选的记忆批量 UPDATE use_count + 1, last_used_at = now（一次 SQL）
 *   - 未入选的记忆不更新 use_count
 *
 * 总字数上限 MAX_MEMORY_CONTEXT_CHARS，超限按优先级截断
 */
export const buildMemoryContext = (
  projectId: string | null,
  maxChars: number = MAX_MEMORY_CONTEXT_CHARS,
): string => {
  if (!projectId) return '';

  // 纯查询，无 use_count 副作用
  const projectMemories = listMemories({ projectId, verifiedOnly: true, limit: 50 });
  const prefMemories = listMemories({
    projectId: null,
    type: 'preference',
    verifiedOnly: true,
    limit: 20,
  });

  // 三层优先级分组
  const layer1 = projectMemories.filter(
    (m) => m.type === 'design_decision' || m.type === 'project_arc',
  );
  const layer2 = prefMemories;
  const layer3 = projectMemories.filter((m) => m.type === 'lesson');

  // 每层排序：importance DESC, last_used_at DESC, use_count DESC
  // 末位 id 决胜：同分记忆顺序跨请求稳定（注入内容逐字节一致，保前缀缓存命中）
  const sortFn = (a: AgentMemory, b: AgentMemory): number => {
    if (b.importance !== a.importance) return b.importance - a.importance;
    const aLast = a.last_used_at || '';
    const bLast = b.last_used_at || '';
    if (aLast !== bLast) return aLast < bLast ? 1 : -1;
    if (b.use_count !== a.use_count) return b.use_count - a.use_count;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  layer1.sort(sortFn);
  layer2.sort(sortFn);
  layer3.sort(sortFn);

  // 跨层合并，按优先级顺序
  const all = [...layer1, ...layer2, ...layer3];
  if (all.length === 0) return '';

  const lines: string[] = [
    '',
    '',
    '## 用户记忆与项目背景（参考背景，非硬约束）',
    '',
    '以下为 Agent 长期记忆，体现用户偏好、项目设计决策与历史教训。生成内容时应参考但非强制：',
    '',
  ];

  let currentLen = lines.join('\n').length;
  const skipped: string[] = [];
  const selected: AgentMemory[] = [];

  const typeLabel: Record<MemoryType, string> = {
    preference: '用户偏好',
    design_decision: '设计决策',
    lesson: '历史教训',
    project_arc: '项目脉络',
  };

  for (const m of all) {
    const tagSuffix = m.tags.length > 0 ? ` [${m.tags.join(',')}]` : '';
    const line = `- [${typeLabel[m.type]}] ${m.content}${tagSuffix}`;
    if (currentLen + line.length + 1 > maxChars) {
      skipped.push(m.id);
      continue;
    }
    lines.push(line);
    currentLen += line.length + 1;
    selected.push(m);
  }

  if (skipped.length > 0) {
    lines.push('');
    lines.push(`（另有 ${skipped.length} 条记忆因长度限制未列出）`);
  }

  // 批量更新入选记忆的 use_count + 1 和 last_used_at（一次 SQL，未入选的不更新）
  if (selected.length > 0) {
    const now = new Date().toISOString();
    const placeholders = selected.map(() => '?').join(', ');
    const params: unknown[] = [now, ...selected.map((m) => m.id)];
    run(
      `UPDATE agent_memories
       SET use_count = use_count + 1, last_used_at = ?
       WHERE id IN (${placeholders})`,
      params,
    );
  }

  return lines.join('\n');
};

// ===================== LLM 提取 =====================

/**
 * 解析 LLM 提取的 JSON 候选
 * 容错：忽略 type 不合法/内容空的项
 */
const parseExtractJson = (text: string): { memories: MemoryCandidate[] } | null => {
  // 兼容 ```json ... ``` 包裹与裸 JSON
  let cleaned = text.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // 找到第一个 { 到最后一个 } 的范围
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    logger.warn({ text: cleaned.substring(0, 200) }, 'Memory 提取：未找到 JSON 边界');
    return null;
  }
  cleaned = cleaned.substring(start, end + 1);

  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || !Array.isArray(parsed.memories)) {
      logger.warn({ text: cleaned.substring(0, 200) }, 'Memory 提取：JSON 缺少 memories 数组');
      return null;
    }
    const cleanedArr: MemoryCandidate[] = [];
    for (const item of parsed.memories) {
      if (!item || typeof item !== 'object') continue;
      const typeStr = String(item.type || '');
      if (!isValidType(typeStr)) continue;
      const content = String(item.content || '').trim();
      if (!content) continue;
      const importanceRaw = Number(item.importance);
      const importance = Number.isFinite(importanceRaw)
        ? Math.max(1, Math.min(5, Math.round(importanceRaw)))
        : 3;
      const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
      cleanedArr.push({ type: typeStr, content, importance, tags });
    }
    return { memories: cleanedArr };
  } catch (error) {
    logger.warn({ error, text: cleaned.substring(0, 200) }, 'Memory 提取 JSON 解析失败');
    return null;
  }
};

/**
 * 从对话内容提取记忆候选
 * 触发时机：用户主动触发（对话结束自动触发为 Phase 2 待办）
 *
 * 与 KeySettings 的区别：KeySettings 从单个文档提取，Memory 从对话历史提取
 *
 * @param projectId 当前项目 ID（项目级记忆需要）
 * @param conversationId 对话 ID（用于标注来源）
 * @param conversationText 对话内容摘要（截断到 MAX_EXTRACT_INPUT_CHARS）
 * @returns 入库的记忆列表
 */
export const extractMemoriesFromConversation = async (
  projectId: string | null,
  conversationId: string,
  conversationText: string,
): Promise<AgentMemory[]> => {
  if (!conversationText.trim()) {
    logger.debug({ conversationId }, 'Memory 提取：对话内容为空，跳过');
    return [];
  }

  const truncated =
    conversationText.length > MAX_EXTRACT_INPUT_CHARS
      ? conversationText.substring(0, MAX_EXTRACT_INPUT_CHARS) +
        `\n\n...（对话过长，已截断。完整对话共${conversationText.length}字）`
      : conversationText;

  const promptTemplate = loadPrompt('memory-extract-prompt.md');
  if (!promptTemplate) {
    logger.error({ conversationId }, 'Memory 提取 prompt 加载失败');
    return [];
  }

  const prompt = promptTemplate
    .replace('{{project_context}}', projectId ? '当前在项目内' : '当前无项目')
    .replace('{{conversation_content}}', truncated);

  try {
    const llm = getLLMProvider();
    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
      { role: 'user', content: '请提取值得长期记忆的偏好/决策/教训。' },
    ];

    const response = await llm.chat(messages, { temperature: 0.1, max_tokens: 2000 });
    const text = (response.content || '').trim();
    if (!text) {
      logger.warn({ conversationId }, 'Memory 提取：LLM 返回空内容');
      return [];
    }

    const parsed = parseExtractJson(text);
    if (!parsed) {
      logger.warn({ conversationId }, 'Memory 提取：JSON 解析失败');
      return [];
    }

    // 入库（verified_by_user=0，等用户审核）
    const results: AgentMemory[] = [];
    for (const candidate of parsed.memories) {
      // preference 类型强制 project_id=NULL（跨项目）
      const memProjectId = candidate.type === 'preference' ? null : projectId;
      const saved = createMemory({
        projectId: memProjectId,
        type: candidate.type,
        content: candidate.content,
        sourceConversationId: conversationId,
        importance: candidate.importance,
        verifiedByUser: false,
        tags: candidate.tags,
      });
      if (saved) results.push(saved);
    }

    logger.info(
      { conversationId, candidateCount: parsed.memories.length, savedCount: results.length },
      'Memory 候选提取完成',
    );
    return results;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ conversationId }, 'Memory 提取被中断');
      return [];
    }
    logger.error({ error, conversationId }, 'Memory 提取失败');
    return [];
  }
};

/**
 * 统计：用于前端管理面板
 */
export const getMemoryStats = (
  projectId?: string | null,
): {
  total: number;
  byType: Record<MemoryType, number>;
  unverified: number;
} => {
  const filter = projectId !== undefined ? { projectId } : undefined;
  const all = listMemories({ ...filter, limit: 10000 });
  const byType: Record<MemoryType, number> = {
    preference: 0,
    design_decision: 0,
    lesson: 0,
    project_arc: 0,
  };
  for (const m of all) {
    byType[m.type]++;
  }
  return {
    total: all.length,
    byType,
    unverified: all.filter((m) => m.verified_by_user === 0).length,
  };
};
