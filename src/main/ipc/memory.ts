/**
 * Memory IPC 处理器
 *
 * 通道命名遵循 domain:action 规范（AGENTS.md）。
 * 所有入参经 Zod 校验，返回统一 { success, data?, error?, code? }。
 *
 * 事件推送（主→渲染）：
 *   - memory:extracted — 从对话提取记忆候选完成
 *   - memory:changed — 记忆列表变化（新增/编辑/删除/审核）
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import {
  listMemories,
  getMemoryById,
  createMemory,
  updateMemory,
  verifyMemory,
  deleteMemory,
  recallMemories,
  extractMemoriesFromConversation,
  getMemoryStats,
  MAX_MEMORY_CONTENT_CHARS,
  type MemoryType,
} from '../../services/memory.js';
import { getMainWebContents } from '../main.js';
import { logger } from '../../utils/logger.js';

const MEMORY_TYPE_SCHEMA = z.enum(['preference', 'design_decision', 'lesson', 'project_arc']);

/**
 * 注册 Memory IPC 处理器
 *
 * 实现说明：
 *   registerIpcHandlers() 在 createWindow() 之前调用，注册时无法拿到
 *   webContents。这里通过 getMainWebContents() 在事件触发时延迟访问。
 */
export const registerMemoryIpc = (ipcMain: IpcMain): void => {
  /** 推送事件到渲染进程；窗口未就绪时安全跳过 */
  const emit = (channel: string, payload: unknown): void => {
    const wc = getMainWebContents();
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  };

  // memory:list — 列出记忆（支持按 project_id / type / 关键词过滤）
  // projectId: 字符串=项目级，null=跨项目，undefined=全部
  ipcMain.handle('memory:list', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.union([z.string().min(1), z.null()]).optional(),
        type: MEMORY_TYPE_SCHEMA.optional(),
        keyword: z.string().optional(),
        verifiedOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const memories = listMemories({
        projectId: result.data.projectId,
        type: result.data.type as MemoryType | undefined,
        keyword: result.data.keyword,
        verifiedOnly: result.data.verifiedOnly,
        limit: result.data.limit,
      });
      return { success: true, data: memories };
    } catch (error) {
      logger.error({ error }, 'memory:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:stats — 统计信息（用于前端面板概览）
  ipcMain.handle('memory:stats', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.union([z.string().min(1), z.null()]).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const stats = getMemoryStats(result.data.projectId);
      return { success: true, data: stats };
    } catch (error) {
      logger.error({ error }, 'memory:stats 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:get — 单条查询
  ipcMain.handle('memory:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const memory = getMemoryById(result.data.id);
      if (!memory) return { success: false, error: 'Memory 不存在', code: 'NOT_FOUND' };
      return { success: true, data: memory };
    } catch (error) {
      logger.error({ error }, 'memory:get 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:create — 手动新增（用户操作，verifiedByUser=true）
  ipcMain.handle('memory:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.union([z.string().min(1), z.null()]).optional(),
        type: MEMORY_TYPE_SCHEMA,
        content: z.string().min(1).max(MAX_MEMORY_CONTENT_CHARS),
        importance: z.number().int().min(1).max(5).optional(),
        tags: z.array(z.string()).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const { projectId, type, content, importance, tags } = result.data;
      // preference 强制跨项目
      const memProjectId = type === 'preference' ? null : (projectId ?? null);
      const memory = createMemory({
        projectId: memProjectId,
        type: type as MemoryType,
        content,
        importance,
        verifiedByUser: true, // 用户手动新增直接标记已确认
        tags,
      });
      if (!memory) {
        return { success: false, error: '创建失败（内容为空或类型无效）' };
      }
      emit('memory:changed', { action: 'create', id: memory.id });
      return { success: true, data: memory };
    } catch (error) {
      logger.error({ error }, 'memory:create 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:update — 编辑（用户操作，自动标记已确认）
  ipcMain.handle('memory:update', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().min(1),
        type: MEMORY_TYPE_SCHEMA.optional(),
        content: z.string().min(1).max(MAX_MEMORY_CONTENT_CHARS).optional(),
        importance: z.number().int().min(1).max(5).optional(),
        tags: z.array(z.string()).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const memory = updateMemory(result.data.id, {
        type: result.data.type as MemoryType | undefined,
        content: result.data.content,
        importance: result.data.importance,
        tags: result.data.tags,
      });
      if (!memory) return { success: false, error: 'Memory 不存在', code: 'NOT_FOUND' };
      emit('memory:changed', { action: 'update', id: memory.id });
      return { success: true, data: memory };
    } catch (error) {
      logger.error({ error }, 'memory:update 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:verify — 审核通过（Agent 保存的候选 → 确认）
  ipcMain.handle('memory:verify', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const memory = verifyMemory(result.data.id);
      if (!memory) return { success: false, error: 'Memory 不存在', code: 'NOT_FOUND' };
      emit('memory:changed', { action: 'verify', id: memory.id });
      return { success: true, data: memory };
    } catch (error) {
      logger.error({ error }, 'memory:verify 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:delete — 删除
  ipcMain.handle('memory:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const ok = deleteMemory(result.data.id);
      if (!ok) return { success: false, error: 'Memory 不存在', code: 'NOT_FOUND' };
      emit('memory:changed', { action: 'delete', id: result.data.id });
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error }, 'memory:delete 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:recall — 召回（前端可用于测试召回效果）
  ipcMain.handle('memory:recall', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.union([z.string().min(1), z.null()]).optional(),
        type: MEMORY_TYPE_SCHEMA.optional(),
        keyword: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        includeUnverified: z.boolean().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const recallResult = recallMemories({
        projectId: result.data.projectId ?? null,
        type: result.data.type as MemoryType | undefined,
        keyword: result.data.keyword,
        limit: result.data.limit,
        includeUnverified: result.data.includeUnverified,
      });
      return { success: true, data: recallResult };
    } catch (error) {
      logger.error({ error }, 'memory:recall 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // memory:extract — 从对话内容提取记忆候选（用户主动触发；对话结束自动触发为 Phase 2 待办）
  ipcMain.handle('memory:extract', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.union([z.string().min(1), z.null()]).optional(),
        conversationId: z.string().min(1),
        conversationText: z.string().min(1).max(50000),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const memories = await extractMemoriesFromConversation(
        result.data.projectId ?? null,
        result.data.conversationId,
        result.data.conversationText,
      );
      emit('memory:extracted', {
        conversationId: result.data.conversationId,
        count: memories.length,
      });
      emit('memory:changed', { action: 'extract', count: memories.length });
      return { success: true, data: { memories, count: memories.length } };
    } catch (error) {
      logger.error({ error }, 'memory:extract 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
};
