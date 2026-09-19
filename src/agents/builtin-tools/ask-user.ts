/**
 * ask_user：主 Agent 向用户提问的交互工具（对标 Claude Code AskUserQuestion / Codex 交互确认）
 *
 * 设计：
 * - 主 Agent 在需求模糊 / 多方案抉择 / 影响后续走向的关键分叉处调用，暂停 ReAct 循环等用户回答
 * - 渲染进程收到 chat:ask-user 事件后，在当前流式消息里渲染问题卡片（选项按钮 + 自由输入），
 *   用户回答经 chat:answer-ask-user IPC resolve 等待中的 promise，工具结果回喂给 Agent 继续
 * - 仅主 Agent 可用（不进 SUB_AGENT_TOOLS）：专家是只读角色，调研结论应回报主 Agent，
 *   由主 Agent 决定是否向用户提问，避免多专家并发抢提问通道
 * - executionMode sequential：提问阻塞等待用户，绝不能与其他工具并行
 * - 取消级联：AbortSignal 触发（用户停止 / 新消息打断）时立即以"未回答"收口，不悬挂
 *
 * 等待策略：不设超时（对标 Claude Code）——用户可能离开很久，回来继续即可；
 * 用户随时可以点"停止生成"或发送新消息打断，abort 收口保证不悬挂。
 */
import { z } from 'zod';
import { generateId } from '../../main/services/id.js';
import { registerTool, type AgentContext } from '../tools.js';
import { logger } from '../../utils/logger.js';

/** 用户回答载荷（渲染进程经 chat:answer-ask-user 传回） */
export interface AskUserAnswer {
  questionId: string;
  /** 用户最终回答文本（选中选项的文本或自由输入，或两者拼接） */
  answer: string;
  /** 用户点选的选项原文（自由输入时为空） */
  selectedOption?: string;
  /** 用户显式跳过/关闭了问题卡片 */
  skipped?: boolean;
}

/** IPC 回传的完整载荷：附带会话上下文用于匹配校验 */
export interface AskUserAnswerPayload extends AskUserAnswer {
  projectId?: string | null;
  conversationId?: string;
  requestId?: string;
}

interface PendingAskUser {
  questionId: string;
  projectId: string | null;
  conversationId: string | undefined;
  requestId: string | undefined;
  question: string;
  options: string[];
  resolve: (answer: AskUserAnswer) => void;
}

/** 进行中的提问（key = questionId）。同一对话内工具串行执行，最多一个活跃提问。 */
const pendingAsks = new Map<string, PendingAskUser>();

export const ANSWER_EVENT_CHANNEL = 'chat:ask-user';

/**
 * 推送事件到渲染进程；窗口未就绪时安全跳过。
 * 与 team/session.ts 的 emitToRenderer 同一模式：动态 import main 模块 getter 避免循环依赖，
 * 缓存 import promise 防止并发模块加载竞态。
 */
let mainModulePromise: Promise<typeof import('../../main/main.js')> | null = null;
const emitToRenderer = (channel: string, payload: unknown): void => {
  if (!mainModulePromise) {
    mainModulePromise = import('../../main/main.js');
    mainModulePromise.catch(() => {
      mainModulePromise = null;
    });
  }
  void mainModulePromise
    .then(({ getMainWebContents }) => {
      const wc = getMainWebContents();
      if (!wc || wc.isDestroyed()) return;
      wc.send(channel, payload);
    })
    .catch((e) => logger.warn({ error: e, channel }, '推送 ask-user 事件到渲染进程失败'));
};

/** 活跃提问数量（测试与诊断用） */
export const pendingAskUserCount = (): number => pendingAsks.size;

/**
 * IPC 回填用户回答：按 questionId 定位等待中的提问并 resolve。
 * 校验会话上下文匹配（projectId / conversationId / requestId），防止跨对话/跨生成的回答注入。
 * @returns 是否成功匹配到等待中的提问
 */
export const resolveAskUser = (payload: AskUserAnswerPayload): boolean => {
  const pending = pendingAsks.get(payload.questionId);
  if (!pending) return false;
  if (
    (payload.projectId ?? null) !== (pending.projectId ?? null) ||
    (payload.conversationId ?? undefined) !== (pending.conversationId ?? undefined) ||
    (pending.requestId && payload.requestId !== pending.requestId)
  ) {
    logger.warn(
      { questionId: payload.questionId, pendingRequestId: pending.requestId },
      'ask_user：回答的会话上下文不匹配，已拒绝',
    );
    return false;
  }
  pendingAsks.delete(payload.questionId);
  pending.resolve({
    questionId: payload.questionId,
    answer: payload.answer,
    selectedOption: payload.selectedOption,
    skipped: payload.skipped,
  });
  return true;
};

