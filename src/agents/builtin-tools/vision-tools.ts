/*
 * 项目图片只读工具：
 * - list_project_images：列出当前项目 assets/ 根目录下的图片
 * - view_image：读取项目图片，优先使用支持图片的当前模型，否则使用备用识图模型
 *
 * 两者均为 READ_ONLY_TOOLS（Ask/Edit 模式可用），但不进 SUB_AGENT_TOOLS：
 * 避免多个专家并发触发视觉 API 调用，识图统一由主 Agent 汇聚后再派发协作任务。
 */
import { z } from 'zod';
import { getConfig } from '../../config/index.js';
import { resolveVisionModel } from '../../services/vision-model.js';
import { createLLMProviderFor, type LLMMessage } from '../../services/llm.js';
import {
  listProjectImages,
  readProjectImageDataUrl,
  normalizeProjectImagePath,
  ProjectImageError,
} from '../../services/project-image.js';
import { registerTool } from '../tools.js';
import { handleToolError } from './shared.js';

export const VISION_NOT_CONFIGURED_HINT =
  '当前模型未声明支持图片输入，也未配置备用识图模型：请在「设置 → AI 服务」中开启模型的图片输入能力，或配置支持图片输入和工具调用的备用识图模型。';

export const registerVisionTools = (): void => {
  registerTool({
    definition: {
      name: 'list_project_images',
      description:
        '列出当前项目 assets/ 目录中的图片（返回路径、文件名、大小、类型、修改时间，最多 200 个）。用于在识别历史消息或项目中的图片前，先拿到可用的图片路径。',
      parameters: [],
    },
    handler: async (_args, context) => {
      try {
        if (!context.projectId) {
          return { success: false, content: '', error: '没有选择项目，请先选择一个项目' };
        }
        const images = listProjectImages(context.projectId);
        if (images.length === 0) {
          return {
            success: true,
            content: '当前项目 assets/ 目录中没有图片。',
          };
        }
        const lines = images.map(
          (img) =>
            `- ${img.path}（${img.mediaType}，${(img.sizeBytes / 1024).toFixed(1)} KB，修改于 ${img.modifiedAt}）`,
        );
        return {
          success: true,
          content: `当前项目共有 ${images.length} 张图片：\n${lines.join('\n')}\n\n可用 view_image 按路径识别其中任意一张。`,
        };
      } catch (error) {
        return handleToolError(error, 'list_project_images');
      }
    },
  });

  registerTool({
    definition: {
      name: 'view_image',
      description:
        '识别并分析当前项目 assets/ 中的一张图片（用专门配置的视觉模型）。适用于：回看历史消息附带的图片、分析项目素材/截图/草图。注意：用户"当前这条消息"已经附带的图片你能直接看到，不要重复调用本工具；只有历史消息或 assets 中未实际附带的图片才需要先 list_project_images 再 view_image。',
      parameters: [
        {
          name: 'path',
          type: 'string',
          description: '项目内图片相对路径，如 assets/chat_xxx.png',
          required: true,
        },
        {
          name: 'question',
          type: 'string',
          description:
            '希望视觉模型重点回答的问题（可选）。例如：描述图中界面布局、识别角色设定、解读图表数值、评估草图玩法等。',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      path: z.string().min(1).max(500),
      question: z.string().max(2000).optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      if (!context.projectId) {
        return { success: false, content: '', error: '没有选择项目，请先选择一个项目' };
      }

      const projectId = context.projectId;
      const rawPath = args.path as string;
      const question = (args.question as string | undefined)?.trim();

      const vision = resolveVisionModel(getConfig());
      if (!vision) {
        return { success: false, content: '', error: VISION_NOT_CONFIGURED_HINT };
      }

      try {
        const relativePath = normalizeProjectImagePath(rawPath);
        const dataUrl = readProjectImageDataUrl(projectId, relativePath);

        // fail-closed：凭据/模型不完整直接报错，绝不静默回退到（可能不支持视觉的）文本模型。
        const binding = createLLMProviderFor(vision.provider, vision.model, { required: true });
        if (!binding.provider || !binding.model) {
          return {
            success: false,
            content: '',
            error: binding.error || VISION_NOT_CONFIGURED_HINT,
          };
        }

        const prompt =
          (question ? `${question}\n\n` : '') +
          '请仔细识别这张图片。如果它与游戏设计相关（界面/原型图、角色或场景设定、数值图表、玩法草图、竞品截图等），' +
          '请尽量结构化地描述其中对游戏策划有价值的信息：界面元素与交互、角色/场景设定、数值与规则、流程与状态、可辨识的文字内容等；' +
          '图片不清晰或无法判断的部分请明确说明，不要臆测。';

        const message: LLMMessage = {
          role: 'user',
          content: prompt,
          activeImageDataUrls: [dataUrl],
        };

        const result = await binding.provider.chat([message], {
          model: binding.model,
          signal: context.signal,
        });
        const text = result.content?.trim();
        if (!text) {
          return {
            success: false,
            content: '',
            error: '视觉模型没有返回可识别的内容，请更换支持视觉输入的模型后重试',
          };
        }
        return {
          success: true,
          content: `图片识别结果（${relativePath}，模型：${binding.model}）：\n\n${text}`,
        };
      } catch (error) {
        if (error instanceof ProjectImageError) {
          return { success: false, content: '', error: error.message };
        }
        if ((error as { name?: string })?.name === 'AbortError') {
          return { success: false, content: '', error: '图片识别已取消' };
        }
        return handleToolError(error, 'view_image');
      }
    },
  });
};
