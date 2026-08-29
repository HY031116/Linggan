/*
 * memory tools: recall_memory (READ_ONLY) / save_memory (WRITE)
 */
import { registerTool } from '../tools.js';
import {
  recallMemories,
  createMemory,
  countMemoriesByConversation,
  MAX_SAVE_PER_CONVERSATION,
  type MemoryType,
} from '../../services/memory.js';
import { logger } from '../../utils/logger.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

/**
 * recall_memory 工具：主动检索长期记忆
 *
 * 权限：归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用
 * executionMode: 'parallel'（默认，纯读操作）
 *
 * 触发场景：
 *   - 用户提及历史决策/偏好时（"上次我们说好用回合制"）
 *   - 需要确认项目脉络时（"这个项目之前是怎么定的"）
 *   - 避免重复犯错时（查询 lesson 类型记忆）
 */
export const registerRecallMemoryTool = (): void => {
  registerTool({
    definition: {
      name: 'recall_memory',
      description:
        '检索长期记忆（用户偏好/设计决策/历史教训/项目脉络）。当用户提及历史决策、偏好或需要避免重复犯错时调用。系统也会自动注入相关记忆，此工具用于主动检索更多细节。Ask/Edit模式均可用。',
      parameters: [
        {
          name: 'type',
          type: 'string',
          description:
            '记忆类型过滤：preference(用户偏好)/design_decision(设计决策)/lesson(历史教训)/project_arc(项目脉络)。不填则检索全部。',
          required: false,
        },
        {
          name: 'keyword',
          type: 'string',
          description: '关键词过滤（匹配内容或 tags）',
          required: false,
        },
        {
          name: 'limit',
          type: 'number',
          description: '返回上限，默认 10，最大 30',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      type: z.enum(['preference', 'design_decision', 'lesson', 'project_arc']).optional(),
      keyword: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(30).optional(),
    }),
    handler: async (args, context) => {
      const type = args.type as MemoryType | undefined;
      const keyword = args.keyword as string | undefined;
      const limit = (args.limit as number | undefined) ?? 10;

      const projectId = context.projectId;

      try {
        // 召回：项目级记忆 + 跨项目 preference
        // 注：recall_memory 默认只召回已确认记忆（includeUnverified=false）
        const result = recallMemories({
          projectId,
          type,
          keyword,
          limit,
          includeUnverified: false,
        });

        if (result.memories.length === 0) {
          return {
            success: true,
            content: '没有找到匹配的长期记忆。',
          };
        }

        const typeLabel: Record<MemoryType, string> = {
          preference: '用户偏好',
          design_decision: '设计决策',
          lesson: '历史教训',
          project_arc: '项目脉络',
        };

        const lines: string[] = [`找到 ${result.memories.length} 条相关记忆：`, ''];
        for (const m of result.memories) {
          const tagSuffix = m.tags.length > 0 ? ` [${m.tags.join(',')}]` : '';
          const verified = m.verified_by_user === 1 ? '✓' : '?';
          lines.push(
            `- [${typeLabel[m.type]}] ${verified} ${m.content}${tagSuffix} (重要度: ${m.importance})`,
          );
        }

        return {
          success: true,
          content: lines.join('\n'),
        };
      } catch (error) {
        return handleToolError(error, 'recall_memory');
      }
    },
  });
};

/**
 * save_memory 工具：Agent 主动保存值得记忆的信息
 *
 * 权限：归入 WRITE_TOOLS，仅 Edit 模式可用
 * executionMode: 'parallel'（默认，独立写操作）
 *
 * 防滥用机制：
 *   1. 单对话调用上限 MAX_SAVE_PER_CONVERSATION=5
 *   2. Agent 保存默认 verified_by_user=0（候选状态），需用户审核
 *   3. importance 默认 3，避免 Agent 自评过高
 *
 * 边界（与 key_settings 区分）：
 *   - 数值（血量=100）→ key_settings（硬约束）
 *   - 方向（战斗用回合制）→ save_memory（软背景）
 */
export const registerSaveMemoryTool = (): void => {
  registerTool({
    definition: {
      name: 'save_memory',
      description:
        '保存值得长期记忆的信息（用户偏好/设计决策/历史教训/项目脉络）。当对话中出现明确的偏好表达、方向性决策、错误教训或项目转向时调用。仅Edit模式可用。单对话最多保存5条，避免污染记忆池。',
      parameters: [
        {
          name: 'type',
          type: 'string',
          description:
            '记忆类型：preference(用户偏好，跨项目)/design_decision(设计决策，项目级)/lesson(历史教训)/project_arc(项目脉络)',
          required: true,
        },
        {
          name: 'content',
          type: 'string',
          description: '记忆内容（简洁描述，≤500字）。数值不入此字段，那是 key_settings 职责。',
          required: true,
        },
        {
          name: 'importance',
          type: 'number',
          description: '重要度 1-5，默认 3。5=关键(影响所有后续)，4=重要，3=一般，2=次要，1=边缘',
          required: false,
        },
        {
          name: 'tags',
          type: 'array',
          description: '标签数组（可选），便于后续检索',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      type: z.enum(['preference', 'design_decision', 'lesson', 'project_arc']),
      content: z.string().min(1).max(500),
      importance: z.number().int().min(1).max(5).optional(),
      tags: z.array(z.string()).optional(),
    }),
    handler: async (args, context) => {
      const type = args.type as MemoryType;
      const content = args.content as string;
      const importance = (args.importance as number | undefined) ?? 3;
      const tags = (args.tags as string[] | undefined) ?? [];

      const projectId = context.projectId;
      const conversationId = context.conversationId;

      // 防滥用：单对话上限检查（基于 DB 持久化计数，跨重启生效）
      if (conversationId) {
        const saveCount = countMemoriesByConversation(conversationId);
        if (saveCount >= MAX_SAVE_PER_CONVERSATION) {
          return {
            success: false,
            content: '',
            error: `本对话已保存 ${MAX_SAVE_PER_CONVERSATION} 条记忆，达到上限。避免污染记忆池。`,
          };
        }
      }

      // preference 类型强制跨项目（project_id=NULL）
      const memProjectId = type === 'preference' ? null : projectId;

      if (type !== 'preference' && !memProjectId) {
        return {
          success: false,
          content: '',
          error: '保存项目级记忆需要先选择项目。',
        };
      }

      try {
        const memory = createMemory({
          projectId: memProjectId,
          type,
          content,
          sourceConversationId: conversationId,
          importance,
          verifiedByUser: false, // Agent 保存为候选，需用户审核
          tags,
        });

        if (!memory) {
          return {
            success: false,
            content: '',
            error: '记忆保存失败（内容可能为空或类型无效）',
          };
        }

        logger.info({ id: memory.id, type, conversationId }, 'Agent 保存记忆候选');

        return {
          success: true,
          content: `已保存记忆候选（待用户审核）：[${type}] ${content.substring(0, 80)}${content.length > 80 ? '…' : ''}`,
        };
      } catch (error) {
        return handleToolError(error, 'save_memory');
      }
    },
  });
};

// ============ 联网搜索工具 ============
