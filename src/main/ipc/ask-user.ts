/**
 * Ask User IPC 处理器
 *
 * 通道：
 *   - chat:answer-ask-user — 渲染进程回传用户对 ask_user 工具问题的回答
 *
 * 事件（由 src/agents/builtin-tools/ask-user.ts 直接推给渲染进程）：
 *   - chat:ask-user — 主 Agent 发起提问（问题 + 选项），渲染进程据此渲染交互卡片
 *
 * 返回格式遵循 { success, data?, error? } 规范（AGENTS.md）。
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import { resolveAskUser } from '../../agents/builtin-tools/ask-user.js';
import { logger } from '../../utils/logger.js';

export const registerAskUserIpc = (ipcMain: IpcMain): void => {
  // chat:answer-ask-user — 回填用户回答（questionId 定位等待中的提问，上下文匹配防注入）
  ipcMain.handle('chat:answer-ask-user', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().optional(),
        requestId: z.string().optional(),
        questionId: z.string().min(1),
        answer: z.string().max(4000).default(''),
        selectedOption: z.string().max(200).nullable().optional(),
        skipped: z.boolean().optional(),
      }),
      raw,
    );
    if (!result.success) return result;

    const matched = resolveAskUser({
      questionId: result.data.questionId,
      answer: result.data.answer ?? '',
      selectedOption: result.data.selectedOption ?? undefined,
      skipped: result.data.skipped,
      projectId: result.data.projectId ?? null,
      conversationId: result.data.conversationId,
      requestId: result.data.requestId,
    });
    if (!matched) {
      logger.warn(
        { questionId: result.data.questionId },
        'chat:answer-ask-user：未找到等待中的提问',
      );
      return { success: false, error: '该问题已失效或不存在' };
    }
    return { success: true, data: { delivered: true } };
  });
};
