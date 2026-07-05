import { IpcMain } from 'electron';
import { getConfig, saveConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';

export const registerConfigIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('config:get', async () => {
    try {
      const config = getConfig();
      return { success: true, data: config };
    } catch (error) {
      logger.error({ error }, '获取配置失败');
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('config:update', async (_event, updates: Record<string, unknown>) => {
    try {
      const config = saveConfig(updates);
      logger.info('配置已更新');
      return { success: true, data: config };
    } catch (error) {
      logger.error({ error }, '保存配置失败');
      return { success: false, error: (error as Error).message };
    }
  });
};

export default registerConfigIpc;
