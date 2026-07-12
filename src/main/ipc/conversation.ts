import { IpcMain } from 'electron';
import { z } from 'zod';
import {
  listConversations,
  getConversationById,
  createConversation as createConvService,
  renameConversation as renameConvService,
  deleteConversation as deleteConvService,
  getMessagesByConversationId,
} from '../services/conversation.js';
import { getCurrentProjectId } from './project.js';
import { removeConversationState } from './conversation-state.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { validateIpcInput } from './validate.js';

export const registerConversationIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('conversation:list', async (_event, raw) => {
    const result = validateIpcInput(z.object({ projectId: z.string().nullable().optional() }), raw);
    if (!result.success) return result;
    const { projectId } = result.data;
    try {
      const pid = projectId !== undefined ? projectId : getCurrentProjectId();
      const convs = listConversations(pid || null);
      return { success: true, data: convs };
    } catch (error) {
      logger.error({ error }, '获取对话列表失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('conversation:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const conv = getConversationById(id);
      if (!conv) return { success: false, error: '对话不存在', code: 'NOT_FOUND' };
      const messages = getMessagesByConversationId(id).filter((m) => m.role !== 'system');
      return { success: true, data: { ...conv, messages } };
    } catch (error) {
      logger.error({ error, id }, '获取对话失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('conversation:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        title: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, title } = result.data;
    try {
      const pid = projectId !== undefined ? projectId : getCurrentProjectId();
      const conv = createConvService(pid || null, title || '新对话');
      return { success: true, data: conv };
    } catch (error) {
      logger.error({ error }, '创建对话失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('conversation:rename', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ id: z.string().min(1), title: z.string().min(1) }),
      raw,
    );
    if (!result.success) return result;
    const { id, title } = result.data;
    try {
      const ok = renameConvService(id, title);
      if (!ok) return { success: false, error: '重命名失败' };
      const conv = getConversationById(id);
      return { success: true, data: conv };
    } catch (error) {
      logger.error({ error, id }, '重命名对话失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('conversation:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      removeConversationState(id);
      const ok = deleteConvService(id);
      if (!ok) return { success: false, error: '删除失败' };
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error, id }, '删除对话失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export default registerConversationIpc;
