/**
 * Design Task IPC 处理器（docs/DESIGN-TASK.md）
 *
 * 通道命名遵循 domain:action 规范（AGENTS.md）。
 * 所有入参经 Zod 校验，返回统一 { success, data?, error?, code? }。
 *
 * 任务创建/推进的主路径在 Agent 工具（start_design_task 等，builtin-tools），
 * 本模块承担 UI 面板侧的任务管理（列表/确认/推进/暂停）与 openQuestions 裁决。
 *
 * 事件推送（主→渲染）：
 *   - design-task:changed — 任务列表/状态变化（create/confirm/advance/pause/resume/abort/delete）
 *   - design-question:changed — 未决问题变化（resolve/dismiss）
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import {
  listDesignTasks,
  getDesignTask,
  createDesignTask,
  confirmDesignTask,
  attachTaskConversation,
  getActiveTaskForConversation,
  advanceDesignTaskStage,
  pauseDesignTask,
  resumeDesignTask,
  abortDesignTask,
  deleteDesignTask,
  listProjectQuestions,
  listTaskQuestions,
  resolveDesignQuestion,
  dismissDesignQuestion,
  getDesignQuestion,
  type DesignQuestionStatus,
  type ResolutionTarget,
  type SkeletonStage,
} from '../../services/design-task.js';
import { createMemory } from '../../services/memory.js';
import { upsertKeySetting } from '../../services/key-settings.js';
import { getMainWebContents } from '../main.js';
import { withTransaction } from '../db.js';
import { getDocumentById } from '../services/document.js';
import { logger } from '../../utils/logger.js';
import { getConversationById } from '../services/conversation.js';
import { getOrCreateConvState } from './conversation-state.js';
import { SYSTEM_PROMPT } from './chat-context.js';

/** UI 创建/确认必须使用当前真实对话权限，不能信任渲染端传来的模式。 */
const requireEditableConversation = (conversationId: string, projectId: string): void => {
  const conversation = getConversationById(conversationId);
  if (!conversation || conversation.project_id !== projectId) {
    throw new Error('对话不属于当前项目，请重新选择对话');
  }
  const state = getOrCreateConvState(conversationId, projectId, SYSTEM_PROMPT);
  if (state.permissionMode !== 'edit') throw new Error('当前为 Ask 模式，请切换到 Edit 后重试');
  if (state.abortController && !state.abortController.signal.aborted) {
    throw new Error('当前对话正在生成，请等待完成或停止后重试');
  }
};

const TASK_STATUS_SCHEMA = z.enum(['draft', 'running', 'paused', 'done', 'aborted']);
const QUESTION_STATUS_SCHEMA = z.enum(['open', 'resolved', 'dismissed', 'superseded']);
const RESOLUTION_TARGET_SCHEMA = z.enum(['key_setting', 'memory', 'none']);
/** 数值类裁决沉淀的结构化载荷（target=key_setting 时必填，UI 面板收集） */
const KEY_SETTING_PAYLOAD_SCHEMA = z.object({
  key: z.string().min(1).max(100),
  concept: z.string().min(1).max(100),
  value: z.string().min(1).max(500),
  valueType: z.enum(['number', 'formula', 'enum', 'string']).optional(),
  unit: z.string().max(50).optional(),
});

/** 骨架阶段条目 schema（confirm 时用户编辑后回传校验） */
const SkeletonStageSchema = z.object({
  stage: z.number().int().min(1).max(5),
  title: z.string().min(1),
  dimensionIds: z.array(z.string()),
  questionIds: z.array(z.string()),
  status: z.enum(['pending', 'in_progress', 'done']),
});

/**
 * 注册 Design Task IPC 处理器
 *
 * 实现说明：registerIpcHandlers() 在 createWindow() 之前调用，注册时无法拿到
 * webContents，这里通过 getMainWebContents() 在事件触发时延迟访问。
 */