/** abort / 取消时收口所有等待中的提问（按上下文过滤，只收口当前生成的提问） */
export const cancelPendingAskUsers = (context: Pick<AgentContext, 'requestId'>): number => {
  let cancelled = 0;
  for (const [questionId, pending] of pendingAsks.entries()) {
    if (context.requestId && pending.requestId !== context.requestId) continue;
    pendingAsks.delete(questionId);
    pending.resolve({ questionId, answer: '', skipped: true });
    cancelled += 1;
  }
  return cancelled;
};

/** 渲染用户回答为工具结果（Agent 必读通道） */
export const formatUserAnswer = (question: string, answer: AskUserAnswer): string => {
  if (answer.skipped && !answer.answer) {
    return `<user_answer status="skipped">用户没有回答这个问题（可能已停止生成）。不要臆测用户的偏好，按当前最合理的默认方案继续，并在最终回复中说明你的假设。</user_answer>`;
  }
  const parts: string[] = [];
  if (answer.selectedOption) parts.push(`选择了选项「${answer.selectedOption}」`);
  if (answer.answer && answer.answer !== answer.selectedOption)
    parts.push(`补充：${answer.answer}`);
  const body = parts.join('；') || '（空回答）';
  return `<user_answer status="answered" question="${question.replace(/"/g, "'")}">用户回答：${body}</user_answer>`;
};

/**
 * 通用交互等待：弹出确认/问答卡片并阻塞等待用户回答。
 * ask_user 工具与 delete_document 等危险操作二次确认共用此通道。
 * - 渲染卡片由 chat:ask-user 事件承载（同一套选项 + 自由输入 UI）；
 * - AbortSignal 触发（停止生成/新消息打断）时以 skipped 收口，绝不悬挂；
 * - 不做超时：用户离开后回来仍可回答。
 */
export const requestAskUserReply = async (
  context: Pick<AgentContext, 'projectId' | 'conversationId' | 'requestId' | 'signal'>,
  question: string,
  requestOptions: { options?: string[] } = {},
): Promise<AskUserAnswer> => {
  const options = requestOptions.options ?? [];
  const questionId = generateId('ask');

  return new Promise<AskUserAnswer>((resolve) => {
    const pending: PendingAskUser = {
      questionId,
      projectId: context.projectId ?? null,
      conversationId: context.conversationId,
      requestId: context.requestId,
      question,
      options,
      resolve,
    };
    pendingAsks.set(questionId, pending);

    // 取消级联：用户停止生成 / 发送新消息打断 → 立即收口，不悬挂。
    const onAbort = () => {
      if (pendingAsks.delete(questionId)) {
        resolve({ questionId, answer: '', skipped: true });
      }
    };
    if (context.signal) {
      if (context.signal.aborted) {
        pendingAsks.delete(questionId);
        resolve({ questionId, answer: '', skipped: true });
        return;
      }
      context.signal.addEventListener('abort', onAbort, { once: true });
    }

    emitToRenderer(ANSWER_EVENT_CHANNEL, {
      projectId: context.projectId,
      conversationId: context.conversationId,
      requestId: context.requestId,
      questionId,
      question,
      options,
    });
    logger.info({ questionId, conversationId: context.conversationId }, 'ask_user：等待用户回答');
  });
};

export const registerAskUserTool = (): void => {
  registerTool({
    definition: {
      name: 'ask_user',
      description:
        '向用户提问并等待回答（交互式卡片：选项按钮 + 自由输入）。适用：需求模糊需要澄清、存在多种合理方案需要用户拍板、后续走向依赖用户偏好（如风格/范围/优先级二选一）。规则：一次只问一个问题；问题要具体且给出你的推荐；能通过读文档/项目上下文推断的信息不要问。不要用于礼节性确认（"可以开始吗"），不要连环追问。用户回答会作为本工具结果返回。',
      parameters: [
        {
          name: 'question',
          type: 'string',
          description: '要问用户的问题（具体、自包含，避免"上面那个"之类的指代）',
          required: true,
        },
        {
          name: 'options',
          type: 'array',
          description:
            '可选的候选项（2-6 个，每项一句话）。用户可以点选其中一项，也可以自由输入。信息适合有限枚举时提供，开放性问题可不传',
          required: false,
          items: { name: 'option', type: 'string', description: '候选项文本' },
        },
      ],
    },
    paramSchema: z.object({
      question: z.string().min(1, '问题不能为空').max(1000),
      options: z.array(z.string().min(1).max(200)).min(2).max(6).optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      if (context.isSubAgent === true) {
        return {
          success: false,
          content: '',
          error: '专家（只读）不能向用户提问，请把你的问题写进报告，由主 Agent 决定是否追问用户',
        };
      }

      const question = args.question as string;
      const options = (args.options as string[] | undefined) ?? [];
      const answer = await requestAskUserReply(context, question, { options });

      return {
        success: true,
        content: formatUserAnswer(question, answer),
      };
    },
  });
};
