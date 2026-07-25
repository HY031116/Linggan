/**
 * Backup IPC 处理器
 *
 * 通道：
 *   - backup:create — 手动触发备份
 *   - backup:list — 列出所有备份
 *   - backup:export-project — 导出单个项目为目录
 *
 * 返回格式遵循 { success, data?, error?, code? } 规范（AGENTS.md）。
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import { createBackup, listBackups, exportProject, type BackupReason } from '../services/backup.js';
import { logger } from '../../utils/logger.js';

const REASON_SCHEMA = z.enum(['startup', 'scheduled', 'manual']).default('manual');

export const registerBackupIpc = (ipcMain: IpcMain): void => {
  // backup:create — 手动触发备份
  ipcMain.handle('backup:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        reason: REASON_SCHEMA.optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const reason = (result.data.reason ?? 'manual') as BackupReason;
      const meta = createBackup(reason);
      if (!meta) {
        return { success: false, error: '备份创建失败，请查看日志' };
      }
      return { success: true, data: meta };
    } catch (error) {
      logger.error({ error }, 'backup:create 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // backup:list — 列出所有备份（按时间倒序）
  ipcMain.handle('backup:list', async () => {
    try {
      const backups = listBackups();
      return { success: true, data: backups };
    } catch (error) {
      logger.error({ error }, 'backup:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // backup:export-project — 导出单个项目为目录
  ipcMain.handle('backup:export-project', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        projectName: z.string().min(1),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const { projectId, projectName } = result.data;
      const exportResult = exportProject(projectId, projectName);
      if (!exportResult) {
        return { success: false, error: '项目导出失败，请查看日志' };
      }
      return { success: true, data: exportResult };
    } catch (error) {
      logger.error({ error }, 'backup:export-project 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
};