export const registerDesignTaskIpc = (ipcMain: IpcMain): void => {
  /** 推送事件到渲染进程；窗口未就绪时安全跳过 */
  const emit = (channel: string, payload: unknown): void => {
    const wc = getMainWebContents();
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  };

  /** 任务状态变化统一广播（UI 面板刷新信号） */
  const emitTaskChanged = (action: string, taskId?: string): void => {
    emit('design-task:changed', { action, taskId });
  };

  // design-task:list — 项目任务列表（按状态过滤）
  ipcMain.handle('design-task:list', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        statuses: z.array(TASK_STATUS_SCHEMA).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const tasks = listDesignTasks(result.data.projectId, result.data.statuses);
      return { success: true, data: tasks };
    } catch (error) {
      logger.error({ error }, 'design-task:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:get — 任务详情（含未决问题与 open 计数，面板主数据源）
  ipcMain.handle('design-task:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ taskId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const task = getDesignTask(result.data.taskId);
      if (!task) return { success: false, error: '设计任务不存在', code: 'NOT_FOUND' };
      const questions = listTaskQuestions(task.id);
      const openCount = questions.filter((q) => q.status === 'open').length;
      return { success: true, data: { task, questions, openCount } };
    } catch (error) {
      logger.error({ error }, 'design-task:get 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:create — 创建任务（draft，等待骨架确认）
  ipcMain.handle('design-task:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        goal: z.string().trim().min(1).max(2000),
        genre: z.string().max(50).nullable().optional(),
        primaryDimensionIds: z.array(z.string()).optional(),
        relatedDimensionIds: z.array(z.string()).optional(),
        skeleton: z.array(SkeletonStageSchema).optional(),
        conversationId: z.string().min(1),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      requireEditableConversation(result.data.conversationId, result.data.projectId);
      const task = createDesignTask({
        projectId: result.data.projectId,
        goal: result.data.goal,
        genre: result.data.genre ?? null,
        primaryDimensionIds: result.data.primaryDimensionIds ?? null,
        relatedDimensionIds: result.data.relatedDimensionIds ?? [],
        skeleton: result.data.skeleton as SkeletonStage[] | undefined,
        conversationId: result.data.conversationId,
      });
      emitTaskChanged('create', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:create 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:confirm — 骨架确认（裁决点 1）：draft → running，可携带编辑后骨架
  ipcMain.handle('design-task:confirm', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        taskId: z.string().min(1),
        conversationId: z.string().min(1),
        skeleton: z.array(SkeletonStageSchema).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const existing = getDesignTask(result.data.taskId);
      if (!existing) throw new Error('设计任务不存在，请刷新列表');
      requireEditableConversation(result.data.conversationId, existing.projectId);
      const active = getActiveTaskForConversation(result.data.conversationId);
      if (active && active.id !== existing.id)
        throw new Error('当前对话已有进行中的设计任务，请先暂停它或新建对话');
      const task = withTransaction(() => {
        confirmDesignTask(result.data.taskId, result.data.skeleton as SkeletonStage[] | undefined);
        attachTaskConversation(result.data.taskId, result.data.conversationId);
        return getDesignTask(result.data.taskId)!;
      });
      emitTaskChanged('confirm', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:confirm 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:advance — 阶段推进（编排器内由 Agent 工具调用，此处为 UI 手动兜底）
  ipcMain.handle('design-task:advance', async (_event, raw) => {
    const result = validateIpcInput(z.object({ taskId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const task = advanceDesignTaskStage(result.data.taskId);
      emitTaskChanged('advance', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:advance 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:pause — 暂停（半成品保留，决策 3）
  ipcMain.handle('design-task:pause', async (_event, raw) => {
    const result = validateIpcInput(z.object({ taskId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const task = pauseDesignTask(result.data.taskId);
      emitTaskChanged('pause', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:pause 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:resume — 续作（paused → running，M4 resume 主路径的服务层入口）。
  // conversationId：验证当前对话权限并绑定续作上下文。
  ipcMain.handle('design-task:resume', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ taskId: z.string().min(1), conversationId: z.string().min(1) }),
      raw,
    );
    if (!result.success) return result;
    try {
      const existing = getDesignTask(result.data.taskId);
      if (!existing) throw new Error('设计任务不存在，请刷新列表');
      requireEditableConversation(result.data.conversationId, existing.projectId);
      const active = getActiveTaskForConversation(result.data.conversationId);
      if (active && active.id !== existing.id)
        throw new Error('当前对话已有进行中的设计任务，请先暂停它或新建对话');
      const task = resumeDesignTask(result.data.taskId, result.data.conversationId);
      emitTaskChanged('resume', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:resume 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:abort — 中止（产出保留，任务终结）
  ipcMain.handle('design-task:abort', async (_event, raw) => {
    const result = validateIpcInput(z.object({ taskId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const task = abortDesignTask(result.data.taskId);
      emitTaskChanged('abort', task.id);
      return { success: true, data: task };
    } catch (error) {
      logger.error({ error }, 'design-task:abort 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:delete — 删除任务（级联删除未决问题）
  ipcMain.handle('design-task:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ taskId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      deleteDesignTask(result.data.taskId);
      emitTaskChanged('delete', result.data.taskId);
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error }, 'design-task:delete 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:questions — 项目级未决问题聚合（openQuestions 面板数据源，多任务合并清单）
  ipcMain.handle('design-task:questions', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        statuses: z.array(QUESTION_STATUS_SCHEMA).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const questions = listProjectQuestions(
        result.data.projectId,
        result.data.statuses as DesignQuestionStatus[] | undefined,
      );
      return { success: true, data: questions };
    } catch (error) {
      logger.error({ error }, 'design-task:questions 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:resolve-question — 用户裁决（裁决点 3）：
  // 写入决议 + 沉淀去向（§7 闭环）：
  //   target=memory      → agent_memories（design_decision，已确认）
  //   target=key_setting → KeySettings 候选（verified_by_user=0，走既有审核流）
  ipcMain.handle('design-task:resolve-question', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        questionId: z.string().min(1),
        resolution: z.string().min(1).max(2000),
        target: RESOLUTION_TARGET_SCHEMA.optional(),
        keySetting: KEY_SETTING_PAYLOAD_SCHEMA.optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const { questionId, resolution } = result.data;
      const target = (result.data.target ?? 'none') as ResolutionTarget;
      const keySetting = result.data.keySetting;

      // 数值类沉淀的前置校验：结构化载荷必填 + 任务产出文档存在（key_settings.source_doc_id 有 FK 约束）
      if (target === 'key_setting') {
        if (!keySetting) {
          return {
            success: false,
            error: '数值类裁决沉淀需要结构化载荷（key/concept/value），请在面板中填写后提交',
          };
        }
        const question = getDesignQuestion(questionId);
        const task = question ? getDesignTask(question.taskId) : null;
        const sourceDoc = task?.targetDocIds[0] ? getDocumentById(task.targetDocIds[0]) : null;
        if (!question || !task || !sourceDoc || sourceDoc.project_id !== question.projectId) {
          return {
            success: false,
            error:
              '数值类裁决沉淀需要任务至少声明一个产出文档（作为数值来源），' +
              '请改用「存入记忆」或「仅记录」',
          };
        }
      }

      let memoryId: string | undefined;
      const question = withTransaction(() => {
        const question = resolveDesignQuestion(questionId, resolution, target);

        // 方向类裁决沉淀 → agent_memories（软背景，下个任务自动受益）
        if (target === 'memory') {
          const mem = createMemory({
            projectId: question.projectId,
            type: 'design_decision',
            content: `${question.question} → 决议：${resolution}`,
            verifiedByUser: true,
            importance: 4,
            tags: ['设计任务裁决'],
          });
          if (!mem) throw new Error('记忆保存失败，请重试裁决');
          memoryId = mem.id;
        }

        // 数值类裁决沉淀 → KeySettings 候选（用户在 KeySettings 面板最终确认）
        if (target === 'key_setting' && keySetting) {
          const task = getDesignTask(question.taskId);
          const sourceDocId = task?.targetDocIds[0];
          if (sourceDocId) {
            upsertKeySetting(question.projectId, sourceDocId, {
              key: keySetting.key,
              concept: keySetting.concept,
              value: keySetting.value,
              value_type: keySetting.valueType ?? 'number',
              unit: keySetting.unit ?? '',
              source_section: '设计任务裁决',
              source_quote: `${question.question} → 决议：${resolution}`,
            });
          }
        }

        return question;
      });
      if (memoryId) emit('memory:changed', { action: 'create', id: memoryId });
      emit('design-question:changed', { action: 'resolve', questionId });
      emitTaskChanged('resolve-question', question.taskId);
      return { success: true, data: question };
    } catch (error) {
      logger.error({ error }, 'design-task:resolve-question 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // design-task:dismiss-question — 用户说不用管（open → dismissed）
  ipcMain.handle('design-task:dismiss-question', async (_event, raw) => {
    const result = validateIpcInput(z.object({ questionId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const question = dismissDesignQuestion(result.data.questionId);
      emit('design-question:changed', { action: 'dismiss', questionId: question.id });
      emitTaskChanged('dismiss-question', question.taskId);
      return { success: true, data: question };
    } catch (error) {
      logger.error({ error }, 'design-task:dismiss-question 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
};
