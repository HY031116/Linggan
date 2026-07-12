import type { IpcMain, WebContents } from 'electron';
import { z } from 'zod';
import { getLLMProvider, LLMMessage, isAbortError } from '../../services/llm.js';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
} from '../../agents/gdd-generator.js';
import { runAgentStream } from '../../agents/agent.js';
import { READ_ONLY_TOOLS, WRITE_TOOLS } from '../../agents/tools.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  addMessage as persistMessage,
  clearConversation as clearConv,
  deleteLastMessage,
  getConversationById,
} from '../services/conversation.js';
import {
  getDocumentById,
  readDocumentContent,
  updateDocument,
  type Document,
} from '../services/document.js';
import {
  markdownToNormalizedText,
  normalizeForSearch,
  findSourceEnd,
  findInNormalized,
} from '../services/selection-edit-matcher.js';
import {
  ConversationState,
  PermissionMode,
  getOrCreateConvState,
  createNewConvState,
} from './conversation-state.js';
import { SYSTEM_PROMPT, buildContextMessages } from './chat-context.js';

// ============================================================================
// Types
// ============================================================================

export type DoneType = 'text' | 'gdd_generated' | 'doc_created' | 'doc_updated';

interface RespondPayload {
  content: string;
  type: DoneType;
  projectId: string | null;
  conversationId?: string;
  conversationTitle?: string;
  documentId?: string;
  createdDocId?: string;
  createdDocIds?: string[];
  updatedDocIds?: string[];
  toolCalls?: number;
  usedTools?: string[];
  isNewConversation?: boolean;
  truncated?: boolean;
}

interface DispatchCtx {
  message: string;
  projectId: string | null;
  conversationId: string | null;
  documentId: string | undefined;
  conv: ConversationState;
  sender: WebContents;
  signal: AbortSignal;
}

type DispatchResult = { success: true } | { success: false; error: string; type: 'error' };

type CommandHandler = (ctx: DispatchCtx) => Promise<DispatchResult>;

// ============================================================================
// Unified response outlets
// ============================================================================

const respond = (
  sender: WebContents,
  payload: RespondPayload,
): { success: true; data: RespondPayload } => {
  sender.send('chat:stream-done', {
    toolCalls: 0,
    ...payload,
  });
  return { success: true, data: { toolCalls: 0, ...payload } };
};

const respondError = (
  sender: WebContents,
  error: string,
): { success: false; error: string; type: 'error' } => {
  sender.send('chat:stream-error', { error });
  return { success: false, error, type: 'error' };
};

// ============================================================================
// Helpers
// ============================================================================

const addMessage = (conv: ConversationState, role: LLMMessage['role'], content: string) => {
  conv.messages.push({ role, content });
  persistMessage(conv.conversationId, role, content);
};

const removeLastUserMessage = (conv: ConversationState) => {
  if (conv.messages[conv.messages.length - 1]?.role === 'user') {
    conv.messages.pop();
    deleteLastMessage(conv.conversationId, 'user');
  }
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

export const parseGddCommand = (message: string): { templateId: string; description: string } => {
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
  sender: WebContents,
  signal?: AbortSignal,
): Promise<{ success: boolean; document?: Document | null; error?: string; aborted?: boolean }> => {
  let streamDocId: string | null = null;
  let accumulatedContent = '';

  try {
    const result = await generateGDDStream(
      projectId,
      description,
      templateId,
      (token) => {
        accumulatedContent += token;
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
        sender.send('document:streaming-update', {
          documentId: streamDocId,
          token: accumulatedContent,
        });
      },
      signal,
    );
    return result;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ projectId }, 'GDD 生成被用户取消');
      return { success: false, error: '已取消生成', aborted: true };
    }
    logger.error({ error }, 'GDD 流式生成异常');
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

// ============================================================================
// Command Handlers
// ============================================================================

const handleGddCommandStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (!projectId) {
    return respondError(sender, '请先创建或选择一个项目');
  }

  const { templateId, description } = parseGddCommand(message);

  addMessage(conv, 'user', message);

  if (!description) {
    conv.guideState = initGuideState(templateId);
    conv.guideMode = 'guide';
    conv.templateId = templateId;

    const result = await processGuideAnswer(conv.guideState!, '');
    conv.guideState = result.state;

    const firstQuestion = result.question || '请简单描述一下你想要做什么样的游戏？';
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。我会根据你的回答智能提问，收集足够信息后自动生成文档。\n\n${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    return respond(sender, {
      content: guideContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  conv.permissionMode = 'edit';
  sender.send('chat:mode-changed', { mode: 'edit', conversationId: conv.conversationId });

  const result = await streamGDDToDocument(projectId, description, templateId, sender, signal);

  if (result.aborted) {
    const cancelContent = '已取消 GDD 生成。';
    removeLastUserMessage(conv);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  if (!result.success || !result.document) {
    const errContent = `❌ 错误：${result.error || '生成失败'}`;
    addMessage(conv, 'assistant', errContent);
    return respondError(sender, result.error || '生成失败');
  }

  conv.lastCreatedDocId = result.document.id;
  conv.attachedDocIds = [result.document.id];
  conv.permissionMode = 'edit';

  const templateLabel = templateId === 'mini' ? '迷你版' : '标准版';
  const doneContent = `✅ 已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接在对话框中描述修改需求，我会帮你迭代文档。`;
  addMessage(conv, 'assistant', doneContent);

  return respond(sender, {
    content: doneContent,
    type: 'gdd_generated',
    projectId,
    conversationId: conv.conversationId,
    documentId: result.document.id,
    createdDocId: result.document.id,
    createdDocIds: [result.document.id],
    toolCalls: 1,
  });
};

const handleGuideModeStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (message === '/cancel' || message === '取消') {
    conv.guideMode = 'none';
    conv.guideState = null;
    const cancelContent = '已取消引导模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  addMessage(conv, 'user', message);

  const result = await processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      const errContent = '❌ 错误：请先创建项目';
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, '请先创建项目');
    }

    let streamDocId: string | null = null;

    try {
      conv.permissionMode = 'edit';
      sender.send('chat:mode-changed', { mode: 'edit', conversationId: conv.conversationId });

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
        },
        signal,
      );

      conv.guideMode = 'none';
      conv.guideState = null;

      if (genResult.success && genResult.document) {
        conv.lastCreatedDocId = genResult.document.id;
        conv.attachedDocIds = [genResult.document.id];

        const doneContent = `✅ 信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接描述修改需求继续迭代。`;
        addMessage(conv, 'assistant', doneContent);
        return respond(sender, {
          content: doneContent,
          type: 'gdd_generated',
          projectId,
          conversationId: conv.conversationId,
          documentId: genResult.document.id,
          createdDocId: genResult.document.id,
          createdDocIds: [genResult.document.id],
          toolCalls: 1,
        });
      }

      if (genResult.aborted) {
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, {
          content: cancelContent,
          type: 'text',
          projectId,
          conversationId: conv.conversationId,
        });
      }

      const errContent = `❌ 错误：${genResult.error || '生成失败'}`;
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, genResult.error || '生成失败');
    } catch (error) {
      if (isAbortError(error)) {
        conv.guideMode = 'none';
        conv.guideState = null;
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, {
          content: cancelContent,
          type: 'text',
          projectId,
          conversationId: conv.conversationId,
        });
      }
      logger.error({ error }, '引导模式 GDD 生成失败');
      conv.guideMode = 'none';
      conv.guideState = null;
      const errMsg = error instanceof Error ? error.message : String(error);
      const errContent = `❌ 错误：${errMsg}`;
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, errMsg);
    }
  }

  const questionContent = result.question || '请继续描述你的游戏想法。';
  addMessage(conv, 'assistant', questionContent);

  return respond(sender, {
    content: questionContent,
    type: 'text',
    projectId,
    conversationId: conv.conversationId,
  });
};

