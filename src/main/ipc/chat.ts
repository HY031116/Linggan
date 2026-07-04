import { IpcMain, WebContents } from 'electron';
import { getLLMProvider, LLMMessage } from '../../services/llm.js';
import {
  generateGDDQuick,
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
  content: '你是一个专业的游戏设计文档助手，可以帮助用户生成、管理和迭代游戏设计文档（GDD）。用户可以：\n1. 描述游戏想法，帮你生成 GDD\n2. 提问关于游戏设计的问题\n3. 要求修改或迭代已有文档\n4. 使用 /gdd 命令开始引导式生成\n请用简洁专业的语气回答。',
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
  ipcMain.handle('chat:send', async (event, { message, projectId }: { message: string; projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    try {
      initLLMConfig();

      if (message.startsWith('/gdd')) {
        return await handleGddCommand(message, pid, conv, event.sender);
      }

      if (conv.mode === 'guide') {
        return await handleGuideMode(message, pid, conv, event.sender);
      }

      return await handleNormalChat(message, pid, conv, event.sender);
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
    try {
      initLLMConfig();

      if (message.startsWith('/gdd')) {
        const result = await handleGddCommand(message, pid, conv, event.sender);
        if (result.success && result.data) {
          event.sender.send('chat:stream-done', result.data);
        } else {
          event.sender.send('chat:stream-error', { error: result.error });
        }
        return result;
      }

      if (conv.mode === 'guide') {
        const result = await handleGuideMode(message, pid, conv, event.sender);
        if (result.success && result.data) {
          const content = result.data.content as string;
          for (const char of content) {
            event.sender.send('chat:stream-token', { content: char });
            await new Promise(r => setTimeout(r, 10));
          }
          event.sender.send('chat:stream-done', result.data);
        } else {
          event.sender.send('chat:stream-error', { error: result.error });
        }
        return result;
      }

      const llm = getLLMProvider();
      addMessage(conv, 'user', message);

      const baseUrl = (llm as any).config?.base_url || 'https://api.deepseek.com';
      const apiKey = (llm as any).config?.api_key || '';
      const model = (llm as any).config?.model || 'deepseek-chat';
      const temperature = (llm as any).config?.temperature || 0.7;

      const url = `${baseUrl}/chat/completions`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: conv.messages,
          stream: true,
          temperature,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API 请求失败: ${response.status} - ${errorText}`);
      }

      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let fullContent = '';

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n').filter((line) => line.trim() !== '');

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.slice(6);
              if (data === '[DONE]') continue;

              try {
                const parsed = JSON.parse(data);
                const content = parsed.choices?.[0]?.delta?.content || '';
                if (content) {
                  fullContent += content;
                  event.sender.send('chat:stream-token', { content });
                }
              } catch {
                // 忽略解析错误
              }
            }
          }
        }
      }

      addMessage(conv, 'assistant', fullContent);

      event.sender.send('chat:stream-done', {
        content: fullContent,
        type: 'text',
        projectId: pid,
        toolCalls: 0,
      });

      return { success: true };
    } catch (error) {
      logger.error({ error }, '流式聊天失败');
      event.sender.send('chat:stream-error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:history', async (_event, { projectId }: { projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    return {
      success: true,
      data: {
        messages: conv.messages.filter((m) => m.role !== 'system'),
        currentProjectId: pid,
      },
    };
  });

  ipcMain.handle('chat:clear', async (_event, { projectId }: { projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const key = pid || 'default';
    conversations.delete(key);
    clearConv(pid);
    return { success: true, data: { cleared: true } };
  });
};

const handleGddCommand = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  _sender: WebContents
) => {
  const parts = message.trim().split(/\s+/);
  const subCommand = parts[1];

  if (!projectId) {
    return {
      success: false,
      error: '请先创建或选择一个项目',
      type: 'error',
    };
  }

  if (subCommand === 'mini' || subCommand === 'standard') {
    const templateId = subCommand;
    const description = parts.slice(2).join(' ');

    if (description) {
      const result = await generateGDDQuick(projectId, description, templateId);
      if (result.success && result.document) {
        addMessage(conv, 'user', message);
        const assistantContent = `已为你生成 ${templateId === 'mini' ? '迷你版' : '标准版'} GDD：**${result.document.title}**\n\n你可以在右侧文档预览中查看完整内容，也可以继续问我关于这份文档的问题。`;
        addMessage(conv, 'assistant', assistantContent);
        return {
          success: true,
          data: {
            content: `已为你生成 ${templateId === 'mini' ? '迷你版' : '标准版'} GDD：**${result.document.title}**`,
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
    }

    conv.guideState = initGuideState(templateId);
    conv.mode = 'guide';
    conv.templateId = templateId;

    const firstQuestion = conv.guideState.questions[0];
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。\n\n第一个问题：${firstQuestion}`);

    return {
      success: true,
      data: {
        content: `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。\n\n第一个问题：${firstQuestion}`,
        type: 'text',
        projectId,
        toolCalls: 0,
      },
    };
  }

  const description = parts.slice(1).join(' ');
  if (description) {
    const result = await generateGDDQuick(projectId, description, 'mini');
    if (result.success && result.document) {
      addMessage(conv, 'user', message);
      const replyContent = `已为你生成 GDD：**${result.document.title}**\n\n你可以在右侧文档预览中查看完整内容。`;
      addMessage(conv, 'assistant', replyContent);
      return {
        success: true,
        data: {
          content: `已为你生成 GDD：**${result.document.title}**`,
          type: 'gdd_generated',
          projectId,
          documentId: result.document.id,
          toolCalls: 1,
        },
      };
    }
  }

  conv.guideState = initGuideState('mini');
  conv.mode = 'guide';
  conv.templateId = 'mini';

  const firstQuestion = conv.guideState.questions[0];
  addMessage(conv, 'user', message);
  addMessage(conv, 'assistant', `好的，我们开始一步步来生成 GDD。\n\n第一个问题：${firstQuestion}`);

  return {
    success: true,
    data: {
      content: `好的，我们开始一步步来生成 GDD。\n\n第一个问题：${firstQuestion}`,
      type: 'text',
      projectId,
      toolCalls: 0,
    },
  };
};

const handleGuideMode = async (
  message: string,
  projectId: string | null,
  conv: ConversationState,
  _sender: WebContents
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

    const genResult = await generateGDDFromGuide(projectId, conv.guideState!, conv.templateId);
    conv.mode = 'chat';

    if (genResult.success && genResult.document) {
      addMessage(conv, 'user', message);
      const doneContent = `好的，信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n你可以在右侧查看完整文档。`;
      addMessage(conv, 'assistant', doneContent);
      return {
        success: true,
        data: {
          content: `好的，信息收集完成！已为你生成 GDD：**${genResult.document.title}**`,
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
  conv: ConversationState,
  _sender: WebContents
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
