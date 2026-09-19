import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { LLMMessage } from '../../services/llm.js';
import { generateId } from './id.js';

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
  tool_calls?: string | null;
  tool_call_id?: string | null;
  agent_meta?: string | null;
}

export interface MessageAttachmentRow {
  id: string;
  message_id: string;
  conversation_id: string;
  project_id: string | null;
  kind: 'image';
  path: string;
  media_type: 'image/png' | 'image/jpeg' | 'image/webp';
  size_bytes: number;
  created_at: string;
}

export const listConversations = (projectId: string | null): Conversation[] => {
  if (projectId === null) {
    return query<Conversation>(
      'SELECT * FROM conversations WHERE project_id IS NULL ORDER BY updated_at DESC',
    );
  }
  return query<Conversation>(
    'SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC',
    [projectId],
  );
};

export const getConversationById = (id: string): Conversation | null => {
  return queryOne<Conversation>('SELECT * FROM conversations WHERE id = ?', [id]);
};

export const createConversation = (
  projectId: string | null,
  title: string = '新对话',
): Conversation => {
  const id = generateId('conv');
  run('INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)', [id, projectId, title]);
  const conv = queryOne<Conversation>('SELECT * FROM conversations WHERE id = ?', [id]);
  if (!conv) throw new Error('创建对话失败');
  logger.info({ id, projectId, title }, '对话已创建');
  return conv;
};

export const renameConversation = (id: string, title: string): boolean => {
  try {
    run('UPDATE conversations SET title = ?, updated_at = datetime("now") WHERE id = ?', [
      title,
      id,
    ]);
    return true;
  } catch {
    return false;
  }
};

export const deleteConversation = (id: string): boolean => {
  try {
    run('DELETE FROM messages WHERE conversation_id = ?', [id]);
    run('DELETE FROM conversations WHERE id = ?', [id]);
    return true;
  } catch {
    return false;
  }
};

export const getOrCreateConversation = (
  projectId: string | null,
): { conversation: Conversation; messages: LLMMessage[] } => {
  let conversation: Conversation | null = null;

  if (projectId) {
    conversation = queryOne<Conversation>(
      'SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1',
      [projectId],
    );
  } else {
    conversation = queryOne<Conversation>(
      'SELECT * FROM conversations WHERE project_id IS NULL ORDER BY updated_at DESC LIMIT 1',
    );
  }

  if (!conversation) {
    conversation = createConversation(projectId);
  }

  const messages = getMessagesByConversationId(conversation.id);
  return { conversation, messages };
};

export const getOrCreateConversationById = (
  conversationId: string,
  projectId: string | null,
): { conversation: Conversation; messages: LLMMessage[] } => {
  const conv = getConversationById(conversationId);
  if (!conv) {
    return getOrCreateConversation(projectId);
  }
  const messages = getMessagesByConversationId(conv.id);
  return { conversation: conv, messages };
};

export const getMessageAttachmentsByConversation = (
  conversationId: string,
): Map<string, NonNullable<LLMMessage['attachments']>> => {
  const rows = query<MessageAttachmentRow>(
    'SELECT * FROM message_attachments WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    [conversationId],
  );
  const map = new Map<string, NonNullable<LLMMessage['attachments']>>();
  for (const row of rows) {
    const list = map.get(row.message_id) ?? [];
    list.push({
      id: row.id,
      kind: 'image',
      path: row.path,
      mediaType: row.media_type,
      sizeBytes: row.size_bytes,
      createdAt: row.created_at,
    });
    map.set(row.message_id, list);
  }
  return map;
};

export const getMessagesByConversationId = (conversationId: string): LLMMessage[] => {
  const rows = query<Message>(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    [conversationId],
  );
  const attachmentsByMessage = getMessageAttachmentsByConversation(conversationId);
  return rows.map((r) => {
    const msg: LLMMessage = {
      sourceId: r.id,
      role: r.role as LLMMessage['role'],
      content: r.content,
    };
    const attachments = attachmentsByMessage.get(r.id);
    if (attachments?.length) msg.attachments = attachments;
    if (r.tool_calls) {
      try {
        msg.tool_calls = JSON.parse(r.tool_calls) as NonNullable<LLMMessage['tool_calls']>;
      } catch {
        // 损坏的 JSON 跳过，避免单条消息导致整个对话不可用
      }
    }
    if (r.tool_call_id) {
      msg.tool_call_id = r.tool_call_id;
    }
    return msg;
  });
};

