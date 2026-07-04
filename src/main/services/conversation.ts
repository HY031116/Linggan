import crypto from 'crypto';
import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { LLMMessage } from '../../services/llm.js';

export interface Conversation {
  id: string;
  project_id: string | null;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  created_at: string;
  token_count: number;
}

const generateId = (prefix: string): string => {
  return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
};

export const getOrCreateConversation = (projectId: string | null): { conversation: Conversation; messages: LLMMessage[] } => {
  let conversation: Conversation | null = null;

  if (projectId) {
    conversation = queryOne<Conversation>(
      'SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1',
      [projectId]
    );
  }

  if (!conversation) {
    const id = generateId('conv');
    try {
      run(
        'INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)',
        [id, projectId, '新对话']
      );
      conversation = queryOne<Conversation>('SELECT * FROM conversations WHERE id = ?', [id]);
      logger.info({ id, projectId }, '对话已创建');
    } catch (error) {
      logger.error({ error, projectId }, '创建对话失败');
      throw error;
    }
  }

  const messages = getMessagesByConversationId(conversation!.id);
  return { conversation: conversation!, messages };
};

export const getMessagesByConversationId = (conversationId: string): LLMMessage[] => {
  const rows = query<Message>(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC',
    [conversationId]
  );
  return rows.map((r) => ({
    role: r.role as LLMMessage['role'],
    content: r.content,
  }));
};

export const addMessage = (
  conversationId: string,
  role: string,
  content: string,
  tokenCount: number = 0
): void => {
  const id = generateId('msg');
  try {
    run(
      'INSERT INTO messages (id, conversation_id, role, content, token_count) VALUES (?, ?, ?, ?, ?)',
      [id, conversationId, role, content, tokenCount]
    );
    run(
      'UPDATE conversations SET updated_at = datetime("now") WHERE id = ?',
      [conversationId]
    );
  } catch (error) {
    logger.error({ error, conversationId }, '添加消息失败');
    throw error;
  }
};

export const clearConversation = (projectId: string | null): boolean => {
  try {
    let conversation: Conversation | null = null;
    if (projectId === null) {
      conversation = queryOne<Conversation>(
        'SELECT * FROM conversations WHERE project_id IS NULL ORDER BY updated_at DESC LIMIT 1'
      );
    } else {
      conversation = queryOne<Conversation>(
        'SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1',
        [projectId]
      );
    }
    if (conversation) {
      run('DELETE FROM messages WHERE conversation_id = ?', [conversation.id]);
      run('DELETE FROM conversations WHERE id = ?', [conversation.id]);
      logger.info({ conversationId: conversation.id }, '对话已清空');
    }
    return true;
  } catch (error) {
    logger.error({ error, projectId }, '清空对话失败');
    return false;
  }
};

export default {
  getOrCreateConversation,
  getMessagesByConversationId,
  addMessage,
  clearConversation,
};
