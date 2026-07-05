import { IpcMain, WebContents } from 'electron';
import { getLLMProvider, LLMMessage } from '../../services/llm.js';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
  GuideState,
} from '../../agents/gdd-generator.js';
import { runAgentStream } from '../../agents/agent.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  getOrCreateConversation,
  addMessage as persistMessage,
  clearConversation as clearConv,
} from '../services/conversation.js';
import {
  getDocumentById,
  readDocumentContent,
  updateDocument,
} from '../services/document.js';

type ChatMode = 'chat' | 'guide' | 'doc_edit';

interface ConversationState {
  messages: LLMMessage[];
  guideState: GuideState | null;
  mode: ChatMode;
  templateId: string;
  conversationId: string;
  editingDocId: string | null;
}

const conversations: Map<string, ConversationState> = new Map();

const SYSTEM_PROMPT: LLMMessage = {
  role: 'system',
  content: '你是一个专业的游戏设计文档助手，可以帮助用户生成、管理和迭代游戏设计文档（GDD）。用户可以：\n1. 描述游戏想法，帮你生成 GDD\n2. 提问关于游戏设计的问题\n3. 要求修改或迭代已有文档\n4. 使用 /gdd 命令开始生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n5. 使用 /edit 命令修改当前打开的文档\n请用简洁专业的语气回答。',
};

const DOC_EDIT_SYSTEM_PROMPT = (docTitle: string, docContent: string): string => {
  const MAX_CONTEXT = 12000;
  const truncated = docContent.length > MAX_CONTEXT
    ? docContent.substring(0, MAX_CONTEXT) + '\n\n...（文档过长，以上为开头部分）'
    : docContent;

  return `你正在帮助用户修改一份游戏设计文档。

文档标题：${docTitle}

当前文档内容：
---
${truncated}
---

用户会提出修改要求。你必须根据用户的要求，输出**完整的修改后文档**（Markdown格式）。

规则：
1. 直接输出完整文档内容，不要添加任何解释、开场白或结束语
2. 保留文档原有的整体结构和未被修改的部分
3. 只修改用户要求的部分，其他内容保持不变
4. 不要输出 \`\`\`markdown 代码块标记，直接输出Markdown内容
5. 确保文档格式完整、可读`;
};

const DOC_CONTEXT_PROMPT = (docTitle: string, docContent: string): string => {
  const MAX_CONTEXT = 3000;
  const truncated = docContent.length > MAX_CONTEXT
    ? docContent.substring(0, MAX_CONTEXT) + '\n\n...'
    : docContent;

  return `\n\n当前用户正在查看文档「${docTitle}」，文档内容如下（参考用）：\n---\n${truncated}\n---\n\n如果用户的问题与该文档相关，请基于文档内容回答。如果用户明确要求修改文档，请提示用户使用 /edit 命令或点击"修改文档"按钮。`;
};

const loadConversationState = (projectId: string | null): ConversationState => {
  const key = projectId || 'default';
  if (conversations.has(key)) {
    return conversations.get(key)!;
  }

  const { conversation, messages } = getOrCreateConversation(projectId);
  const state: ConversationState = {
    messages: messages.length > 0 ? messages : [SYSTEM_PROMPT],
    guideState: null,
    mode: 'chat',
    templateId: 'mini',
    conversationId: conversation.id,
    editingDocId: null,
  };
  conversations.set(key, state);
  return state;
};

const addMessage = (conv: ConversationState, role: LLMMessage['role'], content: string) => {
  conv.messages.push({ role, content });
  persistMessage(conv.conversationId, role, content);
};

const initLLMConfig = () => {
  const config = getConfig();
  const llm = getLLMProvider();
  llm.updateConfig({
    api_key: config.llm.api_key,
    base_url: config.llm.base_url,
    model: config.llm.model,
    temperature: config.llm.temperature,
    max_tokens: config.llm.max_tokens,
  });
};

