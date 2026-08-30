/*
 * image generation tool: generate_image (WRITE_TOOLS)
 *
 * 生图按张计费（比 LLM token 贵得多），且会落盘文件，因此归入 WRITE_TOOLS
 * 仅 Edit 模式可用；工具描述强调"仅在用户明确要求时调用"作为防滥用软约束。
 */
import { registerTool } from '../tools.js';
import {
  generateImage,
  isImageGenConfigured,
  IMAGE_GEN_PROVIDER_DEFAULTS,
} from '../../services/image-gen.js';
import { getProjectById } from '../../main/services/project.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

export const registerGenerateImageTool = (): void => {
  registerTool({
    definition: {
      name: 'generate_image',
      description:
        'AI 生图：根据文字描述生成一张图片（角色概念图/场景氛围图/UI方向参考），自动保存到当前项目的 assets 目录并转存本地（远端 URL 会过期）。按张计费，仅在用户明确要求生成图片/概念图时才可调用，禁止主动调用。需要在设置 → 图像生成中配置 API Key。仅 Edit 模式可用。返回相对引用（如 ![图](assets/xxx.png)），可用 edit_document 插入文档，或直接在回复中输出该 Markdown 语法向用户展示。',
      parameters: [
        {
          name: 'prompt',
          type: 'string',
          description:
            '图片描述（中文或英文），越具体越好：主体、风格、氛围、构图、用途（如"赛博朋克风格酒馆内部，暖色霓虹，电影感构图，游戏概念图"）',
          required: true,
        },
        {
          name: 'orientation',
          type: 'string',
          description: '画面方向：square 正方形（默认）/ landscape 横向 16:9 / portrait 纵向 9:16',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      prompt: z.string().min(1, 'prompt 不能为空').max(800, 'prompt 过长（上限 800 字符）'),
      orientation: z.enum(['square', 'landscape', 'portrait']).optional().default('square'),
    }),
    executionMode: 'parallel',
    handler: async (args, context) => {
      const prompt = args.prompt as string;
      const orientation = (args.orientation ?? 'square') as 'square' | 'landscape' | 'portrait';

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      if (!isImageGenConfigured()) {
        return {
          success: false,
          content: '',
          error:
            '图像生成 API Key 未配置。请在设置 → 图像生成中填写 API Key（智谱 CogView 或通义万相）后使用生图功能。',
        };
      }

      try {
        const project = getProjectById(context.projectId);
        if (!project) {
          return {
            success: false,
            content: '',
            error: '找不到当前项目',
          };
        }

        const image = await generateImage({ prompt, projectId: context.projectId, orientation });
        const defaultModel = IMAGE_GEN_PROVIDER_DEFAULTS[image.provider];

        return {
          success: true,
          content: [
            '图片已生成并保存到项目 assets 目录。',
            `- 相对引用：![${project.name} 概念图](${image.relativeRef})`,
            `- 本地文件：${image.filePath}`,
            `- 服务商/模型：${image.provider} / ${image.model}${image.model === defaultModel ? '（默认）' : ''}`,
            '后续操作：把上面的相对引用用 edit_document 插入文档正文，或直接在回复中输出该 Markdown 图片语法向用户展示。相对引用基于文档所在目录解析，请勿改成绝对路径。',
          ].join('\n'),
        };
      } catch (error) {
        return handleToolError(error, 'generate_image');
      }
    },
  });
};
