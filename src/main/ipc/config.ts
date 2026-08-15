import { IpcMain } from 'electron';
import { z } from 'zod';
import { getConfig, saveConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { LLMProvider, resetLLMProvider } from '../../services/llm.js';
import { isAuthProvider } from '../../services/providers.js';
import { validateIpcInput } from './validate.js';
import { pickDirectory } from './dialog-helper.js';

export const registerConfigIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('config:get', async () => {
    try {
      const config = getConfig();
      return { success: true, data: config };
    } catch (error) {
      logger.error({ error }, '获取配置失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('config:update', async (_event, raw) => {
    const result = validateIpcInput(z.record(z.unknown()), raw);
    if (!result.success) return result;
    const updates = result.data;
    try {
      const config = saveConfig(updates);
      resetLLMProvider();
      logger.info('配置已更新，LLM Provider 已重置');
      return { success: true, data: config };
    } catch (error) {
      logger.error({ error }, '保存配置失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('config:testConnection', async (_event, raw) => {
    const result = validateIpcInput(
      z
        .object({
          provider: z.string().optional(),
          api_key: z.string().optional(),
          base_url: z.string().optional(),
          model: z.string().optional(),
        })
        .optional(),
      raw,
    );
    if (!result.success) return result;
    const llmConfig = result.data;
    try {
      const currentConfig = getConfig();
      const testProvider =
        llmConfig?.provider !== undefined && llmConfig.provider !== null
          ? llmConfig.provider
          : currentConfig.llm.provider;
      const testConfig = {
        provider: testProvider,
        api_key:
          llmConfig?.api_key !== undefined && llmConfig.api_key !== null
            ? llmConfig.api_key
            : currentConfig.llm.api_key,
        base_url:
          llmConfig?.base_url !== undefined && llmConfig.base_url !== null
            ? llmConfig.base_url
            : currentConfig.llm.base_url,
        model:
          llmConfig?.model !== undefined && llmConfig.model !== null
            ? llmConfig.model
            : currentConfig.llm.model,
        temperature: 0,
      };

      // Ollama 等无鉴权 provider 允许空 API Key
      if (isAuthProvider(testProvider) && (!testConfig.api_key || !testConfig.api_key.trim())) {
        return { success: false, error: '请先填写 API Key' };
      }

      const provider = new LLMProvider();
      provider.updateConfig(testConfig);

      const startTime = Date.now();
      // 使用更明确的测试提示词，避免部分模型对单字 "hi" 返回空内容
      // max_tokens=20：推理模型（如 DeepSeek-R1）的 reasoning tokens 也计入 max_tokens，
      // 10 tokens 可能全被推理消耗导致 content 为空
      const result = await provider.chat(
        [{ role: 'user', content: '请回复"OK"两个字母（只回复OK即可）' }],
        { max_tokens: 20 },
      );
      const elapsed = Date.now() - startTime;

      // 只要 chat() 未抛异常即说明 HTTP 200 + 有效 JSON 响应，连接成功
      // 即使 content 为空（部分模型可能返回空），也不代表连接有问题——
      // HTTP 层面已验证：接口可达 + Key 有效 + 模型存在 + 响应格式正确
      logger.info(
        {
          model: testConfig.model,
          elapsed,
          hasContent: !!result.content,
          contentLength: result.content?.length || 0,
        },
        '连接测试成功',
      );
      return { success: true, elapsed };
    } catch (error) {
      const err = error as Error;
      logger.error({ error: err }, '连接测试失败');
      let message = err.message;
      if (message.includes('401')) message = 'API Key 无效或未授权 (401)';
      else if (message.includes('404')) message = 'API 地址或模型名称错误 (404)';
      else if (message.includes('429')) message = '请求过于频繁或额度不足 (429)';
      else if (
        message.includes('ENOTFOUND') ||
        message.includes('ECONNREFUSED') ||
        message.includes('ECONNRESET')
      )
        message = '无法连接到服务器，请检查网络和 Base URL';
      else if (message.includes('timeout') || message.includes('AbortError'))
        message = '连接超时，请检查网络';
      else if (message.includes('API 请求失败')) {
        const match = message.match(/API 请求失败: (\d+)/);
        if (match)
          message = `请求失败 (HTTP ${match[1]})：${message.split(' - ')[1] || '未知错误'}`;
      }
      return { success: false, error: message };
    }
  });

  ipcMain.handle('config:pickExportDir', async (_event, raw) => {
    const result = validateIpcInput(
      z
        .object({
          current: z.string().optional(),
        })
        .optional(),
      raw,
    );
    if (!result.success) return result;
    const current = result.data?.current;
    try {
      const picked = await pickDirectory(_event.sender, {
        title: '选择默认导出目录',
        current,
      });
      if (!picked.success) {
        return { success: false, code: picked.code, error: picked.error };
      }
      return { success: true, data: { path: picked.data.path } };
    } catch (error) {
      logger.error({ error }, '选择导出目录失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export default registerConfigIpc;
