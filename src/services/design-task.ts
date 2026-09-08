/**
 * 设计任务服务层 —— 设计任务的承接容器（docs/DESIGN-TASK.md）
 *
 * 定位：把"帮我设计这个游戏的战斗系统"级深任务从一次性对话升格为可跨会话续作的
 * 结构化资产。框架定结构（确定性）→ LLM 填内容（生成）→ 用户裁决（校准）。
 *
 * 与现有系统的边界：
 *   - 任务与对话解绑：last_conversation_id 弱引用（无 FK），续作从表重建骨架与进度，
 *     不依赖历史消息回放；对话删除不影响任务
 *   - 骨架引用框架条目 id 而非拷贝文本（决策 6）：框架更新后任务不漂移，
 *     覆盖度解析与任务骨架共用同一套 id 语义
 *   - openQuestions 独立表：用户裁决的主要交互对象 + 项目级聚合视图
 *
 * 阶段映射（§6，骨架 = 框架裁剪，非发明）：
 *   S1 定核心 = core_gameplay；S2 搭系统 = systems；S3 填数值 = economy_numbers；
 *   S4 外围收束 = content_narrative + monetization + technical；S5 交叉验证 = 纯验证不产内容
 */

import { query, queryOne, run } from '../main/db.js';
import { generateId } from '../main/services/id.js';
import { loadFramework, type CoverageReport, type DesignFramework } from './design-coverage.js';
import { logger } from '../utils/logger.js';

// ===================== 类型定义 =====================

/** 任务状态机：draft（骨架待确认）→ running → paused（可续作）/ done / aborted */
export type DesignTaskStatus = 'draft' | 'running' | 'paused' | 'done' | 'aborted';

/** 阶段状态：pending → in_progress → done（由编排器推进） */
export type SkeletonStageStatus = 'pending' | 'in_progress' | 'done';

/**
 * 骨架阶段条目。
 * stage 保留框架语义编号（1-5，"填数值"永远是 S3），数组顺序 + currentStageIndex 驱动实际推进；
 * dimensionIds/questionIds 引用 design-framework.yaml 条目 id，不拷贝文本。
 */
export interface SkeletonStage {
  stage: number;
  title: string;
  dimensionIds: string[];
  questionIds: string[];
  status: SkeletonStageStatus;
}

