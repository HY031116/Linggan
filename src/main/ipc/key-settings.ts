/**
 * KeySettings IPC 处理器
 *
 * 通道命名遵循 domain:action 规范（AGENTS.md）。
 * 所有入参经 Zod 校验，返回统一 { success, data?, error?, code? }。
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import {
  getProjectKeySettings,
  getKeySettingById,
  verifyKeySetting,
  rejectKeySetting,
  updateAndVerifyKeySetting,
  removeKeySettingsByDoc,
  extractKeySettings,
  getSyncStatus,
  getProjectSyncStatuses,
  clearSyncStatus,
} from '../../services/key-settings.js';
import { getDocumentById } from '../services/document.js';
import { getMainWebContents } from '../main.js';
import { logger } from '../../utils/logger.js';

const VALUE_TYPE_SCHEMA = z.enum(['number', 'formula', 'enum', 'string']);

/**
 * 注册 KeySettings IPC 处理器
 *
 * 事件推送（主→渲染）：
 *   - key-settings:extracted — 提取完成（含候选数量）
 *   - key-settings:sync-status-changed — 同步状态变化
 *
 * 实现说明：
 *   registerIpcHandlers() 在 createWindow() 之前调用，注册时无法拿到
 *   webContents。这里通过 getMainWebContents() 在事件触发时延迟访问，
 *   避免在注册期硬传入一个会变成 null 的引用。
 */
export const registerKeySettingsIpc = (ipcMain: IpcMain): void => {
  /** 推送事件到渲染进程；窗口未就绪时安全跳过 */
  const emit = (channel: string, payload: unknown): void => {
    const wc = getMainWebContents();
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  };
  // key-settings:list — 列出项目的全部 key_settings（可选过滤）
  ipcMain.handle('key-settings:list', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        verifiedOnly: z.boolean().optional(),
        sourceDocId: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const settings = getProjectKeySettings(result.data.projectId, {
        verifiedOnly: result.data.verifiedOnly,
        sourceDocId: result.data.sourceDocId,
      });
      return { success: true, data: settings };
    } catch (error) {
      logger.error({ error }, 'key-settings:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:get — 单条查询
  ipcMain.handle('key-settings:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const setting = getKeySettingById(result.data.id);
      if (!setting) return { success: false, error: 'KeySetting 不存在', code: 'NOT_FOUND' };
      return { success: true, data: setting };
    } catch (error) {
      logger.error({ error }, 'key-settings:get 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:verify — 审核通过
  ipcMain.handle('key-settings:verify', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const setting = verifyKeySetting(result.data.id);
      if (!setting) return { success: false, error: 'KeySetting 不存在', code: 'NOT_FOUND' };
      return { success: true, data: setting };
    } catch (error) {
      logger.error({ error }, 'key-settings:verify 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:reject — 拒绝（删除候选）
  ipcMain.handle('key-settings:reject', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const ok = rejectKeySetting(result.data.id);
      if (!ok) return { success: false, error: 'KeySetting 不存在', code: 'NOT_FOUND' };
      return { success: true, data: { rejected: true } };
    } catch (error) {
      logger.error({ error }, 'key-settings:reject 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:update-and-verify — 修改值并审核通过
  ipcMain.handle('key-settings:update-and-verify', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().min(1),
        key: z.string().min(1).optional(),
        value: z.string().optional(),
        value_type: VALUE_TYPE_SCHEMA.optional(),
        unit: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const setting = updateAndVerifyKeySetting(result.data.id, {
        key: result.data.key,
        value: result.data.value,
        value_type: result.data.value_type,
        unit: result.data.unit,
      });
      if (!setting) return { success: false, error: 'KeySetting 不存在', code: 'NOT_FOUND' };
      return { success: true, data: setting };
    } catch (error) {
      logger.error({ error }, 'key-settings:update-and-verify 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:extract — 手动触发提取（一般由 GDD 生成后自动触发，这里提供手动入口）
  ipcMain.handle('key-settings:extract', async (_event, raw) => {
    const result = validateIpcInput(z.object({ docId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const doc = getDocumentById(result.data.docId);
      if (!doc) return { success: false, error: '文档不存在', code: 'NOT_FOUND' };

      const candidates = await extractKeySettings(result.data.docId);
      // 推送提取完成事件
      emit('key-settings:extracted', {
        docId: result.data.docId,
        projectId: doc.project_id,
        candidateCount: candidates.length,
        candidates,
      });
      return { success: true, data: { candidates } };
    } catch (error) {
      logger.error({ error }, 'key-settings:extract 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:remove-by-doc — 删除指定文档的所有候选（文档删除时联动）
  ipcMain.handle('key-settings:remove-by-doc', async (_event, raw) => {
    const result = validateIpcInput(z.object({ docId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const n = removeKeySettingsByDoc(result.data.docId);
      return { success: true, data: { removed: n } };
    } catch (error) {
      logger.error({ error }, 'key-settings:remove-by-doc 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:sync-status:get — 查文档的待同步状态
  ipcMain.handle('key-settings:sync-status:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ docId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const status = getSyncStatus(result.data.docId);
      return { success: true, data: status };
    } catch (error) {
      logger.error({ error }, 'key-settings:sync-status:get 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:sync-status:list — 列出项目的所有待同步状态
  ipcMain.handle('key-settings:sync-status:list', async (_event, raw) => {
    const result = validateIpcInput(z.object({ projectId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const statuses = getProjectSyncStatuses(result.data.projectId);
      return { success: true, data: statuses };
    } catch (error) {
      logger.error({ error }, 'key-settings:sync-status:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // key-settings:sync-status:clear — 清除文档的待同步状态（同步完成或主动忽略）
  ipcMain.handle('key-settings:sync-status:clear', async (_event, raw) => {
    const result = validateIpcInput(z.object({ docId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const ok = clearSyncStatus(result.data.docId);
      // 推送同步状态变化
      emit('key-settings:sync-status-changed', {
        docId: result.data.docId,
        cleared: ok,
      });
      return { success: true, data: { cleared: ok } };
    } catch (error) {
      logger.error({ error }, 'key-settings:sync-status:clear 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
};

export default registerKeySettingsIpc;