const handleAgentStream: CommandHandler = async (ctx) => {
  const { message, projectId, documentId, conv, sender, signal } = ctx;
  addMessage(conv, 'user', message);

  const contextMessages = buildContextMessages(conv, projectId, documentId);
  const allowedTools = conv.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS;
  const currentConvTitle = getConversationById(conv.conversationId)?.title || '新对话';
  let fullContent = '';
  conv.lastCreatedDocId = null;
  conv.lastUpdatedDocIds = [];
  const createdDocIds: string[] = [];
  const updatedDocIds: string[] = [];

  try {
    const result = await runAgentStream(
      contextMessages,
      {
        projectId,
        documentId,
        conversationId: conv.conversationId,
        permissionMode: conv.permissionMode,
        attachedDocIds: conv.attachedDocIds,
      },
      (token) => {
        fullContent += token;
        sender.send('chat:stream-token', { content: token });
      },
      { temperature: 0.7, signal, allowedTools },
      (status) => {
        if ((status.phase === 'tool_start' || status.phase === 'tool_call') && status.toolName) {
          if (status.phase === 'tool_start') {
            const args = (status.toolData?.arguments || {}) as Record<string, unknown>;
            if (status.toolName === 'update_document') {
              const docId = args.doc_id as string | undefined;
              const newTitle = args.title as string | undefined;
              const newContent = args.content as string | undefined;
              const editSummary = args.edit_summary as string | undefined;
              if (docId) {
                sender.send('document:ai-updating', {
                  documentId: docId,
                  title: newTitle,
                  editSummary,
                  isOnlyRename: newContent === undefined || newContent === null,
                });
                if (typeof newContent === 'string') {
                  sender.send('document:ai-preview', {
                    documentId: docId,
                    content: newContent,
                    title: newTitle,
                  });
                }
              }
            } else if (status.toolName === 'edit_document') {
              const docId = args.doc_id as string | undefined;
              const editSummary = args.edit_summary as string | undefined;
              if (docId) {
                sender.send('document:ai-updating', {
                  documentId: docId,
                  editSummary: editSummary || '文本替换',
                });
              }
            } else if (status.toolName === 'create_document') {
              sender.send('document:ai-updating', {
                documentId: null,
                creatingTitle: args.title as string | undefined,
                isCreating: true,
              });
            }
          }
          if (status.phase === 'tool_call' && status.toolData?.documentId) {
            const docId = status.toolData.documentId as string;
            if (status.toolName === 'create_document') {
              if (!createdDocIds.includes(docId)) {
                createdDocIds.push(docId);
              }
              sender.send('document:ai-done', { documentId: docId });
              sender.send('document:created', {
                documentId: docId,
                title: status.toolData.documentTitle,
              });
            } else if (status.toolName === 'edit_document') {
              const toolSuccess = status.toolData?.success !== false;
              const newContent = status.toolData.newContent as string | undefined;
              const newTitle = status.toolData.documentTitle as string | undefined;
              const versionId = status.toolData.versionId as string | null | undefined;
              const args = (status.toolData.arguments || {}) as Record<string, unknown>;
              const argsDocId = args.doc_id as string | undefined;

              if (toolSuccess && typeof newContent === 'string') {
                sender.send('document:ai-preview', {
                  documentId: docId,
                  content: newContent,
                  title: newTitle,
                });
              }

              const cleanupDocId = docId || argsDocId;
              if (cleanupDocId) {
                sender.send('document:ai-done', { documentId: cleanupDocId });
              }

              if (toolSuccess && versionId !== null && versionId !== undefined && docId) {
                if (!updatedDocIds.includes(docId)) {
                  updatedDocIds.push(docId);
                }
                sender.send('document:updated', {
                  documentId: docId,
                  title: newTitle,
                });
              }
            } else if (status.toolName === 'update_document') {
              if (!updatedDocIds.includes(docId)) {
                updatedDocIds.push(docId);
              }
              sender.send('document:ai-done', { documentId: docId });
              sender.send('document:updated', {
                documentId: docId,
                title: status.toolData.documentTitle,
              });
            }
          }
          sender.send('chat:thinking-update', {
            phase: status.phase,
            tool: status.toolName,
            toolId: status.toolId,
            result: status.toolResult,
            data: status.toolData,
          });
        }
      },
    );

    let finalContent = result.content || fullContent;
    if (
      result.finishReason === 'length' &&
      finalContent &&
      !finalContent.includes('输出已达到长度上限')
    ) {
      finalContent += '\n\n⚠️ *输出已达到长度上限被截断，你可以发送「继续」让AI接着说完。*';
    }
    addMessage(conv, 'assistant', finalContent);

    conv.recentToolResults = result.toolResults || [];

    if (createdDocIds.length > 0) {
      conv.lastCreatedDocId = createdDocIds[createdDocIds.length - 1];
      for (const docId of createdDocIds) {
        if (!conv.attachedDocIds.includes(docId)) {
          conv.attachedDocIds.push(docId);
        }
      }
    }
    conv.lastUpdatedDocIds = updatedDocIds;

    let responseType: DoneType = 'text';
    if (createdDocIds.length > 0) responseType = 'doc_created';
    else if (updatedDocIds.length > 0) responseType = 'doc_updated';

    return respond(sender, {
      content: finalContent,
      type: responseType,
      projectId,
      conversationId: conv.conversationId,
      conversationTitle: currentConvTitle,
      createdDocIds: createdDocIds.length > 0 ? createdDocIds : undefined,
      updatedDocIds: updatedDocIds.length > 0 ? updatedDocIds : undefined,
      documentId: documentId,
      toolCalls: result.toolCalls,
      usedTools: result.usedTools,
      truncated: result.finishReason === 'length',
    });
  } catch (error) {
    if (isAbortError(error)) {
      const cancelContent = fullContent ? fullContent + '\n\n_（已停止）_' : '已停止生成。';
      if (fullContent) {
        addMessage(conv, 'assistant', cancelContent);
      } else {
        removeLastUserMessage(conv);
        addMessage(conv, 'assistant', cancelContent);
      }
      return respond(sender, {
        content: cancelContent,
        type: 'text',
        projectId,
        conversationId: conv.conversationId,
      });
    }
    logger.error({ error }, 'Agent 聊天失败');
    const errMsg = error instanceof Error ? error.message : String(error);
    if (fullContent) {
      addMessage(conv, 'assistant', fullContent);
      return respond(sender, {
        content: fullContent,
        type: 'text',
        projectId,
        conversationId: conv.conversationId,
      });
    }
    const errorContent = `❌ 错误：${errMsg}`;
    addMessage(conv, 'assistant', errorContent);
    return respondError(sender, errMsg);
  }
};

