import { query, queryOne, run } from '../db/index.js';
import { logger } from '../utils/logger.js';

export interface Conversation {
  id: string;
  user_id: string;
  chat_id: string | null;
  project_id: string | null;
  state: string;
  state_data: string | null;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  created_at: string;
}

// 生成 ID
const generateId = (prefix: string): string => {
  return prefix + '_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
};

// 获取或创建会话
export const getOrCreateConversation = (
  userId: string,
  chatId: string | null = null
): Conversation => {
  let conv: Conversation | null;

  if (chatId) {
    conv = queryOne<Conversation>(
      'SELECT * FROM conversations WHERE user_id = ? AND chat_id = ? ORDER BY updated_at DESC LIMIT 1',
      [userId, chatId]
    );
  } else {
    conv = queryOne<Conversation>(
      'SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1',
      [userId]
    );
  }

  if (conv) return conv;

  // 创建新会话
  const id = generateId('conv');
  run(
    'INSERT INTO conversations (id, user_id, chat_id, state) VALUES (?, ?, ?, ?)',
    [id, userId, chatId, 'idle']
  );

  logger.info({ id, userId, chatId }, '会话已创建');
  return getConversationById(id)!;
};

// 根据 ID 获取会话
export const getConversationById = (id: string): Conversation | null => {
  return queryOne<Conversation>('SELECT * FROM conversations WHERE id = ?', [id]);
};

// 更新会话状态
export const updateConversationState = (
  id: string,
  state: string,
  stateData: Record<string, any> | null = null
): void => {
  run(
    'UPDATE conversations SET state = ?, state_data = ?, updated_at = datetime("now") WHERE id = ?',
    [state, stateData ? JSON.stringify(stateData) : null, id]
  );
};

// 设置会话的当前项目
export const setConversationProject = (id: string, projectId: string | null): void => {
  run(
    'UPDATE conversations SET project_id = ?, updated_at = datetime("now") WHERE id = ?',
    [projectId, id]
  );
};

// 获取会话消息历史
export const getConversationMessages = (
  conversationId: string,
  limit: number = 20
): Message[] => {
  return query<Message>(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?',
    [conversationId, limit]
  ).reverse();
};

// 添加消息
export const addMessage = (
  conversationId: string,
  role: string,
  content: string
): Message | null => {
  const id = generateId('msg');

  try {
    run(
      'INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, ?, ?)',
      [id, conversationId, role, content]
    );

    // 更新会话的更新时间
    run(
      'UPDATE conversations SET updated_at = datetime("now") WHERE id = ?',
      [conversationId]
    );

    return queryOne<Message>('SELECT * FROM messages WHERE id = ?', [id]);
  } catch (error) {
    logger.error({ error, conversationId }, '添加消息失败');
    return null;
  }
};

// 清空会话消息
export const clearConversation = (id: string): void => {
  run('DELETE FROM messages WHERE conversation_id = ?', [id]);
  run('UPDATE conversations SET state = ?, state_data = NULL WHERE id = ?', ['idle', id]);
  logger.info({ id }, '会话已清空');
};

// 群绑定项目管理
export interface ChatProjectBinding {
  chat_id: string;
  project_id: string;
  created_at: string;
}

// 获取群绑定的项目
export const getChatProjectBinding = (chatId: string): string | null => {
  const result = queryOne<{ project_id: string }>(
    'SELECT project_id FROM chat_bindings WHERE chat_id = ?',
    [chatId]
  );
  return result?.project_id || null;
};

// 绑定群到项目
export const bindChatToProject = (chatId: string, projectId: string): void => {
  run(
    'INSERT OR REPLACE INTO chat_bindings (chat_id, project_id) VALUES (?, ?)',
    [chatId, projectId]
  );
  logger.info({ chatId, projectId }, '群已绑定到项目');
};

// 解绑群
export const unbindChatProject = (chatId: string): void => {
  run('DELETE FROM chat_bindings WHERE chat_id = ?', [chatId]);
  logger.info({ chatId }, '群已解绑项目');
};

// 初始化 chat_bindings 表（已移到 db/index.ts，这里留空以防报错）
export const initChatBindingsTable = (): void => {
  // 表已在数据库初始化时创建
};

export default {
  getOrCreateConversation,
  getConversationById,
  updateConversationState,
  setConversationProject,
  getConversationMessages,
  addMessage,
  clearConversation,
  getChatProjectBinding,
  bindChatToProject,
  unbindChatProject,
  initChatBindingsTable,
};