export interface DesignTask {
  id: string;
  projectId: string;
  goal: string;
  genre: string | null;
  status: DesignTaskStatus;
  skeleton: SkeletonStage[];
  currentStageIndex: number;
  targetDocIds: string[];
  lastConversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 未决设计问题（openQuestions）：非阻塞累积，收尾交付清单，用户逐项裁决 */
export type DesignQuestionStatus = 'open' | 'resolved' | 'dismissed' | 'superseded';

/** 裁决沉淀去向：数值类 → key_setting，方向类 → memory（§7 闭环） */
export type ResolutionTarget = 'key_setting' | 'memory' | 'none';

export interface DesignQuestion {
  id: string;
  taskId: string;
  projectId: string;
  question: string;
  context: string | null;
  options: string[];
  status: DesignQuestionStatus;
  resolution: string | null;
  resolutionTarget: ResolutionTarget | null;
  sourceStage: number | null;
  createdAt: string;
  resolvedAt: string | null;
}

interface DesignTaskRow {
  id: string;
  project_id: string;
  goal: string;
  genre: string | null;
  status: string;
  skeleton: string;
  current_stage: number;
  target_doc_ids: string;
  last_conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

interface DesignQuestionRow {
  id: string;
  task_id: string;
  project_id: string;
  question: string;
  context: string | null;
  options: string;
  status: string;
  resolution: string | null;
  resolution_target: string | null;
  source_stage: number | null;
  created_at: string;
  resolved_at: string | null;
}

// ===================== 阶段定义（§6 阶段映射，框架结构映射非外加约束） =====================

interface StageDef {
  stage: number;
  title: string;
  dimensionIds: string[];
}

/** 固定阶段骨架：维度在框架中的排列即依赖链（core_gameplay 最上游），天然阶段序 */
const STAGE_DEFS: StageDef[] = [
  { stage: 1, title: '定核心', dimensionIds: ['core_gameplay'] },
  { stage: 2, title: '搭系统', dimensionIds: ['systems'] },
  { stage: 3, title: '填数值', dimensionIds: ['economy_numbers'] },
  { stage: 4, title: '外围收束', dimensionIds: ['content_narrative', 'monetization', 'technical'] },
  { stage: 5, title: '交叉验证', dimensionIds: [] },
];

// ===================== 骨架生成（纯函数） =====================

export interface SkeletonBuildOptions {
  /** 激活的品类扩展（roguelike/mmo/card/strategy/casual），激活后骨架包含对应扩展问题 */
  genre?: string | null;
  /** 增量任务主维度 id 列表；空/null = 整本 GDD 全维度骨架 */
  primaryDimensionIds?: string[] | null;
  /** 增量任务牵连维度 id 列表（Agent 判断，如战斗系统的数值牵连 economy_numbers） */
  relatedDimensionIds?: string[];
}

/**
 * 按框架裁剪任务骨架（纯函数）。
 *
 * 规则：
 * - 全量任务（无 primaryDimensionIds）：S1-S4 全维度 + S5
 * - 增量任务：仅保留命中维度的阶段（保持框架阶段序），S5 交叉验证恒保留
 * - questionIds = 维度基线 key_questions + 品类扩展问题（genre 激活时）
 * - 未知维度 id（框架漂移/LLM 幻觉）过滤并 warn，过滤后无内容维度则抛错
 *
 * @param framework design-framework（loadFramework() 返回值）
 * @param options 品类 + 增量裁剪参数
 * @returns 骨架阶段数组（至少一个内容阶段 + S5）
 */
export const buildTaskSkeleton = (
  framework: DesignFramework,
  options: SkeletonBuildOptions = {},
): SkeletonStage[] => {
  const { genre = null, primaryDimensionIds = null, relatedDimensionIds = [] } = options;
  const knownIds = new Set(framework.dimensions.map((d) => d.id));

  // 归并增量维度选择（主 + 牵连去重），过滤未知 id
  const isFull = !primaryDimensionIds || primaryDimensionIds.length === 0;
  let selected: Set<string>;
  if (isFull) {
    selected = new Set(knownIds);
  } else {
    selected = new Set();
    for (const id of [...primaryDimensionIds, ...relatedDimensionIds]) {
      if (knownIds.has(id)) {
        selected.add(id);
      } else {
        logger.warn({ dimensionId: id }, '骨架生成：忽略框架中不存在的维度 id');
      }
    }
  }

  const stages: SkeletonStage[] = [];
  for (const def of STAGE_DEFS) {
    // S5 交叉验证恒保留（纯验证阶段）；其余阶段按选中维度裁剪
    const dims = def.dimensionIds.filter((id) => selected.has(id));
    if (def.stage !== 5 && dims.length === 0) continue;

    // 收集该阶段所有维度的基线问题 + 品类扩展问题（引用 id，决策 6）
    const questionIds: string[] = [];
    for (const dim of framework.dimensions) {
      if (!dims.includes(dim.id)) continue;
      for (const q of dim.key_questions) {
        questionIds.push(q.id);
      }
      if (genre) {
        const exts = dim.genre_extensions?.[genre] || [];
        for (const q of exts) {
          questionIds.push(q.id);
        }
      }
    }

    stages.push({
      stage: def.stage,
      title: def.title,
      dimensionIds: dims,
      questionIds,
      status: 'pending',
    });
  }

  // 增量任务过滤后无任何内容维度 → 骨架无意义，显式失败优于静默空转
  if (stages.length <= 1) {
    throw new Error(
      '骨架生成失败：选中的维度在框架中均不存在，无法构成设计任务骨架（请检查维度 id）',
    );
  }
  return stages;
};

// ===================== 行 ↔ 对象映射 =====================

/**
 * DB 行 → DesignTask 对象（skeleton/targetDocIds JSON 容错解析）。
 */
const rowToTask = (row: DesignTaskRow): DesignTask => {
  let skeleton: SkeletonStage[] = [];
  let targetDocIds: string[] = [];
  try {
    skeleton = JSON.parse(row.skeleton || '[]');
  } catch {
    logger.warn({ taskId: row.id }, 'design_tasks.skeleton JSON 解析失败，降级为空骨架');
  }
  try {
    targetDocIds = JSON.parse(row.target_doc_ids || '[]');
  } catch {
    logger.warn({ taskId: row.id }, 'design_tasks.target_doc_ids JSON 解析失败，降级为空数组');
  }
  return {
    id: row.id,
    projectId: row.project_id,
    goal: row.goal,
    genre: row.genre,
    status: row.status as DesignTaskStatus,
    skeleton,
    currentStageIndex: Number(row.current_stage) || 0,
    targetDocIds,
    lastConversationId: row.last_conversation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

/**
 * DB 行 → DesignQuestion 对象（options JSON 容错解析）。
 */
const rowToQuestion = (row: DesignQuestionRow): DesignQuestion => {
  let options: string[] = [];
  try {
    const parsed = JSON.parse(row.options || '[]');
    options = Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    options = [];
  }
  return {
    id: row.id,
    taskId: row.task_id,
    projectId: row.project_id,
    question: row.question,
    context: row.context,
    options,
    status: row.status as DesignQuestionStatus,
    resolution: row.resolution,
    resolutionTarget: (row.resolution_target as ResolutionTarget | null) || null,
    sourceStage: row.source_stage === null ? null : Number(row.source_stage),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
};

// ===================== 任务 CRUD =====================

export interface CreateDesignTaskInput {
  projectId: string;
  goal: string;
  genre?: string | null;
  primaryDimensionIds?: string[] | null;
  relatedDimensionIds?: string[];
  /** 可选：直接传入骨架（跳过 buildTaskSkeleton，用于用户编辑后重建） */
  skeleton?: SkeletonStage[];
  targetDocIds?: string[];
  conversationId?: string | null;
}

/**
 * 创建设计任务（status=draft，等待用户过目/编辑骨架后 confirm）。
 * 骨架默认按框架 + 增量裁剪参数生成，也可直接传入现成骨架。
 */
export const createDesignTask = (input: CreateDesignTaskInput): DesignTask => {
  const framework = loadFramework();
  const skeleton =
    input.skeleton ??
    buildTaskSkeleton(framework, {
      genre: input.genre,
      primaryDimensionIds: input.primaryDimensionIds,
      relatedDimensionIds: input.relatedDimensionIds,
    });

  const id = generateId('task');
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  run(
    `INSERT INTO design_tasks
       (id, project_id, goal, genre, status, skeleton, current_stage,
        target_doc_ids, last_conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, 0, ?, ?, ?, ?)`,
    [
      id,
      input.projectId,
      input.goal,
      input.genre ?? null,
      JSON.stringify(skeleton),
      JSON.stringify(input.targetDocIds ?? []),
      input.conversationId ?? null,
      now,
      now,
    ],
  );
  logger.info({ taskId: id, projectId: input.projectId }, '设计任务已创建（draft）');
  const task = getDesignTask(id);
  if (!task) throw new Error('设计任务创建后读取失败');
  return task;
};

/**
 * 按 id 读取设计任务（含骨架与进度）。
 */
export const getDesignTask = (taskId: string): DesignTask | null => {
  const row = queryOne<DesignTaskRow>('SELECT * FROM design_tasks WHERE id = ?', [taskId]);
  return row ? rowToTask(row) : null;
};

/**
 * 列出项目的设计任务（按状态过滤，默认全部）。
 */
export const listDesignTasks = (projectId: string, statuses?: DesignTaskStatus[]): DesignTask[] => {
  const rows =
    statuses && statuses.length > 0
      ? query<DesignTaskRow>(
          'SELECT * FROM design_tasks WHERE project_id = ? AND status IN ' +
            `(${statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC`,
          [projectId, ...statuses],
        )
      : query<DesignTaskRow>(
          'SELECT * FROM design_tasks WHERE project_id = ? ORDER BY updated_at DESC',
          [projectId],
        );
  return rows.map(rowToTask);
};

/**
 * 更新任务骨架（draft 阶段用户编辑，或 confirm 时覆盖）。骨架非法时抛错。
 */
export const updateTaskSkeleton = (taskId: string, skeleton: SkeletonStage[]): DesignTask => {
  if (!Array.isArray(skeleton) || skeleton.length === 0) {
    throw new Error('骨架不能为空');
  }
  run("UPDATE design_tasks SET skeleton = ?, updated_at = datetime('now') WHERE id = ?", [
    JSON.stringify(skeleton),
    taskId,
  ]);
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  return task;
};

/**
 * 确认骨架并启动任务：draft → running，首个阶段置 in_progress。
 * @param skeletonOverride 用户编辑后的骨架（可选，缺省用创建时骨架）
 */
export const confirmDesignTask = (
  taskId: string,
  skeletonOverride?: SkeletonStage[],
): DesignTask => {
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status !== 'draft') {
    throw new Error(`任务状态为 ${task.status}，仅 draft 状态可确认骨架`);
  }

  let skeleton = task.skeleton;
  if (skeletonOverride && skeletonOverride.length > 0) {
    skeleton = updateTaskSkeleton(taskId, skeletonOverride).skeleton;
  }
  skeleton[0] = { ...skeleton[0], status: 'in_progress' };
  run(
    `UPDATE design_tasks SET status = 'running', skeleton = ?, current_stage = 0,
       updated_at = datetime('now') WHERE id = ?`,
    [JSON.stringify(skeleton), taskId],
  );
  logger.info({ taskId }, '设计任务已确认启动（running）');
  const updated = getDesignTask(taskId);
  if (!updated) throw new Error('任务启动后读取失败');
  return updated;
};

/**
 * 推进阶段：当前阶段标 done，游标后移，下一阶段置 in_progress；
 * 最后阶段（S5）完成时任务整体标 done。
 * 仅 running 状态可推进（阶段完成校验由编排器在调用前执行，服务层不重复校验）。
 */
export const advanceDesignTaskStage = (taskId: string): DesignTask => {
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status !== 'running') {
    throw new Error(`任务状态为 ${task.status}，仅 running 状态可推进阶段`);
  }
  if (task.currentStageIndex >= task.skeleton.length) {
    throw new Error('阶段游标越界，任务可能已完成');
  }

  const skeleton = task.skeleton.map((s, i) => {
    if (i === task.currentStageIndex) return { ...s, status: 'done' as const };
    return s;
  });
  const isLast = task.currentStageIndex === task.skeleton.length - 1;
  const nextIndex = task.currentStageIndex + 1;
  if (!isLast) {
    skeleton[nextIndex] = { ...skeleton[nextIndex], status: 'in_progress' };
  }

  run(
    `UPDATE design_tasks SET skeleton = ?, current_stage = ?,
       status = ?, updated_at = datetime('now') WHERE id = ?`,
    [
      JSON.stringify(skeleton),
      isLast ? task.currentStageIndex : nextIndex,
      isLast ? 'done' : 'running',
      taskId,
    ],
  );
  logger.info(
    { taskId, fromStage: task.skeleton[task.currentStageIndex]?.stage, finished: isLast },
    '设计任务阶段推进',
  );
  const updated = getDesignTask(taskId);
  if (!updated) throw new Error('阶段推进后读取失败');
  return updated;
};

/**
 * 暂停任务（running → paused）：abort 不删产出，半成品有价值（决策 3）。
 */
export const pauseDesignTask = (taskId: string): DesignTask => {
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status !== 'running') {
    throw new Error(`任务状态为 ${task.status}，仅 running 状态可暂停`);
  }
  run(`UPDATE design_tasks SET status = 'paused', updated_at = datetime('now') WHERE id = ?`, [
    taskId,
  ]);
  const updated = getDesignTask(taskId);
  if (!updated) throw new Error('任务暂停后读取失败');
  return updated;
};

/**
 * 续作任务（paused → running）：M4 resume_task 的服务层入口，从表重建进度。
 * 跨会话续作（决策 3）：可选 conversationId 把任务锚定到新对话，
 * chat-context 经 getActiveTaskForConversation 反查注入骨架（Agent 跨轮保有任务自觉）。
 */
export const resumeDesignTask = (taskId: string, conversationId?: string): DesignTask => {
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status !== 'paused') {
    throw new Error(`任务状态为 ${task.status}，仅 paused 状态可续作`);
  }
  run(
    `UPDATE design_tasks SET status = 'running',
       last_conversation_id = COALESCE(?, last_conversation_id),
       updated_at = datetime('now') WHERE id = ?`,
    [conversationId ?? null, taskId],
  );
  logger.info(
    { taskId, stageIndex: task.currentStageIndex, conversationId: conversationId ?? null },
    '设计任务已续作（running）',
  );
  const updated = getDesignTask(taskId);
  if (!updated) throw new Error('任务续作后读取失败');
  return updated;
};

/**
 * 中止任务（running/paused → aborted）：产出文档保留，仅任务状态终结。
 */
export const abortDesignTask = (taskId: string): DesignTask => {
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (task.status !== 'running' && task.status !== 'paused') {
    throw new Error(`任务状态为 ${task.status}，仅 running/paused 状态可中止`);
  }
  run(`UPDATE design_tasks SET status = 'aborted', updated_at = datetime('now') WHERE id = ?`, [
    taskId,
  ]);
  const updated = getDesignTask(taskId);
  if (!updated) throw new Error('任务中止后读取失败');
  return updated;
};

/**
 * 更新任务产出文档清单（编排器在 Agent 创建/修改文档后回填）。
 */
export const updateTaskTargetDocs = (taskId: string, docIds: string[]): DesignTask => {
  run("UPDATE design_tasks SET target_doc_ids = ?, updated_at = datetime('now') WHERE id = ?", [
    JSON.stringify([...new Set(docIds)]),
    taskId,
  ]);
  const task = getDesignTask(taskId);
  if (!task) throw new Error('任务不存在');
  return task;
};

/**
 * 更新任务最近对话锚点（弱引用，续作回跳提示用）。
 */
export const attachTaskConversation = (taskId: string, conversationId: string): void => {
  run(
    "UPDATE design_tasks SET last_conversation_id = ?, updated_at = datetime('now') WHERE id = ?",
    [conversationId, taskId],
  );
};

/**
 * 删除设计任务（级联删除其未决问题，DB 外键 CASCADE）。
 */
export const deleteDesignTask = (taskId: string): void => {
  run('DELETE FROM design_tasks WHERE id = ?', [taskId]);
};

// ===================== 阶段完成校验（纯函数） =====================

export interface StageValidationResult {
  /** 是否通过（无未答 must_answer 问题） */
  pass: boolean;
  /** 未答 must_answer 问题 id（框架漂移：skeleton 引用但报告中不存在的问题不计入） */
  unansweredQuestionIds: string[];
}

/**
 * 按覆盖度报告校验阶段是否达标（纯函数）。
 *
 * 覆盖度报告由 parseDesignCoverage/parseMultiDocCoverage 产出（含全量框架维度，
 * 未命中维度以 empty 状态呈现），本函数只比对当前阶段的 dimensionIds 下
 * must_answer 且被骨架选中的问题是否全部 answered。
 *
 * @param stage 骨架阶段条目
 * @param report 目标文档（集）的覆盖度报告
 */
export const validateStageByCoverage = (
  stage: SkeletonStage,
  report: CoverageReport,
): StageValidationResult => {
  const unanswered: string[] = [];
  const stageQuestionIds = new Set(stage.questionIds);
  for (const dimId of stage.dimensionIds) {
    const dim = report.dimensions.find((d) => d.id === dimId);
    if (!dim) continue; // 框架漂移：维度已不存在，不阻塞
    for (const q of dim.questions) {
      if (q.must_answer && stageQuestionIds.has(q.id) && q.status !== 'answered') {
        unanswered.push(q.id);
      }
    }
  }
  return { pass: unanswered.length === 0, unansweredQuestionIds: unanswered };
};

// ===================== 未决问题（openQuestions） =====================

export interface AddDesignQuestionInput {
  taskId: string;
  projectId: string;
  question: string;
  context?: string;
  options?: string[];
  sourceStage?: number | null;
}

/**
 * 记录未决设计问题（软分叉非阻塞，§4）：Agent 产出带 [待定] 方案继续推进，
 * 问题累积进本表，收尾交付清单由用户逐项裁决。
 */
export const addDesignQuestion = (input: AddDesignQuestionInput): DesignQuestion => {
  const id = generateId('q');
  run(
    `INSERT INTO design_questions
       (id, task_id, project_id, question, context, options, status, source_stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?, datetime('now'))`,
    [
      id,
      input.taskId,
      input.projectId,
      input.question,
      input.context ?? null,
      JSON.stringify(input.options ?? []),
      input.sourceStage ?? null,
    ],
  );
  const row = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [id]);
  if (!row) throw new Error('未决问题创建后读取失败');
  return rowToQuestion(row);
};