// ============================================================================
// Dispatcher
// ============================================================================

const commandTable: Array<{ match: (msg: string) => boolean; handler: CommandHandler }> = [
  { match: (m) => m.startsWith('/gdd'), handler: handleGddCommandStream },
];

const dispatchMessage = async (ctx: DispatchCtx): Promise<DispatchResult> => {
  const msg = ctx.message.trim();

  if (msg === '/new') {
    const newConv = createNewConvState(ctx.projectId, SYSTEM_PROMPT);
    return respond(ctx.sender, {
      content: '',
      type: 'text',
      projectId: ctx.projectId,
      conversationId: newConv.conversationId,
      conversationTitle: '新对话',
      isNewConversation: true,
    });
  }
  if (msg === '/clear') {
    clearConv(ctx.conv.conversationId);
    ctx.conv.messages = [SYSTEM_PROMPT];
    ctx.conv.guideState = null;
    ctx.conv.guideMode = 'none';
    ctx.conv.attachedDocIds = [];
    ctx.conv.lastCreatedDocId = null;
    ctx.conv.lastUpdatedDocIds = [];
    return respond(ctx.sender, {
      content: '',
      type: 'text',
      projectId: ctx.projectId,
      conversationId: ctx.conv.conversationId,
    });
  }
  if (msg === '/help') {
    const helpContent = `**灵感 GDD 帮助**\n\n**命令：**\n- \`/gdd [描述]\` — 快速生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n- \`/new\` — 开始新对话\n- \`/clear\` — 清空当前对话\n- \`/help\` — 显示此帮助\n\n**模式切换：**\n- Edit模式（默认）：可以创建和修改文档\n- Ask模式：只读，可以搜索、阅读、讨论\n- 点击输入框上方右侧的锁图标或按 Ctrl+E 切换\n\n**多对话：**\n- 左侧边栏显示当前项目的所有对话，点击切换\n- 点击「+」按钮创建新对话\n- 右键对话可重命名或删除\n\n**快捷键：**\n- Ctrl+K：搜索文档\n- Ctrl+B：切换侧边栏\n- Ctrl+N：新对话\n- Ctrl+E：切换Ask/Edit模式\n- Esc：关闭弹窗`;
    addMessage(ctx.conv, 'user', msg);
    addMessage(ctx.conv, 'assistant', helpContent);
    return respond(ctx.sender, {
      content: helpContent,
      type: 'text',
      projectId: ctx.projectId,
      conversationId: ctx.conv.conversationId,
    });
  }

  for (const entry of commandTable) {
    if (entry.match(msg)) {
      return entry.handler(ctx);
    }
  }

  if (ctx.conv.guideMode === 'guide') {
    return handleGuideModeStream(ctx);
  }

  return handleAgentStream(ctx);
};

