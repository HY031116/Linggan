import { LLMMessage } from '../../services/llm.js';
import { logger } from '../../utils/logger.js';
import {
  getOrCreateConversation,
  getOrCreateConversationById,
  createConversation as createConvService,
} from '../services/conversation.js';
import type { GuideState } from '../../agents/gdd-generator.js';
import {
  registerConvStateUpdater,
  getDefaultAttachedSkillIds,
  getConversationSkillIds,
} from '../../agents/skills/skill-registry.js';
import { clearTeamSessions } from '../../agents/team/session.js';

type GuideMode = 'none' | 'guide';
export type PermissionMode = 'ask' | 'edit';

export interface ConversationState {
  messages: LLMMessage[];
  guideState: GuideState | null;
  guideMode: GuideMode;
  templateId: string;
  conversationId: string;
  projectId: string | null;
  permissionMode: PermissionMode;
  attachedDocIds: string[];
  abortController: AbortController | null;
  lastCreatedDocId: string | null;
  lastUpdatedDocIds: string[];
  recentToolResults: Array<{
    toolName: string;
    docId?: string;
    skillId?: string;
    content: string;
    /** B4: 标记为 max_tokens 截断未执行的结果，chat-context.ts 据此跳过下轮注入 */
    truncatedByMaxTokens?: boolean;
  }>;
  /** 对话级挂接的 skill ID 列表 */
  activeSkillIds: string[];
}

const conversations: Map<string, ConversationState> = new Map();

// 注册 skill 挂接变更回调，同步更新内存状态
registerConvStateUpdater((conversationId, skillIds) => {
  const state = conversations.get(conversationId);
  if (state) {
    state.activeSkillIds = skillIds;
    logger.debug({ conversationId, skillIds }, '对话内存状态 activeSkillIds 已同步');
  }
});

export const removeConversationState = (conversationId: string): void => {
  const state = conversations.get(conversationId);
  if (state) {
    if (state.abortController) {
      state.abortController.abort();
    }
    conversations.delete(conversationId);
    // 同步清理多智能体协作 session（abort 已通过父 signal 级联终止子 Agent）
    clearTeamSessions(conversationId);
    logger.info({ conversationId }, '已清理对话内存状态');
  }
};

export const removeProjectConversationStates = (projectId: string): void => {
  const toRemove: string[] = [];
  for (const [id, state] of conversations) {
    if (state.projectId === projectId) {
      if (state.abortController) {
        state.abortController.abort();
      }
      toRemove.push(id);
    }
  }
  for (const id of toRemove) {
    conversations.delete(id);
    clearTeamSessions(id);
  }
  if (toRemove.length > 0) {
    logger.info({ projectId, count: toRemove.length }, '已清理项目下所有对话内存状态');
  }
};

export const getOrCreateConvState = (
  conversationId: string | null | undefined,
  projectId: string | null,
  systemPrompt: LLMMessage,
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

  // 恢复已有对话时以 DB 挂接集为准（跨重启保留用户手动挂接的技能）；
  // 无挂接记录时播种默认挂接集，保持新建对话的初始挂接语义
  const mountedSkillIds = getConversationSkillIds(convData.conversation.id);

  const state: ConversationState = {
    messages: convData.messages.length > 0 ? [systemPrompt, ...convData.messages] : [systemPrompt],
    guideState: null,
    guideMode: 'none',
    templateId: 'mini',
    conversationId: convData.conversation.id,
    projectId: convData.conversation.project_id || null,
    permissionMode: 'edit',
    attachedDocIds: [],
    abortController: null,
    lastCreatedDocId: null,
    lastUpdatedDocIds: [],
    recentToolResults: [],
    activeSkillIds: mountedSkillIds.length > 0 ? mountedSkillIds : getDefaultAttachedSkillIds(),
  };
  conversations.set(convData.conversation.id, state);
  return state;
};

export const createNewConvState = (
  projectId: string | null,
  systemPrompt: LLMMessage,
): ConversationState => {
  const conv = createConvService(projectId, '新对话');
  const state: ConversationState = {
    messages: [systemPrompt],
    guideState: null,
    guideMode: 'none',
    templateId: 'mini',
    conversationId: conv.id,
    projectId,
    permissionMode: 'edit',
    attachedDocIds: [],
    abortController: null,
    lastCreatedDocId: null,
    lastUpdatedDocIds: [],
    recentToolResults: [],
    activeSkillIds: getDefaultAttachedSkillIds(),
  };
  conversations.set(conv.id, state);
  return state;
};