/**
 * 列出任务的未决问题（按状态过滤，默认全部）。
 */
export const listTaskQuestions = (
  taskId: string,
  statuses?: DesignQuestionStatus[],
): DesignQuestion[] => {
  const rows =
    statuses && statuses.length > 0
      ? query<DesignQuestionRow>(
          'SELECT * FROM design_questions WHERE task_id = ? AND status IN ' +
            `(${statuses.map(() => '?').join(',')}) ORDER BY created_at ASC`,
          [taskId, ...statuses],
        )
      : query<DesignQuestionRow>(
          'SELECT * FROM design_questions WHERE task_id = ? ORDER BY created_at ASC',
          [taskId],
        );
  return rows.map(rowToQuestion);
};

/**
 * 项目级未决问题聚合视图（多任务合并清单，openQuestions 面板数据源）。
 */
export const listProjectQuestions = (
  projectId: string,
  statuses?: DesignQuestionStatus[],
): DesignQuestion[] => {
  const rows =
    statuses && statuses.length > 0
      ? query<DesignQuestionRow>(
          'SELECT * FROM design_questions WHERE project_id = ? AND status IN ' +
            `(${statuses.map(() => '?').join(',')}) ORDER BY created_at ASC`,
          [projectId, ...statuses],
        )
      : query<DesignQuestionRow>(
          'SELECT * FROM design_questions WHERE project_id = ? ORDER BY created_at ASC',
          [projectId],
        );
  return rows.map(rowToQuestion);
};

