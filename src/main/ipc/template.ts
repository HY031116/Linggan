import { IpcMain } from 'electron';
import { z } from 'zod';
import {
  getAllTemplates,
  getTemplateById,
  extractTemplateVariables,
  renderTemplate,
  validateRequiredFields,
} from '../../services/template.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { validateIpcInput } from './validate.js';

export const registerTemplateIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('template:list', async () => {
    try {
      const templates = getAllTemplates().map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        icon: t.icon,
        questionCount: t.guideQuestions.length,
        sections: t.sections,
      }));
      return { success: true, data: templates };
    } catch (error) {
      logger.error({ error }, '获取模板列表失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('template:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const template = getTemplateById(id);
      if (!template) {
        return { success: false, error: '模板不存在', code: 'NOT_FOUND' };
      }
      const variables = extractTemplateVariables(id);
      return {
        success: true,
        data: {
          id: template.id,
          name: template.name,
          description: template.description,
          fields: template.fields,
          guideQuestions: template.guideQuestions,
          sections: template.sections,
          variables,
        },
      };
    } catch (error) {
      logger.error({ error, id }, '获取模板失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('template:render', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ templateId: z.string().min(1), data: z.record(z.string()) }),
      raw,
    );
    if (!result.success) return result;
    const { templateId, data } = result.data;
    try {
      const validation = validateRequiredFields(templateId, data);
      if (!validation.valid) {
        return {
          success: false,
          error: `缺少必填字段: ${validation.missingFields.join(', ')}`,
          code: 'VALIDATION_ERROR',
        };
      }
      const content = renderTemplate(templateId, data);
      if (!content) {
        return { success: false, error: '渲染模板失败' };
      }
      return { success: true, data: { content } };
    } catch (error) {
      logger.error({ error, templateId }, '渲染模板失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export default registerTemplateIpc;
