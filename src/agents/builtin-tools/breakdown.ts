/*
 * breakdown_game tool: reverse-engineer shipped game design decisions (WRITE_TOOLS)
 */
import { registerTool } from '../tools.js';
import {
  loadBreakdownFramework,
  createEmptyBreakdownReport,
  renderBreakdownMarkdown,
} from '../../services/game-breakdown.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

// ============ 游戏拆解工具 ============

export const registerBreakdownGameTool = (): void => {
  registerTool({
    definition: {
      name: 'breakdown_game',
      description:
        '拆解已上线游戏的设计决策，生成结构化拆解文档骨架。混合驱动：用户提供游戏名+体验要点，Agent 在骨架上填充并标注信息源（[事实]/[推断]/[未知]）。双层维度：6 描述维度（游戏实际是什么）+ 4 推断维度（设计师为什么这么决策）。Edit模式可用（拆解工作流最终要创建文档）。拆解深度限定 2 层（决策→理由，不追问理由的理由）。工具输出带标注的空骨架，Agent 必须在骨架格式上填充，最后用 create_document 落盘。',
      parameters: [
        {
          name: 'game_name',
          type: 'string',
          description: '要拆解的游戏名称',
          required: true,
        },
        {
          name: 'user_notes',
          type: 'string',
          description:
            '用户的游玩体验要点/已知事实。作为 [事实] 来源，提高拆解准确度。可为空（纯 LLM 知识拆解，[推断] 占比高）。',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      game_name: z.string().min(1, '游戏名称不能为空'),
      user_notes: z.string().optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      const gameName = args.game_name as string;
      const userNotes = (args.user_notes as string | undefined) || '';

      const contextProjectId = context.projectId;
      if (!contextProjectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        // 1. 生成空拆解报告骨架（所有问题初始为 unknown）
        const emptyReport = createEmptyBreakdownReport(gameName);

        // 2. 用 renderBreakdownMarkdown 渲染带 [事实]/[推断]/[未知] 标注的骨架
        //    这是"强制信息源标注"的落地机制：骨架自带标注格式，
        //    Agent 必须在骨架格式上填充，而非自由编造无标注散文
        const skeleton = renderBreakdownMarkdown(emptyReport);

        const framework = loadBreakdownFramework();
        const descriptiveCount = framework.descriptive_dimensions.length;
        const inferenceCount = framework.inference_dimensions.length;
        const totalQuestions = emptyReport.dimensions.reduce((sum, d) => sum + d.total_count, 0);

        // 3. 拼装引导头 + 骨架 + 填充指引
        let output = `## 游戏拆解任务已初始化：《${gameName}》\n\n`;
        output += `**框架结构**：${descriptiveCount} 描述维度 + ${inferenceCount} 推断维度，共 ${totalQuestions} 个问题\n\n`;

        if (userNotes.trim()) {
          output += `**用户提供的体验要点**（作为 [事实] 来源）：\n`;
          output += `> ${userNotes.trim()}\n\n`;
        } else {
          output += `**未提供用户笔记**，拆解将主要依赖 LLM 知识，[推断] 占比高，需用户重点校准。\n\n`;
        }

        output += `**下一步行动**：\n`;
        output += `1. 你（Agent）需要基于自身知识 + 用户笔记，逐个填充下方骨架中的 ${totalQuestions} 个问题\n`;
        output += `2. **必须保留骨架中的信息源标注**（[事实]/[推断]/[未知]），将 _待补全_ 替换为实际内容\n`;
        output += `3. 推断内容用"可能是""推测"措辞，不编造确定性结论\n`;
        output += `4. 推断深度限 2 层（决策→理由），不追问理由的理由\n`;
        output += `5. 填充完成后，用 create_document 创建拆解文档（标题：《${gameName}》游戏拆解），内容为填充后的完整骨架\n\n`;

        output += `---\n\n`;
        output += `**拆解文档骨架（在此格式上填充）**：\n\n`;
        output += skeleton;

        output += `\n---\n\n`;
        output += `**注意**：上述骨架是强制格式契约。填充时保留所有 [事实]/[推断]/[未知] 标注和 ✓/⚠/✗ 状态标记，只替换 _待补全_ 为实际内容。`;

        return {
          success: true,
          content: output,
        };
      } catch (error) {
        return handleToolError(error, 'breakdown_game');
      }
    },
  });
};

// ============ 设计覆盖度分析工具 ============