/**
 * 用户裁决问题（open → resolved）：写入决议 + 沉淀去向。
 * 裁决沉淀（数值类 → KeySettings / 方向类 → memory）由调用方（IPC 层）执行，
 * 本函数只负责问题状态机。
 */
export const resolveDesignQuestion = (
  questionId: string,
  resolution: string,
  target: ResolutionTarget = 'none',
): DesignQuestion => {
  const row = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [
    questionId,
  ]);
  if (!row) throw new Error('未决问题不存在');
  if (row.status !== 'open') {
    throw new Error(`问题状态为 ${row.status}，仅 open 状态可裁决`);
  }
  run(
    `UPDATE design_questions SET status = 'resolved', resolution = ?,
       resolution_target = ?, resolved_at = datetime('now') WHERE id = ?`,
    [resolution, target, questionId],
  );
  const updated = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [
    questionId,
  ]);
  if (!updated) throw new Error('问题裁决后读取失败');
  return rowToQuestion(updated);
};

/**
 * 按 ID 读取单个未决问题（IPC 裁决前置校验用：拿到 task/project 归属）。
 */
export const getDesignQuestion = (questionId: string): DesignQuestion | null => {
  const row = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [
    questionId,
  ]);
  return row ? rowToQuestion(row) : null;
};

/**
 * 用户 dismissing 问题（open → dismissed）：明确说"不用管"。
 */