export interface PersistImageAttachmentInput {
  path: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  sizeBytes: number;
}

/** 关联消息与项目图片资产；base64 不入库，仅保存相对路径和元数据。 */
export const addMessageImageAttachments = (
  messageId: string,
  conversationId: string,
  projectId: string | null,
  images: PersistImageAttachmentInput[],
): void => {
  for (const image of images) {
    const id = generateId('att');
    run(
      `INSERT INTO message_attachments
        (id, message_id, conversation_id, project_id, kind, path, media_type, size_bytes)
       VALUES (?, ?, ?, ?, 'image', ?, ?, ?)`,
      [id, messageId, conversationId, projectId, image.path, image.mediaType, image.sizeBytes],
    );
  }
};

export const addMessage = (
  conversationId: string,
  role: string,
  content: string,
  tokenCount: number = 0,
  toolCalls?: LLMMessage['tool_calls'],
  toolCallId?: string,
  agentMeta?: string,
): string => {
  const id = generateId('msg');
  try {
    const toolCallsJson = toolCalls ? JSON.stringify(toolCalls) : null;
    run(
      'INSERT INTO messages (id, conversation_id, role, content, token_count, tool_calls, tool_call_id, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        conversationId,
        role,
        content,
        tokenCount,
        toolCallsJson,
        toolCallId ?? null,
        agentMeta ?? null,
      ],
    );
    if (role === 'user') {
      const convs = query<{ id: string; title: string }>(
        'SELECT id, title FROM conversations WHERE id = ?',
        [conversationId],
      );
      if (convs.length > 0 && (convs[0].title === '新对话' || !convs[0].title)) {
        const msgCount = query<{ cnt: number }>(
          'SELECT COUNT(*) as cnt FROM messages WHERE conversation_id = ? AND role = ?',
          [conversationId, 'user'],
        );
        if (msgCount[0].cnt <= 1) {
          let title = content.trim().replace(/\s+/g, ' ');
          if (title.length > 20) title = title.substring(0, 20) + '…';
          if (title) {
            run('UPDATE conversations SET title = ?, updated_at = datetime("now") WHERE id = ?', [
              title,
              conversationId,
            ]);
          }
        }
      }
    }
    run('UPDATE conversations SET updated_at = datetime("now") WHERE id = ?', [conversationId]);
    return id;
  } catch (error) {
    logger.error({ error, conversationId }, '添加消息失败');
    throw error;
  }
};

export const deleteLastMessage = (conversationId: string, role?: string): boolean => {
  try {
    if (role) {
      run(
        'DELETE FROM messages WHERE id = (SELECT id FROM messages WHERE conversation_id = ? AND role = ? ORDER BY created_at DESC LIMIT 1)',
        [conversationId, role],
      );
    } else {
      run(
        'DELETE FROM messages WHERE id = (SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1)',
        [conversationId],
      );
    }
    return true;
  } catch (error) {
    logger.error({ error, conversationId, role }, '删除消息失败');
    return false;
  }
};

export const clearConversation = (conversationId: string): boolean => {
  try {
    run('DELETE FROM context_notes WHERE conversation_id = ?', [conversationId]);
    run('DELETE FROM context_note_coverage WHERE conversation_id = ?', [conversationId]);
    run('DELETE FROM messages WHERE conversation_id = ?', [conversationId]);
    run('UPDATE conversations SET updated_at = datetime("now") WHERE id = ?', [conversationId]);
    logger.info({ conversationId }, '对话消息已清空');
    return true;
  } catch (error) {
    logger.error({ error, conversationId }, '清空对话失败');
    return false;
  }
};

export default {
  listConversations,
  getConversationById,
  createConversation,
  renameConversation,
  deleteConversation,
  getOrCreateConversation,
  getOrCreateConversationById,
  getMessagesByConversationId,
  getMessageAttachmentsByConversation,
  addMessageImageAttachments,
  addMessage,
  deleteLastMessage,
  clearConversation,
};
