/**
 * 多智能体协作工具：spawn_agent / run_roundtable / post_message
 *
 * 设计（见 docs/MULTI-AGENT.md）：
 * - spawn_agent（Claude Code 式单点派发）：主 Agent 派发一位只读专家独立调研，报告返回主 Agent
 * - run_roundtable（圆桌推演，模拟事件发展）：确定性编排多轮会议，专家读讨论板互相回应；
 *   每轮内专家并行执行。确定性编排（而非让主 Agent 自由发挥）保证"多轮互相回应"不被缩水成单轮
 * - post_message：专家向共享讨论板发言的唯一通道（SUB_AGENT 专属，主 Agent schema 不可见）
 *
 * 专家子 Agent 复用 runAgentStream 纯函数：
 * - 独立上下文（persona + 任务简报 + 讨论板快照），不继承主对话历史
 * - allowedTools = SUB_AGENT_TOOLS（只读 + post_message，无派发工具防递归）
 * - 取消级联：AbortSignal.any([父 signal])，用户取消/新消息自动终止全场
 * - maxIterations 6（低于主 Agent 默认 10，控制成本）
 *
 * 权限：spawn_agent / run_roundtable 在 READ_ONLY_TOOLS（Ask/Edit 均可用，专家只读所以链路安全）；
 * 专家内部再经 executeToolCall 的 isSubAgent 分支二次硬闸。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { registerTool, SUB_AGENT_TOOLS, type AgentContext } from '../tools.js';
import { runAgentStream } from '../agent.js';
import { isAbortError } from '../../services/llm.js';
import { toErrorMessage } from '../../utils/error.js';
import { logger } from '../../utils/logger.js';
import { listExperts, resolveExpert, toExpertRef, type ExpertAgent } from '../team/experts.js';
import {
  addTeamMessage,
  createTeamSession,
  emitTeamUpdate,
  getTeamSession,
  hasExpertPosted,
  renderTranscriptSnapshot,
  MAX_TEAM_MESSAGES,
  type TeamSession,
} from '../team/session.js';
import { extractTeamMinutes, type TeamMinutes } from '../team/minutes.js';
import { handleToolError } from './shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const loadPrompt = (fileName: string): string => {
  let filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', '..', 'prompts', fileName);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    logger.error({ error, fileName }, '加载提示词失败');
    return '';
  }
};

const EXPERT_PROMPT_TEMPLATE = loadPrompt('expert-spawn-prompt.md');

/** 专家兜底模板：prompt 文件缺失时仍能工作（含协作纪律的核心约束） */
const FALLBACK_EXPERT_TEMPLATE = `你是「灵感 GDD」多智能体协作系统中的专家成员，正在独立执行主 Agent 派发的任务。

## 你的身份与职责

{{PERSONA}}

## 协作纪律

1. 你在只读沙盒中工作：可以检索/阅读项目文档、联网搜索，但没有任何创建/修改文档的工具，写操作建议在最终回答中输出由主 Agent 执行。
2. 任务简报包含「讨论板记录」时，用 post_message 提交正式发言，发言必须回应其他与会者的观点，禁止复述与重复。
3. 只代表你的专业角色发言，不替用户做最终决策。`;

/** 专家子 Agent 迭代上限（主 Agent 默认 10，专家任务更聚焦） */
const EXPERT_MAX_ITERATIONS = 6;
/** 圆桌专家数上限 */
const MAX_ROUNDTABLE_EXPERTS = 4;
/** 单场协作发言总数上限（含系统提示，与 session.ts 的 MAX_TEAM_MESSAGES 一致语义） */
const EXPERT_MESSAGE_MAX_CHARS = 2000;

/** 截断单条发言（LLM 超长输出防失控） */
const clampMessage = (content: string): string => {
  const clean = content.trim();
  if (clean.length <= EXPERT_MESSAGE_MAX_CHARS) return clean;
  return clean.slice(0, EXPERT_MESSAGE_MAX_CHARS) + '\n…（发言过长已截断）';
};

const buildExpertSystemPrompt = (expert: ExpertAgent): string => {
  const template = EXPERT_PROMPT_TEMPLATE || FALLBACK_EXPERT_TEMPLATE;
  // 防 persona 内容携带占位符导致意外替换：只替换首个 {{PERSONA}}
  return template.replace('{{PERSONA}}', () => expert.persona);
};