export const dismissDesignQuestion = (questionId: string): DesignQuestion => {
  const row = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [
    questionId,
  ]);
  if (!row) throw new Error('未决问题不存在');
  if (row.status !== 'open') {
    throw new Error(`问题状态为 ${row.status}，仅 open 状态可忽略`);
  }
  run(
    `UPDATE design_questions SET status = 'dismissed', resolved_at = datetime('now') WHERE id = ?`,
    [questionId],
  );
  const updated = queryOne<DesignQuestionRow>('SELECT * FROM design_questions WHERE id = ?', [
    questionId,
  ]);
  if (!updated) throw new Error('问题忽略后读取失败');
  return rowToQuestion(updated);
};

/**
 * 阶段推进时把同源旧问题标 superseded（后续阶段覆盖，§7 状态机）。
 */
export const supersedeQuestions = (questionIds: string[]): void => {
  if (questionIds.length === 0) return;
  const placeholders = questionIds.map(() => '?').join(',');
  run(
    `UPDATE design_questions SET status = 'superseded', resolved_at = datetime('now')
       WHERE id IN (${placeholders}) AND status = 'open'`,
    questionIds,
  );
};

/**
 * 统计任务未解决问题数（交付清单完整性检查 + UI 徽标）。
 */
export const countOpenQuestions = (taskId: string): number => {
  const row = queryOne<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM design_questions WHERE task_id = ? AND status = 'open'`,
    [taskId],
  );
  return Number(row?.cnt || 0);
};

// ===================== 任务上下文注入（工作记忆，docs/DESIGN-TASK.md §8） =====================

/**
 * 查找对话锚定的活跃任务（running，最近更新优先）。
 * 任务与对话解绑（决策 3）：last_conversation_id 仅是回跳锚点，此处做反向查找——
 * chat-context 据此把任务骨架注入稳定 system，Agent 跨轮保有"我在执行任务"的自觉。
 */
export const getActiveTaskForConversation = (conversationId: string): DesignTask | null => {
  const row = queryOne<DesignTaskRow>(
    `SELECT * FROM design_tasks WHERE last_conversation_id = ? AND status = 'running'
       ORDER BY updated_at DESC LIMIT 1`,
    [conversationId],
  );
  return row ? rowToTask(row) : null;
};

/**
 * 渲染任务上下文注入文本（稳定 system 层，骨架定义 = 工作记忆）。
 *
 * 前缀缓存纪律（§8）：骨架状态只在阶段推进时变化（每任务约击穿 5 次前缀缓存，可接受）；
 * 问题文本按 id 从框架实时解析（决策 6：引用 id 不拷贝文本，框架更新后任务不漂移）。
 *
 * @param task 运行中的设计任务
 * @returns 注入文本（含当前阶段任务/必答问题/执行指引）
 */
export const buildTaskContext = (task: DesignTask): string => {
  const framework = loadFramework();
  const dimName = new Map(framework.dimensions.map((d) => [d.id, d.name]));
  const questionText = new Map<string, { question: string; must_answer: boolean }>();
  for (const dim of framework.dimensions) {
    for (const q of dim.key_questions) {
      questionText.set(q.id, { question: q.question, must_answer: q.must_answer });
    }
    if (task.genre) {
      for (const q of dim.genre_extensions?.[task.genre] || []) {
        questionText.set(q.id, { question: q.question, must_answer: q.must_answer });
      }
    }
  }

  const statusMark = (s: SkeletonStageStatus): string =>
    s === 'done' ? '✓' : s === 'in_progress' ? '◀当前' : '·';
  const progressLine = task.skeleton
    .map((s) => `S${s.stage} ${s.title} ${statusMark(s.status)}`)
    .join(' → ');

  const lines: string[] = [];
  lines.push('## 当前设计任务（工作记忆，分阶段执行中）');
  lines.push(`任务ID：${task.id}`);
  lines.push(`目标：${task.goal}`);
  if (task.genre) lines.push(`品类：${task.genre}`);
  if (task.targetDocIds.length > 0) lines.push(`产出文档：${task.targetDocIds.join('、')}`);
  lines.push(`阶段进度：${progressLine}`);

  const current = task.skeleton[task.currentStageIndex];
  if (current && current.status !== 'done') {
    lines.push('');
    lines.push(`### 当前阶段：S${current.stage} ${current.title}`);
    if (current.dimensionIds.length > 0) {
      const dimNames = current.dimensionIds.map((id) => dimName.get(id) || id).join('、');
      lines.push(`维度：${dimNames}`);
      lines.push('必答问题（阶段推进的验收标准）：');
      for (const qid of current.questionIds) {
        const q = questionText.get(qid);
        if (!q) continue; // 框架漂移：问题已删除，不注入
        const mark = q.must_answer ? '[必答]' : '[可选]';
        lines.push(`- ${mark} ${q.question}`);
      }
    } else {
      lines.push('交叉验证阶段：不产内容，对产出文档做一致性校验 + 覆盖度核对 + 未决问题汇总。');
    }
    lines.push('');
    lines.push(
      '执行指引：经文档目录发现并 get_document 细读相关上下文 → 产出写入文档 → ' +
        '关注写工具结果中的验证警告（数值冲突/覆盖缺口）并修复 → 软分叉用 [待定] 标注继续并 ' +
        'record_design_question 记录 → 阶段完成后 advance_design_stage 推进（自动校验必答覆盖度）。',
    );
  }
  return lines.join('\n');
};
