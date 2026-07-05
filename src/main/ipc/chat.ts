import { IpcMain, WebContents } from 'electron';
import { getLLMProvider, LLMMessage } from '../../services/llm.js';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
  GuideState,
} from '../../agents/gdd-generator.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../config.js';
import { logger } from '../../utils/logger.js';
import {
  getOrCreateConversation,
  addMessage as persistMessage,
  clearConversation as clearConv,
} from '../services/conversation.js';

interface ConversationState {
  messages: LLMMessage[];
  guideState: GuideState | null;
  mode: 'chat' | 'guide';
  templateId: string;
  conversationId: string;
}

const conversations: Map<string, ConversationState> = new Map();

const SYSTEM_PROMPT: LLMMessage = {
  role: 'system',
  content: '你是一个专业的游戏设计文档助手，可以帮助用户生成、管理和迭代游戏设计文档（GDD）。用户可以：\n1. 描述游戏想法，帮你生成 GDD\n2. 提问关于游戏设计的问题\n3. 要求修改或迭代已有文档\n4. 使用 /gdd 命令开始生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n请用简洁专业的语气回答。',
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

export const registerChatIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('chat:send', async (_event, { message, projectId }: { message: string; projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    try {
      initLLMConfig();

      if (message.startsWith('/gdd')) {
        return await handleGddCommand(message, pid, conv);
      }

      if (conv.mode === 'guide') {
        return await handleGuideMode(message, pid, conv, _event.sender);
      }

      return await handleNormalChat(message, pid, conv);
    } catch (error) {
      logger.error({ error }, '聊天处理失败');
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        type: 'error',
      };
    }
  });

  ipcMain.handle('chat:stream', async (event, { message, projectId }: { message: string; projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    const sender = event.sender;
    try {
      initLLMConfig();

      if (message.startsWith('/gdd')) {
        return await handleGddCommandStream(message, pid, conv, sender);
      }

      if (conv.mode === 'guide') {
        return await handleGuideModeStream(message, pid, conv, sender);
      }

      addMessage(conv, 'user', message);

      const llm = getLLMProvider();
      let fullContent = '';

      const content = await llm.chatStream(
        conv.messages,
        (token) => {
          fullContent += token;
          sender.send('chat:stream-token', { content: token });
        },
        { temperature: 0.7 }
      );

      addMessage(conv, 'assistant', content);

      sender.send('chat:stream-done', {
        content: content,
        type: 'text',
        projectId: pid,
        toolCalls: 0,
      });

      return { success: true };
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

  const { templateId, description } = parseGddCommand(message);

  addMessage(conv, 'user', message);

  if (!description) {
    conv.guideState = initGuideState(templateId);
    conv.mode = 'guide';
    conv.templateId = templateId;

    const firstQuestion = conv.guideState.questions[0];
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。\n\n第一个问题：${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    sender.send('chat:stream-done', {
      content: guideContent,
      type: 'text',
      projectId,
      toolCalls: 0,
    });

    return { success: true };
  }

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
  } catch (error) {
    logger.error({ error }, 'GDD 流式生成失败');
    sender.send('chat:stream-error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const handleGddCommand = async (
  message: string,
  projectId: string | null,
  conv: ConversationState
) => {
  const { templateId, description } = parseGddCommand(message);

  if (!projectId) {
    return {
      success: false,
      error: '请先创建或选择一个项目',
      type: 'error',
    };
  }

  if (!description) {
    conv.guideState = initGuideState(templateId);
    conv.mode = 'guide';
    conv.templateId = templateId;

    const firstQuestion = conv.guideState.questions[0];
    addMessage(conv, 'user', message);
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。\n\n第一个问题：${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    return {
      success: true,
      data: {
        content: guideContent,
        type: 'text',
        projectId,
        toolCalls: 0,
      },
    };
  }

  addMessage(conv, 'user', message);

  let fullContent = '';
  const result = await generateGDDStream(
    projectId,
    description,
    templateId,
    (token) => {
      fullContent += token;
    }
  );

  if (result.success && result.document) {
    const templateLabel = templateId === 'mini' ? '迷你版' : '标准版';
    const assistantContent = `已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n你可以在右侧文档预览中查看完整内容，也可以继续问我关于这份文档的问题。`;
    addMessage(conv, 'assistant', assistantContent);
    return {
      success: true,
      data: {
        content: assistantContent,
        type: 'gdd_generated',
        projectId,
        documentId: result.document.id,
        toolCalls: 1,
      },
    };
  }

  return {
    success: false,
    error: result.error || '生成失败',
    type: 'error',
  };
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

  const result = processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      sender.send('chat:stream-error', { error: '请先创建项目' });
      return { success: false, error: '请先创建项目', type: 'error' };
    }

    addMessage(conv, 'user', message);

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
      sender.send('chat:stream-error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  addMessage(conv, 'user', message);
  addMessage(conv, 'assistant', result.question || '');

  sender.send('chat:stream-done', {
    content: result.question || '',
    type: 'text',
    projectId,
    toolCalls: 0,
  });

  return { success: true };
};

const handleGuideMode = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  sender?: WebContents
) => {
  if (message === '/cancel' || message === '取消') {
    conv.mode = 'chat';
    conv.guideState = null;
    return {
      success: true,
      data: {
        content: '已取消引导模式。',
        type: 'text',
        projectId,
        toolCalls: 0,
      },
    };
  }

  const result = processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      return {
        success: false,
        error: '请先创建项目',
        type: 'error',
      };
    }

    let fullContent = '';
    const genResult = await generateGDDFromGuide(
      projectId,
      conv.guideState!,
      (token) => {
        fullContent += token;
        if (sender) {
          sender.send('document:streaming-update', { token });
        }
      }
    );
    conv.mode = 'chat';

    if (genResult.success && genResult.document) {
      addMessage(conv, 'user', message);
      const doneContent = `好的，信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n你可以在右侧查看完整文档。`;
      addMessage(conv, 'assistant', doneContent);
      return {
        success: true,
        data: {
          content: doneContent,
          type: 'gdd_generated',
          projectId,
          documentId: genResult.document.id,
          toolCalls: 1,
        },
      };
    }

    return {
      success: false,
      error: genResult.error || '生成失败',
      type: 'error',
    };
  }

  addMessage(conv, 'user', message);
  addMessage(conv, 'assistant', result.question || '');

  return {
    success: true,
    data: {
      content: result.question || '',
      type: 'text',
      projectId,
      toolCalls: 0,
    },
  };
};

const handleNormalChat = async (
  message: string,
  projectId: string | null,
  conv: ConversationState
) => {
  const llm = getLLMProvider();
  addMessage(conv, 'user', message);

  const response = await llm.chat(conv.messages, { temperature: 0.7 });
  addMessage(conv, 'assistant', response.content);

  return {
    success: true,
    data: {
      content: response.content,
      type: 'text',
      projectId,
      toolCalls: 0,
    },
  };
};

export default registerChatIpc;