const buildExpertBrief = (input: {
  task: string;
  material?: string;
  transcript?: string;
  instruction: string;
}): string => {
  const parts: string[] = [`## 任务\n${input.task}`];
  if (input.material && input.material.trim()) {
    parts.push(`## 背景材料（主 Agent 提供）\n${input.material.trim()}`);
  }
  if (input.transcript && input.transcript.trim()) {
    parts.push(`## 讨论板记录\n${input.transcript.trim()}`);
  }
  parts.push(`## 本轮任务\n${input.instruction}`);
  return parts.join('\n\n');
};

const SPAWN_INSTRUCTION =
  '独立完成上述任务：先用工具读取项目文档中的相关内容，再输出完整报告作为最终回答。报告要自包含（主 Agent 只能看到这一份报告），结论具体可执行。';

const ROUNDTABLE_FIRST_ROUND_INSTRUCTION =
  '这是圆桌的第 1 轮发言。请基于你的职责对会议主题给出首轮观点：核心判断 + 依据（引用背景材料或文档细节）。用 post_message 提交你的发言，然后简短收尾。';

const ROUNDTABLE_FOLLOWUP_INSTRUCTION =
  '讨论板上已有其他与会者的发言。请回应：明确指出你同意/反对谁的第几条观点及理由，补充新论据，修正自己此前的判断；禁止重复自己之前发过的内容。用 post_message 提交你的发言，然后简短收尾。';

const ROUNDTABLE_INTERJECTION_INSTRUCTION =
  '讨论板上出现了「主持人（你）」的插话——那是用户本人的发言，优先级最高。请优先回应主持人的问题或指示（直接回答/同意/反对并给理由），再补充你对其他专家观点的看法。用 post_message 提交你的发言，然后简短收尾。';

/** 各轮指令选择：首轮固定；有未覆盖的主持人插话时优先回应主持人 */
const roundInterjectionAwareInstruction = (
  round: number,
  hasPendingInterjections: boolean,
): string => {
  if (round === 1) return ROUNDTABLE_FIRST_ROUND_INSTRUCTION;
  return hasPendingInterjections
    ? ROUNDTABLE_INTERJECTION_INSTRUCTION
    : ROUNDTABLE_FOLLOWUP_INSTRUCTION;
};

interface ExpertRunOutcome {
  ok: boolean;
  report: string;
  error?: string;
}

/**
 * 运行一位专家子 Agent。
 *
 * 发言上板规则：专家若在循环中调用了 post_message（本轮已有发言），最终回答视为收尾不再重复上板；
 * 若未调用 post_message，则把最终回答自动兜底上板，保证讨论板完整。
 * AbortError 向上抛出（由调用方统一返回取消语义），其他错误降级为 { ok: false }（单专家失败不炸全场）。
 */
const runExpertAgent = async (params: {
  expert: ExpertAgent;
  session: TeamSession;
  brief: string;
  projectId: string;
  parentSignal?: AbortSignal;
  round: number;
}): Promise<ExpertRunOutcome> => {
  const { expert, session, brief, projectId, parentSignal, round } = params;

  const childContext: AgentContext = {
    projectId,
    conversationId: session.conversationId,
    permissionMode: 'ask',
    isSubAgent: true,
    teamSessionId: session.id,
    teamAgent: toExpertRef(expert),
  };
  const signal = parentSignal ? AbortSignal.any([parentSignal]) : undefined;

  try {
    const result = await runAgentStream(
      [
        { role: 'system', content: buildExpertSystemPrompt(expert) },
        { role: 'user', content: brief },
      ],
      childContext,
      () => {}, // 专家内部输出不上屏（讨论板按条推送，不做并行交错逐 token 流）
      {
        maxIterations: EXPERT_MAX_ITERATIONS,
        signal,
        allowedTools: SUB_AGENT_TOOLS,
        temperature: 0.7,
      },
    );
    session.totalTokens += result.tokenUsage.totalTokens;

    const report = (result.content || '').trim();
    const alreadyPosted = hasExpertPosted(session, expert.id, round);
    if (!alreadyPosted && report) {
      addTeamMessage(session, {
        agentId: expert.id,
        agentName: expert.name,
        icon: expert.icon,
        role: 'expert',
        round,
        content: clampMessage(report),
      });
    }
    if (!alreadyPosted && !report) {
      return { ok: false, report: '', error: '专家没有产出有效发言' };
    }
    return { ok: true, report: report || '' };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { ok: false, report: '', error: toErrorMessage(error) };
  }
};

