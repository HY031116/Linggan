import { LLMMessage } from '../../services/llm.js';
import { logger } from '../../utils/logger.js';
import {
  getOrCreateConversation,
  getOrCreateConversationById,
  createConversation as createConvService,
} from '../services/conversation.js';

type GuideMode = 'none' | 'guide';
export type PermissionMode = 'ask' | 'edit';

export interface ConversationState {
  messages: LLMMessage[];
  guideState: any | null;
  guideMode: GuideMode;
  templateId: string;
  conversationId: string;
  permissionMode: PermissionMode;
  attachedDocIds: string[];
  abortController: AbortController | null;
  lastCreatedDocId: string | null;
  lastUpdatedDocIds: string[];
}

const conversations: Map<string, ConversationState> = new Map();

export const getConversationStateMap = (): Map<string, ConversationState> => conversations;

export const removeConversationState = (conversationId: string): void => {
  const state = conversations.get(conversationId);
  if (state) {
    if (state.abortController) {
      state.abortController.abort();
    }
    conversations.delete(conversationId);
    logger.info({ conversationId }, '已清理对话内存状态');
  }
};

export const getOrCreateConvState = (
  conversationId: string | null | undefined,
  projectId: string | null,
  systemPrompt: LLMMessage
): ConversationState => {
  if (conversationId && conversations.has(conversationId)) {
    return conversations.get(conversationId)!;
  }

  let convData;
  if (conversationId) {
    convData = getOrCreateConversationById(conversationId, projectId);
  } else {
    convData = getOrCreateConversation(projectId);
  }

  const existing = conversations.get(convData.conversation.id);
  if (existing) {
    return existing;
  }

  const state: ConversationState = {
    messages: convData.messages.length > 0
      ? [systemPrompt, ...convData.messages]
      : [systemPrompt],
    guideState: null,
    guideMode: 'none',
    templateId: 'mini',
    conversationId: convData.conversation.id,
    permissionMode: 'ask',
    attachedDocIds: [],
    abortController: null,
    lastCreatedDocId: null,
    lastUpdatedDocIds: [],
  };
  conversations.set(convData.conversation.id, state);
  return state;
};

export const createNewConvState = (projectId: string | null, systemPrompt: LLMMessage): ConversationState => {
  const conv = createConvService(projectId, '新对话');
  const state: ConversationState = {
    messages: [systemPrompt],
    guideState: null,
    guideMode: 'none',
    templateId: 'mini',
    conversationId: conv.id,
    permissionMode: 'ask',
    attachedDocIds: [],
    abortController: null,
    lastCreatedDocId: null,
    lastUpdatedDocIds: [],
  };
  conversations.set(conv.id, state);
  return state;
};