const parseGddCommand = (message: string): { templateId: string; description: string } => {
  const parts = message.trim().split(/\s+/);
  const subCommand = parts[1];

  let templateId = 'mini';
  let description = '';

  if (subCommand === 'mini' || subCommand === 'standard') {
    templateId = subCommand;
    description = parts.slice(2).join(' ');
  } else {
    description = parts.slice(1).join(' ');
  }

  return { templateId, description };
};

const streamGDDToDocument = async (
  projectId: string,
  description: string,
  templateId: string,
  sender: WebContents
): Promise<{ success: boolean; document?: any; error?: string }> => {
  let streamDocId: string | null = null;

  try {
    const result = await generateGDDStream(
      projectId,
      description,
      templateId,
      (token) => {
        if (streamDocId) {
          sender.send('document:streaming-update', {
            documentId: streamDocId,
            token,
          });
        }
      },
      (docInfo) => {
        streamDocId = docInfo.id;
        sender.send('document:streaming-start', {
          documentId: docInfo.id,
          title: docInfo.title,
        });
      }
    );
    return result;
  } catch (error) {
    logger.error({ error }, 'GDD 流式生成异常');
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const streamDocEdit = async (
  docId: string,
  userRequest: string,
  sender: WebContents
): Promise<{ success: boolean; document?: any; error?: string }> => {
  const doc = getDocumentById(docId);
  if (!doc) {
    return { success: false, error: '文档不存在' };
  }

  const docContent = readDocumentContent(docId) || '';
  const editSystemPrompt = DOC_EDIT_SYSTEM_PROMPT(doc.title, docContent);

  const messages: LLMMessage[] = [
    { role: 'system', content: editSystemPrompt },
    { role: 'user', content: userRequest },
  ];

  let fullContent = '';

  sender.send('document:streaming-start', {
    documentId: docId,
    title: doc.title,
  });

  try {
    const llm = getLLMProvider();
    const content = await llm.chatStream(
      messages,
      (token) => {
        fullContent += token;
        sender.send('document:streaming-update', {
          documentId: docId,
          token,
        });
      },
      { temperature: 0.7, max_tokens: 8000 }
    );

    const finalContent = content || fullContent;
    if (!finalContent.trim()) {
      throw new Error('AI未返回任何内容');
    }

    updateDocument(docId, doc.title, finalContent);

    const updatedDoc = getDocumentById(docId);
    return { success: true, document: updatedDoc };
  } catch (error) {
    logger.error({ error, docId }, '文档编辑流式生成失败');
    sender.send('document:streaming-error', {
      documentId: docId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const buildContextMessages = (
  conv: ConversationState,
  documentId: string | undefined
): LLMMessage[] => {
  if (!documentId) return conv.messages;

  const doc = getDocumentById(documentId);
  if (!doc) return conv.messages;

  const docContent = readDocumentContent(documentId);
  if (!docContent) return conv.messages;

  const contextMsg = DOC_CONTEXT_PROMPT(doc.title, docContent);

  const msgs = [...conv.messages];
  const sysIdx = msgs.findIndex(m => m.role === 'system');
  if (sysIdx >= 0) {
    msgs[sysIdx] = { ...msgs[sysIdx], content: msgs[sysIdx].content + contextMsg };
  } else {
    msgs.unshift({ role: 'system', content: SYSTEM_PROMPT.content + contextMsg });
  }

  return msgs;
};

const handleGddCommandStream = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  sender: WebContents
) => {
  if (!projectId) {
    sender.send('chat:stream-error', { error: '请先创建或选择一个项目' });
    return { success: false, error: '请先创建或选择一个项目', type: 'error' };
  }

  conv.mode = 'chat';
  conv.editingDocId = null;
  conv.guideState = null;

  const { templateId, description } = parseGddCommand(message);

  addMessage(conv, 'user', message);

  if (!description) {
    conv.guideState = initGuideState(templateId);
    conv.mode = 'guide';
    conv.templateId = templateId;

    const result = await processGuideAnswer(conv.guideState, '');
    conv.guideState = result.state;

    const firstQuestion = result.question || '请简单描述一下你想要做什么样的游戏？';
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。我会根据你的回答智能提问，收集足够信息后自动生成文档。\n\n${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    sender.send('chat:stream-done', {
      content: guideContent,
      type: 'text',
      projectId,
      toolCalls: 0,
    });

    return { success: true };
  }

  const result = await streamGDDToDocument(projectId, description, templateId, sender);

  if (!result.success || !result.document) {
    sender.send('chat:stream-error', { error: result.error || '生成失败' });
    return { success: false, error: result.error || '生成失败', type: 'error' };
  }

  const templateLabel = templateId === 'mini' ? '迷你版' : '标准版';
  const doneContent = `✅ 已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n右侧文档正在实时更新，你可以直接查看完整内容，也可以继续让我帮你修改或细化某个章节。`;
  addMessage(conv, 'assistant', doneContent);

  sender.send('chat:stream-done', {
    content: doneContent,
    type: 'gdd_generated',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });

  return { success: true };
};

const handleEditCommand = async (
  message: string,
  projectId: string | null,
  documentId: string | undefined,
  conv: ConversationState,
  sender: WebContents
) => {
  const parts = message.trim().split(/\s+/);
  const editRequest = parts.slice(1).join(' ').trim();

  const targetDocId = conv.editingDocId || documentId;

  if (!targetDocId) {
    const noDocContent = '请先打开一个文档，然后再使用 /edit 命令。你可以在左侧文档列表中点击打开一份文档。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', noDocContent);
    sender.send('chat:stream-done', {
      content: noDocContent,
      type: 'text',
      projectId,
      toolCalls: 0,
    });
    return { success: true };
  }

  if (!editRequest) {
    conv.mode = 'doc_edit';
    conv.editingDocId = targetDocId;
    conv.guideState = null;
    const doc = getDocumentById(targetDocId);
    const enterContent = `✏️ 已进入文档编辑模式：**${doc?.title || '当前文档'}**\n\n请描述你想对文档做什么修改，例如"帮我重写核心玩法部分"或"增加关卡设计章节"。完成后输入 /cancel 退出编辑模式。`;
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', enterContent);
    sender.send('chat:stream-done', {
      content: enterContent,
      type: 'doc_edit_start',
      projectId,
      documentId: targetDocId,
      toolCalls: 0,
    });
    return { success: true };
  }

  if (!projectId) {
    sender.send('chat:stream-error', { error: '请先选择一个项目' });
    return { success: false, error: '请先选择一个项目', type: 'error' };
  }

  conv.mode = 'doc_edit';
  conv.editingDocId = targetDocId;

  addMessage(conv, 'user', message);

  const result = await streamDocEdit(targetDocId, editRequest, sender);

  if (!result.success || !result.document) {
    conv.mode = 'chat';
    conv.editingDocId = null;
    const errMsg = result.error || '修改失败';
    addMessage(conv, 'assistant', `❌ 文档修改失败：${errMsg}`);
    sender.send('chat:stream-done', {
      content: `❌ 文档修改失败：${errMsg}`,
      type: 'doc_edit_error',
      projectId,
      toolCalls: 0,
    });
    return { success: false, error: errMsg, type: 'error' };
  }

  const doneContent = `✅ 文档已更新：**${result.document.title}**\n\n右侧文档已更新，你可以查看修改后的内容。如需继续修改，请描述你的需求；输入 /cancel 退出编辑模式。`;
  addMessage(conv, 'assistant', doneContent);

  sender.send('chat:stream-done', {
    content: doneContent,
    type: 'doc_edited',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });

  return { success: true };
};

const handleDocEditModeStream = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  sender: WebContents
) => {
  if (message === '/cancel' || message === '取消') {
    conv.mode = 'chat';
    conv.editingDocId = null;
    const cancelContent = '已退出文档编辑模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    sender.send('chat:stream-done', {
      content: cancelContent,
      type: 'doc_edit_end',
      projectId,
      toolCalls: 0,
    });
    return { success: true };
  }

  if (!conv.editingDocId) {
    conv.mode = 'chat';
    return handleNormalChatStream(message, projectId, undefined, conv, sender);
  }

  if (!projectId) {
    conv.mode = 'chat';
    conv.editingDocId = null;
    sender.send('chat:stream-error', { error: '请先选择一个项目' });
    return { success: false, error: '请先选择一个项目', type: 'error' };
  }

  addMessage(conv, 'user', message);

  const result = await streamDocEdit(conv.editingDocId, message, sender);

  if (!result.success || !result.document) {
    conv.mode = 'chat';
    conv.editingDocId = null;
    const errMsg = result.error || '修改失败';
    addMessage(conv, 'assistant', `❌ 文档修改失败：${errMsg}`);
    sender.send('chat:stream-done', {
      content: `❌ 文档修改失败：${errMsg}`,
      type: 'doc_edit_error',
      projectId,
      toolCalls: 0,
    });
    return { success: false, error: errMsg, type: 'error' };
  }

  const doneContent = `✅ 文档已更新。如需继续修改，请描述你的需求；输入 /cancel 退出编辑模式。`;
  addMessage(conv, 'assistant', doneContent);

  sender.send('chat:stream-done', {
    content: doneContent,
    type: 'doc_edited',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });

  return { success: true };
};

const handleGuideModeStream = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  sender: WebContents
) => {
  if (message === '/cancel' || message === '取消') {
    conv.mode = 'chat';
    conv.guideState = null;
    const cancelContent = '已取消引导模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    sender.send('chat:stream-done', {
      content: cancelContent,
      type: 'text',
      projectId,
      toolCalls: 0,
    });
    return { success: true };
  }

  addMessage(conv, 'user', message);

  const result = await processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      sender.send('chat:stream-error', { error: '请先创建项目' });
      return { success: false, error: '请先创建项目', type: 'error' };
    }

    let streamDocId: string | null = null;

    try {
      const genResult = await generateGDDFromGuide(
        projectId,
        conv.guideState!,
        (token) => {
          if (streamDocId) {
            sender.send('document:streaming-update', {
              documentId: streamDocId,
              token,
            });
          }
        },
        (docInfo) => {
          streamDocId = docInfo.id;
          sender.send('document:streaming-start', {
            documentId: docInfo.id,
            title: docInfo.title,
          });
        }
      );

      conv.mode = 'chat';
      conv.guideState = null;

      if (genResult.success && genResult.document) {
        const doneContent = `✅ 信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n右侧文档正在实时更新，你可以查看完整内容。`;
        addMessage(conv, 'assistant', doneContent);
        sender.send('chat:stream-done', {
          content: doneContent,
          type: 'gdd_generated',
          projectId,
          documentId: genResult.document.id,
          toolCalls: 1,
        });
        return { success: true };
      }

      sender.send('chat:stream-error', { error: genResult.error || '生成失败' });
      return { success: false, error: genResult.error || '生成失败', type: 'error' };
    } catch (error) {
      logger.error({ error }, '引导模式 GDD 生成失败');
      conv.mode = 'chat';
      conv.guideState = null;
      sender.send('chat:stream-error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const questionContent = result.question || '请继续描述你的游戏想法。';
  addMessage(conv, 'assistant', questionContent);

  sender.send('chat:stream-done', {
    content: questionContent,
    type: 'text',
    projectId,
    toolCalls: 0,
  });

  return { success: true };
};

const handleNormalChatStream = async (
  message: string,
  projectId: string | null,
  documentId: string | undefined,
  conv: ConversationState,
  sender: WebContents
) => {
  addMessage(conv, 'user', message);

  const contextMessages = buildContextMessages(conv, documentId);

  let fullContent = '';

  try {
    const result = await runAgentStream(
      contextMessages,
      { projectId, documentId, conversationId: conv.conversationId },
      (token) => {
        fullContent += token;
        sender.send('chat:stream-token', { content: token });
      },
      { temperature: 0.7 },
      (status) => {
        if (status.phase === 'tool_call' && status.toolName) {
          sender.send('chat:thinking-update', {
            tool: status.toolName,
            result: status.toolResult,
          });
        }
      }
    );

    const finalContent = result.content || fullContent;
    addMessage(conv, 'assistant', finalContent);

    sender.send('chat:stream-done', {
      content: finalContent,
      type: 'text',
      projectId,
      toolCalls: result.toolCalls,
      usedTools: result.usedTools,
    });

    return { success: true };
  } catch (error) {
    logger.error({ error }, 'Agent 聊天失败');
    const errMsg = error instanceof Error ? error.message : String(error);
    if (fullContent) {
      addMessage(conv, 'assistant', fullContent);
      sender.send('chat:stream-done', {
        content: fullContent,
        type: 'text',
        projectId,
        toolCalls: 0,
      });
      return { success: true };
    }
    sender.send('chat:stream-error', { error: errMsg });
    return { success: false, error: errMsg, type: 'error' };
  }
};

const dispatchMessage = async (
  message: string,
  projectId: string | null,
  documentId: string | undefined,
  conv: ConversationState,
  sender: WebContents
) => {
  if (message.startsWith('/gdd')) {
    return handleGddCommandStream(message, projectId, conv, sender);
  }

  if (message.startsWith('/edit')) {
    return handleEditCommand(message, projectId, documentId, conv, sender);
  }

  if (conv.mode === 'guide') {
    return handleGuideModeStream(message, projectId, conv, sender);
  }

  if (conv.mode === 'doc_edit') {
    return handleDocEditModeStream(message, projectId, conv, sender);
  }

  return handleNormalChatStream(message, projectId, documentId, conv, sender);
};

export const registerChatIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('chat:send', async (_event, { message, projectId, documentId }: { message: string; projectId?: string; documentId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    const sender = _event.sender;
    try {
      initLLMConfig();
      return await dispatchMessage(message, pid, documentId, conv, sender);
    } catch (error) {
      logger.error({ error }, '聊天处理失败');
      sender.send('chat:stream-error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        type: 'error',
      };
    }
  });

  ipcMain.handle('chat:stream', async (event, { message, projectId, documentId }: { message: string; projectId?: string; documentId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    const sender = event.sender;
    try {
      initLLMConfig();
      return await dispatchMessage(message, pid, documentId, conv, sender);
    } catch (error) {
      logger.error({ error }, '流式聊天失败');
      sender.send('chat:stream-error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:history', async (_event, { projectId }: { projectId?: string }) => {
    try {
      const pid = projectId || getCurrentProjectId();
      const { messages } = getOrCreateConversation(pid);
      const nonSystemMessages = messages.filter((m) => m.role !== 'system');
      return {
        success: true,
        data: {
          messages: nonSystemMessages,
          currentProjectId: pid,
        },
      };
    } catch (error) {
      logger.error({ error }, '获取历史对话失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:clear', async (_event, { projectId }: { projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const key = pid || 'default';
    try {
      conversations.delete(key);
      const success = clearConv(pid);
      if (!success) {
        return { success: false, error: '清空对话失败' };
      }
      return { success: true, data: { cleared: true } };
    } catch (error) {
      logger.error({ error, projectId: pid }, '清空对话失败');
      return { success: false, error: error instanceof Error ? error.message : '清空对话失败' };
    }
  });
};

export default registerChatIpc;
