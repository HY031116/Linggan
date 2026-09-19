import { LLMMessage, estimateMessagesTokens } from '../../services/llm.js';
import { addMessage as persistMessage, deleteLastMessage } from '../services/conversation.js';
import type { ConversationState } from './conversation-state.js';

// ============================================================================
// Types
// ============================================================================

export type DoneType = 'text' | 'gdd_generated' | 'doc_created' | 'doc_updated';

export interface GenerationEventIdentity {
  projectId: string | null;
  conversationId: string | null;
  requestId: string;
}

export interface IpcEventSender {
  readonly generationIdentity?: GenerationEventIdentity;
  send: (channel: string, payload: unknown) => void;
}

export const createGenerationEventSender = (
  sender: IpcEventSender,
  identity: GenerationEventIdentity,
): IpcEventSender => ({
  generationIdentity: identity,
  send: (channel, payload) => {
    const eventPayload =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : { payload };
    sender.send(channel, { ...eventPayload, ...identity });
  },
});

export interface RespondPayload {
  content: string;
  type: DoneType;
  projectId: string | null;
  conversationId?: string | null;
  requestId?: string;
  conversationTitle?: string;
  documentId?: string | null;
  createdDocId?: string;
  createdDocIds?: string[];
  updatedDocIds?: string[];
  toolCalls?: number;
  usedTools?: string[];
  isNewConversation?: boolean;
  truncated?: boolean;
  projectUpdated?: boolean;
  /** 累计 token 统计（跨所有 LLM 调用），流式场景为估算值 */
  tokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    contextWindow: number;
    estimated: boolean;
  };
}

export interface DispatchCtx {
  message: string;
  projectId: string | null;
  conversationId: string | null;
  documentId: string | null | undefined;
  /** 本条消息附带的项目图片相对路径（v1 最多 4 张，单条消息级附件，不长期挂接）。 */
  imagePaths?: string[];
  conv: ConversationState;
  sender: IpcEventSender;
  signal: AbortSignal;
  requestId: string;
}

export type DispatchResult =
  { success: true } | { success: false; error: string; type: 'error'; code?: string };

export type CommandHandler = (ctx: DispatchCtx) => Promise<DispatchResult>;

// ============================================================================
// Unified response outlets
// ============================================================================

export const respond = (
  sender: IpcEventSender,
  payload: RespondPayload,
): { success: true; data: RespondPayload } => {
  const response = {
    toolCalls: 0,
    ...payload,
    ...(sender.generationIdentity ?? {}),
  };
  sender.send('chat:stream-done', response);
  return { success: true, data: response };
};

export const respondError = (
  sender: IpcEventSender,
  error: string,
  code?: string,
): { success: false; error: string; type: 'error'; code?: string } => {
  sender.send('chat:stream-error', { error, ...(code ? { code } : {}) });
  return { success: false, error, type: 'error', ...(code ? { code } : {}) };
};

// ============================================================================
// Message helpers
// ============================================================================

export const addMessage = (
  conv: ConversationState,
  role: LLMMessage['role'],
  content: string,
  options?: {
    toolCalls?: LLMMessage['tool_calls'];
    toolCallId?: string;
    /** 多智能体协作 transcript JSON（agent_meta 列），仅供前端历史回放，不进 LLM 上下文 */
    agentMeta?: string;
  },
) => {
  const msg: LLMMessage = { role, content };
  if (options?.toolCalls) msg.tool_calls = options.toolCalls;
  if (options?.toolCallId) msg.tool_call_id = options.toolCallId;
  conv.messages.push(msg);
  // token_count 纳入 tool_calls / tool_call_id 的开销，与截断逻辑的估算保持一致
  const tokenCount = estimateMessagesTokens([msg]);
  msg.sourceId = persistMessage(
    conv.conversationId,
    role,
    content,
    tokenCount,
    options?.toolCalls,
    options?.toolCallId,
    options?.agentMeta,
  );
  return msg.sourceId;
};

export const removeLastUserMessage = (conv: ConversationState) => {
  if (conv.messages[conv.messages.length - 1]?.role === 'user') {
    conv.messages.pop();
    deleteLastMessage(conv.conversationId, 'user');
  }
};

/**
 * 清理 conv.messages 末尾未配对的 tool 消息链。
 * 当 Agent 中断/失败时，可能残留 assistant(tool_calls) 但无对应 tool 结果，
 * OpenAI 兼容协议要求每个 tool_call_id 必须有配对的 tool 消息，否则下一轮 API 会 400。
 * 此函数从末尾回溯，删除孤立的 assistant tool_calls 与 tool 消息。
 */
export const trimOrphanToolMessages = (conv: ConversationState): void => {
  while (conv.messages.length > 0) {
    const last = conv.messages[conv.messages.length - 1];

    // 末尾是 tool 消息：检查配对的 assistant tool_calls 是否所有 tool_call_id 都有结果
    if (last.role === 'tool' && last.tool_call_id) {
      // 向前查找最近的 assistant tool_calls
      let pairedAssistantIdx = -1;
      for (let i = conv.messages.length - 2; i >= 0; i--) {
        const m = conv.messages[i];
        if (m.role === 'assistant' && m.tool_calls) {
          pairedAssistantIdx = i;
          break;
        }
      }

      // 无配对 assistant → 孤儿 tool 消息，删除
      if (pairedAssistantIdx < 0) {
        deleteLastMessage(conv.conversationId);
        conv.messages.pop();
        continue;
      }

      // 有配对 assistant：检查该 assistant 的所有 tool_call_id 是否都有配对 tool 消息
      const assistantMsg = conv.messages[pairedAssistantIdx];
      const expectedIds = new Set(assistantMsg.tool_calls!.map((tc) => tc.id));
      const pairedIds = new Set<string>();
      for (let i = pairedAssistantIdx + 1; i < conv.messages.length; i++) {
        const m = conv.messages[i];
        if (m.role === 'tool' && m.tool_call_id) {
          pairedIds.add(m.tool_call_id);
        }
      }
      const allPaired = Array.from(expectedIds).every((id) => pairedIds.has(id));
      if (!allPaired) {
        // 该 assistant 有未配对的 tool_call_id，删除末尾 tool 消息，继续回溯
        deleteLastMessage(conv.conversationId);
        conv.messages.pop();
        continue;
      }
      // 配对完整，停止清理
      break;
    }

    // 末尾是 assistant 且带 tool_calls：检查所有 tool_call_id 是否都有配对的 tool 消息
    if (last.role === 'assistant' && last.tool_calls && last.tool_calls.length > 0) {
      const expectedIds = new Set(last.tool_calls.map((tc) => tc.id));
      // 在 last 之后的消息中查找配对的 tool 消息（assistant tool_calls 后面应该跟着 tool 结果）
      const pairedIds = new Set<string>();
      for (let i = conv.messages.length - 2; i >= 0; i--) {
        const m = conv.messages[i];
        if (m.role === 'tool' && m.tool_call_id) {
          pairedIds.add(m.tool_call_id);
        }
        if (m.role === 'assistant') break; // 遇到上一条 assistant 停止
      }
      const allPaired = Array.from(expectedIds).every((id) => pairedIds.has(id));
      if (!allPaired) {
        // 孤立 assistant tool_calls（有 tool_call_id 缺少配对 tool 结果），删除
        deleteLastMessage(conv.conversationId);
        conv.messages.pop();
        continue;
      }
      // 配对完整，停止清理
      break;
    }

    // 末尾是普通消息，停止清理
    break;
  }
};
