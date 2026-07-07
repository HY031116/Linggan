import { IpcMain } from 'electron';
import { getConfig, saveConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import { LLMProvider } from '../../services/llm.js';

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

  ipcMain.handle('config:testConnection', async (_event, llmConfig?: { api_key?: string; base_url?: string; model?: string }) => {
    try {
      const currentConfig = getConfig();
      const testConfig = {
        api_key: llmConfig?.api_key || currentConfig.llm.api_key,
        base_url: llmConfig?.base_url || currentConfig.llm.base_url,
        model: llmConfig?.model || currentConfig.llm.model,
        temperature: currentConfig.llm.temperature,
        max_tokens: 50,
      };

      if (!testConfig.api_key || !testConfig.api_key.trim()) {
        return { success: false, error: '请先填写 API Key' };
      }

      const provider = new LLMProvider();
      provider.updateConfig(testConfig);

      const startTime = Date.now();
      const result = await provider.chat(
        [{ role: 'user', content: 'hi' }],
        { max_tokens: 10, temperature: 0 }
      );
      const elapsed = Date.now() - startTime;

      if (result.content) {
        logger.info({ model: testConfig.model, elapsed }, '连接测试成功');
        return { success: true, elapsed };
      }
      return { success: false, error: 'API 返回为空，请检查模型名称' };
    } catch (error) {
      const err = error as Error;
      logger.error({ error: err }, '连接测试失败');
      let message = err.message;
      if (message.includes('401')) message = 'API Key 无效或未授权 (401)';
      else if (message.includes('404')) message = 'API 地址或模型名称错误 (404)';
      else if (message.includes('ENOTFOUND') || message.includes('ECONNREFUSED')) message = '无法连接到服务器，请检查网络和 Base URL';
      else if (message.includes('timeout') || message.includes('aborted')) message = '连接超时，请检查网络';
      return { success: false, error: message };
    }
  });
};

export default registerConfigIpc;