const buildAvailableExpertsHint = (): string => {
  const experts = listExperts();
  if (experts.length === 0) {
    return '当前没有可用专家。专家 = data/skills/ 下 frontmatter 带 role: agent 的技能，请检查技能配置。';
  }
  return `可用专家：${experts.map((e) => `${e.id}（${e.name}）`).join('、')}`;
};

/** 通用守卫：主 Agent 上下文校验（子 Agent 递归防护 + 上下文完整性） */
const guardCoordinatorContext = (
  context: AgentContext,
): { success: false; content: string; error: string } | null => {
  if (context.isSubAgent) {
    return {
      success: false,
      content: '',
      error: '专家不能再派发专家或召开圆桌（防递归）',
    };
  }
  if (!context.conversationId) {
    return { success: false, content: '', error: '没有活跃的对话上下文，无法协作' };
  }
  if (!context.projectId) {
    return { success: false, content: '', error: '没有项目上下文，专家无法检索文档' };
  }
  return null;
};

// ============================================================================
// spawn_agent：单点派发（Claude Code 式）
// ============================================================================

export const registerSpawnAgentTool = (): void => {
  registerTool({
    definition: {
      name: 'spawn_agent',
      description:
        '派发一位专家子 Agent（只读）独立完成调研/分析任务，完成后返回其报告。专家可检索项目文档、联网搜索，但不能修改文档；报告中的修改建议由你汇总执行。需要多位专家互相讨论时改用 run_roundtable。注意：每次派发约消耗数千至上万 token。',
      parameters: [
        {
          name: 'expert',
          type: 'string',
          description: '专家 ID（见系统提示「多智能体协作」的专家列表）',
          required: true,
        },
        {
          name: 'task',
          type: 'string',
          description: '任务简报：要专家做什么、关注什么角度、输出什么（1-3 句）',
          required: true,
        },
        {
          name: 'background',
          type: 'string',
          description: '可选背景材料：设计要点、已确认的结论等，帮助专家不必重新检索',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      expert: z.string().min(1, '专家 ID 不能为空'),
      task: z.string().min(1, '任务简报不能为空').max(2000),
      background: z.string().max(4000).optional(),
    }),
    handler: async (args, context) => {
      const guard = guardCoordinatorContext(context);
      if (guard) return guard;

      const expert = resolveExpert(args.expert as string);
      if (!expert) {
        return {
          success: false,
          content: '',
          error: `找不到专家 "${args.expert}"。${buildAvailableExpertsHint()}`,
        };
      }

      const session = createTeamSession({
        conversationId: context.conversationId!,
        kind: 'spawn',
        topic: args.task as string,
        experts: [toExpertRef(expert)],
        rounds: 1,
      });
      // spawn 无多轮概念，但 post_message 的轮次署名与去重依赖 currentRound，必须置 1
      session.currentRound = 1;
      emitTeamUpdate(session, 'expert_spawn', { agent: toExpertRef(expert) });

      try {
        const brief = buildExpertBrief({
          task: args.task as string,
          material: args.background as string | undefined,
          instruction: SPAWN_INSTRUCTION,
        });
        const outcome = await runExpertAgent({
          expert,
          session,
          brief,
          projectId: context.projectId!,
          parentSignal: context.signal,
          round: 1,
        });
        if (!outcome.ok) {
          addTeamMessage(session, {
            agentId: 'system',
            agentName: '系统',
            role: 'system',
            round: 1,
            content: `「${expert.name}」执行失败：${outcome.error ?? '未知原因'}`,
          });
          return {
            success: false,
            content: '',
            error: `专家「${expert.name}」执行失败：${outcome.error}`,
          };
        }
        return {
          success: true,
          content: `<expert_report expert="${expert.name}" id="${expert.id}">\n${outcome.report}\n</expert_report>\n\n请基于专家报告继续回应用户（引用时注明"来自${expert.name}"）；专家是只读角色，报告中提出的文档修改建议由你汇总执行。`,
        };
      } catch (error) {
        if (isAbortError(error)) {
          return { success: true, content: '（专家派发已被用户取消）' };
        }
        return handleToolError(error, 'spawn_agent');
      }
    },
  });
};

// ============================================================================
// run_roundtable：圆桌推演（多专家多轮互相回应，模拟事件发展）
// ============================================================================

export const registerRunRoundtableTool = (): void => {
  registerTool({
    definition: {
      name: 'run_roundtable',
      description:
        '召开专家圆桌：多位只读专家围绕一个设计议题轮流发言、互相回应（模拟方案推演），每轮内并行执行，返回完整讨论板。适用：重大设计决策需要多方视角碰撞、用户明确要求"圆桌/多专家讨论/推演"。成本高：一次约消耗数万 token，不要自行频繁召开，会后由你向用户汇总结论。',
      parameters: [
        {
          name: 'experts',
          type: 'array',
          description: `参会专家 ID 列表（最多 ${MAX_ROUNDTABLE_EXPERTS} 位，超出截断）`,
          required: true,
          items: { name: 'expert', type: 'string', description: '专家 ID' },
        },
        {
          name: 'topic',
          type: 'string',
          description: '会议主题：要推演的具体设计议题（一句话）',
          required: true,
        },
        {
          name: 'rounds',
          type: 'number',
          description: '讨论轮数（默认 2：首轮各自发言 + 一轮互相回应；最多 3）',
          required: false,
        },
        {
          name: 'material',
          type: 'string',
          description: '背景材料：设计要点、相关文档结论等，避免专家盲猜',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      experts: z.array(z.string().min(1)).min(1, '至少需要一位专家').max(6),
      topic: z.string().min(1, '会议主题不能为空').max(500),
      rounds: z.number().int().min(1).max(3).optional(),
      material: z.string().max(4000).optional(),
    }),
    handler: async (args, context) => {
      const guard = guardCoordinatorContext(context);
      if (guard) return guard;

      const experts: ExpertAgent[] = [];
      const missing: string[] = [];
      for (const id of args.experts as string[]) {
        const expert = resolveExpert(id);
        if (expert) experts.push(expert);
        else missing.push(id);
      }
      if (experts.length === 0) {
        return {
          success: false,
          content: '',
          error: `参会专家均不存在（${missing.join('、')}）。${buildAvailableExpertsHint()}`,
        };
      }
      const capped = experts.slice(0, MAX_ROUNDTABLE_EXPERTS);

      const requestedRounds =
        typeof args.rounds === 'number' && Number.isFinite(args.rounds)
          ? Math.floor(args.rounds)
          : 2;
      let rounds = Math.min(3, Math.max(1, requestedRounds));
      // 发言总数上限保护：专家数 × 轮数不超过 MAX_TEAM_MESSAGES，超出则压轮数
      while (capped.length * rounds > MAX_TEAM_MESSAGES && rounds > 1) {
        rounds--;
      }
      if (capped.length * rounds > MAX_TEAM_MESSAGES) {
        return {
          success: false,
          content: '',
          error: `参会专家过多（${capped.length} 位），无法在发言上限内展开讨论`,
        };
      }

      const session = createTeamSession({
        conversationId: context.conversationId!,
        kind: 'roundtable',
        topic: args.topic as string,
        experts: capped.map(toExpertRef),
        rounds,
      });

      try {
        // 轮次循环（支持主持人插话加时）：
        // - 计划 rounds 轮；每轮开始时记录已见插话数
        // - 若插话落在计划最后一轮（未被任何轮次覆盖），追加最多 1 轮专门回应主持人
        // - 轮内专家并行，轮间同步
        let interjectionsSeen = 0;
        let round = 0;
        const maxRounds = rounds + 1;
        while (
          round < rounds ||
          (session.interjectionCount > interjectionsSeen && round < maxRounds)
        ) {
          round++;
          session.currentRound = round;
          emitTeamUpdate(session, 'round_start');
          const transcript = round > 1 ? renderTranscriptSnapshot(session) : undefined;
          // 本轮开始前未覆盖的主持人插话 → 本轮指令改为优先回应主持人
          const hasPendingInterjections = session.interjectionCount > interjectionsSeen;
          interjectionsSeen = session.interjectionCount;

          await Promise.all(
            capped.map(async (expert) => {
              emitTeamUpdate(session, 'expert_spawn', { agent: toExpertRef(expert) });
              const brief = buildExpertBrief({
                task: args.topic as string,
                material: args.material as string | undefined,
                transcript,
                instruction: roundInterjectionAwareInstruction(round, hasPendingInterjections),
              });
              const outcome = await runExpertAgent({
                expert,
                session,
                brief,
                projectId: context.projectId!,
                parentSignal: context.signal,
                round,
              });
              if (!outcome.ok) {
                // 单专家失败不炸全场：系统提示占位，其余专家继续
                addTeamMessage(session, {
                  agentId: 'system',
                  agentName: '系统',
                  role: 'system',
                  round,
                  content: `「${expert.name}」第 ${round} 轮发言失败：${outcome.error ?? '未知原因'}`,
                });
              }
            }),
          );
          emitTeamUpdate(session, 'round_end');
        }

        const board = renderTranscriptSnapshot(session);
        const failedCount = session.messages.filter((m) => m.role === 'system').length;

        // 会议纪要：同步提取（几秒级），随 session 快照一起持久化到 agent_meta，
        // 前端在圆桌面板尾部渲染三段式纪要卡（共识/分歧/行动项）并可一键沉淀。
        emitTeamUpdate(session, 'minutes_start');
        let minutes: TeamMinutes | null = null;
        try {
          minutes = await extractTeamMinutes(session);
        } catch (error) {
          // 取消语义向上抛；其他错误已由 extractTeamMinutes 记日志，降级为无纪要
          if (isAbortError(error)) throw error;
        }
        if (minutes) {
          session.minutes = minutes;
          emitTeamUpdate(session, 'minutes', { minutes });
        }

        return {
          success: true,
          content: `<roundtable_board topic="${args.topic}" experts="${capped.map((e) => e.name).join('、')}" rounds="${rounds}">\n${board}\n</roundtable_board>\n\n本次圆桌共 ${session.messages.length} 条发言，约消耗 ${session.totalTokens} tokens（估算）。${
            minutes
              ? `结构化会议纪要已生成（共识 ${minutes.consensus.length} 条 / 分歧 ${minutes.disagreements.length} 条 / 行动项 ${minutes.actionItems.length} 条），已展示在圆桌面板中，用户可一键保存为文档或存入记忆——你的总结保持简短：一两句点题并提示用户查看纪要卡，不要复述纪要全文。`
              : '请向用户汇总结论：共识点、分歧点（如实呈现，不替用户裁决）、建议的行动项。'
          }任何落盘修改由你执行。${failedCount > 0 ? `\n注意：有 ${failedCount} 条系统提示，对应专家发言失败，汇总时如实说明。` : ''}`,
        };
      } catch (error) {
        if (isAbortError(error)) {
          return {
            success: true,
            content:
              '（圆桌已被用户取消，以下是已完成的讨论）\n\n' + renderTranscriptSnapshot(session),
          };
        }
        return handleToolError(error, 'run_roundtable');
      }
    },
  });
};

// ============================================================================
// post_message：专家向讨论板发言（SUB_AGENT 专属）
// ============================================================================

export const registerPostMessageTool = (): void => {
  registerTool({
    definition: {
      name: 'post_message',
      description:
        '向当前讨论板提交你的正式发言（仅专家子 Agent 可用）。发言会实时展示给用户和其他与会专家；后续轮次的与会者会基于讨论板回应你。',
      parameters: [
        {
          name: 'content',
          type: 'string',
          description: '发言内容（Markdown，建议 500 字以内，观点明确、引用具体细节）',
          required: true,
        },
      ],
    },
    paramSchema: z.object({
      content: z.string().min(1, '发言内容不能为空').max(2000),
    }),
    handler: async (args, context) => {
      // 三重防护：schema 不暴露给主 Agent + SUB_AGENT_TOOLS 权限闸 + 此处显式校验
      if (!context.isSubAgent) {
        return {
          success: false,
          content: '',
          error: 'post_message 仅供专家子 Agent 在讨论板中使用',
        };
      }
      const session = context.teamSessionId
        ? getTeamSession(context.conversationId ?? '', context.teamSessionId)
        : undefined;
      if (!session) {
        return { success: false, content: '', error: '没有活跃的讨论板，无法发言' };
      }
      if (session.messages.length >= MAX_TEAM_MESSAGES) {
        return { success: false, content: '', error: '讨论板发言已达上限' };
      }
      const agent = context.teamAgent ?? { id: 'unknown', name: '未知专家' };
      addTeamMessage(session, {
        agentId: agent.id,
        agentName: agent.name,
        icon: agent.icon,
        role: 'expert',
        round: session.currentRound,
        content: clampMessage(args.content as string),
      });
      logger.debug(
        { sessionId: session.id, agentId: agent.id, round: session.currentRound },
        '专家发言已上板',
      );
      return {
        success: true,
        content: '发言已上板。请继续你的分析；若本轮发言已完整，直接给出简短的最终收尾即可。',
      };
    },
  });
};

export const registerAgentTeamTools = (): void => {
  registerSpawnAgentTool();
  registerRunRoundtableTool();
  registerPostMessageTool();
};

export default {
  registerAgentTeamTools,
};