// ============================================================================
// IPC Registration
// ============================================================================

export const registerChatIpc = (ipcMain: IpcMain) => {
  const runDispatch = async (
    pid: string | null,
    cid: string | null | undefined,
    message: string,
    documentId: string | undefined,
    sender: WebContents,
  ) => {
    const conv = getOrCreateConvState(cid, pid, SYSTEM_PROMPT);

    if (conv.abortController) {
      conv.abortController.abort();
    }
    conv.abortController = new AbortController();
    const signal = conv.abortController.signal;

    try {
      initLLMConfig();
      return await dispatchMessage({
        message,
        projectId: pid,
        conversationId: conv.conversationId,
        documentId,
        conv,
        sender,
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        return respond(sender, {
          content: '已取消',
          type: 'text',
          projectId: pid,
          conversationId: conv.conversationId,
        });
      }
      logger.error({ error }, '聊天处理失败');
      const errMsg = error instanceof Error ? error.message : String(error);
      if (conv.messages.length > 0 && conv.messages[conv.messages.length - 1].role === 'user') {
        addMessage(conv, 'assistant', `❌ 错误：${errMsg}`);
      }
      return respondError(sender, errMsg);
    } finally {
      if (conv.abortController?.signal === signal) {
        conv.abortController = null;
      }
    }
  };

  ipcMain.handle(
    'chat:stream',
    async (
      event,
      {
        message,
        projectId,
        conversationId,
        documentId,
      }: { message: string; projectId?: string; conversationId?: string; documentId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      return runDispatch(pid, conversationId || null, message, documentId, event.sender);
    },
  );

  ipcMain.handle(
    'chat:cancel',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      if (conv.abortController) {
        conv.abortController.abort();
        conv.abortController = null;
        logger.info({ projectId: pid, conversationId: conv.conversationId }, '用户取消了生成');
      }
      return { success: true };
    },
  );

  ipcMain.handle(
    'chat:history',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      try {
        const pid = projectId || getCurrentProjectId();
        const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
        const nonSystemMessages = conv.messages.filter((m) => m.role !== 'system');
        return {
          success: true,
          data: {
            messages: nonSystemMessages,
            conversationId: conv.conversationId,
            currentProjectId: pid,
          },
        };
      } catch (error) {
        logger.error({ error }, '获取历史对话失败');
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    'chat:clear',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      try {
        if (conv.abortController) {
          conv.abortController.abort();
        }
        clearConv(conv.conversationId);
        conv.messages = [SYSTEM_PROMPT];
        conv.guideState = null;
        conv.guideMode = 'none';
        conv.attachedDocIds = [];
        conv.lastCreatedDocId = null;
        conv.lastUpdatedDocIds = [];
        conv.recentToolResults = [];
        return { success: true, data: { cleared: true, conversationId: conv.conversationId } };
      } catch (error) {
        logger.error({ error, projectId: pid }, '清空对话失败');
        return { success: false, error: error instanceof Error ? error.message : '清空对话失败' };
      }
    },
  );

  ipcMain.handle(
    'chat:set-mode',
    async (
      _event,
      {
        projectId,
        conversationId,
        mode,
      }: { projectId?: string; conversationId?: string; mode: PermissionMode },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.permissionMode = mode;
      if (mode === 'ask') {
        conv.attachedDocIds = [];
      }
      _event.sender.send('chat:mode-changed', { mode, conversationId: conv.conversationId });
      logger.info({ projectId: pid, conversationId: conv.conversationId, mode }, '切换权限模式');
      return { success: true, data: { mode, conversationId: conv.conversationId } };
    },
  );

  ipcMain.handle(
    'chat:get-mode',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      return {
        success: true,
        data: {
          mode: conv.permissionMode,
          attachedDocIds: conv.attachedDocIds,
          conversationId: conv.conversationId,
        },
      };
    },
  );

  ipcMain.handle(
    'chat:attach-doc',
    async (
      _event,
      {
        projectId,
        conversationId,
        docId,
      }: { projectId?: string; conversationId?: string; docId: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      const doc = getDocumentById(docId);
      if (!doc) {
        return { success: false, error: '文档不存在' };
      }
      if (pid && doc.project_id !== pid) {
        return { success: false, error: '只能附件当前项目的文档' };
      }
      if (!conv.attachedDocIds.includes(docId)) {
        conv.attachedDocIds.push(docId);
      }
      if (conv.permissionMode !== 'edit') {
        conv.permissionMode = 'edit';
      }
      logger.info({ projectId: pid, conversationId: conv.conversationId, docId }, '附件文档');
      return {
        success: true,
        data: {
          attachedDocIds: conv.attachedDocIds,
          conversationId: conv.conversationId,
          doc: { id: doc.id, title: doc.title },
        },
      };
    },
  );

  ipcMain.handle(
    'chat:detach-doc',
    async (
      _event,
      {
        projectId,
        conversationId,
        docId,
      }: { projectId?: string; conversationId?: string; docId: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.attachedDocIds = conv.attachedDocIds.filter((id) => id !== docId);
      return {
        success: true,
        data: { attachedDocIds: conv.attachedDocIds, conversationId: conv.conversationId },
      };
    },
  );

  ipcMain.handle(
    'chat:clear-attachments',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.attachedDocIds = [];
      return { success: true, data: { conversationId: conv.conversationId } };
    },
  );

  // ==========================================================================
  // 选区级 AI 编辑（单轮 LLM 调用，不走 ReAct）
  // ==========================================================================

  let selectionEditAbortController: AbortController | null = null;

  const SELECTION_EDIT_PROMPT = `你是游戏设计文档的编辑助手。用户选中了文档中的一段文本，并给出了修改意图。请根据意图改写选中的文本，只返回改写后的结果。

规则：
1. 只返回改写后的文本，不要包含任何解释、前后缀、markdown 代码块标记
2. 保持原文的 markdown 格式（标题层级、列表、粗体等）
3. 严格遵循用户的修改意图，不要自行扩展范围
4. 如果用户的意图不清晰，按最合理的理解执行
5. 输出语言与原文一致`;

  // 选区编辑 IPC 入参 schema（AGENTS.md 强制规范：所有 IPC 入参必须 Zod 验证）
  const editSelectionSchema = z.object({
    docId: z.string().min(1),
    selectedText: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    instruction: z.string().min(1),
  });

  const applySelectionEditSchema = z.object({
    docId: z.string().min(1),
    oldText: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    newText: z.string().min(1),
  });

  ipcMain.handle('chat:edit-selection', async (event, raw) => {
    const parsed = editSelectionSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false, error: '参数校验失败', code: 'INVALID_PARAMS' };
    }
    const { docId, selectedText, prefix, suffix, instruction } = parsed.data;
    try {
      const doc = getDocumentById(docId);
      if (!doc) {
        return { success: false, error: '文档不存在' };
      }

      if (selectionEditAbortController) {
        selectionEditAbortController.abort();
      }
      selectionEditAbortController = new AbortController();

      const llm = getLLMProvider();

      const contextParts: string[] = [];
      if (prefix && prefix.trim()) {
        contextParts.push(`前文：\n...${prefix.trim()}`);
      }
      if (suffix && suffix.trim()) {
        contextParts.push(`后文：\n${suffix.trim()}...`);
      }
      const contextSection =
        contextParts.length > 0 ? `\n上下文参考：\n${contextParts.join('\n')}\n` : '';

      const userPrompt = `文档标题：${doc.title}
${contextSection}
选中的原文：
---
${selectedText}
---

修改意图：${instruction}

请返回改写后的文本（只返回改写结果，不要任何解释）：`;

      const result = await llm.chatStream(
        [
          { role: 'system', content: SELECTION_EDIT_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        (token) => {
          event.sender.send('chat:edit-selection:token', { token });
        },
        {
          temperature: 0.5,
          signal: selectionEditAbortController.signal,
        },
      );

      selectionEditAbortController = null;

      const newText = result.content.trim();
      event.sender.send('chat:edit-selection:done', { newText });
      return { success: true };
    } catch (error) {
      selectionEditAbortController = null;
      if (isAbortError(error)) {
        event.sender.send('chat:edit-selection:error', { error: '已取消' });
        return { success: false, error: '已取消', code: 'ABORTED' };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error({ error }, '选区编辑生成失败');
      event.sender.send('chat:edit-selection:error', { error: errMsg });
      return { success: false, error: errMsg };
    }
  });

  ipcMain.handle('chat:edit-selection:cancel', async () => {
    if (selectionEditAbortController) {
      selectionEditAbortController.abort();
      selectionEditAbortController = null;
      logger.info('用户取消了选区编辑');
    }
    return { success: true };
  });

  ipcMain.handle('chat:apply-selection-edit', async (_event, raw) => {
    const parsed = applySelectionEditSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false, error: '参数校验失败', code: 'INVALID_PARAMS' };
    }
    const { docId, oldText, prefix, suffix, newText } = parsed.data;
    try {
      const doc = getDocumentById(docId);
      if (!doc) {
        return { success: false, error: '文档不存在' };
      }

      // 审计：选区编辑是用户主动行为，不违反 ask 模式对 Agent 的限制，
      // 但记录日志以便追踪 ask 模式下的文档写入
      const pid = getCurrentProjectId();
      if (pid) {
        const conv = getOrCreateConvState(null, pid, SYSTEM_PROMPT);
        if (conv.permissionMode === 'ask') {
          logger.warn(
            { docId, projectId: pid },
            'ask 模式下用户主动应用选区编辑（用户触发，非 Agent）',
          );
        }
      }

      const content = readDocumentContent(docId) || '';

      const oldTextNorm = normalizeForSearch(oldText);
      const prefixNorm = normalizeForSearch(prefix || '');
      const suffixNorm = normalizeForSearch(suffix || '');

      const { text: normalized, map } = markdownToNormalizedText(content);

      const match = findInNormalized(normalized, prefixNorm, oldTextNorm, suffixNorm);

      if (!match) {
        const directIdx = content.indexOf(oldText);
        if (directIdx !== -1) {
          const hasOther = content.indexOf(oldText, directIdx + oldText.length) !== -1;
          if (!hasOther) {
            const newContent =
              content.slice(0, directIdx) + newText + content.slice(directIdx + oldText.length);
            const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');
            logger.info({ docId, versionId, method: 'direct' }, '选区编辑已落盘（直接匹配）');
            return {
              success: true,
              data: { versionId, documentId: docId, documentTitle: doc.title },
            };
          }
        }

        const plainTextTry = normalized.indexOf(oldTextNorm);
        if (plainTextTry !== -1) {
          const sourceStart = map[plainTextTry];
          if (sourceStart != null) {
            const srcEnd = findSourceEnd(content, sourceStart, oldText, oldText.length + 30);
            if (srcEnd > sourceStart) {
              const newContent = content.slice(0, sourceStart) + newText + content.slice(srcEnd);
              const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');
              logger.info({ docId, versionId, method: 'fuzzy' }, '选区编辑已落盘（模糊匹配）');
              return {
                success: true,
                data: { versionId, documentId: docId, documentTitle: doc.title },
              };
            }
          }
        }

        return {
          success: false,
          error: '无法精确定位选中文本，请尝试缩小选区范围或切换到编辑模式手动修改。',
          code: 'NOT_FOUND',
        };
      }

      const sourceStart = map[match.start];

      if (sourceStart == null) {
        return {
          success: false,
          error: '选区定位失败，请缩小选区范围重试。',
          code: 'LOCATION_ERROR',
        };
      }

      const actualEnd = findSourceEnd(content, sourceStart, oldText, oldText.length + 30);
      const newContent = content.slice(0, sourceStart) + newText + content.slice(actualEnd);

      const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');

      logger.info({ docId, versionId, method: 'anchored' }, '选区编辑已落盘（锚点匹配）');

      return {
        success: true,
        data: {
          versionId,
          documentId: docId,
          documentTitle: doc.title,
        },
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error({ error }, '选区编辑落盘失败');
      return { success: false, error: errMsg };
    }
  });
};

export default registerChatIpc;
