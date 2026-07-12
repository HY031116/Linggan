import type { WebContents } from 'electron';
import { LLMMessage } from '../../services/llm.js';
import { addMessage as persistMessage, deleteLastMessage } from '../services/conversation.js';
import type { ConversationState } from './conversation-state.js';

// ============================================================================
// Types
// ============================================================================

export type DoneType = 'text' | 'gdd_generated' | 'doc_created' | 'doc_updated';

export interface RespondPayload {
  content: string;
  type: DoneType;
  projectId: string | null;
  conversationId?: string;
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
}

export interface DispatchCtx {
  message: string;
  projectId: string | null;
  conversationId: string | null;
  documentId: string | null | undefined;
  conv: ConversationState;
  sender: WebContents;
  signal: AbortSignal;
}

export type DispatchResult = { success: true } | { success: false; error: string; type: 'error' };

export type CommandHandler = (ctx: DispatchCtx) => Promise<DispatchResult>;

// ============================================================================
// Unified response outlets
// ============================================================================

export const respond = (
  sender: WebContents,
  payload: RespondPayload,
): { success: true; data: RespondPayload } => {
  sender.send('chat:stream-done', {
    toolCalls: 0,
    ...payload,
  });
  return { success: true, data: { toolCalls: 0, ...payload } };
};

export const respondError = (
  sender: WebContents,
  error: string,
): { success: false; error: string; type: 'error' } => {
  sender.send('chat:stream-error', { error });
  return { success: false, error, type: 'error' };
};

// ============================================================================
// Message helpers
// ============================================================================

export const addMessage = (conv: ConversationState, role: LLMMessage['role'], content: string) => {
  conv.messages.push({ role, content });
  persistMessage(conv.conversationId, role, content);
};

export const removeLastUserMessage = (conv: ConversationState) => {
  if (conv.messages[conv.messages.length - 1]?.role === 'user') {
    conv.messages.pop();
    deleteLastMessage(conv.conversationId, 'user');
  }
};
